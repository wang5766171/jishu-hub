/**
 * 这条会话是不是任务会话（v0.10.2 需求15 批次04，用户裁决 D19「任务模式下不提供只读模式」）：
 * 会话页问后台（`command_center_task_context`，判定口径与发送入口 / 审批链同一个），答案给
 * 访问权限那一档用——任务模式下选项里没有「只读模式」、只读档下按钮显示的是完全访问。
 *
 * 没问回来之前按任务模式对待（宁可少给一个选项）：答案记着它属于哪条会话，换会话的那一拍
 * 旧答案对不上号，先按任务模式显示，问回来再改。问不到（指挥台没起来）也一样保持任务模式。
 * 会话号没有（新对话页的 null / "new"）不问：新对话不是任务会话（发起页的「任务模式」由页面
 * 状态算，不经这里）。
 */
import { useEffect, useState } from "react";
import { getTaskSessionContext } from "@/features/command-center/api";

interface TaskSessionAnswer {
  key: string;
  isTaskSession: boolean;
}

/** 答案的身份证：项目目录 + 会话号（两者都不会包含换行）。 */
function answerKey(projectPath: string, sessionId: string): string {
  return `${projectPath}\n${sessionId}`;
}

export function useTaskSessionContext(projectPath: string | null, sessionId: string | null): boolean {
  const realSession = sessionId !== null && sessionId !== "new" ? sessionId : null;
  const key = projectPath !== null && realSession !== null ? answerKey(projectPath, realSession) : null;
  const [answer, setAnswer] = useState<TaskSessionAnswer | null>(null);

  useEffect(() => {
    if (projectPath === null || realSession === null) return;
    const currentKey = answerKey(projectPath, realSession);
    let cancelled = false;
    getTaskSessionContext(projectPath, realSession)
      .then((context) => {
        if (!cancelled) setAnswer({ key: currentKey, isTaskSession: context.is_task_session });
      })
      .catch(() => {
        /* 问不到：保持按任务模式对待（见上） */
      });
    return () => {
      cancelled = true;
    };
  }, [key, projectPath, realSession]);

  if (key === null) return false;
  return answer?.key === key ? answer.isTaskSession : true;
}
