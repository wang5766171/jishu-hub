/**
 * 主会话输入框上方的方案胶囊（v0.10.2 需求15 批次03 F3，用户 2026-12-19 上午：「固定的整个任务卡片
 * 现在占据太大的会话区域了……增加一个会话上的悬浮胶囊，默认折叠，用户点击再居中展开」）。
 *
 * 挂在会话页「输入框上方」的悬浮位（`composerAbove`，浮在消息区上、不挤占它），只在分派者那条会话里出现
 * （`LeadConversation` 挂的；步骤会话里没有）。任务还没出方案（没有步骤）时不显示。
 *
 * - 默认折叠成一枚：一行摘要「任务名（截断）· 12/25 · 进行中 2 · 需要你处理 1」；「方案待确认」时用醒目
 *   描边，文字写「方案待确认 · 点开确认」。
 * - 点胶囊在窗口正中展开面板（宽约 960px、最高约 72vh、内部滚动；点面板外或按 Esc 收起），内容就是
 *   现在那张方案卡的全部（`PlanCardBody`：标题、版本行与调整记录、步骤卡网格、「＋ 追加步骤」、
 *   待确认时的「开始执行」）。
 * - 和任务有关的小条（任务停下来等你 / 上次的调整没成功，`lead-task-notices.tsx`）原来和方案卡挂在
 *   同一个挂点：现在浮在胶囊上方，不丢。
 */
import { useContext, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ListChecks } from "lucide-react";
import { cn } from "@/lib/utils";
import { CommandCenterContext } from "../use-command-center";
import type { CommandCenterStep, TaskDetail } from "../types";
import { LeadTaskNotices } from "./lead-task-notices";
import { PlanCardBody, planCardStateOf, planCardTitleOf } from "./plan-card";

/** 输入框上方那一组浮动的东西：小条（有才画）在上、方案胶囊在下。`LeadConversation` 把它交给会话页。 */
export function LeadPlanFloating({ taskId }: { taskId: string }) {
  return (
    <>
      <div className="pointer-events-auto flex w-full max-w-2xl justify-center">
        <LeadTaskNotices taskId={taskId} />
      </div>
      <LeadPlanCapsule taskId={taskId} />
    </>
  );
}

/** 胶囊那行摘要：任务名（截断）· 完成数/总数 · 进行中 n · 需要你处理 n（后两段是 0 就不写）。 */
export function capsuleSummaryOf(
  t: (key: string, options?: Record<string, string>) => string,
  detail: TaskDetail,
): string {
  const state = planCardStateOf(detail.task.status);
  if (state === "awaiting") return t("commandCenter.planCard.capsule.awaiting");
  const steps = detail.steps as readonly CommandCenterStep[];
  const done = steps.filter((step) => step.status === "completed").length;
  const running = steps.filter((step) => step.status === "running").length;
  const attention = steps.filter((step) => step.attention !== "none").length;
  return [
    detail.task.title,
    t("commandCenter.planCard.capsule.progress", { done: String(done), total: String(steps.length) }),
    ...(running > 0 ? [t("commandCenter.planCard.capsule.running", { n: String(running) })] : []),
    ...(attention > 0 ? [t("commandCenter.planCard.capsule.attention", { n: String(attention) })] : []),
  ].join(" · ");
}

function LeadPlanCapsule({ taskId }: { taskId: string }) {
  const { t } = useTranslation();
  const cc = useContext(CommandCenterContext);
  const [open, setOpen] = useState(false);
  const detail = cc !== null && cc.detail !== null && cc.detail.task.id === taskId ? cc.detail : null;
  const steps = detail?.steps ?? null;
  // 任务还没出方案（没有步骤）：不显示胶囊。
  const active = detail !== null && steps !== null && steps.length > 0;
  const state = active ? planCardStateOf(detail.task.status) : null;
  const summary = active ? capsuleSummaryOf(t, detail) : null;
  const latestBatchNo = active ? Math.max(...(steps ?? []).map((step) => step.batch_no), 0) : 1;
  // 收起：Esc（面板里开着下拉时不收——那一按先归下拉自己）。点面板外收起在面板那一层的 onPointerDown 上。
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelector('[data-slot="popover-content"][data-state="open"]')) return;
      setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (!active || summary === null) return null;
  const awaiting = state === "awaiting";
  const title = planCardTitleOf(t, { adjusted: detail.task.plan_revision > 1, batchNo: latestBatchNo });
  return (
    <>
      <button
        type="button"
        data-lead-plan-capsule=""
        data-plan-state={state ?? "none"}
        aria-expanded={open}
        title={t("commandCenter.planCard.capsule.open")}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "pointer-events-auto flex min-w-0 max-w-full items-center gap-1.5 rounded-full border px-3 py-1 text-xs shadow-lift backdrop-menu transition-fast",
          awaiting
            ? "border-primary/70 bg-card/90 text-primary-ink hover:bg-hover"
            : "border-l2 bg-card/85 text-muted-foreground hover:border-l3 hover:text-foreground",
        )}
      >
        <ListChecks className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 truncate">{summary}</span>
      </button>
      {open && (
        // 点面板外收起：整个窗口这一层接住指针；面板自己那一层拦住（不再往下传）。没有遮罩——面板浮在内容上。
        <div
          className="pointer-events-auto fixed inset-0 z-50 flex items-center justify-center p-6"
          data-lead-plan-overlay=""
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) setOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="false"
            aria-label={title}
            data-lead-plan-panel=""
            className="flex max-h-[72vh] w-[60rem] max-w-full flex-col overflow-y-auto rounded-xl border border-l3 bg-card p-2 shadow-panel"
          >
            <PlanCardBody title={title} />
          </div>
        </div>
      )}
    </>
  );
}
