/**
 * 主智能体的动作块还没写完时，会话里不画代码块（v0.10.1 需求4 L2）。
 *
 * 主智能体（分派者）回答人时，要引擎做事就在末尾附一个 ```jishu-action 代码块。直播里它是一个字一个字
 * 到的：以前围栏还没闭合的那一会儿按普通代码块原样画出来（先闪一段 JSON，写完了才变成「主智能体的
 * 决定」）。现在直播阶段就认围栏的起始行：
 *
 * - 看到 ```jishu-action 起始行之后、围栏还没闭合：后面的内容不画，收进占位「正在读取主智能体的决定…」；
 * - 围栏闭合了：交给现有解析（会话插件 `session.command-center-action-note`），画成「主智能体的决定」；
 * - 语言标记还没打完（```` ```jishu- ````）也收进占位；别的代码块（```js / ```python…）一个字不动。
 *
 * 做法：这一页给直播的 Markdown 包一层通用的「代码块换个画法」（`streaming-code-block-override.tsx`，
 * 组件本身不认识任何语言）。`shieldLeadActionBlocks` 把还没写完的动作块换成一段闭合的占位代码块，
 * `render` 把占位和闭合的动作块各画成该有的样子。读会话（回放）不走这里——引擎读会话时会把没收尾的
 * 围栏补齐（`rust:command_center/talk.rs` 的 `tidy_action_fence`），界面按回放的老规矩画。
 */
import { useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { matchBlockRenderer, useBlockRenderers } from "@/features/session-kernel/plugins/mounts/use-block-renderers";
import { ACTION_NOTE_LANGUAGE } from "@/features/session-kernel/plugins/builtin/command-center-action-note";
import {
  StreamingCodeBlockOverrideContext,
  type StreamingCodeBlock,
  type StreamingCodeBlockOverride,
} from "@/components/sessions/streaming-code-block-override";

/** 占位代码块的语言标记：只在直播的前端里用，不落盘。 */
export const ACTION_BLOCK_PENDING_LANGUAGE = "jishu-action-pending";

/** 围栏起始行：行首（最多三个空格）三个以上的反引号，后面是语言标记。 */
const FENCE_OPEN = /^ {0,3}(`{3,})\s*([^`\s]*)[^`]*$/;
/** 围栏收尾行：只有反引号（不比起始行短）。 */
const FENCE_CLOSE = /^ {0,3}(`{3,})\s*$/;
/** 波浪线围栏（~~~）：它里面的反引号围栏不算数。 */
const TILDE_OPEN = /^ {0,3}(~{3,})/;
const TILDE_CLOSE = /^ {0,3}(~{3,})\s*$/;

const PENDING_BLOCK = "```" + ACTION_BLOCK_PENDING_LANGUAGE + "\n```";

/**
 * 把正文里还没写完的动作块换成闭合的占位代码块。返回 `null` = 正文里没有这样一块，原样渲染。
 *
 * 只认「行首三个以上反引号 + 语言标记正好是 jishu-action」的围栏起始行（普通代码块不会被误当动作块）。
 * 语言标记还没打全的那一行（` ```` ```jishu-ac ```` ）也认：它只可能是这一种语言。
 */
export function shieldLeadActionBlocks(text: string): string | null {
  const lines = text.split("\n");
  // 当前在哪种围栏里：反引号（记长度和是不是动作块）/ 波浪线。
  let backtick: { length: number; action: boolean; line: number } | null = null;
  let tilde: { length: number } | null = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (tilde !== null) {
      const close = TILDE_CLOSE.exec(line);
      if (close && close[1].length >= tilde.length) tilde = null;
      continue;
    }
    if (backtick !== null) {
      const close = FENCE_CLOSE.exec(line);
      if (close && close[1].length >= backtick.length) backtick = null;
      continue;
    }
    const tildeOpen = TILDE_OPEN.exec(line);
    if (tildeOpen) {
      tilde = { length: tildeOpen[1].length };
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (!open) continue;
    const language = open[2];
    if (language === ACTION_NOTE_LANGUAGE) {
      backtick = { length: open[1].length, action: true, line: index };
      continue;
    }
    // 语言标记还没打完：只在它正好是这一行的最后一行（后面还没有换行）时认。
    const isLastLine = index === lines.length - 1;
    if (isLastLine && language !== "" && language.length < ACTION_NOTE_LANGUAGE.length && ACTION_NOTE_LANGUAGE.startsWith(language)) {
      return replaceTail(lines, index);
    }
    backtick = { length: open[1].length, action: false, line: index };
  }
  // 走到头还没闭合的动作块：从起始行起整段换成占位。
  if (backtick !== null && backtick.action) return replaceTail(lines, backtick.line);
  return null;
}

function replaceTail(lines: string[], from: number): string {
  // 起始行自己就是独占一行的（围栏只在行首才算）：从它起整段换成占位，前面的话原样留着。
  return [...lines.slice(0, from), PENDING_BLOCK].join("\n");
}

/** 占位：动作块还在写。 */
function LeadActionPending() {
  const { t } = useTranslation();
  return (
    <p
      className="my-1 rounded-md bg-fill px-2 py-1 text-xs text-muted-foreground"
      data-lead-action="pending"
      aria-live="polite"
    >
      {t("commandCenter.stepExecutors.actionPending")}
    </p>
  );
}

/** 闭合的动作块：交给会话插件（和回放同一个渲染件）；插件关着时照默认代码块画。 */
function LeadActionStreamBlock({
  block,
  fallback,
}: {
  block: StreamingCodeBlock;
  fallback: ReactNode;
}) {
  const renderers = useBlockRenderers();
  const hit = matchBlockRenderer(renderers, block.language.toLowerCase(), block.code);
  return hit ? <hit.Component code={block.code} language={block.language} /> : fallback;
}

/**
 * 包在主智能体会话那一页外面：这一页直播里的动作块按上面的规矩画。别的会话不包，一个字不变。
 */
export function LeadActionStreamShield({ children }: { children: ReactNode }) {
  const override = useMemo<StreamingCodeBlockOverride>(
    () => ({
      shield: (text: string) => shieldLeadActionBlocks(text) ?? text,
      render: (block, fallback) =>
        block.language.toLowerCase() === ACTION_BLOCK_PENDING_LANGUAGE ? (
          <LeadActionPending />
        ) : block.language.toLowerCase() === ACTION_NOTE_LANGUAGE ? (
          <LeadActionStreamBlock block={block} fallback={fallback} />
        ) : null,
    }),
    [],
  );
  return (
    <StreamingCodeBlockOverrideContext.Provider value={override}>
      {children}
    </StreamingCodeBlockOverrideContext.Provider>
  );
}
