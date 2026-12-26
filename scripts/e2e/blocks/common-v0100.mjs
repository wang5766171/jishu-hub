/**
 * common-v0100.mjs —— 记忆与指令体系、任务指挥台两份积木共用的助手。
 * 不是积木文件（不导出用例）；只放两份积木都要用的东西，不往 lib-pw 里加助手。
 *
 * - 真实 CLI（jishu-cli）的调用：隔离的 JISHU_HUB_HOME、退出码与输出；
 * - 一次性项目：临时目录 + 用真实命令 `jishu-cli chat send` 让它进项目列表 + 经界面「移除项目」收尾；
 * - 管理页 / 项目卡片 / 会话行的界面定位，界面语言切回中文；
 * - 会话落盘文件的定位（按会话号 / 按工作目录）。
 *
 * 为什么一次性项目不放在系统临时目录：产品扫描项目时会滤掉系统临时目录下的工作目录
 *（pi_session.rs 的 is_non_project_cwd），放进去的产品根本不认。默认放在
 * `<home>/.jishu-hub-e2e-projects/`，可用环境变量 JISHU_E2E_PROJECTS_DIR 换位置。
 * 为什么用命令行登记：「添加项目」走系统原生目录对话框；而内置智能体的项目列表是按
 * 「会话记录里的工作目录」扫出来的——`jishu-cli chat send --project <目录>` 是用户也能走的
 * 真实命令，发一条消息就把项目登记进去了（要模型、要已构建的 jishu-cli；缺一则由调用方跳过）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, escapeRegExp, runPowerShell } from "../lib-pw.mjs";
import { hubHomeOfInstance, sessionsRootOfInstance } from "../instance-paths.mjs";
import { safeRemoveSync } from "../../lib/safe-delete.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, "..", "..", "..");

/** 界面这侧看到的 hub 数据目录：跟着正在测的实例走（开发构建 ~/.jishu-hub-dev、正式构建 ~/.jishu-hub）；
 *  实例另指了的（JISHU_HUB_HOME / restart-dev.mjs --hub-home），运行器带 JISHU_E2E_HUB_HOME。 */
export const hubHome = () => hubHomeOfInstance();

// ── 真实 CLI ──
export const cliBin = () =>
  process.env.JISHU_CLI_BIN || path.join(ROOT, "src-tauri", "target", "debug", process.platform === "win32" ? "jishu-cli.exe" : "jishu-cli");
export const cliAvailable = () => fs.existsSync(cliBin());
export const CLI_SKIP = `jishu-cli 尚未构建（${cliBin()}）——先构建，或用环境变量 JISHU_CLI_BIN 指定`;

/**
 * 跑一次真实命令（不经 shell，参数原样传）。返回 { code, stdout, stderr }。
 * env 给了就整体替换；isoEnv() 给的那份不带 JISHU_PROJECT_PATH（运行器若是从 hub 拉起的
 * 智能体里跑的，环境里会带着它）。
 */
export const runCommand = (file, args, { env = process.env, cwd, timeout = 120000 } = {}) =>
  new Promise((resolve) => {
    execFile(file, args, { cwd, env, encoding: "utf8", timeout, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof err.code === "number" ? err.code : -1) : 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }),
    );
  });
export const runCli = (args, opts) => runCommand(cliBin(), args, opts);

/** 隔离的环境：JISHU_HUB_HOME 指到临时目录；project 给了就设 JISHU_PROJECT_PATH，否则删掉它。 */
export function isoEnv(home, project) {
  const env = { ...process.env, JISHU_HUB_HOME: home };
  delete env.JISHU_PROJECT_PATH;
  if (project) env.JISHU_PROJECT_PATH = project;
  return env;
}

// ── 小工具 ──
export const readText = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
export function readJson(file) {
  const text = readText(file);
  if (text == null || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
export const listDir = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : null);
/** 路径归一（斜杠、大小写、末尾斜杠）——项目路径在界面、命令行、落盘里的写法可能不同。 */
const BACKSLASH = String.fromCharCode(92);
export const normPath = (p) => String(p ?? "").trim().split(BACKSLASH).join("/").replace(/\/+$/, "").toLowerCase();

const nonceOf = () => String(Date.now()).slice(-6);

// ── 会话落盘 ──
export const sessionsRoot = () => sessionsRootOfInstance();
/** 文件名里带这个会话号的落盘文件（新的在前）。 */
export function findSessionFilesById(sessionId, sinceMs = 0) {
  const root = sessionsRoot();
  const hits = [];
  if (!sessionId || !fs.existsSync(root)) return hits;
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".jsonl") && e.name.includes(`_${sessionId}`) && fs.statSync(p).mtimeMs >= sinceMs) hits.push(p);
    }
  })(root);
  return hits.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
}
/** 工作目录（会话文件首行的 cwd）等于 dir 的第一个落盘文件。 */
export function findSessionFileByCwd(dir) {
  const root = sessionsRoot();
  const wanted = normPath(dir);
  if (!fs.existsSync(root)) return null;
  const stack = [root];
  while (stack.length) {
    const dir0 = stack.pop();
    for (const e of fs.readdirSync(dir0, { withFileTypes: true })) {
      const p = path.join(dir0, e.name);
      if (e.isDirectory()) {
        stack.push(p);
        continue;
      }
      if (!e.name.endsWith(".jsonl")) continue;
      let head = "";
      try {
        head = fs.readFileSync(p, "utf8").split("\n", 1)[0] || "";
      } catch {
        continue;
      }
      if (!/"type"\s*:\s*"session"/.test(head)) continue;
      try {
        if (normPath(JSON.parse(head).cwd) === wanted) return p;
      } catch {
        /* 首行不是 JSON：跳过 */
      }
    }
  }
  return null;
}

// ── 只读观测（list / get 类命令） ──
/**
 * 当前项目在项目清单里的记录：标题栏显示的是显示名（可能是用户改过的 custom_name，清单里的 name 未必是它），
 * 两样都对一遍。对不上返回 null。
 */
export async function currentProject(ctx) {
  const projects = await ctx.app.invoke("scan_projects").catch(() => null);
  if (!Array.isArray(projects)) return null;
  // 同名项目（S8）按名字会认错：调用方设了 ctx.state.projectDir（项目根目录）就按目录认
  if (ctx.state?.projectDir) return projects.find((p) => normPath(p.path) === normPath(ctx.state.projectDir)) ?? null;
  const name = await ctx.app.currentProjectName();
  if (!name) return null;
  const metas = await ctx.app.invoke("load_project_metas").catch(() => null);
  return projects.find((p) => p.name === name) ?? projects.find((p) => metas?.[p.encoded_name]?.custom_name === name) ?? null;
}
/** 当前项目的会话清单（list_sessions，只读）；取不到返回 []。 */
export async function listSessions(ctx) {
  const { app } = ctx;
  const info = await currentProject(ctx);
  const agentId = await app.chatAgentId();
  if (!info || !agentId) return [];
  const list = await app.invoke("list_sessions", { agentId, encodedName: info.encoded_name }).catch(() => []);
  return Array.isArray(list) ? list : [];
}
/** 会话头短号 → 完整会话号（当前项目的会话清单里找）。 */
export async function fullIdOf(ctx, shortId) {
  if (!shortId) return null;
  return (await listSessions(ctx)).find((s) => String(s.id).startsWith(shortId))?.id ?? null;
}

/** 侧栏的会话标题（刚回到工作区 / 刚切项目时清单还在从后端读：等到它非空或超时）。 */
export async function waitSessionTitles(ctx, limit = 12, timeoutMs = 15000) {
  const t0 = Date.now();
  for (;;) {
    const titles = await ctx.app.listSessionTitles(limit);
    if (titles.length || Date.now() - t0 > timeoutMs) return titles;
    await ctx.app.sleep(400);
  }
}

// ── 界面定位 ──
export const backToWorkspaceButton = (page) => page.getByRole("button", { name: /^(返回工作区|返回任务指挥台|Back to workspace|Back to Command Center)$/ });
/** 指挥台左栏的「会话工作区」入口（指挥台页用它代替「返回工作区」按钮）。 */
export const sessionWorkspaceEntry = (page) => page.locator('[data-page="command-center"] [data-workspace-entry="sessions"]');
/** 侧栏的会话行（标题带完整标题提示的那一类）。 */
export const sidebarRows = (app) => app.sidebar().locator("button.flex-col.items-start").filter({ has: app.page.locator("span.truncate[title]") });
/** 标题栏的「设置」钮（中英文都认；只认标题栏左区那一枚——别处也有叫「设置」的按钮）。
 *  外观并进了设置页，这一枚原来叫「管理」。 */
const manageButton = (page) =>
  page.locator("[data-titlebar-left-full]").getByRole("button", { name: /^(设置|Settings)$/ });

/**
 * 回到会话工作区（每块开头 / 收尾都用它）。管理页先点「返回工作区」，指挥台页先点左栏的「会话工作区」：
 * 那两页上也有 textarea（记忆正文、新建任务的要做成什么），驱动库的 composer() 会把它们
 * 当成输入框（多命中还会直接报错），ensureWorkspace 的「已在工作区」判断就不准了。
 * 钉住页面盖在会话区上（多出一个正文输入框），也先关掉。
 */
export async function settleWorkspace(ctx) {
  const { app, page } = ctx;
  await app.cancelResidualDialog().catch(() => {});
  const pinned = page.locator("[data-session-pinned-page]");
  if (await pinned.count()) await pinned.getByRole("button", { name: "返回会话", exact: true }).first().click({ timeout: 3000 }).catch(() => {});
  const sessions = sessionWorkspaceEntry(page);
  if (await sessions.isVisible().catch(() => false)) await sessions.first().click({ timeout: 5000 }).catch(() => {});
  const back = backToWorkspaceButton(page);
  if (await back.isVisible().catch(() => false)) await back.first().click({ timeout: 5000 }).catch(() => {});
  await app.ensureWorkspace();
}
/** 进管理页（默认落在「项目管理」）。 */
export async function openManage(ctx) {
  await settleWorkspace(ctx);
  await ctx.app.navClick(manageButton(ctx.page), { sig: "返回工作区" });
}
export const manageMenu = (page) => page.locator("nav[data-settings-nav]");

/**
 * 让某一条后端请求晚到 ms 毫秒，期间跑 action（给「还没读到」类用例造迟到的后端）。**只拖、不改应答**——后端照常回答，
 * 只是页面晚一点拿到，像机器忙、后端慢的那一下。用来给「还没读到」的那一屏截图 / 量尺寸：这类画面平时只存在
 * 几十到几百毫秒，等不到截图就过去了。pattern 是命令名或正则（按请求的地址匹配）。
 *
 * 为什么不用「把页面的脚本调慢 + 连拍」：页面调慢时合成器不出新帧，连拍到的还是调慢之前的画面（试过三遍都是旧的）。
 * 拦不到这条请求（不走页面能拦的网络层）时等于没拖，action 照常跑；拦到了 action 结束后一定撤掉。
 */
export async function withSlowCommand(ctx, pattern, ms, action) {
  const { page } = ctx;
  const handler = async (route) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    await route.continue().catch(() => {});
  };
  await page.route(pattern, handler).catch(() => {});
  try {
    return await action();
  } finally {
    await page.unroute(pattern, handler).catch(() => {});
  }
}
/**
 * 点「项目管理」页的「刷新项目」：应用的项目清单是启动时取的，命令行登记的一次性项目要点它才进清单
 *（真实用户也是这么看到新目录的）。
 */
export async function refreshProjects(ctx) {
  await openManage(ctx);
  await ctx.page.locator('button[title="刷新项目"]').click();
  await ctx.app.sleep(800);
}
/**
 * 两段式按钮（记忆页与指挥台各有一个同款组件）：第一下只把按钮切到确认态——**可访问名也换成了确认文案**，
 * 所以第二下必须按确认文案、在容器 scope 里重新定位（原名字的定位器此时已经解析不到任何元素）。
 * 4 秒内没有第二下会自动退回。返回第一下之后按钮是否带 data-armed（记忆页的实现有，指挥台的没有）。
 */
export async function twoStep(scope, name, armedText) {
  await scope.getByRole("button", { name, exact: true }).click();
  const armed = scope.getByRole("button", { name: armedText, exact: true });
  await expect(armed).toBeVisible({ timeout: 2500 });
  const flag = await armed.getAttribute("data-armed");
  await armed.click({ timeout: 2500 });
  return flag;
}

// ── 界面语言（MG-1、CC-3 切英文走查；restore 钩子负责切回） ──
export const toEnglishButton = (page) => page.locator('button[title="Switch to English"]');
export const toChineseButton = (page) => page.locator('button[title="切换到中文"]');
/** 经管理页左下角的语言钮切到英文（只在管理页有这个钮）。 */
export async function switchToEnglish(ctx) {
  await openManage(ctx);
  await toEnglishButton(ctx.page).click();
  // 认管理页左上角那颗「Back to workspace」钮，不去读整页文字的开头：开着的项目标签多的时候（跑了一整天用例，标签条里
  // 挂着二十几个一次性项目），整页文字的前 400 个字全是标签名，那一行永远读不到——UL-10、UL-20、UL-23、
  // LS-6、CQ-9 一起这么红过，截图里那颗钮好好地在那儿。
  await expect(ctx.page.getByRole("button", { name: "Back to workspace", exact: true })).toBeVisible({ timeout: 10000 });
}
/** 切回中文并读回；登记在各块的 restore 上——走查中途失败时界面不会停在英文。 */
export async function restoreChinese(ctx) {
  const { app, page } = ctx;
  if (await app.isChineseUI()) return "本来就是中文";
  const toggle = toChineseButton(page);
  if (!(await toggle.isVisible().catch(() => false))) {
    // 语言钮只在管理页：先进管理页（英文态下「返回工作区」「设置」都是英文文案）
    const sessions = sessionWorkspaceEntry(page);
    if (await sessions.isVisible().catch(() => false)) await sessions.first().click({ timeout: 5000 }).catch(() => {});
    const back = backToWorkspaceButton(page);
    if (await back.isVisible().catch(() => false)) await back.first().click({ timeout: 5000 }).catch(() => {});
    await app.ensureWorkspace();
    await manageButton(page).click();
  }
  await expect(toggle).toBeVisible({ timeout: 10000 });
  await toggle.click();
  await expect.poll(() => app.isChineseUI(), { timeout: 10000 }).toBe(true);
  return "已切回中文";
}

// ── 项目卡片 / 项目详情 ──
export const projectSearchBox = (page) => page.getByPlaceholder("搜索项目名称或标签...");
// ── 系统的「选择文件夹」窗口（项目管理页「打开目录」弹出来的那一个）──
const FOLDER_PICKER_PS1 = path.join(HERE, "folder-picker.ps1");
const psQuote = (s) => `'${String(s).replaceAll("'", "''")}'`;
/** 开发实例的进程号：按可执行路径认（target\debug 下面的那一个），安装版的不算。 */
async function devInstancePid() {
  const out = await runPowerShell(
    "(Get-Process jishu-hub -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '*\\target\\debug\\*' } | Select-Object -First 1).Id",
  );
  const pid = out.trim();
  if (!/^\d+$/.test(pid)) throw new Error(`找不到开发实例的进程（读到「${pid.slice(0, 60)}」）`);
  return pid;
}
/**
 * 回答系统的「选择文件夹」窗口。这个窗口是系统的，浏览器自动化够不着：用窗口消息把目录填进它的输入框、
 * 点它的确定钮——不发按键、不抢焦点，只认开发实例的进程。先点「打开目录」，紧接着调这一个（它等窗口出来，最多 20 秒）。
 * 返回脚本输出的一句话（picked: 填进去的路径）；窗口没出来 / 找不到输入框 / 找不到确定钮，如实抛错。
 */
export async function pickFolderInNativeDialog(dir) {
  return runPowerShell(`& ${psQuote(FOLDER_PICKER_PS1)} -TargetPid ${await devInstancePid()} -Folder ${psQuote(dir)}`);
}
/** 收尾用：开发实例还留着没回答的「选择文件夹」窗口的话，关掉它（点了「打开目录」以后用例中途失败会留下一个）。
 *  没有开发实例在跑（直启的包上）就如实写一句，不抛——收尾不能因为前提不成立而失败。 */
export async function closeNativeFolderPicker() {
  try {
    return await runPowerShell(`& ${psQuote(FOLDER_PICKER_PS1)} -TargetPid ${await devInstancePid()} -CloseOnly`);
  } catch (e) {
    return `没收掉：${String(e?.message ?? e).slice(0, 120)}`;
  }
}
/** 本仓库的开发实例在不在跑。回答系统「选择文件夹」窗口的积木只认它——直启的包上没有它，走「打开目录」的用例要如实跳过。 */
export async function devInstanceRunning() {
  try {
    await devInstancePid();
    return true;
  } catch {
    return false;
  }
}
/** 项目卡片（按显示名全等）。 */
export const projectCard = (page, name) =>
  page
    .locator('[data-slot="card"]')
    .filter({ has: page.locator("h3").filter({ hasText: new RegExp("^" + escapeRegExp(name) + "$") }) });
/** 项目卡片（按路径：卡片上的路径段落 title 就是项目根目录）——同名项目（S8）只能靠这个区分。
 *  斜杠方向不算差别：同一个目录，项目清单报的和任务接口报的可能一个正斜杠、一个反斜杠（主智能体工作目录就是这样），
 *  两种写法都认（LV-D1 拿任务接口报的路径去找卡，数出过 0 张）。 */
export const projectCardByDir = (page, dir) => {
  const text = String(dir);
  const flipped = text.includes("\\") ? text.replace(/\\+/g, "/") : text.replace(/\//g, "\\");
  return page.locator('[data-slot="card"]').filter({ has: page.locator(`p[title=${JSON.stringify(text)}], p[title=${JSON.stringify(flipped)}]`) });
};
/** 按名字找卡片；给了 dir（同名项目）就按路径找。 */
const cardOf = (page, name, dir) => (dir ? projectCardByDir(page, dir) : projectCard(page, name)).first();
/** 打开项目详情面板：卡片「更多操作」→「编辑」（直接点卡片是进入该项目的会话）。返回面板根元素。 */
export async function openProjectDetail(ctx, name, { dir } = {}) {
  const { page } = ctx;
  await refreshProjects(ctx);
  const box = projectSearchBox(page);
  await box.fill(name);
  const card = cardOf(page, name, dir);
  if (!(await card.waitFor({ state: "visible", timeout: 10000 }).then(() => true, () => false))) {
    const shown = await page.locator('[data-slot="card"] h3').allTextContents();
    throw new Error(`项目管理页里找不到项目「${name}」的卡片（搜出来的是：${JSON.stringify(shown.slice(0, 12))}）`);
  }
  await card.getByRole("button", { name: "更多操作", exact: true }).click();
  await card.getByRole("button", { name: "编辑", exact: true }).click();
  const panel = page.locator('[role="tablist"][aria-label="项目"]').locator("xpath=..");
  await expect(panel).toBeVisible({ timeout: 8000 });
  return panel;
}
/** 卡片菜单「进入会话」= 切到该项目的会话工作区，并校验落点（侧栏项目名）。给了 dir（同名项目）按路径认卡片。 */
export async function enterProjectViaCard(ctx, name, { dir } = {}) {
  const { app, page } = ctx;
  await refreshProjects(ctx);
  await projectSearchBox(page).fill(name);
  const card = cardOf(page, name, dir);
  await expect(card).toBeVisible({ timeout: 10000 });
  await card.getByRole("button", { name: "更多操作", exact: true }).click();
  await card.getByRole("button", { name: "进入会话", exact: true }).click();
  await expect(app.composer()).toBeVisible({ timeout: 15000 });
  await expect.poll(async () => ((await app.sidebarProjectName()) || "").slice(0, name.length), { timeout: 10000 }).toBe(name);
  return app.currentProjectName();
}
/** 经界面「移除项目」（产品行为：从列表隐藏，不删文件；留下 hidden_projects.json 的一条记录）。给了 dir（同名项目）按路径认卡片。 */
export async function removeProjectViaGui(ctx, name, { dir } = {}) {
  const { page } = ctx;
  const panel = await openProjectDetail(ctx, name, { dir });
  await panel.getByRole("tab", { name: /^信息/ }).click();
  const remove = panel.getByRole("button", { name: "移除项目", exact: true });
  await remove.click();
  const dlg = page.getByRole("dialog").filter({ hasText: "项目已移除，可再次添加进行管理" });
  await expect(dlg).toBeVisible({ timeout: 5000 });
  await dlg.getByRole("button", { name: "确认", exact: true }).click();
  await expect(dlg).toBeHidden({ timeout: 8000 });
  await projectSearchBox(page).fill(name);
  await expect(cardOf(page, name, dir)).toHaveCount(0, { timeout: 10000 });
  await projectSearchBox(page).fill("");
  return true;
}

/**
 * 经界面选聊天模型：输入区的「选择模型」触发钮 → 菜单里点一项（按值 title 认，文案核对）→ 触发钮文案变成它。
 * 已经在这一项就什么都不做。返回 { before, after, switched }。回合进行中调用方先等回合结束（切模型会重启该智能体的引擎）。
 */
export async function pickChatModel(ctx, { label, value } = {}) {
  const { page } = ctx;
  await settleWorkspace(ctx);
  const trigger = page.locator('button[aria-label="选择模型"], button[aria-label="Active model"], button[aria-label="Pick model"]').first();
  await expect(trigger).toBeEnabled({ timeout: 20000 });
  const before = ((await trigger.textContent()) || "").trim();
  if (label && before === label) return { before, after: before, switched: false };
  await trigger.click();
  const item = value ? page.locator(`button[title=${JSON.stringify(value)}]`).first() : page.getByRole("button", { name: label, exact: true }).first();
  await expect(item).toBeVisible({ timeout: 5000 });
  if (label) await expect(item).toContainText(label);
  await item.click();
  if (label) await expect(trigger).toHaveText(label, { timeout: 10000 });
  const after = ((await trigger.textContent()) || "").trim();
  await expect(page.locator('button[aria-expanded="true"][aria-label="选择模型"], button[aria-expanded="true"][aria-label="Active model"]')).toHaveCount(0, { timeout: 5000 });
  return { before, after, switched: true };
}

/**
 * 在还没发过话的新会话页上换输入框模型（指挥台的发起页就是这样的页面），改的是这家智能体的全局默认
 * 聊天模型——发过话以后才是只改本会话。要换的用例动手前先调它记下现在的值（一轮里只记第一次），
 * 收尾用 restoreGlobalChatModel 回到一个新会话里切回去；不然跑一遍测试，机器上的默认聊天模型就变了。
 * `value`：模型菜单项的 title（「渠道/模型」），或者触发钮上显示的名字（带空格或「·」的那种）。
 */
export async function rememberGlobalChatModel(ctx, value) {
  if (ctx.state.globalChatModel !== undefined) return;
  ctx.state.globalChatModel = String(value ?? "").trim() || null;
}

/** 把 rememberGlobalChatModel 记下的模型切回去（开一个新会话、在它的输入框模型菜单里选）。没记过就什么都不做；切不回去就抛错。 */
export async function restoreGlobalChatModel(ctx) {
  const original = ctx.state.globalChatModel;
  if (original === undefined) return "没有要还原的";
  delete ctx.state.globalChatModel;
  if (!original) return "全局默认聊天模型：运行前输入框里没有选中的模型，没动";
  await settleWorkspace(ctx);
  await ctx.app.newConversation();
  await expect(ctx.page.locator("textarea").first()).toBeEditable({ timeout: 15000 });
  const picked = await pickChatModel(ctx, original.includes("/") ? { value: original } : { label: original });
  return picked.switched ? `全局默认聊天模型已切回「${original}」` : `全局默认聊天模型没动过（${original}）`;
}

// ── 一次性项目 ──
const projectsDir = () => process.env.JISHU_E2E_PROJECTS_DIR || path.join(os.homedir(), ".jishu-hub-e2e-projects");
/** 建一个一次性的项目目录（空目录，名字带编号）。调用方负责 removeDisposableProject 收尾。 */
export function createDisposableProject(prefix = "e2e-proj") {
  const name = `${prefix}-${nonceOf()}`;
  const dir = path.join(projectsDir(), name);
  fs.mkdirSync(dir, { recursive: true });
  return { name, dir };
}
/** 是否已被产品认成项目（scan_projects 里有没有这个路径；只读）。读不到清单时如实抛错。 */
export async function projectKnown(ctx, dir) {
  const projects = await ctx.app.invoke("scan_projects").catch((e) => {
    throw new Error(`读不到项目清单（scan_projects）：${String(e?.message ?? e).slice(0, 160)}`);
  });
  if (!Array.isArray(projects)) throw new Error(`scan_projects 返回的不是清单：${JSON.stringify(projects).slice(0, 160)}`);
  return projects.some((p) => normPath(p.path) === normPath(dir));
}
/**
 * 用真实命令把一次性项目登记进产品：`jishu-cli chat send --project <目录>` 发一条一句话消息
 * （占模型用量），会话记录落在该目录名下，产品的项目扫描就认得它了。前提不成立时 ctx.skip。
 */
export async function registerDisposableProject(ctx, proj, { what = "本用例" } = {}) {
  if (!cliAvailable()) ctx.skip(`${what}需要一个一次性的项目，登记它要真实命令 jishu-cli（chat send）。${CLI_SKIP}`);
  const agentId = await ctx.app.chatAgentId();
  if (!agentId) ctx.skip(`${what}：读不到当前聊天智能体，没法用命令行登记一次性项目`);
  const nonce = nonceOf();
  const r = await runCli(["chat", "send", "--agent", agentId, "--project", proj.dir, "--message", `E2E 项目登记 ${nonce}：不要调用任何工具，只回复一个字：好`], { timeout: 240000 });
  const file = findSessionFileByCwd(proj.dir);
  if (!file) ctx.skip(`${what}：用 jishu-cli chat send 往一次性项目里发消息后没有产生会话记录（退出码 ${r.code}：${r.stderr.trim().slice(0, 200) || r.stdout.trim().slice(0, 200)}）——项目没有登记进去，前提不成立`);
  let known = await projectKnown(ctx, proj.dir);
  for (let i = 0; i < 10 && !known; i++) {
    await ctx.app.sleep(500);
    known = await projectKnown(ctx, proj.dir);
  }
  if (known === false) throw new Error(`${what}：命令行已在一次性项目里留下会话记录，产品的项目扫描（scan_projects）里却没有它（${proj.dir}）`);
  return { file, nonce, cliExit: r.code };
}
/** 关掉标题栏上某个项目的标签（标签右侧的「关闭标签」钮）；标签已经不在就返回 false。 */
export async function closeProjectTab(ctx, name) {
  const { page } = ctx;
  const tab = page.locator("div[draggable][title]").filter({ has: page.locator("span.truncate", { hasText: new RegExp("^" + escapeRegExp(name) + "$") }) });
  let n = await tab.count();
  if (!n) return false;
  // 同名项目（S8）会各有一个同名标签：逐个关掉（最多 3 个）
  for (let i = 0; i < 3 && n; i++) {
    await tab.first().hover();
    await tab.first().locator('button[title="关闭标签"]').click({ timeout: 5000 });
    await expect(tab).toHaveCount(n - 1, { timeout: 8000 });
    n = await tab.count();
  }
  if (n) throw new Error(`还有 ${n} 个同名标签没关掉`);
  return true;
}
/** 标题栏标签条上现有的固定标签：名字 + 路径（title 里带着路径）。 */
export async function pinnedTabs(ctx) {
  return ctx.page.evaluate(() =>
    [...document.querySelectorAll("div[draggable][title]")].map((el) => ({
      name: (el.querySelector("span.truncate")?.textContent || "").trim(),
      title: el.getAttribute("title") || "",
    })),
  );
}
/**
 * 会话页：从能力中心点开某个会话插件的卡片（人点开的那条路）。右侧栏正开着别的时候，点能力中心按钮的
 * 第一下是「收起为胶囊」、第二下才弹清单——所以点到清单出现为止。
 * 清单和任务看板的能力中心是同一份组件：认卡片靠 `data-session-hub-entry`（原先按
 * `.w-60 button[title=…]` 找的旧清单已经不在了）。
 */
export async function openFromSessionHub(ctx, pluginId) {
  const { page } = ctx;
  for (let i = 0; i < 3 && !(await page.locator("[data-session-hub-list]").count()); i++) {
    await page.locator("[data-session-hub-button]").first().click();
    await ctx.app.sleep(700);
  }
  await page.locator(`[data-session-hub-entry="${pluginId}"]`).first().click();
}

/** 会话页：从能力中心点开产物中心，等右侧栏展开。 */
export async function openArtifactCenterFromHub(ctx) {
  await openFromSessionHub(ctx, "session.artifacts");
  await ctx.page.locator("[data-right-sidebar]").first().waitFor({ state: "visible", timeout: 8000 });
  await ctx.app.sleep(900);
}

/** 右侧栏里产物中心的样子：开着没、收成胶囊没、标题、有几个文件标签（名字在 title 里）、空态那句话；
 *  现在开着的是不是「需要你处理」那一栏（按它自己的标记认，不看文字）。 */
export async function artifactCenter(page) {
  return page.evaluate(() => {
    const bar = document.querySelector("[data-right-sidebar]");
    const capsule = document.querySelector("[data-right-sidebar-capsule]");
    const fileTitles = [...(bar?.querySelectorAll("[data-artifact-tabs] button[title]") ?? [])]
      .map((b) => b.getAttribute("title") || "")
      .filter((t) => /[/\\]/.test(t) || /^https?:/.test(t));
    // 收起 = 外壳不画、只剩右上角的胶囊（标题栏上那个「收起」钮一直都在，不能拿它判断）
    return {
      open: !!bar,
      collapsed: !!capsule && !bar,
      capsule: !!capsule,
      title: bar?.querySelector("[data-right-sidebar-title]")?.textContent?.trim() ?? null,
      tabs: fileTitles.length,
      tabNames: fileTitles.slice(0, 4),
      emptyText: bar?.querySelector("[data-artifact-empty]")?.textContent?.trim() ?? null,
      // 标记就在外壳自己身上（RightSidebar 把 data-* 铺在带 data-right-sidebar 的那个元素上）
      attention: bar?.getAttribute("data-command-center-sidebar") === "attention",
    };
  });
}

/**
 * 关掉产物中心：空态里点「关闭产物中心」；有文件标签时逐个关，最后一个关掉时右侧栏自己收掉。
 * 返回一句话说明是怎么关的。
 */
export async function closeArtifactCenter(ctx) {
  const { page } = ctx;
  const emptyClose = page.locator("[data-right-sidebar] [data-artifact-close]").first();
  if (await emptyClose.count()) {
    await emptyClose.click({ timeout: 4000 });
    await ctx.app.sleep(400);
    return "空态里的「关闭产物中心」";
  }
  let closed = 0;
  for (let i = 0; i < 8; i++) {
    const close = page.locator('[data-right-sidebar] [data-artifact-tabs] button[title="关闭标签"], [data-right-sidebar] [data-artifact-tabs] button[title="Close tab"]').first();
    if (!(await close.count())) break;
    await close.click({ force: true, timeout: 4000 }).catch(() => {});
    closed++;
    await ctx.app.sleep(350);
  }
  return closed ? `关掉了 ${closed} 个文件标签` : "没有文件标签可关";
}

/** 标题栏「+」清单里的项目（名字 + 路径）：点开、读清单、按 Esc 收掉，不选。 */
export async function listPlusProjects(ctx) {
  const { page } = ctx;
  await page.locator("[data-tab-new]").first().click();
  const menu = page.locator("[data-tab-new-menu]").first();
  await menu.waitFor({ state: "visible", timeout: 8000 });
  const listed = await menu.locator("[data-tab-new-project]").evaluateAll((els) =>
    els.map((el) => ({ name: (el.firstElementChild?.textContent || "").trim(), dir: el.getAttribute("title") || "" })),
  );
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached", timeout: 8000 }).catch(() => {});
  return listed;
}
/**
 * 经标题栏「+」切到一个项目（和用户点是同一条路）：按名字全等找，找不到再按路径的结尾找。
 * run.mjs 的 --project 只在已经打开的标签之间切，没打开的项目要走这里。
 * 第一次调时记下运行前的标签（ctx.state.tabsBeforePlus）；收尾用 restoreTabsAfterPlus 恢复。
 */
export async function openProjectViaPlus(ctx, wanted) {
  const { page } = ctx;
  const slash = (s) => s.replaceAll("\\", "/").toLowerCase();
  if (!ctx.state.tabsBeforePlus) {
    ctx.state.tabsBeforePlus = { fromName: await ctx.app.currentProjectName(), pinned: await pinnedTabs(ctx), added: [] };
  }
  await page.locator("[data-tab-new]").first().click();
  const menu = page.locator("[data-tab-new-menu]").first();
  await menu.waitFor({ state: "visible", timeout: 8000 });
  const items = menu.locator("[data-tab-new-project]");
  // 每一项 = 项目名（第一个 span）+ 路径（第二个 span，title 里也是它）
  const listed = await items.evaluateAll((els) =>
    els.map((el, at) => ({ at, name: (el.firstElementChild?.textContent || "").trim(), dir: el.getAttribute("title") || "" })),
  );
  const hit = listed.find((item) => item.name === wanted) ?? listed.find((item) => slash(item.dir).endsWith(slash(wanted)));
  if (!hit) {
    await ctx.app.page.keyboard.press("Escape").catch(() => {});
    throw new Error(`「+」菜单里没有项目「${wanted}」（共 ${listed.length} 项）`);
  }
  const wasPinned = ctx.state.tabsBeforePlus.pinned.some((tab) => slash(tab.title).endsWith(slash(hit.dir)));
  await items.nth(hit.at).click();
  await menu.waitFor({ state: "detached", timeout: 8000 }).catch(() => {});
  await waitSessionTitles(ctx, 30);
  const landed = await ctx.app.currentProjectName();
  if (landed !== hit.name) throw new Error(`落点不对：点了「+」里的「${hit.name}」，标题栏当前项目却是「${landed}」`);
  if (!wasPinned) ctx.state.tabsBeforePlus.added.push({ name: hit.name, dir: hit.dir });
  return { name: hit.name, dir: hit.dir, wasPinned };
}
/**
 * openProjectViaPlus 的收尾：切回原来的当前项目，这一趟新加成标签的关掉（原先就固定着的不动）。
 * 登记在用例的 restore 上——成败、超时、被中断都会执行；从哪一页进来都行，先回会话工作区再收。
 */
export async function restoreTabsAfterPlus(ctx) {
  const saved = ctx.state.tabsBeforePlus;
  if (!saved) return "不需要（没经「+」切过项目）";
  const { page } = ctx;
  // 标签条只在会话工作区画（设置页不画）：收尾可能从不画标签的页面进来（比如前一步刚在设置页切回界面语言），
  // 先回工作区再找标签
  await ctx.app.ensureWorkspace();
  if ((await ctx.app.currentProjectName()) !== saved.fromName) {
    const back = page
      .locator("div[draggable][title]")
      .filter({ has: page.locator("span.truncate", { hasText: new RegExp("^" + escapeRegExp(saved.fromName) + "$") }) })
      .first();
    if (!(await back.count())) throw new Error(`找不到原来的项目「${saved.fromName}」的标签，收不回去`);
    await back.click();
    await waitSessionTitles(ctx, 30);
  }
  const landed = await ctx.app.currentProjectName();
  if (landed !== saved.fromName) throw new Error(`标签没收回去：当前项目是「${landed}」，应是「${saved.fromName}」`);
  const closed = [];
  for (const item of saved.added) if (await closeProjectTab(ctx, item.name)) closed.push(item.name);
  saved.added = [];
  return `当前项目「${landed}」；关掉这一趟加的标签：${closed.length ? closed.join("、") : "无"}`;
}
/**
 * 收尾：一次性项目从产品里消失、临时目录删掉。任何一步失败都如实抛出。
 * 项目的清单来自会话记录：登记时发的那条会话就是它的全部依据——经界面删掉这条会话，项目自己就从清单里消失，
 * 不走「移除项目」（那会给产品的 hidden_projects.json 留一条记录）。删不掉时才退到「移除项目」。
 */
/** 删临时目录：刚离开这个项目时引擎进程的当前目录还占着它（Windows），重试几秒。 */
function rmDirWithRetry(dir) {
  for (let i = 0; i < 8; i++) {
    try {
      safeRemoveSync(dir, { roots: [path.dirname(dir)], origin: "e2e common-v0100 收尾", permanent: true }); // 测试自己刚建的目录；借封装的三条：链接不进入、阈值、审计
    } catch {
      /* 还被占用 */
    }
    if (!fs.existsSync(dir)) return true;
    const until = Date.now() + 1000;
    while (Date.now() < until) {} // 同步等待：restore 钩子里没有驱动的 sleep 可用
  }
  return !fs.existsSync(dir);
}
export async function removeDisposableProject(ctx, proj) {
  const notes = [];
  const bad = [];
  const knownNow = () => projectKnown(ctx, proj.dir).catch(() => true);
  const sessionFile = findSessionFileByCwd(proj.dir);
  const sessionId = sessionFile ? path.basename(sessionFile).replace(/\.jsonl$/, "").split("_").pop() : null;
  // 同名项目（S8）按名字会认错卡片 / 认错会话清单：收尾期间一律按目录认
  const prevDir = ctx.state?.projectDir;
  if (ctx.state) ctx.state.projectDir = proj.dir;
  try {
  if ((await knownNow()) && sessionId) {
    const original = await ctx.app.currentProjectName();
    try {
      await enterProjectViaCard(ctx, proj.name, { dir: proj.dir });
      // 这个项目是一次性的：里面的会话都是测试建的（登记用的那条 + 步骤会话），逐条经界面删掉，项目自己从清单里消失
      let failed = null;
      for (let round = 0; round < 12; round++) {
        const mine = await listSessions(ctx);
        if (!mine.length) break;
        const before = mine.length;
        for (const s of mine) {
          const r = await deleteOwnSession(ctx, s.id);
          if (!r.deleted) failed = `${s.id.slice(0, 8)}：${r.note}`;
        }
        if ((await listSessions(ctx)).length >= before) break; // 没有进展：别死循环
      }
      const left = await listSessions(ctx);
      notes.push(left.length ? `项目里还有 ${left.length} 条会话没删掉${failed ? `（${failed}）` : ""}` : "项目里的测试会话已全部删除，项目随之从清单消失");
      if (left.length) bad.push(`一次性项目里还有 ${left.length} 条会话没删掉${failed ? `（${failed}）` : ""}`);
      if (original && !/^e2e-/.test(original)) {
        await ctx.app.newConversation().catch(() => {});
        await ctx.app.switchProject(original, { expectName: original }).catch((e) => bad.push(`没切回项目「${original}」：${String(e?.message || e).split("\n")[0]}`));
      }
    } catch (e) {
      bad.push(`删登记会话没做成：${String(e?.message || e).split("\n")[0]}`);
    }
  }
  try {
    if (await closeProjectTab(ctx, proj.name)) notes.push("标签已关闭");
  } catch (e) {
    bad.push(`标签没关掉：${String(e?.message || e).split("\n")[0]}`);
  }
  try {
    // 刚删掉登记会话时清单可能还没跟上：等它从清单里消失，再决定要不要走「移除项目」
    for (let i = 0; i < 8 && (await knownNow()); i++) await new Promise((r) => setTimeout(r, 500));
    if (await knownNow()) {
      await removeProjectViaGui(ctx, proj.name, { dir: proj.dir });
      notes.push("已从项目列表移除");
    } else notes.push("项目清单里已没有它");
  } catch (e) {
    bad.push(`项目没移除：${String(e?.message || e).split("\n")[0]}`);
  }
  } finally {
    if (ctx.state) {
      if (prevDir) ctx.state.projectDir = prevDir;
      else delete ctx.state.projectDir;
    }
  }
  notes.push(rmDirWithRetry(proj.dir) ? "临时目录已删除" : "临时目录没有删掉（被占用）");
  // 目录删不掉多半是产品的引擎进程还把它当当前目录（会话删掉之后引擎进程并不退出）——如实记下，不算还原失败
  if (bad.length) throw new Error([...bad, ...notes].join("；"));
  return notes.join("；");
}

// ── 删除本用例自己建的会话（经界面：右键 →「删除会话」→ 确认） ──
/**
 * 只删 fullId 这一个会话（经界面：右键 →「删除会话」→ 确认）。行的身份只认「点开之后会话头的 8 位短号」，
 * 确认弹窗里写的必须是它的显示名才点「确认」。删不掉不抛错，返回原因（调用方据此报出来）。
 */
export async function deleteOwnSession(ctx, fullId) {
  const { app, page } = ctx;
  const mine = (await listSessions(ctx)).find((s) => s.id === fullId);
  if (!mine) return { deleted: true, note: "会话已不在清单里" };
  // 侧栏的行不带会话号，显示名还会被自动改写：行的身份只认「点开之后会话头的 8 位短号」。
  // 清单（按最近活动排序）与侧栏同序：先按同一下标点，对不上再从上往下找——对不上的行原样切回来。
  const short = fullId.slice(0, 8);
  const rows = sidebarRows(app);
  const total = await rows.count();
  const index = (await listSessions(ctx)).findIndex((s) => s.id === fullId);
  const open = async (i) => {
    await rows.nth(i).click();
    let head = null;
    for (let k = 0; k < 20 && !(head && head.id === short); k++) {
      head = await app.sessionHeader();
      if (head && head.id === short) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    return head && head.id === short;
  };
  let row = -1;
  const head0 = await app.sessionHeader();
  if (index >= 0 && index < total && (await open(index))) row = index;
  for (let i = 0; row < 0 && i < Math.min(total, 12); i++) if (i !== index && (await open(i))) row = i;
  if (row < 0) return { deleted: false, note: `侧栏里点不到这个会话（会话头短号 ${short}）：共 ${total} 行、清单里下标 ${index}` };
  await rows.nth(row).click({ button: "right" });
  await page.getByRole("menuitem", { name: "删除会话", exact: true }).click();
  const dlg = page.getByRole("dialog").filter({ hasText: "删除会话" });
  await expect(dlg).toBeVisible({ timeout: 5000 });
  const text = (await dlg.textContent()) || "";
  // 弹窗里写的是会话名（可能是改过的名字，不一定是清单里的显示名）：拿侧栏这一行的标题比
  const rowTitle = ((await rows.nth(row).locator("span.truncate[title]").first().getAttribute("title")) || "").trim();
  const names = [rowTitle, String(mine.display_name ?? "")].filter((n) => n.trim().length >= 4).map((n) => n.slice(0, 12));
  if (!names.some((n) => text.includes(n))) {
    await dlg.getByRole("button", { name: "取消", exact: true }).click();
    return { deleted: false, note: `确认弹窗里写的不是这个会话的名字（侧栏「${rowTitle.slice(0, 16)}」）` };
  }
  await dlg.getByRole("button", { name: "确认", exact: true }).click();
  await expect(dlg).toBeHidden({ timeout: 8000 });
  await new Promise((r) => setTimeout(r, 800));
  const gone = !(await listSessions(ctx)).some((s) => s.id === fullId);
  return { deleted: gone, note: gone ? "" : "点了确认，清单里这个会话还在" };
}
