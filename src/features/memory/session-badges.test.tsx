/**
 * 会话头两个徽标（v0.10.0 需求1，MG-10）：记忆徽标的条数、下拉里的前几条与
 * 「管理全部」深链；📌 徽标的条数、灰显与点击；钉住清单变动后自动重读。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { notifyPinsChanged } from "./pin-events";
import { MemoryBadge, PinBadge } from "./session-badges";
import { MemoryBackend, makePinnedItem } from "./__fixtures__/memory-backend";

const invokeMock = vi.fn();
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (...args: unknown[]) => invokeMock(...args),
}));

function install(backend: MemoryBackend) {
  invokeMock.mockReset();
  invokeMock.mockImplementation((command: string, args?: Record<string, unknown>) => {
    try {
      return Promise.resolve(backend.respond(command, args));
    } catch (err) {
      return Promise.reject(err instanceof Error ? err.message : String(err));
    }
  });
}

describe("MemoryBadge", () => {
  let backend: MemoryBackend;

  beforeEach(() => {
    backend = new MemoryBackend();
    install(backend);
  });

  it("标题是「记忆」，显示当前空间（全局 + 项目）的持久记忆条数", async () => {
    backend.seedEntry("用户画像.md");
    backend.seedEntry("客户信息.md");
    backend.seedEntry("部署流程.md", "正文", {}, { scope: "project", projectPath: "/p" });
    render(<MemoryBadge projectPath="/p" />);
    const badge = screen.getByRole("button", { name: "记忆" });
    expect(badge).toHaveAttribute("title", "记忆");
    await waitFor(() => expect(badge).toHaveTextContent("3"));
    expect(backend.lastCall("memory_counts")).toEqual({ projectPath: "/p" });
  });

  it("没有项目时只问全局层", async () => {
    render(<MemoryBadge projectPath={null} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "记忆" })).toHaveTextContent("0"));
    expect(backend.lastCall("memory_counts")).toEqual({});
  });

  it("点开下拉：列前 5 条摘要（全局在前）+「管理全部」，点它跳到管理页的记忆与进化", async () => {
    for (let i = 1; i <= 7; i++) backend.seedEntry(`全局记忆${i}.md`, "正文", { summary: `摘要${i}` });
    backend.seedEntry("项目记忆.md", "正文", { summary: "项目摘要" }, { scope: "project", projectPath: "/p" });
    const onManageNav = vi.fn();
    window.addEventListener("jishu:navigate-manage", onManageNav);

    render(<MemoryBadge projectPath="/p" />);
    await waitFor(() => expect(screen.getByRole("button", { name: "记忆" })).toHaveTextContent("8"));
    fireEvent.click(screen.getByRole("button", { name: "记忆" }));

    expect(backend.lastCall("memory_heads")).toEqual({ projectPath: "/p", limit: 5 });
    expect(await screen.findByText("全局记忆5.md")).toBeInTheDocument();
    expect(screen.queryByText("全局记忆6.md")).toBeNull();
    expect(screen.getByText("共 8 条")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "管理全部" }));
    expect(onManageNav).toHaveBeenCalledTimes(1);
    expect((onManageNav.mock.calls[0][0] as CustomEvent).detail).toEqual({ tab: "memory-evolve" });
    window.removeEventListener("jishu:navigate-manage", onManageNav);
  });

  it("没有任何记忆：下拉里给空态说明", async () => {
    render(<MemoryBadge projectPath={null} />);
    const badge = await screen.findByRole("button", { name: "记忆" });
    await waitFor(() => expect(badge).toHaveTextContent("0"));
    fireEvent.click(badge);
    expect(await screen.findByText("还没有任何记忆")).toBeInTheDocument();
  });
});

describe("PinBadge", () => {
  let backend: MemoryBackend;

  beforeEach(() => {
    backend = new MemoryBackend();
    install(backend);
  });

  it("标题是「钉住内容」；没有钉入时灰显且不带数字", async () => {
    render(<PinBadge sessionId="s1" onOpenPinned={vi.fn()} />);
    await waitFor(() => expect(backend.lastCall("memory_pin_list")).toEqual({ sessionId: "s1" }));
    const badge = screen.getByRole("button", { name: "钉住内容" });
    expect(badge).toHaveAttribute("title", "钉住内容");
    expect(badge).toHaveAttribute("data-pin-badge", "0");
    expect(badge.className).toContain("text-muted-foreground/50");
    expect(badge.textContent).toBe("");
  });

  it("有钉入时显示条数，点击打开钉住页面；清单变动后自动重读", async () => {
    backend.seedPins("s1", [makePinnedItem("p1"), makePinnedItem("p2")]);
    const onOpenPinned = vi.fn();
    render(<PinBadge sessionId="s1" onOpenPinned={onOpenPinned} />);
    const badge = await screen.findByRole("button", { name: "钉住内容" });
    await waitFor(() => expect(badge).toHaveTextContent("2"));
    expect(badge.className).not.toContain("text-muted-foreground/50");

    fireEvent.click(badge);
    expect(onOpenPinned).toHaveBeenCalledTimes(1);

    // 右键钉入了一条 → 徽标重新读条数
    backend.seedPins("s1", [makePinnedItem("p1"), makePinnedItem("p2"), makePinnedItem("p3")]);
    const before = backend.callCount("memory_pin_list");
    notifyPinsChanged("s1");
    await waitFor(() => expect(backend.callCount("memory_pin_list")).toBe(before + 1));
    expect(screen.getByRole("button", { name: "钉住内容" })).toHaveTextContent("3");
  });

  it("超预算时标题带提示", async () => {
    backend.seedPins("s1", [makePinnedItem("big", { content: "大".repeat(4500) })]);
    render(<PinBadge sessionId="s1" onOpenPinned={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "钉住内容" })).toHaveAttribute("title", "钉住内容（已超出预算）"));
  });
});
