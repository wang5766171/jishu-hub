/**
 * 任务指挥台的右栏（v0.10.0 用户实测反馈轮）：标题、入口、列表、新建、设置都在左栏，
 * 这里只放「当前这一项的内容」——
 * - 新建中（`cc.creating`）：新建任务表单——从会话页签的发起框里的「填写表单新建」进；
 * - 没选任务：「会话」页签里是一句话发起任务的输入框（`start-from-conversation.tsx`；左栏「新建任务」
 *   也落到这里，v0.10.0 装包后第七轮反馈第 1 条）；看板页签里——
 *   还没有任务 → 引导 +「新建第一个任务」；有任务 → 提示从左侧选一个；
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
import { ClipboardList, Plus } from "lucide-react";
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
  const { selectedTaskId, creating, startFromConversation, closeCreating } = cc;

  let body;
  if (creating) {
    body = <CreateTaskForm onCreated={closeCreating} onCancel={closeCreating} />;
  } else if (selectedTaskId === null) {
    if (viewMode === "chat") {
      // 「会话」页签里没选任务：直接说一句话发起任务（v0.10.0 需求2 装包后第七轮反馈第 1 条，用户：
      // 「可以通过会话直接发起任务」）。列表还没到之前不出，免得先闪一下输入框又跳走。
      body = cc.listLoading ? <div /> : <StartFromConversation />;
    } else if (cc.tasks.length === 0) {
      // 列表还没到之前不出引导（免得先闪一下「还没有任务」）。
      body = cc.listLoading ? (
        <div />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 text-muted-foreground" data-command-center-empty>
          <div className="h-14 w-14 rounded-2xl bg-muted flex items-center justify-center">
            <ClipboardList className="h-7 w-7 text-[var(--icon-action)]" />
          </div>
          <p className="text-sm text-foreground">{t("commandCenter.main.emptyTitle")}</p>
          <p className="max-w-xs text-center text-xs leading-relaxed">{t("commandCenter.main.emptyBody")}</p>
          <Button size="sm" className="mt-1" onClick={startFromConversation}>
            <Plus className="h-3.5 w-3.5" />
            {t("commandCenter.main.emptyAction")}
          </Button>
        </div>
      );
    } else {
      body = (
        <div className="flex flex-1 items-center justify-center p-6">
          <p className="max-w-sm text-center text-sm leading-relaxed text-muted-foreground">
            {t("commandCenter.detail.selectHint")}
          </p>
        </div>
      );
    }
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
  const boardHub = !creating && selectedTaskId !== null && cc.detail !== null && viewMode === "board";
  // 产物的读取只在做看板时要（看板上的产物区）。「会话」页签里的产物中心是会话页自己那一层画的、列的是
  // 分派者会话的产物，任务的产物在那里没人看；新建表单打开时看板不在。读一次要把每个步骤的会话都过一遍。
  const artifactsWanted = viewMode === "board" && !creating;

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
            「需要你处理」有事时自动打开，看板插件从能力中心点开。新建表单打开时不摆「需要你处理」
            （表单从发起框进、进时不选任务；见 `right-sidebar.tsx` 的自动打开）。 */}
        <CommandCenterRightSidebar onOpenSession={onOpenSession} />
      </div>
    </TaskArtifactsProvider>
  );
}
