/**
 * 会话头右上角、智能体名旁边的只读模型名。
 *
 * 显示「当前运行的模型」：空闲时与输入框右下的模型菜单同一个值；回合进行中定格在
 * 回合开始那一刻的值——输入框的模型菜单在回合中仍可切，但会话级切换只在下一次空闲
 * 发送时才拉起新模型（见 use-model-picker 的 select），这一回合真正用的还是开头那个，
 * 所以回合期间不能跟着输入框走。第三方智能体没有模型清单（调用方传 null）时整个
 * 不渲染：不占位、不报错。
 *
 * 只显示，不是控件：切换模型仍然只在输入框的模型菜单里做。
 */
import { useRef } from "react";
import { useTranslation } from "react-i18next";

export function ActiveModelLabel({
  label,
  turnActive = false,
}: {
  /** 输入框模型菜单此刻显示的模型名；没有（第三方智能体 / 清单还没读到 / 没配）就是 null。 */
  label: string | null;
  /** 回合是否进行中。发起页没有回合概念，默认 false。 */
  turnActive?: boolean;
}) {
  const { t } = useTranslation();
  // 空闲时每次渲染都记下「输入框此刻的值」——回合开始那一瞬记下的就是这一回合用的模型；
  // 回合期间不更新（定格），回合结束回到空闲又跟着输入框走。挂载时回合已在跑（切到一个
  // 正在输出的会话）没有更早的记录可依，退回当前值。
  const lastIdleLabelRef = useRef<string | null>(null);
  if (!turnActive) lastIdleLabelRef.current = label;
  const shown = turnActive ? (lastIdleLabelRef.current ?? label) : label;
  if (!shown) return null;
  return (
    <span
      data-active-model-label=""
      // 完整模型名可能被省略号截掉，悬停先给全名再给一句说明（说明走 i18n）
      title={`${shown}\n${t("sessions.currentModelHint")}`}
      className="min-w-0 truncate text-xs font-mono text-muted-foreground"
    >
      {shown}
    </span>
  );
}
