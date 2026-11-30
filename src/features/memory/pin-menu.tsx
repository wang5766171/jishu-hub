/**
 * 消息右键菜单的钉入项（v0.10.0 需求1 §3.5 形态一，M-n）。
 *
 * 两种落点，由选择菜单组件（components/selection-context-menu）按情况渲染：
 * - 选中了文字 → 菜单里多一项「钉入对话记忆」（钉选中的部分）；
 * - 没选中文字、在消息行上右键 → 「钉入整条消息」+「复制」。
 *
 * 菜单项克制在两项以内，不设 hover 按钮；本模块只提供菜单项与「找消息行」的
 * 纯函数，window 级的 contextmenu 监听仍在选择菜单组件里。
 */
import { useState } from "react";
import { Pin } from "lucide-react";
import { useTranslation } from "react-i18next";
import { devLog } from "@/lib/dev-log";
import { errorText, hasErrorPrefix, memoryPinAdd } from "./api";
import { notifyPinsChanged } from "./pin-events";
import { buildOriginMessageId, getPinContext } from "./pin-context";
import { showPinNotice, type PinNoticeKind } from "./pin-notice";

/** 消息行元素（message-view 的行容器带行首消息下标；用户行另带 data-user-message）。 */
export const MESSAGE_ROW_SELECTOR = "[data-message-index]";

export interface MessageRowRef {
  /** 行首消息在消息列表里的下标（= DOM 上的 data-message-index）。 */
  messageIndex: number;
  role: "user" | "assistant";
}

/** 右键目标所在的消息行；不在任何消息行里返回 null。 */
export function findMessageRow(target: EventTarget | null): MessageRowRef | null {
  if (!(target instanceof Element)) return null;
  const row = target.closest<HTMLElement>(MESSAGE_ROW_SELECTOR);
  if (!row) return null;
  const messageIndex = Number.parseInt(row.getAttribute("data-message-index") ?? "", 10);
  if (!Number.isInteger(messageIndex) || messageIndex < 0) return null;
  return {
    messageIndex,
    role: row.getAttribute("data-user-message") === "true" ? "user" : "assistant",
  };
}

/** 钉入失败的原因 → 轻提示种类（结构化前缀在这里分支）。 */
export function pinFailureKind(err: unknown): PinNoticeKind {
  if (hasErrorPrefix(err, "PIN_DUPLICATE:")) return "duplicate";
  if (hasErrorPrefix(err, "PIN_TRANSIENT:")) return "transient";
  if (hasErrorPrefix(err, "PIN_EMPTY:")) return "empty";
  return "failed";
}

/**
 * 钉入一段文字：成功 / 失败都只出轻提示，不抛给菜单。返回是否成功。
 * messageIndex 只在钉整条消息时给——来源消息号 = 会话号 + 消息下标，后端按它判重。
 */
export async function pinText(
  text: string,
  origin: "selection" | "message",
  messageIndex?: number,
): Promise<boolean> {
  const { sessionId } = getPinContext();
  // 首轮的会话号是临时号，此时页面还没登记会话上下文 → 提示稍后再试。
  if (!sessionId) {
    showPinNotice("transient");
    return false;
  }
  try {
    const result = await memoryPinAdd(sessionId, {
      content: text,
      origin,
      originMessageId: messageIndex !== undefined ? buildOriginMessageId(sessionId, messageIndex) : undefined,
    });
    notifyPinsChanged(sessionId, "add", result.item.id);
    showPinNotice("pinned");
    return true;
  } catch (err) {
    const kind = pinFailureKind(err);
    devLog("ipc", "pin failed", { origin, kind, error: errorText(err).slice(0, 200) });
    showPinNotice(kind, kind === "failed" ? errorText(err) : undefined);
    return false;
  }
}

const ITEM_CLASS = "flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-50";

/** 「钉入对话记忆」——选中文本右键菜单里的一项（钉选中的部分）。 */
export function PinSelectionItem({ text, onDone }: { text: string; onDone?: () => void }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      data-pin-selection-item=""
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void pinText(text, "selection").finally(() => {
          setBusy(false);
          onDone?.();
        });
      }}
      className={ITEM_CLASS}
    >
      <Pin className="h-3.5 w-3.5" />
      {t("memory.pinSelection")}
    </button>
  );
}

interface MessageMenuItemsProps {
  row: MessageRowRef;
  /** 整条消息的用户可见文字（会话页经 pin-context 提供）；null = 取不到。 */
  text: string | null;
  onDone?: () => void;
}

/** 没选中文字时消息行右键菜单的两项：「钉入整条消息」+「复制」。 */
export function MessageMenuItems({ row, text, onDone }: MessageMenuItemsProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const canPin = text !== null && text.trim() !== "";

  const handlePin = async () => {
    if (!canPin || busy) return;
    setBusy(true);
    await pinText(text, "message", row.messageIndex);
    setBusy(false);
    onDone?.();
  };

  const handleCopy = async () => {
    try {
      if (!canPin || !navigator.clipboard) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(text);
      showPinNotice("copied");
    } catch (err) {
      devLog("ipc", "message copy failed", { error: errorText(err).slice(0, 200) });
      showPinNotice("failed", errorText(err));
    }
    onDone?.();
  };

  return (
    <>
      <button
        type="button"
        data-pin-message-item=""
        disabled={!canPin || busy}
        title={canPin ? undefined : t("memory.messageTextUnavailable")}
        onClick={() => void handlePin()}
        className={ITEM_CLASS}
      >
        <Pin className="h-3.5 w-3.5" />
        {t("memory.pinMessage")}
      </button>
      <button type="button" disabled={!canPin} onClick={() => void handleCopy()} className={ITEM_CLASS}>
        {t("memory.copy")}
      </button>
    </>
  );
}
