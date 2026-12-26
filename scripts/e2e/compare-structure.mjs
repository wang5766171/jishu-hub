#!/usr/bin/env node
/**
 * compare-structure.mjs —— 比对两轮结构快照（纯重构前后对照）。
 *
 * 用法（仓库根目录）：
 *   node scripts/e2e/compare-structure.mjs <重构前那轮的输出目录> <重构后那轮的输出目录> [--report <文件>]
 *   node scripts/e2e/compare-structure.mjs --selftest      不连应用的自测（改了这个脚本之后跑一下）
 *
 * 两轮各由 `node scripts/e2e/run.mjs --suite structure --out <目录>` 产出；比的是两边「结构快照/」下
 * 同名的 HTML（镜头由 blocks/structure-snapshot.mjs 拍）。弹窗的 id 是每次打开现编的号（radix-…），
 * 比对前抹平成同一个记号；其余逐字节比。--report 把结果写成一份 markdown 表（落进版本文档的测试记录用）。
 *
 * 退出码：0 = 全部一致；1 = 有不一致或缺镜头；2 = 用法不对 / 目录里没有快照；自测不过也是 1。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { safeRemoveSync } from "../lib/safe-delete.mjs";

const SNAPSHOT_DIR = "结构快照";

/** Radix 每次挂载现编的 id（radix-_r_1a2b_ 之类）抹成同一个记号，其余原样。 */
export const normalizeSnapshot = (html) => html.replace(/radix-[^"' ]+/g, "radix-X");

/** 这个输出目录里有哪些镜头（按名字排好）；没有「结构快照/」目录时返回 null。 */
const listSnaps = (dir) => {
  const snap = path.join(dir, SNAPSHOT_DIR);
  if (!fs.existsSync(snap)) return null;
  return fs.readdirSync(snap).filter((f) => f.endsWith(".html")).sort();
};

/** 比对两轮：返回 { rows: [{ key, before, after, same, note }], ok, total }（字节数一侧没有时是 null）。 */
export function compareStructure(before, after) {
  const beforeFiles = listSnaps(before);
  const afterFiles = listSnaps(after);
  if (!beforeFiles || !afterFiles) return null;
  const read = (dir, file) => fs.readFileSync(path.join(dir, SNAPSHOT_DIR, file), "utf8");
  const rows = [...new Set([...beforeFiles, ...afterFiles])].sort().map((file) => {
    const a = beforeFiles.includes(file) ? read(before, file) : null;
    const b = afterFiles.includes(file) ? read(after, file) : null;
    const same = a !== null && b !== null && normalizeSnapshot(a) === normalizeSnapshot(b);
    const note = a === null ? "重构前没有这个镜头" : b === null ? "重构后没有这个镜头" : same ? "" : "内容不同";
    return { key: file.replace(/\.html$/, ""), before: a?.length ?? null, after: b?.length ?? null, same, note };
  });
  return { rows, ok: rows.filter((r) => r.same).length, total: rows.length };
}

const cell = (s) => String(s).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

/** 结果写成 markdown 表（比对结果 + 两轮目录 + 时间）。 */
export function renderReport(result, before, after) {
  return [
    `| 镜头 | 重构前（字符） | 重构后（字符） | 结果 |`,
    `|---|---|---|---|`,
    ...result.rows.map((r) => `| ${cell(r.key)} | ${r.before ?? "—"} | ${r.after ?? "—"} | ${r.same ? "一致" : `**不一致**${r.note ? `：${cell(r.note)}` : ""}`} |`),
    ``,
    `**${result.ok} / ${result.total} 一致**。弹窗的 id 是每次打开现编的号，比对前已抹平；其余逐字节比。`,
    ``,
    `- 重构前：\`${before}\``,
    `- 重构后：\`${after}\``,
    `- 比对时间：${new Date().toLocaleString("zh-CN", { hour12: false })}`,
  ].join("\n") + "\n";
}

function printResult(result) {
  const width = Math.max(...result.rows.map((r) => [...r.key].length), 4);
  for (const r of result.rows) {
    console.log(`${r.key.padEnd(width, "　")}  ${String(r.before ?? "—").padStart(7)}  ${String(r.after ?? "—").padStart(7)}  ${r.same ? "一致" : `不一致${r.note ? `（${r.note}）` : ""}`}`);
  }
  console.log(`${result.ok} / ${result.total} 一致`);
}

/** 不连应用的自测：拿两份临时目录把四种情形各走一遍（一致 / 差一个字节 / 只有弹窗的现编号不同 / 缺镜头）。 */
function selftest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jishu-cmp-structure-"));
  /** 在某个输出目录下放一个镜头。 */
  const put = (dir, name, html) => {
    fs.mkdirSync(path.join(dir, SNAPSHOT_DIR), { recursive: true });
    fs.writeFileSync(path.join(dir, SNAPSHOT_DIR, `${name}.html`), html);
  };
  const a = path.join(tmp, "前");
  const b = path.join(tmp, "后");
  let failed = 0;
  const check = (name, cond, detail = "") => {
    console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? `  ｜${detail}` : ""}`);
    if (!cond) failed += 1;
  };
  try {
    const page = '<div class="a">页面</div>';
    const dialog = '<div role="dialog" id="radix-_r_1a_" aria-labelledby="radix-_r_1b_">面板</div>';
    put(a, "页签", page);
    put(a, "弹窗", dialog);
    put(b, "页签", page);
    put(b, "弹窗", dialog.replace(/radix-_r_1[ab]_/g, (m) => m + "zz9"));
    let r = compareStructure(a, b);
    check("内容一样、弹窗的现编号不同：两个镜头都算一致", r.ok === 2 && r.total === 2, `${r.ok} / ${r.total}`);

    put(b, "页签", page.replace("页面", "页面的"));
    r = compareStructure(a, b);
    check("差一个字节的镜头算不一致，其余不受牵连", r.ok === 1 && r.total === 2 && r.rows.find((x) => x.key === "页签").note === "内容不同", `${r.ok} / ${r.total}`);

    fs.rmSync(path.join(b, SNAPSHOT_DIR, "弹窗.html"));
    r = compareStructure(a, b);
    check("后一轮少一个镜头：算不一致并写明是后一轮没有", !r.rows.find((x) => x.key === "弹窗").same && r.rows.find((x) => x.key === "弹窗").note === "重构后没有这个镜头");
    fs.rmSync(path.join(a, SNAPSHOT_DIR, "弹窗.html"));
    put(b, "筛选", page);
    r = compareStructure(a, b);
    check("前一轮少一个镜头：写明是前一轮没有", r.rows.find((x) => x.key === "筛选").note === "重构前没有这个镜头");

    check("目录里没有「结构快照」：返回 null（由命令行这边报用法）", compareStructure(a, path.join(tmp, "不存在")) === null);
    check("报告是一张 markdown 表、带两轮目录", renderReport(compareStructure(a, a), a, a).includes(`重构前：\`${a}\``) && renderReport(compareStructure(a, a), a, a).startsWith("| 镜头 |"));
  } finally {
    safeRemoveSync(tmp, { roots: [os.tmpdir()], origin: "compare-structure 自测临时目录", permanent: true });
  }
  console.log(failed ? `== compare-structure 自测：${failed} 条没过` : `== compare-structure 自测：全部通过`);
  process.exit(failed ? 1 : 0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  if (args.includes("--selftest")) selftest();
  else {
    const reportAt = args.includes("--report") ? args[args.indexOf("--report") + 1] : undefined;
    const positional = args.filter((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--report");
    if (positional.length !== 2 || (args.includes("--report") && !reportAt)) {
      console.error("用法：node scripts/e2e/compare-structure.mjs <重构前那轮的输出目录> <重构后那轮的输出目录> [--report <文件>]\n　　node scripts/e2e/compare-structure.mjs --selftest");
      process.exit(2);
    }
    const [before, after] = positional;
    const result = compareStructure(before, after);
    if (!result) {
      for (const [label, dir] of [["重构前", before], ["重构后", after]]) {
        if (!listSnaps(dir)) console.error(`${label}的输出目录里没有「${SNAPSHOT_DIR}」：${dir}（先跑 node scripts/e2e/run.mjs --suite structure --out ${dir}）`);
      }
      process.exit(2);
    }
    printResult(result);
    if (reportAt) {
      fs.mkdirSync(path.dirname(path.resolve(reportAt)), { recursive: true });
      fs.writeFileSync(reportAt, renderReport(result, before, after));
      console.log(`报告：${path.resolve(reportAt)}`);
    }
    process.exit(result.ok === result.total ? 0 : 1);
  }
}
