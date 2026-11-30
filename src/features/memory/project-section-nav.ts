/**
 * 「项目记忆」入口的一次性导航请求（v0.10.0 需求1，04 §六）。
 *
 * 项目卡片菜单里的「项目记忆」要先打开项目详情、再把详情切到记忆页签。卡片与
 * 详情面板之间隔着项目页（props 透传要改项目页的接口），所以走与 app-nav /
 * menu-page 同款的事件模式：卡片发出请求，详情面板订阅并取走。
 * 一次性消费：生效即清空，详情面板重挂不会重放陈旧请求。纯内存，不持久化。
 */
import { useSyncExternalStore } from "react";

/** 项目详情里可以从外部直接打开的页签。 */
export type ProjectDetailSection = "memory";

interface ProjectSectionRequest {
  encodedName: string;
  section: ProjectDetailSection;
}

let pending: ProjectSectionRequest | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getPending(): ProjectSectionRequest | null {
  return pending;
}

/** 请求打开某个项目详情的指定页签（最近一次请求生效）。 */
export function requestProjectSection(encodedName: string, section: ProjectDetailSection): void {
  pending = { encodedName, section };
  emit();
}

/** 生效后清掉请求（防详情面板重挂重放）。 */
export function clearProjectSection(): void {
  if (pending === null) return;
  pending = null;
  emit();
}

/** 测试用：直接看当前挂着的请求。 */
export function peekProjectSection(): ProjectSectionRequest | null {
  return pending;
}

/**
 * 订阅属于该项目的挂起请求；有则返回它（不自动清空——由调用方在生效后调
 * clearProjectSection）。详情面板已打开时再点一次卡片菜单，这里也会重新返回。
 */
export function useProjectSectionRequest(encodedName: string): ProjectSectionRequest | null {
  const request = useSyncExternalStore(subscribe, getPending, getPending);
  return request && request.encodedName === encodedName ? request : null;
}
