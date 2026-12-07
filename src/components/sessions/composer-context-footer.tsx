/**
 * 输入框下面那一行（常规新会话页、已有会话的输入框底部；指挥台的发起页也用它）：几个选择器横排，彼此只隔
 * 这一行自己的间距。
 *
 * 需求10（v0.10.0，用户：「输入框下方的项目和智能体选择这俩离着太远了」）：以前项目路径的宽度上限（45%）加在
 * 组里面的路径文字上——组是按内容撑开的，先按完整路径撑到最宽，文字再被压到组的 45% 并显示省略号，多出来的
 * 地方空着，后面的智能体选择就被推远（修复前实测切换钮到智能体之间 125.6 像素，这一行声明的间距是 15 像素）。
 * 上限要加在**这一组**上：它才是这一行的直接子元素，百分比按这一行算；里面的文字只留「可收缩 + 省略号」。
 */
import type { ReactNode } from "react";

/** 这一行。不换行（v0.10.1 需求1 B2-3）：窄的时候两组各自省略，输入区被右侧栏挤到 225px 宽也只占一行。 */
export function ComposerContextFooter({ children }: { children: ReactNode }) {
  return (
    <div
      className="flex flex-nowrap items-center gap-x-4 border-t border-l1 bg-muted/45 px-4 py-1.5 text-xs text-muted-foreground"
      data-composer-footer=""
    >
      {children}
    </div>
  );
}

/** 这一行里触发钮（切换 / 展开）的样式：小圆钮。 */
export const COMPOSER_FOOTER_TRIGGER_CLASS =
  "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-fast hover:bg-hover hover:text-foreground";

/**
 * 这一行里的一个选择器：图标 + 当前值 + 触发钮。`item` 是它的名字（`data-composer-footer-item`），测试与场景包
 * 认它。`trigger` 是整个触发钮元素（调用方给，可以是包了弹层触发器的按钮）。
 */
export function ComposerFooterItem({
  item,
  icon,
  label,
  labelTitle,
  trigger,
  mono = true,
}: {
  item: string;
  icon: ReactNode;
  label: ReactNode;
  /** 悬停时显示的完整内容（显示的那份可能被省略）。 */
  labelTitle?: string;
  trigger: ReactNode;
  /** 当前值用等宽字体（路径）；名字一类的文字不用。 */
  mono?: boolean;
}) {
  return (
    <span className="flex min-w-0 max-w-[45%] items-center gap-1" data-composer-footer-item={item}>
      {icon}
      <span className={`min-w-0 truncate text-left text-[0.92em]${mono ? " font-mono" : ""}`} title={labelTitle}>
        {label}
      </span>
      {trigger}
    </span>
  );
}
