/**
 * 架构守卫：会话内核零任务语义（DEVELOP_READ §8.4；§12.2「纪律先问能不能写成
 * 守卫测试」）。
 *
 * 会话内核（src/features/session-kernel/** 的非测试源码）不得含任何任务实现的
 * 痕迹——标识符、后端命令名、信号名、事件类型、模块路径都算。v0.10.0 清除现有任务
 * 实现之前，内核事件管线直接持有任务实例查询、任务态 ref 注入与任务失败信号发射，
 * 这条纪律「现状：不成立、无守卫」；清零之后由本测试守住不再回流。
 *
 * 任务流程类能力将来若以插件形态回来（§10.1 任务指挥台），只能经插件的挂载点与
 * 受控上下文进入，内核里仍然不该出现下面这些标记。
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const kernelRoot = join(__dirname, "..");
const srcRoot = join(kernelRoot, "..", "..");

/**
 * 禁用标记（区分大小写的子串匹配）。
 *
 * 刻意**不**匹配的（白名单，勿误伤）：
 * - `task-board` / `todo-board`（连字符）：rpiv-todo 待办看板插件
 *   （session.todo-board，plugins/builtin/todo-board.tsx）的命名，与任务模式无关；
 * - `TaskDetails` / `TodoTask` 一类：rpiv-todo 工具结果的数据形状名；
 * - 中文「任务」：待办、装备推荐等文案里的普通用词。
 * 这些与任务实现的标识符（驼峰 / 下划线 / 连字符前缀 jishu-）在拼写上可区分，
 * 所以只列禁用项、不做泛化的 task 匹配。
 */
const FORBIDDEN_TOKENS = [
  "taskLaunch",
  "task_launch",
  "orchestrator",
  "TaskPanel",
  "TaskNodeSession",
  "nodeSession",
  "TASK_MODE",
  "task_step",
  "taskStep",
  "task-run-failed",
  "features/task-instance",
  "features/task-workspace",
  "jishu-conductor",
];

/** 一段源码里命中的禁用标记（去重、按列出顺序）。 */
export function findTaskTokens(text: string): string[] {
  return FORBIDDEN_TOKENS.filter((token) => text.includes(token));
}

/** 内核下的非测试源码（类型声明、测试替身与夹具不算）。 */
function kernelSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "__stubs__" || entry === "__mocks__" || entry === "__fixtures__") continue;
      out.push(...kernelSourceFiles(full));
      continue;
    }
    if (!/\.tsx?$/.test(entry) || /\.test\.tsx?$/.test(entry) || /\.d\.ts$/.test(entry)) continue;
    out.push(full);
  }
  return out;
}

describe("会话内核零任务语义（§8.4）", () => {
  it("内核非测试源码里不含任务实现的标识符 / 命令名 / 模块路径", () => {
    const offenders: string[] = [];
    let scanned = 0;
    for (const file of kernelSourceFiles(kernelRoot)) {
      scanned += 1;
      const hits = findTaskTokens(readFileSync(file, "utf-8"));
      for (const token of hits) {
        offenders.push(`${relative(srcRoot, file).split(sep).join("/")}: ${token}`);
      }
    }
    // 守卫自身不能是空转：内核源码确实被扫到了。
    expect(scanned).toBeGreaterThan(50);
    expect(offenders).toEqual([]);
  });

  it("守卫自检：每个禁用标记都会被识别；白名单命名不会误报", () => {
    for (const token of FORBIDDEN_TOKENS) {
      expect(findTaskTokens(`// ${token}\nconst x = 1;`), token).toEqual([token]);
    }
    // 待办看板（rpiv-todo）的命名与任务实现无关——不得被这条守卫误伤。
    const todoBoard = [
      'id: "session.todo-board"',
      "const todoBoardPlugin: SessionPluginDescriptor = {",
      "interface TodoTask { status: \"pending\" | \"completed\" }",
      "t(\"sessionPlugins.todoBoard.title\")",
      "// 待办看板：todo 工具全量任务快照",
    ].join("\n");
    expect(findTaskTokens(todoBoard)).toEqual([]);
    expect(findTaskTokens("")).toEqual([]);
  });
});
