/**
 * 智能体 id 字面量分支检查：代码里不得拿智能体 id 的字面量做判断，差异只能走适配器和能力位。
 * 防什么：内置智能体之外每接一个新智能体（manifest 声明的、用户自装的），按 id 硬分支的代码就多一处
 * 要人记着改的地方——能力位（config_surface / transport / thinking_levels 这些声明）本来就是为了
 * 让「支持什么」跟着适配器走。分支漏改是静默的，这里让它变红。
 *
 * 怎么判：
 * 1. id 清单从注册表一侧现读，不写死一份：`src-tauri/src/agent/plugin.rs` 的
 *    `builtin_agent_description` 的 match 臂（内置 id 的单点对照表）+ 四个内置智能体声明处的
 *    `id: "…"` 字面量（claude_code.rs、adapters/codex.rs、adapters/opencode.rs、jishu_self/mod.rs）。
 * 2. 对每个 id，在代码（注释不算）里找分支形态：`== "id"` / `"id" ==`（含 === !==）、
 *    Rust 的 match 臂 `"id" =>`、TS 的 `case "id":`、方法调用 `.equals("id")` / `.includes("id")`。
 *    数据形态（`agentId: "id"` 传参、清单里的对象字面量）不是分支，不查。
 *
 * 哪些不查：适配器与智能体本体（agent/adapters/**、agent/claude_code.rs、agent/jishu_self/**）、
 * 注册表装配（agent/plugin.rs、agent/mod.rs——match 臂是它们职责的一部分）、测试文件与 cfg(test) 区。
 * 扫 `src-tauri/src` 与 `src` 两棵树。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { isFrontTestFile, isRustTestFile, lineSig, rustTestRegions, stripComments, walkFiles } from "../lib.mjs";

/** 注册表装配与 id 对照表：match 臂长在这里，是 id 的「户口」而非分支。 */
const RUST_EXEMPT = [
  "src-tauri/src/agent/plugin.rs",
  "src-tauri/src/agent/mod.rs",
];
/** 适配器与智能体本体：id 在这里声明，目录整棵不查。 */
const RUST_EXEMPT_PREFIXES = [
  "src-tauri/src/agent/adapters/",
  "src-tauri/src/agent/jishu_self/",
];
const RUST_EXEMPT_FILES = [...RUST_EXEMPT, "src-tauri/src/agent/claude_code.rs"];
/** 内置智能体的声明文件：`id: "…"` 从这里认。 */
const AGENT_DECL_FILES = [
  "src-tauri/src/agent/claude_code.rs",
  "src-tauri/src/agent/adapters/codex.rs",
  "src-tauri/src/agent/adapters/opencode.rs",
  "src-tauri/src/agent/jishu_self/mod.rs",
];

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** id 清单：注册表的描述表 match 臂 + 各适配器的 id 声明，两处并集；一处都读不到就报错（注册表改了名要跟着改这里）。 */
function collectAgentIds(root) {
  const ids = new Set();
  const pluginRel = "src-tauri/src/agent/plugin.rs";
  const pluginText = readFileSync(path.join(root, pluginRel), "utf8");
  const fnAt = pluginText.indexOf("fn builtin_agent_description");
  if (fnAt !== -1) {
    const region = pluginText.slice(fnAt, pluginText.indexOf("\n}", fnAt) + 2 || pluginText.length);
    for (const m of region.matchAll(/"([\w-]+)"\s*=>/g)) ids.add(m[1]);
  }
  for (const rel of AGENT_DECL_FILES) {
    const text = readFileSync(path.join(root, rel), "utf8");
    for (const m of text.matchAll(/\bid:\s*"([\w-]+)"/g)) ids.add(m[1]);
  }
  ids.delete("_");
  if (ids.size === 0) throw new Error(`从注册表读不到任何智能体 id（${pluginRel} 的 builtin_agent_description 或各适配器的 id 声明）`);
  return [...ids];
}

/** 一行代码里命中哪几种分支形态，返回命中的形态名（用于提示）。 */
function branchShape(lineText, id) {
  const q = escapeRe(id);
  const shapes = [
    [/[=!]=\s*"/, "比较"], // == "id" / === "id" / != / !==（右边是不是这个 id 由外层确认）
    [new RegExp(`"[^"]*"\\s*[=!]=`), "比较"],
    [new RegExp(`"${q}"\\s*=>`), "match 臂"],
    [new RegExp(`case\\s+"${q}"\\s*:`), "switch 分支"],
    [new RegExp(`\\.(?:equals|includes)\\("${q}"\\)`), "方法判断"],
  ];
  return shapes.filter(([re]) => re.test(lineText)).map(([, name]) => name);
}

export function run(root) {
  const findings = [];
  const ids = collectAgentIds(root);
  const idRe = new RegExp(
    `(?:[=!]=\\s*|case\\s*)["'](${ids.map(escapeRe).join("|")})["']` +
      `|["'](?:${ids.map(escapeRe).join("|")})["']\\s*[=!]=` +
      `|\\.(?:equals|includes)\\(["'](?:${ids.map(escapeRe).join("|")})["']\\)` +
      `|["'](?:${ids.map(escapeRe).join("|")})["']\\s*=>`,
    "g",
  );

  const scanRust = (rel) => {
    const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
    const testRegions = rustTestRegions(lines);
    const code = stripComments(lines, true);
    code.forEach((text, i) => {
      const line = i + 1;
      if (testRegions.some(([s, e]) => line >= s && line <= e)) return;
      idRe.lastIndex = 0;
      const m = idRe.exec(text);
      if (!m) return;
      // 行里确实含某个 id 字面量才算数（形态正则可能被别的写法带过，落点看 id 本身）
      const hit = ids.filter((id) => new RegExp(`["']${escapeRe(id)}["']`).test(text) && branchShape(text, id).length);
      if (!hit.length) return;
      findings.push({
        file: rel,
        line,
        message: `智能体 id「${hit.join("、")}」的字面量${branchShape(text, hit[0]).join("、")}——差异应走适配器与能力位，不按身份硬分支`,
        sig: lineSig(rel, lines[i]),
      });
    });
  };

  const scanFront = (rel) => {
    const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
    const code = stripComments(lines, false);
    code.forEach((text, i) => {
      idRe.lastIndex = 0;
      const m = idRe.exec(text);
      if (!m) return;
      const hit = ids.filter((id) => new RegExp(`["']${escapeRe(id)}["']`).test(text) && branchShape(text, id).length);
      if (!hit.length) return;
      findings.push({
        file: rel,
        line: i + 1,
        message: `智能体 id「${hit.join("、")}」的字面量${branchShape(text, hit[0]).join("、")}——差异应走适配器与能力位，不按身份硬分支`,
        sig: lineSig(rel, lines[i]),
      });
    });
  };

  for (const rel of walkFiles(root, "src-tauri/src", [".rs"])) {
    if (RUST_EXEMPT_FILES.includes(rel) || RUST_EXEMPT_PREFIXES.some((p) => rel.startsWith(p)) || isRustTestFile(rel)) continue;
    scanRust(rel);
  }
  for (const rel of walkFiles(root, "src", [".ts", ".tsx"])) {
    if (isFrontTestFile(rel)) continue;
    scanFront(rel);
  }
  return findings;
}
