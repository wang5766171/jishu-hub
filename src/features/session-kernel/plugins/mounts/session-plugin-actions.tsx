import { type ComponentType, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { listSessionPlugins } from "../registry";
import { getPluginBehavior } from "../config-plane";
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
 * onClick。原来按钮行宿主与现在「…」菜单项共用这一条。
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
 * 会话头部动作宿主（v0.9.2 需求1 M4）→ v0.10.3 需求6 拆走：头部动作从「排在按钮
 * 行末尾」改收进会话头的「…」菜单第二组，本文件只留数据面——可见性过滤
 * （visibleHeaderActions）、执行单源（runHeaderAction）、菜单项数据源
 * （useSessionPluginMenuItems）。挂载点契约（HeaderActionMount）不动；
 * 「执行前确认」（ui.confirm）口径不变；装后定位脉冲由会话头的「…」触发钮承接
 * （pages/session-header.tsx）。
 *
 * 「…」菜单第二组的数据源：可见的插件头部动作收进会话头的「…」菜单当文字行。
 * 动作变多菜单跟着变长，不另起二级菜单。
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
