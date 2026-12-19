import { useCallback, useEffect, useState } from "react";
import { invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";

/**
 * v0.8.0 需求3：模型选择域 hook（chat-page 三域拆分之一）。
 *
 * 数据源是聚合 IPC `get_model_picker_options`（models.json 的
 * thinkingLevelMap/reasoning 解析唯一化在后端）——前端不再复刻 Pi 语义，
 * 模型表单与行为页同源消费。
 *
 * v0.9.7 需求14：**会话级模型**——`sessionKey`（当前会话真实 id）非空时，
 * 选择写入会话锁定（`session_model_set`，只影响本会话）。
 * v0.10.2 需求8：输入框里选的即默认——已有会话里选的**同时**写一份全局
 * active（新会话本来就写全局），以后的新会话默认用它；写默认失败不阻断
 * 会话。显示值：会话锁定 > 全局 active。
 */

export interface ModelPickerOption {
  value: string;
  label: string;
  thinking_levels: string[];
  reasoning: boolean;
}

export interface UseModelPicker {
  options: ModelPickerOption[];
  activeValue: string | null;
  /** 当前激活模型的档位（从 options 派生；无激活/无声明回退默认集）。 */
  thinkingLevels: string[];
  reasoning: boolean;
  /**
   * 这一次读清单的结果（v0.10.1 需求1 A2-3）：`loading` 还没回；`ready` 回了（清单可能是空的）；
   * `error` 没读出来。清单是空的有三种来历，以前页面只看「清单空不空」就把它们都当成「一个都没配」，
   * 于是每次新挂一页、后端还没回的那一小会儿，模型那个位置先画成橙色的「前往配置」，读完才换掉。
   */
  status: ModelPickerStatus;
  labelFor(value: string): string;
  select(value: string): Promise<void>;
  refresh(): Promise<void>;
}

export type ModelPickerStatus = "loading" | "ready" | "error";

/** 模型那个位置该画什么（纯计算）：清单有内容就是菜单；没内容时只有「读出来了」才等于「一个都没配」。 */
export type ModelControlState = "menu" | "configure" | "pending" | "failed";
export function modelControlStateOf(options: readonly unknown[], status: ModelPickerStatus): ModelControlState {
  if (options.length > 0) return "menu";
  if (status === "loading") return "pending";
  if (status === "error") return "failed";
  return "configure";
}

const DEFAULT_LEVELS = ["off", "minimal", "low", "medium", "high"];

/**
 * 发送前模型护栏（v0.10.2 需求8）：清单读出来了、有候选，但这个会话没选过、
 * 全局也没默认 → 发送拦在前端，提示先在输入框的模型菜单里选一个。其余情况
 * 放行——后端按「显式选的 > 会话锁 > 全局默认」解析，轮不到这里管。
 */
export function modelSendNeedsPick(state: {
  status: ModelPickerStatus;
  options: readonly unknown[];
  shownValue: string | null;
}): boolean {
  return state.status === "ready" && state.options.length > 0 && state.shownValue === null;
}

export function useModelPicker(
  agentId: string | null | undefined,
  enabled: boolean,
  onModelChanged?: () => void,
  sessionKey?: string | null,
): UseModelPicker {
  const [options, setOptions] = useState<ModelPickerOption[]>([]);
  const [activeValue, setActiveValue] = useState<string | null>(null);
  // 会话锁定模型（null=未锁定，跟随全局）。切会话时刷新显示。
  const [sessionModel, setSessionModel] = useState<string | null>(null);
  const [status, setStatus] = useState<ModelPickerStatus>("loading");

  const refresh = useCallback(async () => {
    if (!enabled || !agentId) {
      setOptions([]);
      setActiveValue(null);
      setSessionModel(null);
      setStatus("ready");
      return;
    }
    setStatus("loading");
    try {
      const [opts, act, sess] = await Promise.all([
        invokeCommand<ModelPickerOption[]>("get_model_picker_options", { agentId }),
        invokeCommand<{ provider: string; model: string } | null>("get_active", { agentId }),
        // session_model_get 返回 Rust Option<(String,String)>——序列化为
        // 元组数组 [provider, model]（非对象；按对象取值曾致 "undefined/undefined"）。
        sessionKey
          ? invokeCommand<[string, string] | null>("session_model_get", { sessionId: sessionKey })
          : Promise.resolve(null),
      ]);
      setOptions(opts);
      setActiveValue(act ? `${act.provider}/${act.model}` : null);
      setSessionModel(sess ? `${sess[0]}/${sess[1]}` : null);
      setStatus("ready");
    } catch (e) {
      // 没读出来：上一次读到的清单原样留着（有比没有强），只是标明这一回没读到。
      setStatus("error");
      devLog("ipc", "Model picker refresh failed:", e);
    }
  }, [enabled, agentId, sessionKey]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const select = useCallback(
    async (value: string) => {
      if (!agentId) return;
      const [provider, ...rest] = value.split("/");
      const model = rest.join("/");
      // 评审 P2-7 修复：pending- 前缀是发送期临时 id（会话尚未落盘）——
      // 不写后端会话锁键（session_model_get/set 找不到会话，键成孤儿）。
      const perSession =
        !!sessionKey && sessionKey !== "new" && !sessionKey.startsWith("pending-");
      // 评审 P2-10 修复：乐观更新前先存原值——写入失败回滚（修前失败后
      // UI 停留在未生效的新模型上）。
      const prevSession = sessionModel;
      const prevActive = activeValue;
      setSessionModel(perSession ? value : null);
      if (!perSession) setActiveValue(value);
      try {
        if (perSession) {
          // 需求14：锁定当前会话（本会话进程按启动签名漂移在下次空闲发送时重拉）。
          (await import("@/lib/dev-log")).devLog("ipc", "模型切换（会话级）", { to: model, provider, session: sessionKey });
          await invokeCommand("session_model_set", { sessionId: sessionKey, provider, model });
          // v0.10.2 需求8：输入框里选的即默认——已有会话里选的也写一份全局，
          // 以后的新会话默认用它。写默认失败不阻断会话（显示值仍按会话锁）。
          try {
            await invokeCommand("set_active", { agentId, active: { provider, model } });
          } catch (activeErr) {
            devLog("ipc", "set_active failed:", activeErr);
          }
        } else {
          // v0.9.4 需求12：模型切换语义埋点（下次 send 触发签名漂移回收重拉——
          // 后续 send_message 耗时会显著变长，此标记用于对齐时序）。
          (await import("@/lib/dev-log")).devLog("ipc", "模型切换（全局）", { to: model, provider });
          await invokeCommand("set_active", { agentId, active: { provider, model } });
        }
        onModelChanged?.();
      } catch (err) {
        // 评审 P2-10：失败回滚到原值（乐观更新撤回），警告保留供回溯。
        // 修复轮回归收口：条件式回滚——仅当当前显示值仍是「本次」乐观值
        // 才回滚（快速连选 A→B 且 A 先失败时，无条件回滚会用 A 的旧值
        // 盖掉 B 的乐观值，造成 UI 与后端锁值错位）。
        setSessionModel((cur) => (cur === value ? prevSession : cur));
        if (!perSession) setActiveValue((cur) => (cur === value ? prevActive : cur));
        devLog("ipc", perSession ? "session_model_set failed:" : "set_active failed:", err);
      }
    },
    [agentId, activeValue, onModelChanged, sessionKey, sessionModel],
  );

  const shownValue = sessionModel ?? activeValue;
  const activeOption = options.find((o) => o.value === shownValue);

  const labelFor = useCallback(
    (value: string) => options.find((o) => o.value === value)?.label ?? value,
    [options],
  );

  return {
    options,
    activeValue: shownValue,
    status,
    thinkingLevels: activeOption?.thinking_levels?.length
      ? activeOption.thinking_levels
      : DEFAULT_LEVELS,
    reasoning: activeOption?.reasoning ?? true,
    labelFor,
    select,
    refresh,
  };
}
