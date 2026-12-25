/**
 * 记忆与指令体系——展示用纯函数（无 React、无 IO）。
 *
 * 相对时间在这里自己实现一份而不是引用 pages/chat-page-utils：features/ 不反向
 * 引用页面层（与「哪些用户消息看得见」同一条分层约定）。时间文案复用既有的
 * time.* 词条，两种语言都已登记。
 */
/** 翻译函数的最小形状（与 react-i18next 的 t 兼容）。 */
export type Translate = (key: string, options?: Record<string, unknown>) => string;

const MINUTE = 60_000;

function toDate(value: number | string | null | undefined): Date | null {
  if (value === null || value === undefined || value === "") return null;
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** 一周内给相对时间（刚刚 / N 分钟前 / …），更早给「月-日 时:分」。 */
export function formatRelativeTime(value: number | string | null | undefined, t: Translate): string {
  const date = toDate(value);
  if (!date) return "";
  const diffMin = Math.floor((Date.now() - date.getTime()) / MINUTE);
  if (diffMin < 1) return t("time.justNow");
  if (diffMin < 60) return t("time.minutesAgo", { count: String(diffMin) });
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return t("time.hoursAgo", { count: String(diffHour) });
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return t("time.daysAgo", { count: String(diffDay) });
  return formatDateTime(date.getTime());
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** 「YYYY-MM-DD HH:mm」；无效值返回空串。 */
export function formatDateTime(value: number | string | null | undefined): string {
  const date = toDate(value);
  if (!date) return "";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 「YYYY-MM-DD」；无效值返回空串。 */
export function formatDate(value: number | string | null | undefined): string {
  const date = toDate(value);
  if (!date) return "";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 「时:分」；无效值返回空串。 */
export function formatClock(value: number | string | null | undefined): string {
  const date = toDate(value);
  if (!date) return "";
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 清单里的紧凑时间：当天只给「时:分」，同年给「月-日 时:分」，跨年给完整日期。
 * 时间戳是 0 或无效值时返回空串。
 */
export function formatShortDateTime(value: number | string | null | undefined): string {
  const date = toDate(value);
  if (!date) return "";
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return formatClock(date.getTime());
  const monthDay = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  if (date.getFullYear() === now.getFullYear()) return `${monthDay} ${formatClock(date.getTime())}`;
  return `${formatDate(date.getTime())} ${formatClock(date.getTime())}`;
}

/** 字节数 → 人读得懂的体积（保留一位小数，1 KB 起步）。 */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/** 标签输入框里的分隔符：半角 / 全角逗号、中文顿号、间隔号、分号与换行。 */
const TAG_SEPARATOR = /[,，、·;；\n]+/;

/** 标签输入文本 → 标签数组（去首尾空白、去空、去重，保持输入顺序）。 */
export function parseTags(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(TAG_SEPARATOR)) {
    const tag = raw.trim();
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

/** 标签数组 → 输入框文本（间隔号分隔，与清单条目里的写法一致）。 */
export function joinTags(tags: readonly string[]): string {
  return tags.join(" · ");
}

/** 分级 → 词条 key。只有 formal 是现行取值，其余两级留给后续的自动沉淀。 */
export function tierLabelKey(tier: string | null | undefined): string {
  switch (tier) {
    case "formal":
      return "memory.tierFormal";
    case "candidate":
      return "memory.tierCandidate";
    case "alternate":
      return "memory.tierAlternate";
    default:
      return "memory.tierFormal";
  }
}

/** 注入时机 → 词条 key（未知的时机走兜底词条）。 */
export function timingLabelKey(timing: string | null | undefined): string {
  switch (timing) {
    case "first":
      return "memory.timingFirst";
    case "threshold":
      return "memory.timingThreshold";
    case "post_compaction":
      return "memory.timingPostCompaction";
    case "incremental":
      return "memory.timingIncremental";
    default:
      return "memory.timingUnknown";
  }
}

/** 钉住内容的来源 → 词条 key（未知取值按手动添加显示）。 */
export function originLabelKey(origin: string | null | undefined): string {
  switch (origin) {
    case "selection":
      return "memory.originSelection";
    case "message":
      return "memory.originMessage";
    default:
      return "memory.originManual";
  }
}

/** 条目是否失效（清单里有这一行、文件已经不在）。 */
export function isStaleEntry(entry: { missing_file: boolean }): boolean {
  return entry.missing_file === true;
}
