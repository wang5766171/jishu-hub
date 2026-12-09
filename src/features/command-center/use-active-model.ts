/**
 * 某个智能体当前的激活模型（v0.10.1 需求4「按步骤指定执行智能体」S8）。
 *
 * 换了执行者的步骤不带任务定格的模型，用它自己的（决策清单 E28）：它那一轮用的是哪个模型后端并不知道，
 * 这里问一下那个智能体此刻的激活模型给卡上显示；会话里手动锁过模型的以后端给的为准（任务详情里带着）。
 * `agentId` 为 null 时不问（统一执行者的步骤、或后端已经给了模型）。
 */
import { useEffect, useState } from "react";
import { devLog } from "@/lib/dev-log";
import { fetchActiveModel } from "./api";

export interface ActiveModel {
  provider: string;
  model: string;
}

export function useActiveModel(agentId: string | null): ActiveModel | null {
  const [resolved, setResolved] = useState<{ agentId: string; model: ActiveModel } | null>(null);

  useEffect(() => {
    if (agentId === null) return;
    let cancelled = false;
    void fetchActiveModel(agentId)
      .then((model) => {
        if (!cancelled && model) setResolved({ agentId, model });
      })
      .catch((e: unknown) => {
        devLog("ipc", "[command-center] active model lookup failed", { error: String(e) });
      });
    return () => {
      cancelled = true;
    };
  }, [agentId]);

  // 换了智能体、还没问回来的时候不拿上一个的充数。
  return resolved !== null && resolved.agentId === agentId ? resolved.model : null;
}
