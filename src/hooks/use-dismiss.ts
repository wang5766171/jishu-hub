import { useEffect, useRef } from "react";

/**
 * 自绘浮层的关闭（v0.10.1 需求1 A2-2：「浮层和表单一律 Esc 可关」）。
 *
 * 打开期间做两件事：点到 `ref` 外面 → 关；按 Esc → 关。自绘的下拉 / 弹层 / 表单都用它，
 * 不要再各写一份「document 上挂 mousedown + contains」的监听——那种写法只有点外部才收，
 * 按 Esc 没反应，而且每处各管各的，规矩守不住（`overlay-dismiss.test.tsx` 守着不许再手写）。
 *
 * 弹层套弹层时，Esc 只关最上面那个。谁「最上面」按 DOM 上的嵌套关系算：开着的浮层里，
 * 自己里面不再套着别的开着的浮层的，就是最上面。不按监听注册的先后，也不按入栈的先后：
 * 外层（表单）先开着、内层（下拉）后开时，内层后入栈，后入栈的在上没问题；但两个同一帧
 * 一起打开时，React 是子组件的效果先执行，内层先入栈，按入栈顺序外层反倒成了「最上面」，
 * Esc 会先把表单关掉。互不嵌套的浮层（各开各的）之间没有包含关系，退回按后开的算。
 * 这里的自绘浮层面板都画在自己的容器里（没有用 portal 画到别处的），所以包含关系靠得住。
 *
 * 「点外面」不看谁在上面——点到哪儿，开着的浮层各自判自己在不在里面。
 *
 * `close` 每次渲染都可以是新函数，调用方不必包 useCallback。
 */
interface DismissEntry {
  element: () => HTMLElement | null;
  close: () => void;
}

/** 现在开着的浮层。先后只用来给互不嵌套的浮层排「谁后开」。 */
const openOverlays: DismissEntry[] = [];

/** 开着的浮层里最上面那个：自己里面不再套着别的开着的浮层。几个都算（互不嵌套）时取后开的。 */
function topmostOpenOverlay(): DismissEntry | null {
  let top: DismissEntry | null = null;
  for (const entry of openOverlays) {
    const el = entry.element();
    if (el === null) continue;
    // 这个浮层里面还套着别的开着的浮层 → 它被盖着，不是最上面。
    // 两个浮层共用同一个根（输入区的「+」菜单和权限菜单）时不算互相套着，否则谁都不是最上面、Esc 一个都不关。
    const coversAnother = openOverlays.some((other) => {
      if (other === entry) return false;
      const otherEl = other.element();
      return otherEl !== null && otherEl !== el && el.contains(otherEl);
    });
    if (!coversAnother) top = entry;
  }
  return top;
}

export interface UseDismissOptions {
  /** 点到外面要不要关。默认要；表单传 false——填了一半的表单，点到外面就没了太伤人，只留 Esc。 */
  outside?: boolean;
}

export function useDismiss<T extends HTMLElement>(
  ref: React.RefObject<T | null>,
  open: boolean,
  close: () => void,
  options?: UseDismissOptions,
): void {
  const outside = options?.outside ?? true;
  // 每个组件实例一条，身份稳定；关的函数每次渲染都可能换，放进同一条里
  const entryRef = useRef<DismissEntry | null>(null);
  if (entryRef.current === null) {
    const entry: DismissEntry = { element: () => null, close };
    entryRef.current = entry;
  }
  const entry = entryRef.current;
  entry.element = () => ref.current;
  entry.close = close;

  useEffect(() => {
    if (!open) return;
    openOverlays.push(entry);

    const onOutside = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) entry.close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // 上面已经有别的东西处理了这次 Esc（它关掉自己时调了 preventDefault）：让路。
      // Radix 的下拉 / 弹层、输入区的建议列表都是这样——监听挂在 document 上、先执行、不拦冒泡。
      // 不让路的话，表单里的下拉开着时按一次 Esc，下拉和表单会一起没了。
      if (e.defaultPrevented) return;
      // 不是最上面那个：这次 Esc 不归我管
      if (topmostOpenOverlay() !== entry) return;
      entry.close();
    };
    if (outside) document.addEventListener("mousedown", onOutside);
    window.addEventListener("keydown", onKey);
    return () => {
      if (outside) document.removeEventListener("mousedown", onOutside);
      window.removeEventListener("keydown", onKey);
      const at = openOverlays.lastIndexOf(entry);
      if (at >= 0) openOverlays.splice(at, 1);
    };
  }, [open, outside, ref, entry]);
}
