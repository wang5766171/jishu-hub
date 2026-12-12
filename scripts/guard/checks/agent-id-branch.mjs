/**
 * agentId / agent_id 相等判定检查：不按智能体身份做相等判定，只要拿身份标识和字符串字面量比相等就报。
 *
 * 防什么：与 agent-id-literal（C-09）认「内置 id 清单」不同，这条不认 id 是谁——新接的智能体
 * （manifest 声明的、用户自装的）不会进任何清单，按清单认的检查拦不住它们；凡是按身份相等分支的写法，
 * 都是在绕开「差异只能经适配器与能力位表达」这条唯一通道开口子，分支漏改是静默的，这里让它变红。
 *
 * 怎么判：
 * - 前端 `src` 非测试 .ts/.tsx：代码行（注释不算）出现 `(agentId|activeId) ===/!== "某个具体的 id"`；
 * - 后端 `src-tauri/src` 非测试 .rs（跳过 cfg(test) 区）：代码行出现 `agent_id ==/!= "某个具体的 id"`。
 * - 和空串比（`agentId !== ""`）是判「有没有值」，不是按身份分支，不报；
 * - `typeof agentId === "string"` 这类类型判断不报。
 *
 * 哪些不查：测试文件与 Rust 的 cfg(test) 区（守卫用例合法列举坏写法）；数据形态
 * （`agentId: "…"` 传参、对象字面量）不是相等判定，不查；`includes` / `startsWith` 这类非相等判定
 * 不在本条口径内。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { isFrontTestFile, isRustTestFile, lineSig, rustTestRegions, stripComments, walkFiles } from "../lib.mjs";

const FRONT_RE = /(agentId|activeId)\s*(?:===|!==)\s*(?!"")[^"]/g;
const RUST_RE = /agent_id\s*(?:==|!=)\s*(?!"")[^"]/g;
/** 命中处前面紧挨着 `typeof …` 的是类型判断，不是按身份分支。 */
function isTypeGuard(text, index) {
  return /(?:typeof|instanceof)\s+[\w$.\s]*$/.test(text.slice(0, index));
}

export function run(root) {
  const findings = [];

  for (const rel of walkFiles(root, "src", [".ts", ".tsx"])) {
    if (isFrontTestFile(rel)) continue;
    const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
    stripComments(lines, false).forEach((text, i) => {
      FRONT_RE.lastIndex = 0;
      let hit = FRONT_RE.exec(text);
      while (hit && isTypeGuard(text, hit.index)) hit = FRONT_RE.exec(text);
      if (!hit) return;
      findings.push({ file: rel, line: i + 1, message: "前端共享层 agentId/activeId 相等判定", sig: lineSig(rel, lines[i]) });
    });
  }

  for (const rel of walkFiles(root, "src-tauri/src", [".rs"])) {
    if (isRustTestFile(rel)) continue;
    const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
    const testRegions = rustTestRegions(lines);
    stripComments(lines, true).forEach((text, i) => {
      const line = i + 1;
      if (testRegions.some(([s, e]) => line >= s && line <= e)) return;
      RUST_RE.lastIndex = 0;
      let hit = RUST_RE.exec(text);
      while (hit && isTypeGuard(text, hit.index)) hit = RUST_RE.exec(text);
      if (!hit) return;
      findings.push({ file: rel, line, message: "后端共享层 agent_id 相等判定", sig: lineSig(rel, lines[i]) });
    });
  }
  return findings;
}
