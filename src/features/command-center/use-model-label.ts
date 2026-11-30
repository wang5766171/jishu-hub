/**
 * 分派模型的显示名（v0.10.0 需求2）：任务上只记了「服务商 / 模型」两个标识，
 * 给人看的是模型选择器里那一项的显示名——与聊天页选模型同一来源
 * （`get_model_picker_options`，只读）。那一项找不到、或任务只记了模型没记
 * 服务商时只显示模型名；没有模型为 null。读取期间返回 null（不先闪一下内部标识）。
 */
import { useEffect, useRef, useState } from "react";
import { devLog } from "@/lib/dev-log";
import { fetchModelOptions } from "./api";
import { modelDisplayLabel } from "./labels";

export function useModelLabel(
  agentId: string | null,
  provider: string | null,
  model: string | null,
): string | null {
  const [resolved, setResolved] = useState<{ key: string; label: string } | null>(null);
  const runRef = useRef(0);
  const key = model ? `${agentId ?? ""}|${provider ?? ""}|${model}` : null;

  useEffect(() => {
    // 清理时作废在途的读取（切换任务 / 卸载后晚到的结果不上屏）。
    const run = ++runRef.current;
    if (!agentId || !key) return;
    void fetchModelOptions(agentId)
      .then((options) => {
        if (run !== runRef.current) return;
        const label = modelDisplayLabel(options, provider, model);
        if (label !== null) setResolved({ key, label });
      })
      .catch((e: unknown) => {
        devLog("ipc", "[command-center] model label lookup failed", { error: String(e) });
      });
    return () => {
      runRef.current += 1;
    };
  }, [agentId, key, provider, model]);

  if (!model) return null;
  return resolved && resolved.key === key ? resolved.label : null;
}
