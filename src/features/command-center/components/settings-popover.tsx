/**
 * 指挥台设置（v0.10.0 需求2）：左栏动作行里「设置」钮点开的浮层，三项——疑似卡住
 * 阈值（分钟）、并行上限、建任务后是否先确认分派方案（评审 R1，默认开）。越界值
 * 在页面内提示、不发请求；保存结果也在浮层里提示，不弹窗。没在这里展示的那一项
 * （等待分派者的时间）原样带回，不改。
 */
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Settings as SettingsIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { SIDEBAR_ICON_BUTTON_CLASS } from "@/components/sidebar/workspace-sidebar";
import { useActionState } from "../use-action-state";
import { useCommandCenter } from "../use-command-center";
import type { CommandCenterSettings as Settings } from "../types";
import { InlineNotice } from "./inline-notice";

/** 界面可改的两项范围（与后端校验一致：阈值 60–3600 秒，按分钟即 1–60）。 */
export const STUCK_MINUTES_RANGE = { min: 1, max: 60 } as const;
export const PARALLEL_RANGE = { min: 1, max: 8 } as const;

/** 读不到已存设置时，没在这里展示的那一项（分派超时）按后端默认值带回。 */
const UNTOUCHED_DEFAULTS = { dispatch_timeout_secs: 600 } as const;

/** 「先确认分派方案」的默认值（后端默认也是开）。 */
export const CONFIRM_PLAN_DEFAULT = true;

/** 整数字符串 → 数量；不是纯整数（空、小数、带符号以外的东西）时为 null。 */
export function parseCount(raw: string): number | null {
  const text = raw.trim();
  return /^\d+$/.test(text) ? Number(text) : null;
}

export function validateSettingsInput(stuckRaw: string, parallelRaw: string): {
  stuckMinutes: number | null;
  parallel: number | null;
} {
  const stuck = parseCount(stuckRaw);
  const parallel = parseCount(parallelRaw);
  return {
    stuckMinutes:
      stuck !== null && stuck >= STUCK_MINUTES_RANGE.min && stuck <= STUCK_MINUTES_RANGE.max ? stuck : null,
    parallel:
      parallel !== null && parallel >= PARALLEL_RANGE.min && parallel <= PARALLEL_RANGE.max ? parallel : null,
  };
}

function toMinutesInput(secs: number | undefined): string {
  return typeof secs === "number" && Number.isFinite(secs) && secs > 0 ? String(Math.max(1, Math.round(secs / 60))) : "";
}

/** 后端没给 confirm_plan（旧档案）时按默认开。 */
function toConfirmPlan(value: boolean | undefined | null): boolean {
  return typeof value === "boolean" ? value : CONFIRM_PLAN_DEFAULT;
}

export function SettingsForm() {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const action = useActionState();
  const [stuckRaw, setStuckRaw] = useState(() => toMinutesInput(cc.settings?.stuck_threshold_secs));
  const [parallelRaw, setParallelRaw] = useState(() =>
    typeof cc.settings?.max_parallel_steps === "number" ? String(cc.settings.max_parallel_steps) : "",
  );
  const [confirmPlan, setConfirmPlan] = useState(() => toConfirmPlan(cc.settings?.confirm_plan));
  const [invalid, setInvalid] = useState<{ stuck: boolean; parallel: boolean } | null>(null);
  const [saved, setSaved] = useState(false);
  // 已存设置晚一步才到：到的那次把输入框填上，之后只认用户改的值。
  const seededRef = useRef(cc.settings !== null);
  const { settings } = cc;

  useEffect(() => {
    if (!settings || seededRef.current) return;
    seededRef.current = true;
    setStuckRaw(toMinutesInput(settings.stuck_threshold_secs));
    setParallelRaw(String(settings.max_parallel_steps));
    setConfirmPlan(toConfirmPlan(settings.confirm_plan));
  }, [settings]);

  const busy = action.pending !== null;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaved(false);
    const result = validateSettingsInput(stuckRaw, parallelRaw);
    const nextInvalid = { stuck: result.stuckMinutes === null, parallel: result.parallel === null };
    setInvalid(nextInvalid);
    // 越界被拒：页面内说明是哪一项，不发请求。
    if (nextInvalid.stuck || nextInvalid.parallel) return;
    const base = settings ?? UNTOUCHED_DEFAULTS;
    const next: Settings = {
      stuck_threshold_secs: (result.stuckMinutes as number) * 60,
      max_parallel_steps: result.parallel as number,
      dispatch_timeout_secs: base.dispatch_timeout_secs,
      confirm_plan: confirmPlan,
    };
    void action.run("save", async () => {
      await cc.saveSettings(next);
      setSaved(true);
    });
  };

  return (
    <form onSubmit={handleSubmit} noValidate className="flex flex-col gap-4">
      <h3 className="text-sm font-semibold text-foreground">{t("commandCenter.settings.title")}</h3>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="command-center-settings-stuck">{t("commandCenter.settings.stuckThreshold")}</Label>
        <div className="flex items-center gap-2">
          <Input
            id="command-center-settings-stuck"
            type="number"
            inputMode="numeric"
            min={STUCK_MINUTES_RANGE.min}
            max={STUCK_MINUTES_RANGE.max}
            step={1}
            value={stuckRaw}
            onChange={(e) => {
              setStuckRaw(e.target.value);
              setSaved(false);
            }}
            aria-invalid={invalid?.stuck ? "true" : undefined}
            className="w-24"
          />
          <span className="text-xs text-muted-foreground">{t("commandCenter.settings.stuckThresholdUnit")}</span>
        </div>
        <p className="text-xs text-muted-foreground">{t("commandCenter.settings.stuckThresholdHint")}</p>
        {invalid?.stuck && <InlineNotice tone="error">{t("commandCenter.settings.invalidStuck")}</InlineNotice>}
      </div>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="command-center-settings-parallel">{t("commandCenter.settings.parallelLimit")}</Label>
        <Input
          id="command-center-settings-parallel"
          type="number"
          inputMode="numeric"
          min={PARALLEL_RANGE.min}
          max={PARALLEL_RANGE.max}
          step={1}
          value={parallelRaw}
          onChange={(e) => {
            setParallelRaw(e.target.value);
            setSaved(false);
          }}
          aria-invalid={invalid?.parallel ? "true" : undefined}
          className="w-24"
        />
        <p className="text-xs text-muted-foreground">{t("commandCenter.settings.parallelLimitHint")}</p>
        {invalid?.parallel && <InlineNotice tone="error">{t("commandCenter.settings.invalidParallel")}</InlineNotice>}
      </div>

      {/* 评审 R1：建任务后先确认分派方案（默认开）；关掉后出方案就立刻执行。 */}
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor="command-center-settings-confirm-plan">{t("commandCenter.settings.confirmPlan")}</Label>
          <Switch
            id="command-center-settings-confirm-plan"
            checked={confirmPlan}
            onCheckedChange={(checked) => {
              setConfirmPlan(checked);
              setSaved(false);
            }}
          />
        </div>
        <p className="text-xs text-muted-foreground">{t("commandCenter.settings.confirmPlanHint")}</p>
      </div>

      {action.error !== null && <InlineNotice tone="error">{action.error}</InlineNotice>}
      {saved && action.error === null && <InlineNotice tone="success">{t("commandCenter.settings.saved")}</InlineNotice>}

      <div className="flex justify-end">
        <Button type="submit" size="sm" disabled={busy}>
          {t("commandCenter.settings.save")}
        </Button>
      </div>
    </form>
  );
}

export function CommandCenterSettingsPopover() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const label = t("commandCenter.settings.title");
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {/* 侧栏动作行里的小图标钮（v0.10.0 用户实测反馈轮）：与会话侧栏的刷新钮同款。 */}
        <button data-sidebar-action="settings" aria-label={label} title={label} className={SIDEBAR_ICON_BUTTON_CLASS}>
          <SettingsIcon className="h-3.5 w-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80">
        {/* 关闭即卸载：下次打开从已存的设置重新填。 */}
        {open && <SettingsForm />}
      </PopoverContent>
    </Popover>
  );
}
