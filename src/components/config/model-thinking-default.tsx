/**
 * 按模型的默认思考深度（v0.10.0 需求6 装包后反馈第 4 条，用户：「模型默认思考等级设置，不应该在
 * agent 统一的设置中，应该在添加模型的位置按不同模型进行设置」）。
 *
 * 画在渠道详情的模型列表里，一个模型一个下拉：选了哪一档，这个模型**新开的会话**就用哪一档；
 * 选「默认」= 这个模型不单独设，按项目设置里的来，项目也没设就是「中」。会话里临时切换、
 * 续聊的会话都不受影响。
 *
 * 档位记在引擎自己的设置里（Pi 原生字段 `modelThinkingLevels`，「渠道/模型 id」→ 档位），新会话
 * 启动时是引擎自己读的——这里只负责读写那一份，不另存一套。
 *
 * 支不支持由智能体在配置面上声明（`ConfigSurface::ModelStore.supports_model_thinking_level`）：
 * 没声明的智能体不发命令、列表里不出下拉——支持与否不靠「调用后看报不报错」猜
 *（DEVELOP_READ「调用方以访问器判支持性」）。读失败是另一回事：说一声、给重试，不当成「不支持」。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { invokeCommand } from "@/hooks/use-invoke";
import { userFacingError } from "@/lib/user-facing-error";
import { thinkingLevelLabel } from "@/components/sessions/thinking-level-select";

/** 「渠道/模型 id」→ 档位（只记了单独设过的模型）。 */
export type ThinkingDefaults = Record<string, string>;

export interface ModelThinkingDefaultsState {
  /** 读到了 → 整张表；这个智能体没有这个设置、还没读到、读失败 → null（列表里不出下拉）。 */
  defaults: ThinkingDefaults | null;
  /** 读失败的原因（读到了 / 不支持 → null）：页面要说一声，并能重试。 */
  loadError: string | null;
  /** 上一次写失败的原因（写成功就清掉）。 */
  error: string | null;
  set: (provider: string, model: string, level: string | null) => Promise<void>;
  /** 删模型 / 删渠道之后清掉它的条目；没设过就不发命令。 */
  forget: (provider: string, model: string) => Promise<void>;
  /** 换渠道时把上一个渠道留下的报错清掉。 */
  clearError: () => void;
  /** 读失败之后再来一次。 */
  retry: () => void;
}

export function useModelThinkingDefaults(agentId: string, enabled: boolean): ModelThinkingDefaultsState {
  const [defaults, setDefaults] = useState<ThinkingDefaults | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const defaultsRef = useRef(defaults);
  defaultsRef.current = defaults;
  // 每个条目最近一次在途写入的序号：写失败时只有它还是这个条目的最新一次，才把这个条目撤回去。
  const pendingRef = useRef(new Map<string, number>());
  const seqRef = useRef(0);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setLoadError(null);
    invokeCommand<ThinkingDefaults>("get_model_thinking_levels", { agentId })
      .then((map) => {
        if (!cancelled) setDefaults(map ?? {});
      })
      .catch((e: unknown) => {
        // 读不出来：说一声，不当成「没有这个设置」。
        if (!cancelled) setLoadError(userFacingError(e));
      });
    return () => {
      cancelled = true;
    };
  }, [agentId, enabled, attempt]);

  // 换了智能体：上一个智能体留下的报错不带过去。
  useEffect(() => {
    setError(null);
  }, [agentId]);

  const set = useCallback(
    async (provider: string, model: string, level: string | null) => {
      // 还没读到、或者这个智能体没有这个设置：不给写（界面上这时也没有下拉）。
      if (defaultsRef.current === null) return;
      const key = `${provider}/${model}`;
      const previous = defaultsRef.current[key];
      const seq = ++seqRef.current;
      pendingRef.current.set(key, seq);
      // 选完立刻显示（下拉不该等磁盘）。
      setDefaults((prev) => {
        if (prev === null) return prev;
        const next = { ...prev };
        if (level === null) delete next[key];
        else next[key] = level;
        return next;
      });
      setError(null);
      try {
        await invokeCommand("set_model_thinking_level", { agentId, provider, model, level });
      } catch (e) {
        // 只撤回这一个条目（不整表重读——那会把别的模型正在途的值冲掉），而且只在这之后没人再改过它的时候。
        if (pendingRef.current.get(key) === seq) {
          setDefaults((prev) => {
            if (prev === null) return prev;
            const next = { ...prev };
            if (previous === undefined) delete next[key];
            else next[key] = previous;
            return next;
          });
          setError(userFacingError(e));
        }
      }
    },
    [agentId],
  );

  const forget = useCallback(
    async (provider: string, model: string) => {
      // 没设过的模型不发命令（每次写都是一次读改写加一份设置备份）。
      if (defaultsRef.current?.[`${provider}/${model}`] === undefined) return;
      await set(provider, model, null);
    },
    [set],
  );

  const clearError = useCallback(() => setError(null), []);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  return { defaults, loadError, error, set, forget, clearError, retry };
}

export function ModelThinkingDefaultSelect({
  modelId,
  value,
  supported,
  onChange,
}: {
  modelId: string;
  /** 这个模型单独设过的档位；undefined = 没设（显示「默认」）。 */
  value: string | undefined;
  /** 这个模型支持的档位（模型条目的 thinkingLevelMap 推出来的）。 */
  supported: string[];
  onChange: (level: string | null) => void;
}) {
  const { t } = useTranslation();
  // 存的档位这个模型现在不支持了（编辑模型时去掉了那一档）：如实列出来、标明不支持，不偷偷换成别的。
  const storedUnsupported = value !== undefined && !supported.includes(value);
  return (
    <label
      className="inline-flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground"
      data-model-thinking-default={modelId}
    >
      {t("config.modelDefaultThinking")}
      <select
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value || null)}
        aria-label={t("config.modelDefaultThinkingAria", { model: modelId })}
        className="h-5 rounded border border-border/60 bg-background px-1 text-[10px] text-foreground"
      >
        <option value="">{t("sessions.thinkingLevel.unset")}</option>
        {supported.map((lvl) => (
          <option key={lvl} value={lvl}>
            {thinkingLevelLabel(t, lvl)}
          </option>
        ))}
        {storedUnsupported && (
          <option value={value}>
            {t("config.modelDefaultThinkingUnsupportedOption", { level: thinkingLevelLabel(t, value) })}
          </option>
        )}
      </select>
    </label>
  );
}
