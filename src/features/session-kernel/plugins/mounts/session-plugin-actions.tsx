import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { listSessionPlugins } from "../registry";
import { getPluginBehavior } from "../config-plane";
// 批次5 能力中心常驻定位（动作位）+ 差异性完善（06 ui.confirm）。
import { useInstallSpotlight } from "../../shell/install-spotlight";
import type { HeaderActionMount, SessionKernelContext, SessionPluginDescriptor } from "../types";

/**
 * header-action 的取材与可见性过滤（v0.10.2 需求13）：先过启用集，再过挂载
 * 点声明的 `visible(ctx)`——缺省恒显示（存量挂载零改动）。导出成纯函数：
 * 宿主与单测同源。
 */
export function visibleHeaderActions(
  plugins: SessionPluginDescriptor[],
  enabled: Set<string>,
  ctx: SessionKernelContext,
): Array<{ mount: HeaderActionMount; pluginId: string }> {
  return plugins
    .filter((plugin) => enabled.has(plugin.id))
    .flatMap((plugin) =>
      plugin.mounts
        .filter((mount): mount is HeaderActionMount => mount.kind === "header-action")
        .filter((mount) => mount.visible?.(ctx) ?? true)
        .map((mount) => ({ mount, pluginId: plugin.id })),
    );
}

/**
 * 执行一个头部动作（v0.9.2 需求1 M4 确立、v0.10.3 需求6 收成单源）：
 * 行为键「执行前确认」（ui.confirm）开着就先弹确认框，确认了才调挂载点的
 * onClick。按钮行宿主与「…」菜单项共用这一条。
 */
async function runHeaderAction(
  action: HeaderActionMount,
  pluginId: string,
  label: string,
  ctx: SessionKernelContext,
  confirmDialog: ReturnType<typeof useConfirmDialog>["confirm"],
  t: ReturnType<typeof useTranslation>["t"],
): Promise<void> {
  const needConfirm = getPluginBehavior(pluginId).confirm === true;
  if (needConfirm) {
    const ok = await confirmDialog({
      title: label,
      description: t("plugins.behaviorConfirmRun", "该动作已开启「执行前确认」——确认执行？"),
    });
    if (!ok) return;
  }
  action.onClick(ctx);
}

/**
 * 「…」菜单第二组的数据源（v0.10.3 需求6）：可见的插件头部动作收进会话头的
 * 「…」菜单当文字行。挂载点契约（HeaderActionMount）不动，挂法只换渲染位置——
 * 从排在按钮行末尾改为进菜单；动作变多菜单跟着变长，不另起二级菜单。
 *
 * 返回的 confirmNode 必须挂在组件树里（useConfirmDialog 契约），菜单关了也要
 * 在：菜单项点下去先关菜单再弹确认框。
 */
export interface SessionPluginMenuItem {
  /** 稳定键：插件id + 挂载点序号。 */
  key: string;
  /** 菜单行文字（t(labelKey, labelFallback)）。 */
  label: string;
  icon?: ComponentType<{ className?: string }>;
  /** 执行：先问「执行前确认」（开启了的插件），再调挂载点的 onClick。 */
  run(): void;
}

export function useSessionPluginMenuItems(
  ctx: SessionKernelContext,
  enabled: Set<string>,
): { items: SessionPluginMenuItem[]; confirmNode: ReactNode } {
  const { t } = useTranslation();
  const { confirm: confirmDialog, dialogNode } = useConfirmDialog();
  const actions = visibleHeaderActions(listSessionPlugins(), enabled, ctx);
  const items: SessionPluginMenuItem[] = actions.map(({ mount, pluginId }, index) => {
    const label = t(mount.labelKey, mount.labelFallback);
    return {
      key: `${pluginId}:${index}`,
      label,
      icon: mount.icon,
      run: () => {
        void runHeaderAction(mount, pluginId, label, ctx, confirmDialog, t);
      },
    };
  });
  return { items, confirmNode: dialogNode };
}

/**
 * 会话头部动作宿主（v0.9.2 需求1 M4）：渲染已启用插件的 header-action
 * 挂载点（导出等轻动作按钮）。通用容器，无插件专属逻辑。
 *
 * v0.10.3 需求6：头部动作从「排在按钮行末尾」改收进会话头的「…」菜单第二组——
 * 本文件另导出菜单项的数据源 hook（useSessionPluginMenuItems），按钮行宿主由
 * 会话头改版接走后删除。
 *
 * 行为键「执行前确认」（ui.confirm）：点击后先弹
 * 确认框再执行动作。快捷键触发（ui.shortcut）由 panel-layer 快捷键框架
 * 统一承接（面板 toggle 语义；纯动作键位后续批次）。
 */
export function SessionPluginActions({
  ctx,
  enabled,
}: {
  ctx: SessionKernelContext;
  enabled: Set<string>;
}) {
  const { t } = useTranslation();
  const { confirm: confirmDialog, dialogNode: confirmDialogNode } = useConfirmDialog();
  // 能力中心「常驻挂件 · 点击定位」：动作位按钮脉冲一次。
  const spotlight = useInstallSpotlight();
  const [pulsing, setPulsing] = useState(false);
  useEffect(() => {
    if (!spotlight) return;
    // 任意 spotlight 目标含 header-action 挂载即脉冲本区（定位语义）。
    const target = listSessionPlugins().find(
      (p) =>
        p.id === spotlight.pluginId && p.mounts.some((m) => m.kind === "header-action"),
    );
    if (!target) return;
    setPulsing(true);
    const timer = window.setTimeout(() => setPulsing(false), 3000);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spotlight?.seq]);

  const actions = visibleHeaderActions(listSessionPlugins(), enabled, ctx);

  const runAction = async (action: HeaderActionMount, pluginId: string, label: string) => {
    await runHeaderAction(action, pluginId, label, ctx, confirmDialog, t);
  };

  if (actions.length === 0) return null;

  if (actions.length === 0) return null;
  return (
    <span
      className={
        pulsing ? "inline-flex animate-pulse rounded-md ring-2 ring-primary/60" : "inline-flex"
      }
    >
      {actions.map(({ mount: action, pluginId }, index) => {
        const Icon = action.icon;
        const label = t(action.labelKey, action.labelFallback);
        return (
          <button
            key={`${pluginId}:${index}`}
            type="button"
            title={label}
            aria-label={label}
            onClick={() => void runAction(action, pluginId, label)}
            className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-fast hover:bg-hover hover:text-foreground"
          >
            {Icon ? <Icon className="h-4 w-4" /> : null}
          </button>
        );
      })}
      {/* useConfirmDialog 契约：须渲染 dialogNode，否则 confirm() 永不落定。 */}
      {confirmDialogNode}
    </span>
  );
}
