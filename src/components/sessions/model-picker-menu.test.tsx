/**
 * 输入框右下角的模型菜单（从 `chat-page.tsx` 原样搬出来的件）。锚定搬出来之前的三个行为：没点开不画下拉；
 * 点开列出全部候选、当前值高亮；选一项先收起、再交给外面。真实像素与点击在开发实例上由场景包 EF-4 / SF-3 走。
 */
import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ModelPickerMenu } from "./model-picker-menu";

const options = [
  { value: "zhipu/glm-5.3-flash", label: "智谱 AI · glm-5.3-flash" },
  { value: "zhipu/glm-5.4", label: "智谱 AI · glm-5.4" },
];

const setup = (open: boolean) => {
  const onOpenChange = vi.fn();
  const onSelect = vi.fn();
  const view = render(
    <ModelPickerMenu
      options={options}
      value={options[0].value}
      label={options[0].label}
      ariaLabel="当前模型"
      open={open}
      onOpenChange={onOpenChange}
      onSelect={onSelect}
    />,
  );
  return { ...view, onOpenChange, onSelect };
};

describe("输入框右下角的模型菜单", () => {
  it("没点开时只有触发件（上面是当前模型的显示名）；点一下告诉外面打开", () => {
    const { container, getByRole, onOpenChange } = setup(false);
    expect(container.querySelector("[data-model-menu]")).toBeNull();
    const trigger = getByRole("button", { name: "当前模型" });
    expect(trigger).toHaveAttribute("title", options[0].label);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveAttribute("data-model-trigger");
    fireEvent.click(trigger);
    expect(onOpenChange).toHaveBeenCalledWith(true);
  });

  it("点开后列出全部候选（title 是「服务商/模型名」），当前值高亮；选一项先收起、再交给外面", () => {
    const { container, getByTitle, onOpenChange, onSelect } = setup(true);
    const menu = container.querySelector("[data-model-menu]") as HTMLElement;
    expect(menu.querySelectorAll("button")).toHaveLength(options.length);
    expect(getByTitle(options[0].value)).toHaveClass("font-medium", "text-foreground");
    expect(getByTitle(options[1].value)).not.toHaveClass("font-medium");
    fireEvent.click(getByTitle(options[1].value));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onSelect).toHaveBeenCalledWith(options[1].value);
  });
});
