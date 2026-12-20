#!/usr/bin/env node
/**
 * restart-dev.mjs —— 重起开发实例（`npm run tauri dev` 起的那一个）。仅 Windows。
 *
 * 测试计划里「场景包」一格写「重启实例」的行是重起点：按计划跑（run.mjs --plan … --run --restart-script scripts/e2e/restart-dev.mjs）
 * 走到那里执行本文件。退出码不是 0，计划就停在这一行，后面的用例记「没测到」。
 *
 * 用法（仓库根目录）：
 *   node scripts/e2e/restart-dev.mjs                  停掉这个仓库的开发实例，再起一个带调试口的，等它进到主界面
 *   node scripts/e2e/restart-dev.mjs --list           只列出会停掉哪些进程，不动任何东西
 *   node scripts/e2e/restart-dev.mjs --stop           只停
 *   node scripts/e2e/restart-dev.mjs --start          只起（开发实例已经在跑时拒绝——重起就不带 --start）
 *   node scripts/e2e/restart-dev.mjs --help           只打印用法
 *   可选：--repo <仓库目录>      默认：本文件所在的仓库（要重起的是别的工作树的实例就指过去）
 *         --target-dir <目录>    开发构建的产物目录：默认 <仓库>/src-tauri/target，环境变量 CARGO_TARGET_DIR 设了就用它
 *         --port <调试口>        默认和运行器同一个（环境变量 JISHU_CDP_URL 里的端口，没设就是 9222）
 *         --profile <目录>       网页进程的用户数据目录，默认 scripts/e2e/results/webview-profile；--no-profile 不设
 *         --hub-home <目录>      这个实例的机枢数据目录（设成环境变量 JISHU_HUB_HOME 传给应用，同时设确认变量
 *                                JISHU_HUB_HOME_CONFIRMED——开发构建要用安装版的缺省目录 ~/.jishu-hub 那一份，
 *                                靠的就是这个确认变量）。不给就用应用的缺省（开发构建缺省 ~/.jishu-hub-dev）。
 *                                一个工作树一个实例时各用各的数据目录，和安装版（~/.jishu-hub）不再共用——重起它
 *                                就不会把安装版里正在跑的步骤重派一遍。重起前检查（看里面有没有人在跑）也查这个目录那个实例。
 *                                外层环境变量里的 JISHU_HUB_HOME 不再照用：机枢给执行者的命令行环境注入的正是它
 *                                （值是机枢自己的数据目录），带下去开发实例就会落到安装版的目录上——一律剥掉，
 *                                启动日志里写明「忽略了外层环境变量里的 JISHU_HUB_HOME」。要指定数据目录只有
 *                                --hub-home 这一个口子。
 *         --agent-home <目录>    这个实例的智能体目录（引擎、会话文件、扩展、模型配置所在；设成环境变量 JISHU_AGENT_DIR
 *                                传给应用，同时设确认变量 JISHU_AGENT_DIR_CONFIRMED）。不给就用应用的缺省（开发构建缺省
 *                                ~/.jishu-agent-dev）。和安装版的 ~/.jishu-agent 分开——开发实例里装卸扩展、换引擎版本、
 *                                跑迁移、留测试会话，都碰不到安装版那一份。第一次用一份新目录时应用会从安装版拷一份
 *                                模型配置过去。外层环境变量里的 JISHU_AGENT_DIR 不照用（道理同上），一律剥掉；要指定
 *                                智能体目录只有 --agent-home 这一个口子。
 *         --timeout <毫秒>       等主界面最多等多久（默认 600000：改过 Rust 的话，起来之前要先编译）
 *
 * 只停「这个仓库的开发实例」，不按进程名杀：
 *   - 根：可执行文件是 <产物目录>/debug/jishu-hub.exe 的进程；命令行里带着 <仓库>\node_modules\ 的 vite 和 tauri 命令行这两个 node 进程；
 *   - 根的后代里名字认得的那几种（引擎 jishu-engine、jishu-cli、cargo、esbuild、网页进程）。
 * 后代里别的名字（应用替人打开的资源管理器窗口、浏览器、编辑器……）一律不碰；不认识的那些跟着根一起断掉管道，自己会退出。
 * 安装版（可执行文件在别处）、别的仓库 / 工作树的实例、vitest 都不会碰。安装版还开着的时候，网页进程也不碰
 * （不独立的网页进程可能正被它用着）。
 * 机枢数据目录分开了：开发构建缺省用自己的 `~/.jishu-hub-dev`（或 --hub-home 指的那份），
 * 和安装版的 `~/.jishu-hub` 不再共用——开发实例的启动恢复碰不到安装版的任务。外层环境变量里的
 * JISHU_HUB_HOME 不再照用（多半是机枢注入的，值就是安装版的目录）：一律剥掉、用开发构建的
 * 缺省目录，启动日志写明；要指定数据目录只有 --hub-home 这一个口子，给了它同时设确认变量
 * JISHU_HUB_HOME_CONFIRMED（应用那一侧同一套判定：开发构建 + 变量指向安装版缺省目录 +
 * 没带确认变量 → 忽略）。智能体目录也分开了：开发构建缺省用自己的 `~/.jishu-agent-dev`（或 --agent-home
 * 指的那份），和安装版的 `~/.jishu-agent` 不再共用；外层环境变量里的 JISHU_AGENT_DIR 同样剥掉。
 * 停之前先看：经调试口只读查这个
 * 实例自己的数据目录里有没有在跑的（执行中的任务步骤、进行中的回合），有就拒绝、--force 才停；
 * 会话文件近期有写入不再作为停的依据——那分不清是谁写的，实例自己的事问它自己。
 *
 * 网页进程默认用独立的用户数据目录：安装版正在运行时，不独立的网页进程会并进安装版那一个，调试口就起不来
 * （调试口参数只在网页进程第一次建出来的时候生效）。这个目录不入库（results/），重起多少次都是同一份。
 *
 * 退出码：0 = 停干净了 / 起来了并进到主界面；1 = 发出了停止但 10 秒内没退场，或起来了但没等到主界面；2 = 参数不对；
 *         3 = 只起（--start）时开发实例已经在跑；4 = 不是 Windows。
 */
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { CDP_ENDPOINT, isJishuPageUrl } from "./lib-pw.mjs";
import { mergeWebviewArgs } from "./start.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO = path.resolve(HERE, "..", "..");
/** vite / tauri 命令行入口脚本在命令行里的样子（按字面找，不用正则——命令行里反斜杠有成双的）。 */
const VITE_ENTRY = String.raw`\vite\bin\vite.js`;
const TAURI_ENTRY = String.raw`\@tauri-apps\cli\tauri.js`;
/** 根的后代里认得、会跟着停的几种。名单以外的后代一律不碰（见文件头）。 */
const KNOWN_CHILDREN = new Set(["jishu-hub.exe", "jishu-engine.exe", "jishu-cli.exe", "cargo.exe", "esbuild.exe", "msedgewebview2.exe"]);
const KNOWN_ARGS = new Set(["repo", "target-dir", "port", "profile", "no-profile", "hub-home", "agent-home", "dev-port", "force", "timeout", "list", "stop", "start", "help", "h"]);

const USAGE = `用法：node scripts/e2e/restart-dev.mjs [--repo <仓库目录>] [--target-dir <目录>] [--port <调试口>] [--profile <目录>] [--hub-home <目录>] [--agent-home <目录>] [--dev-port <前端端口>] [--force] [--timeout <毫秒>]
       node scripts/e2e/restart-dev.mjs --list | --stop | --start
       node scripts/e2e/restart-dev.mjs --help
停掉这个仓库的开发实例（只停它：安装版、别的仓库或别的端口的实例都不碰），再起一个带调试口的，等它进到主界面。
停之前先看这个实例自己里面有没有人在跑（执行中的任务步骤、进行中的回合，经调试口只读查它自己的数据目录）——有就拒绝，--force 才停。
实例按「仓库 + 前端端口」认：同仓库起第二个实例时给它一个没被占用的 --dev-port，不会被拦。
--target-dir   开发构建的产物目录（默认 <仓库>/src-tauri/target，设了 CARGO_TARGET_DIR 就用它）
--port         调试口（默认和运行器同一个：环境变量 JISHU_CDP_URL 里的端口，没设就是 9222；多实例时每个实例要自己的调试口；停前检查也用它问实例——要停一个用别的调试口起的实例，带上它当时用的 --port）
--dev-port     前端端口（默认 1420；环境变量 JISHU_DEV_PORT 也可给；非默认端口时应用的 devUrl 由临时合并的 Tauri 配置跟上，网页进程的用户数据目录也换成每口一份，除非 --profile 显式指定）
--profile      网页进程的用户数据目录（默认 scripts/e2e/results/webview-profile，非默认前端端口时 webview-profile-<前端端口>；--no-profile 不设——安装版开着时调试口可能起不来）
--hub-home     这个实例的机枢数据目录（环境变量 JISHU_HUB_HOME + 确认变量 JISHU_HUB_HOME_CONFIRMED 一起设；不给就用应用的缺省——开发构建缺省 ~/.jishu-hub-dev，与安装版的 ~/.jishu-hub 分开。外层环境变量里的 JISHU_HUB_HOME 不再照用——多半是机枢注入的，一律剥掉、用开发构建的缺省目录）
--agent-home   这个实例的智能体目录（环境变量 JISHU_AGENT_DIR + 确认变量 JISHU_AGENT_DIR_CONFIRMED 一起设；不给就用应用的缺省——开发构建缺省 ~/.jishu-agent-dev，与安装版的 ~/.jishu-agent 分开。外层环境变量里的 JISHU_AGENT_DIR 不照用，一律剥掉）
--force        停前检查发现有人在跑（或检查不了）时仍要停
--timeout      等主界面最多等多久（默认 600000 毫秒）
退出码：0 完成；1 没停干净 / 没等到主界面；2 参数不对；3 只起（--start）时这个前端端口已被占用；4 不是 Windows；5 停之前发现这个实例里有在跑的（或检查不了），--force 才停。`;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq > 0) out[a.slice(2, eq)] = a.slice(eq + 1);
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) out[a.slice(2)] = argv[++i];
    else out[a.slice(2)] = true;
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** PowerShell 单引号字符串里的写法（路径经 -EncodedCommand 传，中文不用管；只管单引号本身）。 */
const psQuote = (s) => String(s).replace(/'/g, "''");

/**
 * 跑一段 PowerShell（-EncodedCommand 传 UTF-16LE，中文路径不经命令行转码；输出统一 UTF-8）。
 * 没用驱动库那一份：这里要把进度条关掉（「正在准备首次使用模块」的进度记录会混进错误输出，把真正的错
 * 挤出可读的范围），报错要带退出码。没有显式 exit 时，最后一句没成功（哪怕错误被 SilentlyContinue 吞了）
 * PowerShell 的退出码就是 1——所以「尽力停」那一句结尾要跟一句 exit 0，成没成靠回查进程表核对。
 */
function runPs(command) {
  const script = "$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; " + command;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return new Promise((resolve, reject) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { encoding: "utf8", windowsHide: true }, (err, stdout, stderr) => {
      if (!err) return resolve(String(stdout || ""));
      reject(new Error(`PowerShell 退出码 ${err.code ?? "?"}：${String(stderr || "").replace(/#< CLIXML[\s\S]*?<\/Objs>/g, " ").trim().slice(0, 600) || "（没有错误输出）"}`));
    });
  });
}

/** 读进程表偶发失败（大量进程正在退出的那一瞬间见过）：隔一秒再读，三次都不行才报错。 */
async function runPsRetry(command, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await runPs(command);
    } catch (e) {
      last = e;
      await sleep(1000);
    }
  }
  throw last;
}

/**
 * 属于「这个仓库的开发实例」的进程：三个根（开发构建出来的 jishu-hub.exe、vite、tauri 命令行）+ 它们的后代。
 * 后代按父子关系一层层收：进程号的父进程必须比自己早启动（防止进程号被别的程序复用后误认成后代）。
 * 给了 devPort 时只输出「监听那个前端口的实例家族」：监听口的那个 vite 沿原始父链向上的家族根
 * （tauri 命令行——中间隔着的 cmd / npm 壳不在仓库进程名单里，向上找直到碰到）+ 家族根的全部后代；
 * 同仓库另一个端口上的实例（另一棵家族树）不在内。不给 devPort 时输出全部（--list 用）。
 * 返回 [{ name, pid, ppid, exe, root }]。
 */
async function listDevProcesses({ debugExe, nodeModulesPrefix, viteEntry, tauriEntry, devPort = 0, fallbackAll = false }) {
  const out = await runPsRetry(`
$all = @(Get-CimInstance Win32_Process)
$byId = @{}
foreach ($p in $all) { $byId[[int]$p.ProcessId] = $p }
$debugExe = '${psQuote(debugExe)}'
$prefix = '${psQuote(nodeModulesPrefix)}'
$devPort = ${Number(devPort) || 0}
$fallback = ${fallbackAll ? '$true' : '$false'}
$mine = @{}
$roots = @{}
foreach ($p in $all) {
  $isApp = $p.ExecutablePath -and ([string]$p.ExecutablePath).Equals($debugExe, [StringComparison]::OrdinalIgnoreCase)
  $isDevServer = $false
  if ($p.Name -eq 'node.exe' -and $p.CommandLine) {
    $cl = [string]$p.CommandLine
    $isDevServer = $cl.IndexOf($prefix, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and ($cl.Contains('${psQuote(viteEntry)}') -or $cl.Contains('${psQuote(tauriEntry)}'))
  }
  if ($isApp -or $isDevServer) { $mine[[int]$p.ProcessId] = $p; $roots[[int]$p.ProcessId] = $true }
}
$grew = $true
while ($grew) {
  $grew = $false
  foreach ($p in $all) {
    $thisId = [int]$p.ProcessId
    if ($mine.ContainsKey($thisId)) { continue }
    $parent = $byId[[int]$p.ParentProcessId]
    if ($parent -and $mine.ContainsKey([int]$parent.ProcessId) -and $p.CreationDate -ge $parent.CreationDate) { $mine[$thisId] = $p; $grew = $true }
  }
}
$family = $null
if ($devPort -gt 0) {
  # 监听目标前端口的那个进程（应当是这棵树里的 vite）；不在仓库进程名单里就不切家族（输出空，当作没有实例在跑）
  $holder = @(Get-NetTCPConnection -LocalPort $devPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1)
  if ($holder.Count -gt 0) {
    $holderPid = [int]$holder[0].OwningProcess
    if ($mine.ContainsKey($holderPid)) {
      $family = @{}
      $family[$holderPid] = $true
      $cur = $holderPid
      $depth = 0
      while ($depth -lt 20) {
        $depth++
        $proc = $byId[$cur]
        if (-not $proc) { break }
        $ppid = [int]$proc.ParentProcessId
        if ($ppid -le 0 -or -not $byId.ContainsKey($ppid) -or $ppid -eq $cur) { break }
        if ($mine.ContainsKey($ppid)) { $family[$ppid] = $true }
        $cur = $ppid
      }
      $grew = $true
      while ($grew) {
        $grew = $false
        foreach ($p in $mine.Values) {
          $thisId = [int]$p.ProcessId
          if ($family.ContainsKey($thisId)) { continue }
          if ($family.ContainsKey([int]$p.ParentProcessId)) { $family[$thisId] = $true; $grew = $true }
        }
      }
    }
  }
}
# 给了前端端口却没有谁监听它：这个端口上没有实例，一个都不发（发全部会让 --start 把别的端口上的家族误当自己的）
$emitAll = ($devPort -le 0) -or $fallback
foreach ($p in $mine.Values) {
  if (-not $emitAll) {
    if ($family -eq $null -or -not $family.ContainsKey([int]$p.ProcessId)) { continue }
  }
  $root = if ($roots.ContainsKey([int]$p.ProcessId)) { 'root' } else { 'child' }
  '{0}|{1}|{2}|{3}|{4}' -f $p.Name, $p.ProcessId, $p.ParentProcessId, $root, $p.ExecutablePath
}
`);
  return String(out || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [name, pid, ppid, root, exe] = l.split("|");
      return { name, lower: name.toLowerCase(), pid: Number(pid), ppid: Number(ppid), root: root === "root", exe: exe || "" };
    })
    .sort((a, b) => a.pid - b.pid);
}

/**
 * 这一个停不停：根都停；后代只停认得的那几种；安装版还开着时网页进程不停。
 * keepWhy 写出不停的原因（报告里要看得到）。
 */
function decide(found, othersRunning) {
  return found.map((p) => {
    if (p.root) return { ...p, stop: true };
    if (!KNOWN_CHILDREN.has(p.lower)) return { ...p, stop: false, keepWhy: "名字不在认得的清单里，不动（包在外面的命令解释器、npm 这类会跟着自己退出；应用替人打开的窗口留着）" };
    if (p.lower === "msedgewebview2.exe" && othersRunning) return { ...p, stop: false, keepWhy: "安装版或别的 jishu-hub 开着，网页进程不动" };
    return { ...p, stop: true };
  });
}

/** 不属于这份清单的 jishu-hub 进程（安装版，或别的仓库的开发构建）。 */
async function otherHubApps(devPids) {
  const out = await runPsRetry(
    `Get-CimInstance Win32_Process -Filter "Name='jishu-hub.exe'" | Where-Object { @(${devPids.join(",")}) -notcontains [int]$_.ProcessId } | ForEach-Object { '{0}|{1}' -f $_.ProcessId, $_.ExecutablePath }`,
  );
  return String(out || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [pid, exe] = l.split("|");
      return { pid: Number(pid), exe };
    });
}

/** 这些进程号里还活着的。 */
async function stillAlive(pids) {
  if (!pids.length) return [];
  const out = await runPsRetry(`Get-CimInstance Win32_Process | ForEach-Object { $_.ProcessId }`);
  const alive = new Set(
    String(out || "")
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
      .map(Number),
  );
  return pids.filter((p) => alive.has(p));
}

/** 这个前端端口上有没有人在监听（任何进程都算——同一端口起不了第二个 vite）。 */
async function portOccupied(port) {
  const out = await runPsRetry(`@(Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue).Count`);
  return Number(String(out || "0").trim()) > 0;
}

/** 占着这个前端端口的是谁（报进程名 + 进程号；读不到时给空串）。 */
async function portHolder(port) {
  const out = await runPsRetry(`
$c = @(Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1)
if ($c.Count -gt 0) {
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$c[0].OwningProcess)" -ErrorAction SilentlyContinue
  if ($proc) { '{0}（进程号 {1}）' -f $proc.Name, $proc.ProcessId } else { '进程号 ' + $c[0].OwningProcess }
}
`);
  return String(out || "").trim();
}

const sinceText = (v) => {
  if (!v) return "未知时间";
  const ms = v > 1e12 ? v : v * 1000;
  try {
    return new Date(ms).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return String(v);
  }
};

/**
 * 停之前先看：只读查这个实例里面有没有人在跑——执行中的任务步骤
 * （指挥台档案）和进行中的回合（普通会话）。查法是经调试口连上实例让它自己答
 * （command_center_list_tasks / command_center_get_task / chat_active_sessions，都只读），
 * 不写任何数据；连不上（实例没带调试口 / 已经挂了）时如实说查不了。
 * 返回 { ok, steps:[{task, step, since}], sessions:[会话号], errors:[一句话] , why }。
 */
async function checkBusy({ cdpPort }) {
  let browser;
  try {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`, { timeout: 5000 });
    const page = browser.contexts()[0]?.pages().find((p) => isJishuPageUrl(p.url() || ""));
    if (!page) return { ok: false, steps: [], sessions: [], errors: [], why: "调试口上没有应用的页面" };
    const findings = await page.evaluate(async () => {
      const inv = (c, a = {}) => window.__TAURI_INTERNALS__.invoke(c, a);
      const out = { steps: [], sessions: [], errors: [] };
      try {
        const tasks = (await inv("command_center_list_tasks")) || [];
        for (const t of tasks.filter((x) => (x.running_steps || 0) > 0)) {
          const d = await inv("command_center_get_task", { taskId: t.id });
          for (const s of (d.steps || []).filter((x) => x.status === "running")) {
            out.steps.push({ task: t.title, step: `第 ${s.position} 步 ${s.title}`, since: s.started_at ?? s.updated_at });
          }
        }
      } catch (e) {
        out.errors.push(`指挥台查不了：${String(e).slice(0, 160)}`);
      }
      try {
        const act = (await inv("chat_active_sessions")) || [];
        out.sessions = act.map((s) => String(s.session_id ?? s.sessionId ?? "")).filter(Boolean);
      } catch (e) {
        out.errors.push(`会话查不了：${String(e).slice(0, 160)}`);
      }
      return out;
    });
    return { ok: true, why: "", ...findings };
  } catch (e) {
    return { ok: false, steps: [], sessions: [], errors: [], why: String(e?.message || e).slice(0, 200) };
  } finally {
    await browser?.close().catch(() => {});
  }
}

/** 尽力停：轮到某个进程号时它可能已经跟着父进程退了（Stop-Process 会报找不到、退出码变 1），所以不看这一句的成败，回查进程表才算数。 */
async function stopProcesses(procs) {
  if (!procs.length) return [];
  await runPs(`foreach ($procId in @(${procs.map((p) => p.pid).join(",")})) { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue }; exit 0`);
  let left = procs.map((p) => p.pid);
  for (let i = 0; i < 20 && left.length; i++) {
    await sleep(500);
    left = await stillAlive(left);
  }
  return left;
}

const describe = (p) => `${p.name} | 进程号 ${p.pid} | ${p.root ? "根" : "后代"}${p.stop ? "" : "｜不动："}${p.stop ? "" : p.keepWhy} | ${p.exe || "（路径读不到）"}`;

/**
 * 起开发实例，和当前这个会话脱钩（本脚本退了、会话断了它还活着），输出由 cmd 自己重定向进日志。
 * 不用 child_process.spawn 直接起：试过 detached + 父进程开的文件描述符——实例活着，但输出进不了日志
 * （cmd 自己的提示进得去，它起的 node 的输出丢了）。经 PowerShell 的 Start-Process 起是量过能留下完整输出的做法。
 * 命令和目录都经环境变量传，不拼进 PowerShell 的命令文本（中文、单引号、空格都不用管）。
 * 返回启动器（那个 cmd）的进程号。
 */
function launchDev({ repo, logPath, env, tauriConfigArgs = [] }) {
  // 临时合并的 Tauri 配置经 npm 转给 tauri dev（非默认前端端口时 devUrl 要跟着走）；路径有空格时加引号。
  const extra = tauriConfigArgs.length ? " " + tauriConfigArgs.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ") : "";
  const command = `cd /d "${repo}" && npm run tauri dev${extra} >> "${logPath}" 2>&1`;
  const out = execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ProgressPreference = 'SilentlyContinue'; " +
        "$p = Start-Process -FilePath 'cmd.exe' -ArgumentList '/d','/s','/c',('\"' + $env:JISHU_E2E_DEV_CMD + '\"') -WorkingDirectory $env:JISHU_E2E_DEV_DIR -WindowStyle Hidden -PassThru; Write-Output $p.Id",
    ],
    { env: { ...env, JISHU_E2E_DEV_CMD: command, JISHU_E2E_DEV_DIR: repo }, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  return Number(String(out).trim());
}

/** 等页面真的进到主界面：调试口通了不等于页面好了。判据连续两次（间隔 3 秒）成立——有看得见的输入框，且没有停在兜底错误页上。 */
async function waitReady({ port, timeoutMs }) {
  const t0 = Date.now();
  const look = async () => {
    let browser;
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 5000 });
      const page = browser.contexts()[0]?.pages().find((p) => isJishuPageUrl(p.url() || ""));
      if (!page) return { ok: false, why: "调试口上还没有应用的页面" };
      return await page.evaluate(() => {
        const visible = (el) => !!el && el.getClientRects().length > 0;
        const composer = [...document.querySelectorAll("textarea")].some(visible);
        const crashed = !!document.querySelector("[data-frontend-error]");
        return { ok: composer && !crashed, why: `输入框：${composer ? "在" : "还没出来"}；兜底错误页：${crashed ? "停在上面" : "没有"}` };
      });
    } catch (e) {
      return { ok: false, why: String(e?.message || e).slice(0, 160) };
    } finally {
      await browser?.close().catch(() => {});
    }
  };
  let streak = 0;
  let last = { why: "" };
  while (Date.now() - t0 < timeoutMs) {
    last = await look();
    streak = last.ok ? streak + 1 : 0;
    if (streak >= 2) return { ok: true, afterMs: Date.now() - t0, why: last.why };
    await sleep(3000);
  }
  return { ok: false, afterMs: Date.now() - t0, why: last.why };
}

/** 追加启动日志。旧实例的启动器（cmd 的 >> 重定向）刚停掉时句柄可能还没释放（EBUSY），重试一阵。 */
async function appendLog(logPath, text) {
  for (let i = 0; ; i++) {
    try {
      fs.appendFileSync(logPath, text);
      return;
    } catch (e) {
      if (i >= 20 || e?.code !== "EBUSY") throw e;
      await sleep(500);
    }
  }
}

async function main() {
  if (process.platform !== "win32") {
    console.error("restart-dev.mjs 仅支持 Windows（依赖 WebView2 的远程调试口）。");
    return 4;
  }
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const args = parseArgs(argv);
  const unknown = Object.keys(args).filter((k) => !KNOWN_ARGS.has(k));
  if (unknown.length) {
    console.error(`不认识的参数：${unknown.map((k) => `--${k}`).join("、")}\n${USAGE}`);
    return 2;
  }
  const modes = ["list", "stop", "start"].filter((k) => args[k]);
  if (modes.length > 1) {
    console.error(`--list / --stop / --start 只能选一个\n${USAGE}`);
    return 2;
  }
  const repo = path.resolve(String(args.repo || DEFAULT_REPO));
  if (!fs.existsSync(path.join(repo, "package.json"))) {
    console.error(`这不是一个仓库目录（里面没有 package.json）：${repo}`);
    return 2;
  }
  const targetDir = path.resolve(String(args["target-dir"] || process.env.CARGO_TARGET_DIR || path.join(repo, "src-tauri", "target")));
  const debugExe = path.join(targetDir, "debug", "jishu-hub.exe");
  const nodeModulesPrefix = path.join(repo, "node_modules") + path.sep;
  // 前端端口：--dev-port 或环境变量 JISHU_DEV_PORT，缺省 1420（不带参数时行为和原来一样）。
  const devPortRaw = args["dev-port"] !== undefined && args["dev-port"] !== true ? String(args["dev-port"]) : String(process.env.JISHU_DEV_PORT || "").trim();
  const devPort = Number(devPortRaw || 1420);
  if (!Number.isInteger(devPort) || devPort < 1 || devPort > 65535) {
    console.error(`前端端口不合法：${devPortRaw}\n${USAGE}`);
    return 2;
  }
  // 实例按「仓库 + 前端端口」认：重起 / 只停只停监听这个口的那一棵实例家族；--list 不切家族（全列）。
  // 实例按「仓库 + 前端端口」认：重起 / 只停只停监听这个口的那棵实例家族；--list 不切家族（全列）。
  // 显式给了 --dev-port（或环境变量）就严格按端口找；用的是缺省端口（没显式给）时，那个口上没有活着的
  // vite 就回退到「本仓库全部开发实例」——vite 已经死了的孤儿实例（只剩应用进程）也得能被停掉。
  const devPortExplicit = args["dev-port"] !== undefined || String(process.env.JISHU_DEV_PORT || "").trim() !== "";
  const found = await listDevProcesses({ debugExe, nodeModulesPrefix, viteEntry: VITE_ENTRY, tauriEntry: TAURI_ENTRY, devPort: args.list ? 0 : devPort, fallbackAll: args.list ? false : !devPortExplicit });
  const others = await otherHubApps(found.map((p) => p.pid));
  const decided = decide(found, others.length > 0);
  const stoppable = decided.filter((p) => p.stop);

  if (args.list) {
    console.log(`仓库：${repo}\n开发构建：${debugExe}${fs.existsSync(debugExe) ? "" : "（还没有构建出来）"}${args.list ? "\n（--list 列出这个仓库的全部开发实例进程，不按前端端口切家族）" : ""}`);
    if (!decided.length) {
      console.log("这个仓库的开发实例没有在跑。");
    } else {
      console.log(`这个仓库的开发实例在跑，进程 ${decided.length} 个（停 ${stoppable.length} 个，不动 ${decided.length - stoppable.length} 个）：`);
      for (const p of decided) console.log(`  ${describe(p)}`);
    }
    return 0;
  }

  // 调试口提前解析：停之前的检查要用它问实例（要停一个用别的调试口起的实例，带它当时用的 --port）。
  const cdpPort = Number((CDP_ENDPOINT.match(/:(\d+)\/?$/) || [])[1] || 9222);
  const askedPort = Number(args.port || cdpPort);
  if (!Number.isInteger(askedPort) || askedPort < 1 || askedPort > 65535) {
    console.error(`调试口不合法：${args.port}\n${USAGE}`);
    return 2;
  }

  let left = [];
  if (!args.start) {
    // 停之前先看：只读问这个实例自己有没有人在跑；有就拒绝，--force 才停。
    if (stoppable.length) {
      console.log(`停之前先看：经调试口 ${askedPort} 问这个实例里面有没有人在跑……`);
      const busy = await checkBusy({ cdpPort: askedPort });
      const busyCount = busy.steps.length + busy.sessions.length;
      const engines = found.filter((p) => p.lower === "jishu-engine.exe").length;
      if (busy.ok) {
        for (const s of busy.steps) console.log(`  执行中的步骤：任务「${s.task}」${s.step}（从 ${sinceText(s.since)} 起）`);
        for (const sid of busy.sessions) console.log(`  进行中的回合：会话 ${sid}`);
        if (engines) console.log(`  另有 ${engines} 个引擎进程活着（引擎常驻不等于有回合在跑，不计入拒绝理由）。`);
        for (const err of busy.errors) console.log(`  ⚠ ${err}`);
      }
      if (!busy.ok && !args.force) {
        console.error(`停之前检查不了这个实例里有没有人在跑（${busy.why}）——不带 --force 不盲停。确认里面没人在跑 / 就是要硬停，加 --force。`);
        return 5;
      }
      if (busyCount > 0 && !args.force) {
        console.error(`这个实例里有在跑的（执行中的步骤 ${busy.steps.length} 个、进行中的回合 ${busy.sessions.length} 个，见上面列出的）——不停。确认要停，加 --force。`);
        return 5;
      }
      if (busyCount > 0 && args.force) console.log("⚠ --force：无视上面列出的在跑项，照停（停掉后由启动恢复接着跑）。\n");
      if (!busy.ok && args.force) console.log(`⚠ --force：检查不了也照停（${busy.why}）。\n`);
    }
    console.log(`停开发实例：${stoppable.length ? `${stoppable.length} 个进程` : "没有在跑的"}`);
    for (const p of decided) console.log(`  ${p.stop ? "停" : "不动"} ${describe(p)}`);
    left = await stopProcesses(stoppable);
    if (left.length) {
      console.error(`已发出停止，但这些进程 10 秒内没有退场：${left.join("、")}——请在任务管理器里核对。`);
      return 1;
    }
    if (stoppable.length) console.log("已全部退场。");
    // 不动的那些（命令解释器、npm 这类包在外面的壳）跟着它们带起来的进程自己退出；等一下再报还剩谁
    const rest = decided.filter((p) => !p.stop);
    let restLeft = rest.map((p) => p.pid);
    for (let i = 0; i < 10 && restLeft.length; i++) {
      await sleep(500);
      restLeft = await stillAlive(restLeft);
    }
    if (restLeft.length) console.log(`还有 ${restLeft.length} 个不动的进程在跑（进程号 ${restLeft.join("、")}）——不是开发实例自己的进程，留给它们自己结束。`);
  } else if (found.length) {
    console.error(`这个仓库在前端端口 ${devPort} 上的实例家族已在跑（${found.length} 个进程）——只起（--start）不起第二个；要重起就不带 --start。`);
    return 3;
  } else if (await portOccupied(devPort)) {
    const holder = await portHolder(devPort);
    console.error(`前端端口 ${devPort} 已被别的进程占用${holder ? `（${holder}）` : ""}——同一个端口起不了第二个；给这个实例换个没被占用的端口：--dev-port <端口>。`);
    return 3;
  }
  if (args.stop) return 0;

  const webview = mergeWebviewArgs(process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS, askedPort);
  // 机枢数据目录只认 --hub-home：给了它就同时设确认变量 JISHU_HUB_HOME_CONFIRMED——应用那一侧
  // 的开发构建要用安装版的缺省目录 ~/.jishu-hub 那一份，靠的就是这个确认变量。
  // 外层环境变量里的 JISHU_HUB_HOME 不再照用：机枢给执行者的命令行环境注入的正是它（值是机枢
  // 自己的数据目录），照用会让开发实例落到安装版的目录上、启动恢复把安装版里正在跑的步骤重派
  // 一遍——一律剥掉，用开发构建的缺省目录，启动日志写明。
  const hubHomeArg = args["hub-home"] && args["hub-home"] !== true ? String(args["hub-home"]) : "";
  if (args["hub-home"] !== undefined && !hubHomeArg) {
    console.error(`--hub-home 后面要跟目录\n${USAGE}`);
    return 2;
  }
  const hubHome = hubHomeArg ? path.resolve(hubHomeArg) : null;
  const outerHubHome = String(process.env.JISHU_HUB_HOME || "").trim();
  // 智能体目录只认 --agent-home（和 --hub-home 成对）：给了就同时设确认变量 JISHU_AGENT_DIR_CONFIRMED。
  // 外层环境变量里的那一对（值 + 确认）一律剥掉，不给就留空，应用用它的缺省（开发构建 ~/.jishu-agent-dev）。
  const agentHomeArg = args["agent-home"] && args["agent-home"] !== true ? String(args["agent-home"]) : "";
  if (args["agent-home"] !== undefined && !agentHomeArg) {
    console.error(`--agent-home 后面要跟目录\n${USAGE}`);
    return 2;
  }
  const agentHome = agentHomeArg ? path.resolve(agentHomeArg) : null;
  const outerAgentHome = String(process.env.JISHU_AGENT_DIR || "").trim();
  // 用户数据目录和启动日志放在被重起的那个仓库的 results/ 下（不入库；开发服务器不监听这个目录，网页进程怎么写都不会触发整页重载）
  const resultsDir = path.join(repo, "scripts", "e2e", "results");
  // 多实例时每个实例要自己的网页用户数据目录：同一个目录的第二个网页进程会并进第一个的浏览器进程，
  // 调试口参数只在第一次建出来的时候生效，第二个实例的调试口就起不来了。非默认前端端口时按端口分目录，
  // 除非显式给了 --profile。
  const defaultProfileName = devPort === 1420 ? "webview-profile" : `webview-profile-${devPort}`;
  const profile = args["no-profile"] ? "" : path.resolve(String(args.profile && args.profile !== true ? args.profile : path.join(resultsDir, defaultProfileName)));
  const timeoutMs = Number(args.timeout || 600000);
  // 日志按前端端口分文件：每个实例一份，谁也不锁谁的（两个实例共用一个文件时，先起的那个的
  // 重定向句柄会一直锁着它，后起的追加写入 EBUSY 直接崩——启动日志是 cmd 的 >> 重定向，
  // 实例活着句柄就在；旧的无端口名 dev-instance.log 留给历史实例）
  const logPath = path.join(resultsDir, `dev-instance-${devPort}.log`);
  fs.mkdirSync(resultsDir, { recursive: true });
  const env = { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: webview.value };
  if (hubHome) {
    env.JISHU_HUB_HOME = hubHome;
    env.JISHU_HUB_HOME_CONFIRMED = "1";
  } else {
    // 数据目录只认 --hub-home：外层环境变量里那一对（值 + 确认）都不传给应用——
    // 值多半是机枢注入的（指向安装版的目录），确认变量跟它配对，一起剥掉才是完整的一份决定。
    delete env.JISHU_HUB_HOME;
    delete env.JISHU_HUB_HOME_CONFIRMED;
  }
  if (agentHome) {
    env.JISHU_AGENT_DIR = agentHome;
    env.JISHU_AGENT_DIR_CONFIRMED = "1";
  } else {
    delete env.JISHU_AGENT_DIR;
    delete env.JISHU_AGENT_DIR_CONFIRMED;
  }
  // 前端端口跟着走：vite 读环境变量；非默认端口时应用的 devUrl 用临时合并的 Tauri 配置跟上
  //（tauri dev -c <文件> 会把它合并进 tauri.conf.json，不改仓库里的配置文件本身）。
  let tauriConfigArgs = [];
  if (devPort !== 1420) {
    env.JISHU_DEV_PORT = String(devPort);
    const overridePath = path.join(resultsDir, `tauri-dev-override-${devPort}.json`);
    fs.writeFileSync(overridePath, JSON.stringify({ build: { devUrl: `http://localhost:${devPort}` } }, null, 2));
    tauriConfigArgs = ["--", "--config", overridePath];
  }
  if (profile) {
    env.WEBVIEW2_USER_DATA_FOLDER = profile;
    fs.mkdirSync(profile, { recursive: true });
  }
  // 没给 --hub-home 而外层环境里有 JISHU_HUB_HOME：说清楚为什么不用它（多半是机枢注入给执行者的，
  // 值就是安装版的目录）——控制台和启动日志里都要有这一句。
  const ignoredOuterNote = !hubHome && outerHubHome ? "｜忽略了外层环境变量里的 JISHU_HUB_HOME（多半是机枢注入的），用开发构建的缺省目录" : "";
  if (!hubHome && outerHubHome) {
    console.log(`忽略了外层环境变量里的 JISHU_HUB_HOME（多半是机枢注入的），用开发构建的缺省目录：${outerHubHome}`);
  }
  const ignoredOuterAgentNote = !agentHome && outerAgentHome ? "｜忽略了外层环境变量里的 JISHU_AGENT_DIR" : "";
  if (!agentHome && outerAgentHome) {
    console.log(`忽略了外层环境变量里的 JISHU_AGENT_DIR，用开发构建的缺省目录：${outerAgentHome}`);
  }
  await appendLog(logPath, `\r\n===== ${new Date().toISOString()} restart-dev.mjs 起开发实例：${repo}（调试口 ${webview.port}｜前端端口 ${devPort}｜数据目录 ${hubHome || "应用缺省（~/.jishu-hub-dev）"}｜智能体目录 ${agentHome || "应用缺省（~/.jishu-agent-dev）"}${ignoredOuterNote}${ignoredOuterAgentNote}）=====\r\n`);
  const launcherPid = launchDev({ repo, logPath, env, tauriConfigArgs });
  console.log(`起开发实例：${repo}（启动器进程号 ${launcherPid}）\n  调试口 ${webview.port}${webview.kept ? "（沿用环境变量里已有的）" : ""}｜前端端口 ${devPort}${devPort !== 1420 ? "（应用的 devUrl 已随临时合并的 Tauri 配置指过去）" : ""}｜网页进程的用户数据目录 ${profile || "不设（沿用默认的）"}｜机枢数据目录 ${hubHome || `应用缺省（~/.jishu-hub-dev，不与安装版共用）${ignoredOuterNote}`}｜智能体目录 ${agentHome || `应用缺省（~/.jishu-agent-dev，不与安装版共用）${ignoredOuterAgentNote}`}\n  输出追加在 ${logPath}`);
  if (agentHome) {
    console.log(`  ⚠ 这个实例的智能体目录另指了：跑用例时运行器那边带环境变量 JISHU_E2E_AGENT_HOME=${agentHome}，它才知道去哪读会话文件。`);
  }
  if (!profile) console.log("  ⚠ 没设独立的用户数据目录：安装版正在运行时，这个实例会并进它的网页进程，调试口起不来。");

  const ready = await waitReady({ port: webview.port, timeoutMs });
  if (ready.ok) {
    console.log(`开发实例已就绪（${Math.round(ready.afterMs / 1000)} 秒）：${ready.why}`);
    return 0;
  }
  console.error(`开发实例起来了，但 ${Math.round(timeoutMs / 1000)} 秒内没进到主界面（最后一次看到：${ready.why}）。启动输出在 ${logPath}`);
  return 1;
}

const invokedAsScript = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (invokedAsScript) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}
