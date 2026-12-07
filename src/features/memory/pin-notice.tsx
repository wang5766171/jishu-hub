/**
 * 钉入后的轻提示（§3.5「轻提示『已钉入』」）：一枚贴在会话区底部的小条，2 秒后
 * 自动消失，不遮挡、不抢焦点、不需要确认——零弹窗。
 *
 * 提示由右键菜单（window 级 DOM 监听，不在 React 树里）触发，宿主（PinNoticeHost）
 * 由选择菜单组件常驻渲染。纯内存状态，不持久化。
 */
import { useEffect, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";

export type PinNoticeKind = "pinned" | "duplicate" | "transient" | "empty" | "copied" | "failed";

export const PIN_NOTICE_AUTO_HIDE_MS = 2000;

interface PinNotice {
  id: number;
  kind: PinNoticeKind;
  /** failed 时的原因。 */
  text?: string;
}

let current: PinNotice | null = null;
let seq = 0;
const listeners = new Set<() => void>();
let hideTimer: ReturnType<typeof setTimeout> | null = null;

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getNotice(): PinNotice | null {
  return current;
}

/** 显示一条轻提示；连续触发时后一条替换前一条，重新计时。 */
export function showPinNotice(kind: PinNoticeKind, text?: string): void {
  current = { id: ++seq, kind, text };
  if (hideTimer !== null) clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    hideTimer = null;
    current = null;
    emit();
  }, PIN_NOTICE_AUTO_HIDE_MS);
  emit();
}

/** 测试用：立刻清掉当前提示。 */
export function clearPinNotice(): void {
  if (hideTimer !== null) clearTimeout(hideTimer);
  hideTimer = null;
  current = null;
  emit();
}

const KIND_CLASS: Record<PinNoticeKind, string> = {
  pinned: "border-l2 bg-[image:var(--surface-panel)] text-foreground",
  copied: "border-l2 bg-[image:var(--surface-panel)] text-foreground",
  duplicate: "border-l2 bg-[image:var(--surface-panel)] text-foreground",
  empty: "border-l2 bg-[image:var(--surface-panel)] text-foreground",
  transient: "border-l2 bg-[image:var(--surface-panel)] text-foreground",
  failed: "border-destructive/40 bg-destructive/10 text-foreground",
};

const KIND_KEY: Record<PinNoticeKind, string> = {
  pinned: "memory.noticePinned",
  copied: "memory.copied",
  duplicate: "memory.noticeDuplicate",
  transient: "memory.noticeTransient",
  empty: "memory.noticeEmpty",
  failed: "memory.noticeFailed",
};

/** 常驻宿主：没有提示时不渲染任何东西。 */
export function PinNoticeHost() {
  const { t } = useTranslation();
  const notice = useSyncExternalStore(subscribe, getNotice, getNotice);
  useEffect(() => () => {
    // 宿主卸载时把还没消失的提示一并收掉，不留一个永远显示不出来的状态。
    clearPinNotice();
  }, []);

  if (!notice) return null;
  return createPortal(
    <div
      key={notice.id}
      role="status"
      data-pin-notice={notice.kind}
      className={cn(
        "fixed bottom-16 left-1/2 z-[95] -translate-x-1/2 animate-in fade-in-0 zoom-in-95 rounded-full border px-3 py-1.5 text-xs shadow-prominent",
        KIND_CLASS[notice.kind],
      )}
    >
      {notice.kind === "failed" && notice.text
        ? t(KIND_KEY.failed, { reason: notice.text })
        : t(KIND_KEY[notice.kind])}
    </div>,
    document.body,
  );
}
