/**
 * 插件详情/编辑模态（v0.9.3 需求12 P1 返工：用户交互裁决——卡片上直接给
 * 「详情/编辑」按钮而非点卡片弹抽屉；弹层重做为大尺寸模态，参考 VS Code
 * 扩展详情页 + shadcn 大对话框形态）。
 *
 * 结构：头部（大图标/名称/徽章/启停开关 + id/版本/安装态）→ 双 tab
 * （有 configSchema 时）：「概览」（说明/挂载点/权限/元信息）与「设置」
 * （configSchema 自动表单，字号放宽 text-sm、行距充足、粘底保存栏）；
 * 无 schema 仅概览。详情按钮进概览 tab，编辑按钮直落设置 tab。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { UniModal } from "@/components/ui/uni-modal";
import { useTranslation } from "react-i18next";
import { Loader2, RotateCcw, Save, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { AgentLogo } from "@/agents";
import { PluginIcon } from "@/components/ui/icon-picker";
import {
  diffAgainstDefaults,
  getPluginBehavior,
  mergeConfig,
  normalizeNumber,
  setPluginBehavior,
  setPluginConfig,
  usePluginConfig,
  type NumberField,
  type PluginBehaviorConfig,
  type PluginConfigField,
  type PluginConfigValues,
} from "@/features/session-kernel/plugins/config-plane";
import { listSessionPlugins } from "@/features/session-kernel/plugins/registry";
import { resolveStages } from "@/features/session-kernel/capabilities/pipeline/contracts";
import { cn } from "@/lib/utils";
import { invokeCommand } from "@/hooks/use-invoke";
import { CodeEditor } from "@/components/code-editor";
import { FolderOpen } from "lucide-react";
import { generalizeEngineCodename } from "./engine-codename";
import { SkeletonLines } from "@/components/ui/skeleton-blocks";

/** plugins-page 的描述符投影（避免循环依赖：仅取模态所需字段）。 */
export interface DrawerPluginInfo {
  id: string;
  display_name: string;
  kind: "builtin" | "manifest" | "tool" | "session";
  description?: string | null;
  version: string | null;
  system?: boolean;
  core?: boolean;
  has_mcp?: boolean;
  enabled: boolean;
  /** 需求14 M4（G9 源码视图）：组合/混合件标记与来源目录（编辑/打开定位）。 */
  composed?: boolean;
  source_path?: string | null;
}

type LeafField = Exclude<PluginConfigField, { type: "section" }>;

/** 没有配置面的插件：给 `usePluginConfig` 的空清单（同一个对象，不让它每次渲染都重算）。 */
const NO_SCHEMA: PluginConfigField[] = [];

function flatten(schema: PluginConfigField[]): LeafField[] {
  const out: LeafField[] = [];
  for (const field of schema) {
    if (field.type === "section") out.push(...flatten(field.fields));
    else out.push(field);
  }
  return out;
}

/** 字段的单位 / 选项文案：声明了 i18n 键就用它（内置插件），没有就显示原文（组合件）。 */
function captionOf(t: (key: string) => string, key: string | undefined, fallback: string): string {
  return key ? t(key) : fallback;
}

/**
 * 数字项的输入框（− / 框 / +）。敲的过程中框里显示的就是敲的那一串（清空重打、先打高位都留余地），
 * 不往回改；敲出一个数就按 `normalizeNumber` 收成合法的数交上去（越界收回范围、落到步进上）。
 * 失焦后显示交上去的那个：离开输入框时看到的就是存下去的数。空着不算数（沿用原来的值）。
 */
function NumberInput({
  field,
  value,
  onChange,
}: {
  field: NumberField;
  value: number;
  onChange: (value: number) => void;
}) {
  const { t } = useTranslation();
  // 正在敲的那一串；没在敲（失焦后）是 null，显示交上去的数。
  const [text, setText] = useState<string | null>(null);
  const step = field.step ?? 1;
  const buttonClass = "h-7 w-7 rounded-md border border-l2 text-sm leading-none hover:bg-hover";
  return (
    <span className="inline-flex items-center gap-1.5">
      <button
        type="button"
        className={buttonClass}
        onClick={() => {
          setText(null);
          onChange(normalizeNumber(field, value - step));
        }}
      >
        −
      </button>
      <input
        type="number"
        aria-label={captionOf(t, field.labelKey, field.label)}
        className="h-7 w-20 rounded-md border border-l2 bg-transparent px-2 text-center text-sm tabular-nums outline-none focus:border-primary/60"
        value={text ?? value}
        min={field.min}
        max={field.max}
        step={step}
        onChange={(e) => {
          const raw = e.target.value;
          setText(raw);
          if (raw.trim() !== "") onChange(normalizeNumber(field, Number(raw)));
        }}
        onBlur={() => setText(null)}
      />
      <button
        type="button"
        className={buttonClass}
        onClick={() => {
          setText(null);
          onChange(normalizeNumber(field, value + step));
        }}
      >
        +
      </button>
      {field.unit || field.unitKey ? (
        <span className="text-xs text-muted-foreground">
          {captionOf(t, field.unitKey, field.unit ?? "")}
        </span>
      ) : null}
    </span>
  );
}

/** 字段控件（text-sm 级、宽松可点区；number 步进/select/text/开关）。`labelId`：左边那个字段标题的 id，开关靠它有名字。 */
function FieldControl({
  field,
  value,
  onChange,
  labelId,
}: {
  field: LeafField;
  value: PluginConfigValues[string] | undefined;
  onChange: (value: string | number | boolean) => void;
  labelId?: string;
}) {
  const { t } = useTranslation();
  switch (field.type) {
    case "switch":
      return (
        <Switch checked={Boolean(value)} onCheckedChange={(checked) => onChange(checked)} aria-labelledby={labelId} />
      );
    case "number":
      return (
        <NumberInput
          field={field}
          value={typeof value === "number" ? value : field.default}
          onChange={onChange}
        />
      );
    case "select":
      return (
        <select
          className="h-8 rounded-md border border-l2 bg-transparent px-2 text-sm outline-none focus:border-primary/60"
          value={String(value ?? field.default)}
          onChange={(e) => onChange(e.target.value)}
          aria-label={captionOf(t, field.labelKey, field.label)}
        >
          {field.options.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {captionOf(t, opt.labelKey, opt.label)}
            </option>
          ))}
        </select>
      );
    case "text":
      return (
        <input
          type="text"
          aria-label={captionOf(t, field.labelKey, field.label)}
          className="h-8 w-64 rounded-md border border-l2 bg-transparent px-2.5 text-sm outline-none focus:border-primary/60"
          placeholder={field.placeholder}
          maxLength={field.maxLength}
          value={String(value ?? field.default)}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    case "textarea":
      return (
        <textarea
          className="w-full rounded-md border border-l2 bg-transparent p-2 text-sm outline-none focus:border-primary/60"
          rows={field.rows ?? 3}
          value={String(value ?? field.default)}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    default:
      return <span className="text-xs text-muted-foreground">P4</span>;
  }
}

function SettingsForm({
  schema,
  values,
  onChange,
}: {
  schema: PluginConfigField[];
  values: PluginConfigValues;
  onChange: (key: string, value: string | number | boolean) => void;
}) {
  const { t } = useTranslation();
  const labelOf = (field: { label: string; labelKey?: string }) => captionOf(t, field.labelKey, field.label);
  const descriptionOf = (field: { description?: string; descriptionKey?: string }) =>
    field.descriptionKey
      ? t(field.descriptionKey)
      : field.description;
  return (
    <div className="divide-y divide-l1">
      {schema.map((field, index) =>
        field.type === "section" ? (
          <section key={`sec-${index}`} className="py-3">
            <h4 className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {labelOf(field)}
            </h4>
            {flatten([field]).map((leaf) => (
              <div
                key={leaf.key}
                data-config-field={leaf.key}
                className="flex items-center justify-between gap-6 border-b border-l1 py-3 last:border-0"
              >
                <div className="min-w-0">
                  <div id={`config-field-label-${leaf.key}`} className="text-sm text-foreground/90">{labelOf(leaf)}</div>
                  {descriptionOf(leaf) ? (
                    <div className="mt-0.5 max-w-md text-xs leading-relaxed text-muted-foreground/80">{descriptionOf(leaf)}</div>
                  ) : null}
                </div>
                <div className="shrink-0">
                  <FieldControl field={leaf} value={values[leaf.key]} onChange={(v) => onChange(leaf.key, v)} labelId={`config-field-label-${leaf.key}`} />
                </div>
              </div>
            ))}
          </section>
        ) : (
          <div
            key={field.key}
            data-config-field={field.key}
            className="flex items-center justify-between gap-6 py-3.5"
          >
            <div className="min-w-0">
              <div id={`config-field-label-${field.key}`} className="text-sm text-foreground/90">{labelOf(field)}</div>
              {descriptionOf(field) ? (
                <div className="mt-0.5 max-w-md text-xs leading-relaxed text-muted-foreground/80">{descriptionOf(field)}</div>
              ) : null}
            </div>
            <div className="shrink-0">
              <FieldControl field={field} value={values[field.key]} onChange={(v) => onChange(field.key, v)} labelId={`config-field-label-${field.key}`} />
            </div>
          </div>
        ),
      )}
    </div>
  );
}

/** 批次3：使用行为段（设置 tab 下半段，双维度「业务驱动」侧）——仅数据面
 *  挂载（面板/挂件）的会话插件显示；选择即保存热生效（批次4 会话区消费）。 */
/** 差异性完善：行为段按挂载臂动态拼装——面板/挂件/动作/渲染
 *  各自的设置项集；多臂并集。 */
interface UsageFaces {
  panel: boolean;
  rail: boolean;
  composer: boolean;
  action: boolean;
  render: boolean;
}

/** 快捷键捕获：聚焦后按组合键录入（ctrl/shift/alt + 主键），退格清除。 */
function ShortcutCapture({
  value,
  onChange,
}: {
  value?: string;
  onChange: (combo: string | undefined) => void;
}) {
  const { t } = useTranslation();
  const [armed, setArmed] = useState(false);
  return (
    <input
      readOnly
      value={value ?? ""}
      placeholder={armed ? t("plugins.shortcutCapturePlaceholder", "按下组合键…") : t("plugins.shortcutCapturePlaceholder2", "点击录入")}
      onFocus={() => setArmed(true)}
      onBlur={() => setArmed(false)}
      onKeyDown={(e) => {
        e.preventDefault();
        if (e.key === "Backspace" || e.key === "Delete" || e.key === "Escape") {
          onChange(undefined);
          return;
        }
        const main = e.key.toLowerCase();
        if (["control", "shift", "alt", "meta"].includes(main)) return;
        const parts: string[] = [];
        if (e.ctrlKey || e.metaKey) parts.push("ctrl");
        if (e.shiftKey) parts.push("shift");
        if (e.altKey) parts.push("alt");
        parts.push(main);
        onChange(parts.join("+"));
      }}
      className={cn(
        "h-7 w-36 rounded-md border px-2 text-center font-mono text-2xs outline-none",
        armed ? "border-primary/60 bg-primary/5" : "border-l2 bg-transparent",
      )}
    />
  );
}

function BehaviorSection({
  faces,
  behavior,
  saving,
  onChange,
}: {
  faces: UsageFaces;
  behavior: PluginBehaviorConfig;
  saving: boolean;
  onChange: (next: PluginBehaviorConfig) => void;
}) {
  const { t } = useTranslation();
  const selectCls =
    "h-7 rounded-md border border-l2 bg-transparent px-2 text-xs outline-none focus:border-primary/60";
  return (
    <section className="mt-5">
      <h4 className="mb-1 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        {t("plugins.behaviorTitle", "使用行为")}
        {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
      </h4>
      <p className="mb-1 text-2xs text-muted-foreground/70">
        {t("plugins.behaviorHint", "插件在会话区的呈现方式——选择即保存，即时生效。")}
      </p>
      <div className="divide-y divide-l1">
        {faces.panel ? (
          <>
            <div className="flex items-center justify-between gap-6 py-3">
              <div className="min-w-0">
                <div className="text-sm text-foreground/90">{t("plugins.behaviorSlot", "默认归所")}</div>
                <div className="mt-0.5 max-w-md text-xs leading-relaxed text-muted-foreground/80">
                  {t("plugins.behaviorSlotDesc", "面板默认挂载位置；临时拖拽不覆写此设置")}
                </div>
              </div>
              <select
                className={cn(selectCls, "shrink-0")}
                value={behavior.defaultSlot ?? ""}
                onChange={(e) =>
                  onChange({
                    ...behavior,
                    defaultSlot: (e.target.value || undefined) as PluginBehaviorConfig["defaultSlot"],
                  })
                }
              >
                <option value="">{t("plugins.behaviorSlotDefault", "跟随插件声明")}</option>
                <option value="left">{t("plugins.behaviorSlotLeft", "悬浮 · 左侧")}</option>
                <option value="right">{t("plugins.behaviorSlotRight", "悬浮 · 右侧")}</option>
                <option value="sidebar">{t("plugins.behaviorSlotSidebar", "右侧栏（挤压式）")}</option>
              </select>
            </div>
            <div className="flex items-center justify-between gap-6 py-3">
              <div className="min-w-0">
                <div className="text-sm text-foreground/90">{t("plugins.behaviorAutoOpen", "自动展开")}</div>
                <div className="mt-0.5 max-w-md text-xs leading-relaxed text-muted-foreground/80">
                  {t("plugins.behaviorAutoOpenDesc", "不经能力中心自动打开面板的时机")}
                </div>
              </div>
              <select
                className={cn(selectCls, "shrink-0")}
                value={behavior.autoOpen ?? "install-once"}
                onChange={(e) => onChange({ ...behavior, autoOpen: e.target.value as PluginBehaviorConfig["autoOpen"] })}
              >
                <option value="install-once">{t("plugins.behaviorAutoOnce", "安装后一次")}</option>
                <option value="every-session">{t("plugins.behaviorAutoEvery", "每个新会话")}</option>
                <option value="never">{t("plugins.behaviorAutoNever", "从不")}</option>
              </select>
            </div>
          </>
        ) : null}
        {faces.rail ? (
          <div className="flex items-center justify-between gap-6 py-3">
            <div className="min-w-0">
              <div className="text-sm text-foreground/90">{t("plugins.behaviorSide", "贴边侧位")}</div>
              <div className="mt-0.5 max-w-md text-xs leading-relaxed text-muted-foreground/80">
                {t("plugins.behaviorSideDesc", "挂件默认贴边；拖拽切缘仅为临时记忆")}
              </div>
            </div>
            <select
              className={cn(selectCls, "shrink-0")}
              value={behavior.side ?? ""}
              onChange={(e) => onChange({ ...behavior, side: (e.target.value || undefined) as PluginBehaviorConfig["side"] })}
            >
              <option value="">{t("plugins.behaviorSideDefault", "跟随插件声明")}</option>
              <option value="left">{t("plugins.behaviorSideLeft", "左缘")}</option>
              <option value="right">{t("plugins.behaviorSideRight", "右缘")}</option>
            </select>
          </div>
        ) : null}
        {faces.composer ? (
          <div className="flex items-center justify-between gap-6 py-3">
            <div className="min-w-0">
              <div className="text-sm text-foreground/90">{t("plugins.behaviorVisible", "显示挂件")}</div>
              <div className="mt-0.5 max-w-md text-xs leading-relaxed text-muted-foreground/80">
                {t("plugins.behaviorVisibleDesc", "隐藏仅不呈现，插件仍启用（≠停用）")}
              </div>
            </div>
            <Switch
              checked={behavior.visible !== false}
              onCheckedChange={(v) => onChange({ ...behavior, visible: v ? undefined : false })}
            />
          </div>
        ) : null}
        {faces.action ? (
          <div className="flex items-center justify-between gap-6 py-3">
            <div className="min-w-0">
              <div className="text-sm text-foreground/90">{t("plugins.behaviorConfirm", "执行前确认")}</div>
              <div className="mt-0.5 max-w-md text-xs leading-relaxed text-muted-foreground/80">
                {t("plugins.behaviorConfirmDesc", "点击动作按钮后先弹确认再执行")}
              </div>
            </div>
            <Switch
              checked={behavior.confirm === true}
              onCheckedChange={(v) => onChange({ ...behavior, confirm: v ? true : undefined })}
            />
          </div>
        ) : null}
        {faces.panel || faces.action ? (
          <div className="flex items-center justify-between gap-6 py-3">
            <div className="min-w-0">
              <div className="text-sm text-foreground/90">{t("plugins.behaviorShortcut", "快捷键")}</div>
              <div className="mt-0.5 max-w-md text-xs leading-relaxed text-muted-foreground/80">
                {t("plugins.behaviorShortcutDesc", "全局组合键切换面板/触发动作；退格清除")}
              </div>
            </div>
            <ShortcutCapture value={behavior.shortcut} onChange={(combo) => onChange({ ...behavior, shortcut: combo })} />
          </div>
        ) : null}
        {faces.render ? (
          <p className="py-2 text-2xs text-muted-foreground/60">
            {t("plugins.behaviorRenderPending", "渲染类插件暂无可设置的使用行为；默认视图与自动渲染开关暂不提供。")}
          </p>
        ) : null}
      </div>
    </section>
  );
}

/** 需求14 M4（G9 源码视图/R8）：源码 tab——plugin_read_file IPC 读取
 *（前端 fetch 会被 CSP connect-src 拦，IPC 是唯一通路且带越界校验）。
 * 编辑面：用户组合/混合件可编辑保存（composed_plugin_save / hybrid_plugin_
 * save，守卫在后端 fail loud——含语言冲突/内置保护）；混合件保存后按安全阀
 * 回到「待确认」；系统/内置与 A 家族件只读（A 家族编辑走创建向导编辑模式）。 */
function SourceSection({ plugin }: { plugin: DrawerPluginInfo }) {
  const { t } = useTranslation();
  const tr = (k: string, f: string) => (t(k) === k ? f : t(k));
  const [tomlFile, setTomlFile] = useState<{ path: string; content: string } | null>(null);
  const [jsFile, setJsFile] = useState<{ path: string; content: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draftToml, setDraftToml] = useState<string | null>(null);
  const [draftJs, setDraftJs] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const editable = plugin.kind === "session" && !plugin.system;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const toml = await invokeCommand<{ path: string; content: string }>("plugin_read_file", {
        pluginId: plugin.id,
        file: "plugin.toml",
      });
      setTomlFile(toml);
      setDraftToml(null);
      if (plugin.kind === "session") {
        try {
          const js = await invokeCommand<{ path: string; content: string }>("plugin_read_file", {
            pluginId: plugin.id,
            file: "component.js",
          });
          setJsFile(js);
          setDraftJs(null);
        } catch {
          setJsFile(null);
        }
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [plugin.id, plugin.kind]);
  useEffect(() => {
    void load();
  }, [load]);

  const dirty =
    (draftToml != null && draftToml !== tomlFile?.content) ||
    (jsFile != null && draftJs != null && draftJs !== jsFile.content);

  const save = useCallback(async () => {
    if (!editable || !dirty) return;
    setSaving(true);
    setError(null);
    try {
      const toml = draftToml ?? tomlFile?.content ?? "";
      if (jsFile) {
        await invokeCommand("hybrid_plugin_save", {
          id: plugin.id,
          toml,
          componentJs: draftJs ?? jsFile.content,
        });
      } else {
        await invokeCommand("composed_plugin_save", { id: plugin.id, toml });
      }
      await load();
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }, [dirty, draftJs, draftToml, editable, jsFile, load, plugin.id, tomlFile?.content]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {tr("plugins.sourceTitle", "源码")}
          {!editable ? (
            <span className="ml-2 font-normal normal-case text-muted-foreground/60">
              {tr("plugins.sourceReadonly", "（只读——系统/内置件或经表单向导编辑）")}
            </span>
          ) : null}
        </h4>
        <span className="flex-1" />
        {tomlFile ? (
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2 text-2xs"
            onClick={() => {
              void invokeCommand("reveal_in_file_manager", { path: tomlFile.path }).catch(() => undefined);
            }}
          >
            <FolderOpen className="h-3.5 w-3.5" />
            <span className="ml-1">{tr("plugins.sourceOpenLocation", "打开所在位置")}</span>
          </Button>
        ) : null}
        {editable ? (
          <Button size="sm" className="h-7 px-2 text-2xs" disabled={!dirty || saving} onClick={() => void save()}>
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            <span className="ml-1">{tr("common.save", "保存")}</span>
          </Button>
        ) : null}
      </div>
      {editable && jsFile ? (
        <p className="text-2xs text-(--state-warn-ink)">
          {tr("plugins.sourceHybridNote", "含代码组件：保存后将回到「待确认安装」状态，需确认后生效（安全阀）。")}
        </p>
      ) : null}
      {error ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-(--state-err-ink)">
          {error}
        </div>
      ) : null}
      {loading ? (
        // 需求27 批次03：详情读取期画行骨架，不再画转圈
        <div className="flex flex-col gap-2 py-6" data-plugin-detail-loading="">
          <SkeletonLines lines={6} widths={["w-2/5", "w-full", "w-1/4", "w-full", "w-2/3", "w-1/2"]} />
        </div>
      ) : (
        <>
          {tomlFile ? (
            <div>
              <div className="mb-1 flex items-baseline justify-between gap-2">
                <span className="font-mono text-2xs font-medium text-foreground/70">plugin.toml</span>
                <span className="truncate font-mono text-2xs text-muted-foreground/50">{tomlFile.path}</span>
              </div>
              {editable ? (
                <textarea
                  value={draftToml ?? tomlFile.content}
                  onChange={(e) => setDraftToml(e.target.value)}
                  spellCheck={false}
                  className="h-56 w-full resize-y rounded-md border border-l2 bg-background p-2.5 font-mono text-xs leading-relaxed outline-none focus:border-primary/50"
                />
              ) : (
                <pre className="max-h-72 overflow-auto rounded-md border border-l1 bg-muted/30 p-2.5 font-mono text-xs leading-relaxed">
                  {tomlFile.content}
                </pre>
              )}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground/70">
              {tr("plugins.sourceNoFiles", "该插件无本地源码文件（内置 Rust 实现）。")}
            </p>
          )}
          {jsFile ? (
            <div>
              <div className="mb-1 flex items-baseline justify-between gap-2">
                <span className="font-mono text-2xs font-medium text-foreground/70">component.js</span>
                <span className="truncate font-mono text-2xs text-muted-foreground/50">{jsFile.path}</span>
              </div>
              <CodeEditor
                value={draftJs ?? jsFile.content}
                onChange={editable ? setDraftJs : undefined}
                readOnly={!editable}
                pluginId={plugin.id}
                height="300px"
              />
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

export function PluginDetailModal({
  plugin,
  initialTab = "info",
  onClose,
  adaptedAgents = [],
}: {
  plugin: DrawerPluginInfo;
  initialTab?: "info" | "settings" | "source";
  onClose: () => void;
  /** 这张卡「已适配」的智能体显示名（v0.10.1 需求4 批次04，决策清单 D32；调用方从智能体登记信息现算好传入；
   *  空表 = 登记里没有任何智能体声明对应的适配位，整行不出现）。 */
  adaptedAgents?: string[];
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<"info" | "settings" | "source">(initialTab);
  const [draft, setDraft] = useState<PluginConfigValues | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stored, setStored] = useState<PluginConfigValues>({});

  const sessionDescriptor = plugin.kind === "session"
    ? listSessionPlugins().find((p) => p.id === plugin.id)
    : null;
  const configSchema = sessionDescriptor?.configSchema;
  // 配置缓存没就绪就先去读（打开插件中心之前不一定有谁读过配置——比如一启动就进指挥台点「设置」：
  // 读之前表单只能显示默认值，这时点保存会把别的已存项也写回默认）。读到了、或别处改了，带出已存的值。
  const { values: savedValues, ready: savedReady, error: savedError } = usePluginConfig(plugin.id, configSchema ?? NO_SCHEMA);
  // 已存的值还没读到、或者读取失败：都不摆表单。这时表单上只有默认值，改了、存了会把别的已存项写回默认。
  const configBlocked = !savedReady || savedError !== null;
  // 批次3：使用行为段适用面——数据面挂载（面板/挂件）才呈现；面板类才有
  // 「默认归所/自动展开」两项（双维度：业务形态驱动行为段内容）。
  const usageMountKinds = new Set(sessionDescriptor?.mounts.map((m) => m.kind) ?? []);
  // 批次3→差异性完善：使用行为段适用面按挂载臂拼装
  //（只渲染已声明臂对应设置段——渲染/动作臂也纳入）。
  const usageFaces = {
    panel: usageMountKinds.has("dock-panel") || usageMountKinds.has("sidebar-panel"),
    rail: usageMountKinds.has("rail-widget"),
    composer: usageMountKinds.has("composer-trailing"),
    action: usageMountKinds.has("header-action"),
    render: usageMountKinds.has("block-renderer") || usageMountKinds.has("tool-result-renderer"),
  };
  const hasUsageFace = Object.values(usageFaces).some(Boolean);
  // v0.9.3 需求13 C4：pipeline 型插件——阶段流水线可视化（模板段带标记）。
  const pipelineStages = useMemo(
    () => (sessionDescriptor?.pipeline ? resolveStages(sessionDescriptor.pipeline) : null),
    [sessionDescriptor],
  );

  useEffect(() => {
    if (!configSchema || !savedReady) return;
    // 内容没变就保留原来那个对象：setState 撞上同一个值不出新渲染。
    setStored((prev) => (JSON.stringify(prev) === JSON.stringify(savedValues) ? prev : savedValues));
  }, [configSchema, savedReady, savedValues]);

  // 批次3：行为键状态（选即存即生效；config 缓存就绪后校正初值）。
  const [behavior, setBehavior] = useState<PluginBehaviorConfig>(() => getPluginBehavior(plugin.id));
  const [behaviorSaving, setBehaviorSaving] = useState(false);
  useEffect(() => {
    setBehavior(getPluginBehavior(plugin.id));
  }, [plugin.id]);
  const changeBehavior = useCallback(
    (next: PluginBehaviorConfig) => {
      setBehavior(next);
      setBehaviorSaving(true);
      setPluginBehavior(plugin.id, next)
        .catch((e) => setError(String(e)))
        .finally(() => setBehaviorSaving(false));
    },
    [plugin.id],
  );

  const effective = useMemo(
    () => (configSchema ? mergeConfig(configSchema, diffOf(stored, configSchema)) : {}),
    [configSchema, stored],
  );
  const values = draft ?? effective;
  const dirty = useMemo(
    () =>
      configSchema
        ? JSON.stringify(diffAgainstDefaults(configSchema, values)) !==
          JSON.stringify(diffAgainstDefaults(configSchema, effective))
        : false,
    [configSchema, values, effective],
  );

  const save = useCallback(async () => {
    if (!configSchema || configBlocked) return;
    setSaving(true);
    try {
      await setPluginConfig(plugin.id, configSchema, values);
      // 保存后同步本地快照——否则草稿清空后 effective 仍按打开时的旧值计算，
      // 表单显示会回退（后端与消费组件实际已生效新值；用户实测 30%→弹回 50%）。
      // 同步的是「存下去的那一份」（收回范围、落到步进之后的值）：直接存 `values` 的话，输入框里
      // 敲的 10.5 / 越界的数会一直显示着，和实际生效的值对不上。
      setStored(mergeConfig(configSchema, diffAgainstDefaults(configSchema, values)));
      setDraft(null);
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }, [configSchema, plugin.id, values, configBlocked]);

  const resetDefaults = useCallback(async () => {
    if (!configSchema || configBlocked) return;
    setSaving(true);
    try {
      await setPluginConfig(plugin.id, configSchema, {});
      setDraft(null);
      setStored({});
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }, [configSchema, plugin.id, configBlocked]);

  // 批次1 统一弹窗：Esc/遮罩关闭由 UniModal 承担（preventClose=dirty 同源）。

  const description = plugin.kind === "session"
    ? sessionDescriptor?.descriptionFallback ?? plugin.display_name
    // 评审 P1-12 修复：描述经展示面泛化（去引擎代号，与列表卡同源）。
    : plugin.description
      ? generalizeEngineCodename(plugin.description)
      : t("plugins.descFallbackBuiltin", "内置智能体适配器");

  return (
    <UniModal open onClose={onClose} preventClose={dirty} size="xl" fixedHeight label={plugin.display_name}>
      {/* 头部：大图标 + 名称/徽章 + id/版本；右侧启停语义提示（启停开关在
          列表卡片上，模态内不重复——保持单一操作位）。 */}
        <div className="flex shrink-0 items-start gap-4 border-b border-l1 px-6 py-4">
          {plugin.kind === "builtin" ? (
            <AgentLogo agentId={plugin.id} size={44} />
          ) : (
            <PluginIcon icon={undefined} size={44} />
          )}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-lg font-semibold">{plugin.display_name}</span>
              {plugin.core ? <Badge className="px-1.5 py-0 text-2xs">{t("plugins.coreBadge", "核心引擎")}</Badge> : null}
              {plugin.system ? (
                <Badge variant="outline" className="px-1.5 py-0 text-2xs">
                  {t("plugins.systemBadge", "系统")}
                </Badge>
              ) : null}
              {plugin.has_mcp ? (
                <Badge variant="outline" className="px-1.5 py-0 text-2xs">
                  {t("plugins.mcpBadge", "MCP 工具")}
                </Badge>
              ) : null}
              {!plugin.enabled && !plugin.core ? (
                <Badge variant="outline" className="px-1.5 py-0 text-2xs text-muted-foreground">
                  {t("plugins.disabledBadge", "已禁用")}
                </Badge>
              ) : null}
            </div>
            <div className="mt-1 truncate font-mono text-xs text-muted-foreground/70">
              {plugin.id}
              {plugin.version ? ` · v${plugin.version}` : ""}
            </div>
          </div>
          <button
            type="button"
            title={dirty ? t("plugins.detailDirtyHint", "有未保存修改") : t("common.close", "关闭")}
            onClick={() => !dirty && onClose()}
            className="rounded-md p-1.5 text-muted-foreground hover:bg-hover hover:text-foreground"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* tab 行（批次3：有配置面或有使用面均有设置页签——双段结构；
            需求14 M4：非内置件加「源码」页签——G9 全类型可看/可编辑）。 */}
        {configSchema || hasUsageFace || plugin.kind !== "builtin" ? (
          <div className="flex shrink-0 items-center gap-1 border-b border-l1 px-6">
            {(["info", "settings", "source"] as const)
              .filter((key) =>
                key === "settings" ? Boolean(configSchema || hasUsageFace)
                : key === "source" ? plugin.kind !== "builtin"
                : true,
              )
              .map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setTab(key)}
                  className={cn(
                    "-mb-px border-b-2 px-3 py-2.5 text-sm font-medium transition-colors",
                    tab === key
                      ? "border-primary text-foreground"
                      : "border-transparent text-muted-foreground hover:text-foreground",
                  )}
                >
                  {key === "info"
                    ? t("plugins.modalTabInfo", "概览")
                    : key === "settings"
                      ? t("plugins.modalTabSettings", "设置")
                      : t("plugins.modalTabSource", "源码")}
                </button>
              ))}
          </div>
        ) : null}

        {/* 主体 */}
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
          {tab === "source" ? (
            <SourceSection plugin={plugin} />
          ) : tab === "settings" && (configSchema || hasUsageFace) ? (
            <>
              {/* 批次3 双段结构：上半「实现配置段」（实现维度驱动：表单/无则缺省） */}
              {configSchema ? (
                !configBlocked ? (
                  <>
                    <h4 className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      {t("plugins.implSettingsTitle", "实现配置")}
                    </h4>
                    <SettingsForm
                      schema={configSchema}
                      values={values}
                      onChange={(key, value) => setDraft((prev) => ({ ...(prev ?? effective), [key]: value }))}
                    />
                  </>
                ) : (
                  // 已存的值还没读到、或者读取失败：这时表单上只有默认值，改了、存了会把别的已存项写回默认。
                  // 不摆表单，失败时把原因写出来；读取中画行骨架（需求27 批次03），不再写「正在读取」文字。
                  savedError !== null ? (
                    <p className="text-xs text-muted-foreground" data-plugin-config-loading="">
                      {t("plugins.configLoadFailed", { error: savedError })}
                    </p>
                  ) : (
                    <div className="flex flex-col gap-2 py-2" data-plugin-config-loading="">
                      <SkeletonLines lines={5} widths={["w-1/3", "w-full", "w-2/3", "w-full", "w-3/4"]} />
                    </div>
                  )
                )
              ) : (
                <p className="text-xs text-muted-foreground/70">
                  {t("plugins.noSchemaHint", "该插件无可调参数——仅支持使用行为设置。")}
                </p>
              )}
              {/* 下半「使用行为段」（业务维度驱动：按挂载臂拼装）。一件挂载都没有的插件（比如只有配置面的
                  核心引擎卡）不出这一段——不留一个空标题。 */}
              {hasUsageFace ? (
                <BehaviorSection
                  faces={usageFaces}
                  behavior={behavior}
                  saving={behaviorSaving}
                  onChange={changeBehavior}
                />
              ) : null}
              {error ? (
                <div className="mt-3 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-(--state-err-ink)">
                  {error}
                </div>
              ) : null}
            </>
          ) : (
            <div className="space-y-5">
              <p className="text-sm leading-relaxed text-foreground/85">{description}</p>
              {/* 这张卡适配了哪些智能体（决策清单 D32）——
                  从登记信息现算（能力位），不写死某一家；排版与「挂载点/权限声明」同款。 */}
              {adaptedAgents.length > 0 ? (
                <div data-plugin-adapted-agents>
                  <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {t("plugins.adaptedAgents", "已适配")}
                  </h4>
                  <div className="flex flex-wrap gap-1.5">
                    {adaptedAgents.map((name) => (
                      <Badge key={name} variant="secondary" className="px-2 py-0.5 text-2xs">
                        {name}
                      </Badge>
                    ))}
                  </div>
                </div>
              ) : null}
              {pipelineStages ? (
                <div>
                  <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {t("plugins.modalPipelineStages", "阶段流水线")}
                  </h4>
                  <ol className="space-y-1.5">
                    {pipelineStages.map((stage, index) => (
                      <li key={stage.key} className="flex items-start gap-2 rounded-lg border border-l2 px-3 py-2">
                        <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-2xs font-semibold text-primary-ink tabular-nums">{index + 1}</span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-sm font-medium">{stage.name}</span>
                            {stage.template ? (
                              <Badge variant="outline" className="px-1.5 py-0 text-2xs">{t("plugins.pipelineStageReuse", "核心能力复用")}</Badge>
                            ) : null}
                            {stage.gate === "confirm" ? (
                              <Badge variant="secondary" className="px-1.5 py-0 text-2xs">{t("plugins.pipelineGateConfirm", "门禁确认")}</Badge>
                            ) : null}
                          </div>
                          {stage.prompt ? <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground/80">{stage.prompt}</p> : null}
                          {stage.skills.length ? <p className="mt-0.5 font-mono text-2xs text-muted-foreground/60">skills: {stage.skills.join(", ")}</p> : null}
                          {stage.tools.length ? <p className="font-mono text-2xs text-muted-foreground/60">tools: {stage.tools.join(", ")}</p> : null}
                        </div>
                      </li>
                    ))}
                  </ol>
                </div>
              ) : null}
              {sessionDescriptor ? (
                <>
                  <div>
                    <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      {t("plugins.drawerMounts", "挂载点")}
                    </h4>
                    <div className="flex flex-wrap gap-1.5">
                      {sessionDescriptor.mounts.map((mount, i) => (
                        <Badge key={i} variant="outline" className="px-2 py-0.5 font-mono text-2xs">
                          {mount.kind}
                        </Badge>
                      ))}
                    </div>
                  </div>
                  <div>
                    <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      {t("plugins.drawerPermissions", "权限声明")}
                    </h4>
                    <div className="flex flex-wrap gap-1.5">
                      {sessionDescriptor.permissions.map((perm) => (
                        <Badge key={perm} variant="secondary" className="px-2 py-0.5 font-mono text-2xs">
                          {perm}
                        </Badge>
                      ))}
                    </div>
                  </div>
                </>
              ) : null}
              <div className="rounded-lg bg-muted/30 px-4 py-3 text-xs leading-relaxed text-muted-foreground">
                {t("plugins.modalEditableNote", "配置面将随插件化改造逐步开放——更多可编辑项见后续版本")}
              </div>
            </div>
          )}
        </div>

        {/* 粘底保存栏（设置页且有改动） */}
        {configSchema && tab === "settings" ? (
          <div className="flex shrink-0 items-center justify-between border-t border-l1 px-6 py-3">
            <button
              type="button"
              onClick={() => void resetDefaults()}
              disabled={saving || configBlocked}
              className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {t("plugins.drawerResetDefaults", "恢复默认")}
            </button>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => setDraft(null)} disabled={!dirty || saving}>
                {t("common.cancel", "取消")}
              </Button>
              <Button size="sm" onClick={() => void save()} disabled={!dirty || saving || configBlocked}>
                {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                <span className="ml-1.5">{t("common.save", "保存")}</span>
              </Button>
            </div>
          </div>
        ) : null}
    </UniModal>
  );
}

/** 已存值中相对 defaults 的差异（存储即差异语义的读取侧）。 */
function diffOf(stored: PluginConfigValues, schema: PluginConfigField[]): PluginConfigValues {
  const defaults = mergeConfig(schema, {});
  const user: PluginConfigValues = {};
  for (const [k, v] of Object.entries(stored)) {
    if (v !== defaults[k]) user[k] = v;
  }
  return user;
}
