/**
 * 会话页里的三样东西（v0.10.1 需求6 二段 H5 / H8 / H11）：会话头的切换入口、折叠组头、切换说明卡。
 * 对照测试清单 B01-CG-1（切换入口）、B01-CG-3（折叠组）、B01-CG-11（说明卡）的组件层。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HandoffGroupHeader, HandoffSwitchCard, formatSegmentTime } from "./handoff-group";
import { HandoffSwitcher, handoffCandidateReason, type HandoffCandidate } from "./handoff-switcher";
import type { HandoffSegment, HandoffSession } from "../types";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock("@/agents/AgentLogo", () => ({
  AgentLogo: ({ agentId }: { agentId: string }) => <span data-agent-logo={agentId} />,
}));

const T0 = new Date(2026, 0, 2, 20, 10, 0).getTime();
const T1 = new Date(2026, 0, 2, 20, 40, 0).getTime();
const T2 = new Date(2026, 0, 2, 14, 32, 0).getTime();

const segment = (index: number, agent: string, extra: Partial<HandoffSegment> = {}): HandoffSegment => ({
  index,
  agent_id: agent,
  session_key: `s-${index}`,
  pending: false,
  start_at: T0,
  end_at: T1,
  start_index: 0,
  end_index: 4,
  switch_at: index === 0 ? null : T2,
  switched_from: index === 0 ? null : "a",
  reason: null,
  handoff_pending: false,
  handoff_text: index === 0 ? null : "【接力说明】\n到这一刻为止的情况",
  record_path: index === 0 ? null : "D:/hub/handoffs/h1-1.md",
  record_chars: index === 0 ? null : 2048,
  status: null,
  result_summary: null,
  turns: 10,
  ...extra,
});

const handoff = (segments: HandoffSegment[]): HandoffSession => ({
  id: "h1",
  project_path: "D:/p",
  project_encoded: "--D--p--",
  title: "登录功能",
  current_agent_id: segments[segments.length - 1].agent_id,
  origin: { kind: "conversation" },
  created_at: T0,
  updated_at: T2,
  segments,
});

const candidates: HandoffCandidate[] = [
  { id: "a", label: "Claude Code", current: true, usable: true, unusableReason: null, usedBefore: false },
  { id: "b", label: "Jishu Agent", current: false, usable: true, unusableReason: null, usedBefore: false },
  { id: "x", label: "没装的", current: false, usable: false, unusableReason: "notInstalled", usedBefore: true },
  { id: "c", label: "走命令行的", current: false, usable: false, unusableReason: "notForTasks", usedBefore: false },
];

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
});

afterEach(() => cleanup());

describe("切换入口（H5）", () => {
  it("B01-CG-1：点开直接选，没有要填的东西；当前那家标「当前」不可选；不能用的置灰写原因", () => {
    const onSelect = vi.fn();
    render(<HandoffSwitcher currentId="a" currentLabel="Claude Code" candidates={candidates} disabled={false} disabledHint="" onSelect={onSelect} />);
    const trigger = screen.getByRole("button", { name: "切换智能体" });
    expect(trigger).toHaveAttribute("data-handoff-switcher", "a");
    expect(trigger).not.toBeDisabled();
    // 面板还没开。
    expect(document.querySelector("[data-handoff-menu]")).toBeNull();
    fireEvent.click(trigger);
    const menu = document.querySelector("[data-handoff-menu]") as HTMLElement;
    expect(menu).not.toBeNull();
    expect(Array.from(menu.querySelectorAll("[data-handoff-option]")).map((el) => el.getAttribute("data-handoff-option"))).toEqual(["a", "b", "x", "c"]);
    // 没有任何输入框：没有要填的东西（决策清单 D5）。
    expect(menu.querySelectorAll("input, textarea, select")).toHaveLength(0);
    expect(menu.querySelector('[data-handoff-option="a"]')?.getAttribute("aria-disabled")).toBe("true");
    expect(menu.querySelector('[data-handoff-option="a"]')?.textContent).toContain("当前");
    expect(menu.querySelector('[data-handoff-option="x"]')?.textContent).toContain("还没有安装");
    expect(menu.querySelector('[data-handoff-option="x"]')?.textContent).toContain("之前用过");
    expect(menu.querySelector('[data-handoff-option="c"]')?.textContent).toContain("任务里不能用");
    // 选能用的那家：交给外面；面板收起。
    fireEvent.click(menu.querySelector('[data-handoff-option="b"]') as HTMLElement);
    expect(onSelect).toHaveBeenCalledWith("b");
    expect(document.querySelector("[data-handoff-menu]")).toBeNull();
  });

  it("当前那家、不能用的点了没有反应", () => {
    const onSelect = vi.fn();
    render(<HandoffSwitcher currentId="a" currentLabel="Claude Code" candidates={candidates} disabled={false} disabledHint="" onSelect={onSelect} />);
    fireEvent.click(screen.getByRole("button", { name: "切换智能体" }));
    const menu = document.querySelector("[data-handoff-menu]") as HTMLElement;
    fireEvent.click(menu.querySelector('[data-handoff-option="a"]') as HTMLElement);
    fireEvent.click(menu.querySelector('[data-handoff-option="x"]') as HTMLElement);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("E33：正在回复时置灰，提示先等这一轮结束或先停止", () => {
    render(<HandoffSwitcher currentId="a" currentLabel="Claude Code" candidates={candidates} disabled disabledHint="正在回复，先等这一轮结束或先停止再切换" onSelect={vi.fn()} />);
    const trigger = screen.getByRole("button", { name: "切换智能体" });
    expect(trigger).toBeDisabled();
    expect(trigger).toHaveAttribute("title", "正在回复，先等这一轮结束或先停止再切换");
    fireEvent.click(trigger);
    expect(document.querySelector("[data-handoff-menu]")).toBeNull();
  });

  it("Esc 关掉面板", () => {
    render(<HandoffSwitcher currentId="a" currentLabel="Claude Code" candidates={candidates} disabled={false} disabledHint="" onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "切换智能体" }));
    expect(document.querySelector("[data-handoff-menu]")).not.toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector("[data-handoff-menu]")).toBeNull();
    expect(handoffCandidateReason("notInstalled", (key) => key)).toBe("sessionHandoff.reason.notInstalled");
    expect(handoffCandidateReason(null, (key) => key)).toBeNull();
  });
});

describe("折叠组头（H8）", () => {
  it("B01-CG-3：组头写智能体、轮数、时间；点它展开 / 收起；有「在它里面查看原始会话」", () => {
    const onToggle = vi.fn();
    const onOpenOriginal = vi.fn();
    const { container, rerender } = render(
      <HandoffGroupHeader segment={segment(0, "a")} agentLabel="Claude Code" collapsed onToggle={onToggle} onOpenOriginal={onOpenOriginal} />,
    );
    const head = container.querySelector('[data-handoff-group="0"]') as HTMLElement;
    expect(head.getAttribute("data-handoff-collapsed")).toBe("true");
    expect(head.textContent).toContain("Claude Code");
    expect(head.querySelector("[data-handoff-group-meta]")?.textContent).toBe("· 10 轮 · 20:10 – 20:40");
    const toggle = head.querySelector('[data-handoff-toggle="0"]') as HTMLElement;
    expect(toggle).toHaveAttribute("title", "展开这一段");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledTimes(1);
    const open = screen.getByRole("button", { name: "在它里面查看原始会话" });
    fireEvent.click(open);
    expect(onOpenOriginal).toHaveBeenCalledTimes(1);
    rerender(
      <HandoffGroupHeader segment={segment(0, "a")} agentLabel="Claude Code" collapsed={false} onToggle={onToggle} onOpenOriginal={onOpenOriginal} />,
    );
    expect(head.getAttribute("data-handoff-collapsed")).toBe("false");
    expect(toggle).toHaveAttribute("title", "收起这一段");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
  });

  it("时间的写法：有头有尾 / 没有尾", () => {
    expect(formatSegmentTime(T0, T1)).toBe("20:10 – 20:40");
    expect(formatSegmentTime(T0, null)).toBe("20:10");
  });

  it("读不出来的段（D3）：组头上带一句「现在读不出来、该怎么做」的提示，收着和展开都在", () => {
    const onToggle = vi.fn();
    const { container, rerender } = render(
      <HandoffGroupHeader segment={segment(0, "a")} agentLabel="Claude Code" collapsed onToggle={onToggle} onOpenOriginal={vi.fn()} error="会话文件读不出来：sa" />,
    );
    const head = container.querySelector('[data-handoff-group="0"]') as HTMLElement;
    const note = head.querySelector("[data-handoff-group-error]");
    expect(note, "折叠着的组头也要有提示（修前整组凭空消失）").not.toBeNull();
    expect(note?.textContent).toContain("读不出来");
    rerender(
      <HandoffGroupHeader segment={segment(0, "a")} agentLabel="Claude Code" collapsed={false} onToggle={onToggle} onOpenOriginal={vi.fn()} error="会话文件读不出来：sa" />,
    );
    expect(head.querySelector("[data-handoff-group-error]")).not.toBeNull();
    // 没有原因的段不出这一句。
    rerender(
      <HandoffGroupHeader segment={segment(0, "a")} agentLabel="Claude Code" collapsed={false} onToggle={onToggle} onOpenOriginal={vi.fn()} />,
    );
    expect(head.querySelector("[data-handoff-group-error]")).toBeNull();
  });
});

describe("切换说明卡（H11）", () => {
  it("B01-CG-11：收起时一行「已从谁 切到谁 · 时间」；点开是那次的接力内容原文和记录文件", async () => {
    const to = segment(1, "b");
    const { container } = render(
      <HandoffSwitchCard segment={to} handoff={handoff([segment(0, "a"), to])} fromLabel="Claude Code" toLabel="Jishu Agent" />,
    );
    const card = container.querySelector("[data-handoff-card]") as HTMLElement;
    expect(card.getAttribute("data-handoff-card-open")).toBe("false");
    expect(card.querySelector("[data-handoff-card-line]")?.textContent).toBe("已从 Claude Code 切到 Jishu Agent · 14:32");
    expect(card.querySelector("[data-handoff-card-content]")).toBeNull();
    fireEvent.click(card.querySelector("[data-handoff-card-toggle]") as HTMLElement);
    expect(card.getAttribute("data-handoff-card-open")).toBe("true");
    expect(card.querySelector("[data-handoff-card-content]")?.textContent).toBe("【接力说明】\n到这一刻为止的情况");
    expect(card.textContent).toContain("D:/hub/handoffs/h1-1.md");
    const reveal = screen.getByRole("button", { name: "打开会话记录文件所在位置" });
    fireEvent.click(reveal);
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("reveal_in_file_manager", { path: "D:/hub/handoffs/h1-1.md" }));
  });

  it("切回去的说法不同", () => {
    const back = segment(2, "a", { start_index: 4, switched_from: "b", start_at: T2 });
    const { container } = render(
      <HandoffSwitchCard segment={back} handoff={handoff([segment(0, "a"), segment(1, "b"), back])} fromLabel="Jishu Agent" toLabel="Claude Code" />,
    );
    expect(container.querySelector("[data-handoff-card-line]")?.textContent).toBe("已从 Jishu Agent 切回 Claude Code · 14:32");
  });
});
