import { useCallback, useEffect, useRef, useState } from "react";
import { invokeCommand } from "@/hooks/use-invoke";
import { subscribeSessionSignals } from "@/features/session-kernel/signals";
import {
  clearUnread,
  setUnread,
  useSessionUnread,
} from "@/features/session-kernel/session-unread";
import { useSessionWaiting, waitingTotal, type WaitingMap } from "@/features/session-kernel/session-waiting";
import type { Project } from "@/types";

/**
 * v0.9.6 需求4 补充②：项目标签固定 + 会话状态灯（2026-11-03 用户裁决）。
 *
 * - **固定**：切换离开的项目自动固定（A 跑任务切到 B，A 固定不消失——修「任务
 *   回复完标签就关闭了，还没看到结果」）；手动解除前常驻，跨重启持久
 *   （localStorage——UI 偏好态，随 webview 数据目录持久化）。
 * - **最近会话**：轮询 chat_active_sessions 时顺手记录各项目最近活跃会话
 *   （含 agentId），点击固定标签直达它；无历史记录则只切项目。
 * - **状态灯**：蓝=进行中（active 轮询，实时）/ 绿=完成 / 红=失败（turn-complete
 *   信号，按 lastSession 反查项目归属）；点击标签即视为已查看，清除绿/红。
 * - **黄灯**（v0.10.1 需求1 C-8）：这个项目下**任何一条**会话里有事等你回答就亮，
 *   压过别的灯。按「会话 → 项目」逐条算（waitingProjects），不走未读灯那条
 *   「项目最近会话」的映射。
 */

const PINS_KEY = "jishu-titlebar-pinned-projects";
const LAST_KEY = "jishu-titlebar-last-session";
/** 需求11：置顶标签序（头插——后置顶的更靠前，2026-12-17 用户原话）。跨重启记住
 * （localStorage，与 pins 同样的 UI 偏好态）。置顶 ⊆ pins：解除固定时一并从置顶序里去掉。 */
const TOPPED_KEY = "jishu-titlebar-topped-projects";
/** 需求11（甲：回到离开时正看的会话）：离开时停在新对话页的哨兵——真实会话号是
 * UUID/pending-*，不会撞。以前离开新对话记 null、记录被删，切回落点漂到 lastSession 旧会话。 */
export const LEAVE_NEW = "new";

export type TabLight = "running" | "done" | "failed" | "waiting";

/**
 * 有事等用户回答的会话落在哪些项目上（v0.10.1 需求1 C-8）。
 *
 * 按这个项目下**所有**会话算，不只每个项目最近打开过的那一条：以前沿用未读灯的映射
 * （项目最近会话的未读 = 标签的未读），三条会话里等的不是最近那条时标签就不亮，
 * 而行首黄点、会话头标记、入口角标都是逐条算的——四处数的是同一批，只有标签灯不是
 * （v0.10.1 评审 ⑩）。
 *
 * `sessionProject`（会话 → 它属于哪个项目）取自后端「有回合在跑」的清单：每一行上的
 * 会话号和项目是后端在同一处记下的，按身份对得上。有事等你的会话一定有回合在跑
 * （提问卡是回合中发出来的，回合正卡在等你回答上），所以每一轮都在这些行里。
 * 查不到的不算——比如指挥台主智能体自己的会话，后端不把它列在这张清单里，它也没有项目标签。
 */
export function waitingProjects(waiting: WaitingMap, sessionProject: ReadonlyMap<string, string>): Set<string> {
  const projects = new Set<string>();
  for (const [sessionId, entry] of Object.entries(waiting)) {
    if (waitingTotal(entry) <= 0) continue;
    const encoded = sessionProject.get(sessionId);
    if (encoded) projects.add(encoded);
  }
  return projects;
}

/** 两份「会话 → 项目」是不是一样（轮询每 3 秒一次，没变就不重画）。 */
function sameSessionProject(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [sessionId, encoded] of a) {
    if (b.get(sessionId) !== encoded) return false;
  }
  return true;
}

/**
 * 关掉当前标签以后落到哪个标签。
 *
 * 只在**打得开**的标签里找。固定名单里可能留着项目已经不在清单里的（被移除过、目录没了）：标签条不画它们，
 * 它们也不能当邻居——以前取「名单里排在当前标签左边那一个」，取到这种就找不到能切过去的项目，点关闭什么都不发生。
 *
 * 顺序按标签条上的来：固定名单的先后，当前标签不在名单里时它排在最后。
 * - 左边有打得开的：取离它最近的那个；
 * - 左边没有：取右边最近的那个；
 * - 除当前标签以外一个打得开的都没有：返回 null（关闭无效）。
 */
export function tabToLandOn(
  pins: readonly string[],
  current: string,
  isOpen: (encoded: string) => boolean,
): string | null {
  const openable = pins.filter((encoded) => encoded !== current && isOpen(encoded));
  if (openable.length === 0) return null;
  const at = pins.indexOf(current);
  if (at < 0) return openable[openable.length - 1];
  const left = openable.filter((encoded) => pins.indexOf(encoded) < at);
  return left.length ? left[left.length - 1] : openable[0];
}

/**
 * 当前标签关得了吗：除它以外还有打得开的标签才关得了。
 *
 * v0.10.1 D38 甲（2026-12-13 用户裁决）：关不了的时候标签上不画关闭钮。以前按「唯一标签时关闭无效」
 *（2026-11-03 补充⑦）按钮一直在，点了没反应。和关闭时找接盘标签是同一条判断（`tabToLandOn`），两处不会各说各话。
 */
export function canCloseCurrentTab(
  pins: readonly string[],
  current: string,
  isOpen: (encoded: string) => boolean,
): boolean {
  return tabToLandOn(pins, current, isOpen) !== null;
}

/**
 * 需求11：置顶感知的标签渲染序——置顶的在最前（按置顶序，后置顶的更靠前），
 * 其余按 pins 原序；当前项目不在其中时排末尾（现行语义：位置不跳动）。
 * 置顶里可能留着已不在 pins 的条目（解除固定时已同步去掉，这里不重复设防）。
 */
export function tabOrderWithTops(
  pins: readonly string[],
  topped: readonly string[],
  current: string | null,
): string[] {
  const topSet = new Set(topped);
  const ordered = [...topped.filter(enc => pins.includes(enc)), ...pins.filter(enc => !topSet.has(enc))];
  if (current && !ordered.includes(current)) ordered.push(current);
  return ordered;
}

/**
 * 需求11（确认36）：关闭其他/关闭右侧把当前标签也关掉时，落到「左边那个标签」——
 * 在幸存标签里找渲染序在当前标签左边的最后一个；没有左邻取右邻，再没有取幸存里的
 * 唯一一个；一个幸存的都没有时返回 null（不该发生：关闭其他至少保留被右键的那个）。
 */
export function landingAmongSurvivors(
  ordered: readonly string[],
  current: string,
  survivors: readonly string[],
): string | null {
  if (survivors.includes(current)) return current;
  const curAt = ordered.indexOf(current);
  const left = survivors.filter(enc => {
    const at = ordered.indexOf(enc);
    return at >= 0 && curAt >= 0 && at < curAt;
  });
  if (left.length) return left[left.length - 1];
  const right = survivors.filter(enc => {
    const at = ordered.indexOf(enc);
    return at >= 0 && curAt >= 0 && at > curAt;
  });
  if (right.length) return right[0];
  return survivors[0] ?? null;
}

interface LastSessionInfo {
  sessionId: string;
  agentId: string;
}

export interface ProjectTabsState {
  pins: string[];
  /** 需求11：置顶标签序（最前 = 最新置顶）。渲染序见 tabOrder。 */
  topped: string[];
  /** 需求11：置顶感知的渲染序（tabOrderWithTops 的结果，含当前项目补尾）。 */
  tabOrder: string[];
  /** 项目 → 状态灯（内存态：running 随轮询实时，done/failed 由回合结束信号
   * 驱动；重启后无活跃即中性——历史结果不跨重启追忆）。 */
  lights: Record<string, TabLight>;
  lastSession: Record<string, LastSessionInfo>;
  /** 需求9 补充1：项目 → 离开时正在看的会话（内存态，不持久——跨重启回落
   * lastSession 合理）。与 lastSession（最近**活跃**会话，轮询驱动，另承担
   * 状态灯/未读映射）语义分离：切回标签应回到「我离开时的会话」而非
   * 「该项目最近活跃的会话」。
   * 需求11：值可以是 LEAVE_NEW（"new"）——离开时停在新对话页也记下来，
   * 切回停在新对话页，不漂到 lastSession 旧会话。 */
  leaveSession: Record<string, string>;
  pinProject: (encoded: string) => void;
  unpinProject: (encoded: string) => void;
  /** 需求11：置顶标签（头插到置顶序——后置顶的更靠前；跨重启记住）。 */
  topProject: (encoded: string) => void;
  /** 需求11：取消置顶（回普通固定，按 pins 原序排）。 */
  untopProject: (encoded: string) => void;
  /** v0.9.6 补充③：拖拽重排固定标签顺序（持久化——标签位置固定不跳动）。 */
  reorderPins: (from: string, to: string) => void;
  /** 离开项目时调用（自动固定入口）。 */
  noteLeave: (project: Project | null) => void;
  /** 需求9 补充1：离开项目时记录正在看的会话（ChatPage 经 App 转发）。 */
  noteLeaveSession: (encoded: string, sessionId: string | null) => void;
  /** 这个会话已经不在了：把记着它的那几条「最近会话」去掉（点标签就不会再去找它）。 */
  forgetLastSession: (sessionId: string) => void;
  /** 点击标签（已查看）——清绿/红灯。 */
  clearLight: (encoded: string) => void;
  /** v0.9.6 补充⑦：抑制下一次对该项目的离开自动固定（关闭当前标签时用——
   * 关闭=取消固定，若不抑制，切换触发 noteLeave 会把它固定回来）。 */
  suppressPinOnce: (encoded: string) => void;
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

/** 「最近会话」落盘只有这一个写点：轮询更新和「忘掉失效记录」都走它。 */
function persistLastSession(nextLast: Record<string, LastSessionInfo>): void {
  localStorage.setItem(LAST_KEY, JSON.stringify(nextLast));
}

const POLL_MS = 3000;

export function useProjectTabs(): ProjectTabsState {
  const [pins, setPins] = useState<string[]>(() => readJson<string[]>(PINS_KEY, []));
  const [topped, setTopped] = useState<string[]>(() => readJson<string[]>(TOPPED_KEY, []));
  const [lights, setLights] = useState<Record<string, TabLight>>({});
  const [lastSession, setLastSession] = useState<Record<string, LastSessionInfo>>(() =>
    readJson<Record<string, LastSessionInfo>>(LAST_KEY, {}));
  // 轮询快照（不驱动渲染的活跃集合，供信号归属反查）
  const activeRef = useRef<Map<string, { sessionId: string; agentId: string }>>(new Map());
  const lastRef = useRef(lastSession);
  lastRef.current = lastSession;
  // 「会话 → 它属于哪个项目」：上一轮轮询回来的每一行都记，不只是每个项目最近的那一条。
  // 标签的黄灯按它逐条算（waitingProjects）；每轮整份换掉，是当前这一轮的快照，不累积
  const sessionProjectRef = useRef<Map<string, string>>(new Map());
  const [sessionProject, setSessionProject] = useState<ReadonlyMap<string, string>>(() => new Map());

  const pinProject = useCallback((encoded: string) => {
    setPins(prev => {
      if (prev.includes(encoded)) return prev;
      const next = [...prev, encoded];
      localStorage.setItem(PINS_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  const unpinProject = useCallback((encoded: string) => {
    setPins(prev => {
      const next = prev.filter(p => p !== encoded);
      localStorage.setItem(PINS_KEY, JSON.stringify(next));
      return next;
    });
    // 需求11：关闭标签=取消固定，置顶也一并解除（置顶 ⊆ pins；留着的话重开
    // 标签会突然出现在最前面，谁也没置顶过它）。
    setTopped(prev => {
      if (!prev.includes(encoded)) return prev;
      const next = prev.filter(p => p !== encoded);
      localStorage.setItem(TOPPED_KEY, JSON.stringify(next));
      return next;
    });
    // v0.9.6 补充⑨：解除固定不清未读（绿/红保留直到查看）。
  }, []);

  // 需求11：置顶/取消置顶——置顶序头插（后置顶的更靠前），跨重启持久。
  const topProject = useCallback((encoded: string) => {
    setTopped(prev => {
      if (prev[0] === encoded) return prev;
      const next = [encoded, ...prev.filter(p => p !== encoded)];
      localStorage.setItem(TOPPED_KEY, JSON.stringify(next));
      return next;
    });
  }, []);
  const untopProject = useCallback((encoded: string) => {
    setTopped(prev => {
      if (!prev.includes(encoded)) return prev;
      const next = prev.filter(p => p !== encoded);
      localStorage.setItem(TOPPED_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  const reorderPins = useCallback((from: string, to: string) => {
    if (from === to) return;
    setPins(prev => {
      const fromIdx = prev.indexOf(from);
      const toIdx = prev.indexOf(to);
      if (fromIdx < 0 || toIdx < 0) return prev;
      const next = [...prev];
      next.splice(fromIdx, 1);
      next.splice(toIdx, 0, from);
      localStorage.setItem(PINS_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  const suppressRef = useRef<Set<string>>(new Set());
  const suppressPinOnce = useCallback((encoded: string) => {
    suppressRef.current.add(encoded);
  }, []);
  const noteLeave = useCallback((project: Project | null) => {
    if (!project) return;
    if (suppressRef.current.delete(project.encoded_name)) return; // 关闭触发的离开不固定
    pinProject(project.encoded_name);
  }, [pinProject]);

  // 需求9 补充1：离开会话记录（内存态 per-project；null 清除）。
  // 需求11：停在新对话页离开也记下来（LEAVE_NEW 哨兵）——切回停在新对话页，
  // 不漂到 lastSession 旧会话。null 语义保留给「清掉记录」（现存调用方）。
  const [leaveSession, setLeaveSession] = useState<Record<string, string>>({});
  const noteLeaveSession = useCallback((encoded: string, sessionId: string | null) => {
    setLeaveSession(prev => {
      const next = { ...prev };
      if (sessionId) next[encoded] = sessionId;
      else delete next[encoded];
      return next;
    });
  }, []);

  const clearLight = useCallback((encoded: string) => {
    // v0.9.6 补充⑨：查看=已读——清该项目最近会话的未读（绿/红跨重启亦不再
    // 出现）；running 蓝不受影响（仍在进行中）。
    const last = lastRef.current[encoded];
    if (last) clearUnread(last.sessionId);
    // v0.9.6 补充⑨：解除固定不清未读（绿/红保留直到查看）。
  }, []);

  /**
   * 记着的会话已经不在了（会话页核清单核出来的，见 use-remembered-navigation）：哪几个项目记的是它就都去掉，
   * 存储里一起去掉。记录只在「有回合在跑」时才更新，被删掉的会话自己不会被盖掉——不去掉的话，
   * 每次点那个标签都会去开一个已经不存在的会话。状态、ref、存储三处一起改（和下面轮询更新是同一个做法）。
   */
  const forgetLastSession = useCallback((sessionId: string) => {
    const prev = lastRef.current;
    if (!Object.values(prev).some((info) => info.sessionId === sessionId)) return;
    const next = Object.fromEntries(Object.entries(prev).filter(([, info]) => info.sessionId !== sessionId));
    lastRef.current = next;
    setLastSession(next);
    persistLastSession(next);
  }, []);

  // 活跃回合轮询：running 灯 + 最近会话记录
  useEffect(() => {
    let stopped = false;
    const poll = async () => {
      try {
        const rows = await invokeCommand<
          { session_id: string; agent_id: string; project_encoded: string }[]
        >("chat_active_sessions");
        if (stopped || !Array.isArray(rows)) return;
        const runningByProject = new Set<string>();
        const latest = new Map<string, { sessionId: string; agentId: string }>();
        for (const r of rows) {
          if (!r.project_encoded) continue;
          runningByProject.add(r.project_encoded);
          // 后端进程表 pending-* 与真实 id 双键并存——记录优先真实 id
          //（turn-complete 信号的 sessionId 是 resolve 后的真实 id，pending
          // 键匹配不上会导致状态灯不更新——R3 实测教训）。
          const cur = latest.get(r.project_encoded);
          const curIsPending = cur?.sessionId.startsWith("pending-") ?? false;
          const rIsPending = r.session_id.startsWith("pending-");
          if (!cur || (curIsPending && !rIsPending)) {
            latest.set(r.project_encoded, { sessionId: r.session_id, agentId: r.agent_id });
          }
        }
        activeRef.current = latest;
        const nextBySession = new Map<string, string>();
        for (const r of rows) {
          if (r.project_encoded) nextBySession.set(r.session_id, r.project_encoded);
        }
        if (!sameSessionProject(sessionProjectRef.current, nextBySession)) {
          sessionProjectRef.current = nextBySession;
          setSessionProject(nextBySession);
        }
        // 最近会话记录（活跃才更新；持久化）
        let lastDirty = false;
        const nextLast = { ...lastRef.current };
        for (const [enc, info] of latest) {
          if (nextLast[enc]?.sessionId !== info.sessionId) {
            nextLast[enc] = info;
            lastDirty = true;
          }
        }
        if (lastDirty) {
          setLastSession(nextLast);
          lastRef.current = nextLast;
          persistLastSession(nextLast);
        }
        // running 灯（非 running 项目不动——保留 done/failed）
        setLights(prev => {
          let changed = false;
          const next = { ...prev };
          for (const enc of new Set([...Object.keys(prev), ...runningByProject])) {
              const isRunning = prev[enc] === "running";
            if (runningByProject.has(enc) && !isRunning) { next[enc] = "running"; changed = true; }
            else if (!runningByProject.has(enc) && isRunning) { delete next[enc]; changed = true; }
          }
          return changed ? next : prev;
        });
      } catch {
        /* 单次失败静默 */
      }
    };
    void poll();
    const timer = window.setInterval(poll, POLL_MS);
    const onFocus = () => void poll();
    window.addEventListener("focus", onFocus);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  // 回合结束信号：done / failed（按活跃记录反查项目归属）
  useEffect(() => {
    const unsub = subscribeSessionSignals(signal => {
      if (signal.type !== "turn-complete") return;
      const { sessionId, error } = signal as { type: "turn-complete"; sessionId: string; error?: boolean };
      // v0.9.6 补充⑨：完成/失败 → 未读标记（持久 store，跨重启保留直到查看）。
      const kind = error ? "failed" : "done";
      setUnread(sessionId, kind);
      for (const [enc, info] of activeRef.current) {
        if (info.sessionId === sessionId) {
          setLights(prev => ({ ...prev, [enc]: kind }));
          return;
        }
      }
      // 活跃快照已过期（回合结束后轮询间隙）→ 用 lastSession 反查兜底
      for (const [enc, info] of Object.entries(lastRef.current)) {
        if (info.sessionId === sessionId) {
          setLights(prev => ({ ...prev, [enc]: kind }));
          return;
        }
      }
    });
    return unsub;
  }, []);

  // v0.9.6 补充⑨：done/failed 从未读 store 派生（跨重启持久）——store 键为
  // sessionId（会话列表直用），标签消费按项目键：经 lastSession 映射
  //（项目最近会话的未读即该标签的未读）；running 由轮询内存层提供（实时）。
  const unread = useSessionUnread();
  const waiting = useSessionWaiting();
  const mergedLights: Record<string, TabLight> = {};
  for (const [enc, info] of Object.entries(lastSession)) {
    const u = unread[info.sessionId];
    if (u) mergedLights[enc] = u;
  }
  for (const [enc, light] of Object.entries(lights)) {
    if (light === "running") mergedLights[enc] = "running";
  }
  // v0.10.1 需求1 C-8：这个项目下有任何一条会话有事等用户回答 = 黄点，压过别的灯（回合正卡在用户这儿）。
  // 按项目下所有会话算，不只最近的那一条
  for (const encoded of waitingProjects(waiting, sessionProject)) mergedLights[encoded] = "waiting";
  // 当前项目补尾在渲染层做（hook 不掌握当前项目；project-tabs 的 orderedEntries 已有该逻辑）
  const tabOrder = tabOrderWithTops(pins, topped, null);
  return { pins, topped, tabOrder, lights: mergedLights, lastSession, leaveSession, pinProject, unpinProject, topProject, untopProject, reorderPins, noteLeave, noteLeaveSession, clearLight, suppressPinOnce, forgetLastSession };
}
