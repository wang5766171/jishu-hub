/**
 * 「错误三段式」（v0.10.1 需求1 A3-1）：出了什么事 / 为什么 / 怎么办，外加默认收起的技术信息。
 *
 * 走查「同物异形」里点名的：同一个「出错」，表单是一行红字、git 分支浮层直出 git 的英文原话、
 * 只有整页报错才是三段式。现在做成一个组件，三处共用一副样子。
 *
 * - 第一句（出了什么事）稍重，后面两句是灰字，不带「原因 / 怎么办」这样的小标签，读起来像一段话；
 * - 为什么、怎么办没给就不画——原因不明的时候不编；
 * - 技术信息给了才画，默认收起，里面的字原样当文字写（不进 HTML）；
 * - 整块是一块警报（读屏会念）。
 *
 * 全局兜底错误页（`lib/fatal-error-page.ts`）是界面崩了以后用原生 DOM 画的，那时 React 树已经不归
 * React 管，挂不了这个组件——它照着这里的段落结构画，两边用同一个 `data-error-part` 标记，
 * 由 `error-notice.test.tsx` 里的对照用例守着是同款。
 */
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";

export interface ErrorNoticeProps {
  /** 出了什么事（一句话）。 */
  what: ReactNode;
  /** 为什么。没给就不画。 */
  why?: ReactNode;
  /** 怎么办。没给就不画。 */
  how?: ReactNode;
  /** 动作：重试、重新加载这一类，排在怎么办后面。 */
  action?: ReactNode;
  /** 技术信息：原话、堆栈。没给（或 null / 空串）就不画这一段。 */
  details?: string | null;
  /** 技术信息那一行的说法；缺省用「技术信息（排查用）」，和整页报错同一个词。 */
  detailsLabel?: string;
  /** 紧凑档：窄浮层里用，内边距和字号各收一档。 */
  compact?: boolean;
  className?: string;
}

export function ErrorNotice({
  what,
  why,
  how,
  action,
  details,
  detailsLabel,
  compact = false,
  className,
}: ErrorNoticeProps) {
  const { t } = useTranslation();
  const has = (slot: ReactNode) => slot != null && slot !== "";
  return (
    <div
      role="alert"
      data-error-notice=""
      data-compact={compact ? "" : undefined}
      className={cn(
        "rounded-lg border border-l2 bg-background text-left",
        compact ? "px-2.5 py-2 text-2xs" : "p-3 text-xs",
        className,
      )}
    >
      <div data-error-part="what" className="font-medium leading-snug text-(--state-err-ink)">
        {what}
      </div>
      {has(why) && (
        <div data-error-part="why" className="mt-1 leading-snug text-muted-foreground">
          {why}
        </div>
      )}
      {has(how) && (
        <div data-error-part="how" className="mt-1 leading-snug text-muted-foreground">
          {how}
        </div>
      )}
      {has(action) && (
        <div data-error-part="action" className="mt-2 flex flex-wrap items-center gap-2">
          {action}
        </div>
      )}
      {details ? (
        <details data-error-part="details" className="mt-2">
          <summary className="cursor-pointer select-none text-muted-foreground transition-fast hover:text-foreground">
            {detailsLabel ?? t("errorBoundary.fatalDetails")}
          </summary>
          <pre
            data-error-details-text=""
            className="mt-1.5 max-h-48 overflow-auto rounded-md border border-l2 bg-muted/30 p-2 font-mono leading-relaxed text-foreground whitespace-pre-wrap break-all"
          >
            {details}
          </pre>
        </details>
      ) : null}
    </div>
  );
}
