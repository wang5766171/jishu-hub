// 默认空间的名字跟着界面语言走（v0.10.1）。
//
// 建默认空间时后端预置了一个名字「默认空间」（`project.rs` 的 ensure_default_workspace）——它是中文，
// 英文界面下侧栏左上角、项目标签、新对话页的标题里都跟着露出中文。名字还是产品预置的那一个时
//（人没改过），这里按当前语言给；人自己改过名的，照人改的显示；别的项目照旧「自定义名优先，没有就目录名」。
// 卡片、标签、页头、新对话标题、项目搜索都从这里取，别处不要再各写一遍。
import type { TFunction } from "i18next";
import type { Project } from "@/types";

/** 后端给默认空间预置的名字。和 `project.rs` 的 DEFAULT_WORKSPACE_PRESET_NAME 逐字一致——
 *  两边对锚由本目录测试文件读后端源码钉着（评审遗留第 13 条），要改名两边一起改。 */
export const DEFAULT_WORKSPACE_PRESET_NAME = "默认空间";

type Named = Pick<Project, "name"> & Partial<Pick<Project, "is_default_workspace">>;

export function projectDisplayName(
  project: Named,
  meta: { custom_name?: string | null } | null | undefined,
  t: TFunction,
): string {
  const custom = meta?.custom_name?.trim();
  if (project.is_default_workspace && (!custom || custom === DEFAULT_WORKSPACE_PRESET_NAME)) {
    return t("projects.defaultWorkspaceName");
  }
  return custom || project.name;
}
