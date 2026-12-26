/**
 * 任务详情（v0.10.0 需求2，指挥台右栏）：目标与验收标准、审批档、分派模型、
 * 步骤列表、分派者对话、动态，以及任务级的动作。
 *
 * 排法（v0.10.0 用户实测反馈轮，用户：「两侧空白太多，内容都靠下滑」）：两栏——
 * 左栏放主体（要做成什么 / 验收标准、步骤、分派者对话、动态），右栏放这一任务的
 * 设置（项目范围 / 审批方式 / 分派模型 / 执行智能体）与动态。
 * 按容器宽度切换（不按窗口）：窗口窄、或右边出现了「需要你处理」栏把地方挤掉时，
 * 退回一栏，顺序与原先相同（方案确认块 → 要做成什么 / 验收标准 → 设置 → 步骤 → …）。
 * 容器查询的档位：@5xl = 64rem（内容区不到 1024px 时一栏——两栏时左栏不足 600px，文字折得厉害）。
 *
 * 表头上的动作按任务状态给（评审 R1 / R4 ③ / S7）：
 * - 待确认方案：动作都在「分派方案」那一块里（开始执行 / 取消任务 / 以后不再确认）；
 * - 进行中（含待分派 / 分派中 / 需要你处理）：重新分派 + 取消任务；
 * - 已结束（已完成 / 已取消）：只有删除任务。
 *
 * 两种模式（v0.10.0 公司实测反馈轮第 6 条，用户：「任务指挥台应该有看板和会话两种模式」）：看板 = 下面这套
 * （产物列在步骤区下面——装包后第二轮反馈「产物合并进看板tab」）；会话 = 主智能体的会话，就是常规会话页
 * （`LeadConversation`：藏起左栏、看分派者那条会话；装包后第二轮反馈「直接用常规会话的对话页面就行」），
 * 原样铺满这一栏——不另起表头（2026-12-01 公司实测反馈「和常规会话页面一模一样」）。
 * 在顶部任务条上切换；进入一个任务默认落在会话（v0.10.0 装包后第七轮反馈）。
 * 原来只读的「分派者对话」折叠列表被会话模式取代。
 *
 * 看板的内容列与常规会话页的会话列同一条宽度规则（装包后第五轮反馈，用户：「任务指挥台看板的页面，和会话
 * 页面调整成一样的宽度，只是会话页面中间是会话区，看板页面中间是看板内容」）：居中、最宽
 * `max(820px, 70%)`、列内左右各 16——和消息列表 / 输入框用的是同一个变量（`--message-content-max-width`），
 * 两页的列左右缘对齐，换页签只有中间的内容变。能力中心不在这一页的表头里：它浮在主区右上角
 * （`components/main.tsx`）；主区不够宽时内容列顶部让出这一排（`BOARD_HUB_CLEAR_CLASS`），
 * 不和详情第一行右端的操作按钮叠在一起。
 *
 * 批次（v0.10.0 任务批次（原「需求3」））：步骤按批次分组，每组一行可折叠的标题（只有一个批次也显示）。
 * 任务走完（已完成 / 需要处理 / 已取消）后，「步骤」区标题下面出现「安排下一批」的
 * 输入框——写一句这一批要做什么，带着前面所有批次的结果再安排一轮。待确认方案时，
 * 面板里只放这一批（最新批次）的新步骤，前面批次的步骤照旧列在下面。
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useIsSessionStreaming } from "@/hooks/use-stream-store";
import { useActionState } from "../use-action-state";
import { useAgentLabel } from "../use-agent-label";
import { useCommandCenter } from "../use-command-center";
import { getLeadSession } from "../api";
import { planStatusOf } from "../executor-mode";
import { useModelLabel } from "../use-model-label";
import type { ModelRef } from "../types";
import { groupStepsByBatches, isEndedTask, isLiveStep, isSettledTask } from "../labels";
import { lastBatchNoIfAllCompleted, stepProgressSummary } from "../batch-collapse";
import type { TaskBatch, Tier } from "../types";
import { AddBatch } from "./add-batch";
import { AppendStepControl } from "./step-adjust";
import { BatchGroupView } from "./batch-group";
import { InlineNotice } from "./inline-notice";
import { BOARD_HUB_CLEAR_CLASS } from "./right-sidebar";
import { PlanConfirmPanel } from "./plan-confirm-panel";
import type { OpenSessionFn } from "./step-actions";
import { TierSelector } from "./tier-selector";
import { LeadConversation } from "./lead-conversation";
import { TaskArtifactsSection } from "./task-artifacts-section";
import { setViewMode, useViewMode } from "../command-center-view";
import { Timeline } from "./timeline";
import { PlanFailedCard } from "./plan-failed-card";
import { planFailureOf } from "../executor-mode";
import { TwoStepButton } from "./two-step-button";

/** 一栏时的先后（设置块排在「要做成什么」后面）；两栏时左栏自成一组，顺序归零。 */
const NARROW_ORDER_RESET = "@5xl:order-none";

export interface TaskDetailProps {
  onOpenSession?: OpenSessionFn;
}

export function TaskDetail({ onOpenSession }: TaskDetailProps) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const action = useActionState();
  // 智能体写名字不写标识：与聊天页智能体切换器同一来源；分派模型显示模型选择器里的那一项。
  const agentLabelOf = useAgentLabel();
  const taskNow = cc.detail?.task ?? null;
  const dispatcherModelLabel = useModelLabel(
    taskNow?.dispatcher_agent_id ?? null,
    taskNow?.dispatcher_provider ?? null,
    taskNow?.dispatcher_model ?? null,
  );
  // 执行模型（公司实测反馈轮第 7 条）：任务上定格的那个；旧任务没有 → 写明「跟随聊天页的激活模型」。
  const frozenExecutorModel: ModelRef | null =
    taskNow?.executor_provider && taskNow?.executor_model
      ? { provider: taskNow.executor_provider, model: taskNow.executor_model }
      : null;
  const executorModelLabel = useModelLabel(
    taskNow?.executor_agent_id ?? null,
    frozenExecutorModel?.provider ?? null,
    frozenExecutorModel?.model ?? null,
  );
  const [replanOpen, setReplanOpen] = useState(false);
  const [replanText, setReplanText] = useState("");
  // 审批档的乐观值：点下去立刻高亮；成功后数据接管，失败则撤回。
  const [tierOverride, setTierOverride] = useState<{ taskId: string; tier: Tier } | null>(null);
  const tierSeqRef = useRef(0);
  // 批次开合已升级为三处共用的模块级记忆（需求25）：已完成批次默认收起、按任务记、跨页签不丢
  // （`batch-collapse.ts`；以前是这里的组件内存态，换任务 / 重挂载就丢）。
  // 「调整方案」：切到会话页签，并让那一页把光标落到输入框（nonce 变一次聚焦一次）。
  // Hook 一律放在上面那道提前返回之前：同一个挂载着的实例里「详情从没有到有」不许让 Hook 数目变。
  const [chatFocusNonce, setChatFocusNonce] = useState(0);

  const viewMode = useViewMode();
  // 「出方案改成一段」（v0.10.1）：看板「还没有步骤」那一行在这一轮结束了却没交方案时（`lead_no_plan`）照
  // 记录上的话说——主智能体可能在等人到会话页签接着说，不能一直写「正在拆分步骤」。那一句只在主智能体
  // **闲着**的时候写：人已经到会话页签接着说了话、主智能体正在回答时就过时了，回到「正在拆分步骤」，
  // 这一轮结束（要么又记一笔 lead_no_plan、要么方案落地）自然更新。
  // 流状态在 streamStore（不依赖会话页签挂没挂）；会话号还没读到（刚选中 / 读失败 / 旧任务没有）按
  // 「不在输出」处理，不把那句换掉。
  // 会话页签的顶上不再挂这一行（出方案状态不在那里显示，那里只浮动作出错的提示）。
  const planStatus = planStatusOf(cc.detail);
  const waitingOnPlan = planStatus?.kind === "waiting_user";
  // 读到的会话号按「等的是哪个任务的」记（key）：换了任务、或不再等方案时旧值自己对不上 key，不用在
  // effect 里同步清——对不上就当没读到。effect 只在请求回来之后写。
  const leadKey = waitingOnPlan ? (taskNow?.id ?? null) : null;
  // 需求31 B4（R3 同一份数据只等一次）：会话信息指挥台已在选中任务那一拍与详情**同帧并行**读过
  //（use-command-center），看板这句要的会话号直接用它；上下文没接（旧提供方 / 直接挂的测试）才自己读。
  const boardCtxLead = leadKey !== null && cc.leadSession != null && cc.leadSession.task_id === leadKey ? cc.leadSession : null;
  const [leadOwn, setLeadOwn] = useState<{ key: string; sessionId: string | null }>({ key: "", sessionId: null });
  useEffect(() => {
    if (leadKey === null) return;
    if (boardCtxLead !== null) return; // 上下文已给到这份（会话号在或还没解析出来都不重复读）
    if (cc.leadSession != null && cc.leadSessionLoading) return; // 正在读（同帧并行发的那一次）
    let cancelled = false;
    getLeadSession(leadKey)
      .then((info) => {
        if (!cancelled) setLeadOwn({ key: leadKey, sessionId: info.session_id });
      })
      .catch(() => {
        // 读不到会话号：按「不在输出」处理，那句照写。
      });
    return () => {
      cancelled = true;
    };
  }, [leadKey, boardCtxLead, cc.leadSession, cc.leadSessionLoading]);
  const boardLeadSessionId = boardCtxLead !== null ? boardCtxLead.session_id : leadOwn.key === leadKey ? leadOwn.sessionId : null;
  const leadStreaming = useIsSessionStreaming(boardLeadSessionId);
  // 看板上写的那一个（null = 这一拍没有）：waiting_user + 正在输出 → null，其余照 planStatus。
  const boardPlanStatus =
    planStatus !== null && planStatus.kind === "waiting_user" && leadStreaming ? null : planStatus;
  const detail = cc.detail;
  // 需求31 B4：会话页签不等详情——任务壳（标题 / 状态 / 步骤数）清单里就有，够把会话页挂出来
  //（消息读取与会话信息、详情并行，不再串行等三跳）。详情到了同字段接管（值相同，不换行不重挂）。
  // Hook 都在上面那道提前返回之前：同一个挂载实例里「详情从没有到有」Hook 数目不变（本文件既有规矩）。
  const taskFromList = cc.tasks.find((candidate) => candidate.id === cc.selectedTaskId) ?? null;
  const chatShell = detail
    ? { id: detail.task.id, title: detail.task.title, status: detail.task.status, hasPlan: detail.steps.length > 0 }
    : taskFromList
      ? { id: taskFromList.id, title: taskFromList.title, status: taskFromList.status, hasPlan: taskFromList.total_steps > 0 }
      : null;
  // 需求31 B4：会话页签不等详情（见上）；看板仍要详情（表头 / 步骤 / 时间线都是详情里的）。
  if (viewMode === "chat") {
    if (!chatShell) return null; // 清单没到 / 选中刚被清：骨架由 main 管（R5：不出现空主区）
    const showErrorInChat = chatShell.status !== "confirming" && action.error !== null;
    return (
      <div className="relative flex h-full min-h-0 flex-col" data-task-id={chatShell.id} data-task-status={chatShell.status} data-task-view="chat">
        <LeadConversation taskId={chatShell.id} taskTitle={chatShell.title} hasPlan={chatShell.hasPlan} focusNonce={chatFocusNonce} />
        {showErrorInChat && (
          <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex flex-col items-center gap-2 p-2">
            <InlineNotice tone="error" className="pointer-events-auto">{action.error}</InlineNotice>
          </div>
        )}
      </div>
    );
  }
  if (!detail) return null;
  const { task, steps, events } = detail;

  const busy = action.pending !== null;
  const ended = isEndedTask(task.status);
  const confirming = task.status === "confirming";
  const shownTier = tierOverride && tierOverride.taskId === task.id ? tierOverride.tier : task.tier;
  // 批次分组。任务还没有任何步骤（第 1 批还没出方案）时不分组——那说明一句话就够。
  // 待确认方案时最新那一批在「分派方案」面板里，步骤区只列前面的批次（历史）。
  const groups = steps.length > 0 ? groupStepsByBatches(detail.batches, steps) : [];
  // 任务所有批次都已完成时，最后一批默认保持展开（批次02）：用任务的全部批次算（含待确认方案里的
  // 那一批——它没完成就不会触发），算好一个值传给每个批次行，判定不各算一套。
  const allDoneLastNo = lastBatchNoIfAllCompleted(groups);
  const pendingGroup = confirming ? groups[groups.length - 1] : undefined;
  const shownGroups = confirming ? groups.slice(0, -1) : groups;
  // 步骤区里哪一批算「最新的一批」（最新一批不画状态徽标：标题栏的任务条上已经写着任务状态）。
  // 待确认方案时最新一批在「分派方案」面板里，步骤区列的都是前面的批次——没有哪一批算最新：它们的
  // 状态是它们还是最新批次时的，和现在的任务状态（待确认）不是一回事，徽标照画。
  const latestShownBatchNo = confirming
    ? null
    : shownGroups.length > 0
      ? shownGroups[shownGroups.length - 1].no
      : null;
  // 安排下一批：任务走完（已完成 / 需要处理 / 已取消）且已有方案；一批还没走完不叠下一批。
  const canAddBatch = !confirming && isSettledTask(task.status) && steps.length > 0;
  const liveCount = steps.filter((step) => isLiveStep(step.status)).length;
  // 步骤的批次号对不上任何批次记录（不该发生）：照样成一组，按「待分派」显示，不丢步骤。
  const batchOf = (group: (typeof groups)[number]): TaskBatch =>
    group.batch ?? {
      task_id: task.id,
      no: group.no,
      instruction: null,
      status: "pending",
      created_at: task.created_at,
    };
  // 查不到显示名时用中性占位——绝不回落成智能体的内部标识。
  const agentLabel = (id: string | null) =>
    id ? (agentLabelOf(id) ?? t("commandCenter.unknown.agent")) : null;
  const modelLabel = task.dispatcher_model
    ? (dispatcherModelLabel ?? t("commandCenter.loading"))
    : t("commandCenter.detail.modelDefault");
  // 项目范围写候选清单里的显示名（同名项目带上级目录），完整路径放在 title 里。
  const scopeNames = task.project_scope.map((path) => ({ path, name: cc.projectLabel(path) ?? path }));
  const dispatcherLabel = agentLabel(task.dispatcher_agent_id);

  const submitReplan = () => {
    const instruction = replanText.trim();
    void action.run("replan", async () => {
      if (!instruction) throw new Error(t("commandCenter.error.replanEmpty"));
      await cc.replanTask(task.id, instruction);
      setReplanOpen(false);
      setReplanText("");
    });
  };

  const changeTier = (tier: Tier) => {
    if (tier === shownTier) return;
    // 连点两档：只有最后一次的收尾才清乐观值（前一次晚到的收尾不把后一次的高亮抹掉）。
    const seq = ++tierSeqRef.current;
    setTierOverride({ taskId: task.id, tier });
    void action.run("tier", async () => {
      try {
        await cc.setTier(task.id, tier);
      } finally {
        if (seq === tierSeqRef.current) setTierOverride(null);
      }
    });
  };

  const closeReplan = () => {
    setReplanOpen(false);
    setReplanText("");
    action.clearError();
  };

  // 安排下一批：后端要等分派者把方案出完才返回（可能几分钟）。任务转「分派中」后输入框
  // 会收起，失败的那句话仍由这一块顶上的提示给出（动作状态留在详情里，不随输入框卸载）。
  const submitBatch = (instruction: string) =>
    action.run("add-batch", () => cc.addBatch(task.id, instruction));

  const adjustPlan = () => {
    setChatFocusNonce((n) => n + 1);
    setViewMode("chat");
  };

  // 表头只留任务级动作。任务标题和任务状态已经在标题栏的任务条里（`task-bar.tsx`），这里不再写一遍
  // （用户 2026-12-04：「很多重复信息显示，比如标题，需要你处理，这些优化下，不要重复显示」）。
  // 待确认方案时表头没有动作（动作都在下面的「分派方案」里），整行不画。
  const headerActions = !confirming && !ended ? (
    <div className="flex items-center gap-2" data-task-actions="running">
      <Button
        variant="outline"
        size="sm"
        disabled={busy}
        aria-expanded={replanOpen}
        onClick={() => setReplanOpen((open) => !open)}
      >
        {t("commandCenter.detail.replan")}
      </Button>
      <TwoStepButton
        label={t("commandCenter.detail.cancelTask")}
        title={t("commandCenter.detail.cancelTaskHint")}
        onConfirm={() => void action.run("cancel", () => cc.cancelTask(task.id))}
        disabled={busy}
      />
    </div>
  ) : ended ? (
    // 已结束的任务只能删除（评审 S7 / R4 ③）。
    <div className="flex items-center gap-2" data-task-actions="ended">
      <TwoStepButton
        label={t("commandCenter.detail.deleteTask")}
        title={t("commandCenter.detail.deleteTaskHint")}
        onConfirm={() => void action.run("delete", () => cc.deleteTask(task.id))}
        disabled={busy}
      />
    </div>
  ) : null;
  const header = headerActions ? <header className="flex items-start justify-end">{headerActions}</header> : null;

  // 会话模式已提前返回（上面）：这一栏就是常规会话页，原样铺满——不套看板那层「限宽居中 + 边距」的壳，
  // 表头也不另起一行（2026-12-01 公司实测：2560 宽的屏上会话页只占中间一窄条、两边各空出一大块，用户：
  // 「应该和常规会话页面一模一样，感觉被……挤到了中间，导致变形了」）。任务名与状态在标题栏的任务条里，
  // 任务级动作（重新分派 / 取消 / 删除）在看板。动作出错时的提示浮在会话页顶上，不挤占它；
  // 出方案的状态（重试中 / 放弃了 / 没交方案）不在这里显示——写在看板上、收在处理面板里。
  // 需求31 B4 起会话页签不等详情，提前到 Hook 区之后、`if (!detail) return null` 之前（同一副 JSX、
  // 详情没到时任务壳从清单顶上）。

  return (
    // 滚动条的位置常留着（scrollbar-gutter: stable），和会话页的滚动区同一条规则（v0.10.1 需求1 B2-3）：会话页的消息列
    // 按 70% 算最大宽度时底数要扣掉滚动条，看板这边不扣的话两边的列就差一条滚动条的宽度——内容列按 70% 算出来会宽
    // 6 像素左右，右缘对不上（装包后第五轮反馈 CC-S1「看板列 = 会话列」，2026-12-11 集中测试 FB-26 量到差 5.1 像素）。
    <div className="@container h-full overflow-y-auto py-4 [scrollbar-gutter:stable]" data-task-id={task.id} data-task-status={task.status} data-task-view="board">
        {/* 内容列：和常规会话页的会话列同一条宽度规则（居中、最宽 max(820px, 70%)、列内左右各 16）。
            主区不够宽时顶部多留一条，让出浮在右上角的能力中心那一排（`BOARD_HUB_CLEAR_CLASS`）。 */}
        <div
          className={`mx-auto flex w-full max-w-[var(--message-content-max-width)] flex-col gap-4 px-4 ${BOARD_HUB_CLEAR_CLASS}`}
          data-board-column=""
        >
        {header}

        {/* 出方案没拿到（超时 / 连续几次都没拿到 / 你点了停止）：原来收在「需要你处理」面板里，
            v0.10.3 需求2 后半面板去掉后挂到看板详情列顶部（重试 / 调整方案 / 取消都在）。 */}
        {!confirming && !ended && planFailureOf(detail) !== null && (
          <PlanFailedCard reason={planFailureOf(detail) ?? ""} />
        )}

        {!confirming && replanOpen && !ended && (
          <div className="flex items-center gap-1.5">
            <Input
              value={replanText}
              onChange={(e) => setReplanText(e.target.value)}
              placeholder={t("commandCenter.detail.replanPlaceholder")}
              aria-label={t("commandCenter.detail.replanInstruction")}
              className="h-(--control-h-md) flex-1 text-sm"
              disabled={busy}
            />
            <TwoStepButton
              label={t("commandCenter.detail.replanConfirm")}
              onConfirm={submitReplan}
              disabled={busy}
            />
            <Button variant="outline" size="sm" disabled={busy} onClick={closeReplan}>
              {t("common.cancel")}
            </Button>
          </div>
        )}
        {!confirming && action.error !== null && <InlineNotice tone="error">{action.error}</InlineNotice>}

        {/*
          两栏：左 = 主体，右 = 这一任务的设置。窄容器下左栏这层「拆开」（display: contents），
          它的几块各自成为网格项，靠 order 排出原先的先后。
        */}
        <div
          className="grid grid-cols-1 gap-4 @5xl:grid-cols-[minmax(0,1fr)_22rem]"
          data-detail-layout="task-detail"
        >
          <div className="contents @5xl:order-none @5xl:flex @5xl:min-w-0 @5xl:flex-col @5xl:gap-4">
            {confirming && (
              <PlanConfirmPanel
                task={task}
                steps={pendingGroup?.steps ?? steps}
                batchNo={pendingGroup?.no ?? 1}
                executorAgentId={task.executor_agent_id}
                className={`order-first ${NARROW_ORDER_RESET}`}
                onAdjust={adjustPlan}
              />
            )}

            <section className={`flex flex-col gap-3 order-1 ${NARROW_ORDER_RESET}`} data-detail-info>
              <div>
                <h3 className="text-xs font-medium text-muted-foreground">{t("commandCenter.detail.goal")}</h3>
                <p className="mt-1 whitespace-pre-wrap break-words text-sm text-foreground">{task.goal}</p>
              </div>
              <div>
                <h3 className="text-xs font-medium text-muted-foreground">{t("commandCenter.detail.acceptance")}</h3>
                <p className="mt-1 whitespace-pre-wrap break-words text-sm text-foreground">
                  {task.acceptance ?? t("commandCenter.detail.noAcceptance")}
                </p>
              </div>
            </section>

            {/*
              步骤区：按批次分组。待确认方案时最新那一批在「分派方案」面板里，这里只列前面的
              批次（没有历史批次时整块不出——面板里已经有全部步骤了）。
            */}
            {(!confirming || shownGroups.length > 0) && (
              <section
                className={`flex flex-col gap-2 order-3 ${NARROW_ORDER_RESET}`}
                data-detail-steps={confirming ? "history" : "all"}
              >
                <div className="flex items-center gap-2">
                  <h3 className="text-xs font-medium text-muted-foreground">{t("commandCenter.detail.steps")}</h3>
                  {steps.length > 0 && (
                    <span className="text-xs tabular-nums text-muted-foreground" data-detail-progress="">
                      {/* 统一进度串（批次03，R25C-4）：跳过算了结、状态数列全，与胶囊 / 任务卡同一份计算。 */}
                      {stepProgressSummary(t, steps)}
                    </span>
                  )}
                </div>
                {/* 安排下一批：任务走完才出现，放在标题正下方（不用滚到底）。 */}
                {canAddBatch && (
                  <AddBatch
                    taskId={task.id}
                    liveCount={liveCount}
                    busy={busy}
                    onSubmit={submitBatch}
                    className="mb-1"
                  />
                )}
                {shownGroups.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    {/* 这一轮结束了却没交方案（lead_no_plan）：照记录上的话说——主智能体可能在等用户
                        到会话页签接着说，不能一直写「正在拆分步骤」（出方案改成一段，v0.10.1）。
                        它正在回答用户接着说的话时不写：回到「正在拆分步骤」，等这一轮结束自然更新。 */}
                    {boardPlanStatus?.kind === "waiting_user"
                      ? boardPlanStatus.text
                      : task.status === "pending" || task.status === "dispatching"
                        ? t("commandCenter.detail.stepsPending")
                        : t("commandCenter.detail.noSteps")}
                  </p>
                ) : (
                  <div className="flex flex-col gap-3" data-batch-list>
                    {shownGroups.map((group) => (
                      <BatchGroupView
                        key={group.no}
                        batch={batchOf(group)}
                        steps={group.steps}
                        executorAgentId={task.executor_agent_id}
                        task={task}
                        allSteps={steps}
                        events={events}
                        interactionCards={detail.interaction_cards}
                        allDoneLastNo={allDoneLastNo}
                        latest={group.no === latestShownBatchNo}
                        onOpenSession={onOpenSession}
                      />
                    ))}
                    {/* 最底下加一步要快（v0.10.2 需求15 第 2 条）：不经过主智能体，点下去就完成；
                        分派中 / 方案待确认 / 已结束时置灰并写明原因。 */}
                    <AppendStepControl task={task} steps={steps} />
                  </div>
                )}
              </section>
            )}

            {/*
              产物区（公司实测反馈轮第 13 条；装包后第二轮反馈「产物合并进看板tab」）：按批次列出这个任务
              产出的文件，点开在右侧栏里用会话页的产物中心预览（不另做一套）。
            */}
            {steps.length > 0 && (
              <section className={`flex flex-col gap-2 order-4 ${NARROW_ORDER_RESET}`} data-detail-artifacts>
                <TaskArtifactsSection />
              </section>
            )}

            {/* 分派者对话挪到了「会话」模式（v0.10.0 公司实测反馈轮第 6 条）。 */}
          </div>

          {/* 右栏：这一任务的设置与动态。窄容器时设置块排到「要做成什么」后面、动态排在最后。
              v0.10.3 需求2 前半：宽屏右栏固定在视野里不随页面滚走（粘性列，高度到屏幕
              底部）——设置块在上，动态区占满剩下的到屏幕底，放不下才在动态区里滚；窄屏动态区
              排在最后、随内容拉长。 */}
          <div className="contents @5xl:order-none @5xl:flex @5xl:min-h-0 @5xl:min-w-0 @5xl:flex-col @5xl:gap-4 @5xl:col-start-2 @5xl:row-start-1 @5xl:sticky @5xl:top-4 @5xl:h-[calc(100vh-2rem)] @5xl:self-start">
          <aside
            className={`order-2 @5xl:order-none`}
            aria-label={t("commandCenter.detail.settings")}
            data-task-settings
          >
            <div className="flex flex-col gap-4 rounded-lg border border-l2 bg-card p-4">
              <div>
                <h3 className="text-xs font-medium text-muted-foreground">{t("commandCenter.detail.projectScope")}</h3>
                <div className="mt-1.5 flex flex-wrap gap-1.5 text-sm text-foreground">
                  {scopeNames.length === 0 ? (
                    <span className="rounded-md bg-fill px-2 py-0.5 text-xs">{t("commandCenter.detail.scopeUnlimited")}</span>
                  ) : (
                    scopeNames.map(({ path, name }) => (
                      <span key={path} className="rounded-md bg-fill px-2 py-0.5 text-xs" title={path}>
                        {name}
                      </span>
                    ))
                  )}
                </div>
              </div>
              <div className="flex flex-col gap-2">
                <h3 className="text-xs font-medium text-muted-foreground">{t("commandCenter.detail.tier")}</h3>
                <TierSelector
                  stacked
                  value={shownTier}
                  onChange={changeTier}
                  label={t("commandCenter.detail.tier")}
                  disabled={busy || ended}
                />
                <p id="command-center-tier-hint" className="text-xs text-muted-foreground">
                  {t("commandCenter.detail.tierHint")}
                </p>
              </div>
              <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
                <span className="text-xs font-medium leading-5 text-muted-foreground">{t("commandCenter.detail.dispatcher")}</span>
                <span className="min-w-0 break-words text-foreground">
                  {dispatcherLabel ? `${dispatcherLabel} · ` : ""}
                  {modelLabel}
                </span>
                <span className="text-xs font-medium leading-5 text-muted-foreground">{t("commandCenter.detail.executor")}</span>
                <span className="min-w-0 break-words text-foreground" data-task-executor-model>
                  {agentLabel(task.executor_agent_id) ?? t("commandCenter.detail.executorUnspecified")}
                  {" · "}
                  {frozenExecutorModel
                    ? (executorModelLabel ?? t("commandCenter.loading"))
                    : t("commandCenter.detail.executorModelFollowsGlobal")}
                </span>
              </div>
            </div>
          </aside>
          <Timeline events={events} interactionCards={detail.interaction_cards} className={`order-5 flex-1 ${NARROW_ORDER_RESET}`} />
          </div>
        </div>
      </div>
    </div>
  );
}
