/**
 * 外部往输入框里填一句话（v0.10.0 需求2 装包后第七轮反馈第 1 条：「不填验收标准」把那句话填进输入框）。
 *
 * - nonce 变一次填一次（重复的 nonce 不重复填）；填进去的是草稿，发送仍由人来按。
 * - 输入框可能还没挂出来（会话页刚挂上）：隔几拍再填，最多 12 拍；卸载时把没到点的计时器撤掉。
 * - 输入框里已经有字（人正在写）：不盖掉人家的草稿，只当作填过了。
 * - 填完告诉外部——外部清掉它，不然会话页重挂（新方案落地）时这里的记号归零，会再填一遍。
 */
import { useEffect, useRef } from "react";

/** 要填进去的那个输入框（会话页输入框的命令句柄；`isEmpty` 缺省时按「是空的」处理）。 */
export interface ComposerFillTarget {
  focus: () => void;
  setText: (text: string) => void;
  isEmpty?: () => boolean;
}

export interface ComposerFill {
  nonce: number;
  text: string;
}

const RETRY_MS = 150;
const MAX_TRIES = 12;

export function useComposerFill(
  targetRef: React.RefObject<ComposerFillTarget | null>,
  fill: ComposerFill | null,
  onConsumed: (() => void) | undefined,
): void {
  const lastNonceRef = useRef(0);
  useEffect(() => {
    if (!fill || fill.nonce === lastNonceRef.current) return;
    lastNonceRef.current = fill.nonce;
    let tries = 0;
    let timer: number | null = null;
    const apply = () => {
      const input = targetRef.current;
      if (!input) {
        if (++tries < MAX_TRIES) timer = window.setTimeout(apply, RETRY_MS);
        return;
      }
      if (input.isEmpty === undefined || input.isEmpty()) {
        input.setText(fill.text);
        input.focus();
      }
      onConsumed?.();
    };
    apply();
    return () => {
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [targetRef, fill, onConsumed]);
}
