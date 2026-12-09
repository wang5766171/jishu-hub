/**
 * 需求25 P2：混合插件安装确认卡（安全阀）。
 *
 * 场景：agent（jishu agent）在会话内写好 plugin.toml + component.js，
 * 经 `jishu-cli plugins add-hybrid <目录>` 安装落盘（或手工放置）后，
 * hub 前端检测到新装的混合插件 → 弹出确认卡展示关键信息（名称/挂载点/
 * 代码行数/文件路径）→ 用户点「启用」→ plugin_set_enabled(true) 生效；
 * 点「暂不」→ 保持禁用（不注入 script）。
 *
 * 输入源：hub 内部命令 plugin_confirm_pending（读取后端记录的待确认列表）。
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invokeCommand } from "@/hooks/use-invoke";
import { ShieldAlert, Check, RefreshCw, X } from "lucide-react";
import { UniModal } from "@/components/ui/uni-modal";
// 5a（v0.9.5 需求1，原需求26）：安装后自动展示——面板自动展开/挂件高亮/
// 测试通知，复用既有面板激活性与动作命令链。
import { requestPanelActivation } from "@/features/session-kernel/shell/panel-activation";
import { requestInstallSpotlight } from "@/features/session-kernel/shell/install-spotlight";
// v0.9.7 需求3 C1：会话创建链路的回跳闭环（openManagePage 事件通道）。
import { openManagePage } from "@/lib/app-nav";

interface PendingAssetInfo {
  /** 资产文件名（平铺于插件根目录）。 */
  name: string;
  /** 字节数。 */
  size: number;
  /** sha256 前 8 位（核对指纹）。 */
  sha8: string;
}

interface PendingHybridPlugin {
  /** 插件 id（session.xxx）。 */
  id: string;
  /** 显示名。 */
  name: string;
  /** 挂载点描述。 */
  mount: string;
  /** 代码文件行数。 */
  codeLines: number;
  /** 插件目录绝对路径。 */
  dir: string;
  /** 需求14 M1（02 §7 确认卡增强）：资产文件清单（名/字节/指纹）——
   *  echarts.min.js 这类随插件分发的库对用户可见可核对（旧标记无此字段）。 */
  assets?: PendingAssetInfo[];
  /** 能力接管范围摘要（如「将接管 echarts 语言代码块渲染」）。 */
  takeover?: string | null;
  /** 需求14 M3（B4/02 §5.2）：桥插件携带的可执行体清单——最高警示级
   *（启用即随插件启动第三方可执行体）。 */
  bridges?: string[];
}

/** 资产体积可读化（B/KB/MB）。 */
function fmtAssetSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/** 轮询间隔：安装后 CLI 侧即时广播 plugins-changed 但确认卡需要额外数据，
 *  每 5s 刷新一次（轻量——后端在无待确认项时返回空数组）。 */
const POLL_INTERVAL_MS = 5000;

/** 5a：启用后自动展示（按 pending.mount 分派）。 */
function afterEnableShowcase(item: PendingHybridPlugin, t: (k: string, o?: Record<string, unknown>) => string): void {
  switch (item.mount) {
    case "dock-panel":
    case "sidebar-panel":
      // 面板自动展开：等 plugins-changed → loader 热重建（异步）后面板
      // 可挂载，延迟后再请求激活（requestPanelActivation 复用 openPanel
      // 命令链——dock 悬浮展开 / sidebar 侧栏顶开，单选互斥）。
      window.setTimeout(() => requestPanelActivation(item.id), 900);
      break;
    case "rail-widget":
    case "composer-trailing":
      // 挂件位置高亮闪烁一次（rail 宿主消费 spotlight；composer 挂件同链）。
      window.setTimeout(() => requestInstallSpotlight(item.id), 900);
      break;
    case "event-hook":
      // 测试通知：确认通知通道畅通（复用 desktop-notify 动作的后端命令）。
      window.setTimeout(() => {
        void invokeCommand("desktop_notify_send", {
          title: t("hybridConfirm.notifyTitle"),
          body: t("hybridConfirm.notifyBody"),
          sessionId: null,
          sound: null,
        }).catch(() => undefined);
      }, 600);
      break;
    case "pipeline":
      // 流水线：纯声明、无会话内挂载，启用后没有可展示的效果。
      break;
    default:
      break;
  }
}

export function HybridInstallConfirmation() {
  const { t } = useTranslation();
  const [pending, setPending] = useState<PendingHybridPlugin[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const result = await invokeCommand<PendingHybridPlugin[]>(
        "plugin_confirm_pending",
      );
      setPending(result ?? []);
    } catch {
      // 命令不存在（老后端）或后端错误——静默
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const confirm = useCallback(async (id: string, enabled: boolean) => {
    setBusyId(id);
    try {
      await invokeCommand("plugin_set_enabled", { pluginId: id, enabled });
      setPending(prev => prev.filter(p => p.id !== id));
      if (enabled) {
        // v0.9.7 需求3 C1 回跳闭环：会话创建链路发起时留了标记——启用成功
        // 跳回插件中心（事件通道切 tab，P2-7）+ 新插件聚光，替代默认展示。
        let createReturn = false;
        try {
          createReturn = sessionStorage.getItem("jishu-plugin-create-return") === "1";
          if (createReturn) sessionStorage.removeItem("jishu-plugin-create-return");
        } catch {
          /* sessionStorage 不可用——走默认展示 */
        }
        if (createReturn) {
          openManagePage("plugins");
          window.dispatchEvent(
            new CustomEvent("jishu:plugin-spotlight", { detail: { id } }),
          );
          return;
        }
        // 5a：装好了在哪用？——按挂载形态自动展示（不用去能力中心找）。
        const item = pending.find(p => p.id === id);
        if (item) afterEnableShowcase(item, t);
      }
    } finally {
      setBusyId(null);
    }
  }, [pending, t]);

  if (pending.length === 0) return null;

  // 批次1：统一弹窗外壳（不可关闭——安全阀语义，preventClose 固定）；
  // 卡片本身为安全警示形态，中和 UniModal 卡底色（透明壳）——外框不要「弹窗面的底」
  //（bg-[image:none]，守卫 src/modal-surface.test.ts 登记过），卡片自己各带一层底。
  return (
    <UniModal
      open
      onClose={() => undefined}
      preventClose
      label={t("hybridConfirm.label")}
      className="w-auto max-w-none border-0 bg-transparent shadow-none bg-[image:none]"
    >
      <div className="flex max-w-[96vw] items-center justify-center gap-4 overflow-x-auto p-2">
      {pending.map((p) => (
        <div
          key={p.id}
          className={
            (p.bridges ?? []).length > 0
              ? "w-[min(480px,92vw)] shrink-0 rounded-xl border border-red-500/60 bg-[image:var(--surface-panel)] p-5 shadow-2xl"
              : "w-[min(480px,92vw)] shrink-0 rounded-xl border border-amber-500/40 bg-[image:var(--surface-panel)] p-5 shadow-2xl"
          }
        >
          <div className="flex items-start gap-3">
            <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-500" />
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold text-foreground">
                {t("hybridConfirm.title")}
              </div>
              <div className="mt-2 space-y-1 text-xs text-muted-foreground">
                <div><span className="text-foreground/80">{p.name}</span>（{p.id}）</div>
                <div>{t("hybridConfirm.mountLine", { mount: p.mount, lines: p.codeLines })}</div>
                {p.takeover ? (
                  <div className="text-amber-600 dark:text-amber-400">{t("hybridConfirm.takeover", { scope: p.takeover })}</div>
                ) : null}
                {(p.bridges ?? []).length > 0 ? (
                  <div className="rounded-md border border-red-500/50 bg-red-500/5 px-2 py-1.5 text-red-600 dark:text-red-400">
                    {t("hybridConfirm.bridgeWarn", { bridges: (p.bridges ?? []).join("、") })}
                  </div>
                ) : null}
                {(p.assets ?? []).length > 0 ? (
                  <div className="rounded-md border border-l1 bg-muted/30 px-2 py-1.5 font-mono text-2xs leading-relaxed">
                    {(p.assets ?? []).map((a) => (
                      <div key={a.name} className="flex justify-between gap-2">
                        <span className="break-all text-foreground/70">{a.name}</span>
                        <span className="shrink-0 text-muted-foreground/60">
                          {fmtAssetSize(a.size)} · {a.sha8}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
                <div className="font-mono text-2xs break-all text-muted-foreground/60">{p.dir}</div>
              </div>
              <div className="mt-3 rounded-md border border-l1 bg-muted/30 px-3 py-2 text-2xs leading-relaxed text-muted-foreground">
                {t("hybridConfirm.notice")}
              </div>
              <div className="mt-4 flex gap-2">
                <button
                  type="button"
                  disabled={busyId === p.id}
                  onClick={() => void confirm(p.id, true)}
                  className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                >
                  <Check className="h-3.5 w-3.5" />
                  {t("hybridConfirm.enable")}
                </button>
                <button
                  type="button"
                  disabled={busyId === p.id}
                  onClick={() => void confirm(p.id, false)}
                  className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-hover disabled:opacity-50"
                >
                  <X className="h-3.5 w-3.5" />
                  {t("hybridConfirm.later")}
                </button>
              </div>
            </div>
          </div>
        </div>
      ))}
      </div>
    </UniModal>
  );
}

// ── v0.9.8 需求10-①：CLI 启停变更确认卡（D3 用户裁决）──────────────────────
// CLI（jishu-cli plugins enable/disable）改启停后落 `.cli-plugin-changed` 标记
// （跨进程信箱，.pending-confirm 同款模式）；本卡轮询消费，用户点「同步」走
// plugin_reload（读新 plugins.json 热重建 + plugins-changed 广播），「暂不」
// 仅关卡（不阻塞 CLI，状态留待下次手动重载）。与安装确认卡互不影响。

interface CliPluginChange {
  id: string;
  action: "enable" | "disable" | string;
  at?: string;
}

export function CliPluginChangeCard() {
  const { t } = useTranslation();
  const [changes, setChanges] = useState<CliPluginChange[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [syncFailed, setSyncFailed] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const result = await invokeCommand<{ changes?: CliPluginChange[] } | null>(
        "cli_plugin_changed_poll",
      );
      if (result?.changes?.length) {
        setChanges((prev) => [...prev, ...result.changes!]);
      }
    } catch {
      // 命令不存在（老后端）或后端错误——静默
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const sync = useCallback(async () => {
    setSyncing(true);
    setSyncFailed(false);
    try {
      await invokeCommand("plugin_reload");
      setChanges([]);
    } catch (err) {
      // v0.9.8 评审修复轮 R2：重载失败要让用户看得见——此前只有 finally，
      // 失败时卡上没有任何变化，用户不知道这一下点没点成。清单保留，可重试。
      console.error("plugin_reload failed:", err);
      setSyncFailed(true);
    } finally {
      setSyncing(false);
    }
  }, []);

  if (changes.length === 0) return null;

  return (
    <UniModal
      open
      onClose={() => setChanges([])}
      label={t("cliChange.label")}
      className="w-auto max-w-md"
    >
      <div className="flex flex-col gap-3 p-5" data-cli-change-card="">
        <div className="flex items-center gap-2 text-sm font-medium text-foreground">
          <RefreshCw className="h-4 w-4 text-primary-ink" />
          {t("cliChange.title", "命令行修改了插件状态")}
        </div>
        <div className="flex max-h-40 flex-col gap-1 overflow-y-auto text-xs text-muted-foreground">
          {changes.map((c, i) => (
            <div key={`${c.id}-${c.at ?? i}`} className="flex items-center gap-2">
              <span className="font-mono text-foreground/85">{c.id}</span>
              <span>
                {c.action === "enable"
                  ? t("cliChange.enabled", "已启用")
                  : t("cliChange.disabled", "已停用")}
              </span>
            </div>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">
          {t("cliChange.hint", "同步后插件中心立即应用最新状态。")}
        </p>
        {syncFailed && (
          <p className="text-xs text-(--state-err-ink)" role="alert">
            {t("cliChange.syncFailed")}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            disabled={syncing}
            onClick={() => setChanges([])}
            className="rounded-lg border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-hover disabled:opacity-50"
          >
            {t("cliChange.later", "暂不同步")}
          </button>
          <button
            type="button"
            disabled={syncing}
            onClick={() => void sync()}
            className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {syncing ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
            {t("cliChange.sync", "同步")}
          </button>
        </div>
      </div>
    </UniModal>
  );
}
