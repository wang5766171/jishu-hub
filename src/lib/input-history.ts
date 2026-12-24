/**
 * 输入历史与会话草稿（v0.7.3 需求2-A6，对齐 Pi TUI 的输入历史能力）。
 *
 * 这两样是用户亲手打的内容（丢了找不回），落 hub 数据目录（后端
 * composer-state.json），浏览器本地存储不再是存储介质——只在一次性搬迁
 * （migrateComposerState，启动调一次）时读旧键。
 *
 * - **后端是权威，这里只是内存缓存**（写法参考 command-expand-state 的
 *   内存为准 + useSyncExternalStore）：同步读走缓存（没加载过返回空表 /
 *   空串），loadInputHistory / loadSessionDraft 到后端读、刷新缓存并通知
 *   订阅者；写先改缓存（界面立刻对得上）再调后端。
 * - **同一键的写排队、按先后顺序执行**（两条历史并发落库可能倒序）；后端
 *   失败缓存不回滚（界面保持所见），记一条 ipc 日志。
 * - 历史：按项目，最近 100 条发过的消息（去重、最新在前），输入框 ↑ 回溯。
 * - 草稿：按「项目:会话」，未发送的输入文本，切会话恢复；写做 400ms 防抖，
 *   页面隐藏时 flushSessionDrafts() 立刻写完。
 */
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";

const HISTORY_LIMIT = 100;
/** 草稿写防抖窗口（毫秒）：连着打字只落最后一次。 */
const DRAFT_DEBOUNCE_MS = 400;
/** 单条草稿文本上限（字符，与后端 composer-state 的口径一致）：超过后端
 *  不落盘，搬迁时这样的旧键留在本地（搬成功才删，不能把内容搬丢）。 */
const DRAFT_TEXT_CHAR_LIMIT = 200_000;

// ── 内存缓存（显示层快照；后端是权威）────────────────────────────────────
const historyCache = new Map<string, string[]>();
const draftCache = new Map<string, string>();
const listeners = new Set<() => void>();
/** 没加载过的项目返回这同一个空表引用（useSyncExternalStore 的快照要稳定）。 */
const EMPTY_HISTORY: string[] = [];

function emit(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* 单个监听者异常不扩散 */
    }
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function sanitizeHistory(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list.filter((item): item is string => typeof item === "string");
}

// ── 读（同步走缓存）───────────────────────────────────────────────────────

export function getInputHistory(projectId: string | null | undefined): string[] {
  if (!projectId) return EMPTY_HISTORY;
  return historyCache.get(projectId) ?? EMPTY_HISTORY;
}

export function getSessionDraft(sessionKey: string | null | undefined): string {
  if (!sessionKey) return "";
  return draftCache.get(sessionKey) ?? "";
}

// ── 异步读（后端 → 缓存 → 通知订阅者）────────────────────────────────────

export async function loadInputHistory(projectId: string | null | undefined): Promise<void> {
  if (!projectId) return;
  try {
    const list = await invokeCommand<string[]>("composer_history_get", { projectKey: projectId });
    historyCache.set(projectId, sanitizeHistory(list));
    emit();
  } catch (e) {
    devLog("ipc", "[input-history] composer_history_get 失败", { error: String(e) });
  }
}

export async function loadSessionDraft(draftKey: string | null | undefined): Promise<void> {
  if (!draftKey) return;
  // 本地还有没写完后端的改动：后端那一份是旧的，不读它来盖界面。输入框刚卸下又装回的那一下就是这样
  //（打完字 400ms 内切走再切回）：读回来的是空串，刚打的字会被它盖掉、随后连后端那份也被写成空。
  if (dirtyDrafts.has(draftKey)) return;
  const revision = draftRevision.get(draftKey) ?? 0;
  try {
    const text = await invokeCommand<string | null>("composer_draft_get", { draftKey });
    // 读后端的这一会儿本地又改了（或有了还没写完的改动）：读回来的是旧的，不盖。
    if ((draftRevision.get(draftKey) ?? 0) !== revision || dirtyDrafts.has(draftKey)) return;
    draftCache.set(draftKey, typeof text === "string" ? text : "");
    emit();
  } catch (e) {
    devLog("ipc", "[input-history] composer_draft_get 失败", { error: String(e) });
  }
}

/** 本地改动的序号（每把草稿键一个）：读后端之前记一下、回来以后对一下，写后端之前记一下、写完以后对一下。 */
const draftRevision = new Map<string, number>();
/** 还没写完后端的草稿键：本地改过，那一次（或排队着的几次）写还没被后端收下。 */
const dirtyDrafts = new Set<string>();

function markDraftChanged(draftKey: string) {
  draftRevision.set(draftKey, (draftRevision.get(draftKey) ?? 0) + 1);
  dirtyDrafts.add(draftKey);
}

/** 同一个对话换了会话号（新对话的第一句发出去以后，会话号才出来）：把草稿挪到新会话号名下。
 *  发送在途（等引擎起来）的那一两秒里接着打的字存在「新会话」那把键下——不挪的话，输入框按新会话号的
 *  草稿（还是空的）重画，刚打的字就没了。挪过去的同时把旧键下清掉（同一份字不留两处：下一回新对话不该带着它）。 */
export function carrySessionDraft(toKey: string, fromKey: string | null | undefined, text: string): void {
  draftCache.set(toKey, text);
  markDraftChanged(toKey);
  const moved = Boolean(fromKey) && fromKey !== toKey;
  if (moved) {
    draftCache.set(fromKey as string, "");
    markDraftChanged(fromKey as string);
  }
  emit();
  scheduleDraftWrite(toKey);
  if (moved) scheduleDraftWrite(fromKey as string);
}

// ── 会话附件草稿（需求28：与文字同一份按会话的草稿存储，同一把键）──────────
// 文字落 composer-state.json（后端权威 + 防抖落库）；附件只存内存缓存、
// 不落盘（E(需求28)-1：粘贴 / 拖放 / 外选的附件持有整份 base64，塞进防膨胀
// 设计的小 JSON 会破坏它的定位；切菜单再回来 WebView 不销毁，内存缓存已
// 覆盖用户场景）。应用重启后文字恢复、附件不恢复——真机反馈再定磁盘版。

/** 输入区的一个未发送附件（纯数据，可随会话键存取）。从 chat-input 搬来，
 *  那边与 file-preview 都从这里 import（消除重复定义）。 */
export interface AttachedFile {
  id: string;
  data: string;           // base64 for uploads, empty for local project files
  filename: string;
  label: string;
  isImage: boolean;
  localPath?: string;     // set when file is inside project directory
}

const attachmentCache = new Map<string, AttachedFile[]>();
/** 没加载过的键返回这同一个空表引用（useSyncExternalStore 的快照要稳定）。 */
const EMPTY_ATTACHMENTS: AttachedFile[] = [];

/** 某会话的未发送附件列表（同步读缓存；键空 / 没记录 → 共享空数组）。 */
export function getSessionAttachments(sessionKey: string | null | undefined): AttachedFile[] {
  if (!sessionKey) return EMPTY_ATTACHMENTS;
  return attachmentCache.get(sessionKey) ?? EMPTY_ATTACHMENTS;
}

/** 写某会话的附件列表：接受数组或 updater（与 setState 语义一致）；写空数组 = 删键；键空 no-op
 *  （与 setSessionDraft 同口径）。缓存同步可见 + 通知订阅者。 */
export function setSessionAttachments(
  sessionKey: string | null | undefined,
  value: AttachedFile[] | ((prev: AttachedFile[]) => AttachedFile[]),
): void {
  if (!sessionKey) return;
  const prev = attachmentCache.get(sessionKey) ?? EMPTY_ATTACHMENTS;
  const next = typeof value === "function" ? value(prev) : value;
  if (next === prev) return;
  if (next.length === 0) attachmentCache.delete(sessionKey);
  else attachmentCache.set(sessionKey, next);
  emit();
}

/** 同一个对话换了会话号：把旧键名下的附件挪到新键（保序、接在新键已有附件后面），旧键清掉。
 *  取走式、幂等（重入时旧键已空、no-op）——与 carrySessionDraft 同事件点用
 *  （chat-input 认出「自己发的流解析出的会话号」时）。 */
export function carrySessionAttachments(toKey: string, fromKey: string | null | undefined): void {
  if (!toKey) return;
  const moved = fromKey && fromKey !== toKey ? attachmentCache.get(fromKey) : undefined;
  if (!moved || moved.length === 0) return;
  attachmentCache.delete(fromKey as string);
  attachmentCache.set(toKey, [...(attachmentCache.get(toKey) ?? EMPTY_ATTACHMENTS), ...moved]);
  emit();
}

// ── 写（先改缓存，再落后端；同一键排队按先后执行）────────────────────────

/** 同一键一条 Promise 链：上一笔落库完成后下一笔才发出（不同键互不等待）。 */
const writeQueues = new Map<string, Promise<void>>();
/** 重置时递增：被遗弃的老写链（测试重置后）不再发给后端。 */
let writeGeneration = 0;

function enqueueWrite(key: string, op: () => Promise<void>): void {
  const generation = writeGeneration;
  const prev = writeQueues.get(key) ?? Promise.resolve();
  const next = prev
    .then(() => {
      if (generation !== writeGeneration) return;
      return op();
    })
    .catch((e) => {
      // 后端失败：缓存不回滚（界面保持所见），记一条日志
      if (generation === writeGeneration) {
        devLog("ipc", "[input-history] 写后端失败", { key, error: String(e) });
      }
    })
    .finally(() => {
      // 链尾还是自己才清（期间有新写入队时不能清，否则会失去排序基准）
      if (writeQueues.get(key) === next) writeQueues.delete(key);
    });
  writeQueues.set(key, next);
}

export function pushInputHistory(projectId: string | null | undefined, text: string): void {
  const value = text.trim();
  if (!projectId || !value) return;
  const list = (historyCache.get(projectId) ?? []).filter((item) => item !== value);
  list.unshift(value);
  historyCache.set(projectId, list.slice(0, HISTORY_LIMIT));
  emit();
  enqueueWrite(`history:${projectId}`, async () => {
    await invokeCommand<void>("composer_history_push", { projectKey: projectId, text: value });
  });
}

/** 防抖计时器（每键一个）；计时到点按此刻缓存里的值落库。 */
const draftTimers = new Map<string, ReturnType<typeof setTimeout>>();

function writeDraftNow(draftKey: string): void {
  const text = draftCache.get(draftKey) ?? "";
  const revision = draftRevision.get(draftKey) ?? 0;
  enqueueWrite(`draft:${draftKey}`, async () => {
    await invokeCommand<void>("composer_draft_set", { draftKey, text });
    // 后端收下了这一次的改动，这一笔才算写完。写着的过程中又改过的不算（那一次另有写排队着）；
    // 写失败（上面这一句抛出去）也不算：后端那一份还是旧的，读回来不能盖界面。
    if ((draftRevision.get(draftKey) ?? 0) === revision) dirtyDrafts.delete(draftKey);
  });
}

function scheduleDraftWrite(draftKey: string): void {
  const existing = draftTimers.get(draftKey);
  if (existing !== undefined) clearTimeout(existing);
  draftTimers.set(
    draftKey,
    setTimeout(() => {
      draftTimers.delete(draftKey);
      writeDraftNow(draftKey);
    }, DRAFT_DEBOUNCE_MS),
  );
}

export function setSessionDraft(sessionKey: string | null | undefined, text: string): void {
  if (!sessionKey) return;
  if ((draftCache.get(sessionKey) ?? "") === text) return;
  draftCache.set(sessionKey, text);
  markDraftChanged(sessionKey);
  emit();
  scheduleDraftWrite(sessionKey);
}

/** 把还没写出去的草稿立刻写完（页面隐藏变 hidden 时调一次）。 */
export function flushSessionDrafts(): void {
  for (const draftKey of [...draftTimers.keys()]) {
    const timer = draftTimers.get(draftKey);
    if (timer !== undefined) clearTimeout(timer);
    draftTimers.delete(draftKey);
    writeDraftNow(draftKey);
  }
}

// ── 钩子（useSyncExternalStore；挂载 / 键变化时去后端读）─────────────────

/** 某项目的输入历史（↑ 回溯用）。挂载时异步加载，加载前后端缺记录 → 空表。 */
export function useInputHistory(projectId: string | null | undefined): string[] {
  const list = useSyncExternalStore(
    subscribe,
    () => getInputHistory(projectId),
    () => EMPTY_HISTORY,
  );
  useEffect(() => {
    void loadInputHistory(projectId);
  }, [projectId]);
  return list;
}

/** 某会话的未发送草稿与它的写入函数。挂载时异步加载，读到后订阅者收到通知。 */
export function useSessionDraft(draftKey: string | null | undefined): {
  draft: string;
  setDraft: (value: string) => void;
} {
  const draft = useSyncExternalStore(
    subscribe,
    () => getSessionDraft(draftKey),
    () => "",
  );
  useEffect(() => {
    void loadSessionDraft(draftKey);
  }, [draftKey]);
  const setDraft = useCallback((value: string) => setSessionDraft(draftKey, value), [draftKey]);
  return { draft, setDraft };
}

/** 某会话的未发送附件列表与它的写入函数（需求28）。纯内存缓存：同步读、无加载异步；
 *  键变化快照跟着走——切会话隔离即成。 */
export function useSessionAttachments(sessionKey: string | null | undefined): {
  files: AttachedFile[];
  setFiles: (value: AttachedFile[] | ((prev: AttachedFile[]) => AttachedFile[])) => void;
} {
  const files = useSyncExternalStore(
    subscribe,
    () => getSessionAttachments(sessionKey),
    () => EMPTY_ATTACHMENTS,
  );
  const setFiles = useCallback(
    (value: AttachedFile[] | ((prev: AttachedFile[]) => AttachedFile[])) =>
      setSessionAttachments(sessionKey, value),
    [sessionKey],
  );
  return { files, setFiles };
}

// ── 一次性搬迁（旧版存在 localStorage，启动时搬进后端）────────────────────

const LEGACY_HISTORY_PREFIX = "jishu-hub:input-history:";
const LEGACY_DRAFT_PREFIX = "jishu-hub:draft:";
/** 本进程已搬过（含无可搬项）就不再枚举，防启动流程重复调用。 */
let migrationDone = false;

/** 搬迁一个键：搬成功（或确认后端已有权威数据）才删本地键；任何一步失败
 *  键留在本地，下次启动再试。逐键独立，一个键失败不影响其余。 */
export async function migrateComposerState(): Promise<void> {
  if (migrationDone) return;
  migrationDone = true;
  const historyKeys: string[] = [];
  const draftKeys: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key === null) continue;
      if (key.startsWith(LEGACY_HISTORY_PREFIX)) historyKeys.push(key);
      else if (key.startsWith(LEGACY_DRAFT_PREFIX)) draftKeys.push(key);
    }
  } catch (e) {
    devLog("ipc", "[input-history] 枚举 localStorage 失败，跳过一次性搬迁", { error: String(e) });
    return;
  }

  for (const storageKey of historyKeys) {
    const projectKey = storageKey.slice(LEGACY_HISTORY_PREFIX.length);
    if (!projectKey) continue;
    // 后端该项目已有历史 → 它是权威，本地旧键照删（不覆盖）
    let backend: string[];
    try {
      backend = sanitizeHistory(await invokeCommand<string[]>("composer_history_get", { projectKey }));
    } catch (e) {
      devLog("ipc", "[input-history] 搬迁读历史失败，键留下次再试", { key: storageKey, error: String(e) });
      continue;
    }
    if (backend.length === 0) {
      const legacy = sanitizeHistory(readLegacyValue(storageKey));
      // 旧列表最新在前；后端 push 是「插到最前」，所以要最旧的先搬，
      // 搬完顺序才和原来一致
      let failed = false;
      for (const item of [...legacy].reverse()) {
        try {
          await invokeCommand<void>("composer_history_push", { projectKey, text: item });
        } catch (e) {
          failed = true;
          devLog("ipc", "[input-history] 搬迁写历史失败，键留下次再试", { key: storageKey, error: String(e) });
          break;
        }
      }
      if (failed) continue;
    }
    removeLegacyKey(storageKey);
  }

  for (const storageKey of draftKeys) {
    const draftKey = storageKey.slice(LEGACY_DRAFT_PREFIX.length);
    if (!draftKey) continue;
    let legacyText: string;
    try {
      legacyText = localStorage.getItem(storageKey) ?? "";
    } catch (e) {
      devLog("ipc", "[input-history] 搬迁读草稿失败，键留下次再试", { key: storageKey, error: String(e) });
      continue;
    }
    // 后端已有草稿 → 它是权威，本地旧键照删（不覆盖）；空串无可搬，直接删
    let backend: string | null;
    try {
      backend = await invokeCommand<string | null>("composer_draft_get", { draftKey });
    } catch (e) {
      devLog("ipc", "[input-history] 搬迁读草稿失败，键留下次再试", { key: storageKey, error: String(e) });
      continue;
    }
    if (typeof backend === "string" && backend.length > 0) {
      removeLegacyKey(storageKey);
      continue;
    }
    if (legacyText.length > DRAFT_TEXT_CHAR_LIMIT) {
      // 后端对超长草稿不落盘：写它等于丢它——键留在本地（下次启动同样跳过）
      devLog("ipc", "[input-history] 旧草稿超长不搬迁，键保留", { key: storageKey });
      continue;
    }
    try {
      await invokeCommand<void>("composer_draft_set", { draftKey, text: legacyText });
    } catch (e) {
      devLog("ipc", "[input-history] 搬迁写草稿失败，键留下次再试", { key: storageKey, error: String(e) });
      continue;
    }
    removeLegacyKey(storageKey);
  }
}

function readLegacyValue(storageKey: string): unknown {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return parsed;
  } catch {
    return [];
  }
}

function removeLegacyKey(storageKey: string): void {
  try {
    localStorage.removeItem(storageKey);
  } catch (e) {
    devLog("ipc", "[input-history] 删旧键失败", { key: storageKey, error: String(e) });
  }
}

/** 测试用：清空内存缓存、防抖计时器与写队列，并重置搬迁标记。 */
export function resetComposerStateForTest(): void {
  historyCache.clear();
  draftCache.clear();
  attachmentCache.clear();
  for (const timer of draftTimers.values()) clearTimeout(timer);
  draftTimers.clear();
  writeQueues.clear();
  draftRevision.clear();
  dirtyDrafts.clear();
  writeGeneration += 1; // 在飞的旧写链作废（clear 取消不了已排程的 Promise）
  migrationDone = false;
  emit();
}
