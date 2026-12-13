/**
 * 点项目标签（关标签落到邻标签也是）时，「凭记忆挑的会话」要核一次还在不在
 * （v0.10.1 BUG-点项目标签打开了已经不存在的会话，2026-12-13 用户裁决「会话不在直接进新对话页面」）。
 *
 * 标签条记着「每个项目上一次有回合在跑的会话」，存在浏览器本地存储里、只增不删。会话被删掉以后这条记录还在，
 * 点标签照它去打开——打开会话的函数不查清单，磁盘上没有就回一份空消息，页面上是一个空的、标题是那串会话号的对话，
 * 左边清单里也没有它。
 *
 * 这里只管「凭记忆挑的」这一种跳转（remembered）。从清单里点的、离开项目时记下的、任务步骤的会话都是确定的，不核。
 * 做法：跳转照旧当场打开（切回标签直出，不等清单）；等**现在这个项目**的清单读回来了再核一次——清单里没有它、
 * 前端这次运行里也不知道它（不是刚建的、没有在输出）→ 它已经不在了：调 onGone（进新对话、把这条记录清掉）。
 * 清单本来就是现在这个项目的（点的就是当前项目的标签）时当场核，空会话一帧都不露。
 *
 * 清单是不是「现在这个项目的」由调用方比出来（listIsCurrent）：换项目以后旧清单还挂着、loading 又要到提交之后
 * 才翻真，只看 loading 会拿上一个项目的清单来核。
 */
import { useEffect, useRef, type RefObject } from "react";
import { devLog } from "@/lib/dev-log";
import { streamStore } from "@/hooks/use-stream-store";
import type { Session } from "@/types";

/** 这个会话现在还在不在这个项目里：清单里有它，或者前端这次运行里正拿着它（刚建的、正在输出的）。 */
export function rememberedSessionIsLive(
  sessionId: string,
  sessions: readonly Pick<Session, "id">[] | null,
  optimisticSessions: readonly Pick<Session, "id">[],
): boolean {
  if (sessions?.some((session) => session.id === sessionId)) return true;
  if (optimisticSessions.some((session) => session.id === sessionId)) return true;
  return streamStore.hasState(sessionId);
}

export interface RememberedNavigationDeps {
  /** 这次要跳去的会话（没有跳转时是 null）。 */
  target: string | null;
  /** 它是不是「凭记忆挑的」（见文件头）。 */
  remembered: boolean;
  /** 手里的清单是不是按现在这个项目的参数读回来的。 */
  listIsCurrent: boolean;
  sessions: Session[] | null;
  optimisticSessions: Session[];
  /** 现在选中的会话（打开会话的函数当场就更新它）。 */
  selectedSessionRef: RefObject<string | null>;
  /** 凭记忆挑的那个会话已经不在了。 */
  onGone: (sessionId: string) => void;
}

export function useRememberedNavigation(deps: RememberedNavigationDeps): void {
  const { target, remembered, listIsCurrent, sessions, optimisticSessions, selectedSessionRef } = deps;
  const onGoneRef = useRef(deps.onGone);
  onGoneRef.current = deps.onGone;
  /** 清单还没读回来、等着核的那一个会话号。跳转指令过一会儿会被撤掉，所以要自己记着。 */
  const pendingRef = useRef<string | null>(null);
  /** 这一次跳转里已经报过「不在了」的会话号：指令撤掉之前清单再变，不报第二遍。 */
  const reportedRef = useRef<string | null>(null);

  useEffect(() => {
    if (target === null) reportedRef.current = null; // 指令撤掉了：下一次跳转是新的
    const navigated = target && remembered ? target : null;
    const pending = navigated ?? pendingRef.current;
    if (!pending) return;
    if (!listIsCurrent || !sessions) {
      pendingRef.current = pending;
      return;
    }
    pendingRef.current = null;
    if (reportedRef.current === pending) return;
    // 清单读回来之前人已经去了别处（新对话、别的会话）：不用核，也不打扰
    if (selectedSessionRef.current !== pending) return;
    if (rememberedSessionIsLive(pending, sessions, optimisticSessions)) return;
    devLog("session", "标签记着的会话已经不在这个项目里了，进新对话", { session: pending });
    reportedRef.current = pending;
    onGoneRef.current(pending);
  }, [target, remembered, listIsCurrent, sessions, optimisticSessions, selectedSessionRef]);
}
