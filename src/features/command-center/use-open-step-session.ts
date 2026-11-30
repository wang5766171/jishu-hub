/**
 * 任务指挥台「进入会话」（v0.10.0 需求2；评审 R4-bis ② 改为不写「上次打开的项目」）。
 *
 * 步骤的会话就是常规会话，走同一条打开路径：项目按路径在清单里找，找不到就按
 * 「添加项目」的同一流程加进来；然后切到该步骤的智能体、临时切到步骤所在的
 * 项目、换到会话页、打开指定的会话。这是一次临时切换——不改写下次启动落在
 * 哪个项目（那是 persistLastProjectChoice 的事，只在人自己挑项目时才写）。
 *
 * 从 App 组件里抽成钩子是为了能单测：打开步骤会话后，不得出现任何写入
 * 「上次打开的项目」的调用。失败向上抛，由指挥台在步骤卡片里页面内提示。
 */
import { useCallback, useRef } from "react";
import { invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";
import { requestPanelActivation } from "@/features/session-kernel/shell/panel-activation";
import { COMMAND_CENTER_STEP_PANEL_PLUGIN_ID } from "@/features/session-kernel/plugins/builtin/command-center-step-panel";
import { isSamePath } from "./labels";
import type { OpenSessionFn } from "./components/step-actions";
import type { Project } from "@/types";

export interface OpenStepSessionDeps {
  /** 当前已知的项目清单（按路径找步骤所在的项目）。 */
  projects: readonly Project[] | null | undefined;
  /** 当前聊天作用域的智能体（步骤没单独指定、又要添加项目时用它）。 */
  chatAgentId: string | null;
  /** 临时切到某个项目——只是切，不写「上次打开的项目」。 */
  setCurrentProject: (project: Project) => void;
  /** 切到某个智能体（会话作用域）。 */
  setChatAgent: (agentId: string) => void;
  /** 换到会话页。 */
  setCurrentPage: () => void;
  /** 打开指定的会话（经既有的一条打开路径）。 */
  openSession: (sessionId: string) => void;
  /** 项目清单重读（添加项目之后）。 */
  refetchProjects: () => Promise<unknown>;
}

/** 在项目清单里按路径找项目（斜杠、大小写差异都认）。 */
export function findStepProject(
  projects: readonly Project[] | null | undefined,
  projectPath: string,
): Project | null {
  return (projects ?? []).find((project) => isSamePath(project.path, projectPath)) ?? null;
}

export function useOpenStepSession(deps: OpenStepSessionDeps): OpenSessionFn {
  const depsRef = useRef(deps);
  depsRef.current = deps;

  return useCallback<OpenSessionFn>(async (projectPath, sessionId, agentId) => {
    const current = depsRef.current;
    try {
      let project = findStepProject(current.projects, projectPath);
      if (!project) {
        project = await invokeCommand<Project>("add_project", {
          agentId: agentId ?? current.chatAgentId ?? "",
          path: projectPath,
        });
        await current.refetchProjects();
      }
      if (agentId && agentId !== current.chatAgentId) {
        current.setChatAgent(agentId);
      }
      // 临时切换：不写「上次打开的项目」。
      current.setCurrentProject(project);
      current.setCurrentPage();
      // 侧边任务面板随会话一起出现：激活请求由面板宿主挂载时消费（面板内容件自己判断
      // 该会话是否属于某个步骤，不属于就收起）。
      requestPanelActivation(COMMAND_CENTER_STEP_PANEL_PLUGIN_ID);
      current.openSession(sessionId);
    } catch (e) {
      devLog("ipc", "[command-center] open step session failed", { projectPath, error: String(e) });
      throw e;
    }
  }, []);
}
