/**
 * 往来卡片（v0.10.3 需求2 前半）：默认折叠一行灰底小字；「展开 / 收起」固定在右上角、
 * 字样醒目（确认19）；展开后每一条的全文放在限高的框里滚动；调度动作的卡片带最终结果——
 * 成了显示结果、没成显示原因、受理中如实写（调度动作带结果的口径）；认不出的内容不画。
 */
import i18n from "@/i18n";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import { CodeBlockShell } from "@/components/sessions/code-block-copy-button";
import { commandCenterInteractionCardPlugin } from "@/features/session-kernel/plugins/builtin/command-center-interaction-card";
import { InteractionCard, isInteractionCardCode, parseInteractionCard } from "./interaction-card";

const card = (doc: Record<string, unknown>) => JSON.stringify(doc);

const sampleCard = () =>
  card({
    v: 1,
    direction: "to_executor",
    kind: "message",
    title: "给 codex 发送了 2 条消息（第 3 步）",
    entries: [
      { id: 1, at: 100, detail: "dispatch", summary: "派活（第 3 步）", content: "把登录页做好" },
      { id: 2, at: 110, detail: "nudge", summary: "补话（第 3 步）", content: "验证码换成滑块" },
    ],
  });

describe("往来卡片", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });

  it("默认折叠：只显示折叠行，不显示每一条的全文；右上角「展开」醒目、好点", () => {
    const { container } = render(<InteractionCard code={sampleCard()} />);
    const node = container.querySelector("[data-interaction-card]") as HTMLElement;
    expect(node).toHaveAttribute("data-interaction-card", "to_executor");
    expect(node).toHaveAttribute("data-interaction-kind", "message");
    expect(node.querySelector("[data-interaction-title]")).toHaveTextContent(
      "给 codex 发送了 2 条消息（第 3 步）",
    );
    // 折叠时不显示条目。
    expect(node.querySelector("[data-interaction-entries]")).toBeNull();
    expect(node).not.toHaveTextContent("把登录页做好");
    // 「展开 / 收起」固定在卡片右上角（同一行、右对齐），不是跟在正文末尾。
    const expand = screen.getByRole("button", { name: "展开" });
    expect(expand).toHaveAttribute("data-interaction-expand", "");
    expect(expand).toHaveAttribute("aria-expanded", "false");
    const row = node.firstElementChild as HTMLElement;
    expect(row.className).toContain("justify-between");
  });

  it("点开看每一条的行头与全文；「收起」还在右上角，点一下回到折叠", () => {
    const { container } = render(<InteractionCard code={sampleCard()} />);
    fireEvent.click(screen.getByRole("button", { name: "展开" }));
    const node = container.querySelector("[data-interaction-card]") as HTMLElement;
    const entries = node.querySelector("[data-interaction-entries]") as HTMLElement;
    expect(entries).not.toBeNull();
    // 限高的框里滚动：max-h（确认19）。
    expect(entries.className).toContain("max-h-60");
    expect(entries.className).toContain("overflow-y-auto");
    const list = [...entries.querySelectorAll("[data-interaction-entry]")];
    expect(list.map((entry) => entry.getAttribute("data-interaction-entry"))).toEqual([
      "dispatch",
      "nudge",
    ]);
    expect(list[0]).toHaveTextContent("派活（第 3 步）");
    expect(list[0]).toHaveTextContent("把登录页做好");
    expect(list[1]).toHaveTextContent("验证码换成滑块");
    // 收起：固定右上角，点一下回折叠。
    const collapse = screen.getByRole("button", { name: "收起" });
    expect(collapse).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(collapse);
    expect(node.querySelector("[data-interaction-entries]")).toBeNull();
  });

  it("调度动作的卡片带最终结果：成了带结果一句，没成带原因（调度动作带结果的口径）", () => {
    const failed = render(
      <InteractionCard
        code={card({
          v: 1,
          direction: "to_executor",
          kind: "tool",
          title: "第 5 步：跳过",
          entries: [
            {
              id: 9,
              at: 100,
              detail: "scheduling",
              summary: "第 5 步：跳过",
              content: "不要做了",
              resultState: "failed",
              resultNote: "这一步是人停的，要继续请人点推进",
            },
          ],
        })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "展开" }));
    const result = failed.container.querySelector("[data-interaction-result='failed']");
    expect(result).not.toBeNull();
    expect(result).toHaveTextContent("没有做成：这一步是人停的，要继续请人点推进");

    const ok = render(
      <InteractionCard
        code={card({
          v: 1,
          direction: "to_executor",
          kind: "tool",
          title: "第 5 步：重跑",
          entries: [
            {
              id: 10,
              at: 110,
              detail: "scheduling",
              summary: "第 5 步：重跑",
              content: "",
              resultState: "ok",
              resultNote: "已让第 5 步重跑。",
            },
          ],
        })}
      />,
    );
    fireEvent.click(within(ok.container).getByRole("button", { name: "展开" }));
    expect(ok.container.querySelector("[data-interaction-result='ok']")).toHaveTextContent(
      "结果：已让第 5 步重跑。",
    );
    // 受理中如实写。
    const pending = render(
      <InteractionCard
        code={card({
          v: 1,
          direction: "none",
          kind: "tool",
          title: "安排下一批",
          entries: [
            {
              id: 11,
              at: 120,
              detail: "add_batch",
              summary: "安排下一批",
              content: "再安排一批",
              resultState: "pending",
            },
          ],
        })}
      />,
    );
    fireEvent.click(within(pending.container).getByRole("button", { name: "展开" }));
    expect(pending.container.querySelector("[data-interaction-result='pending']")).toHaveTextContent(
      "已受理",
    );
  });

  it("认不出的内容不画（不画一张空卡）", () => {
    const { container } = render(<InteractionCard code="不是 JSON" />);
    expect(container.querySelector("[data-interaction-card]")).toBeNull();
    const { container: empty } = render(<InteractionCard code={card({ foo: 1 })} />);
    expect(empty.querySelector("[data-interaction-card]")).toBeNull();
  });

  it("detect 与解析：引擎合成的卡片接管，别的代码块不接管", () => {
    expect(isInteractionCardCode(sampleCard())).toBe(true);
    expect(isInteractionCardCode("普通代码块内容")).toBe(false);
    expect(parseInteractionCard(sampleCard())?.title).toBe("给 codex 发送了 2 条消息（第 3 步）");
  });
});

/**
 * 批次03 反馈（2026-12-24 晚装包 2026-12-24-04 后）：折叠的往来卡片只剩一行，
 * 代码块外壳（CodeBlockShell，v0.10.2 需求12）右下角那颗 absolute 复制按钮
 * 正好盖在贴行右缘的「展开」上（z-10 还先吃点击）。修法：卡片头行给复制按钮
 * 让位（只在会话插件外壳内让位，看板直挂像素不动），不隐藏任何一颗按钮。
 * jsdom 不算布局——契约用 DOM 结构 / 类名 / 定位方式盖住（R2C-1 / R2C-2）。
 */
describe("折叠行让位（批次03 反馈：不与外壳复制按钮重叠）", () => {
  it("R2C-1 外壳内的卡片：头行让出复制按钮占位（pr-8），「展开」仍在流内；外壳按钮 absolute 右下角", () => {
    const { container } = render(
      <CodeBlockShell code={sampleCard()}>
        <InteractionCard code={sampleCard()} reserveCopyZone />
      </CodeBlockShell>,
    );
    // 外壳复制按钮的定位契约：absolute bottom-1.5 right-1.5 z-10（v0.10.2 需求12 惯例，不动）。
    const copy = container.querySelector("[data-code-copy-button]") as HTMLElement;
    expect(copy).not.toBeNull();
    expect(copy).toHaveClass("absolute", "bottom-1.5", "right-1.5", "z-10");
    // 卡片头行让位：pr-8（32px > 按钮 24px + 右缩进 6px，余间隙）。
    const node = container.querySelector("[data-interaction-card]") as HTMLElement;
    const row = node.firstElementChild as HTMLElement;
    expect(row).toHaveClass("pr-8");
    // 「展开」按钮非绝对定位——让位靠头行留空间，不是挪按钮、更不是藏按钮。
    const expand = within(node).getByRole("button", { name: "展开" });
    expect(expand).toHaveAttribute("data-interaction-expand", "");
    expect(expand.className).not.toContain("absolute");
  });

  it("R2C-1 接线：会话插件描述符挂载的组件自带让位（主会话回放与直播都经它，批次02 的教训：接线也要测）", () => {
    const mount = commandCenterInteractionCardPlugin.mounts.find((m) => m.kind === "block-renderer");
    expect(mount).toBeTruthy();
    const Component = (mount as { Component: (props: { code: string; language: string }) => React.ReactElement }).Component;
    const { container } = render(
      <CodeBlockShell code={sampleCard()}>
        <Component code={sampleCard()} language="jishu-interaction" />
      </CodeBlockShell>,
    );
    const node = container.querySelector("[data-interaction-card]") as HTMLElement;
    expect((node.firstElementChild as HTMLElement)).toHaveClass("pr-8");
  });

  it("R2C-2 看板直挂（不带外壳、不给 reserveCopyZone）：头行不让位——看板像素不动", () => {
    const { container } = render(<InteractionCard code={sampleCard()} />);
    const node = container.querySelector("[data-interaction-card]") as HTMLElement;
    const row = node.firstElementChild as HTMLElement;
    expect(row.className).not.toContain("pr-8");
  });
});

/**
 * 批次03 反馈：按方向加图标做区分度（用户原话：发送图标 = 给执行者发送、
 * 接收图标 = 收到执行者的结果；复核 / 调度动作等 none 用中性图标）。
 * 折叠行行首 + 展开后条目行首都带，h-3.5 w-3.5（需求16 图标规矩），带可访问名（R2C-3 ~ R2C-6）。
 */
describe("方向图标（批次03 反馈）", () => {
  it("R2C-3 to_executor：行首发送类图标，aria-label「发给执行者」，在标题前面", () => {
    const { container } = render(<InteractionCard code={sampleCard()} />);
    const row = (container.querySelector("[data-interaction-card]") as HTMLElement)
      .firstElementChild as HTMLElement;
    const icon = row.querySelector('svg[role="img"][aria-label="发给执行者"]');
    expect(icon).not.toBeNull();
    expect(icon).toHaveClass("h-3.5", "w-3.5");
    // 行首：图标在标题元素前面（DOM 顺序）。
    const title = row.querySelector("[data-interaction-title]") as Element;
    expect(icon!.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("R2C-4 from_executor：行首接收类图标，aria-label「来自执行者」", () => {
    const fromCard = card({
      v: 1,
      direction: "from_executor",
      kind: "message",
      title: "收到 codex 的反馈（第 3 步）",
      entries: [{ id: 3, at: 120, detail: "report", summary: "结果上报（第 3 步）", content: "登录页做好了" }],
    });
    const { container } = render(<InteractionCard code={fromCard} />);
    const row = (container.querySelector("[data-interaction-card]") as HTMLElement)
      .firstElementChild as HTMLElement;
    expect(row.querySelector('svg[role="img"][aria-label="来自执行者"]')).not.toBeNull();
  });

  it("R2C-5 none 渲染中性图标 aria-label「主智能体动作」；未知 direction 落中性", () => {
    const noneCard = card({
      v: 1,
      direction: "none",
      kind: "other",
      title: "复核第 3 步：通过",
      entries: [{ id: 4, at: 130, detail: "review", summary: "复核（第 3 步）", content: "考卷全过" }],
    });
    const { container } = render(<InteractionCard code={noneCard} />);
    const row = (container.querySelector("[data-interaction-card]") as HTMLElement)
      .firstElementChild as HTMLElement;
    expect(row.querySelector('svg[role="img"][aria-label="主智能体动作"]')).not.toBeNull();
    // 未知 direction 同样落中性。
    const unknown = card({
      v: 1,
      direction: "somewhere_else",
      kind: "other",
      title: "来路不明的卡",
      entries: [{ id: 5, at: 140, detail: "x", summary: "条目", content: "内容" }],
    });
    const { container: c2 } = render(<InteractionCard code={unknown} />);
    const row2 = (c2.querySelector("[data-interaction-card]") as HTMLElement).firstElementChild as HTMLElement;
    expect(row2.querySelector('svg[role="img"][aria-label="主智能体动作"]')).not.toBeNull();
  });

  it("R2C-6 展开后每条条目行首同款方向图标（同 aria-label）", () => {
    const { container } = render(<InteractionCard code={sampleCard()} />);
    fireEvent.click(screen.getByRole("button", { name: "展开" }));
    const entries = container.querySelector("[data-interaction-entries]") as HTMLElement;
    const list = [...entries.querySelectorAll("[data-interaction-entry]")];
    expect(list).toHaveLength(2);
    for (const entry of list) {
      const icon = entry.querySelector('svg[role="img"][aria-label="发给执行者"]');
      expect(icon).not.toBeNull();
      expect(icon).toHaveClass("h-3.5", "w-3.5");
      // 条目行首：图标在条目文本前面。
      const firstText = entry.querySelector("p") as Element;
      expect(icon!.compareDocumentPosition(firstText) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });
});
