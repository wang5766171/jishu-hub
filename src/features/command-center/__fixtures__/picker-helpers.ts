/**
 * 测试夹具（仅测试引用）：像真人一样操作新建任务表单里的「按钮 + 弹层」选择器
 * （v0.10.0 公司实测反馈轮第 3 条）。分派者、执行者各一组「智能体 + 模型」。
 */
import { fireEvent, screen, within } from "@testing-library/react";

export type PickerRole = "dispatcher" | "executor";
export type PickerKind = "agent" | "model";

const CAPTION: Record<PickerKind, string> = { agent: "智能体", model: "模型" };

function cardOf(role: PickerRole): HTMLElement {
  const card = document.querySelector(`[data-role-picker="${role}"]`);
  if (!card) throw new Error(`表单里没有「${role}」这一组选择器`);
  return card as HTMLElement;
}

/** 这一组的触发件（一个按钮；选中的值在 `data-value` 上）。 */
export function pickerTrigger(role: PickerRole, kind: PickerKind): HTMLElement {
  return within(cardOf(role)).getByRole("combobox", { name: CAPTION[kind] }) as HTMLElement;
}

/** 这一组当前选中的值（「智能体 id」或「服务商/模型名」）。 */
export function pickerValue(role: PickerRole, kind: PickerKind): string {
  return pickerTrigger(role, kind).getAttribute("data-value") ?? "";
}

/** 点开弹层，返回里面的候选项（不选；看完调 `closePickers`）。 */
export function openPicker(role: PickerRole, kind: PickerKind): HTMLElement[] {
  fireEvent.click(pickerTrigger(role, kind));
  return screen.getAllByRole("option") as HTMLElement[];
}

/** 关掉开着的弹层（Esc）。 */
export function closePickers(): void {
  fireEvent.keyDown(document.body, { key: "Escape" });
}

/** 像真人那样选一项：点开、点那一项（按值找）。 */
export function pick(role: PickerRole, kind: PickerKind, value: string): void {
  fireEvent.click(pickerTrigger(role, kind));
  const option = document.querySelector(`[role="option"][data-option="${value}"]`);
  if (!option) throw new Error(`「${role} · ${kind}」的弹层里没有「${value}」这一项`);
  fireEvent.click(option as HTMLElement);
}
