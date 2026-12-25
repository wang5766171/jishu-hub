/**
 * 会话列表的分区（v0.10.1 需求1 E-2）：置顶在最前，下面按最后活跃分成 今天 / 昨天 / 本周 / 更早，
 * 归档了的收在最后的「已归档」里（v0.10.1 需求11）。
 *
 * - 每个分区的标题都能点开 / 收起，开合记在本机（session-list-prefs），下次打开还是这样；
 *   空的分区不画。「已归档」例外：只记在这一次运行里，每次打开软件都是收起的（用户裁决）。
 * - 各分区里面照传进来的先后（平时就是最近活跃在前）；置顶的会话从日期组里拿出来放到最前面，
 *   归档了的从别的组里拿出来放到最后。
 * - 搜索（`searching`）时不分区：命中行照搜索结果的先后平铺，只给置顶的行画标记。
 * - 键盘：整份列表只占 Tab 的一站。停在一行以后 ↑ / ↓ 在会话之间走，Home / End 到两头，
 *   回车打开（行是按钮，回车本来就是点它）。Tab 停在哪一行跟着焦点走；没走过就停在正在看的那一行。
 *   列表很长时不用按几十次 Tab 才穿得过去（E-4「列表容器 tabindex=-1」）。搜索态的行照旧每行都停。
 * - 多选态（v0.10.1 需求11，`selection` 开着的时候）：分组标题前多一个勾选框（一次勾上 / 去掉整组），
 *   行上带「勾着没有」；Esc 退出，Ctrl / Cmd + A 全选。点一行是勾 / 不勾还是打开，由调用方定。
 *
 * 行怎么画由调用方给（children 是个函数，右键菜单在那里）；这里只管分区、开合和键盘，
 * 并把 `tabIndex`、`data-session-id` 交给行上的按钮（调用方原样摊到按钮上）。
 *
 * 读屏语义（v0.10.1 评审 ⑨）：这一份是一个列表（role=list，有名字、带一句按键说明），每一行是列表项
 * （role=listitem），行本身还是按钮——所以「按按钮 + 名字」找行的东西照旧找得到；每个分区是一组
 * （role=group，名字就是分区标题）。角色不改键盘：整份列表仍然只占 Tab 的一站。
 */
import { useEffect, useId, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Pin } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { SidebarGroupHeader } from "./workspace-sidebar";
import { groupCheckState, type SidebarSelection } from "./sidebar-multi-select";
import {
  SESSION_GROUP_LABEL_KEY,
  groupKeyOf,
  groupSessions,
  type GroupableSession,
} from "./session-groups";
import { isSessionPinned, unfoldSessionGroup, useSessionGroupFold, useSessionPins } from "./session-list-prefs";

/** 摊到行上那个按钮的属性。 */
export interface SessionRowProps {
  /** 0 = 整份列表的 Tab 停在这一行；其余是 -1（靠 ↑ / ↓ 走到）。 */
  tabIndex: number;
  "data-session-id": string;
  /** 多选态：这一行勾着没有（按钮成了「按下 / 没按下」的切换钮）；平时不带。 */
  "aria-pressed"?: boolean;
}

/** 画一行：第二个参数说明它是不是置顶的（行上画不画置顶标记），第三个参数原样摊到行的按钮上。 */
export type SessionRowRenderer<T> = (session: T, pinned: boolean, rowProps: SessionRowProps) => ReactNode;

interface SessionListSectionsProps<T extends GroupableSession> {
  /** 传进来时的先后就是各组里面的先后。 */
  sessions: readonly T[];
  /** 正在看的会话；缺省当没有。 */
  selectedSession?: string | null;
  /** 搜索态：不分区，照传进来的先后平铺。 */
  searching?: boolean;
  /** 多选态（v0.10.1 需求11）：给了并且开着，分组标题前有勾选框、行上带「勾着没有」。 */
  selection?: SidebarSelection;
  /** 「已归档」标题后面的小记号（里面有东西要看时给）；只给人看。 */
  archivedBadge?: ReactNode;
  /**
   * 清单读到了没有（缺省当读到了）。没读到时什么分区都不画——没有一个地方写着「一个会话都没有」
   * （同 D9 丙的规矩）；容器上挂 `data-sessions-loaded="false"`，只读观测据此分得清「还没读到」和「确实是空的」。
   */
  loaded?: boolean;
  children: SessionRowRenderer<T>;
}

/**
 * 行上的置顶标记（一枚图钉）。只给人看：置顶的行在「置顶」分区里，分区标题已经说了这件事；
 * 这里不给读屏再念一遍——行名字里多一段，按名字找这一行的东西（界面自动化、读屏的快速导航）就对不上了。
 */
export function SessionPinMark() {
  return (
    <span data-session-pin="" aria-hidden="true" className="flex shrink-0 items-center text-[var(--icon-pin)]">
      <Pin className="h-3 w-3" fill="currentColor" />
    </span>
  );
}

/** 把焦点放到某条会话的行上（置顶 / 取消置顶、归档 / 取消归档以后这一行会挪到别的分区，焦点要跟过去）。 */
export function focusSessionRow(sessionId: string): void {
  const row = [...document.querySelectorAll<HTMLButtonElement>("button[data-session-id]")].find(
    (button) => button.dataset.sessionId === sessionId,
  );
  row?.focus();
}

/** 把焦点放到整份列表上（多选做完一批以后操作栏没有了，焦点得有处落脚）。 */
export function focusSessionList(): void {
  document.querySelector<HTMLElement>("[data-session-sections]")?.focus();
}

/**
 * 置顶 / 取消置顶以后这一行会挪到别的分区。落进去的那一组要是收着的，就连焦点一起把它展开——
 * 不然这一行不渲染，键盘用户的焦点掉到页面上（v0.10.1 评审 ⑳）。
 * 先展开（开合照旧记在本机），等一行画出来再把焦点跟过去。
 * `sessions` 是现在这一份清单：它落进哪一组，照清单和置顶记录现算，不另记一份。
 * 它还在「已归档」里的不动那一组：这一行能被右键点到，说明那一组本来就展开着。
 */
export function moveSessionToSection(sessions: readonly GroupableSession[], sessionId: string): void {
  const key = groupKeyOf(groupSessions(sessions, isSessionPinned), sessionId);
  if (key !== null && key !== "archived") unfoldSessionGroup(key);
  window.requestAnimationFrame(() => focusSessionRow(sessionId));
}

/**
 * 归档以后这一行进了「已归档」。不替人把那一组展开（归档就是为了收起来）：焦点挪到「已归档」的标题上——
 * 这一行的按钮已经不在页面上了，不挪的话键盘用户的焦点掉到页面上。
 */
export function focusArchivedGroupHeader(): void {
  document.querySelector<HTMLButtonElement>('[data-sidebar-group="session-archived"]')?.focus();
}

export function SessionListSections<T extends GroupableSession>({
  sessions,
  selectedSession = null,
  searching = false,
  selection,
  archivedBadge = null,
  loaded = true,
  children,
}: SessionListSectionsProps<T>) {
  const { t } = useTranslation();
  // 这一份列表自己的几个 id：按键说明、各分区的标题（分区在语义上是以标题为名的一组）
  const ids = useId();
  const hintId = `${ids}-keys`;
  const pins = useSessionPins();
  const fold = useSessionGroupFold();
  // 「已归档」展开着没有：不记（不落本机存储）——每次打开软件都是收起的（用户裁决「默认在最下面并折叠」）；
  // 列表还挂着的时候手动展开了就保持展开
  const [archivedOpen, setArchivedOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const multi = selection?.active ? selection : null;

  const groups = useMemo(() => groupSessions(sessions, (id) => pins.has(id)), [sessions, pins]);
  /** 现在画出来的行（收起的分区里的不算），从上到下。 */
  const visibleIds = useMemo(
    () =>
      searching
        ? sessions.map((session) => session.id)
        : groups
            .filter((group) => (group.key === "archived" ? archivedOpen : !fold.folded.has(group.key)))
            .flatMap((group) => group.sessions.map((session) => session.id)),
    [searching, sessions, groups, fold.folded, archivedOpen],
  );

  /** Tab 停在哪一行：跟着焦点走；没走过就停在正在看的那一行，再没有就第一行。 */
  const [focusId, setFocusId] = useState<string | null>(null);
  const tabStopId =
    focusId !== null && visibleIds.includes(focusId)
      ? focusId
      : selectedSession !== null && visibleIds.includes(selectedSession)
        ? selectedSession
        : (visibleIds[0] ?? null);

  // 换到另一条会话、而它落在收起的分区里：把那一组展开——正在看的行要看得见
  //（从标签栏、通知、别的入口进来的都算）。刚挂上那一下不动，尊重上次留下的开合。
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const foldedRef = useRef(fold.folded);
  foldedRef.current = fold.folded;
  const previousSelected = useRef(selectedSession);
  const { setGroupFolded } = fold;
  useEffect(() => {
    const previous = previousSelected.current;
    previousSelected.current = selectedSession;
    if (!selectedSession || previous === selectedSession) return;
    const key = groupKeyOf(groupsRef.current, selectedSession);
    if (key === "archived") {
      setArchivedOpen(true);
    } else if (key !== null && foldedRef.current.has(key)) {
      setGroupFolded(key, false);
    }
    // 只跟着「正在看的会话」变；分区和开合变了不重跑
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSession]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // 多选态：Esc 退出；Ctrl / Cmd + A 把当前清单里的行全选上（不让浏览器把整页的字都选上）
    if (multi && event.key === "Escape") {
      event.preventDefault();
      multi.exit();
      return;
    }
    if (multi && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "a") {
      event.preventDefault();
      multi.toggleAll();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
    const row = (event.target as HTMLElement | null)?.closest?.("button[data-session-id]") as HTMLButtonElement | null;
    if (!row || !listRef.current?.contains(row)) return;
    const at = visibleIds.indexOf(row.dataset.sessionId ?? "");
    if (at < 0) return;
    let next = at;
    if (event.key === "ArrowDown") next = Math.min(at + 1, visibleIds.length - 1);
    else if (event.key === "ArrowUp") next = Math.max(at - 1, 0);
    else if (event.key === "Home") next = 0;
    else next = visibleIds.length - 1;
    event.preventDefault();
    const targetId = visibleIds[next];
    setFocusId(targetId);
    const target = [...listRef.current.querySelectorAll<HTMLButtonElement>("button[data-session-id]")].find(
      (button) => button.dataset.sessionId === targetId,
    );
    // 行上的按钮一直都在（只是 tabindex 换了），可以直接把焦点挪过去
    target?.focus();
    // jsdom 没有这个方法；真机上让停上的那一行留在视野里
    target?.scrollIntoView?.({ block: "nearest" });
  };

  /** 焦点落到哪一行，Tab 就停在哪一行（鼠标点的也会把焦点放上去）。 */
  const handleFocusCapture = (event: FocusEvent<HTMLDivElement>) => {
    const row = (event.target as HTMLElement | null)?.closest?.("button[data-session-id]") as HTMLButtonElement | null;
    if (row?.dataset.sessionId) setFocusId(row.dataset.sessionId);
  };

  const rowPropsFor = (session: T): SessionRowProps => ({
    // 搜索态照旧每一行都停；平时整份列表只有一站
    tabIndex: searching || session.id === tabStopId ? 0 : -1,
    "data-session-id": session.id,
    "aria-pressed": multi ? multi.selected.has(session.id) : undefined,
  });

  return (
    <>
      {/* 给读屏的一句说明：这是一份能用方向键走的列表。挂在列表的描述上，不占位置 */}
      <span id={hintId} className="sr-only">
        {t("sessions.listKeysHint")}
      </span>
      <div
        ref={listRef}
        data-session-sections=""
        data-searching={searching ? "" : undefined}
        data-multi-select={multi ? "" : undefined}
        data-sessions-loaded={loaded ? "true" : "false"}
        role="list"
        aria-label={t("sessions.listName")}
        aria-describedby={hintId}
        // 这一份是个容器：脚本可以聚焦它，键盘的 Tab 不在它上面停（停到行上）
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        onFocusCapture={handleFocusCapture}
      >
        {/* 需求27 批次03：清单还没读到时画骨架（分组标题条 + 几行会话行形状），不再整列空白；
            观测契约 data-sessions-loaded 不动，读到后原位替换成真分区，「加载中」与「空」照旧分清
            （真正空清单时 loaded=true、groups 为空，不画骨架）。 */}
        {!loaded ? (
          <div data-sessions-skeleton="" aria-hidden="true" className="flex flex-col gap-2 px-2.5 py-2">
            <Skeleton className="h-3 w-16 rounded-md" />
            {[0, 1, 2, 3, 4].map((index) => (
              <div key={index} className="flex items-center justify-between gap-2 py-1 pl-4">
                <Skeleton className={`h-3.5 rounded-md ${index % 2 === 0 ? "w-1/2" : "w-2/5"}`} />
                <Skeleton className="h-3 w-9 shrink-0 rounded-md" />
              </div>
            ))}
          </div>
        ) : searching
          ? sessions.map((session) => (
              // 列表项包着行；行自己还是按钮（调用方画的），按「按钮 + 名字」找行的东西照旧找得到
              <div key={session.id} role="listitem">
                {children(session, pins.has(session.id), rowPropsFor(session))}
              </div>
            ))
          : groups.map((group) => {
              const archived = group.key === "archived";
              const folded = archived ? !archivedOpen : fold.folded.has(group.key);
              const headerId = `${ids}-${group.key}`;
              const pickedInGroup = multi ? group.sessions.filter((session) => multi.selected.has(session.id)).length : 0;
              return (
                <div key={group.key} role="group" aria-labelledby={headerId} data-session-section={group.key}>
                  <SidebarGroupHeader
                    id={headerId}
                    dataAttr={`session-${group.key}`}
                    label={t(SESSION_GROUP_LABEL_KEY[group.key])}
                    count={group.sessions.length}
                    open={!folded}
                    onToggle={() => (archived ? setArchivedOpen((open) => !open) : fold.toggleGroup(group.key))}
                    badge={archived ? archivedBadge : null}
                    check={
                      multi
                        ? {
                            state: groupCheckState(group.sessions.length, pickedInGroup),
                            label: t("sidebarList.groupCheck", "选择这一组的会话"),
                            onToggle: () =>
                              multi.setMany(
                                group.sessions.map((session) => session.id),
                                pickedInGroup !== group.sessions.length,
                              ),
                          }
                        : undefined
                    }
                  />
                  {!folded &&
                    group.sessions.map((session) => (
                      <div key={session.id} role="listitem">
                        {children(session, group.key === "pinned", rowPropsFor(session))}
                      </div>
                    ))}
                </div>
              );
            })}
      </div>
    </>
  );
}
