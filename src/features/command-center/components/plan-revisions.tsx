/**
 * 方案修订记录（v0.10.2 需求15 批次01 第 7 条）：方案是任务名下的记录，每改一次记一版。
 *
 * 这里画两样，方案卡（主会话末尾固定那张）和看板的「分派方案」确认面板共用：
 * - 版本行：「第 N 版 · 时间 · 谁改的」，标题下那一行；
 * - 折叠的「调整记录」：每次一条（时间、谁改的、一句话摘要），点开一条看那一版的完整方案（只读）。
 *
 * 摘要走 `command_center_plan_revisions`，某一版的完整方案走 `command_center_plan_revision_plan`
 * （点开那一条才读）。换执行者、选模型不单独算一版（决策 E5），不落在这里。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { userFacingError } from "@/lib/user-facing-error";
import { fetchCommandCenterPlanRevisionPlan, fetchCommandCenterPlanRevisions } from "../api";
import { projectNameOf } from "../labels";
import type { PlanRevisionActor, PlanRevisionSource, PlanRevisionSummary } from "../types";

/** 修订记录一条的文案键：「谁 + 哪种改动」，例如「你追加的」「主智能体调整的」。 */
const REVISION_WHO_KEY: Record<PlanRevisionSource, string> = {
  initial: "commandCenter.planCard.revision.who.initial",
  lead_replan: "commandCenter.planCard.revision.who.leadReplan",
  batch: "commandCenter.planCard.revision.who.batch",
  append: "commandCenter.planCard.revision.who.append",
  insert: "commandCenter.planCard.revision.who.insert",
  edit: "commandCenter.planCard.revision.who.edit",
  move: "commandCenter.planCard.revision.who.move",
  remove: "commandCenter.planCard.revision.who.remove",
  upgrade: "commandCenter.planCard.revision.who.upgrade",
  skip: "commandCenter.planCard.revision.who.skip",
};

const ACTOR_KEY: Record<PlanRevisionActor, string> = {
  lead: "commandCenter.planCard.revision.actorLead",
  user: "commandCenter.planCard.revision.actorUser",
  system: "commandCenter.planCard.revision.actorSystem",
};

/** 「谁改的」那一小段（决策清单的写法：「你追加的」「主智能体调整的」）。 */
export function revisionWhoPhrase(t: (key: string, options?: Record<string, string>) => string, summary: PlanRevisionSummary): string {
  return t(REVISION_WHO_KEY[summary.source] ?? "commandCenter.planCard.revision.who.initial", {
    actor: t(ACTOR_KEY[summary.actor] ?? "commandCenter.planCard.revision.actorLead"),
  });
}

/** 修订行的时间：`MM-DD HH:mm`（方案卡上写「12-18 00:04」这个样子）。 */
export function formatRevisionTime(at: number): string {
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return "";
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface RevisionsBox {
  taskId: string;
  /** null = 没读到（后端还没实现 / 读失败）；界面降级成只写「第 N 版」。 */
  revisions: PlanRevisionSummary[] | null;
}

/**
 * 这个任务的历次方案。`revision` 是任务上记的「当前第几版」：又记了一版（数字变了）就重读一次。
 * 后端还没有这一条命令时按「没读到」处理，不报错。
 */
export function usePlanRevisions(taskId: string | null, revision: number): PlanRevisionSummary[] | null {
  const [box, setBox] = useState<RevisionsBox | null>(null);
  useEffect(() => {
    if (taskId === null || revision <= 0) {
      setBox(null);
      return;
    }
    let cancelled = false;
    fetchCommandCenterPlanRevisions(taskId)
      .then((list) => {
        if (cancelled) return;
        // 旧前新后是约定，这里再排一道，不依赖后端的顺序。
        setBox({ taskId, revisions: [...list].sort((a, b) => a.revision - b.revision) });
      })
      .catch(() => {
        if (cancelled) return;
        setBox({ taskId, revisions: null });
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, revision]);
  return box !== null && box.taskId === taskId ? box.revisions : null;
}

/**
 * 版本行 + 折叠的「调整记录」。`revision` 是任务上记的「当前第几版」：0 / null = 还没有方案，
 * 整块不出现。读不到历次方案时只写「第 N 版」。
 */
export function PlanRevisionsArea({ taskId, revision }: { taskId: string | null; revision: number | null }) {
  const { t } = useTranslation();
  const current = revision ?? 0;
  const revisions = usePlanRevisions(taskId, current);
  if (taskId === null || current <= 0) return null;
  const latest =
    revisions !== null
      ? (revisions.find((item) => item.revision === current) ?? revisions[revisions.length - 1] ?? null)
      : null;
  const line =
    latest !== null
      ? t("commandCenter.planCard.revision.line", {
          revision: String(current),
          time: formatRevisionTime(latest.created_at),
          who: revisionWhoPhrase(t, latest),
        })
      : t("commandCenter.planCard.revision.onlyLine", { revision: String(current) });
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1" data-plan-revisions-area="">
      <p className="text-2xs text-muted-foreground" data-plan-card-revision="">
        {line}
      </p>
      {revisions !== null && revisions.length > 0 && (
        <details className="[&[open]]:w-full" data-plan-revisions="">
          <summary className="cursor-pointer select-none text-2xs text-muted-foreground transition-fast hover:text-foreground">
            {t("commandCenter.planCard.revision.revisions")}
          </summary>
          <div className="mt-1 flex w-full flex-col gap-1 rounded-md border border-l2 bg-background/60 p-2">
            {revisions.map((item) => (
              <RevisionEntry key={item.revision} taskId={taskId} summary={item} />
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

/** 调整记录里的一条：时间、谁改的、一句话；点开看那一版的完整方案（只读）。 */
function RevisionEntry({ taskId, summary }: { taskId: string; summary: PlanRevisionSummary }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <div data-plan-revision={summary.revision}>
      <button
        type="button"
        className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 rounded-md px-1.5 py-1 text-left text-2xs text-muted-foreground transition-fast hover:bg-hover hover:text-foreground"
        aria-expanded={open}
        title={summary.reason ?? summary.summary}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="tabular-nums">{formatRevisionTime(summary.created_at)}</span>
        <span>·</span>
        <span>{revisionWhoPhrase(t, summary)}</span>
        <span>·</span>
        <span className="min-w-0 flex-1 truncate">{summary.summary}</span>
      </button>
      {open && <RevisionPlanView taskId={taskId} revision={summary.revision} />}
    </div>
  );
}

/** 某一版的完整方案（只读）：点开那一条才读。 */
function RevisionPlanView({ taskId, revision }: { taskId: string; revision: number }) {
  const { t } = useTranslation();
  const [steps, setSteps] = useState<{ revision: number; plan: { position: number; title: string; project: string }[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setSteps(null);
    setError(null);
    fetchCommandCenterPlanRevisionPlan(taskId, revision)
      .then((plan) => {
        if (cancelled) return;
        setSteps({
          revision,
          plan: plan.map((step) => ({ position: step.position, title: step.title, project: step.project })),
        });
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(userFacingError(e));
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, revision]);
  if (error !== null) {
    return <p className="px-1.5 py-1 text-2xs text-(--state-err-ink)">{error}</p>;
  }
  if (steps === null || steps.revision !== revision) {
    return <p className="px-1.5 py-1 text-2xs text-muted-foreground">{t("commandCenter.loading")}</p>;
  }
  if (steps.plan.length === 0) {
    return <p className="px-1.5 py-1 text-2xs text-muted-foreground">{t("commandCenter.planCard.revision.planEmpty")}</p>;
  }
  return (
    <ol className="mt-0.5 flex flex-col gap-0.5 border-l border-l2 pl-2" data-plan-revision-plan={revision}>
      {steps.plan.map((step, index) => (
        <li key={index} className="text-2xs text-muted-foreground">
          <span className="tabular-nums">{t("commandCenter.step.position", { n: step.position || index + 1 })} ·</span> {step.title}
          <span className="mx-1">·</span>
          {projectNameOf(step.project) ?? step.project}
        </li>
      ))}
    </ol>
  );
}
