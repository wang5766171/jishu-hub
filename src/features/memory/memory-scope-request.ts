/**
 * 「进入记忆菜单、落到某个项目」的一次性导航请求（v0.10.0 公司实测反馈轮第 3 条）。
 *
 * 会话头的「对话记忆」悬浮窗在会话插件里，记忆页在管理页里，隔着 App 换页，没有共同的
 * React 祖先——走与 project-section-nav 同款的事件模式：面板发出请求，记忆页订阅并取走。
 * 最近一次请求生效；生效即清空（页面重挂不重放）。纯内存，不持久化。
 */
import { useSyncExternalStore } from "react";

interface MemoryScopeRequest {
  /** 落到哪个项目；null = 全局。 */
  projectPath: string | null;
}

let pending: MemoryScopeRequest | null = null;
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

function getPending(): MemoryScopeRequest | null {
  return pending;
}

/** 请求记忆页停在某个项目的项目记忆上（之后调 openManagePage("memory-evolve")）。 */
export function requestMemoryScope(projectPath: string | null): void {
  pending = { projectPath };
  emit();
}

/** 生效后清掉请求。 */
export function clearMemoryScope(): void {
  if (pending === null) return;
  pending = null;
  emit();
}

/** 测试用：直接看当前挂着的请求。 */
export function peekMemoryScope(): MemoryScopeRequest | null {
  return pending;
}

/** 测试复位。 */
export function resetMemoryScopeForTests(): void {
  pending = null;
}

/** 订阅挂起的请求（不自动清空——由记忆页生效后调 clearMemoryScope）。 */
export function useMemoryScopeRequest(): MemoryScopeRequest | null {
  return useSyncExternalStore(subscribe, getPending, getPending);
}
