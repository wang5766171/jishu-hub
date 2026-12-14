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
 * 做法：这一页给会话页的 Markdown 包一层通用的「代码块换个画法」（`streaming-code-block-override.tsx`，
 * 组件本身不认识任何语言）。`LeadActionStreamShield` 包在整个会话页外面，直播（`streaming-message.tsx`）
 * 和消息列表的回放（`message-view.tsx`）都从 Context 拿到同一份换法：同一条正在输出的助手文字有这两个
 * 渲染者，回放也可能画到还没写完的那条消息（就地重读把磁盘上的半截读回来、停止后的本地提交把流里的
 * 半截正文直接进了列表），防护只挂直播一个会漏。`shieldLeadActionBlocks` 把还没写完的动作块换成一段
 * 闭合的占位代码块，`render` 把占位、闭合的动作块各画成该有的样子——内容是空的闭合块（读会话把没收尾
 * 的围栏补齐后的样子，读到的正是还没写完的那一拍）也画成占位，不按普通代码块画出来。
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

/** 占位：动作块还在写；这一轮已经结束的（`settled`）不写「正在读取」——它不会再写完了。 */
function LeadActionPending({ settled = false }: { settled?: boolean }) {
  const { t } = useTranslation();
  return (
    <p
      className="my-1 rounded-md bg-fill px-2 py-1 text-xs text-muted-foreground"
      data-lead-action={settled ? "unfinished" : "pending"}
      aria-live="polite"
    >
      {t(settled ? "commandCenter.stepExecutors.actionUnfinished" : "commandCenter.stepExecutors.actionPending")}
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
 * 包在主智能体会话那一页外面：这一页里动作块按上面的规矩画——直播和消息列表的回放拿的是同一份换法。
 * 别的会话不包，一个字不变。
 *
 * `live`：这一条会话此刻在输出。没写完的动作块在输出中写「正在读取…」；这一轮已经结束了（停在写一半、
 * 或者收尾时围栏还没补上）就写「没有写完」——不会再写完的东西不能一直挂着「正在读取」。
 */
export function LeadActionStreamShield({ children, live = false }: { children: ReactNode; live?: boolean }) {
  const override = useMemo<StreamingCodeBlockOverride>(
    () => ({
      shield: (text: string) => shieldLeadActionBlocks(text) ?? text,
      render: (block, fallback) => {
        const language = block.language.toLowerCase();
        if (language === ACTION_BLOCK_PENDING_LANGUAGE) return <LeadActionPending settled={!live} />;
        if (language !== ACTION_NOTE_LANGUAGE) return null;
        // 内容是空的闭合动作块：只可能是「读会话把没收尾的围栏补齐了」读到的还没写完那一拍——
        // 照占位画。交给插件反而会写成「附带了一个决定」，当普通代码块画又是空块。
        if (block.code.trim() === "") return <LeadActionPending settled={!live} />;
        return <LeadActionStreamBlock block={block} fallback={fallback} />;
      },
    }),
    [live],
  );
  return (
    <StreamingCodeBlockOverrideContext.Provider value={override}>
      {children}
    </StreamingCodeBlockOverrideContext.Provider>
  );
}
