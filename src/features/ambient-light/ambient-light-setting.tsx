/**
 * 外观页的「氛围光」开关（v0.10.1 需求1 A4-3）。读回来以前画占位，不画成一个确定的「关着」。
 *
 * v0.10.1 评审 P2-5：读不到也是「不知道」——说出原因、给「重试」，不画开关；存着的那一会儿开关禁用（连点会互相覆盖）。
 */
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SectionTitle } from "@/components/ui/section-title";
import { SettingRow } from "@/components/ui/setting-row";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { changeAmbientLight, loadAmbientLight, useAmbientLight } from "./ambient-light";

export function AmbientLightSetting() {
  const { t } = useTranslation();
  const { enabled, status, error, saving } = useAmbientLight();
  useEffect(() => {
    void loadAmbientLight();
  }, []);

  return (
    <div data-ambient-light-setting="">
      {/* v0.10.3 需求17：设置行共用件——说明在左开关在右，整行加一条看得见的边界 */}
      <SettingRow
        label={
          <>
            {/* 和外观页另外几组同一个二级标题件；它也是开关的读屏名字 */}
            <SectionTitle className="mb-0">
              <span id="ambient-light-label">{t("theme.ambientLight")}</span>
            </SectionTitle>
            <p className="mt-1 text-xs text-muted-foreground">{t("theme.ambientLightHint")}</p>
            {error && status !== "loading" && (
              <p className="mt-1.5 text-xs text-(--state-err-ink)" data-ambient-light-error="">
                {error}
              </p>
            )}
          </>
        }
        control={
          status === "loading" ? (
            // 读回来之前：开关位置一块占位
            <Skeleton
              className="h-[1.15rem] w-8 rounded-full"
              data-ambient-light-loading=""
              role="status"
              aria-busy="true"
              aria-label={t("common.loading", "加载中...")}
            />
          ) : status === "error" ? (
            // 读不到：不说成「关着」，给重试
            <Button
              variant="outline"
              size="sm"
              data-ambient-light-retry=""
              onClick={() => void loadAmbientLight()}
            >
              {t("common.retry", "重试")}
            </Button>
          ) : (
            <Switch
              data-ambient-light-switch=""
              aria-labelledby="ambient-light-label"
              checked={enabled}
              disabled={saving}
              onCheckedChange={(next) => {
                changeAmbientLight(next).catch(() => undefined);
              }}
            />
          )
        }
      />
    </div>
  );
}
