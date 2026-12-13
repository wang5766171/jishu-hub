// v0.10.1 需求5 H3：星级的依据——星级旁标明这几颗星是哪来的。
//
// 官方件 = 官方；第三方件按货架行上记的依据：技能市场评分 / GitHub 星数 /
// 周下载量 / 实测。没有依据的（旧数据只有默认三星）不标——不编一个依据出来。
// 三处显示星级的地方（会话推荐卡、输入框建议条、市场推荐组合弹层）都用它。

import type { TFunction } from "i18next";

export interface StarsLike {
  ref: string;
  stars: number;
  stars_basis?: string;
  stars_note?: string;
}

/**
 * 依据里的数字最多留一位小数。货架行上记的是原样字符串：技能市场的评分是接口给的双精度浮点
 * （「75492.66044697959」），照原样显示没人读得懂。只动纯数字——整数、本来就只有一位小数的不变；
 * 带了单位 / 千分位 / 文字的（「14.9万」「12,345」）不是这份代码定的格式，原样显示。
 */
export function formatBasisNumber(raw: string): string {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(raw.trim());
  if (!match) return raw;
  const [, int, decimals = ""] = match;
  if (decimals.length <= 1) return decimals === "0" ? int : raw.trim();
  // 整数部分超出双精度能逐位表示的范围时只截不舍（这时四舍五入也舍不准）。
  if (int.length > 15) return `${int}.${decimals[0]}`;
  return String(Number(Number(raw).toFixed(1)));
}

export function starsBasisText(entry: StarsLike, t: TFunction): string | null {
  if (entry.ref.startsWith("curated:")) return t("equip.basisOfficial", "官方");
  const n = entry.stars_note ? formatBasisNumber(entry.stars_note) : "";
  switch (entry.stars_basis) {
    case "tested":
      return t("equip.basisTested", "实测");
    case "skillhub-score":
      return n ? t("equip.basisSkillhub", "技能市场评分 {{n}}", { n }) : t("equip.basisSkillhubPlain", "技能市场评分");
    case "github-stars":
      return n ? t("equip.basisGithub", "GitHub ★{{n}}", { n }) : t("equip.basisGithubPlain", "GitHub 星数");
    case "weekly-downloads":
      return n ? t("equip.basisWeekly", "周下载 {{n}}", { n }) : t("equip.basisWeeklyPlain", "周下载量");
    default:
      return null;
  }
}

/** 画出来的星星（实心几颗、空心几颗）+ 依据小字；悬停提示里也带上依据。 */
export function StarsWithBasis({
  entry,
  t,
  sizeClass = "text-2xs",
}: {
  entry: StarsLike;
  t: TFunction;
  /** 星星那一行的字号类；依据小字恒为 text-2xs。 */
  sizeClass?: string;
}) {
  const filled = Math.max(1, Math.min(5, entry.stars));
  const basis = starsBasisText(entry, t);
  return (
    <span
      className={`inline-flex items-center gap-1 font-mono ${sizeClass} text-(--state-warn-ink)`}
      title={basis ? `${entry.stars}/5 · ${basis}` : `${entry.stars}/5`}
      data-stars-basis={entry.stars_basis ?? undefined}
    >
      <span aria-label={`${entry.stars}/5`}>
        {"★".repeat(filled)}
        <span className="text-muted-foreground/30">{"★".repeat(5 - filled)}</span>
      </span>
      {basis && <span className="font-sans text-2xs font-normal text-muted-foreground">{basis}</span>}
    </span>
  );
}
