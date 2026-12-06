/**
 * 新建组合插件向导第二步的「返回重选」（v0.10.1 需求1 A2-3）：描边的次级按钮、箭头是图标；
 * 点了回到第一步（功能定位）。同一张对话框底栏的「取消」本来就是描边，一起核对，当基准。
 */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PluginComposeDialog } from "./plugin-compose-dialog";

vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: vi.fn(async () => ({})) }));

describe("PluginComposeDialog：「返回重选」和底栏「取消」是同一种描边按钮", () => {
  it("选了功能定位进第二步 → 「返回重选」描边带图标 → 点了回第一步，不关对话框", async () => {
    const onOpenChange = vi.fn();
    render(<PluginComposeDialog open onOpenChange={onOpenChange} onCreated={vi.fn()} />);

    // 第一步：功能定位卡片
    fireEvent.click(screen.getByRole("button", { name: /数据面板/ }));

    const dialog = screen.getByRole("dialog");
    const back = within(dialog).getByRole("button", { name: "返回重选" });
    const cancel = within(dialog).getByRole("button", { name: "取消" });
    expect(back).toHaveAttribute("data-variant", "outline");
    expect(back).toHaveAttribute("data-size", cancel.getAttribute("data-size"));
    expect(back.querySelector("svg")).not.toBeNull();
    expect(back.textContent).toBe("返回重选");

    fireEvent.click(back);
    expect(within(dialog).queryByRole("button", { name: "返回重选" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: /数据面板/ })).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
