/**
 * v0.10.0 需求7：设置项「关闭窗口时」。
 * v0.10.1 需求1 E-1：提为和外观平级的一页（pages/window-page.tsx），这一页里不再重复画「窗口」这个组名；
 * 外观页底部原来那一份已经摘掉（外观页归自定义外观那一部分）。`showGroupTitle` 留着：别处要当「一组设置」画时用得上。
 * 三选一：每次问我 / 最小化到托盘 / 直接退出；换了就存。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { userFacingError } from "@/lib/user-facing-error";
import { SectionTitle } from "@/components/ui/section-title";
import { Skeleton } from "@/components/ui/skeleton";
import { getCloseBehavior, setCloseBehavior, type CloseBehavior } from "./api";

const OPTIONS: ReadonlyArray<CloseBehavior> = ["ask", "tray", "quit"];

export function CloseBehaviorSetting({ showGroupTitle = true }: { /** 这一组上面那个「窗口」标题画不画（单独成页时页面标题已经说了）。 */ showGroupTitle?: boolean } = {}) {
  const { t } = useTranslation();
  const [value, setValue] = useState<CloseBehavior | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 读回来了没有。读回来以前不画单选钮：三个都没选中的样子，看着像没设置过（v0.10.1 需求1 A2-3）。
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");

  useEffect(() => {
    let alive = true;
    getCloseBehavior()
      .then((behavior) => {
        if (!alive) return;
        setValue(behavior);
        setStatus("ready");
      })
      .catch((err) => {
        if (!alive) return;
        setError(userFacingError(err));
        setStatus("error");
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
      {/* 和外观页的「系统配色」「我的配色」同一个二级标题件；单独成页时不画（页面标题已经是「窗口」） */}
      {showGroupTitle && <SectionTitle>{t("window.settingsGroup")}</SectionTitle>}
      <div className="text-sm" id="close-behavior-label">
        {t("window.closeBehaviorLabel")}
      </div>
      <p className="mt-0.5 text-xs text-muted-foreground">{t("window.closeBehaviorHint")}</p>
      {status === "loading" ? (
        // 读回来之前：三条短占位，读完换成单选钮
        <div
          className="mt-2 flex flex-wrap gap-x-5 gap-y-2"
          data-close-behavior-loading=""
          role="status"
          aria-busy="true"
          aria-label={t("common.loading", "加载中...")}
        >
          {[0, 1, 2].map((index) => (
            <Skeleton key={index} className="h-4 w-20" />
          ))}
        </div>
      ) : (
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
      )}
      {error && <p className="mt-1.5 text-xs text-(--state-err-ink)">{error}</p>}
    </div>
  );
}
