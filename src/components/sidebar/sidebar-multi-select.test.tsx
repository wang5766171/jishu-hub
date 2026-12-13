/**
 * 侧栏多选态（v0.10.1 需求11）：会话列表和任务清单共用的那一套——「选了哪些」的规矩、操作栏、
 * 分组标题上的勾选框。在真的 hook 和组件上量；两个列表各自怎么接在它们自己的用例里
 * （pages/chat-sidebar-archive.test.tsx、features/command-center/components/task-list.test.tsx）。
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import {
  SidebarSelectionBar,
  groupCheckState,
  splitByArchived,
  useSidebarSelection,
  type SidebarSelection,
} from "./sidebar-multi-select";
import { SidebarGroupHeader, SidebarGroupCheck, SidebarRowCheck } from "./workspace-sidebar";

let latest: SidebarSelection | null = null;

function Harness({ scope, ids }: { scope: string; ids: string[] }) {
  latest = useSidebarSelection(scope, ids);
  return null;
}

const selected = () => [...(latest?.selected ?? [])].sort();
const idsOf = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => `s${from + index}`);

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

afterEach(() => {
  cleanup();
  latest = null;
});

describe("选了哪些——规矩", () => {
  it("平时不在多选态；进去就把给的那一条勾上；点一条是勾 / 取消；退出就清空", () => {
    render(<Harness scope="a" ids={idsOf(1, 3)} />);
    expect(latest?.active).toBe(false);
    expect(selected()).toEqual([]);

    act(() => latest?.enter("s2"));
    expect(latest?.active).toBe(true);
    expect(selected()).toEqual(["s2"]);

    act(() => latest?.toggle("s3"));
    expect(selected()).toEqual(["s2", "s3"]);
    act(() => latest?.toggle("s2"));
    expect(selected()).toEqual(["s3"]);

    act(() => latest?.exit());
    expect(latest?.active).toBe(false);
    expect(selected()).toEqual([]);
  });

  it("多选态没开的时候点一条：顺手开了并勾上它（键盘走到哪一行按空格都是这个意思）", () => {
    render(<Harness scope="a" ids={idsOf(1, 3)} />);
    act(() => latest?.toggle("s1"));
    expect(latest?.active).toBe(true);
    expect(selected()).toEqual(["s1"]);
  });

  it("全选：当前清单里的行全部勾上；已经全勾上就全去掉。不在清单里的号不算", () => {
    render(<Harness scope="a" ids={idsOf(1, 3)} />);
    act(() => latest?.enter("s1"));
    act(() => latest?.toggleAll());
    expect(selected()).toEqual(["s1", "s2", "s3"]);
    act(() => latest?.toggleAll());
    expect(selected()).toEqual([]);
    // 什么都没勾的时候全选 = 全勾上
    act(() => latest?.toggleAll());
    expect(selected()).toEqual(["s1", "s2", "s3"]);
  });

  it("把一批设成勾上 / 不勾（分组标题上的勾选框用）", () => {
    render(<Harness scope="a" ids={idsOf(1, 4)} />);
    act(() => latest?.setMany(["s1", "s2"], true));
    expect(selected()).toEqual(["s1", "s2"]);
    act(() => latest?.setMany(["s1", "s2", "s3"], false));
    expect(latest?.active).toBe(true);
    expect(selected()).toEqual([]);
  });

  it("清单自己刷新：已经不在清单里的从已勾里去掉，其余的留着、不退出多选（搜索换了词也是这样）", () => {
    const view = render(<Harness scope="a" ids={idsOf(1, 4)} />);
    act(() => latest?.enter("s1"));
    act(() => latest?.toggle("s3"));
    view.rerender(<Harness scope="a" ids={["s3", "s9"]} />);
    expect(latest?.active).toBe(true);
    // s1 不在清单里了，自动去掉；s3 留着
    expect(selected()).toEqual(["s3"]);
  });

  it("换了一份清单（换了项目 / 智能体、侧栏收起）：退出多选、清空", () => {
    const view = render(<Harness scope="project-a" ids={idsOf(1, 3)} />);
    act(() => latest?.enter("s1"));
    act(() => latest?.toggle("s2"));
    view.rerender(<Harness scope="project-b" ids={idsOf(1, 3)} />);
    expect(latest?.active).toBe(false);
    expect(selected()).toEqual([]);
  });
});

describe("两个小算法", () => {
  it("一组里勾着几条 → 标题前勾选框的样子", () => {
    expect(groupCheckState(3, 0)).toBe("none");
    expect(groupCheckState(0, 0)).toBe("none");
    expect(groupCheckState(3, 2)).toBe("some");
    expect(groupCheckState(3, 3)).toBe("all");
  });

  it("勾着的里面已归档的和没归档的各几个", () => {
    expect(splitByArchived(new Set(["a", "b", "c"]), (id) => id !== "a")).toEqual({ archived: 2, plain: 1 });
    expect(splitByArchived(new Set(), () => true)).toEqual({ archived: 0, plain: 0 });
  });
});

describe("操作栏", () => {
  const mount = (overrides: Partial<Parameters<typeof SidebarSelectionBar>[0]> = {}) => {
    const props = {
      count: 3,
      allSelected: false,
      onToggleAll: vi.fn(),
      archiveLabel: "归档",
      onArchive: vi.fn(),
      onDelete: vi.fn(),
      onExit: vi.fn(),
      ...overrides,
    };
    render(<SidebarSelectionBar {...props} />);
    return props;
  };

  it("写着已选几项、全选、这一批能做的事和退出；按了各做各的", () => {
    const props = mount();
    const bar = screen.getByRole("toolbar", { name: "批量操作" });
    expect(bar).toHaveTextContent("已选 3 项");
    fireEvent.click(screen.getByRole("button", { name: "全选" }));
    fireEvent.click(screen.getByRole("button", { name: "归档" }));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    fireEvent.click(screen.getByRole("button", { name: "退出多选" }));
    expect(props.onToggleAll).toHaveBeenCalledTimes(1);
    expect(props.onArchive).toHaveBeenCalledTimes(1);
    expect(props.onDelete).toHaveBeenCalledTimes(1);
    expect(props.onExit).toHaveBeenCalledTimes(1);
  });

  it("全勾着的时候「全选」写成「全不勾」；一条都没勾的时候归档和删除按不动", () => {
    mount({ allSelected: true });
    expect(screen.getByRole("button", { name: "全不勾" })).toBeInTheDocument();
    cleanup();
    mount({ count: 0 });
    expect(screen.getByText("已选 0 项")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "归档" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "删除" })).toBeDisabled();
  });

  it("不给删除（这家智能体不支持删会话）就没有这一项；给了就一直在、能点", () => {
    mount({ onDelete: undefined });
    expect(screen.queryByRole("button", { name: "删除" })).toBeNull();
    cleanup();
    mount();
    expect(screen.getByRole("button", { name: "删除" })).not.toBeDisabled();
  });

  it("禁止符号只跟着「按不动」走：勾了东西以后归档和删除是能按的，鼠标不能还是禁止符号；全选和退出从来都能按", () => {
    mount({ count: 3 });
    // 「禁止符号」要挂在 disabled: 这个前缀下面（按不动的时候才生效）。不带冒号的 cursor-not-allowed 是一直生效的——
    // 写成「disabled cursor-not-allowed」时 disabled 这个词什么都不是，勾了东西鼠标也还是禁止符号。
    for (const name of ["归档", "删除", "全选", "退出多选"]) {
      const button = screen.getByRole("button", { name });
      expect(button, `${name}：不能一直带着禁止符号`).not.toHaveClass("cursor-not-allowed");
      expect(button, `${name}：禁止符号要挂在「按不动」下面`).toHaveClass("disabled:cursor-not-allowed");
    }
  });
});

describe("勾选框", () => {
  it("行首的勾选框：只给人看（读屏那边由行按钮的 aria-pressed 说）", () => {
    const view = render(
      <>
        <SidebarRowCheck checked />
        <SidebarRowCheck checked={false} />
      </>,
    );
    expect(view.container.querySelector('[data-row-check="true"]')).toBeInTheDocument();
    expect(view.container.querySelector('[data-row-check="false"]')).toBeInTheDocument();
  });

  it("分组标题前的勾选框：一条没勾 / 勾了一部分 / 全勾 了；按它只动整组，不会顺手把这一组收起来", () => {
    const onToggle = vi.fn();
    const checkToggle = vi.fn();
    const view = render(
      <>
        <SidebarGroupCheck state="none" label="选择这一组的会话" onToggle={checkToggle} />
        <SidebarGroupCheck state="some" label="选择这一组的会话" onToggle={checkToggle} />
        <SidebarGroupCheck state="all" label="选择这一组的会话" onToggle={checkToggle} />
      </>,
    );
    const boxes = view.getAllByRole("checkbox");
    expect(boxes.map((box) => box.getAttribute("aria-checked"))).toEqual(["false", "mixed", "true"]);
    fireEvent.click(boxes[1]);
    expect(checkToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("多选态里的分组标题：勾选框在标题按钮的外面（按钮里不嵌按钮），点标题还是收起 / 展开", () => {
    const onToggle = vi.fn();
    const onCheck = vi.fn();
    const view = render(
      <SidebarGroupHeader
        label="更早"
        count={2}
        open
        onToggle={onToggle}
        dataAttr="session-earlier"
        check={{ state: "some", label: "选择这一组的会话", onToggle: onCheck }}
      />,
    );
    const toggle = view.getByRole("button", { name: /更早/ });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).not.toContainElement(view.getByRole("checkbox"));
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onCheck).not.toHaveBeenCalled();
  });

  it("平时（不在多选态）的分组标题没有勾选框，样子不变；可以带一个小记号", () => {
    const view = render(
      <SidebarGroupHeader label="已归档" count={2} open={false} onToggle={vi.fn()} dataAttr="session-archived" badge={<span data-badge="" />} />,
    );
    expect(view.queryByRole("checkbox")).toBeNull();
    expect(view.getByRole("button", { name: /已归档/ })).toHaveAttribute("aria-expanded", "false");
    expect(view.container.querySelector("[data-badge]")).toBeInTheDocument();
  });
});
