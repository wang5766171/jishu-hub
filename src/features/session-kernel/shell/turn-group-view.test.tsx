/**
 * 轮组视图里「已工作」那一行（v0.10.1 需求1 B2-4 紧凑工作台）。
 *
 * v0.10.1 评审 P2-10：表头上的状态点读屏读不到（它是纯装饰），单张工具卡右边有文字徽标，这一行没有——
 * 读屏用户分不出「都做完了」和「里面有失败」。这里守：状态点照旧是装饰，行的名字里带一句状态文字。
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { FileChangeEntry } from "@/features/session-kernel/view-model/build-turn-segments";
import { FileChangesCard, TurnGroupView, type TurnGroupViewProps } from "./turn-group-view";

type Status = "pending" | "running" | "success" | "error" | "aborted";
/** 一次工具调用（只填这一行会用到的字段）。 */
const call = (id: string, status: Status) => ({ id, toolName: "bash", kind: "shell_exec", status, input: {} });

const mount = (calls: ReturnType<typeof call>[]) => {
  const segments = {
    workItems: [{ kind: "tool-group", calls }],
    workCount: calls.length,
    textItems: [],
    fileChanges: [],
  } as unknown as TurnGroupViewProps["segments"];
  return render(<TurnGroupView segments={segments} renderTextItems={() => null} renderWorkItems={() => null} />);
};
const row = () => screen.getByRole("button", { name: /已工作/ });

describe("文件改动卡的行：路径占满剩下的宽度，行数和操作区在最右侧", () => {
  afterEach(cleanup);

  const change = { op: "edit", path: "a/b/c.ts", added: 3, removed: 1 } as unknown as FileChangeEntry;
  const mountCard = (entry: FileChangeEntry) => {
    const utils = render(<FileChangesCard changes={[entry]} renderRowActions={() => <span data-slot-actions="">操作</span>} />);
    fireEvent.click(screen.getByRole("button", { name: /文件改动/ }));
    return utils;
  };

  it("路径那一格可伸缩可截断；行数排在操作区前面，操作区是行的最后一格", () => {
    const { container } = mountCard(change);
    const line = container.querySelector("li") as HTMLElement;
    const path = line.querySelector("span[title]") as HTMLElement;
    expect(path.className.split(/\s+/)).toEqual(expect.arrayContaining(["min-w-0", "flex-1", "truncate"]));
    const actions = line.querySelector("[data-slot-actions]") as HTMLElement;
    expect(actions.previousElementSibling?.textContent).toBe("+3/−1");
    expect(line.lastElementChild).toBe(actions);
  });

  it("没有行数的行：操作区紧跟在路径后面（路径照样占满，操作区落在最右侧）", () => {
    const { container } = mountCard({ ...change, added: 0, removed: 0 } as unknown as FileChangeEntry);
    const line = container.querySelector("li") as HTMLElement;
    const actions = line.querySelector("[data-slot-actions]") as HTMLElement;
    expect(actions.previousElementSibling?.getAttribute("title")).toBe("a/b/c.ts");
    expect(line.lastElementChild).toBe(actions);
  });
});

describe("「已工作」那一行的状态", () => {
  afterEach(cleanup);

  it("状态点是装饰（读屏不读它），状态由一句读屏文字给：有失败的工具就是「有失败」", () => {
    const { container } = mount([call("a", "success"), call("b", "error")]);
    const dot = container.querySelector("[data-tool-status-dot]") as HTMLElement;
    expect(dot).toHaveAttribute("aria-hidden", "true");
    expect(row()).toHaveAccessibleName(/已工作 · 2 项/);
    expect(row()).toHaveAccessibleName(/有工具失败/);
  });

  it("还在跑 / 都做完 / 都中止：各是各的说法；没有工具调用（只有思考 / 交互）算做完", () => {
    const running = mount([call("a", "success"), call("b", "running")]);
    expect(row()).toHaveAccessibleName(/还有工具在执行/);
    running.unmount();
    mount([call("a", "success")]);
    expect(row()).toHaveAccessibleName(/工具都已完成/);
    cleanup();
    mount([call("a", "aborted"), call("b", "aborted")]);
    expect(row()).toHaveAccessibleName(/工具已中止/);
    cleanup();
    mount([]);
    expect(row()).toHaveAccessibleName(/工具都已完成/);
  });

  it("这句状态文字眼睛看不见（只给读屏），不占版面", () => {
    const { container } = mount([call("a", "error")]);
    const text = container.querySelector("[data-turn-work-status]") as HTMLElement;
    expect(text).toHaveClass("sr-only");
    expect(text).toHaveTextContent("有工具失败");
  });
});
