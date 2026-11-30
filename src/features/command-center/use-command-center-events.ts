/**
 * 任务指挥台——变更事件订阅（v0.10.0 需求2）。
 *
 * 任务层每次变更都发同一个 Tauri 事件 `command-center-event`（载荷带变更的
 * 任务 id）。收到后不立刻重查：变更常常成串到达（一步完成会连发好几条），
 * 这里做一个小去抖，等安静下来再查一次。
 *
 * 非 Tauri 环境（vitest/jsdom）`listen` 会失败——链尾兜底，不产生未处理的
 * rejection；退订竞态守卫同 plugin-tool-invoke-bridge：effect 清理早于
 * 监听注册完成时，迟到的监听器立即退订。
 */
import { useEffect, useRef } from "react";

export const COMMAND_CENTER_EVENT = "command-center-event";

export interface CommandCenterEventPayload {
  task_id?: string;
}

/** 去抖时长（毫秒）。 */
export const COMMAND_CENTER_EVENT_DEBOUNCE_MS = 150;

/**
 * 订阅变更事件（已去抖）。回调收到变更的任务 id；去抖窗口内来过多条且不全是
 * 同一个任务（或有的没带任务 id）时为 null，按「全部可能变了」处理。
 * 返回取消订阅函数。
 */
export function subscribeCommandCenterEvents(
  onChange: (taskId: string | null) => void,
  debounceMs: number = COMMAND_CENTER_EVENT_DEBOUNCE_MS,
): () => void {
  let disposed = false;
  let unlisten: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pendingTaskId: string | null = null;
  let hasPending = false;

  const fire = () => {
    timer = null;
    const taskId = pendingTaskId;
    pendingTaskId = null;
    hasPending = false;
    onChange(taskId);
  };

  void import("@tauri-apps/api/event")
    .then(({ listen }) =>
      listen<CommandCenterEventPayload | null | undefined>(COMMAND_CENTER_EVENT, (event) => {
        const taskId = typeof event.payload?.task_id === "string" ? event.payload.task_id : null;
        const merged = !hasPending
          ? taskId
          : pendingTaskId !== null && taskId !== null && pendingTaskId === taskId
            ? taskId
            : null;
        pendingTaskId = merged;
        hasPending = true;
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(fire, debounceMs);
      }),
    )
    .then((fn) => {
      if (disposed) {
        fn();
        return;
      }
      unlisten = fn;
    })
    .catch(() => undefined);

  return () => {
    disposed = true;
    if (timer !== null) clearTimeout(timer);
    unlisten?.();
    unlisten = null;
  };
}

/** 组件里用：挂载即订阅，卸载即退订。回调经 ref 取最新的，订阅只建一次。 */
export function useCommandCenterEvents(onChange: (taskId: string | null) => void): void {
  const handlerRef = useRef(onChange);
  handlerRef.current = onChange;

  useEffect(() => subscribeCommandCenterEvents((taskId) => handlerRef.current(taskId)), []);
}
