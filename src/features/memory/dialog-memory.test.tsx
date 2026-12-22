/**
 * 「对话记忆」（v0.10.0 公司实测反馈轮第 3 条，裁决「甲」= 右上角悬浮窗）：写入识别、写入后自动弹开、
 * 悬浮窗内容、插件描述符、会话页接线。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionKernelContext } from "@/features/session-kernel/plugins/types";
import { DIALOG_MEMORY_PLUGIN_ID, dialogMemoryPlugin } from "@/features/session-kernel/plugins/builtin/dialog-memory";
import { consumePanelActivation, usePanelActivation } from "@/features/session-kernel/shell/panel-activation";
import type { Message } from "@/types";
import { MemoryBackend } from "./__fixtures__/memory-backend";
import { DialogMemoryPanelBody } from "./dialog-memory-panel";
import { useMemoryScopeRequest } from "./memory-scope-request";
import { findMemoryWrites, memoryWriteOfCall, recordMemoryWrites, useRecentMemoryWrites } from "./memory-writes";
import { notifyPinsChanged, resetPinEventsForTests, usePinnedPageOpenRequest } from "./pin-events";
import { useDialogMemoryWrites } from "./use-dialog-memory-writes";

const { invokeMock, openManagePage } = vi.hoisted(() => ({ invokeMock: vi.fn(), openManagePage: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock("@/lib/app-nav", () => ({
  openManagePage: (...args: unknown[]) => openManagePage(...args),
}));

let opened: string[] = [];
let backend: MemoryBackend;
const install = (b: MemoryBackend) => invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => b.respond(cmd, args));

function msg(...content: Array<Record<string, unknown>>): Message {
  return { role: "assistant", content, timestamp: 1_764_400_000_000 } as unknown as Message;
}
const use = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
const result = (id: string, isError = false) => ({ type: "tool_result", tool_use_id: id, content: "ok", is_error: isError });

describe("写入识别：哪些工具调用算「写了记忆」", () => {
  it("写文件落在 .jishu-hub/memory/ 下（正反斜杠）、命令行 jishu-cli memo add|append 才算；工具结果失败不算", () => {
    expect(memoryWriteOfCall("write", { path: "D:\\p\\.jishu-hub\\memory\\部署.md", content: "x" })).toEqual({ file: "部署.md" });
    expect(memoryWriteOfCall("edit", { file_path: "/p/.jishu-hub/memory/a.md" })).toEqual({ file: "a.md" });
    expect(memoryWriteOfCall("bash", { command: "jishu-cli memo add --file 客户 --summary s" })).toEqual({ file: "客户" });
    expect(memoryWriteOfCall("bash", { command: "jishu-cli.exe memo append 部署 xxx" })).toEqual({ file: "部署" });
    expect(memoryWriteOfCall("bash", { command: "jishu-cli memo add --force" })).toEqual({ file: null });
    expect(memoryWriteOfCall("write", { path: "/p/src/a.ts" })).toBeNull();
    expect(memoryWriteOfCall("write", { path: "/p/.jishu-hub/settings.json" })).toBeNull();
    expect(memoryWriteOfCall("bash", { command: "jishu-cli memo list" })).toBeNull();
    expect(memoryWriteOfCall("read", { path: "/p/.jishu-hub/memory/a.md" })).toBeNull();

    const messages = [
      msg(use("t1", "write", { path: ".jishu-hub/memory/a.md" }), result("t1")),
      msg(use("t2", "bash", { command: "jishu-cli memo add --file b" }), result("t2", true)),
      msg(use("t3", "write", { path: "src/x.ts" }), result("t3")),
      msg(use("t4", "bash", { command: "jishu-cli memo append c" }), result("t4")),
    ];
    const found = findMemoryWrites(messages, 0);
    expect(found.writes.map((w) => [w.key, w.file])).toEqual([["t1", "a.md"], ["t4", "c"]]);
    expect(found.scannedTo).toBe(4);
    // 只扫 from 之后：老写入不再报。
    expect(findMemoryWrites(messages, 4).writes).toEqual([]);
  });
});

describe("写入后自动弹开（会话页钩子）", () => {
  beforeEach(() => {
    resetPinEventsForTests();
    opened = [];
  });
  afterEach(() => resetPinEventsForTests());

  // 宿主层（面板层）的替身：先订阅面板激活性，再把钩子挂在它后面（真实页面里面板层一直挂着）。
  function Consumer() {
    const activation = usePanelActivation();
    useEffect(() => {
      if (!activation) return;
      opened.push(activation.pluginId);
      consumePanelActivation();
    }, [activation]);
    return null;
  }
  function Probe({ sessionId, messagesRef, tick }: { sessionId: string | null; messagesRef: React.RefObject<Message[]>; tick: number }) {
    useDialogMemoryWrites(sessionId, messagesRef, tick);
    const recent = useRecentMemoryWrites(sessionId);
    return <span data-testid="recent">{recent.writes.map((w) => w.file ?? "?").join(",")}|{recent.addedPinId ?? "-"}</span>;
  }
  const tree = (sessionId: string, messagesRef: React.RefObject<Message[]>, tick: number) => (
    <>
      <Consumer />
      <Probe sessionId={sessionId} messagesRef={messagesRef} tick={tick} />
    </>
  );

  it("新出现一条成功的记忆写入 → 弹开一次、登记一条；同一轮再来两条 → 再弹一次、共三条；重读旧消息不重复；换会话清掉", () => {
    const messagesRef = { current: [msg(use("t1", "write", { path: ".jishu-hub/memory/a.md" }), result("t1"))] };
    const view = render(tree("s1", messagesRef, 1));
    expect(opened).toEqual([DIALOG_MEMORY_PLUGIN_ID]);
    expect(view.getByTestId("recent")).toHaveTextContent("a.md|-");

    // 同一轮里又写了两条（消息追加）。
    messagesRef.current = [...messagesRef.current, msg(use("t2", "bash", { command: "jishu-cli memo add --file b" }), result("t2"), use("t3", "write", { path: ".jishu-hub/memory/c.md" }), result("t3"))];
    view.rerender(tree("s1", messagesRef, 3));
    expect(opened).toHaveLength(2);
    expect(view.getByTestId("recent")).toHaveTextContent("a.md,b,c.md|-");

    // 详情重查、消息整份重读（条数没变）：不重复弹。
    view.rerender(tree("s1", messagesRef, 3));
    expect(opened).toHaveLength(2);

    view.rerender(tree("s2", messagesRef, 3));
    expect(view.getByTestId("recent")).toHaveTextContent("|-");
  });

  it("右键钉入一条 → 弹开、那条标「刚钉入」；修改 / 移除不弹", () => {
    const messagesRef = { current: [] as Message[] };
    const view = render(tree("s1", messagesRef, 0));
    act(() => notifyPinsChanged("s1", "add", "p1"));
    expect(opened).toEqual([DIALOG_MEMORY_PLUGIN_ID]);
    expect(view.getByTestId("recent")).toHaveTextContent("|p1");
    act(() => notifyPinsChanged("s1", "update"));
    act(() => notifyPinsChanged("s2", "add", "p2"));
    expect(opened).toHaveLength(1);
  });
});

describe("悬浮窗内容", () => {
  beforeEach(() => {
    backend = new MemoryBackend();
    backend.seedEntry("用户画像.md", "Java 后端开发者。", { tags: ["事实"] });
    backend.seedEntry("部署流程.md", "先灰度再全量。", {}, { scope: "project", projectPath: "D:\\p" });
    backend.seedPins("s1", [{ id: "p1", summary: "口令在配置中心", content: "不要把口令写进代码", added_at: 1, origin: "manual" }]);
    install(backend);
  });

  const ctx = (): SessionKernelContext =>
    ({ sessionId: "s1", sessionMeta: { projectPath: "D:\\p" }, closePanel: closePanel, openPanel: vi.fn() } as unknown as SessionKernelContext);
  const closePanel = vi.fn();

  it("记忆库摘要（全局 / 项目条数与前几条）+「进入记忆菜单」落到当前项目；钉住列表 +「管理钉住内容」打开钉住页面", async () => {
    const openRequests: number[] = [];
    function Probe() {
      useMemoryScopeRequest();
      openRequests.push(usePinnedPageOpenRequest());
      return <DialogMemoryPanelBody ctx={ctx()} />;
    }
    const view = render(<Probe />);
    const before = openRequests.length;
    expect(await screen.findByText("用户画像.md")).toBeInTheDocument();
    expect(screen.getByText("部署流程.md")).toBeInTheDocument();
    expect(document.querySelector("[data-memory-library-counts]")).toHaveTextContent("全局 1 · 项目 1");
    expect(screen.getByText("项目")).toBeInTheDocument();
    expect(screen.getByText("口令在配置中心")).toBeInTheDocument();
    expect(screen.getByText("不要把口令写进代码")).toBeInTheDocument();
    // v0.10.1 需求1 B3-1：文件名、摘要、钉住内容都会截断，悬浮提示给完整的
    expect(document.querySelector('[data-memory-head="用户画像.md"]')).toHaveAttribute("title", "用户画像.md\n关于用户画像.md的摘要");
    expect(document.querySelector("[data-memory-pin='p1']")).toHaveAttribute("title", "口令在配置中心\n不要把口令写进代码");

    // 「进入记忆菜单」：请求落到当前项目、打开管理页的记忆页、收起面板。
    fireEvent.click(screen.getByRole("button", { name: "进入记忆菜单" }));
    expect(openManagePage).toHaveBeenCalledWith("memory-evolve");
    expect(closePanel).toHaveBeenCalled();
    // 「管理钉住内容」：钉住页面打开请求 +1。
    const previous = openRequests[openRequests.length - 1];
    fireEvent.click(screen.getByRole("button", { name: "管理钉住内容" }));
    await waitFor(() => expect(openRequests[openRequests.length - 1]).toBeGreaterThan(previous));
    expect(openRequests.length).toBeGreaterThan(before);
    view.unmount();
  });

  it("这次写入的记忆与新钉入的那条标出来", async () => {
    // 命令行 --file 不带后缀、库里的条目带：也算同一条。
    act(() => recordMemoryWrites("s1", [{ key: "t1", file: "部署流程", at: 1 }, { key: "t2", file: null, at: 2 }]));
    act(() => notifyPinsChanged("s1", "add", "p1"));
    render(<DialogMemoryPanelBody ctx={ctx()} />);
    await screen.findByText("部署流程.md");
    expect(document.querySelectorAll("[data-memory-just-written]")).toHaveLength(1);
    expect(document.querySelector("[data-memory-just-written-list]")).toHaveTextContent("刚写入 2 条记忆：部署流程");
    expect(document.querySelector("[data-memory-pin='p1'] [data-memory-just-pinned]")).not.toBeNull();
  });

  it("没有钉住内容时写空态；没有会话（新对话）时说明", async () => {
    render(<DialogMemoryPanelBody ctx={{ ...ctx(), sessionId: null } as unknown as SessionKernelContext} />);
    expect(await screen.findByText("新对话还没有可钉住的内容。")).toBeInTheDocument();
    await waitFor(() => expect(invokeMock.mock.calls.some((call) => call[0] === "memory_counts")).toBe(true));
  });
});

describe("插件描述符与会话页接线", () => {
  // v0.10.0 装包后第三轮反馈（用户：「导出会话按钮旁边还有一个记忆按钮，这个记忆按钮去掉即可，记忆已经
  // 集成到悬浮插件里了」）：会话头的入口按钮去掉，只剩一个悬浮的停靠面板，入口归能力中心。
  it("只有一个悬浮的停靠面板，没有会话头入口；插件 id 不变", () => {
    const mounts = dialogMemoryPlugin.mounts;
    expect(mounts.find((m) => m.kind === "header-action")).toBeUndefined();
    expect(mounts.find((m) => m.kind === "dock-panel")).toMatchObject({ titleFallback: "对话记忆", defaultSlot: "float" });
    expect(DIALOG_MEMORY_PLUGIN_ID).toBe("session.dialog-memory");
    const registry = readFileSync(join(__dirname, "..", "session-kernel", "plugins", "registry.ts"), "utf-8");
    expect(registry).toContain("dialogMemoryPlugin,");
  });

  it("会话页：原来两个小图标换成了写入钩子；旧徽标文件已删", () => {
    const page = readFileSync(join(__dirname, "..", "..", "pages", "chat-page.tsx"), "utf-8");
    expect(page).not.toContain("MemoryBadge");
    expect(page).not.toContain("PinBadge");
    expect(page).toContain("useDialogMemoryWrites(");
    // v0.10.3 需求6：头部动作宿主从按钮行换成「…」菜单的数据源（会话头新件渲染菜单）。
    expect(page).toContain("useSessionPluginMenuItems(");
    expect(page).toContain("SessionHeaderBar");
  });
});
