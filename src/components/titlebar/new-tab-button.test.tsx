/**
 * v0.10.0 需求5 第 7 条：标签栏右侧的「新标签」按钮。
 * 用户原话：「标签栏右边增加新标签按钮，支持点击添加新标签，效果就是选择当前已有的项目，也可以新增项目
 * （打开新目录）」「现在有标签栏，标签栏就是项目」。
 * 对应用例 tests/06-测试清单.md CU-8；界面上的真实路径是 CG-8 ~ CG-10。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type { Project } from "@/types";
import { invokeCommand } from "@/hooks/use-invoke";
import { NewTabButton } from "./new-tab-button";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: vi.fn() }));

const proj = (name: string, encoded: string): Project => ({
  name,
  path: `D:/${name}`,
  encoded_name: encoded,
  session_count: 1,
  last_active: null,
  agent_ids: ["jishu-self"],
  initialized: true,
  has_claude_md: false,
});

const menu = () => document.querySelector("[data-tab-new-menu]") as HTMLElement | null;

describe("标签栏「新标签」按钮（需求5 第 7 条）", () => {
  const projects = [proj("alpha", "enc-alpha"), proj("beta", "enc-beta")];
  const projectMetas = { "enc-beta": { custom_name: "测试二号" } };
  const onSwitchToProject = vi.fn();
  const onEnterProject = vi.fn();
  const refetchProjects = vi.fn(async () => projects);

  const mount = () =>
    render(
      <NewTabButton
        projects={projects}
        projectMetas={projectMetas}
        agentId="jishu-self"
        refetchProjects={refetchProjects}
        onSwitchToProject={onSwitchToProject}
        onEnterProject={onEnterProject}
      />,
    );

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(openDialog).mockResolvedValue(null);
  });
  afterEach(() => {
    cleanup();
  });

  it("CU-8a 没有标签时也画着「+」：锚点 data-tab-new，提示「新标签」", () => {
    mount();
    const button = document.querySelector("[data-tab-new]") as HTMLElement;
    expect(button).not.toBeNull();
    expect(button).toHaveAttribute("title", "新标签");
    // 项目清单还没加载到（null）时按钮照样在
    cleanup();
    render(
      <NewTabButton projects={null} projectMetas={null} agentId={null} refetchProjects={refetchProjects}
        onSwitchToProject={onSwitchToProject} onEnterProject={onEnterProject} />,
    );
    expect(document.querySelector("[data-tab-new]")).not.toBeNull();
  });

  it("CU-8b 点「+」列出项目清单（显示名优先自定义名）；点一项 = 切到该项目（不指定会话和智能体），清单收起", async () => {
    mount();
    fireEvent.click(document.querySelector("[data-tab-new]") as HTMLElement);
    await waitFor(() => expect(menu()).not.toBeNull());
    expect(menu()).toHaveTextContent("alpha");
    expect(menu()).toHaveTextContent("测试二号");
    fireEvent.click(menu()!.querySelector('[data-tab-new-project="enc-beta"]') as HTMLElement);
    expect(onSwitchToProject).toHaveBeenCalledTimes(1);
    expect(onSwitchToProject).toHaveBeenCalledWith(projects[1], null, null);
    await waitFor(() => expect(menu()).toBeNull());
  });

  it("CU-8c 搜索：按显示名或路径过滤（不分大小写）；没有匹配时提示「没有匹配的项目」", async () => {
    mount();
    fireEvent.click(document.querySelector("[data-tab-new]") as HTMLElement);
    await waitFor(() => expect(menu()).not.toBeNull());
    const search = menu()!.querySelector("[data-tab-new-search]") as HTMLInputElement;
    fireEvent.change(search, { target: { value: "BETA" } });
    expect(menu()!.querySelectorAll("[data-tab-new-project]")).toHaveLength(1);
    expect(menu()!.querySelector('[data-tab-new-project="enc-beta"]')).not.toBeNull();
    fireEvent.change(search, { target: { value: "测试" } });
    expect(menu()!.querySelectorAll("[data-tab-new-project]")).toHaveLength(1);
    fireEvent.change(search, { target: { value: "zzz-不存在" } });
    expect(menu()!.querySelectorAll("[data-tab-new-project]")).toHaveLength(0);
    expect(menu()).toHaveTextContent("没有匹配的项目");
    // 「打开新目录」不受搜索影响，一直在
    expect(menu()!.querySelector("[data-tab-new-open-dir]")).not.toBeNull();
  });

  it("CU-8d 打开新目录：选目录 → add_project（带当前智能体）→ 刷新清单 → 进该项目；取消选目录什么都不做", async () => {
    vi.mocked(openDialog).mockResolvedValue("D:/new-one");
    const added = proj("new-one", "enc-new-one");
    vi.mocked(invokeCommand).mockResolvedValue(added);
    mount();
    fireEvent.click(document.querySelector("[data-tab-new]") as HTMLElement);
    await waitFor(() => expect(menu()).not.toBeNull());
    fireEvent.click(menu()!.querySelector("[data-tab-new-open-dir]") as HTMLElement);
    await waitFor(() => expect(onEnterProject).toHaveBeenCalledWith(added));
    expect(openDialog).toHaveBeenCalledWith({ directory: true, multiple: false });
    expect(invokeCommand).toHaveBeenCalledWith("add_project", { agentId: "jishu-self", path: "D:/new-one" });
    expect(refetchProjects).toHaveBeenCalled();
    await waitFor(() => expect(menu()).toBeNull());

    // 取消选目录
    vi.mocked(openDialog).mockResolvedValue(null);
    vi.mocked(invokeCommand).mockClear();
    onEnterProject.mockClear();
    fireEvent.click(document.querySelector("[data-tab-new]") as HTMLElement);
    await waitFor(() => expect(menu()).not.toBeNull());
    fireEvent.click(menu()!.querySelector("[data-tab-new-open-dir]") as HTMLElement);
    await waitFor(() => expect(menu()).toBeNull());
    expect(invokeCommand).not.toHaveBeenCalled();
    expect(onEnterProject).not.toHaveBeenCalled();
  });

  it("CU-8e 打开新目录失败：弹提示，标题「添加项目」、正文是错误原话；不进项目", async () => {
    vi.mocked(openDialog).mockResolvedValue("D:/broken");
    vi.mocked(invokeCommand).mockRejectedValue(new Error("No project directory found at: D:/broken"));
    mount();
    fireEvent.click(document.querySelector("[data-tab-new]") as HTMLElement);
    await waitFor(() => expect(menu()).not.toBeNull());
    fireEvent.click(menu()!.querySelector("[data-tab-new-open-dir]") as HTMLElement);
    await waitFor(() => expect(screen.getByText("No project directory found at: D:/broken")).toBeInTheDocument());
    expect(screen.getByText("添加项目")).toBeInTheDocument();
    expect(onEnterProject).not.toHaveBeenCalled();
  });

  it("CU-8f「+」和标签在同一条水平线上：贴着标题栏底边再留 5 像素（正落在固定标签与当前标签的文字中心之间），不按整条标题栏居中", () => {
    mount();
    const button = document.querySelector("[data-tab-new]") as HTMLElement;
    // 标签栏外层是 items-end：标签贴底边排——固定标签 32 像素高（文字中心离底边 16）、当前标签 36 像素高（离底边 18）。
    // 「+」自己是 24 像素高：贴底边 + 下边距 5 像素 → 中心离底边 17，和两种标签的文字中心各差 1 像素。
    expect(button.className).toMatch(/\bh-6\b/);
    expect(button.className).toMatch(/\bself-end\b/);
    expect(button.className).toMatch(/\bmb-\[5px\]/);
    expect(button.className).not.toMatch(/\bself-center\b/);
  });
});
