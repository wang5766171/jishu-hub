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
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { UniModal, UniModalHeader } from "@/components/ui/uni-modal";

/** 一行的高度（字号倍数）：气泡正文继承根部的 1.5 行距（Tailwind preflight）。 */
const LINE_EM = 1.5;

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

  return (
    <>
      <div
        ref={clampRef}
        data-user-fold={over ? "folded" : undefined}
        className="relative overflow-hidden"
        style={over ? { maxHeight: `calc(${(lines - 0.5) * LINE_EM}em)` } : undefined}
      >
        <div ref={contentRef} className={contentClassName}>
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
          className="min-h-0 flex-1 overflow-y-auto px-5 py-4"
          style={{ fontSize: "var(--font-size-prose)" }}
          data-full-message-body=""
        >
          {children}
        </div>
      </UniModal>
    </>
  );
}
