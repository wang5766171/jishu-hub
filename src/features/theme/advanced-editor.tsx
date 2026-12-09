/**
 * 主题向导的高级路径（v0.10.1 需求1 D-1 / D-3；设计 §3.7.5）。
 *
 * 用户在派生结果上手改变量：字段表直接读契约（THEME_GROUPS），所以不会再出现「向导可改、白名单不认」。
 * 哪一对文字和底色看不清，该改的那一行内联标红并给建议值——只提示，不拦着保存。
 */
import { useTranslation } from "react-i18next";
import { RotateCcw } from "lucide-react";
import {
  CONTRAST_CHECK_LABEL_KEYS,
  THEME_GROUPS,
  THEME_GROUP_LABEL_KEYS,
  THEME_GROUP_NAMES,
  THEME_TOKEN_LABEL_KEYS,
  isSafeThemeValue,
  type ThemeToken,
} from "./contract";
import { compositeOver, parseColor, rgbToHex, type ContrastResult } from "./contrast";

export type ThemeOverrides = Partial<Record<ThemeToken, string>>;

/** 取色器只认六位十六进制：半透明的颜色先压到主题的底色上再给它看；认不出的给它纯黑（取色器要一个合法的值）。 */
function swatchHex(value: string, background: string | undefined): string {
  const color = parseColor(value);
  if (!color) return rgbToHex(0, 0, 0);
  const page = parseColor(background);
  const solid = color[3] < 1 && page ? compositeOver(color, page) : color;
  return rgbToHex(solid[0], solid[1], solid[2]);
}

export function AdvancedEditor({
  derived,
  vars,
  overrides,
  failures,
  onChange,
}: {
  /** 派生出来的那张表（没手改时的值）。 */
  derived: Partial<Record<ThemeToken, string>>;
  /** 现在的整张表（派生值 + 手改）。 */
  vars: Partial<Record<ThemeToken, string>>;
  /** 手改过的那几项。 */
  overrides: ThemeOverrides;
  /** 该由哪个变量负责的不达标项。 */
  failures: Map<ThemeToken, ContrastResult[]>;
  onChange: (token: ThemeToken, value: string | null) => void;
}) {
  const { t } = useTranslation();
  const background = vars["--color-background"];
  return (
    <div data-theme-advanced-editor="" className="space-y-3">
      <p className="text-xs text-muted-foreground">{t("theme.wiz.advancedHint")}</p>
      {THEME_GROUP_NAMES.map((group) => (
        <section key={group}>
          <h4 className="mb-1 text-2xs font-semibold text-muted-foreground">{t(THEME_GROUP_LABEL_KEYS[group])}</h4>
          {THEME_GROUPS[group].map((token) => {
            const value = vars[token] ?? "";
            const overridden = overrides[token] !== undefined && overrides[token] !== derived[token];
            const invalid = !isSafeThemeValue(value);
            const failing = failures.get(token) ?? [];
            const id = `theme-token-${token}`;
            return (
              <div key={token} className="py-0.5" data-theme-token={token} data-overridden={overridden ? "" : undefined}>
                <div className="flex items-center gap-2">
                  <label htmlFor={id} className="w-28 shrink-0 truncate text-xs text-muted-foreground">
                    {t(THEME_TOKEN_LABEL_KEYS[token])}
                  </label>
                  <input
                    id={id}
                    type="text"
                    value={value}
                    spellCheck={false}
                    onChange={(e) => onChange(token, e.target.value)}
                    // 松手时还不是一个能写进样式表的值：退回派生值
                    onBlur={() => {
                      if (!isSafeThemeValue(value)) onChange(token, null);
                    }}
                    aria-invalid={invalid || failing.length > 0 ? true : undefined}
                    className={invalid || failing.length > 0 ? INPUT_INVALID : INPUT_CLASS}
                  />
                  <input
                    type="color"
                    value={swatchHex(value, background)}
                    onChange={(e) => onChange(token, e.target.value)}
                    aria-label={t(THEME_TOKEN_LABEL_KEYS[token])}
                    className="h-6 w-8 shrink-0 cursor-pointer rounded border border-l2 bg-transparent"
                  />
                  {overridden && (
                    <button
                      type="button"
                      title={t("theme.wiz.resetVar")}
                      aria-label={t("theme.wiz.resetVar")}
                      onClick={() => onChange(token, null)}
                      className="rounded-md p-1 text-muted-foreground transition-fast hover:bg-hover hover:text-foreground"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                {failing.length > 0 && (
                  <p data-contrast-inline="" className="mb-1 mt-0.5 pl-28 text-2xs text-destructive">
                    {failing.map((failure) => (
                      <span key={failure.check.id} className="mr-3 inline-flex items-center gap-1.5">
                        {t("theme.wiz.contrastLow", {
                          pair: t(CONTRAST_CHECK_LABEL_KEYS[failure.check.id]),
                          ratio: failure.ratio === null ? "?" : failure.ratio.toFixed(2),
                          min: failure.check.min,
                        })}
                        {failure.suggestion && (
                          <button
                            type="button"
                            onClick={() => onChange(failure.suggestion!.token as ThemeToken, failure.suggestion!.value)}
                            className="rounded-md border border-l2 px-1.5 py-0.5 text-foreground transition-fast hover:bg-hover"
                          >
                            {t("theme.wiz.useSuggestion", { value: failure.suggestion.value })}
                          </button>
                        )}
                      </span>
                    ))}
                  </p>
                )}
              </div>
            );
          })}
        </section>
      ))}
    </div>
  );
}

const INPUT_CLASS =
  "h-(--control-h-sm) w-44 min-w-0 rounded-md border border-input bg-background px-2 font-mono text-2xs text-foreground outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50";
const INPUT_INVALID =
  "h-(--control-h-sm) w-44 min-w-0 rounded-md border border-destructive bg-background px-2 font-mono text-2xs text-foreground outline-none transition-fast";
