#!/usr/bin/env node
/**
 * compare-theme-token-baselines.mjs —— 逐令牌比两份设计令牌：改颜色之前和之后，
 * 每个变量在三个主题（浅色 / colorful / dark）下各差了多少。
 *
 * 换一整列原料、改一组映射这种改动面大的换色，光看基线文件的 diff 看不出「差得大不大」。这里按变量报数
 * （ΔE76：CIELAB 里的直线距离；粗略地说 2 以内，前后两张图看不出换了颜色），差得最多的排在最前面，
 * 有变量超过上限就退出码 1。去掉的 / 新增的变量、透明度变了的、不是颜色的值变了的，另列出来。
 *
 * 用法：
 *   node scripts/compare-theme-token-baselines.mjs <旧> <新> [--limit 2] [--top 40] [--report <文件>]
 *     <旧> / <新>      各是：提交号 / 分支 / 标签（取那个提交上的 src/index.css）、--worktree（工作区当前的）、
 *                      或一份基线 json 的路径（scripts/gen-theme-token-baseline.mjs 写出来的那种）
 *     --limit <数>     ΔE 上限，默认 2
 *     --top <数>       表里最多列多少行（按差得多少从大到小），默认 40
 *     --report <文件>  结果另写一份 markdown
 *
 * 退出码：0 没有变量超过上限、透明度也没变；1 有；2 用法不对，或取不到那一份数据。
 */
import fs from "node:fs";
import path from "node:path";
import { THEMES, baselineOf, readCss } from "./lib/theme-tokens.mjs";

const opt = { pos: [], limit: 2, top: 40, report: null };
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  const value = () => {
    if (i + 1 >= process.argv.length) {
      console.error(`${arg} 后面少一个值`);
      process.exit(2);
    }
    return process.argv[++i];
  };
  if (arg === "--limit") opt.limit = Number(value());
  else if (arg === "--top") opt.top = Number(value());
  else if (arg === "--report") opt.report = path.resolve(value());
  else if (arg.startsWith("--") && arg !== "--worktree") {
    console.error(`不认识的参数：${arg}`);
    process.exit(2);
  } else opt.pos.push(arg);
}
if (opt.pos.length !== 2 || !Number.isFinite(opt.limit) || !Number.isFinite(opt.top)) {
  console.error("用法：node scripts/compare-theme-token-baselines.mjs <旧> <新> [--limit 2] [--top 40] [--report <文件>]（<旧> / <新>：提交号 | --worktree | 基线 json 的路径）");
  process.exit(2);
}

/** 取一份：基线 json 的路径，或 --worktree，或提交号 / 分支 / 标签。 */
function load(source) {
  if (source !== "--worktree" && /\.json$/i.test(source) && fs.existsSync(source)) {
    return { label: `${source}（基线 json）`, data: JSON.parse(fs.readFileSync(source, "utf8")) };
  }
  try {
    return { label: source === "--worktree" ? "工作区（--worktree）" : source, data: baselineOf(readCss(source)) };
  } catch (e) {
    console.error(`取不到「${source}」那一份：${String(e.message).split("\n")[0]}`);
    process.exit(2);
  }
}
const oldSide = load(opt.pos[0]);
const newSide = load(opt.pos[1]);
for (const side of [oldSide, newSide]) {
  if (THEMES.some((t) => !side.data[t])) {
    console.error(`「${side.label}」里不全是三个主题的变量表（缺：${THEMES.filter((t) => !side.data[t]).join("、")}）`);
    process.exit(2);
  }
}

/** 颜色写法 → { r, g, b (0~255), a (0~1) }；不是颜色返回 null。认 hex、rgb()、hsl()（都含带透明度的写法）和 transparent。 */
function parseColor(value) {
  const v = value.trim().toLowerCase();
  if (v === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  const alphaOf = (part) => (part === undefined ? 1 : part.endsWith("%") ? parseFloat(part) / 100 : Number(part));

  let m = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(v);
  if (m) {
    let h = m[1];
    if (h.length <= 4) h = [...h].map((c) => c + c).join("");
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1 };
  }
  m = /^rgba?\(\s*([^)]+)\)$/.exec(v);
  if (m) {
    const p = m[1].split(/[\s,/]+/).filter(Boolean);
    const a = alphaOf(p[3]);
    if (p.length < 3 || p.slice(0, 3).some((x) => !Number.isFinite(Number(x))) || !Number.isFinite(a)) return null;
    return { r: Number(p[0]), g: Number(p[1]), b: Number(p[2]), a };
  }
  m = /^hsla?\(\s*([^)]+)\)$/.exec(v);
  if (m) {
    const p = m[1].split(/[\s,/]+/).filter(Boolean);
    const a = alphaOf(p[3]);
    const h = (((Number(p[0]) % 360) + 360) % 360) / 360;
    const sat = Number(String(p[1]).replace("%", "")) / 100;
    const lig = Number(String(p[2]).replace("%", "")) / 100;
    if (p.length < 3 || [h, sat, lig, a].some((x) => !Number.isFinite(x))) return null;
    const f = (n) => {
      const k = (n + h * 12) % 12;
      return lig - sat * Math.min(lig, 1 - lig) * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)));
    };
    return { r: f(0) * 255, g: f(8) * 255, b: f(4) * 255, a };
  }
  return null;
}

/** CIELAB（D65）。 */
function lab({ r, g, b }) {
  const lin = (c) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const R = lin(r);
  const G = lin(g);
  const B = lin(b);
  const x = (R * 0.4124564 + G * 0.3575761 + B * 0.1804375) / 0.95047;
  const y = R * 0.2126726 + G * 0.7151522 + B * 0.072175;
  const z = (R * 0.0193339 + G * 0.119192 + B * 0.9503041) / 1.08883;
  const f = (t) => (t > 0.008856 ? t ** (1 / 3) : 7.787 * t + 16 / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
const deltaE = (p, q) => {
  const a = lab(p);
  const b = lab(q);
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
};

const moved = [];
const alpha = [];
const value = [];
const removed = [];
const added = [];
for (const theme of THEMES) {
  const before = oldSide.data[theme];
  const after = newSide.data[theme];
  for (const [key, oldValue] of Object.entries(before)) {
    if (!(key in after)) {
      removed.push([theme, key]);
      continue;
    }
    const newValue = after[key];
    const c1 = parseColor(oldValue);
    const c2 = parseColor(newValue);
    if (c1 && c2) {
      if (Math.abs(c1.a - c2.a) > 1e-4) alpha.push([theme, key, oldValue, newValue]);
      else {
        const d = deltaE(c1, c2);
        if (d > 1e-9) moved.push({ d, theme, key, oldValue, newValue });
      }
    } else if (oldValue.trim().toLowerCase() !== newValue.trim().toLowerCase()) value.push([theme, key, oldValue, newValue]);
  }
  for (const key of Object.keys(after)) if (!(key in before)) added.push([theme, key]);
}
moved.sort((x, y) => y.d - x.d);
const over = moved.filter((row) => row.d > opt.limit);

/** 同一个变量在哪些主题下出现：「--x（浅色 / 彩色 / 暗色）」「--y（暗色）」。 */
const themeName = { light: "浅色", colorful: "彩色", dark: "暗色" };
function groupBykey(pairs) {
  const byKey = new Map();
  for (const [theme, key] of pairs) {
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(themeName[theme]);
  }
  return [...byKey].map(([key, themes]) => (themes.length === THEMES.length ? key : `${key}（${themes.join(" / ")}）`));
}
const count = (label, n) => `${label} ${n} 个`;
/** 一份基线里三个主题各有多少个变量。 */
const countsOf = (side) => THEMES.map((t) => `${themeName[t]} ${Object.keys(side.data[t]).length}`).join(" / ") + " 个变量";
// 去掉 / 新增按变量数（三个主题里同一个变量只算一个），其余按「主题 × 变量」计
const unique = (pairs) => new Set(pairs.map(([, key]) => key)).size;
const lines = [];
lines.push(`设计令牌对照`);
lines.push(`- 旧：${oldSide.label}（${countsOf(oldSide)}）`);
lines.push(`- 新：${newSide.label}（${countsOf(newSide)}）`);
const worst = moved[0];
lines.push(
  `- 颜色变了 ${moved.length} 个（三个主题合计）${worst ? `，最大 ΔE ${worst.d.toFixed(2)}（${themeName[worst.theme]} ${worst.key}）` : ""}；${count("超过上限 " + opt.limit + " 的", over.length)}`,
);
lines.push(`- ${count("透明度变了", alpha.length)}，${count("不是颜色的值变了", value.length)}，${count("去掉的变量", unique(removed))}，${count("新增的变量", unique(added))}`);
lines.push("");
lines.push(`## 颜色（按差得多少从大到小${moved.length > opt.top ? `，只列前 ${opt.top} 行，共 ${moved.length} 行` : ""}）`);
lines.push("");
lines.push("| ΔE | 主题 | 变量 | 旧 | 新 |");
lines.push("|---|---|---|---|---|");
for (const row of moved.slice(0, opt.top)) lines.push(`| ${row.d.toFixed(2)} | ${themeName[row.theme]} | ${row.key} | ${row.oldValue} | ${row.newValue} |`);
if (!moved.length) lines.push("| — | | 没有变化 | | |");
lines.push("");
lines.push("## 超过上限的");
lines.push("");
lines.push(over.length ? [...new Set(over.map((row) => row.key))].map((k) => `- ${k}`).join("\n") : "无");
lines.push("");
lines.push("## 透明度变了");
lines.push("");
lines.push(alpha.length ? alpha.map(([t, k, a, b]) => `- ${themeName[t]} ${k}：${a} → ${b}`).join("\n") : "无");
lines.push("");
lines.push("## 不是颜色的值变了");
lines.push("");
lines.push(value.length ? value.map(([t, k, a, b]) => `- ${themeName[t]} ${k}：${a} → ${b}`).join("\n") : "无");
lines.push("");
lines.push("## 去掉的变量（旧有、新没有）");
lines.push("");
lines.push(removed.length ? groupBykey(removed).join("、") : "无");
lines.push("");
lines.push("## 新增的变量（新有、旧没有）");
lines.push("");
lines.push(added.length ? groupBykey(added).join("、") : "无");

const text = `${lines.join("\n")}\n`;
process.stdout.write(text);
if (opt.report) {
  fs.mkdirSync(path.dirname(opt.report), { recursive: true });
  fs.writeFileSync(opt.report, text, "utf8");
  process.stdout.write(`\n已写入 ${opt.report}\n`);
}
process.exit(over.length || alpha.length ? 1 : 0);
