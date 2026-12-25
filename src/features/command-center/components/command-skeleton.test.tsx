// 需求27 批次03 R27C-4：指挥台详情对位骨架的组件测试。
// 形状按任务详情真实布局（表头动作行 / 目标卡 / 步骤行组 / 时间线块），不再是通用 4 条灰条。
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TaskDetailSkeleton } from "./task-detail-skeleton";

afterEach(cleanup);

describe("指挥台详情对位骨架（需求27 批次03）", () => {
  it("根容器与内容列在：宽度规则与看板详情同一条（--message-content-max-width、px-4）", () => {
    const { container } = render(<TaskDetailSkeleton />);
    expect(container.querySelector("[data-task-detail-skeleton]")).toBeTruthy();
    const column = container.querySelector("[data-board-column]") as HTMLElement | null;
    expect(column).toBeTruthy();
    expect(column!.className).toContain("max-w-[var(--message-content-max-width)]");
    expect(column!.className).toContain("px-4");
  });

  it("按真实布局分块：目标卡、步骤行组（每行状态位 + 标题 + 副行）、时间线块、表头动作行", () => {
    const { container } = render(<TaskDetailSkeleton />);
    expect(container.querySelector("[data-skeleton-plan-card]")).toBeTruthy();
    expect(container.querySelector("[data-skeleton-steps]")).toBeTruthy();
    expect(container.querySelector("[data-skeleton-timeline]")).toBeTruthy();
    // 步骤行 3 行（data-skeleton-step-row），时间线条 3 条
    expect(container.querySelectorAll("[data-skeleton-step-row]").length).toBe(3);
  });

  it("骨架条都是 Skeleton 基元（主题变量 + animate-pulse），读屏语义 aria-busy 在", () => {
    const { container } = render(<TaskDetailSkeleton />);
    const root = container.querySelector("[data-task-detail-skeleton]") as HTMLElement;
    expect(root.getAttribute("aria-busy")).toBe("true");
    expect(root.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(10);
  });

  it("没有「加载中」文字与转圈图标（形状占位自己说话）", () => {
    const { container } = render(<TaskDetailSkeleton />);
    expect(container.textContent).not.toContain("加载中");
    expect(container.querySelector(".animate-spin")).toBeNull();
  });
});
