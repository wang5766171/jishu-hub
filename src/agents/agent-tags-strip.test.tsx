/**
 * 智能体管理页的标签区（v0.10.3 需求1，确认14；验收 6 的界面一半）：
 * 展示当前智能体的标签；能加（同名沿用已有）、能改（改名确认框）、能删。
 * 后端的四个命令由跨端契约测试钉住；这里只钉界面的行为。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentTagsStrip } from "./agent-tags-strip";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));

const CODEx_TAGS = [
  { agent_id: "codex", tag: "代码审核", created_at: 1, updated_at: 1 },
  { agent_id: "codex", tag: "实施", created_at: 2, updated_at: 2 },
  { agent_id: "claude", tag: "代码审核", created_at: 1, updated_at: 1 },
];

function backend() {
  invokeMock.mockImplementation((cmd: string) => {
    switch (cmd) {
      case "command_center_agent_tags":
        return Promise.resolve(CODEx_TAGS);
      case "command_center_agent_tag_add":
        return Promise.resolve(true);
      case "command_center_agent_tag_rename":
        return Promise.resolve(undefined);
      case "command_center_agent_tag_delete":
        return Promise.resolve(true);
      default:
        return Promise.reject(new Error(`unexpected command ${cmd}`));
    }
  });
}

describe("AgentTagsStrip：管理页的标签展示与增删改", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    backend();
  });

  it("展示当前智能体的标签（别的智能体的不出现）", async () => {
    const { container } = render(<AgentTagsStrip agentId="codex" />);
    await waitFor(() => expect(screen.getByText("代码审核")).toBeTruthy());
    expect(screen.getByText("实施")).toBeTruthy();
    const shown = Array.from(container.querySelectorAll("[data-agent-tag]")).map((el) =>
      el.getAttribute("data-agent-tag"),
    );
    expect(shown).toEqual(["代码审核", "实施"]);
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "command_center_agent_tags")).toBe(true);
  });

  it("能加：输入名字点加号，调 add 命令，重读清单", async () => {
    render(<AgentTagsStrip agentId="codex" />);
    await waitFor(() => expect(screen.getByText("代码审核")).toBeTruthy());
    const input = screen.getByLabelText("新标签名") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "写文档" } });
    fireEvent.click(screen.getByLabelText("加标签"));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("command_center_agent_tag_add", {
        agentId: "codex",
        tag: "写文档",
      }),
    );
    // 加完重读（调用两次 tags 命令）。
    await waitFor(() =>
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "command_center_agent_tags").length).toBeGreaterThanOrEqual(2),
    );
  });

  it("能改：点改名，确认框里改一个字，调 rename 命令", async () => {
    render(<AgentTagsStrip agentId="codex" />);
    await waitFor(() => expect(screen.getByText("代码审核")).toBeTruthy());
    fireEvent.click(screen.getByLabelText("给标签 代码审核 改名"));
    const input = (await waitFor(() => screen.getByLabelText("改成"))) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "代码评审" } });
    fireEvent.click(screen.getByLabelText("确认改名"));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("command_center_agent_tag_rename", {
        agentId: "codex",
        old: "代码审核",
        new: "代码评审",
      }),
    );
  });

  it("能删：点删除，调 delete 命令", async () => {
    render(<AgentTagsStrip agentId="codex" />);
    await waitFor(() => expect(screen.getByText("代码审核")).toBeTruthy());
    fireEvent.click(screen.getByLabelText("删除标签 实施"));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("command_center_agent_tag_delete", {
        agentId: "codex",
        tag: "实施",
      }),
    );
  });

  it("指挥台没启动（读不到标签）：显示不可用，加不了", async () => {
    invokeMock.mockImplementation((cmd: string) =>
      cmd === "command_center_agent_tags" ? Promise.reject(new Error("没有启动")) : Promise.resolve([]),
    );
    render(<AgentTagsStrip agentId="codex" />);
    await waitFor(() => expect(screen.getByText("任务指挥台没启动，标签读不到")).toBeTruthy());
    expect((screen.getByLabelText("加标签") as HTMLButtonElement).disabled).toBe(true);
  });

  it("加 / 改 / 删失败了要让人看见：原因贴在标签区下面，按钮不再灰着，不留没处理的拒绝", async () => {
    render(<AgentTagsStrip agentId="codex" />);
    await waitFor(() => expect(screen.getByText("代码审核")).toBeTruthy());
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "command_center_agent_tags") return Promise.resolve(CODEx_TAGS);
      if (cmd === "command_center_agent_tag_add") return Promise.reject(new Error("档案库打不开"));
      return Promise.resolve(undefined);
    });
    fireEvent.change(screen.getByLabelText("新标签名"), { target: { value: "写文档" } });
    fireEvent.click(screen.getByLabelText("加标签"));
    const error = await screen.findByRole("alert");
    expect(error.textContent).toContain("档案库打不开");
    expect((screen.getByLabelText("加标签") as HTMLButtonElement).disabled).toBe(false);
    // 下一次动作开始就清掉这一句。
    invokeMock.mockImplementation((cmd: string) =>
      cmd === "command_center_agent_tag_add" ? Promise.resolve(true) : Promise.resolve(CODEx_TAGS),
    );
    fireEvent.click(screen.getByLabelText("加标签"));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });
});
