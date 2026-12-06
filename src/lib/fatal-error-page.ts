/**
 * 全局兜底错误页（v0.10.0 收口批 D 项 UI 走查 P0）。
 *
 * 界面代码抛出没人接的异常、或有 Promise 拒绝没人处理时，全局处理器（`fatal-error-handlers.ts`）把整个窗口换成这一页。
 * 走到这一步报错不在渲染期，ErrorBoundary 接不到，React 树也不归 React 管了——所以用原生 DOM 画，
 * 文案走 i18n 实例（和 ErrorBoundary 同一个规矩：React 之外一律 i18n.t）。
 *
 * 此前这一页是写死的英文红字（Frontend Error / Unhandled Promise Rejection）加一段堆栈：没说出了什么事、
 * 没有恢复入口、连窗口标题栏也没了（窗口挪不动）；错误消息还直接拼进 innerHTML。
 * 现在按「错误三段式」写：出了什么事 / 为什么 / 怎么办，「重新加载界面」是恢复入口；技术信息默认收起、
 * 按需展开；错误消息一律当文字写。
 */
import i18n from "@/i18n";

export type FatalErrorKind = "error" | "rejection";

export interface FatalErrorDetail {
  kind: FatalErrorKind;
  /** 给人看的一句话（异常消息 / 拒绝原因）。 */
  message: string;
  /** 出错位置（文件:行:列）；Promise 拒绝没有。 */
  location?: string | null;
  /** 堆栈；没有就不画。 */
  stack?: string | null;
}

export interface FatalErrorHandlers {
  /** 有子系统认领了错误（混合插件运行时注入脚本期间）→ 全局处理器让路。只管「异常」这一路，和此前一致。 */
  isSuppressed: () => boolean;
  /** 良性报告（ResizeObserver 回环）→ 不算错。 */
  isBenign: (message: unknown) => boolean;
  /** 「重新加载界面」做的事（默认 window.location.reload）；测试替身用。 */
  reload?: () => void;
}

/** 拒绝原因五花八门（Error / 字符串 / 任意值）：压成一句话，压不出来也不让它再抛。 */
export function describeReason(reason: unknown): string {
  if (reason instanceof Error) return reason.message || reason.name;
  if (typeof reason === "string") return reason;
  try {
    return JSON.stringify(reason) ?? String(reason);
  } catch {
    // 环状引用 JSON 压不了，还压不出来的（原型是 null 的对象）连 String() 都会抛：那就只报类型
    try {
      return String(reason);
    } catch {
      return Object.prototype.toString.call(reason);
    }
  }
}

const FONT = 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
const MONO = 'ui-monospace, Consolas, "Courier New", monospace';

/**
 * 矮窗口的一档（悬浮窗默认 320×120）：留白收紧、「重新加载」提到标题正下方。
 * 照常那一档按钮排在两段说明之后，在 120px 高的窗口里落在首屏下面，看不见。
 * 只改自定义属性——正文样式都是内联的（应用自己的样式表盖不动它们），换档靠各项内联里 var() 的默认值让位。
 */
const COMPACT_MAX_HEIGHT = 240;
const COMPACT_STYLE = `@media (max-height: ${COMPACT_MAX_HEIGHT}px) {
  [data-frontend-error] {
    --fatal-justify: flex-start;
    --fatal-gap: 6px;
    --fatal-pad: 10px 14px;
    --fatal-drag: 10px;
    --fatal-title-order: -2;
    --fatal-title-size: 14px;
    --fatal-text-size: 12px;
    --fatal-action-order: -1;
    --fatal-action-gap: 0;
    --fatal-action-pad: 3px 12px;
  }
}`;

/** 画这一页（不动文档：调用方决定把它放哪）。错误消息全部 textContent，不进 HTML。 */
export function renderFatalErrorPage(doc: Document, detail: FatalErrorDetail, reload: () => void): HTMLElement {
  const style = doc.createElement("style");
  style.textContent = COMPACT_STYLE;

  const page = doc.createElement("div");
  page.setAttribute("data-frontend-error", "");
  page.setAttribute("data-frontend-error-kind", detail.kind);
  page.setAttribute("role", "alertdialog");
  page.setAttribute("aria-labelledby", "fatal-error-title");
  page.style.cssText = [
    "min-height: 100vh",
    "box-sizing: border-box",
    "display: flex",
    "flex-direction: column",
    "align-items: center",
    "justify-content: var(--fatal-justify, center)",
    "gap: var(--fatal-gap, 12px)",
    "padding: var(--fatal-pad, 48px 24px 32px)",
    "text-align: center",
    `font: 13px/1.6 ${FONT}`,
    "color: var(--color-foreground, #171717)",
    "background: var(--color-background, #fafafa)",
  ].join("; ");

  // 窗口标题栏随界面一起没了——留一条能拖的区域，窗口还挪得动
  const drag = doc.createElement("div");
  drag.setAttribute("data-tauri-drag-region", "");
  drag.style.cssText = "position: fixed; inset: 0 0 auto 0; height: var(--fatal-drag, 36px)";

  const title = doc.createElement("h1");
  title.id = "fatal-error-title";
  title.setAttribute("data-error-part", "title");
  title.textContent = i18n.t("errorBoundary.title");
  title.style.cssText = "margin: 0; order: var(--fatal-title-order, 0); font-size: var(--fatal-title-size, 18px); font-weight: 600";

  // key 都直接写 i18n.t("…")：i18n 覆盖守卫只认这种字面量调用，经参数传 key 它扫不到（二轮评审 P1-1）
  // `data-error-part`：和「错误三段式」组件（components/ui/error-notice.tsx）用同一套段名，两边是同款
  //（对照用例在 error-notice.test.tsx）。这一页是界面崩了以后画的，挂不了组件，只能各画各的。
  const paragraph = (text: string, part: string) => {
    const p = doc.createElement("p");
    p.setAttribute("data-error-part", part);
    p.textContent = text;
    p.style.cssText =
      "max-width: 520px; margin: 0; font-size: var(--fatal-text-size, inherit); color: var(--color-muted-foreground, #737373)";
    return p;
  };

  const button = doc.createElement("button");
  button.type = "button";
  button.setAttribute("data-frontend-error-reload", "");
  button.setAttribute("data-error-part", "action");
  button.textContent = i18n.t("errorBoundary.reload");
  button.style.cssText = [
    "order: var(--fatal-action-order, 0)",
    "margin-top: var(--fatal-action-gap, 4px)",
    "padding: var(--fatal-action-pad, 6px 18px)",
    "border: 1px solid var(--color-primary, #171717)",
    "border-radius: 8px",
    "background: var(--color-primary, #171717)",
    "color: var(--color-primary-foreground, #fafafa)",
    `font: 600 13px/1.4 ${FONT}`,
    "cursor: pointer",
  ].join("; ");
  button.addEventListener("click", reload);

  const details = doc.createElement("details");
  details.setAttribute("data-error-part", "details");
  details.style.cssText = "max-width: 560px; width: 100%; margin-top: 8px; text-align: left; font-size: 12px";
  const summary = doc.createElement("summary");
  summary.textContent = i18n.t("errorBoundary.fatalDetails");
  summary.style.cssText = "cursor: pointer; user-select: none; color: var(--color-muted-foreground, #737373)";
  const pre = doc.createElement("pre");
  pre.setAttribute("data-error-details-text", "");
  const lines = [detail.message];
  if (detail.location) lines.push(detail.location);
  if (detail.stack) lines.push("", detail.stack);
  pre.textContent = lines.join("\n");
  pre.style.cssText = [
    "margin: 8px 0 0",
    "padding: 10px 12px",
    "border: 1px solid var(--color-border, #d4d4d4)",
    "border-radius: 8px",
    "white-space: pre-wrap",
    "word-break: break-all",
    "max-height: 40vh",
    "overflow: auto",
    "user-select: text",
    `font: 12px/1.5 ${MONO}`,
  ].join("; ");
  details.append(summary, pre);

  page.append(
    style,
    drag,
    title,
    paragraph(i18n.t("errorBoundary.fatalWhat"), "what"),
    paragraph(i18n.t("errorBoundary.fatalWhy"), "why"),
    button,
    paragraph(i18n.t("errorBoundary.fatalHow"), "how"),
    details,
  );
  return page;
}

/**
 * 装全局处理器（`fatal-error-handlers.ts` 启动时调一次，那一处排在 `main.tsx` 第一个 import）。两路入口共用同一页：
 * - 没人接的异常：良性的不算、被子系统认领的让路，其余换页；
 * - 没人处理的 Promise 拒绝：良性的不算，其余换页（这一路此前就不看认领，保持不变）。
 * 已经停在错误页上时再来错误不重画——第一条多半是根，后面的是连锁反应。
 */
export function installFatalErrorHandlers(win: Window, handlers: FatalErrorHandlers): void {
  const doc = win.document;
  const reload = handlers.reload ?? (() => win.location.reload());
  const show = (detail: FatalErrorDetail) => {
    if (doc.querySelector("[data-frontend-error]")) return;
    const page = renderFatalErrorPage(doc, detail, reload);
    doc.body.replaceChildren(page);
    // 焦点挪进这一页（alertdialog 的规矩）：键盘一按回车就是「重新加载」，不用先盲按 Tab 找按钮
    page.querySelector<HTMLButtonElement>("[data-frontend-error-reload]")?.focus();
  };

  win.onerror = (message, source, line, column, error) => {
    if (handlers.isBenign(message)) return;
    if (handlers.isSuppressed()) return;
    show({
      kind: "error",
      message: String(message),
      location: source ? `${source}:${line}:${column}` : null,
      stack: error?.stack ?? null,
    });
  };

  win.addEventListener("unhandledrejection", (event) => {
    const reason = (event as PromiseRejectionEvent).reason;
    if (handlers.isBenign(reason)) {
      event.preventDefault();
      return;
    }
    show({ kind: "rejection", message: describeReason(reason), stack: reason instanceof Error ? (reason.stack ?? null) : null });
  });
}
