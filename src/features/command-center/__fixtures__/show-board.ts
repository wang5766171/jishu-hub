import { act, waitFor } from "@testing-library/react";
import { getViewMode, setViewMode } from "../command-center-view";

/**
 * 页面测试里切到看板。进入指挥台默认落「会话」（v0.10.0 装包后第七轮反馈），看板上的用例要先切过去。
 * 等任务视图挂上来再切；装包后第九轮反馈起进去之后换任务不动页签，切过去之后不会再被盖回。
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
