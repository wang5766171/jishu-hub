/**
 * 外观设置页（Fix2/3/4 重构；v0.10.1 需求1 D 部分重做）：
 * - 「系统配色」（内置三档，不可编辑）+「我的配色」（主题插件：自己建的可以删）
 * - 「新增配色」直接打开主题向导
 * - 每张主题卡是界面预览的缩小版（theme-preview.tsx：和真机同一份样式表、同一批组件类），不再是三格色卡
 * - 被禁用的主题卡不消失：灰着、写明「已禁用，当前回落到 X」，给一键启用（D-4 三态）
 * - 第三方主题自己带来的对比度问题：卡片角落一个警示点，悬停说明哪一对、差多少，不阻塞（D-3）
 * - 「界面密度」三选一（D-7）：全局外观偏好，不随主题走
 * - 「关闭窗口时」不在这里：v0.10.1 E-1 把它提成了和外观平级的「窗口」页
 * - 版式（用户 2026-12-03）：组名是二级标题（比正文大），组与组之间留 40 像素
 */
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { useTheme, type ThemeStatus } from "@/hooks/use-theme";
import { invokeCommand } from "@/hooks/use-invoke";
import { listSessionPlugins } from "@/features/session-kernel/plugins/registry";
import { subscribeComposed, composedVersion } from "@/features/session-kernel/capabilities/composition/loader";
import { cn } from "@/lib/utils";
import { Check, Plus, Trash2, TriangleAlert } from "lucide-react";
import { SectionTitle } from "@/components/ui/section-title";
import { Skeleton } from "@/components/ui/skeleton";
import { userFacingError } from "@/lib/user-facing-error";
import { useTranslation } from "react-i18next";
import { PluginThemeWizard } from "./plugin-theme-wizard";
import { AmbientLightSetting } from "@/features/ambient-light/ambient-light-setting";
import { ThemePreview, type ThemePreviewSpec } from "@/features/theme/theme-preview";
import { usePluginThemeCss, useThemeContrast } from "@/features/theme/use-theme-previews";
import { contrastSummaryText } from "@/features/theme/contrast-list";
import { DENSITY_LEVELS, changeDensity, loadDensity, useDensity, type DensityLevel } from "@/hooks/use-density";

// 三张系统卡的名字和标题栏的主题菜单用同一组键（theme.*）：同一个东西两处不叫两个名字。
const SYSTEM_THEMES = ["light", "colorful", "dark"] as const;

/** 随包的示范主题：不可删（和删除按钮原先的判据一致）。 */
const UNDELETABLE_THEME = "session.theme-midnight";

const ENABLE_BUTTON_CLASS =
  "rounded-md border border-l2 px-2 py-0.5 text-foreground transition-fast hover:bg-hover disabled:opacity-50";

/** 一张主题卡：名字 + 界面预览；选中 = 主色描边（有意用主色强调，决策清单 E53）。 */
function ThemeCard({ name, selected, onSelect, preview, footer, contrastTitle, trailing, muted }: {
  name: string;
  selected: boolean;
  onSelect: () => void;
  preview: ThemePreviewSpec;
  /** 卡片下面那一行（回落说明 / 启用钮）。 */
  footer?: ReactNode;
  /** 对比度警示点的说明；没有问题就不画。 */
  contrastTitle?: string;
  /** 右上角的小钮（删除）。 */
  trailing?: ReactNode;
  /** 被禁用的：灰着、不可点。 */
  muted?: boolean;
}) {
  return (
    <div
      data-theme-card=""
      data-selected={selected ? "" : undefined}
      className={cn(
        "relative rounded-lg border p-3 transition-colors",
        selected ? "border-primary" : "border-l2 hover:border-l3",
        muted && "opacity-70",
      )}
    >
      <button type="button" onClick={onSelect} aria-pressed={selected} disabled={muted} className="block w-full text-left disabled:cursor-default">
        <div className="mb-2 flex items-center justify-between gap-2 pr-5">
          <span className="truncate text-sm font-medium">{name}</span>
          <span className="flex shrink-0 items-center gap-1.5">
            {contrastTitle && (
              <span
                role="img"
                aria-label={contrastTitle}
                title={contrastTitle}
                data-theme-contrast-warning=""
                className="inline-flex text-[var(--state-warn-ink)]"
              >
                <TriangleAlert className="h-4 w-4" />
              </span>
            )}
            {selected && <Check className="h-3.5 w-3.5 text-primary-ink" />}
          </span>
        </div>
        <div className="flex justify-center">
          <ThemePreview spec={preview} size="card" />
        </div>
      </button>
      {footer && <div className="mt-2 text-xs">{footer}</div>}
      {trailing}
    </div>
  );
}

/** 已安装的主题插件那张卡：预览读它的样式表，量它自己带来的对比度问题。 */
function PluginThemeCard({ plugin, css, selected, status, enabled, busy, onSelect, onEnable, onDelete }: {
  plugin: { id: string; displayNameFallback: string; theme: { base: string } };
  css: string | null;
  selected: boolean;
  status: ThemeStatus;
  /** null = 还不知道启没启用（不把「还不知道」当成「已禁用」）。 */
  enabled: boolean | null;
  busy: boolean;
  onSelect: () => void;
  onEnable: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const introduced = useThemeContrast(plugin.id, plugin.theme.base, css);
  const contrastTitle = introduced.length > 0 ? contrastSummaryText(t, introduced) : undefined;
  const disabled = enabled === false;
  const enableButton = (
    <button type="button" data-theme-enable={plugin.id} onClick={onEnable} disabled={busy} className={ENABLE_BUTTON_CLASS}>
      {t("theme.enableTheme")}
    </button>
  );
  let footer: ReactNode;
  if (disabled && selected && status.state === "fallback") {
    // 用户选的就是它、它被禁用了：说清楚现在看的是哪一档，给一键启用
    footer = (
      <span className="flex flex-wrap items-center justify-between gap-2" data-theme-card-fallback={status.reason}>
        <span className="text-muted-foreground">{t("theme.fallbackTo", { theme: t(`theme.${status.to}`) })}</span>
        {enableButton}
      </span>
    );
  } else if (disabled) {
    footer = (
      <span className="flex flex-wrap items-center justify-between gap-2" data-theme-card-disabled="">
        <span className="text-muted-foreground">{t("theme.disabledTag")}</span>
        {enableButton}
      </span>
    );
  } else if (selected && status.state === "loading") {
    footer = (
      <span className="text-muted-foreground" data-theme-card-loading="">
        {t("theme.loadingTheme")}
      </span>
    );
  }
  return (
    <ThemeCard
      name={plugin.displayNameFallback}
      selected={selected}
      muted={disabled}
      preview={{ kind: "plugin", id: plugin.id, base: plugin.theme.base, css }}
      contrastTitle={contrastTitle}
      onSelect={onSelect}
      footer={footer}
      trailing={
        plugin.id === UNDELETABLE_THEME ? undefined : (
          <button
            type="button"
            onClick={onDelete}
            title={t("theme.deleteColor")}
            className="absolute right-1.5 top-1.5 rounded p-1 text-muted-foreground/0 transition-colors hover:bg-destructive/10 hover:text-destructive group-hover:text-muted-foreground/50"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        )
      }
    />
  );
}

/** 「界面密度」三选一（D-7）：全局外观偏好，不随主题走；换了立刻生效、重启保持。 */
export function DensitySetting() {
  const { t } = useTranslation();
  const { density, status, error } = useDensity();
  // 读后端那一份：根上（ThemeProvider）挂的那一份通常已经读过了，这里再调一次是共用的、不重复读
  useEffect(() => {
    void loadDensity();
  }, []);
  // 没存上：仓库已经退回原档、记下了原因（显示在下面）；这里不让未处理的拒绝冒出去
  const choose = (next: DensityLevel) => {
    changeDensity(next).catch(() => undefined);
  };
  return (
    <div data-density-setting="">
      <SectionTitle>{t("theme.densityTitle")}</SectionTitle>
      <p className="-mt-1 mb-3 text-xs text-muted-foreground">{t("theme.densityHint")}</p>
      {status === "loading" ? (
        // 读回来之前画占位，不画成一个确定的档位（v0.10.1 需求1 A2-3 / D10 乙）
        <div className="flex flex-wrap gap-x-5 gap-y-2" data-density-loading="" role="status" aria-busy="true" aria-label={t("common.loading")}>
          {DENSITY_LEVELS.map((level) => (
            <Skeleton key={level} className="h-4 w-16" />
          ))}
        </div>
      ) : (
        <div role="radiogroup" aria-labelledby="density-label" className="flex flex-wrap gap-x-5 gap-y-2">
          {DENSITY_LEVELS.map((level) => (
            <label key={level} className="flex cursor-pointer items-center gap-1.5 text-sm">
              <input
                type="radio"
                name="density"
                data-density-option={level}
                checked={density === level}
                onChange={() => choose(level)}
                className="accent-ring"
              />
              {t(`theme.density.${level}`)}
            </label>
          ))}
        </div>
      )}
      {error && (
        <p className="mt-1.5 text-xs text-destructive" data-density-error="" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function AppearancePage() {
  const { preference, status, setTheme, saveError } = useTheme();
  const { t } = useTranslation();
  useSyncExternalStore(subscribeComposed, composedVersion, () => 0);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [enabling, setEnabling] = useState<string | null>(null);

  // 哪些主题插件是启用的。读不到时是 null：不把「还不知道」当成「已禁用」。
  const [enabledIds, setEnabledIds] = useState<Set<string> | null>(null);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const list = await invokeCommand<{ plugins: Array<{ id: string; enabled: boolean }> }>("plugin_list");
        if (alive) setEnabledIds(new Set((list.plugins ?? []).filter((p) => p.enabled).map((p) => p.id)));
      } catch {
        if (alive) setEnabledIds(null);
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [refreshKey]);

  const themeCss = usePluginThemeCss();
  const pluginThemes = listSessionPlugins().filter((p) => p.theme);

  const deleteTheme = async (id: string) => {
    try {
      await invokeCommand("composed_plugin_delete", { id });
      setRefreshKey((k) => k + 1);
    } catch (e) {
      setError(userFacingError(e));
    }
  };

  /** 一键启用：启用以后它就是用户选的那个主题——本来就是的话装载器自己会接上，不是的话顺带选上。 */
  const enableTheme = async (id: string) => {
    setError(null);
    setEnabling(id);
    try {
      await invokeCommand("plugin_set_enabled", { pluginId: id, enabled: true });
      if (preference !== id) setTheme(id);
      setRefreshKey((k) => k + 1);
    } catch (e) {
      setError(t("theme.enableFailed", { reason: userFacingError(e) }));
    } finally {
      setEnabling(null);
    }
  };

  return (
    <div className="space-y-10 p-6">
      <div>
        {/* 页面标题比二级标题再大一档（18 对 16 像素） */}
        <h2 className="text-lg font-semibold">{t("manage.menuAppearance")}</h2>
        <p className="mt-1 text-xs text-muted-foreground">{t("theme.pageDesc")}</p>
      </div>

      {/* 系统配色 */}
      <div>
        <SectionTitle>{t("theme.systemColors")}</SectionTitle>
        <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(160px,1fr))]">
          {SYSTEM_THEMES.map((key) => (
            <ThemeCard
              key={key}
              name={t(`theme.${key}`)}
              selected={preference === key}
              onSelect={() => setTheme(key)}
              preview={{ kind: "builtin", theme: key }}
            />
          ))}
        </div>
      </div>

      {/* 我的配色 */}
      <div>
        <div className="mb-3 flex items-center justify-between">
          <SectionTitle className="mb-0">{t("theme.myColors")}</SectionTitle>
          <button type="button" onClick={() => setWizardOpen(true)}
            className="flex items-center gap-1 rounded-md border border-primary/40 bg-primary/5 px-2.5 py-1 text-xs text-primary-ink hover:bg-primary/10">
            <Plus className="h-3.5 w-3.5" />
            {t("theme.addColor")}
          </button>
        </div>
        {(error || saveError) && (
          <p className="mb-2 text-xs text-destructive" role="alert" data-appearance-error="">
            {error ?? saveError}
          </p>
        )}
        {pluginThemes.length > 0 ? (
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(160px,1fr))]">
            {pluginThemes.map((plugin) => {
              if (!plugin.theme) return null;
              const enabled = enabledIds === null ? null : enabledIds.has(plugin.id);
              return (
                <div key={plugin.id} className="group">
                  <PluginThemeCard
                    plugin={{ id: plugin.id, displayNameFallback: plugin.displayNameFallback, theme: { base: plugin.theme.base } }}
                    css={themeCss[plugin.id] ?? null}
                    selected={preference === plugin.id}
                    status={preference === plugin.id ? status : { state: "ready" }}
                    enabled={enabled}
                    busy={enabling !== null}
                    onSelect={() => setTheme(plugin.id)}
                    onEnable={() => void enableTheme(plugin.id)}
                    onDelete={() => void deleteTheme(plugin.id)}
                  />
                </div>
              );
            })}
          </div>
        ) : (
          <div className="rounded-lg border border-dashed border-l1 p-6 text-center">
            <p className="text-xs text-muted-foreground">{t("theme.noCustomColors")}</p>
            <button type="button" onClick={() => setWizardOpen(true)}
              className="mx-auto mt-2 flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground">
              <Plus className="h-3.5 w-3.5" />
              {t("theme.createFirstColor")}
            </button>
          </div>
        )}
      </div>

      {/* v0.10.1 需求1 A4-3：氛围光开关——会话内容区背景里两团慢慢漂的淡光，默认关。 */}
      <AmbientLightSetting />

      {/* v0.10.1 需求1 D-7：界面密度三档 */}
      <DensitySetting />

      {/* 「关闭窗口时」原来在这一页底部（v0.10.0 需求7）；v0.10.1 E-1 提成了和外观平级的「窗口」页
          （pages/window-page.tsx），这一页不再重复画。 */}

      {/* 主题编辑器 */}
      <PluginThemeWizard
        open={wizardOpen}
        onOpenChange={setWizardOpen}
        onCreated={() => setRefreshKey((k) => k + 1)}
      />
    </div>
  );
}
