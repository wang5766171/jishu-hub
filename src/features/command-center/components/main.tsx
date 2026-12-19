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
import { Skeleton } from "@/components/ui/skeleton";
import { clearLaunch, getPendingLeadFirstMessage, useLaunching } from "../lead-first-message";
import { LeadFirstMessageEcho } from "./lead-first-message-echo";
import { useCommandCenter } from "../use-command-center";
import { useViewMode } from "../command-center-view";
import { TaskArtifactsProvider } from "../use-task-artifacts";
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
  // 主智能体的会话开起来（量到 8 秒多）详情才到——这一段里发起页已经卸掉，页面上看不到这句话。
  // 主区自己画着它，直到主智能体的会话页能接着画（后端已把那句话记成「待交接的第一句」、而且正在看的就是
  // 这个任务时详情已经到了）才摘——摘早了会空一下，摘晚了会同时出现两份。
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
  // 详情比后端先到（任务已在档案里、主智能体的会话还没开起来）：会话页这一刻还画不出那句话，主区先不改成
  // 任务页，照旧画「那句话 + 读取中」。
  const holdingLaunch = launching !== null && !launchPending && viewingLaunchTask && detail !== null;
  const launchSkeleton = (
    <div className="flex flex-1 flex-col gap-4 p-5" aria-label={t("commandCenter.loading")} aria-busy="true">
      {launching !== null && <LeadFirstMessageEcho text={launching.text} />}
      <Skeleton className="h-6 w-1/2" />
      <Skeleton className="h-20 w-full" />
      <Skeleton className="h-28 w-full" />
      <Skeleton className="h-28 w-full" />
    </div>
  );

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
    // 正在新建：列表还没到之前不出（免得先闪一下又跳走——清单到了、默认落点会选一个任务）。
    // 表单上的「取消」= 回「会话」页签的新会话页（还是新建）。
    body = cc.listLoading ? (
      <div />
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
        <CommandCenterRightSidebar onOpenSession={onOpenSession} />
      </div>
    </TaskArtifactsProvider>
  );
}
