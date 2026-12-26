/**
 * 待办面板 · 子代理面纯逻辑（v0.10.3 需求13 批次03）。
 *
 * 覆盖三条：①主会话流认 subagent 调用（谁 / 什么活 / 跑完没 / 失败态，
 * 结束结果 details 的 runId / agent / exitCode / finalOutput 进视图）；
 * ②进行中调用 ↔ 子会话落盘文件的同源匹配（任务文本规整、截断容错、
 * 并列取最新）；③子代理待办派生与主会话同一把尺子（deriveTodoState 搬家
 * 后行为不变——批次01 的切批 / 分组用例在 todo-board.test.ts，这里钉
 * 「子会话消息喂同一函数出同一形状」）。
 */
import { describe, expect, it } from "vitest";
import {
  childRunMatchesTask,
  deriveSubagentCalls,
  deriveTodoState,
  isSubagentDispatch,
  matchChildRun,
  normalizeTaskText,
} from "./todo-subagent";
import type { SubagentChildRun } from "./todo-subagent";

/** 测试共用的块形状（与 derive 函数的入参块同形）。 */
type TestBlock = Parameters<typeof deriveSubagentCalls>[0][number]["blocks"][number];
const msg = (blocks: TestBlock[]) => ({ role: "assistant", blocks });

const makeRun = (runId: string, taskPreview: string, sizeBytes = 100): SubagentChildRun => ({
  run_id: runId,
  index: 0,
  session_file: `C:\\tmp\\${runId}\\run-0\\session.jsonl`,
  size_bytes: sizeBytes,
  modified_ms: 0,
  task_preview: taskPreview,
});

describe("deriveSubagentCalls：主会话流里的 subagent 调用", () => {
  it("在跑的调用：无配对 result，名字取 input.agent，任务原文保留", () => {
    const calls = deriveSubagentCalls([
      msg([{ type: "tool_use", id: "call-1", text: "subagent", input: { agent: "worker", task: "  整理文档  " } }]),
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ callId: "call-1", agentName: "worker", task: "  整理文档  ", running: true, isError: false });
  });

  it("没有 agent 字段的调用落兜底名「子代理」", () => {
    const calls = deriveSubagentCalls([
      msg([{ type: "tool_use", id: "call-2", text: "subagent", input: { task: "x" } }]),
    ]);
    expect(calls[0].agentName).toBe("子代理");
  });

  it("批次05：管理动作（action: list / guide / status / get / update / eject / reset…）不算派单，不进清单；真机实测一轮 12 次调用里 6 次是它", () => {
    const calls = deriveSubagentCalls([
      msg([{ type: "tool_use", id: "m1", text: "subagent", input: { action: "list", capabilities: true } }]),
      msg([{ type: "tool_use", id: "m2", text: "subagent", input: { action: "status", view: "fleet" } }]),
      msg([{ type: "tool_use", id: "m3", text: "subagent", input: { action: "get", agent: "worker" } }]),
      msg([
        { type: "tool_use", id: "d1", text: "subagent", input: { agent: "worker", task: "整理文档", async: false } },
        { type: "tool_result", id: "d1", isError: false, details: { results: [{ agent: "worker", exitCode: 0 }] } },
      ]),
      // action 是空白串 = 没写，仍算派单。
      msg([{ type: "tool_use", id: "d2", text: "subagent", input: { agent: "worker", task: "写总结", action: "  " } }]),
    ]);
    expect(calls.map((c) => c.callId)).toEqual(["d1", "d2"]);
    expect(isSubagentDispatch({ action: "guide" })).toBe(false);
    expect(isSubagentDispatch({ agent: "worker" })).toBe(true);
    expect(isSubagentDispatch(undefined)).toBe(true);
  });

  it("结束的调用：running 翻 false，details.results[0] 的 runId / agent / exitCode / finalOutput 进视图", () => {
    const calls = deriveSubagentCalls([
      msg([{ type: "tool_use", id: "call-3", text: "subagent", input: { agent: "worker", task: "t" } }]),
      msg([
        {
          type: "tool_result",
          id: "call-3",
          isError: false,
          details: {
            runId: "run-abc",
            results: [{ agent: "worker", exitCode: 0, finalOutput: "做完了。\n第二行" }],
          },
        },
      ]),
    ]);
    expect(calls[0].running).toBe(false);
    expect(calls[0].runId).toBe("run-abc");
    expect(calls[0].exitCode).toBe(0);
    expect(calls[0].finalOutputPreview).toContain("做完了。");
    expect(calls[0].finalOutputPreview).not.toContain("\n");
  });

  it("失败的调用：isError 取自 tool_result；顶层 runId 兜底 results[0] 没带时也认", () => {
    const calls = deriveSubagentCalls([
      msg([{ type: "tool_use", id: "call-4", text: "subagent", input: { agent: "worker", task: "t" } }]),
      msg([{ type: "tool_result", id: "call-4", isError: true, details: { runId: "run-err" } }]),
    ]);
    expect(calls[0].isError).toBe(true);
    expect(calls[0].runId).toBe("run-err");
  });

  it("非 subagent 的 tool_use 不进清单；同一调用重复出现只记一次", () => {
    const calls = deriveSubagentCalls([
      msg([
        { type: "tool_use", id: "t1", text: "todo", input: { action: "create" } },
        { type: "tool_use", id: "s1", text: "subagent", input: { agent: "worker", task: "a" } },
        { type: "tool_use", id: "s1", text: "subagent", input: { agent: "worker", task: "a" } },
      ]),
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].callId).toBe("s1");
  });
});

describe("进行中调用 ↔ 子会话文件的同源匹配", () => {
  it("任务文本规整：Task: 前缀、验收尾巴、空白差异都认得", () => {
    expect(childRunMatchesTask("Task: 整理文档", "整理文档")).toBe(true);
    expect(childRunMatchesTask("Task: 整理文档\n\n验收提示……", "整理文档")).toBe(true);
    expect(childRunMatchesTask("Task:  整理   文档 ", "整理 文档")).toBe(true);
    expect(childRunMatchesTask("Task: 别的活", "整理文档")).toBe(false);
    expect(childRunMatchesTask("", "整理文档")).toBe(false);
  });

  it("任务被截断（preview 是任务的前缀）也认——反向包含兜住", () => {
    const longTask = "这是一段很长很长的任务描述".repeat(30);
    const truncated = `Task: ${longTask.slice(0, 180)}`;
    expect(childRunMatchesTask(truncated, longTask)).toBe(true);
  });

  it("完成的调用按 runId 精确对上，不做文本匹配", () => {
    const call = deriveSubagentCalls([
      msg([{ type: "tool_use", id: "c", text: "subagent", input: { agent: "w", task: "甲" } }]),
      msg([{ type: "tool_result", id: "c", isError: false, details: { runId: "run-x", results: [{ agent: "w", exitCode: 0 }] } }]),
    ])[0];
    const runs = [makeRun("run-x", "Task: 完全不同的任务")];
    expect(matchChildRun(call, runs).run?.run_id).toBe("run-x");
    expect(matchChildRun(call, []).run).toBeNull();
  });

  it("异步派单（已配对）回执的 runId 对不上子会话号：落任务文本对上（2026-12-27 集中测试 P-5 第二处）", () => {
    // pi-subagents 0.72.0：异步回执 details.runId 是「异步运行」的号，子会话目录里的 run 号由
    // runner 自己生成，两者不同源——精确对号永远落空；已配对的调用 running=false，旧口径的
    // 文本匹配又只认在跑的，结果派完即回的异步派单无论如何对不上号（面板无行）。
    const call = deriveSubagentCalls([
      msg([{ type: "tool_use", id: "c", text: "subagent", input: { agent: "worker-todo", task: "创建两条待办并逐条完成" } }]),
      msg([{ type: "tool_result", id: "c", isError: false, details: { runId: "async-run-aaa", results: [] } }]),
    ])[0];
    expect(call.running).toBe(false);
    const runs = [makeRun("child-run-bbb", "Task: 创建两条待办并逐条完成")];
    expect(matchChildRun(call, runs).run?.run_id).toBe("child-run-bbb");
  });

  it("在跑的调用按任务文本对上；并列取最新并标 ambiguous", () => {
    const call = deriveSubagentCalls([
      msg([{ type: "tool_use", id: "c", text: "subagent", input: { agent: "w", task: "同样的活" } }]),
    ])[0];
    const runs = [makeRun("run-new", "Task: 同样的活"), makeRun("run-old", "Task: 同样的活")];
    const hit = matchChildRun(call, runs);
    const run = hit.run;
    expect(run?.run_id).toBe("run-new");
    expect(hit.ambiguous).toBe(true);
    const only = matchChildRun(call, [makeRun("run-one", "Task: 同样的活")]);
    expect(only.run?.run_id).toBe("run-one");
    expect(only.ambiguous).toBe(false);
  });

  it("对不上返回 null（调用方如实显示，不猜）", () => {
    const call = deriveSubagentCalls([
      msg([{ type: "tool_use", id: "c", text: "subagent", input: { agent: "w", task: "找不到的活" } }]),
    ])[0];
    expect(matchChildRun(call, [makeRun("r", "Task: 无关")]).run).toBeNull();
    expect(matchChildRun(call, []).run).toBeNull();
  });

  it("normalizeTaskText 折空白去首尾", () => {
    expect(normalizeTaskText("  a \n b\tc  ")).toBe("a b c");
  });
});

describe("子代理待办派生：主会话同一把尺子（deriveTodoState）", () => {
  const todoResult = (id: string, tasks: Array<{ id: number; subject: string; status: string }>) => ({
    type: "tool_result",
    id,
    details: { action: "create", tasks: tasks.map((t) => ({ ...t, activeForm: undefined })) },
  });

  it("子会话消息喂 deriveTodoState：成批、切批、分组成形与主会话一致", () => {
    const state = deriveTodoState([
      { role: "assistant", blocks: [todoResult("a", [{ id: 1, subject: "A", status: "pending" }])] },
      { role: "assistant", blocks: [todoResult("b", [{ id: 1, subject: "A", status: "completed" }, { id: 2, subject: "B", status: "pending" }])] },
    ]);
    expect(state).not.toBeNull();
    // A 完成后新建 B 即切批（确认60）：A 封成历史批，B 是当前批。
    expect(state!.batches).toHaveLength(2);
    expect(state!.batches[0].map((t) => t.subject)).toEqual(["A"]);
    expect(state!.batches[1].map((t) => t.subject)).toEqual(["B"]);
  });

  it("子会话里子代理也派了孙代理：running 计数照常出（同一把尺子的旁支）", () => {
    const state = deriveTodoState([
      msg([
        { type: "tool_use", id: "g", text: "subagent", details: {} },
        todoResult("a", [{ id: 1, subject: "A", status: "in_progress" }]),
      ]),
    ]);
    expect(state!.subagentsRunning).toBe(1);
  });
});
