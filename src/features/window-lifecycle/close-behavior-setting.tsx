/**
 * v0.10.0 需求7：设置项「关闭窗口时」（挂在「管理 → 外观」页底部的「窗口」组；
 * v0.10.1 信息架构重审前先放这里——代定，可否决）。
 * 三选一：每次问我 / 最小化到托盘 / 直接退出；换了就存。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { userFacingError } from "@/lib/user-facing-error";
import { SectionTitle } from "@/components/ui/section-title";
import { getCloseBehavior, setCloseBehavior, type CloseBehavior } from "./api";

const OPTIONS: ReadonlyArray<CloseBehavior> = ["ask", "tray", "quit"];

export function CloseBehaviorSetting() {
  const { t } = useTranslation();
  const [value, setValue] = useState<CloseBehavior | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    getCloseBehavior()
      .then((behavior) => {
        if (alive) setValue(behavior);
      })
      .catch((err) => {
        if (alive) setError(userFacingError(err));
      });
    return () => {
      alive = false;
    };
  }, []);

  const choose = async (next: CloseBehavior) => {
    const previous = value;
    setValue(next);
    setError(null);
    try {
      setValue(await setCloseBehavior(next));
    } catch (err) {
      setValue(previous);
      setError(userFacingError(err));
    }
  };

  return (
    <div data-close-behavior-setting="">
      {/* 和外观页另外两组（「系统配色」「我的配色」）同一个二级标题件 */}
      <SectionTitle>{t("window.settingsGroup")}</SectionTitle>
      <div className="text-sm" id="close-behavior-label">
        {t("window.closeBehaviorLabel")}
      </div>
      <p className="mt-0.5 text-xs text-muted-foreground">{t("window.closeBehaviorHint")}</p>
      <div role="radiogroup" aria-labelledby="close-behavior-label" className="mt-2 flex flex-wrap gap-x-5 gap-y-2">
        {OPTIONS.map((option) => (
          <label key={option} className="flex cursor-pointer items-center gap-1.5 text-sm">
            <input
              type="radio"
              name="close-behavior"
              data-close-behavior-option={option}
              checked={value === option}
              onChange={() => void choose(option)}
              className="accent-ring"
            />
            {t(`window.closeBehavior.${option}`)}
          </label>
        ))}
      </div>
      {error && <p className="mt-1.5 text-xs text-destructive">{error}</p>}
    </div>
  );
}
