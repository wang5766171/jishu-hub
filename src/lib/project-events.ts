/**
 * 界面事件 `projects-changed`（「项目可能变了」）的载荷与「要不要重读」的判断（v0.10.2 需求9 批次02）。
 *
 * 后端有两处发这个事件：指挥台的方案自动登记了目录（`commands/command_center.rs`，不带路径）；命令行在
 * 一个项目里跑完回合（`commands/project_signals.rs`，带那个项目的规范路径——它可能才刚被机枢认识）。
 * 应用层收到后按 [`needsProjectRefetch`] 决定要不要重读项目清单。
 */
import { isSamePath } from "@/features/command-center/labels";

/** `projects-changed` 的载荷；后端那一侧的形状是 Rust `commands::project_signals::ProjectsChangedPayload`。 */
export interface ProjectsChangedPayload {
  /** 「这个路径的项目可能新登记了」；没有 = 不确定是哪个，一律重读。 */
  path?: string | null;
  /** 谁发的：`cli` = 命令行；指挥台自动登记的那一份不带。 */
  source?: string;
}

/**
 * 收到 `projects-changed` 要不要重读项目清单。带了路径、而清单里已经有同路径的项目 → 不用（命令行往
 * 老项目里发话是常事，不该每次都全量重扫、整栏重画）；没带路径、或清单里没有它 → 要。
 * 判不出来的时候一律按「要」走：多重读一次没有损失，漏读才有。
 */
export function needsProjectRefetch(
  payload: ProjectsChangedPayload | null | undefined,
  projects: ReadonlyArray<{ path: string }> | null | undefined,
): boolean {
  const path = typeof payload?.path === "string" ? payload.path.trim() : "";
  if (!path) return true;
  return !(projects ?? []).some((project) => isSamePath(project.path, path));
}
