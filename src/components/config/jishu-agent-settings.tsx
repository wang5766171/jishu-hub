// v0.7.5 行为与权限页补全：R15 死字段整改后设置项不完整。本块暴露 Pi Settings schema
// （settings-manager.ts）核查过的行为相关真实字段：
//  - compaction：{enabled, thresholdPercent} 全局默认压缩（v0.8.0 需求9：
//    阈值按窗口百分比，默认 90%；项目级 .jishu-agent/settings.json 深合并覆盖）
//  - defaultTools：新会话初始激活的内置工具（全集 read/bash/edit/write/
//    grep/find/ls + powershell（Windows 专属可选，v0.9.1 需求6 配置页开关；
//    未设置时 Pi 默认 read/bash/edit/write）。类型选择是
//    defaultTools 的前端预设（默认=自定义勾选；只读/全部=固定工具集），
//    落盘始终是这一个 Pi 原生字段——Pi 无 permission/bypassPermissions 配置
//  - retry：{enabled, maxRetries, baseDelayMs} 模型请求重试
//  - cacheWarming：缓存保温模式 off / streaming / idle（v0.10.1 需求1 C-4）。Pi 自己默认 idle
//    （空闲也保温），hub 默认 streaming（只在生成时）；没设过时这里显示 hub 的默认，
//    别的卡保存时不顺手写这个键——启动时后端只在键缺失时写一次默认。
//  - notices：四类提示的开关 {cacheMisses, cacheWarming, compactionCosts, reasoningDrops}（v0.10.1 需求1
//    D11 甲）。Pi 设置里管它自己终端界面提示的同名字段，hub 的会话里照同一套判定显示；默认全关，
//    没碰过不写这个键，动了就四个键一起写（后端整组替换）。
// 存着的设置没读出来之前不画可改的控件（v0.10.1 需求1 C-4 真机上出过的事）：这张页保存时是
// 「三个键全量提交、没改的写原值」——数据还没到就按「什么都没设」画着，这时改任何一处再保存，
// 存着的「重试」「初始工具集」就被当成没设过冲掉了。读着的时候只说在读，读失败了说出来并给重试。
// 历史死字段（permissions/temperature/maxTokens/thinkingEnabled/skipDangerous/
// verbose/maxTurns）Pi 不读取，不恢复；会话页的工具模式（完整/只读）是 Hub
// 侧会话时能力（spawn --tools 覆盖 defaultTools），与本页互不冲突。
// v0.10.0 需求6 装包后反馈第 4 条（用户：「模型默认思考等级设置，不应该在agent统一的
// 设置中，应该在添加模型的位置按不同模型进行设置」）：这里不再有全局的默认思考档位，
// 改在渠道的模型列表里按模型设（model-manager.tsx）。
// 保存为键级覆盖：null = 删除键恢复 Pi 默认（后端 merge_config_patch）。

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { invokeCommand } from "@/hooks/use-invoke";
import { useAgent } from "@/agents";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { RotateCcw } from "lucide-react";
import { SectionHelp } from "./section-help";
import { Skeleton } from "@/components/ui/skeleton";

const PI_BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;
/** 只读预设（同 PiRpc readonly 模式白名单：全集去掉 bash/edit/write）。 */
const PI_READONLY_TOOLS = ["read", "grep", "find", "ls"] as readonly string[];

/** v0.9.1 需求6：工具勾选目录（决定"全部"预设与自定义勾选范围）。
 *  powershell 是 pi 的 Windows 专属可选工具——pi utils/shell.ts 在非 win32
 *  平台直接抛错，故仅 Windows 加入目录（与三配置模板的 cfg!(windows)
 *  编译期追加同源分流）。抽纯函数便于测试。 */
export function toolCatalogFor(isWindows: boolean): readonly string[] {
  return isWindows ? [...PI_BUILTIN_TOOLS, "powershell"] : [...PI_BUILTIN_TOOLS];
}

/** WebView2 的 UA 含 "Windows NT"，macOS WKWebView 不含。 */
const IS_WINDOWS = typeof navigator !== "undefined" && /windows/i.test(navigator.userAgent);
const PI_TOOL_CATALOG = toolCatalogFor(IS_WINDOWS);
const PI_ALL_TOOLS = PI_TOOL_CATALOG;

/** defaultTools 预设类型（v0.7.5 需求1 迭代二；v0.9.1 需求13 重排：
 *  默认=全部工具集）：类型只是前端预设，落盘始终是 Pi 原生 defaultTools
 *  单字段——all/readonly=固定工具集，custom=自定义勾选（Pi 原生无
 *  permission/bypassPermissions 配置）。未配置（null）视为全部：与 spawn
 *  侧规格化（未配置 → --tools 全集）及保存规格化三处一致。 */
type ToolPresetType = "all" | "readonly" | "custom";

/** Pi CompactionSettings 的可编辑子集；null = 未配置（用 Pi 默认）。 */
type Compaction = { enabled?: boolean; thresholdPercent?: number; keepRecentTokens?: number };
/** Pi RetrySettings 的可编辑子集；null = 未配置（用 Pi 默认）。 */
type Retry = { enabled?: boolean; maxRetries?: number; baseDelayMs?: number };

/** 保温模式的三个取值（Pi 设置里的 `cacheWarming`）。 */
const CACHE_WARMING_MODES = ["off", "streaming", "idle"] as const;
type CacheWarmingMode = (typeof CACHE_WARMING_MODES)[number];
/** hub 的默认保温模式（和后端 `DEFAULT_CACHE_WARMING` 一致）：Pi 自己的默认是 idle（空闲也保温），
 *  hub 的会话进程常驻、空闲时真会保温花钱，所以默认收成「只在生成时」。 */
const DEFAULT_CACHE_WARMING: CacheWarmingMode = "streaming";

/** 设置里存的保温模式：没设、或者不是三个合法值之一 → null（界面按 hub 的默认显示，不去动那个值）。 */
export function cacheWarmingModeIn(agentConfig: Record<string, unknown> | null): CacheWarmingMode | null {
  const value = agentConfig?.cacheWarming;
  return typeof value === "string" && (CACHE_WARMING_MODES as readonly string[]).includes(value)
    ? (value as CacheWarmingMode)
    : null;
}

/** 四类提示的开关（v0.10.1 需求1 D11 甲）：Pi 设置里的 `notices.*`，键名和后端、引擎一致。
 *  缓存未命中 / 保温花费 / 压缩花费 / 推理丢失各管各的。 */
export type NoticeSwitches = {
  cacheMisses: boolean;
  cacheWarming: boolean;
  compactionCosts: boolean;
  reasoningDrops: boolean;
};

/** 存着的开关：没设、不是对象的、不是布尔的都当关（引擎默认也全关）。 */
export function noticesIn(agentConfig: Record<string, unknown> | null): NoticeSwitches {
  const stored = agentConfig?.notices;
  const flag = (key: keyof NoticeSwitches) =>
    typeof stored === "object" && stored !== null && typeof (stored as Record<string, unknown>)[key] === "boolean"
      ? ((stored as Record<string, unknown>)[key] as boolean)
      : false;
  return {
    cacheMisses: flag("cacheMisses"),
    cacheWarming: flag("cacheWarming"),
    compactionCosts: flag("compactionCosts"),
    reasoningDrops: flag("reasoningDrops"),
  };
}

/** 存着的设置读到了没有：在读 / 读到了 / 没读出来。没读到之前不画可改的控件（见文件头）。 */
export type ConfigReadState = "loading" | "ready" | "failed";

const jsonEq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** 数字输入 → 子字段：空串 = 不写该子键（沿用 Pi 默认）。 */
const numField = (raw: string): number | undefined => {
  const n = Number(raw);
  return raw !== "" && Number.isFinite(n) && n >= 0 ? n : undefined;
};

const sameToolSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && b.every((x) => a.includes(x));

/** 保温模式下拉：高度、圆角、焦点圈和记忆页的筛选下拉走同一套令牌（`--control-h-md`）。 */
const WARMING_SELECT_CLASS =
  "flex h-(--control-h-md) w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm text-foreground shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50";

/** 从落盘的 defaultTools 反推预设类型（v0.9.1 需求13：null → 全部）。 */
const deriveToolPreset = (tools: string[] | null): ToolPresetType => {
  if (!tools || sameToolSet(tools, PI_ALL_TOOLS)) return "all";
  if (sameToolSet(tools, PI_READONLY_TOOLS)) return "readonly";
  return "custom";
};

export function JishuAgentSettingsBlock({
  agentConfig,
  configState,
  onRetry,
  onSaved,
  onSaveStateChange,
  registerSave,
}: {
  agentConfig: Record<string, unknown> | null;
  /** 存着的设置读到了没有。不给时按「有数据就是读到了」算。 */
  configState?: ConfigReadState;
  /** 没读出来时点「重试」做的事（重读一遍）。 */
  onRetry?: () => void;
  onSaved: () => void;
  /** v0.8.0 需求9 收尾：向宿主页头上报保存可用态（按钮渲染在 ConfigPageShell
      的 actionsSlot，与大标题同行）。 */
  onSaveStateChange?: (state: { dirty: boolean; saving: boolean }) => void;
  /** 注册保存函数（宿主页头按钮调用）。 */
  registerSave?: (save: () => void) => void;
}) {
  const { t } = useTranslation();
  const { manageAgentId } = useAgent();
  const agentId = manageAgentId ?? "";

  const readState: ConfigReadState = configState ?? (agentConfig ? "ready" : "loading");
  // 没读到存着的设置之前不画可改的控件（见文件头）——画不出来，也就没有可保存的改动
  const ready = readState === "ready" && agentConfig !== null;

  const savedCompaction = (agentConfig?.compaction ?? null) as Compaction | null;
  const savedTools = (agentConfig?.defaultTools ?? null) as string[] | null;
  const savedRetry = (agentConfig?.retry ?? null) as Retry | null;
  const savedWarming = cacheWarmingModeIn(agentConfig);
  const savedNotices = noticesIn(agentConfig);

  const [compaction, setCompaction] = useState<Compaction | null>(savedCompaction);
  const [tools, setTools] = useState<string[] | null>(savedTools);
  const [toolPreset, setToolPreset] = useState<ToolPresetType>(deriveToolPreset(savedTools));
  const [retry, setRetry] = useState<Retry | null>(savedRetry);
  const [warming, setWarming] = useState<CacheWarmingMode>(savedWarming ?? DEFAULT_CACHE_WARMING);
  const [notices, setNotices] = useState<NoticeSwitches>(savedNotices);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setCompaction(savedCompaction);
    setTools(savedTools);
    setToolPreset(deriveToolPreset(savedTools));
    setRetry(savedRetry);
    setWarming(savedWarming ?? DEFAULT_CACHE_WARMING);
    setNotices(savedNotices);
    // saved* 由 agentConfig 派生，依赖收敛到它即可。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentConfig]);

  // 预设类型联动落盘值：readonly/all 覆盖为固定工具集，custom 用自定义勾选。
  // v0.9.1 需求13：未配置（null）与全集等价比较（dirty 不误报）；保存时
  // 不写 null——默认语义=全部工具集，删键会让 pi 回落四件，与默认矛盾。
  const toolsPayload =
    toolPreset === "readonly"
      ? [...PI_READONLY_TOOLS]
      : toolPreset === "all"
        ? [...PI_ALL_TOOLS]
        : tools;
  const savedToolsNormalized = savedTools ?? [...PI_ALL_TOOLS];

  // v0.10.1 需求1 C-4：保温模式和人选的不一样才算改过——没设过时界面显示的就是 hub 的默认，
  // 不碰它就不写这个键（启动时后端只在键缺失时写一次默认，这里不重复写）。
  const warmingChanged = warming !== (savedWarming ?? DEFAULT_CACHE_WARMING);
  // v0.10.1 需求1 D11 甲：四个提示开关和存着的不一样才算改过——没碰过就不写这个键（引擎默认全关）。
  const noticesChanged = !jsonEq(notices, savedNotices);

  const dirty =
    !jsonEq(compaction, savedCompaction) ||
    !jsonEq(toolsPayload, savedToolsNormalized) ||
    !jsonEq(retry, savedRetry) ||
    warmingChanged ||
    noticesChanged;

  const save = async () => {
    if (!dirty || saving) return;
    setSaving(true);
    setError(null);
    try {
      // 键级覆盖：3 个键全量提交，null = 删除键恢复 Pi 默认；
      // 未变化的键写入原值，后端合并后等价无操作。
        await invokeCommand("save_config", {
          agentId,
          config: {
            compaction: compaction ?? null,
            defaultTools: toolsPayload,
            retry: retry ?? null,
            ...(warmingChanged ? { cacheWarming: warming } : {}),
            // 四个键一起写：后端是整组替换，只带一个会把别的冲掉
            ...(noticesChanged ? { notices } : {}),
          },
        });
      onSaved();
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  // v0.8.0 需求9 收尾：保存按钮移至页头 actionsSlot——上报状态 + 注册保存。
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    onSaveStateChange?.({ dirty, saving });
  }, [dirty, saving, onSaveStateChange]);
  useEffect(() => {
    registerSave?.(() => void saveRef.current());
  }, [registerSave]);

  // 联动展示：预设类型决定勾选显示与可编辑性（readonly/all 固定不可勾选）。
  // v0.9.1 需求13：custom 的回退=全集——未配置（默认=全部）直接切自定义
  // 时以全集起勾，勾选视图不从"全部"突变回四件。
  const displayTools =
    toolPreset === "readonly"
      ? PI_READONLY_TOOLS
      : toolPreset === "all"
        ? PI_ALL_TOOLS
        : (tools ?? PI_ALL_TOOLS);
  const toolsEditable = toolPreset === "custom";
  const toggleTool = (name: string, on: boolean) => {
    // 需求11 追加三 B：保留不在勾选目录但已激活的工具（codemode 开关写入
    // 的实验工具不在 PI_TOOL_CATALOG，勾选其他工具时不得丢失）。
    const extras = displayTools.filter((t) => !PI_TOOL_CATALOG.includes(t) && t !== name);
    const next = on
      ? [...PI_TOOL_CATALOG.filter((t) => displayTools.includes(t) || t === name), ...extras]
      : displayTools.filter((t) => t !== name);
    setTools(next);
  };

  // 需求11 追加三 B：代码模式（codemode）开关——pi 1.1.0 内置实验工具，
  // 模型可在 quickjs 沙箱写 JS 并行编排其他工具；以 defaultTools 名单一员
  // 落盘（绝对名单语义，spawn --tools 透传激活）。只读预设不适用（禁用）。
  const codemodeOn = (toolsPayload ?? PI_ALL_TOOLS).includes("codemode");
  const toggleCodemode = (on: boolean) => {
    if (toolPreset === "readonly") return;
    const base = toolsPayload ?? PI_ALL_TOOLS;
    const next = on
      ? [...base.filter((t) => t !== "codemode"), "codemode"]
      : base.filter((t) => t !== "codemode");
    setTools(next);
    // 「全部」预设下开启——名单不再是全集，切到自定义保持语义一致
    //（重新装载时 deriveToolPreset 对非已知集合也判 custom）。
    if (on && toolPreset === "all") setToolPreset("custom");
  };

  // 存着的设置没读到之前：只说在读（或说出来、给重试），不画可改的控件
  if (!ready) {
    return readState === "failed" ? (
      <div data-config-read="failed" className="flex flex-col items-center gap-2 py-10 text-sm text-muted-foreground">
        <span>{t("config.loadFailed")}</span>
        {onRetry && (
          <Button variant="outline" size="sm" className="h-7 px-2.5 text-2xs" onClick={onRetry}>
            <RotateCcw className="mr-1 h-3 w-3" />
            {t("common.retry")}
          </Button>
        )}
      </div>
    ) : (
      // 需求27 批次03：读取期画行骨架，不再写「加载中」文字
      <div data-config-read="loading" className="flex flex-col gap-2 py-6">
        <Skeleton className="h-4 w-1/3 rounded-md" />
        <Skeleton className="h-16 w-full rounded-lg" />
        <Skeleton className="h-16 w-full rounded-lg" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-(--state-err-ink)">
          {error}
        </div>
      )}

      {/* 上下文压缩 */}
      <div className="space-y-2.5 rounded-md border border-l1 bg-muted/20 p-3">
        <div className="flex items-center justify-between gap-3">
          <Label className="inline-flex items-center gap-0.5">
            {t("config.compactionTitle")}
            <SectionHelp content={t("config.compactionHelp")} />
          </Label>
          {compaction !== null && (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-2xs text-muted-foreground"
              onClick={() => setCompaction(null)}
            >
              <RotateCcw className="mr-1 h-3 w-3" />
              {t("config.resetToDefault")}
            </Button>
          )}
        </div>
        <div className="flex items-center gap-3">
          <span className="text-sm">{t("projectConfig.compactionEnabled")}</span>
          <Switch
            checked={compaction?.enabled !== false}
            onCheckedChange={(checked) =>
              setCompaction({
                enabled: checked,
                thresholdPercent: compaction?.thresholdPercent,
                keepRecentTokens: compaction?.keepRecentTokens,
              })
            }
          />
        </div>
        {/* v0.8.0 需求9：阈值按窗口百分比（默认 90%）替代绝对 reserveTokens；
            保留近期 token（默认 20000）为压缩执行参数——切割点后的近期内容
            按此预算原文保留，之前的历史被摘要。两项说明经标题旁问号查看。 */}
        <div className="flex flex-wrap gap-3">
          <div className="w-36 space-y-1">
            <Label className="inline-flex items-center gap-0.5 truncate text-xs">
              {t("projectConfig.compactionThreshold")}
              <SectionHelp content={t("projectConfig.compactionThresholdHelp")} />
            </Label>
            <div className="relative">
              <Input
                className="h-8 pr-7 text-sm"
                type="number"
                min={1}
                max={99}
                placeholder="90"
                value={compaction?.thresholdPercent ?? ""}
                onChange={(e) =>
                  setCompaction({
                    enabled: compaction?.enabled,
                    keepRecentTokens: compaction?.keepRecentTokens,
                    thresholdPercent: numField(e.target.value),
                  })
                }
              />
              <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">%</span>
            </div>
          </div>
          <div className="w-36 space-y-1">
            <Label className="inline-flex items-center gap-0.5 truncate text-xs">
              {t("projectConfig.compactionKeepRecent")}
              <SectionHelp content={t("projectConfig.compactionKeepRecentHelp")} />
            </Label>
            <Input
              className="h-8 text-sm"
              type="number"
              min={0}
              placeholder="20000"
              value={compaction?.keepRecentTokens ?? ""}
              onChange={(e) =>
                setCompaction({
                  enabled: compaction?.enabled,
                  thresholdPercent: compaction?.thresholdPercent,
                  keepRecentTokens: numField(e.target.value),
                })
              }
            />
          </div>
        </div>
      </div>

      {/* 缓存保温（v0.10.1 需求1 C-4）：三选一；没设过时显示的是 hub 的默认，不碰就不写这个键 */}
      <div className="space-y-2.5 rounded-md border border-l1 bg-muted/20 p-3" data-cache-warming="">
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor="jishu-cache-warming" className="inline-flex items-center gap-0.5">
            {t("config.cacheWarmingTitle")}
            <SectionHelp content={t("config.cacheWarmingHelp")} />
          </Label>
          {warming !== DEFAULT_CACHE_WARMING && (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-2xs text-muted-foreground"
              onClick={() => setWarming(DEFAULT_CACHE_WARMING)}
            >
              <RotateCcw className="mr-1 h-3 w-3" />
              {t("config.resetToDefault")}
            </Button>
          )}
        </div>
        <div className="space-y-1.5 sm:max-w-[280px]">
          <select
            id="jishu-cache-warming"
            value={warming}
            onChange={(e) => setWarming(e.target.value as CacheWarmingMode)}
            className={WARMING_SELECT_CLASS}
          >
            <option value="off">{t("config.cacheWarmingOff")}</option>
            <option value="streaming">{t("config.cacheWarmingStreaming")}</option>
            <option value="idle">{t("config.cacheWarmingIdle")}</option>
          </select>
        </div>
        <p className="text-2xs leading-relaxed text-muted-foreground/70">
          {
            {
              off: t("config.cacheWarmingHint_off"),
              streaming: t("config.cacheWarmingHint_streaming"),
              idle: t("config.cacheWarmingHint_idle"),
            }[warming]
          }
        </p>
        {/* v0.10.1 需求1 D11 甲：四类提示的开关——默认都关（和引擎一样）；没碰过的不写这个键 */}
        <div className="space-y-1.5 border-t border-l1 pt-2.5" data-session-notices="">
          <Label className="inline-flex items-center gap-0.5">
            {t("config.sessionNoticesTitle")}
            <SectionHelp content={t("config.sessionNoticesHelp")} />
          </Label>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
            {(
              [
                ["cacheMisses", t("config.noticeCacheMisses")],
                ["cacheWarming", t("config.noticeCacheWarming")],
                ["compactionCosts", t("config.noticeCompactionCosts")],
                ["reasoningDrops", t("config.noticeReasoningDrops")],
              ] as const
            ).map(([key, label]) => (
              <label key={key} className="inline-flex items-center gap-1.5">
                <input
                  id={`jishu-notice-${key}`}
                  type="checkbox"
                  className="h-3 w-3"
                  checked={notices[key]}
                  onChange={(e) => setNotices({ ...notices, [key]: e.target.checked })}
                />
                {label}
              </label>
            ))}
          </div>
        </div>
      </div>

      {/* 初始工具集 */}
      <div className="space-y-2.5 rounded-md border border-l1 bg-muted/20 p-3">
        <div className="flex items-center justify-between gap-3">
          <Label className="inline-flex items-center gap-0.5">
            {t("config.defaultToolsTitle")}
            <SectionHelp content={t("config.defaultToolsHelp")} />
          </Label>
          {toolsEditable && savedTools !== null && (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-2xs text-muted-foreground"
              onClick={() => setTools(null)}
            >
              <RotateCcw className="mr-1 h-3 w-3" />
              {t("config.resetToDefault")}
            </Button>
          )}
        </div>
        <div className="space-y-1.5 sm:max-w-[280px]">
          <Label htmlFor="jishu-tool-preset" className="text-xs">
            {t("config.toolPresetType")}
          </Label>
          <select
            id="jishu-tool-preset"
            value={toolPreset}
            onChange={(e) => setToolPreset(e.target.value as ToolPresetType)}
            className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <option value="all">{t("config.toolPresetAll")}</option>
            <option value="readonly">{t("config.toolPresetReadonly")}</option>
            <option value="custom">{t("config.toolPresetCustom")}</option>
          </select>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
          {PI_TOOL_CATALOG.map((name) => (
            <label
              key={name}
              className={`inline-flex items-center gap-1.5 ${toolsEditable ? "" : "opacity-70"}`}
            >
              <input
                type="checkbox"
                className="h-3 w-3"
                disabled={!toolsEditable}
                checked={displayTools.includes(name)}
                onChange={(e) => toggleTool(name, e.target.checked)}
              />
              {t(`config.tools.${name}`)}
            </label>
          ))}
        </div>
        <div className="flex items-center gap-2.5 text-xs">
          <Switch
            checked={codemodeOn}
            disabled={toolPreset === "readonly"}
            onCheckedChange={toggleCodemode}
            aria-label={t("config.codemode", "代码模式（实验）")}
          />
          <span className="font-medium">{t("config.codemode", "代码模式（实验）")}</span>
          <span className="text-2xs text-muted-foreground/80">
            {t(
              "config.codemodeHint",
              "模型可在沙箱内写脚本并行编排工具（quickjs 隔离，无网络与文件系统访问）；对全体新会话生效",
            )}
          </span>
        </div>
        <p className="text-2xs leading-relaxed text-muted-foreground/70">
          {toolPreset === "readonly"
            ? t("config.toolPresetReadonlyHint")
            : toolPreset === "all"
              ? t("config.toolPresetAllHint")
              : t("config.defaultToolsCustomHint")}
        </p>
      </div>

      {/* 请求重试 */}
      <div className="space-y-2.5 rounded-md border border-l1 bg-muted/20 p-3">
        <div className="flex items-center justify-between gap-3">
          <Label className="inline-flex items-center gap-0.5">
            {t("config.retryTitle")}
            <SectionHelp content={t("config.retryHelp")} />
          </Label>
          {retry !== null && (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-2xs text-muted-foreground"
              onClick={() => setRetry(null)}
            >
              <RotateCcw className="mr-1 h-3 w-3" />
              {t("config.resetToDefault")}
            </Button>
          )}
        </div>
        <div className="flex items-center gap-3">
          <span className="text-sm">{t("config.retryEnabled")}</span>
          <Switch
            checked={retry?.enabled !== false}
            onCheckedChange={(checked) =>
              setRetry({
                enabled: checked,
                maxRetries: retry?.maxRetries,
                baseDelayMs: retry?.baseDelayMs,
              })
            }
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1">
            <Label className="truncate text-xs">{t("config.retryMaxRetries")}</Label>
            <Input
              className="h-8 text-sm"
              type="number"
              min={0}
              placeholder="10"
              value={retry?.maxRetries ?? ""}
              onChange={(e) =>
                setRetry({
                  enabled: retry?.enabled,
                  baseDelayMs: retry?.baseDelayMs,
                  maxRetries: numField(e.target.value),
                })
              }
            />
          </div>
          <div className="space-y-1">
            <Label className="truncate text-xs">{t("config.retryBaseDelay")}</Label>
            <Input
              className="h-8 text-sm"
              type="number"
              min={0}
              placeholder="2000"
              value={retry?.baseDelayMs ?? ""}
              onChange={(e) =>
                setRetry({
                  enabled: retry?.enabled,
                  maxRetries: retry?.maxRetries,
                  baseDelayMs: numField(e.target.value),
                })
              }
            />
          </div>
        </div>
        <p className="text-2xs leading-relaxed text-muted-foreground/70">
          {t("config.retryDefaultHint")}
        </p>
      </div>
    </div>
  );
}
