/**
 * v0.10.0 流式消息消失修复（原「需求4」）：重挂载对账按「对话的身份」判（tests/06-测试清单 CU-G4 / CU-G5）。
 *
 * 公司实测反馈「流式输出阶段用户消息消失」的入口之一：回合输出中切到管理页或任务指挥台
 * 再切回来，用户刚发的消息气泡没了。原因是对账只问了一个键——进程被回收后重拉，进程表
 * 里只剩真实会话号，对临时键问「回合还在跑吗」得到否，整条流被删，输入框发送时记的
 * 用户消息草稿随之消失。
 */
import { describe, expect, it, vi } from "vitest";
import { reconcileStreamingSessions } from "./stream-reconcile";

describe("v0.10.0 流式消息消失修复（原「需求4」）：重挂载对账按对话的全部身份键判", () => {
  // 一个本次运行新建的对话：流挂在真实会话号下，别名里有它的临时键。
  const identityKeysOf = (id: string) => (id === "pending-1" || id === "real-1" ? ["real-1", "pending-1"] : [id]);

  it("CU-G4：临时键答「不在」、真实会话号答「还在跑」→ 这个对话还有回合在跑，不删流", async () => {
    const asked: string[] = [];
    const onIdle = vi.fn();
    await reconcileStreamingSessions({
      streamingIds: ["real-1", "pending-1"],
      identityKeysOf,
      turnActive: async (id) => {
        asked.push(id);
        return id === "real-1";
      },
      onIdle,
    });
    expect(onIdle).not.toHaveBeenCalled();
    // 两个身份键都问了（临时键一个答案不算数）
    expect([...asked].sort()).toEqual(["pending-1", "real-1"]);
  });

  it("CU-G5：全部身份键都答「不在」→ 确实结束了，删流（按流所在的那个键）", async () => {
    const onIdle = vi.fn();
    await reconcileStreamingSessions({
      streamingIds: ["real-1", "pending-1"],
      identityKeysOf,
      turnActive: async () => false,
      onIdle,
    });
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(onIdle).toHaveBeenCalledWith("real-1");
  });

  it("查不到答案（后端未就绪）按「还在跑」处理，不删流", async () => {
    const onIdle = vi.fn();
    await reconcileStreamingSessions({
      streamingIds: ["real-1"],
      identityKeysOf,
      turnActive: async () => {
        throw new Error("backend not ready");
      },
      onIdle,
    });
    expect(onIdle).not.toHaveBeenCalled();
  });

  it("同一个对话的键与别名混在 streamingIds 里，只按一个对话处理", async () => {
    const onIdle = vi.fn();
    const asks = vi.fn(async () => false);
    await reconcileStreamingSessions({
      streamingIds: ["real-1", "pending-1", "real-1"],
      identityKeysOf,
      turnActive: asks,
      onIdle,
    });
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(asks).toHaveBeenCalledTimes(2);
  });
});
