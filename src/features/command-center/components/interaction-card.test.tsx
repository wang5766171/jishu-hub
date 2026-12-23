/**
 * 往来卡片（v0.10.3 需求2 前半）：默认折叠一行灰底小字；「展开 / 收起」固定在右上角、
 * 字样醒目（确认19）；展开后每一条的全文放在限高的框里滚动；调度动作的卡片带最终结果——
 * 成了显示结果、没成显示原因、受理中如实写（调度动作带结果的口径）；认不出的内容不画。
 */
import i18n from "@/i18n";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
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
