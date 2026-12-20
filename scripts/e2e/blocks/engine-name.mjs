/**
 * 积木：引擎进程防误杀（内置引擎的可执行文件改名成 jishu-engine.exe）。
 *
 * - EN-1   引擎进程叫 jishu-engine.exe、探活报的程序路径也是它；没有 node.exe 在跑 hub 的引擎（不要模型）
 * - EN-2   「按名字找 node」的三种查法都找不到任何一个引擎进程（不要模型）
 * - EN-3a  老安装自愈·准备：把引擎那一份改回改名前的样子（bin 下只有 node.exe），之后要重启应用
 *          （不要模型；**会动真实的引擎目录**；**不跟着整包跑**——要 `--only EN-3a` 单独点名，没点名时如实跳过）
 * - EN-3b  老安装自愈·核对：重启之后 bin 下重新有 jishu-engine.exe、与 node.exe 逐字节相同、记录里的
 *          布局代次是 2、起来的引擎都叫新名字（不要模型；**跑之前先把应用重起一次**）
 * - EN-3c  老安装自愈之后会话照常对话（要模型；接着 EN-3b，不用再重启）
 * - EN-4   重装运行时的时候正在跑的引擎不被打断，装完引擎还是新名字（要真实构建；**会真的重装一次运行时**）
 *
 * 关于「按名字结束 node 进程不伤引擎」（验收第 2 条）：这组用例**不真的执行**那条命令。
 * `Stop-Process -Name node`、`taskkill /IM node.exe` 作用在整台机器上——在这台机器上它会一并结束开发
 * 服务器、别的工具和运行器自己。EN-2 改为核对「这些命令按名字筛进程时用的那几种查法」确实筛不到
 * 任何一个引擎进程：Windows 按可执行文件名（映像名）认进程，按名字查不到，也就按名字结束不到。
 * 真要在包上执行一次那条命令，留给人在一台结束了 node 也不心疼的机器上做。
 *
 * 引擎目录是这个实例自己的智能体目录（开发构建 ~/.jishu-agent-dev、正式构建 ~/.jishu-agent，见 instance-paths.mjs）：
 * 除 EN-3a / EN-3b 明说的那一次改名和收尾，这里只读它。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { settleWorkspace } from "./common-v0100.mjs";

const ENGINE_NAME = "jishu-engine.exe";
const LEGACY_NAME = "node.exe";
/** 内置智能体在清单里的编号（内置运行时的探活结果挂在它下面）。 */
const BUILTIN_AGENT_ID = "jishu-self";

const runtimeRoot = () => agentHomeOfInstance();
const binDir = () => path.join(runtimeRoot(), "bin");
const engineFile = () => path.join(binDir(), ENGINE_NAME);
const legacyFile = () => path.join(binDir(), LEGACY_NAME);
const recordFile = () => path.join(runtimeRoot(), "agent-runtime.json");
/** 准备阶段（EN-3a）留给核对阶段（EN-3b）的记录——两段之间应用要重启，是两次运行。 */
const markerFile = () => path.join(os.tmpdir(), "jishu-e2e-engine-name-heal.json");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const lower = (value) => String(value || "").toLowerCase();
const firstLine = (error) => String(error?.message ?? error).split("\n")[0].slice(0, 300);
/** 这个进程的可执行文件是不是在内置运行时的 bin 目录下。 */
const runsInRuntimeBin = (item) => lower(path.dirname(item.exe || "")) === lower(binDir());
const isNamedEngine = (item) => lower(item.name) === lower(ENGINE_NAME);
/** 开发实例的页面地址是本机开发服务器（localhost:端口），正式构建是 tauri.localhost。 */
const isDevInstance = (ctx) => /^https?:\/\/localhost:\d+\//.test(ctx.page.url());

const readJsonSafe = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};
const listBin = () => {
  try {
    return fs.readdirSync(binDir()).sort();
  } catch {
    return null;
  }
};
const sha256 = (file) => {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return "";
  }
};

/**
 * 进程表（只读）。engines = 所有命令行带 `cli.js … --mode rpc` 的进程（hub 的引擎）。
 * 另外三个是「按 node 这个名字」的查法各自查到的进程号——按名字结束 node 的命令靠的就是它们：
 * Get-Process -Name node（Stop-Process -Name node）、tasklist 的映像名筛选（taskkill /IM）、
 * WMI 的 Name='node.exe'（wmic / Get-CimInstance 那一路）。
 */
const PROCESS_TABLE = `
$all = Get-CimInstance Win32_Process
$engines = @(foreach ($p in ($all | Where-Object { $_.CommandLine -like '*cli.js*' -and $_.CommandLine -like '*--mode rpc*' })) {
  [pscustomobject]@{ pid = [int]$p.ProcessId; name = [string]$p.Name; exe = [string]$p.ExecutablePath }
})
$byGetProcess = @(Get-Process -Name node -ErrorAction SilentlyContinue | ForEach-Object { [int]$_.Id })
$byWmi = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ForEach-Object { [int]$_.ProcessId })
$byTasklist = @(& tasklist.exe /FI 'IMAGENAME eq node.exe' /FO CSV /NH | ForEach-Object { if ($_ -match '^"node\\.exe","(\\d+)"') { [int]$Matches[1] } })
[pscustomobject]@{ engines = $engines; getProcessNode = @($byGetProcess); wmiNode = @($byWmi); tasklistNode = @($byTasklist) } | ConvertTo-Json -Compress -Depth 4
`;

async function readProcessTable(ctx) {
  const out = await ctx.app.runPowerShell(PROCESS_TABLE);
  return JSON.parse(String(out).replace(/^\uFEFF/, ""));
}

/** 按进程名查得到的进程号（只读）。 */
async function pidsNamed(ctx, name) {
  const out = await ctx.app.runPowerShell(`@(Get-Process -Name ${name} -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }) -join ','`);
  return out ? out.split(",").map(Number) : [];
}

/** 这些进程号里现在还活着的。 */
async function alivePids(ctx, pids) {
  if (!pids.length) return [];
  const out = await ctx.app.runPowerShell(`@(Get-Process -Id ${pids.join(",")} -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }) -join ','`);
  return out ? out.split(",").map(Number) : [];
}

const runtimeStatus = async (ctx) => (await ctx.app.invoke("agent_runtime_status").catch(() => null)) || {};

/** 等启动期的安装 / 自愈收场（状态不是 init_running）再读一次。 */
async function waitRuntimeSettled(ctx, budgetMs = 90000) {
  const deadline = Date.now() + budgetMs;
  let status = await runtimeStatus(ctx);
  while (status.state === "init_running" && Date.now() < deadline) {
    await sleep(1000);
    status = await runtimeStatus(ctx);
  }
  return status;
}

/** 跑在内置运行时上的引擎进程；一个都没有时如实跳过。应用刚启动（或启动期安装刚收场）时预热池要几秒才填上，先等一等。 */
async function requireRunningEngines(ctx, why, budgetMs = 15000) {
  const deadline = Date.now() + budgetMs;
  for (let table = await readProcessTable(ctx); ; table = await readProcessTable(ctx)) {
    const running = table.engines.filter(runsInRuntimeBin);
    if (running.length) return { table, running };
    if (Date.now() >= deadline) {
      ctx.skip(`进程表里没有跑在内置运行时上的引擎进程（${why}，等了 ${budgetMs / 1000} 秒）：预热池空着、也没有会话在跑——稍后再跑`);
    }
    await sleep(1000);
  }
}

const describe = (items) => items.map((item) => `${item.name} pid ${item.pid}`).join("、");

export const engineNameCases = [
  {
    id: "EN-1",
    name: "引擎进程叫 jishu-engine.exe，探活报的程序路径也是它；没有 node.exe 在跑 hub 的引擎",
    feature: "引擎进程命名 × 探活 / 预热池",
    steps: "看运行时 bin 目录里有没有 jishu-engine.exe → 让探活重探一次、读回内置智能体的程序路径 → 查进程表里所有跑 cli.js --mode rpc 的进程",
    expect:
      "bin\\jishu-engine.exe 在；探活报的程序路径就是它；进程表里跑在内置运行时上的引擎进程都叫 jishu-engine.exe、没有一个叫 node.exe。没有内置运行时（引擎走 PATH 上的 node）的机器如实跳过——那类机器不在防误杀的范围内；进程表里一个引擎都没有时如实跳过",
    needs: "none",
    timeoutMs: 180000,
    run: async (ctx) => {
      await settleWorkspace(ctx);
      if (!fs.existsSync(engineFile())) {
        ctx.skip(`没有找到内置引擎 ${engineFile()}：这台机器没有内置运行时（引擎走 PATH 上的 node），或运行时还没装好——不在防误杀的范围内`);
      }
      await ctx.app
        .invoke("agent_refresh_health")
        .catch((error) => ctx.warn(`探活刷新没做成（${firstLine(error)}）——程序路径按上次探活的读数核对`));
      const statuses = await ctx.app.invoke("agent_list_statuses");
      const builtin = (Array.isArray(statuses) ? statuses : []).find((item) => item?.id === BUILTIN_AGENT_ID);
      if (!builtin) ctx.skip("智能体清单里没有内置智能体，读不到探活结果");
      const probed = builtin.health?.binary_path || "";
      if (probed && lower(path.basename(probed)) !== lower(ENGINE_NAME)) {
        throw new Error(`探活起的程序是 ${probed}，不是 ${ENGINE_NAME}`);
      }
      if (!probed) ctx.warn("探活这次没有报程序路径（运行时正在替换、或还没探过）——「探活用的是新名字」这一项没核对");

      const { table, running } = await requireRunningEngines(ctx, "EN-1");
      const wrong = running.filter((item) => !isNamedEngine(item));
      if (wrong.length) {
        throw new Error(`这些进程跑在内置运行时上、名字却不是 ${ENGINE_NAME}：${describe(wrong)}`);
      }
      return {
        bin目录: listBin(),
        探活程序: probed || "（这次没报）",
        引擎进程: running.map((item) => `${item.name} pid ${item.pid}`),
        机器上叫node的进程数: table.getProcessNode.length,
      };
    },
  },
  {
    id: "EN-2",
    name: "「按名字找 node」的三种查法都找不到引擎进程；按新名字找，每一个都在",
    feature: "引擎进程命名 × 按名字结束进程",
    steps: "查进程表里跑在内置运行时上的引擎进程 → 分别用 Get-Process -Name node、tasklist 的映像名筛选、WMI 的 Name='node.exe' 查一遍 → 再按 jishu-engine 查一遍。全程只查不结束任何进程",
    expect: "三种按 node 查的进程号里没有一个是引擎进程；按 jishu-engine 查得到的进程号覆盖每一个引擎进程。没有内置运行时、或进程表里一个引擎都没有时如实跳过",
    needs: "none",
    timeoutMs: 180000,
    run: async (ctx) => {
      await settleWorkspace(ctx);
      if (!fs.existsSync(engineFile())) {
        ctx.skip(`没有找到内置引擎 ${engineFile()}：这台机器没有内置运行时（引擎走 PATH 上的 node）——不在防误杀的范围内`);
      }
      const { table, running } = await requireRunningEngines(ctx, "EN-2");
      const wrong = running.filter((item) => !isNamedEngine(item));
      if (wrong.length) {
        throw new Error(`这些进程跑在内置运行时上、名字却不是 ${ENGINE_NAME}：${describe(wrong)}`);
      }
      const enginePids = running.map((item) => item.pid);
      const lookups = [
        ["Get-Process -Name node", table.getProcessNode],
        ["tasklist /FI \"IMAGENAME eq node.exe\"", table.tasklistNode],
        ["WMI Name='node.exe'", table.wmiNode],
      ];
      for (const [how, pids] of lookups) {
        const hit = pids.filter((pid) => enginePids.includes(pid));
        if (hit.length) throw new Error(`按「${how}」查到了引擎进程：${hit.join(", ")}（引擎进程 ${enginePids.join(", ")}）`);
      }
      const byNewName = await pidsNamed(ctx, "jishu-engine");
      const missing = enginePids.filter((pid) => !byNewName.includes(pid));
      if (missing.length) throw new Error(`按 jishu-engine 这个名字找不到引擎进程：${missing.join(", ")}`);
      return {
        引擎进程: describe(running),
        按node查到的进程数: lookups.map(([how, pids]) => `${how}：${pids.length} 个`),
        按新名字查到: `${byNewName.length} 个`,
        没有执行结束进程的命令: true,
      };
    },
  },
  {
    id: "EN-3a",
    name: "老安装自愈·准备：把引擎那一份改回改名前的样子（bin 下只有 node.exe）",
    feature: "引擎进程命名 × 老安装自愈",
    steps: "看运行时 bin 目录 → 改名前留下的 node.exe 不在：把 jishu-engine.exe 改名成 node.exe；已经在：把 jishu-engine.exe 挪成安装器认的「旧文件」名 → 记下这次造的样子（留给 EN-3b）。**跑完要重启应用，再跑 EN-3b**",
    expect: "改完 bin 下没有 jishu-engine.exe；正在跑的引擎进程不受影响（改名不打断它们）。没有内置运行时时如实跳过",
    needs: "none",
    timeoutMs: 120000,
    run: async (ctx) => {
      await settleWorkspace(ctx);
      // 这一条会动真实的引擎目录，做完还必须重起应用再跑 EN-3b：不跟着整包跑，要单独点名（--only EN-3a）才做。
      // 整包跑过一次的教训：EN-3a 做了、中间没重起，EN-3b 红在「自愈没有做」，真实的引擎目录停在了造出来的样子，
      // 之后要重起一次应用才由自愈收回来。
      if (!ctx.named?.("EN-3a")) {
        ctx.skip("这一条会动真实的引擎目录、做完还要重起应用——不跟着整包跑；要用 --only EN-3a 单独点名，跑完重起应用再跑 EN-3b、EN-3c");
      }
      const before = listBin();
      if (!before?.includes(ENGINE_NAME)) {
        ctx.skip(`运行时 bin 目录里没有 ${ENGINE_NAME}（${binDir()}）：没有内置运行时可以造，或者上次准备之后还没重启（先重启应用、跑 EN-3b）`);
      }
      const hadLegacy = before.includes(LEGACY_NAME);
      if (hadLegacy) {
        // 这份安装之前自愈过，改名前留下的 node.exe 还在：新名字那一份挪成安装器认的「旧文件」名，产品下次启动自己清扫
        fs.renameSync(engineFile(), `${engineFile()}.old-${Date.now()}`);
      } else {
        // 改回改名前的样子：引擎这一份就叫 node.exe（运行中的文件可以改名，用它的进程不受影响）
        fs.renameSync(engineFile(), legacyFile());
      }
      const after = listBin();
      if (after.includes(ENGINE_NAME)) throw new Error(`改名之后 bin 下还有 ${ENGINE_NAME}：${after.join("、")}`);
      const record = readJsonSafe(recordFile());
      const marker = {
        hadLegacy,
        layoutBefore: record && Object.prototype.hasOwnProperty.call(record, "layout") ? record.layout : null,
        at: Date.now(),
      };
      fs.writeFileSync(markerFile(), JSON.stringify(marker));
      return {
        改名前: before,
        改名后: after,
        造出来的样子: hadLegacy ? "bin 下 node.exe（原有的）+ 挪开的 jishu-engine.exe.old-*" : "bin 下只有 node.exe",
        记录里的布局代次: marker.layoutBefore === null ? "（没有这一项）" : String(marker.layoutBefore),
        下一步: "重启应用（启动时自愈），再跑 EN-3b",
      };
    },
  },
  {
    id: "EN-3b",
    name: "老安装自愈·核对：重启之后 bin 下重新有 jishu-engine.exe，起来的引擎都叫新名字",
    feature: "引擎进程命名 × 老安装自愈",
    steps: "（先把应用重起一次）读准备阶段留下的记录 → 等启动期的安装 / 自愈收场 → 看 bin 目录、两份文件是不是逐字节相同、记录里的布局代次 → 查进程表里的引擎进程",
    expect: "jishu-engine.exe 重新在；准备时造的是「只有 node.exe」的话，它和 jishu-engine.exe 逐字节相同、旧文件还在；记录里的布局代次是 2；跑在内置运行时上的引擎进程都叫 jishu-engine.exe、没有 node.exe 在跑 hub 的引擎。没跑过 EN-3a 时如实跳过。收尾把准备时改名的那一份删掉（逐字节相同才删）",
    needs: "none",
    timeoutMs: 300000,
    restore: restoreAfterHeal,
    run: async (ctx) => {
      await settleWorkspace(ctx);
      const marker = readJsonSafe(markerFile());
      if (!marker) ctx.skip("没有找到准备阶段留下的记录——先跑 EN-3a，重启应用，再跑这一条");
      // 只等启动期的安装收场，不要求状态是 ready：开发实例没有随包的运行时包，状态会停在 mismatch，
      // 但自愈照样做（安装没成的那条路也会走）；正式构建上装完就是 ready。
      const status = await waitRuntimeSettled(ctx);
      if (status.state === "init_running") throw new Error("等了 90 秒，启动期的安装 / 初始化还没收场");
      const bin = listBin();
      if (!bin?.includes(ENGINE_NAME)) throw new Error(`重启之后 bin 下还是没有 ${ENGINE_NAME}（${bin ? bin.join("、") : "目录读不到"}）——自愈没有做`);
      const facts = { 运行时状态: status.state, 失败原因: status.last_error || "无", 记录: marker, 自愈后的bin目录: bin };
      if (!marker.hadLegacy) {
        const [legacyHash, engineHash] = [sha256(legacyFile()), sha256(engineFile())];
        if (!legacyHash) throw new Error(`准备时改名的 ${legacyFile()} 不见了`);
        if (legacyHash !== engineHash) throw new Error(`${ENGINE_NAME}（${engineHash.slice(0, 12)}…）和 ${LEGACY_NAME}（${legacyHash.slice(0, 12)}…）不是同一份文件`);
        facts.两份逐字节相同 = true;
      } else {
        facts.两份逐字节相同 = "没核对（准备时 node.exe 是原有的那份，自愈只把新名字那一份复制了出来）";
      }
      const record = readJsonSafe(recordFile());
      if (record?.layout !== 2) throw new Error(`记录里的布局代次是 ${JSON.stringify(record?.layout)}，不是 2`);
      if (marker.layoutBefore === null) facts.布局代次 = "准备时没有这一项 → 自愈后记成 2";
      else ctx.warn(`准备时记录里的布局代次已经是 ${marker.layoutBefore}——「自愈后才记成 2」这一项没核对`);
      // 刚重启：启动期安装收场后预热池才起进程，多等一会儿
      const { running } = await requireRunningEngines(ctx, "EN-3b", 45000);
      const wrong = running.filter((item) => !isNamedEngine(item));
      if (wrong.length) throw new Error(`重启之后跑在内置运行时上的引擎进程里还有叫 ${LEGACY_NAME} 的：${describe(wrong)}`);
      facts.引擎进程 = running.map((item) => `${item.name} pid ${item.pid}`);
      return facts;
    },
  },
  {
    id: "EN-3c",
    name: "老安装自愈之后会话照常对话",
    feature: "引擎进程命名 × 会话",
    steps: "（接着 EN-3b，不用再重启）新对话发一句带编号的话，等回合结束，读会话落盘",
    expect: "回合正常结束、助手回了话、会话落盘里有这句话。模型不可用时如实跳过；测试会话留在项目里",
    needs: "model",
    timeoutMs: 300000,
    run: async (ctx) => {
      const { app } = ctx;
      await settleWorkspace(ctx);
      if (!fs.existsSync(engineFile())) ctx.skip(`没有内置引擎 ${engineFile()}——先跑 EN-3a、重启、EN-3b`);
      await app.closeGuideCards();
      await app.newConversation();
      const mark = `E2E-EN3C-${String(Date.now()).slice(-6)}`;
      const since = Date.now();
      await app.send(`不要调用任何工具，只回复一个字：好。（${mark}）`);
      if (!(await app.awaitTurnStart(30000))) ctx.skip("模型不可用：30 秒内回合未启动");
      await app.waitTurn({ budgetMs: 180000, approvals: "deny" });
      const truth = await ctx.truth(since, [mark]);
      if (!truth?.found?.[mark]?.user) throw new Error("会话落盘里没有刚发的那句话");
      if (!truth.assistants.length) throw new Error("回合结束了，但助手没有回话");
      return { 会话: truth.file, 助手回复: truth.assistants[0] };
    },
  },
  {
    id: "EN-4",
    name: "重装运行时的时候正在跑的引擎不被打断，装完引擎还是新名字",
    feature: "引擎进程命名 × 运行时安装 / 更新",
    steps: "记下正在跑的引擎进程 → 调「安装内置运行时」那条命令（环境检测页手动安装走的同一条）重装一遍 → 等它返回 → 看那几个进程还在不在、bin 目录、探活、运行时状态",
    expect:
      "安装成功；更新前在跑的引擎进程没有被这一下打断；bin\\jishu-engine.exe 在、bin 下没有 node.exe；装完的引擎能跑、报的是这一版应有的版本；运行时状态 ready、没有失败原因。被改名挪开的旧文件等用它的进程退出后才清得掉（下次启动清扫）。有会话的回合在跑时产品会拒绝重装——如实跳过；开发实例没有随包的运行时压缩包，跳过",
    needs: "build",
    timeoutMs: 600000,
    run: async (ctx) => {
      await settleWorkspace(ctx);
      if (isDevInstance(ctx)) ctx.skip("开发实例没有随包的运行时压缩包，装不了——这条要直启正式构建（或装好的应用）再跑");
      if (!fs.existsSync(engineFile())) ctx.skip(`没有找到内置引擎 ${engineFile()}：这台机器没有内置运行时`);
      const live = await ctx.app.invoke("chat_active_sessions").catch(() => null);
      if (Array.isArray(live) && live.length) ctx.skip(`有 ${live.length} 个会话的回合正在跑：产品会拒绝重装运行时（不打断它们）——等它们结束再跑`);
      const { running } = await requireRunningEngines(ctx, "EN-4");
      const binBefore = listBin();

      const started = Date.now();
      const summary = await ctx.app.invoke("install_agent_command", { command: "jishu-hub-internal-install" }).catch((error) => {
        const message = firstLine(error);
        if (/正在运行/.test(message)) ctx.skip(`产品拒绝了这次重装：${message}`);
        throw new Error(`重装运行时失败：${message}`);
      });
      const tookMs = Date.now() - started;

      const status = await waitRuntimeSettled(ctx);
      if (status.state !== "ready") throw new Error(`装完之后运行时状态是 ${status.state}，不是 ready`);
      if (status.last_error) throw new Error(`装完之后运行时还留着失败原因：${status.last_error}`);
      const bin = listBin();
      if (!bin?.includes(ENGINE_NAME)) throw new Error(`装完之后 bin 下没有 ${ENGINE_NAME}：${bin?.join("、")}`);
      if (bin.includes(LEGACY_NAME)) throw new Error(`装完之后 bin 下还有改名前留下的 ${LEGACY_NAME}`);

      await ctx.app.invoke("agent_refresh_health").catch((error) => ctx.warn(`探活刷新没做成（${firstLine(error)}）`));
      const statuses = await ctx.app.invoke("agent_list_statuses");
      const builtin = (Array.isArray(statuses) ? statuses : []).find((item) => item?.id === BUILTIN_AGENT_ID);
      const version = builtin?.health?.version || "";
      if (!builtin?.health?.installed) throw new Error("装完之后内置智能体判为未安装");
      if (status.expected && version !== status.expected) throw new Error(`装完的引擎报的版本是 ${version}，这一版应为 ${status.expected}`);

      const alive = await alivePids(ctx, running.map((item) => item.pid));
      if (!alive.length) throw new Error(`重装之前在跑的 ${running.length} 个引擎进程（${describe(running)}）重装之后一个都不在了`);
      const gone = running.filter((item) => !alive.includes(item.pid)).map((item) => item.pid);
      if (gone.length) ctx.warn(`重装之前在跑的引擎进程里有 ${gone.length} 个（${gone.join(", ")}）在这期间退出了——多半是预热池的空闲回收；「不被打断」按其余 ${alive.length} 个核对`);
      return {
        安装返回: String(summary).split("\n")[0],
        耗时毫秒: tookMs,
        重装前bin目录: binBefore,
        重装后bin目录: bin,
        重装前在跑的引擎进程: describe(running),
        重装后还在的: alive.length,
        装完的引擎版本: version,
        遗留的旧文件: bin.filter((name) => name.includes(".old-")).length,
      };
    },
  },
];

/** EN-3b 的收尾：把准备阶段改名的那一份收走。只有它和新名字那一份逐字节相同才删（那是自愈复制出来的同一份）。 */
async function restoreAfterHeal(_ctx) {
  const marker = readJsonSafe(markerFile());
  if (!marker) return { 还原: "没有准备阶段的记录，不需要" };
  const note = [];
  if (!marker.hadLegacy && fs.existsSync(legacyFile())) {
    const [legacyHash, engineHash] = [sha256(legacyFile()), sha256(engineFile())];
    if (legacyHash && legacyHash === engineHash) {
      try {
        fs.unlinkSync(legacyFile());
        note.push(`删掉了自愈复制出来的 ${LEGACY_NAME}`);
      } catch (error) {
        note.push(`${LEGACY_NAME} 没删掉（${firstLine(error)}）——还有进程在用它，下次升级会清`);
      }
    } else {
      note.push(`${LEGACY_NAME} 和 ${ENGINE_NAME} 不是同一份文件，没动它`);
    }
  }
  if (fs.existsSync(markerFile())) fs.unlinkSync(markerFile());
  return { 还原: note.join("；") || "没有要收的", 记录: marker };
}
