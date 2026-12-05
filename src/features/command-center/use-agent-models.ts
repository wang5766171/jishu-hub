/**
 * 某个智能体的模型候选 + 当前选的那一项（v0.10.0 公司实测反馈轮第 3 条）。
 *
 * 候选与聊天选模型同源（同一命令），**只读不写**：选的模型随任务下发、定格在任务上，不回写
 * 聊天用的激活模型。失败时按「没有可选模型」处理（表单显示「智能体默认模型」，下发 null）。
 *
 * 选哪一项（优先级从高到低）：
 * 1. 人**亲手选过**的（`setValue`；换了智能体之后这一项还在候选里就保留）——按规则算出来的
 *    默认值不算「选过」，换了智能体就按新智能体重新算；
 * 2. `initial`——上次新建任务选的（还在候选里才用）；
 * 3. 这个智能体此刻的激活模型；
 * 4. 候选的第一项。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { devLog } from "@/lib/dev-log";
import type { ModelPickerOption } from "@/features/chat-core/use-model-picker";
import { fetchActiveModel, fetchModelOptions } from "./api";

export interface AgentModels {
  options: ModelPickerOption[];
  loading: boolean;
  /** 选中的那一项（「服务商/模型名」）；没有候选时为空串。 */
  value: string;
  setValue: (value: string) => void;
  /** `value` 是不是人亲手选的：是 → 选的那一项；null → 按规则算出来的默认值（新建任务表单的草稿只记人选过的，
   *  见 `create-task-form.tsx`）。 */
  chosen: string | null;
}

export function useAgentModels(agentId: string | null, initial = ""): AgentModels {
  const [options, setOptions] = useState<ModelPickerOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [value, setValueState] = useState("");
  // 人亲手选的那一项（null = 还没选过，现在的值是按规则算出来的默认值）。外面要读它（草稿只记人选过的），
  // 所以放在状态里；候选到手那一刻在更新函数里读的用 ref（同一个值的影子）。
  const [chosen, setChosen] = useState<string | null>(null);
  const chosenRef = useRef<string | null>(null);
  chosenRef.current = chosen;
  const runRef = useRef(0);
  // 上次选的只在候选到手那一刻用一次；它变了不重读候选。
  const initialRef = useRef(initial);
  initialRef.current = initial;

  const setValue = useCallback((next: string) => {
    chosenRef.current = next;
    setChosen(next);
    setValueState(next);
  }, []);

  useEffect(() => {
    const run = ++runRef.current;
    if (!agentId) {
      setOptions([]);
      setValueState("");
      // 人亲手选的那一项不清（同下面读失败）：没有智能体只是暂时的，再选回原来的智能体读成了还要把它找回来。
      setLoading(false);
      return;
    }
    setLoading(true);
    void Promise.all([
      fetchModelOptions(agentId),
      // 读不到当前激活模型不影响选：回落到候选的第一项。
      fetchActiveModel(agentId).catch(() => null),
    ])
      .then(([list, active]) => {
        if (run !== runRef.current) return;
        setOptions(list);
        const activeValue = active ? `${active.provider}/${active.model}` : null;
        const offered = (candidate: string | null): candidate is string =>
          candidate !== null && candidate !== "" && list.some((option) => option.value === candidate);
        // 人亲手选的那一项，换了智能体之后这边没有：就不算「选过」了——现在的值是按规则带出来的
        //（不算清掉的话，表单草稿会把它记成人选的）。
        if (!offered(chosenRef.current)) {
          chosenRef.current = null;
          setChosen(null);
        }
        setValueState(() => {
          if (list.length === 0) return "";
          // 人亲手选过的模型在这边也有：保留。
          const chosen = chosenRef.current;
          if (offered(chosen)) return chosen;
          // 上次新建任务选的模型还在候选里：带出来。
          const remembered = initialRef.current;
          if (offered(remembered)) return remembered;
          return offered(activeValue) ? activeValue : list[0].value;
        });
      })
      .catch((e: unknown) => {
        if (run !== runRef.current) return;
        devLog("ipc", "[command-center] model options failed", { error: String(e) });
        setOptions([]);
        setValueState("");
        // 人亲手选的那一项不清：读失败是临时的，切回来读成了还要把它找回来（三轮评审 R3）。
      })
      .finally(() => {
        if (run === runRef.current) setLoading(false);
      });
  }, [agentId]);

  return { options, loading, value, setValue, chosen };
}
