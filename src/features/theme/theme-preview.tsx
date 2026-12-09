/**
 * 主题预览（v0.10.1 需求1 D-5；设计 §3.7.6「预览的真实性：同一份 CSS，两处渲染」）。
 *
 * 预览和真机不一致的根治办法不是「把预览画得更像」，而是让预览和真机走同一条路：
 * - 预览容器是一个真实的主题子树：子树根上带 data-jishu-theme-preview、基座属性 data-theme，插件主题再带
 *   data-jishu-theme 和它的样式表里的主题块（和装载器注入的是同一份文本里的同一段，装载器读它的同一个函数；
 *   作者追加在主题块后面的自定义规则不进预览）；
 * - 里面用真实的组件类：行、气泡、输入区、按钮用的就是界面上那些类和契约变量，不手画、不写死颜色。
 *
 * 以前向导的预览里用户气泡的文字写死成白色，而真实界面是正文字色——用户在向导里看着对，装上后不对。
 *
 * 外观页的主题卡是同一个组件的缩小版（一半，160×100），取代原来的三格色卡。
 *
 * 「浅色」的映射只写在 :root 上，所以应用处在暗色时，预览子树的浅色基座由样式表里专门的一条规则提供
 * （index.css 里带 data-jishu-theme-preview 的那一条）。
 *
 * 里面不放假的按钮：外观页的主题卡本身是按钮，按钮里不能再套按钮——「按钮」用同一套按钮类名画在 span 上。
 */
import { useTranslation } from "react-i18next";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { BuiltinTheme } from "@/hooks/use-theme";
import { themeBlocksOf } from "./contract";

export type ThemePreviewSpec =
  | { kind: "builtin"; theme: BuiltinTheme }
  /** 已安装的主题插件：css 是展开过资产记号的整份文本（预览只注入其中主题块那一段）；还没读到 / 读不到时是 null（只剩基座的样子）。 */
  | { kind: "plugin"; id: string; base: string; css: string | null }
  /** 向导里正在做的那个：样式表按预览专用的 id 生成（不碰正在生效的同名主题）。 */
  | { kind: "draft"; id: string; base: string; css: string };

/** 画布的原尺寸（像素）；卡片按一半缩——设计 §3.4 定的缩略是 160×100；再小一档给向导的预设条用。 */
export const PREVIEW_WIDTH = 320;
export const PREVIEW_HEIGHT = 200;
const PREVIEW_SCALE = { thumb: 0.3125, card: 0.5, full: 1 } as const;
export type ThemePreviewSize = keyof typeof PREVIEW_SCALE;

export function ThemePreview({
  spec,
  size = "card",
  className,
}: {
  spec: ThemePreviewSpec;
  /** card：外观页的卡片（一半，160×100）；thumb：向导预设条上的小样（100×62.5）；full：向导里的原尺寸。 */
  size?: ThemePreviewSize;
  className?: string;
}) {
  const { t } = useTranslation();
  const base = spec.kind === "builtin" ? spec.theme : spec.base;
  const id = spec.kind === "builtin" ? undefined : spec.id;
  // 只注入主题块那一段，不注入作者追加在后面的规则（v0.10.1 评审 ⑫）：整份注入的话，「自定义 CSS」里
  // 不带主题限定的全局规则会在外观页打开时跟着生效——哪怕这个主题没被选中。真机激活才注入整份。
  const sheet = spec.kind === "builtin" || !spec.css ? null : themeBlocksOf(spec.css);
  const scale = PREVIEW_SCALE[size];
  const row = "flex h-(--row-h) shrink-0 items-center rounded-md px-2 text-xs";

  return (
    <div
      data-jishu-theme-preview-frame={size}
      aria-hidden="true"
      className={cn("relative shrink-0 overflow-hidden rounded-md border border-l1", className)}
      style={{
        width: PREVIEW_WIDTH * scale,
        height: PREVIEW_HEIGHT * scale,
      }}
    >
      <div
        data-jishu-theme-preview=""
        data-theme={base}
        data-jishu-theme={id}
        className="absolute left-0 top-0 flex overflow-hidden bg-background text-foreground"
        style={{
          width: PREVIEW_WIDTH,
          height: PREVIEW_HEIGHT,
          transform: scale === 1 ? undefined : `scale(${scale})`,
          transformOrigin: "top left",
        }}
      >
        {sheet && <style>{sheet}</style>}
        {/* 侧栏：底是 layer-0，选中的行是选中底色 */}
        <aside className="flex w-[84px] shrink-0 flex-col gap-1 border-r border-l1 bg-[var(--color-layer-0)] p-1.5">
          <span className={cn(buttonVariants({ size: "xs" }), "w-full")}>{t("theme.preview.newChat")}</span>
          <span className={cn(row, "bg-active text-foreground")}>{t("theme.preview.row")}</span>
          <span className={cn(row, "text-muted-foreground")}>{t("theme.preview.row")}</span>
          <span className={cn(row, "text-muted-foreground")}>{t("theme.preview.row")}</span>
        </aside>
        <main className="flex min-w-0 flex-1 flex-col">
          <header className="flex h-(--control-h-md) shrink-0 items-center gap-2 border-b border-l1 bg-[var(--color-layer-2)] px-3 text-xs font-medium">
            {t("theme.preview.row")}
            <span className="ml-auto text-[var(--color-primary-ink)] underline underline-offset-2">{t("theme.preview.link")}</span>
          </header>
          <div className="flex min-h-0 flex-1 flex-col gap-1.5 px-3 py-1.5">
            <p className="text-xs leading-4">{t("theme.preview.assistant")}</p>
            <p className="ml-auto w-fit max-w-[70%] rounded-xl bg-[var(--message-user-bg)] px-2.5 py-1 text-xs leading-4 text-[var(--message-user-fg)]">
              {t("theme.preview.user")}
            </p>
            {/* 工具卡：32px 表头 + 状态点（状态色只上在状态点，不铺底） */}
            <div className="rounded-lg border border-l2">
              <div className="flex h-(--row-h) items-center gap-1.5 px-2 text-2xs text-muted-foreground">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--state-ok)]" />
                {t("theme.preview.tool")}
                <span className="ml-auto">{t("theme.preview.done")}</span>
              </div>
              <div className="mx-2 mb-1.5 rounded-md bg-[var(--code-bg)] px-2 py-0.5 font-mono text-2xs text-muted-foreground">
                const preview = true;
              </div>
            </div>
            {/* 输入区：浮起的面板；右边是实心按钮（强调色 fill 和它上面的字） */}
            <div className="mt-auto flex items-end gap-2">
              <div className="flex min-w-0 flex-1 items-center rounded-xl border border-l3 bg-[var(--composer-fill)] px-2.5 py-1.5 text-xs text-muted-foreground shadow-soft">
                {t("theme.preview.composer")}
              </div>
              <span className={buttonVariants({ size: "xs" })}>{t("theme.preview.send")}</span>
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
