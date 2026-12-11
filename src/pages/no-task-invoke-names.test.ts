/**
 * 架构守卫（no-task-invoke-names）：已随任务实现移除的后端命令，命令名族不得再出现在前端源码里。
 *
 * v0.10.0 清除现有任务实现：编排器（orchestrator_*）、任务发起 / 实例库（task_launch_*）、
 * 任务产物、任务「不询问」开关、任务方案（task_plan_*）等命令随 Rust 侧一并删除。
 * 前端若残留任何一处调用，运行时就是「command not found」——tsc 管不到命令名
 * （IPC 参数是字符串），所以写成守卫：命令名族在 src/ 的任何源码里出现即红。
 *
 * 写法与 pages/cross-boundary-contract.test.ts 同款：读源码做断言，违规即测试红。
 * 前端不直接 invoke（统一经 invokeCommand 封装层），这里两种写法都查。
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const srcRoot = join(__dirname, "..");

/** 已删除的后端命令名族。 */
const REMOVED_COMMAND_FAMILIES = [
  "orchestrator_",
  "task_launch_",
  "task_artifacts_list",
  "task_get_no_ask",
  "task_set_no_ask",
  "task_plan_",
];

/**
 * 调用点形态：`invoke("x")` / `invokeCommand("x")` / `invokeCommand<Row>("x")`。
 * 泛型实参位于函数名与左括号之间，中间不能出现引号或分号（所以不会越过第一个
 * 字符串字面量去匹配后面的内容——现行命令不会因为参数里带了同名字符串而误报）。
 */
const INVOKE_PATTERN = new RegExp(
  "\\binvoke(?:Command)?\\b[^;\"'`]*?\\(\\s*[\"'](?:"
    + REMOVED_COMMAND_FAMILIES.join("|")
    + ")",
);

/** src 下的 TypeScript 源码（含测试——测试里替身这些命令名同样算残留）。 */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...sourceFiles(full));
      continue;
    }
    if (!/\.tsx?$/.test(entry) || /\.d\.ts$/.test(entry)) continue;
    out.push(full);
  }
  return out;
}

describe("已移除的任务命令不得再被调用", () => {
  it("src/ 全部源码里没有对已删除命令名族的 invoke", () => {
    const offenders: string[] = [];
    let scanned = 0;
    for (const file of sourceFiles(srcRoot)) {
      scanned += 1;
      const lines = readFileSync(file, "utf-8").split("\n");
      lines.forEach((line, index) => {
        if (INVOKE_PATTERN.test(line)) {
          offenders.push(`${relative(srcRoot, file).split(sep).join("/")}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    // 守卫自身不能是空转。
    expect(scanned).toBeGreaterThan(300);
    expect(offenders).toEqual([]);
  });

  it("守卫自检：每个命令名族、各调用写法（含泛型实参）都会被识别", () => {
    for (const family of REMOVED_COMMAND_FAMILIES) {
      expect(INVOKE_PATTERN.test(`invokeCommand("${family}list", {})`), family).toBe(true);
      expect(INVOKE_PATTERN.test(`await invokeCommand<Row>('${family}get', { id })`), family).toBe(true);
      expect(INVOKE_PATTERN.test(`invokeCommand<Array<{ id: string }>>("${family}all", { x: 1 })`), family).toBe(true);
      expect(INVOKE_PATTERN.test(`invoke("${family}run")`), family).toBe(true);
    }
    // 现行命令与仅字面量提及（非调用）不误报。
    for (const line of [
      'invokeCommand("list_sessions", { agentId })',
      'invokeCommand<string[]>("session_tool_list", { sessionId })',
      'invokeCommand<Row>("list_sessions", { note: "orchestrator_x 已删除" })',
      'const REMOVED = ["orchestrator_", "task_launch_"];',
      'invoke("desktop_notify_send", { title })',
    ]) {
      expect(INVOKE_PATTERN.test(line), line).toBe(false);
    }
  });
});
