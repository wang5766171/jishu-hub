/**
 * 测试夹具（仅测试引用）：像真人那样打开新建任务表单、切换页签。
 *
 * 左栏「新建任务」什么都不选、落回会话页签——那里是常规新会话页（v0.10.0 需求2 装包后第七轮反馈第 1 条，用户：
 * 「进入任务控制台，默认改为进入会话tab，可以通过会话直接发起任务」）。表单在看板页签里：没选任务时切到「看板」
 * 就是新建任务表单（第八轮反馈第 4 条，用户：「我切换上方tab的时候，如果是在新会话界面切换到，那么自然就进入看板的
 * 新任务界面」）。要求页面测试把 `@/pages/chat-page` 换成 `start-page-stub` 里的替身。
 *
 * 页签本身画在标题栏的任务条里（App 渲染），页面级用例只挂了 `CommandCenterPage` 时点不到，所以这里直接切页签
 * （和 `show-board` 同一种做法）；要点真页签的用例把 `CommandTaskBar` 和页面一起挂（见 command-center-start.test）。
 */
import { act, fireEvent, screen } from "@testing-library/react";
import { waitFor } from "@testing-library/react";
import { START_INPUT_NAME } from "./start-page-stub";
import { getViewMode, setViewMode } from "../command-center-view";

export async function openCreateFormUi(): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
  // 左栏「新建任务」在哪儿点就留在哪儿（v0.10.1 需求4 批次08）：停在看板直接就是新建任务表单；
  // 停在会话页签是常规新会话页（发起页）——再切到看板。等两副样子里出来哪一副都行。
  await waitFor(() => {
    if (!screen.queryByRole("textbox", { name: START_INPUT_NAME }) && !screen.queryByRole("textbox", { name: "要做成什么" })) {
      throw new Error("点了「新建任务」以后既没有发起页、也没有新建任务表单");
    }
  });
  if (screen.queryByRole("textbox", { name: START_INPUT_NAME })) await showBoardWithoutTask();
}

/** 没选任务时切到「看板」页签（没有任务视图可等，`show-board` 那套等不到东西）。 */
export async function showBoardWithoutTask(): Promise<void> {
  await act(async () => {
    setViewMode("board");
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => getViewMode() === "board");
}
