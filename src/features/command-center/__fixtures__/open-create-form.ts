/**
 * 测试夹具（仅测试引用）：像真人那样打开新建任务表单。
 *
 * 左栏「新建任务」先给会话页签里「直接说一句话发起任务」的发起框（什么都不选），表单从发起框里的
 * 「填写表单新建」进（v0.10.0 需求2 装包后第七轮反馈第 1 条，用户：「进入任务控制台，默认改为进入会话tab，
 * 可以通过会话直接发起任务」）。
 */
import { fireEvent, screen } from "@testing-library/react";

export async function openCreateFormUi(): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
  fireEvent.click(await screen.findByRole("button", { name: "填写表单新建" }));
}
