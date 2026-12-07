/**
 * 日志中心的面板（v0.10.1 需求1 B5-1，走查 UI-P2-5：800 宽 + 右栏展开时筛选片折成六七行、日志每行只有十来个字）。
 * jsdom 没有布局，这里守结构；真实像素由场景包 `v0101-ui` 的 UL-21 在开发实例上量。
 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import { clearDevLogs, devLog, getDevLogs } from "@/lib/dev-log";
import { DevLogPanel } from "./dev-log-center";

describe("日志中心的面板", () => {
  beforeEach(() => {
    clearDevLogs();
    devLog("ipc", "chat_turn_active", { ms: 12 });
    devLog("runtime", "equip-suggest fallback: install=mount=jishu-cli-guide");
  });
  afterEach(cleanup);

  it("筛选片自己占一块、可以换行，不和计数、按钮挤在同一个横排里；每片 28px 高", () => {
    render(<DevLogPanel />);
    const filters = document.querySelector("[data-dev-log-filters]");
    // 应当红在哪（改动之前）：没有这一块——筛选片挤在计数和按钮之间，右栏窄时只剩一百来像素。
    expect(filters).not.toBeNull();
    const copy = screen.getByRole("button", { name: /复制日志/ });
    const toolbar = copy.closest("[data-dev-log-toolbar]");
    expect(toolbar).not.toBeNull();
    expect(toolbar!.contains(filters)).toBe(false);
    expect(filters!.className).toContain("flex-wrap");
    const chips = within(filters as HTMLElement).getAllByRole("button");
    expect(chips).toHaveLength(10);
    for (const chip of chips) expect(chip.className).toContain("h-(--control-h-sm)");
    // 计数和动作钮的横排里没有筛选片
    expect(within(toolbar as HTMLElement).queryByRole("button", { name: "ipc" })).toBeNull();
  });

  it("日志的正文是一个能整体换行的单元：放得下就接在分类后面，放不下自己起一行占满；不再逐字折", () => {
    render(<DevLogPanel />);
    const entry = document.querySelector("[data-dev-log-entry]");
    // 应当红在哪（改动之前）：没有这个标记，整条是 break-all。
    expect(entry).not.toBeNull();
    expect(entry!.className).toContain("flex-wrap");
    expect(entry!.className).not.toContain("break-all");
    const body = entry!.querySelector("[data-dev-log-body]");
    expect(body).not.toBeNull();
    expect(body!.className).toContain("min-w-[14rem]");
    expect(body!.className).toContain("flex-1");
    expect(body!.className).toContain("break-words");
    expect(body!.className).toContain("whitespace-pre-wrap");
    // 正文和数据都在这一个单元里（以前是两个各自独立的 span）
    const first = getDevLogs()[0];
    expect(body!.textContent).toContain(first.message);
    expect(body!.textContent).toContain(JSON.stringify(first.data));
  });

  it("行为没变：点筛选片照旧筛选，点清空照旧清空", () => {
    render(<DevLogPanel />);
    expect(document.querySelectorAll("[data-dev-log-entry]")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "ipc" }));
    expect(document.querySelectorAll("[data-dev-log-entry]")).toHaveLength(1);
    expect(document.querySelector("[data-dev-log-entry]")!.textContent).toContain("equip-suggest fallback");
    fireEvent.click(screen.getByTitle(i18n.t("devLog.clear")));
    expect(document.querySelectorAll("[data-dev-log-entry]")).toHaveLength(0);
    expect(getDevLogs()).toHaveLength(0);
  });
});
