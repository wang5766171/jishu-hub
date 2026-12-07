/**
 * 用户消息气泡（v0.10.1 需求1 B2-4，风格「紧凑工作台」）：18px 圆角、上下 10px / 左右 16px 内边距、
 * 右对齐、限宽 70%。底色和字色走主题的场景变量 `--message-user-bg` / `--message-user-fg`（内置配色给的是
 * 强调色的淡底 + 正文字色，主题插件和主题向导可以改）。消息列表、流式消息、新会话页三处渲染气泡，类名只在这里定。
 */
export const USER_BUBBLE_WRAP_CLASS = "max-w-[70%] min-w-0 flex flex-col items-end";
export const USER_BUBBLE_CLASS = "rounded-xl px-4 py-2.5 bg-[var(--message-user-bg)] text-[var(--message-user-fg)]";
