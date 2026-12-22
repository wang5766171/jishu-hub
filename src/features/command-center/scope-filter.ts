/**
 * 「项目范围」清单的搜索判定（纯函数，发起页底行的项目范围用它）。
 *
 * 入参是排好次序的项目（选中的在前面，由调用方排），出参是筛过、排过名次的那些：
 * - 名字以搜索词开头的排最前，名字中间对上的其次；
 * - 再才是路径里有一段目录名以搜索词开头的；
 * - 同一档里保持进来的次序。
 *
 * 路径不按「整条路径里有没有这几个字」算：机枢自己的目录名（`~/.jishu-hub/…`）会让放在
 * 它下面的每一个项目都对得上「jishu」这样的词，真正要找的项目被挤到几百个后面。
 */
export type ScopeProject = {
  path: string;
  name: string;
  display_name?: string;
};

/** 项目在清单上显示的名字：同名项目带着上级目录的那个。 */
export function scopeDisplayName(project: ScopeProject): string {
  return project.display_name || project.name;
}

/**
 * 带后端「测试留下的」标记的项目（v0.10.3 需求4）：范围搜索与发起页的范围候选把它滤掉。
 * 认法只在后端（`src-tauri/src/project.rs` 的 `is_test_leftover_project`，候选上标
 * `test_leftover`），前端不另认一套——没带标记的（旧后端）照旧全列。
 */
export function realScopeProjects<T extends ScopeProject & { test_leftover?: boolean }>(
  projects: T[],
): T[] {
  return projects.filter((project) => !project.test_leftover);
}

/** 路径里有没有哪一段目录名以它开头（盘符那一段也算一段）。 */
function pathSegmentStartsWith(path: string, needle: string): boolean {
  return path
    .split(/[\\/]+/)
    .filter((segment) => segment !== "")
    .some((segment) => segment.toLowerCase().startsWith(needle));
}

/** 名次：越小越靠前；对不上返回 null。 */
function rankOf(project: ScopeProject, needle: string): number | null {
  const name = scopeDisplayName(project).toLowerCase();
  if (name.startsWith(needle)) return 0;
  if (name.includes(needle)) return 1;
  return pathSegmentStartsWith(project.path, needle) ? 2 : null;
}

export function filterScopeProjects<T extends ScopeProject>(projects: T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return projects;
  return projects
    .map((project, index) => ({ project, index, rank: rankOf(project, needle) }))
    .filter((entry): entry is { project: T; index: number; rank: number } => entry.rank !== null)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.project);
}
