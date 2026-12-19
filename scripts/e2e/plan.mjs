#!/usr/bin/env node
/**
 * plan.mjs —— 测试计划：解析 / 估时 / 按计划跑
 *
 * 一份测试计划是一份 Markdown：「## …自动化用例」标题下一张表，一行一条自动化用例（列按表头文字认，
 * 顺序可以变）；「## …手测用例」下的表原样读出来（报告要用，没有不算错）。「场景包」一格写
 * 「重启实例」的行是重起点标记，不是用例。
 *
 * 用法（仓库根目录；通常经 run.mjs 委托进来，直接调本文件也行）：
 *   node scripts/e2e/run.mjs --plan <测试计划.md> --estimate [--budget <分钟>] [--results <目录>] [--write]
 *        按历史运行记录估每条用例要跑多久，合计和预算比（不开跑、不连应用；--write 把要模型 / 预计(分) 写回计划）
 *   node scripts/e2e/run.mjs --plan <测试计划.md> --run [--out <目录>] [--restart-script <路径>] [--dry-run] [--project <名>]
 *        按计划跑：同场景包的用例合成一组，一组起一个 run.mjs 子进程；结论写回计划的「结果」列。
 *        计划里有重起点就必须带 --restart-script（开发实例：scripts/e2e/restart-dev.mjs）——没带的话开跑前就报错，
 *        不让重起点后面的用例在没重起的实例上出结论；重起脚本退出码不是 0，计划停在那里
 *   node scripts/e2e/run.mjs --suite <名> [--only I1,I3] --estimate [--results <目录>] [--budget <分钟>]
 *        不带计划估时（批次测试用）：估这个场景包选中的用例（还原类的用例不算在内）；多个场景包各估一次再相加
 *   报告骨架另见 scripts/e2e/report.mjs（按计划和运行结果生成七段测试报告）。
 *
 * 估时口径：同一场景包同一用例号、没被跳过的运行记录取最近 10 次耗时的中位数（分钟，一位小数）；
 *   这条没有记录 → 用所在场景包「有记录的用例」的中位数；整个场景包都没有 → 用全部记录的中位数
 *   （标「无历史（按全局中位估）」）。数据源 scripts/e2e/results/<时间戳>/result.json（--results 或环境变量
 *   JISHU_E2E_RESULTS_DIR 可指到别处；只读，不往里写）。
 *
 * 结论只有三种（report.mjs 同一口径）：
 *   过      ok 为真、没被跳过、warnings 为空
 *   没测到  ok 为真且被跳过（原因 = 跳过的文字）；或 ok 为真但有 warnings（原因 = 「有断言没核对：」+ 第一条）
 *   没过    ok 为假
 *
 * 退出码：0 = 正常；1 = 按计划跑完但有用例没过；2 = 参数 / 计划文件 / 场景包对不上等无法运行的情况。
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SUITES } from "./suites.mjs";
import { acquireInstanceLock, lockHeldMessage } from "./lock.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const RUN_MJS = path.join(HERE, "run.mjs");
const DEFAULT_RESULTS_DIR = path.join(ROOT, "scripts", "e2e", "results");
const RESTART_MARK = "重启实例";

/** 计划 / 参数对不上：报清楚的错，退出码 2。 */
export class PlanError extends Error {}
const fail = (msg) => {
  throw new PlanError(msg);
};

/** 计划表里认得的列（按表头文字认，列的顺序可以变）；没认出的列原样保留。 */
const PLAN_COLS = {
  id: "用例号",
  suite: "场景包",
  requirement: "需求",
  acceptance: "验收条",
  model: "要模型",
  est: "预计(分)",
  result: "结果",
};

/** 不带值的开关：后面跟的词不吃掉（吃了的话，`--estimate oops` 这种写错的会把 oops 当成它的值，照跑不误）。 */
const FLAG_ONLY = new Set(["estimate", "run", "write", "dry-run", "list", "checklist", "force", "no-profile", "cleanup", "keep", "no-lang-switch", "help", "h"]);

/** 开关算不算开着：只有 `--开关`、`--开关=1`、`--开关=true` 算开（`--开关=false` 不算——字符串 "false" 是真值，不能直接拿它判）。 */
export const flagOn = (v) => v === true || v === "1" || v === "true";

/** 参数解析：和 run.mjs 同一套语法；同一个带值的开关写多次时收成数组（report.mjs 的 --runs 用）；不带开关的词收在 `_` 里，由调用方决定认不认。 */
export function parseArgs(argv) {
  const out = { _: [] };
  const push = (k, v) => {
    if (out[k] === undefined) out[k] = v;
    else if (Array.isArray(out[k])) out[k].push(v);
    else out[k] = [out[k], v];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) push(a.slice(2, eq), a.slice(eq + 1));
      else {
        const k = a.slice(2);
        const nxt = argv[i + 1];
        if (!FLAG_ONLY.has(k) && nxt !== undefined && !nxt.startsWith("--")) {
          push(k, nxt);
          i++;
        } else out[k] = true;
      }
    } else out._.push(a);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 计划解析
// ---------------------------------------------------------------------------

const normCell = (s) => s.replace(/\s+/g, "").replace(/（/g, "(").replace(/）/g, ")");
const colKeyOf = (cell) => {
  const n = normCell(cell);
  for (const [k, label] of Object.entries(PLAN_COLS)) if (n === label) return k;
  return null;
};
/** 把一行表格拆成格子（去首尾竖线和格子两端的空格）。 */
function splitCells(line) {
  const s = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return s.split("|").map((c) => c.trim());
}
const isSeparatorRow = (line) => {
  const cells = splitCells(line);
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
};

/** 标题行下面找 Markdown 表：跳过空行，第一行含「|」的是表头，其后含「|」的行都是行。 */
function tableAfter(lines, headingIdx) {
  for (let i = headingIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim()) continue;
    if (!l.includes("|")) return null;
    const rows = [];
    let j = i + 1;
    if (j < lines.length && isSeparatorRow(lines[j])) j++;
    for (; j < lines.length; j++) {
      const rl = lines[j];
      if (!rl.trim()) continue;
      if (!rl.includes("|")) break;
      rows.push({ line: j, text: rl });
    }
    return { headerLine: i, rows };
  }
  return null;
}

/**
 * 解析测试计划。validate=true（估时 / 按计划跑）时校验场景包和用例号都存在，对不上就报错；
 * validate=false（report.mjs 读旧计划）只要求表和必需的列在，用例对不上也不拦。
 */
export function parsePlan(text, { file = "", validate = true } = {}) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const isHeading = (l) => l.trimStart().startsWith("#");
  const ctx = file ? `（文件：${file}）` : "";

  const autoHead = lines.findIndex((l) => isHeading(l) && l.includes("自动化用例"));
  if (autoHead < 0) fail(`找不到「自动化用例」那一张表——要有一个含「自动化用例」的标题行，标题下面紧跟 Markdown 表${ctx}`);
  const tbl = tableAfter(lines, autoHead);
  if (!tbl) fail(`「自动化用例」标题下面没有找到 Markdown 表（要有含「|」的表头行）${ctx}`);

  const headerCells = splitCells(lines[tbl.headerLine]);
  const colIdx = {};
  headerCells.forEach((c, i) => {
    const key = colKeyOf(c);
    if (key) colIdx[key] = i;
  });
  const missingCols = [colIdx.id === undefined ? "用例号" : "", colIdx.suite === undefined ? "场景包" : ""].filter(Boolean);
  if (missingCols.length) fail(`「自动化用例」表缺必需的列：${missingCols.join("、")}（表头是：${headerCells.join("｜")}）${ctx}`);

  const items = [];
  const autoRows = [];
  for (const r of tbl.rows) {
    const cells = splitCells(r.text);
    const get = (k) => (colIdx[k] === undefined ? "" : (cells[colIdx[k]] ?? "").trim());
    const id = get("id");
    const suite = get("suite");
    if (suite === RESTART_MARK) {
      autoRows.push({ line: r.line, kind: "restart" });
      items.push({ type: "restart", line: r.line });
      continue;
    }
    if (!id && !suite) {
      autoRows.push({ line: r.line, kind: "other" });
      continue;
    }
    if (!id || !suite) {
      if (validate) fail(`计划第 ${r.line + 1} 行：这一行${!id ? "有「场景包」没有「用例号」" : "有「用例号」没有「场景包」"}——用例行两个都得有${ctx}`);
      autoRows.push({ line: r.line, kind: "other" });
      continue;
    }
    if (validate) {
      if (!SUITES[suite]) fail(`计划第 ${r.line + 1} 行：场景包「${suite}」不存在（现有的：${Object.keys(SUITES).join("、")}）${ctx}`);
      if (!SUITES[suite].cases.some((c) => c.id === id)) {
        fail(`计划第 ${r.line + 1} 行：用例号「${id}」不在场景包「${suite}」里（该场景包现有的：${SUITES[suite].cases.map((c) => c.id).join("、")}）${ctx}`);
      }
    }
    const meta = SUITES[suite]?.cases.find((c) => c.id === id);
    autoRows.push({ line: r.line, kind: "case" });
    items.push({
      type: "case",
      id,
      suite,
      requirement: get("requirement"),
      acceptance: get("acceptance"),
      line: r.line,
      needs: meta ? meta.needs : undefined,
      cleanup: meta ? Boolean(meta.cleanup) : undefined,
    });
  }

  const manualHead = lines.findIndex((l) => isHeading(l) && l.includes("手测用例"));
  let manual = null;
  if (manualHead >= 0) {
    const mtbl = tableAfter(lines, manualHead);
    if (mtbl) {
      const last = mtbl.rows.length ? mtbl.rows[mtbl.rows.length - 1].line : mtbl.headerLine;
      manual = {
        headingLine: manualHead,
        lines: lines.slice(mtbl.headerLine, last + 1),
        rowCount: mtbl.rows.length,
      };
    }
  }

  const titleLine = lines.findIndex((l) => l.trimStart().startsWith("# "));
  const title = titleLine >= 0 ? lines[titleLine].replace(/^\s*#\s*/, "").trim() : "";
  const quote = lines.filter((l) => l.trimStart().startsWith(">")).join("\n");
  const budgetMatch = quote.match(/预算[：:]\s*(\d+(?:\.\d+)?)\s*分钟/);
  const meta = {
    commit: (quote.match(/提交[：:]\s*([^\s｜|]+)/) || [])[1] || "",
    env: ((quote.match(/环境[：:]\s*([^｜|\n]+)/) || [])[1] || "").trim(),
    budget: budgetMatch ? Number(budgetMatch[1]) : undefined,
  };

  return { file, eol, lines, title, meta, headerLine: tbl.headerLine, colIdx, colCount: headerCells.length, items, autoRows, manual };
}

// ---------------------------------------------------------------------------
// 写回计划（保持原文件的换行风格；行数不变；别的列一个字不动）
// ---------------------------------------------------------------------------

/** 把某一行某一列的格子换成新值（只动那一段，别的格子字节不变；行不够长时补空格子）。 */
function setCell(line, colIdx, value) {
  const lead = line.trimStart().startsWith("|") ? 1 : 0;
  const segs = line.split("|");
  const i = colIdx + lead;
  while (segs.length <= i) segs.push(" ");
  segs[i] = ` ${value} `;
  return segs.join("|");
}

/** 在一行末尾追加格子（保留行尾的竖线）。 */
function appendCells(line, values) {
  const segs = line.split("|");
  const trailing = line.trimEnd().endsWith("|");
  if (trailing) segs.pop();
  for (const v of values) segs.push(` ${v} `);
  if (trailing) segs.push("");
  return segs.join("|");
}

/**
 * 把 wanted 列（如 ["model","est"] 或 ["result"]）写回计划文本。updates：行号(0 基) → { 列名: 值 }。
 * 某列在表头里没有时：表头补列名，表里每一行（含重起点行）补空格子，再把值填进去。
 */
export function fillPlanColumns(text, plan, wanted, updates) {
  const lines = text.split(/\r?\n/);
  const toAdd = wanted.filter((k) => plan.colIdx[k] === undefined);
  if (toAdd.length) {
    let nextCol = plan.colCount;
    const headerVals = [];
    for (const k of toAdd) {
      plan.colIdx[k] = nextCol++;
      headerVals.push(PLAN_COLS[k]);
    }
    lines[plan.headerLine] = appendCells(lines[plan.headerLine], headerVals);
    for (const r of plan.autoRows) {
      if (r.line === plan.headerLine) continue;
      lines[r.line] = appendCells(lines[r.line], toAdd.map(() => ""));
    }
  }
  for (const [lineNo, vals] of updates) {
    for (const k of wanted) {
      if (vals[k] === undefined) continue;
      lines[lineNo] = setCell(lines[lineNo], plan.colIdx[k], String(vals[k]));
    }
  }
  if (lines.length !== plan.lines.length) fail("写回后行数变了——放弃写回（内部错误，请把计划文件备份后反馈）");
  return lines.join(plan.eol);
}

// ---------------------------------------------------------------------------
// 估时
// ---------------------------------------------------------------------------

export function median(values) {
  if (!values.length) return null;
  const arr = [...values].sort((a, b) => a - b);
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

const toMin = (ms) => Math.round((ms / 60000) * 10) / 10;
const round1 = (x) => Math.round(x * 10) / 10;
const fmtMin = (m) => (m === null ? "—" : m.toFixed(1));

function resolveResultsDir(args) {
  const given = args.results !== undefined ? String(args.results) : process.env.JISHU_E2E_RESULTS_DIR;
  return path.resolve(given || DEFAULT_RESULTS_DIR);
}

/**
 * 读结果目录里的所有运行记录（含按计划跑输出目录的子目录），按目录名排序（时间戳目录名即时间顺序）。
 * 只读，不往里写。
 */
export function loadRunRecords(resultsDir) {
  if (!fs.existsSync(resultsDir) || !fs.statSync(resultsDir).isDirectory()) {
    fail(`结果目录不存在：${resultsDir}（用 --results 或环境变量 JISHU_E2E_RESULTS_DIR 指到有运行记录的目录）`);
  }
  const dirs = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
      const sub = path.join(dir, ent.name);
      if (fs.existsSync(path.join(sub, "result.json"))) dirs.push(sub);
      else if (depth < 3) walk(sub, depth + 1);
    }
  };
  walk(resultsDir, 1);
  dirs.sort((a, b) => (a < b ? -1 : 1));
  const records = [];
  let bad = 0;
  for (const dir of dirs) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, "result.json"), "utf8"));
      records.push({
        dir,
        name: path.basename(dir),
        suiteName: String(j.suiteName || ""),
        time: String(j.time || ""),
        rows: Array.isArray(j.results) ? j.results : [],
      });
    } catch {
      bad++;
    }
  }
  if (!records.length) fail(`结果目录里没有可读的 result.json：${resultsDir}`);
  if (bad) console.error(`⚠ 有 ${bad} 个 result.json 读不了（跳过）`);
  return records;
}

/** 全部没被跳过、有耗时的记录：按场景包分的池 + 全局池（估时的两级回退用）。 */
function buildPools(records) {
  const perSuite = new Map();
  const all = [];
  for (const rec of records) {
    let bucket = perSuite.get(rec.suiteName);
    if (!bucket) perSuite.set(rec.suiteName, (bucket = []));
    for (const row of rec.rows) {
      if (row && !(row.ok && row.skipped) && typeof row.ms === "number") {
        bucket.push(row.ms);
        all.push(row.ms);
      }
    }
  }
  if (!all.length) fail("运行记录里没有可用的耗时（都被跳过或没有 ms）——没法估时");
  return { perSuite, all };
}

/** 一条用例的历史：同场景包同用例号、没被跳过、有耗时的记录（按目录名顺序 = 时间顺序）。 */
function caseHistory(records, suite, id) {
  const hits = [];
  for (const rec of records) {
    if (rec.suiteName !== suite) continue;
    for (const row of rec.rows) {
      if (row && row.id === id && !(row.ok && row.skipped) && typeof row.ms === "number") hits.push(row.ms);
    }
  }
  return hits;
}

/** 一条用例的预计（分钟）：最近 10 次中位数 → 场景包池中位数 → 全局池中位数。 */
function estimateOne(pools, records, suite, id) {
  const hits = caseHistory(records, suite, id);
  if (hits.length) return { minutes: toMin(median(hits.slice(-10))), histCount: hits.length, note: "" };
  const pool = pools.perSuite.get(suite) || [];
  if (pool.length) return { minutes: toMin(median(pool)), histCount: 0, note: "无本条历史（按场景包中位估）" };
  return { minutes: toMin(median(pools.all)), histCount: 0, note: "无历史（按全局中位估）" };
}

function printEstimateTable(rows, { source, sourceCount }) {
  console.log(`估时（数据源：${source}，${sourceCount} 个运行目录；中位数 = 同用例没被跳过的最近 10 次耗时）`);
  console.log("| 用例号 | 场景包 | 要模型 | 历史次数 | 预计(分) | 备注 |");
  console.log("|---|---|---|---|---|---|");
  const groups = [];
  for (const r of rows) {
    let g = groups.find((x) => x.suite === r.suite);
    if (!g) groups.push((g = { suite: r.suite, rows: [] }));
    g.rows.push(r);
  }
  let total = 0;
  for (const g of groups) {
    let sub = 0;
    for (const r of g.rows) {
      sub += r.minutes;
      total += r.minutes;
      console.log(`| ${r.id} | ${r.suite} | ${r.model} | ${r.histCount} | ${fmtMin(r.minutes)} | ${r.note} |`);
    }
    console.log(`| 小计：${g.suite}（${g.rows.length} 条） |  |  |  | ${round1(sub).toFixed(1)} |  |`);
  }
  console.log(`| 总计（${rows.length} 条） |  |  |  | ${round1(total).toFixed(1)} |  |`);
  console.log("");
}

/** 和预算比：没超打「在预算内」；超了按计划顺序累计，指出从第几条开始超出，并打印那句固定提示。 */
function compareBudget(total, budget, orderedRows) {
  if (budget === undefined || !Number.isFinite(budget)) {
    console.log("未给预算（计划头部没有「预算：N 分钟」，也没写 --budget）——不做预算比较");
    return;
  }
  if (total <= budget) {
    console.log(`预算 ${budget} 分钟：在预算内（合计 ${round1(total).toFixed(1)} 分）`);
    return;
  }
  let acc = 0;
  for (const r of orderedRows) {
    acc += r.minutes;
    if (acc > budget) {
      const at = r.lineNo ? `，计划文件第 ${r.lineNo} 行` : "";
      console.log(`预算 ${budget} 分钟——超出：按计划顺序累计，从第 ${r.seq} 条（用例号 ${r.id}${at}）起累计 ${round1(acc).toFixed(1)} 分，共超出 ${round1(acc - budget).toFixed(1)} 分`);
      console.log("超过预算：筛减后只留本批新增功能的用例；碰到的核心场景改走代码分析和静态检查，在测试记录里写明『这轮靠静态检查，留给版本全量』");
      return;
    }
  }
}

/** 复刻 run.mjs 的选例语义：--only 点名（点名了不存在的用例报错）、还原类用例默认不算。 */
function pickSuiteCases(suite, only, keep) {
  let cases = suite.cases;
  if (only) {
    const ids = only
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const picked = cases.filter((c) => ids.includes(c.id));
    const missing = ids.filter((id) => !picked.some((c) => c.id === id));
    if (missing.length) fail(`用例号不存在：${missing.join("、")}（场景包现有的：${suite.cases.map((c) => c.id).join("、")}）`);
    cases = picked;
  }
  if (keep) return cases.filter((c) => !c.cleanup);
  const arr = [...cases];
  for (const c of suite.cases) if (c.cleanup && !c.explicitOnly && !arr.includes(c)) arr.push(c);
  return arr;
}

/** 不带计划估时（批次测试用）：估一个场景包选中的用例。只读、不开跑。 */
function estimateSuite(args) {
  const suiteName = String(args.suite);
  const suite = SUITES[suiteName];
  if (!suite) fail(`未知场景包「${suiteName}」。\n现有的：${Object.keys(SUITES).join("、")}`);
  const keep = !(args.cleanup === true || args.cleanup === "1" || args.cleanup === "true");
  const picked = pickSuiteCases(suite, args.only !== undefined && args.only !== true ? String(args.only) : null, keep);
  if (!picked.length) fail("没有可估的用例");
  const resultsDir = resolveResultsDir(args);
  const records = loadRunRecords(resultsDir);
  const pools = buildPools(records);
  const rows = picked.map((c, i) => ({
    seq: i + 1,
    lineNo: 0,
    id: c.id,
    suite: suiteName,
    model: c.needs === "model" ? "是" : "否",
    ...estimateOne(pools, records, suiteName, c.id),
  }));
  printEstimateTable(rows, { source: resultsDir, sourceCount: records.length });
  const budget = args.budget !== undefined ? Number(args.budget) : 90;
  compareBudget(rows.reduce((a, r) => a + r.minutes, 0), budget, rows);
  return 0;
}

/** 按计划估时；--write 把「要模型」「预计(分)」写回计划（其余一个字不动，行数不变）。 */
function estimatePlanFile(args, plan, planPath, planText) {
  const resultsDir = resolveResultsDir(args);
  const records = loadRunRecords(resultsDir);
  const pools = buildPools(records);
  const cases = plan.items.filter((it) => it.type === "case");
  if (!cases.length) fail("计划里没有自动化用例，没法估时");
  const rows = cases.map((it, i) => ({
    seq: i + 1,
    lineNo: it.line + 1,
    line0: it.line,
    id: it.id,
    suite: it.suite,
    model: it.needs === "model" ? "是" : "否",
    ...estimateOne(pools, records, it.suite, it.id),
  }));
  printEstimateTable(rows, { source: resultsDir, sourceCount: records.length });
  const budget = args.budget !== undefined ? Number(args.budget) : plan.meta.budget;
  compareBudget(rows.reduce((a, r) => a + r.minutes, 0), budget, rows);
  if (flagOn(args.write)) {
    const updates = new Map();
    for (const r of rows) updates.set(r.line0, { model: r.model, est: r.minutes.toFixed(1) });
    const newText = fillPlanColumns(planText, plan, ["model", "est"], updates);
    fs.writeFileSync(planPath, newText);
    console.log(`已写回（只要模型、预计(分) 两列，其余一个字没动）：${planPath}`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// 按计划跑
// ---------------------------------------------------------------------------

const pad2 = (n) => String(n).padStart(2, "0");
const stampOf = (d) =>
  `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;

export function verdictOf(row) {
  if (!row.ok) return { verdict: "没过", reason: String(row.error ?? "") };
  if (row.skipped) return { verdict: "没测到", reason: String(row.skipped) };
  if (Array.isArray(row.warnings) && row.warnings.length) return { verdict: "没测到", reason: `有断言没核对：${String(row.warnings[0])}` };
  return { verdict: "过", reason: "" };
}

function spawnWait(cmd, argv) {
  return new Promise((resolve) => {
    const child = spawn(cmd, argv, { stdio: "inherit" });
    child.on("exit", (code, signal) => resolve(code ?? (signal === "SIGINT" ? 130 : 1)));
    child.on("error", (e) => {
      console.error(`子进程起不来：${e?.message || e}`);
      resolve(2);
    });
  });
}

async function runGroup(group, idx, out, args) {
  const dir = path.join(out, `${pad2(idx)}-${group.suite}`);
  const childArgs = [RUN_MJS, "--suite", group.suite, "--only", group.cases.map((c) => c.id).join(","), "--out", dir];
  if (args.project !== undefined && args.project !== true) childArgs.push("--project", String(args.project));
  console.log(`\n== 组 ${idx}：${group.suite}（${group.cases.length} 条）→ ${dir}`);
  const code = await spawnWait(process.execPath, childArgs);
  const rows = new Map();
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, "result.json"), "utf8"));
    for (const r of j.results || []) if (r && r.id) rows.set(r.id, r);
  } catch {
    console.error(`⚠ 没读到 ${path.join(dir, "result.json")}——这一组的用例按「没测到」记`);
  }
  return { code, dir, rows };
}

async function runPlanFile(args, plan, planPath, planText) {
  const dryRun = flagOn(args["dry-run"]) || flagOn(args.dryRun);
  const restartScript = args["restart-script"] !== undefined && args["restart-script"] !== true ? path.resolve(String(args["restart-script"])) : null;
  if (args["restart-script"] !== undefined && !restartScript) fail("--restart-script 后面要跟脚本路径");
  if (restartScript && !fs.existsSync(restartScript)) fail(`重起脚本不存在：${restartScript}`);
  const out = path.resolve(args.out !== undefined && args.out !== true ? String(args.out) : path.join(ROOT, "scripts", "e2e", "results", `${stampOf(new Date())}-plan`));
  const outExisted = fs.existsSync(out);
  const cases = plan.items.filter((it) => it.type === "case");
  const restarts = plan.items.filter((it) => it.type === "restart");
  if (!cases.length) fail("计划里没有自动化用例，没法按计划跑");
  // 有重起点却没给重起脚本：开跑前就停下。不拦的话，重起点后面的用例会在没重起的实例上出结论——白跑还留假结论
  if (restarts.length && !restartScript && !dryRun) {
    fail(
      `计划里有 ${restarts.length} 个重起点（计划文件第 ${restarts.map((r) => r.line + 1).join("、")} 行），按计划跑要带 --restart-script <重起脚本>` +
        `（开发实例：scripts/e2e/restart-dev.mjs）。没带的话，重起点后面的用例会在没重起的实例上出结论。\n先看会怎么分组：加 --dry-run`,
    );
  }

  // 分组：按计划顺序，同一个场景包的连续用例合成一组；重起点行把组切开
  const groups = [];
  let cur = null;
  let seq = 0;
  for (const it of plan.items) {
    if (it.type === "restart") {
      cur = null;
      groups.push({ type: "restart", line: it.line });
      continue;
    }
    it.seq = ++seq;
    if (!cur || cur.suite !== it.suite) {
      cur = { type: "group", suite: it.suite, cases: [] };
      groups.push(cur);
    }
    cur.cases.push(it);
  }

  if (dryRun) {
    console.log("按计划跑（--dry-run：只列出会怎么跑，不会真的运行）");
    console.log(`计划：${planPath}（自动化用例 ${cases.length} 条 · 重起点 ${restarts.length} 个${plan.manual ? ` · 手测表 ${plan.manual.rowCount} 行` : " · 没有手测表"}` + ")");
    console.log(`输出目录：${out}${outExisted ? "（已存在，真跑时会告警）" : ""}`);
    let gi = 0;
    for (const g of groups) {
      if (g.type === "restart") {
        console.log(`▶ 重起点（计划文件第 ${g.line + 1} 行）：${restartScript ? `执行 node ${restartScript}` : "⚠ 没给 --restart-script——真跑会在开跑前报错停下（加 --restart-script scripts/e2e/restart-dev.mjs）"}`);
        continue;
      }
      gi++;
      const dir = path.join(out, `${pad2(gi)}-${g.suite}`);
      const project = args.project !== undefined && args.project !== true ? ` --project ${args.project}` : "";
      console.log(`组 ${gi}：${g.suite}（${g.cases.length} 条：${g.cases.map((c) => c.id).join("、")}）`);
      console.log(`  子进程：node scripts/e2e/run.mjs --suite ${g.suite} --only ${g.cases.map((c) => c.id).join(",")} --out ${dir}${project}`);
      const cleanupCases = g.cases.filter((c) => c.cleanup);
      if (cleanupCases.length) console.log(`  ⚠ ${cleanupCases.map((c) => c.id).join("、")} 是还原类用例：默认不清理时不执行（会记「没测到」）`);
    }
    return 0;
  }

  if (outExisted) console.log(`⚠ 输出目录在运行前就已存在（${out}）：同名文件会被本轮覆盖——要把这一轮单独留痕，请换一个目录`);
  // 实例锁（需求17 第三件）：整份计划拿一把锁，令牌经环境变量传给每个场景包子进程（它们见到自己的
  // 令牌就继承持锁），组与组之间不松手——不然第二个运行器能在组间空档里拿走锁、半路插进来。
  const planLock = await acquireInstanceLock({ label: `测试计划 ${path.basename(planPath)}` });
  if (!planLock.ok) {
    console.error(lockHeldMessage(planLock.holder, planLock.path));
    return 2;
  }
  process.env.JISHU_E2E_LOCK_TOKEN = planLock.info.token;
  fs.mkdirSync(out, { recursive: true });

  const entries = [];
  const entryByItem = new Map();
  let stopped = null;
  let gi = 0;
  for (const g of groups) {
    if (g.type === "restart") {
      // 走到这里一定带着重起脚本（没有的话上面已经拦下了）
      console.log(`\n== 重起点（计划文件第 ${g.line + 1} 行）：执行重起脚本 node ${restartScript}`);
      const code = await spawnWait(process.execPath, [restartScript]);
      if (code !== 0) {
        stopped = { reason: `重起脚本退出码 ${code}，停止执行` };
        break;
      }
      continue;
    }
    gi++;
    const { code, dir, rows } = await runGroup(g, gi, out, args);
    for (const c of g.cases) {
      const row = rows.get(c.id);
      const base = { id: c.id, suite: c.suite, requirement: c.requirement, acceptance: c.acceptance };
      let entry;
      if (!row) {
        entry = { ...base, verdict: "没测到", reason: c.cleanup ? "运行结果里没有这条用例（还原类用例默认不执行）" : "运行结果里没有这条用例", ms: undefined, runDir: dir };
      } else {
        const v = verdictOf(row);
        entry = { ...base, verdict: v.verdict, reason: v.reason, ms: row.ms, runDir: dir };
      }
      entries.push(entry);
      entryByItem.set(c, entry);
    }
    if (code !== 0 && code !== 1) {
      stopped = { reason: `组 ${gi}（${g.suite}）退出码 ${code}` };
      break;
    }
  }
  if (stopped) {
    for (const it of plan.items) {
      if (it.type !== "case" || entryByItem.has(it)) continue;
      const entry = { id: it.id, suite: it.suite, requirement: it.requirement, acceptance: it.acceptance, verdict: "没测到", reason: `前面的小组没能运行（${stopped.reason}）`, ms: undefined, runDir: "" };
      entries.push(entry);
      entryByItem.set(it, entry);
    }
  }

  const count = (v) => entries.filter((e) => e.verdict === v).length;
  console.log(`\n== 按计划跑完：过 ${count("过")} · 没过 ${count("没过")} · 没测到 ${count("没测到")}（共 ${entries.length} 条）${stopped ? `｜提前停下：${stopped.reason}` : ""}`);
  const planResultPath = path.join(out, "plan-result.json");
  fs.writeFileSync(planResultPath, JSON.stringify({ plan: planPath, time: new Date().toLocaleString("zh-CN", { hour12: false }), out, entries }, null, 2));
  console.log(`计划结果：${planResultPath}`);

  const updates = new Map();
  for (const it of plan.items) {
    if (it.type !== "case") continue;
    const e = entryByItem.get(it);
    if (!e) continue;
    const cell = e.verdict === "过" ? "过" : e.verdict === "没过" ? "没过" : `没测到：${e.reason || "没有原因"}`;
    updates.set(it.line, { result: cell.replace(/\|/g, "／").replace(/\r?\n/g, " ") });
  }
  fs.writeFileSync(planPath, fillPlanColumns(planText, plan, ["result"], updates));
  console.log(`结论已写回计划的「结果」列：${planPath}`);

  await planLock.release();
  delete process.env.JISHU_E2E_LOCK_TOKEN;
  if (stopped) return 2;
  return count("没过") ? 1 : 0;
}

// ---------------------------------------------------------------------------
// 入口（run.mjs 带了 --plan / --estimate 转到这里；直接调本文件也行）
// ---------------------------------------------------------------------------

const USAGE = `用法：
  node scripts/e2e/run.mjs --plan <测试计划.md> --estimate [--budget <分钟>] [--results <目录>] [--write]
  node scripts/e2e/run.mjs --plan <测试计划.md> --run [--out <目录>] [--restart-script <路径>] [--dry-run] [--project <名>]
        （计划里有重起点就必须带 --restart-script，如 scripts/e2e/restart-dev.mjs）
  node scripts/e2e/run.mjs --suite <名> [--only I1,I3] --estimate [--results <目录>] [--budget <分钟>]
报告骨架：node scripts/e2e/report.mjs --plan <测试计划.md> [--runs <运行目录或 plan-result.json> ...] [--out <测试报告.md>] [--force]`;

async function dispatch(args) {
  // 不带开关的多余参数多半是写错了（比如 --only 后面用空格分开、重起脚本路径忘了带开关）：不替人猜，直接报
  if (Array.isArray(args._) && args._.length) fail(`多出来的参数（前面没有开关）：${args._.map(String).join("、")}\n${USAGE}`);
  if (args.plan !== undefined && args.plan !== true) {
    const planPath = path.resolve(String(args.plan));
    if (!fs.existsSync(planPath) || !fs.statSync(planPath).isFile()) fail(`找不到测试计划文件：${planPath}`);
    const text = fs.readFileSync(planPath, "utf8");
    const plan = parsePlan(text, { file: planPath, validate: true });
    if (args.estimate !== undefined) {
      if (args.run !== undefined) fail("--estimate 和 --run 不能同时用");
      return estimatePlanFile(args, plan, planPath, text);
    }
    if (args.run !== undefined) return runPlanFile(args, plan, planPath, text);
    fail(`--plan 要配合 --estimate 或 --run 用。\n${USAGE}`);
  }
  if (args.suite !== undefined && args.suite !== true && args.estimate !== undefined) return estimateSuite(args);
  fail(`参数对不上：估时要 --plan <计划.md> --estimate 或 --suite <名> --estimate；按计划跑要 --plan <计划.md> --run。\n${USAGE}`);
}

/** run.mjs 的委托入口：原样透传 argv，返回退出码。 */
export async function runPlanCli(argv) {
  try {
    const args = parseArgs(argv);
    if (args.help || args.h) {
      console.log(USAGE);
      return 0;
    }
    return await dispatch(args);
  } catch (e) {
    console.error(e instanceof PlanError ? e.message : e?.stack || String(e));
    return 2;
  }
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  runPlanCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e?.stack || e);
      process.exit(2);
    },
  );
}
