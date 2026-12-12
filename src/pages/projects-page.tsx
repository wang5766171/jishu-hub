import { useEffect, useState, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Plus, FolderOpen, Settings2, RotateCw, Search, ChevronDown, ChevronUp } from "lucide-react";
import { useInvoke, invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";
import { ProjectCard } from "@/components/projects/project-card";
import { ProjectDetail } from "@/components/projects/project-detail";
import { MergeDialog } from "@/components/projects/merge-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { useAgent } from "@/agents";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import type { Project, ProjectMeta, ProjectMergeInfo } from "@/types";

interface ProjectsPageProps {
  projects: Project[] | null;
  projectMetas: Record<string, ProjectMeta> | null;
  refetchProjects: (silent?: boolean) => Promise<Project[]>;
  refetchProjectMetas: (silent?: boolean) => Promise<Record<string, ProjectMeta>>;
  onEnterProject?: (project: Project) => void;
}

/** v0.10.0 收口批 C2：被隐藏的项目（后端 list_hidden_projects，字段与 Project 同为下划线）。 */
interface HiddenProject {
  encoded_name: string;
  path: string;
  name: string;
}

export function ProjectsPage({ projects, projectMetas, refetchProjects, refetchProjectMetas, onEnterProject }: ProjectsPageProps) {
  const { t } = useTranslation();
  const { alert: alertDialog, dialogNode: confirmDialogNode } = useConfirmDialog();
  const { agents, manageAgentId: activeId } = useAgent();
  // merges 只用于「已合并」标记，轻量，保留在本组件加载；不阻塞列表渲染。
  const { data: merges, refetch: refetchMerges } = useInvoke<ProjectMergeInfo>("get_project_merges");
  // 「移除项目」实际是隐藏；这里给一个找回的入口（没有可找回的隐藏项目时整块不显示）。
  const { data: hiddenProjects, refetch: refetchHidden } = useInvoke<HiddenProject[]>("list_hidden_projects");
  const [hiddenOpen, setHiddenOpen] = useState(false);
  // 复用 App 已加载的 projects，不再每次挂载重复 scan_projects。
  const loading = projects === null;

  const handleUnhide = async (encodedName: string) => {
    try {
      await invokeCommand("unhide_project", { encodedName });
      await refetchProjects();
      refetchHidden();
    } catch (err) {
      devLog("ipc", "Failed to unhide project:", err);
      void alertDialog({ title: t("projects.unhideFailed"), description: String(err) });
    }
  };

  const [selectedProject, setSelectedProject] = useState<Project | null>(null);

  // Management mode state
  const [managementMode, setManagementMode] = useState(false);
  const [checkedProjects, setCheckedProjects] = useState<Set<string>>(new Set());
  const [mergeDialogOpen, setMergeDialogOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [selectedAgent, setSelectedAgent] = useState<string>("all");
  const [tagsExpanded, setTagsExpanded] = useState(false);

  const allTags = useMemo(() => {
    if (!projectMetas) return [];
    const tagSet = new Set<string>();
    Object.values(projectMetas).forEach(m => m.tags?.forEach(t => tagSet.add(t)));
    return [...tagSet].sort();
  }, [projectMetas]);

  const TAG_COLLAPSE_LIMIT = 8;

  const projectAgentIds = useMemo(() => {
    const ids = new Set<string>();
    (projects ?? []).forEach(project => {
      (project.agent_ids ?? []).forEach(id => ids.add(id));
    });
    return ids;
  }, [projects]);

  const filterAgents = useMemo(
    () => agents.filter(agent => agent.health.installed || projectAgentIds.has(agent.id)),
    [agents, projectAgentIds]
  );

  useEffect(() => {
    if (selectedAgent !== "all" && !filterAgents.some(agent => agent.id === selectedAgent)) {
      setSelectedAgent("all");
    }
  }, [filterAgents, selectedAgent]);

  const handleAddProject = async () => {
    try {
      const selected = await openDialog({ directory: true, multiple: false });
      if (!selected) return;
      const project = await invokeCommand<Project>("add_project", { agentId: activeId ?? "", path: selected });
      refetchProjects();
      onEnterProject?.(project);
    } catch (err) {
      void alertDialog({ title: t("projects.addProjectTitle"), description: String(err) });
    }
  };

  const handleCheck = (encodedName: string) => {
    const newChecked = new Set(checkedProjects);
    if (newChecked.has(encodedName)) {
      newChecked.delete(encodedName);
    } else {
      newChecked.add(encodedName);
    }
    setCheckedProjects(newChecked);
  };

  const toggleManagementMode = () => {
    setManagementMode(!managementMode);
    setCheckedProjects(new Set());
  };

  const clearSelection = () => {
    setCheckedProjects(new Set());
  };

  const handleMergeComplete = () => {
    refetchProjects();
    refetchMerges();
    setCheckedProjects(new Set());
    setManagementMode(false);
  };

  // Compute merged count for each project
  const getMergedCount = (encodedName: string): number => {
    if (!merges || !merges[encodedName]) return 0;
    return merges[encodedName].length;
  };

  // Filter projects by search query and selected tag
  const filteredProjects = (() => {
    let result = projects ?? [];
    if (selectedTag) {
      result = result.filter(p => projectMetas?.[p.encoded_name]?.tags?.includes(selectedTag));
    }
    if (selectedAgent !== "all") {
      result = result.filter(p => (p.agent_ids ?? []).includes(selectedAgent));
    }
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      result = result.filter((p) => {
        const meta = projectMetas?.[p.encoded_name];
        const name = meta?.custom_name?.toLowerCase() || p.name.toLowerCase();
        const tags = meta?.tags?.map(t => t.toLowerCase()) ?? [];
        return name.includes(q) || tags.some(t => t.includes(q)) || p.path.toLowerCase().includes(q);
      });
    }
    return result;
  })();

  if (loading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-10 w-32" />
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {[1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-28" />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="relative h-full">
      <div className="space-y-6 p-6 h-full overflow-auto pb-20">
      {confirmDialogNode}
      <div className="flex items-center justify-between">
        <h2 className="text-xl font-semibold">{t("projects.title")}</h2>
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="icon" onClick={() => { refetchProjects(); refetchProjectMetas(); refetchMerges(); }} title={t("projects.refresh")}>
            <RotateCw className="h-4 w-4" />
          </Button>
          <Button variant="outline" size="sm" onClick={toggleManagementMode}>
            <Settings2 className="h-4 w-4 mr-1" />
            {managementMode ? t("projects.exitManagement") : t("projects.management")}
          </Button>
          <Button className="gap-2" onClick={handleAddProject}>
            <Plus className="h-4 w-4" />
            {t("projects.addProject")}
          </Button>
        </div>
      </div>

      {projects && projects.length > 0 && (
        <div className="flex flex-col items-center gap-4 pt-1">
          <div className="flex w-full flex-col items-center gap-3">
            <div className="relative w-full max-w-xl">
              <Search className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t("projects.search")}
                className="h-9 rounded-[10px] border-l2 bg-background/80 pl-8 text-sm shadow-sm"
              />
            </div>
            {filterAgents.length > 0 && (
              <div className="flex max-w-3xl flex-wrap items-center justify-center gap-1.5 rounded-[10px] border border-l2 bg-muted/35 p-1 shadow-sm">
                <button
                  onClick={() => setSelectedAgent("all")}
                  className={`inline-flex h-7 items-center rounded-[7px] px-3 text-xs font-medium transition-colors ${
                    selectedAgent === "all"
                      ? "bg-primary text-primary-foreground shadow-sm"
                      : "text-muted-foreground hover:bg-background/80 hover:text-foreground"
                  }`}
                >
                  {t("projects.allAgents")}
                </button>
                {filterAgents.map(agent => (
                  <button
                    key={agent.id}
                    onClick={() => setSelectedAgent(selectedAgent === agent.id ? "all" : agent.id)}
                    className={`inline-flex h-7 items-center gap-1.5 rounded-[7px] px-3 text-xs font-medium transition-colors ${
                      selectedAgent === agent.id
                        ? "bg-primary text-primary-foreground shadow-sm"
                        : "text-muted-foreground hover:bg-background/80 hover:text-foreground"
                    }`}
                  >
                    {agent.id === activeId && <span className="h-1.5 w-1.5 rounded-full bg-current" />}
                    {agent.display_name}
                  </button>
                ))}
              </div>
            )}
          </div>
          {allTags.length > 0 && (
            <div className="flex max-w-4xl items-center justify-center gap-1.5 flex-wrap">
              {allTags
                .slice(0, tagsExpanded ? undefined : TAG_COLLAPSE_LIMIT)
                .map(tag => (
                  <button
                    key={tag}
                    onClick={() => setSelectedTag(selectedTag === tag ? null : tag)}
                    className={`inline-flex h-7 items-center rounded-[7px] px-2.5 text-xs font-medium transition-colors ${
                      selectedTag === tag
                        ? "bg-primary text-primary-foreground"
                        : "bg-muted/60 text-muted-foreground hover:bg-hover hover:text-foreground"
                    }`}
                  >
                    {tag}
                  </button>
                ))}
              {allTags.length > TAG_COLLAPSE_LIMIT && (
                <button
                  onClick={() => setTagsExpanded(!tagsExpanded)}
                  // 收起时按钮上只有一个「+N」：读屏要听得出这是展开剩下的标签
                  aria-label={tagsExpanded ? undefined : t("projects.viewAllTags", { count: allTags.length - TAG_COLLAPSE_LIMIT })}
                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
                >
                  {tagsExpanded ? (
                    <><ChevronUp className="h-3 w-3" />{t("projects.collapseAgents")}</>
                  ) : (
                    <><ChevronDown className="h-3 w-3" />+{allTags.length - TAG_COLLAPSE_LIMIT}</>
                  )}
                </button>
              )}
              {selectedTag && (
                <button
                  onClick={() => setSelectedTag(null)}
                  className="text-xs text-muted-foreground hover:text-foreground ml-1"
                >
                  {t("projects.clearFilter")}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {!projects || projects.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-16 text-muted-foreground">
          <FolderOpen className="h-12 w-12 mb-4" />
          <p>{t("projects.noProjects")}</p>
          <p className="text-sm">{t("projects.noProjectsDesc")}</p>
        </div>
      ) : filteredProjects.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-16 text-muted-foreground">
          <Search className="h-8 w-8 mb-2" />
          <p className="text-sm">{t("projects.noSearchResults")}</p>
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {filteredProjects.map((project) => (
            <ProjectCard
              key={project.encoded_name}
              project={project}
              selected={selectedProject?.encoded_name === project.encoded_name}
              onClick={() => setSelectedProject(project)}
              meta={projectMetas?.[project.encoded_name]}
              managementMode={managementMode}
              checked={checkedProjects.has(project.encoded_name)}
              onCheck={() => handleCheck(project.encoded_name)}
              mergedCount={getMergedCount(project.encoded_name)}
              onTagClick={(tag) => setSelectedTag(selectedTag === tag ? null : tag)}
              onEnterChat={() => onEnterProject?.(project)}
              agentNames={Object.fromEntries(agents.map(agent => [agent.id, agent.display_name]))}
            />
          ))}
        </div>
      )}

      {/* v0.10.0 收口批 C2：被移除（隐藏）的项目从这里找回。 */}
      {Array.isArray(hiddenProjects) && hiddenProjects.length > 0 && (
        <div
          className="mt-6 rounded-[10px] border border-l2 bg-muted/25"
          data-testid="hidden-projects-section"
        >
          <button
            type="button"
            onClick={() => setHiddenOpen(!hiddenOpen)}
            aria-expanded={hiddenOpen}
            className="flex w-full items-center gap-1.5 px-4 py-2.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            {hiddenOpen ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            {t("projects.hiddenSection", { count: hiddenProjects.length })}
          </button>
          {hiddenOpen && (
            <ul className="space-y-1 border-t border-l1 px-4 py-2">
              <li className="pb-1 text-2xs text-muted-foreground">{t("projects.hiddenSectionHint")}</li>
              {hiddenProjects.map((hidden) => (
                <li key={hidden.encoded_name} className="flex items-center justify-between gap-3 py-1">
                  <div className="min-w-0">
                    <div className="truncate text-sm">{hidden.name}</div>
                    <div className="truncate text-2xs text-muted-foreground" title={hidden.path}>{hidden.path}</div>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void handleUnhide(hidden.encoded_name)}
                    aria-label={`${t("projects.unhide")}: ${hidden.name}`}
                  >
                    {t("projects.unhide")}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      </div>

      {selectedProject && (
        <>
          {/* 点击空白折叠抽屉（v0.7.4 R18） */}
          <div
            className="absolute inset-0 z-10"
            onClick={() => setSelectedProject(null)}
          />
          {/* 抽屉锚定项目区域（absolute 而非 fixed，不顶标题栏/底栏） */}
          <ProjectDetail
            project={selectedProject}
            onClose={() => setSelectedProject(null)}
            onViewSessions={(_name) => {}}
            onRemoved={() => { setSelectedProject(null); refetchProjects(); refetchHidden(); }}
            projectMetas={projectMetas ?? undefined}
            onUpdateMetas={refetchProjectMetas}
            merges={merges ?? undefined}
            onSplit={handleMergeComplete}
            agentNames={Object.fromEntries(agents.map(agent => [agent.id, agent.display_name]))}
          />
        </>
      )}

      {managementMode && checkedProjects.size >= 2 && (
        <div className="fixed bottom-0 left-0 right-0 border-t bg-background p-3 flex items-center justify-between z-50">
          <span className="text-sm">{t("projects.selected", { count: checkedProjects.size })}</span>
          <div className="flex gap-2">
            <Button variant="outline" onClick={clearSelection}>{t("projects.deselect")}</Button>
            <Button onClick={() => setMergeDialogOpen(true)}>{t("projects.merge", "合并")}</Button>
          </div>
        </div>
      )}

      {mergeDialogOpen && checkedProjects.size >= 2 && (
        <MergeDialog
          open={mergeDialogOpen}
          onOpenChange={setMergeDialogOpen}
          selectedProjects={[...checkedProjects]}
          projectNames={Object.fromEntries(projects?.map(p => [p.encoded_name, p.name]) ?? [])}
          onMergeComplete={handleMergeComplete}
        />
      )}
    </div>
  );
}
