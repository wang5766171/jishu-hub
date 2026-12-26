import { Fragment, useContext, useEffect, useCallback, memo, useRef, useState } from "react";
import { Loader2, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { retryLine, retryLineInProgress, useRetryWaitElapsed } from "@/lib/retry-reason";
import { useTranslation } from "react-i18next";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { useSessionStream } from "@/hooks/use-stream-store";
import { sanitizeSteerSplits } from "@/features/session-kernel/kernel/steer-projection";
import { InlineImages, stripImagePrompt } from "./inline-image";
// v0.10.1 反馈#9：超长用户气泡折叠 +「完整消息」浮层。
import { FoldableUserContent } from "./user-bubble-fold";
import { EmbeddedToolPills, UserTextWithPills, hasKnownToolToken, scanToolIdsFromText, useSessionToolCats, useSessionToolNames } from "./embedded-tools";
// v0.9.7 需求6 F2：产物引用链接（jishu-artifact://）——Q14：仅助手消息两处接入。
import { jishuUrlTransform } from "@/lib/markdown-url";
import { extractEquipSegments } from "@/lib/equip-segments";
import { ArtifactLink } from "./artifact-link";
import { USER_BUBBLE_CLASS, USER_BUBBLE_WRAP_CLASS } from "./user-bubble";
import { ToolGroup } from "@/components/observability/tool-call-card";
import { resolveToolKind } from "@/components/observability/tool-call-card/types";
import type { ToolCall } from "@/components/observability/tool-call-card";
import type { ContentBlock } from "@/types";
import { InteractionBlockWithRenderers } from "./interaction-card";
import { devLog } from "@/lib/dev-log";
import { dedupeInteractionItems, isInteractionToolName, isInteractionToolUseBlock } from "@/lib/interaction-tools";
import { PhaseDivider, ThinkingBlock } from "./conversation-content";
import { CompactionElapsed } from "./compaction-elapsed";
import { SessionNoticeLine } from "./session-notice-line";
import { StreamingCodeBlockOverrideContext, StreamingPre } from "./streaming-code-block-override";

const REMARK_PLUGINS = [remarkGfm];
const REHYPE_PLUGINS_COMPLETE = [rehypeHighlight];
/** Markdown 的组件映射是固定值——每次渲染新建对象会让 Markdown 组件白白重渲染。
 *  `pre` 走 [`StreamingPre`]：外面没说要换画法时就是默认的 `<pre>`。 */
const STREAM_MARKDOWN_COMPONENTS = { a: ArtifactLink, pre: StreamingPre };

interface StreamingMessageProps {
  /** Session id (pending or real) whose streaming state to render. */
  sessionId: string | null;
  isComplete?: boolean;
  /** v0.9.4 需求10：当前智能体显示名（「正在赶来」文案用；空回退通用文案）。 */
  agentDisplayName?: string | null;
  /**
   * Optional override for the leading user message bubble.
   * When omitted, falls back to the pending user message tracked in the store.
   * Pass `null` to suppress the user bubble entirely (e.g., when the user
   * message is already rendered by `MessageView`).
   */
  userMessage?: string | null;
  /** v0.9.0 需求3 方案 C：userMessage 覆盖时配套的工具 id 快照；缺省回落
   * store 的 pendingToolIds（与 pendingUserMessage 同源）。 */
  userToolIds?: string[];
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>;
  /**
   * 滚动系统的「离开底部」标记（use-chat-scroll 的 isAwayFromBottomRef）。输出内容更新时
   * 要不要把视图拉到底只听它的：用户上翻过、或者滚动系统还在把视图放回记忆里的位置
   *（恢复未到位），都不拉。不传时用组件自己的判定（见 userScrolledRef）。
   */
  isAwayFromBottomRef?: React.RefObject<boolean | null>;
  /** 需求13：回复过程中编辑本条用户消息——非空时流式用户气泡显示编辑入口
   * （rawText=发送原文，newText=编辑后文本；停止回复+截断重发由页面承担）。 */
  onEditUserMessage?: ((rawText: string, newText: string, remainingToolIds?: string[]) => void) | null;
}

export const StreamingMessage = memo(function StreamingMessage({ sessionId, isComplete = false, userMessage, userToolIds, scrollContainerRef, isAwayFromBottomRef, agentDisplayName, onEditUserMessage }: StreamingMessageProps) {
  const state = useSessionStream(sessionId);
  const { t } = useTranslation();
  // 外面有没有人说「直播里的代码块换个画法」（缺省没有：所有会话照旧）。
  const codeBlockOverride = useContext(StreamingCodeBlockOverrideContext);
  // v0.8.1 需求7：用户消息气泡内 pill 显示插件中文名（id→显示名映射）。
  const toolNames = useSessionToolNames(sessionId);
  const toolCats = useSessionToolCats(sessionId);
  const displayText = state?.text ?? "";
  const thinkingText = state?.thinking ?? "";
  const errorText = state?.error ?? "";
  // v0.9.1 需求14：自动重试显性展示——进行态（第 N/M 次）与耗尽后的
  // 最终失败原因（保留至下轮）。
  const autoRetry = state?.autoRetry ?? null;
  // v0.10.1 评审 P2-10：「N 秒后自动重试」只说到点为止——等待结束、重试的请求已经在路上，
  // 横幅就退回「第 N/M 次自动重试中」（计时器在 useRetryWaitElapsed：新一轮等待重新计时、卸载清掉）。
  const retryWaitOver = useRetryWaitElapsed(autoRetry);
  const retryFailed = state?.retryFailed ?? null;
  const toolUses = state?.tools ?? [];
  const content = state?.content ?? [];
  const liveDivider = state?.liveDivider ?? null;
  const steerSplits = state?.steerSplits ?? [];
  const steerTexts = state?.steerTexts ?? [];
  const interactionSplits = state?.interactionSplits ?? [];
  const resolvedUserMessage = userMessage === undefined ? state?.pendingUserMessage ?? undefined : userMessage ?? undefined;
  const resolvedUserToolIds = userToolIds ?? state?.pendingToolIds ?? [];
  // v0.9.8 评审修复轮 R2：输出内容更新时把视图拉到底——拉不拉，挂载那一拍与之后的内容更新
  // 是同一个口径，并且听滚动系统的（isAwayFromBottomRef）。此前挂载即无条件拉底，带一套
  // 自己的「用户上翻过」判定：打开一个正在输出的会话、按滚动记忆刚恢复到中间，气泡一挂载
  // 就被拽到底，滚动记忆等于不生效。
  // 没接滚动系统的标记时才用组件自己的判定：滚动事件之后离底不到 80px 算在底部。
  const userScrolledRef = useRef(false);

  // v0.9.4 需求10：会话阶段判定（用户确认话术）——
  // ② 连接中（无任何内容且首事件未到）→ {agent} 正在赶来
  // ③ 等待模型响应（首事件已到、暂无思考/工具/正文）→ 思考中
  // ④ 思考生成中 → 深度思考中
  // ⑤ 工具调用中（有运行中工具）→ 工具调用中
  // ⑥ 回复生成中（正文输出）→ 处理中
  const hasRunningTool = toolUses.some((tool) => tool.output === undefined);
  const phaseLabel = (() => {
    const hasAnyContent = displayText.length > 0 || thinkingText.length > 0 || toolUses.length > 0 || content.length > 0 || liveDivider !== null;
    if (!hasAnyContent) {
      // v0.9.4 需求12 测试期修复（用户实测切模型卡②）：③「思考中」的权威
      // 信号 = session_resolved（连接建立）；send IPC 返回过早（spawn 中）。
      return state?.sessionResolved || state?.hasReceivedEvent
        ? t("sessions.thinkingDots")
        : (agentDisplayName
          ? t("sessions.agentOnTheWay", "{{name}} 正在赶来...", { name: agentDisplayName })
          : t("sessions.agentOnTheWayGeneric", "智能体正在赶来..."));
    }
    // v0.9.4 需求13：纯压缩流（内容只有 compaction divider）→ 压缩中文案
    //（大上下文压缩可持续 2 分钟+，落"处理中"误导用户以为模型在干活）。
    // v0.9.6 需求1 防御：title 已是终态（已压缩/已取消/失败）不再报「压缩中」。
    if (
      content.length > 0 && displayText.length === 0 && thinkingText.length === 0
      && toolUses.length === 0
      && content.every((b) => b.type === "phase_divider" && b.phase === "compaction")
      && content.every(
        (b) =>
          b.type !== "phase_divider"
          || !["上下文已压缩", "上下文压缩已取消", "上下文压缩失败"].includes(b.title ?? ""),
      )
    ) {
      return t("sessions.compacting", "上下文压缩中...");
    }
    if (hasRunningTool) return t("sessions.toolCalling");
    if (thinkingText.length > 0 && displayText.length === 0) return t("sessions.deepThinking", "深度思考中...");
    return t("sessions.processing");
  })();

  const isNearBottom = useCallback(() => {
    if (!scrollContainerRef?.current) return true;
    const el = scrollContainerRef.current;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }, [scrollContainerRef]);

  const scrollToBottom = useCallback(() => {
    if (isAwayFromBottomRef ? isAwayFromBottomRef.current : userScrolledRef.current) return;
    if (scrollContainerRef?.current) {
      const el = scrollContainerRef.current;
      el.scrollTop = el.scrollHeight;
    }
  }, [scrollContainerRef, isAwayFromBottomRef]);

  // Detect user manual scroll
  useEffect(() => {
    if (isAwayFromBottomRef) return;
    const el = scrollContainerRef?.current;
    if (!el) return;
    // 初值按挂载那一刻的位置定：视图停在中间（刚按滚动记忆恢复），挂载这一拍就不拉
    userScrolledRef.current = !isNearBottom();
    const onScroll = () => {
      userScrolledRef.current = !isNearBottom();
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [scrollContainerRef, isNearBottom, isAwayFromBottomRef]);

  // Scroll to bottom when content updates (only while actively streaming)
  const interactionTextKey = interactionSplits
    .map((item) => `${item.prompt}\n${item.text ?? ""}`)
    .join("\n");
  useEffect(() => {
    if (isComplete) return;
    scrollToBottom();
  }, [displayText, thinkingText, errorText, toolUses.length, content.length, interactionTextKey, liveDivider?.title, scrollToBottom, isComplete]);

  // Map streaming tool calls to the same card model used by persisted messages.
  const streamToolCalls: ToolCall[] = toolUses
    .filter((tool) => !isInteractionToolName(tool.name))
    .map((tool, i) => ({
    id: tool.id || `stream-${i}-${tool.name}`,
    toolName: tool.name,
    kind: resolveToolKind(tool.name, tool.view),
    view: tool.view,
    status: tool.isError && !tool.retriedSuccess ? "error" : isComplete || tool.output !== undefined ? "success" : "running",
    // v0.9.8 需求9-①：重试成功翻转的失败卡——success 态 + 「已重试」徽标。
    retriedSuccess: tool.retriedSuccess,
    input: (typeof tool.input === "object" && tool.input !== null) ? (tool.input as Record<string, unknown>) : {},
    output: tool.output === undefined ? undefined : (
      typeof tool.output === "string" ? tool.output : JSON.stringify(tool.output, null, 2)
    ),
    // v0.9.4 需求8：运行中计时与实时输出快照（后台命令可视化）；
    // endedAt 随 tool_use_result 登记（完成态定格总时长）。
    startedAt: tool.startedAt,
    endedAt: tool.endedAt,
    partialOutput: tool.partialOutput,
    // 需求4 F3：直播路 details 透传（回放路在 message-view resultMap）。
    details: (tool as { details?: Record<string, unknown> }).details,
  }));
  // Split the content array into assistant segments at the indices where Pi
  // injected a steer (user message) mid-turn. With no splits there is a single
  // segment — identical to the previous single-bubble rendering. steerTexts[i]
  // is the guide Pi injected right before segment i+1, so it renders inline
  // between segment i and segment i+1, matching the final committed order
  // instead of staying pinned at the bottom until the turn completes.
  // v0.10.0 流式消息消失修复（原「需求4」）：位置 0 也算——引导在本轮还没有任何输出时就送达（发出消息后紧接着
  // 点引导），它显示在用户气泡之后、正文之前；此前这种引导被直接丢掉。
  // 需求9：合法性过滤收口 steer-projection（与提交路径同一份，防双标）。
  const sanitizedSplits = sanitizeSteerSplits(steerSplits, content.length);
  const userInsertions = [
    ...sanitizedSplits
      .map((index, i) => ({
        kind: "steer" as const,
        index,
        text: steerTexts[i] ?? "",
        order: i,
      }))
      .filter((item) => item.text.length > 0),
    ...dedupeInteractionItems(interactionSplits.map((item) => ({
      ...item,
      answer: item.text ?? "",
    })))
      .filter((item) => item.prompt.trim().length > 0)
      .map((item, i) => ({
        kind: "interaction" as const,
        index: Math.max(0, Math.min(item.index, content.length)),
        text: item.text ?? "",
        prompt: item.prompt ?? "",
        options: item.options ?? [],
        selectedOptions: item.selectedOptions,
        origin: item.origin,
        order: sanitizedSplits.length + i,
      })),
  ].sort((a, b) => a.index - b.index || a.order - b.order);

  type GroupedInsertion =
    | { kind: "steer"; index: number; text: string }
    | {
        kind: "interaction";
        index: number;
        items: Array<{
          prompt: string;
          options: Array<{ option_id: string; label: string; description?: string | null }>;
          text: string;
          selectedOptions?: string[];
        }>;
        origin?: string;
      };

  const groupedInsertions: GroupedInsertion[] = [];
  for (const ins of userInsertions) {
    if (ins.kind === "interaction") {
      const last = groupedInsertions[groupedInsertions.length - 1];
      if (last && last.kind === "interaction" && last.index === ins.index) {
        last.items.push({
          prompt: ins.prompt,
          options: ins.options,
          text: ins.text,
          selectedOptions: ins.selectedOptions,
        });
      } else {
        groupedInsertions.push({
          kind: "interaction",
          index: ins.index,
          items: [{
            prompt: ins.prompt,
            options: ins.options,
            text: ins.text,
            selectedOptions: ins.selectedOptions,
          }],
          origin: ins.origin,
        });
      }
    } else {
      groupedInsertions.push({
        kind: "steer",
        index: ins.index,
        text: ins.text,
      });
    }
  }

  type StreamPart =
    | { kind: "assistant"; content: ContentBlock[] }
    | { kind: "user"; text: string; guided: boolean }
    | {
        kind: "interaction";
        items: Array<{
          prompt: string;
          options: Array<{ option_id: string; label: string; description?: string | null }>;
          answer: string;
          selectedOptions?: string[];
        }>;
        origin?: string;
      };

  const parts: StreamPart[] = [];
  let previousIndex = 0;
  for (const insertion of groupedInsertions) {
    parts.push({
      kind: "assistant",
      content: content.slice(previousIndex, insertion.index),
    });
    if (insertion.kind === "interaction") {
      parts.push({
        kind: "interaction",
        items: insertion.items.map(item => ({
          prompt: item.prompt,
          options: item.options,
          answer: item.text,
          selectedOptions: item.selectedOptions,
        })),
        origin: insertion.origin,
      });
    } else {
      parts.push({
        kind: "user",
        text: insertion.text,
        guided: true,
      });
    }
    previousIndex = insertion.index;
  }
  parts.push({ kind: "assistant", content: content.slice(previousIndex) });
  const lastAssistantPartIndex = parts.reduce(
    (last, part, index) => part.kind === "assistant" ? index : last,
    -1,
  );

  // v0.9.5 需求5 T3 排查：流式 part 渲染点。
  // 日志在提交之后写：渲染期间写日志会同步刷新日志面板，把正在进行的低优先级渲染
  // （如搜索词延迟生效）打断重来——v0.9.8 需求23 实测逐帧空转、搜索永远不生效。
  // 只在交互 part 的构成变化时写：这个 effect 原先没有依赖，每次重渲染都写一条。
  const interactionPartKey = parts
    .filter((part) => part.kind === "interaction")
    .map((part) => part.items.length)
    .join(",");
  useEffect(() => {
    for (const items of interactionPartKey.split(",").filter(Boolean)) {
      devLog("session", "ia-render:stream-part", { items: Number(items) });
    }
  }, [interactionPartKey]);

  return (
    // v0.10.1 需求1 B2-4：这里不加入场动画。真实模型实测：发送后这一块一轮里会挂载两三次（会话号解析前后
    // 换 key 等），样式表里的 message-appear 挂上去一轮要滑入两下；按原话和时刻认「第二次挂载」也认不准。现状本来
    // 就没有消息入场动画，维持不加（见批次测试/问题 的观察）。
    <div className="mx-auto w-full max-w-[var(--message-content-max-width)] space-y-(--space-3) px-4 py-3">
      {/* User message bubble。扩展命令不留用户气泡（与 TUI 一致：命令执行完就回到
          输入提示）——修前执行期间先出一个带编辑入口的气泡、结束后整条消失。 */}
      {resolvedUserMessage && !state?.extensionCommand && (
        <StreamingUserBubble
          text={resolvedUserMessage}
          toolIds={resolvedUserToolIds}
          toolNames={toolNames}
          toolCats={toolCats}
          // v0.10.3 需求2 批次07：机枢代送的回合（完成汇报 / 停下转告 / 排队话）里的用户气泡写「机枢」角标、
          // 不给自己编辑入口——和读盘投影（`origin = hub`）同口径。回合号是开始事件打的（`markHubTurn`）。
          origin={state?.hubTurnNo !== undefined ? "hub" : undefined}
          onEdit={
            onEditUserMessage && state?.hubTurnNo === undefined
              ? (newText, remainingToolIds) => onEditUserMessage(resolvedUserMessage, newText, remainingToolIds)
              : null
          }
        />
      )}

      {/* 只在直播期间存在的分隔线（「正在出方案…」）：不在内容数组里（那个数组的下标被引导 / 交互插入点
          引用着），画在直播区最上面；流一撤就没。 */}
      {liveDivider && !isComplete && (
        <PhaseDividerWithRenderers phase={liveDivider.phase} title={liveDivider.title} />
      )}

      {/* Assistant streaming response — one bubble per segment, with an inline
          guide bubble (steerTexts[i]) rendered between segment i and i+1 when a
          steer was injected mid-turn at a tool-call gap. Error/processing
          marquee attach to the last (still-streaming) segment only. With no
          steer splits there is a single segment, identical to the previous
          single-bubble rendering. */}
      {parts.map((part, i) => {
        if (part.kind === "user") {
          return (
            <UserBubble
              key={`user-insertion-${i}`}
              text={part.text}
              guided={part.guided}
            />
          );
        }

        if (part.kind === "interaction") {
          return (
            <div key={`interaction-${i}`} className="w-full">
              <div className="max-w-full min-w-0 flex flex-col">
                <div className="flex items-center gap-2 mb-0.5 text-2xs">
                  <span className="font-medium text-muted-foreground">{t("sessions.assistant")}</span>
                </div>
                <div className="rounded-xl bg-[var(--message-assistant-bg)] text-[var(--message-assistant-fg)] px-3 py-2 overflow-hidden min-w-0 max-w-full">
                  <InteractionBlockWithRenderers
                    items={part.items}
                    origin={part.origin}
                    defaultOpen={false}
                  />
                </div>
              </div>
            </div>
          );
        }

        const seg = part.content;
        const isLast = i === lastAssistantPartIndex;
        const segRenderItems = buildStreamRenderItems(seg, streamToolCalls);
        const segHasItems = segRenderItems.length > 0;
        const showBubble =
          segHasItems ||
          (isLast && (errorText.length > 0 || !!autoRetry || !!retryFailed));
        const showThinking = isLast && !showBubble && !isComplete;
        if (!showBubble && !showThinking) return null;
        return (
          <Fragment key={`asst-seg-${i}`}>
            <div className="w-full">
              <div className="max-w-full min-w-0 flex flex-col">
                <div className="flex items-center gap-2 mb-0.5 text-2xs">
                  <span className="font-medium text-muted-foreground">{t("sessions.assistant")}</span>
                </div>
                {showThinking ? (
                  <div className="rounded-xl px-3 py-2 bg-[var(--message-assistant-bg)] text-[var(--message-assistant-fg)] overflow-hidden">
                    <div className="flex min-w-0 items-center gap-2 overflow-hidden text-sm font-medium">
                      <span className="processing-marquee">{phaseLabel}</span>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {showBubble && (
                      <div className="rounded-xl bg-[var(--message-assistant-bg)] text-[var(--message-assistant-fg)] px-3 py-2 overflow-hidden min-w-0 max-w-full space-y-2">
                        {segRenderItems.map((item, idx) => {
                          if (item.kind === "tools") {
                            return (
                              <div key={`tools-${i}-${idx}`} className="rounded-[8px]">
                                <ToolGroup calls={item.calls} />
                              </div>
                            );
                          }
                          if (item.block.type === "thinking") {
                            return (
                              <ThinkingBlock
                                key={`thinking-${i}-${idx}`}
                                thinking={item.block.thinking}
                              />
                            );
                          }
                          if (item.block.type === "text") {
                            const renderText = (content: string) => (
                              <ReactMarkdown
                                remarkPlugins={REMARK_PLUGINS}
                                rehypePlugins={isComplete ? REHYPE_PLUGINS_COMPLETE : undefined}
                                urlTransform={jishuUrlTransform}
                                components={STREAM_MARKDOWN_COMPONENTS}
                              >
                                {codeBlockOverride?.shield ? codeBlockOverride.shield(content) : content}
                              </ReactMarkdown>
                            );
                            // 回复里的插件推荐块：直播区只画「整理中」的占位，不画块里的标记和 JSON——没写完是这样，写完了也还是占位。
                            // 卡片要等这一轮结束、消息列表接手以后才画：卡一挂上去就会记「这个会话推过这些」，
                            // 直播区先挂一次、列表里再挂一次，第二次会被「已推过不再推」挡掉，卡反而没了。分段和消息列表用同一份
                            const segments = extractEquipSegments(item.block.text);
                            const hasBlock = segments.some((seg) => seg.type !== "text");
                            return (
                              <div key={`text-${i}-${idx}`} className="markdown-prose overflow-hidden">
                                {hasBlock
                                  ? segments.map((seg, at) =>
                                      seg.type === "text" ? (
                                        seg.content.trim() ? (
                                          <Fragment key={`text-seg-${at}`}>{renderText(seg.content)}</Fragment>
                                        ) : null
                                      ) : (
                                        <div
                                          key={`equip-${at}`}
                                          data-equip-recommend="pending"
                                          data-no-search=""
                                          className="my-1 flex items-center gap-1.5 rounded-[8px] border border-l1 bg-[var(--tool-card-bg)] px-3 py-2 text-xs text-muted-foreground"
                                        >
                                          <Loader2 className="h-3 w-3 animate-spin" />
                                          {t("equip.recommendPending", "正在整理插件推荐…")}
                                        </div>
                                      ),
                                    )
                                  : renderText(item.block.text)}
                              </div>
                            );
                          }
                          if (item.block.type === "phase_divider") {
                            // v0.9.8 需求7 补充轮：压缩进行中，在分隔线下方显示已用时间。
                            const elapsed =
                              item.block.phase === "compaction" && state?.compactionStartedAt != null
                                ? state.compactionStartedAt
                                : null;
                            // v0.9.3 需求10 B1：行级咨询插件接管（未命中回退内置）。
                            return (
                              <Fragment key={`divider-${i}-${idx}`}>
                                <PhaseDividerWithRenderers
                                  phase={item.block.phase}
                                  title={item.block.title}
                                />
                                {elapsed !== null && <CompactionElapsed startedAt={elapsed} />}
                              </Fragment>
                            );
                          }
                          // v0.10.1 需求1 D11 甲：一行「花费 / 损失」提示
                          if (item.block.type === "notice") {
                            return <SessionNoticeLine key={`notice-${i}-${idx}`} notice={item.block.notice} />;
                          }
                          return null;
                        })}
                        {isLast && autoRetry && (
                          <div className="flex items-center gap-2 rounded-[6px] border border-border bg-muted px-2.5 py-2 text-sm text-muted-foreground dark:border-l2 dark:bg-fill dark:text-(--state-warn-ink)">
                            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                            <span title={autoRetry.errorMessage || undefined}>
                              {/* v0.9.1 需求14 + v0.10.1 需求1 C-6：原因分类、多久以后自动重试、第几次（一句话在 retryLine 里拼）；
                                  等待到点（评审 P2-10）就不再写「几秒后」——请求已经在路上，换成「第 N/M 次自动重试中」 */}
                              {retryWaitOver ? retryLineInProgress(autoRetry, t) : retryLine(autoRetry, t)}
                            </span>
                          </div>
                        )}
                        {isLast && retryFailed && (
                          <div className="rounded-[6px] border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-sm text-(--state-err-ink)">
                            {t("sessions.autoRetryExhausted", {
                              attempt: retryFailed.attempt,
                              error: retryFailed.finalError,
                            })}
                          </div>
                        )}
                        {isLast && errorText && (
                          <div className="rounded-[6px] border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-sm text-(--state-err-ink)">
                            {errorText}
                          </div>
                        )}
                        {isLast && !isComplete && (
                          <div className="flex min-w-0 items-center gap-2 overflow-hidden text-sm font-medium">
                            <span className="processing-marquee">{phaseLabel}</span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </Fragment>
        );
      })}
    </div>
  );
});

type StreamRenderItem =
  | { kind: "block"; block: ContentBlock }
  | { kind: "tools"; calls: ToolCall[] };

function buildStreamRenderItems(content: ContentBlock[], calls: ToolCall[]): StreamRenderItem[] {
  const callMap = new Map(calls.map((call) => [call.id, call]));
  const interactionToolUseIds = new Set(
    content
      .filter(isInteractionToolUseBlock)
      .map((block) => block.id),
  );
  const items: StreamRenderItem[] = [];
  let pendingTools: ToolCall[] = [];

  const flushTools = () => {
    if (pendingTools.length === 0) return;
    items.push({ kind: "tools", calls: pendingTools });
    pendingTools = [];
  };

  for (const block of content) {
    if (block.type === "tool_use") {
      if (interactionToolUseIds.has(block.id)) continue;
      const call = callMap.get(block.id);
      if (call) pendingTools.push(call);
      continue;
    }
    if (block.type === "tool_result") {
      if (interactionToolUseIds.has(block.tool_use_id)) continue;
      continue;
    }
    flushTools();
    items.push({ kind: "block", block });
  }

  flushTools();
  return items;
}

/**
 * Inline guide (steer) bubble rendered between assistant segments during
 * streaming. Mirrors the layout of the live bottom placeholder in chat-page
 * (right-aligned user bubble + amber "已引导" chip) so the transition from
 * bottom placeholder → inline, and later → committed message, is seamless.
 */
/** 流式阶段主用户消息（v0.9.0 需求3 方案 C：pill 数据源为 toolIds 元数据——
 * compose 时前端已知、经 streamStore.pendingToolIds 传递；文本标记解析已废弃）。 */
function StreamingUserBubble({ text, toolIds, toolNames, toolCats, onEdit, origin }: { text: string; toolIds: string[]; toolNames: Record<string, string>; toolCats?: Record<string, string>; onEdit?: ((newText: string, remainingToolIds?: string[]) => void) | null; /** v0.10.3 需求2 批次07：`hub` = 机枢代送的那句话（角标写「机枢」）；缺省 = 人自己打的。 */ origin?: string }) {
  const { t } = useTranslation();
  // 需求13：流式中原位编辑（回复过程中可编辑本条——停止回复并重发）。
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  // 需求13 样式反馈：编辑框钉住气泡原宽（textarea 固有默认宽会撑窄自适应
  // 气泡），编辑框透明无边框继承气泡文字样式。
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const [editWidth, setEditWidth] = useState<number | null>(null);
  // 收版反馈：编辑态工具可删可留（重发只带保留的工具调用）。
  const [draftToolIds, setDraftToolIds] = useState<string[]>([]);
  const stripped = stripImagePrompt(text);
  const display = stripped || (text.includes("JISHU_HUB_IMAGES") ? t("sessions.imageOnlyBubble", "📎 发送了附件") : text);
  // 评审 P2-9 修复：纯附件消息（剥图片标记后为空）编辑时置空草稿+占位
  // 文案（原回填整段 JISHU_HUB_IMAGES 标记原文）；不禁用编辑（文本可补充）。
  const imageOnlyEdit = !stripped && text.includes("JISHU_HUB_IMAGES");
  return (
    <div className="w-full flex justify-end" data-user-message="true" data-user-message-origin={origin ?? "user"}>
      <div className={USER_BUBBLE_WRAP_CLASS}>
        <div className="flex items-center gap-2 mb-0.5 text-2xs">
          {/* 机枢代送的那句话（完成汇报 / 停下转告 / 排队话）角标写「机枢」，和回放的用户气泡同一个标记（message-view.tsx）。 */}
          <span className="font-medium text-muted-foreground" data-user-label={origin === "hub" ? "hub" : "user"}>
            {origin === "hub" ? t("sessions.hubDropped") : t("sessions.user")}
          </span>
        </div>
        <div
          ref={bubbleRef}
          // 正文字号跟回放的用户气泡同源（字号设置对两边一样生效）
          style={{ fontSize: "var(--font-size-prose)", ...(editing && editWidth ? { width: Math.max(editWidth, 260) } : {}) }}
          className={`${USER_BUBBLE_CLASS} whitespace-pre-wrap break-all overflow-hidden min-w-0 max-w-full`}
        >
          {editing ? (
            <div className="flex flex-col gap-2" onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                // 需求9 甲：pill 列表空（文本含字样形态）→ 从文本重扫 ids。
                if (draft.trim()) { setEditing(false); onEdit?.(draft.trim(), draftToolIds.length > 0 ? draftToolIds : scanToolIdsFromText(draft.trim(), toolNames)); }
              } else if (e.key === "Escape") {
                setEditing(false);
              }
            }}>
              {draftToolIds.length > 0 && (
                <EmbeddedToolPills
                  toolIds={draftToolIds}
                  toolNames={toolNames}
                  toolCats={toolCats}
                  onRemove={(id) => setDraftToolIds((prev) => prev.filter((x) => x !== id))}
                />
              )}
              {imageOnlyEdit && (
                <p className="text-2xs leading-tight opacity-70">
                  {t("sessions.imageOnlyEditHint", "补充文字重发将不再携带原图片，需要图片请重新上传")}
                </p>
              )}
              <textarea
                autoFocus
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                rows={Math.min(10, Math.max(2, draft.split("\n").length + 1))}
                placeholder={imageOnlyEdit ? t("sessions.imageOnlyEditPlaceholder", "（图片消息）") : undefined}
                className="w-full resize-none rounded-md bg-transparent px-1 py-0.5 font-[inherit] text-[inherit] leading-normal outline-none focus:ring-1 focus:ring-primary/60"
              />
              <div className="flex justify-end gap-1.5">
                {/* 次级按钮（取消）和主按钮（重发）用同一套组件：v0.10.1 需求1 A2-3 */}
                <Button type="button" variant="outline" size="xs" onClick={() => setEditing(false)}>
                  {t("common.cancel", "取消")}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  disabled={!draft.trim()}
                  onClick={() => { const v = draft.trim(); setEditing(false); if (v) onEdit?.(v, draftToolIds.length > 0 ? draftToolIds : scanToolIdsFromText(v, toolNames)); }}
                >
                  {t("sessions.editResend", "重发")}
                </Button>
              </div>
            </div>
          ) : (
            // v0.10.1 反馈#9：超长（约 4 行）折叠，末尾入口开「完整消息」浮层。
            <FoldableUserContent>
              <InlineImages text={text} />
              {/* v0.9.8 需求9 路线甲：正文含可内联 @[名] 字样→就地内联（用户
                  填入位置，与回放同位——修「发送前置/回放末尾」跳位）；无字样
                  （历史形态/无点名）→ 尾随兜底（与回放旧路径同序）。 */}
              {hasKnownToolToken(display, toolNames) ? (
                <UserTextWithPills text={display} toolIds={toolIds} toolNames={toolNames} toolCats={toolCats} />
              ) : (
                <>
                  {display}
                  {toolIds.length > 0 && (
                    <EmbeddedToolPills toolIds={toolIds} toolNames={toolNames} toolCats={toolCats} trailing />
                  )}
                </>
              )}
            </FoldableUserContent>
          )}
        </div>
        {onEdit && !editing && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              if (bubbleRef.current) setEditWidth(bubbleRef.current.offsetWidth);
              // 评审 P2-9 修复：剥图片标记后的文本进草稿（纯附件消息为空串
              // +占位文案），不再回填标记原文。
              setDraft(stripped);
              // 需求9 甲：文本含 @[名] 字样 → pill 列表不置（字样即载体）。
              setDraftToolIds(hasKnownToolToken(stripped, toolNames) ? [] : toolIds);
              setEditing(true);
            }}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 mt-0.5 text-2xs text-muted-foreground hover:text-foreground hover:bg-hover transition-colors"
            title={t("sessions.editLastMessage", "编辑并重发（清空此消息后的回复）")}
          >
            <Pencil className="h-3 w-3" />
            {t("sessions.edit", "编辑")}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * 用户消息气泡的直播面画法（引导内联与「发起任务的第一句话」的投影共用这一个组件——渲染单源）。
 * v0.9.0 需求3 已知取舍：steer 内联气泡（steer_injected echo 驱动）暂无
 * toolIds 通道（需 SteerInjected 事件链扩字段），
 * pill 不渲染；引导占位与回放面 pill 正常。
 */
export function UserBubble({ text, guided }: { text: string; guided?: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="w-full flex justify-end" data-user-message="true">
      <div className={USER_BUBBLE_WRAP_CLASS}>
        <div className="flex items-center gap-2 mb-0.5 text-2xs">
          <span className="font-medium text-muted-foreground">{t("sessions.user")}</span>
          {guided ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-fill px-1.5 py-0.5 font-medium text-(--state-warn-ink)">
              <span className="h-1.5 w-1.5 rounded-full bg-(--state-warn)" />
              {t("sessions.steered")}
            </span>
          ) : null}
        </div>
        <div
          className={`${USER_BUBBLE_CLASS} whitespace-pre-wrap break-all overflow-hidden min-w-0 max-w-full`}
          style={{ fontSize: "var(--font-size-prose)" }}
        >
          {/* v0.10.1 反馈#9：超长（约 4 行）折叠，末尾入口开「完整消息」浮层。 */}
          <FoldableUserContent>
            <InlineImages text={text} />
            {stripImagePrompt(text) || (text.includes("JISHU_HUB_IMAGES") ? t("sessions.imageOnlyBubble", "📎 发送了附件") : text)}
          </FoldableUserContent>
        </div>
      </div>
    </div>
  );
}
import { useBlockRenderers, matchBlockTypeRenderer } from "@/features/session-kernel/plugins/mounts/use-block-renderers";

/** v0.9.3 需求10 B1：phase_divider 流式渲染点行级咨询（message-view 同款）。 */
function PhaseDividerWithRenderers({ phase, title }: { phase: string; title: string }) {
  const renderers = useBlockRenderers();
  const renderer = matchBlockTypeRenderer(renderers, "phase_divider");
  if (renderer) {
    const Block = renderer.BlockComponent;
    return (
      <div>
        <Block block={{ type: "phase_divider", text: phase, title }} />
      </div>
    );
  }
  return <PhaseDivider phase={phase} title={title} />;
}
