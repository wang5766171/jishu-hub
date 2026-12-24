// 需求27 批次01 R27-3：会话骨架件——形状、覆盖层淡出卸载、reduced-motion 契约。
// 组件本身是本批新增的（src/components/sessions/session-skeleton.tsx）；
// reduced-motion 沿用 index.css 的全站规则（需求25 先例），这里按源码契约守。
import { act, cleanup, render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionHeaderSkeleton, SessionMessagesSkeleton, SessionSkeletonOverlay } from "./session-skeleton";

const read = (relative: string) => readFileSync(resolve(process.cwd(), relative), "utf8");

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("SessionMessagesSkeleton（消息区骨架行）", () => {
  it("助手条在左、用户条在右：行数、对齐和真实消息列的落位大致对得上", () => {
    const { container } = render(<SessionMessagesSkeleton />);
    const root = container.querySelector("[data-session-messages-skeleton]");
    expect(root, "骨架根节点要有 data-session-messages-skeleton").not.toBeNull();
    const assistants = container.querySelectorAll("[data-skeleton-row-assistant]");
    const users = container.querySelectorAll("[data-skeleton-row-user]");
    expect(assistants.length).toBeGreaterThanOrEqual(3);
    expect(users.length).toBeGreaterThanOrEqual(2);
    // 用户行右对齐（真实用户气泡 justify-end、max-w-[70%]，user-bubble.ts）
    for (const row of users) expect(row.className).toContain("justify-end");
    for (const row of assistants) expect(row.className).not.toContain("justify-end");
  });

  it("灰条用 animate-pulse 呼吸（微光动效）、颜色走主题变量（不写死颜色）", () => {
    const { container } = render(<SessionMessagesSkeleton />);
    const bars = container.querySelectorAll("[data-session-messages-skeleton] .animate-pulse");
    expect(bars.length).toBeGreaterThan(0);
    for (const bar of bars) {
      expect(bar.className).not.toMatch(/#[0-9a-fA-F]{3,8}|text-\[/);
    }
  });
});

describe("SessionHeaderSkeleton（头部骨架）", () => {
  it("44px 一条 + 标题灰条：和会话头的形状大致对得上", () => {
    const { container } = render(<SessionHeaderSkeleton />);
    const root = container.querySelector("[data-session-header-skeleton]");
    expect(root, "头部骨架要有 data-session-header-skeleton").not.toBeNull();
    expect(root!.className).toContain("h-[44px]");
    expect(root!.querySelector(".animate-pulse")).not.toBeNull();
  });
});

describe("SessionSkeletonOverlay（覆盖层：骨架期盖住、内容就绪淡出）", () => {
  it("active=false：不渲染", () => {
    const { container } = render(<SessionSkeletonOverlay active={false} />);
    expect(container.querySelector("[data-session-skeleton-overlay]")).toBeNull();
  });

  it("active=true：渲染覆盖层（含消息骨架行）", () => {
    const { container } = render(<SessionSkeletonOverlay active={true} />);
    expect(container.querySelector("[data-session-skeleton-overlay]")).not.toBeNull();
    expect(container.querySelector("[data-session-messages-skeleton]")).not.toBeNull();
  });

  it("active 翻 false：先以透明度 0 挂着淡出（内容下层已就位），淡出窗口过了才卸载——交叉溶解、不闪空", () => {
    const { container, rerender } = render(<SessionSkeletonOverlay active={true} />);
    rerender(<SessionSkeletonOverlay active={false} />);
    const overlay = container.querySelector("[data-session-skeleton-overlay]");
    expect(overlay, "淡出期间仍挂着（盖住内容交叉溶解）").not.toBeNull();
    expect(overlay!.className).toContain("opacity-0");
    expect(overlay!.className).toContain("transition-opacity");
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(container.querySelector("[data-session-skeleton-overlay]"), "淡出窗口结束后卸载").toBeNull();
  });

  it("淡出途中又翻回 true：取消卸载、恢复不透明（骨架继续盖着）", () => {
    const { container, rerender } = render(<SessionSkeletonOverlay active={true} />);
    rerender(<SessionSkeletonOverlay active={false} />);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    rerender(<SessionSkeletonOverlay active={true} />);
    act(() => {
      vi.advanceTimersByTime(600);
    });
    const overlay = container.querySelector("[data-session-skeleton-overlay]");
    expect(overlay, "翻回 true 后不再卸载").not.toBeNull();
    expect(overlay!.className).not.toContain("opacity-0");
  });
});

describe("reduced-motion 契约（沿用需求25 的既有规则）", () => {
  it("index.css 的全站 prefers-reduced-motion 规则在（动画压停，骨架静止可见）", () => {
    const css = read("src/index.css");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toMatch(/animation-duration:\s*0\.01ms/);
  });

  it("骨架件不另写动画（全靠 Skeleton 基元的 animate-pulse + 全站规则），不新引依赖（只引 react 与内部模块）", () => {
    const source = read("src/components/sessions/session-skeleton.tsx");
    expect(source).not.toMatch(/@keyframes|animation:/);
    const importSpecs = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
    expect(importSpecs.length, "有依赖可查").toBeGreaterThan(0);
    for (const spec of importSpecs) {
      expect(spec === "react" || spec.startsWith("@/"), `依赖 ${spec} 应为 react 或内部模块（不新引依赖）`).toBe(true);
    }
  });
});
