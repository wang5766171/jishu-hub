/**
 * 任务指挥台——动作的进行中 / 失败状态（v0.10.0 需求2）。
 *
 * 指挥台零弹窗：每个动作的失败在它自己的那一块界面里用一行文字提示，不弹框。
 * 用到动作的组件各持一份，所以提示只出现在触发它的那一块。
 */
import { useCallback, useRef, useState } from "react";
import { devLog } from "@/lib/dev-log";
import { userFacingError } from "@/lib/user-facing-error";
import { stripCommandCenterErrorPrefix } from "./labels";

export interface UseActionState {
  /** 正在执行的动作键（如 `"interrupt"`）；空闲为 null。 */
  pending: string | null;
  /** 最近一次失败给用户看的话；开始下一个动作或成功后清空。 */
  error: string | null;
  /** 同一次失败的原话（去掉给程序认的前缀之前）。界面上的「错误三段式」把它收在技术信息里（v0.10.1 需求1 A3-1）。 */
  rawError: string | null;
  /** 跑一个会失败的动作：失败不抛出，转成 `error`；返回是否成功。`key` 标识是哪个动作。 */
  run(key: string, action: () => Promise<void>): Promise<boolean>;
  clearError(): void;
}

export function useActionState(): UseActionState {
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rawError, setRawError] = useState<string | null>(null);
  // 动作序号：前一个动作晚到的失败 / 收尾不覆盖后来开始的那一个。
  const seqRef = useRef(0);

  const run = useCallback(async (key: string, action: () => Promise<void>) => {
    const seq = ++seqRef.current;
    setPending(key);
    setError(null);
    setRawError(null);
    try {
      await action();
      return true;
    } catch (e) {
      devLog("ipc", `[command-center] action failed: ${key}`, { error: String(e) });
      // 后端带的前缀（如 `TASK_NOT_CONFIRMABLE:`）是给程序认的，不给人看：去掉后只留人话。
      if (seq === seqRef.current) {
        setError(userFacingError(stripCommandCenterErrorPrefix(e)));
        setRawError(String(e));
      }
      return false;
    } finally {
      if (seq === seqRef.current) setPending(null);
    }
  }, []);

  const clearError = useCallback(() => {
    setError(null);
    setRawError(null);
  }, []);

  return { pending, error, rawError, run, clearError };
}
