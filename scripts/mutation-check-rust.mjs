#!/usr/bin/env node
/**
 * mutation-check-rust.mjs —— Rust 单测的变异检查：把被测代码逐处故意写坏，看对应用例红不红。
 *
 * 和 scripts/mutation-check.mjs 是同一套想法、同一份规格写法，区别只在跑的是 cargo test：
 *   - 被写坏的文件**可以有在途改动**：还原用的是开工时读进内存的原件（逐字节比过），不走 git checkout；
 *   - 跑之前先原样跑一遍当基线：基线不绿（有红、编不过、一条都没跑到）就不往下做；
 *   - 工作区里的文件是 CRLF 也认（规格里照样按 LF 写，脚本自己换）。
 *
 * 用法（仓库根目录；开发实例要先停掉——它占着构建目录）：
 *   node scripts/mutation-check-rust.mjs <规格文件.mjs> [--report <文件>] [--only 0,3] [--no-watch]
 *
 * 规格是一个 .mjs，默认导出（和 mutation-check.mjs 同形）：
 *   export default {
 *     target: "src-tauri/src/usage_store.rs",        // 只能是一个文件（相对仓库根目录）
 *     test: "usage_store::tests",                    // cargo test --lib 的过滤串；可以给数组（每个各跑一遍）
 *     mutations: [
 *       { name: "把哪处写坏", find: "原文本", replace: "坏文本", times: 1, expectRed: ["测试名的结尾"] },
 *     ],
 *   };
 * expectRed 写测试名的结尾（cargo 输出里的名字带模块路径，如 usage_store::tests::xxx——写 xxx 就能对上）。
 * 「应当红在哪」要在跑之前写出来。
 *
 * 变异必须是合法代码：编不过不算红（会如实报「编不过」）。
 * 跑的时候不要动别的 Rust 文件——别处的编译错误会被算到变异头上，这一轮的结果就不能算了。
 *
 * 看门（2026-12-08 加）：变异是故意把代码写坏——哪条测试没隔离、真的去写用户目录，写坏之后写的就是用户的真实
 * 文件（这天有一条测试把不合法的保温模式写进了真实的 settings.json）。所以开工时给用户那几份配置文件记指纹
 * （agent 目录下的 settings.json / models.json / mcp.json 和 ~/.config/mcp/mcp.json），基线和每个变异跑完各比一次：
 * 变了就停下来大声报、这一轮的结果不算。--no-watch 关掉（明知有别的程序正在写它们的时候用）。
 *
 * --report 把结果写成一份 markdown 表。退出码：0 = 每个变异都让该红的用例红了；1 = 有变异没红 / 规格对不上；2 = 用法不对 / 基线不绿 / 还原失败 / 用户的真实文件被测试动了。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const TAURI = path.join(ROOT, "src-tauri");

const args = process.argv.slice(2);
const reportAt = args.includes("--report") ? args[args.indexOf("--report") + 1] : undefined;
const watchOff = args.includes("--no-watch");
const only = args.includes("--only")
  ? new Set((args[args.indexOf("--only") + 1] ?? "").split(",").filter(Boolean).map(Number))
  : null;
const positional = args.filter(
  (arg, i) => !arg.startsWith("--") && !["--report", "--only"].includes(args[i - 1]),
);
if (positional.length !== 1 || (args.includes("--report") && !reportAt)) {
  console.error("用法：node scripts/mutation-check-rust.mjs <规格文件.mjs> [--report <文件>] [--only 0,3] [--no-watch]");
  process.exit(2);
}

let spec;
try {
  spec = (await import(pathToFileURL(path.resolve(positional[0])).href)).default;
} catch (e) {
  console.error(`规格读不出来：${positional[0]}\n${String(e?.message ?? e)}`);
  process.exit(2);
}
const filters = [spec.test ?? []].flat();
if (!spec.target || filters.length === 0 || !Array.isArray(spec.mutations) || spec.mutations.length === 0) {
  console.error("规格里要有 target（被写坏的文件）、test（cargo test 的过滤串，可给数组）、mutations（至少一条）");
  process.exit(2);
}
const target = path.resolve(ROOT, spec.target);
if (!fs.existsSync(target)) {
  console.error(`找不到被写坏的文件：${spec.target}`);
  process.exit(2);
}

const original = fs.readFileSync(target);
const crlf = original.includes(Buffer.from("\r\n"));
const originalText = original.toString("utf8");

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

/** 跑一遍 cargo test --lib <过滤串>，收失败用例的全名、统计行、是不是编不过。 */
function cargoTest(filter) {
  const out = spawnSync("cargo", ["test", "--lib", filter], {
    cwd: TAURI,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    shell: true,
  });
  const text = stripAnsi(`${out.stdout ?? ""}\n${out.stderr ?? ""}`);
  const failed = [...new Set([...text.matchAll(/^test (\S+) \.\.\. FAILED/gm)].map((m) => m[1]))];
  const compileError = /could not compile|^error(\[E\d+\])?:/m.test(text) && failed.length === 0;
  const summary = text.split("\n").find((l) => l.startsWith("test result:"))?.trim() ?? "";
  const errors = text.split("\n").filter((l) => /^error(\[E\d+\])?:/.test(l)).slice(0, 3).map((l) => l.trim());
  return { failed, compileError, summary, errors, text };
}

/** 这一轮所有过滤串的结果合起来。 */
function runAll() {
  const failed = [];
  const summaries = [];
  let compileError = false;
  const errors = [];
  let ran = 0;
  for (const filter of filters) {
    const r = cargoTest(filter);
    failed.push(...r.failed);
    summaries.push(r.summary);
    compileError = compileError || r.compileError;
    errors.push(...r.errors);
    const m = r.summary.match(/(\d+) passed/);
    ran += m ? Number(m[1]) : 0;
  }
  return { failed: [...new Set(failed)].sort(), summaries, compileError, errors, ran };
}

// ── 基线：不改代码先跑一遍 ──
console.log(`基线：cargo test --lib ${filters.join(" / ")}（${spec.target} 原样）`);
const baseline = runAll();
if (baseline.compileError || baseline.failed.length || baseline.ran === 0) {
  console.error(`基线不绿，不往下做：${baseline.compileError ? "编不过" : baseline.failed.length ? `有 ${baseline.failed.length} 条红` : "一条用例都没跑到（过滤串写错了？）"}`);
  for (const e of baseline.errors) console.error(`    ${e}`);
  process.exit(2);
}
console.log(`    ${baseline.summaries.join(" | ")}`);

/** 用户真实的配置文件（和 src-tauri/src/agent/jishu_self/paths.rs 同一个定位）：只记指纹，内容不读出来。 */
const USER_FILES = (() => {
  const agentRoot = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".jishu-agent");
  return [
    ["agent/settings.json", path.join(agentRoot, "agent", "settings.json")],
    ["agent/models.json", path.join(agentRoot, "agent", "models.json")],
    ["agent/mcp.json", path.join(agentRoot, "agent", "mcp.json")],
    ["~/.config/mcp/mcp.json", path.join(os.homedir(), ".config", "mcp", "mcp.json")],
  ];
})();
function fingerprint(file) {
  try {
    return `${fs.statSync(file).size}:${createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`;
  } catch {
    return "<不存在>";
  }
}
const fingerprintsAtStart = watchOff
  ? null
  : new Map(USER_FILES.map(([label, file]) => [label, fingerprint(file)]));
/** 刚跑完的这一遍有没有动用户的真实文件：动了的话返回是哪几份。 */
function touchedUserFiles() {
  if (!fingerprintsAtStart) return [];
  return USER_FILES.filter(([label, file]) => fingerprint(file) !== fingerprintsAtStart.get(label)).map(
    ([label]) => label,
  );
}

const touchedByBaseline = touchedUserFiles();
if (touchedByBaseline.length) {
  console.error(
    `！！基线这一遍就动了用户的真实文件：${touchedByBaseline.join("、")}——先把它恢复，再查是哪条测试没隔离`,
  );
  process.exit(2);
}
if (fingerprintsAtStart) {
  console.log(`    看门：给 ${USER_FILES.length} 份用户配置文件记了指纹，跑的过程中变了会停下来报`);
}

const squash = (s) => String(s).replace(/\s+/g, "");
const rows = [];
function writeReport() {
  if (!reportAt) return;
  const cell = (s) => String(s).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const bad = rows.filter((r) => r.verdict !== "红了");
  const lines = [
    `| 变异 | 应当红在哪 | 实际红的 | 结果 |`,
    `|---|---|---|---|`,
    ...rows.map(
      (r) =>
        `| ${cell(r.name)} | ${cell(r.expect.join("、"))} | ${cell(r.red.join("、") || "无")} | ${r.verdict === "红了" ? "红了" : `**${cell(r.verdict)}**`} |`,
    ),
    ``,
    bad.length ? `**有 ${bad.length} 个变异没对上**（共 ${rows.length} 个）。` : `**${rows.length} 个变异全部让该红的用例红了。**`,
    ``,
    `- 被写坏的文件：\`${spec.target}\``,
    `- 跑的用例：${filters.map((f) => `\`cargo test --lib ${f}\``).join("、")}`,
    `- 基线：${baseline.summaries.join("；")}`,
    `- 跑的时间：${new Date().toLocaleString("zh-CN", { hour12: false })}`,
  ];
  fs.mkdirSync(path.dirname(path.resolve(reportAt)), { recursive: true });
  fs.writeFileSync(reportAt, lines.join("\n") + "\n");
  console.log(`报告：${path.resolve(reportAt)}`);
}

let index = -1;
for (const m of spec.mutations) {
  index += 1;
  if (only && !only.has(index)) continue;
  const times = m.times ?? 1;
  let find = m.find;
  let replace = m.replace;
  if (crlf) {
    find = find.replace(/\n/g, "\r\n");
    replace = replace.replace(/\n/g, "\r\n");
  }
  const found = originalText.split(find).length - 1;
  if (found !== times) {
    rows.push({ name: m.name, expect: m.expectRed, red: [], verdict: `规格对不上：find 出现 ${found} 处（规格写的是 ${times} 处）——代码变了，这份规格过期了` });
    console.log(`${m.name}\n    ${rows.at(-1).verdict}`);
    continue;
  }
  let result;
  try {
    fs.writeFileSync(target, originalText.split(find).join(replace));
    result = runAll();
  } finally {
    fs.writeFileSync(target, original);
  }
  if (!fs.readFileSync(target).equals(original)) {
    console.error(`还原后 ${spec.target} 和开工时不一字节一样——停下来，先把它恢复`);
    process.exit(2);
  }
  const touched = touchedUserFiles();
  if (touched.length) {
    rows.push({
      name: m.name,
      expect: m.expectRed,
      red: result.failed,
      verdict: `**测试动了用户的真实文件：${touched.join("、")}**（先把它恢复，再查是哪条测试没隔离）`,
    });
    writeReport();
    console.error(
      `！！变异「${m.name}」跑的过程中，用户的真实文件被动了：${touched.join("、")}——停下来，不往下做。先恢复文件`,
    );
    process.exit(2);
  }
  const hit = m.expectRed.every((suffix) => result.failed.some((name) => squash(name).endsWith(squash(suffix))));
  const verdict = result.compileError
    ? `编不过（不算红）：${result.errors.join(" / ") || "看 cargo 输出"}`
    : hit
      ? "红了"
      : result.failed.length === 0
        ? `没红！！一条红的都没有（${result.summaries.join(" | ") || "没有统计行"}）`
        : `没红！！该红的没红（实际红的：${result.failed.join("、")}）`;
  rows.push({ name: m.name, expect: m.expectRed, red: result.failed, verdict });
  console.log(`${m.name}\n    应当红在 ${JSON.stringify(m.expectRed)} → 实际红的：${result.failed.length ? result.failed.join("、") : "无"} → ${verdict}`);
}

const bad = rows.filter((r) => r.verdict !== "红了");
console.log(bad.length ? `有 ${bad.length} 个变异没对上（共 ${rows.length} 个）` : `全部变异都对上了（共 ${rows.length} 个）`);
writeReport();
process.exit(bad.length ? 1 : 0);
