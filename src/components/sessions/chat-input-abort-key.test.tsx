// v0.10.0 需求12：命令行方式第二轮起按停止停不了——停止时报的是第一轮的临时号，而后端从第二轮起按真实会话号
// 登记这一轮的进程，对不上。这里量的是「点了停止，abort_chat 带的是哪个会话号」（发送与登记在后端，不在这里）。
import i18n from "@/i18n";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { streamStore } from "@/hooks/use-stream-store";
import { ChatInput } from "./chat-input";

const invokeCommand = vi.hoisted(() => vi.fn());

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand,
}));
vi.mock("@/lib/dev-log", () => ({
  devLog: vi.fn(),
}));
vi.mock("@/hooks/use-stream-store", async (importOriginal) => {
  // 真单例（量的就是它记的号）
  return await importOriginal<typeof import("@/hooks/use-stream-store")>();
});
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

const PENDING = "pending-1796490261056";
const REAL = "14ac27de-8503-454d-ad98-f87467ee8d32";

beforeEach(async () => {
  await i18n.changeLanguage("zh");
  invokeCommand.mockReset();
  invokeCommand.mockImplementation((cmd: string) => {
    if (cmd === "abort_chat") return Promise.resolve({ process_found: true });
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
  streamStore.drop(PENDING);
  streamStore.drop(REAL);
});

function mount(sessionId: string) {
  return render(
    <ChatInput sessionId={sessionId} projectPath="D:\\p" agentId="claude-code" slashCommands={[]} onAbort={vi.fn().mockResolvedValue(undefined)} />,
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

/** 到目前为止点停止时报给后端的会话号（按先后）。 */
const abortSessionIds = () =>
  invokeCommand.mock.calls.filter(([cmd]) => cmd === "abort_chat").map(([, args]) => (args as { sessionId?: string } | undefined)?.sessionId);

describe("ChatInput 停止时报哪个会话号（需求12）", () => {
  it("AK-1: 第一轮用临时号、会话解析成真实号之后，第二轮按停止报的是真实号", async () => {
    // 第一轮：以临时号发出，后端解析出真实号，管线把真实号挂成别名；回合结束
    streamStore.start(PENDING, "第一句");
    streamStore.alias(PENDING, REAL);
    streamStore.end(PENDING);
    // 第二轮：页面手里的会话号是真实号，输入框发送时也以真实号 start
    mount(REAL);
    streamStore.start(REAL, "第二句");
    await clickStop();
    await waitFor(() => expect(abortSessionIds()).toHaveLength(1));
    expect(abortSessionIds()).toEqual([REAL]);
    streamStore.drop(PENDING);
  });

  it("AK-2: 第一轮按停止报的是这一轮的临时号（不变）", async () => {
    mount(PENDING);
    streamStore.start(PENDING, "第一句");
    await clickStop();
    await waitFor(() => expect(abortSessionIds()).toHaveLength(1));
    expect(abortSessionIds()).toEqual([PENDING]);
    streamStore.drop(PENDING);
  });

  it("AK-3: 第一轮还在进行、会话号已经解析出来，这时按停止报的仍是第一轮发出的临时号", async () => {
    streamStore.start(PENDING, "第一句");
    streamStore.alias(PENDING, REAL);
    mount(REAL);
    await clickStop();
    await waitFor(() => expect(abortSessionIds()).toHaveLength(1));
    expect(abortSessionIds()).toEqual([PENDING]);
    streamStore.drop(PENDING);
  });

  it("AK-4: 一直是真实号的会话（打开已有会话发第一句）报的就是真实号", async () => {
    mount(REAL);
    streamStore.start(REAL, "第一句");
    await clickStop();
    await waitFor(() => expect(abortSessionIds()).toHaveLength(1));
    expect(abortSessionIds()).toEqual([REAL]);
    streamStore.drop(REAL);
  });
});
