/**
 * Ctrl+S（Mac 上 Cmd+S）保存——记忆编辑器、指令编辑器、钉住编辑器共用。
 * 挂在编辑区容器上：焦点在输入框 / 文本域里按下都会触发，并阻止浏览器默认的
 * 「保存网页」。
 */
import { useCallback, useRef, type KeyboardEvent } from "react";

export function isSaveShortcut(e: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">): boolean {
  return (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "s";
}

export function useCtrlSave(onSave: () => void): (e: KeyboardEvent<HTMLElement>) => void {
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  return useCallback((e: KeyboardEvent<HTMLElement>) => {
    if (!isSaveShortcut(e)) return;
    e.preventDefault();
    onSaveRef.current();
  }, []);
}
