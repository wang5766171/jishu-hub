/**
 * 侧栏的多选态（v0.10.1 需求11）：会话列表和任务清单共用的一套——「选了哪些」的规矩和清单顶上的操作栏。
 * 行首的勾选框、分组标题前的勾选框在 workspace-sidebar（和别的行件放一起）。
 *
 * 两个列表是同一套流程：
 * - 入口只有右键 →「多选」（用户裁决 D36 乙）；进去以后这一行已经勾上；
 * - 多选态里点一行是勾上 / 取消，不会打开它；分组标题前的勾选框一次勾上 / 去掉整组；
 * - 做完一次操作、点「退出」、按 Esc、换了一份清单（`scope` 变了）就退出，已勾的清掉；
 * - 清单自己刷新（会话改名、来了新消息）不退出：已勾的按号保留，已经不在清单里的自动去掉。
 *
 * 这里只有规矩和长相；「归档」「删除」怎么做由两个列表各按各的传进来。
 */
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

export interface SidebarSelection {
  /** 多选态开着没有。 */
  active: boolean;
  /** 这一刻勾着的（只含当前清单里还画得出来的那些）。 */
  selected: ReadonlySet<string>;
  /** 进多选态，并把 `firstId` 勾上（不给就一条都不勾）。 */
  enter: (firstId?: string) => void;
  exit: () => void;
  /** 勾上 / 取消一条；多选态没开的话顺手开了。 */
  toggle: (id: string) => void;
  /** 把一批设成勾上 / 不勾（不在当前清单里的不管）。 */
  setMany: (ids: readonly string[], on: boolean) => void;
  /** 当前清单里的行全部勾上；已经全勾上就全去掉。 */
  toggleAll: () => void;
}

interface Picked {
  scope: string;
  active: boolean;
  picked: string[];
}

/**
 * 选了哪些。`scope` 是「这是哪一份清单」——换了就退出并清空（会话列表是「项目 + 智能体」加侧栏开合，
 * 任务清单是任务指挥台）；`ids` 是当前清单里画得出来的行，已勾的号不在里面的自动去掉。
 * `ids` 请传记过倍的数组（清单没变就是同一个数组），不然每次重画都要重算一遍。
 */
export function useSidebarSelection(scope: string, ids: readonly string[]): SidebarSelection {
  const [state, setState] = useState<Picked>({ scope, active: false, picked: [] });
  // 换了一份清单：退出、清空。刚挂上那一下也会走一遍，设回去的是同一份初始值。
  useEffect(() => {
    setState({ scope, active: false, picked: [] });
  }, [scope]);

  const selected = useMemo(() => {
    const present = new Set(ids);
    const out = new Set<string>();
    for (const id of state.picked) if (present.has(id)) out.add(id);
    return out;
  }, [state.picked, ids]);

  return useMemo(
    () => ({
      active: state.active,
      selected,
      enter: (firstId?: string) =>
        setState({ scope, active: true, picked: firstId ? [firstId] : [] }),
      exit: () => setState((prev) => ({ ...prev, active: false, picked: [] })),
      toggle: (id: string) =>
        setState((prev) => ({
          ...prev,
          active: true,
          picked: prev.picked.includes(id) ? prev.picked.filter((other) => other !== id) : [...prev.picked, id],
        })),
      setMany: (list: readonly string[], on: boolean) =>
        setState((prev) => {
          const next = new Set(prev.picked);
          for (const id of list) {
            if (on) next.add(id);
            else next.delete(id);
          }
          return { ...prev, active: true, picked: [...next] };
        }),
      toggleAll: () =>
        setState((prev) => {
          const present = new Set(ids);
          const allOn = ids.length > 0 && ids.every((id) => prev.picked.includes(id));
          return {
            ...prev,
            active: true,
            picked: allOn ? prev.picked.filter((id) => !present.has(id)) : [...new Set([...prev.picked, ...ids])],
          };
        }),
    }),
    [scope, selected, ids],
  );
}

/** 一组里勾着几条 → 标题前勾选框的样子。 */
export function groupCheckState(total: number, picked: number): "none" | "some" | "all" {
  if (total === 0 || picked === 0) return "none";
  return picked === total ? "all" : "some";
}

/** 这一刻勾着的里面，已归档的和没归档的各有几个：操作栏上的按钮据此写「归档」还是「取消归档」。 */
export function splitByArchived(
  selected: ReadonlySet<string>,
  isArchived: (id: string) => boolean,
): { archived: number; plain: number } {
  let archived = 0;
  let plain = 0;
  for (const id of selected) {
    if (isArchived(id)) archived += 1;
    else plain += 1;
  }
  return { archived, plain };
}

const LINK_BUTTON = "flex h-5 items-center rounded px-1.5 text-2xs text-muted-foreground transition-fast hover:bg-hover hover:text-foreground disabled:opacity-40 disabled cursor-not-allowed";

/**
 * 多选态里清单顶上的操作栏：一行「已选 N 项 · 全选 / 全不勾 · 退出」，下面是这一批能做的事。
 * `archiveLabel` 是「归档」还是「取消归档」由调用方定；`onDelete` 不给就没有「删除」这一项
 * （比如这家智能体不支持删除会话），`deleteHint` 给了就说明这一批里没有能删的——按钮画着但按不动，
 * 鼠标停上去看到原因。一条都没勾的时候按钮都按不动。
 */
export function SidebarSelectionBar({
  count,
  allSelected,
  onToggleAll,
  archiveLabel,
  onArchive,
  onDelete,
  deleteHint,
  onExit,
  busy = false,
}: {
  count: number;
  /** 当前清单里的行是不是全勾着（是的话「全选」写成「全不勾」）。 */
  allSelected: boolean;
  onToggleAll: () => void;
  archiveLabel: string;
  onArchive: () => void;
  onDelete?: () => void;
  /** 这一批里没有能删的时，说明为什么（给了就是按不动）。 */
  deleteHint?: string | null;
  onExit: () => void;
  /** 正在做（归档 / 删除进行中）：按钮按不动。 */
  busy?: boolean;
}) {
  const { t } = useTranslation();
  const idle = busy || count === 0;
  return (
    <div data-sidebar-selection-bar="" role="toolbar" aria-label={t("sidebarList.selectionBar", "批量操作")} className="px-3 pt-2 pb-1.5">
      <div className="flex h-(--row-h) items-center justify-between gap-2">
        <span className="text-2xs tabular-nums text-muted-foreground">
          {t("sidebarList.selected", "已选 {{count}} 项", { count })}
        </span>
        <span className="flex items-center gap-0.5">
          <button type="button" onClick={onToggleAll} className={LINK_BUTTON}>
            {allSelected ? t("sidebarList.selectAllNone", "全不勾") : t("sidebarList.selectAll", "全选")}
          </button>
          <button
            type="button"
            onClick={onExit}
            title={t("sidebarList.exit", "退出多选")}
            aria-label={t("sidebarList.exit", "退出多选")}
            className={LINK_BUTTON}
            data-sidebar-selection-exit=""
          >
            <X className="size-3.5" />
          </button>
        </span>
      </div>
      <div className="flex gap-1.5 pt-1">
        <button
          type="button"
          disabled={idle}
          onClick={onArchive}
          data-sidebar-selection-archive=""
          className="flex h-(--row-h) flex-1 items-center justify-center rounded-md bg-layer-4 text-xs font-medium text-foreground shadow-panel transition-fast hover:shadow-prominent disabled:opacity-40 disabled cursor-not-allowed"
        >
          {archiveLabel}
        </button>
        {onDelete && (
          <button
            type="button"
            disabled={idle || deleteHint != null}
            title={deleteHint ?? undefined}
            onClick={onDelete}
            data-sidebar-selection-delete=""
            className={cn(
              "flex h-(--row-h) flex-1 items-center justify-center rounded-md text-xs font-medium text-(--state-err-ink) transition-fast hover:bg-hover disabled:opacity-40 disabled cursor-not-allowed",
            )}
          >
            {t("sidebarList.delete", "删除")}
          </button>
        )}
      </div>
    </div>
  );
}
