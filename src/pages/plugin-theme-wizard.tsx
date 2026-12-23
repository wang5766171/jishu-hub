/**
 * 主题向导（需求14 补齐；v0.10.1 需求1 D 部分重做）——不写代码就能做出一套完整的自定义主题。
 *
 * 两条路径：默认路径是 seed——选明暗和一个强调色（底色染色可选），派生器给出整张映射表
 * （derive.ts）；想自己调的走「高级」，直接改契约里的任何一个变量（字段表读 contract.ts）。
 * 预览是真实的主题子树（theme-preview.tsx），注入的样式表和保存下来的是同一段文本；不达标的对标红并给建议值。
 * 背景图是主题插件自己的资产；自定义 CSS 追加在样式表后面。
 *
 * 字号页签没有了（D-6）：字号是全局外观偏好，不随主题走——在「排版」页（typography-page.tsx）。
 */
import { useMemo, useRef, useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { UniModal } from "@/components/ui/uni-modal";
import { Button } from "@/components/ui/button";
import { invokeCommand } from "@/hooks/use-invoke";
import { userFacingError } from "@/lib/user-facing-error";
import { Check, Loader2, Image as ImageIcon, Code2, Upload, Trash2, SlidersHorizontal, Palette } from "lucide-react";
import { cn } from "@/lib/utils";
import { slugify } from "./plugin-wizard-utils";
import { THEME_CONTRACT_VERSION, buildThemeRule, isSafeThemeValue, type ThemeToken } from "@/features/theme/contract";
import { applyOverrides, deriveTheme, type ThemeMode, type ThemeSeed } from "@/features/theme/derive";
import { ON_FILL, evaluateContrast, type ContrastReport, type ContrastResult } from "@/features/theme/contrast";
import { ThemePreview } from "@/features/theme/theme-preview";
import { ContrastNotice } from "@/features/theme/contrast-list";
import { AdvancedEditor, type ThemeOverrides } from "@/features/theme/advanced-editor";
import { DEFAULT_SEED, PRESETS, backgroundLines, type BgFit } from "@/features/theme/wizard-presets";
import { parseThemeFile, draftFromVars, conflictsWith, type ThemeEditTarget, type ThemeDuplicateSource } from "@/features/theme/theme-edit";
import { devLog } from "@/lib/dev-log";
import { convertFileSrc } from "@tauri-apps/api/core";

type Tab = "colors" | "advanced" | "bg" | "css";

interface Draft {
  name: string;
  mode: ThemeMode;
  accent: string;
  tint: number;
  /** 高级路径上手改过的变量（只存改过的；换了 seed 派生表整张重算，手改的也留着——E220）。 */
  overrides: ThemeOverrides;
  /** dataUrl 是新选的图；null 表示「盘上已有的图没读进来」（编辑回填：保存时不重传，css 照写文件记号）。 */
  bgImage: { name: string; dataUrl: string | null } | null;
  bgFit: BgFit;
  /** 0 ~ 1 背景图不透明度（叠在底色上） */
  bgOpacity: number;
  customCss: string;
  /** 编辑回填时主题块里的契约外变量（手改样式表加的）：保存时原样带回，不悄悄丢（需求11）。 */
  extraVars: Record<string, string>;
}

/** 预览子树专用的主题 id：不碰正在生效的同名主题（改一个已经在用的主题时，向导里的每一次改动 otherwise 会直接改到界面上）。 */
const PREVIEW_ID = "jishu-theme-draft";

function initialDraft(): Draft {
  return {
    name: "",
    mode: DEFAULT_SEED.mode,
    accent: DEFAULT_SEED.accent,
    tint: DEFAULT_SEED.tint ?? 0.5,
    overrides: {},
    bgImage: null,
    bgFit: "cover",
    bgOpacity: 0.3,
    customCss: "",
    extraVars: {},
  };
}

/** 已有背景图的显示地址：插件目录里的资产经 asset 协议（img-src CSP 已含）；没有 Tauri 桥的环境（单测）返回空。 */
function assetUrlOf(dir: string | null, name: string | null): string {
  if (!dir || !name) return "";
  try {
    return convertFileSrc(`${dir.replace(/\\/g, "/")}/${name}`);
  } catch {
    return "";
  }
}

/** 该由哪个变量负责的问题：不达标的记在建议改的那个变量上（「实心底上的字」记在底上）；
 *  判不了的记在用不了的那个值的变量上。 */
function issuesByToken(report: ContrastReport): Map<ThemeToken, ContrastResult[]> {
  const map = new Map<ThemeToken, ContrastResult[]>();
  for (const result of report.results) {
    const token =
      result.status === "fail"
        ? (result.suggestion?.token ?? (result.check.fg === ON_FILL ? result.check.bg : result.check.fg))
        : result.unknown?.token;
    if (token) map.set(token as ThemeToken, [...(map.get(token as ThemeToken) ?? []), result]);
  }
  return map;
}

const TABS: ReadonlyArray<{ key: Tab; icon: typeof Palette; labelKey: string }> = [
  { key: "colors", icon: Palette, labelKey: "theme.wiz.tabSeed" },
  { key: "advanced", icon: SlidersHorizontal, labelKey: "theme.wiz.tabAdvanced" },
  { key: "bg", icon: ImageIcon, labelKey: "theme.wiz.tabBg" },
  { key: "css", icon: Code2, labelKey: "theme.wiz.tabCss" },
];

export function PluginThemeWizard({ open, onOpenChange, onCreated, editTarget, duplicateSource, existingIds = [] }: {
  open: boolean; onOpenChange: (o: boolean) => void; onCreated: () => void;
  /** 编辑模式（v0.10.3 需求11）：带着这套主题的现值打开、保存覆盖原主题（还是同一个主题）。
   *  给了它，名称、明暗、颜色、背景图、自定义 CSS 都回现值；改名只改显示名（id 固定）。 */
  editTarget?: ThemeEditTarget | null;
  /** 复制一份（v0.10.3 需求11）：以现有主题为模板新建——外观页把现值读好后交进来，
   *  名称已带上「副本」；id 走新建逻辑（存出来是新的主题，原主题不动）。 */
  duplicateSource?: ThemeDuplicateSource | null;
  /** 已装主题的 id 清单（新建撞名检查用，验收 9）：新 id 撞上任何一个都先提示，不悄悄盖掉（含盖掉午夜蓝的那条路）。 */
  existingIds?: ReadonlyArray<string>;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<Draft>(initialDraft);
  const [tab, setTab] = useState<Tab>("colors");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  /** 新建撞名提示：目标 id 已在清单里，等人选「换名」还是「覆盖」（验收 9；null = 没撞）。 */
  const [conflict, setConflict] = useState<string | null>(null);
  /** 编辑模式读回填时插件目录（背景图展示地址从这推导）；非编辑模式是 null。 */
  const [editDir, setEditDir] = useState<string | null>(null);
  /** 已为哪个主题回填过（弹层重开换目标时重读）。 */
  const loadedFor = useRef<string | null>(null);

  // 编辑模式：打开时读主题样式表原文、回填现值（需求11；读失败在弹层里说原因，不默默空白）。
  useEffect(() => {
    if (!open || !editTarget) return;
    if (loadedFor.current === editTarget.id) return;
    loadedFor.current = editTarget.id;
    void (async () => {
      try {
        const file = await invokeCommand<{ path: string; content: string }>("plugin_read_file", { pluginId: editTarget.id, file: "theme.css" });
        const parsed = parseThemeFile(file.content);
        const { accent, tint, overrides } = draftFromVars(parsed.vars, editTarget.base);
        setEditDir(file.path.replace(/[\\/][^\\/]+$/, ""));
        setDraft({
          name: editTarget.name,
          mode: editTarget.base,
          accent,
          tint,
          overrides,
          bgImage: parsed.bgImageName ? { name: parsed.bgImageName, dataUrl: null } : null,
          bgFit: parsed.bgFit,
          bgOpacity: parsed.bgOpacity,
          customCss: parsed.customCss,
          extraVars: parsed.extraVars,
        });
        devLog("capability", `[theme-edit] 回填完成: ${editTarget.id}`, {
          overridden: Object.keys(overrides).length,
          extraVars: Object.keys(parsed.extraVars).length,
          bgImage: parsed.bgImageName ?? null,
        });
      } catch (e) {
        loadedFor.current = null;
        setError(userFacingError(e));
        devLog("capability", `[theme-edit] 回填失败: ${editTarget.id}`, { error: String(e).slice(0, 160) });
      }
    })();
  }, [open, editTarget]);

  // 复制一份：模板的现值外观页已读好（用户主题读样式表、内置档探针读基座），同步预填（需求11）。
  useEffect(() => {
    if (!open || !duplicateSource || editTarget) return;
    const key = `dup:${duplicateSource.name}`;
    if (loadedFor.current === key) return;
    loadedFor.current = key;
    const { accent, tint, overrides } = draftFromVars(duplicateSource.vars, duplicateSource.base);
    setDraft({
      name: duplicateSource.name,
      mode: duplicateSource.base,
      accent,
      tint,
      overrides,
      // 背景图不带（代定 E(需求11)-1）：图在原插件目录里，副本是新目录、没有那个文件
      bgImage: null,
      bgFit: "cover",
      bgOpacity: 0.3,
      customCss: duplicateSource.customCss ?? "",
      extraVars: {},
    });
    devLog("capability", `[theme-edit] 复制模板预填: ${duplicateSource.name}`, {
      overridden: Object.keys(overrides).length,
      base: duplicateSource.base,
    });
  }, [open, duplicateSource, editTarget]);

  const id = useMemo(() => {
    // 编辑模式：主题自己的标识不动（改名只改显示名，确认56；覆盖保存的就是原主题）。
    if (editTarget) return editTarget.id;
    const slug = slugify(draft.name.trim() || "my-theme", "my-theme").replace(/[^a-zA-Z0-9-]/g, "");
    return `session.theme-${slug || Date.now().toString(36)}`;
  }, [draft.name, editTarget]);

  const derived = useMemo(
    () => deriveTheme({ mode: draft.mode, accent: draft.accent, tint: draft.tint }),
    [draft.mode, draft.accent, draft.tint],
  );
  // 手改里能写进样式表的才并进预览和保存的那张表（还认不出的值不并进去，预览不跟着坏）
  const vars = useMemo(
    () =>
      applyOverrides(
        derived,
        Object.fromEntries(Object.entries(draft.overrides).filter(([, v]) => isSafeThemeValue(v ?? ""))) as ThemeOverrides,
      ),
    [derived, draft.overrides],
  );
  // 门禁对着「人填的那张表」判：手填的值照原样放进去，哪怕还认不出——这样认不出的值连累的那几对会如实记成
  //「判不了」。要是拿下面那张并过的表去判，认不出的值被挡在外面、判的是派生值，向导就会写着「每一对都够看」
  //（v0.10.1 评审 P1）。纯计算，不改任何东西；不让保存另由下面的校验拦。
  const report = useMemo(
    () => evaluateContrast(applyOverrides(derived, draft.overrides) as Record<string, string>),
    [derived, draft.overrides],
  );
  const invalidCount = Object.values(draft.overrides).filter((v) => !isSafeThemeValue(v ?? "")).length;
  const withImage = Boolean(draft.bgImage);
  // 有背景图时全局底色改成透明——否则子元素不透明的底会把根元素上的背景图整个盖住
  const finalVars = { ...vars, ...(withImage ? { "--color-background": "transparent" } : {}) } as Record<string, string>;
  // 预览和保存写的是同一段文本，只有两处不同：主题 id（预览不碰正在生效的同名主题）和图片地址
  //（预览用刚选的那张，保存写资产记号 @file:，装载时再展开）
  const previewCss = buildThemeRule(
    PREVIEW_ID,
    finalVars,
    withImage ? backgroundLines(`url("${draft.bgImage?.dataUrl ?? ""}")`, draft.bgFit, draft.bgOpacity) : [],
  );
  const cssText = [
    buildThemeRule(
      id,
      // 契约外变量（手改样式表加的）原样带回主题块：编辑不悄悄丢东西（需求11）
      { ...finalVars, ...draft.extraVars },
      withImage ? backgroundLines(`url(@file:${draft.bgImage?.name ?? ""})`, draft.bgFit, draft.bgOpacity) : [],
    ),
    ...(draft.customCss.trim() ? ["", "/* 自定义 CSS */", draft.customCss.trim()] : []),
  ].join("\n");
  const tomlText = [
    "[plugin]", `id = "${id}"`, `name = ${JSON.stringify(draft.name.trim())}`,
    `description = ${JSON.stringify(t("plugins.wiz.themeWindowTitle"))}`, 'kind = "session-composed"', 'category = "appearance"', 'form = "theme"',
    "", "[theme]", 'css = "@file:theme.css"', `base = "${draft.mode}"`,
    `preview = ["${derived["--color-background"]}", "${derived["--color-layer-1"]}", "${vars["--color-primary"]}"]`,
    `contract = ${THEME_CONTRACT_VERSION}`,
    "", "[render]", 'mount = "app-theme"',
  ].join("\n");

  const applySeed = (patch: Partial<ThemeSeed>) =>
    // 换了 seed（明暗 / 强调色 / 染色 / 预设）：派生表整张重算，但只重算没手改的那几格——
    // 手改过的原样留着（决策清单 E220），高级页签上「手改」的标记和「恢复派生值」照旧
    setDraft((prev) => ({ ...prev, ...patch }));

  const setOverride = (token: ThemeToken, value: string | null) =>
    setDraft((prev) => {
      const next = { ...prev.overrides };
      if (value === null || !value.trim() || value.trim() === derived[token]) delete next[token];
      else next[token] = value;
      return { ...prev, overrides: next };
    });

  const save = async (opts?: { force?: boolean }) => {
    if (!draft.name.trim()) { setError(t("theme.wiz.nameRequired")); return; }
    if (invalidCount > 0) { setError(t("theme.wiz.invalidValues", { count: invalidCount })); return; }
    // 新建撞名闸（验收 9）：目标 id 已在清单里——先提示「换名还是覆盖」，不悄悄盖掉；
    // 编辑模式不改 id，没有撞名一说；「覆盖它」确认后才真的盖（含盖掉随包的「午夜蓝」）。
    if (!editTarget && !opts?.force && conflictsWith(existingIds, id)) {
      setConflict(id);
      devLog("capability", `[theme-edit] 新建撞名拦截: ${id}`, { id, name: draft.name.trim() });
      return;
    }
    if (conflict) devLog("capability", `[theme-edit] 撞名后选择覆盖: ${id}`);
    setConflict(null);
    setSaving(true); setError(null);
    try {
      // 保存顺序：TOML（建目录）→ 图片 → CSS（最后写，触发 loader 重载时图片已在位）。
      // 编辑模式存的就是原 id：覆盖原主题（还是同一个主题），正在用的由 plugins-changed 当场换新样子。
      await invokeCommand("composed_plugin_save", { id, toml: tomlText });
      // 只有新选的图（有 dataUrl）才重传；编辑里没动过的图还在插件目录里，css 照写文件记号。
      if (draft.bgImage?.dataUrl) {
        const base64 = draft.bgImage.dataUrl.split(",")[1];
        await invokeCommand("plugin_save_theme_asset", { pluginId: id, fileName: draft.bgImage.name, base64 });
      }
      await invokeCommand("plugin_write_theme_css", { pluginId: id, css: cssText });
      devLog("capability", editTarget ? `[theme-edit] 覆盖保存完成: ${id}` : `[theme-edit] 新建完成: ${id}`,
        { id, mode: draft.mode, cssBytes: cssText.length, renamed: editTarget ? draft.name.trim() !== editTarget.name : false });
      setDone(true); onCreated();
    } catch (e) { setError(userFacingError(e)); }
    finally { setSaving(false); }
  };

  const pickImage = () => fileRef.current?.click();
  const onImagePicked = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setDraft((prev) => ({ ...prev, bgImage: { name: file.name, dataUrl: reader.result as string } }));
    reader.readAsDataURL(file);
  };

  if (!open) return null;

  return (
    <UniModal open={open} onClose={() => onOpenChange(false)} className="w-[min(940px,96vw)] max-h-[90vh]" label={t(editTarget ? "theme.wiz.editWindowTitle" : "plugins.wiz.themeWindowTitle")}>
      <div className="min-h-0 flex-1 overflow-y-auto p-5">
        {done ? (
          <div className="flex flex-col items-center gap-4 py-10">
            <Check className="h-12 w-12 text-primary-ink" />
            <div className="text-sm font-medium">{t(editTarget ? "theme.wiz.saved" : "theme.wiz.created", { name: draft.name.trim() })}</div>
            <p className="text-xs text-muted-foreground">{t(editTarget ? "theme.wiz.savedHint" : "theme.wiz.createdHint")}</p>
            <Button onClick={() => { setDone(false); onOpenChange(false); }}>{t("theme.wiz.gotIt")}</Button>
          </div>
        ) : (
          <div className="space-y-3">
            {/* 名称 + 明暗 */}
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-[180px] flex-1">
                <label htmlFor="theme-wizard-name" className="text-xs text-muted-foreground">{t("theme.wiz.nameLabel")} *</label>
                <input
                  id="theme-wizard-name"
                  value={draft.name}
                  onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
                  placeholder={t("theme.wiz.namePlaceholder")}
                  className={INPUT_CLASS}
                />
              </div>
              <div className="flex flex-col gap-1">
                <span className="text-xs text-muted-foreground">{t("theme.wiz.modeTitle")}</span>
                <div className="flex gap-1" role="group" aria-label={t("theme.wiz.modeTitle")}>
                  {(["dark", "light"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={draft.mode === mode}
                      onClick={() => applySeed({ mode })}
                      className={cn(SEGMENT_CLASS, draft.mode === mode && SEGMENT_ON_CLASS)}
                    >
                      {t(mode === "dark" ? "theme.wiz.modeDark" : "theme.wiz.modeLight")}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* 预设：从一个样子开始 */}
            <div>
              <div className="mb-1.5 text-xs text-muted-foreground">{t("theme.wiz.presets")}</div>
              <div className="flex flex-wrap gap-2">
                {PRESETS.map((preset) => {
                  const active = preset.seed.mode === draft.mode && preset.seed.accent === draft.accent && (preset.seed.tint ?? 0.5) === draft.tint;
                  return (
                    <button
                      key={preset.key}
                      type="button"
                      aria-pressed={active}
                      aria-label={t(`theme.wiz.preset.${preset.key}`)}
                      onClick={() => applySeed(preset.seed)}
                      className={cn("rounded-md p-0.5 transition-fast hover:bg-hover", active && "bg-hover")}
                    >
                      <ThemePreview
                        size="thumb"
                        spec={{ kind: "draft", id: `jishu-theme-preset-${preset.key}`, base: preset.seed.mode, css: buildThemeRule(`jishu-theme-preset-${preset.key}`, deriveTheme(preset.seed) as Record<string, string>) }}
                      />
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 页签 */}
            <div className="flex gap-1 border-b border-l1 pb-2" role="tablist">
              {TABS.map(({ key, icon: Icon, labelKey }) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={tab === key}
                  onClick={() => setTab(key)}
                  className={cn("flex items-center gap-1 rounded-md px-3 py-1.5 text-xs transition-fast", tab === key ? "bg-active text-foreground" : "text-muted-foreground hover:bg-hover hover:text-foreground")}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {t(labelKey)}
                </button>
              ))}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_320px]">
              {/* 左：编辑区 */}
              <div className="min-h-[300px] min-w-0 rounded-lg border border-l1 p-3" role="tabpanel">
                {tab === "colors" && (
                  <div className="space-y-4 py-2">
                    {editTarget && (
                      // 需求11（01 核查 1）：强调色 / 染色是从这套配色反推的——动之前把「会重新派生」说明白
                      <p data-theme-seed-derive-hint="" className="rounded-md bg-hover px-3 py-2 text-2xs text-muted-foreground">
                        {t("theme.wiz.seedDeriveHint")}
                      </p>
                    )}
                    <div>
                      <div className="mb-1.5 text-xs text-muted-foreground">{t("theme.wiz.accent")}</div>
                      <div className="flex items-center gap-2">
                        <input
                          type="color"
                          aria-label={t("theme.wiz.accent")}
                          value={draft.accent}
                          onChange={(e) => applySeed({ accent: e.target.value })}
                          className="h-8 w-12 shrink-0 cursor-pointer rounded border border-l2 bg-transparent"
                        />
                        <code className="font-mono text-xs text-muted-foreground">{draft.accent}</code>
                      </div>
                    </div>
                    <div>
                      <div className="mb-1.5 text-xs text-muted-foreground">{t("theme.wiz.tint")}</div>
                      <input
                        type="range"
                        aria-label={t("theme.wiz.tint")}
                        min={0}
                        max={1}
                        step={0.05}
                        value={draft.tint}
                        onChange={(e) => applySeed({ tint: Number(e.target.value) })}
                        className="w-full max-w-xs"
                      />
                      <div className="mt-1 flex max-w-xs justify-between text-2xs text-muted-foreground">
                        <span>{t("theme.wiz.tintNone")}</span>
                        <span>{t("theme.wiz.tintFull")}</span>
                      </div>
                    </div>
                  </div>
                )}
                {tab === "advanced" && (
                  <AdvancedEditor
                    derived={derived}
                    vars={vars}
                    overrides={draft.overrides}
                    issues={issuesByToken(report)}
                    onChange={setOverride}
                  />
                )}
                {tab === "bg" && (
                  <div className="space-y-3">
                    <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={onImagePicked} />
                    {draft.bgImage ? (
                      <div className="space-y-2">
                        <div className="flex items-center gap-2">
                          <img src={(draft.bgImage.dataUrl || assetUrlOf(editDir, draft.bgImage.name)) || undefined} alt="" className="h-16 w-24 rounded-md object-cover" />
                          <div className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{draft.bgImage.name}</div>
                          <Button
                            variant="outline"
                            size="icon"
                            className="h-7 w-7"
                            title={t("theme.wiz.removeImage")}
                            aria-label={t("theme.wiz.removeImage")}
                            onClick={() => setDraft((prev) => ({ ...prev, bgImage: null }))}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                        <div>
                          <div className="text-xs text-muted-foreground">{t("theme.wiz.imageFit")}</div>
                          <div className="mt-1 flex gap-1" role="group" aria-label={t("theme.wiz.imageFit")}>
                            {(["cover", "contain", "repeat"] as const).map((fit) => (
                              <button
                                key={fit}
                                type="button"
                                aria-pressed={draft.bgFit === fit}
                                onClick={() => setDraft((prev) => ({ ...prev, bgFit: fit }))}
                                className={cn(SEGMENT_CLASS, draft.bgFit === fit && SEGMENT_ON_CLASS)}
                              >
                                {t(fit === "cover" ? "theme.wiz.fitCover" : fit === "contain" ? "theme.wiz.fitContain" : "theme.wiz.fitRepeat")}
                              </button>
                            ))}
                          </div>
                        </div>
                        <div>
                          <div id="theme-wizard-bg-opacity" className="text-xs text-muted-foreground">{t("theme.wiz.imageOpacity", { value: Math.round(draft.bgOpacity * 100) })}</div>
                          <input
                            type="range"
                            aria-labelledby="theme-wizard-bg-opacity"
                            min={0.05}
                            max={1}
                            step={0.05}
                            value={draft.bgOpacity}
                            onChange={(e) => setDraft((prev) => ({ ...prev, bgOpacity: Number(e.target.value) }))}
                            className="mt-1 w-full max-w-xs"
                          />
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={pickImage}
                        className="flex h-28 w-full flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-l2 text-muted-foreground transition-fast hover:border-l3 hover:bg-hover"
                      >
                        <Upload className="h-6 w-6" />
                        <span className="text-xs">{t("theme.wiz.pickImage")}</span>
                        <span className="text-2xs">{t("theme.wiz.imageTypes")}</span>
                      </button>
                    )}
                  </div>
                )}
                {tab === "css" && (
                  <div className="space-y-2">
                    <div className="text-xs text-muted-foreground">{t("theme.wiz.cssHint")}</div>
                    <textarea
                      value={draft.customCss}
                      onChange={(e) => setDraft((prev) => ({ ...prev, customCss: e.target.value }))}
                      rows={10}
                      spellCheck={false}
                      aria-label={t("theme.wiz.tabCss")}
                      className="w-full rounded-md border border-input bg-background p-2 font-mono text-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
                    />
                  </div>
                )}
              </div>

              {/* 右：真实子树的实时预览 + 对比度 */}
              <div className="space-y-2">
                <div className="text-xs font-semibold">{t("theme.wiz.livePreview")}</div>
                <ThemePreview
                  size="full"
                  spec={{ kind: "draft", id: PREVIEW_ID, base: draft.mode, css: previewCss }}
                />
                <ContrastNotice report={report} onApplySuggestion={(token, value) => setOverride(token as ThemeToken, value)} />
              </div>
            </div>

            {conflict && (
              // 撞名确认条（弹层内嵌，不再叠一层弹窗）：换名两套都在，覆盖才真的盖
              <div
                role="alertdialog"
                aria-label={t("theme.wiz.nameConflictTitle")}
                data-theme-name-conflict=""
                className="rounded-md border border-(--state-warn-ink)/40 bg-(--state-warn-ink)/5 px-3 py-2 text-xs text-foreground"
              >
                <p>{t("theme.wiz.nameConflict", { id: conflict })}</p>
                <div className="mt-2 flex gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setConflict(null);
                      devLog("capability", `[theme-edit] 撞名后选择换名: ${conflict}`);
                      (document.getElementById("theme-wizard-name") as HTMLInputElement | null)?.focus();
                    }}
                  >
                    {t("theme.wiz.conflictRename")}
                  </Button>
                  <Button size="sm" onClick={() => void save({ force: true })}>{t("theme.wiz.conflictOverwrite")}</Button>
                </div>
              </div>
            )}
            {error && (
              <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-(--state-err-ink)">
                {error}
              </div>
            )}
            <div className="flex items-center justify-between">
              <code className="text-2xs text-muted-foreground">{id}</code>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>{t("common.cancel")}</Button>
                <Button size="sm" disabled={saving || !draft.name.trim()} onClick={() => void save()}>
                  {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                  <span className="ml-1">{t(editTarget ? "theme.wiz.saveEdits" : "plugins.wiz.saveAndInstall")}</span>
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    </UniModal>
  );
}

const INPUT_CLASS =
  "mt-1 h-(--control-h-md) w-full rounded-md border border-input bg-background px-3 py-1 text-sm outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50";
const SEGMENT_CLASS =
  "h-(--control-h-sm) rounded-md border border-l2 px-3 text-xs text-muted-foreground transition-fast hover:bg-hover";
const SEGMENT_ON_CLASS = "border-primary bg-active text-foreground";
