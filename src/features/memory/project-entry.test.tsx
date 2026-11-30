/**
 * 项目页入口（v0.10.0 需求1，MG-9 / MG-15）：卡片菜单「项目记忆」→ 项目详情直接落到
 * 记忆页签；详情里「项目指令」页签可编辑（原先的 CLAUDE.md 只读卡片已并入）。
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { Project } from "@/types";
import { ProjectCard } from "@/components/projects/project-card";
import { ProjectDetail } from "@/components/projects/project-detail";
import { peekProjectSection } from "./project-section-nav";
import { clearAllDrafts } from "./drafts";
import { MemoryBackend } from "./__fixtures__/memory-backend";

const invokeMock = vi.fn();
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (...args: unknown[]) => invokeMock(...args),
  useInvoke: () => ({ data: null, loading: false, error: null, refetch: async () => null, setData: () => {} }),
}));

vi.mock("@/agents", () => ({
  useAgent: () => ({
    agents: [{ id: "agent-a", display_name: "智能体 A" }],
    manageAgentId: "agent-a",
    manageAgent: null,
  }),
}));

// 详情面板里的其余区块与本需求无关，替身掉（它们各自有测试）。
vi.mock("@/components/projects/project-settings-form", () => ({ ProjectSettingsForm: () => <div>settings-form-stub</div> }));
vi.mock("@/components/projects/project-meta-editor", () => ({ ProjectMetaEditor: () => <div>meta-editor-stub</div> }));
vi.mock("@/components/projects/agent-select", () => ({ AgentSelect: () => <div>agent-select-stub</div> }));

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

const project: Project = {
  name: "demo",
  path: "/p/demo",
  encoded_name: "demo",
  session_count: 0,
  last_active: null,
  has_claude_md: true,
  agent_ids: ["agent-a"],
  initialized: true,
};

describe("项目卡片菜单 → 项目记忆", () => {
  let backend: MemoryBackend;

  beforeEach(() => {
    clearAllDrafts();
    backend = new MemoryBackend();
    install(backend);
  });

  it("卡片菜单有「项目记忆」：点击后请求详情落到记忆页签并选中该卡片", () => {
    const onClick = vi.fn();
    render(<ProjectCard project={project} selected={false} onClick={onClick} />);
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    const item = screen.getByRole("button", { name: "项目记忆" });
    expect(item).toBeInTheDocument();
    fireEvent.click(item);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(peekProjectSection()).toEqual({ encodedName: "demo", section: "memory" });
  });

  it("详情面板挂载时取走请求，直接停在记忆页签（上下布局的项目记忆面板）", async () => {
    backend.seedEntry("技术栈约定.md", "后端 Java 21。", { summary: "技术栈" }, { scope: "project", projectPath: project.path });
    render(<ProjectCard project={project} selected onClick={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.click(screen.getByRole("button", { name: "项目记忆" }));

    render(<ProjectDetail project={project} onClose={() => {}} onViewSessions={() => {}} />);
    await waitFor(() => expect(peekProjectSection()).toBeNull());
    expect(await screen.findByRole("option", { name: /技术栈约定\.md/ })).toBeInTheDocument();
    expect(backend.lastCall("memory_check")).toEqual({ scope: "project", projectPath: project.path });
    expect(screen.getByRole("button", { name: "添加" })).toBeInTheDocument();
  });

  it("详情面板的页签：项目记忆 / 项目指令；不再有 CLAUDE.md 只读卡片", async () => {
    backend.state.instructionFiles = [{ label: "CLAUDE.md", file: "/p/demo/CLAUDE.md", exists: true }];
    backend.state.projectInstructions.set("agent-a|/p/demo|CLAUDE.md", "回答用中文。");
    render(<ProjectDetail project={project} onClose={() => {}} onViewSessions={() => {}} />);
    const tabBar = await screen.findByRole("tablist", { name: i18n.t("projects.title") });
    expect(within(tabBar).getByRole("tab", { name: "信息" })).toHaveAttribute("aria-selected", "true");
    // 信息页签：CLAUDE.md 的有无照常显示，只读正文卡片没有了
    expect(screen.getByText("CLAUDE.md")).toBeInTheDocument();
    expect(document.querySelector("pre")).toBeNull();
    expect(backend.calls.some((call) => call.command === "load_claude_md")).toBe(false);

    fireEvent.click(within(tabBar).getByRole("tab", { name: "项目指令" }));
    expect(await screen.findByDisplayValue("回答用中文。")).toBeInTheDocument();
    // 「项目指令」里的文件清单自己也是一组标签页
    const fileTabs = within(screen.getByRole("tablist", { name: "项目指令" }));
    expect(fileTabs.getByRole("tab", { name: "CLAUDE.md" })).toHaveTextContent("已存在");

    fireEvent.click(within(tabBar).getByRole("tab", { name: "项目记忆" }));
    expect(await screen.findByText("这个项目还没有记忆")).toBeInTheDocument();
    expect(within(tabBar).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["信息", "配置", "项目记忆", "项目指令"]);
  });
});
