/**
 * v0.10.1 需求9：没有终结者的本地收口（closeSteerQueueOnLocalDrop）。
 *
 * 停止的两条本地终结路径（引擎进程已死 process_found=false、spawn 期 /
 * 预创建空态的本地 drop）没有 turn_complete(Aborted) 终结者，引导队列的
 * 收口（重发）在这里补上。语义钉子：多键取全集、暂存重发在前队列残留
 * 在后、同文各占一条不按文本去重、清零、引导气泡进缓存恰一次。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { streamStore } from "@/hooks/use-stream-store";
import { invokeCommand } from "@/hooks/use-invoke";
import { steerCoordinator } from "./steer-coordinator";
import { closeSteerQueueOnLocalDrop } from "./steer-resend";

vi.mock("@/lib/dev-log", () => ({ devLog: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: vi.fn(async () => null),
}));

const CTX = { projectPath: "D:/proj-A", agentId: "jishu-self" };

describe("需求9：本地终结收口（无终结者路径的引导重发）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    steerCoordinator.clearAll();
    streamStore.drop("s1");
    streamStore.drop("s1-real");
  });

  it("队列残留 + 暂存重发合并重发；同文两条各占一条；两键都清零", () => {
    // 暂存重发（clear_queue 对账留下的）在前
    steerCoordinator.stage("s1", "引导甲", undefined, CTX, true);
    steerCoordinator.reconcileCleared("s1", ["引导甲"], []);
    // 队列残留（未注入、未对账）在后；乙1/乙2 同文
    steerCoordinator.stage("s1", "引导乙", undefined, CTX, false);
    steerCoordinator.stage("s1-real", "引导乙", undefined, CTX, false);
    steerCoordinator.stage("s1-real", "引导丙", undefined, CTX, false);

    const sent = closeSteerQueueOnLocalDrop(["s1", "s1-real"], { viewedSession: "s1" });

    expect(sent).toBe(true);
    expect(invokeCommand).toHaveBeenCalledWith("send_message", expect.objectContaining({
      sessionId: "s1",
      // 甲（暂存）→ 乙 → 乙 → 丙（队列序）；同文不合并不丢条
      message: "引导甲\n\n引导乙\n\n引导乙\n\n引导丙",
      agentId: "jishu-self",
      projectPath: "D:/proj-A",
    }));
    expect(steerCoordinator.isEmpty("s1")).toBe(true);
    expect(steerCoordinator.isEmpty("s1-real")).toBe(true);
    // 引导气泡进了缓存恰一次（send_message 已送达后端，终结不再提交）
    expect(streamStore.getState("s1")).not.toBeNull();
    streamStore.drop("s1");
  });

  it("没有残留（队列与暂存都空）：不重发、不清空别的会话", () => {
    steerCoordinator.stage("other", "别会的引导", undefined, CTX);

    const sent = closeSteerQueueOnLocalDrop(["s1"]);

    expect(sent).toBe(false);
    expect(invokeCommand).not.toHaveBeenCalledWith("send_message", expect.anything());
    expect(steerCoordinator.textsOf("other")).toEqual(["别会的引导"]);
  });

  it("键里的空值被忽略；重复键只收一次", () => {
    steerCoordinator.stage("s1", "引导A", undefined, CTX);

    const sent = closeSteerQueueOnLocalDrop([null, "s1", undefined, "s1"]);

    expect(sent).toBe(true);
    expect(invokeCommand).toHaveBeenCalledWith("send_message", expect.objectContaining({
      message: "引导A",
    }));
    expect(steerCoordinator.isEmpty("s1")).toBe(true);
  });
});
