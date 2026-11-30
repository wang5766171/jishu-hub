/**
 * 会话模式（v0.10.0 公司实测反馈轮第 6 条，用户：「任务指挥台应该有看板和会话两种模式…它可以识别我的
 * 交流内容是需要新开一个子任务还是给原任务补充内容」）：和这个任务的主智能体（分派者）对话。
 *
 * - 你说的每句话都进分派者自己的会话（和它拆方案、复核、处置是同一份历史）；对话记录里 talk 那一轮
 *   的提示词就是你原话、回答就是给你看的话（后端 `talk.rs`）。
 * - 它自己做的事（拆方案 / 复核 / 处置 / 裁决…）显示成一行小卡片，点开能看这一轮的输入与输出，
 *   不把内部提示词原文摊开。
 * - 发送后记录要等分派者回答才写进对话：这期间把你发的那句先画出来，下面写「正在想」。
 * - 分派者正忙（复核 / 处置）时这句话排在它后面（后端每任务一把锁），界面只看到「正在想」。
 * - 只在会话模式里读对话（`setTranscriptOpen`），切回看板就停。
 */
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { userFacingError } from "@/lib/user-facing-error";
import { DISPATCHER_TURN_KIND_LABEL_KEY, formatClock } from "../labels";
import { useCommandCenter } from "../use-command-center";
import type { DispatcherTurn } from "../types";
import { InlineNotice } from "./inline-notice";

/** 它自己做的事：一行小卡片 + 可展开的输入输出。 */
function InternalTurn({ turn, label }: { turn: DispatcherTurn; label: string }) {
  const { t } = useTranslation();
  return (
    <li className="flex justify-start" data-internal-turn={turn.kind}>
      <details className="max-w-[92%] rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5 text-xs">
        <summary className="cursor-pointer select-none list-none text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
          <span className="mr-1.5 tabular-nums">{formatClock(turn.at)}</span>
          <span className="text-foreground/80">{label}</span>
          {!turn.ok && <span className="ml-1.5 text-destructive">{t("commandCenter.transcript.failed")}</span>}
        </summary>
        <div className="mt-1.5 space-y-1.5">
          <div>
            <div className="text-[11px] text-muted-foreground">{t("commandCenter.transcript.input")}</div>
            <pre className="mt-0.5 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-background p-2 font-mono text-[11px] leading-relaxed text-foreground/80">
              {turn.prompt}
            </pre>
          </div>
          {turn.output !== null && (
            <div>
              <div className="text-[11px] text-muted-foreground">{t("commandCenter.transcript.output")}</div>
              <pre className="mt-0.5 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-background p-2 font-mono text-[11px] leading-relaxed text-foreground/80">
                {turn.output}
              </pre>
            </div>
          )}
        </div>
      </details>
    </li>
  );
}

/** 你说一句、它答一句。 */
function TalkExchange({ turn }: { turn: DispatcherTurn }) {
  const { t } = useTranslation();
  return (
    <>
      <li className="flex justify-end" data-talk-user>
        <div
          className="max-w-[80%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm bg-primary px-3 py-2 text-sm text-primary-foreground"
          title={t("commandCenter.conversation.you")}
        >
          {turn.prompt}
        </div>
      </li>
      <li className="flex justify-start" data-talk-reply>
        <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-bl-sm bg-muted px-3 py-2 text-sm leading-relaxed text-foreground">
          {turn.ok ? turn.output : (turn.output ?? t("commandCenter.transcript.failed"))}
          {!turn.ok && turn.output !== null && (
            <span className="ml-1 text-destructive">（{t("commandCenter.transcript.failed")}）</span>
          )}
        </div>
      </li>
    </>
  );
}

export function DispatcherConversation() {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const taskId = cc.selectedTaskId;
  const setTranscriptOpen = cc.setTranscriptOpen;
  useEffect(() => {
    setTranscriptOpen(true);
    return () => setTranscriptOpen(false);
  }, [setTranscriptOpen]);
  const positions = new Map((cc.detail?.steps ?? []).map((step) => [step.id, step.position]));
  const turns = [...cc.transcript].sort((a, b) => a.at - b.at);

  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // 新内容来了滚到底（直接改滚动容器的位置；jsdom 里没有 scrollIntoView）。
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns.length, pending, busy, error]);

  const send = async (event?: FormEvent) => {
    event?.preventDefault();
    const message = draft.trim();
    if (!message || !taskId || busy) return;
    setBusy(true);
    setError(null);
    setPending(message);
    setDraft("");
    try {
      await cc.talkToDispatcher(taskId, message);
    } catch (e) {
      setError(userFacingError(e));
    } finally {
      setBusy(false);
      setPending(null);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col" data-conversation>
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto rounded-xl border border-border bg-card p-3" data-conversation-scroll>
        {turns.length === 0 && !pending && (
          <p className="text-sm leading-relaxed text-muted-foreground">{t("commandCenter.conversation.empty")}</p>
        )}
        <ol className="flex flex-col gap-2">
          {turns.map((turn, index) =>
            turn.kind === "talk" ? (
              <TalkExchange key={`${turn.at}-${index}`} turn={turn} />
            ) : (
              <InternalTurn
                key={`${turn.at}-${index}`}
                turn={turn}
                label={
                  turn.kind === "review" && turn.step_id && positions.has(turn.step_id)
                    ? t("commandCenter.conversation.reviewStep", { n: positions.get(turn.step_id) })
                    : t(DISPATCHER_TURN_KIND_LABEL_KEY[turn.kind] ?? "commandCenter.unknown.kind")
                }
              />
            ),
          )}
        </ol>
        {pending !== null && (
          <ol className="mt-2 flex flex-col gap-2">
            <li className="flex justify-end" data-talk-pending>
              <div className="max-w-[80%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm bg-primary/70 px-3 py-2 text-sm text-primary-foreground">
                {pending}
              </div>
            </li>
          </ol>
        )}
        {busy && (
          <p className="mt-2 text-xs text-muted-foreground" data-talk-thinking>
            {t("commandCenter.conversation.thinking")}
          </p>
        )}
        {error !== null && (
          <InlineNotice tone="error" className="mt-2">
            {error}
          </InlineNotice>
        )}
      </div>
      <form onSubmit={(event) => void send(event)} className="mt-2 flex shrink-0 items-end gap-2">
        <textarea
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder={t("commandCenter.conversation.placeholder")}
          aria-label={t("commandCenter.conversation.placeholder")}
          rows={2}
          disabled={busy || !taskId}
          className={cn(
            "min-h-9 max-h-40 flex-1 resize-none rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 placeholder:text-muted-foreground disabled:pointer-events-none disabled:opacity-50 dark:bg-input/30",
          )}
        />
        <Button type="submit" size="sm" disabled={busy || draft.trim() === "" || !taskId}>
          {t("commandCenter.conversation.send")}
        </Button>
      </form>
    </div>
  );
}
