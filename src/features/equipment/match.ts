// v0.10.1 需求5：匹配层纯函数——自动推荐只认「项目标签 + 输入」。
//
// 产品语义（用户裁决 2026-12-05）：新对话的建议条（含「点击使用」的已装技能胶囊）
// 与会话里的推荐卡是纯自动的，出现的推荐一定和当前项目对得上；项目标签和输入
// 都对不上的一件不出，没有兜底（宁缺毋滥）。
//
// 规则与 hub 侧（Rust `agent::equip_match`）是同一套：规则表与样例是同一份文件
//（match-rules.json / match-samples.json，Rust 编译期内嵌、这里直接 import），
// 两端的单测跑同一组样例。改规则先改样例，两端一起红。
//
// 候选资格（四条都要满足）：
//   1. 有依据：至少一个项目标签、或输入里的一个词，出现在这件东西的标签 / 名称 / 说明里
//      （技能市场件的名称算上 slug）；
//   2. 没装过（已装技能胶囊那一路反过来：只算已装的）；
//   3. 有质量信号：官方件有星级且标签非空，第三方件有标题与一句话说明（标签可
//      能为空——市场没给分类）、评分不低于同批中位数；
//   4. 不在排除里（这个会话推过 / 看过的）。
// 主题类（composed-theme）不进任何推荐面。
//
// 打分：输入命中 2 分；具体的项目标签 1 分；泛标签（开发、编程……）0.5 分；
// 同分按质量信号排，再按 ref 排序保证两端同序。

import rulesJson from "./match-rules.json";
import type { CatalogEntry } from "./api";

export interface MatchRules {
  /** 泛标签：匹配时权重减半。 */
  generic_tags: string[];
  /** 常见缩写对照：同组的词算同一个词。 */
  aliases: [string, string][];
  /** 这些形态的件不进任何推荐面（主题）。 */
  theme_kinds: string[];
  /** 输入里的英文词中不算依据的停用词。 */
  input_stop_words: string[];
  /** 只看输入开头这一段。 */
  input_window_chars: number;
  /** 输入里的英文词至少这么长才拿去对名称与说明。 */
  min_input_word_chars: number;
  limits: {
    suggest_install: number;
    suggest_mounted: number;
    mounted_more: number;
    catalog: number;
  };
}

/** 规则表（单一真源，与 Rust 读的是同一份文件）。 */
export const MATCH_RULES = rulesJson as unknown as MatchRules;

/** 文本比较前统一转小写（两端同一个口径）。 */
export function fold(text: string): string {
  return text.toLowerCase();
}

function isWordChar(c: string): boolean {
  return /[a-z0-9]/.test(c);
}

/** 纯英文 / 数字词（可含连字符、下划线、点）：按整词命中；带汉字或其它字符的按子串命中。 */
function isPlainWord(term: string): boolean {
  return term.length > 0 && /^[a-z0-9._-]+$/.test(term);
}

/** 整词出现：命中处的前后一个字符都不是英文字母 / 数字（首尾算边界——汉字也不算词内字符）。 */
function wholeWord(haystack: string, word: string): boolean {
  for (let at = haystack.indexOf(word); at >= 0; at = haystack.indexOf(word, at + word.length)) {
    const before = at === 0 ? "" : haystack[at - 1];
    const after = haystack[at + word.length] ?? "";
    if (!isWordChar(before) && !isWordChar(after)) return true;
  }
  return false;
}

/** 一个词与它在缩写对照表里的同组词（都转小写）。空词只有它自己。 */
export function termVariants(term: string): string[] {
  const base = fold(term.trim());
  const out = [base];
  if (!base) return out;
  for (const [a, b] of MATCH_RULES.aliases) {
    const la = fold(a);
    const lb = fold(b);
    if (la === base && !out.includes(lb)) out.push(lb);
    else if (lb === base && !out.includes(la)) out.push(la);
  }
  return out;
}

/** 词的归一键：同组缩写算同一个词（取组里最长的那个当代表）——用来去重。 */
export function groupKey(term: string): string {
  const base = fold(term.trim());
  for (const [a, b] of MATCH_RULES.aliases) {
    const la = fold(a);
    const lb = fold(b);
    if (la === base || lb === base) return la.length >= lb.length ? la : lb;
  }
  return base;
}

/**
 * 命中规则：`haystack` 必须已经转小写。
 * - 中文词（以及任何带非 ASCII 字符的词）：子串命中——「分镜」命中「视频分镜脚本」；
 * - 英文 / 数字词：整词命中，不分大小写，连字符、下划线、点算词边界——
 *   `rust` 命中 `rust-backend`，不命中 `trust`；
 * - 常见缩写按对照表算同一个词：`ts` 命中 `typescript`。
 */
export function termHits(haystackLower: string, term: string): boolean {
  // 空词不算命中（空串是任何文本的子串）。
  if (!term.trim()) return false;
  return termVariants(term).some((variant) =>
    isPlainWord(variant) ? wholeWord(haystackLower, variant) : haystackLower.includes(variant),
  );
}

/** 泛标签（开发、编程……）：匹配时权重减半。 */
export function isGenericTag(tag: string): boolean {
  return MATCH_RULES.generic_tags.includes(tag);
}

/**
 * 技能市场件的 slug（`skillhub:<slug>` 后面那一段）：本地匹配把它算进名称——这类件的
 * 名字可能全是汉字，英文标签只在 slug 里（2026-12-13 实测：名字对口的件里 17% 是这样，
 * 不算 slug 的话检索认得、进了货架却再也匹配不上）。别的件返回空串。
 */
function slugOf(ref: string): string {
  return ref.startsWith("skillhub:") ? ref.slice("skillhub:".length) : "";
}

/** 文本里的英文 / 数字词（已转小写的文本；去重，按首次出现的顺序）。 */
export function asciiWords(textLower: string): string[] {
  const out: string[] = [];
  for (const word of textLower.match(/[a-z0-9]+/g) ?? []) {
    if (!out.includes(word)) out.push(word);
  }
  return out;
}

function inputWindow(input: string): string {
  return fold(input).slice(0, MATCH_RULES.input_window_chars);
}

/** 输入开头那一段里，拿去对名称与说明的英文词（够长、不是停用词）。 */
function inputWords(input: string): string[] {
  return asciiWords(inputWindow(input)).filter(
    (word) =>
      word.length >= MATCH_RULES.min_input_word_chars && !MATCH_RULES.input_stop_words.includes(word),
  );
}

/** 依据来自哪边：输入命中排前，其次项目标签。 */
export type MatchBasis = "input" | "project";

/** 一件可被推荐的东西（官方件、第三方件，或已装的技能）。 */
export interface RankTarget {
  ref: string;
  tags: string[];
  title: string;
  description?: string;
  stars: number;
  /** 第三方件的质量信号原始数字（技能市场评分 / 扩展的周下载或 star）。 */
  score?: number;
  /** curated 件的 kind（主题类不进推荐）。 */
  kind?: string;
}

export interface RankInput {
  /** 当前项目的标签（三类来源合并后的）。 */
  projectTags: string[];
  /** 用户正在输入 / 刚发出的内容。 */
  input: string;
  /** 已装的 ref 集：在里面的跳过（给「已装技能」排序时不传）。 */
  installedRefs?: Set<string>;
  /** 只认官方件（配置 third_party=false 时）。 */
  officialOnly?: boolean;
  /** 明确不进的（这个会话推过 / 看过的）。 */
  excludeRefs?: Set<string>;
  /** 至多几件；缺省 = 候选目录的上限。 */
  limit?: number;
}

export interface MatchHit<T extends RankTarget = CatalogEntry> {
  ref: string;
  entry: T;
  score: number;
  quality: number;
  basis: MatchBasis;
  /** 输入里对上了哪些词（归一后的；标题「因为你输入了…」用）。 */
  terms: string[];
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  return n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

function isOfficial(ref: string): boolean {
  return ref.startsWith("curated:");
}

function isTheme(target: RankTarget): boolean {
  return target.kind !== undefined && MATCH_RULES.theme_kinds.includes(target.kind);
}

/**
 * 打分排序：返回至多 `limit` 件，分数从高到低。候选是 0 就返回空——没有兜底。
 */
export function rankCandidates<T extends RankTarget>(targets: T[], input: RankInput): Array<MatchHit<T>> {
  const projectTags: string[] = [];
  for (const raw of input.projectTags) {
    const tag = fold(raw.trim());
    if (tag && !projectTags.includes(tag)) projectTags.push(tag);
  }
  const text = inputWindow(input.input);
  const words = inputWords(input.input);
  const installed = input.installedRefs ?? new Set<string>();
  const exclude = input.excludeRefs ?? new Set<string>();
  const scored: Array<MatchHit<T> & { official: boolean }> = [];
  for (const target of targets) {
    if (installed.has(target.ref) || exclude.has(target.ref)) continue;
    const official = isOfficial(target.ref);
    if (input.officialOnly && !official) continue;
    if (isTheme(target)) continue;
    if (target.stars < 3) continue;
    if (official) {
      // 官方件的资格线不动：标签为空就排除。
      if (target.tags.length === 0) continue;
    } else {
      // 第三方件的资格线：标题或说明为空就排除（标签可能是空的——市场没给分类）。
      if (!target.title.trim() || !(target.description ?? "").trim()) continue;
    }
    const haystack = fold(
      [...target.tags, target.title, target.description ?? "", slugOf(target.ref)].join("\n"),
    );
    let score = 0;
    for (const tag of projectTags) {
      if (termHits(haystack, tag)) score += isGenericTag(tag) ? 0.5 : 1;
    }
    // 输入：件自己的标签出现在输入里；输入里的英文词出现在件的标签 / 名称 /
    // 说明里。两条路找到的同一个词只算一次。
    const terms: string[] = [];
    const note = (key: string) => {
      if (!terms.includes(key)) terms.push(key);
    };
    for (const tag of target.tags) {
      if (termHits(text, tag)) note(groupKey(tag));
    }
    for (const word of words) {
      if (termHits(haystack, word)) note(groupKey(word));
    }
    score += 2 * terms.length;
    if (score <= 0) continue;
    const quality = official || typeof target.score !== "number" || !Number.isFinite(target.score)
      ? target.stars
      : target.score;
    scored.push({
      ref: target.ref,
      entry: target,
      score,
      quality,
      basis: terms.length > 0 ? "input" : "project",
      terms: [...terms],
      official,
    });
  }
  // 第三方件的质量线之二：评分不低于同批第三方里位数的才留（官方件不参与）。
  const third = scored.filter((h) => !h.official).map((h) => h.quality);
  if (third.length >= 2) {
    const line = median(third);
    for (let i = scored.length - 1; i >= 0; i--) {
      if (!scored[i].official && scored[i].quality < line) scored.splice(i, 1);
    }
  }
  scored.sort((a, b) => b.score - a.score || b.quality - a.quality || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  return scored.slice(0, input.limit ?? MATCH_RULES.limits.catalog);
}

/**
 * 合并目录：官方 curated 全量（非 required 可装件）+ 第三方标签库行。
 * curated entry 带 kind/tags/stars/description；第三方件带标签库里的一句话说明
 *（没有说明的进不了推荐）与质量信号。
 */
export function buildCatalog(
  curated: Array<{
    id: string;
    kind: string;
    title: string;
    description: string;
    required: boolean;
    tags?: string[];
    stars?: number;
    scenes?: string[];
  }>,
  tagRows: Array<{
    ref: string;
    title: string;
    tags: string[];
    stars: number;
    description?: string;
    stars_basis?: string;
    stars_note?: string;
    downloads?: number | null;
    downloads_at?: number | null;
  }>,
): CatalogEntry[] {
  const entries: CatalogEntry[] = curated
    .filter((c) => !c.required)
    .map((c) => ({
      ref: `curated:${c.id}`,
      title: c.title,
      tags: c.tags ?? [],
      stars: c.stars ?? 3,
      kind: c.kind,
      description: c.description,
      scenes: c.scenes,
    }));
  for (const row of tagRows) {
    // curated 件不入标签库（Rust 侧已保证；此处防御性跳过防双源）。
    if (row.ref.startsWith("curated:")) continue;
    // 没有一句话说明的第三方件不进目录（评审修复 C18）：与 hub 侧 local_scan
    // 同一个口径——「第三方件要有一句话说明」这条质量线不在前端拿标签拼一个
    // 说明绕过去。标题空的拿 ref 里的名字顶上（也和 hub 侧同一个做法）。
    if (!row.description?.trim()) continue;
    const score = Number(row.stars_note);
    entries.push({
      ref: row.ref,
      title: row.title || row.ref.replace(/^(skillhub:|pi:)/, ""),
      tags: row.tags,
      stars: row.stars,
      description: row.description,
      score: row.stars_note && Number.isFinite(score) ? score : undefined,
      stars_basis: row.stars_basis,
      stars_note: row.stars_note,
      downloads: row.downloads ?? null,
      downloads_at: row.downloads_at ?? null,
    });
  }
  return entries;
}

/** 通用官方件：没指定场景的非必需件（主题不算）——安装引导与市场按「通用」归类。 */
export function isGeneralCurated(entry: { required?: boolean; scenes?: string[]; kind?: string }): boolean {
  return !entry.required && (entry.scenes ?? []).length === 0 && !MATCH_RULES.theme_kinds.includes(entry.kind ?? "");
}

/** ref → 安装命令分派（执行层消费）。 */
export function installCommandFor(
  ref: string,
): { command: string; args: Record<string, unknown> } | null {
  if (ref.startsWith("curated:")) {
    return { command: "market_install", args: { pluginId: ref.slice("curated:".length) } };
  }
  if (ref.startsWith("skillhub:")) {
    return { command: "skillhub_install", args: { slug: ref.slice("skillhub:".length) } };
  }
  if (ref.startsWith("pi:")) {
    return {
      command: "pi_package_install_online",
      args: { source: ref.slice("pi:".length) },
    };
  }
  return null;
}
