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

export function starsBasisText(entry: StarsLike, t: TFunction): string | null {
  if (entry.ref.startsWith("curated:")) return t("equip.basisOfficial", "官方");
  const n = entry.stars_note ?? "";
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
