/**
 * 公共右侧栏外壳（v0.10.0 装包后第三轮反馈，用户：「把侧边栏抽象成一个公共组件，产物可以使用、
 * 任务的提醒也可以使用」「上方标题栏样式是和会话标题对齐一致的，侧边栏可以收起来」）。
 * 对应用例 tests/06-测试清单.md §十八 CU-Q1。
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RightSidebar, RightSidebarCapsule } from "./right-sidebar";

describe("公共右侧栏外壳", () => {
  it("根是无障碍侧栏区（名字 = 标题）；标题行与会话头同高同内边距；有收起钮、拖拽条、角标", () => {
    render(
      <RightSidebar title="需要你处理" badge={3} width={520} onCollapse={vi.fn()} onResize={vi.fn()}>
        <div>内容</div>
      </RightSidebar>,
    );
    const aside = screen.getByRole("complementary", { name: "需要你处理" });
    expect(aside).toHaveAttribute("data-right-sidebar");
    expect(aside).toHaveStyle({ width: "520px" });
    const title = aside.querySelector("[data-right-sidebar-title]") as HTMLElement;
    expect(title).toHaveTextContent("需要你处理");
    const header = title.parentElement as HTMLElement;
    // 与会话页会话头一致（chat-page 的 `h-[44px] px-5`）
    expect(header.className).toContain("h-[44px]");
    expect(header.className).toContain("px-5");
    expect(header).toHaveTextContent("3");
    expect(aside.querySelector("[data-right-sidebar-badge]")).toHaveTextContent("3");
    expect(screen.getByTitle("收起面板")).toBeInTheDocument();
    expect(screen.getByRole("separator", { name: /调整预览宽度/ })).toBeInTheDocument();
    expect(aside).toHaveTextContent("内容");
  });

  it("点收起钮 → 调 onCollapse；拖动拖拽条 → 回调「窗口右缘到光标」的宽度；双击 → 回调复位", () => {
    const onCollapse = vi.fn();
    const onResize = vi.fn();
    const onResizeEnd = vi.fn();
    const onResizeReset = vi.fn();
    render(
      <RightSidebar title="产物中心" width={400} onCollapse={onCollapse} onResize={onResize} onResizeEnd={onResizeEnd} onResizeReset={onResizeReset}>
        <div />
      </RightSidebar>,
    );
    fireEvent.click(screen.getByTitle("收起面板"));
    expect(onCollapse).toHaveBeenCalledTimes(1);

    const handle = screen.getByRole("separator", { name: /调整预览宽度/ });
    // jsdom 不实现 pointer capture：这里的实现按「按下即开始拖动」记状态，松手即结束。
    fireEvent.pointerDown(handle, { button: 0, pointerId: 1 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 300 });
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(onResize).toHaveBeenCalledWith(window.innerWidth - 300);
    expect(onResizeEnd).toHaveBeenCalledTimes(1);
    fireEvent.doubleClick(handle);
    expect(onResizeReset).toHaveBeenCalledTimes(1);
  });

  it("不给拖拽回调就不画拖拽条；不给角标就不画角标", () => {
    render(
      <RightSidebar title="日志中心" width={300} onCollapse={vi.fn()}>
        <div />
      </RightSidebar>,
    );
    expect(screen.queryByRole("separator")).toBeNull();
    expect(document.querySelector("[data-right-sidebar-badge]")).toBeNull();
  });

  it("胶囊：图标 + 标题 + 角标，点它回调展开", () => {
    const onClick = vi.fn();
    render(<RightSidebarCapsule title="需要你处理" badge={3} onClick={onClick} />);
    const capsule = screen.getByTitle("展开需要你处理");
    expect(capsule).toHaveTextContent("需要你处理");
    expect(capsule).toHaveTextContent("3");
    fireEvent.click(capsule);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
