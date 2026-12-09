/**
 * 氛围光（v0.10.1 需求1 A4-3；设计 §3.5.1 ③「氛围背景」）。
 *
 * 会话内容区的背景里两团很淡的光，慢慢漂——让画面「是活的」。**默认关**：它是偏好不是必需，
 * 暗色下搭配不当会糊成灰雾；关着时这一层整个不渲染，合成层也就跟着回收。
 *
 * 性能上的四条纪律（设计 §3.5.2；守卫在 src/features/ambient-light/ambient-light.test.tsx）：
 * - 「模糊」写进渐变的色标里（预烘焙），元素自己不带 filter——两个带 blur 的光斑加漂浮动画，基准里 8 轮全部掉帧；
 * - 漂浮只动 transform，走合成器，不重排、不重绘。两个光斑 26 秒 / 34 秒来回（比值 13:17，442 秒才同时回到起点，
 *   实际上不会出现同步呼吸）；
 * - will-change 只挂在这两个光斑上，而这层只在开着时才渲染；
 * - **内容区滚动的时候光斑停下来，停了再接着漂**（真机上量出来的，v0.10.1 A4-4）：漂浮动画和滚动同时进行时，
 *   滚一遍稳定掉 3 帧；动画暂停着滚，一帧不掉。光斑的大小、多少、带不带 will-change、有没有遮罩都不改变这个结果——
 *   花的就是「动着的动画 + 滚动」这个组合本身。漂得本来就很慢，滚动这一两秒里停着看不出来。
 *
 * 开没开是一个小小的外部仓库（useSyncExternalStore）：内容区的层（chat-page）和外观页的开关各订阅各的，
 * 不用在 app.tsx 里再套一层 Provider。后端还没返回的时候按「关」画。
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { userFacingError } from "@/lib/user-facing-error";
import { getAmbientLight, setAmbientLight } from "./api";

/** 最后一次滚动之后过这么久，光斑接着漂。 */
export const DRIFT_RESUME_MS = 240;

export interface AmbientLightSnapshot {
  /** 开没开（后端还没返回的时候是关）。 */
  enabled: boolean;
  /** 设置读回来了没有：读回来之前外观页画占位，不画成一个确定的「关着」；读不到也是「不知道」。 */
  status: "loading" | "ready" | "error";
  /** 最近一次没存上 / 没读出来的原因（给人看的那一句）。 */
  error: string | null;
  /** 有一回「开 / 关」还没存完。这期间开关是禁用的，再来的改动也不接（v0.10.1 评审 P2-5：连点时两次乐观值互相覆盖）。 */
  saving: boolean;
}

let snapshot: AmbientLightSnapshot = { enabled: false, status: "loading", error: null, saving: false };
const listeners = new Set<() => void>();
let inFlight: Promise<void> | null = null;

function emit(next: Partial<AmbientLightSnapshot>) {
  snapshot = { ...snapshot, ...next };
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const getSnapshot = () => snapshot;

/** 读设置。谁先用谁触发；读着的时候重复调用共用同一次，读到了以后不再重复读（没读到才允许再试）。 */
export function loadAmbientLight(): Promise<void> {
  if (inFlight) return inFlight;
  // 上一次没读出来、这一次是重试：回到「在读」，原因先收起来（外观页画占位、不再画重试钮）
  if (snapshot.status === "error") emit({ status: "loading", error: null });
  inFlight = getAmbientLight()
    .then((enabled) => {
      emit({ enabled, status: "ready", error: null });
    })
    .catch((err) => {
      inFlight = null;
      emit({ status: "error", error: userFacingError(err) });
    });
  return inFlight;
}

/**
 * 开 / 关。先按新的画，存下来了就以存下来的值为准；没存上就退回去，把原因留给开关那一行显示。
 * 退回去的是存着的值（`previous` 取的是上一次落定的那一个）：存着的时候不接新的改动，所以它不会被
 * 另一次还没落定的乐观值顶掉。
 */
export async function changeAmbientLight(next: boolean): Promise<void> {
  if (snapshot.saving) return;
  const previous = snapshot.enabled;
  emit({ enabled: next, error: null, saving: true });
  try {
    emit({ enabled: await setAmbientLight(next), status: "ready", saving: false });
  } catch (err) {
    emit({ enabled: previous, error: userFacingError(err), saving: false });
    throw err;
  }
}

export function useAmbientLight(): AmbientLightSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** 系统开了「减少动效」：氛围层不画（样式表里还有一条同样的规则，双保险）。 */
function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () => typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduced(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  return reduced;
}

/** 会话内容区的氛围层：挂在内容区最前面、所有东西的后面。宿主要自成一层叠放上下文（chat-page 里加了 isolate），
 *  这样它压在宿主自己的底色上面、又不会被宿主的底色盖住。 */
export function AmbientLightLayer() {
  const { enabled } = useAmbientLight();
  const reducedMotion = usePrefersReducedMotion();
  const layerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    void loadAmbientLight();
  }, []);
  // 内容区里任何地方在滚动（消息区、停靠的面板、代码块……）就让光斑停下来，最后一次滚动之后一会儿再接着漂。
  // 直接改这一层的属性，不经 React 状态：滚动事件每帧都有，不该让它带着重渲染。
  // 滚动事件不冒泡，所以在宿主上用捕获阶段听。
  useEffect(() => {
    const layer = layerRef.current;
    if (!layer) return;
    const host = layer.parentElement ?? layer;
    let resumeAt = 0;
    const pause = () => {
      layer.setAttribute("data-ambient-paused", "");
      window.clearTimeout(resumeAt);
      resumeAt = window.setTimeout(() => layer.removeAttribute("data-ambient-paused"), DRIFT_RESUME_MS);
    };
    host.addEventListener("scroll", pause, { capture: true, passive: true });
    return () => {
      host.removeEventListener("scroll", pause, { capture: true });
      window.clearTimeout(resumeAt);
    };
  }, [enabled, reducedMotion]);
  if (!enabled || reducedMotion) return null;
  return (
    <div ref={layerRef} data-ambient-light="" aria-hidden="true">
      <span data-ambient-blob="a" />
      <span data-ambient-blob="b" />
    </div>
  );
}
