/**
 * 记忆与指令体系——未保存草稿的内存暂存。
 *
 * 只放内存（模块级），不落浏览器本地存储（DEVELOP_READ §13 / §14.2：业务状态不放
 * 浏览器存储）；应用关闭即清空——草稿只用来保证「切换条目 / 切走页面再回来不丢」。
 *
 * 三种草稿，各按自己的键存：
 * - 记忆条目：「层 + 文件名」（NEW_ENTRY_KEY 是「新建」那条）；
 * - 钉住内容：「会话号 + 条目 id」（NEW_PIN_KEY 是钉住页面「手动添加」那条）；
 * - 个性化指令：全局只有一份。
 *
 * 条目类草稿带一个「是否有未保存修改」的标记——列表上的圆点直接读它，不需要
 * 再取正文来比对。草稿有增删改时版本号 +1 并通知订阅者，列表据此刷新。
 */
import { useSyncExternalStore } from "react";
import { joinTags } from "./format";
import type { LayerArgs } from "./types";

/** 「新建记忆」的选中键（尚未落文件的那一条）。 */
export const NEW_ENTRY_KEY = "__new__";
/** 钉住页面「手动添加」的选中键（尚未保存的那一条）。 */
export const NEW_PIN_KEY = "__new__";

export interface MemoryDraft {
  file: string;
  summary: string;
  tags: string;
  content: string;
}

export interface PinDraft {
  summary: string;
  content: string;
}

interface DraftRecord<T> {
  draft: T;
  dirty: boolean;
}

const memoryDrafts = new Map<string, DraftRecord<MemoryDraft>>();
const pinDrafts = new Map<string, DraftRecord<PinDraft>>();
let instructionDraft: string | null = null;
let version = 0;
const listeners = new Set<() => void>();

function touch(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getVersion(): number {
  return version;
}

/** 草稿有增删改时触发重渲染（列表上的未保存标记用）。 */
export function useDraftVersion(): number {
  return useSyncExternalStore(subscribe, getVersion, getVersion);
}

/** 这一条是否留着未保存的修改（没有草稿 = 没有）。记忆条目与钉住内容通用。 */
export function isDraftDirty(key: string): boolean {
  return memoryDrafts.get(key)?.dirty === true || pinDrafts.get(key)?.dirty === true;
}

// ── 记忆条目草稿 ──

/** 一层的标识：全局层只有 scope，项目层带项目路径。 */
export function layerKey(layer: LayerArgs): string {
  return layer.scope === "project" ? `project:${layer.projectPath ?? ""}` : "global";
}

export function memoryDraftKey(layer: LayerArgs, file: string): string {
  return `memory:${layerKey(layer)}:${file}`;
}

export function getMemoryDraft(key: string): MemoryDraft | null {
  return memoryDrafts.get(key)?.draft ?? null;
}

export function setMemoryDraft(key: string, draft: MemoryDraft, dirty: boolean): void {
  memoryDrafts.set(key, { draft, dirty });
  touch();
}

export function clearMemoryDraft(key: string): void {
  if (memoryDrafts.delete(key)) touch();
}

/** 清掉某一层的全部草稿（导入覆盖后旧草稿已无意义）。 */
export function clearLayerDrafts(layer: LayerArgs): void {
  clearWithPrefix(`memory:${layerKey(layer)}:`, memoryDrafts);
}

/** 一条记忆的「磁盘现状」——草稿与它逐字段相同就是没有未保存的修改。 */
export function entryBaseline(entry: { file: string; summary: string; tags: string[] }, content: string): MemoryDraft {
  return { file: entry.file, summary: entry.summary, tags: joinTags(entry.tags), content };
}

function sameText(a: string, b: string): boolean {
  return a.replace(/\r\n/g, "\n") === b.replace(/\r\n/g, "\n");
}

/** 草稿与现状是否有差别（换行符 CRLF / LF 的差异不算）。 */
export function draftsEqual(a: MemoryDraft, b: MemoryDraft): boolean {
  return sameText(a.file, b.file) && sameText(a.summary, b.summary) && sameText(a.tags, b.tags) && sameText(a.content, b.content);
}

// ── 钉住内容草稿 ──

export function pinDraftKey(sessionId: string, id: string): string {
  return `pin:${sessionId}:${id}`;
}

export function getPinDraft(key: string): PinDraft | null {
  return pinDrafts.get(key)?.draft ?? null;
}

export function setPinDraft(key: string, draft: PinDraft, dirty: boolean): void {
  pinDrafts.set(key, { draft, dirty });
  touch();
}

export function clearPinDraft(key: string): void {
  if (pinDrafts.delete(key)) touch();
}

/** 清掉一个会话的全部钉住草稿。 */
export function clearSessionPinDrafts(sessionId: string): void {
  clearWithPrefix(`pin:${sessionId}:`, pinDrafts);
}

// ── 个性化指令草稿 ──

export function getInstructionDraft(): string | null {
  return instructionDraft;
}

export function setInstructionDraft(content: string): void {
  instructionDraft = content;
}

export function clearInstructionDraft(): void {
  instructionDraft = null;
}

// ── 项目指令文件的草稿（按「智能体 + 项目 + 文件标签」存，内容就是一段文本） ──

const textDrafts = new Map<string, string>();

export function textDraftKey(agentId: string, projectPath: string, label: string): string {
  return `text:${agentId}:${projectPath}:${label}`;
}

export function getTextDraft(key: string): string | null {
  return textDrafts.get(key) ?? null;
}

export function setTextDraft(key: string, content: string | null): void {
  if (content === null) {
    if (textDrafts.delete(key)) touch();
    return;
  }
  textDrafts.set(key, content);
  touch();
}

/** 清空所有草稿（测试之间）。 */
export function clearAllDrafts(): void {
  memoryDrafts.clear();
  pinDrafts.clear();
  textDrafts.clear();
  instructionDraft = null;
  touch();
}

function clearWithPrefix<T>(prefix: string, map: Map<string, DraftRecord<T>>): void {
  let changed = false;
  for (const key of [...map.keys()]) {
    if (key.startsWith(prefix)) {
      map.delete(key);
      changed = true;
    }
  }
  if (changed) touch();
}
