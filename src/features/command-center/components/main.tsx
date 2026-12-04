/**
 * 任务指挥台的右栏（v0.10.0 用户实测反馈轮）：标题、入口、列表、新建、设置都在左栏，
 * 这里只放「当前这一项的内容」——
 * - 没选任务 = 正在新建（v0.10.0 需求2 装包后第八轮反馈第 3 / 4 条）：两个页签各是「新建」的一副样子——
 *   「会话」页签里是常规新会话页（`start-from-conversation.tsx`：直接说一句话发起任务，选的智能体 / 模型就是
 *   分派者、「+」旁边选审批方式）；「看板」页签里是新建任务表单。切页签就在这两副样子之间切，表单里打到
 *   一半的内容不丢。左栏「新建任务」落到「会话」页签的新会话页（第七轮反馈第 1 条）。
 * - 选中任务：任务详情；右侧是公共右侧栏（`right-sidebar.tsx`）：有需要你处理的事时
 *   「需要你处理」在那里打开，看板的能力中心点开的插件也在那里（v0.10.0 装包后第三轮反馈）。
 *
 * 看板的能力中心浮在主区右上角：是主区上面一层不随内容滚动的浮层，不跟着内容列走。装包后第五轮
 * 反馈要的是「和会话页相同的位置」；2026-12-04 用户：「任务指挥台的能力中心位置没有贴右上角」——
 * 现在贴主区右上角、和详情第一行的操作按钮同一行（位置见 `BOARD_HUB_POSITION_CLASS`）。主区不够宽
 * 时看板的内容列顶部让出这一排（`BOARD_HUB_CLEAR_CLASS`），不和那些按钮叠在一起。
 * 只在看板上、选中了任务时画；「会话」页签里那套会话页有自己的能力中心。
 */
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useCommandCenter } from "../use-command-center";
import { useViewMode } from "../command-center-view";
import { TaskArtifactsProvider } from "../use-task-artifacts";
import type { OpenSessionFn } from "./step-actions";
import { CreateTaskForm } from "./create-task-form";
import { InlineNotice } from "./inline-notice";
import { BOARD_HUB_POSITION_CLASS, BoardHub, CommandCenterRightSidebar } from "./right-sidebar";
import { TaskDetail } from "./task-detail";
import { StartFromConversation } from "./start-from-conversation";

export function CommandCenterMain({ onOpenSession }: { onOpenSession: OpenSessionFn }) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const viewMode = useViewMode();
  const { selectedTaskId, closeCreateForm } = cc;

  let body;
  if (selectedTaskId === null) {
    // 正在新建：列表还没到之前不出（免得先闪一下又跳走——清单到了、默认落点会选一个任务）。
    // 表单上的「取消」= 回「会话」页签的新会话页（还是新建）。
    body = cc.listLoading ? (
      <div />
    ) : viewMode === "chat" ? (
      <StartFromConversation />
    ) : (
      <CreateTaskForm onCancel={closeCreateForm} />
    );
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
      <div className="flex flex-1 flex-col gap-4 p-5" aria-label={t("commandCenter.loading")} aria-busy="true">
        <Skeleton className="h-6 w-1/2" />
        <Skeleton className="h-20 w-full" />
        <Skeleton className="h-28 w-full" />
        <Skeleton className="h-28 w-full" />
      </div>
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
