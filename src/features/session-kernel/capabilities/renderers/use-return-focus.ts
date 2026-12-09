import { useEffect, useRef, type RefObject } from "react";

/**
 * 自绘浮层关闭后把焦点还回去（v0.10.1 评审 P2-4）。
 *
 * Radix 的弹窗 / 气泡关掉时会把焦点还回触发钮；自绘的浮层（走 useDismiss 的那一路）原来不管这件事：
 * 会 Tab 进去的浮层（能力中心清单、水位环弹层、产物清单）里按 Esc，浮层一卸载焦点就掉到页面根上。
 * 和 useDismiss 搭着用：那个管「怎么关」，这个管「关了以后焦点去哪」。
 *
 * - 打开的那一刻记下焦点该还给谁：给了 `targetRef` 就还给它（触发钮）；没给就还给当时停着的那个元素
 *    （点按钮打开的，焦点本来就在按钮上）。
 * - 只在「焦点还在浮层里」的时候还：人已经点去别处、或者 Tab 出去了，不把焦点抢回来。
 * - 触发钮已经不在页面上了（整块一起卸载）就不还。
 *
 * `overlayRef` 要落在浮层自己身上（打开时才挂载的那一块）：监听只在打开着的时候装，关掉即卸。
 *
 * 放在能力基座里（只依赖 React）：会话内核里的浮层（挂载宿主、内建插件）和页面目录里的浮层都要用它，
 * 而内建插件不引用页面目录（DEVELOP_READ §8.1，守卫在 src/features/session-kernel/layer-direction.test.ts）。
 */
export function useReturnFocus(
  overlayRef: RefObject<HTMLElement | null>,
  open: boolean,
  targetRef?: RefObject<HTMLElement | null> | null,
): void {
  /** 关的时候焦点该还给谁。 */
  const target = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const overlay = overlayRef.current;
    target.current =
      targetRef?.current ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    let focusInside = false;
    const onFocusIn = () => {
      focusInside = true;
    };
    const onFocusOut = (event: FocusEvent) => {
      // 焦点挪到了浮层外面一个还在页面上的元素：人点去别处了 / Tab 出去了，关的时候不还。
      // relatedTarget 是空（焦点掉到页面根上、或者元素正被移除）不算「人挪走了」。
      const next = event.relatedTarget;
      if (next instanceof Node && next.isConnected && overlay !== null && !overlay.contains(next)) focusInside = false;
    };
    overlay?.addEventListener("focusin", onFocusIn);
    overlay?.addEventListener("focusout", onFocusOut);
    return () => {
      overlay?.removeEventListener("focusin", onFocusIn);
      overlay?.removeEventListener("focusout", onFocusOut);
      if (focusInside && target.current?.isConnected) target.current.focus();
    };
  }, [open, overlayRef, targetRef]);
}
