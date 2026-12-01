/**
 * 指挥台右栏的「会话」页签：主智能体（分派者）的会话，用常规会话页看（v0.10.0 公司实测反馈轮第 6 条 →
 * 装包后第二轮反馈，用户原话：「直接用常规会话的对话页面就行，没有任何区别……包括各种插件都复用
 * 支持即可」「右侧栏本身在常规会话就是会话区域，只是替换下要显示的区域就行……需要实现的只是数据层面
 * 的区分」）。
 *
 * 做法就是换数据源：这里再挂一个常规会话页，把它的左栏藏起来（指挥台自己有左栏），让它看分派者那条
 * 会话。数据层面的区分有两处：
 * - 会话在哪个目录：分派者的会话跑在 hub 自己的目录下（`command_center_lead_session` 给出），不在任何
 *   项目里——常规会话列表里因此看不到它，只有任务界面显示它。
 * - 哪个智能体：跑分派者的是建任务时选的那个，可能和会话区当前选的不一样。这里给这一份会话页一份
 *   「当前智能体 = 分派者」的上下文，不改会话区的。
 *
 * 人在里面打的字走常规发送入口；引擎在数据层做剩下的事（附任务现状、回合结束按动作块做事、把引擎
 * 自己问分派者的轮次藏起来）——见 `rust:command_center/talk.rs`。
 */
import { useContext, useEffect, useMemo, useState, type ContextType } from "react";
import { useTranslation } from "react-i18next";
import { ChatPage } from "@/pages/chat-page";
import { AgentContext } from "@/agents/AgentContext";
import { CapabilitySet } from "@/agents/types";
import { userFacingError } from "@/lib/user-facing-error";
import type { Project } from "@/types";
import { getLeadSession } from "../api";
import type { LeadSessionInfo } from "../types";
import { InlineNotice } from "./inline-notice";

// 给常规会话页的几个回调必须是稳定的：页面里有按它们做依赖的 effect（换项目 / 换智能体时清选中态），
// 每次渲染给个新的箭头函数，那条 effect 就每次渲染都跑，刚选中的会话立刻被清掉。
const NO_REFRESH = async () => 0;
const NO_NAMES = async () => ({}) as Record<string, string>;
const NO_SWITCH = () => {};

export function LeadConversation({ taskId, taskTitle, hasPlan }: { taskId: string; taskTitle: string; hasPlan: boolean }) {
  const { t } = useTranslation();
  const agentsApi = useContext(AgentContext);
  const [info, setInfo] = useState<LeadSessionInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setInfo(null);
    setError(null);
    getLeadSession(taskId)
      .then((next) => {
        if (!cancelled) setInfo(next);
      })
      .catch((e) => {
        if (!cancelled) setError(userFacingError(e));
      });
    return () => {
      cancelled = true;
    };
  }, [taskId]);

  // 钩子都在前面、早退之前（条件渲染里 hook 数量变了 React 会报错）。
  const { project_path, project_encoded, agent_id, session_id } = info ?? { project_path: "", project_encoded: "", agent_id: "", session_id: null };
  const projectName = t("commandCenter.lead.projectName");
  const project = useMemo<Project>(
    () => ({
      name: projectName,
      path: project_path,
      encoded_name: project_encoded,
      session_count: 0,
      last_active: null,
      has_claude_md: false,
      agent_ids: [agent_id],
      initialized: true,
    }),
    [projectName, project_path, project_encoded, agent_id],
  );
  const scoped = useMemo<ContextType<typeof AgentContext>>(() => {
    // 没有提供者（只有测试会这样）：按「什么都没有」处理，不让它炸。
    const agent = agentsApi?.agents.find((candidate) => candidate.id === agent_id) ?? null;
    return {
      ...agentsApi,
      chatAgentId: agent_id,
      chatAgent: agent,
      chatCapabilities: agent ? new CapabilitySet(agent.capabilities) : null,
      setChatAgent: NO_SWITCH,
    };
  }, [agentsApi, agent_id]);
  // 会话页标题栏写任务名（这条会话的默认标题取自引擎的第一句提示词「你是任务分派者」，不好看）。
  const sessionNames = useMemo<Record<string, string>>(() => (session_id ? { [session_id]: taskTitle } : {}), [session_id, taskTitle]);
  const providerValue = scoped as ContextType<typeof AgentContext>;

  if (error !== null) return <InlineNotice tone="error">{error}</InlineNotice>;
  if (!info) return <p className="text-xs text-muted-foreground">{t("common.loading")}</p>;
  if (!session_id) {
    // 已有方案却找不到会话：多半是升级前建的任务（那时分派者的会话号没记进档案）。
    return (
      <p className="text-sm leading-relaxed text-muted-foreground" data-lead-no-session>
        {t(hasPlan ? "commandCenter.lead.sessionMissing" : "commandCenter.lead.noSession")}
      </p>
    );
  }
  return (
    <AgentContext.Provider value={providerValue}>
      <div className="h-full min-h-0" data-lead-conversation={session_id} data-lead-agent={agent_id}>
        <ChatPage
          currentProject={project}
          hideSidebar
          navigateToSession={session_id}
          onRefresh={NO_REFRESH}
          sessionNames={sessionNames}
          refetchNames={NO_NAMES}
          onSwitchProject={NO_SWITCH}
        />
      </div>
    </AgentContext.Provider>
  );
}
