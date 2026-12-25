/**
 * 「对话记忆」面板的「记忆追踪」块（v0.10.3 需求12）：按会话查注入记录、从新到旧列、
 * 时机文案、点开看条目、第三方智能体的标注；以及「发记忆（注入）不把面板弹开」的断言
 * （确认53——读追踪只是读数据，不得请求面板激活；弹开只认「写记忆 / 钉入」）。
 */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionKernelContext } from "@/features/session-kernel/plugins/types";
import { consumePanelActivation, usePanelActivation } from "@/features/session-kernel/shell/panel-activation";
import { MemoryBackend, makeInjectLog } from "./__fixtures__/memory-backend";
import { DialogMemoryPanelBody } from "./dialog-memory-panel";
import { resetPinEventsForTests } from "./pin-events";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock("@/lib/app-nav", () => ({
  openManagePage: vi.fn(),
}));

let backend: MemoryBackend;
const install = (b: MemoryBackend) =>
  invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => b.respond(cmd, args));

const ctx = (sessionId: string | null): SessionKernelContext =>
  ({ sessionId, sessionMeta: { projectPath: "D:\\p" }, closePanel: vi.fn(), openPanel: vi.fn() } as unknown as SessionKernelContext);

/** 宿主层替身：订阅面板激活性，谁请求弹开都记下来。 */
function ActivationProbe({ opened }: { opened: string[] }) {
  const activation = usePanelActivation();
  useEffect(() => {
    if (!activation) return;
    opened.push(activation.pluginId);
    consumePanelActivation();
  }, [activation, opened]);
  return null;
}

describe("记忆追踪块（对话记忆面板）", () => {
  let opened: string[];
  beforeEach(() => {
    resetPinEventsForTests();
    opened = [];
    backend = new MemoryBackend();
    backend.seedEntry("用户画像.md", "Java 后端开发者。");
    install(backend);
  });
  afterEach(() => resetPinEventsForTests());

  it("从新到旧列每笔：时间、时机文案、带几条；点开看条目、钉住几条、这一块多少字", async () => {
    backend.seedTrace("s1", [
      makeInjectLog({ at: 1_700_000_000_000 + 120_000, timing: "threshold", water_percent: 62, water_source: "usage", entries: ["项目 · 部署.md · 发布步骤"], pinned_count: 2, block_chars: 480, instructions_chars: 62 }),
      makeInjectLog({ at: 1_700_000_000_000, timing: "first", entries: ["全局 · 用户画像.md · Java 后端开发者"], pinned_count: 1, block_chars: 320 }),
    ]);
    function Probe() {
      return (
        <>
          <ActivationProbe opened={opened} />
          <DialogMemoryPanelBody ctx={ctx("s1")} />
        </>
      );
    }
    render(<Probe />);
    expect(await screen.findByTestId("memory-inject-trace")).toBeInTheDocument();
    expect(backend.lastCall("memory_inject_trace_get")).toEqual({ sessionId: "s1" });

    const rows = document.querySelectorAll("[data-memory-trace-row]");
    expect(rows).toHaveLength(2);
    // 新在前：第一行是过线补发那笔
    expect(rows[0]).toHaveAttribute("data-memory-trace-row", String(1_700_000_000_000 + 120_000));
    expect(rows[0]).toHaveTextContent("过线补发");
    expect(rows[0]).toHaveTextContent("带 1 条");
    expect(rows[1]).toHaveTextContent("首轮");
    expect(rows[1]).toHaveTextContent("带 1 条");

    // 默认收起；点开看细节（条目清单、钉住、块体积、指令字数）
    expect(document.querySelector("[data-memory-trace-detail]")).toBeNull();
    fireEvent.click(within(rows[0] as HTMLElement).getByTestId("memory-trace-toggle"));
    const detail = document.querySelector("[data-memory-trace-detail]");
    expect(detail).not.toBeNull();
    expect(detail).toHaveTextContent("项目 · 部署.md · 发布步骤");
    expect(detail).toHaveTextContent("钉住 2 条");
    expect(detail).toHaveTextContent("共 480 字");
    expect(detail).toHaveTextContent("指令 62 字");

    // 读追踪不得请求面板弹开（R12-08：发记忆/读记录都不是弹开的理由）
    expect(opened).toEqual([]);
  });

  it("第三方智能体（agent_id 非 jishu-self）的会话：最老那笔带「只有第一条消息带」标注；内置智能体不带", async () => {
    backend.seedTrace("s1", [
      makeInjectLog({ at: 1_700_000_000_000 + 60_000, timing: "threshold", agent_id: "claude-code" }),
      makeInjectLog({ at: 1_700_000_000_000, timing: "first", agent_id: "claude-code" }),
    ]);
    const first = render(<DialogMemoryPanelBody ctx={ctx("s1")} />);
    await screen.findByTestId("memory-inject-trace");
    let rows = document.querySelectorAll("[data-memory-trace-row]");
    // 标注只在最老那笔（第一笔注入），最新的那笔不带
    expect(within(rows[1] as HTMLElement).queryByTestId("memory-trace-third-party")).not.toBeNull();
    expect(within(rows[1] as HTMLElement).getByTestId("memory-trace-third-party")).toHaveTextContent("这家智能体只有第一条消息带");
    expect(within(rows[0] as HTMLElement).queryByTestId("memory-trace-third-party")).toBeNull();
    first.unmount();

    // 内置智能体：同样的两笔，没有标注
    const builtin = new MemoryBackend();
    builtin.seedTrace("s1", [
      makeInjectLog({ at: 1_700_000_000_000 + 60_000, timing: "threshold", agent_id: "jishu-self" }),
      makeInjectLog({ at: 1_700_000_000_000, timing: "first", agent_id: "jishu-self" }),
    ]);
    install(builtin);
    render(<DialogMemoryPanelBody ctx={ctx("s1")} />);
    await screen.findByTestId("memory-inject-trace");
    rows = document.querySelectorAll("[data-memory-trace-row]");
    expect(document.querySelector("[data-memory-trace-third-party]")).toBeNull();
    expect(rows).toHaveLength(2);
  });

  it("没有记录时空态；没有会话（新对话）不发起查询", async () => {
    const view = render(
      <>
        <ActivationProbe opened={opened} />
        <DialogMemoryPanelBody ctx={ctx(null)} />
      </>,
    );
    await screen.findByTestId("memory-inject-trace");
    expect(screen.getByTestId("memory-inject-trace")).toHaveTextContent("这个会话还没有注入记录");
    expect(backend.callCount("memory_inject_trace_get")).toBe(0);
    expect(opened).toEqual([]);
    view.unmount();

    // 有会话无记录：空态文案
    render(<DialogMemoryPanelBody ctx={ctx("s-empty")} />);
    await screen.findByTestId("memory-inject-trace");
    expect(screen.getByTestId("memory-inject-trace")).toHaveTextContent("这个会话还没有注入记录");
    expect(backend.lastCall("memory_inject_trace_get")).toEqual({ sessionId: "s-empty" });
  });

  it("主会话那一笔（记忆取自任务项目）：展开多一行「记忆取自 …」；普通会话的笔不多这一行", async () => {
    backend.seedTrace("lead-1", [
      makeInjectLog({
        at: 1_700_000_000_000,
        timing: "first",
        agent_id: "jishu-self",
        project_path: "C:\\Users\\me\\.jishu-hub\\command-center\\dispatcher",
        memory_project_path: "D:\\work\\jishu-hub",
        entries: ["项目 · 约定.md · 提交用中文"],
      }),
      makeInjectLog({ at: 1_700_000_000_000 - 60_000, timing: "first", project_path: "D:\\work\\app" }),
    ]);
    render(<DialogMemoryPanelBody ctx={ctx("lead-1")} />);
    await screen.findByTestId("memory-inject-trace");
    const rows = document.querySelectorAll("[data-memory-trace-row]");
    expect(rows).toHaveLength(2);
    // 两笔都收着：展开前没有那一行
    expect(document.querySelector("[data-memory-trace-memory-project]")).toBeNull();
    // 主会话那笔：展开多一行，显示项目目录名、悬停看全路径
    fireEvent.click(within(rows[0] as HTMLElement).getByTestId("memory-trace-toggle"));
    const line = within(rows[0] as HTMLElement).getByTestId("memory-trace-memory-project");
    expect(line).toHaveTextContent("记忆取自 jishu-hub");
    expect(line).toHaveAttribute("title", "D:\\work\\jishu-hub");
    expect(within(rows[0] as HTMLElement).getByText("项目 · 约定.md · 提交用中文")).toBeInTheDocument();
    // 普通会话那笔（没有 memory_project_path）：展开也不多这一行
    fireEvent.click(within(rows[1] as HTMLElement).getByTestId("memory-trace-toggle"));
    expect(within(rows[1] as HTMLElement).queryByTestId("memory-trace-memory-project")).toBeNull();
    expect(within(rows[1] as HTMLElement).getByText("全局 · 用户画像.md · Java 后端开发者")).toBeInTheDocument();
  });

  it("主会话的记忆集合（批次03）：展开显示「记忆取自 A、B」与带法（全集合 / 只补新加入的项目），时机「新项目加入后补充」有文案", async () => {
    backend.seedTrace("lead-set", [
      makeInjectLog({
        at: 1_700_000_000_000 + 240_000,
        timing: "threshold",
        agent_id: "jishu-self",
        project_path: "C:\\Users\\me\\.jishu-hub\\command-center\\dispatcher",
        memory_project_path: "D:\\work\\jishu-hub",
        memory_projects: ["D:\\work\\jishu-hub", "D:\\work\\alpha"],
        memory_mode: "full",
        entries: ["项目 jishu-hub · 约定.md · 提交用中文", "项目 alpha · 部署.md · 发布步骤"],
      }),
      makeInjectLog({
        at: 1_700_000_000_000 + 120_000,
        timing: "incremental",
        agent_id: "jishu-self",
        project_path: "C:\\Users\\me\\.jishu-hub\\command-center\\dispatcher",
        memory_project_path: "D:\\work\\alpha",
        memory_projects: ["D:\\work\\alpha"],
        memory_mode: "incremental",
        entries: ["项目 · 部署.md · 发布步骤"],
      }),
      makeInjectLog({
        at: 1_700_000_000_000,
        timing: "first",
        agent_id: "jishu-self",
        project_path: "C:\\Users\\me\\.jishu-hub\\command-center\\dispatcher",
        memory_projects: ["D:\\work\\jishu-hub"],
        memory_mode: "full",
        entries: ["项目 · 约定.md · 提交用中文"],
      }),
    ]);
    render(<DialogMemoryPanelBody ctx={ctx("lead-set")} />);
    await screen.findByTestId("memory-inject-trace");
    const rows = document.querySelectorAll("[data-memory-trace-row]");
    expect(rows).toHaveLength(3);
    // 时机文案：新项目加入后补充
    expect(rows[1]).toHaveTextContent("新项目加入后补充");
    // 过线那一笔：全集合——两个项目都列、带法「全集合」，悬停看全部路径
    fireEvent.click(within(rows[0] as HTMLElement).getByTestId("memory-trace-toggle"));
    const full = within(rows[0] as HTMLElement).getByTestId("memory-trace-memory-project");
    expect(full).toHaveTextContent("记忆取自 jishu-hub、alpha");
    expect(full).toHaveAttribute("title", "D:\\work\\jishu-hub\nD:\\work\\alpha");
    expect(within(rows[0] as HTMLElement).getByTestId("memory-trace-memory-mode")).toHaveTextContent("全集合");
    // 补充那一笔：只列新加入的、带法「只补新加入的项目」
    fireEvent.click(within(rows[1] as HTMLElement).getByTestId("memory-trace-toggle"));
    const inc = within(rows[1] as HTMLElement).getByTestId("memory-trace-memory-project");
    expect(inc).toHaveTextContent("记忆取自 alpha");
    expect(within(rows[1] as HTMLElement).getByTestId("memory-trace-memory-mode")).toHaveTextContent("只补新加入的项目");
    // 首轮那一笔只有一个项目：也列、带法「全集合」
    fireEvent.click(within(rows[2] as HTMLElement).getByTestId("memory-trace-toggle"));
    expect(within(rows[2] as HTMLElement).getByTestId("memory-trace-memory-project")).toHaveTextContent("记忆取自 jishu-hub · 全集合");
  });
});
