// v0.9.8 需求19-D：abort_chat 返回 process_found——引擎已死时停止立即本地收口
// （不等永不到来的 turn_complete(Aborted) 回执），修复「僵尸处理中 + 停止无效」。
import i18n from "@/i18n";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { streamStore } from "@/hooks/use-stream-store";
import { steerCoordinator } from "@/features/session-kernel/kernel/steer-coordinator";
import { ChatInput } from "./chat-input";

const invokeCommand = vi.hoisted(() => vi.fn());
const devLogSpy = vi.hoisted(() => vi.fn());

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand,
}));
vi.mock("@/lib/dev-log", () => ({
  devLog: devLogSpy,
}));
vi.mock("@/hooks/use-stream-store", async (importOriginal) => {
  // 真单例（测 drop 副作用）——仅此 mock 占位以保持模块图稳定。
  return await importOriginal<typeof import("@/hooks/use-stream-store")>();
});
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

beforeEach(() => {
  invokeCommand.mockReset();
  invokeCommand.mockImplementation((cmd: string) => {
    if (cmd === "abort_chat") return Promise.resolve({ process_found: !DEAD });
    if (cmd === "session_tool_list") return Promise.resolve([]);
    if (cmd === "equip_config_get")
      return Promise.resolve({ enabled: true, session_card: true, session_limit: 1, input_bar: true, market_zone: true, third_party: true });
    if (cmd === "equipment_tags_list") return Promise.resolve([]);
    if (cmd === "task_profile_latest") return Promise.resolve(null);
    if (cmd === "plugin_list") return Promise.resolve({ plugins: [] });
    if (cmd === "skillhub_installed") return Promise.resolve({});
    if (cmd === "pi_package_installed_sources") return Promise.resolve([]);
    if (cmd === "get_scene_suggest_dismissed") return Promise.resolve(false);
    if (cmd === "workspace_scene") return Promise.resolve(null);
    return Promise.resolve({});
  });
});

let DEAD = false;

function mount(onAbort: () => Promise<void> | void) {
  return render(
    <ChatInput
      sessionId="dead-proc-session"
      projectPath="D:\\p"
      agentId="jishu-self"
      slashCommands={[]}
      onAbort={onAbort}
    />,
  );
}

async function clickStop() {
  const stopBtn = await waitFor(() => {
    const b = [...document.querySelectorAll("button")].find(
      (x) => (x.title || "") === "停止" && !(x as HTMLButtonElement).disabled,
    );
    if (!b) throw new Error("stop button not present");
    return b as HTMLButtonElement;
  });
    fireEvent.click(stopBtn);
}

describe("ChatInput 停止（需求19-D：死进程本地收口）", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh");
    DEAD = false;
    steerCoordinator.clearAll();
    streamStore.drop("dead-proc-session");
  });

  it("U-DA1: process_found=false（引擎已死）——onAbort 提交后直接 drop 流收口", async () => {
    DEAD = true;
    const onAbort = vi.fn().mockResolvedValue(undefined);
    mount(onAbort);
    // 制造流式态：流挂在会话键（等交互/回合运行中的现场等价）。
    streamStore.start("dead-proc-session", "等回答的挂起消息");
    await clickStop();
    await waitFor(() => {
      expect(onAbort).toHaveBeenCalled();
    });
    await waitFor(() => {
      // 停止救回：流被 drop（「处理中」状态源消失）。
      expect(streamStore.getState("dead-proc-session")).toBeNull();
    });
  });

  it("U-DA2: process_found=true（进程活着）——不抢先 drop（等 turn_complete 收口的既有语义不变）", async () => {
    const onAbort = vi.fn().mockResolvedValue(undefined);
    mount(onAbort);
    streamStore.start("dead-proc-session", "运行中消息");
    await clickStop();
    await waitFor(() => {
      expect(onAbort).toHaveBeenCalled();
    });
    // 回执将至：流保留（收口归属 turn_complete 处理）。
    expect(streamStore.getState("dead-proc-session")).not.toBeNull();
    streamStore.drop("dead-proc-session");
  });

  // v0.10.1 需求9：引擎已死的本地 drop 没有终结者收口（turn_complete 永
  // 不到来）——引导队列残留（含暂存重发）在此合并重发，不重发就永挂占位、
  // 重载即消失（改前复现 p4：停止后三个占位挂 20 秒）。
  it("U-DA3: process_found=false 本地 drop 后，引导队列残留被收口（合并重发、队列清零）", async () => {
    DEAD = true;
    const CTX = { projectPath: "D:\\p", agentId: "jishu-self" };
    steerCoordinator.stage("dead-proc-session", "引导甲", undefined, CTX, true);
    steerCoordinator.stage("dead-proc-session", "引导乙", undefined, CTX, false);
    const onAbort = vi.fn().mockResolvedValue(undefined);
    mount(onAbort);
    streamStore.start("dead-proc-session", "运行中消息");
    await clickStop();
    await waitFor(() => {
      // 引导甲+乙合并成一条真实消息重发（send_message 重新拉起引擎处理）
      expect(invokeCommand).toHaveBeenCalledWith("send_message", expect.objectContaining({
        sessionId: "dead-proc-session",
        message: "引导甲\n\n引导乙",
        agentId: "jishu-self",
        projectPath: "D:\\p",
      }));
    });
    // 占位（队列投影）清零：每一条都有去处
    expect(steerCoordinator.isEmpty("dead-proc-session")).toBe(true);
    streamStore.drop("dead-proc-session");
  });

  it("U-DA4: process_found=true（进程活着）——引导队列不动（收口归属 turn_complete）", async () => {
    const CTX = { projectPath: "D:\\p", agentId: "jishu-self" };
    steerCoordinator.stage("dead-proc-session", "引导甲", undefined, CTX, true);
    const onAbort = vi.fn().mockResolvedValue(undefined);
    mount(onAbort);
    streamStore.start("dead-proc-session", "运行中消息");
    await clickStop();
    await waitFor(() => {
      expect(onAbort).toHaveBeenCalled();
    });
    expect(invokeCommand).not.toHaveBeenCalledWith("send_message", expect.objectContaining({ message: "引导甲" }));
    expect(steerCoordinator.textsOf("dead-proc-session")).toEqual(["引导甲"]);
    steerCoordinator.forgetSession("dead-proc-session");
    streamStore.drop("dead-proc-session");
  });
});
