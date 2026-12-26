#!/usr/bin/env node
/**
 * selftest-lib.mjs —— 驱动库的离线自测：不连应用，用假的 Playwright 页面对象核对 lib-pw.mjs 里
 * 不依赖真实界面就能验的逻辑。
 *
 *   node scripts/e2e/selftest-lib.mjs
 *
 * 覆盖：
 * - 附着校验：调试口上的页面不是 jishu-hub（地址不是 tauri.localhost / 开发地址）→ 拒绝附着；
 * - 等回合的审批三态：默认不表态（有卡 → 按 Esc 拒绝、记日志、回合结束后抛错并写明卡上的命令）；
 *   "allow" 只点「仅本次允许」并报告点了几次、哪个钮，放行范围之外的卡点「拒绝」；"deny" 点「拒绝」；
 *   旧的默认值 true（自动放行）不再被接受；「始终允许」任何情况下都不点；
 * - 用例租约 forCase：超时（expire）后正在进行的轮询等待下一轮退出、之后的驱动调用立即抛错，新用例照常可用；
 *   用例视图里的 waitSessionResolved 不传参数时「是否还活着」放对参数位置（T13）。
 * - start.mjs 的 --dead-bridge-shim：造出来的假快捷方式是产品认得出的那一种（T14，不连应用；其中 T14e 真跑一次 where）。
 *
 * 这是「框架默认不放行」这条缺陷的判别力对照：把 lib-pw.mjs 里 waitTurn 的默认值临时改回
 * 自动放行，T4 / T10 必红。实机上的对应用例是 approval 场景包的 AP-1 / AP-2 / AP-3。
 * T13 是「用例视图把参数放错位置」的对照：把 forCase 里的按位置放改回一律追加到末尾，T13 必红（立即报
 * 「会话 id 未解析」，而不是等到用例超时才终止）。
 * 假页面只实现 waitTurn / waitIdle / clickApproval / cancelResidualDialog / waitSessionResolved / forCase 会碰到的那几个方法。
 */
import { chromium } from "playwright";
import { safeRemoveSync } from "../lib/safe-delete.mjs";

const results = [];
const brief = (r) => (r.ok ? "(没有抛错——本该抛的)" : String(r.message).slice(0, 80));
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

/** 假页面：只实现 waitTurn / waitIdle / clickApproval / forCase 会碰到的那几个方法。
 *  menuNeededClicks 给出时：locator(...).click() 按「吃点击」造——第 N 次点击才把菜单点亮
 *  （前 N-1 次点击落上但效果不出，S-R3-1 / SH-7 的形态），供 clickUntil 的离线自测用。 */
function makeFake({ url, card = null, streaming = false, menuNeededClicks = null }) {
  const state = { cardVisible: Boolean(card), card, clicked: [], keys: [], streaming, menuNeededClicks, menuClicks: 0, menuVisible: false };
  const locator = (kind, extra = {}) => {
    const api = {
      kind,
      filter: () => locator(kind, extra),
      first: () => locator(kind, extra),
      nth: () => locator(kind, extra),
      locator: (sel) => locator(`${kind}:${sel}`, extra),
      or: (_other) => locator(kind, extra),
      count: async () => 0,
      isVisible: async () => (kind === "approvalDialogs" ? state.cardVisible : kind === "stop" ? state.streaming : false),
      textContent: async () => (kind === "approvalDialogs:pre" && state.card ? JSON.stringify(state.card.payload, null, 2) : ""),
      allTextContents: async () => (kind === "approvalButtons" && state.card ? state.card.buttons : []),
      all: async () => [],
      click: async () => {
        if (state.menuNeededClicks != null) {
          state.menuClicks += 1;
          if (state.menuClicks >= state.menuNeededClicks) state.menuVisible = true;
          return;
        }
        state.clicked.push(extra.name);
        state.cardVisible = false;
      },
      waitFor: async () => {},
      evaluate: async () => {},
      evaluateAll: async () => [],
    };
    return api;
  };
  const page = {
    url: () => url,
    bringToFront: async () => {},
    setDefaultTimeout() {},
    on() {},
    locator: (sel) => locator(sel.includes("停止") ? "stop" : sel),
    getByRole: (role, opts = {}) => locator(role === "dialog" ? "approvalDialogs" : role === "button" && opts.name ? "approvalButton" : "role", { name: typeof opts.name === "string" ? opts.name : undefined }),
    keyboard: {
      press: async (key) => {
        state.keys.push(key);
        if (key === "Escape") state.cardVisible = false;
      },
    },
    evaluate: async () => null,
  };
  // 「审批卡」这个定位器是 getByRole("dialog").filter({ has: page.getByRole("button", { name: 正则 }) })，
  // 之后卡内的钮是 dlg.getByRole("button", { name: 文案, exact: true })——把这一支单独标出来
  const dialogs = locator("approvalDialogs");
  dialogs.getByRole = (role, opts = {}) => locator(role === "button" && typeof opts.name === "string" ? "approvalButton" : "approvalButtons", { name: typeof opts.name === "string" ? opts.name : undefined });
  dialogs.filter = () => dialogs;
  dialogs.first = () => dialogs;
  dialogs.locator = (sel) => locator(`approvalDialogs:${sel}`);
  const plainGetByRole = page.getByRole;
  page.getByRole = (role, opts) => (role === "dialog" ? dialogs : plainGetByRole(role, opts));
  const context = { pages: () => [page], newCDPSession: async () => ({ send: async () => ({ data: "" }), detach: async () => {} }) };
  const browser = { contexts: () => [context], close: async () => {} };
  return { state, page, browser };
}

const CARD = {
  payload: { tool: "bash", summary: "echo E2E-APPROVAL-SELFTEST-123456", mode: "full-approve", origin: "jishu-tool-approval" },
  buttons: ["拒绝", "仅本次允许"],
};
let current = null;
chromium.connectOverCDP = async () => current.browser;

const { open } = await import("./lib-pw.mjs");
const settle = (p) => p.then((v) => ({ ok: true, v }), (e) => ({ ok: false, message: String(e?.message || e) }));

// T1 调试口上不是 jishu-hub → 拒绝附着
current = makeFake({ url: "https://example.com/" });
{
  const r = await settle(open({ log: () => {} }));
  check("T1 页面地址不是 jishu-hub → 拒绝附着", !r.ok && /拒绝附着/.test(r.message) && /example\.com/.test(r.message), brief(r));
}
// T2 是 jishu-hub（生产地址）→ 附着成功
current = makeFake({ url: "http://tauri.localhost/" });
let app;
{
  const r = await settle(open({ log: () => {} }));
  check("T2 页面地址是 tauri.localhost → 附着成功", r.ok);
  app = r.v;
  const dev = makeFake({ url: "http://localhost:1420/" });
  current = dev;
  const r2 = await settle(open({ log: () => {} }));
  check("T2b 页面地址是开发地址 → 附着成功", r2.ok);
}
// T3 默认值：没有审批卡，回合已结束 → 正常返回
current = makeFake({ url: "http://tauri.localhost/" });
app = (await settle(open({ log: () => {} }))).v;
{
  const r = await settle(app.waitTurn({ budgetMs: 3000, settleMs: 300 }));
  check("T3 默认 approvals：没有卡 → done，setting=false，button=null", r.ok && r.v.done === true && r.v.approvals.setting === false && r.v.approvals.button === null && r.v.approvals.clicked === 0);
}
// T4 默认值：出现审批卡 → 按 Esc 拒绝，回合结束后抛错
current = makeFake({ url: "http://tauri.localhost/", card: CARD });
app = (await settle(open({ log: () => {} }))).v;
{
  const before = app.approvalLog.length;
  const r = await settle(app.waitTurn({ budgetMs: 4000, settleMs: 300 }));
  const log = app.approvalLog.slice(before);
  check(
    "T4 默认 approvals：有卡 → 按 Esc 拒绝并抛错，报错带卡上的命令",
    !r.ok && /出现了 1 张审批卡/.test(r.message) && /按 Esc 拒绝/.test(r.message) && r.message.includes("E2E-APPROVAL-SELFTEST-123456"),
    brief(r),
  );
  check("T4b 审批日志记下这一下（Esc，by=waitTurn）", log.length === 1 && /Esc/.test(log[0].button) && log[0].by === "waitTurn" && log[0].settled === true);
}
// T5 "allow"：点「仅本次允许」，返回点了几次、哪个钮
current = makeFake({ url: "http://tauri.localhost/", card: CARD });
app = (await settle(open({ log: () => {} }))).v;
{
  const r = await settle(app.waitTurn({ budgetMs: 4000, settleMs: 300, approvals: "allow" }));
  const a = r.ok ? r.v.approvals : {};
  check(
    'T5 approvals="allow" → 点「仅本次允许」一次，返回 button / items',
    r.ok && a.clicked === 1 && a.button === "仅本次允许" && a.items.length === 1 && a.items[0].button === "仅本次允许" && a.items[0].tool === "bash" && a.items[0].inScope === true && !current.state.keys.includes("Escape"),
  );
}
// T6 "allow" + 放行范围：范围外的卡点「拒绝」
current = makeFake({ url: "http://tauri.localhost/", card: CARD });
app = (await settle(open({ log: () => {} }))).v;
{
  const r = await settle(app.waitTurn({ budgetMs: 4000, settleMs: 300, approvals: "allow", approveOnly: (c) => (c.summary || "").includes("别的命令") }));
  check('T6 "allow" + approveOnly 不匹配 → 点「拒绝」，inScope=false，不抛错', r.ok && r.v.approvals.clicked === 1 && r.v.approvals.items[0].button === "拒绝" && r.v.approvals.items[0].inScope === false && !current.state.keys.includes("Escape"));
}
// T7 "deny"
current = makeFake({ url: "http://tauri.localhost/", card: CARD });
app = (await settle(open({ log: () => {} }))).v;
{
  const r = await settle(app.waitTurn({ budgetMs: 4000, settleMs: 300, approvals: "deny" }));
  check('T7 approvals="deny" → 点「拒绝」', r.ok && r.v.approvals.button === "拒绝" && r.v.approvals.clicked === 1 && !current.state.keys.includes("Escape"));
}
// T8 「始终允许」不点
{
  const r = await settle(app.clickApproval("always"));
  check("T8 clickApproval(\"always\") → 抛错", !r.ok && /始终允许/.test(r.message), brief(r));
}
// T9 旧版的 true 不再被接受
{
  const r = await settle(app.waitTurn({ budgetMs: 1000, settleMs: 100, approvals: true }));
  check("T9 approvals=true（旧的自动放行）→ 直接抛错", !r.ok && /只能是 false/.test(r.message), brief(r));
  const r2 = await settle(app.waitIdle(100, 1000, { approvals: true }));
  check("T9b waitIdle 同样", !r2.ok && /只能是 false/.test(r2.message));
}
// T10 waitIdle 默认值遇到卡
current = makeFake({ url: "http://tauri.localhost/", card: CARD });
app = (await settle(open({ log: () => {} }))).v;
{
  const r = await settle(app.waitIdle(200, 3000));
  check("T10 waitIdle 默认值：有卡 → 按 Esc 拒绝并抛错", !r.ok && /等空闲期间出现了 1 张审批卡/.test(r.message), brief(r));
}
// T11 用例租约：超时后轮询等待下一轮退出、后续驱动调用立即抛错
current = makeFake({ url: "http://tauri.localhost/", streaming: true });
app = (await settle(open({ log: () => {} }))).v;
{
  const lease = app.forCase();
  const t0 = Date.now();
  const waiting = settle(lease.app.waitTurn({ budgetMs: 20000, settleMs: 100 }));
  setTimeout(() => lease.expire(), 300);
  const r = await waiting;
  const ms = Date.now() - t0;
  check("T11 租约 expire 后：正在进行的 waitTurn 在下一轮退出（用例已超时，等待终止）", !r.ok && /用例已超时，等待终止/.test(r.message) && ms < 4000, `${ms}ms`);
  // 租约过期后驱动方法是**同步**抛错（不是返回被拒绝的 Promise）——在 async 函数里一样会变成 rejection
  const attempt = (fn) => {
    try {
      return settle(Promise.resolve().then(fn));
    } catch (e) {
      return Promise.resolve({ ok: false, message: String(e?.message || e) });
    }
  };
  const after = await attempt(() => lease.app.sleep(1));
  check("T11b 租约 expire 后：再调任何驱动方法立即抛错", !after.ok && /用例已超时，后续操作不再执行/.test(after.message) && lease.alive() === false);
  const again = await attempt(() => lease.app.waitTurn({ budgetMs: 1000, settleMs: 100 }));
  check("T11c 新的等待也立即抛错", !again.ok && /后续操作不再执行/.test(again.message));
  const fresh = app.forCase();
  const ok = await settle(fresh.app.waitIdle(100, 2000));
  check("T11d 新用例拿到的是新租约，照常可用", ok.ok && ok.v.idle === false); // 回合一直在跑（streaming=true）→ 等满时限返回 idle:false，不抛「超时」
}
// T12 清残留弹层遇到审批卡：按 Esc 拒绝并记日志、返回的文本以 [审批卡] 开头
current = makeFake({ url: "http://tauri.localhost/", card: CARD });
app = (await settle(open({ log: () => {} }))).v;
{
  // cancelResidualDialog 在卡收起后会去 getByRole("dialog").first().isVisible()——假页面里卡收起后为 false
  const before = app.approvalLog.length;
  const text = await app.cancelResidualDialog();
  const log = app.approvalLog.slice(before);
  check("T12 cancelResidualDialog 遇到审批卡 → Esc 拒绝、记日志、返回 [审批卡] 开头", /^\[审批卡\]/.test(String(text)) && log.length === 1 && log[0].by === "cancelResidualDialog", String(text).slice(0, 60));
}
// T13 用例视图里的 waitSessionResolved 不传参数：「用例是否还活着」要放进第二个参数，不能占用「超时时长」那一位
//（修前被追加成第一个参数 → 截止时刻 NaN → 一轮不跑就报「会话 id 未解析」，用例以为解析超时——原先由一个
// 只传运行号的轮询等待首跑实跑踩到，那个等待已随任务实现移除，按位置放的约定由这里继续守）
{
  current = makeFake({ url: "http://tauri.localhost/" });
  app = (await settle(open({ log: () => {} }))).v;
  const lease = app.forCase();
  const t0 = Date.now();
  const waiting = settle(lease.app.waitSessionResolved());
  // 等待期间用例超时：下一轮循环里终止（假页面的会话头始终是空，解析不了）
  setTimeout(() => lease.expire(), 300);
  const r = await waiting;
  const ms = Date.now() - t0;
  check("T13 用例视图里 waitSessionResolved()：等待期间用例超时 → 下一轮循环里终止", !r.ok && /用例已超时，等待终止/.test(r.message) && ms < 3000, `${ms}ms ${brief(r)}`);
  // 超时时长照常生效：不经用例视图、只给 300 毫秒 → 等满后按「未解析」报错（不是立刻报）
  const t1 = Date.now();
  const plain = await settle(app.waitSessionResolved(300));
  const ms1 = Date.now() - t1;
  check("T13b 超时时长照常生效（300 毫秒后报会话 id 未解析）", !plain.ok && /300ms 内未解析/.test(plain.message) && ms1 >= 300, `${ms1}ms ${brief(plain)}`);
}
// T15 clickUntil（S-R3-1 的通道修复）：吃点击场景下点一次菜单不出，点了核效果、不达成就重点
{
  current = makeFake({ url: "http://tauri.localhost/", menuNeededClicks: 3 });
  app = (await settle(open({ log: () => {} }))).v;
  const page15 = current.page;
  const r = await settle(
    app.clickUntil(
      () => page15.locator("[data-session-overflow] > button"),
      () => Promise.resolve(current.state.menuVisible),
      { label: "点开「…」菜单" },
    ),
  );
  check("T15 吃点击对照：前两轮点击落上但菜单不出，clickUntil 第三轮点出效果并报轮数", r.ok && r.v.rounds === 3 && current.state.menuClicks === 3, brief(r));
  // 永远点不出效果：耗尽轮数抛错，报错带轮数与每轮现场
  current = makeFake({ url: "http://tauri.localhost/", menuNeededClicks: 99 });
  app = (await settle(open({ log: () => {} }))).v;
  const page15b = current.page;
  const r2 = await settle(
    app.clickUntil(
      () => page15b.locator("[data-session-overflow] > button"),
      () => Promise.resolve(current.state.menuVisible),
      { rounds: 2, probeMs: 200, gapMs: 10, label: "点开「…」菜单" },
    ),
  );
  check("T15b 点了两轮没点出效果 → 报错带轮数与两轮现场（落上没效果）", !r2.ok && /点了 2 轮没点出效果/.test(r2.message) && /第1轮点击落上但效果没出现/.test(r2.message) && /第2轮点击落上但效果没出现/.test(r2.message), brief(r2));
  // 点击本身没落上（定位不到）：报错带「没落上」现场
  current = makeFake({ url: "http://tauri.localhost/" });
  app = (await settle(open({ log: () => {} }))).v;
  const r3 = await settle(
    app.clickUntil(
      () => { throw new Error("element not found"); },
      () => Promise.resolve(false),
      { rounds: 2, probeMs: 100, gapMs: 10, label: "点开菜单" },
    ),
  );
  check("T15c 定位器本身拋错 → 报错带「点击没落上」现场，不吞定位错误", !r3.ok && /点了 2 轮没点出效果/.test(r3.message) && /第1轮点击没落上/.test(r3.message), brief(r3));
}
// T14 start.mjs --dead-bridge-shim 造的假快捷方式：要是产品认得出的那一种「快捷方式在、要运行的脚本不在」
//（产品读法：最后一个 `"%dp0%\…"` 引用 = 要运行的脚本，核对它在不在；找桥接程序 = where 的输出里第一个 .cmd）
{
  const { deadBridgeShimText, shimTargetRelativeTo, withDirFirstOnPath, DEAD_SHIM_TARGET } = await import("./start.mjs");
  const text = deadBridgeShimText();
  const target = shimTargetRelativeTo(text);
  check("T14 假快捷方式按产品的读法读得出要运行的脚本，且就是 npm 装包留下的那个", target === DEAD_SHIM_TARGET && /^node_modules\\@agentclientprotocol\\claude-agent-acp\\/.test(String(target)), String(target));
  const refs = text.match(/"%dp0%\\/g) || [];
  check("T14b 快捷方式里有两处 %dp0% 引用（先 node.exe、后脚本）——读最后一处才对", refs.length === 2 && text.indexOf('"%dp0%\\node.exe"') < text.lastIndexOf('"%dp0%\\') && text.trimEnd().endsWith('%*'));
  const merged = withDirFirstOnPath("C:\\a;D:\\b", "D:\\x");
  check("T14c PATH 合并：目录排最前，其余原样保留", merged === "D:\\x;C:\\a;D:\\b", merged);
  const deduped = withDirFirstOnPath("C:\\A\\;d:\\x;", "D:\\x");
  check(
    "T14d PATH 合并：同一个目录的别的写法（大小写不同）不再重复，别的条目原样保留（末尾斜杠、末尾空项）；PATH 没有时只有它",
    deduped === "D:\\x;C:\\A\\" && withDirFirstOnPath(undefined, "D:\\x") === "D:\\x",
    deduped,
  );
  if (process.platform === "win32") {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { execFile } = await import("node:child_process");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jishu-e2e-deadshim-"));
    try {
      const shim = path.join(dir, "claude-agent-acp.cmd");
      fs.writeFileSync(shim, text);
      const where = () =>
        new Promise((resolve) => {
          // 与启动时同一个办法：各种写法的 PATH 先清掉，再放排好序的那一份
          const env = { ...process.env };
          for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
          env.PATH = withDirFirstOnPath(process.env.PATH ?? process.env.Path, dir);
          execFile("where", ["claude-agent-acp"], { env, encoding: "utf8", windowsHide: true }, (err, stdout) =>
            resolve(err && typeof err.code !== "number" ? [] : String(stdout).split(/\r?\n/).map((l) => l.trim()).filter(Boolean)),
          );
        });
      const lines = await where();
      // 产品取 where 输出里第一个 .cmd：必须是刚写的那一个（排在真装着的桥接程序前面）
      const firstCmd = lines.find((l) => /\.cmd$/i.test(l)) ?? "";
      check("T14e 带着 PATH 前置的目录跑 where：第一个 .cmd 是假快捷方式（在真装着的那个前面）", firstCmd.toLowerCase() === shim.toLowerCase(), `${firstCmd}｜共 ${lines.length} 行`);
      check("T14f 假快捷方式要运行的脚本确实不在（产品据此按「没装」处理）", !fs.existsSync(path.join(dir, target)));
    } finally {
      safeRemoveSync(dir, { roots: [os.tmpdir()], origin: "e2e selftest-lib 临时目录", permanent: true });
    }
  }
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n== lib-pw 离线自测：${results.length - failed} 过 · ${failed} 败`);
process.exit(failed ? 1 : 0);
