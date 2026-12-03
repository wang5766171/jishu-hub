import i18n from "@/i18n";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, ProjectMeta } from "@/types";
import { ProjectsPage } from "./projects-page";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@/components/projects/project-card", () => ({
  ProjectCard: ({ project }: { project: Project }) => (
    <div data-testid="project-card">{project.name}</div>
  ),
}));
vi.mock("@/components/projects/project-detail", () => ({
  ProjectDetail: () => <div data-testid="project-detail" />,
}));
vi.mock("@/components/projects/merge-dialog", () => ({
  MergeDialog: () => null,
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({ agents: [], activeId: "claude_code" }),
}));

const sampleProject = (name: string): Project => ({
  name,
  path: `/home/${name}`,
  encoded_name: name,
  session_count: 0,
  last_active: null,
  has_claude_md: false,
  agent_ids: [],
  initialized: false,
});

const noop = () => Promise.resolve({} as Record<string, ProjectMeta>);

describe("ProjectsPage (props-driven)", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("en");
  });

  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue({}); // get_project_merges
  });

  it("renders project cards immediately when projects are provided (no skeleton)", () => {
    render(
      <ProjectsPage
        projects={[sampleProject("alpha"), sampleProject("beta")]}
        projectMetas={null}
        refetchProjects={vi.fn()}
        refetchProjectMetas={noop}
      />,
    );
    expect(screen.getAllByTestId("project-card")).toHaveLength(2);
  });

  it("shows skeleton (no cards) while projects are not yet loaded (null)", () => {
    render(
      <ProjectsPage
        projects={null}
        projectMetas={null}
        refetchProjects={vi.fn()}
        refetchProjectMetas={noop}
      />,
    );
    expect(screen.queryByTestId("project-card")).toBeNull();
  });

  it("shows the empty-state placeholder when the project list is empty", async () => {
    render(
      <ProjectsPage
        projects={[]}
        projectMetas={null}
        refetchProjects={vi.fn()}
        refetchProjectMetas={noop}
      />,
    );
    expect(await screen.findByText(i18n.t("projects.noProjects"))).toBeInTheDocument();
  });

  it("calls refetchProjects when the refresh button is clicked", () => {
    const refetchProjects = vi.fn();
    render(
      <ProjectsPage
        projects={[sampleProject("alpha")]}
        projectMetas={null}
        refetchProjects={refetchProjects}
        refetchProjectMetas={noop}
      />,
    );
    fireEvent.click(screen.getByTitle(i18n.t("projects.refresh")));
    expect(refetchProjects).toHaveBeenCalled();
  });
});

describe("ProjectsPage 已隐藏的项目（v0.10.0 收口批 C2）", () => {
  const hiddenTwo = [
    { encoded_name: "h1", path: "/p/hidden-one", name: "hidden-one" },
    { encoded_name: "h2", path: "/p/hidden-two", name: "hidden-two" },
  ];

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    invokeMock.mockReset();
    invokeMock.mockImplementation((cmd: string) =>
      Promise.resolve(cmd === "list_hidden_projects" ? hiddenTwo : {}),
    );
  });

  it("有隐藏的项目时显示入口；展开后每条可取消隐藏，点了就调后端并刷新两个清单", async () => {
    const refetchProjects = vi.fn().mockResolvedValue([]);
    render(
      <ProjectsPage
        projects={[sampleProject("alpha")]}
        projectMetas={null}
        refetchProjects={refetchProjects}
        refetchProjectMetas={noop}
      />,
    );
    const toggle = await screen.findByRole("button", { name: /Hidden projects \(2\)/ });
    expect(screen.queryByRole("button", { name: /^Unhide/ })).toBeNull();
    fireEvent.click(toggle);
    const buttons = await screen.findAllByRole("button", { name: /^Unhide/ });
    expect(buttons).toHaveLength(2);
    expect(screen.getByText("/p/hidden-one")).toBeInTheDocument();
    fireEvent.click(buttons[0]);
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("unhide_project", { encodedName: "h1" }));
    expect(refetchProjects).toHaveBeenCalledTimes(1);
    // 隐藏清单也重新拉一次（取消后这一条该从区块里消失）。
    await waitFor(() =>
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "list_hidden_projects").length).toBeGreaterThanOrEqual(2),
    );
  });

  it("没有隐藏的项目时整块不显示", async () => {
    invokeMock.mockImplementation((cmd: string) =>
      Promise.resolve(cmd === "list_hidden_projects" ? [] : {}),
    );
    render(
      <ProjectsPage
        projects={[sampleProject("alpha")]}
        projectMetas={null}
        refetchProjects={vi.fn()}
        refetchProjectMetas={noop}
      />,
    );
    await screen.findAllByTestId("project-card");
    expect(screen.queryByTestId("hidden-projects-section")).toBeNull();
  });

  it("取消隐藏失败时弹提示（人话标题 + 原因），不抛未处理的拒绝", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "unhide_project") return Promise.reject("boom");
      return Promise.resolve(cmd === "list_hidden_projects" ? hiddenTwo : {});
    });
    render(
      <ProjectsPage
        projects={[sampleProject("alpha")]}
        projectMetas={null}
        refetchProjects={vi.fn().mockResolvedValue([])}
        refetchProjectMetas={noop}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: /Hidden projects \(2\)/ }));
    fireEvent.click((await screen.findAllByRole("button", { name: /^Unhide/ }))[0]);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(i18n.t("projects.unhideFailed"));
    expect(dialog).toHaveTextContent("boom");
  });
});
