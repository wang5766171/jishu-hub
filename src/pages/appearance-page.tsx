/**
 * 外观设置页（Fix2/3/4 重构；v0.10.1 需求1 D 部分重做）：
 * - 「系统配色」（内置三档，不可编辑）+「我的配色」（主题插件：自己建的可以删）
 * - 「新增配色」直接打开主题向导
 * - 每张主题卡是界面预览的缩小版（theme-preview.tsx：和真机同一份样式表、同一批组件类），不再是三格色卡
 * - 被禁用的主题卡不消失：灰着、写明「已禁用，当前回落到 X」，给一键启用（D-4 三态）。
 *   没生效的三种原因在界面上都说得清：已禁用 / 样式表读不出来写在它那张卡上；主题找不到了
 *  （被删了，没有卡）在「系统配色」上方写一行现在看的是哪一档
 * - 「我的配色」在组合清单读回来之前画占位，不写「还没有自定义配色」（同 D9 丙的规矩）
 * - 第三方主题自己带来的对比度问题：卡片角落一个警示点，悬停说明哪一对、差多少，不阻塞（D-3）
 * - 「界面密度」三选一（D-7）：全局外观偏好，不随主题走
 * - 「关闭窗口时」不在这里：v0.10.1 E-1 把它提成了和外观平级的「窗口」页
 * - 版式（用户 2026-12-03）：组名是二级标题（比正文大），组与组之间留 40 像素
 */
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { useTheme, isBuiltinTheme, type BuiltinTheme, type ThemeFallbackReason, type ThemeStatus } from "@/hooks/use-theme";
import { invokeCommand } from "@/hooks/use-invoke";
import { listSessionPlugins } from "@/features/session-kernel/plugins/registry";
import { subscribeComposed, composedReady, composedVersion } from "@/features/session-kernel/capabilities/composition/loader";
import { cn } from "@/lib/utils";
import { Check, Copy, Pencil, Plus, Trash2, TriangleAlert } from "lucide-react";
import { SectionTitle } from "@/components/ui/section-title";
import { SectionHeaderRow } from "@/components/ui/section-header-row";
import { Skeleton } from "@/components/ui/skeleton";
import { userFacingError } from "@/lib/user-facing-error";
import { useTranslation } from "react-i18next";
import { PluginThemeWizard } from "./plugin-theme-wizard";
import { parseThemeFile, type ThemeDuplicateSource, type ThemeEditTarget } from "@/features/theme/theme-edit";
import { builtinBaseVars } from "@/features/theme/builtin-bases";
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
        <div className="mb-2 flex items-center justify-between gap-2 pr-14">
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

/**
 * 「用户选的主题没生效」的人话：三种原因各说各的（v0.10.1 需求1 D-4 三态；v0.10.1 评审 ④⑤）。
 * 以前只有「已禁用」在界面上说得清。
 */
function fallbackReasonText(
  t: ReturnType<typeof useTranslation>["t"],
  reason: ThemeFallbackReason,
  to: BuiltinTheme,
  id: string,
): string {
  const theme = t(`theme.${to}`);
  if (reason === "disabled") return t("theme.fallbackTo", { theme });
  if (reason === "load-failed") return t("theme.fallbackLoadFailed", { theme });
  return t("theme.missingTheme", { id, theme });
}

/** 已安装的主题插件那张卡：预览读它的样式表，量它自己带来的对比度问题。 */
function PluginThemeCard({ plugin, css, selected, status, enabled, busy, onSelect, onEnable, onEdit, onDuplicate, onDelete }: {
  plugin: { id: string; displayNameFallback: string; theme: { base: string } };
  css: string | null;
  selected: boolean;
  status: ThemeStatus;
  /** null = 还不知道启没启用（不把「还不知道」当成「已禁用」）。 */
  enabled: boolean | null;
  busy: boolean;
  onSelect: () => void;
  onEnable: () => void;
  /** 编辑这套配色（v0.10.3 需求11）；不给（随包示范主题）就不传。 */
  onEdit?: () => void;
  /** 复制一份（v0.10.3 需求11）：所有主题卡都给（内置档也在内）。 */
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const introduced = useThemeContrast(plugin.id, plugin.theme.base, css);
  const contrastTitle = introduced.length > 0 ? contrastSummaryText(t, introduced) : undefined;
  // 「这一张卡不可选」有两个来源，谁说它被禁用了都算：这一页自己读的启用清单（没选中的主题只有它知道），
  // 和装载器对「用户选的那个主题」的回报。装载器已经说它被禁用了，清单还没读到（或者还是旧值、写着启用）
  // 的时候也得置灰——不能等第二份确认（2026-12-10 真机回归 TH-3：卡上已经写着「已禁用，当前回落到暗色」，
  // 卡却还能点）。
  const loaderSaysDisabled = selected && status.state === "fallback" && status.reason === "disabled";
  const disabled = enabled === false || loaderSaysDisabled;
  const enableButton = (
    <button type="button" data-theme-enable={plugin.id} onClick={onEnable} disabled={busy} className={ENABLE_BUTTON_CLASS}>
      {t("theme.enableTheme")}
    </button>
  );
  let footer: ReactNode;
  if (selected && status.state === "fallback") {
    // 用户选的就是它、它没生效：按装载器的判定说清楚是哪一种原因、现在看的是哪一档。
    // 三种原因（已禁用 / 读不出来 / 找不到）在卡上都说得清——以前只有「已禁用」有说明，读失败时卡上
    // 照样打勾、一个字不写（v0.10.1 评审 ④）。判定只认装载器的回报（status），不拿这一页另读的
    //「启没启用」去猜；被禁用的那一种给一键启用。
    footer = (
      <span className="flex flex-wrap items-center justify-between gap-2" data-theme-card-fallback={status.reason}>
        <span className="text-muted-foreground">{fallbackReasonText(t, status.reason, status.to, plugin.id)}</span>
        {status.reason === "disabled" && enableButton}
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
    // 需求27 批次03：装载期画小骨架条（形状占位），不再写「装载中…」文字
    footer = (
      <span className="flex items-center" data-theme-card-loading="">
        <Skeleton className="h-3 w-16 rounded-md" />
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
        plugin.id === UNDELETABLE_THEME && !onEdit ? undefined : (
          // 右上角的操作钮组（v0.10.3 需求11）：编辑给「我的配色」里自己建的主题；随包的示范主题不给
          <div className="absolute right-1.5 top-1.5 flex gap-0.5">
            {onEdit && plugin.id !== UNDELETABLE_THEME && (
              <button
                type="button"
                onClick={onEdit}
                title={t("theme.cardEdit")}
                aria-label={t("theme.cardEdit")}
                className="rounded p-1 text-muted-foreground/0 transition-colors hover:bg-hover hover:text-muted-foreground group-hover:text-muted-foreground/50"
              >
                <Pencil className="h-3 w-3" />
              </button>
            )}
            <button
              type="button"
              onClick={onDuplicate}
              title={t("theme.cardDuplicate")}
              aria-label={t("theme.cardDuplicate")}
              className="rounded p-1 text-muted-foreground/0 transition-colors hover:bg-hover hover:text-muted-foreground group-hover:text-muted-foreground/50"
            >
              <Copy className="h-3 w-3" />
            </button>
            {plugin.id !== UNDELETABLE_THEME && (
              <button
                type="button"
                onClick={onDelete}
                title={t("theme.deleteColor")}
                className="rounded p-1 text-muted-foreground/0 transition-colors hover:bg-destructive/10 hover:text-(--state-err-ink) group-hover:text-muted-foreground/50"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            )}
          </div>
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
        <p className="mt-1.5 text-xs text-(--state-err-ink)" data-density-error="" role="alert">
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
  /** 向导的三种打开方式（v0.10.3 需求11）：新建；带着现值编辑某一套。 */
  const [wizard, setWizard] = useState<
    null | { kind: "create" } | { kind: "edit"; target: ThemeEditTarget } | { kind: "duplicate"; source: ThemeDuplicateSource }
  >(null);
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
  // 组合清单读回来了没有：没回来之前「我的配色」有几张卡还不知道——画占位，不下「还没有自定义配色」的结论
  //（同 D9 丙的规矩；v0.10.1 评审 ㉒）。上面订阅着清单的版本号，读回来那一刻这一页会重画
  const composedIsReady = composedReady();
  /** 装载器回报「用户选的那个主题找不到」时要说的那一句（它被删了、目录没了，列表里没有它的卡）；别的情况是 null。 */
  const missingThemeLine =
    !isBuiltinTheme(preference) && status.state === "fallback" && status.reason === "missing"
      ? fallbackReasonText(t, "missing", status.to, preference)
      : null;

  const deleteTheme = async (id: string) => {
    try {
      await invokeCommand("composed_plugin_delete", { id });
      setRefreshKey((k) => k + 1);
    } catch (e) {
      setError(userFacingError(e));
    }
  };

  /** 编辑这套配色：带着 id / 显示名 / 基座打开弹层，现值由弹层自己读样式表回填（需求11）。 */
  const openEdit = (plugin: { id: string; displayNameFallback: string; theme?: { base: string } }) => {
    setError(null);
    setWizard({ kind: "edit", target: { id: plugin.id, name: plugin.displayNameFallback, base: plugin.theme?.base === "light" ? "light" : "dark" } });
  };

  /** 复制一份（需求11）：读它的样式表、以现值为模板交给弹层，名字带「副本」；背景图不带（代定 E(需求11)-1）。 */
  const duplicateTheme = async (plugin: { id: string; displayNameFallback: string; theme?: { base: string } }) => {
    setError(null);
    try {
      const file = await invokeCommand<{ content: string }>("plugin_read_file", { pluginId: plugin.id, file: "theme.css" });
      const parsed = parseThemeFile(file.content);
      setWizard({
        kind: "duplicate",
        source: {
          name: t("theme.duplicateName", { name: plugin.displayNameFallback }),
          base: plugin.theme?.base === "light" ? "light" : "dark",
          vars: { ...parsed.vars, ...parsed.extraVars },
          customCss: parsed.customCss,
        },
      });
    } catch (e) {
      setError(t("theme.editFailed", { reason: userFacingError(e) }));
    }
  };

  /** 复制内置档（需求11）：基座变量经探针从样式表现读（index.css 是唯一事实源），不手抄第二份常量表。 */
  const duplicateBuiltin = (key: typeof SYSTEM_THEMES[number]) => {
    setError(null);
    setWizard({
      kind: "duplicate",
      source: {
        name: t("theme.duplicateName", { name: t(`theme.${key}`) }),
        base: key === "dark" ? "dark" : "light",
        vars: builtinBaseVars(key) as Record<string, string>,
      },
    });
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

      {/* 选的那个主题已经不在了：没有一张卡是它、哪儿都不打勾——在这里说清楚现在看的是哪一档（v0.10.1 评审 ⑤）。
          只认装载器的判定：组合清单还没装载完它不判「找不到」，启动那一下不会闪这一句 */}
      {missingThemeLine && (
        // output 本来就是「状态消息」这一种元素（读屏会念出来），不用再标角色
        <output data-theme-missing="" className="block text-xs text-[var(--state-warn-ink)]">
          {missingThemeLine}
        </output>
      )}

      {/* 系统配色 */}
      <div>
        <SectionTitle>{t("theme.systemColors")}</SectionTitle>
        <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(160px,1fr))]">
          {SYSTEM_THEMES.map((key) => (
            <div key={key} className="group">
              <ThemeCard
                key={key}
                name={t(`theme.${key}`)}
                selected={preference === key}
                onSelect={() => setTheme(key)}
                preview={{ kind: "builtin", theme: key }}
                trailing={
                  // 需求11：内置档没有「编辑」，只有「复制一份」——想在其基础上改就复制一份再改（确认55）
                  <div className="absolute right-1.5 top-1.5 flex gap-0.5">
                    <button
                      type="button"
                      onClick={() => duplicateBuiltin(key)}
                      title={t("theme.cardDuplicate")}
                      aria-label={t("theme.cardDuplicate")}
                      className="rounded p-1 text-muted-foreground/0 transition-colors hover:bg-hover hover:text-muted-foreground group-hover:text-muted-foreground/50"
                    >
                      <Copy className="h-3 w-3" />
                    </button>
                  </div>
                }
              />
            </div>
          ))}
        </div>
      </div>

      {/* 我的配色 */}
      <div>
        {/* v0.10.3 需求17：区块标题行共用件——主操作（新增配色）紧跟标题，不再两端对齐 */}
        <SectionHeaderRow
          heading={<SectionTitle className="mb-0">{t("theme.myColors")}</SectionTitle>}
          actions={
            <button type="button" onClick={() => setWizard({ kind: "create" })}
              className="flex items-center gap-1 rounded-md border border-primary/40 bg-primary/5 px-2.5 py-1 text-xs text-primary-ink hover:bg-primary/10">
              <Plus className="h-3.5 w-3.5" />
              {t("theme.addColor")}
            </button>
          }
        />
        {(error || saveError) && (
          <p className="mb-2 text-xs text-(--state-err-ink)" role="alert" data-appearance-error="">
            {error ?? saveError}
          </p>
        )}
        {!composedIsReady ? (
          // 清单还没读回来：画占位（同密度、字号那一页读回来之前的样子）
          <div
            className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(160px,1fr))]"
            data-my-colors-loading=""
            role="status"
            aria-busy="true"
            aria-label={t("common.loading")}
          >
            <Skeleton className="h-[132px]" />
            <Skeleton className="h-[132px]" />
          </div>
        ) : pluginThemes.length > 0 ? (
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
                    onEdit={() => openEdit(plugin)}
                    onDuplicate={() => void duplicateTheme(plugin)}
                    onDelete={() => void deleteTheme(plugin.id)}
                  />
                </div>
              );
            })}
          </div>
        ) : (
          <div className="rounded-lg border border-dashed border-l1 p-6 text-center">
            <p className="text-xs text-muted-foreground">{t("theme.noCustomColors")}</p>
            <button type="button" onClick={() => setWizard({ kind: "create" })}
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

      {/* 主题编辑器（新建 / 编辑 / 复制同一企弹层；编辑带着现值打开、保存覆盖原主题——需求11） */}
      <PluginThemeWizard
        open={wizard !== null}
        onOpenChange={(o) => { if (!o) setWizard(null); }}
        onCreated={() => setRefreshKey((k) => k + 1)}
        editTarget={wizard?.kind === "edit" ? wizard.target : null}
        duplicateSource={wizard?.kind === "duplicate" ? wizard.source : null}
        existingIds={pluginThemes.map((p) => p.id)}
      />
    </div>
  );
}
