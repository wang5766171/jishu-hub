// 装备的「口径小字」与数字规则。
//
// 星形符号不再画（推荐条胶囊 / 浮卡、会话推荐卡、市场推荐组合弹层都不画）：
// 这里只出一件东西的口径小字——官方 / 实测 / 下载 N / 周下载 N / GitHub 星数 N。
// 技能市场的件显示下载量（货架行的 downloads）；取不到就只写市场名，不拿评分或
// 收藏数顶替。悬停提示里留原始数字与字段名，排查时看得到。
//
// 数字规则（所有口径共用）：小于一万显示整数；一万及以上中文用「万」、英文用
// K / M（写法跟着市场页原有的那一把键），最多两位小数、去尾随 0；非纯数字的原样
// 显示（那份格式不是这里定的）。
// v0.10.3 集中测试 P-R3-1 后钉死：一位小数会把 69883 写成「7万」——数量级虽对，
// 尾数掉得让人对不上原数；两位小数（49.02万 = 490245）数量级与尾数都在，
// 排序断言也能从显示值反解回原数量级。

import type { TFunction } from "i18next";

/** 一件装备的口径小字所需的字段（货架行 / 目录条目都满足）。 */
export interface BasisLike {
  ref: string;
  stars_basis?: string;
  stars_note?: string;
  /** 技能市场的总下载量（没取到、旧行是 null）。 */
  downloads?: number | null;
  /** downloads 的取值时间（毫秒时间戳）。 */
  downloads_at?: number | null;
}

/** 最多留两位小数、去掉尾随的 0（1 → "1"；8.5 → "8.5"；257.0628 → "257.06"）。 */
function scaleDecimals(value: number): string {
  const text = value.toFixed(2);
  if (text.endsWith(".00")) return text.slice(0, -3);
  if (text.endsWith("0")) return text.slice(0, -1);
  return text;
}

/**
 * 数字规则（所有口径共用；整数和小数的字符串都认）：小于一万原样整数（千位以下
 * 不缩写）；一万及以上中文用「万」、英文用 K（不满一百万）/ M（一百万以上）——
 * 单位写在两份词典的 countAbbr / countAbbrMillion 里，百万这条阈值只挑键，中文
 * 两把键都是「万」；缩写最多保留两位小数、去掉尾随的 0。非纯数字（带单位 /
 * 千分位 / 文字）与超出双精度逐位表示范围的原样显示；取不到（null / undefined /
 * 非有限数）返回 null。
 */
export function formatScaleNumber(raw: string | number | null | undefined, t: TFunction): string | null {
  if (raw === null || raw === undefined) return null;
  const text = typeof raw === "number" ? (Number.isFinite(raw) ? String(raw) : null) : raw.trim() || null;
  if (text === null) return null;
  if (!/^\d+(?:\.\d+)?$/.test(text)) return text;
  // 整数部分超出双精度能逐位表示的范围：缩放会把它变成另一个数，原样显示。
  const intDigits = text.includes(".") ? text.indexOf(".") : text.length;
  if (intDigits > 15) return text;
  const value = Number(text);
  if (value < 10000) return scaleDecimals(value);
  const args = { wan: scaleDecimals(value / 10000), k: scaleDecimals(value / 1000), m: scaleDecimals(value / 1000000) };
  return value >= 1000000 ? t("market.countAbbrMillion", args) : t("market.countAbbr", args);
}

/** 悬停提示里的本地日期（2026-12-13 这种写法，与界面语言无关）。 */
function localDate(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 口径小字：官方件 = 官方；实测过的 = 实测；技能市场的件显示下载量（取不到只写市场名）；
 *  扩展件按货架行记的依据。技能市场的件看的是 ref，不看星级依据码——市场详情入的行没有评分
 *  （详情接口不给，也不拿收藏数顶），依据码是 signals，下载量照样要显示。 */
export function equipBasisText(entry: BasisLike, t: TFunction): string | null {
  if (entry.ref.startsWith("curated:")) return t("equip.basisOfficial", "官方");
  if (entry.stars_basis === "tested") return t("equip.basisTested", "实测");
  if (entry.ref.startsWith("skillhub:")) {
    const n = formatScaleNumber(entry.downloads, t);
    return n ? t("equip.basisDownloads", "下载 {{n}}", { n }) : t("equip.basisSkillhubPlain", "技能市场");
  }
  const scaleOfNote = () => (entry.stars_note ? formatScaleNumber(entry.stars_note, t) : null);
  switch (entry.stars_basis) {
    case "github-stars": {
      const n = scaleOfNote();
      return n ? t("equip.basisGithub", "GitHub 星数 {{n}}", { n }) : t("equip.basisGithubPlain", "GitHub 星数");
    }
    case "weekly-downloads": {
      const n = scaleOfNote();
      return n ? t("equip.basisWeekly", "周下载 {{n}}", { n }) : t("equip.basisWeeklyPlain", "周下载量");
    }
    default:
      return null;
  }
}

/** 悬停提示：留原始数字与字段名（下载量带取值日期）。 */
export function equipBasisTitle(entry: BasisLike, t: TFunction): string | null {
  if (entry.ref.startsWith("skillhub:") && typeof entry.downloads === "number" && Number.isFinite(entry.downloads)) {
    const raw = String(entry.downloads);
    const date = typeof entry.downloads_at === "number" ? localDate(entry.downloads_at) : "";
    return date
      ? t("equip.downloadsTitle", "downloads {{raw}} · {{date}} 取值", { raw, date })
      : t("equip.downloadsTitleNoDate", "downloads {{raw}}", { raw });
  }
  // 周下载 / GitHub 星数的原始数在 stars_note 里。技能市场的旧行只有 score——
  // 那不是下载量，不放进提示里（界面不显示它的值，悬停也不露）。
  if (
    (entry.stars_basis === "weekly-downloads" || entry.stars_basis === "github-stars") &&
    entry.stars_note &&
    /^\d+(?:\.\d+)?$/.test(entry.stars_note.trim())
  ) {
    return `${entry.stars_basis} ${entry.stars_note.trim()}`;
  }
  return null;
}

/** 口径小字组件（不画星）：四处推荐面共用——建议条胶囊 / 浮卡、会话推荐卡、市场推荐组合弹层。 */
export function EquipBasisNote({ entry, t }: { entry: BasisLike; t: TFunction }) {
  const text = equipBasisText(entry, t);
  if (!text) return null;
  return (
    <span
      className="font-sans text-2xs font-normal text-muted-foreground"
      title={equipBasisTitle(entry, t) ?? undefined}
      data-stars-basis={entry.stars_basis ?? undefined}
    >
      {text}
    </span>
  );
}
