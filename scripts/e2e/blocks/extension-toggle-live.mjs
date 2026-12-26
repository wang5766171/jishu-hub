/**
 * 积木：扩展包开关联动——关掉真的不再起作用、关着的是一种状态、市场不给安装（用例编号 ET-*）。
 *
 * 需要模型（flash 一类即可；会真的在引擎配置里关 / 开一个扩展包，restore 兜底开回）：
 * - ET-1  关闭真生效全链：新会话发话让模型调用 pi-lens 的诊断工具（工具在、真的调了才算数）→
 *         经插件中心把 pi-lens 关掉 → 原会话下一句发同样的话：这一轮不再有 pi-lens 的工具调用，
 *         应用日志里有「回收重拉」（spawn signature drifted → recycling）；应用日志里还有
 *         预热池空闲进程当场回收（[preconnect] drain）的一条 → 新开的会话也不带 → 重开 pi-lens，
 *         原会话下一句又有了。
 * 不需要模型（会真的关 / 开扩展包，restore 兜底）：
 * - ET-2  关闭是一种状态：关掉后卡上名字、版本都在、「已禁用」徽章、开关是关，卡上出现
 *         「下一句生效」提示（正在跑的会话不打断）；开回后提示收起。
 * 需要联网（piindex 在线目录可达才验；关掉的包要用 pi-lens，先真的关掉、做完开回）：
 * - ET-3  市场对关着的包不给「安装」：插件市场 › 扩展生态里 pi-lens 的卡带「已停用」、
 *         没有「安装」钮，只有「去插件中心打开」；点它跳到插件中心「已安装 → 扩展包」并定位到那张卡
 *         （URL / 页面状态核对落点）。
 *
 * 纪律同 extension-packages.mjs：用例正文只走用户能走的路，CDP 只调读命令；读应用日志文件是观测。
 * 关 / 开 pi-lens 会级联停用 / 恢复它的启停闸门与依赖它的界面插件——restore 里核对结束状态与开始一致。
 * ET-1 关 pi-lens 之前的判据依赖模型肯调工具：模型不调时如实跳过（不算通过）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, readSessionUsers } from "../lib-pw.mjs";
import { openManage } from "./common-v0100.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 这组用例关 / 开的包：内置钉版清单里的 pi-lens（有启停闸门，关掉后可从卡上打开恢复）。 */
const PKG = "pi-lens";
/** pi-lens 装载的工具名（判定「会话里有没有 pi-lens」就用工具调用记录）。 */
const LENS_TOOL_RE = /^(lens_diagnostics|symbol_search|project_report|module_report|read_symbol|read_enclosing|pi_lens_activate_tools|ast_grep_\w+|lsp_navigation)$/;
/** 让模型调诊断工具的话（两轮用同一句，落盘好比对）。 */
const PROMPT = "请调用 lens_diagnostics 工具对当前项目做一次诊断检查，然后把这一轮你实际调用过的工具名原样列给我。这一步必须真的调用 lens 系列工具（不许只用文字回答、也不许改用别的工具）；如果调不了，请直接说明原因。";

const dialogOf = (page) => page.getByRole("alertdialog").or(page.getByRole("dialog")).first();
const extTabButton = (page) => page.getByRole("button", { name: /^扩展包/ });
/** 扩展包卡 = 包名那行文字往上第一个圆角容器。 */
const cardOf = (page, pkg) =>
  page
    .locator(`span.font-mono[title=${JSON.stringify(pkg)}]`)
    .first()
    .locator("xpath=ancestor::*[contains(@class,'rounded-lg')][1]");

/** 现状（全是读命令）：引擎配置里注册着的扩展源 + 登记簿条目。 */
async function readState(ctx) {
  const [sources, registry] = await Promise.all([
    ctx.app.invoke("pi_package_installed_sources"),
    ctx.app.invoke("extension_registry_list"),
  ]);
  return {
    sources: (Array.isArray(sources) ? sources : []).map(String),
    entryOf: new Map((Array.isArray(registry) ? registry : []).map((e) => [String(e?.pkg_key ?? ""), e])),
  };
}
const lensEnabled = async (ctx) => {
  const state = await readState(ctx);
  const entry = state.entryOf.get(`npm:${PKG}`);
  const registered = state.sources.some((s) => s.includes(PKG));
  // 登记簿没有这条（从没关过）且注册表里有 → 开着；登记簿说停用 → 关着。
  return registered && entry?.state !== "disabled";
};

/** 这个实例的应用日志目录（<本地应用数据>/com.jishu-hub.app/logs/；开发实例与安装版同一条路）。 */
function appLogDir() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(base, "com.jishu-hub.app", "logs");
}

/** 读应用日志里 sinceMs 之后的部分（新到旧挑最新一份 .log；读不到返回 null）。 */
function readAppLogSince(sinceMs) {
  const dir = appLogDir();
  let files = [];
  try {
    files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".log"))
      .map((f) => path.join(dir, f))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  } catch {
    return null;
  }
  if (!files.length) return null;
  try {
    const text = fs.readFileSync(files[0], "utf8");
    // 日志行带时间戳，但格式随实现变；按行首时间戳解析失败时整段返回，由调用方再按标记筛
    const lines = text.split(/\r?\n/);
    const out = [];
    for (const line of lines) {
      const m = line.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/);
      if (m) {
        const ts = new Date(`${m[1]}T${m[2]}`).getTime();
        if (Number.isFinite(ts) && ts >= sinceMs) out.push(line);
      } else if (out.length) {
        out.push(line);
      }
    }
    return out;
  } catch {
    return null;
  }
}

/** 打开插件中心「已安装 → 扩展包」页签。 */
async function openExtTab(ctx) {
  const { page } = ctx;
  await openManage(ctx);
  await ctx.app.navClick(page.getByRole("button", { name: "插件中心", exact: true }), { sig: "插件" });
  await sleep(900);
  await expect(page.getByRole("button", { name: "已安装", exact: true }), "插件中心的「已安装」").toBeVisible({ timeout: 10000 });
  await expect(extTabButton(page), "「扩展包」页签").toBeVisible({ timeout: 10000 });
  await extTabButton(page).click();
  await sleep(700);
}

/** 经界面把 pi-lens 拨到目标状态（关有依赖确认卡就点「仍然关闭」）；返回拨没拨（已在目标态 = false）。 */
async function toggleViaGui(ctx, target) {
  const { page } = ctx;
  await openExtTab(ctx);
  const card = cardOf(page, PKG);
  await expect(card, `「${PKG}」的卡`).toBeVisible({ timeout: 10000 });
  const sw = card.getByRole("switch");
  const now = (await sw.getAttribute("aria-checked")) === "true";
  if (now === target) return { toggled: false, card };
  await sw.click();
  if (!target) {
    const deps = card.getByText(/个界面插件/);
    if (await deps.count().catch(() => 0)) {
      const dialog = dialogOf(page);
      await expect(dialog, "关掉带界面插件的扩展前应弹确认").toBeVisible({ timeout: 5000 });
      await dialog.getByRole("button", { name: "仍然关闭", exact: true }).click();
    }
  }
  await expect(sw, `拨到${target ? "开" : "关"}后的开关`).toHaveAttribute("aria-checked", target ? "true" : "false", { timeout: 30000 });
  await sleep(500);
  return { toggled: true, card };
}

/** 发一句话并等回合收场（审批卡默认不表态——遇到了让用例失败，pi-lens 的工具是只读的，正常不出审批）。 */
async function askAndAwait(ctx, text, { budgetMs = 180000 } = {}) {
  const { app } = ctx;
  await app.send(text);
  await app.waitTurn({ budgetMs, settleMs: 4000 });
}

/** 这一轮（sinceMs 之后落盘的）里实际调用过的工具名。 */
function toolsSince(shortId, sinceMs) {
  const t = readSessionUsers(shortId, sinceMs);
  return (t?.tools ?? []).map((x) => String(x.name ?? "")).filter(Boolean);
}

export const extensionToggleLiveCases = [
  {
    id: "ET-1",
    name: "关掉扩展包真的不再起作用：原会话下一句没有了、日志有「回收重拉」、新会话也没有；重开下一句又有了",
    feature: "扩展包开关联动（签名漂移回收 + 预热池当场回收）",
    steps: "快照 pi-lens 状态与应用日志起点 → 新会话发话让模型调 lens_diagnostics（工具真的被调了才算前提成立）→ 经插件中心关掉 pi-lens → 原会话再发同一句话 → 读落盘与应用日志 → 新开会话发同一句话 → 读落盘 → 重开 pi-lens → 原会话再发同一句话 → 读落盘",
    expect: "关掉前那轮落盘里有 pi-lens 的工具调用；关掉后原会话那一轮没有 pi-lens 的工具调用，应用日志里有「spawn signature drifted … recycling」的一条和「[preconnect] drain」的一条（预热池空闲进程当场回收；池本来是空的时 drain 那条如实没有）；新会话那一轮也没有；重开后原会话那一轮又有 pi-lens 的工具调用",
    needs: "model",
    timeoutMs: 900000,
    restore: async (ctx) => {
      // 兜底：无论成败把 pi-lens 拨回开始时的状态（开始时关着就保持关着）。
      const saved = ctx.state.et1;
      if (!saved) return { 还原: "没有动过扩展包（前提没成立就跳过了）" };
      ctx.state.et1 = null;
      const now = await lensEnabled(ctx);
      if (now === saved.enabled) return { 还原: `pi-lens 保持${saved.enabled ? "开" : "关"}（与开始一致）` };
      await ctx.app.invoke("pi_package_set_enabled", { package: PKG, enabled: saved.enabled });
      const back = await lensEnabled(ctx);
      if (back !== saved.enabled) throw new Error(`还原核对不过：pi-lens 读回是 ${back ? "开" : "关"}，开始时是${saved.enabled ? "开" : "关"}`);
      return { 还原: `pi-lens 拨回${saved.enabled ? "开" : "关"}（与开始一致），读回核对一致` };
    },
    run: async (ctx) => {
      const { app } = ctx;
      const enabled0 = await lensEnabled(ctx);
      if (!enabled0) ctx.skip(`pi-lens 现在是关着的：本条要先开着关、做完开回，不替用户改默认状态`);
      const since = Date.now();
      ctx.state.et1 = { enabled: enabled0 };

      // 前提：开着的会话里模型真的会调 pi-lens 的工具。
      await app.ensureWorkspace();
      await app.newConversation();
      const head1 = await app.sessionHeader();
      await askAndAwait(ctx, PROMPT);
      const tools1 = toolsSince(head1?.id, since).filter((n) => LENS_TOOL_RE.test(n));
      if (!tools1.length) ctx.skip("开着 pi-lens 时模型没有调用它的任何工具（前提不成立，如实跳过）");
      console.log(`[ET-1] 前提成立：开着的会话里模型调了 ${[...new Set(tools1)].join("、")}`);

      // 关掉 pi-lens（真实路径：插件中心的卡上开关）。
      const { toggled } = await toggleViaGui(ctx, false);
      if (!toggled) throw new Error("开始时读着是开、界面上开关已是关——状态读数互相矛盾");
      const tOff = Date.now();

      // 原会话下一句：不再有 pi-lens 的工具调用。
      await app.ensureWorkspace();
      await app.openSession({ keyword: head1.title || undefined });
      const head1b = await app.sessionHeader();
      if (head1b?.id !== head1.id) throw new Error(`没回到原会话（现在在 ${head1b?.id ?? "?"}，要 ${head1.id}）`);
      await askAndAwait(ctx, PROMPT);
      const tools2 = toolsSince(head1.id, tOff).filter((n) => LENS_TOOL_RE.test(n));
      expect(tools2, `关掉后原会话这一轮不该再有 pi-lens 的工具调用（实际：${[...new Set(tools2)].join("、") || "无"}）`).toEqual([]);

      // 应用日志：漂移回收重拉一条 + 预热池当场回收一条。
      const logLines = readAppLogSince(tOff) ?? [];
      const recycled = logLines.filter((l) => /spawn signature drifted .* recycling/.test(l));
      const drained = logLines.filter((l) => /\[preconnect\] drain \(extension package toggled\)/.test(l));
      expect(recycled.length, `应用日志里应有「回收重拉」的一条（读到 ${logLines.length} 行）`).toBeGreaterThan(0);
      // 预热池开着时必有一条 drain；池总闸关着（没预热）时如实没有——两种都记录，只有前者当判据。
      const poolOn = await app
        .invoke("plugin_list")
        .then((r) => (Array.isArray(r?.plugins) ? r.plugins.some((p) => p?.id === "session.agent-preconnect" && p?.enabled) : false));
      if (poolOn) {
        expect(drained.length, "应用日志里应有预热池空闲进程当场回收（[preconnect] drain）的一条").toBeGreaterThan(0);
      }

      // 新会话也没有。
      await app.newConversation();
      const head3 = await app.sessionHeader();
      await askAndAwait(ctx, PROMPT);
      const tools3 = toolsSince(head3?.id, tOff).filter((n) => LENS_TOOL_RE.test(n));
      expect(tools3, `关掉后新会话不该有 pi-lens 的工具调用（实际：${[...new Set(tools3)].join("、") || "无"}）`).toEqual([]);

      // 重开：原会话下一句又有了。
      await toggleViaGui(ctx, true);
      const tOn = Date.now();
      await app.ensureWorkspace();
      await app.openSession({ keyword: head1.title || undefined });
      const head1c = await app.sessionHeader();
      if (head1c?.id !== head1.id) throw new Error("没回到原会话（重开核对用）");
      await askAndAwait(ctx, PROMPT);
      const tools4 = toolsSince(head1.id, tOn).filter((n) => LENS_TOOL_RE.test(n));
      expect(tools4.length, "重开后原会话这一轮又该有 pi-lens 的工具调用").toBeGreaterThan(0);

      await ctx.shot("ET-1-重开后又有工具");
      return {
        关掉前调了: [...new Set(tools1)].join("、"),
        关掉后原会话: "无 pi-lens 工具",
        日志回收重拉: recycled.length,
        日志预热池回收: drained.length,
        新会话: "无 pi-lens 工具",
        重开后又调了: [...new Set(tools4)].join("、"),
      };
    },
  },
  {
    id: "ET-2",
    name: "关闭是一种状态：关着的卡有名字、有版本、「已禁用」、开关是关，卡上提示「下一句生效」",
    feature: "扩展包卡的状态显示 + 开关即时提示（确认40/41）",
    steps: "快照 → 插件中心「已安装 → 扩展包」→ 关掉 pi-lens → 看卡（名字、版本、「已禁用」、开关）与「下一句生效」提示 → 开回 → 提示收起",
    expect: "关掉后卡还在，名字（pi-lens）与版本都在、带「已禁用」徽章、开关是关，卡上出现「下一句生效」的提示；开回后徽章消失、提示收起；结束状态与开始一致",
    needs: "none",
    timeoutMs: 180000,
    restore: async (ctx) => {
      const saved = ctx.state.et2;
      if (!saved) return { 还原: "没有动过扩展包" };
      ctx.state.et2 = null;
      const now = await lensEnabled(ctx);
      if (now === saved.enabled) return { 还原: `pi-lens 保持${saved.enabled ? "开" : "关"}（与开始一致）` };
      await ctx.app.invoke("pi_package_set_enabled", { package: PKG, enabled: saved.enabled });
      return { 还原: `pi-lens 拨回${saved.enabled ? "开" : "关"}（与开始一致）` };
    },
    run: async (ctx) => {
      const enabled0 = await lensEnabled(ctx);
      if (!enabled0) ctx.skip("pi-lens 现在是关着的：本条要先开着关、做完开回，不替用户改默认状态");
      ctx.state.et2 = { enabled: enabled0 };
      const before = await readState(ctx);
      const ver0 =
        before.sources
          .find((s) => s.includes(PKG))
          ?.match(/@([^@]+)$/)?.[1] ?? null;

      const { card } = await toggleViaGui(ctx, false);
      await expect(card.getByText("已禁用", { exact: true }), "关掉的卡应带「已禁用」").toBeVisible({ timeout: 10000 });
      // 名字与版本都在（关闭是一种状态，不是消失）。
      await expect(card.locator("span.font-mono").first(), "卡上的名字").toHaveText(PKG);
      const verText = (await card.locator("span", { hasText: /^v\d/ }).first().textContent().catch(() => "")) ?? "";
      if (ver0) expect(verText.trim(), "卡上的版本").toBe(`v${ver0}`);
      else if (!/^v\d/.test(verText.trim())) ctx.warn?.(`源串上没有版本、卡上也没读出版本号（读到「${verText.trim()}」）——版本这半边没核对`);
      // 「下一句生效」提示：正在跑的会话不打断。
      const notice = card.locator("[data-ext-toggle-notice]");
      await expect(notice, "关掉后卡上应出现「下一句生效」提示").toBeVisible({ timeout: 10000 });
      await expect(notice, "提示写的是下一句生效").toContainText(/下一句生效/);
      await ctx.shot("ET-2-关着的卡");
      // 开回：徽章消失、提示收起。
      const sw = card.getByRole("switch");
      await sw.click();
      await expect(sw, "开回后的开关").toHaveAttribute("aria-checked", "true", { timeout: 30000 });
      await expect(card.getByText("已禁用", { exact: true }), "开回后不该再带「已禁用」").toHaveCount(0);
      await expect(card.locator("[data-ext-toggle-notice]"), "开回后提示收起").toHaveCount(0);
      return { 关着的卡: "名字、版本、「已禁用」、开关关、提示「下一句生效」都在", 开回: "徽章消失、提示收起" };
    },
  },
  {
    id: "ET-3",
    name: "市场对关着的扩展包不给「安装」：卡带「已停用」，只给「去插件中心打开」，点了落到那张卡上",
    feature: "插件市场 × 关着的扩展包（安装入口不绕过开关）",
    steps: "快照 → 经插件中心关掉 pi-lens → 切到插件市场 › 扩展生态 → 找 pi-lens 的卡（piindex 目录不可达时如实跳过）→ 看卡上有没有「安装」与「去插件中心打开」→ 点「去插件中心打开」→ 核对落点（回到插件中心「已安装 → 扩展包」、定位到 pi-lens 的卡）→ 开回",
    expect: "市场里 pi-lens 的卡带「已停用」、没有「安装」钮、只有「去插件中心打开」；点它之后落在插件中心「已安装 → 扩展包」页签，pi-lens 的卡进入视野；结束时 pi-lens 开回（与开始一致）",
    needs: "network",
    timeoutMs: 240000,
    restore: async (ctx) => {
      const saved = ctx.state.et3;
      if (!saved) return { 还原: "没有动过扩展包" };
      ctx.state.et3 = null;
      const now = await lensEnabled(ctx);
      if (now === saved.enabled) return { 还原: `pi-lens 保持${saved.enabled ? "开" : "关"}（与开始一致）` };
      await ctx.app.invoke("pi_package_set_enabled", { package: PKG, enabled: saved.enabled });
      return { 还原: `pi-lens 拨回${saved.enabled ? "开" : "关"}（与开始一致）` };
    },
    run: async (ctx) => {
      const { page } = ctx;
      const enabled0 = await lensEnabled(ctx);
      if (!enabled0) ctx.skip("pi-lens 现在是关着的：本条要先开着关、做完开回，不替用户改默认状态");
      ctx.state.et3 = { enabled: enabled0 };

      await toggleViaGui(ctx, false);
      // 市场 › 扩展生态。
      await openManage(ctx);
      await ctx.app.navClick(page.getByRole("button", { name: "插件中心", exact: true }), { sig: "插件" });
      await sleep(900);
      const marketBtn = page.getByRole("button", { name: /^插件市场/ });
      await expect(marketBtn, "插件市场页签").toBeVisible({ timeout: 10000 });
      await marketBtn.click();
      await sleep(900);
      const ecoBtn = page.getByRole("button", { name: /扩展生态/ });
      if (!(await ecoBtn.count().catch(() => 0))) ctx.skip("市场上没有「扩展生态」页签（目录源没起来）");
      await ecoBtn.click();
      await sleep(1200);
      // piindex 目录卡：按卡上的 data-market-card 标记找 pi-lens（npm:npm 源写法不带版本）。
      const card = page.locator('[data-market-card="pi:npm:pi-lens"]');
      if (!(await card.count().catch(() => 0))) {
        ctx.skip("扩展生态里没有 pi-lens 的目录卡（piindex 不可达走了 npm 兜底，兜底卡的拒绝由后端停用闸负责，界面这半边没核到）");
      }
      await expect(card, "pi-lens 的市场卡").toBeVisible({ timeout: 10000 });
      const installBtn = card.getByRole("button", { name: /^安装/ });
      await expect(installBtn, "关着的包不该有「安装」钮").toHaveCount(0);
      const openBtn = card.getByRole("button", { name: "去插件中心打开", exact: true });
      await expect(openBtn, "关着的包应有「去插件中心打开」").toHaveCount(1);
      await ctx.shot("ET-3-市场卡不给安装");
      // 点它：跳到插件中心「已安装 → 扩展包」并定位到那张卡。
      await openBtn.click();
      await sleep(1200);
      await expect(page.getByRole("button", { name: "已安装", exact: true }), "应落在插件中心「已安装」").toBeVisible({ timeout: 10000 });
      await expect(extTabButton(page), "应落在「扩展包」页签").toHaveCount(1);
      const back = cardOf(page, PKG);
      await expect(back, "应定位到 pi-lens 的卡").toBeVisible({ timeout: 10000 });
      const inView = await back.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= window.innerHeight + 40;
      });
      expect(inView, "pi-lens 的卡应滚进视野（定位）").toBe(true);
      await ctx.shot("ET-3-落回插件中心扩展包卡");
      // 开回（还原走界面同一条路）。
      await toggleViaGui(ctx, true);
      return { 市场卡: "无「安装」、有「去插件中心打开」", 点击后: "落在插件中心「已安装 → 扩展包」并定位到卡" };
    },
  },
];
