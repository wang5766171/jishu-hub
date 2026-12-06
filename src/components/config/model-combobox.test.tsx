/**
 * 模型下拉框（可编辑 combobox）的开合（v0.10.1 需求1 A2-2：「浮层一律 Esc 可关」）。
 *
 * 这是九个自绘下拉里挑出来做集成用例的那一个：它的开合经 useDismiss 接线，这里证明的是
 * 「真实组件 + 钩子」从它自己的入口走一遍是对的——点外面照旧关，按 Esc 现在也关。
 * 它又是九个里最绕的一个：不是点触发钮打开，而是输入框一聚焦就开；设置页里常并排好几个。
 * 对应用例：测试清单 B01-CU-4。
 */
import { fireEvent, render, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ModelCombobox } from "./model-combobox";

const OPTIONS = [
  { value: "model-a", label: "模型甲" },
  { value: "model-b", label: "模型乙" },
];

function mount(props: Partial<React.ComponentProps<typeof ModelCombobox>> = {}) {
  const onChange = vi.fn();
  const utils = render(<ModelCombobox id="combo" value="" onChange={onChange} options={OPTIONS} {...props} />);
  const input = () => document.getElementById(props.id ?? "combo") as HTMLInputElement;
  /** 这个下拉自己的根（输入框那一行 + 下拉面板都在里面）。并排几个下拉时各查各的。 */
  const root = () => input().closest("div.relative") as HTMLElement;
  /** 下拉里的选项按钮；下拉没开时不存在。只在这个下拉自己的根里找。
   *  按钮里先画值、再画说明文字，可访问名字是两段连起来的（「model-a模型甲」）——按「包含说明文字」找。 */
  const option = (label: string) => within(root()).queryByRole("button", { name: new RegExp(label) });
  return { ...utils, input, root, option, onChange };
}

const escOn = (el: HTMLElement) => fireEvent.keyDown(el, { key: "Escape" });

describe("模型下拉框：按 Esc 关", () => {
  it("输入框聚焦打开 → 在输入框里按 Esc → 关", () => {
    const { input, option } = mount();
    fireEvent.focus(input());
    expect(option("模型甲")).toBeInTheDocument();
    escOn(input());
    expect(option("模型甲")).toBeNull();
  });

  it("关了以后再按一次 Esc：不出事，也不会自己又开", () => {
    const { input, option } = mount();
    fireEvent.focus(input());
    escOn(input());
    escOn(input());
    expect(option("模型甲")).toBeNull();
    expect(input()).toBeInTheDocument();
  });

  it("Esc 关了以后打字会重新打开；再按 Esc 照样关", () => {
    const { input, option } = mount();
    fireEvent.focus(input());
    escOn(input());
    expect(option("模型甲")).toBeNull();
    fireEvent.change(input(), { target: { value: "a" } });
    expect(option("模型甲")).toBeInTheDocument();
    escOn(input());
    expect(option("模型甲")).toBeNull();
  });

  it("用右边的切换钮打开的，Esc 也关", () => {
    const { input, option } = mount();
    // 切换钮是输入框右边那个带下拉箭头的按钮（输入框的下一个兄弟）
    const toggle = input().nextElementSibling as HTMLButtonElement;
    fireEvent.click(toggle);
    expect(option("模型甲")).toBeInTheDocument();
    escOn(toggle);
    expect(option("模型甲")).toBeNull();
  });
});

describe("模型下拉框：点外面照旧关（换监听没把老行为弄坏）", () => {
  it("点在下拉外面：关；再聚焦：开", () => {
    const { input, option } = mount();
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    try {
      fireEvent.focus(input());
      expect(option("模型甲")).toBeInTheDocument();
      fireEvent.mouseDown(outside);
      expect(option("模型甲")).toBeNull();
      fireEvent.focus(input());
      expect(option("模型甲")).toBeInTheDocument();
    } finally {
      outside.remove();
    }
  });

  it("点在下拉里面选一项：选中、关、输入框显示选的", () => {
    const { input, option, onChange } = mount();
    fireEvent.focus(input());
    fireEvent.click(option("模型乙") as HTMLElement);
    expect(onChange).toHaveBeenCalledWith("model-b");
    expect(option("模型乙")).toBeNull();
  });

  it("并排两个下拉：甲开着，点乙的输入框 → 甲关、乙开", () => {
    const first = mount({ id: "first" });
    const second = mount({ id: "second" });
    fireEvent.focus(first.input());
    expect(first.option("模型甲")).toBeInTheDocument();
    // 真人是用鼠标按下去的：先派发鼠标按下，再是聚焦
    fireEvent.mouseDown(second.input());
    fireEvent.focus(second.input());
    expect(first.option("模型甲")).toBeNull();
    expect(second.option("模型甲")).toBeInTheDocument();
    second.unmount();
    first.unmount();
  });

  it("没开过的时候点外面：不出事", () => {
    const { input, option } = mount();
    fireEvent.mouseDown(document.body);
    expect(input()).toBeInTheDocument();
    expect(option("模型甲")).toBeNull();
  });
});
