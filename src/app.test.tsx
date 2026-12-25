/**
 * 应用层「从哪来回哪去」（设置页的「返回」）：进设置页之前停在哪个顶级区域（会话工作区 / 任务指挥台），
 * 返回就回哪去。记录与回跳的逻辑在 app.tsx 的 pageBeforeManage，此前只有真机用例 UL-35 盯着——
 * 这里渲染整个 App（重页面与全局浮层用替身），从指挥台进设置再返回要回指挥台、从会话工作区进设置
 * 再返回要回工作区；把记录逻辑拿掉，两条断言都会红。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import App from "./app";

// jsdom 没实现 matchMedia（应用根上有消费方）；给个最小替身，查询恒不匹配。
if (typeof window.matchMedia !== "function") {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
  useInvoke: () => ({ data: null, loading: false, error: null, refetch: async () => ({ data: null }) }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.0.0-test" }));

// 三个顶级区域的重页面用替身：这里测的是应用层记的「来处」与回跳，不是各页自己的内容。
vi.mock("@/pages/chat-page", () => ({ ChatPage: () => <div data-testid="page-chat" /> }));
vi.mock("@/pages/command-center-page", () => ({
  CommandCenterPage: ({ onBack }: { onBack: () => void }) => (
    <div data-testid="page-command">
      <button data-testid="command-back" onClick={onBack} />
    </div>
  ),
}));
vi.mock("@/pages/manage-page", () => ({
  ManagePage: ({ onBack, backTo }: { onBack: () => void; backTo: string }) => (
    <div data-testid="page-manage" data-back-to={backTo}>
      <button data-testid="manage-back" onClick={onBack} />
    </div>
  ),
}));
// 标题栏替身只留导航钮：进设置 / 回指挥台 / 回会话工作区。
vi.mock("@/components/titlebar/title-bar", () => ({
  TitleBar: ({ onNavigate }: { onNavigate: (page: "chat" | "command" | "manage") => void }) => (
    <div data-testid="titlebar">
      <button data-testid="nav-manage" onClick={() => onNavigate("manage")} />
      <button data-testid="nav-command" onClick={() => onNavigate("command")} />
      <button data-testid="nav-chat" onClick={() => onNavigate("chat")} />
    </div>
  ),
}));
vi.mock("@/features/command-center/components/task-bar", () => ({ CommandTaskBar: () => null }));
// 全局浮层与启动桥各自的逻辑不在本用例范围，替成空。
vi.mock("@/components/migration-overlay", () => ({ MigrationOverlay: () => null }));
vi.mock("@/features/window-lifecycle/window-lifecycle-guard", () => ({ WindowLifecycleGuard: () => null }));
vi.mock("@/features/window-lifecycle/language-sync", () => ({ LanguageSync: () => null }));
vi.mock("@/features/equipment/guide-card", () => ({
  InstallGuideHost: () => null,
  setInstallGuideActions: () => {},
  takePendingNavigateConfig: () => null,
}));
vi.mock("@/components/agent-runtime-banner", () => ({ AgentRuntimeBanner: () => null }));
vi.mock("@/features/session-kernel/plugins/mounts/app-overlay-host", () => ({ AppOverlayHost: () => null }));
vi.mock("@/components/sidebar/web-panel", () => ({ WebPanelLayer: () => null, openWebPanel: () => {} }));
vi.mock("@/components/command-palette", () => ({ CommandPalette: () => null }));
vi.mock("@/components/selection-context-menu", () => ({ SelectionContextMenu: () => null }));
vi.mock("@/components/pi-extension-import-card", () => ({ PiExtensionImportCard: () => null }));
vi.mock("@/components/hybrid-install-confirmation", () => ({
  CliPluginChangeCard: () => null,
  HybridInstallConfirmation: () => null,
}));
vi.mock("@/features/session-kernel/capabilities/hybrid-errors", () => ({ HybridErrorNotification: () => null }));

describe("app：设置页的「返回」回进设置页之前停着的顶级区域", () => {
  it("从任务指挥台进设置：返回回指挥台", async () => {
    // 首启门控答「已引导过」，主界面直接出；其余命令一律空答。
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "get_onboarded" ? true : null));
    render(<App />);
    // 首启门控是异步答的：先等主界面出来（标题栏）。
    await screen.findByTestId("titlebar", {}, { timeout: 5000 });
    // 先到任务指挥台（记住的来处从此是它）。
    fireEvent.click(screen.getByTestId("nav-command"));
    await screen.findByTestId("page-command");
    // 进设置：设置页收到的 backTo 是指挥台。
    fireEvent.click(screen.getByTestId("nav-manage"));
    const manage = await screen.findByTestId("page-manage");
    expect(manage.getAttribute("data-back-to")).toBe("command");
    // 返回：回任务指挥台。
    fireEvent.click(screen.getByTestId("manage-back"));
    await screen.findByTestId("page-command");
    expect(screen.queryByTestId("page-manage")).toBeNull();
  });

  it("从会话工作区进设置：返回回工作区", async () => {
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "get_onboarded" ? true : null));
    render(<App />);
    await screen.findByTestId("titlebar", {}, { timeout: 5000 });
    // 启动默认落在会话工作区；先绕道指挥台再回工作区，确认记的是「现在停着的那页」。
    fireEvent.click(screen.getByTestId("nav-command"));
    await screen.findByTestId("page-command");
    fireEvent.click(screen.getByTestId("nav-chat"));
    await waitFor(() => expect(screen.queryByTestId("page-command")).toBeNull());
    fireEvent.click(screen.getByTestId("nav-manage"));
    const manage = await screen.findByTestId("page-manage");
    expect(manage.getAttribute("data-back-to")).toBe("chat");
    fireEvent.click(screen.getByTestId("manage-back"));
    await waitFor(() => expect(screen.queryByTestId("page-manage")).toBeNull());
  });
});
