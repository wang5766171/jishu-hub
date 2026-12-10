/**
 * 消息视图里的「行前插入」和「尾部插入」（v0.10.1 需求6 H8 / H11）——聚合会话的折叠组头、
 * 切换说明卡靠这两个口画进消息流；搜索、轮次导航、滚动仍是原来那一套。
 *
 * 不给这两个 props 时行为和以前完全一样（没切换过智能体的会话，E44）。
 */
import i18n from "@/i18n";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Message } from "@/types";
import { MessageView } from "./message-view";
import { BlockRenderersProvider } from "@/features/session-kernel/plugins/mounts/use-block-renderers";

vi.mock("@/lib/tool-catalog", async () => await import("./__stubs__/tool-catalog"));

const { listSessionPlugins } = vi.hoisted(() => ({ listSessionPlugins: vi.fn() }));
vi.mock("@/features/session-kernel/plugins/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/session-kernel/plugins/registry")>()),
  listSessionPlugins,
}));

const user = (text: string): Message => ({ role: "user", timestamp: null, content: [{ type: "text", text }] });
const assistant = (text: string): Message => ({ role: "assistant", timestamp: null, content: [{ type: "text", text }] });
const MESSAGES: Message[] = [user("第一条"), assistant("回一"), user("第二条"), assistant("回二")];

const list = (container: HTMLElement) =>
  // 一条消息都没有时没有行可认，改认列表容器自己（消息区里居中限宽的那一层）。
  container.querySelector("[data-message-index]")?.parentElement ?? container.querySelector(".message-stream > div.mx-auto");
/** 列表里各孩子的标记：行记 `row:<下标>`，别的节点记它的 data-* 标记。 */
const order = (container: HTMLElement): string[] =>
  Array.from(list(container)?.children ?? []).map((child) => {
    const index = (child as HTMLElement).dataset.messageIndex;
    if (index !== undefined) return `row:${index}`;
    if ((child as HTMLElement).dataset.header !== undefined) return `header:${(child as HTMLElement).dataset.header}`;
    if ((child as HTMLElement).dataset.trailing !== undefined) return "trailing";
    if ((child as HTMLElement).dataset.leading !== undefined) return "leading";
    return "other";
  });

beforeAll(async () => {
  await i18n.changeLanguage("zh");
  Element.prototype.scrollIntoView ??= vi.fn();
  Element.prototype.scrollTo ??= vi.fn();
});

beforeEach(() => {
  listSessionPlugins.mockReturnValue([]);
});

afterEach(() => cleanup());

const renderView = (props: { rowHeader?: (index: number) => React.ReactNode; trailing?: React.ReactNode; leading?: React.ReactNode; messages?: Message[] }) =>
  render(
    <BlockRenderersProvider enabled={new Set<string>()}>
      <MessageView messages={MESSAGES} sessionId="s1" flat {...props} />
    </BlockRenderersProvider>,
  ).container;

describe("消息视图的行前 / 尾部插入", () => {
  it("不给：和以前完全一样——只有行", () => {
    const container = renderView({});
    expect(order(container)).toEqual(["row:0", "row:1", "row:2", "row:3"]);
  });

  it("rowHeader：画在那一行的上方；返回 null 的位置什么都不多出来", () => {
    const container = renderView({
      rowHeader: (index) => (index === 2 ? <div data-header="2">折叠组头</div> : index === 0 ? <div data-header="0">说明卡</div> : null),
    });
    expect(order(container)).toEqual(["header:0", "row:0", "row:1", "header:2", "row:2", "row:3"]);
    // 行自己的标记不变：轮次导航、滚动定位照旧靠它。
    expect(container.querySelectorAll("[data-message-index]")).toHaveLength(4);
    expect(container.querySelector('[data-message-index="2"]')).toHaveTextContent("第二条");
  });

  it("trailing：画在全部行的最后", () => {
    const container = renderView({ trailing: <div data-trailing="">切换说明卡</div> });
    expect(order(container)).toEqual(["row:0", "row:1", "row:2", "row:3", "trailing"]);
  });

  // v0.10.1 需求4 反馈 #4：「发起任务的第一句话」页面从磁盘读到之前先画在这里——第一行消息的位置。
  it("leading：画在全部行的最前面（第一行消息的位置）；一条消息都还没有时也只有它", () => {
    const container = renderView({ leading: <div data-leading="">发起任务的第一句话</div> });
    expect(order(container)).toEqual(["leading", "row:0", "row:1", "row:2", "row:3"]);
    expect(container.querySelector("[data-leading]")).toHaveTextContent("发起任务的第一句话");
    const empty = renderView({ leading: <div data-leading="">发起任务的第一句话</div>, messages: [] });
    expect(order(empty)).toEqual(["leading"]);
    // 和行在同一个容器里：同一条宽度规则，读到的那一拍原位替换。
    expect(empty.querySelector("[data-leading]")?.parentElement).toBe(list(empty));
  });

  it("行前的东西里有按钮：点它不改变行、不动选中", () => {
    const onToggle = vi.fn();
    const container = renderView({
      rowHeader: (index) =>
        index === 2 ? (
          <button type="button" data-header="2" onClick={onToggle}>
            展开这一段
          </button>
        ) : null,
    });
    fireEvent.click(container.querySelector('[data-header="2"]') as HTMLElement);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(order(container)).toEqual(["row:0", "row:1", "header:2", "row:2", "row:3"]);
  });

  it("搜索时命中行上方的组头照样画", () => {
    const container = render(
      <BlockRenderersProvider enabled={new Set<string>()}>
        <MessageView
          messages={MESSAGES}
          sessionId="s1"
          flat
          searchQuery="第二条"
          rowHeader={(index) => (index === 2 ? <div data-header="2">折叠组头</div> : null)}
        />
      </BlockRenderersProvider>,
    ).container;
    // 搜索态其余的行折成「前面 / 后面省略」细条（other）：只看组头和命中行的先后。
    expect(order(container).filter((item) => item !== "other")).toEqual(["header:2", "row:2"]);
  });
});
