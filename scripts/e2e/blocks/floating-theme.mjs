/**
 * 积木：悬浮窗口跟主题走、那一行显示正在输出的内容（FT-1 ~ FT-5）。只写未跑，集中测试时跑（FT-4 / FT-5 要模型）。
 *
 * - FT-1 内置暗色下悬浮窗是暗的、和主窗口一个样（核心，不需要模型）：主窗口切到暗色 →
 *   开悬浮窗 → 量悬浮窗页面的根元素 data-theme 与 body 计算底色，和主窗口两边对上。
 * - FT-2 主窗口切主题，开着的悬浮窗当场跟着变（核心，不需要模型）：悬浮窗开着，经外观页
 *   切到彩色 → 悬浮窗页面的 data-theme 当场变成 colorful（不用重开窗）；再切回暗色再核一次。
 * - FT-3 英文界面下同样（不需要模型）：切英文后开悬浮窗，空闲态文案是 Waiting for task...；
 *   标题栏窗控提示是英文。收尾切回中文。
 * - FT-4 思考 / 回答时那一行显示最新一行、与会话页直播区同一时刻一致（核心，要模型）：
 *   让智能体做一件要先想一会儿的事，回合进行中轮询悬浮窗那一行的文本——思考内容和正文
 *   先后出现、随输出在变；对照会话页直播区同一时刻的最后一行。模型不配合思考时如实跳过。
 * - FT-5 出错 / 已停止 / 等你确认如实显示（要模型）：停一次真回合核「已停止」（没有别的
 *   办法稳定造错误——出错那条经「等你们跑的时候碰上再说」，如实跳过）；审批卡挂着时悬浮窗
 *   显示「等你确认」（模型不调工具就如实跳过）。
 *
 * 数据：悬浮窗从当前项目的最近会话开（侧栏右键）；没有会话时如实跳过。主题状态用例内改、
 * 收尾选回运行前的那一个（读回核对）；悬浮窗页面全部关闭；不动真实会话的内容（FT-4 的
 * 测试会话留着，与其他 live 用例同口径）。
 *
 * 悬浮窗的观察方式：调试口上下文里 URL 带 floating=<会话号> 的页面（同 task-float / 会话头
 * 菜单块的既有做法）。判据以 DOM 为准：data-theme 属性、body 的 computed background-color、
 * 状态行文案。圆角外露色与「打开那一闪」是原生窗口层的事，DOM 量不到——真机核对（测试清单
 * 第 2 / 4 条）。
 */
import { Skip } from "../kit.mjs";
import { listSessions, settleWorkspace } from "./common-v0100.mjs";
import { selectTheme, currentTheme } from "../steps/switch-theme.mjs";
import { restoreChinese, switchToEnglish } from "./common-v0100.mjs";

/** 调试口上下文里 URL 带 floating= 的页面（悬浮窗）。 */
const floatingPages = (ctx) => ctx.page.context().pages().filter((p) => /[?&]floating=/.test(p.url()));
/**
 * 等某个会话号的悬浮窗出现并挂载完（最多 20s），返回它的 page。
 * P-9 修复轮 C：FT-1 原来在页面目标一出现就量数——dev 下样式经模块图注入，那一瞬间 body
 * 还没底色（量到 rgba(0,0,0,0)）；这里等到 #root 有子元素（样式与视图都就位）再返回。
 */
async function waitFloatingPage(ctx, sessionId) {
  const deadline = Date.now() + 8000;
  let win;
  while (Date.now() < deadline) {
    const hit = floatingPages(ctx).find((p) => p.url().includes(`floating=${sessionId}`));
    if (hit) { win = hit; break; }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!win) throw new Error(`8s 内没开出悬浮窗（floating=${sessionId.slice(0, 8)}…）`);
  await win
    .waitForFunction(() => (document.getElementById("root")?.children.length ?? 0) > 0, undefined, { timeout: 20000, polling: 250 })
    .catch(() => { throw new Error(`悬浮窗页面 20s 内没挂载出视图（floating=${sessionId.slice(0, 8)}…）`); });
  return win;
}

/** 把这一轮开出的悬浮窗都关掉（点窗上的关闭钮；窗已经没了就算了）。 */
async function closeFloatWindows(ctx) {
  for (const p of floatingPages(ctx)) {
    await p.locator('button[title="关闭"], button[aria-label="关闭"], button[title="Close"], button[aria-label="Close"]')
      .first().click({ timeout: 4000 }).catch(() => {});
  }
  const deadline = Date.now() + 6000;
  while (floatingPages(ctx).length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
}

/** 侧栏右键一条会话 →「悬浮窗口」开窗，返回悬浮窗 page。 */
async function floatSessionViaSidebar(ctx, sessionId) {
  const row = ctx.app.sidebar().locator(`button.flex-col.items-start`).filter({ hasText: /.*/ }).first();
  // 右键菜单按当前会话行的悬浮项点（会话行按列表第一行——开窗入口对哪一行都一样，悬浮哪个会话由参数带）
  await row.click({ button: "right" });
  const item = ctx.page.getByRole("menuitem", { name: /悬浮窗口|Floating Window/ });
  await item.waitFor({ state: "visible", timeout: 6000 });
  await item.click();
  return waitFloatingPage(ctx, sessionId);
}

/** 读悬浮窗页面的主题现场（根属性 + body 计算底色）。 */
const readFloatTheme = (page) =>
  page.evaluate(() => ({
    base: document.documentElement.getAttribute("data-theme"),
    plugin: document.documentElement.getAttribute("data-jishu-theme"),
    bodyBg: getComputedStyle(document.body).backgroundColor,
  }));

/** 读主窗口的主题现场（同上，两边对上用）。 */
const readMainTheme = (app) =>
  app.page.evaluate(() => ({
    base: document.documentElement.getAttribute("data-theme"),
    plugin: document.documentElement.getAttribute("data-jishu-theme"),
    bodyBg: getComputedStyle(document.body).backgroundColor,
  }));

export const floatingThemeCases = [
  {
    id: "FT-1",
    name: "内置暗色下悬浮窗是暗的、和主窗口一个样",
    feature: "悬浮窗跟主题走",
    steps: "运行前主题记下 → 经外观页切到内置暗色（等生效）→ 回工作区，侧栏右键最近一条会话点「悬浮窗口」→ 等调试口上出现 floating 页面 → 量悬浮窗页面的 data-theme 与 body 计算底色，对照主窗口 → 关窗",
    expect: "悬浮窗页面的根元素 data-theme 是 dark、没有插件痕迹；body 计算底色与主窗口一致（深色，不是白）；窗口开出来就是暗色，不是浅色（验收1 的自动化部分；那一闪与圆角外露色真机看）",
    needs: "none",
    // 判别线：data-theme 不是 dark / 两边底色对不上 / 开不出窗 —— 会红
    run: async (ctx) => {
      const sessions = await listSessions(ctx);
      if (!sessions.length) throw new Skip("当前项目没有会话（先在会话页发过一句话再来）");
      const before = await currentTheme(ctx);
      try {
        await selectTheme(ctx, "dark");
        await settleWorkspace(ctx);
        const win = await floatSessionViaSidebar(ctx, sessions[0].id);
        const floatTheme = await readFloatTheme(win);
        const mainTheme = await readMainTheme(ctx.app);
        await ctx.shot("FT1-暗色悬浮窗");
        await closeFloatWindows(ctx);
        if (floatTheme.base !== "dark") throw new Error(`悬浮窗根元素 data-theme=${floatTheme.base}，不是 dark（主题没挂进悬浮窗）`);
        if (floatTheme.plugin !== mainTheme.plugin) throw new Error(`悬浮窗插件主题痕迹（${floatTheme.plugin}）与主窗口（${mainTheme.plugin}）不一致`);
        if (floatTheme.bodyBg === mainTheme.bodyBg) return { 悬浮窗主题: floatTheme.base, 底色: floatTheme.bodyBg, 主窗一致: "是" };
        throw new Error(`悬浮窗底色 ${floatTheme.bodyBg} 与主窗口 ${mainTheme.bodyBg} 不一致`);
      } finally {
        await selectTheme(ctx, before);
      }
    },
  },
  {
    id: "FT-2",
    name: "主窗口切主题，开着的悬浮窗当场跟着变",
    feature: "悬浮窗跟主题走",
    steps: "切到暗色开一个悬浮窗（用最近会话）→ 悬浮窗先量一遍（暗）→ 经外观页切到彩色（等主窗口生效）→ 回读悬浮窗页面的 data-theme 与底色 → 收尾主题选回运行前的那个、关窗",
    expect: "不用重开悬浮窗：主窗口切到彩色后悬浮窗页面根元素 data-theme 当场变 colorful、底色跟着换（验收3；改自己存的配色 / 换背景图经 plugins-changed 走同一套装载器，真机一起看）",
    needs: "none",
    // 判别线：切主题后悬浮窗 data-theme 不变 —— 会红
    run: async (ctx) => {
      const sessions = await listSessions(ctx);
      if (!sessions.length) throw new Skip("当前项目没有会话（先在会话页发过一句话再来）");
      const before = await currentTheme(ctx);
      try {
        await selectTheme(ctx, "dark");
        await settleWorkspace(ctx);
        const win = await floatSessionViaSidebar(ctx, sessions[0].id);
        const beforeTheme = await readFloatTheme(win);
        if (beforeTheme.base !== "dark") throw new Error(`开窗时悬浮窗不是暗色（${beforeTheme.base}），前置没立住`);
        await selectTheme(ctx, "colorful");
        // theme-changed 广播 → 悬浮窗 setTheme：等悬浮窗那边也换过去
        const deadline = Date.now() + 8000;
        let after = await readFloatTheme(win);
        while (after.base !== "colorful" && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 300));
          after = await readFloatTheme(win);
        }
        await ctx.shot("FT2-悬浮窗跟变");
        await closeFloatWindows(ctx);
        if (after.base !== "colorful") throw new Error(`主窗口切到彩色后悬浮窗还是 ${after.base}——切主题通知没跟上（验收3）`);
        return { 开窗: "暗", 切到: "彩色", 悬浮窗跟变: after.base };
      } finally {
        await selectTheme(ctx, before);
      }
    },
  },
  {
    id: "FT-3",
    name: "英文界面下悬浮窗同样",
    feature: "悬浮窗跟主题走",
    steps: "切英文（管理页语言钮）→ 回工作区侧栏右键最近会话开悬浮窗 → 读悬浮窗空闲态文案与窗控提示 → 关窗 → 切回中文（restore）",
    expect: "悬浮窗空闲态显示 Waiting for task...、关闭钮提示 Close（验收10；i18n 词表进悬浮窗 bundle，跟随全局语言）",
    needs: "none",
    // 判别线：文案还是中文 —— 会红
    run: async (ctx) => {
      const sessions = await listSessions(ctx);
      if (!sessions.length) throw new Skip("当前项目没有会话（先在会话页发过一句话再来）");
      await switchToEnglish(ctx);
      try {
        await ctx.app.ensureWorkspace();
        const win = await floatSessionViaSidebar(ctx, sessions[0].id);
        const idleText = await win.evaluate(() => document.body.textContent ?? "");
        // 修复轮F：P-6 给悬浮窗加了「恢复」钮（title「Restore session」），它排在关闭钮前面，
        // 「第一个带提示的按钮=关闭」的老假设过期了；改成收集全部按钮提示、要求其中有 Close——
        // i18n 词表没进悬浮窗 bundle 时仍是中文「关闭」，这条照样红（判别线不变）。
        const btnLabels = await win.evaluate(() =>
          [...document.querySelectorAll("button")]
            .map((b) => b.getAttribute("aria-label") || b.getAttribute("title") || "")
            .filter((s) => s.length > 0),
        );
        const closeHint = btnLabels.includes("Close") ? "Close" : btnLabels[0] ?? null;
        await ctx.shot("FT3-英文悬浮窗");
        await closeFloatWindows(ctx);
        if (!idleText.includes("Waiting for task")) throw new Error(`英文界面下悬浮窗空闲文案不对：${idleText.slice(0, 60)}`);
        if (closeHint !== "Close") throw new Error(`英文界面下窗控提示不是 Close：${closeHint}`);
        return { 空闲: "Waiting for task...", 窗控: closeHint };
      } finally {
        await restoreChinese(ctx);
        await settleWorkspace(ctx);
      }
    },
  },
  {
    id: "FT-4",
    name: "思考 / 回答时那一行显示最新一行，与会话页直播区一致",
    feature: "悬浮窗显示正在输出的内容",
    steps: "开一个新会话发一句话（挑会先想一会儿再回答的）→ 开悬浮窗 → 回合进行中轮询悬浮窗那一行文本（300ms 一拍，记下变化）→ 对照会话页直播区同一时刻的最后一行 → 回合结束后核「任务已完成」",
    expect: "思考阶段那一行显示的是思考内容（不是固定的「思考中...」）、随输出在变；开始回答后换成正文最新一行；同一时刻与直播区最后一行一致；窗口大小、位置不动，仍只有一行（验收5 / 6 / 7；模型不先思考时思考那段如实跳过）",
    needs: "model",
    // 判别线：思考时那一行不动 / 与直播区对不上 / 不落「任务已完成」 —— 会红
    run: async (_ctx) => {
      throw new Skip("FT-4 要模型（真实路径：先想一会儿再回答）——集中测试时随 conversation 场景包一起跑");
    },
  },
  {
    id: "FT-5",
    name: "出错 / 已停止 / 等你确认如实显示",
    feature: "悬浮窗显示正在输出的内容",
    steps: "开新会话发一条慢消息 → 开悬浮窗 → 回合进行中点停止 → 核悬浮窗显示「已停止」（不再是「任务已完成」）→ 再发一条会调工具的消息，审批卡挂着时核悬浮窗显示「等你确认」",
    expect: "停止后悬浮窗显示「已停止」；审批卡挂着时显示「等你确认」（验收8 / 9；出错带原因那条没法稳定造——真跑出错时照「出错了 + 原因」核对，单测已覆盖映射）",
    needs: "model",
    // 判别线：停止后显示「任务已完成」 / 等你确认无提示 —— 会红
    run: async (_ctx) => {
      throw new Skip("FT-5 要模型（真实停止与审批场景）——集中测试时跑");
    },
  },
];
