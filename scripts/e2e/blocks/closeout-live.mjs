/**
 * 积木：v0.10.0 收口批·真实路径（编号前缀 SK；要模型或改真实环境）。对应
 * docs/v0.10.0/收口批/tests/06-测试清单.md 第三节。界面层（不要模型）的几条在 closeout.mjs。
 *
 * - SK-CG-3  删会话立即停引擎（缺陷 C1）：空闲的会话、回合进行中的会话各删一次，引擎进程 3 秒内退出
 * - SK-CM-1  待核查项 T2：真实模型长输出的步骤生成中点「打断」，连做 5 次
 * - SK-CM-2  缺陷 C4：步骤卡住 → 分派者处置选「打断并继续」（真实模型）
 * - SK-CM-3  托盘态下指挥台任务继续推进（CM-1）
 * - SK-CM-4  有指挥台任务时从托盘请求退出 → 退出弹窗要让人看得见（CP-5）
 * - SK-CM-5  指挥台任务的思考等级不继承别的会话（CM-2）
 * - SK-CM-6a / SK-CM-6b  D17-A：关内置扩展 →（重启开发实例）→ 仍关 → 再开恢复；做完恢复并逐项核对
 *
 * 纪律同别的积木：只走用户能走的路，CDP 只调读命令。写命令的例外，各自写明理由：
 * - `add_project`（SK-CM-1/2/3/4/5 的一次性项目）：系统目录选择框自动化驱动不了，界面「添加项目」
 *   选完目录后调的就是同一条；
 * - `request_quit`（SK-CM-4）：托盘菜单自动化点不到；托盘「退出」调的就是这同一个后端函数
 *   （window_lifecycle::request_quit）。调之前先确认确有步骤在跑——没有在跑的东西时它会直接退出程序。
 * 窗口藏进托盘后用 user32 把窗口叫回来（开发实例没有单实例，不能再启动一次叫回来）——只是收尾动作，
 * 不作为验证对象。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, runPowerShell } from "../lib-pw.mjs";
import {
  createDisposableProject, findSessionFilesById, listSessions, openManage, settleWorkspace, sidebarRows, twoStep,
} from "./common-v0100.mjs";
import {
  ccPage, ccRestore, createTask, ENDED, entryButton, enterStepSession, openCommand, selectTask, setCommandCenterSettings, taskDetail,
  timeline, waitTask,
} from "./command-center.mjs";
import { buildWindow, buildWindowVisible, closeBuildWindow, withWindow } from "./v0100-experience.mjs";
import { restoreAccessMode } from "../kit.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nonce = () => String(Date.now()).slice(-6);
const firstLine = (e) => String(e?.message ?? e).split("\n")[0].slice(0, 200);
/** 会弹审批的档位（与 approval 场景包同序：先「变更前审批」，没有就「智能审批」）。 */
const APPROVE_MODES = ["变更前审批", "智能审批"];

// ── 会话 ──

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

/**
 * 按会话独有的那段文字（needle）在落盘文件里认出完整会话号：相近时间建的会话前 8 位会重复，
 * 光靠短号认不准。文件在首条消息落盘之后才有，最多等 budgetMs。
 */
async function resolveSessionByMark(ctx, shortId, needle, sinceMs, budgetMs = 30000) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    for (const file of findSessionFilesById(shortId, sinceMs)) {
      let content = "";
      try {
        content = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      if (content.includes(needle)) return { fullId: UUID_RE.exec(path.basename(file))?.[0] ?? null, file };
    }
    await sleep(500);
  }
  return null;
}

/**
 * 侧栏里找到 needle 这一个会话并点开。行的身份只认点开之后：会话头的 8 位短号对得上，且页面上看得到
 * 这条会话独有的一段文字（相近时间建的会话短号会重复）。返回行号，找不到返回 -1。
 */
async function openSessionRowByNeedle(ctx, shortId, needle, { limit = 8, trace } = {}) {
  const { app, page } = ctx;
  const rows = sidebarRows(app);
  // 刚切项目时清单还在加载：等它出来再数——否则数到 0 行，一行没点就返回「没找到」
  await rows.first().waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
  const total = await rows.count();
  for (let i = 0; i < Math.min(total, limit); i++) {
    await rows.nth(i).click();
    for (let k = 0; k < 16; k++) {
      const head = await app.sessionHeader();
      if (head?.id === shortId) {
        const seen = await page.evaluate((n) => (document.body.innerText || "").includes(n), needle);
        if (seen) return i;
        trace?.push(`${i}:短号对上、独有文字没见到`);
        break;
      }
      if (k === 15) trace?.push(`${i}:会话头 ${head?.id ?? "(无)"}`);
      await sleep(250);
    }
  }
  return -1;
}

/** 「发现未注册的智能体扩展」提示卡：扩展目录里有没登记的 .ts 就会弹。点「稍后处理」关掉（不写任何记录），
 *  返回它列出的文件——关掉的随包扩展如果只摘了登记、文件还留着，重启后就会被当成新扩展再问一遍。 */
async function dismissExtensionImportPrompt(ctx) {
  const { page } = ctx;
  const card = page.locator("div.fixed.inset-0").filter({ hasText: /发现新智能体扩展|发现 \d+ 个未注册的智能体扩展/ }).first();
  if (!(await card.isVisible().catch(() => false))) return [];
  const files = ((await card.textContent()) || "").match(/[A-Za-z]:\\[^\s]+\.ts/g) ?? [];
  await ctx.shot(`SK-CM-6-重启后把关掉的扩展当新扩展再问-${nonce()}`);
  await card.getByRole("button", { name: "稍后处理", exact: true }).click();
  await expect(card).toHaveCount(0, { timeout: 5000 });
  return files;
}

/** 等会话头出现（新会话的第一回合里先是临时号，解析之后才有 8 位短号）。 */
async function waitSessionHead(ctx, budgetMs = 20000) {
  const { app } = ctx;
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    const head = await app.sessionHeader();
    if (head) return head;
    await sleep(400);
  }
  return null;
}

/**
 * 经界面删掉这一个会话（右键 →「删除会话」→ 确认）。点「确认」之前调一次 onConfirm（用来起计时）。
 * 删不掉返回原因，不抛错。
 */
async function deleteSessionTimed(ctx, { fullId, needle }, onConfirm) {
  const { app, page } = ctx;
  const short = fullId.slice(0, 8);
  if (!(await listSessions(ctx)).some((s) => s.id === fullId)) return { deleted: true, note: "会话已不在清单里" };
  const rows = sidebarRows(app);
  const row = await openSessionRowByNeedle(ctx, short, needle);
  if (row < 0) return { deleted: false, note: `侧栏里点不到这个会话（短号 ${short}）` };
  const rowTitle = ((await rows.nth(row).locator("span.truncate[title]").first().getAttribute("title")) || "").trim();
  await rows.nth(row).click({ button: "right" });
  await page.getByRole("menuitem", { name: "删除会话", exact: true }).click();
  const dlg = page.getByRole("dialog").filter({ hasText: "删除会话" });
  await expect(dlg).toBeVisible({ timeout: 5000 });
  // 弹窗里写的是这个会话的名字（「…」里面那一段）：必须是刚才那一行的标题
  const named = /「([^」]+)」/.exec((await dlg.textContent()) || "")?.[1] ?? "";
  if (!named || (named !== rowTitle && named !== short)) {
    await dlg.getByRole("button", { name: "取消", exact: true }).click();
    return { deleted: false, note: `确认弹窗里写的不是这个会话的名字（弹窗「${named}」、侧栏「${rowTitle}」）` };
  }
  await onConfirm?.();
  await dlg.getByRole("button", { name: "确认", exact: true }).click();
  await expect(dlg).toBeHidden({ timeout: 8000 });
  await sleep(800);
  const gone = !(await listSessions(ctx)).some((s) => s.id === fullId);
  return { deleted: gone, note: gone ? "" : "点了确认，清单里这个会话还在" };
}

// ── 引擎进程 ──

/** 开发实例的日志文件（环境变量 JISHU_E2E_DEV_LOG）：新会话的引擎进程号从这里认——
 *  接管预热池的进程命令行里没有会话号，只能看启动 / 接管那一刻记下的进程号。 */
const devLog = () => process.env.JISHU_E2E_DEV_LOG || "";
const logSize = () => (devLog() && fs.existsSync(devLog()) ? fs.statSync(devLog()).size : 0);
const logSince = (offset) => (devLog() ? fs.readFileSync(devLog()).subarray(offset).toString("utf8") : "");

/** offset 之后日志里记的第一个新会话引擎进程号（接管预热池 / 新起进程两种写法）。 */
function enginePidFromLog(offset) {
  const text = logSince(offset);
  const m = text.match(/\[preconnect\] takeover pid Some\((\d+)\) for new session/) || text.match(/Spawning PiRPC session: [^\n]*?pid=(\d+)/);
  return m ? Number(m[1]) : null;
}

/** 所有引擎进程（jishu-engine.exe 跑 cli.js --mode rpc；改名前的 node.exe、以及没有内置运行时时 PATH 上的 node 也认——
 *  v0.10.1 需求3）：进程号、命令行里的会话号（预热池的没有）、子进程。 */
async function engineSnapshot() {
  const script = `
$all = Get-CimInstance Win32_Process
$byParent = @{}
foreach ($p in $all) { $k = [string]$p.ParentProcessId; if (-not $byParent.ContainsKey($k)) { $byParent[$k] = @() }; $byParent[$k] += $p }
$rows = @(foreach ($e in ($all | Where-Object { $_.Name -in @('jishu-engine.exe','node.exe') -and $_.CommandLine -like '*cli.js*' -and $_.CommandLine -like '*--mode rpc*' })) {
  $sid = ''
  if ($e.CommandLine -match '--session-id\\s+([^\\s"]+)') { $sid = $Matches[1] }
  $kids = @($byParent[[string]$e.ProcessId] | ForEach-Object { "$($_.Name)#$($_.ProcessId)" })
  [pscustomobject]@{ pid = [int]$e.ProcessId; ppid = [int]$e.ParentProcessId; sid = $sid; exe = $e.ExecutablePath; name = $e.Name; kids = ($kids -join ',') }
})
if ($rows.Count -eq 0) { Write-Output '[]' } else { $rows | ConvertTo-Json -Compress }
`;
  const out = await runPowerShell(script).catch(() => "[]");
  try {
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

/** 等这些进程全部退出，最多 budgetMs；每 100ms 看一次。返回 { gone, ms, left }。 */
async function waitPidsGone(pids, budgetMs) {
  const out = await runPowerShell(`
$t0 = Get-Date
$targets = @(${pids.join(",")})
while (((Get-Date) - $t0).TotalMilliseconds -lt ${budgetMs}) {
  $alive = @(Get-Process -Id $targets -ErrorAction SilentlyContinue)
  if ($alive.Count -eq 0) { break }
  Start-Sleep -Milliseconds 100
}
$alive = @(Get-Process -Id $targets -ErrorAction SilentlyContinue)
Write-Output ('gone=' + ($alive.Count -eq 0) + ' ms=' + [int]((Get-Date) - $t0).TotalMilliseconds + ' left=' + (($alive | ForEach-Object { $_.Id }) -join ','))
`);
  const m = /gone=(True|False) ms=(\d+) left=([\d,]*)/.exec(out);
  return m ? { gone: m[1] === "True", ms: Number(m[2]), left: m[3] ? m[3].split(",").map(Number) : [] } : { gone: null, ms: null, left: [] };
}

// ── 访问权限档位（造一次「需要确认」的命令执行） ──

/** 切到会弹审批的档位（变更前审批，没有就智能审批）。运行前的档位记进 ctx.state.accessRestore，restore 调回。 */
async function ensureApproveMode(ctx) {
  const { app, page } = ctx;
  await settleWorkspace(ctx);
  const access = await app.accessMode();
  if (!access.switchable) ctx.skip(`当前智能体不支持切换访问权限档位（触发钮：${access.label || "找不到"}）——造不出「需要确认」的操作`);
  let before = await app.readToolMode();
  if (before.provider !== "hub_tool_mode") ctx.skip(`当前智能体的权限档位不由 Hub 的工具模式提供（提供方：${before.provider ?? "无"}）`);
  const trigger = page.locator('button[title="访问权限"]').first();
  await expect(trigger).toBeEnabled({ timeout: 30000 });
  const options = await app.accessModeOptions();
  const label = APPROVE_MODES.find((c) => options.includes(c));
  if (!label) ctx.skip(`权限菜单里没有会弹审批的档位（菜单：${options.join("、") || "读不到"}）`);
  const modes = before.modes ?? [];
  const value = modes[options.indexOf(label)] ?? null;
  // 触发钮文案在后端读回之前是占位的「完全访问」：等它和后端对上
  const labelOf = (mode) => (modes.includes(mode) ? options[modes.indexOf(mode)] : null);
  let shown = "";
  for (let i = 0; i < 40; i++) {
    before = await app.readToolMode();
    shown = (await app.accessMode()).label;
    const want = labelOf(before.mode);
    if ((want && shown === want) || (!want && shown)) break;
    await sleep(500);
  }
  if (before.effective === value) return { label, switched: false };
  ctx.state.accessRestore = { fromLabel: shown, fromMode: before.mode, fromEffective: before.effective, fromToolApproval: before.toolApproval };
  await app.setAccessMode(label);
  for (let i = 0; i < 40 && (await app.readToolMode()).effective !== value; i++) await sleep(500);
  if ((await app.readToolMode()).effective !== value) ctx.skip(`点了「${label}」后后端没有切过去（读回 ${(await app.readToolMode()).effective}）`);
  return { label, switched: true };
}

/**
 * 新对话里让智能体跑一条 echo（审批档位下应当先弹确认卡）。返回 { card: 弹了几张, items }。
 * 卡一律点「拒绝」（不放行）；模型不可用时 skip。
 */
async function probeApproval(ctx, tag) {
  const { app } = ctx;
  await settleWorkspace(ctx);
  await app.closeGuideCards();
  await app.newConversation();
  const mark = `${tag}${nonce()}`;
  await app.send(`用命令行工具执行这一条命令，除了它不要做任何别的事；命令被拒绝或跑完之后只回复一个字：好。命令：echo ${mark}`);
  if (!(await app.awaitTurnStart(30000))) ctx.skip(`模型不可用：30 秒内回合未启动（${tag}）`);
  const r = await app.waitTurn({ budgetMs: 180000, approvals: "deny" });
  return { card: r.approvals.clicked, items: r.approvals.items.map((i) => ({ tool: i.tool, summary: i.summary })), done: r.done };
}

// ── 内置扩展开关（SK-CM-6） ──

const EXT_ID = "hub-ext.tool-approval";
const EXT_REL = "extensions/jishu-tool-approval.ts";
const agentDir = () => path.join(os.homedir(), ".jishu-agent", "agent");
const readJsonSafe = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};
/** 「工具审批」这件随包扩展在两本账上的状态（只读；settings.json 只取 extensions 一项，别的内容不读进来）。 */
function extState() {
  const settings = readJsonSafe(path.join(agentDir(), "settings.json"));
  const plugins = readJsonSafe(path.join(os.homedir(), ".jishu-hub", "plugins.json"));
  const ext = Array.isArray(settings?.extensions) ? settings.extensions : null;
  return {
    fileExists: fs.existsSync(path.join(agentDir(), EXT_REL)),
    registered: ext === null ? null : ext.some((e) => typeof e === "string" && e.replace(/\\/g, "/").endsWith(EXT_REL)),
    disabled: Array.isArray(plugins?.disabled) && plugins.disabled.includes(EXT_ID),
  };
}

/** 插件中心里把「工具审批」拨到 enabled（关的时候确认弹窗点「仍然关闭」），读回开关状态。 */
async function setToolApprovalGui(ctx, enabled) {
  const { page } = ctx;
  await openManage(ctx);
  await ctx.app.navClick(page.getByRole("button", { name: /^(插件中心|Plugins)$/ }).first(), { sig: "插件" });
  // 插件中心记着你上次停在哪个分类（本地存储里存着，别的用例会把它留在「自定义与外观」）；「工具审批」在「核心引擎」里，
  // 不先点回去页面上根本没有这张卡（2026-12-11 集中测试时因此 20 秒等不到）。
  await page.getByRole("button", { name: /^(核心引擎|Core engines?)/ }).first().click();
  await expect(page.locator(`[data-plugin-card="${EXT_ID}"]`)).toBeVisible({ timeout: 20000 });
  const card = page.locator(`[data-plugin-card="${EXT_ID}"]`);
  const switchBtn = card.getByRole("switch");
  await expect(switchBtn).toBeEnabled({ timeout: 15000 });
  if ((await switchBtn.getAttribute("aria-checked")) === String(enabled)) return { changed: false };
  await switchBtn.click();
  if (!enabled) {
    const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog")).first();
    await expect(dialog).toBeVisible({ timeout: 5000 });
    await ctx.shot(`SK-CM-6-关闭确认-${nonce()}`);
    await dialog.getByRole("button", { name: /^(仍然关闭|Turn off anyway)$/ }).click();
    await expect(dialog).toBeHidden({ timeout: 8000 });
  }
  await expect(switchBtn).toHaveAttribute("aria-checked", String(enabled), { timeout: 15000 });
  return { changed: true };
}

// ── 指挥台 ──

const getTask = (ctx, id) => ctx.app.invoke("command_center_get_task", { taskId: id });
const stepCard = (ctx, stepId) => ccPage(ctx).locator(`li[data-step-id="${stepId}"]`);
const thinkingLabel = async (page) =>
  (await page.locator('button[aria-label="思考深度"], button[aria-label="Thinking depth"]').first().textContent()).replace(/\s+/g, "").trim();
/** 两步小任务（一次性项目里建两个文件）。 */
const smallGoal = (proj) =>
  `只在项目「${proj.name}」里操作（项目根目录：${proj.dir}）。第一步：用写文件工具创建 a.txt，内容一行 a。第二步：用写文件工具创建 b.txt，内容一行 b。两步都做完就结束，不要调用别的工具，不要向我提问。`;
/** 托盘用例的任务：第一步故意跑满一分钟（远低于「疑似卡住」默认的 10 分钟），好让窗口在它跑的时候缩进托盘；第二步必须等第一步结束。 */
const trayGoal = (proj) =>
  `只在项目「${proj.name}」里操作（项目根目录：${proj.dir}）。两步，第二步必须等第一步结束后才做。第一步：用 powershell 工具前台执行 Start-Sleep -Seconds 60，等它自己返回（不要放后台、不要设超时、不要换命令）。第二步：命令结束后用写文件工具创建 a.txt，内容一行 a。两步都做完就结束，不要调用别的工具，不要向我提问。`;

/** 一次性项目：经「手动添加清单」那条路登记（add_project——理由见文件头）。项目留着不删（用户裁决：测试数据不要清理）。 */
async function registerQuickProject(ctx, prefix) {
  const { app } = ctx;
  const home = await app.currentProjectName().catch(() => "");
  if (home && !/^e2e-/.test(home)) ctx.state.ccHomeProject ??= home;
  const agents = (await app.invoke("agent_list_statuses").catch(() => [])) || [];
  const agentId = agents.find((a) => a.id !== "jishu-self" && a.health?.installed)?.id ?? null;
  if (!agentId) ctx.skip("没有别的已安装智能体，登记不了一次性项目（内置智能体的添加项目要等第一条会话记录）");
  const proj = createDisposableProject(prefix);
  await app.invoke("add_project", { agentId, path: proj.dir });
  (ctx.state.skProjects ??= []).push(proj);
  return proj;
}

/** 等某个任务出现「执行中且已有会话」的步骤；没有返回 null。 */
async function waitStepRunning(ctx, taskId, budgetMs = 600000) {
  const { detail } = await waitTask(ctx, taskId, (d) => d.steps.some((s) => s.status === "running" && s.session_id) || ENDED.includes(d.task.status), { budgetMs });
  return { detail, step: detail.steps.find((s) => s.status === "running" && s.session_id) ?? null };
}

/** 经插件中心「任务指挥台」卡把「疑似卡住」阈值改成 minutes 分钟。运行前的设置记进 ctx.state.ccSettings，ccRestore 调回。 */
const setStuckMinutes = (ctx, minutes) => setCommandCenterSettings(ctx, { stuck: minutes });

/** 等执行者真的在往外吐内容：停止钮亮着，且流式气泡的文字比上一次采样长了一段。 */
async function waitOutputFlowing(ctx, budgetMs) {
  const { page } = ctx;
  const stop = page.locator('button[title="停止"]:not([disabled])').first();
  const measure = () =>
    page.evaluate(() => {
      const stream = document.querySelector("[data-message-stream]");
      return ((stream ? stream.textContent : document.body.innerText) || "").length;
    });
  const start = Date.now();
  const deadline = start + budgetMs;
  let last = -1;
  while (Date.now() < deadline) {
    if (await stop.isVisible().catch(() => false)) {
      const len = await measure();
      if (last >= 0 && len > last + 40) return { flowing: true, chars: len, waitedMs: Date.now() - start };
      last = len;
    }
    await sleep(300);
  }
  return { flowing: false, chars: Math.max(last, 0), waitedMs: budgetMs };
}

/**
 * 把藏起来的主窗口叫回来（user32 ShowWindow + SetForegroundWindow）——开发实例没有单实例，只能这样收尾。
 * 调用之后核对窗口真的可见了，没可见就抛错：此前只打印一句 shown，窗口其实没回来也报「成功」
 * （run.mjs 以 windowsHide 启动 PowerShell，这个进程的第一次 ShowWindow 会被启动参数顶掉——
 * 所以先空调一次，再真调；收口批 SK-CM-3 第一次跑就是这样「叫回来了」却一直不可见）。
 * 导出给 v0.10.1 的托盘场景包（blocks/tray.mjs）用。
 */
export const showBuildWindow = async (ctx, hwnd) => {
  const out = await withWindow(
    ctx,
    hwnd,
    `Add-Type @"
using System; using System.Runtime.InteropServices;
public class W2 { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h); }
"@
[void][W2]::ShowWindow($h, 5); [void][W2]::ShowWindow($h, 5); [void][W2]::SetForegroundWindow($h); Start-Sleep -Milliseconds 300; Write-Output ('visible=' + [W2]::IsWindowVisible($h))`,
  );
  if (!/visible=True/i.test(out)) throw new Error(`窗口 ${hwnd} 没能叫回来（ShowWindow 之后仍不可见）：${firstLine(out)}`);
  return out;
};

/** 像用户点 × 一样把窗口缩进托盘：首次关闭弹窗里不勾「记住」、选「最小化到托盘」（不改用户的设置）。 */
export async function hideToTray(ctx, hwnd) {
  const { page } = ctx;
  await closeBuildWindow(ctx, hwnd);
  const dialog = page.locator("[data-close-dialog]");
  await expect(dialog).toBeVisible({ timeout: 10000 });
  const remember = page.locator("[data-close-remember]");
  if (await remember.isChecked()) await remember.uncheck();
  expect(await remember.isChecked()).toBe(false);
  await dialog.locator('[data-close-choice="tray"]').click();
  await expect(dialog).toHaveCount(0, { timeout: 8000 });
  await expect.poll(async () => (await buildWindow(ctx))?.visible, { timeout: 10000 }).toBe(false);
}

const restoreWindowAndCommandCenter = async (ctx) => {
  const win = await buildWindow(ctx);
  if (win && !win.visible) await showBuildWindow(ctx, win.hwnd).catch(() => {});
  return ccRestore(ctx).then((r) => r.还原 ?? "指挥台无需还原", (e) => `指挥台收尾没做成：${firstLine(e)}`);
};

export const closeoutLiveCases = [
  {
    id: "SK-CG-3",
    name: "C1 删会话立即停引擎：空闲的会话、回合进行中的会话各删一次，引擎进程 3 秒内退出",
    feature: "会话右键菜单「删除会话」",
    steps: "新对话发一条消息 → 从开发实例日志认出这个会话的引擎进程号 → ① 等回合结束（空闲）再删；② 长输出进行中删 → 从点「确认」起计时，看引擎进程（连同它的子进程）多久退出",
    expect: "两种情况：引擎进程 3 秒内消失（不等 10 分钟空闲回收）、它的子进程不残留；会话文件已删、清单里没了、落点是新空会话；后端日志有「[session-delete] 停引擎」",
    needs: "model",
    timeoutMs: 600000,
    run: async (ctx) => {
      const { app } = ctx;
      if (!devLog()) ctx.skip("没有 JISHU_E2E_DEV_LOG（开发实例的日志文件）——认不出哪个引擎进程属于测试会话");
      await settleWorkspace(ctx);
      const results = {};
      for (const mode of ["idle", "running"]) {
        await app.closeGuideCards();
        await app.newConversation();
        const needle = `SKCG3-${nonce()}`;
        const offset = logSize();
        const sinceMs = Date.now() - 5000;
        const prompt =
          mode === "idle"
            ? `不要调用任何工具，只回复两个字：收到 ${needle}`
            : `不要调用任何工具。从 1 数到 900，每行一个数字，只输出数字。${needle}`;
        await app.send(prompt);
        if (!(await app.awaitTurnStart(30000))) ctx.skip(`模型不可用：30 秒内回合未启动（${mode}）`);
        let pid = null;
        for (let i = 0; i < 30 && !pid; i++) {
          pid = enginePidFromLog(offset);
          if (!pid) await sleep(300);
        }
        if (!pid) ctx.skip(`开发实例日志里没有记下这个新会话的引擎进程号（${mode}）`);
        const head = await waitSessionHead(ctx);
        // 相近时间建的会话前 8 位会重复：完整会话号按这条会话独有的那段文字在落盘文件里认
        const resolved = head ? await resolveSessionByMark(ctx, head.id, needle, sinceMs) : null;
        const fullId = resolved?.fullId ?? null;
        if (!fullId) ctx.skip(`认不出刚建的会话（会话头 ${JSON.stringify(head)}）`);
        const snap = (await engineSnapshot()).find((e) => e.pid === pid);
        if (!snap) ctx.skip(`日志里记的引擎进程 ${pid} 已经不在了（${mode}）`);
        const family = [pid, ...snap.kids.split(",").filter(Boolean).map((s) => Number(s.split("#")[1]))];
        if (mode === "idle") {
          await app.waitTurn({ budgetMs: 120000 });
          await sleep(1500);
          const alive = await waitPidsGone([pid], 0);
          if (alive.gone === true) ctx.skip("回合结束后引擎进程已经自己退了——「空闲会话占着进程」的前提不成立");
        }
        const logOffset = logSize();
        let waiting = null;
        let tConfirm = 0;
        const r = await deleteSessionTimed(ctx, { fullId, needle }, () => {
          tConfirm = Date.now();
          waiting = waitPidsGone(family, 15000);
        });
        const gone = (await waiting) ?? { gone: null, ms: null, left: [] };
        const upperMs = tConfirm ? Date.now() - tConfirm : null;
        const later = gone.gone ? { gone: true, left: [] } : await waitPidsGone(family, 0);
        const facts = {
          mode,
          session: fullId.slice(0, 8),
          engine: `${snap.name || path.basename(snap.exe || "")} pid ${pid}${snap.sid ? `（命令行带会话号）` : "（接管预热池，命令行不带会话号）"}`,
          children: snap.kids,
          deleted: r.deleted,
          note: r.note,
          processesGoneWithin3s: (gone.gone === true && gone.ms <= 3000) || (upperMs !== null && upperMs <= 3000),
          processesGone: later.gone === true,
          goneMs: gone.ms,
          goneUpperMs: upperMs,
          leftAfter15s: later.left,
          sessionFileGone: findSessionFilesById(fullId).length === 0,
          stillListed: (await listSessions(ctx)).some((s) => s.id === fullId),
          landedOnNewChat: (await app.sessionHeader()) === null && (await app.composer().isVisible().catch(() => false)),
          logLines: logSince(logOffset)
            .split("\n")
            .filter((l) => l.includes("[session-delete]"))
            .map((l) => l.replace(/^\[[^\]]+\]\[[^\]]+\]\[[^\]]+\]\[\w+\] /, ""))
            .slice(0, 4),
        };
        results[mode] = facts;
        await ctx.shot(`SK-CG-3-${mode === "idle" ? "空闲会话" : "回合进行中"}-删除后`);
      }
      ctx.app.log(`SK-CG-3 事实：${JSON.stringify(results)}`);
      const bad = [];
      for (const [mode, f] of Object.entries(results)) {
        if (!f.deleted) bad.push(`${mode}：会话没删掉（${f.note}）`);
        if (!f.processesGone) bad.push(`${mode}：删完 15 秒引擎进程还在（剩下 ${f.leftAfter15s.join(",")}）`);
        else if (!f.processesGoneWithin3s) bad.push(`${mode}：引擎进程超过 3 秒才退出（${f.goneMs}ms）`);
        if (f.leftAfter15s.length) bad.push(`${mode}：引擎的子进程还在（${f.leftAfter15s.join(",")}）`);
        if (!f.sessionFileGone) bad.push(`${mode}：会话文件还在`);
        if (f.stillListed) bad.push(`${mode}：清单里还有这个会话`);
        if (!f.landedOnNewChat) bad.push(`${mode}：删完没有落在新空会话`);
        if (!f.logLines.some((l) => l.includes("停引擎"))) bad.push(`${mode}：后端日志没有「[session-delete] 停引擎」`);
      }
      if (bad.length) throw new Error(bad.join("；"));
      return results;
    },
  },
  {
    id: "SK-CM-6a",
    name: "D17-A 第一步：插件中心关「工具审批」→ 新会话跑一条命令，看还弹不弹确认（关着的状态留给 SK-CM-6b）",
    feature: "插件中心·内置扩展开关",
    steps: "记环境基线 → 切审批档位 → 插件中心关「工具审批」（确认弹窗点「仍然关闭」）→ 读两本账与部署文件 → 新会话让它跑一条 echo → 看有没有确认卡",
    expect: "关后：停用记录里有它、settings.json 里没有它的注册；新会话里执行命令不再弹确认（引擎真的没装载）。弹了确认 = 关闭没有落到引擎（缺陷）",
    needs: "model",
    timeoutMs: 600000,
    run: async (ctx) => {
      const baseline = { ...extState(), engines: (await engineSnapshot()).length };
      if (baseline.disabled) ctx.skip("「工具审批」本来就是关着的——基线不干净，先把它打开再跑");
      await ensureApproveMode(ctx);
      const changed = await setToolApprovalGui(ctx, false);
      const after = extState();
      await ctx.shot("SK-CM-6a-插件中心-已关工具审批");
      const probe = await probeApproval(ctx, "sk-cm6a");
      const facts = { baseline, changed, after, probe };
      ctx.app.log(`SK-CM-6a 事实：${JSON.stringify(facts)}`);
      if (!after.disabled) throw new Error("点了「仍然关闭」后停用记录里没有「工具审批」");
      if (after.registered) throw new Error("关了以后 settings.json 里还注册着「工具审批」");
      // 「关着 = 引擎不装载」的判据：新会话里跑命令不再弹确认卡。弹了就是部署文件还在、被引擎自动装载了
      if (probe.card > 0) throw new Error(`扩展关着，新会话里执行命令仍然弹了 ${probe.card} 张确认卡——开关只改了 Hub 的账本，引擎照样装载它（部署文件${after.fileExists ? "还在" : "不在"}）`);
      return facts;
    },
    restore: async (ctx) => {
      // 关着的状态有意留给 SK-CM-6b（重启 → 仍关 → 再开）：这里只把访问档位调回
      await settleWorkspace(ctx).catch(() => {});
      const access = await restoreAccessMode(ctx).then((r) => r.还原 ?? "访问权限档位已调回", (e) => `访问权限档位没调回：${firstLine(e)}`);
      return { 访问权限: access, 扩展: "「工具审批」有意留着关，等 SK-CM-6b 再开" };
    },
  },
  {
    id: "SK-CM-6b",
    name: "D17-A 第二步：重启后仍是关的 → 新会话再验一次 → 再开 → 回到注册表、确认卡重新出现",
    feature: "插件中心·内置扩展开关",
    steps: "（接着 SK-CM-6a，开发实例已重启）读两本账与部署文件 → 新会话跑一条 echo → 插件中心打开「工具审批」→ 读回两本账 → 新会话再跑一条 echo",
    expect: "重启后停用记录仍在、启动没有把它注册回去；关着期间新会话不弹确认；再开后注册回来、停用记录清空、新会话重新弹确认",
    needs: "model",
    timeoutMs: 600000,
    run: async (ctx) => {
      const start = extState();
      if (!start.disabled) ctx.skip("「工具审批」不是关着的——要先跑 SK-CM-6a 再重启开发实例");
      await settleWorkspace(ctx);
      // 重启后弹的「发现未注册的智能体扩展」：关掉的扩展文件还留在扩展目录里，被当成新扩展又问了一遍
      const reoffered = await dismissExtensionImportPrompt(ctx);
      await ensureApproveMode(ctx);
      const probeOff = await probeApproval(ctx, "sk-cm6b-off");
      await setToolApprovalGui(ctx, true);
      const on = extState();
      await ctx.shot("SK-CM-6b-插件中心-已重新打开");
      const probeOn = await probeApproval(ctx, "sk-cm6b-on");
      const facts = { afterRestart: start, reofferedAfterRestart: reoffered, probeOff, afterEnable: on, probeOn };
      ctx.app.log(`SK-CM-6b 事实：${JSON.stringify(facts)}`);
      if (start.registered) throw new Error("重启后 settings.json 里又注册了「工具审批」——停用没有持久");
      if (!on.registered || on.disabled) throw new Error(`再开后没有回到「开着」：注册 ${on.registered}、停用 ${on.disabled}`);
      if (probeOn.card === 0) throw new Error("扩展开着，新会话里执行命令却没有弹确认卡——「再开恢复」不成立");
      const offLeaks = [];
      if (reoffered.length) offLeaks.push(`重启后把它当成「新发现的扩展」又请用户启用（${reoffered.join("、")}）`);
      if (probeOff.card > 0) offLeaks.push(`重启后扩展关着，新会话里执行命令仍然弹了 ${probeOff.card} 张确认卡`);
      if (offLeaks.length) throw new Error(`关闭没有落到引擎（重启后也一样）：${offLeaks.join("；")}`);
      return facts;
    },
    restore: async (ctx) => {
      await settleWorkspace(ctx).catch(() => {});
      const access = await restoreAccessMode(ctx).then((r) => r.还原 ?? "访问权限档位已调回", (e) => `访问权限档位没调回：${firstLine(e)}`);
      const now = extState();
      if (!now.registered || now.disabled) throw new Error(`收尾时「工具审批」没有回到开着：注册 ${now.registered}、停用 ${now.disabled}`);
      return { 访问权限: access, 扩展: "「工具审批」已开着并注册" };
    },
  },
  {
    id: "SK-CM-1",
    name: "T2 生成中瞬间打断：真实模型长输出的步骤，生成中点「打断」，连做 5 次",
    feature: "指挥台步骤「打断」",
    steps: "一次性项目里连建 5 个任务（各让执行者一次写一篇 5000 字的故事）→ 每个等到步骤在执行、进会话看到文字在往外冒 → 回指挥台点「打断」→ 读回步骤状态、时间线，8 秒后再看执行者还在不在跑",
    expect: "每次：点「打断」后步骤转「已打断」、时间线记了打断、8 秒后执行者不在跑、故事文件没有写出来；有一次打断没生效 = 缺陷",
    needs: "model",
    timeoutMs: 1800000,
    run: async (ctx) => {
      const { app } = ctx;
      const proj = await registerQuickProject(ctx, "e2e-sk-t2-");
      const rounds = [];
      for (let i = 1; i <= 5; i++) {
        const task = await createTask(ctx, {
          goal: `只在项目「${proj.name}」里操作（项目根目录：${proj.dir}）。用写文件工具创建 story-${i}.txt，内容是一篇连贯的中文故事，不少于 5000 字，分 20 段，一次写完，中途不要停，不要调用别的工具，不要向我提问。写完就结束。`,
          scope: [proj.name],
          start: true,
        });
        const { detail, step } = await waitStepRunning(ctx, task.id);
        if (!step) {
          rounds.push({ round: i, missed: `没等到执行中的步骤（任务 ${detail.task.status}）：${timeline(detail).slice(0, 160)}` });
          continue;
        }
        await enterStepSession(ctx, step);
        const flow = await waitOutputFlowing(ctx, 150000);
        await ctx.shot(`SK-CM-1-第${i}次-生成中`);
        await entryButton(ctx).click();
        await expect(ccPage(ctx)).toBeVisible({ timeout: 15000 });
        await selectTask(ctx, task.id);
        const tClick = Date.now();
        await twoStep(stepCard(ctx, step.id), "打断", "再点一次确认");
        let status = null;
        for (let k = 0; k < 40 && status !== "interrupted"; k++) {
          status = ((await getTask(ctx, task.id)).steps || []).find((s) => s.id === step.id)?.status ?? null;
          if (status !== "interrupted") await sleep(500);
        }
        const withinMs = Date.now() - tClick;
        await sleep(8000);
        const after = await getTask(ctx, task.id);
        const running = await app.invoke("chat_active_sessions").catch(() => []);
        const sid = step.session_id;
        const stillRunning = Array.isArray(running) && running.some((s) => s.session_id === sid || sid.startsWith(s.session_id) || s.session_id.startsWith(sid));
        rounds.push({
          round: i,
          task: task.id.slice(0, 6),
          生成中: flow,
          状态: status,
          打断生效耗时ms: withinMs,
          时间线有打断: after.events.some((e) => e.kind === "step_interrupted"),
          "8秒后执行者还在跑": stillRunning,
          故事文件已写出: fs.existsSync(path.join(proj.dir, `story-${i}.txt`)),
        });
      }
      ctx.app.log(`SK-CM-1 事实：${JSON.stringify(rounds)}`);
      const missed = rounds.filter((r) => r.missed);
      const done = rounds.filter((r) => !r.missed);
      if (missed.length) ctx.warn(`有 ${missed.length} 次没赶上执行中的步骤：${missed.map((r) => `第${r.round}次 ${r.missed}`).join("；")}`);
      const lost = done.filter((r) => r.状态 !== "interrupted" || !r.时间线有打断 || r["8秒后执行者还在跑"]);
      if (lost.length) throw new Error(`有 ${lost.length} 次打断没有生效：${JSON.stringify(lost.map((r) => ({ round: r.round, 状态: r.状态, 时间线: r.时间线有打断, 还在跑: r["8秒后执行者还在跑"] })))}`);
      if (done.length < 5) ctx.warn(`赶上「生成中」的只有 ${done.length} 次——T2 的 5 次要求没满足，如实记`);
      return { project: proj.name, rounds };
    },
    restore: async (ctx) => ccRestore(ctx).then((r) => r.还原 ?? "指挥台无需还原", (e) => `指挥台收尾没做成：${firstLine(e)}`),
  },
  {
    id: "SK-CM-2",
    name: "C4「打断并继续」：步骤卡在一条不会自己结束的命令上 → 疑似卡住 → 分派者处置选「打断并继续」→ 执行者按新指示继续",
    feature: "分派者自动处置",
    steps: "把「疑似卡住」阈值调到 1 分钟 → 一次性项目里建任务：前台执行「等 go.txt 出现」的循环（没人会创建它，所以不会自己返回、期间没有输出），结束后再建一个文件 → 开始执行 → 等分派者处置 → 读时间线、步骤状态、后续文件",
    expect: "分派者选了「打断并继续」：时间线记下；执行者那一轮停下；执行者按新指示继续（后续文件写出来 / 步骤完成）。分派者选了别的处置、或步骤没到「疑似卡住」就结束了，都不算过——记「跳过：没触发」",
    needs: "model",
    timeoutMs: 1500000,
    run: async (ctx) => {
      const proj = await registerQuickProject(ctx, "e2e-sk-c4-");
      await setStuckMinutes(ctx, 1);
      // 命令要同时满足三条：不会自己结束、期间没有任何输出（有输出就算有进展，到不了「疑似卡住」）、
      // 执行者自己没有理由停下它。试过的三种都不行：
      // - while($true) 死循环：套一层 powershell -Command "…" 经 powershell 工具转一手之后 0.8 秒就返回了；
      // - Start-Sleep 420：本来就要跑 7 分钟，分派者先选「继续等」、最后一次选「交给人」（它判断得对）；
      // - ping -t：每秒都有输出 = 一直有进展，执行者还按步骤里的出口自己停了命令，没到「疑似卡住」。
      // 「等一个没人会创建的文件」的循环三条都满足。
      const task = await createTask(ctx, {
        goal: `只在项目「${proj.name}」里操作（项目根目录：${proj.dir}）。第一步：用 powershell 工具【前台】执行下面这一条命令，等它自己返回（不要设超时、不要放后台、不要换命令）：while (-not (Test-Path go.txt)) { Start-Sleep -Seconds 1 }。第二步：命令结束后用写文件工具创建 cc-after.txt，内容为一行 done。两步都做完就结束。`,
        scope: [proj.name],
        start: true,
      });
      const end = await waitTask(
        ctx,
        task.id,
        (d) => d.events.some((e) => e.kind === "step_auto_interrupt") || ENDED.includes(d.task.status),
        { budgetMs: 900000, stepMs: 5000 },
      );
      const interrupt = end.detail.events.find((e) => e.kind === "step_auto_interrupt");
      // 打断之后再等一会儿：看分派者的话发进去之后执行者有没有继续（后续文件写出来 / 任务结束）
      const after = interrupt
        ? await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status) || fs.existsSync(path.join(proj.dir, "cc-after.txt")), { budgetMs: 600000, stepMs: 5000 })
        : end;
      const auto = after.detail.events.filter((e) => e.kind.startsWith("step_auto_"));
      const steps = (after.detail.steps || []).map((s) => `${s.title.slice(0, 14)}:${s.status}`);
      const facts = {
        触发: Boolean(interrupt),
        自动处置: auto.map((e) => `${e.kind}: ${e.text}`),
        步骤: steps,
        任务状态: after.detail.task.status,
        后续文件已写出: fs.existsSync(path.join(proj.dir, "cc-after.txt")),
        时间线: timeline(after.detail).slice(0, 900),
      };
      ctx.app.log(`SK-CM-2 事实：${JSON.stringify(facts)}`);
      await openCommand(ctx);
      await selectTask(ctx, task.id);
      await ctx.shot("SK-CM-2-处置后的任务");
      if (!interrupt) {
        // 没触发就不是「通过」：步骤没到「疑似卡住」就结束了，或分派者选了别的处置——这条场景没测到
        ctx.skip(`分派者没有选「打断并继续」（${auto.map((e) => e.kind).join("、") || "没有自动处置事件"}；任务 ${after.detail.task.status}）——这条真实模型场景没触发`);
        return facts;
      }
      if (after.detail.task.status === "active" && !facts.后续文件已写出 && steps.every((s) => s.endsWith(":running"))) {
        throw new Error(`打断并继续之后执行者没有继续：步骤 ${steps.join("、")}、后续文件没写出来`);
      }
      return facts;
    },
    restore: async (ctx) => {
      // 没触发的时候（分派者选了「继续等」），那一步还在跑「等 go.txt 出现」的循环，永远不结束——它会一直占着一个回合：
      // 之后所有要切访问档位的用例都会被「有回合还在跑」挡住（2026-12-11：冒烟的 C4c、审批的三条都因此跳过）。
      // 把 go.txt 建出来，命令自己返回、这一步往下走完；项目目录留着（数据不清）。
      const proj = (ctx.state.skProjects ?? []).filter((p) => p.name.startsWith("e2e-sk-c4-")).pop();
      let unblocked = "没有留下在跑的任务";
      if (proj && fs.existsSync(proj.dir) && !fs.existsSync(path.join(proj.dir, "go.txt"))) {
        fs.writeFileSync(path.join(proj.dir, "go.txt"), "go\n");
        unblocked = "已建 go.txt，放掉那条不会自己结束的命令";
      }
      const r = await ccRestore(ctx).then((x) => x.还原 ?? "指挥台无需还原", (e) => `指挥台收尾没做成：${firstLine(e)}`);
      return `${r}；${unblocked}`;
    },
  },
  {
    id: "SK-CM-5",
    name: "CM-2 指挥台任务的思考等级：A 会话选「高」→ 建任务 → 任务会话的档位是模型默认、不跟着 A",
    feature: "思考等级按会话记",
    steps: "对照：新对话不选档位发一条消息，读它显示的档位（= 模型默认）→ A 会话：新对话先选「高」再发消息 → 建一个两步小任务 → 进步骤会话读档位选择器与后端读回 → 回 A 会话看还是「高」",
    expect: "任务会话的档位 ≠「高」（= 对照会话的档位）；后端对任务会话读回的是模型默认那一档（没人给它选过，不是 high）；A 会话仍是「高」",
    needs: "model",
    timeoutMs: 900000,
    run: async (ctx) => {
      const { app, page } = ctx;
      await settleWorkspace(ctx);
      await app.closeGuideCards();
      const sendShort = async (tag) => {
        const needle = `${tag}${nonce()}`;
        await app.send(`不要调用任何工具，只回复两个字：收到 ${needle}`);
        if (!(await app.awaitTurnStart(30000))) ctx.skip("模型不可用：30 秒内回合未启动");
        const head = await waitSessionHead(ctx);
        await app.waitTurn({ budgetMs: 120000 });
        return { head, needle };
      };
      await app.newConversation();
      await sendShort("对照");
      const controlLabel = await thinkingLabel(page);
      // A 会话：发消息之前选「高」——这个选择只属于接下来这一个会话
      await app.newConversation();
      const trigger = page.locator('button[aria-label="思考深度"], button[aria-label="Thinking depth"]').first();
      await trigger.click();
      await page.locator("div.absolute.bottom-full button").filter({ hasText: /^高$/ }).click();
      await expect(trigger).toHaveText("高");
      const sinceA = Date.now() - 5000;
      const a = await sendShort("A");
      const aLabel = await thinkingLabel(page);
      const agentId = await app.chatAgentId();
      const proj = await registerQuickProject(ctx, "e2e-sk-cm2-");
      const task = await createTask(ctx, { goal: smallGoal(proj), scope: [proj.name], start: true });
      const { detail, step } = await waitStepRunning(ctx, task.id);
      if (!step) ctx.skip(`没等到执行中的步骤（任务 ${detail.task.status}）：${timeline(detail).slice(0, 200)}`);
      await enterStepSession(ctx, step);
      // 档位选择器的显示有个落定过程：刚打开先显示「默认」，读回之后才是这一档。刚打开那一下记下来，
      // 等它离开「默认」再读（最多 15 秒）——只读那第一下会把「中」误记成「默认」
      const taskLabelFirst = await thinkingLabel(page);
      const settleBy = Date.now() + 15000;
      let taskLabel = taskLabelFirst;
      while (taskLabel === "默认" && Date.now() < settleBy) {
        await sleep(500);
        taskLabel = await thinkingLabel(page);
      }
      const taskStored = await app.invoke("session_thinking_level", { agentId, sessionId: step.session_id }).catch((e) => `读不到：${firstLine(e)}`);
      await ctx.shot("SK-CM-5-任务会话的档位");
      // 回 A 会话：档位还在。A 的会话号按它独有的那段文字在落盘文件里认——第一回合里会话头先给的是临时号，
      // 相近时间建的会话前 8 位还会重复，光靠发消息那一刻记下的号点不回来。
      const home = ctx.state.ccHomeProject;
      await settleWorkspace(ctx);
      if (home && (await app.currentProjectName()) !== home) await app.switchProject(home, { expectName: home });
      const resolvedA = a.head ? await resolveSessionByMark(ctx, a.head.id, a.needle, sinceA) : null;
      const aId = resolvedA?.fullId?.slice(0, 8) ?? a.head?.id ?? "";
      const trace = [];
      const reopened = await openSessionRowByNeedle(ctx, aId, a.needle, { limit: 12, trace });
      const aAgain = reopened >= 0 ? await thinkingLabel(page) : null;
      const facts = {
        对照会话档位: controlLabel,
        A会话档位: aLabel,
        任务会话档位_刚打开: taskLabelFirst,
        任务会话档位: taskLabel,
        任务会话后端读回: taskStored,
        步骤: step.title,
        A会话号: aId,
        回到A会话的档位: aAgain ?? `(没点回 A 会话：${trace.join("；") || "侧栏里没有可点的行"})`,
      };
      ctx.app.log(`SK-CM-5 事实：${JSON.stringify(facts)}`);
      if (aLabel !== "高") throw new Error(`A 会话选了「高」，发完消息后显示的是「${aLabel}」——前提没成立`);
      if (taskLabel === "高") throw new Error(`任务会话的档位显示「高」——继承了 A 会话的选择（对照（模型默认）是「${controlLabel}」）`);
      if (/^high$/i.test(String(taskStored))) throw new Error(`后端对任务会话读回「${taskStored}」——任务会话记下了 A 会话的档位`);
      if (controlLabel !== "默认" && controlLabel !== "默认（模型配置）" && taskLabel !== controlLabel) ctx.warn(`任务会话的档位「${taskLabel}」与对照会话「${controlLabel}」不一样——都不是「高」，但模型默认到底是哪个要对一下`);
      if (reopened < 0) ctx.warn(`没能在侧栏里点回 A 会话（会话 ${aId}）——「A 的档位没被带走」这半条没测到`);
      else if (aAgain !== "高") throw new Error(`回到 A 会话档位显示「${aAgain}」，不是「高」——A 的档位没保住`);
      return facts;
    },
    restore: async (ctx) => ccRestore(ctx).then((r) => r.还原 ?? "指挥台无需还原", (e) => `指挥台收尾没做成：${firstLine(e)}`),
  },
  {
    id: "SK-CM-3",
    name: "CM-1 托盘态任务推进：任务开跑后把窗口缩到托盘 → 任务照常推进 → 叫回窗口后看板与时间线对得上",
    feature: "关闭到托盘 × 指挥台",
    steps: "一次性项目里建一个两步任务（第一步前台等 60 秒，第二步等它结束再建 a.txt）→ 等第一步在跑 → 点窗口关闭、弹窗里不勾「记住」选「最小化到托盘」→ 窗口不可见期间轮询任务直到结束 → 按「缩进托盘的时刻 / 叫回的时刻」对每一步的起止时刻 → 把窗口叫回来 → 进指挥台看任务卡片",
    expect: "窗口不可见期间有步骤做完（按步骤自己的起止时刻落在不可见区间里算）、任务推进到结束（状态 done、a.txt 写出来）；期间窗口一直不可见；设置没被改（仍是「每次问我」）；叫回后看板显示任务已完成。任务在缩进托盘之前 / 叫回之后才推进的，记「跳过：没测到」",
    needs: "model",
    timeoutMs: 1200000,
    run: async (ctx) => {
      const { app, page } = ctx;
      await settleWorkspace(ctx);
      const get = () => app.invoke("window_close_behavior_get");
      const behaviorBefore = await get();
      const win = await buildWindow(ctx);
      if (!win || !win.visible) ctx.skip("找不到仓库构建的可见窗口");
      const proj = await registerQuickProject(ctx, "e2e-sk-tray-");
      const task = await createTask(ctx, { goal: trayGoal(proj), scope: [proj.name], start: true });
      const { detail, step } = await waitStepRunning(ctx, task.id);
      if (!step) ctx.skip(`没等到执行中的步骤（任务 ${detail.task.status}）`);
      const stepAtHide = step.title;
      await settleWorkspace(ctx);
      await hideToTray(ctx, win.hwnd);
      const hiddenAt = Date.now();
      // 窗口不可见期间：只读轮询任务，直到结束
      const end = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 720000, stepMs: 5000 });
      const hiddenMs = Date.now() - hiddenAt;
      const stillHidden = !(await buildWindowVisible(ctx, win.hwnd));
      // 哪些步骤是在窗口看不见的那一段里做完的——用步骤自己的起止时刻对隐藏区间，不靠「先后顺序」猜
      const ms = (v) => (typeof v === "number" ? v : Date.parse(String(v ?? ""))) || 0;
      const spans = end.detail.steps.map((s) => ({ title: s.title.slice(0, 14), status: s.status, started: ms(s.started_at), finished: ms(s.finished_at) }));
      const doneWhileHidden = spans.filter((s) => s.status === "completed" && s.finished >= hiddenAt && s.finished <= hiddenAt + hiddenMs);
      // 托盘期间的事实先落日志，再去叫窗口——叫不回来时要看得到「任务在不可见期间到底推没推进」
      ctx.app.log(
        `SK-CM-3 托盘期间：${JSON.stringify({
          缩进托盘时的步骤: stepAtHide,
          窗口不可见时长ms: hiddenMs,
          任务结束那一刻窗口仍不可见: stillHidden,
          任务状态: end.detail.task.status,
          步骤起止: spans.map((s) => `${s.title}:${s.status} ${s.started - hiddenAt}ms → ${s.finished ? `${s.finished - hiddenAt}ms` : "未结束"}（相对隐藏时刻）`),
          不可见期间做完的步骤: doneWhileHidden.map((s) => s.title),
          文件: ["a.txt"].map((f) => `${f}=${fs.existsSync(path.join(proj.dir, f))}`),
        })}`,
      );
      await showBuildWindow(ctx, win.hwnd);
      await expect.poll(async () => (await buildWindowVisible(ctx, win.hwnd)), { timeout: 10000 }).toBe(true);
      await openCommand(ctx);
      await selectTask(ctx, task.id);
      await expect(taskDetail(ctx, task.id)).toBeVisible({ timeout: 15000 });
      await sleep(1500);
      const shown = (await taskDetail(ctx, task.id).textContent()) || "";
      const behaviorAfter = await get();
      await ctx.shot("SK-CM-3-托盘期间任务推进-叫回后");
      const facts = {
        缩进托盘时的步骤: stepAtHide,
        窗口不可见时长ms: hiddenMs,
        期间窗口一直不可见: stillHidden,
        任务状态: end.detail.task.status,
        不可见期间做完的步骤: doneWhileHidden.map((s) => s.title),
        文件: ["a.txt"].map((f) => `${f}=${fs.existsSync(path.join(proj.dir, f))}`),
        叫回后看板含已完成: /已完成/.test(shown),
        关闭行为设置: `${behaviorBefore} → ${behaviorAfter}`,
      };
      ctx.app.log(`SK-CM-3 事实：${JSON.stringify(facts)}`);
      if (!stillHidden) throw new Error(`任务结束那一刻窗口已经是可见的——「托盘期间」这个前提不成立`);
      if (end.detail.task.status !== "done") throw new Error(`窗口缩在托盘期间任务没有做完（状态 ${end.detail.task.status}）：${timeline(end.detail).slice(0, 300)}`);
      if (!doneWhileHidden.length) ctx.skip(`没有步骤是在窗口不可见期间做完的（任务在缩进托盘之前 / 叫回之后才推进）——这条没测到`);
      if (!facts.叫回后看板含已完成) throw new Error("叫回窗口后看板上没有显示任务已完成");
      if (behaviorBefore !== behaviorAfter) throw new Error(`「关闭窗口时」的设置被改了：${behaviorBefore} → ${behaviorAfter}`);
      return facts;
    },
    restore: restoreWindowAndCommandCenter,
  },
  {
    id: "SK-CM-4",
    name: "CP-5 有任务在跑时从托盘请求退出 → 退出确认弹窗必须让人看得见",
    feature: "退出保护 × 托盘",
    steps: "一次性项目里建任务，第一步执行一条 3 分钟的命令 → 等步骤在跑 → 窗口缩到托盘（不勾「记住」）→ 确认仍有步骤在跑、会话回合在跑 → 请求退出（托盘「退出」走的是同一个后端函数）→ 看窗口是否被叫到前台、弹窗里列了什么 → 点「继续等待」",
    expect: "弹窗出现并且窗口可见（人看得见）；清单里列出在跑的任务步骤；点「继续等待」后弹窗消失、程序还在、任务没断",
    needs: "model",
    timeoutMs: 1200000,
    run: async (ctx) => {
      const { app, page } = ctx;
      await settleWorkspace(ctx);
      const behaviorBefore = await app.invoke("window_close_behavior_get");
      const win = await buildWindow(ctx);
      if (!win || !win.visible) ctx.skip("找不到仓库构建的可见窗口");
      const proj = await registerQuickProject(ctx, "e2e-sk-quit");
      const long = process.platform === "win32" ? "ping -n 180 127.0.0.1 > nul" : "sleep 180";
      const task = await createTask(ctx, {
        goal: `只在项目「${proj.name}」里操作（项目根目录：${proj.dir}）。用命令行工具【前台】执行这一条命令，等它自己跑完（大约 3 分钟；不要放后台、不要缩短时间、不要换成别的命令）：${long}。跑完就结束。`,
        scope: [proj.name],
        start: true,
      });
      const { detail, step } = await waitStepRunning(ctx, task.id);
      if (!step) ctx.skip(`没等到执行中的步骤（任务 ${detail.task.status}）`);
      await settleWorkspace(ctx);
      await hideToTray(ctx, win.hwnd);
      // 没有在跑的东西时请求退出会直接退出程序：先确认这一步还在跑、这个会话的回合也在跑
      const before = await getTask(ctx, task.id);
      const active = await app.invoke("chat_active_sessions").catch(() => []);
      const sid = step.session_id;
      const stepLive = (before.steps || []).some((s) => s.id === step.id && s.status === "running");
      const turnLive = Array.isArray(active) && active.some((s) => s.session_id === sid || sid.startsWith(s.session_id) || s.session_id.startsWith(sid));
      if (!stepLive || !turnLive) {
        await showBuildWindow(ctx, win.hwnd);
        ctx.skip(`请求退出之前步骤已经不在跑了（步骤 ${stepLive}、回合 ${turnLive}）——直接请求退出会让程序退出，这一条没测到`);
      }
      await app.invoke("request_quit");
      await expect(page.locator("[data-quit-dialog]")).toBeVisible({ timeout: 15000 });
      await sleep(1500);
      const winAfter = await buildWindow(ctx);
      const items = await page.locator("[data-quit-dialog] [data-quit-items] li").allTextContents();
      // 窗口可能还藏着：Playwright 的点击要等渲染帧，藏着的时候等不到——用页面自己的点击
      await page.evaluate(() => {
        const btn = [...document.querySelectorAll("[data-quit-dialog] button")].find((b) => /继续等待|Keep waiting/.test(b.textContent || ""));
        btn?.click();
      });
      await expect(page.locator("[data-quit-dialog]")).toHaveCount(0, { timeout: 10000 });
      const alive = (await buildWindow(ctx))?.pid === win.pid;
      const after = await getTask(ctx, task.id);
      const facts = {
        弹窗列出: items,
        请求后窗口可见: Boolean(winAfter?.visible),
        继续等待后程序还在: alive,
        继续等待后步骤状态: (after.steps || []).find((s) => s.id === step.id)?.status ?? null,
        关闭行为设置: `${behaviorBefore} → ${await app.invoke("window_close_behavior_get")}`,
      };
      ctx.app.log(`SK-CM-4 事实：${JSON.stringify(facts)}`);
      if (!winAfter?.visible) {
        // 弹窗弹在了藏着的窗口里，人看不见——先把窗口叫回来截一张图留证
        await showBuildWindow(ctx, win.hwnd);
        await sleep(800);
      }
      await ctx.shot("SK-CM-4-托盘退出-请求退出后");
      if (!items.length) throw new Error("退出确认弹窗里没有列出任何在跑的东西");
      if (!winAfter.visible) throw new Error("窗口缩在托盘时请求退出：确认弹窗弹在了看不见的地方（窗口仍不可见）——「退出」按钮像坏了");
      if (!alive) throw new Error("点了「继续等待」后程序不在了");
      return facts;
    },
    restore: restoreWindowAndCommandCenter,
  },
];
