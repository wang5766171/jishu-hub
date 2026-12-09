/**
 * 对比度提醒（v0.10.1 需求1 D-3；设计 §3.7.5「对用户只提示不阻塞」）。
 *
 * 同一份检查结果的两个用法都在这：主题向导里列出不达标的对、每对给一个「用建议值」；外观页的卡片拿它拼悬停说明。
 * 只提示：有没有不达标都不拦着保存、不拦着装载。
 */
import { useTranslation } from "react-i18next";
import { TriangleAlert } from "lucide-react";
import { CONTRAST_CHECK_LABEL_KEYS } from "./contract";
import type { ContrastReport, ContrastResult } from "./contrast";

/** 一条不达标记录的人话：「次要文字 / 底色：3.21:1（要求 4.5:1）」。调用方已经有 t。 */
export function contrastDetailText(
  t: (key: string, options?: Record<string, unknown>) => string,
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
  t: (key: string, options?: Record<string, unknown>) => string,
  failures: ContrastResult[],
): string {
  if (failures.length === 0) return "";
  return [t("theme.contrastWarning", { count: failures.length }), ...failures.map((f) => contrastDetailText(t, f))].join("\n");
}

/** 向导里的那块：不达标的对逐条列出来，每条带「用建议值」；全过时一行说明。 */
export function ContrastNotice({
  report,
  onApplySuggestion,
}: {
  report: ContrastReport | null;
  onApplySuggestion?: (token: string, value: string) => void;
}) {
  const { t } = useTranslation();
  if (!report) return null;
  if (report.failures.length === 0) {
    return (
      <p data-contrast-all-good="" className="text-xs text-muted-foreground">
        {t("theme.wiz.contrastAllGood")}
      </p>
    );
  }
  return (
    <ul data-contrast-failures="" className="space-y-1">
      {report.failures.map((failure) => (
        <li key={failure.check.id} data-contrast-failure={failure.check.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-destructive">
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
  );
}
