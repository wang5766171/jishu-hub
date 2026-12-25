// 需求27 批次04 R27D-1 / R27D-2：启动单一连续加载页的组件测试与源码契约。
// 组件：首帧 = 最终布局——真实 TitleBar、标题栏左区宽度从第一帧就是最终值、侧栏列用真实宽度令牌、
//       内容列复用批次01 会话骨架件。
// 契约：A 段门画壳骨架；B 段聊天分支画主区骨架（不再画 null）；整窗骨架覆盖层退役、全库无残留；
//       启动判定时序零改动；Suspense fallback 保留。
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
// TitleBar 用 useTheme / useTranslation：与真实应用同层（ThemeProvider + 全局 i18n）
import { ThemeProvider } from "@/hooks/use-theme";
import "@/i18n";
import { AppBootContentSkeleton, AppBootSkeleton, ChatMainSkeleton } from "./app-boot-skeleton";

afterEach(() => {
  cleanup();
  // 壳骨架向根元素写的窗框融合变量要清掉，别漏到下一个用例
  document.documentElement.style.removeProperty("--titlebar-left-w");
  delete document.documentElement.dataset.leftColSurface;
  delete document.documentElement.dataset.leftColStage;
});

describe("启动单一连续加载页（需求27 批次04）· 组件", () => {
  it("AppBootSkeleton 首帧 = 最终布局：渲染真实 TitleBar（[data-titlebar] 在壳内）+ 主区骨架 + 底条", () => {
    const { container } = render(<ThemeProvider><AppBootSkeleton /></ThemeProvider>);
    const root = container.querySelector("[data-app-boot-skeleton]");
    expect(root).toBeTruthy();
    // 真实标题栏组件：TitleBar 渲染 [data-titlebar]（h-(--titlebar-h)），不是自制的灰条
    const header = root!.querySelector("[data-titlebar]");
    expect(header).toBeTruthy();
    expect(header!.className).toContain("h-(--titlebar-h)");
    // 主区骨架与底条在
    expect(root!.querySelector("[data-chat-main-skeleton]")).toBeTruthy();
    expect(root!.querySelector('[data-slot="skeleton"]')).toBeTruthy();
  });

  it("标题栏左区宽度从第一帧就是最终值：主区骨架上报 --titlebar-left-w = var(--sidebar-width)、surface=sidebar（壳骨架内含它，两段交接不空窗）", () => {
    render(<ThemeProvider><AppBootSkeleton /></ThemeProvider>);
    expect(document.documentElement.style.getPropertyValue("--titlebar-left-w")).toBe("var(--sidebar-width)");
    expect(document.documentElement.dataset.leftColSurface).toBe("sidebar");
    expect(document.documentElement.dataset.leftColStage).toBe("expanded");
    cleanup();
    // 读盘期（真实壳已挂、ChatPage 未挂）内容区的同一份骨架也报——变量不空窗
    render(<ThemeProvider><ChatMainSkeleton /></ThemeProvider>);
    expect(document.documentElement.style.getPropertyValue("--titlebar-left-w")).toBe("var(--sidebar-width)");
  });

  it("ChatMainSkeleton：侧栏列用真实宽度令牌 w-(--sidebar-width)（与 workspace-sidebar 同一令牌），内容列复用批次01 会话骨架件", () => {
    const { container } = render(<ChatMainSkeleton />);
    const root = container.querySelector("[data-chat-main-skeleton]") as HTMLElement;
    expect(root).toBeTruthy();
    const sidebar = root.querySelector("[data-chat-sidebar-skeleton]") as HTMLElement;
    expect(sidebar.className).toContain("w-(--sidebar-width)");
    // 内容列：批次01 的会话头骨架（44px）与消息列骨架（同一批组件，路由挂上后无缝接管）
    expect(root.querySelector("[data-session-header-skeleton]")).toBeTruthy();
    expect(root.querySelector("[data-session-messages-skeleton]")).toBeTruthy();
  });

  it("不新引依赖（只允许 react + 仓库内部导入）；reduced-motion 全站压停规则仍在 index.css（同批次01/03 先例）", () => {
    const source = readFileSync(join(__dirname, "app-boot-skeleton.tsx"), "utf8");
    const imports = [...source.matchAll(/^import .*?from ["']([^"']+)["'];?$/gm)].map((m) => m[1]);
    for (const spec of imports) {
      expect(
        ["react", "@/components/ui/skeleton", "@/lib/utils", "@/components/titlebar/title-bar", "@/components/titlebar/left-column", "@/components/sessions/session-skeleton"].some(
          (ok) => spec === ok,
        ),
      ).toBe(true);
    }
    const css = readFileSync(join(__dirname, "..", "index.css"), "utf8");
    expect(css).toMatch(/prefers-reduced-motion/);
  });

  it("Suspense fallback 内容区骨架保留（懒块加载期内容区级占位，不整窗）", () => {
    const { container } = render(<AppBootContentSkeleton />);
    expect(container.querySelector("[data-app-content-skeleton]")).toBeTruthy();
  });
});

describe("启动单一连续加载页（需求27 批次04）· app.tsx 接线契约", () => {
  const appSource = readFileSync(join(__dirname, "..", "app.tsx"), "utf8");

  it("A 段（onboarded 查询期）：第一帧画壳骨架（真实布局），不再空白", () => {
    expect(appSource).toContain("if (onboarded === null) {");
    expect(appSource).toMatch(/onboarded === null[\s\S]{0,220}?return <AppBootSkeleton \/>;/);
  });

  it("B 段（首启读盘期）：聊天分支「还没落在项目上」画主区骨架（与壳骨架同一副），不再画 null、不再整窗盖骨架", () => {
    expect(appSource).toContain("<ChatMainSkeleton />");
    // 整窗骨架覆盖层退役：组件删除、app.tsx 无引用
    expect(appSource).not.toContain("AppBootSkeletonOverlay");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "i18n" || name.startsWith(".")) continue;
        const full = join(dir, name);
        const st = statSync(full);
        if (st.isDirectory()) walk(full);
        else if (/\.(tsx?|ts)$/.test(name) && !name.includes(".test.")) {
          const text = readFileSync(full, "utf8");
          if (text.includes("AppBootSkeletonOverlay") || text.includes("LoadingOverlay")) offenders.push(full);
        }
      }
    };
    walk(join(__dirname, ".."));
    expect(offenders).toEqual([]);
  });

  it("启动判定时序零改动：onboarded 门、blockingLoading 判定、ChatPageGate、scan_projects、Suspense fallback 原样", () => {
    expect(appSource).toContain("const blockingLoading = loading || landingOnProject || (projectSessionsLoading && !chatPageMounted);");
    expect(appSource).toContain("const chatPageSettled = currentProject !== null && chatPageMounted;");
    expect(appSource).toContain("function ChatPageGate");
    expect(appSource).toContain('useInvoke<Project[]>("scan_projects")');
    // 懒块 fallback 按区域给：会话页 = 主区骨架（ChatPage 代码块加载期间布局不消失），其余 = 内容区骨架
    expect(appSource).toMatch(/<Suspense fallback=\{currentPage === "chat" \? <ChatMainSkeleton \/> : <AppBootContentSkeleton \/>\}>/);
    // IPC 发出时机不变：AppContent 仍只在 onboarded 落定后挂（门在 AppContentWrapper 里早退）
    expect(appSource).toMatch(/if \(onboarded === null\) \{[\s\S]{0,220}?return <AppBootSkeleton \/>;[\s\S]{0,80}?\}\s*\n\s*if \(!onboarded\) \{/);
  });
});
