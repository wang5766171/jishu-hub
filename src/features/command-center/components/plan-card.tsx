/**
 * 会话里的方案卡片（v0.10.0 装包后第四轮反馈，用户：「进入会话页签，也应该能看到之前创建方案的历史
 * 会话记录。方案应该在会话中直接渲染出来，这样调整好后的方案也直接在会话中直接渲染出来，用户可以在
 * 会话中直接确认方案没有问题，开始执行」）。
 *
 * 它是会话插件 `session.command-center-plan-card` 的内容件（内核里只放描述符）：接管代码块语言
 * `jishu-plan`。这种代码块不是模型写的——读分派者会话时，引擎把落了地的每一版方案换成一条只有这种
 * 代码块的助手消息（`rust:command_center/talk.rs` `project_lead_engine_turns`），内容是落地时记下的
 * 那一笔（`plan_adopted` 事件的 data）：
 *
 *   { latest, batch_no, reason, adjusted, plan: { title, steps: [{ id, title, instruction, project, depends_on, agent }] } }
 *
 * 于是主智能体出的每一版方案都按先后留在会话里；最新一张卡片（`latest`）跟着任务状态走：待确认方案时
 * 卡上有「开始执行」，在会话里就能确认。
 */
import { createContext, useContext, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { MessageSquareMore } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CommandCenterContext } from "../use-command-center";
import { useAgentLabel } from "../use-agent-label";
import type { CommandCenterTask } from "../types";
import { useActionState } from "../use-action-state";

/** 分派者那条会话属于哪个任务、任务现在什么状态（`LeadConversation` 给；不在那里面时为空）。 */
export interface LeadTaskContextValue {
  taskId: string | null;
  taskStatus: CommandCenterTask["status"] | null;
}

export const LeadTaskContext = createContext<LeadTaskContextValue>({ taskId: null, taskStatus: null });

interface PlanStep {
  id: string;
  title: string;
  instruction: string;
  project: string;
  depends_on: string[];
  agent?: string | null;
}

/** 代码块里的那份数据（见文件头）。 */
export interface PlanCardData {
  latest: boolean;
  batch_no: number;
  reason: string | null;
  adjusted: boolean;
  plan: { title: string | null; steps: PlanStep[] };
}

/** 卡片的状态：由「是不是最新」和任务状态定。 */
export type PlanCardState = "superseded" | "awaiting" | "adjusting" | "running" | "done" | "cancelled";

export function parsePlanCard(code: string): PlanCardData | null {
  let raw: unknown;
  try {
    raw = JSON.parse(code);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const plan = value.plan as { title?: unknown; steps?: unknown } | undefined;
  if (!plan || !Array.isArray(plan.steps)) return null;
  const steps: PlanStep[] = [];
  for (const item of plan.steps) {
    if (!item || typeof item !== "object") continue;
    const step = item as Record<string, unknown>;
    steps.push({
      id: typeof step.id === "string" ? step.id : "",
      title: typeof step.title === "string" ? step.title : "",
      instruction: typeof step.instruction === "string" ? step.instruction : "",
      project: typeof step.project === "string" ? step.project : "",
      depends_on: Array.isArray(step.depends_on) ? step.depends_on.filter((d): d is string => typeof d === "string") : [],
      agent: typeof step.agent === "string" ? step.agent : null,
    });
  }
  return {
    latest: value.latest === true,
    batch_no: typeof value.batch_no === "number" ? value.batch_no : 1,
    reason: typeof value.reason === "string" ? value.reason : null,
    adjusted: value.adjusted === true,
    plan: { title: typeof plan.title === "string" ? plan.title : null, steps },
  };
}

/** 卡片该显示成什么状态（纯计算，单测直接测它）。 */
export function planCardStateOf(data: Pick<PlanCardData, "latest">, taskStatus: CommandCenterTask["status"] | null): PlanCardState {
  if (!data.latest) return "superseded";
  switch (taskStatus) {
    case "confirming":
      return "awaiting";
    case "pending":
    case "dispatching":
      return "adjusting";
    case "active":
    case "attention":
      return "running";
    case "done":
      return "done";
    case "cancelled":
      return "cancelled";
    default:
      return "adjusting";
  }
}

const basename = (path: string) => {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : path;
};

/** 方案卡片内容件：代码块语言 `jishu-plan`。 */
export function CommandCenterPlanCard({ code }: { code: string }) {
  const { t } = useTranslation();
  const cc = useContext(CommandCenterContext);
  const { taskId, taskStatus } = useContext(LeadTaskContext);
  const action = useActionState();
  // 方案里的 agent 是智能体 id：给人看的是显示名（指挥台别处都这么做，这里此前漏了）
  const agentLabelOf = useAgentLabel();
  const data = useMemo(() => parsePlanCard(code), [code]);
  if (!data) return null;

  // 不在任何任务里（没给任务号）：不报任务状态，也不给「开始执行」。
  const state = taskId !== null ? planCardStateOf(data, taskStatus) : null;
  const busy = action.pending !== null;
  const { steps } = data.plan;
  const indexOf = new Map(steps.map((step, i) => [step.id, i + 1]));
  const title = data.adjusted
    ? t("commandCenter.planCard.adjustedTitle")
    : data.batch_no > 1
      ? t("commandCenter.batch.planTitle", { no: data.batch_no })
      : t("commandCenter.plan.title");
  const stateText: Record<PlanCardState, string | null> = {
    superseded: t("commandCenter.planCard.superseded"),
    adjusting: t("commandCenter.planCard.adjusting"),
    running: t("commandCenter.planCard.running"),
    done: t("commandCenter.planCard.done"),
    cancelled: t("commandCenter.planCard.cancelled"),
    awaiting: null,
  };
  const canStart = state === "awaiting" && cc !== null && taskId !== null;

  return (
    <section
      aria-label={title}
      data-plan-card=""
      data-plan-card-latest={data.latest ? "true" : "false"}
      data-plan-card-state={state ?? "none"}
      className="my-1 flex w-full flex-col gap-2 rounded-xl border border-primary/40 bg-card p-3 text-left"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
          <MessageSquareMore className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {title}
        </h4>
        <span className="text-xs text-muted-foreground">{t("commandCenter.plan.summaryCount", { n: steps.length })}</span>
      </div>
      {/* 不重复「按你的要求」：人自己那句就在卡片上面；分派者写的调整要求是一大段，抄进来只是噪声。 */}
      <ol className="flex flex-col gap-1.5">
        {steps.map((step, index) => (
          <li key={`${step.id}-${index}`} className="rounded-lg border border-border/60 bg-background/60 px-2.5 py-1.5">
            <div className="flex items-start gap-2">
              <span className="mt-0.5 shrink-0 text-xs tabular-nums text-muted-foreground">{index + 1}.</span>
              <div className="min-w-0 flex-1">
                <p className="text-sm text-foreground">{step.title}</p>
                <p className="mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                  {step.project && <span title={step.project}>{basename(step.project)}</span>}
                  {step.depends_on.length > 0 && (
                    <span>
                      {t("commandCenter.planCard.depends", {
                        n: step.depends_on
                          .map((id) => indexOf.get(id))
                          .filter((n): n is number => n !== undefined)
                          .join("、"),
                      })}
                    </span>
                  )}
                  {step.agent && <span>{agentLabelOf(step.agent) ?? t("commandCenter.unknown.agent")}</span>}
                </p>
                {step.instruction && (
                  <details className="mt-1 text-xs text-muted-foreground">
                    <summary className="cursor-pointer select-none hover:text-foreground">{t("commandCenter.planCard.stepDetail")}</summary>
                    <p className="mt-1 whitespace-pre-wrap break-words leading-relaxed text-foreground/90">{step.instruction}</p>
                  </details>
                )}
              </div>
            </div>
          </li>
        ))}
      </ol>
      {state !== null && stateText[state] !== null && <p className="text-xs text-muted-foreground">{stateText[state]}</p>}
      {canStart && (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={busy || steps.length === 0} onClick={() => void action.run("start", () => cc.startTask(taskId))}>
            {t("commandCenter.plan.start")}
          </Button>
          <span className="text-xs text-muted-foreground">{t("commandCenter.planCard.startHint")}</span>
        </div>
      )}
      {action.error !== null && <p className="text-xs text-destructive">{action.error}</p>}
    </section>
  );
}
