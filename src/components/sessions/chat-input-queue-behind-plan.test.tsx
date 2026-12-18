/**
 * 主会话出方案时的话排队（v0.10.2 需求15 批次02 17.4，E48）——输入框这一半：
 * - 给了 `queueBehindPlanTurn`：输入框上方一句提示；发送不直达后端（不调 send_message），
 *   一律进待发送区、条目标「已排队…」、「引导」按钮收起；
 * - 不给了（那一轮结束）：待发送区的条目恢复「引导」按钮（Route 2 自动送出是事件管线那一半）；
 * - 「引导」这条路被后端拦下（错误带 [lead_engine_turn] 前缀）：条目留在待发送区，不报错、不丢。
 */
import i18n from "@/i18n";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { streamStore } from "@/hooks/use-stream-store";
import { steerCoordinator } from "@/features/session-kernel/kernel/steer-coordinator";
import { isLeadEngineTurnRejection, LEAD_ENGINE_TURN_ERROR_PREFIX } from "@/pages/chat-page-utils";
import { ChatInput } from "./chat-input";

const invokeCommand = vi.hoisted(() => vi.fn());

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand,
}));
vi.mock("@/lib/dev-log", () => ({
  devLog: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

beforeEach(() => {
  invokeCommand.mockReset();
  invokeCommand.mockImplementation((cmd: string) => {
    switch (cmd) {
      case "session_tool_list":
        return Promise.resolve([]);
      case "equip_config_get":
        return Promise.resolve({ enabled: true, session_card: true, session_limit: 1, input_bar: true, market_zone: true, third_party: true });
      case "equipment_tags_list":
        return Promise.resolve([]);
      case "task_profile_latest":
        return Promise.resolve(null);
      case "plugin_list":
        return Promise.resolve({ plugins: [] });
      case "skillhub_installed":
        return Promise.resolve({});
      case "pi_package_installed_sources":
        return Promise.resolve([]);
      case "get_scene_suggest_dismissed":
        return Promise.resolve(false);
      case "workspace_scene":
        return Promise.resolve(null);
      default:
        return Promise.resolve({});
    }
  });
  steerCoordinator.clearAll();
  streamStore.drop("sess-queue");
});

const QUEUE = { hint: "主智能体正在调整方案，你说的话会在它出完以后送达", note: "已排队，等主智能体出完方案再送" };

function typeAndSend(view: ReturnType<typeof render>, text: string) {
  const textarea = view.container.querySelector("textarea") as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: text } });
  fireEvent.keyDown(textarea, { key: "Enter" });
}

describe("错误前缀的辨认（chat-page-utils）", () => {
  it("[lead_engine_turn] 前缀认得出；别的错误不是", () => {
    expect(LEAD_ENGINE_TURN_ERROR_PREFIX).toBe("[lead_engine_turn]");
    expect(isLeadEngineTurnRejection(new Error("[lead_engine_turn] 引擎问主智能体的那一轮还活着"))).toBe(true);
    expect(isLeadEngineTurnRejection("Error: [lead_engine_turn] 已排队")).toBe(true);
    expect(isLeadEngineTurnRejection(new Error("别的错误"))).toBe(false);
    expect(isLeadEngineTurnRejection(null)).toBe(false);
  });
});

describe("主会话出方案那一轮：发送进待发送区", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh");
  });

  it("输入框上方一句提示；发送不调 send_message，进待发送区、标「已排队」、引导收起", async () => {
    const view = render(
      <ChatInput
        sessionId="sess-queue"
        projectPath="D:\\p"
        agentId="jishu-self"
        slashCommands={[]}
        queueBehindPlanTurn={QUEUE}
      />,
    );
    // 输入框上方那句提示（这时候发送会排队，输入框不显得卡死）。
    expect(view.container.querySelector("[data-composer-queue-hint]")).toHaveTextContent(QUEUE.hint);

    typeAndSend(view, "又新增了两个需求，你分析后补充到任务中");
    const staged = await waitFor(() => {
      const el = view.container.querySelector("[data-staged-message]") as HTMLElement;
      if (!el) throw new Error("还没有进待发送区");
      return el;
    });
    expect(staged).toHaveTextContent("又新增了两个需求");
    expect(staged).toHaveTextContent(QUEUE.note);
    // 「引导」收起（这时候引导会搅了正在出的方案）。
    expect([...staged.querySelectorAll("button")].some((b) => b.textContent?.includes("引导"))).toBe(false);
    // 不直达后端。
    expect(invokeCommand).not.toHaveBeenCalledWith("send_message", expect.anything());

    // 那一轮结束（属性翻回去）：条目恢复「引导」按钮，提示消失。
    view.rerender(
      <ChatInput
        sessionId="sess-queue"
        projectPath="D:\\p"
        agentId="jishu-self"
        slashCommands={[]}
        queueBehindPlanTurn={null}
      />,
    );
    expect(view.container.querySelector("[data-composer-queue-hint]")).toBeNull();
    expect(view.container.querySelector("[data-staged-message]")).not.toHaveTextContent(QUEUE.note);
  });

  it("「引导」被后端拦下（[lead_engine_turn] 前缀的错误）：条目留在待发送区，不丢", async () => {
    const onGuideStaged = vi.fn(async () => {
      throw new Error("[lead_engine_turn] 引擎问主智能体的那一轮还活着，这句话已被拦下");
    });
    const view = render(
      <ChatInput
        sessionId="sess-queue"
        projectPath="D:\\p"
        agentId="jishu-self"
        slashCommands={[]}
        isSessionStreaming
        onGuideStaged={onGuideStaged}
      />,
    );
    typeAndSend(view, "D9 甲");
    const staged = await waitFor(() => {
      const el = view.container.querySelector("[data-staged-message]") as HTMLElement;
      if (!el) throw new Error("还没有进待发送区");
      return el;
    });
    // 引导那颗钮的字是「引导」（title 是交互提交的兜底句，不认它）。
    const guide = [...staged.querySelectorAll("button")].find((b) => b.textContent?.includes("引导")) as HTMLButtonElement;
    expect(guide).toBeTruthy();
    fireEvent.click(guide);
    await waitFor(() => expect(onGuideStaged).toHaveBeenCalledWith("D9 甲", []));
    // 没发出去：条目还在待发送区（可以等那一轮结束自动送出，或再点一次）。
    await waitFor(() => {
      expect(view.container.querySelector("[data-staged-message]")).toHaveTextContent("D9 甲");
    });
  });
});
