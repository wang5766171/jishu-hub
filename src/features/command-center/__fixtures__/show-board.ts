import { act, waitFor } from "@testing-library/react";
import { getViewMode, setViewMode } from "../command-center-view";

/**
 * 页面测试里切到看板。进入指挥台 / 换一个任务默认落「会话」（v0.10.0 装包后第七轮反馈），看板上的
 * 用例要先切过去。任务的详情刚挂上来时「进入任务落会话」那条效果可能还没跑完，切早了会被它盖回
 * 会话——所以先等一拍让效果落定，切过去之后再确认一次。
 */
export async function showBoard(taskId?: string): Promise<void> {
  const view = taskId ? `[data-task-id="${taskId}"][data-task-view]` : "[data-task-view]";
  await waitFor(() => document.querySelector(view) !== null);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  act(() => setViewMode("board"));
  await waitFor(() => {
    if (getViewMode() !== "board") act(() => setViewMode("board"));
    return getViewMode() === "board";
  });
}
