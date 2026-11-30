/**
 * 任务产物的计算（v0.10.0 公司实测反馈轮第 13 条）：规则复用会话页产物中心那一份；按「批次 → 步骤」归组。
 */
import { describe, expect, it } from "vitest";
import { makeBatch, makeDetail, makeStep } from "./__fixtures__/test-data";
import { displayPath, filesOfStep, groupArtifacts } from "./task-artifacts";
import type { StepToolCall, StepToolCalls } from "./types";

const ROOT = "D:\\work\\jishu-hub";

function callsOf(stepId: string, calls: StepToolCall[], error: string | null = null): StepToolCalls {
  return {
    step_id: stepId,
    agent_id: "jishu-self",
    project_path: ROOT,
    session_id: `sess-${stepId}`,
    error,
    calls,
  };
}

describe("一步的产物：规则复用会话页产物中心", () => {
  it("写文件才算（相对路径按项目根补全、反斜杠归一）；读 / 搜索不算；同一个文件写两次只列一个", () => {
    const files = filesOfStep(
      makeStep(),
      callsOf("task-1-s1", [
        { name: "write", input: { path: "notes/a.md", content: "# 标题" } },
        { name: "write", input: { path: "D:\\work\\jishu-hub\\notes\\A.md", content: "又写一次" } },
        { name: "read", input: { path: "src/main.ts" } },
        { name: "grep", input: { pattern: "todo", path: "src" } },
        { name: "edit", input: { file_path: "src\\login.tsx", old_string: "a", new_string: "b" } },
        { name: "bash", input: { command: "npm test" } },
      ]),
    );
    expect(files.map((f) => f.file)).toEqual(["D:/work/jishu-hub/notes/a.md", "D:/work/jishu-hub/src/login.tsx"]);
    expect(files[0].rel).toBe("notes/a.md");
    expect(files[0].name).toBe("a.md");
    expect(files[0].kind).toBe("markdown");
    expect(files[1].kind).toBe("text");
    expect(files[0].stepId).toBe("task-1-s1");
  });

  it("智能体用 mv 挪过的文件显示最终位置（绝对 / 相对路径写的 mv 都追得到）", () => {
    const absolute = filesOfStep(
      makeStep(),
      callsOf("task-1-s1", [
        { name: "write", input: { path: "docs/old.md", content: "x" } },
        { name: "bash", input: { command: "mv D:/work/jishu-hub/docs/old.md D:/work/jishu-hub/docs/new.md" } },
      ]),
    );
    expect(absolute).toHaveLength(1);
    expect(absolute[0].file.toLowerCase()).toBe("d:/work/jishu-hub/docs/new.md");
    expect(absolute[0].rel).toBe("docs/new.md");

    // 相对路径的 mv：台账里的位置先按项目根补全，不然追不到，还会被「同名最后写入」改写回相对路径。
    const relative = filesOfStep(
      makeStep(),
      callsOf("task-1-s1", [
        { name: "write", input: { path: "docs/old.md", content: "x" } },
        { name: "bash", input: { command: "mv docs/old.md docs/new.md" } },
      ]),
    );
    expect(relative.map((f) => f.rel)).toEqual(["docs/new.md"]);
    // 没有移动：相对路径写的文件按项目根补全成绝对路径（不会被兜底改写回相对的）。
    const plain = filesOfStep(makeStep(), callsOf("task-1-s1", [{ name: "write", input: { path: "docs/a.md", content: "x" } }]));
    expect(plain.map((f) => f.file)).toEqual(["D:/work/jishu-hub/docs/a.md"]);
  });

  it("会话读不到 → 没有；不在项目根下的文件写全路径", () => {
    expect(filesOfStep(makeStep(), callsOf("task-1-s1", [], "会话文件不在了"))).toEqual([]);
    expect(displayPath("E:/elsewhere/x.txt", ROOT)).toBe("E:/elsewhere/x.txt");
    expect(displayPath("D:\\work\\jishu-hub\\README.md", ROOT)).toBe("README.md");
  });
});

describe("按批次 → 步骤归组", () => {
  it("批次升序带要求；批次内按步骤序号；没会话 / 没产物的步骤不出；读不到会话的留着带原因；不属于这个任务的步骤号丢掉", () => {
    const detail = makeDetail({
      steps: [
        makeStep({ id: "task-1-s1", position: 1, batch_no: 1, title: "写组件", session_id: "sess-1" }),
        makeStep({ id: "task-1-s2", position: 2, batch_no: 1, title: "还没开跑", session_id: null }),
        makeStep({ id: "task-1-s3", position: 3, batch_no: 2, title: "只读不写", session_id: "sess-3" }),
        makeStep({ id: "task-1-s4", position: 4, batch_no: 2, title: "会话丢了", session_id: "sess-4" }),
        makeStep({ id: "task-1-s5", position: 5, batch_no: 2, title: "写文档", session_id: "sess-5" }),
      ],
      batches: [
        makeBatch(),
        makeBatch({ no: 2, instruction: "补一份 README", status: "active" }),
      ],
    });
    const groups = groupArtifacts(detail, [
      callsOf("task-1-s5", [{ name: "write", input: { path: "README.md", content: "# hi" } }]),
      callsOf("task-1-s4", [], "会话文件不在了"),
      callsOf("task-1-s3", [{ name: "read", input: { path: "a.ts" } }]),
      callsOf("task-1-s1", [{ name: "write", input: { path: "src/Captcha.tsx", content: "x" } }]),
      callsOf("ghost-step", [{ name: "write", input: { path: "x.txt", content: "x" } }]),
    ]);
    expect(groups.map((g) => [g.no, g.instruction])).toEqual([
      [1, null],
      [2, "补一份 README"],
    ]);
    expect(groups[0].steps.map((s) => s.step.id)).toEqual(["task-1-s1"]);
    expect(groups[0].steps[0].files.map((f) => f.rel)).toEqual(["src/Captcha.tsx"]);
    expect(groups[1].steps.map((s) => s.step.id)).toEqual(["task-1-s4", "task-1-s5"]);
    expect(groups[1].steps[0].unreadable).toBe("会话文件不在了");
    expect(groups[1].steps[1].unreadable).toBeNull();
    expect(groups.flatMap((g) => g.steps.flatMap((s) => s.files.map((f) => f.rel)))).not.toContain("x.txt");
  });
});
