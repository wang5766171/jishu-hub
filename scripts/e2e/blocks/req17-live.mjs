/**
 * req17-live.mjs —— 开发实例与安装版的隔离、端口可配、运行器锁、重起前检查（真实路径）。
 *
 * 前提：开发实例带调试口在跑（restart-dev.mjs 起的那个，9222）；模型可用（任务用 flash，
 * 分派模型下拉里没有 flash 时 createTask 如实跳过）。第二个实例用 1421 / 9223 / 独立数据目录。
 *
 * R17-1 运行器的锁：本运行器持锁时，再起一个对同一实例的 run.mjs，第二个立刻被拒（退出 2，
 *        报「已经有一个测试在跑」），本运行器不受影响、照常跑完。
 * R17-2 重起前先看（拒绝腿）：经界面建一个 flash 测试任务、等到步骤执行中，不带 --force 去重起
 *        开发实例——被拒绝（退出 5），列出是哪个任务哪一步、从什么时候起；实例没被停、还能驱动。
 * R17-3 不再重派：起第二个开发实例（全新数据目录首启，经界面走完开箱引导）——对安装版的数据目录
 *        做「对照轮 / 实验轮」两轮快照比对（文件清单与哈希）；再只读查安装版的任务档案库：
 *        第二实例启动的时间窗里没有新增「应用重启时步骤被中断」事件。
 * R17-4 两个实例并存：A（9222）能驱动、B（9223）就绪；重起 B，B 回到就绪、A 全程不受影响；
 *        收尾把 B 停掉（B 的数据目录按测试后不清理的规矩留着）。
 * R17-5 重起前先看（force 腿）：带 --force 重起开发实例（此时那一步还在跑）——停了、重起、
 *        等进主界面；重连后那一步被启动恢复接着跑（执行中 / 已终态都算）；收尾取消未结束的任务。
 *        本用例会把运行器附着的实例停一次，必须排在它后面的 R17-6 之外的所有用例之后；
 *        它后面的组经计划的重起点重新附着。
 * R17-6 从带 JISHU_HUB_HOME 的环境里起开发实例：带着外层环境变量 JISHU_HUB_HOME=<用户主目录>\.jishu-hub
 *        （不给 --hub-home、不带确认变量）重起开发实例——重起脚本不再照用外层的值（多半是机枢注入的），
 *        实例落在开发构建的缺省目录上。断言：重起输出与启动日志里有「忽略了」那一行、机枢数据目录
 *        是应用缺省（~/.jishu-hub-dev）、重连后任务清单还是原来那份（没换成安装版的档案）、分派者
 *        工作目录在 ~/.jishu-hub-dev 下、安装版档案库这一窗内没有重派事件。
 *        前提：附着的这个实例用的就是开发构建的缺省数据目录（不带 --hub-home 起，或 --hub-home
 *        指到 ~/.jishu-hub-dev 同一处）——任务清单「前后一致」的断言以此为前提，别的目录起的会
 *        如实红。和 R17-5 一样会把运行器附着的实例停一次：排在 R17-5 之后、整个场景包最后。
 * R17-7 ~ R17-10 智能体目录也分开（排在 R17-6 之后，每条都会把附着的实例重起一次）：
 * R17-7 缺省：实例用自己的 ~/.jishu-agent-dev，用户全局的 MCP 配置和安装版目录里的文件起前起后哈希不变；
 * R17-8 带着外层 JISHU_AGENT_DIR=<用户主目录>/.jishu-agent 重起：被忽略，仍用缺省目录；
 * R17-9 --agent-home 指一份新目录：装到那一份里、模型配置从安装版带一份（新目录第一次启动的秒数记进结果）；
 * R17-10 在新目录里发一轮对话（要模型）：会话文件落在它的 sessions 下，安装版的会话目录没有新增；收尾重起回缺省目录。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { open } from "../lib-pw.mjs";
import { createTask, waitTask, ENDED, timeline } from "./command-center.mjs";
import { safeRemoveSync } from "../../lib/safe-delete.mjs";

const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
// 本文件在 scripts/e2e/blocks/ 下：往上三级是仓库根
const ROOT = path.resolve(HERE, "..", "..", "..");
/** 安装版的数据目录（只读比对对象，绝不写入）。 */
const INSTALL_HOME = path.join(os.homedir(), ".jishu-hub");
/** 第二个开发实例：独立前端端口 / 调试口 / 数据目录。 */
const B_DEV_PORT = 1421;
const B_CDP_PORT = 9223;
const B_HOME = path.join(os.homedir(), ".jishu-hub-dev-b");
/** B 的独立构建目录：与 A 共用 target 时，cargo 要替换正在被 A 运行的 exe（os error 5），B 起不来。
 *  放在两个检出之外；首启前要先用同一组参数预热一次（cargo build --no-default-features --features cli）。 */
const B_TARGET_DIR = "D:/MyCodes/jishu-hub-wt/target-b-req17";
/** 本运行器实例锁文件（按调试口命名，与 lock.mjs 同一套口径）。 */
const cdpPort = Number((process.env.JISHU_CDP_URL || "").match(/:(\d+)/)?.[1] || 9222);
const LOCK_PATH = path.join(ROOT, "scripts", "e2e", "results", `runner-${cdpPort}.lock`);
/** 快照比对时跳过：安装版正在跑任务时它自己持续在写的活数据库（与开发实例无关性由对照轮证明）。 */
const LIVE_DB_NAMES = new Set(["command-center.db", "usage.db", "pending_messages.db"]);
/** 档案与配置类文件（这些变了才是真问题）。 */
const ARCHIVE_PREFIXES = ["command-center.db", "settings.json", "usage.db", "channel-models.db", "plugins/", "agents/", "memory/", "extensions.db", "equipment.db", "manual_projects.json", "state.json"];

const must = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

/** 跑一个 node 脚本，收回 { code, out }（stdout+stderr 合流；脚本自己退出几码就是几码）。 */
async function runScript(relScript, args, { timeoutMs = 900000, envOverride = {} } = {}) {
  const script = path.join(ROOT, relScript);
  try {
    const { stdout, stderr } = await run(process.execPath, [script, ...args], {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, ...envOverride },
    });
    return { code: 0, out: `${stdout}\n${stderr}` };
  } catch (e) {
    if (e && typeof e.code === "number") return { code: e.code, out: `${e.stdout || ""}\n${e.stderr || ""}` };
    return { code: -1, out: String(e?.message || e) };
  }
}

/** 数据目录快照：相对路径 → [sha256, size]（跳过 logs/ 与活数据库）。 */
function snapshotHome(root = INSTALL_HOME) {
  const out = {};
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      const rel = path.relative(root, p).replaceAll("\\", "/");
      if (ent.isDirectory()) {
        if (ent.name === "logs") continue;
        walk(p);
      } else if (ent.isFile()) {
        if (LIVE_DB_NAMES.has(ent.name) || /\.(db-wal|db-shm)$/.test(ent.name)) continue;
        try {
          const buf = fs.readFileSync(p);
          out[rel] = [createHash("sha256").update(buf).digest("hex"), buf.length];
        } catch {
          out[rel] = ["ERR", -1];
        }
      }
    }
  };
  walk(root);
  return out;
}

const diffSnapshots = (before, after) => ({
  added: Object.keys(after).filter((k) => !(k in before)),
  removed: Object.keys(before).filter((k) => !(k in after)),
  changed: Object.keys(before).filter((k) => k in after && before[k][0] !== after[k][0]),
});

/** 只读查安装版的任务档案库：把库连 wal/shm 一起拷进临时目录再开（避开运行中的锁），数时间窗内的重派事件。 */
async function countRedispatchEvents(sinceMs, untilMs) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "req17-db-"));
  for (const suffix of ["", "-wal", "-shm"]) {
    const src = path.join(INSTALL_HOME, `command-center.db${suffix}`);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(tmp, `command-center.db${suffix}`));
  }
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path.join(tmp, "command-center.db"));
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE at >= ? AND at <= ? AND text LIKE ?")
      .get(sinceMs, untilMs, "%应用重启时步骤被中断%");
    db.close();
    return row?.n ?? -1;
  } finally {
    safeRemoveSync(tmp, { roots: [os.tmpdir()], origin: "e2e req17 临时目录", permanent: true });
  }
}

/**
 * 连一个调试口、找到应用页面，把开箱引导走完（新数据目录第一次启动会落在引导页）。
 * 引导四页：环境检测（下一步）→ 选场景（选「自定义（跳过推荐）」——不触发推荐项的安装——下一步才可点）→
 * 确认（下一步）→ 所选的安装（没有要装的，「开始使用」立刻可点）。和启动脚本同时跑：脚本在等输入框出来，
 * 引导不走完它等不到。
 */
async function walkOnboarding(cdp, { timeoutMs = 180000 } = {}) {
  const t0 = Date.now();
  let lastWhy = "";
  while (Date.now() - t0 < timeoutMs) {
    let browser;
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdp}`, { timeout: 5000 });
      const page = browser.contexts()[0]?.pages().find((p) => /localhost|tauri\.localhost/.test(p.url() || ""));
      if (!page) throw new Error("调试口上还没有应用页面");
      const state = await page.evaluate(() => {
        const vis = (el) => el.getClientRects().length > 0;
        return {
          hasComposer: Array.from(document.querySelectorAll("textarea")).some(vis),
          btns: Array.from(document.querySelectorAll("button")).filter((el) => vis(el) && !el.disabled).map((el) => (el.innerText || "").trim()),
        };
      });
      if (state.hasComposer) return { ok: true, why: "主界面" };
      const finish = state.btns.find((t) => /^开始使用$|^完成$/.test(t));
      const next = state.btns.find((t) => t === "下一步");
      const skip = state.btns.find((t) => t === "自定义（跳过推荐）");
      const target = finish ?? next ?? skip;
      if (target) await page.getByRole("button", { name: target, exact: true }).click({ force: true }).catch(() => {});
      lastWhy = `引导页按钮：${state.btns.filter((t) => t.length < 12).join("、").slice(0, 80) || "（没有可点的）"}`;
      await page.waitForTimeout(2500);
    } catch (e) {
      lastWhy = String(e?.message || e).slice(0, 120);
      await sleep(2000);
    } finally {
      await browser?.close().catch(() => {});
    }
  }
  return { ok: false, why: lastWhy };
}

/** 建一个会跑几分钟的测试任务（分派 / 执行模型按表单默认，通常 flash；目标写一次性目录，不碰仓库），等到步骤执行中。 */
async function createRunningTask(ctx) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "req17-e2e-"));
  const goal = `在目录 ${dir} 下创建文件 a.txt（内容写 running），然后往同一个目录写 b.txt，内容是从 1 数到 400、每行一个数字。只做这一件事，不要调用其他工具、不要向人提问。`;
  const task = await createTask(ctx, { goal, scope: [], tier: "全托管", start: true, autoRun: true });
  ctx.state.req17 ??= {};
  ctx.state.req17.taskId = task.id;
  ctx.state.req17.taskDir = dir;
  const { detail } = await waitTask(
    ctx,
    task.id,
    (d) => d.steps.some((s) => s.status === "running" && s.session_id) || ENDED.includes(d.task.status),
    { budgetMs: 600000 },
  );
  const running = detail.steps.find((s) => s.status === "running" && s.session_id) ?? null;
  if (!running) throw new Error(`测试任务没有等到执行中的步骤（任务状态 ${detail.task.status}）：${timeline(detail)}`);
  ctx.state.req17.stepId = running.id;
  return { task, step: running, dir };
}

/** 开发构建缺省的智能体目录、安装版的那一份、探针用的（独立一份：第一次启动要现装运行时和内置扩展）。 */
const DEV_AGENT_HOME = path.join(os.homedir(), ".jishu-agent-dev");
const INSTALL_AGENT_HOME = path.join(os.homedir(), ".jishu-agent");
const PROBE_AGENT_HOME = path.join(os.homedir(), ".jishu-agent-dev-probe");
/** 开发实例最不该碰的几份：安装版智能体目录里的三份配置、用户全局的 MCP 配置。起前起后比哈希。 */
const PROTECTED_FILES = [
  ["安装版 agent/settings.json", path.join(INSTALL_AGENT_HOME, "agent", "settings.json")],
  ["安装版 agent/models.json", path.join(INSTALL_AGENT_HOME, "agent", "models.json")],
  ["安装版 agent/mcp.json", path.join(INSTALL_AGENT_HOME, "agent", "mcp.json")],
  ["用户全局 mcp.json", path.join(os.homedir(), ".config", "mcp", "mcp.json")],
];
// 这些文件里可能有口令：只比哈希、比是否逐字相同，内容不往外带
const readText = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
const snapshotProtected = () =>
  Object.fromEntries(
    PROTECTED_FILES.map(([label, file]) => [label, fs.existsSync(file) ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : "<不存在>"]),
  );
const changedProtected = (before, after) => Object.keys(before).filter((label) => before[label] !== after[label]);
/** 某个智能体目录下，sinceMs 之后新写出来的会话文件（各项目目录下的 .jsonl）。 */
function newSessionFilesSince(agentHome, sinceMs) {
  const root = path.join(agentHome, "agent", "sessions");
  const found = [];
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        try {
          if (fs.statSync(p).mtimeMs >= sinceMs) found.push(path.relative(root, p));
        } catch {
          // 刚被清掉的文件不算
        }
      }
    }
  };
  walk(root);
  return found;
}
/** 当前这个开发实例的启动日志（重起脚本往里写它设了哪个目录）。 */
const startupLogOf = () => {
  const devPort = Number(String(process.env.JISHU_DEV_PORT || "").trim() || 1420);
  return readText(path.join(ROOT, "scripts", "e2e", "results", `dev-instance-${devPort}.log`));
};

export const cases = [
  {
    id: "R17-1",
    name: "运行器的锁：第二个运行器立刻被拒",
    feature: "运行器实例锁",
    needs: "none",
    steps: "本运行器正在跑（持锁）时，再起一个 node scripts/e2e/run.mjs --suite smoke 对同一实例",
    expect: "第二个立刻退出（退出码 2）、报「这个实例上已经有一个测试在跑」并带开始时间与进程号；本运行器不受影响继续跑",
    async run(ctx) {
      must(fs.existsSync(LOCK_PATH), `本运行器的实例锁文件应在：${LOCK_PATH}`);
      const child = await runScript("scripts/e2e/run.mjs", ["--suite", "smoke", "--no-lang-switch"], {
        timeoutMs: 120000,
        // 剥掉按计划跑传下来的锁令牌：子进程扮演的是「另一个独立的运行器」，
        // 不剥的话它会被当成自己人继承持锁、径直附着（那样测的就不是锁了）
        envOverride: { JISHU_E2E_LOCK_TOKEN: "" },
      });
      must(child.code === 2, `第二个运行器应被锁拒绝（退出码 2），实际 ${child.code}：${child.out.slice(0, 200)}`);
      must(child.out.includes("已经有一个测试在跑"), `拒绝话术不对：${child.out.slice(0, 300)}`);
      must(/进程号 \d+/.test(child.out), "拒绝话术里应带持锁进程号");
      // 本运行器不受影响：还能驱动实例
      const sessions = await ctx.app.invoke("chat_active_sessions");
      must(Array.isArray(sessions), "本运行器与实例的连接应仍然可用");
      return { childCode: child.code, holder: (child.out.match(/进程号 (\d+)/) || [])[1] ?? "" };
    },
  },
  {
    id: "R17-2",
    name: "重起前先看：有人在跑时不带 --force 被拒",
    feature: "重起脚本停前检查",
    needs: "model",
    timeoutMs: 900000,
    steps: "经界面建一个 flash 测试任务（一次性目录，数数慢任务）、等到步骤执行中 → 不带 --force 跑 restart-dev.mjs 重起开发实例",
    expect: "重起被拒（退出码 5），列出是哪个任务哪一步、从什么时候起；开发实例没有被停（随后仍能经调试口驱动）",
    async run(ctx) {
      const { task, step } = await createRunningTask(ctx);
      const refused = await runScript("scripts/e2e/restart-dev.mjs", [], { timeoutMs: 180000 });
      must(refused.code === 5, `应被停前检查拒绝（退出码 5），实际 ${refused.code}：${refused.out.slice(-300)}`);
      must(refused.out.includes("执行中的步骤"), `拒绝输出应列出执行中的步骤：${refused.out.slice(-300)}`);
      must(refused.out.includes(task.title.slice(0, 12)) || refused.out.includes("第 1 步"), "拒绝输出应带任务名或步骤序号");
      must(/从 .+ 起/.test(refused.out), "拒绝输出应带从什么时候起");
      // 实例没被停：还能驱动（读任务正常、那一步还在执行中）
      const still = await ctx.app.invoke("command_center_get_task", { taskId: task.id });
      must(still.task.id === task.id, "实例应没有被停（还能读任务）");
      must(still.steps.find((s) => s.id === step.id)?.status === "running", "那一步应还在执行中");
      return { taskId: task.id, refusedAt: (refused.out.match(/从 ([^）]+) 起/) || [])[1] ?? "" };
    },
  },
  {
    id: "R17-3",
    name: "不再重派：第二实例（独立数据目录）启动，安装版档案无重派、目录无新增",
    feature: "开发实例独立数据目录",
    needs: "none",
    timeoutMs: 900000,
    steps: "对照轮：无实例动作时隔 15 秒取两轮安装版数据目录快照 → 实验轮：快照后起第二个开发实例（前端口 1421 / 调试口 9223 / 全新数据目录，经界面走完开箱引导）→ 再取快照；只读查安装版档案库第二实例启动时间窗内的「应用重启时步骤被中断」事件",
    expect: "实验轮相对快照无新增、无删除文件，档案与配置类文件哈希不变（对照轮同时量出哪些活文件本来就在变，两轮差集应同形）；档案库时间窗内重派事件为 0；新实例的数据目录里有它自己的档案库；A 实例不受影响",
    async run(ctx) {
      // 对照轮：什么都不做，两轮快照——量出安装版自己在写的活文件（证明实验轮的变更与开发实例无关）
      const c1 = snapshotHome();
      await sleep(15000);
      const c2 = snapshotHome();
      const control = diffSnapshots(c1, c2);
      // 实验轮：起第二个实例（全新数据目录，首启落在开箱引导）
      safeRemoveSync(B_HOME, { roots: [path.dirname(B_HOME)], origin: "e2e req17 B 组 home", permanent: true }); // 测试自己刚建的目录；借封装的三条：链接不进入、阈值、审计
      const e1 = snapshotHome();
      const t0 = Date.now() - 5000;
      // 启动脚本在等输入框出来；全新数据目录第一次启动落在开箱引导，引导不走完它等不到——走引导和启动脚本同时进行。
      const starting = runScript(
        "scripts/e2e/restart-dev.mjs",
        ["--start", "--dev-port", String(B_DEV_PORT), "--port", String(B_CDP_PORT), "--hub-home", B_HOME, "--target-dir", B_TARGET_DIR, "--timeout", "600000"],
        { timeoutMs: 660000, envOverride: { CARGO_TARGET_DIR: B_TARGET_DIR } },
      );
      const onboard = await walkOnboarding(B_CDP_PORT, { timeoutMs: 540000 });
      const started = await starting;
      must(onboard.ok, `第二实例没起来或引导没走完（启动退出码 ${started.code}）：${onboard.why}｜${started.out.slice(-200)}`);
      const e2 = snapshotHome();
      const experiment = diffSnapshots(e1, e2);
      const archiveChanged = experiment.changed.filter((k) => ARCHIVE_PREFIXES.some((p) => k === p || k.startsWith(p)));
      const redispatches = await countRedispatchEvents(t0, Date.now());
      const bDb = fs.existsSync(path.join(B_HOME, "command-center.db"));
      const aAlive = await ctx.app.invoke("chat_active_sessions");
      must(Array.isArray(aAlive), "A 实例（本运行器附着的）应不受影响");
      ctx.state.req17 ??= {};
      ctx.state.req17.bUp = true;
      must(experiment.added.length === 0, `安装版数据目录不应有新增文件：${JSON.stringify(experiment.added.slice(0, 5))}`);
      must(experiment.removed.length === 0, `安装版数据目录不应有删除文件：${JSON.stringify(experiment.removed.slice(0, 5))}`);
      must(archiveChanged.length === 0, `档案与配置类文件不应变：${JSON.stringify(archiveChanged.slice(0, 5))}`);
      must(redispatches === 0, `安装版档案库在第二实例启动窗口内有 ${redispatches} 条重派事件`);
      must(bDb, "第二实例的数据目录里应有它自己的档案库");
      return {
        controlChanged: control.changed.join("、") || "（无）",
        experimentChanged: experiment.changed.join("、") || "（无）",
        redispatchEvents: redispatches,
        bHomeHasArchive: bDb,
        bStartCode: started.code,
      };
    },
  },
  {
    id: "R17-4",
    name: "两个实例并存：重起 B，A 不受影响",
    feature: "前端端口可配、多实例",
    needs: "none",
    timeoutMs: 900000,
    steps: "延续 R17-3 留下的第二实例（1421 / 9223 / 独立数据目录）：核对 A 能驱动、B 在主界面 → 重起 B（不带 --force）→ 核对 B 回到主界面、A 全程能驱动 → 收尾停掉 B",
    expect: "两次核对 A 都正常（经调试口 invoke 有响应）；重起 B 退出 0、B 回到主界面；停 B 退出 0",
    async run(ctx) {
      const aBefore = await ctx.app.invoke("chat_active_sessions");
      must(Array.isArray(aBefore), "重起 B 之前 A 应能驱动");
      const restarted = await runScript(
        "scripts/e2e/restart-dev.mjs",
        ["--dev-port", String(B_DEV_PORT), "--port", String(B_CDP_PORT), "--hub-home", B_HOME, "--target-dir", B_TARGET_DIR, "--timeout", "600000"],
        { timeoutMs: 660000, envOverride: { CARGO_TARGET_DIR: B_TARGET_DIR } },
      );
      must(restarted.code === 0, `重起 B 应退出 0，实际 ${restarted.code}：${restarted.out.slice(-300)}`);
      const bUi = await walkOnboarding(B_CDP_PORT, { timeoutMs: 60000 });
      must(bUi.ok, `重起后 B 没到主界面：${bUi.why}`);
      const aAfter = await ctx.app.invoke("chat_active_sessions");
      must(Array.isArray(aAfter), "重起 B 之后 A 应不受影响");
      const stopped = await runScript("scripts/e2e/restart-dev.mjs", ["--stop", "--dev-port", String(B_DEV_PORT), "--target-dir", B_TARGET_DIR], { timeoutMs: 180000 });
      must(stopped.code === 0, `停 B 应退出 0，实际 ${stopped.code}：${stopped.out.slice(-200)}`);
      ctx.state.req17.bUp = false;
      return { restartCode: restarted.code, stopCode: stopped.code };
    },
  },
  {
    id: "R17-5",
    name: "重起前先看：--force 才停，重起后那一步被启动恢复接着跑",
    feature: "重起脚本停前检查（force 腿）",
    needs: "model",
    timeoutMs: 1080000,
    steps: "延续 R17-2 的测试任务（那一步还在执行中）：带 --force 重起开发实例 → 等它停干净、重起、进到主界面 → 重连调试口，读回那一步的状态与时间线，收尾取消未结束的任务",
    expect: "--force 重起退出 0；那一步被启动恢复接着跑（状态回到执行中，或已走到终态）；未结束的任务被取消",
    async run(ctx) {
      const taskId = ctx.state.req17?.taskId;
      if (!taskId) ctx.skip("前面没有留下测试任务（R17-2 没跑或没建成功）");
      const forced = await runScript("scripts/e2e/restart-dev.mjs", ["--force", "--timeout", "900000"], { timeoutMs: 960000 });
      must(forced.code === 0, `--force 重起应退出 0，实际 ${forced.code}：${forced.out.slice(-300)}`);
      // 实例换了个进程，旧连接已死：重连一个新句柄做后续断言（本用例必须排在 R17-6 之外的所有用例之后）
      const fresh = await open({});
      try {
        const detail = await fresh.invoke("command_center_get_task", { taskId });
        const step = detail.steps.find((s) => s.id === ctx.state.req17.stepId) ?? detail.steps[0];
        const known = ["running", "completed", "failed", "interrupted", "blocked", "queued", "ready", "skipped", "cancelled", "paused"];
        must(known.includes(step.status), `重起后那一步状态不在已知集合：${step.status}；${timeline(detail)}`);
        must(step.status !== "interrupted" || timeline(detail).includes("重新执行") || timeline(detail).includes("重启"), "被打断的那一步应有启动恢复接着跑的记录");
        let cancelled = "已结束，无需取消";
        if (!ENDED.includes(detail.task.status)) {
          await fresh.invoke("command_center_cancel_task", { taskId });
          cancelled = "已取消";
        }
        return { forcedCode: forced.code, stepStatus: step.status, taskStatus: detail.task.status, cancelled };
      } finally {
        await fresh.close().catch(() => {});
      }
    },
  },
  {
    id: "R17-6",
    name: "从带 JISHU_HUB_HOME 的环境里起开发实例，不落到安装版的目录",
    feature: "带进来的 JISHU_HUB_HOME 不落到安装版目录",
    needs: "none",
    timeoutMs: 960000,
    steps: "记下实例当前的任务清单（-dev 那份档案）→ 带着外层环境变量 JISHU_HUB_HOME=<用户主目录>/.jishu-hub（不给 --hub-home、不带确认变量）重起开发实例 → 重连读任务清单、看分派者工作目录、查安装版档案库这一窗的重派事件",
    expect: "重起退出 0；输出与启动日志里有「忽略了外层环境变量里的 JISHU_HUB_HOME」、机枢数据目录是应用缺省（~/.jishu-hub-dev）；重连后任务清单还是原来那份（数据目录没换成安装版的）；~/.jishu-hub-dev/command-center/dispatcher 在；安装版档案库这一窗内重派事件为 0",
    async run(ctx) {
      // R17-5 刚重起过实例时，运行器原来的句柄已经死了：自己开新句柄取「重起前」的基线
      const before = await open({});
      let beforeIds;
      try {
        beforeIds = ((await before.invoke("command_center_list_tasks")) || []).map((t) => String(t.id)).sort();
      } finally {
        await before.close().catch(() => {});
      }
      const t0 = Date.now() - 5000;
      const restarted = await runScript("scripts/e2e/restart-dev.mjs", ["--timeout", "900000"], {
        timeoutMs: 960000,
        // 扮演从机枢注入过的环境里起实例：外层环境带着指向安装版缺省目录的 JISHU_HUB_HOME、没有确认变量
        envOverride: { JISHU_HUB_HOME: INSTALL_HOME, JISHU_HUB_HOME_CONFIRMED: "" },
      });
      must(restarted.code === 0, `带注入环境变量的重起应照常完成（退出码 ${restarted.code}）：${restarted.out.slice(-300)}`);
      must(restarted.out.includes("忽略了外层环境变量里的 JISHU_HUB_HOME"), `重起输出应写明忽略了外层环境变量：${restarted.out.slice(-300)}`);
      must(restarted.out.includes("应用缺省（~/.jishu-hub-dev"), `重起输出应报应用缺省的数据目录：${restarted.out.slice(-300)}`);
      // 启动日志（dev-instance-<前端端口>.log，重起脚本 appendLog 写进去的）里也要有那一行
      const devPort = Number(String(process.env.JISHU_DEV_PORT || "").trim() || 1420);
      const logPath = path.join(ROOT, "scripts", "e2e", "results", `dev-instance-${devPort}.log`);
      const startupLog = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
      must(startupLog.includes("忽略了外层环境变量里的 JISHU_HUB_HOME"), `启动日志里应有「忽略了」那一行：${logPath}`);
      // 实例换了个进程：重连读清单——还是同一份档案，才说明实例没落到安装版的目录上
      const fresh = await open({});
      try {
        const afterIds = ((await fresh.invoke("command_center_list_tasks")) || []).map((t) => String(t.id)).sort();
        must(
          JSON.stringify(afterIds) === JSON.stringify(beforeIds),
          `重起后任务清单应还是同一份档案的（重起前 ${beforeIds.length} 条 / 重起后 ${afterIds.length} 条；本用例要求实例先用开发构建的缺省目录 ~/.jishu-hub-dev 起——换到别的档案或实例原本不在缺省目录都会在这里红）`,
        );
      } finally {
        await fresh.close().catch(() => {});
      }
      must(
        fs.existsSync(path.join(os.homedir(), ".jishu-hub-dev", "command-center", "dispatcher")),
        "分派者工作目录应在 ~/.jishu-hub-dev/command-center/dispatcher 下",
      );
      const redispatches = await countRedispatchEvents(t0, Date.now());
      must(redispatches === 0, `安装版档案库在这一窗内有 ${redispatches} 条重派事件`);
      return { restartCode: restarted.code, tasksBefore: beforeIds.length, redispatchEvents: redispatches };
    },
  },
  {
    id: "R17-7",
    name: "开发实例用自己的智能体目录：用户全局的 MCP 配置和安装版的目录都不动",
    feature: "开发构建的缺省智能体目录",
    needs: "none",
    timeoutMs: 1200000,
    steps: "记下安装版智能体目录里三份配置和用户全局 mcp.json 的哈希 → 不带 --agent-home 重起开发实例 → 再比哈希；看开发目录下它自己的那几样在不在",
    expect: "重起退出 0、输出报智能体目录是应用缺省（~/.jishu-agent-dev）；~/.jishu-agent-dev/agent/settings.json 在；~/.jishu-agent-dev/.config/mcp/mcp.json 在、登记的是 jishu-cli；四份受保护的文件哈希不变",
    async run() {
      const before = snapshotProtected();
      const restarted = await runScript("scripts/e2e/restart-dev.mjs", ["--timeout", "900000"], {
        timeoutMs: 960000,
        envOverride: { JISHU_AGENT_DIR: "", JISHU_AGENT_DIR_CONFIRMED: "" },
      });
      must(restarted.code === 0, `重起应退出 0，实际 ${restarted.code}：${restarted.out.slice(-300)}`);
      must(restarted.out.includes("应用缺省（~/.jishu-agent-dev"), `重起输出应报应用缺省的智能体目录：${restarted.out.slice(-400)}`);
      must(fs.existsSync(path.join(DEV_AGENT_HOME, "agent", "settings.json")), `开发目录下应有 agent/settings.json：${DEV_AGENT_HOME}`);
      const ownMcp = path.join(DEV_AGENT_HOME, ".config", "mcp", "mcp.json");
      must(fs.existsSync(ownMcp), `开发目录下应有它自己的 MCP 配置：${ownMcp}`);
      must(readText(ownMcp).includes("jishu-cli"), "开发目录自己的 MCP 配置里应登记 jishu-cli");
      const changed = changedProtected(before, snapshotProtected());
      must(changed.length === 0, `开发实例起停一轮，这些文件不该变：${changed.join("、")}`);
      return { restartCode: restarted.code, protectedChanged: changed.join("、") || "（无）" };
    },
  },
  {
    id: "R17-8",
    name: "从带 JISHU_AGENT_DIR 的环境里起开发实例，不落到安装版的智能体目录",
    feature: "带进来的 JISHU_AGENT_DIR 不落到安装版目录",
    needs: "none",
    timeoutMs: 1200000,
    steps: "记下四份受保护文件的哈希 → 带着外层环境变量 JISHU_AGENT_DIR=<用户主目录>/.jishu-agent（不给 --agent-home、不带确认变量）重起开发实例 → 再比哈希",
    expect: "重起退出 0；输出与启动日志里有「忽略了外层环境变量里的 JISHU_AGENT_DIR」、智能体目录是应用缺省；四份受保护的文件哈希不变",
    async run() {
      const before = snapshotProtected();
      const restarted = await runScript("scripts/e2e/restart-dev.mjs", ["--timeout", "900000"], {
        timeoutMs: 960000,
        // 扮演从带进来的环境里起实例：外层环境带着指向安装版目录的 JISHU_AGENT_DIR、没有确认变量
        envOverride: { JISHU_AGENT_DIR: INSTALL_AGENT_HOME, JISHU_AGENT_DIR_CONFIRMED: "" },
      });
      must(restarted.code === 0, `带外层环境变量的重起应照常完成（退出码 ${restarted.code}）：${restarted.out.slice(-300)}`);
      must(restarted.out.includes("忽略了外层环境变量里的 JISHU_AGENT_DIR"), `重起输出应写明忽略了外层环境变量：${restarted.out.slice(-400)}`);
      must(restarted.out.includes("应用缺省（~/.jishu-agent-dev"), `重起输出应报应用缺省的智能体目录：${restarted.out.slice(-400)}`);
      must(startupLogOf().includes("忽略了外层环境变量里的 JISHU_AGENT_DIR"), "启动日志里应有「忽略了外层环境变量里的 JISHU_AGENT_DIR」那一行");
      const changed = changedProtected(before, snapshotProtected());
      must(changed.length === 0, `开发实例起停一轮，这些文件不该变：${changed.join("、")}`);
      return { restartCode: restarted.code, protectedChanged: changed.join("、") || "（无）" };
    },
  },
  {
    id: "R17-9",
    name: "--agent-home 指一份新目录：装到那一份里，模型配置从安装版带一份",
    feature: "重起脚本的 --agent-home",
    needs: "none",
    timeoutMs: 2400000,
    steps: "删掉探针目录 → 记下四份受保护文件的哈希、记下开始时刻 → 带 --agent-home <探针目录> 重起开发实例（新目录第一次启动：现装运行时和内置扩展）→ 看目录里的东西、比哈希",
    expect: "重起退出 0；输出报智能体目录就是探针目录；探针目录下有 agent/settings.json；安装版有模型配置时探针目录里也有、且和那一份逐字相同；四份受保护的文件哈希不变。到主界面的秒数记进结果",
    async run() {
      safeRemoveSync(PROBE_AGENT_HOME, { roots: [path.dirname(PROBE_AGENT_HOME)], origin: "e2e req17 探针 agent home", permanent: true }); // 测试自己刚建的目录；借封装的三条：链接不进入、阈值、审计
      const before = snapshotProtected();
      const t0 = Date.now();
      const restarted = await runScript("scripts/e2e/restart-dev.mjs", ["--agent-home", PROBE_AGENT_HOME, "--timeout", "1800000"], {
        timeoutMs: 1860000,
        envOverride: { JISHU_AGENT_DIR: "", JISHU_AGENT_DIR_CONFIRMED: "" },
      });
      const seconds = Math.round((Date.now() - t0) / 1000);
      must(restarted.code === 0, `指定新目录的重起应退出 0（用了 ${seconds} 秒），实际 ${restarted.code}：${restarted.out.slice(-400)}`);
      must(restarted.out.includes(`智能体目录 ${PROBE_AGENT_HOME}`), `重起输出应报智能体目录是探针目录：${restarted.out.slice(-400)}`);
      must(fs.existsSync(path.join(PROBE_AGENT_HOME, "agent", "settings.json")), `探针目录下应有 agent/settings.json：${PROBE_AGENT_HOME}`);
      const installedModels = path.join(INSTALL_AGENT_HOME, "agent", "models.json");
      const seeded = path.join(PROBE_AGENT_HOME, "agent", "models.json");
      const installedHasModels = fs.existsSync(installedModels);
      if (installedHasModels) {
        must(fs.existsSync(seeded), "新目录第一次用，应从安装版那一份拷一份模型配置过来");
        must(readText(seeded) === readText(installedModels), "拷过来的模型配置应和安装版那一份逐字相同");
      }
      const changed = changedProtected(before, snapshotProtected());
      must(changed.length === 0, `新目录起一轮，这些文件不该变：${changed.join("、")}`);
      return {
        restartCode: restarted.code,
        toMainUiSeconds: seconds,
        installedHasModels,
        modelsSeeded: fs.existsSync(seeded),
        protectedChanged: changed.join("、") || "（无）",
      };
    },
  },
  {
    id: "R17-10",
    name: "在新目录里发一轮对话：会话文件落在它自己的 sessions 下，安装版的会话目录没有新增",
    feature: "引擎用的和机枢取的是同一份目录",
    needs: "model",
    timeoutMs: 1500000,
    steps: "延续 R17-9 的实例（智能体目录是探针目录）：新建对话发一句话、等回合结束 → 数两个目录里这一窗新写出来的会话文件 → 收尾不带 --agent-home 重起回缺省目录",
    expect: "探针目录的 agent/sessions 下有新的会话文件；安装版的 agent/sessions 下这一窗一个都没多",
    async run(ctx) {
      const fresh = await open({});
      try {
        await fresh.ensureWorkspace();
        await fresh.closeGuideCards();
        await fresh.newConversation();
        const since = Date.now() - 2000;
        const sentAt = Date.now();
        await fresh.send("请只回复两个字：收到");
        // 新目录第一次起引擎：运行时和内置扩展可能还在装，回合要等它们装完才开始
        const started = await fresh.page
          .locator('button[title="停止"]')
          .first()
          .waitFor({ state: "visible", timeout: 240000 })
          .then(
            () => true,
            () => false,
          );
        if (!started) ctx.skip("模型不可用：发送后 4 分钟内回合未启动（新目录第一次启动要现装运行时和内置扩展，可能还没装完）");
        const turn = await fresh.waitTurn({ budgetMs: 180000 });
        const idle = await fresh.waitIdle(4000, 120000);
        if (!turn.done || !idle.idle) throw new Error("回合未在时限内结束");
        await fresh.sleep(1500);
        const inProbe = newSessionFilesSince(PROBE_AGENT_HOME, since);
        const inInstalled = newSessionFilesSince(INSTALL_AGENT_HOME, since);
        must(inProbe.length >= 1, `探针目录的 agent/sessions 下应有这一轮的会话文件：${PROBE_AGENT_HOME}`);
        must(inInstalled.length === 0, `安装版的会话目录下这一窗不该多出会话文件：${JSON.stringify(inInstalled.slice(0, 3))}`);
        return {
          turnMs: turn.ms ?? Date.now() - sentAt,
          newSessionFilesInProbe: inProbe.length,
          newSessionFilesInInstalled: inInstalled.length,
        };
      } finally {
        await fresh.close().catch(() => {});
        // 收尾：不带 --agent-home 重起回缺省的智能体目录（探针目录按测试后不清理的规矩留着）
        const back = await runScript("scripts/e2e/restart-dev.mjs", ["--timeout", "900000"], { timeoutMs: 960000 });
        if (back.code !== 0) throw new Error(`收尾重起回缺省目录失败（退出码 ${back.code}）：${back.out.slice(-200)}`);
      }
    },
  },
];

export const suites = {
  "req17-live": {
    name: "开发实例隔离与重起安全",
    desc: "开发实例与安装版的隔离（独立数据目录不再重派）、前端端口可配多实例并存、运行器锁、重起前先看（拒绝 / --force）、带进来的 JISHU_HUB_HOME 不落到安装版目录；智能体目录也分开（缺省用自己的 ~/.jishu-agent-dev、带进来的 JISHU_AGENT_DIR 被忽略、--agent-home 指新目录、新目录里发的对话落在它自己的会话目录）。R17-2 / R17-5 / R17-10 要模型（测试任务走分派模型，默认挑 flash）；R17-5 ~ R17-10 都会把它附着的实例停一次，按这个顺序排在最后。R17-3 / R17-4 会起第二个实例（前端口 1421 / 调试口 9223 / 数据目录 ~/.jishu-hub-dev-b，留着不清理）；R17-9 / R17-10 用一份探针智能体目录 ~/.jishu-agent-dev-probe（留着不清理）",
    cases,
  },
};
