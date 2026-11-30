/**
 * 新建任务表单记住上次选的两组「智能体 + 模型」（v0.10.0 公司实测反馈轮第 3 条，用户：「下次新建任务
 * 默认带出上次选的智能体和模型，仍可改」）。
 *
 * 记在本机浏览器存储里（键 `jishu-hub.command-center.last-selection.v1`），只在建任务成功那一刻写；
 * 读的时候形状不对就当没有。只记「选了哪一项」的值：智能体 id、模型「服务商/模型名」——带出来之前
 * 表单还会核对它现在能不能用（见 create-task-form.tsx）。
 */
export interface PickerSelection {
  agentId: string | null;
  modelValue: string;
}

export interface LastSelection {
  dispatcher: PickerSelection;
  executor: PickerSelection;
}

const STORAGE_KEY = "jishu-hub.command-center.last-selection.v1";

function readSelection(value: unknown): PickerSelection | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const agentId = typeof record.agentId === "string" && record.agentId !== "" ? record.agentId : null;
  const modelValue = typeof record.modelValue === "string" ? record.modelValue : "";
  if (agentId === null && modelValue === "") return null;
  return { agentId, modelValue };
}

/** 上次建任务时选的两组；没记过、读不出来 → null。 */
export function readLastSelection(): LastSelection | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    const dispatcher = readSelection(record.dispatcher);
    const executor = readSelection(record.executor);
    if (!dispatcher && !executor) return null;
    return {
      dispatcher: dispatcher ?? { agentId: null, modelValue: "" },
      executor: executor ?? { agentId: null, modelValue: "" },
    };
  } catch {
    return null;
  }
}

/** 记下这次建的两组（建任务成功后才调）。写不进去（存储被禁用）不影响建任务。 */
export function writeLastSelection(value: LastSelection): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    // 记不住就下次不带出来，仅此而已。
  }
}

/** 清掉记住的（测试复位用）。 */
export function clearLastSelection(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // 同上。
  }
}
