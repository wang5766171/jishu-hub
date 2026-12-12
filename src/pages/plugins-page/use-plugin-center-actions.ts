/**
 * 插件中心的动作层（v0.10.1 需求1 B4-2：从 PluginsPage 拆出来，只搬位置、不改行为）。
 * 开关（含关闭前的风险确认）/ 卸载 / 导入扩展 / 重新加载 / 安装，和「哪些件正忙着」的两份名单。
 * v0.10.0 评审留的第 6 件：风险确认逻辑原来堆在页面里。
 * 原来是组件里的闭包；要用到的对话框、重读函数和「谁给哪个扩展提供界面」的登记从这里显式传进去（deps）。
 */
import { useCallback, useState, type Dispatch, type SetStateAction } from "react";
import type { useTranslation } from "react-i18next";
import type { AgentStatus } from "@/agents/types";
import { invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";
import type { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { pluginDisplayName, RISKY_PLUGIN_IDS, type ExtGuiDep, type PluginDescriptor } from "./model";

/** 动作层要用到的对话框、重读函数和登记。 */
export interface PluginCenterActionsDeps {
  t: ReturnType<typeof useTranslation>["t"];
  alertDialog: ReturnType<typeof useConfirmDialog>["alert"];
  confirmDialog: ReturnType<typeof useConfirmDialog>["confirm"];
  /** 重读插件清单和各个台账（数据层给的）。 */
  refresh: () => Promise<void>;
  /** 重读扩展登记簿与「界面依赖」索引。 */
  refreshExtGui: () => void;
  /** 清单读取中的标记（重新加载时用）。 */
  setLoading: Dispatch<SetStateAction<boolean>>;
  /** 重读智能体健康度（装完智能体后用）。 */
  refreshHealth: (opts?: { silent?: boolean }) => Promise<void>;
  /** 插件 → 它给哪些扩展提供界面（卸载前的提示用）。 */
  pluginDeps: Map<string, ExtGuiDep[]>;
}

export function usePluginCenterActions(deps: PluginCenterActionsDeps) {
  const { t, alertDialog, confirmDialog, refresh, refreshExtGui, setLoading, refreshHealth, pluginDeps } = deps;
  /** 正在执行动作的插件 id（按钮灰掉防重复点）。 */
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  /** 正在安装的智能体 id。 */
  const [installingIds, setInstallingIds] = useState<Set<string>>(new Set());


  const withBusy = useCallback(
    async (id: string, action: () => Promise<void>) => {
      setBusyIds((prev) => new Set(prev).add(id));
      try {
        await action();
        await refresh();
      } catch (err) {
        void alertDialog({ title: t("plugins.actionFailed"), description: String(err) });
      } finally {
        setBusyIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
    },
    [alertDialog, refresh, t],
  );

  // v0.10.0 需求6-B：内置扩展可关了（只有核心引擎不可关）。关掉下面这些件
  // 影响大——关闭前弹一次确认把后果说清楚：安全类（工具审批 / 批量守卫）、
  // 两个总闸（MCP / 技能）、别的能力依赖它的两件（插件工具调用 / 会话上下文）。
  const handleToggle = useCallback(
    (plugin: PluginDescriptor, enabled: boolean) => {
      void withBusy(plugin.id, async () => {
        if (!enabled && RISKY_PLUGIN_IDS.has(plugin.id)) {
          const ok = await confirmDialog({
            title: t("plugins.disableRiskTitle", { name: pluginDisplayName(plugin, t) }),
            description: t(
              `plugins.disableRisk_${plugin.id.replace(/[.-]/g, "_")}`,
              t("plugins.disableRiskGeneric"),
            ),
            confirmText: t("plugins.disableRiskConfirm"),
          });
          if (!ok) return;
        }
        try {
          await invokeCommand("plugin_set_enabled", {
            pluginId: plugin.id,
            enabled,
          });
        } catch (err) {
          // 开关已经记下、只是随包扩展部署到智能体目录的文件没对齐（删不掉 / 写不上）：后端把原因报上来。
          // 先把清单刷成真实状态（开关显示已记下的那一侧），再把原因给人看——withBusy 出错时不刷新。
          await refresh();
          throw err;
        }
      });
    },
    [withBusy, confirmDialog, t],
  );

  const handleRemove = useCallback(
    (plugin: PluginDescriptor) => {
      void (async () => {
        // 需求4 D4-8b：适配插件卸载提示——告知其呈现的扩展将失去此界面。
        const deps = pluginDeps.get(plugin.id);
        const depsNote =
          deps && deps.length > 0
            ? "\n" + t("market.uninstallAdapterWarn", {
                defaultValue: "该插件为「{{ext}}」提供界面——卸载后该扩展失去此界面（扩展本体不受影响）",
                ext: deps.map((d) => d.display).join("、"),
              })
            : "";
        const ok = await confirmDialog({
          title: t("plugins.removeTitle", { name: pluginDisplayName(plugin, t) }),
          description: t("plugins.removeDesc") + depsNote,
          confirmText: t("plugins.removeConfirm"),
          variant: "destructive",
        });
        if (!ok) return;
        await withBusy(plugin.id, async () => {
          await invokeCommand("plugin_remove", { pluginId: plugin.id });
        });
        refreshExtGui();
      })();
    },
    [confirmDialog, pluginDeps, refreshExtGui, t, withBusy],
  );

  /** 7c 层二：导入扩展（文件选择 → 摘要确认 → 复制，默认不启用——
   * 启用经发现卡「启用」动作）。 */
  const handleImportExtension = async (): Promise<void> => {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const picked = await open({
        multiple: false,
        filters: [{ name: t("plugins.extImportFilterName", "智能体扩展"), extensions: ["ts"] }],
      });
      if (typeof picked !== "string" || !picked) return;
      const target = await invokeCommand<string>("pi_extension_import", { path: picked });
      await alertDialog({
        title: t("plugins.extImportedTitle", "扩展已导入（默认不启用）"),
        description: t("plugins.extImportedDesc", {
          defaultValue: "{{path}} —— 启用请重启或稍后经「发现新扩展」提示卡点「启用」（注册 settings.json 后下次会话生效）。",
          path: target,
        }),
      });
    } catch (err) {
      await alertDialog({ title: t("plugins.extImportFailed", "导入失败"), description: String(err) });
    }
  };

  const handleReload = useCallback(async () => {
    setLoading(true);
    try {
      await invokeCommand("plugin_reload");
      await refresh();
    } catch (err) {
      devLog("plugin", "Failed to reload plugins:", err);
    } finally {
      setLoading(false);
    }
  }, [refresh]);

  /** 需求5：安装（精简版 env-check 流程——提权询问 + install_agent_command）。 */
  const handleInstall = useCallback(
    (plugin: PluginDescriptor, status: AgentStatus) => {
      const command = status.native_install_command || status.install_hint;
      if (!command) return;
      void (async () => {
        setInstallingIds((prev) => new Set(prev).add(plugin.id));
        try {
          let needsElevation = false;
          try {
            needsElevation = await invokeCommand<boolean>(
              "install_command_needs_elevation",
              { command },
            );
          } catch {
            // 查询失败不阻断：按无需提权继续，由安装命令自身给出结果。
          }
          if (needsElevation) {
            const agreed = await confirmDialog({
              title: t("env.elevationTitle"),
              description: t("env.elevationDesc", {
                defaultValue: "安装「{{name}}」需要管理员权限，授权窗口（UAC）中点击「是」完成。",
                name: pluginDisplayName(plugin, t),
              }),
              confirmText: t("env.elevationConfirm"),
              cancelText: t("common.cancel", "取消"),
            });
            if (!agreed) return;
          }
          const installResult = await invokeCommand<string>("install_agent_command", {
            command,
          });
          if (installResult && !installResult.includes("[PATH_ADDED]")) {
            void alertDialog({ title: t("env.installSuccess", "安装成功"), description: installResult });
          }
          await refreshHealth();
          await refresh();
        } catch (err) {
          void alertDialog({
            title: t("env.installFailed", "安装失败"),
            description: String(err),
          });
        } finally {
          setInstallingIds((prev) => {
            const next = new Set(prev);
            next.delete(plugin.id);
            return next;
          });
        }
      })();
    },
    [alertDialog, confirmDialog, refresh, refreshHealth, t],
  );

  return { busyIds, installingIds, withBusy, handleToggle, handleRemove, handleImportExtension, handleReload, handleInstall };
}
