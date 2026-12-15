/**
 * 会话头右上角、智能体名旁边的只读模型名。
 *
 * 显示的是**正在回答的模型**：回合进行中是这一轮用的那个，空闲时是最近一条回复用的那个；取值在
 * `useReplyModel` 里定，这里只管画。第三方智能体没有模型清单时（调用方传 null）整个不渲染：
 * 不占位、不报错。
 *
 * 只显示，不是控件：切换模型仍然只在输入框的模型菜单里做。
 */
import { useTranslation } from "react-i18next";

export function ActiveModelLabel({ label }: {
  /** 此刻该显示的模型名；没有（第三方智能体 / 清单还没读到 / 没配）就是 null。 */
  label: string | null;
}) {
  const { t } = useTranslation();
  if (!label) return null;
  return (
    <span
      data-active-model-label=""
      // 完整模型名可能被省略号截掉，悬停先给全名再给一句说明（说明走 i18n）
      title={`${label}\n${t("sessions.currentModelHint")}`}
      className="min-w-0 truncate text-xs font-mono text-muted-foreground"
    >
      {label}
    </span>
  );
}
