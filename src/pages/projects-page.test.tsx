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

  it("does not list removed projects at the bottom of the page", async () => {
    invokeMock.mockImplementation((cmd: string) =>
      Promise.resolve(cmd === "list_hidden_projects" ? [{ encoded_name: "h1", path: "/p/hidden-one", name: "hidden-one" }] : {}),
    );
    render(
      <ProjectsPage
        projects={[sampleProject("alpha")]}
        projectMetas={null}
        refetchProjects={vi.fn()}
        refetchProjectMetas={noop}
      />,
    );
    // 页面挂载后的读取是同一批发出去的：合并记录那一笔发出去了，别的读取也都发出去了
    await waitFor(() => expect(invokeMock.mock.calls.map(([cmd]) => cmd)).toContain("get_project_merges"));
    expect(invokeMock.mock.calls.map(([cmd]) => cmd)).not.toContain("list_hidden_projects");
    expect(screen.queryByTestId("hidden-projects-section")).toBeNull();
  });
});
