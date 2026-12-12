import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";
import { persistLastProjectChoice } from "@/lib/last-project";
import { userFacingError } from "@/lib/user-facing-error";
import type { Project } from "@/types";

/**
 * 应用启动落在哪个项目上，以及「没有当前项目」时怎么办。
 *
 * 落点的次序：上次打开的项目还在清单里 → 落它；不在（第一次打开、被移除了、目录没了）→ 落默认空间，
 * 并把默认空间记成「上次打开的项目」（引导完成的落点和人自己「进入」等权，之后重启直接回这里）。
 *
 * 有默认空间以后，「没有当前项目」不是一个可以停下来的状态：启动时是这样，启动以后当前项目从清单里消失了
 * （刷新、被移除）也是这样，都再落一次默认空间。拿不到默认空间（极少见）就记下原因停下来，交给界面给人看、
 * 由人点重试——这里不自己一遍遍重试。
 */
export interface LandingProject {
  currentProject: Project | null;
  setCurrentProject: Dispatch<SetStateAction<Project | null>>;
  /** 启动时「上次打开的项目」那一趟走完了没有。走完以前还轮不到默认空间，界面按它盖着加载层。 */
  initialProjectRestored: boolean;
  /** 默认空间没拿到的原因；null 表示没失败。 */
  landingError: string | null;
  /** 失败以后人点了重试：清掉原因，会再落一次。 */
  retryLanding: () => void;
}

export function useLandingProject(
  projects: Project[] | null,
  /** 落到一个项目上时叫一声（应用层用它点亮「会话清单读取中」）。要给稳定的函数。 */
  onLanded?: (project: Project) => void,
): LandingProject {
  const [currentProject, setCurrentProject] = useState<Project | null>(null);
  const [initialProjectRestored, setInitialProjectRestored] = useState(false);
  const [landingError, setLandingError] = useState<string | null>(null);
  const currentProjectRef = useRef(currentProject);
  currentProjectRef.current = currentProject;
  // 「上次打开的项目」只在两种时候写：人自己挑了项目（app.tsx），和启动以后第一次落到项目上就是默认空间
  // （引导完成的落点与「进入」等权）。之后当前项目从清单里消失了、再落回默认空间，不写：那一回不是人挑的。
  const everHadProjectRef = useRef(false);
  if (currentProject) everHadProjectRef.current = true;

  // 启动：读上次打开的项目，清单里还有它就落到它
  useEffect(() => {
    if (!projects || initialProjectRestored) return;
    let cancelled = false;
    invokeCommand<string | null>("load_last_project")
      .then(
        (lastEncoded) => (lastEncoded ? projects.find((p) => p.encoded_name === lastEncoded) ?? null : null),
        (e) => {
          devLog("ipc", "Failed to restore the last project:", e);
          return null;
        },
      )
      .then((found) => {
        if (cancelled) return;
        // 「恢复完了」和落点在同一次更新里给出：分两步的话，中间会多一帧「恢复完了、却还没有项目」
        if (found) onLanded?.(found);
        setCurrentProject((prev) => found ?? prev);
        setInitialProjectRestored(true);
      });
    return () => { cancelled = true; };
  }, [projects, initialProjectRestored, onLanded]);

  // 没有当前项目：落默认空间。同一时刻只发一次请求
  const landingInFlightRef = useRef(false);
  useEffect(() => {
    if (!initialProjectRestored || currentProject || landingError) return;
    if (landingInFlightRef.current) return;
    landingInFlightRef.current = true;
    invokeCommand<Project>("get_default_workspace")
      .then((defaultWorkspace) => {
        // 这一会儿里已经有项目了（别的路径切过来的）：不动它
        if (currentProjectRef.current) return;
        if (!defaultWorkspace) {
          setLandingError("get_default_workspace: empty result");
          return;
        }
        onLanded?.(defaultWorkspace);
        setCurrentProject(defaultWorkspace);
        if (!everHadProjectRef.current) void persistLastProjectChoice(defaultWorkspace.encoded_name);
      })
      .catch((e) => {
        devLog("ipc", "Failed to load the default workspace:", e);
        setLandingError(userFacingError(e));
      })
      .finally(() => { landingInFlightRef.current = false; });
  }, [initialProjectRestored, currentProject, landingError, onLanded]);

  const retryLanding = useCallback(() => setLandingError(null), []);

  return { currentProject, setCurrentProject, initialProjectRestored, landingError, retryLanding };
}
