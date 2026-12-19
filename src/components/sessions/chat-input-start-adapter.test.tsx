/**
 * 输入框的「发送改道」——`onSubmitMessage`（指挥台的发起页 = 常规新会话页 +
 * 发起适配，用户：「+号的功能保留，发起任务也可以添加一些技能、扩展等」）。真输入框渲染，看的是：
 * 交给外面的那句话由哪几段组成、什么时候不发、失败时原文在不在。
 * 用例 EC-G6a ~ EC-G6s（「Shift+回车 / 只有空白」两项从 ST-G3 搬到这里；
 * i ~ k 是首轮评审 B / C 之后补的：在途防重、只点技能没写字、手输这页不提供的扩展命令；o / p 是二轮评审 R2-A
 * 之后补的：带附件时上传期间再按不建第二个、只挂附件没写字；q / r 是三轮评审 R3 之后补的：附件没存上时闸放开、
 * 只挂附件被拦下后附件还在；s：发起在途时输入框即清空、没建成时字和附件放回来）。
 */
import type { ComponentProps } from "react";
import i18n from "@/i18n";
import { act, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatInput, stripToolTokens } from "./chat-input";

const { invokeCommand } = vi.hoisted(() => ({ invokeCommand: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand,
}));
vi.mock("@/hooks/use-stream-store", () => ({
  streamStore: {
    start: vi.fn(),
    alias: vi.fn(),
    getState: vi.fn(),
    drop: vi.fn(),
    noteProcess: vi.fn(),
    markPromptAccepted: vi.fn(),
  },
  useIsSessionStreaming: vi.fn(() => false),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

import { streamStore } from "@/hooks/use-stream-store";

type Props = ComponentProps<typeof ChatInput>;
type SubmitDetails = { text: string; toolIds: string[]; liveId: string };

const TOOLS = [
  { id: "skill-review", display_name: "代码评审", description: "做完评审一遍", usage: "", enabled: false, injectable: true, category: "skill" },
];

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  invokeCommand.mockReset();
  vi.mocked(streamStore.start).mockClear();
  invokeCommand.mockImplementation((cmd: string) => {
    if (cmd === "session_tool_list") return Promise.resolve(TOOLS);
    if (cmd === "list_project_files") return Promise.resolve([]);
    if (cmd === "save_session_files") return Promise.resolve([{ label: "Image 1", batch_id: "b-1", index: 1, path: "D:\\hub\\uploads\\shot.png" }]);
    if (cmd === "send_message") return Promise.resolve({ session_id: "s1", process_id: 7 });
    return Promise.resolve({});
  });
});

const sendCalls = () => invokeCommand.mock.calls.filter(([cmd]) => cmd === "send_message");

function textbox() {
  const textarea = document.querySelector("textarea");
  if (!textarea) throw new Error("composer textarea not rendered");
  return textarea as HTMLTextAreaElement;
}

function type(text: string) {
  const ta = textbox();
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(ta, text);
  fireEvent.input(ta);
}

function pressEnter(shiftKey = false) {
  fireEvent.keyDown(textbox(), { key: "Enter", code: "Enter", shiftKey });
}

const sendButton = () => screen.getByTitle(i18n.t("sessions.send"));

const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
};

/** 挂一个「发送交给外面」的输入框（外面 = 指挥台拿这句话去建任务）。 */
function mount(extra: Partial<Props> = {}) {
  const fallback = vi.fn(async (_message: string, _details: SubmitDetails) => {});
  // 用例自己给的（例如让它卡住不返回）也是这个形状的可观察替身。
  const onSubmitMessage = (extra.onSubmitMessage as typeof fallback | undefined) ?? fallback;
  const onSendFailed = vi.fn();
  const props: Props = {
    sessionId: null,
    projectPath: "D:\\hub\\command-center\\dispatcher",
    agentId: "jishu-self",
    placeholder: "例如：给登录页加验证码，并补上测试",
    onSubmitMessage,
    onSendFailed,
    ...extra,
  };
  const view = render(<ChatInput {...props} />);
  const rerender = (next: Partial<Props>) => view.rerender(<ChatInput {...props} {...next} />);
  return { ...view, rerender, onSubmitMessage, onSendFailed };
}

/** 等点名的工具清单到手（发出去之前要先知道 `@[名]` 是哪一件）。 */
async function toolsReady() {
  await waitFor(() => expect(invokeCommand.mock.calls.some(([cmd]) => cmd === "session_tool_list")).toBe(true));
  await settle();
  await settle();
}

/** 往输入框上拖一张图，等缩略图出现（标签显示在它下方的小输入框里；这份用例是英文界面：Image 1）。 */
async function attachImage() {
  const panel = document.querySelector("[data-composer-panel]") as HTMLElement | null;
  if (!panel) throw new Error("input panel not rendered");
  const event = createEvent.drop(panel);
  Object.defineProperty(event, "dataTransfer", { value: { files: [new File(["x"], "shot.png", { type: "image/png" })] } });
  fireEvent(panel, event);
  await waitFor(() => expect(screen.getByDisplayValue("Image 1")).toBeInTheDocument());
}

describe("输入框的发送改道（onSubmitMessage）", () => {
  it("EC-G6a 回车发送：交给外面的是那句话；不起乐观流、不建普通会话；发完输入框清空、占位文字是外面给的", async () => {
    const { onSubmitMessage } = mount();
    expect(textbox()).toHaveAttribute("placeholder", "例如：给登录页加验证码，并补上测试");
    type("给登录页加验证码");
    pressEnter();
    await waitFor(() => expect(onSubmitMessage).toHaveBeenCalledTimes(1));
    expect(onSubmitMessage.mock.calls[0]).toEqual(["给登录页加验证码", { text: "给登录页加验证码", toolIds: [], liveId: expect.stringMatching(/^pending-/) }]);
    // 这一条不走普通发送：不开乐观流、不调 send_message。
    expect(streamStore.start).not.toHaveBeenCalled();
    expect(sendCalls()).toHaveLength(0);
    await waitFor(() => expect(textbox().value).toBe(""));
  });

  it("EC-G6t 发起那一次也发「已发出」的通知（v0.10.2 需求2 第 3 件）：通知交给页面（直播由页面的处理函数起、当前会话由它切），编号和交给外面的那份是同一个；输入框一侧不再另起直播", async () => {
    const onMessageSent = vi.fn();
    const { onSubmitMessage } = mount({ onMessageSent });
    type("给登录页加验证码");
    pressEnter();
    await waitFor(() => expect(onSubmitMessage).toHaveBeenCalledTimes(1));
    // 通知只发一次，带着那句话和工具引用——页面收到后自己起直播（带防重）、把当前会话切到这个编号上。
    expect(onMessageSent).toHaveBeenCalledTimes(1);
    const [sid, msg, toolIds] = onMessageSent.mock.calls[0] as [string, string, string[]];
    expect(sid).toMatch(/^pending-/);
    expect(msg).toBe("给登录页加验证码");
    expect(toolIds).toEqual([]);
    // 交给外面的那份参数里是同一个编号——后台起主智能体那一轮用它，前端起的那条直播才接得上事件。
    const [, details] = onSubmitMessage.mock.calls[0] as [string, SubmitDetails];
    expect(details.liveId).toBe(sid);
    // 直播不由输入框起：另起的一次会把页面刚起的那条整条重置（起直播没有防重）。
    expect(streamStore.start).not.toHaveBeenCalled();
    expect(sendCalls()).toHaveLength(0);
  });

  it("EC-G6b 点「发送」和回车是同一条路；Shift+回车不发送（换行）；只有空白不能发", async () => {
    const { onSubmitMessage } = mount();
    type("   ");
    expect(sendButton()).toBeDisabled();
    pressEnter();
    fireEvent.click(sendButton());
    await settle();
    expect(onSubmitMessage).not.toHaveBeenCalled();

    type("第一行");
    pressEnter(true);
    await settle();
    expect(onSubmitMessage).not.toHaveBeenCalled();
    expect(textbox().value).toBe("第一行");

    fireEvent.click(sendButton());
    await waitFor(() => expect(onSubmitMessage).toHaveBeenCalledTimes(1));
    expect(onSubmitMessage.mock.calls[0][0]).toBe("第一行");
  });

  it("EC-G6c 外面还没准备好接（sendDisabled）：能打字，发送钮灰着，回车和点发送都不交给外面，也不走普通发送；准备好后照常能发", async () => {
    const { rerender, onSubmitMessage } = mount({ sendDisabled: true });
    type("给登录页加验证码");
    expect(textbox().value).toBe("给登录页加验证码");
    expect(sendButton()).toBeDisabled();
    pressEnter();
    fireEvent.click(sendButton());
    await settle();
    expect(onSubmitMessage).not.toHaveBeenCalled();
    expect(sendCalls()).toHaveLength(0);
    expect(streamStore.start).not.toHaveBeenCalled();

    rerender({ sendDisabled: false });
    await waitFor(() => expect(sendButton()).not.toBeDisabled());
    pressEnter();
    await waitFor(() => expect(onSubmitMessage).toHaveBeenCalledTimes(1));
    expect(onSubmitMessage.mock.calls[0][0]).toBe("给登录页加验证码");
  });

  it("EC-G6d 点名的技能：原样发给外面的是整句（标记还在）并带工具 id；任务目标那一段不含标记", async () => {
    const { onSubmitMessage } = mount();
    await toolsReady();
    type("@[代码评审] 给登录页加验证码，做完 @[代码评审] 一遍");
    pressEnter();
    await waitFor(() => expect(onSubmitMessage).toHaveBeenCalledTimes(1));
    const [message, details] = onSubmitMessage.mock.calls[0] as [string, SubmitDetails];
    expect(message).toBe("@[代码评审] 给登录页加验证码，做完 @[代码评审] 一遍");
    expect(details).toEqual({ text: "给登录页加验证码，做完 一遍", toolIds: ["skill-review", "skill-review"], liveId: expect.stringMatching(/^pending-/) });
  });

  it("EC-G6e 带附件：任务目标取附件说明之前的那一段；整句里附件说明在最后", async () => {
    const { onSubmitMessage } = mount();
    type("给登录页加验证码");
    const panel = document.querySelector("[data-composer-panel]") as HTMLElement | null;
    if (!panel) throw new Error("input panel not rendered");
    const event = createEvent.drop(panel);
    Object.defineProperty(event, "dataTransfer", { value: { files: [new File(["x"], "shot.png", { type: "image/png" })] } });
    fireEvent(panel, event);
    // 图片附件渲染为缩略图，标签显示在它下方的小输入框里（这份用例是英文界面：Image 1）。
    await waitFor(() => expect(screen.getByDisplayValue("Image 1")).toBeInTheDocument());

    pressEnter();
    await waitFor(() => expect(onSubmitMessage).toHaveBeenCalledTimes(1));
    const [message, details] = onSubmitMessage.mock.calls[0] as [string, SubmitDetails];
    expect(details.text).toBe("给登录页加验证码");
    expect(message.startsWith("给登录页加验证码\n\n<!--JISHU_HUB_IMAGES_BEGIN-->")).toBe(true);
    expect(message).toContain("Image 1（批次 b-1）: D:\\hub\\uploads\\shot.png");
    expect(message.endsWith("<!--JISHU_HUB_IMAGES_END-->")).toBe(true);
  });

  it("EC-G6i 在途：外面还没建完，再按回车、再点发送都不交出去（只建一次）；这段时间发送钮灰着；完了恢复", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onSubmitMessage = vi.fn((_message: string, _details: SubmitDetails) => gate);
    mount({ onSubmitMessage });
    type("给登录页加验证码");
    pressEnter();
    await waitFor(() => expect(onSubmitMessage).toHaveBeenCalledTimes(1));
    // 在途：这句话已经画在发起页顶上（发起页先画的那份），输入框交出去的那一刻就清空；发送钮灰着。
    // 再按回车、再点发送都不交出去。
    expect(textbox().value).toBe("");
    expect(sendButton()).toBeDisabled();
    pressEnter();
    fireEvent.click(sendButton());
    await settle();
    expect(onSubmitMessage).toHaveBeenCalledTimes(1);

    // 建完了：输入框还是空的，再写一句能发。
    release();
    await settle();
    expect(textbox().value).toBe("");
    type("再来一句");
    await waitFor(() => expect(sendButton()).not.toBeDisabled());
    pressEnter();
    await waitFor(() => expect(onSubmitMessage).toHaveBeenCalledTimes(2));
    expect(onSubmitMessage.mock.calls[1][0]).toBe("再来一句");
    await waitFor(() => expect(textbox().value).toBe(""));
  });

  it("EC-G6o 带附件、上传还没完：再按回车、再点发送都不会再存一遍文件、不会建第二个任务；这段时间发送钮灰着", async () => {
    let releaseSave = () => {};
    const saving = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    invokeCommand.mockImplementation((cmd: string) => {
      if (cmd === "session_tool_list") return Promise.resolve(TOOLS);
      if (cmd === "list_project_files") return Promise.resolve([]);
      if (cmd === "save_session_files") {
        return saving.then(() => [{ label: "Image 1", batch_id: "b-1", index: 1, path: "D:\\hub\\uploads\\shot.png" }]);
      }
      if (cmd === "send_message") return Promise.resolve({ session_id: "s1", process_id: 7 });
      return Promise.resolve({});
    });
    const saveCalls = () => invokeCommand.mock.calls.filter(([cmd]) => cmd === "save_session_files");
    const { onSubmitMessage } = mount();
    type("给登录页加验证码");
    const panel = document.querySelector("[data-composer-panel]") as HTMLElement | null;
    if (!panel) throw new Error("input panel not rendered");
    const event = createEvent.drop(panel);
    Object.defineProperty(event, "dataTransfer", { value: { files: [new File(["x"], "shot.png", { type: "image/png" })] } });
    fireEvent(panel, event);
    await waitFor(() => expect(screen.getByDisplayValue("Image 1")).toBeInTheDocument());

    pressEnter();
    await waitFor(() => expect(saveCalls()).toHaveLength(1));
    // 上传还没回来：字还在、发送钮灰着；再按回车、再点发送都不动（二轮评审 R2-A P1：闸要等上传完才合上的话，
    // 这段时间再按一次会再存一遍文件、再建一个任务）。
    expect(textbox().value).toBe("给登录页加验证码");
    expect(sendButton()).toBeDisabled();
    pressEnter();
    fireEvent.click(sendButton());
    await settle();
    expect(saveCalls()).toHaveLength(1);
    expect(onSubmitMessage).not.toHaveBeenCalled();

    // 上传回来了：只交出去一次；完了输入框清空。
    releaseSave();
    await waitFor(() => expect(onSubmitMessage).toHaveBeenCalledTimes(1));
    expect(saveCalls()).toHaveLength(1);
    expect(onSubmitMessage.mock.calls[0][1]).toEqual({ text: "给登录页加验证码", toolIds: [], liveId: expect.stringMatching(/^pending-/) });
    await waitFor(() => expect(textbox().value).toBe(""));
  });

  it("EC-G6p 只挂了附件、一个字没写：交给外面的任务目标是空的（外面按「先写一句要做什么」拦住，见 EC-G6l）；整句里是附件说明", async () => {
    const { onSubmitMessage } = mount();
    const panel = document.querySelector("[data-composer-panel]") as HTMLElement | null;
    if (!panel) throw new Error("input panel not rendered");
    const event = createEvent.drop(panel);
    Object.defineProperty(event, "dataTransfer", { value: { files: [new File(["x"], "shot.png", { type: "image/png" })] } });
    fireEvent(panel, event);
    await waitFor(() => expect(screen.getByDisplayValue("Image 1")).toBeInTheDocument());

    pressEnter();
    await waitFor(() => expect(onSubmitMessage).toHaveBeenCalledTimes(1));
    const [message, details] = onSubmitMessage.mock.calls[0] as [string, SubmitDetails];
    // 占位话「请查看这些文件」只在这句原话里，不当任务目标。
    expect(details.text).toBe("");
    expect(message).toContain("<!--JISHU_HUB_IMAGES_BEGIN-->");
    expect(message).toContain("Image 1（批次 b-1）: D:\\hub\\uploads\\shot.png");
  });

  it("EC-G6j 只点了技能、一个字没写：任务目标那一段是空的（外面据此拦住，不拿标记当目标）；整句里标记还在", async () => {
    const { onSubmitMessage } = mount();
    await toolsReady();
    type("  @[代码评审]  ");
    pressEnter();
    await waitFor(() => expect(onSubmitMessage).toHaveBeenCalledTimes(1));
    const [message, details] = onSubmitMessage.mock.calls[0] as [string, SubmitDetails];
    expect(message).toBe("@[代码评审]");
    expect(details).toEqual({ text: "", toolIds: ["skill-review"], liveId: expect.stringMatching(/^pending-/) });
  });

  it("EC-G6k 手输一条这页不提供的扩展命令：不交给外面、不当成一句话发出去、输入框不清空，告诉页面这条命令现在不能用", async () => {
    const onSlashCommandUnavailable = vi.fn();
    const { onSubmitMessage } = mount({
      slashCommands: [
        { name: "review", label: "Review", available: false, source: "extension", unavailableHint: "这个命令在这里不能用" },
      ],
      onSlashCommandUnavailable,
    });
    type("/review");
    pressEnter();
    await settle();
    expect(onSlashCommandUnavailable).toHaveBeenCalledWith("review", "这个命令在这里不能用");
    expect(onSubmitMessage).not.toHaveBeenCalled();
    expect(sendCalls()).toHaveLength(0);
    expect(streamStore.start).not.toHaveBeenCalled();
    expect(textbox().value).toBe("/review");
  });

  it("EC-G6f 外面接不住（建任务失败）：原因交给页面提示，原文还在输入框里，发送钮恢复可点；不走普通发送", async () => {
    const { onSubmitMessage, onSendFailed } = mount();
    onSubmitMessage.mockRejectedValueOnce("所选的项目范围里没有可用的项目");
    type("给登录页加验证码");
    pressEnter();
    await waitFor(() => expect(onSendFailed).toHaveBeenCalledWith("所选的项目范围里没有可用的项目"));
    expect(textbox().value).toBe("给登录页加验证码");
    await waitFor(() => expect(sendButton()).not.toBeDisabled());
    expect(sendCalls()).toHaveLength(0);
    expect(streamStore.start).not.toHaveBeenCalled();
  });

  it("EC-G6s 发起在途：输入框交出去的那一刻就清空（这句话已经画在发起页顶上）；外面没建成，字和附件放回输入框", async () => {
    let reject = (_reason: unknown) => {};
    const gate = new Promise<void>((_resolve, fail) => {
      reject = fail;
    });
    const onSubmitMessage = vi.fn((_message: string, _details: SubmitDetails) => gate);
    const { onSendFailed } = mount({ onSubmitMessage });
    type("给登录页加验证码");
    await attachImage();
    pressEnter();
    await waitFor(() => expect(onSubmitMessage).toHaveBeenCalledTimes(1));
    // 在途：输入框清空了，附件的缩略标签也不在了（后端还在建任务，这一段可能要好几秒）。
    expect(textbox().value).toBe("");
    expect(screen.queryByDisplayValue("Image 1")).not.toBeInTheDocument();

    // 没建成：字和附件都放回来，和普通发送没发成一个样。
    reject("所选的项目范围里没有可用的项目");
    await waitFor(() => expect(onSendFailed).toHaveBeenCalledWith("所选的项目范围里没有可用的项目"));
    expect(textbox().value).toBe("给登录页加验证码");
    expect(screen.getByDisplayValue("Image 1")).toBeInTheDocument();
    await waitFor(() => expect(sendButton()).not.toBeDisabled());
    expect(sendCalls()).toHaveLength(0);
    expect(streamStore.start).not.toHaveBeenCalled();
  });

  it("EC-G6g 发送前钩子说「它处理了」：不交给外面，输入框照旧清空；在途的闸也放开——接着写一句还能发", async () => {
    const onBeforeSend = vi.fn(async (sent: string) => sent === "给登录页加验证码");
    const { onSubmitMessage } = mount({ onBeforeSend });
    type("给登录页加验证码");
    pressEnter();
    await waitFor(() => expect(textbox().value).toBe(""));
    expect(onBeforeSend).toHaveBeenCalledWith("给登录页加验证码");
    expect(onSubmitMessage).not.toHaveBeenCalled();
    expect(sendCalls()).toHaveLength(0);

    type("再来一句");
    await waitFor(() => expect(sendButton()).not.toBeDisabled());
    pressEnter();
    await waitFor(() => expect(onSubmitMessage).toHaveBeenCalledTimes(1));
    expect(onSubmitMessage.mock.calls[0][0]).toBe("再来一句");
  });

  it("EC-G6q 带附件、文件没存上：原因交给页面提示，字和附件都还在输入框里，发送钮恢复可点，没交给外面；再发一次能成", async () => {
    let saveFails = true;
    invokeCommand.mockImplementation((cmd: string) => {
      if (cmd === "session_tool_list") return Promise.resolve(TOOLS);
      if (cmd === "list_project_files") return Promise.resolve([]);
      if (cmd === "save_session_files") {
        return saveFails
          ? Promise.reject("附件没有存上")
          : Promise.resolve([{ label: "Image 1", batch_id: "b-1", index: 1, path: "D:\\hub\\uploads\\shot.png" }]);
      }
      if (cmd === "send_message") return Promise.resolve({ session_id: "s1", process_id: 7 });
      return Promise.resolve({});
    });
    const saveCalls = () => invokeCommand.mock.calls.filter(([cmd]) => cmd === "save_session_files");
    const { onSubmitMessage, onSendFailed } = mount();
    type("给登录页加验证码");
    await attachImage();

    pressEnter();
    await waitFor(() => expect(onSendFailed).toHaveBeenCalledWith("附件没有存上"));
    expect(onSubmitMessage).not.toHaveBeenCalled();
    expect(sendCalls()).toHaveLength(0);
    expect(streamStore.start).not.toHaveBeenCalled();
    expect(textbox().value).toBe("给登录页加验证码");
    expect(screen.getByDisplayValue("Image 1")).toBeInTheDocument();
    await waitFor(() => expect(sendButton()).not.toBeDisabled());

    // 闸放开了（没走到汇集点就失败的那一次由 handleSend 自己放开）：再按回车照常发。
    saveFails = false;
    pressEnter();
    await waitFor(() => expect(onSubmitMessage).toHaveBeenCalledTimes(1));
    expect(saveCalls()).toHaveLength(2);
    expect(onSubmitMessage.mock.calls[0][1]).toEqual({ text: "给登录页加验证码", toolIds: [], liveId: expect.stringMatching(/^pending-/) });
    expect(String(onSubmitMessage.mock.calls[0][0])).toContain("Image 1（批次 b-1）: D:\\hub\\uploads\\shot.png");
    await waitFor(() => expect(textbox().value).toBe(""));
  });

  it("EC-G6r 只挂了附件、一个字没写，外面按「先写一句要做什么」拦下：原因交给页面提示，附件还在，没走普通发送；补上字再发，附件跟着这句一起走", async () => {
    const { onSubmitMessage, onSendFailed } = mount();
    onSubmitMessage.mockRejectedValueOnce("先写一句要做什么，再发起任务。");
    await attachImage();

    pressEnter();
    await waitFor(() => expect(onSendFailed).toHaveBeenCalledWith("先写一句要做什么，再发起任务。"));
    expect(onSubmitMessage.mock.calls[0][1]).toEqual({ text: "", toolIds: [], liveId: expect.stringMatching(/^pending-/) });
    expect(sendCalls()).toHaveLength(0);
    expect(streamStore.start).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue("Image 1")).toBeInTheDocument();
    await waitFor(() => expect(sendButton()).not.toBeDisabled());

    type("给登录页加验证码");
    pressEnter();
    await waitFor(() => expect(onSubmitMessage).toHaveBeenCalledTimes(2));
    const [message, details] = onSubmitMessage.mock.calls[1] as [string, SubmitDetails];
    expect(details.text).toBe("给登录页加验证码");
    expect(message.startsWith("给登录页加验证码\n\n<!--JISHU_HUB_IMAGES_BEGIN-->")).toBe(true);
    expect(message).toContain("Image 1（批次 b-1）: D:\\hub\\uploads\\shot.png");
    await waitFor(() => expect(textbox().value).toBe(""));
  });

  it("EC-G6h 「+」右边的胶囊：外面给了图标就用它的（这页选的是审批方式，不是工具权限的钥匙）", async () => {
    await act(async () => {
      mount({ accessModeLabel: "全托管", accessModeTitle: "审批方式", accessModeIcon: <span data-chip-icon="shield" /> });
      await settle();
    });
    const chip = screen.getByTitle("审批方式");
    expect(chip).toHaveTextContent("全托管");
    expect(chip.querySelector("[data-chip-icon='shield']")).not.toBeNull();
    expect(chip.querySelector(".lucide-key-round")).toBeNull();
  });

  it("EC-G6i 那枚胶囊后面还能紧跟一颗（指挥台发起页的「执行设置」）：和它同一行、排在它后面；不给就没有", async () => {
    await act(async () => {
      mount({ accessModeLabel: "全托管", accessModeTitle: "审批方式", afterAccessChip: <button type="button" data-after-chip="">执行设置</button> });
      await settle();
    });
    const chip = screen.getByTitle("审批方式");
    const after = document.querySelector("[data-after-chip]") as HTMLElement;
    expect(after).not.toBeNull();
    // 同一行：胶囊自己包着一层定位用的壳，它外面那一行才是这一排
    expect(after.parentElement).toBe(chip.parentElement?.parentElement);
    expect(chip.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("stripToolTokens", () => {
  const tools = TOOLS;
  it("只摘认得工具的标记，标记两侧的空格 / 制表符一起摘、空隙留一个空格；没点名工具的 `@[…]` 原样留着", () => {
    expect(stripToolTokens("@[代码评审] 给登录页加验证码", tools)).toBe("给登录页加验证码");
    expect(stripToolTokens("给登录页加验证码，做完 @[代码评审] 一遍", tools)).toBe("给登录页加验证码，做完 一遍");
    expect(stripToolTokens("给登录页加验证码@[代码评审]", tools)).toBe("给登录页加验证码");
    expect(stripToolTokens("  @[代码评审]  第一行\n第二行 @[代码评审]  ", tools)).toBe("第一行\n第二行");
    expect(stripToolTokens("做完  @[代码评审] \t 一遍", tools)).toBe("做完 一遍");
    expect(stripToolTokens("看看 @[不认识的标记] 和 @[代码评审]", tools)).toBe("看看 @[不认识的标记] 和");
    expect(stripToolTokens("没有标记的一句话", tools)).toBe("没有标记的一句话");
    expect(stripToolTokens("  @[代码评审]  ", tools)).toBe("");
  });
});