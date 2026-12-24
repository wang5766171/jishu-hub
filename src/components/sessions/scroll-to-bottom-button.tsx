/**
 * 「滚到底」按钮（v0.10.3 需求8 批次02 反馈）——一张皮、两种落位。
 *
 * 反馈口径：任务会话里按钮悬浮在任务的展开按钮（方案胶囊）上方、间距同展开和输入框的
 * 间距，不再让到右边贴缘（v0.10.2 方案胶囊落地时定的「上方有悬浮的一排就让到右边」
 * 口径被这轮反馈推翻）；普通会话位置不变——输入框正上方、水平居中。
 *
 * - "stack"：输入框上方有悬浮物时（任务会话的方案胶囊那条悬浮列）——落进那条列的列首，
 *   水平随列居中（= 胶囊正上方），`mb-2` 与列自身到输入框的间距同档（按钮→胶囊 =
 *   胶囊→输入框 = 8px）。列本身是 pointer-events-none（不挡底下消息的点击），按钮自己接。
 * - "free"：悬浮位空（普通会话）——绝对定位在输入外壳正上方、居中，类名与抽组件前逐字
 *   一致。
 *
 * 方案卡面板的落位以「胶囊上方那一组浮动物」的顶为基准（plan-capsule 的 planPanelGeometry），
 * stack 按钮入组后面板自动让到按钮上方 8px，不需要这里管让位。
 */
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

/** 落位变体：stack = 悬浮列列首（任务会话）；free = 输入框正上方绝对定位居中（普通会话）。 */
export type ScrollToBottomVariant = "stack" | "free";

/**
 * 任务会话消息区底部的预留高度（v0.10.3 需求8 批次03 反馈）＝悬浮列常驻高 + 一档间距：
 * 滚到底按钮 h-8（32px）+ 按钮→胶囊 mb-2（8px）+ 方案胶囊 ≈34px（plan-capsule.tsx:11，
 * py-1.5 + text-sm；胶囊样式改了这里的账要跟着对账）＝ 74px，再加消息到悬浮列顶一档
 * mb-2（8px）＝ 82px。chat-page 把它作为任务会话（composerAbove 非空、非发起屏）消息
 * 滚动容器的 padding-bottom——滚到底后最后一条消息落在悬浮列上方一档间距处，不再紧贴 /
 * 被胶囊盖住；普通会话与发起屏不加。chat-page 里写的是静态字面量 pb-[82px]（Tailwind
 * 扫源码文本生成类，动态拼串扫不到），chat-page-bottom-reserve.test.ts 用本常量拼串对账
 * ——改这里的数要同步 chat-page 的字面量，测试会拦两处漂移。
 */
export const MESSAGE_AREA_BOTTOM_RESERVE_PX = 82;

/** 落位无关的那张皮：圆、描边、底色、hover、尺寸。改皮只改这一处。 */
const BUTTON_SKIN =
  "flex h-8 w-8 items-center justify-center rounded-full border border-l1 bg-background/80 text-muted-foreground shadow-sm backdrop-menu transition-all hover:bg-hover hover:text-foreground hover:border-l3 hover:shadow-md opacity-60 hover:opacity-100";

export function ScrollToBottomButton({
  variant,
  onClick,
  title,
}: {
  variant: ScrollToBottomVariant;
  onClick: () => void;
  title: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-scroll-to-bottom={variant}
      className={cn(
        BUTTON_SKIN,
        variant === "stack"
          ? // 悬浮列内：列不接指针，这里自己接；mb-2 与列到输入框的间距同档。
            "pointer-events-auto mb-2"
          : // 普通会话老位置：输入框正上方、居中。
            "absolute -top-10 z-10 left-1/2 -translate-x-1/2",
      )}
      title={title}
    >
      <ChevronDown className="h-4 w-4" strokeWidth={2.5} />
    </button>
  );
}
