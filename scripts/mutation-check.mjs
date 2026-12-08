#!/usr/bin/env node
/**
 * mutation-check.mjs —— 单测变异检查：把被测代码逐处故意写坏，看对应用例红不红。
 *
 * 用例是不是真在管事，光看它绿不行——要把代码写坏，看它红。这个脚本把这件事做成固定套路：
 * 每个变异都走「先确认被写坏的文件相对 HEAD 是干净的 → 写坏（必须正好对上 times 处）→ 跑用例 →
 * 用开工时读进内存的原件还原（不走 git checkout：git 偶尔起不来会把写坏的文件留在工作区，checkout 还会把
 * LF 换成 CRLF）→ 再确认干净」。哪个变异没让「应当红在哪」里的用例变红，如实报出来，不替它圆。
 *
 * 用法（仓库根目录）：
 *   node scripts/mutation-check.mjs <规格文件.mjs> [--report <文件>]
 *
 * 规格是一个 .mjs，默认导出：
 *   export default {
 *     target: "src/…/被写坏的文件.tsx",          // 只能是一个文件；跑之前它必须没有在途改动
 *     test: "src/…/用例.test.tsx",               // 可以给数组
 *     mutations: [
 *       { name: "把哪处写坏", find: "原文本", replace: "坏文本", times: 1, expectRed: ["用例编号"] },
 *     ],
 *   };
 * find 按原样匹配（含缩进）；文件是 CRLF 时规格里照样按 LF 写，脚本自己换。times 是 find 应当出现的次数
 * （默认 1；对不上就不写、直接报「规格对不上」——说明代码已经变了，这份规格过期了）。
 * 「应当红在哪」要在跑之前写出来：变异之后才去挑哪些红的算数，等于没定判别线。
 * expectRed 写用例编号，或者用例名的开头 / 结尾（去空白后按前缀或后缀对；和 mutation-check-rust.mjs 同一个规矩）。
 *
 * 变异必须是合法代码：写坏了语法（少个括号、JSX 没闭合）整个文件加载失败，统计里只剩「N passed」、
 * 一条红的都没有——那不算红。哪条用例编号都抓不到时，先怀疑变异本身。
 *
 * --report 把结果写成一份 markdown 表（落进版本文档的测试记录用）。
 * 退出码：0 = 每个变异都让该红的用例红了；1 = 有变异没红 / 有规格对不上；2 = 用法不对 / 文件不干净 / 规格读不出来。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" });

const args = process.argv.slice(2);
const reportAt = args.includes("--report") ? args[args.indexOf("--report") + 1] : undefined;
const positional = args.filter((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--report");
if (positional.length !== 1 || (args.includes("--report") && !reportAt)) {
  console.error("用法：node scripts/mutation-check.mjs <规格文件.mjs> [--report <文件>]");
  process.exit(2);
}

let spec;
try {
  spec = (await import(pathToFileURL(path.resolve(positional[0])).href)).default;
} catch (e) {
  console.error(`规格读不出来：${positional[0]}\n${String(e?.message || e)}`);
  process.exit(2);
}
const tests = [spec.test ?? []].flat();
if (!spec.target || tests.length === 0 || !Array.isArray(spec.mutations) || spec.mutations.length === 0) {
  console.error("规格里要有 target（被写坏的文件）、test（用例文件，可给数组）、mutations（至少一个）");
  process.exit(2);
}
const clean = () => git("status", "--porcelain", "--", spec.target).trim() === "";
if (!clean()) {
  console.error(`${spec.target} 有在途改动：先提交或收好再跑（脚本会把它写坏、跑完还原成开工时的样子）`);
  process.exit(2);
}

const original = fs.readFileSync(spec.target);
const crlf = original.includes(Buffer.from("\r\n"));
const originalText = original.toString("utf8").replace(/\r\n/g, "\n");
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

const rows = [];
for (const m of spec.mutations) {
  const times = m.times ?? 1;
  const found = originalText.split(m.find).length - 1;
  if (found !== times) {
    rows.push({ name: m.name, expect: m.expectRed, red: [], verdict: `规格对不上：find 出现 ${found} 处（规格写的是 ${times} 处）——代码变了，这份规格过期了` });
    console.log(`${m.name}\n    ${rows.at(-1).verdict}`);
    continue;
  }
  let red = [];
  let error = "";
  try {
    // find 出现几处就换几处（String.replace 传字符串只换第一处——times: 2 的变异会只坏一半）
    fs.writeFileSync(spec.target, (crlf ? originalText.split(m.find).join(m.replace).replace(/\n/g, "\r\n") : originalText.split(m.find).join(m.replace)));
    let out = "";
    try {
      out = execFileSync("npx", ["vitest", "run", ...tests], { encoding: "utf8", shell: true, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      // vitest 有红的时候退出码非 0：输出照样在 e.stdout / e.stderr 里
      out = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
    }
    const text = stripAnsi(out);
    // 用例名整行收（名字里带空格的，以前只收到第一个词，「应当红在哪」就永远对不上——2026-12-08 修）；
    // 另收一遍 FAIL 行里的名字。
    const names = [...text.matchAll(/^\s*×\s+(.+?)\s*(?:\d+(?:\.\d+)?ms)?\s*$/gm)].map((x) => x[1]);
    for (const f of text.matchAll(/^\s*FAIL\s+.*?>\s+(.+?)\s*$/gm)) names.push(f[1]);
    red = [...new Set(names)].sort();
    const summary = text.split("\n").find((l) => /Tests\s/.test(l) && /(failed|passed|skipped)/.test(l))?.trim() ?? "";
    // 比的时候去掉空白；「应当红在哪」写编号、或只写名字的开头 / 结尾，都算对上
    //（和 mutation-check-rust.mjs 一样认结尾：用例名是「前提：做什么；读到之后怎样」这种写法时，结尾才是这段独有的）
    const squash = (s) => s.replace(/\s+/g, "");
    const hit = m.expectRed.every((id) => red.some((name) => {
      const got = squash(name);
      const want = squash(id);
      return got.startsWith(want) || got.endsWith(want);
    }));
    rows.push({ name: m.name, expect: m.expectRed, red, verdict: hit ? "红了" : red.length === 0 ? `没红！！一条红的都没有（${summary || "没有统计行"}——先怀疑变异把语法写坏了）` : `没红！！该红的没红（${summary}）` });
  } catch (e) {
    error = String(e?.message || e);
    rows.push({ name: m.name, expect: m.expectRed, red, verdict: `跑不起来：${error}` });
  } finally {
    // 用开工时读进内存的原件还原（逐字节回到跑之前的样子）——不走 git checkout：
    // ① git 偶尔起不来（2026-12-08 跑到一半 git 进程初始化失败，checkout 没还原成，被写坏的文件留在了工作区）；
    // ② checkout 会把工作区里的 LF 文件换成 CRLF，跑完 git status 报一片假改动。
    try {
      fs.writeFileSync(spec.target, original);
    } catch {
      /* 写不回去时下面「不干净」会报出来 */
    }
  }
  const r = rows.at(-1);
  console.log(`${m.name}\n    应当红在 ${JSON.stringify(r.expect)} → 实际红的：${r.red.length ? r.red.join("、") : "无"} → ${r.verdict}`);
  // 还原之后必须和 HEAD 一个样（开工时就要求干净，所以拿 git status 核对仍然成立）
  let cleanNow = false;
  try {
    cleanNow = clean() && fs.readFileSync(spec.target).equals(original);
  } catch {
    cleanNow = fs.readFileSync(spec.target).equals(original);
  }
  if (!cleanNow) {
    console.error(`还原后 ${spec.target} 不干净——停下来，先把它恢复成 HEAD 的样子`);
    process.exit(2);
  }
}

const bad = rows.filter((r) => r.verdict !== "红了");
console.log(bad.length ? `有 ${bad.length} 个变异没对上（共 ${rows.length} 个）` : `全部变异都对上了（共 ${rows.length} 个）`);
if (reportAt) {
  const cell = (s) => String(s).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const lines = [
    `| 变异 | 应当红在哪 | 实际红的 | 结果 |`,
    `|---|---|---|---|`,
    ...rows.map((r) => `| ${cell(r.name)} | ${cell(r.expect.join("、"))} | ${cell(r.red.join("、") || "无")} | ${r.verdict === "红了" ? "红了" : `**${cell(r.verdict)}**`} |`),
    ``,
    bad.length ? `**有 ${bad.length} 个变异没对上**（共 ${rows.length} 个）。` : `**${rows.length} 个变异全部让该红的用例红了。**`,
    ``,
    `- 被写坏的文件：\`${spec.target}\``,
    `- 跑的用例：${tests.map((t) => `\`${t}\``).join("、")}`,
    `- 跑的时间：${new Date().toLocaleString("zh-CN", { hour12: false })}`,
  ];
  fs.mkdirSync(path.dirname(path.resolve(reportAt)), { recursive: true });
  fs.writeFileSync(reportAt, lines.join("\n") + "\n");
  console.log(`报告：${path.resolve(reportAt)}`);
}
process.exit(bad.length ? 1 : 0);
