// v0.9.8 需求5（合并版）：插件推荐设置页（管理→插件推荐）。
// 六键配置 + 重置推荐记忆（含恢复输入框建议——用户点 × 关闭后从此处找回）。
// 文案只述功能，不述过程。

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { RotateCcw, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SettingRow } from "@/components/ui/setting-row";
import { cn } from "@/lib/utils";
import {
  fetchEquipConfig,
  setEquipConfig,
  type EquipConfig,
} from "@/features/equipment/api";
import { invokeCommand } from "@/hooks/use-invoke";
import type { Project } from "@/types";
// v0.10.1 需求5：项目画像（可看可改）、我的场景、最近安装来源。
import { ProjectProfileBlock } from "./recommend-page/project-profile-block";
import { MyScenesBlock } from "./recommend-page/my-scenes-block";
import { OriginsBlock } from "./recommend-page/origins-block";
import { Skeleton } from "@/components/ui/skeleton";

interface Row {
  key: keyof Omit<EquipConfig, "session_limit">;
  labelKey: string;
  labelFallback: string;
  descKey: string;
  descFallback: string;
}

const TOGGLE_ROWS: Row[] = [
  {
    key: "enabled",
    labelKey: "equip.cfgEnabled",
    labelFallback: "插件推荐",
    // v0.10.1 需求5 N1：默认关闭——开关旁写明打开后会发生什么。
    descKey: "equip.cfgEnabledNote",
    descFallback: "默认关闭。打开后：新对话会按当前项目的类型推荐相关插件；智能体会在第一条消息时判断是否需要插件；智能体会给项目打标签。每条推荐都写明依据，标签可以在这里查看和修改",
  },
  {
    key: "session_card",
    labelKey: "equip.cfgSessionCard",
    labelFallback: "会话内推荐",
    descKey: "equip.cfgSessionCardDesc",
    descFallback: "任务缺少能力时，在对话中给出可一键安装的推荐卡",
  },
  {
    key: "input_bar",
    labelKey: "equip.cfgInputBar",
    labelFallback: "输入框建议",
    descKey: "equip.cfgInputBarDescProject",
    descFallback: "新对话时在输入框上方按当前项目和你输入的内容给出插件建议",
  },
  {
    key: "market_zone",
    labelKey: "equip.cfgMarketZone",
    labelFallback: "市场推荐区",
    descKey: "equip.cfgMarketZoneDescProject",
    descFallback: "插件市场按最近打开的项目展示推荐组合",
  },
  {
    key: "third_party",
    labelKey: "equip.cfgThirdParty",
    labelFallback: "包含第三方插件",
    descKey: "equip.cfgThirdPartyDesc",
    descFallback: "关闭后只推荐官方插件",
  },
];

export function RecommendPage({ projects }: { projects?: Project[] } = {}) {
  const { t } = useTranslation();
  const [config, setConfig] = useState<EquipConfig | null>(null);
  const [limit, setLimit] = useState(1);
  const [saving, setSaving] = useState(false);
  const [resetDone, setResetDone] = useState(false);

  useEffect(() => {
    void fetchEquipConfig().then((c) => {
      setConfig(c);
      setLimit(c.session_limit);
    });
  }, []);

  const toggle = async (key: Row["key"]) => {
    if (!config || saving) return;
    const next = { ...config, [key]: !config[key] };
    setConfig(next);
    setSaving(true);
    try {
      await setEquipConfig({ [key]: next[key] });
    } catch {
      setConfig(config); // 回滚本地态
    } finally {
      setSaving(false);
    }
  };

  const saveLimit = async (n: number) => {
    const clamped = Math.max(1, Math.min(5, n));
    setLimit(clamped);
    if (saving) return;
    setSaving(true);
    try {
      await setEquipConfig({ session_limit: clamped });
    } finally {
      setSaving(false);
    }
  };

  // 重置 = 清「推过未装」记忆 + 恢复被 × 关闭的输入框建议（否则用户
  // 点过一次 × 就再也找不回建议条——唯一恢复入口收拢在此）。
  const resetMemory = async () => {
    try {
      await invokeCommand("equip_recommended_clear");
      await invokeCommand("set_scene_suggest_dismissed", { value: false });
      setResetDone(true);
      setTimeout(() => setResetDone(false), 2000);
    } catch {
      // 失败静默——按钮态不变化即可感知。
    }
  };

  if (!config) {
    // 需求27 批次03：读取期画页面骨架（标题 + 卡块），不再画转圈与「加载中」文字
    return (
      <div className="flex h-full flex-col gap-4 p-6" data-recommend-loading="">
        <Skeleton className="h-5 w-48 rounded-md" />
        <Skeleton className="h-24 w-full rounded-lg" />
        <Skeleton className="h-16 w-full rounded-lg" />
        <Skeleton className="h-16 w-full rounded-lg" />
      </div>
    );
  }

  return (
    <div className="space-y-6 p-6" data-recommend-page="">
      <div className="flex items-center gap-2">
        <Sparkles className="h-4 w-4 text-[var(--icon-theme)]" />
        <h3 className="text-base font-semibold">{t("equip.cfgTitle", "插件推荐")}</h3>
      </div>
      <p className="-mt-4 text-xs text-muted-foreground">
        {t("equip.cfgSubtitle", "控制各处的插件推荐如何出现")}
      </p>

      <div className="space-y-1.5">
        {TOGGLE_ROWS.map((row) => {
          const value = config[row.key];
          const disabled = saving || (row.key !== "enabled" && !config.enabled);
          return (
            // 开关的名字就是左边这一行的标题（读屏读得出它管的是哪一项）
            <SettingRow
              key={row.key}
              className="gap-3"
              label={
                <div>
                  <div id={`equip-toggle-${row.key}`} className="text-xs font-medium text-foreground">{t(row.labelKey, row.labelFallback)}</div>
                  <div className="mt-0.5 text-2xs leading-snug text-muted-foreground">
                    {t(row.descKey, row.descFallback)}
                  </div>
                </div>
              }
              control={
                <button
                  type="button"
                  role="switch"
                  aria-checked={value}
                  aria-labelledby={`equip-toggle-${row.key}`}
                  disabled={disabled}
                  onClick={() => void toggle(row.key)}
                  className={cn(
                    "relative h-5 w-9 rounded-full transition-colors",
                    value ? "bg-primary" : "bg-muted-foreground/30",
                    disabled && "opacity-50",
                  )}
                >
                  <span
                    className={cn(
                      "absolute top-0.5 h-4 w-4 rounded-full bg-background shadow transition-all",
                      value ? "left-[18px]" : "left-0.5",
                    )}
                  />
                </button>
              }
            />
          );
        })}

        {/* 每会话推荐上限（1~5）。 */}
        <SettingRow
          className="gap-3"
          label={
            <div>
              <div className="text-xs font-medium text-foreground">{t("equip.cfgLimit", "每个会话的推荐次数")}</div>
              <div className="mt-0.5 text-2xs leading-snug text-muted-foreground">
                {t("equip.cfgLimitDesc", "同一会话内最多出现几次推荐")}
              </div>
            </div>
          }
          control={
            <select
              value={limit}
              disabled={saving || !config.enabled || !config.session_card}
              onChange={(e) => void saveLimit(Number(e.target.value))}
              className="h-7 rounded-md border border-l2 bg-background px-1.5 text-xs outline-none focus:border-primary/50 disabled:opacity-50"
            >
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          }
        />
      </div>

      <SettingRow
        className="gap-3"
        label={
          <div className="text-2xs text-muted-foreground">
            {resetDone
              ? t("equip.cfgResetDone", "已重置")
              : t("equip.cfgResetDesc", "清除「推荐过未安装」的记录，并恢复被关闭的输入框建议")}
          </div>
        }
        control={
          <Button variant="outline" size="sm" className="h-7 px-2 text-2xs" onClick={() => void resetMemory()}>
            <RotateCcw className="h-3 w-3" />
            {t("equip.cfgReset", "重置推荐记忆")}
          </Button>
        }
      />

      {/* v0.10.1 需求5：项目画像（新对话的推荐按它的标签匹配；可看可改）、
          我的场景（只服务市场与安装引导）、最近安装来源（只读）。 */}
      <ProjectProfileBlock projects={projects} />
      <MyScenesBlock />
      <OriginsBlock />
    </div>
  );
}
