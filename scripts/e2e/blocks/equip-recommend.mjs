/**
 * equip-recommend.mjs ——「插件推荐逻辑优化」的积木。
 *
 * 用户原话：「新对话的推荐，纯自动的，一定要和当前的项目有所匹配，宁缺毋滥……这个插件推荐功能应该是
 * 默认关闭，可手动打开」。
 *
 * 验收口径：默认关闭；打开后在 rust 开发项目的新对话里，
 * 建议条按项目标签出、依据写「适合这个项目：…」；项目标签看得见、改得了；装完有下文。
 *
 * 什么在这里验、什么不在：
 * - 命中与打分规则、文件识别、检索、目录注入的判定，在 Rust 单测与前端单测里（两端跑同一组样例）；
 * - 「智能体在该出卡时出卡、不该出时不出、会主动打标」要真实模型（清单里的 B01-CM-1 ~ CM-8），不在这一包；
 * - 这里验**真实应用上的界面**（开发实例，不要模型）：EQ-1 默认关闭的样子；EQ-2 项目画像；EQ-3 打开后的建议条；
 *   EQ-4 市场推荐区；EQ-5 装完有引导。
 *
 * 会动的东西与还原：
 * - EQ-1 / EQ-3 会临时改「插件推荐」总开关和「输入框建议已关闭」标志（经后端命令），restore 钩子调回运行前的值并读回；
 * - EQ-2 只在一个一次性目录上认技术栈、加一个标签再删掉（不给用户任何真实项目打标），目录用完删除；
 * - EQ-5 会真的从市场装一件官方件、再卸掉（装 / 卸经界面，卸在 finally 里再做一遍兜底）。
 */
import fs from "node:fs";
import path from "node:path";
import { expect } from "../lib-pw.mjs";
import {
  createDisposableProject, currentProject, openManage, removeDisposableProject, restoreChinese, settleWorkspace,
} from "./common-v0100.mjs";

// ── 小工具 ──

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s ?? "").split("\\").join("/").replace(/^\/\/\?\//, "").replace(/\/+$/, "").toLowerCase();

const readConfig = (ctx) => ctx.app.invoke("equip_config_get");
const readDismissed = (ctx) => ctx.app.invoke("get_scene_suggest_dismissed").catch(() => false);

/** 记下运行前的两个状态（总开关、输入框建议的关闭标志），restore 钩子用。 */
async function rememberSwitchState(ctx) {
  if (!ctx.state.eqSwitch) {
    const config = await readConfig(ctx);
    ctx.state.eqSwitch = { enabled: config.enabled, dismissed: await readDismissed(ctx) };
  }
  return ctx.state.eqSwitch;
}

/** 把运行前的状态写回去并读回核对。 */
async function restoreSwitchState(ctx) {
  const saved = ctx.state.eqSwitch;
  if (!saved) return { 还原: "不需要（没改过）" };
  await ctx.app.invoke("equip_config_set", { enabled: saved.enabled }).catch(() => {});
  await ctx.app.invoke("set_scene_suggest_dismissed", { value: saved.dismissed }).catch(() => {});
  const config = await readConfig(ctx).catch(() => null);
  const dismissed = await readDismissed(ctx);
  if (config?.enabled !== saved.enabled || dismissed !== saved.dismissed) throw new Error("还原失败：插件推荐开关或输入框建议标志没有调回运行前的值");
  ctx.state.eqSwitch = null;
  return { 还原: `总开关=${saved.enabled}，输入框建议已关闭=${saved.dismissed}` };
}

/** 进管理页的「插件推荐」页签（页签按钮带 data-settings-tab="recommend"）。 */
async function openRecommendPage(ctx) {
  await openManage(ctx);
  await ctx.app.navClick(ctx.page.locator('[data-settings-tab="recommend"]'), { sig: "重置推荐记忆" });
  await expect(ctx.page.locator('[data-recommend-page]')).toBeVisible();
}

const masterSwitch = (page) => page.getByRole("switch", { name: /^(插件推荐|Plugin recommendations)$/ });

/** 界面上必须是中文（定位器按中文界面编写）。 */
async function requireChinese(ctx) {
  if (!(await ctx.app.isChineseUI())) await restoreChinese(ctx).catch(() => {});
  if (!(await ctx.app.isChineseUI())) ctx.skip("界面不是中文，这一包的定位器按中文界面编写");
}

/**
 * 等精选页的官方件卡出来，返回卡数。已装清单第一次读到之前整块卡片不画（「还没读到不下结论」），
 * 这一下就去数卡片、找「没装」的那一张，会把「还没出来」当成「没有」：EQ-4 就这样空过了一次
 * （截图里卡片区是空的，三句通过条件都没有对象可核），EQ-5 也可能因此误报「都装了」。
 */
async function waitCuratedCards(ctx) {
  const cards = ctx.page.locator('[data-market-card^="curated:"]');
  await cards.first().waitFor({ state: "visible", timeout: 20000 });
  return cards.count();
}

// ── 界面积木（不要模型） ──

/**
 * 建议条没出的时候，判断是不是「本来就没什么可建议的」（回归教训：拿代码仓库本身跑 EQ-3，标签
 * ci / react / tailwind / tauri / typescript / vite 对不上候选清单里的任何一件，官方件又全都装着）。
 * 是 → 返回一句说明（调用方据此跳过）；不是 → 返回 null（有对得上、没装的件却不出，是产品的问题）。
 * 只调读命令：候选清单（第三方件那几张卡，按标签对）和插件清单（EQ-5 那几件可选的官方件装没装）。
 */
async function nothingToSuggest(ctx, project, tags) {
  const fold = (value) => String(value ?? "").toLowerCase();
  const wanted = new Set(tags.map(fold));
  const catalog = (await ctx.app.invoke("equipment_tags_list").catch(() => [])) ?? [];
  const matches = catalog.filter((row) => (row.tags ?? []).some((tag) => wanted.has(fold(tag))));
  if (matches.length) return null;
  const optional = ["session.outline", "session.tool-stats", "session.navigation", "session.usage", "session.interaction-render", "pi-lens", "session.video-maker"];
  const installed = new Set(((await ctx.app.invoke("plugin_list")).plugins ?? []).filter((p) => p.enabled).map((p) => p.id));
  const missing = optional.filter((id) => !installed.has(id));
  if (missing.length) return null;
  return `项目「${project.name}」的标签（${tags.join("、")}）对不上候选清单里的任何一件（清单 ${catalog.length} 件），可选的官方件又全都装着：建议条没有可建议的件，本来就不出——换一个标签对得上候选清单的项目再跑；这条没量到`;
}

export const equipRecommendCases = [
  {
    id: "EQ-1",
    name: "默认关闭的样子",
    feature: "N1 插件推荐默认关闭",
    steps: "在管理页的「插件推荐」里把总开关拨到关 → 回工作区开新对话、不输入 → 回那一页看总开关",
    expect: "新对话输入框上方没有建议条；总开关是关的，旁边有一句话说明打开后会发生什么",
    needs: "none",
    run: async (ctx) => {
      await requireChinese(ctx);
      const saved = await rememberSwitchState(ctx);
      // 建议条被人点 × 关过的话本来就不出——这一条要验的是「开关关着不出」，先把关闭标志清掉。
      await ctx.app.invoke("set_scene_suggest_dismissed", { value: false });
      try {
        // 开关是人到管理页去拨的：输入框是回到工作区那一刻重新读配置的。所以照人的走法——先去那一页
        // 把它拨到关，再回工作区看建议条；对着还开着的页面从后端改配置，页面不重读，量不出这一条。
        await openRecommendPage(ctx);
        if ((await masterSwitch(ctx.page).getAttribute("aria-checked")) === "true") {
          await masterSwitch(ctx.page).click();
        }
        await expect(masterSwitch(ctx.page)).toHaveAttribute("aria-checked", "false");
        const text = await ctx.page.locator("[data-recommend-page]").textContent();
        expect(text).toContain("按当前项目的类型推荐相关插件");
        await ctx.shot("EQ-1-默认关闭");
        await ctx.app.ensureWorkspace();
        await settleWorkspace(ctx);
        await ctx.app.newConversation();
        await sleep(1500);
        await expect(ctx.page.locator("[data-scene-suggest]")).toHaveCount(0);
        return { 运行前总开关: saved.enabled, 建议条: "没有", 开关旁的说明: "在" };
      } finally {
        await ctx.app.invoke("set_scene_suggest_dismissed", { value: saved.dismissed }).catch(() => {});
        await ctx.app.invoke("equip_config_set", { enabled: saved.enabled }).catch(() => {});
      }
    },
    restore: (ctx) => restoreSwitchState(ctx),
  },

  {
    id: "EQ-2",
    name: "项目画像看得见、改得了",
    feature: "P1 文件识别 / P3 项目画像",
    steps: "建一个一次性目录（Cargo.toml + src/）→ 让 hub 认一次 → 管理 → 插件推荐 → 项目画像：选中它，看标签和来源，加一个再删掉",
    expect: "标签是 rust、开发，来源「文件识别」；加的标签出现、来源「手工」；删掉后消失并列在已移除里",
    needs: "none",
    run: async (ctx) => {
      await requireChinese(ctx);
      const proj = createDisposableProject("e2e-eq-profile");
      fs.mkdirSync(path.join(proj.dir, "src"), { recursive: true });
      fs.writeFileSync(path.join(proj.dir, "Cargo.toml"), '[package]\nname = "e2e-eq-profile"\n');
      try {
        // 只读问后端：这个目录像什么项目（不打开它、不登记进项目列表）。
        const profile = await ctx.app.invoke("project_profile_get", { projectPath: proj.dir });
        const tags = (profile.tags ?? []).map((t) => t.tag);
        expect(tags).toContain("rust");
        expect(tags).toContain("开发");
        expect(profile.tags.find((t) => t.tag === "rust").source).toBe("file");

        await openRecommendPage(ctx);
        const block = ctx.page.locator("[data-project-profile]");
        await expect(block).toBeVisible();
        const picker = block.locator("[data-project-profile-picker]");
        // 清单里第一项可能就是它（最近更新的排前面）；不是就按显示路径选。
        const selected = await picker.locator("option:checked").textContent().catch(() => "");
        if (norm(selected) !== norm(profile.display_path)) {
          await picker.selectOption({ label: profile.display_path });
        }
        const rust = block.locator('[data-profile-tag="rust"]');
        await expect(rust).toBeVisible();
        await expect(rust).toContainText("文件识别");
        // 已装态之外没别的：开发也在。
        await expect(block.locator('[data-profile-tag="开发"]')).toBeVisible();

        // 加一个标签（只在这一次性目录上）。
        const tag = `e2e标签-${Date.now() % 100000}`;
        await block.locator("[data-project-profile-input]").fill(tag);
        await block.getByRole("button", { name: "添加" }).click();
        const added = block.locator(`[data-profile-tag="${tag}"]`);
        await expect(added).toBeVisible();
        await expect(added).toContainText("手工");

        // 删掉它：消失，列进已移除。
        await block.getByTitle(`移除标签 ${tag}`).click();
        await expect(added).toHaveCount(0);
        await expect(block.locator("[data-profile-removed]")).toContainText(tag);
        await ctx.shot("EQ-2-项目画像");

        // 后端那边也一样：画像里没有它了，在已移除里。
        const after = await ctx.app.invoke("project_profile_get", { projectPath: proj.dir });
        expect(after.tags.some((t) => t.tag === tag)).toBe(false);
        expect(after.removed).toContain(tag);
        return {
          目录: proj.name, 文件识别的标签: tags, 加又删的标签: tag,
        };
      } finally {
        await removeDisposableProject(ctx, proj).catch(() => {});
      }
    },
  },

  {
    id: "EQ-3",
    name: "打开后的建议条按当前项目出",
    feature: "S1 建议条 / S2 已装技能胶囊",
    steps: "打开总开关 → 在当前项目开新对话、不输入 → 看建议条的依据和件数 → 输入「做完提醒我」再看",
    expect: "建议条出现，依据写「适合这个项目：…」且列的是当前项目的标签；可安装的不超过 3 件；输入命中时排在最前、依据改成「因为你输入了…”（当前项目没有标签、或者没有对得上它的可建议的件时如实跳过）",
    needs: "none",
    run: async (ctx) => {
      await requireChinese(ctx);
      await rememberSwitchState(ctx);
      const project = await currentProject(ctx);
      if (!project?.path) ctx.skip("读不到当前项目");
      const profile = await ctx.app.invoke("project_profile_get", { projectPath: project.path });
      const tags = (profile.tags ?? []).map((t) => t.tag);
      if (tags.length === 0) ctx.skip(`当前项目「${project.name}」没有项目标签，建议条本来就不该出——换一个代码项目再跑（或用 --project 指定）`);

      await ctx.app.invoke("set_scene_suggest_dismissed", { value: false });
      // 总开关照人的走法拨：到管理页那一页点开，再回工作区。输入框的项目画像只在开关开着的时候读，而且只在
      // 挂上来 / 换项目时读一次——对着还开着的页面从后端改配置，它读不到画像，建议条按项目标签对不上任何件
      //（开发实例上开关原本是关的，这么红过）。
      await openRecommendPage(ctx);
      if ((await masterSwitch(ctx.page).getAttribute("aria-checked")) !== "true") {
        await masterSwitch(ctx.page).click();
      }
      await expect(masterSwitch(ctx.page)).toHaveAttribute("aria-checked", "true");
      try {
        await ctx.app.ensureWorkspace();
        await settleWorkspace(ctx);
        await ctx.app.newConversation();
        const strip = ctx.page.locator("[data-scene-suggest]");
        const shown = await strip.waitFor({ state: "visible", timeout: 8000 }).then(() => true, () => false);
        if (!shown) {
          // 建议条只在「有可装的件，或有装了还没挂的件」时才出。这个项目的标签对不上候选清单里的任何一件、
          // 可选的官方件又全都装着，它本来就没什么可建议的——如实跳过；有对得上、没装的件却不出，才是产品的问题。
          const why = await nothingToSuggest(ctx, project, tags);
          if (why) ctx.skip(why);
          throw new Error(`开关开着、项目「${project.name}」有标签（${tags.join("、")}），也有对得上、没装的件，建议条却没有出`);
        }
        await expect(strip).toHaveAttribute("data-scene-suggest", "project");
        const basis = (await strip.locator("[data-equip-suggest-basis]").textContent()) || "";
        expect(basis).toContain("适合这个项目：");
        const listed = basis.replace("适合这个项目：", "").split("、").filter(Boolean);
        // 依据里列的标签都得是这个项目的（最多取前三个）。
        expect(listed.length).toBeGreaterThan(0);
        for (const tag of listed) expect(tags).toContain(tag);
        const install = strip.locator("[data-equip-suggest]");
        expect(await install.count()).toBeGreaterThan(0);
        expect(await install.count()).toBeLessThanOrEqual(3);
        await ctx.shot("EQ-3-建议条-项目");

        // 输入命中排前（不发送）。「做完提醒我」只对得上「桌面通知」这一件：它装着的时候没有可装的件可以按输入来排，
        // 依据也就不会改成「因为你输入了…」——那一半在这台机器上没测到，如实说，不当成红。
        // 「排最前」只在项目标签少的项目上成立：排序按分数，项目标签对上一条 1 分、输入命中一个词 2 分——
        // 项目标签多的项目里，按标签对上两条以上的件会和输入命中打平或排到它前面。拿标签多的项目跑
        //（比如 --project jishu-hub）红在这里，不是产品问题，换标签少的项目，或把这一半记成没量到。
        const notifyInstalled = (await ctx.app.invoke("plugin_list")).plugins.some((p) => p.id === "session.desktop-notify");
        let basis2 = "";
        if (notifyInstalled) {
          ctx.warn("桌面通知已安装：输入「做完提醒我」只对得上它、没有可装的件可排，「依据改成因为你输入了…」这一半没测到");
        } else {
          await ctx.app.type("做完提醒我");
          await expect(strip).toHaveAttribute("data-scene-suggest", "input", { timeout: 6000 });
          basis2 = (await strip.locator("[data-equip-suggest-basis]").textContent()) || "";
          expect(basis2).toContain("因为你输入了");
          const first = await install.first().textContent();
          expect(first).toContain("桌面通知");
          await ctx.shot("EQ-3-建议条-输入");
        }
        // 清掉没发出去的草稿（新对话不发送，不建会话）。
        await ctx.app.type("");
        return {
          项目: project.name, 项目标签: tags, 不输入时的依据: basis, 可安装件数: await install.count(), 输入后的依据: basis2,
        };
      } finally {
        await ctx.app.type("").catch(() => {});
      }
    },
    restore: (ctx) => restoreSwitchState(ctx),
  },

  {
    id: "EQ-4",
    name: "市场推荐区与通用件",
    feature: "M1 为你推荐 / H2 通用件",
    steps: "打开插件市场的精选页签，读「插件推荐」一行和官方件卡",
    expect: "「为你推荐」在的时候写的是「适合这个项目：…」或「按场景：…」（最近活跃项目没有标签、也没有场景时不出）；装齐的入门套装标「已装齐」；通用件卡标「通用」，主题卡不标",
    needs: "none",
    run: async (ctx) => {
      await requireChinese(ctx);
      const config = await readConfig(ctx);
      await ctx.app.openMarket("精选");
      const cardCount = await waitCuratedCards(ctx);
      const dynamic = ctx.page.locator('[data-bundle-card="dynamic"]');
      const dynamicCount = await dynamic.count();
      let dynamicNote = "没出";
      if (config.enabled && config.market_zone) {
        // 出不出取决于最近活跃项目：出了就核对依据的那一句。
        if (dynamicCount > 0) {
          const basis = await dynamic.getAttribute("data-bundle-basis");
          expect(["project", "scene"]).toContain(basis);
          const text = (await dynamic.textContent()) || "";
          expect(basis === "project" ? text.includes("适合这个项目：") : text.includes("按场景：")).toBe(true);
          dynamicNote = text.replace(/\s+/g, " ").trim();
        }
      } else {
        expect(dynamicCount).toBe(0);
      }
      // 入门套装卡：标了装齐的才带「已装齐」。
      for (const card of await ctx.page.locator("[data-bundle-card]:not([data-bundle-card='dynamic'])").all()) {
        const complete = await card.getAttribute("data-bundle-complete");
        const text = (await card.textContent()) || "";
        expect(complete !== null).toBe(text.includes("已装齐"));
      }
      // 通用件标「通用」；主题（午夜蓝主题）不标。
      const general = ctx.page.locator("[data-market-general]");
      const generalCount = await general.count();
      const theme = ctx.page.locator('[data-market-card="curated:session.theme-midnight"]');
      if (await theme.count()) await expect(theme.locator("[data-market-general]")).toHaveCount(0);
      await ctx.shot("EQ-4-市场推荐区");
      return { 总开关: config.enabled, 为你推荐: dynamicNote, 读到的官方件卡数: cardCount, 标了通用的官方件卡数: generalCount };
    },
  },

  {
    id: "EQ-5",
    name: "装完有下文、以后还能再看",
    feature: "F1 装后引导卡 / F2 已装卡「怎么用」",
    steps: "在市场精选页签挑一件没装的官方件装上 → 看右下角的引导卡 → 到插件中心点这张卡的「怎么用」→ 卸掉",
    expect: "装完出现引导卡（名称、类型、一句话说明、怎么用）；关掉以后在插件中心点「怎么用」能再打开同一张卡",
    needs: "none",
    run: async (ctx) => {
      await requireChinese(ctx);
      await ctx.app.openMarket("精选");
      const cardCount = await waitCuratedCards(ctx);
      // 挑一件可装的官方件（非必需、没装）；组合件优先——装 / 卸只动 hub 自己的清单目录。
      const candidates = [
        "curated:session.outline", "curated:session.tool-stats", "curated:session.navigation", "curated:session.usage",
        "curated:session.interaction-render", "curated:pi-lens", "curated:session.video-maker",
      ];
      let ref = null;
      for (const candidate of candidates) {
        const card = ctx.page.locator(`[data-market-card="${candidate}"]`);
        if ((await card.count()) && (await card.getAttribute("data-installed-state")) === "missing") {
          ref = candidate;
          break;
        }
      }
      if (!ref) ctx.skip(`精选页签的 ${cardCount} 张官方件卡里没有候选清单里那几件可装的（都装了，或者这几件不在精选里）——先在插件中心卸掉一件非必需的官方件再跑`);
      const id = ref.slice("curated:".length);
      const card = ctx.page.locator(`[data-market-card="${ref}"]`);
      const uninstall = async () => {
        const current = ctx.page.locator(`[data-market-card="${ref}"]`);
        if ((await current.count()) && (await current.getAttribute("data-installed-state")) === "installed") {
          await current.getByRole("button", { name: "卸载" }).click({ timeout: 5000 });
          await expect(current).toHaveAttribute("data-installed-state", "missing", { timeout: 20000 });
        }
        ctx.state.eq5Installed = null;
      };
      try {
        await card.getByRole("button", { name: "安装" }).click({ timeout: 5000 });
        // 记下装的是哪一件：半路断了由 restore 钩子卸掉。
        ctx.state.eq5Installed = id;
        await expect(card).toHaveAttribute("data-installed-state", "installed", { timeout: 30000 });
        const guide = ctx.page.locator("[data-install-guide]");
        await expect(guide).toBeVisible({ timeout: 8000 });
        const guideText = (await guide.textContent()) || "";
        expect(guideText).toContain("首次使用");
        await ctx.shot("EQ-5-装后引导卡");
        await ctx.app.closeGuideCards();
        await expect(guide).toHaveCount(0);

        // 插件中心：这张卡的「怎么用」再打开同一张卡。
        await ctx.app.navClick(ctx.page.getByRole("button", { name: "插件中心", exact: true }), { sig: "新建插件" }).catch(() => {});
        const howto = ctx.page.locator(`[data-plugin-card="${id}"] [data-plugin-howto]`);
        if (await howto.count()) {
          await howto.click({ timeout: 5000 });
          await expect(ctx.page.locator("[data-install-guide]")).toBeVisible({ timeout: 8000 });
          expect(((await ctx.page.locator("[data-install-guide]").textContent()) || "")).toContain("首次使用");
          await ctx.shot("EQ-5-回看怎么用");
          await ctx.app.closeGuideCards();
        } else {
          ctx.warn(`插件中心当前视图里没找到「${id}」这张卡：F2 的「怎么用」没核到`);
        }
        return { 装的件: id, 引导卡: guideText.replace(/\s+/g, " ").trim().slice(0, 120), 回看: (await howto.count()) ? "已核" : "没核到" };
      } finally {
        await ctx.app.closeGuideCards().catch(() => {});
        await ctx.app.openMarket("精选").catch(() => {});
        await uninstall().catch(() => {});
      }
    },
    restore: async (ctx) => {
      // 兜底：用例半路断了、件还装着——经界面卸掉（只动这一条用例自己装的那一件）。
      const installed = ctx.state.eq5Installed;
      if (!installed) return { 还原: "不需要（这一条用例没留下装着的件）" };
      await ctx.app.openMarket("精选").catch(() => {});
      const current = ctx.page.locator(`[data-market-card="curated:${installed}"]`);
      if ((await current.count()) && (await current.getAttribute("data-installed-state")) === "installed") {
        await current.getByRole("button", { name: "卸载" }).click({ timeout: 5000 });
        await expect(current).toHaveAttribute("data-installed-state", "missing", { timeout: 20000 });
      }
      ctx.state.eq5Installed = null;
      return { 还原: `已卸掉 ${installed}` };
    },
  },
];

export const equipRecommendViewCases = equipRecommendCases.filter((c) => c.needs === "none");
