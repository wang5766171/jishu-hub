/**
 * 外观页的「氛围光」开关（v0.10.1 需求1 A4-3）。读回来以前画占位，不画成一个确定的「关着」。
 */
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { SectionTitle } from "@/components/ui/section-title";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { changeAmbientLight, loadAmbientLight, useAmbientLight } from "./ambient-light";

export function AmbientLightSetting() {
  const { t } = useTranslation();
  const { enabled, status, error } = useAmbientLight();
  useEffect(() => {
    void loadAmbientLight();
  }, []);

  return (
    <div data-ambient-light-setting="">
      <div className="flex items-start justify-between gap-6">
        <div className="min-w-0">
          {/* 和外观页另外几组同一个二级标题件；它也是开关的读屏名字 */}
          <SectionTitle className="mb-0">
            <span id="ambient-light-label">{t("theme.ambientLight")}</span>
          </SectionTitle>
          <p className="mt-1 text-xs text-muted-foreground">{t("theme.ambientLightHint")}</p>
          {error && (
            <p className="mt-1.5 text-xs text-destructive" data-ambient-light-error="">
              {error}
            </p>
          )}
        </div>
        {status === "loading" ? (
          // 读回来之前：开关位置一块占位
          <Skeleton
            className="mt-0.5 h-[1.15rem] w-8 shrink-0 rounded-full"
            data-ambient-light-loading=""
            role="status"
            aria-busy="true"
            aria-label={t("common.loading", "加载中...")}
          />
        ) : (
          <Switch
            data-ambient-light-switch=""
            aria-labelledby="ambient-light-label"
            checked={enabled}
            onCheckedChange={(next) => {
              changeAmbientLight(next).catch(() => undefined);
            }}
          />
        )}
      </div>
    </div>
  );
}
