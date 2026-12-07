/**
 * 项目侧入口（v0.10.0 需求1，MG-9 / MG-15）：项目记忆面板（与全局页同一套列表 /
 * 编辑区，只换层参数）、项目指令面板（按智能体给出的文件清单就地编辑）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryPanel } from "./memory-panel";
import { ProjectInstructionsPanel } from "./project-instructions-panel";
import { clearAllDrafts } from "./drafts";
import { MemoryBackend } from "./__fixtures__/memory-backend";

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

function typeInto(element: HTMLElement, value: string) {
  fireEvent.change(element, { target: { value } });
}

describe("MemoryPanel（项目层）", () => {
  let backend: MemoryBackend;

  beforeEach(() => {
    clearAllDrafts();
    backend = new MemoryBackend();
    backend.seedEntry("技术栈约定.md", "后端 Java 21。", { summary: "技术栈" }, { scope: "project", projectPath: "/p" });
    install(backend);
  });

  it("打开时对账并读取项目层；与全局页同款列表；没有机制设置与导入导出", async () => {
    render(<MemoryPanel projectPath="/p" />);
    expect(await screen.findByRole("option", { name: /技术栈约定\.md/ })).toBeInTheDocument();
    expect(backend.lastCall("memory_check")).toEqual({ scope: "project", projectPath: "/p" });
    expect(backend.lastCall("memory_list")).toEqual({ scope: "project", projectPath: "/p" });
    expect(screen.getByRole("heading", { name: "项目记忆" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "导入" })).toBeNull();
    expect(screen.queryByRole("button", { name: "导出" })).toBeNull();
    expect(screen.queryByRole("button", { name: "机制设置" })).toBeNull();
  });

  it("添加后 memory_add 落在项目层", async () => {
    render(<MemoryPanel projectPath="/p" />);
    await screen.findByRole("option", { name: /技术栈约定\.md/ });
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    typeInto(screen.getByLabelText("文件名"), "部署流程");
    typeInto(screen.getByLabelText("内容"), "先灰度再全量。");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(backend.lastCall("memory_add")).toMatchObject({ scope: "project", projectPath: "/p", file: "部署流程", content: "先灰度再全量。" }));
    expect(await screen.findByRole("option", { name: /部署流程\.md/ })).toBeInTheDocument();
    // 全局层没有被写
    expect(backend.lastCall("memory_list")).toEqual({ scope: "project", projectPath: "/p" });
  });

  it("项目层空态说明", async () => {
    backend.state.topics.clear();
    render(<MemoryPanel projectPath="/p" />);
    expect(await screen.findByText("这个项目还没有记忆")).toBeInTheDocument();
  });
});

describe("ProjectInstructionsPanel", () => {
  let backend: MemoryBackend;

  beforeEach(() => {
    clearAllDrafts();
    backend = new MemoryBackend();
    backend.state.instructionFiles = [
      { label: "AGENTS.md", file: "/p/AGENTS.md", exists: true },
      { label: "CLAUDE.md", file: "/p/CLAUDE.md", exists: false },
    ];
    backend.state.projectInstructions.set("agent-a|/p|AGENTS.md", "回答用中文。");
    install(backend);
  });

  it("按清单给标签页并如实显示存在状态；选中后读取正文", async () => {
    render(<ProjectInstructionsPanel agentId="agent-a" projectPath="/p" />);
    const agentsTab = await screen.findByRole("tab", { name: "AGENTS.md" });
    expect(agentsTab).toHaveTextContent("已存在");
    expect(screen.getByRole("tab", { name: "CLAUDE.md" })).toHaveTextContent("未创建");
    expect(backend.lastCall("project_instruction_list")).toEqual({ agentId: "agent-a", projectPath: "/p" });
    // 读取正文是状态更新以后的副作用里发出的：先等正文画出来，再看后端被调过什么
    //（原来这里同步断言，机器慢的全量跑里偶发没过——2026-12-06、12-07 两次）
    expect(await screen.findByDisplayValue("回答用中文。")).toBeInTheDocument();
    expect(backend.lastCall("project_instruction_read")).toEqual({ agentId: "agent-a", projectPath: "/p", label: "AGENTS.md" });
  });

  it("编辑保存：project_instruction_write 带智能体 / 项目 / 标签与正文", async () => {
    render(<ProjectInstructionsPanel agentId="agent-a" projectPath="/p" />);
    const textarea = await screen.findByDisplayValue("回答用中文。");
    typeInto(textarea, "回答用中文。\n代码示例优先 Java。");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(backend.lastCall("project_instruction_write")).toEqual({ agentId: "agent-a", projectPath: "/p", label: "AGENTS.md", content: "回答用中文。\n代码示例优先 Java。" }),
    );
    expect(backend.state.projectInstructions.get("agent-a|/p|AGENTS.md")).toBe("回答用中文。\n代码示例优先 Java。");
  });

  it("Ctrl+S 保存", async () => {
    render(<ProjectInstructionsPanel agentId="agent-a" projectPath="/p" />);
    const textarea = await screen.findByDisplayValue("回答用中文。");
    typeInto(textarea, "改了");
    fireEvent.keyDown(textarea, { key: "s", ctrlKey: true });
    await waitFor(() => expect(backend.lastCall("project_instruction_write")).toMatchObject({ label: "AGENTS.md", content: "改了" }));
  });

  it("文件不存在：说明「保存时创建」，保存后标签变为已存在", async () => {
    render(<ProjectInstructionsPanel agentId="agent-a" projectPath="/p" />);
    await screen.findByDisplayValue("回答用中文。");
    fireEvent.click(screen.getByRole("tab", { name: "CLAUDE.md" }));
    const textarea = await screen.findByPlaceholderText(/写下内容并保存/);
    expect(screen.queryByText("文件尚不存在，保存时创建")).toBeNull();
    typeInto(textarea, "新建的指令文件。");
    expect(screen.getByText("文件尚不存在，保存时创建")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(backend.lastCall("project_instruction_write")).toEqual({ agentId: "agent-a", projectPath: "/p", label: "CLAUDE.md", content: "新建的指令文件。" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "CLAUDE.md" })).toHaveTextContent("已存在"));
  });

  it("没有选中智能体 / 清单为空时给出说明", async () => {
    const { rerender } = render(<ProjectInstructionsPanel agentId="" projectPath="/p" />);
    expect(screen.getByText("先选择一个智能体")).toBeInTheDocument();
    backend.state.instructionFiles = [];
    rerender(<ProjectInstructionsPanel agentId="agent-a" projectPath="/p" />);
    expect(await screen.findByText("这个智能体在这个项目里没有指令文件")).toBeInTheDocument();
  });
});

describe("项目记忆面板：生效范围说明（公司实测反馈轮第 1 条）", () => {
  it("面板里有「对所有智能体生效」的说明；项目详情里那个智能体下拉在记忆页签上不显示（源码）", async () => {
    const backend = new MemoryBackend();
    install(backend);
    render(<MemoryPanel projectPath="/p" />);
    await waitFor(() => expect(backend.lastCall("memory_list")).toEqual({ scope: "project", projectPath: "/p" }));
    expect(document.querySelector("[data-memory-scope-note]")).toHaveTextContent("项目记忆对所有智能体生效");
    expect(document.querySelector("[data-memory-scope-note]")).toHaveTextContent("只有首轮");
    const detail = readFileSync(join(__dirname, "..", "..", "components", "projects", "project-detail.tsx"), "utf-8");
    expect(detail).toContain('{activeTab !== "memory" && (');
    expect(detail.match(/<AgentSelect/g)).toHaveLength(1);
  });
});
