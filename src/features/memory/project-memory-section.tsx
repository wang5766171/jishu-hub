/**
 * 记忆页「项目记忆」分区（v0.10.0 公司实测反馈轮第 2 条，用户：「评估下在记忆菜单中增加显示不同
 * 项目的项目记忆有没有必要，现在是在项目管理中添加的，感觉功能不够显性」）。
 *
 * 先列有记忆的项目（只问后端各项目有几个主题文件——只读目录，不整篇读），点开某个项目就是
 * 那个项目记忆的列表 + 编辑区（与项目详情里的记忆页签同一套 MemoryManager）。项目清单来自
 * 管理页手里的扫描结果；隐藏项目、没在 hub 里出现过的项目目录不在清单里（口径见需求1 07 第 2 条）。
 */
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { memoryProjectCounts } from "./api";
import { MemoryPanel, MemoryScopeNote } from "./memory-panel";
import type { ProjectMemoryCount } from "./types";
import type { Project, ProjectMeta } from "@/types";
import { projectDisplayName } from "@/lib/project-display-name";

interface ProjectMemorySectionProps {
  /** 管理页手里的项目清单（扫描结果）。 */
  projects: Project[] | null;
  projectMetas: Record<string, ProjectMeta> | null;
  /** 进来时请求落到某个项目（会话头悬浮窗的「进入记忆菜单」）。 */
  initialPath?: string | null;
}

export function ProjectMemorySection({ projects, projectMetas, initialPath = null }: ProjectMemorySectionProps) {
  const { t } = useTranslation();
  const [counts, setCounts] = useState<ProjectMemoryCount[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(initialPath);
  // 从某个项目退回清单时重问条数（在里面增删过）。
  const [reloadKey, setReloadKey] = useState(0);

  const paths = useMemo(() => (projects ?? []).map((project) => project.path), [projects]);
  const pathsKey = paths.join("\n");

  useEffect(() => {
    let cancelled = false;
    if (paths.length === 0) {
      setCounts([]);
      return;
    }
    setCounts(null);
    setError(null);
    memoryProjectCounts(paths)
      .then((next) => {
        if (!cancelled) setCounts(next);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setCounts([]);
      });
    return () => {
      cancelled = true;
    };
    // pathsKey 在依赖里只为触发重读。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathsKey, reloadKey]);

  const displayName = (project: Project): string => {
    const custom = projectDisplayName(project, projectMetas?.[project.encoded_name], t).trim();
    if (custom !== project.name) return custom;
    // 同名项目带上级目录（项目范围胶囊的同一规则）。
    const clash = (projects ?? []).some((other) => other.path !== project.path && other.name === project.name);
    if (!clash) return project.name;
    const parent = project.path.replace(/[\\/]+$/, "").split(/[\\/]/).slice(-2, -1)[0];
    return parent ? `${parent} / ${project.name}` : project.name;
  };

  const withMemory = (projects ?? [])
    .map((project) => ({ project, count: counts?.find((entry) => entry.path === project.path)?.count ?? 0 }))
    .filter((entry) => entry.count > 0)
    .sort((a, b) => b.count - a.count || a.project.name.localeCompare(b.project.name));
  const current = (projects ?? []).find((project) => project.path === selected) ?? null;

  if (selected && current) {
    return (
      <div className="flex h-full min-h-0 flex-col gap-2" data-memory-project-view={current.path}>
        <div className="flex shrink-0 items-center gap-2">
          <Button variant="ghost" size="sm" className="px-2" onClick={() => { setSelected(null); setReloadKey((n) => n + 1); }} data-memory-back-to-projects>
            <ArrowLeft className="mr-1 h-3.5 w-3.5" aria-hidden />
            {t("memory.projectBackToList")}
          </Button>
        </div>
        <div className="min-h-0 flex-1">
          <MemoryPanel projectPath={current.path} title={displayName(current)} />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3" data-memory-project-list>
      <MemoryScopeNote />
      {error !== null && <p className="text-xs text-(--state-err-ink)" role="alert">{error}</p>}
      {counts === null && paths.length > 0 ? (
        <p className="text-xs text-muted-foreground">{t("common.loading")}</p>
      ) : withMemory.length === 0 ? (
        <div className="rounded-lg border border-dashed border-l2 p-8 text-center text-sm text-muted-foreground" data-memory-project-empty>
          <p>{t("memory.projectListEmpty")}</p>
          <p className="mt-1 text-xs">{t("memory.projectListEmptyHint")}</p>
        </div>
      ) : (
        <ul className="flex flex-col gap-1 overflow-y-auto">
          {withMemory.map(({ project, count }) => (
            <li key={project.path}>
              <button
                type="button"
                onClick={() => setSelected(project.path)}
                title={project.path}
                data-memory-project-row={project.path}
                className="flex min-h-(--row-h) w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm transition-fast hover:bg-hover"
              >
                <span className="min-w-0 flex-1 truncate">{displayName(project)}</span>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{t("memory.projectEntryCount", { count })}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
