/**
 * 访问/权限模式域（v0.9.3 需求10 M3 设置面板接线，chat-page 拆解）：
 * 三种提供方（project_settings / hub_tool_mode / agent_config）的当前模式
 * 加载、选项/标签派生、变更保存、刷新键整体迁出。
 *
 * 职责边界：本钩子拥有 projectSettings 查询、外部模式查询与 accessRefreshKey
 * 刷新键——全部读写点在域内；页面消费派生值与 handleChange/refresh。
 *
 * 当前模式的值只有后端读回来的那一个（v0.10.0 D5）：读回来之前 `value` 为
 * null、`status` 是 "loading"，读失败是 "error"——界面在这两种状态下显示中性的
 * 文字，不拿任何具体模式（尤其不是最宽松的那一档）顶替显示。
 *
 * 任务模式（v0.10.2 需求15 批次04，D19）：`taskMode` 为真时选项里没有「只读模式」，
 * 读回来的值是只读时 `value` / 按钮文字按生效档位显示「完全访问」（显示的是事实——
 * 任务会话的引擎不带只读白名单，与后端 `policy::effective_tool_mode` 同一条换算）。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { invokeCommand } from "@/hooks/use-invoke";
import { useInvoke } from "@/hooks/use-invoke";
import type { ProjectSettings } from "@/types";

export interface AccessModeDeps {
  activeId: string | null;
  /** 智能体声明的权限模式枚举（空 = 不支持切换）。 */
  permissionModes: string[];
  /** 提供方："project_settings" | "hub_tool_mode" | "agent_config" | null。 */
  permissionModeProvider: string | null;
  /** 项目根（project_settings 提供方读写用）。 */
  projectPath: string | null;
  /** 任务模式（v0.10.2 需求15 批次04，用户裁决 D19「任务模式下不提供只读模式」）：这一屏是
   *  任务会话（发起页 / 主会话 / 步骤会话）时为真——选项里没有「只读模式」，全局档位是只读时
   *  按生效档位显示「完全访问」（显示的是事实：任务会话的引擎永远不带只读白名单）。 */
  taskMode: boolean;
}

/**
 * 当前模式值的状态：
 * - "loading"：还没读回来，`value` 为 null；
 * - "error"：读取失败，`value` 为 null（仍可打开菜单去选）；
 * - "ready"：`value` 是后端给的值（后端没设过时为 null）。
 */
export type AccessModeStatus = "loading" | "error" | "ready";

/** 一次成功 / 失败的外部模式读取；只在与当前的提供方、智能体、刷新键都对得上时才算数。 */
interface ModeRead {
  provider: string;
  agentId: string | null;
  key: number;
  value: string | null;
  status: "ready" | "error";
}

export function useAccessMode(deps: AccessModeDeps) {
  const { t } = useTranslation();
  const { activeId, permissionModes, permissionModeProvider, projectPath, taskMode } = deps;
  const canSwitch = permissionModes.length > 0;

  const [accessRefreshKey, setAccessRefreshKey] = useState(0);
  const { data: projectSettings, loading: projectSettingsLoading, error: projectSettingsError } = useInvoke<ProjectSettings>(
    permissionModeProvider === "project_settings" && projectPath && activeId ? "load_project_settings_local" : "",
    permissionModeProvider === "project_settings" && projectPath && activeId ? { agentId: activeId, projectPath } : undefined,
    accessRefreshKey,
  );
  // hub_tool_mode / agent_config 提供方的当前模式（project_settings 走上面的 useInvoke）。
  // 只记「哪一次读、读到了什么」：换了智能体 / 提供方、或刷新之后，上一次的读数自然对不上号，
  // 不必手动清——对不上号就当作还没读到，不会把别的智能体的模式或任何占位值显示出来。
  const [modeRead, setModeRead] = useState<ModeRead | null>(null);
  const externalProvider =
    permissionModeProvider === "hub_tool_mode" || permissionModeProvider === "agent_config"
      ? permissionModeProvider
      : null;
  useEffect(() => {
    if (!externalProvider) return;
    let cancelled = false;
    const cmd = externalProvider === "hub_tool_mode" ? "get_agent_tool_mode" : "get_agent_permission_mode";
    const read: Omit<ModeRead, "value" | "status"> = { provider: externalProvider, agentId: activeId, key: accessRefreshKey };
    invokeCommand<string | null>(cmd, { agentId: activeId ?? "" })
      .then((v) => { if (!cancelled) setModeRead({ ...read, value: v ?? null, status: "ready" }); })
      .catch(() => { if (!cancelled) setModeRead({ ...read, value: null, status: "error" }); });
    return () => { cancelled = true; };
  }, [externalProvider, activeId, accessRefreshKey]);

  // 任务模式下不提供只读（D19）：选项里去掉「只读模式」。
  const offeredModes = useMemo(
    () => (taskMode ? permissionModes.filter((value) => value !== "readonly") : permissionModes),
    [permissionModes, taskMode],
  );

  const options = useMemo(() => {
    const labels: Record<string, string> = {
      default: t("sessions.accessDefault"),
      bypassPermissions: t("sessions.accessBypass"),
      plan: t("sessions.accessPlan"),
      full: t("sessions.toolModeFull"),
      "full-approve": t("sessions.toolModeFullApprove"),
      "smart-approve": t("sessions.toolModeSmartApprove"),
      readonly: t("sessions.toolModeReadonly"),
      untrusted: t("sessions.approvalUntrusted"),
      "on-failure": t("sessions.approvalOnFailure"),
      "on-request": t("sessions.approvalOnRequest"),
      never: t("sessions.approvalNever"),
    };
    const descriptions: Record<string, string> = {
      full: t("sessions.toolModeFullDesc"),
      "full-approve": t("sessions.toolModeFullApproveDesc"),
      "smart-approve": t("sessions.toolModeSmartApproveDesc"),
      readonly: t("sessions.toolModeReadonlyDesc"),
    };
    return offeredModes.map((value) => ({
      value,
      label: labels[value] ?? value,
      description: descriptions[value],
    }));
  }, [offeredModes, t]);

  // 当前模式的值与它的状态：按提供方取，读回来之前一律 null。
  const read: { value: string | null; status: AccessModeStatus } = (() => {
    if (permissionModeProvider === "project_settings") {
      // 读到了就是后端给的值；没设过时这一档的实际含义就是「默认权限」（选项里也有这一档，
      // 选它 = 把设置清空）。读失败时即便留着上一次的数据也不拿来当当前值。
      if (projectSettings && !projectSettingsError) {
        return { value: projectSettings.permissions?.defaultMode || "default", status: "ready" };
      }
      return { value: null, status: projectSettingsLoading ? "loading" : "error" };
    }
    if (externalProvider) {
      const current =
        modeRead && modeRead.provider === externalProvider && modeRead.agentId === activeId && modeRead.key === accessRefreshKey
          ? modeRead
          : null;
      if (!current) return { value: null, status: "loading" };
      return { value: current.value, status: current.status };
    }
    // 没有提供方：无从读取，也就没有当前模式。
    return { value: null, status: "ready" };
  })();
  // 任务模式下按生效档位显示（D19）：全局是只读 → 显示「完全访问」。显示的是事实——任务
  // 会话的引擎不带只读白名单（后端 `policy::effective_tool_mode` 同一条换算）。选别的档照旧
  // 写全局那一个设置（value 只管显示与选中标记，保存仍走 handleChange 的全局写）。
  const value = taskMode && read.value === "readonly" ? "full" : read.value;
  const status = read.status;

  // 界面文字：读回来之前 / 读失败时是中性的说明，不是任何一档模式的名字。
  const label = (() => {
    if (status === "loading") return t("sessions.accessModeLoading");
    if (status === "error") return t("sessions.accessModeUnknown");
    return value ? options.find((option) => option.value === value)?.label ?? value : t("sessions.accessUnset");
  })();
  // 变更前审批档的策略链不含 Once 记忆，审批弹窗不提供「始终允许」。
  const approvalAlwaysHidden =
    permissionModeProvider === "hub_tool_mode" && value === "full-approve";

  /** 切换访问/权限模式：按提供方分流保存（项目设置本地/工具模式/agent 配置）。 */
  const handleChange = useCallback(async (mode: string) => {
    if (!canSwitch || !activeId) return;
    try {
      if (permissionModeProvider === "project_settings") {
        if (!projectPath) return;
        const nextSettings: ProjectSettings = {
          permissions: {
            defaultMode: mode === "default" ? null : mode,
            allow: projectSettings?.permissions?.allow ?? null,
            deny: projectSettings?.permissions?.deny ?? null,
          },
          hooks: projectSettings?.hooks ?? null,
          env: projectSettings?.env ?? null,
          model: projectSettings?.model ?? null,
        };
        await invokeCommand("save_project_settings_local", { agentId: activeId, projectPath, settings: nextSettings });
      } else if (permissionModeProvider === "hub_tool_mode") {
        (await import("@/lib/dev-log")).devLog("ipc", "切换工具模式", { mode });
        await invokeCommand("set_agent_tool_mode", { agentId: activeId, mode });
      } else if (permissionModeProvider === "agent_config") {
        (await import("@/lib/dev-log")).devLog("ipc", "切换权限模式", { mode });
        await invokeCommand("set_agent_permission_mode", { agentId: activeId, mode });
      }
    } finally {
      setAccessRefreshKey(Date.now());
    }
  }, [canSwitch, activeId, permissionModeProvider, projectPath, projectSettings]);

  /** 手动触发重查（页面头部刷新/模型变更后同步访问模式显示）。 */
  const refresh = useCallback(() => setAccessRefreshKey(Date.now()), []);

  return {
    /** 是否支持切换（权限模式枚举非空）。 */
    canSwitch,
    options,
    /** 当前模式：只有后端读回来的那一个；读回来之前 / 读失败时为 null。 */
    value,
    /** 当前模式值的状态（见 AccessModeStatus）。 */
    status,
    label,
    approvalAlwaysHidden,
    handleChange,
    refresh,
  };
}
