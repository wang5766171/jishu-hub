/**
 * 能力中心清单（v0.10.1 需求1 A2-1）：会话页与任务看板共用的一份。
 *
 * 此前两处各写一份（会话页在 session-panel-layer.tsx、看板在指挥台自己的 right-sidebar.tsx），
 * 条目格、名字怎么截、按 Esc 关不关都各管各的。现在清单只有这一份：谁能在哪里开由各自的挂载层
 * 决定（它们给出条目和点开以后的动作），清单只管长什么样——标题行、条目格、底部的面板数与
 * 「管理插件…」。
 *
 * 条目名字：
 * - 含汉字的名字最多显示四个字，其余悬浮给全称（用户 2026-11-15 十九轮裁决：「插件名称最多显示
 *   四个字，超过四个字部分鼠标悬浮显示全称」）；
 * - 不含汉字的名字（英文等）不按字数切——按字数切会把一个词切成半截（Usag / Sear），整名交给
 *   面板卡按词换行、最多两行，放不下的那部分带省略号，悬浮同样给全称。
 *
 * 清单开着按 Esc 关——走 useDismiss（v0.10.1 评审 P2-3：以前这里自己手写一份 Esc 监听，不在「浮层套浮层
 * 只关最上面那个」的协议里，和别的自绘浮层同时开着时一次 Esc 会关两个）。「点外面」不归它：点外部、
 * 再点按钮关由挂载层各自处理（那两处本来就有），这里只接 Esc 那一半。关掉以后焦点还回触发钮（useReturnFocus）。
 */
import { useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { openManagePage } from "@/lib/app-nav";
import { useDismiss } from "@/hooks/use-dismiss";
import { useReturnFocus } from "../../capabilities/renderers/use-return-focus";
import { cn } from "@/lib/utils";

/** 「按字数截」只对这几种文字做（一个字符就是一个字）；拉丁字母的名字按词换行，不截。 */
const BY_CHARACTER = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u;
const TILE_LABEL_CHARACTERS = 4;

/** 面板卡上显示的那一段名字（全称另给悬浮和读屏）。 */
export function hubTileLabel(full: string): string {
  if (!BY_CHARACTER.test(full)) return full;
  return Array.from(full).slice(0, TILE_LABEL_CHARACTERS).join("").trimEnd();
}

export interface CapabilityHubEntry {
  id: string;
  /** 全称——点开以后面板标题栏上的那个名字；清单里显示不下时，悬浮给的就是它。 */
  title: string;
  icon: ReactNode;
  /** 现在正开着。 */
  active: boolean;
}

interface CapabilityHubPopoverProps {
  entries: CapabilityHubEntry[];
  /** 点了一个条目：调度它。清单随后自己关。 */
  onPick: (id: string) => void;
  /** 关清单（按 Esc、调度了一个条目、点了「管理插件…」都走这里）。 */
  onClose: () => void;
  /** 清单顶上的整行卡，有就摆在「面板」组上面。 */
  lead?: ReactNode;
  /** 锚点名：清单是 `data-<anchor>-list`、条目是 `data-<anchor>-entry`（场景包与单测按它找）。 */
  anchor: string;
}

export function CapabilityHubPopover({ entries, onPick, onClose, lead, anchor }: CapabilityHubPopoverProps) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);

  // 挂载层开着清单时才渲染它，所以「开着」恒为真：Esc 只在它是最上面那个浮层时归它管；
  // 点外面不在这里关（挂载层的外部点击监听还管着收面板 / 右侧栏，各管各的会重复关）。
  useDismiss(rootRef, true, onClose, { outside: false });
  // 条目格是可以 Tab 进去的：焦点在清单里时按 Esc 关掉，焦点还回触发钮
  useReturnFocus(rootRef, true);

  return (
    <div
      ref={rootRef}
      className="absolute right-0 top-10 z-30 w-72 rounded-xl border border-l3 bg-popover/95 p-3 shadow-prominent backdrop-menu"
      {...{ [`data-${anchor}-list`]: "" }}
    >
      <div className="mb-1 text-2xs font-medium text-muted-foreground">
        {t("sessionPanels.hub.title", "能力中心")}
      </div>
      {lead}
      {entries.length > 0 && (
        <>
          <div className={cn("mb-1 text-2xs text-muted-foreground/70", lead && "mt-1.5")}>
            {t("sessionPanels.hub.groupPanels", "面板 · 点击调度")}
          </div>
          {/* 三列：每格放得下四个汉字，英文名两行也放得下大部分——按四列排时一格只有四个汉字宽，英文只能切。 */}
          <div className="grid grid-cols-3 gap-1.5">
            {entries.map((entry) => (
              <button
                key={entry.id}
                type="button"
                title={entry.title}
                aria-label={entry.title}
                aria-pressed={entry.active}
                onClick={() => {
                  onPick(entry.id);
                  onClose();
                }}
                {...{ [`data-${anchor}-entry`]: entry.id }}
                className={cn(
                  "flex h-15 flex-col items-center justify-center gap-1 rounded-lg border transition-colors",
                  entry.active
                    ? "border-primary/40 bg-primary/10 text-primary-ink"
                    : "border-l1 text-muted-foreground hover:bg-hover hover:text-foreground",
                )}
              >
                {entry.icon}
                {/* 名字的位置固定留两行高：一行的名字和两行的名字，图标都在同一高度。
                    字号和行高写在这一层——`2lh` 按这一层的行高算，写在中文字上会按外面的行高算，留高了。 */}
                <span className="flex min-h-[2lh] w-full items-center justify-center text-center text-2xs font-medium leading-tight">
                  <span data-hub-tile-label="" className="line-clamp-2 w-full break-words">
                    {hubTileLabel(entry.title)}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </>
      )}
      <div className="mt-2.5 flex items-center justify-between border-t border-l1 pt-2">
        <span className="text-2xs text-muted-foreground/60">
          {entries.length} {t("sessionPanels.hub.panelCount", "面板")}
        </span>
        <button
          type="button"
          className="text-2xs text-primary-ink/90 transition-colors hover:text-primary-ink"
          onClick={() => {
            onClose();
            openManagePage("plugins");
          }}
        >
          {t("sessionPanels.hub.manage", "管理插件…")} →
        </button>
      </div>
    </div>
  );
}
