import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * 设置行（v0.10.3 需求17）：标题（+说明）在左、开关或输入在右，整行一条看得见的边界——
 * 行是细边行卡片（rounded-md + border-l1 + px-3 py-2.5，和项目页、行为与权限页原有的设置行同档，
 * 统一成这一种）。行宽不超过内容区（限宽以后窗口再宽也不把行拉到窗口边）。
 *
 * 「说明在左、控件在右」的两端对齐在这里是**结构本身**（确认74），不算「标题行两端对齐」——
 * 守卫（scripts/guard/checks/section-row-alignment.mjs）认 data-setting-row 标记，不查这一种。
 *
 * label 槽直接渲染节点：标题自己选件（Label / SectionTitle / 纯文字都行），
 * 带读屏名字的控件（Switch 等）由调用方把 aria 指到标题上（现有做法不变）。
 */
export function SettingRow({
  label,
  description,
  control,
  className,
  ...props
}: {
  /** 左侧标题（Label / SectionTitle / 纯文字；控件要以它为读屏名字时自己带 id）。 */
  label: ReactNode;
  /** 标题下面那行说明（可省；固定 text-xs muted）。 */
  description?: ReactNode;
  /** 右侧控件（Switch / Select / 按钮 / 读回来前的占位都行）。 */
  control?: ReactNode;
} & React.ComponentProps<"div">) {
  return (
    <div
      data-setting-row=""
      className={cn(
        "flex items-center justify-between gap-6 rounded-md border border-l1 px-3 py-2.5",
        className,
      )}
      {...props}
    >
      <div className="min-w-0">
        {label}
        {description != null && description !== false ? (
          <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
        ) : null}
      </div>
      {control != null && control !== false ? <div className="shrink-0">{control}</div> : null}
    </div>
  );
}
