import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { FolderOpen, Plus, Search } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type { Project, ProjectMeta } from "@/types";
import { invokeCommand } from "@/hooks/use-invoke";
import { userFacingError } from "@/lib/user-facing-error";
import { projectDisplayName } from "@/lib/project-display-name";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";

/**
 * v0.10.0 需求5 第 7 条：标签栏右侧的「新标签」。
 * 用户原话：「标签栏右边增加新标签按钮，支持点击添加新标签，效果就是选择当前已有的项目，也可以新增项目
 * （打开新目录）」；指正「现在有标签栏，标签栏就是项目」。
 *
 * - 标签 = 项目（标题栏项目标签，v0.9.6 需求4）。点「+」弹项目清单：点一项 = 切到那个项目——和点固定
 *   标签走同一条路（onSwitchToProject，不指定会话和智能体），项目里已有的固定 / 状态灯 / 拖拽都不变。
 * - 清单底部「打开新目录」= 管理页「添加项目」的同一流程：选目录 → add_project 登记 → 刷新清单 → 进去。
 * - 标签栏组件（ProjectTabs）在没有标签时整个不画，所以「+」是它的兄弟节点、由 app.tsx 挂在旁边——
 *   没有标签时也在。
 * - 标题栏中间那一排是窗口拖动区：按钮自己 no-drag，双击不往上冒泡（冒上去会切换最大化）。
 */
export interface NewTabButtonProps {
  projects: Project[] | null;
  projectMetas: Record<string, ProjectMeta> | null;
  /** 「打开新目录」登记项目时用的智能体——管理页「添加项目」传的是同一个值。 */
  agentId: string | null;
  /** 添加项目后刷新项目清单（App 的 refetchProjects）。 */
  refetchProjects: (silent?: boolean) => Promise<Project[]>;
  /** 点清单里的一项：切到该项目。 */
  onSwitchToProject: (project: Project, sessionId: string | null, agentId: string | null) => void;
  /** 「打开新目录」登记成功后：进该项目（管理页进入项目走的是它）。 */
  onEnterProject: (project: Project) => void;
}

const itemClass =
  "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-fast hover:bg-hover";

export function NewTabButton({
  projects,
  projectMetas,
  agentId,
  refetchProjects,
  onSwitchToProject,
  onEnterProject,
}: NewTabButtonProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const { alert, dialogNode } = useConfirmDialog();

  // 显示名和标签栏同一条规则：自定义名优先，没有就目录名。
  const entries = useMemo(
    () =>
      (projects ?? []).map((project) => ({
        project,
        label: projectDisplayName(project, projectMetas?.[project.encoded_name], t),
      })),
    [projects, projectMetas, t],
  );
  const q = query.trim().toLowerCase();
  const visible = q
    ? entries.filter((e) => e.label.toLowerCase().includes(q) || e.project.path.toLowerCase().includes(q))
    : entries;

  const close = () => {
    setOpen(false);
    setQuery("");
  };

  const handleOpenNewDirectory = async () => {
    close();
    try {
      const selected = await openDialog({ directory: true, multiple: false });
      if (!selected) return;
      const project = await invokeCommand<Project>("add_project", { agentId: agentId ?? "", path: selected });
      void refetchProjects();
      onEnterProject(project);
    } catch (err) {
      void alert({ title: t("projects.addProjectTitle"), description: userFacingError(err) });
    }
  };

  return (
    <>
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (next) setOpen(true);
          else close();
        }}
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            data-tab-new=""
            title={t("titlebar.newTab")}
            aria-label={t("titlebar.newTab")}
            onDoubleClick={(e) => e.stopPropagation()}
            style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
            // 和标签在同一条水平线上（用户 2026-12-03：「高度没有居中」）：外层是 items-end，标签贴着标题栏底边排——
            // 固定标签 32 像素高（文字中心离底边 16）、当前标签 36 像素高（文字中心离底边 18）。按钮自己 24 像素高，
            // 贴底边再留 5 像素：中心离底边 17，正落在两种标签的文字中心之间（各差 1 像素）。
            // 以前是 self-center——按整条标题栏的高度居中，比标签文字高出一截。
            className="mb-[5px] flex h-6 w-6 shrink-0 items-center justify-center self-end rounded-md text-muted-foreground transition-fast hover:bg-hover hover:text-foreground"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={2.3} />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" sideOffset={6} className="w-80 p-0" data-tab-new-menu="">
          <div className="flex items-center gap-2 border-b border-border px-3 py-2">
            <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <input
              data-tab-new-search=""
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("titlebar.searchProjects")}
              className="h-7 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
          </div>
          <div className="max-h-80 overflow-y-auto p-1">
            {visible.length === 0 ? (
              <p className="px-2 py-3 text-xs text-muted-foreground">{t("titlebar.noMatchingProjects")}</p>
            ) : (
              visible.map(({ project, label }) => (
                <button
                  key={project.encoded_name}
                  type="button"
                  data-tab-new-project={project.encoded_name}
                  title={project.path}
                  className={itemClass}
                  onClick={() => {
                    close();
                    onSwitchToProject(project, null, null);
                  }}
                >
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  <span className="min-w-0 max-w-[45%] truncate text-xs text-muted-foreground">{project.path}</span>
                </button>
              ))
            )}
          </div>
          <div className="border-t border-border p-1">
            <button type="button" data-tab-new-open-dir="" className={itemClass} onClick={() => void handleOpenNewDirectory()}>
              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span>{t("titlebar.openNewDirectory")}</span>
            </button>
          </div>
        </PopoverContent>
      </Popover>
      {dialogNode}
    </>
  );
}
