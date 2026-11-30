/**
 * 「记忆被写入了」的识别与登记（v0.10.0 公司实测反馈轮第 3 条，用户：「记忆被写入自动打开组件」）。
 *
 * 两件事：
 * - `findMemoryWrites`：从消息流里认出「写记忆成功」的工具调用——写文件落在 `.jishu-hub/memory/`
 *   下（正反斜杠都算），或命令行 `jishu-cli memo add|append`；**工具结果成功才算**（发出写入不等于写成功）。
 *   只认消息流，零后端改动，也不跨进程——命令行（另一个进程）写入的通知是另一件事（标记文件 + 轮询，未做）。
 * - 最近写入的登记：哪个会话、写了哪些（文件名能认出就记）；会话头的「对话记忆」悬浮窗据此标「刚写入」。
 *   模块级订阅（与 pin-events 同一种写法）：识别在会话页的钩子里，面板在插件里，没有共同的 React 祖先。
 */
import { useSyncExternalStore } from "react";
import { isNonProducingTool } from "@/features/session-kernel/capabilities/sources/artifact-index";
import type { ContentBlock, Message } from "@/types";

/** 一次成功的记忆写入。 */
export interface MemoryWrite {
  /** 去重键：工具结果块的 id。 */
  key: string;
  /** 写的是哪个文件（只认得出文件名；认不出 → null）。 */
  file: string | null;
  at: number;
}

/** 路径落在某个 `.jishu-hub/memory/` 目录下（归一成正斜杠再判）。 */
const MEMORY_FILE = /(?:^|\/)\.jishu-hub\/memory\/[^/]+$/i;
/** 命令行写记忆：`jishu-cli memo add …` / `memo append …`（`jishu-cli.exe` 也算）。 */
const MEMO_COMMAND = /\bjishu-cli(?:\.exe)?\s+memo\s+(?:add|append)\b/i;

function pickPath(input: Record<string, unknown> | undefined): string | null {
  if (!input) return null;
  for (const key of ["path", "file_path", "filePath", "file"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

/**
 * 一次工具调用写的是哪个记忆文件：写文件类落在记忆目录下 → 文件名；命令行 `memo add|append`
 * → 能从参数里认出 `--file x` / `-f x` 就记文件名，认不出记 null；都不是 → null（不算写记忆）。
 */
export function memoryWriteOfCall(name: string | undefined, input: unknown): { file: string | null } | null {
  if (!name) return null;
  // 读 / 搜索 / 预览类只读不产出（与产物中心同一份判定）。
  if (isNonProducingTool(name)) return null;
  const args = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const path = pickPath(args);
  if (path) {
    const normalized = path.replace(/\\/g, "/");
    if (MEMORY_FILE.test(normalized)) return { file: normalized.split("/").pop() ?? null };
  }
  const command = typeof args.command === "string" ? args.command : "";
  if (MEMO_COMMAND.test(command)) {
    // 文件名：`--file x` / `-f x`；没写选项就取 add|append 后面的第一个词（不是选项的那种写法）。
    const match = command.match(/(?:--file|-f)\s+["']?([^\s"']+)/);
    if (match) return { file: match[1] };
    const positional = command.match(/\bmemo\s+(?:add|append)\s+([^\s\"']+)/);
    return { file: positional && !positional[1].startsWith("-") ? positional[1] : null };
  }
  return null;
}

/**
 * 在消息里找「写记忆成功」的工具调用。只看 `from` 之后的消息（调用方记着上次扫到哪，
 * 重读旧消息不会把老写入再报一遍）。同一个工具调用以它的结果块为准：结果出错不算。
 */
export function findMemoryWrites(messages: Message[], from: number): { writes: MemoryWrite[]; scannedTo: number } {
  const pending = new Map<string, string | null>();
  const writes: MemoryWrite[] = [];
  const blocksOf = (message: Message): ContentBlock[] =>
    (message.content as ContentBlock[] | undefined) ?? [];
  for (let index = Math.max(0, from); index < messages.length; index += 1) {
    for (const block of blocksOf(messages[index])) {
      if (block.type === "tool_use") {
        const hit = memoryWriteOfCall(block.name, block.input);
        if (hit) pending.set(block.id, hit.file);
      } else if (block.type === "tool_result") {
        if (!pending.has(block.tool_use_id)) continue;
        const file = pending.get(block.tool_use_id) ?? null;
        pending.delete(block.tool_use_id);
        if (block.is_error) continue;
        writes.push({ key: block.tool_use_id, file, at: messages[index].timestamp ?? Date.now() });
      }
    }
  }
  return { writes, scannedTo: messages.length };
}

// ── 最近写入的登记（模块级）──────────────────────────────────────────

/** 某个会话最近写入的登记（没有 → sessionId 为 null）。 */
export interface RecentWrites {
  sessionId: string | null;
  writes: MemoryWrite[];
  addedPinId: string | null;
}

let recent: RecentWrites = {
  sessionId: null,
  writes: [],
  addedPinId: null,
};
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

/** 登记某个会话新写入的记忆（同一会话累积；换会话从头算）。 */
export function recordMemoryWrites(sessionId: string, writes: MemoryWrite[]): void {
  if (writes.length === 0) return;
  const base = recent.sessionId === sessionId ? recent.writes : [];
  recent = { ...recent, sessionId, writes: [...base, ...writes] };
  emit();
}

/** 登记某个会话刚钉入的一条（悬浮窗里标「刚钉入」）。 */
export function recordPinAdded(sessionId: string, pinId: string | null): void {
  recent = { sessionId, writes: recent.sessionId === sessionId ? recent.writes : [], addedPinId: pinId };
  emit();
}

/** 换会话：上一个会话的「刚写入」不跟过来。 */
export function clearMemoryWrites(sessionId: string | null): void {
  if (recent.sessionId === sessionId) return;
  recent = { sessionId, writes: [], addedPinId: null };
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 某个会话最近写入的记忆与刚钉入的那条；不是这个会话的 → 空。 */
export function useRecentMemoryWrites(sessionId: string | null): RecentWrites {
  const current = useSyncExternalStore(subscribe, getRecent, getRecent);
  if (current.sessionId !== sessionId) return NO_WRITES;
  return current;
}

function getRecent(): RecentWrites {
  return recent;
}

const NO_WRITES: RecentWrites = { sessionId: null, writes: [], addedPinId: null };
