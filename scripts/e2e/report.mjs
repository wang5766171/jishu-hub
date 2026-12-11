#!/usr/bin/env node
/**
 * report.mjs —— 测试报告骨架（七段，标题固定；留给人的空格用 <!-- 待填 --> 标出）
 *
 * 用法（仓库根目录）：
 *   node scripts/e2e/report.mjs --plan <测试计划.md> [--runs <运行目录或 plan-result.json> ...] [--out <测试报告.md>]
 *        [--commit <提交号>] [--env 开发实例|安装包] [--title <名称>] [--force]
 *   没有计划文件也能用（批次测试用这种）：
 *   node scripts/e2e/report.mjs --runs <运行目录> [--runs ...] [--out <测试报告.md>] [--force]
 *     --runs 可以是 result.json 所在的运行目录、装着 plan-result.json 的「按计划跑」输出目录
 *     （自动展开成里面各组的运行目录）、或直接指到 plan-result.json / result.json 文件；--runs 写多次收多个。
 *     没有计划时 --out 缺省放在当前目录的 测试报告.md；有计划时放在计划同目录。
 *
 * 结论口径与 plan.mjs 一致（过 / 没过 / 没测到）；报告里的建议结论自动算：
 *   通过（全都有结论、没过 0、没测到 0）/ 有条件通过（没过 0、有没测到的）/
 *   不通过（有没过的）/ 不完整：还有 N 条没有结论（有用例没跑到）。
 *
 * 退出码：0 = 报告生成；2 = 参数 / 目录 / 输出文件对不上。
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, parsePlan, verdictOf, PlanError } from "./plan.mjs";

const USAGE = `用法：
  node scripts/e2e/report.mjs --plan <测试计划.md> [--runs <运行目录或 plan-result.json> ...] [--out <测试报告.md>]
        [--commit <提交号>] [--env 开发实例|安装包] [--title <名称>] [--force]
  node scripts/e2e/report.mjs --runs <运行目录> [--runs ...] [--out <测试报告.md>] [--force]   （没有计划文件也能用）`;

const fail = (msg) => {
  throw new PlanError(msg);
};
const cell = (s) => String(s ?? "").replace(/\|/g, "／").replace(/\r?\n/g, " ");
const truncate = (s, n) => {
  const t = String(s ?? "");
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** test-log.md 里的「## 副作用」一节的正文（标题行之后到下一个标题行为止，原样）。
 *  标题行自己不带出来：报告第六段里每个运行目录已经有一个三级小标题，带出来会和报告的七段标题平级。 */
function sideEffectSection(logText) {
  const lines = logText.split(/\r?\n/);
  let i = lines.findIndex((l) => l.trim() === "## 副作用");
  if (i < 0) i = lines.findIndex((l) => l.trimStart().startsWith("#") && l.includes("副作用"));
  if (i < 0) return null;
  let j = i + 1;
  while (j < lines.length && !lines[j].trimStart().startsWith("#")) j++;
  const section = lines.slice(i + 1, j).join("\n").trim();
  return section ? `${section}\n` : null;
}

function makeLeaf(dir) {
  let rows = [];
  let suiteName = "";
  let time = "";
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, "result.json"), "utf8"));
    rows = Array.isArray(j.results) ? j.results : [];
    suiteName = String(j.suiteName || "");
    time = String(j.time || "");
  } catch {
    console.error(`⚠ result.json 读不了（按空处理）：${path.join(dir, "result.json")}`);
  }
  let sideEffects = null;
  const logPath = path.join(dir, "test-log.md");
  if (fs.existsSync(logPath)) {
    try {
      sideEffects = sideEffectSection(fs.readFileSync(logPath, "utf8"));
    } catch {
      sideEffects = null;
    }
  }
  let shots = [];
  try {
    shots = fs.readdirSync(path.join(dir, "screenshots")).sort((a, b) => (a < b ? -1 : 1));
  } catch {
    shots = [];
  }
  return { dir, name: path.basename(dir), suiteName, time, rows, sideEffects, shots };
}

function readPlanResult(p) {
  try {
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    const list = Array.isArray(j) ? j : Array.isArray(j.entries) ? j.entries : [];
    return list.filter((e) => e && e.id);
  } catch {
    console.error(`⚠ plan-result.json 读不了（按空处理）：${p}`);
    return [];
  }
}

/**
 * 展开 --runs：运行目录（有 result.json）→ 叶子；「按计划跑」输出目录（有 plan-result.json）→
 * 展开成里面各组的运行目录，plan-result.json 单独收着（里面「没测到」的条目要用）。
 */
function expandRuns(inputs) {
  const leaves = [];
  const planOuts = [];
  const seen = new Set();
  const addLeaf = (dir) => {
    const key = path.resolve(dir);
    if (seen.has(key)) return;
    seen.add(key);
    leaves.push(makeLeaf(dir));
  };
  const subRunDirs = (dir) =>
    fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(dir, e.name))
      .filter((d) => fs.existsSync(path.join(d, "result.json")))
      .sort((a, b) => (a < b ? -1 : 1));
  const addPlanOut = (dir) => {
    const subs = subRunDirs(dir);
    for (const d of subs) addLeaf(d);
    // 子目录一个都没有也认（按计划跑在第一组之前就被打断时，输出目录里只有 plan-result.json）
    planOuts.push({ dir, entries: readPlanResult(path.join(dir, "plan-result.json")) });
  };
  for (const input of inputs) {
    const p = path.resolve(input);
    if (!fs.existsSync(p)) fail(`--runs 指的路径不存在：${p}`);
    if (fs.statSync(p).isFile()) {
      const base = path.basename(p);
      if (base === "plan-result.json") {
        addPlanOut(path.dirname(p));
        continue;
      }
      if (!base.endsWith(".json")) fail(`--runs 指到文件时只认 result.json / plan-result.json：${p}`);
      addLeaf(path.dirname(p));
      continue;
    }
    if (fs.existsSync(path.join(p, "result.json"))) {
      addLeaf(p);
      continue;
    }
    if (fs.existsSync(path.join(p, "plan-result.json"))) {
      addPlanOut(p);
      continue;
    }
    const subs = subRunDirs(p);
    if (!subs.length) fail(`--runs 指的目录里没有 result.json，也没有 plan-result.json：${p}`);
    for (const d of subs) addLeaf(d);
  }
  if (!leaves.length && !planOuts.length) fail("--runs 里没有可用的运行目录");
  return { leaves, planOuts };
}

/** 证据：该用例所在运行目录的 screenshots/ 下，文件名以「用例号-」开头（截图常把用例号里的「-」去掉，如 OT-1 → OT1-，两种都认）。 */
function evidenceOf(info) {
  if (!info.leaf) return "无";
  const prefixes = [...new Set([`${info.id}-`, `${info.id.replace(/[^A-Za-z0-9]/g, "")}-`])];
  const hits = info.leaf.shots.filter((n) => prefixes.some((p) => n.startsWith(p)));
  return hits.length ? hits.join("，") : "无";
}

function buildReport(args) {
  const runInputs = args.runs === undefined ? [] : Array.isArray(args.runs) ? args.runs.map(String) : [String(args.runs)];
  if (!runInputs.length) fail(`缺 --runs：至少给一个运行目录（或 plan-result.json）。\n${USAGE}`);

  let plan = null;
  let planFile = "";
  if (args.plan !== undefined && args.plan !== true) {
    planFile = path.resolve(String(args.plan));
    if (!fs.existsSync(planFile) || !fs.statSync(planFile).isFile()) fail(`找不到测试计划文件：${planFile}`);
    // 读旧计划不校验用例还在不在场景包里（报告要能对历史计划出）
    plan = parsePlan(fs.readFileSync(planFile, "utf8"), { file: planFile, validate: false });
  }

  const { leaves, planOuts } = expandRuns(runInputs);

  // (场景包|用例号) → 结论；后给的运行目录覆盖先给的（同一条用例多轮时认最新一轮）
  const caseIndex = new Map();
  for (const leaf of leaves) {
    for (const row of leaf.rows) {
      if (row && row.id) caseIndex.set(`${leaf.suiteName}|${row.id}`, { row, leaf });
    }
  }

  const caseInfos = [];
  const pushInfo = (info) => caseInfos.push(info);
  if (plan) {
    for (const it of plan.items) {
      if (it.type !== "case") continue;
      const hit = caseIndex.get(`${it.suite}|${it.id}`);
      if (hit) {
        const v = verdictOf(hit.row);
        pushInfo({ id: it.id, suite: it.suite, requirement: it.requirement, acceptance: it.acceptance, verdict: v.verdict, reason: v.reason, ms: hit.row.ms, leaf: hit.leaf, hasVerdict: true });
        continue;
      }
      const pr = planOuts.flatMap((o) => o.entries).find((e) => e.id === it.id && (e.suite === undefined || e.suite === it.suite));
      if (pr) {
        const leaf = leaves.find((l) => l.dir === pr.runDir || l.name === path.basename(String(pr.runDir || ""))) || null;
        pushInfo({ id: it.id, suite: it.suite, requirement: it.requirement, acceptance: it.acceptance, verdict: pr.verdict ? String(pr.verdict) : null, reason: String(pr.reason ?? ""), ms: pr.ms, leaf, hasVerdict: Boolean(pr.verdict) });
        continue;
      }
      pushInfo({ id: it.id, suite: it.suite, requirement: it.requirement, acceptance: it.acceptance, verdict: null, reason: "", ms: undefined, leaf: null, hasVerdict: false });
    }
  } else {
    for (const [key, hit] of caseIndex) {
      const sep = key.indexOf("|");
      const v = verdictOf(hit.row);
      pushInfo({ id: key.slice(sep + 1), suite: key.slice(0, sep), requirement: "", acceptance: "", verdict: v.verdict, reason: v.reason, ms: hit.row.ms, leaf: hit.leaf, hasVerdict: true });
    }
    for (const o of planOuts) {
      for (const e of o.entries) {
        if (caseIndex.has(`${e.suite ?? ""}|${e.id}`) || caseInfos.some((c) => c.id === e.id && c.suite === (e.suite ?? ""))) continue;
        const leaf = leaves.find((l) => l.dir === e.runDir) || null;
        pushInfo({ id: String(e.id), suite: String(e.suite ?? ""), requirement: String(e.requirement ?? ""), acceptance: String(e.acceptance ?? ""), verdict: e.verdict ? String(e.verdict) : null, reason: String(e.reason ?? ""), ms: e.ms, leaf, hasVerdict: Boolean(e.verdict) });
      }
    }
  }

  const withVerdict = caseInfos.filter((c) => c.hasVerdict);
  const nPass = withVerdict.filter((c) => c.verdict === "过").length;
  const nFail = withVerdict.filter((c) => c.verdict === "没过").length;
  const nNotRun = withVerdict.filter((c) => c.verdict === "没测到").length;
  const nMissing = caseInfos.length - withVerdict.length;
  const totalMs = caseInfos.reduce((a, c) => a + (typeof c.ms === "number" ? c.ms : 0), 0);
  const suffix = plan ? ` · 没有结论 ${nMissing}` : "";
  let suggestion;
  if (nFail > 0) suggestion = "不通过";
  else if (nMissing > 0) suggestion = `不完整：还有 ${nMissing} 条没有结论`;
  else if (nNotRun > 0) suggestion = "有条件通过";
  else suggestion = "通过";

  const title = args.title !== undefined && args.title !== true ? String(args.title) : plan?.title || "测试报告";
  const commit = args.commit !== undefined && args.commit !== true ? String(args.commit) : plan?.meta.commit || "（未提供）";
  const env = args.env !== undefined && args.env !== true ? String(args.env) : plan?.meta.env || "（未提供）";

  const out = [];
  out.push(`# ${title}`, "");
  out.push("## 一、范围与提交", "");
  const runNames = leaves.map((l) => l.name).join("、");
  out.push(
    `本次测试${plan ? `围绕「${title}」` : ""}在提交 ${commit}、环境 ${env} 下进行，共覆盖 ${leaves.length} 个运行目录${runNames ? `：${runNames}` : "（--runs 里只有 plan-result.json，没有可列的运行目录）"}。`,
    "",
  );

  out.push("## 二、计划执行情况", "");
  out.push("| 项目 | 数值 |", "|---|---|");
  out.push(`| 计划里的自动化用例数 | ${plan ? caseInfos.length : `—（未给计划；运行结果里共 ${caseInfos.length} 条用例记录）`} |`);
  out.push(`| 手测用例数 | ${plan ? (plan.manual ? plan.manual.rowCount : 0) : "—（没有计划文件）"} |`);
  out.push(`| 有结论的用例数 | ${withVerdict.length} |`);
  out.push(`| 过 | ${nPass} |`);
  out.push(`| 没过 | ${nFail} |`);
  out.push(`| 没测到 | ${nNotRun} |`);
  out.push(`| 运行耗时合计（分） | ${(totalMs / 60000).toFixed(1)} |`, "");

  out.push("## 三、按需求的结果", "");
  if (!caseInfos.length) {
    out.push("（无）", "");
  } else {
    const groups = [];
    for (const c of caseInfos) {
      const key = plan ? c.requirement || "（未写需求）" : `场景包：${c.suite || "（未知）"}`;
      let g = groups.find((x) => x.key === key);
      if (!g) groups.push((g = { key, rows: [] }));
      g.rows.push(c);
    }
    for (const g of groups) {
      out.push(`### ${g.key}`, "");
      out.push("| 用例号 | 验收条 | 结论 | 用户看到了什么 | 证据 |", "|---|---|---|---|---|");
      for (const c of g.rows) {
        const verdictCell = !c.verdict ? "没有结论" : c.verdict === "过" ? "过" : `${c.verdict}：${cell(truncate(c.reason, 120))}`;
        out.push(`| ${cell(c.id)} | ${cell(c.acceptance) || "—"} | ${verdictCell} | <!-- 待填 --> | ${cell(evidenceOf(c))} |`);
      }
      out.push("");
    }
  }

  out.push("## 四、没测到的", "");
  const notRun = caseInfos.filter((c) => c.verdict === "没测到");
  if (notRun.length) {
    out.push("| 用例号 | 场景包 | 原因 |", "|---|---|---|");
    for (const c of notRun) out.push(`| ${cell(c.id)} | ${cell(c.suite)} | ${cell(c.reason) || "—"} |`);
    out.push("");
  } else {
    out.push("（无）", "");
  }

  out.push("## 五、发现的问题", "");
  out.push("| 编号 | 现象 | 原因 | 证据（日志文件和时间） | 归属批次 | 修复提交 | 复测证据 |");
  out.push("|---|---|---|---|---|---|---|", "");
  out.push("<!-- 待填：每条红 / 没测到都要有原因和证据；日志里没有要的信息，记「开发欠账：缺日志」 -->", "");

  out.push("## 六、副作用与还原", "");
  if (!leaves.length) out.push("（没有运行目录可收——没有 test-log.md 可读）", "");
  for (const leaf of leaves) {
    out.push(`### ${leaf.name}`, "");
    out.push(leaf.sideEffects ?? `（该目录没有 test-log.md，或里面没有「## 副作用」一节：${leaf.dir}）`, "");
  }

  out.push("## 七、执行结论", "");
  out.push("**手测部分**：");
  if (plan?.manual) {
    out.push("", ...plan.manual.lines, "", "待你做。", "");
  } else {
    out.push("（无）", "");
  }
  out.push(`**自动化部分——建议结论：${suggestion}**（过 ${nPass} · 没过 ${nFail} · 没测到 ${nNotRun}${suffix}）`);
  out.push("", "<!-- 待填：理由 -->", "");
  out.push("<!-- 结论只对同一个提交上跑完的结果成立；重跑过了的算「不稳定」，不算过 -->", "");

  const outPath =
    args.out !== undefined && args.out !== true
      ? path.resolve(String(args.out))
      : planFile
        ? path.join(path.dirname(planFile), "测试报告.md")
        : path.join(process.cwd(), "测试报告.md");
  if (fs.existsSync(outPath) && args.force === undefined) fail(`输出文件已存在（不覆盖；要覆盖写 --force）：${outPath}`);
  fs.writeFileSync(outPath, `${out.join("\n")}\n`);
  console.log(`测试报告骨架：${outPath}`);
  console.log(`覆盖 ${leaves.length} 个运行目录｜过 ${nPass} · 没过 ${nFail} · 没测到 ${nNotRun}${suffix}｜建议结论：${suggestion}`);
  return 0;
}

async function main(argv) {
  try {
    const args = parseArgs(argv);
    if (args.help || args.h) {
      console.log(USAGE);
      return 0;
    }
    return buildReport(args);
  } catch (e) {
    console.error(e instanceof PlanError ? e.message : e?.stack || String(e));
    return 2;
  }
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e?.stack || e);
      process.exit(2);
    },
  );
}
