/**
 * 任务指挥台的右栏（v0.10.0 用户实测反馈轮）：标题、入口、列表、新建、设置都在左栏，
 * 这里只放「当前这一项的内容」——
 * - 没选任务 = 正在新建（v0.10.0 需求2 装包后第八轮反馈第 3 / 4 条）：两个页签各是「新建」的一副样子——
 *   「会话」页签里是常规新会话页（`start-from-conversation.tsx`：直接说一句话发起任务，选的智能体 / 模型就是
 *   分派者、「+」旁边选审批方式）；「看板」页签里是新建任务表单。切页签就在这两副样子之间切，表单里打到
 *   一半的内容不丢。左栏「新建任务」页签不动：停在哪一页签，出来的就是哪一副样子。
 * - 选中任务：任务详情；右侧是公共右侧栏（`right-sidebar.tsx`）：有需要你处理的事时
 *   「需要你处理」在那里打开，看板的能力中心点开的插件也在那里（v0.10.0 装包后第三轮反馈）。
 *
 * 看板的能力中心浮在主区右上角：是主区上面一层不随内容滚动的浮层，不跟着内容列走。装包后第五轮
 * 反馈要的是「和会话页相同的位置」；2026-12-04 用户：「任务指挥台的能力中心位置没有贴右上角」——
 * 现在贴主区右上角、和详情第一行的操作按钮同一行（位置见 `BOARD_HUB_POSITION_CLASS`）。主区不够宽
 * 时看板的内容列顶部让出这一排（`BOARD_HUB_CLEAR_CLASS`），不和那些按钮叠在一起。
 * 只在看板上、选中了任务时画；「会话」页签里那套会话页有自己的能力中心。
 */
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { clearLaunch, getPendingLeadFirstMessage, useLaunching } from "../lead-first-message";
import { useCommandCenter } from "../use-command-center";
import { useViewMode } from "../command-center-view";
import { TaskArtifactsProvider } from "../use-task-artifacts";
import { TaskDetailSkeleton } from "./task-detail-skeleton";
import { LeadConversationSkeleton } from "./lead-conversation";
import type { OpenSessionFn } from "./step-actions";
import { CreateTaskForm } from "./create-task-form";
import { InlineNotice } from "./inline-notice";
import { BOARD_HUB_POSITION_CLASS, BoardHub, CommandCenterRightSidebar } from "./right-sidebar";
import { TaskDetail } from "./task-detail";
import { StartFromConversation } from "./start-from-conversation";
import { ArchiveHeldBanner } from "./archive-held-banner";

export function CommandCenterMain({ onOpenSession }: { onOpenSession: OpenSessionFn }) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const viewMode = useViewMode();
  const { selectedTaskId, closeCreateForm } = cc;
  // 发起中的那句话（2026-12-10 反馈第 4 条，真机核对）：任务在档案里一出现主区就换成「详情读取中」，要等后端把
  // 主智能体的会话开起来（量到 8 秒多）详情才到。v0.10.2 需求2 第 3 件起那句话在直播里（发起页和任务的会话栏
  // 都接着画同一条直播），主区不再自己画它；这里只管「什么时候把发起页换成任务的会话栏」——主智能体的会话页
  // 能接着画（后端已把那句话记成「待交接的第一句」、而且正在看的就是这个任务时详情已经到了）才换。
  const launching = useLaunching();
  const detail = cc.detail;
  const launchPending =
    launching !== null && launching.taskId !== null && getPendingLeadFirstMessage(launching.taskId) !== null;
  // 正在看的这个任务是不是发起的那个：任务号回来了按号认；还没回来（后端还在建）按目标那一句话认。
  const viewingLaunchTask =
    launching !== null &&
    selectedTaskId !== null &&
    (launching.taskId !== null
      ? launching.taskId === selectedTaskId
      : detail !== null && detail.task.goal.trim() === launching.goal.trim());
  const launchHandedOver = launching !== null && launchPending && (!viewingLaunchTask || detail !== null);
  useEffect(() => {
    if (launchHandedOver) clearLaunch();
  }, [launchHandedOver]);
  // 详情比后端先到（任务已在档案里、主智能体的会话还没开起来）：主区先不改成任务页，照旧发起页那一屏
  // （那句话在直播里，不空）。
  const holdingLaunch = launching !== null && !launchPending && viewingLaunchTask && detail !== null;
  // 需求27 批次03：详情区骨架按任务详情真实布局对位（表头 / 目标卡 / 步骤行 / 时间线），不再是通用灰条；
  // 详情读取与发起收尾两处共用。读屏语义由 aria-busy 承担（不再画「加载中」文案）。
  // 需求31 B3（R2/R5）：读取期骨架按页签给——「会话」页签画会话骨架（LeadConversationSkeleton，与
  // LeadConversation 读取期同一件），不再画看板骨架（两副骨架的交接就是一次「跳」）；看板页签保留看板骨架。
  const launchSkeleton = viewMode === "board" ? <TaskDetailSkeleton /> : <LeadConversationSkeleton />;

  // 发起中：那句话发出去了、任务的详情还没到——主区一直是发起页。它从按下回车起就按会话页的样子画
  // （start-from-conversation 的 `launchPending`），清单重读、任务刚建出来详情还在读，都不换成骨架
  // （2026-12-14 公司体验反馈第 6 条，用户：「一发送直接就进入第三张图的效果」）。详情到了才换成任务的会话栏。
  // 任务号还没回来那一段（后端建完任务、清单还在重读）：什么任务都没选、或者选中的任务详情还没到、或者
  // 详情到了且它就是发起的那个任务（按目标那一句话认），都还算发起中；这一段里点了别的任务、详情也到了，
  // 就照常画那个任务的。
  const launchingView =
    launching !== null &&
    cc.detailError === null &&
    (launching.taskId === null
      ? selectedTaskId === null || cc.detail === null || viewingLaunchTask
      : viewingLaunchTask);
  let body;
  if (launchingView) {
    body = <StartFromConversation />;
  } else if (selectedTaskId === null) {
    // 正在新建：列表还没到之前不出发起页/表单（免得先闪一下又跳走——清单到了、默认落点会选一个任务）。
    // 需求31 B3（R5/R6）：不再画 <div /> 空主区（闪一块白）——按当前页签画目标页骨架：会话页签画
    // 会话骨架（与详情读取期同一副），看板页签画看板骨架。
    body = cc.listLoading ? (
      launchSkeleton
    ) : viewMode === "chat" ? (
      <StartFromConversation />
    ) : (
      <CreateTaskForm onCancel={closeCreateForm} />
    );
  } else if (holdingLaunch) {
    body = launchSkeleton;
  } else if (cc.detail === null) {
    body = cc.detailError !== null ? (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6">
        <InlineNotice tone="error">
          {t("commandCenter.detail.loadFailed")}：{cc.detailError}
        </InlineNotice>
        <Button variant="outline" size="sm" onClick={() => void cc.refresh(selectedTaskId)}>
          {t("commandCenter.step.retry")}
        </Button>
      </div>
    ) : viewMode === "chat" && cc.tasks.some((task) => task.id === selectedTaskId) ? (
      // 需求31 B4：会话页签不等详情——任务壳（标题 / 状态 / 步骤数）清单里就有，到了就把会话页挂出来
      //（消息读取与详情并行，不再串行等三跳）；会话信息还在读时 LeadConversation 自己画同一副会话骨架。
      // 清单里找不到这个任务（选中刚被清 / 换任务的空档）时照旧画骨架——不出现空主区（R5）。
      <TaskDetail onOpenSession={onOpenSession} />
    ) : (
      launchSkeleton
    );
  } else {
    body = <TaskDetail onOpenSession={onOpenSession} />;
  }

  // 看板的能力中心：看板 + 选中了任务 + 详情读到了，才画（以前画在任务详情的表头里）。
  const boardHub = selectedTaskId !== null && cc.detail !== null && viewMode === "board";
  // 产物的读取只在做看板时要（看板上的产物区）。「会话」页签里的产物中心是会话页自己那一层画的、列的是
  // 分派者会话的产物，任务的产物在那里没人看；正在新建时看板画的是表单。读一次要把每个步骤的会话都过一遍。
  const artifactsWanted = viewMode === "board" && selectedTaskId !== null;

  return (
    <TaskArtifactsProvider detail={cc.detail} active={artifactsWanted}>
      <div className="flex min-h-0 min-w-0 flex-1 bg-background" data-command-center-main>
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {/* 档案被另一个机枢进程占着时顶部一行说明（v0.10.2 需求16）：这里只读不推进，接管自动发生。 */}
          <ArchiveHeldBanner />
          {body}
          {boardHub && (
            <div className="pointer-events-none absolute inset-0 z-20" data-board-hub-layer="">
              <div className={`pointer-events-auto absolute ${BOARD_HUB_POSITION_CLASS}`}>
                <BoardHub />
              </div>
            </div>
          )}
        </main>
        {/* 公共右侧栏的指挥台一侧：外壳贴窗口右缘（fixed），主区由 app 层顶开；
            「需要你处理」有事时自动打开，看板插件从能力中心点开。正在新建时不摆「需要你处理」
            （这时没有选中的任务；见 `right-sidebar.tsx` 的自动打开）。 */}
        <CommandCenterRightSidebar />
      </div>
    </TaskArtifactsProvider>
  );
}
