/**
 * 会话页里的代码块要不要换个画法——通用钩子。组件本身不认识任何一种代码块语言：谁来换、怎么换，
 * 由外面经 Context 给（缺省什么都不换，一切照旧）。
 *
 * 消费它的有两个渲染者：直播（`streaming-message.tsx`）和消息列表的回放（`message-view.tsx` 的
 * `TextBlock` / `MarkdownPreWithRenderers`）——同一条正在输出的助手文字两边都可能画，换法得是同一份，
 * 只挂一边另一边会按默认画法把不该露的块画出来。
 *
 * 两样东西：
 * - `shield`：整段正文交给 Markdown 之前过一遍。给「还没写完的代码块」用——写成能画的写法；
 * - `render`：某个代码块要不要换个画法。返回要画的东西；`fallback` 是默认画法（`<pre>`），不想接就
 *   原样返回它或返回 null。
 *
 * 为什么做成 Context 而不是在渲染组件里直接判：这些组件是所有会话共用的，不该知道某一种代码块
 * （内核零任务语义同一条思路）；要换画法的那一页自己包一层就行，别的会话一个字都不变。
 */
import { createContext, useContext, type ReactNode } from "react";
import { extractCodeText } from "./code-block-text";
// v0.10.2 需求12：代码框右下角的复制按钮——直播与回放共用同一副外壳
//（默认画法带按钮；接管方拿到 fallback 时按钮已在内，自绘占位不带）。
import { CodeBlockShell } from "./code-block-copy-button";

/** 直播里的一个代码块。 */
export interface StreamingCodeBlock {
  /** 语言标记（原样，可能有大写；没有就是空串）。 */
  language: string;
  /** 代码块里的文字。 */
  code: string;
}

export interface StreamingCodeBlockOverride {
  /** 整段正文渲染之前过一遍；不给就原样。 */
  shield?: (text: string) => string;
  /** 某个代码块换个画法；返回 null = 照 `fallback` 画。 */
  render?: (block: StreamingCodeBlock, fallback: ReactNode) => ReactNode;
}

export const StreamingCodeBlockOverrideContext = createContext<StreamingCodeBlockOverride | null>(null);

/** 直播里 `pre` 的覆写：有人要换画法就问它，其余（以及没人要换时）照默认的 `<pre>`（带右下角复制按钮）。 */
export function StreamingPre({ children }: { children?: ReactNode }) {
  const override = useContext(StreamingCodeBlockOverrideContext);
  const child = Array.isArray(children) ? children[0] : children;
  const codeProps =
    child && typeof child === "object" && "props" in child
      ? (child as { props?: { className?: string; children?: unknown } }).props
      : undefined;
  const language = /language-([\w-]+)/.exec(codeProps?.className ?? "")?.[1] ?? "";
  // v0.10.2 需求12：语言与文本提前到兜底之前算——默认画法也要带复制按钮，
  // 取数算子与回放同一条（extractCodeText，与框里显示逐字一致）。
  const code = extractCodeText(codeProps?.children as React.ReactNode);
  const fallback = <CodeBlockShell code={code}><pre>{children}</pre></CodeBlockShell>;
  if (!override?.render) return fallback;
  // 内容还可能是空的（占位代码块就是空的）：换不换由外面定，这里不替它判。
  // 外面返回 null = 这一块它不接：照默认画。
  return <>{override.render({ language, code }, fallback) ?? fallback}</>;
}
