/**
 * 新建组合插件向导（v0.9.3 需求13 C3）：零代码造插件——选内容源 × 渲染
 * 组件（注册表实时列出）× 挂载（按源自动推导）× 导出动作（按组件能力）×
 * 自定义配置项 → 生成 TOML → composed_plugin_save → plugins-changed 热生效。
 */
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, Plus, Trash2, ArrowLeft, Lightbulb } from "lucide-react";
// 3a-3/3a-4（v0.9.5 需求1）：功能导向第一步 + 描述推荐。
import { INTENT_CARDS, intentLabel, recommendIntent, type PluginIntent } from "./plugin-intent-recommend";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { UniModal, UniModalHeader } from "@/components/ui/uni-modal";
import { invokeCommand } from "@/hooks/use-invoke";
import { composedIdTaken, slugify, tomlStr } from "./plugin-wizard-utils";
import { rendererRegistry } from "@/features/session-kernel/capabilities/renderers/registry";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";

type SourceType = "code-block" | "block-type" | "messages" | "turns" | "signal";
type FieldType = "switch" | "number" | "text";

interface ConfigDraft {
  key: string;
  label: string;
  type: FieldType;
  def: string;
}

// 数据条目走「键 + 兜底」一对，画的时候经 tr 取（照 plugins-page/model.ts 的 IMPL_BADGE 样例）。
const SOURCE_TYPES: Array<{
  value: SourceType;
  key: string;
  fallback: string;
  hintKey: string;
  hintFallback: string;
}> = [
  {
    value: "code-block",
    key: "plugins.composeSourceCodeBlock",
    fallback: "代码块（按语言）",
    hintKey: "plugins.composeSourceCodeBlockHint",
    hintFallback: "如 mermaid/html/katex 代码块",
  },
  {
    value: "block-type",
    key: "plugins.composeSourceBlockType",
    fallback: "消息块类型",
    hintKey: "plugins.composeSourceBlockTypeHint",
    hintFallback: "如 phase_divider/interaction",
  },
  {
    value: "messages",
    key: "plugins.composeSourceMessages",
    fallback: "消息流（聚合统计）",
    hintKey: "plugins.composeSourceMessagesHint",
    hintFallback: "工具统计类挂件",
  },
  {
    value: "turns",
    key: "plugins.composeSourceTurns",
    fallback: "轮次视图",
    hintKey: "plugins.composeSourceTurnsHint",
    hintFallback: "大纲/导航类",
  },
  {
    value: "signal",
    key: "plugins.composeSourceSignal",
    fallback: "内核信号",
    hintKey: "plugins.composeSourceSignalHint",
    hintFallback: "通知类（回合完成/审批/失败）",
  },
];

/** 源类型 → 可用挂载（推导默认）。 */
function defaultMountOf(source: SourceType): string {
  switch (source) {
    case "code-block":
    case "block-type":
      return "block-renderer";
    case "messages":
      return "rail-widget";
    case "turns":
      return "dock-panel";
    case "signal":
      return "event-hook";
  }
}

// 三轮评审 P1-3：tomlStr/slugify 统一走 plugin-wizard-utils（换行安全转义
// + Unicode 感知 id，修前纯中文名全部坍缩为 session.custom 互相覆盖）。

export function PluginComposeDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: () => void;
}) {
  const { t } = useTranslation();
  const { alert: alertDialog, dialogNode: alertDialogNode } = useConfirmDialog();
  // 3a-3：功能导向两步——先选「你想在会话里看到什么」，推荐积木预填后再微调。
  const [step, setStep] = useState<"intent" | "detail">("intent");
  const [intentDesc, setIntentDesc] = useState("");
  const [chosenIntent, setChosenIntent] = useState<PluginIntent | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [sourceType, setSourceType] = useState<SourceType>("code-block");
  const [languages, setLanguages] = useState("");
  const [blockTypes, setBlockTypes] = useState("");
  const [signals, setSignals] = useState("turn-complete, approval-request");
  const [component, setComponent] = useState("render.mermaid");
  const [turnsMount, setTurnsMount] = useState<"dock-panel" | "rail-widget">("dock-panel");
  const [exportFormats, setExportFormats] = useState<string[]>([]);
  const [configFields, setConfigFields] = useState<ConfigDraft[]>([]);
  const [saving, setSaving] = useState(false);

  const renderers = useMemo(() => rendererRegistry.list(), []);
  const renderer = renderers.find((r) => r.key === component);
  const exportFormatsAvailable = renderer?.capabilities?.exportFormats ?? [];
  // 数据条目的「键 + 兜底」在画的时候取（键查不到回落中文兜底）。
  const tr = (key: string, fallback: string) => (t(key) === key ? fallback : t(key));

const id = useMemo(() => `session.${slugify(name, "custom")}`, [name]);

  if (!open) return null;

  const mount = sourceType === "turns" ? turnsMount : defaultMountOf(sourceType);

  const buildToml = (): string => {
    const lines: string[] = [];
    lines.push("[plugin]");
    lines.push(`id = ${tomlStr(id)}`);
    lines.push(`name = ${tomlStr(name.trim() || t("plugins.composeDefaultName", "自定义插件"))}`);
    if (description.trim()) lines.push(`description = ${tomlStr(description.trim())}`);
    lines.push('kind = "session-composed"');
    // v0.9.7 需求3 十六轮裁决：形态 = 九类挂载位——挂载位即形态，直接落值。
    lines.push(`form = ${tomlStr(mount)}`);
    lines.push("");
    lines.push("[source]");
    lines.push(`type = ${tomlStr(sourceType)}`);
    if (sourceType === "code-block" && languages.trim()) {
      lines.push(`languages = [${languages.split(/[,，\s]+/).filter(Boolean).map(tomlStr).join(", ")}]`);
    }
    if (sourceType === "block-type" && blockTypes.trim()) {
      lines.push(`blockTypes = [${blockTypes.split(/[,，\s]+/).filter(Boolean).map(tomlStr).join(", ")}]`);
    }
    if (sourceType === "signal" && signals.trim()) {
      lines.push(`signals = [${signals.split(/[,，\s]+/).filter(Boolean).map(tomlStr).join(", ")}]`);
    }
    lines.push("");
    lines.push("[render]");
    lines.push(`component = ${tomlStr(sourceType === "signal" ? "render.none" : component)}`);
    lines.push(`mount = ${tomlStr(mount)}`);
    lines.push('fallback = "render.mono-text"');
    if (exportFormats.length) {
      lines.push("");
      for (const format of exportFormats) {
        lines.push("[[action]]");
        lines.push('type = "export-file"');
        lines.push(`format = ${tomlStr(format)}`);
        lines.push(`label = ${tomlStr(format.toUpperCase())}`);
      }
    }
    if (sourceType === "signal") {
      lines.push("");
      lines.push("[[action]]");
      lines.push('type = "desktop-notify"');
    }
    if (configFields.length) {
      for (const field of configFields) {
        if (!field.key.trim() || !field.label.trim()) continue;
        lines.push("");
        lines.push("[[config]]");
        lines.push(`key = ${tomlStr(field.key.trim())}`);
        lines.push(`type = ${tomlStr(field.type)}`);
        lines.push(`label = ${tomlStr(field.label.trim())}`);
        if (field.type === "switch") lines.push(`default = ${field.def.trim() === "false" ? "false" : "true"}`);
        else if (field.type === "number") lines.push(`default = ${Number(field.def) || 0}`);
        else lines.push(`default = ${tomlStr(field.def)}`);
      }
    }
    return lines.join("\n") + "\n";
  };

  const save = async () => {
    if (!name.trim()) {
      await alertDialog({ title: t("plugins.composeNameRequired", "请填写插件名称") });
      return;
    }
    if (sourceType === "code-block" && !languages.trim()) {
      await alertDialog({ title: t("plugins.composeLangRequired", "代码块源需要至少一个语言标记（如 katex）") });
      return;
    }
    // 三轮评审 P1-3：id 占用检测——同名插件已存在时阻止静默覆盖。
    if (await composedIdTaken(id)) {
      await alertDialog({
        title: t("plugins.composeIdTaken", "插件 {{id}} 已存在", { id }),
        description: t("plugins.composeIdTakenDesc", "同名插件已安装，请换个名称（或先在插件中心删除旧插件）。"),
      });
      return;
    }
    setSaving(true);
    try {
      await invokeCommand("composed_plugin_save", { id, toml: buildToml() });
      onCreated();
      onOpenChange(false);
      setName("");
      setDescription("");
      setConfigFields([]);
    } catch (e) {
      await alertDialog({ title: t("plugins.composeSaveFailed", "保存失败"), description: String(e) });
    } finally {
      setSaving(false);
    }
  };

  /** 3a-3：定位 → 积木组合预填（推荐可被 detail 步微调覆盖）。 */
  const applyPreset = (intent: PluginIntent): void => {
    setChosenIntent(intent);
    switch (intent) {
      case "data-panel":
        setSourceType("messages");
        setComponent("render.list");
        break;
      case "notify":
        setSourceType("signal");
        setComponent("render.none");
        break;
      case "content-render":
        setSourceType("code-block");
        setLanguages("mermaid");
        setComponent("render.mermaid");
        break;
      case "navigation":
        setSourceType("turns");
        setComponent("render.list");
        setTurnsMount("rail-widget");
        break;
      default:
        break;
    }
    setStep("detail");
  };

  const label = "mb-1 block text-2xs font-medium text-muted-foreground";
  const input = "h-7 w-full rounded-md border border-l2 bg-transparent px-2 text-xs outline-none focus:border-primary/60";

  // 批次1 统一弹窗：外壳收敛 UniModal（z-80/遮罩/Esc），表单与创建链不变。
  // alert 确认弹窗（useConfirmDialog 契约：dialogNode 须渲染，否则 alert() 永不落定）。
  return (
    <>
    <UniModal open onClose={() => onOpenChange(false)} size="lg" label={t("plugins.wiz.composedDialogTitle")}>
      <UniModalHeader
        title={t("plugins.wiz.composedDialogTitle")}
        subtitle={t("plugins.wiz.composedSubtitle", "选内容源与渲染组件，零代码生成插件（TOML 组合清单）")}
        trailing={<span className="font-mono text-2xs text-muted-foreground/70">{id}</span>}
        onClose={() => onOpenChange(false)}
      />
        <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-5 py-4">
          {step === "intent" ? (
            <div className="space-y-3">
              <div className="text-xs text-muted-foreground">{t("plugins.composeIntentQuestion", "你想在会话里看到什么？（选定后推荐积木组合，可再微调）")}</div>
              <div className="grid grid-cols-2 gap-3">
                {INTENT_CARDS.map((c) => (
                  <button
                    key={c.intent}
                    type="button"
                    onClick={() => applyPreset(c.intent)}
                    className="flex flex-col items-start gap-1 rounded-lg border border-border bg-muted/20 p-4 text-left transition-colors hover:border-primary/50 hover:bg-primary/5"
                  >
                    <span className="text-sm font-medium text-foreground">{c.title}</span>
                    <span className="text-xs leading-relaxed text-muted-foreground">{c.desc}</span>
                  </button>
                ))}
              </div>
              <div className="rounded-lg border border-dashed border-border p-3">
                <div className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
                  <Lightbulb className="h-3.5 w-3.5 text-(--state-warn-ink)" />
                  {t("plugins.composeIntentHint", "不确定？描述你想要的功能，我来推荐类型")}
                </div>
                <Input
                  className="mt-2 h-7 text-xs"
                  value={intentDesc}
                  onChange={(e) => setIntentDesc(e.target.value)}
                  placeholder={t("plugins.composeIntentPlaceholder", "如：每轮结束显示花了多少钱")}
                />
                {(() => {
                  const rec = recommendIntent(intentDesc);
                  if (!rec) return null;
                  const isComposed = rec.intent === "data-panel" || rec.intent === "notify" || rec.intent === "content-render" || rec.intent === "navigation";
                  return (
                    <div className="mt-2 flex items-center justify-between gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2">
                      <div className="min-w-0 text-2xs">
                        <span className="font-medium text-foreground">{intentLabel(rec.intent)}</span>
                        <span className="ml-1.5 text-muted-foreground">{rec.reason}</span>
                        {!isComposed && (
                          <span className="ml-1.5 text-(--state-warn-ink)">
                            {t("plugins.composePickFromEntryNote", "（该形态请从创建入口选择对应卡片）")}
                          </span>
                        )}
                      </div>
                      {isComposed && (
                        <button
                          type="button"
                          onClick={() => applyPreset(rec.intent)}
                          className="shrink-0 rounded-md bg-primary px-2.5 py-1 text-2xs font-medium text-primary-foreground hover:bg-primary/90"
                        >
                          {t("plugins.composeCreateWithThis", "按此创建")}
                        </button>
                      )}
                    </div>
                  );
                })()}
              </div>
            </div>
          ) : (
            <>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-2xs text-muted-foreground">
              <Button type="button" variant="outline" size="sm" className="text-foreground" onClick={() => setStep("intent")}>
                <ArrowLeft />
                {t("plugins.composeBackToIntent", "返回重选")}
              </Button>
              {chosenIntent && (
                <span>{t("plugins.composeChosenIntent", "功能定位：{{intent}}（下方为推荐组合，可微调）", { intent: intentLabel(chosenIntent) })}</span>
              )}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <span className={label}>{t("plugins.composeNameLabel", "名称 *")}</span>
              <Input className="h-7 text-xs" value={name} onChange={(e) => setName(e.target.value)} placeholder={t("plugins.composeNamePlaceholder", "如：数学公式渲染")} />
            </div>
            <div>
              <span className={label}>{t("plugins.composeDescLabel", "说明")}</span>
              <Input className="h-7 text-xs" value={description} onChange={(e) => setDescription(e.target.value)} placeholder={t("plugins.composeDescPlaceholder", "一句话用途")} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <span className={label}>{t("plugins.composeSourceLabel", "内容源")}</span>
              <select className={input} value={sourceType} onChange={(e) => setSourceType(e.target.value as SourceType)}>
                {SOURCE_TYPES.map((st) => (
                  <option key={st.value} value={st.value}>{tr(st.key, st.fallback)}</option>
                ))}
              </select>
              <div className="mt-0.5 text-2xs text-muted-foreground/70">
                {(() => {
                  const cur = SOURCE_TYPES.find((st) => st.value === sourceType);
                  return cur ? tr(cur.hintKey, cur.hintFallback) : null;
                })()}
              </div>
            </div>
            {sourceType === "code-block" ? (
              <div>
                <span className={label}>{t("plugins.composeLangsLabel", "语言标记（逗号分隔）*")}</span>
                <Input className="h-7 text-xs" value={languages} onChange={(e) => setLanguages(e.target.value)} placeholder="katex, tex" />
              </div>
            ) : sourceType === "block-type" ? (
              <div>
                <span className={label}>{t("plugins.composeBlockTypesLabel", "块类型（逗号分隔）")}</span>
                <Input className="h-7 text-xs" value={blockTypes} onChange={(e) => setBlockTypes(e.target.value)} placeholder="phase_divider" />
              </div>
            ) : sourceType === "signal" ? (
              <div>
                <span className={label}>{t("plugins.composeSignalsLabel", "信号（逗号分隔）")}</span>
                <Input className="h-7 text-xs" value={signals} onChange={(e) => setSignals(e.target.value)} />
              </div>
            ) : null}
          </div>
          {sourceType !== "signal" ? (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <span className={label}>{t("plugins.composeRendererLabel", "渲染组件（注册表）")}</span>
                <select className={input} value={component} onChange={(e) => { setComponent(e.target.value); setExportFormats([]); }}>
                  {renderers.filter((r) => r.key !== "render.none").map((r) => (
                    <option key={r.key} value={r.key}>{r.key}{r.description ? ` — ${r.description}` : ""}</option>
                  ))}
                </select>
              </div>
              {sourceType === "turns" ? (
                <div>
                  <span className={label}>{t("plugins.composeMountLabel", "挂载形态")}</span>
                  <select className={input} value={turnsMount} onChange={(e) => setTurnsMount(e.target.value as "dock-panel" | "rail-widget")}>
                    <option value="dock-panel">{t("plugins.composeMountDock", "停靠面板（大纲）")}</option>
                    <option value="rail-widget">{t("plugins.composeMountRail", "贴边挂件（导航条）")}</option>
                  </select>
                </div>
              ) : null}
            </div>
          ) : null}
          {exportFormatsAvailable.length > 0 ? (
            <div>
              <span className={label}>{t("plugins.composeExportsLabel", "导出动作（组件能力）")}</span>
              <div className="flex gap-2">
                {exportFormatsAvailable.map((format) => (
                  <label key={format} className="flex items-center gap-1 text-xs">
                    <input
                      type="checkbox"
                      checked={exportFormats.includes(format)}
                      onChange={(e) =>
                        setExportFormats((prev) => (e.target.checked ? [...prev, format] : prev.filter((f) => f !== format)))
                      }
                    />
                    {t("plugins.composeExportAction", "导出 {{format}}", { format: format.toUpperCase() })}
                  </label>
                ))}
              </div>
            </div>
          ) : null}
          <div>
            <div className="flex items-center justify-between">
              <span className={label}>{t("plugins.composeConfigFieldsLabel", "配置项（可选）")}</span>
              <Button variant="outline" size="sm" className="h-6 px-1.5 text-2xs" onClick={() => setConfigFields((p) => [...p, { key: "", label: "", type: "switch", def: "" }])}>
                <Plus className="h-3 w-3" /> {t("plugins.composeAddField", "添加")}
              </Button>
            </div>
            {configFields.map((field, i) => (
              <div key={i} className="mt-1 flex items-center gap-1.5">
                <Input className="h-6 flex-1 text-2xs" placeholder={t("plugins.composeFieldKeyPlaceholder", "键（camelCase）")} value={field.key}
                  onChange={(e) => setConfigFields((p) => p.map((f, j) => (j === i ? { ...f, key: e.target.value } : f)))} />
                <Input className="h-6 flex-1 text-2xs" placeholder={t("plugins.composeFieldLabelPlaceholder", "显示名")} value={field.label}
                  onChange={(e) => setConfigFields((p) => p.map((f, j) => (j === i ? { ...f, label: e.target.value } : f)))} />
                <select className="h-6 rounded-md border border-l2 bg-transparent px-1 text-2xs" value={field.type}
                  onChange={(e) => setConfigFields((p) => p.map((f, j) => (j === i ? { ...f, type: e.target.value as FieldType } : f)))}>
                  <option value="switch">{t("plugins.composeFieldSwitch", "开关")}</option>
                  <option value="number">{t("plugins.composeFieldNumber", "数字")}</option>
                  <option value="text">{t("plugins.composeFieldText", "文本")}</option>
                </select>
                <Input className="h-6 w-20 text-2xs" placeholder={t("plugins.composeFieldDefaultPlaceholder", "默认")} value={field.def}
                  onChange={(e) => setConfigFields((p) => p.map((f, j) => (j === i ? { ...f, def: e.target.value } : f)))} />
                <Button variant="ghost" size="icon" className="h-6 w-6" title={t("common.delete")} aria-label={t("common.delete")} onClick={() => setConfigFields((p) => p.filter((_, j) => j !== i))}>
                  <Trash2 className="h-3 w-3" />
                </Button>
              </div>
            ))}
          </div>
          <div className="rounded-lg bg-muted/40 p-2.5">
            <div className="mb-1 text-2xs font-medium text-muted-foreground">{t("plugins.composeTomlPreview", "生成预览（plugin.toml）")}</div>
            <pre className="max-h-36 overflow-auto font-mono text-2xs leading-relaxed text-foreground/80">{buildToml()}</pre>
          </div>
            </>
          )}
        </div>
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-l1 px-5 py-3">
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>{t("common.cancel", "取消")}</Button>
          <Button size="sm" onClick={() => void save()} disabled={saving}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            <span className="ml-1">{t("plugins.composeSubmitButton", "创建插件")}</span>
          </Button>
        </div>
    </UniModal>
    {alertDialogNode}
    </>
  );
}
