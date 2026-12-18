/**
 * 「需要你处理」面板（v0.10.0 需求2，指挥台右栏）：只在这里有卡时才出现。
 * 每件需要人决定的事一张卡：
 * - 步骤疑似卡住 → 最近在做什么 + 查看会话 + 打断 / 推进（评审 R3；只呈报，处置由人决定）；
 * - 步骤受阻 / 失败 → 原因 + 重试 / 跳过 / 推进；卡上带一条「分派者的判断」——出状况后引擎请分派者
 *   看过一眼，它推进了 / 认为要你来决定 / 只给了建议（v0.10.0 公司实测反馈轮第 9 条后半、第 14 条）；
 *   v0.10.2 需求15 批次02 起读步骤上的「停下的说明」（`stop_note`）：为什么停、建议、是谁停的；
 *   另有可展开的「这一步的动态」（`step-stop.tsx`）；
 * - 执行者询问（人工审核，经分派者转述）→ 转述 + 分派者的建议与理由 + 执行者原话
 *   + 同意 / 不同意 / 选项 / 自由答复（评审 R2）；
 * - 高风险操作（全托管下不会自动放行，不经分派者）→ 执行者的原话 + 同意 / 不同意（评审 R5）。
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { deriveAttentionItems, type AttentionRequestItem, type AttentionStepItem } from "../attention-items";
import {
  parseSuggestion,
  rawRequestView,
  readRequestView,
  REQUEST_KIND_LABEL_KEY,
  suggestionLabel,
} from "../labels";
import { useActionState } from "../use-action-state";
import { useCommandCenter } from "../use-command-center";
import { useNow } from "../use-now";
import type { AnswerValue, RequestRecord, TaskEvent } from "../types";
import { InlineNotice } from "./inline-notice";
import { PlanFailedCard } from "./plan-failed-card";
import { RecentProgress } from "./recent-progress";
import { StepActions, type OpenSessionFn } from "./step-actions";
import { StepActivityDetails, StepStopNote } from "./step-stop";

const STEP_TITLE_KEY = {
  stuck: "commandCenter.attention.stepStuck",
  blocked: "commandCenter.attention.stepBlocked",
  failed: "commandCenter.attention.stepFailed",
  manual_review: "commandCenter.attention.stepManualReview",
} as const;

/** 全托管下因为高风险才转给人的请求：不经分派者，没有转述也没有建议。 */
export function isHighRiskRequest(request: Pick<RequestRecord, "escalated_reason">): boolean {
  return request.escalated_reason === "high_risk";
}

function AttentionStepCard({
  item,
  executorAgentId,
  onOpenSession,
  events,
}: {
  item: AttentionStepItem;
  executorAgentId: string | null;
  onOpenSession?: OpenSessionFn;
  /** 任务的全部时间线（v0.10.2 需求15 批次02）：「这一步的动态」按步骤过滤。 */
  events?: readonly TaskEvent[];
}) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const { step, minutesStuck, relaying, dispatcherNote } = item;
  const stopNote = step.stop_note;
  // 停下的说明优先（v0.10.2 需求15 批次02）：那两行已写明为什么停，原来的错误 / 摘要不再重复出。
  const reason = stopNote === null ? (step.error ?? step.result_summary) : null;
  const stuck = step.attention === "stuck";

  return (
    <li
      className="rounded-lg border border-l2 bg-card p-3"
      data-attention-step-id={step.id}
      data-attention-kind={step.attention}
    >
      <h3 className="text-sm font-medium text-foreground">
        {t(step.attention === "none" ? STEP_TITLE_KEY.manual_review : STEP_TITLE_KEY[step.attention], { n: step.position })}
      </h3>
      <p className="mt-0.5 text-xs text-muted-foreground" title={step.project_path}>
        {step.title} · {cc.projectLabel(step.project_path) ?? t("commandCenter.step.noProject")}
      </p>
      {minutesStuck !== null && (
        <p className="mt-1 text-xs text-(--state-err-ink)">
          {t("commandCenter.step.stuckMinutes", { minutes: minutesStuck })}
        </p>
      )}
      {step.attention === "manual_review" && (
        <p className="mt-1 text-xs text-muted-foreground">
          {relaying ? t("commandCenter.attention.relaying") : t("commandCenter.attention.requestFailedHint")}
        </p>
      )}
      {/* 卡片顶部读「停下的说明」（v0.10.2 需求15 批次02 17.2）：主会话请你定的那一句写进「分派者的判断」
          （带它的建议）；你停的 / 系统停的写「为什么停 / 建议」那两行——同一句不写两遍。 */}
      {dispatcherNote !== null ? (
        <div className="mt-2 rounded-md bg-fill px-2 py-1.5 text-xs leading-snug text-foreground/90" data-dispatcher-note={step.id}>
          <p>
            <span className="font-medium text-muted-foreground">{t("commandCenter.attention.dispatcherNote")}：</span>
            {t("commandCenter.step.byLeadPrefix")}
            {dispatcherNote}
          </p>
          {stopNote?.suggestion != null && (
            <p className="mt-0.5">
              {t("commandCenter.attention.suggestionLine", { suggestion: stopNote.suggestion })}
            </p>
          )}
        </div>
      ) : (
        stopNote !== null && <StepStopNote note={stopNote} />
      )}
      {reason !== null && (
        <p
          className={cn("mt-1 line-clamp-3 text-xs leading-snug", step.error ? "text-(--state-err-ink)" : "text-muted-foreground")}
          title={reason}
        >
          {reason}
        </p>
      )}
      {events !== undefined && <StepActivityDetails events={events} stepId={step.id} />}
      {stuck && (
        <RecentProgress className="mt-2" items={step.recent_progress} emptyText={t("commandCenter.step.noRecentProgress")} />
      )}
      <div className="mt-2.5">
        {stuck ? (
          // 疑似卡住：先能去看这一步的会话，再决定打断还是推进。
          <StepActions
            step={step}
            executorAgentId={executorAgentId}
            onOpenSession={onOpenSession}
            enterSessionLabel={t("commandCenter.attention.viewSession")}
          />
        ) : (
          <StepActions step={step} executorAgentId={executorAgentId} showEnterSession={false} />
        )}
      </div>
    </li>
  );
}

function RawRequestDetails({ request }: { request: RequestRecord }) {
  const { t } = useTranslation();
  const raw = rawRequestView(request);
  return (
    <details className="mt-2" data-raw-request={request.id}>
      <summary className="cursor-pointer select-none text-xs text-muted-foreground hover:text-foreground">
        {t("commandCenter.attention.viewRawRequest")}
      </summary>
      <div className="mt-1 rounded-md bg-fill p-2 text-xs leading-relaxed text-foreground/90">
        {request.kind === "approval" ? (
          <p className="whitespace-pre-wrap break-words">
            {raw.tool && raw.summary
              ? t("commandCenter.attention.rawToolSummary", { tool: raw.tool, summary: raw.summary })
              : (raw.tool ?? raw.summary ?? t("commandCenter.attention.fallbackApproval"))}
          </p>
        ) : (
          <>
            {raw.prompt !== null && <p className="whitespace-pre-wrap break-words">{raw.prompt}</p>}
            {raw.options.length > 0 && (
              <ul className="mt-1 flex list-disc flex-col gap-0.5 pl-4">
                {raw.options.map((option) => (
                  <li key={option.id} className="break-words">
                    {option.label || t("commandCenter.attention.unnamedOption")}
                    {option.description ? (
                      <span className="text-muted-foreground"> — {option.description}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            {raw.prompt === null && raw.options.length === 0 && (
              <p className="text-muted-foreground">{t("commandCenter.attention.rawMissing")}</p>
            )}
          </>
        )}
      </div>
    </details>
  );
}

function RequestCard({ item }: { item: AttentionRequestItem }) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const action = useActionState();
  const [text, setText] = useState("");
  const [done, setDone] = useState(false);
  const { request, step } = item;
  const highRisk = isHighRiskRequest(request);
  const view = readRequestView(request);
  const raw = rawRequestView(request);
  const suggestion = parseSuggestion(request.dispatcher_suggestion);
  const suggestionText = suggestion ? suggestionLabel(suggestion, view.options) : null;
  const busy = action.pending !== null;
  // 提问明确说了不接受自由填写时，只留选项与同意 / 不同意。
  const allowText = !(request.kind === "interaction" && view.allowCustomText === false);
  const fallbackText = request.kind === "approval"
    ? t("commandCenter.attention.fallbackApproval")
    : t("commandCenter.attention.fallbackInteraction");

  const answer = (value: AnswerValue) => {
    void action.run("answer", async () => {
      if (value.kind === "text" && !value.value) throw new Error(t("commandCenter.error.answerEmpty"));
      await cc.answerRequest(request.id, value);
      setDone(true);
    });
  };

  return (
    <li
      className="rounded-lg border border-destructive/40 bg-card p-3"
      data-request-id={request.id}
      data-request-state={request.state}
      data-request-risk={request.risk}
      data-request-escalated={request.escalated_reason ?? undefined}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium text-foreground">
          {highRisk ? t("commandCenter.attention.highRiskTitle") : t("commandCenter.attention.request")}
        </h3>
        {!highRisk && (
          <Badge variant="outline" className="shrink-0 text-muted-foreground">
            {t(REQUEST_KIND_LABEL_KEY[request.kind] ?? "commandCenter.unknown.kind")}
          </Badge>
        )}
        {/* 人工审核下遇到高风险操作：照常经分派者，但标出来。 */}
        {!highRisk && request.risk === "high" && (
          <Badge variant="destructive" className="shrink-0">
            {t("commandCenter.attention.highRisk")}
          </Badge>
        )}
        {step && (
          <span className="text-xs text-muted-foreground">
            {t("commandCenter.step.position", { n: step.position })} · {step.title}
          </span>
        )}
      </div>

      {highRisk ? (
        <>
          <p className="mt-1.5 text-xs text-muted-foreground">{t("commandCenter.attention.highRiskNote")}</p>
          <p className="mt-1.5 whitespace-pre-wrap break-words text-sm text-foreground">
            {raw.tool && raw.summary
              ? t("commandCenter.attention.rawToolSummary", { tool: raw.tool, summary: raw.summary })
              : (raw.tool ?? raw.summary ?? fallbackText)}
          </p>
        </>
      ) : (
        <>
          <p className="mt-2 whitespace-pre-wrap break-words text-sm text-foreground">{view.text ?? fallbackText}</p>
          {request.state === "failed" && (
            <InlineNotice tone="info" className="mt-1.5">
              {t("commandCenter.attention.requestFailedHint")}
            </InlineNotice>
          )}
          {suggestionText && (
            <p className="mt-2 text-xs text-muted-foreground" data-suggestion-line={request.id}>
              {t("commandCenter.attention.suggestionLine", {
                suggestion: t(suggestionText.key, suggestionText.params),
              })}
              {request.dispatcher_reason && (
                <span className="ml-1 text-foreground/80">
                  {t("commandCenter.attention.suggestionReason", { reason: request.dispatcher_reason })}
                </span>
              )}
            </p>
          )}
          <RawRequestDetails request={request} />
        </>
      )}

      {done ? (
        <InlineNotice tone="success" className="mt-3">
          {t("commandCenter.attention.sent")}
        </InlineNotice>
      ) : (
        <div className="mt-3 flex flex-col gap-1.5">
          <div className="flex gap-1.5">
            <Button variant="outline" size="sm" className="flex-1" disabled={busy} onClick={() => answer({ kind: "approve" })}>
              {t("commandCenter.attention.approve")}
            </Button>
            <Button variant="outline" size="sm" className="flex-1" disabled={busy} onClick={() => answer({ kind: "deny" })}>
              {t("commandCenter.attention.deny")}
            </Button>
          </div>
          {/* 高风险操作只答同意或不同意：没有分派者的建议，也没有选项可挑。 */}
          {!highRisk &&
            view.options.map((option) => (
              <Button
                key={option.id}
                variant="outline"
                size="sm"
                className="h-auto w-full justify-start py-1.5 whitespace-normal text-left"
                title={option.description ?? undefined}
                disabled={busy}
                onClick={() => answer({ kind: "option", value: option.id })}
              >
                <span className="flex min-w-0 flex-col items-start gap-0.5 text-left">
                  <span className="text-sm">{option.label || t("commandCenter.attention.unnamedOption")}</span>
                  {option.description && (
                    <span className="text-xs font-normal text-muted-foreground">{option.description}</span>
                  )}
                </span>
              </Button>
            ))}
          {!highRisk && allowText && (
            <div className="flex items-center gap-1.5">
              <Input
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder={t("commandCenter.attention.answerPlaceholder")}
                aria-label={t("commandCenter.attention.answer")}
                className="h-(--control-h-md) flex-1 text-sm"
                disabled={busy}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    answer({ kind: "text", value: text.trim() });
                  }
                }}
              />
              <Button size="sm" disabled={busy} onClick={() => answer({ kind: "text", value: text.trim() })}>
                {t("commandCenter.attention.answer")}
              </Button>
            </div>
          )}
        </div>
      )}
      {action.error !== null && (
        <InlineNotice tone="error" className="mt-2">
          {action.error}
        </InlineNotice>
      )}
    </li>
  );
}

/** 当前选中的任务有几件要处理的事（0 = 没选任务或没有）。右侧栏据此自动打开 / 显示角标。 */
export function useAttentionCount(): number {
  const cc = useCommandCenter();
  const detail = cc.detail;
  if (!detail) return 0;
  return deriveAttentionItems(detail, Date.now()).length;
}

/**
 * 「需要你处理」的卡片列表。外壳、标题行、条数角标、收起钮都由公共右侧栏给
 * （`right-sidebar.tsx` → components/sidebar/right-sidebar）——v0.10.0 装包后第三轮
 * 反馈：原来这里是挤在布局里的固定栏，标题行和会话头对不上、也收不起来。
 */
export function AttentionPanel({ onOpenSession }: { onOpenSession?: OpenSessionFn }) {
  const cc = useCommandCenter();
  // 「几分钟没有新进展」要跟着时间走。
  const now = useNow(30_000);
  const detail = cc.detail;
  if (!detail) return null;
  const items = deriveAttentionItems(detail, now);
  if (items.length === 0) return null;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-3">
      <ul className="flex flex-col gap-2.5">
        {items.map((item) =>
          item.type === "step" ? (
            <AttentionStepCard
              key={item.key}
              item={item}
              executorAgentId={detail.task.executor_agent_id}
              onOpenSession={onOpenSession}
              events={detail.events}
            />
          ) : item.type === "plan" ? (
            // 出方案没拿到（超时 / 连续几次都没拿到 / 你点了停止）：重试 / 调整方案 / 取消任务。
            <PlanFailedCard key={item.key} reason={item.reason} />
          ) : (
            <RequestCard key={item.key} item={item} />
          ),
        )}
      </ul>
    </div>
  );
}
