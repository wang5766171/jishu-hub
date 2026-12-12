/**
 * 混合插件可视化向导（v0.9.5 需求1（原需求26）3b）。
 *
 * 结构：基本信息（id/源/挂载——@file: 限定数据面挂载）→
 * 代码编辑（CodeEditor 实时语法/契约校验 + API v1 参考面板 + 实时预览
 * HybridPreviewPanel）→ 保存（hybrid_plugin_save → 默认禁用 + 确认卡启用）。
 */
import { UniModal, UniModalHeader } from "@/components/ui/uni-modal";
import { useMemo, useState } from "react";
import i18n from "@/i18n";
import { useTranslation } from "react-i18next";
import { Loader2, BookOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CodeEditor } from "@/components/code-editor";
import { HybridPreviewPanel } from "@/components/hybrid-preview-panel";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { invokeCommand } from "@/hooks/use-invoke";
import { composedIdTaken, slugify, tomlStr } from "./plugin-wizard-utils";

type HybridSourceType = "messages" | "turns" | "stream-state";
type HybridMount = "dock-panel" | "rail-widget" | "sidebar-panel" | "composer-trailing" | "menu";

// 三轮评审 P1-5：label/hint 全改 i18n 键（渲染点翻译，语言切换即生效——
// 三轮修复只迁了 label 漏了 hint，本轮补齐）。
const SOURCE_TYPES: Array<{ value: HybridSourceType; labelKey: string; hintKey: string }> = [
  { value: "messages", labelKey: "plugins.wiz.srcMessages", hintKey: "plugins.wiz.srcHintMessages" },
  { value: "turns", labelKey: "plugins.wiz.srcTurns", hintKey: "plugins.wiz.srcHintTurns" },
  { value: "stream-state", labelKey: "plugins.wiz.srcStreamState", hintKey: "plugins.wiz.srcHintStreamState" },
];

const MOUNTS: Array<{ value: HybridMount; labelKey: string }> = [
  { value: "dock-panel", labelKey: "plugins.wiz.mountDock" },
  { value: "rail-widget", labelKey: "plugins.wiz.mountRail" },
  { value: "sidebar-panel", labelKey: "plugins.wiz.mountSidebar" },
  { value: "composer-trailing", labelKey: "plugins.wiz.mountComposer" },
  // 第四轮评审 P2：menu 挂载补 GUI 创建路径（三件套齐活——形态枚举/筛选
  // 有了，向导下拉缺它则用户造不出菜单页件，只能手写 TOML）。
  { value: "menu", labelKey: "plugins.wiz.mountMenu" },
];

/** 导出仅供守卫用例（plugin-hybrid-wizard.test.ts）按纯 JavaScript 解析生成代码。 */
export function templateCode(id: string, sourceType: HybridSourceType): string {
  // 模板里的界面文字走文案库键：生成代码在插件运行时经 api.t(key, fallback) 取词
  //（插件 API 的 t 只有两参，{{n}}/{{cost}} 由生成代码里 replace 补上）；fallback
  // 取生成那一刻的译文——文案库键两份语言都在，仅作键缺失时的兜底。
  const turnsLine = JSON.stringify(i18n.t("plugins.hybridTplTurnsLine", "共 {{n}} 轮"));
  const turnsCost = JSON.stringify(i18n.t("plugins.hybridTplTurnsCost", "本轮 ¥{{cost}}"));
  const countLine = JSON.stringify(i18n.t("plugins.hybridTplCountLine", "共 {{n}} 条"));
  const body =
    sourceType === "turns"
      ? `    const turns = props.payload.turns ?? [];
    const last = turns[turns.length - 1];
    return api.h("div", { className: "p-2 text-sm" },
      api.h("span", { className: "text-muted-foreground" },
        api.t("plugins.hybridTplTurnsLine", ${turnsLine}).replace("{{n}}", String(turns.length)) +
        (last?.cost ? " · " + api.t("plugins.hybridTplTurnsCost", ${turnsCost}).replace("{{cost}}", String(last.cost)) : "")));`
      : `    const data = props.payload.data ?? [];
    return api.h("div", { className: "p-2 text-sm" },
      api.h("div", { className: "font-medium" }, api.t("plugins.hybridTplCountLine", ${countLine}).replace("{{n}}", String(data.length))),
      data.slice(-3).map((m, i) =>
        api.h("div", { key: i, className: "text-xs text-muted-foreground" },
          String((m && m.role) || "") + ": " +
          String((m && m.content) || "").slice(0, 20))));`;
  return `JishuPlugin.register("${id}", {
  version: 1,
  component: (api) => (props) => {
${body}
  },
});
`;
}

export function PluginHybridWizard({
  open,
  onOpenChange,
  onCreated,
  presetMount,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: () => void;
  /** 批次6：创建入口业务形态预选挂载（面板→dock-panel/挂件→rail-widget）。 */
  presetMount?: "dock-panel" | "rail-widget" | "sidebar-panel" | "composer-trailing";
}) {
  const { t } = useTranslation();
  const { alert: alertDialog, dialogNode: alertDialogNode } = useConfirmDialog();
  const [name, setName] = useState("");
  const [sourceType, setSourceType] = useState<HybridSourceType>("messages");
  const [mount, setMount] = useState<HybridMount>(presetMount ?? "dock-panel");
  const [code, setCode] = useState("");
  const [codeTouched, setCodeTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showApiRef, setShowApiRef] = useState(true);

  // 三轮评审 P1-3：slugify Unicode 感知——修前纯中文名全部坍缩为
  // session.hybrid 互相静默覆盖。
  const id = useMemo(() => `session.${slugify(name, "hybrid")}`, [name]);

  // 未手改过代码时随基本信息联动刷新模板（手改后不再覆盖）。
  const effectiveCode = codeTouched
    ? code
    : templateCode(id, sourceType);

  const buildToml = (): string => {
    const lines = [
      "[plugin]",
      `id = "${id}"`,
      `name = ${JSON.stringify(name.trim() || t("plugins.hybridDefaultName", "混合插件"))}`,
      'kind = "session-composed"',
      // v0.9.7 需求3 十六轮裁决：形态 = 九类挂载位——挂载位即形态，直接落值
      //（修前不写 form 靠展示侧推导兜底，违背「向导与字段对应」裁决）。
      `form = ${tomlStr(mount)}`,
      "",
      "[source]",
      `type = "${sourceType}"`,
      "",
      "[render]",
      'component = "@file:component.js"',
      `mount = "${mount}"`,
      // 第四轮评审 P2（menu 挂载补 GUI 路径）：菜单页件必须带 [menu] 段——
      // 侧栏入口的 label 来源（MenuPluginEntries 过滤 p.menu，缺段则造出的
      // 件没有入口）；prompt 为占位——带页面挂载时点击直接开页不发会话
      //（二十二轮语义）。
      ...(mount === "menu"
        ? [
            "",
            "[menu]",
            `label = ${JSON.stringify(name.trim() || t("plugins.hybridMenuLabel", "菜单插件"))}`,
            `prompt = ${tomlStr(t("plugins.hybridMenuPrompt", "占位（带页面挂载时点击直接开页，不发会话）"))}`,
          ]
        : []),
    ];
    return lines.join("\n") + "\n";
  };

  const save = async () => {
    if (!name.trim()) {
      await alertDialog({ title: t("plugins.wiz.nameRequired", "请填写插件名称") });
      return;
    }
    if (!codeTouched || !effectiveCode.includes("JishuPlugin.register")) {
      await alertDialog({ title: t("plugins.wiz.registerMissing", "代码缺少 JishuPlugin.register 注册调用") });
      return;
    }
    // 三轮评审 P1-3：id 占用检测——同名插件已存在时阻止静默覆盖。
    if (await composedIdTaken(id)) {
      await alertDialog({
        title: t("plugins.wiz.idTaken", { id, defaultValue: "" }),
        description: t("plugins.wiz.idTakenDesc", ""),
      });
      return;
    }
    setSaving(true);
    try {
      await invokeCommand("hybrid_plugin_save", {
        id,
        toml: buildToml(),
        componentJs: effectiveCode,
      });
      onCreated?.();
      onOpenChange(false);
      await alertDialog({
        title: t("plugins.wiz.savedDisabled", ""),
        description: t("plugins.wiz.savedDisabledDesc", ""),
      });
    } catch (e) {
      await alertDialog({ title: t("plugins.wiz.saveFailed", ""), description: String(e) });
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;
  const label = "mb-1 block text-2xs font-medium text-muted-foreground";
  const inputCls = "h-7 w-full rounded-md border border-l2 bg-transparent px-2 text-xs outline-none focus:border-primary/60";

  // 批次1 统一弹窗：外壳收敛 UniModal（z-80/遮罩/Esc），编辑器/预览链不变。
  return (
    // alert 确认弹窗（useConfirmDialog 契约：dialogNode 须渲染，否则 alert() 永不落定）。
    <>
    <UniModal open={open} onClose={() => onOpenChange(false)} className="w-[min(1020px,96vw)]" label={t("plugins.wiz.hybridTitle", "混合插件向导")}>
      <UniModalHeader
        title={t("plugins.wiz.hybridWindowTitle")}
        subtitle={t("plugins.wiz.hybridSubtitle", "")}
        trailing={<span className="font-mono text-2xs text-muted-foreground/70">{id}</span>}
        onClose={() => onOpenChange(false)}
      />
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <div className="grid grid-cols-3 gap-3">
            <div>
              <span className={label}>{t("plugins.wiz.nameStar", "名称 *")}</span>
              <Input className="h-7 text-xs" value={name} onChange={(e) => setName(e.target.value)} placeholder={t("plugins.wiz.namePlaceholderHybrid", "")} />
            </div>
            <div>
              <span className={label}>{t("plugins.wiz.contentSource", "内容源")}</span>
              <select className={inputCls} value={sourceType} onChange={(e) => setSourceType(e.target.value as HybridSourceType)}>
                {SOURCE_TYPES.map((s) => (
                  <option key={s.value} value={s.value}>{t(s.labelKey, "")}</option>
                ))}
              </select>
              <div className="mt-0.5 text-2xs text-muted-foreground/70">{t(SOURCE_TYPES.find((s) => s.value === sourceType)?.hintKey ?? "", "")}</div>
            </div>
            <div>
              <span className={label}>{t("plugins.wiz.mountLabel", "挂载（@file: 限定数据面）")}</span>
              <select className={inputCls} value={mount} onChange={(e) => setMount(e.target.value as HybridMount)}>
                {MOUNTS.map((m) => (
                  <option key={m.value} value={m.value}>{t(m.labelKey, "")}</option>
                ))}
              </select>
            </div>
          </div>

          {/* 1fr 栏显式 minmax(0,·)：栅格轨道默认最小宽是内容最小宽，长代码行会把
              编辑器栏撑开、把预览栏挤出弹窗可视区；允许它缩到比内容窄，CodeMirror
              在栏内自行横向滚动。 */}
          <div className="mt-4 grid grid-cols-[minmax(0,1fr)_340px] gap-4">
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-2xs font-medium text-muted-foreground">{t("plugins.wiz.codeSection", "")}</span>
                <button
                  type="button"
                  onClick={() => setShowApiRef((v) => !v)}
                  className="flex items-center gap-1 rounded-md border border-border px-1.5 py-0.5 text-2xs text-muted-foreground hover:text-foreground"
                >
                  <BookOpen className="h-3 w-3" />
                  {t("plugins.wiz.apiRef", "API 参考")}
                </button>
              </div>
              {showApiRef && (
                <div className="mb-2 rounded-md border border-l1 bg-muted/20 px-3 py-2 font-mono text-2xs leading-relaxed text-muted-foreground">
                  <div><span className="text-foreground/80">api.</span>h(tag, props, ...children) · useState · useEffect · useMemo · useRef · useCallback · t(key, fallback) · cn(...cls)</div>
                  <div><span className="text-foreground/80">props.</span>{t("plugins.wiz.apiPropsLine", "")}</div>
                  <div><span className="text-foreground/80">{t("plugins.wiz.apiRegisterLabel", "")}.</span>JishuPlugin.register("{id}", {"{"} version: 1, component (api) =&gt; (props) =&gt; vnode {"}"})</div>
                </div>
              )}
              <CodeEditor
                value={effectiveCode}
                onChange={(next) => {
                  setCode(next);
                  setCodeTouched(true);
                }}
                pluginId={id}
                height="300px"
                placeholder="JishuPlugin.register(...)"
              />
            </div>
            <div>
              <div className="mb-1.5 text-2xs font-medium text-muted-foreground">{t("plugins.wiz.livePreview", "")}</div>
              <HybridPreviewPanel
                source={effectiveCode}
                pluginId={id}
                sourceType={sourceType === "stream-state" ? "messages" : sourceType}
                height="372px"
              />
            </div>
          </div>

          <div className="mt-3 rounded-lg bg-muted/40 p-2.5">
            <div className="mb-1 text-2xs font-medium text-muted-foreground">{t("plugins.wiz.tomlPreview", { id })}</div>
            <pre className="max-h-28 overflow-auto font-mono text-2xs leading-relaxed text-foreground/80">{buildToml()}</pre>
          </div>
        </div>
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-l1 px-5 py-3">
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>{t("common.cancel", "取消")}</Button>
          <Button size="sm" onClick={() => void save()} disabled={saving}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            <span className="ml-1">{t("plugins.wiz.saveAndInstall", "")}</span>
          </Button>
        </div>
    </UniModal>
    {alertDialogNode}
    </>
  );
}
