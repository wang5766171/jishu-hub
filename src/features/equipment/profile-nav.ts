// v0.10.1 需求5 P3：从会话输入框跳到「管理 → 插件推荐」的项目画像块。
//
// 建议条上写「适合这个项目：rust、tauri」，点一下跳到那一块并选中这个项目——
// 标签在这里看得见、改得了。输入框在会话内核深处，拿不到页面的跳转函数，所以
// 用一个模块级的「待跳转」信号：输入框一侧只管记下要跳到哪个项目，应用层听到
// 后切到管理页，管理页切到「插件推荐」页签，那一块挂载时取走项目路径并选中。

let pending: string | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** 记下要跳到哪个项目的画像（项目路径或编码项目名，后端两种都认）。 */
export function requestProjectProfileFocus(projectPath: string): void {
  pending = projectPath;
  emit();
}

/** 当前的待跳转项目（没有待跳转 = null；给 useSyncExternalStore 用，值稳定）。 */
export function peekProjectProfileFocus(): string | null {
  return pending;
}

export function subscribeProjectProfileFocus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 项目画像块挂载时取走要选中的项目（取走即清，一次性）。 */
export function takeProjectProfileFocus(): string | null {
  const taken = pending;
  if (taken !== null) {
    pending = null;
    emit();
  }
  return taken;
}
