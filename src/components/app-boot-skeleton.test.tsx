// 需求27 批次03 R27C-1 / R27C-2：启动首屏骨架的组件测试与源码契约。
// 组件：AppBootSkeleton 主布局形状、覆盖层淡出 / 卸载 / 途中翻回取消（fake timers）。
// 契约：app.tsx 三段接线（onboarded 期画骨架 / blockingLoading 挂覆盖层 / Suspense fallback
// 不再是 LoadingOverlay）；全库不再引用 LoadingOverlay（加载框退役）。
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppBootContentSkeleton, AppBootSkeleton, AppBootSkeletonOverlay } from "./app-boot-skeleton";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("启动首屏骨架（需求27 批次03）· 组件", () => {
  it("AppBootSkeleton 按主布局画：标题栏条 + 侧栏几条 + 内容区 + 底部状态条", () => {
    const { container } = render(<AppBootSkeleton />);
    const root = container.querySelector("[data-app-boot-skeleton]");
    expect(root).toBeTruthy();
    // 形状基元：骨架条来自 Skeleton（data-slot="skeleton"）
    expect(root!.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(8);
  });

  it("AppBootContentSkeleton 是内容列形状（懒块 Suspense fallback 用）", () => {
    const { container } = render(<AppBootContentSkeleton />);
    expect(container.querySelector("[data-app-content-skeleton]")).toBeTruthy();
  });

  it("覆盖层：active 时渲染；翻 false 先淡出（仍挂载、opacity-0），淡出窗口过了才卸载", async () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<AppBootSkeletonOverlay active />);
    expect(container.querySelector("[data-app-boot-overlay]")).toBeTruthy();
    await act(async () => {
      rerender(<AppBootSkeletonOverlay active={false} />);
    });
    // 淡出期间仍挂载（交叉溶解：真实界面在下层显现）、透明度到 0
    const overlay = container.querySelector("[data-app-boot-overlay]") as HTMLElement | null;
    expect(overlay).toBeTruthy();
    expect(overlay!.className).toContain("opacity-0");
    // 淡出窗口（240ms + 余量）过了才卸载
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(container.querySelector("[data-app-boot-overlay]")).toBeNull();
  });

  it("淡出途中翻回 true：取消卸载、恢复不透明（等待期再次阻塞时不闪断）", async () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<AppBootSkeletonOverlay active />);
    await act(async () => {
      rerender(<AppBootSkeletonOverlay active={false} />);
    });
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    await act(async () => {
      rerender(<AppBootSkeletonOverlay active={true} />);
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    const overlay = container.querySelector("[data-app-boot-overlay]") as HTMLElement | null;
    expect(overlay).toBeTruthy();
    expect(overlay!.className).toContain("opacity-100");
  });

  it("不新引依赖（只允许 react + 内部导入）；reduced-motion 全站压停规则仍在 index.css（同批次01 先例）", () => {
    const source = readFileSync(join(__dirname, "app-boot-skeleton.tsx"), "utf8");
    const imports = [...source.matchAll(/^import .*?from ["']([^"']+)["'];?$/gm)].map((m) => m[1]);
    for (const spec of imports) {
      expect(["react", "@/components/ui/skeleton", "@/lib/utils"].some((ok) => spec === ok)).toBe(true);
    }
    const css = readFileSync(join(__dirname, "..", "index.css"), "utf8");
    expect(css).toMatch(/prefers-reduced-motion/);
  });
});

describe("启动首屏骨架（需求27 批次03）· app.tsx 接线契约", () => {
  const appSource = readFileSync(join(__dirname, "..", "app.tsx"), "utf8");

  it("onboarded 查询期画主布局骨架，不再整窗空白", () => {
    expect(appSource).toContain("if (onboarded === null) {");
    expect(appSource).toMatch(/onboarded === null[\s\S]{0,200}?return <AppBootSkeleton \/>;/);
  });

  it("首启读盘期挂覆盖层（active={blockingLoading}），就绪后由覆盖层自己淡出", () => {
    expect(appSource).toContain("<AppBootSkeletonOverlay active={blockingLoading} />");
  });

  it("懒块加载的 Suspense fallback 是内容区骨架，不再是全屏加载框", () => {
    expect(appSource).toMatch(/<Suspense fallback=\{<AppBootContentSkeleton \/>\}>/);
  });

  it("加载框退役：LoadingOverlay 组件删除、全库（非测试）无残留引用", () => {
    expect(appSource).not.toContain("LoadingOverlay");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "i18n" || name.startsWith(".")) continue;
        const full = join(dir, name);
        const st = statSync(full);
        if (st.isDirectory()) walk(full);
        else if (/\.(tsx?|ts)$/.test(name) && !name.includes(".test.")) {
          const text = readFileSync(full, "utf8");
          if (text.includes("LoadingOverlay")) offenders.push(full);
        }
      }
    };
    walk(join(__dirname, ".."));
    expect(offenders).toEqual([]);
  });

  it("启动判定时序零改动：blockingLoading / ChatPageGate / scan_projects 仍在原样", () => {
    expect(appSource).toContain("const blockingLoading = loading || landingOnProject || (projectSessionsLoading && !chatPageMounted);");
    expect(appSource).toContain("function ChatPageGate");
    expect(appSource).toContain('useInvoke<Project[]>("scan_projects")');
  });
});
