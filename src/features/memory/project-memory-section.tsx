/**
 * 记忆页「项目记忆」分区（v0.10.0 公司实测反馈轮第 2 条，用户：「评估下在记忆菜单中增加显示不同
 * 项目的项目记忆有没有必要，现在是在项目管理中添加的，感觉功能不够显性」）。
 *
 * 先列有记忆的项目（只问后端各项目有几个主题文件——只读目录，不整篇读），点开某个项目就是
 * 那个项目记忆的列表 + 编辑区（与项目详情里的记忆页签同一套 MemoryManager）。项目清单来自
 * 管理页手里的扫描结果；隐藏项目、没在 hub 里出现过的项目目录不在清单里（口径见需求1 07 第 2 条）。
 *
 * v0.10.2 需求9：页签里直接加「添加项目记忆」——点开先在页内选一个项目（机枢认识的全部项目，
 * 含还没有记忆的；不能在这里新建项目），选完直接落进那个项目的新建态编辑器，存到那个项目名下。
 * 添加用的编辑器、保存命令都是现成的，这里只补「选哪个项目」这一层。
 * 批次02：进选项目视图时让应用层重读一次项目清单（清单只在重读时更新，命令行刚登记的项目此前要等
 * 重启 / 手动刷新才进得来）；视图顶部加搜索（项目多的时候找得到）。
 */
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Plus, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { devLog } from "@/lib/dev-log";
import { memoryProjectCounts } from "./api";
import { MemoryPanel, MemoryScopeNote } from "./memory-panel";
import type { ProjectMemoryCount } from "./types";
import type { Project, ProjectMeta } from "@/types";
import { projectDisplayName } from "@/lib/project-display-name";
import { Skeleton } from "@/components/ui/skeleton";
import { SkeletonLines } from "@/components/ui/skeleton-blocks";

interface ProjectMemorySectionProps {
  /** 管理页手里的项目清单（扫描结果）。 */
  projects: Project[] | null;
  projectMetas: Record<string, ProjectMeta> | null;
  /** 进来时请求落到某个项目（会话头悬浮窗的「进入记忆菜单」）。 */
  initialPath?: string | null;
  /** 让应用层重读项目清单：进选项目视图时调一次。 */
  refetchProjects?: () => Promise<unknown>;
}

export function ProjectMemorySection({ projects, projectMetas, initialPath = null, refetchProjects }: ProjectMemorySectionProps) {
  const { t } = useTranslation();
  const [counts, setCounts] = useState<ProjectMemoryCount[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(initialPath);
  // 从某个项目退回清单时重问条数（在里面增删过）。
  const [reloadKey, setReloadKey] = useState(0);
  // 「添加项目记忆」的选项目视图（v0.10.2 需求9）；autoCreate 记住这条来路是添加——
  // 进面板直接落新建态，不用再点一次「添加」。
  const [picking, setPicking] = useState(false);
  const [autoCreate, setAutoCreate] = useState(false);
  // 选项目视图里的搜索词（只在这个视图里用，退出就清）。
  const [query, setQuery] = useState("");

  const allProjects = projects ?? [];

  /** 进选项目视图：先按手里的清单画，同时让应用层重读一次——它手里那份可能旧了（命令行刚登记的项目）。 */
  const startPicking = (): void => {
    setQuery("");
    setPicking(true);
    refetchProjects?.().catch((err: unknown) => {
      devLog("ipc", "[memory] 进选项目视图时重读项目清单失败", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  };

  const enterProject = (path: string, viaAdd: boolean): void => {
    setSelected(path);
    setAutoCreate(viaAdd);
    if (viaAdd) setPicking(false);
  };

  const leaveProject = (): void => {
    setSelected(null);
    setAutoCreate(false);
    setPicking(false);
    setReloadKey((n) => n + 1);
  };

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

  // 选项目视图的搜索：按显示名和完整路径匹配，不区分大小写；路径里斜杠的两种写法当成同一种
  const needle = query.trim().replace(/\\/g, "/").toLowerCase();
  const matched = needle
    ? allProjects.filter((project) => {
        const path = project.path.replace(/\\/g, "/").toLowerCase();
        return displayName(project).toLowerCase().includes(needle) || path.includes(needle);
      })
    : allProjects;

  const withMemory = (projects ?? [])
    .map((project) => ({ project, count: counts?.find((entry) => entry.path === project.path)?.count ?? 0 }))
    .filter((entry) => entry.count > 0)
    .sort((a, b) => b.count - a.count || a.project.name.localeCompare(b.project.name));
  const current = (projects ?? []).find((project) => project.path === selected) ?? null;

  if (selected && current) {
    return (
      <div className="flex h-full min-h-0 flex-col gap-2" data-memory-project-view={current.path}>
        <div className="flex shrink-0 items-center gap-2">
          <Button variant="ghost" size="sm" className="px-2" onClick={leaveProject} data-memory-back-to-projects>
            <ArrowLeft className="mr-1 h-3.5 w-3.5" aria-hidden />
            {t("memory.projectBackToList")}
          </Button>
        </div>
        <div className="min-h-0 flex-1">
          <MemoryPanel projectPath={current.path} title={displayName(current)} autoCreate={autoCreate} />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3" data-memory-project-list>
      <MemoryScopeNote />
      {error !== null && <p className="text-xs text-(--state-err-ink)" role="alert">{error}</p>}
      {picking ? (
        <div className="flex shrink-0 items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">{t("memory.projectPickHint")}</p>
          <Button variant="outline" size="sm" onClick={() => setPicking(false)} data-memory-project-pick-cancel>
            {t("common.cancel")}
          </Button>
        </div>
      ) : allProjects.length > 0 ? (
        <div className="flex shrink-0 justify-end">
          <Button size="sm" onClick={startPicking} data-memory-project-add>
            <Plus className="h-3.5 w-3.5" />
            {t("memory.projectAdd")}
          </Button>
        </div>
      ) : null}
      {picking && (
        <div className="relative shrink-0">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            type="search"
            data-memory-project-search=""
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label={t("memory.projectSearch")}
            placeholder={t("memory.projectSearch")}
            // 占位放不下时鼠标一放看得到全称
            title={t("memory.projectSearch")}
            className="h-(--control-h-md) w-full rounded-md border border-input bg-transparent pl-8 pr-2 text-sm outline-none transition-[color,box-shadow] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
          />
        </div>
      )}
      {counts === null && paths.length > 0 ? (
        /* 需求27 批次03：读取期画行骨架，不再写「加载中…」文字 */
        <div data-memory-counts-loading="" aria-busy="true">
          <SkeletonLines lines={2} widths={["w-2/3", "w-1/2"]} />
        </div>
      ) : picking ? (
        matched.length === 0 ? (
          <p className="px-3 py-6 text-center text-xs text-muted-foreground" data-memory-project-search-none>
            {t("memory.projectSearchNone")}
          </p>
        ) : (
        <ul className="flex flex-col gap-1 overflow-y-auto">
          {matched.map((project) => {
            // 条数未知（还没问回来）不写结论；已知 0 条明说「还没有记忆」。
            const count = counts?.find((entry) => entry.path === project.path)?.count ?? null;
            return (
              <li key={project.path}>
                <button
                  type="button"
                  onClick={() => enterProject(project.path, true)}
                  title={project.path}
                  data-memory-project-pick={project.path}
                  className="flex min-h-(--row-h) w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm transition-fast hover:bg-hover"
                >
                  <span className="min-w-0 flex-1 truncate">{displayName(project)}</span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {count === null ? <Skeleton className="inline-block h-3 w-14 rounded-md align-middle" /> : count === 0 ? t("memory.projectPickNone") : t("memory.projectEntryCount", { count })}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        )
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
                onClick={() => enterProject(project.path, false)}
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
