/**
 * 「排版」设置页的内容（v0.10.1 需求1 D-6；信息架构 E-1「外观与排版：外观 · 排版〔字号迁入〕· 窗口」）。
 *
 * 字号原先在主题向导里有一个页签，往主题样式表里写 font-size——只在那个主题生效时起作用，换主题字号跟着变，
 * 正文又完全不动。现在迁到这里，是一份独立于主题的全局外观偏好：界面字号、会话内容字号各四档，
 * 换了立刻生效、重启保持（存取在 src/hooks/use-font-size.ts）。
 *
 * 这个文件只管页面内容：它是设置页「外观与排版」组里的一个页签（分组表在 settings-tabs.ts），由管理页外壳挂上。
 */
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { SectionTitle } from "@/components/ui/section-title";
import { Skeleton } from "@/components/ui/skeleton";
import {
  FONT_LEVELS,
  changeFontSize,
  fontPixels,
  loadFontSizes,
  useFontSizes,
  type FontLevel,
} from "@/hooks/use-font-size";

type FontRole = "base" | "prose";

const ROLE_LABEL_KEY: Record<FontRole, string> = { base: "fontSize.ui", prose: "fontSize.prose" };
/** 档位的名字：键名和档位一一对应。以前是四个老键改了值接着用（fontSize.small 的值是「标准」），键名和意思对不上。 */
const LEVEL_LABEL_KEY: Record<FontLevel, string> = {
  standard: "fontSize.standard",
  large: "fontSize.large",
  xlarge: "fontSize.xlarge",
  huge: "fontSize.huge",
};

export function TypographyPage() {
  const { t } = useTranslation();
  const { base, prose, status, error } = useFontSizes();
  // 读后端那一份：根上（ThemeProvider）挂的那一份通常已经读过了，这里再调一次是共用的、不重复读
  useEffect(() => {
    void loadFontSizes();
  }, []);
  // 没存上：仓库已经退回原档、记下了原因（显示在下面）；这里不让未处理的拒绝冒出去
  const choose = (role: FontRole, next: FontLevel) => {
    changeFontSize(role, next).catch(() => undefined);
  };

  return (
    <div className="max-w-(--settings-content-max-w) space-y-10 p-6" data-typography-page="">
      <div>
        {/* 页面标题：和外观页同一档（比二级标题再大一档） */}
        <h2 className="text-lg font-semibold">{t("typography.title")}</h2>
        <p className="mt-1 text-xs text-muted-foreground">{t("typography.desc")}</p>
      </div>

      <div>
        <SectionTitle>{t("fontSize.title")}</SectionTitle>
        <p className="-mt-1 mb-3 text-xs text-muted-foreground">{t("fontSize.hint")}</p>
        {status === "loading" ? (
          // 读回来之前画占位：不画成一个确定的档位（v0.10.1 需求1 D10 乙）
          <div className="space-y-3" data-typography-loading="" role="status" aria-busy="true" aria-label={t("common.loading")}>
            {[0, 1].map((index) => (
              <Skeleton key={index} className="h-4 w-64" />
            ))}
          </div>
        ) : (
          <div className="space-y-4">
            {(["base", "prose"] as const).map((role) => (
              <FontLevelGroup
                key={role}
                role={role}
                value={role === "base" ? base : prose}
                label={t(ROLE_LABEL_KEY[role])}
                onChoose={(next) => choose(role, next)}
              />
            ))}
          </div>
        )}
        {error && (
          <p className="mt-1.5 text-xs text-(--state-err-ink)" data-typography-error="" role="alert">
            {error}
          </p>
        )}
        {/* 这一句按当前的正文字号显示：选哪一档，它就变成哪一档 */}
        <p
          className="mt-5 max-w-2xl rounded-lg border border-l1 p-3 leading-relaxed"
          style={{ fontSize: "var(--font-size-prose)" }}
        >
          {t("fontSize.sample")}
        </p>
      </div>
    </div>
  );
}

function FontLevelGroup({
  role,
  value,
  label,
  onChoose,
}: {
  role: FontRole;
  value: FontLevel;
  label: string;
  onChoose: (next: FontLevel) => void;
}) {
  const { t } = useTranslation();
  const labelId = `font-size-${role}-label`;
  return (
    <div>
      <div id={labelId} className="text-sm">
        {label}
      </div>
      <div role="radiogroup" aria-labelledby={labelId} className="mt-2 flex flex-wrap gap-x-5 gap-y-2">
        {FONT_LEVELS.map((level) => (
          <label key={level} className="flex cursor-pointer items-center gap-1.5 text-sm">
            <input
              type="radio"
              name={`font-size-${role}`}
              data-font-size-option={`${role}:${level}`}
              checked={value === level}
              onChange={() => onChoose(level)}
              className="accent-ring"
            />
            {t(LEVEL_LABEL_KEY[level])}
            <span className="text-xs text-muted-foreground">{fontPixels(level, role)}px</span>
          </label>
        ))}
      </div>
    </div>
  );
}
