/**
 * 进行中步骤的呼吸状态点（v0.10.3 需求25）：看板步骤卡的状态徽标、会话正上方方案卡的步骤格、
 * 右上角任务卡的步骤行——三处同一套动效（用户：「增加轻微的动效，这样更清晰的看到哪些是进行中的步骤」）。
 *
 * - 复用样式表里既有的 `@keyframes breathing` / `.animate-breathing`（2.5s：透明度 0.3→1→0.3 + 轻微缩放），
 *   不新开 keyframes；系统开了「减少动效」时静止（index.css 里对 `.animate-breathing` 的 reduce 关闭规则 +
 *   文件头的全站规则双保险）。
 * - 只给「执行中」的步骤用；完成 / 失败 / 停住 / 受阻 / 已跳过 / 已暂缓 / 排队中 / 就绪一律不渲染（照旧）。
 * - 颜色由使用处按自己所在的面给主题工具类（徽标内的深底用 `bg-primary-foreground`，卡片面上用
 *   `bg-primary`），这里只管形状与动效；不用颜色字面量（守卫约束）。
 */
export function StepRunningPulse({ className }: { className?: string }) {
  return (
    <span
      aria-hidden
      data-running-pulse=""
      className={`inline-block size-1.5 shrink-0 rounded-full animate-breathing ${className ?? ""}`}
    />
  );
}
