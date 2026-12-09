// v0.10.1 需求5 N1 / G2：安装引导步骤③的「开启插件推荐」开关。
//
// 插件推荐默认关闭（为了公开透明：装上不推任何东西）。这里是两个打开位置之一
//（另一个是管理 → 插件推荐 的总开关）；两边写的是同一份配置。开关旁写明打开后
// 会发生什么。

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { fetchEquipConfig, setEquipConfig } from "@/features/equipment/api";

export function EquipRecommendSwitch() {
  const { t } = useTranslation();
  // 读到配置之前按「关」显示（默认关闭）；读不到配置也是关。
  const [enabled, setEnabled] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchEquipConfig().then((config) => {
      if (!cancelled) {
        setEnabled(config.enabled);
        setLoaded(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const toggle = async () => {
    if (saving || !loaded) return;
    const next = !enabled;
    setEnabled(next);
    setSaving(true);
    try {
      await setEquipConfig({ enabled: next });
    } catch {
      setEnabled(!next);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="flex items-start justify-between gap-3 rounded-xl border border-l2 bg-muted/20 px-3 py-2.5"
      data-onboarding-equip-switch=""
      data-enabled={enabled ? "" : undefined}
    >
      <div className="min-w-0">
        <div id="onboarding-equip-switch-label" className="text-xs font-medium text-foreground">
          {t("onboarding.equipSwitchTitle", "开启插件推荐")}
        </div>
        <div className="mt-0.5 text-2xs leading-snug text-muted-foreground">
          {t(
            "onboarding.equipSwitchNote",
            "默认关闭。打开后：新对话会按当前项目的类型推荐相关插件；智能体会在第一条消息时判断是否需要插件；智能体会给项目打标签。每条推荐都写明依据，之后可以在「插件推荐」里查看和修改",
          )}
        </div>
      </div>
      {/* 开关的名字就是左边这一行的标题（读屏读得出它管的是哪一项） */}
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        aria-labelledby="onboarding-equip-switch-label"
        disabled={saving || !loaded}
        onClick={() => void toggle()}
        className={cn(
          "relative h-5 w-9 shrink-0 rounded-full transition-colors",
          enabled ? "bg-primary" : "bg-muted-foreground/30",
          (saving || !loaded) && "opacity-50",
        )}
      >
        <span
          className={cn(
            "absolute top-0.5 h-4 w-4 rounded-full bg-background shadow transition-all",
            enabled ? "left-[18px]" : "left-0.5",
          )}
        />
      </button>
    </div>
  );
}
