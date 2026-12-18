/**
 * 停下的说明（v0.10.2 需求15 批次02 17.2）：步骤停下来等人时引擎写的那句话（`stop_note`）在界面上的两块——
 * 「为什么停 / 建议」和可展开的「这一步的动态」。看板的步骤卡和「需要你处理」面板里的步骤卡共用这一份。
 *
 * 是谁停的从 `by` 分得清：你停的句尾带「（你操作的）」；主会话请你定的前面加「主会话看过，」；
 * 系统停的不加（后端那句话里已经写明了「不是你操作的」这类话）。建议为 null 时不出那一行
 * （那时的建议就是卡上默认的那一个按钮：推进 / 重试 / 跳过）。
 */
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { formatClock } from "../labels";
import type { StopNote, TaskEvent } from "../types";

/** 「这一步的动态」最多列几条（设计 17.2：最近 5 条）。 */
export const STEP_ACTIVITY_LIMIT = 5;

/** 带上「是谁停的」的那句话（纯计算，单测直接测它）。 */
export function stopNoteTextOf(t: TFunction, note: StopNote): string {
  if (note.by === "lead") return t("commandCenter.step.byLeadPrefix") + note.text;
  if (note.by === "user") return note.text + t("commandCenter.step.byUserNote");
  return note.text;
}

/** 这一步的时间线（旧前新后，最多最近 5 条；`events` 是整个任务的，这里按步骤过滤）。
 *  先按序排再截最近 5 条——给进来的顺序不保证，不能按输入顺序截。 */
export function stepEventsOf(events: readonly TaskEvent[], stepId: string): TaskEvent[] {
  const own = events.filter((event) => event.step_id === stepId).sort((a, b) => a.seq - b.seq);
  return own.slice(-STEP_ACTIVITY_LIMIT);
}

/** 「为什么停」+「建议」两行（有建议才有第二行）。 */
export function StepStopNote({ note }: { note: StopNote }) {
  const { t } = useTranslation();
  return (
    <div className="mt-2 text-xs leading-snug" data-step-stop-note={note.kind}>
      <p className="text-foreground/90">
        <span className="font-medium text-muted-foreground">{t("commandCenter.step.whyStopped")}：</span>
        {stopNoteTextOf(t, note)}
      </p>
      {note.suggestion !== null && (
        <p className="mt-0.5 text-muted-foreground">
          <span className="font-medium">{t("commandCenter.step.suggestion")}：</span>
          {note.suggestion}
        </p>
      )}
    </div>
  );
}

/** 可展开的「这一步的动态」：这一步最近几条时间线（时间 + 后端给的那句话）。没有记录时整块不出。 */
export function StepActivityDetails({
  events,
  stepId,
}: {
  events: readonly TaskEvent[];
  stepId: string;
}) {
  const { t } = useTranslation();
  const own = stepEventsOf(events, stepId);
  if (own.length === 0) return null;
  return (
    <details className="mt-2" data-step-activity={stepId}>
      <summary className="cursor-pointer select-none text-xs text-muted-foreground hover:text-foreground">
        {t("commandCenter.step.activity")}
      </summary>
      <ul className="mt-1 flex flex-col gap-0.5 rounded-md bg-fill p-2">
        {own.map((event) => (
          <li key={event.seq} className="flex gap-2 text-xs leading-snug">
            <span className="shrink-0 tabular-nums text-muted-foreground">{formatClock(event.at)}</span>
            <span className="min-w-0 break-words text-foreground/90">{event.text}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}
