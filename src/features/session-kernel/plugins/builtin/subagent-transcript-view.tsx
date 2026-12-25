/**
 * 子代理过程视图（v0.10.3 需求13 批次03 抽出，批次05 搬成独立模块）：一个子代理 / 一步执行者
 * 的完整过程（它说的话、调的工具、结果），常规会话页同一套消息画法（MessageView，只读 flat，
 * 确认61「不自画会话界面」）；还在跑时数据面在上层按节奏拉，视图只管「贴底跟随」。批次04 起
 * 它活在右侧侧边栏里（对话区不动）。
 *
 * 独立成模块的原因：待办插件的子代理面（todo-board-subagent.tsx）与指挥台特性目录的任务步骤侧栏
 * （features/command-center/todo-task-steps.tsx）都要用同一个视图——两边都引它，不互相引（避免循环）。
 * 纯展示件，不含任务语义、不含数据装配。
 */
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Loader2 } from "lucide-react";
import { MessageView } from "@/components/sessions/message-view";
import type { Message } from "@/types";
import type { SubagentCallView } from "./todo-subagent";

export function SubagentTranscriptView({
  call,
  messages,
  error,
  running,
  sessionId,
  projectPath,
  onBack,
}: {
  call: SubagentCallView;
  messages: Message[];
  error: string | null;
  running: boolean;
  sessionId: string | null;
  projectPath: string | null;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const tr = (key: string, fallback: string) => (t(key) === key ? fallback : t(key));
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);
  const messageCount = messages.length;

  // 还在跑持续更新：用户没往上翻（贴底）时，新内容到了跟到底部。
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messageCount]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-subagent-transcript={call.callId}>
      <div className="flex items-center gap-2 border-b border-l1 px-2 py-1.5">
        <button
          type="button"
          onClick={onBack}
          data-subagent-back=""
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-muted-foreground transition-fast hover:bg-hover hover:text-foreground"
        >
          <ArrowLeft className="h-3 w-3" />
          {tr("sessionPlugins.todoBoard.backToTodos", "回到待办")}
        </button>
        <span className="ml-auto inline-flex min-w-0 items-center gap-1 text-2xs text-muted-foreground">
          {running && <Loader2 className="h-3 w-3 animate-spin text-primary-ink" />}
          <span className="truncate font-medium text-foreground/85">{call.agentName}</span>
        </span>
      </div>
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-y-auto py-1"
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {error ? (
          <div className="p-3 text-xs text-muted-foreground" data-subagent-transcript-error="">
            {tr("sessionPlugins.todoBoard.transcriptUnavailable", "暂时读不到它的过程记录")}
            {`: ${error}`}
          </div>
        ) : messages.length === 0 ? (
          <div className="p-3 text-xs text-muted-foreground">
            {tr("sessionPlugins.todoBoard.transcriptLoading", "正在读它的过程记录…")}
          </div>
        ) : (
          <MessageView
            messages={messages}
            sessionId={sessionId}
            flat
            scrollContainerRef={scrollRef}
            projectPath={projectPath}
          />
        )}
      </div>
    </div>
  );
}
