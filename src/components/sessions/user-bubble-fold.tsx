/**
 * 用户气泡的折叠与「完整消息」浮层（v0.10.1 反馈#9）。
 *
 * 超长的用户内容只在显示上折叠：限到 lines 行（第 lines 行裁一半、底部渐隐，
 * 见反馈参考图），末尾给一个「查看完整消息」入口；点开是「完整消息」浮层
 * （UniModal 基座：标题、右上角关闭钮、Esc / 遮罩可关、内容可滚动可复制），
 * 原地不把气泡撑高。发送内容不受影响——折叠只发生在这一层显示容器里。
 *
 * 「超长」按真实布局量：内容实际高超出限高才算（不超长时没有入口、没有
 * 浮层、也不加限高）。jsdom 没有布局，用例直接摆 scrollHeight / clientHeight。
 *
 * v0.10.2 需求19：①折叠态整块内容可点（按钮语义 + 选区不误开 + 键盘 + 内层
 * 可点件各点各的，短内容不折叠时不是入口）；②弹窗按原文渲染——格式类挂到
 * 内容自身（气泡与弹窗共用同一渲染单源），换行不再靠气泡外层祖先撑。
 */
import { useEffect, useLayoutEffect, useRef, useState,
  type HTMLAttributes as ReactHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { UniModal, UniModalHeader } from "@/components/ui/uni-modal";
import { cn } from "@/lib/utils";

/** 一行的高度（字号倍数）：气泡正文继承根部的 1.5 行距（Tailwind preflight）。 */
const LINE_EM = 1.5;

/**
 * 需求19-②：正文格式类——折叠层与弹窗两处共用的渲染单源。换行/空行/行首
 * 空格原来靠气泡外层祖先的 whitespace-pre-wrap 撑着（回放侧是正文 span 自带、
 * 直播侧是气泡容器自带，见 message-view TextBlock dark 分支与 streaming
 * UserBubble 容器），弹窗容器没跟——同一份 children 两种渲染，直播面的弹窗
 * 丢换行。格式挂到内容自身后三处渲染不再依赖外层祖先。break-all 与用户
 * 气泡现款一致。
 */
const CONTENT_FORMAT_CLASS = "whitespace-pre-wrap break-all";

/**
 * 需求19-①：点在气泡内既有的可点件（附件图片、工具组折叠钮、交互选项等）
 * 上不开弹窗——各点各的。判定走目标元素的祖先链（限折叠容器之内），比给
 * 每个可点件挨个 stopPropagation 收口稳：可点件在自己的组件里，未来新增
 * 可点件不用记得防误开。img 在列——折叠 children 里的 <img> 只有附件缩略
 * 一处（inline-image InlineImageDisplay），点击是开图片预览。
 */
const INTERACTIVE_SELECTOR = 'button, a, input, textarea, select, summary, img, [role="button"]';

/** 目标元素是否落在 host（折叠容器）之内的某个可点件上；host 自身不算。 */
function isInnerInteractive(host: HTMLElement, target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const hit = target.closest(INTERACTIVE_SELECTOR);
  return hit !== null && hit !== host && host.contains(hit);
}

export interface FoldableUserContentProps {
  /** 气泡（或引导占位）的正文——折叠时裁剪、浮层里完整显示同一份。 */
  children: ReactNode;
  /** 限几行，第 lines 行裁一半：用户气泡 4 行、待发送引导 3 行（用户已定）。 */
  lines?: number;
  /** 内容容器的类（调用方原有块间距在这层保持）。 */
  contentClassName?: string;
}

export function FoldableUserContent({ children, lines = 4, contentClassName }: FoldableUserContentProps) {
  const { t } = useTranslation();
  const [over, setOver] = useState(false);
  const [open, setOpen] = useState(false);
  const clampRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  // 限高**常挂**：不超长的内容够不着它，样子不变。「超没超」是内容的高和限高比出来的——限高要是只在
  // 折叠之后才挂，容器永远和内容一样高，永远量不出「超了」（真机上折叠因此从没生效；单测里是直接摆的
  // 高度，发现不了）。首帧先按字号估，这里量到真实行高再按行高算准（引导占位的行距不是 1.5 倍）。
  useLayoutEffect(() => {
    const clamp = clampRef.current;
    const content = contentRef.current;
    if (!clamp || !content) return;
    const lineHeight = parseFloat(getComputedStyle(content).lineHeight);
    if (Number.isFinite(lineHeight) && lineHeight > 0) {
      clamp.style.maxHeight = `${lineHeight * (lines - 0.5)}px`;
    }
  }, [lines]);

  useEffect(() => {
    const clamp = clampRef.current;
    const content = contentRef.current;
    if (!clamp || !content) return;
    const check = () => {
      const next = content.scrollHeight - clamp.clientHeight > 1;
      setOver(prev => (prev === next ? prev : next));
    };
    check();
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(check);
      observer.observe(content);
    }
    return () => observer?.disconnect();
    // 正文变化（编辑重发、流式落定）后重量；RO 管换行 / 字号这类纯布局变化。
  });

  // 需求19-①：折叠态整块内容可点——按钮语义（role / tabIndex / aria）、手型
  // 光标、hover 提亮；拖选文字（选区非折叠）的点击是收选区，不开弹窗；Enter /
  // Space 开；点在内层可点件上各点各的。未折叠（短内容）不是弹窗入口，语义
  // 一律不加（同一处开关：over 真才展开 activationProps，假时什么都不挂）。
  const handleContentClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const sel = window.getSelection?.();
    if (sel && !sel.isCollapsed) return;
    if (isInnerInteractive(e.currentTarget, e.target)) return;
    setOpen(true);
  };
  const handleContentKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    if (isInnerInteractive(e.currentTarget, e.target)) return;
    e.preventDefault();
    setOpen(true);
  };
  // 折叠态才挂的激活语义聚在这一个对象里（短内容一份不挂，行为与折叠前一致）。
  const activationProps = over
    ? ({
        role: "button",
        tabIndex: 0,
        "aria-label": t("sessions.viewFullMessage", "查看完整消息"),
        "aria-expanded": open,
        onClick: handleContentClick,
        onKeyDown: handleContentKeyDown,
      }) as ReactHTMLAttributes<HTMLDivElement>
    : {};

  return (
    <>
      <div
        ref={clampRef}
        data-user-fold={over ? "folded" : undefined}
        className={cn(
          "relative overflow-hidden",
          over && "cursor-pointer rounded-md transition-fast hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        )}
        style={{ maxHeight: `calc(${(lines - 0.5) * LINE_EM}em)` }}
        {...activationProps}
      >
        <div ref={contentRef} className={cn(contentClassName, CONTENT_FORMAT_CLASS)}>
          {children}
        </div>
      </div>
      {over && (
        <button
          type="button"
          data-user-fold-entry=""
          onClick={() => setOpen(true)}
          className="mt-0.5 flex w-full shrink-0 justify-end rounded px-1 text-2xs opacity-70 transition-fast hover:opacity-100"
        >
          {t("sessions.viewFullMessage", "查看完整消息")}
        </button>
      )}
      <UniModal
        open={open}
        onClose={() => setOpen(false)}
        size="md"
        label={t("sessions.fullMessageTitle", "完整消息")}
      >
        <UniModalHeader title={t("sessions.fullMessageTitle", "完整消息")} onClose={() => setOpen(false)} />
        <div
          className={cn("min-h-0 flex-1 overflow-y-auto px-5 py-4", CONTENT_FORMAT_CLASS)}
          style={{ fontSize: "var(--font-size-prose)" }}
          data-full-message-body=""
        >
          {children}
        </div>
      </UniModal>
    </>
  );
}
