/**
 * 对比度提醒（v0.10.1 需求1 D-3；设计 §3.7.5「对用户只提示不阻塞」）。
 *
 * 同一份检查结果的两个用法都在这：主题向导里列出不达标的对、每对给一个「用建议值」；外观页的卡片拿它拼悬停说明。
 * 只提示：有没有不达标都不拦着保存、不拦着装载。
 *
 * 结论有三种，照实说：全过 / 有不达标的对 / 有判不了的对。「判不了」既不算通过、也不报假警——
 * 以前这里只看「不达标有几对」，认不出的颜色让门禁判不了时，向导反而写着「每一对文字和底色都够看」
 * （v0.10.1 评审 P1）。判不了的时候明说是哪个值用不了、连累了哪几对。
 */
import { useTranslation } from "react-i18next";
import { TriangleAlert } from "lucide-react";
import { CONTRAST_CHECK_LABEL_KEYS, THEME_TOKEN_LABEL_KEYS } from "./contract";
import type { ContrastReport, ContrastResult, ContrastUnknown } from "./contrast";

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** 一条不达标记录的人话：「次要文字 / 底色：3.21:1（要求 4.5:1）」。调用方已经有 t。 */
export function contrastDetailText(
  t: Translate,
  failure: ContrastResult,
): string {
  return t("theme.contrastDetail", {
    name: t(CONTRAST_CHECK_LABEL_KEYS[failure.check.id]),
    ratio: failure.ratio === null ? "?" : failure.ratio.toFixed(2),
    min: failure.check.min,
  });
}

/** 外观页卡片角落那个点的悬停说明：先一句总数，再逐条列是哪一对、差多少。 */
export function contrastSummaryText(
  t: Translate,
  failures: ContrastResult[],
): string {
  if (failures.length === 0) return "";
  return [t("theme.contrastWarning", { count: failures.length }), ...failures.map((f) => contrastDetailText(t, f))].join("\n");
}

/** 判不了的一组：同一个值用不了，连累了右边这几对。 */
export interface UnknownCause extends ContrastUnknown {
  results: ContrastResult[];
}

/** 判不了的那几对按原因归并：同一个值用不了只算一条原因，它连累的对都挂在下面。先出现的先排。 */
export function unknownCauses(unknowns: readonly ContrastResult[]): UnknownCause[] {
  const causes: UnknownCause[] = [];
  for (const result of unknowns) {
    const unknown = result.unknown;
    if (!unknown) continue;
    const found = causes.find((c) => c.token === unknown.token && c.value === unknown.value && c.reason === unknown.reason);
    if (found) found.results.push(result);
    else causes.push({ ...unknown, results: [result] });
  }
  return causes;
}

/** 一个变量的人话名字：契约里的变量用它在这一页上的名字；别的原样写变量名。 */
function tokenName(t: Translate, token: string): string {
  const key = (THEME_TOKEN_LABEL_KEYS as Record<string, string>)[token];
  return key ? t(key) : token;
}

/** 一条「判不了」原因的人话。 */
export function unknownCauseText(t: Translate, cause: UnknownCause): string {
  const pairs = cause.results.map((r) => t(CONTRAST_CHECK_LABEL_KEYS[r.check.id])).join(t("common.listSeparator"));
  return t(cause.reason === "transparent" ? "theme.wiz.contrastUnknownTransparent" : "theme.wiz.contrastUnknownValue", {
    token: tokenName(t, cause.token),
    value: cause.value ?? "",
    pairs,
  });
}

/** 向导里的那块：不达标的对逐条列出来，每条带「用建议值」；判不了的单列一块；两样都没有时一行说明。 */
export function ContrastNotice({
  report,
  onApplySuggestion,
}: {
  report: ContrastReport | null;
  onApplySuggestion?: (token: string, value: string) => void;
}) {
  const { t } = useTranslation();
  if (!report) return null;
  const causes = unknownCauses(report.unknowns);
  if (report.failures.length === 0 && causes.length === 0) {
    return (
      <p data-contrast-all-good="" className="text-xs text-muted-foreground">
        {t("theme.wiz.contrastAllGood")}
      </p>
    );
  }
  return (
    <>
      {report.failures.length > 0 && (
        <ul data-contrast-failures="" className="space-y-1">
          {report.failures.map((failure) => (
            <li key={failure.check.id} data-contrast-failure={failure.check.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-(--state-err-ink)">
              <TriangleAlert className="h-3.5 w-3.5 shrink-0" />
              <span>{contrastDetailText(t, failure)}</span>
              {failure.suggestion && onApplySuggestion && (
                <button
                  type="button"
                  onClick={() => onApplySuggestion(failure.suggestion!.token, failure.suggestion!.value)}
                  className="rounded-md border border-l2 px-1.5 py-0.5 text-2xs text-foreground transition-fast hover:bg-hover"
                >
                  {t("theme.wiz.useSuggestion", { value: failure.suggestion.value })}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {causes.length > 0 && (
        <div data-contrast-unknowns="" className="space-y-1">
          <p className="flex items-start gap-1.5 text-xs text-[var(--state-warn-ink)]">
            <TriangleAlert className="mt-px h-3.5 w-3.5 shrink-0" />
            <span>{t("theme.wiz.contrastUnknownSummary", { count: report.unknowns.length })}</span>
          </p>
          <ul className="space-y-1">
            {causes.map((cause) => (
              <li key={`${cause.reason}:${cause.token}:${cause.value ?? ""}`} data-contrast-unknown={cause.token} className="break-all text-xs text-muted-foreground">
                {unknownCauseText(t, cause)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
