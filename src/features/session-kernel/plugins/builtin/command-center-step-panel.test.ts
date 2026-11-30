/**
 * 任务步骤面板的挂载形态（v0.10.0 用户实测反馈轮）。
 *
 * 用户装包实测：「任务弹窗会导致会话消息整体左移，这不对，参考其他弹窗都没有这个问题」。
 * 根因：这个面板被声明成「贴边停靠」（right），而其他弹窗类面板（搜索 / 用量 / 待办）
 * 都是「悬浮」。贴边停靠会触发会话区的避让（消息滚动容器让出面板宽度），居中的
 * 消息列就整体左移；悬浮窗盖在会话区上面，不动消息。
 */
import { describe, expect, it } from "vitest";
import { dockPanelsOf } from "../types";
import { commandCenterStepPanelPlugin } from "./command-center-step-panel";

describe("任务步骤面板的挂载形态", () => {
  it("是悬浮窗，不是贴边停靠——贴边停靠会触发避让，把会话消息挤左移", () => {
    const mounts = dockPanelsOf(commandCenterStepPanelPlugin);
    expect(mounts).toHaveLength(1);
    expect(mounts[0].defaultSlot).toBe("float");
  });
});
