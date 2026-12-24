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
      // 条目行首：图标在条目第一段文本前面（批次05：段落是块级 div，按 data 钩子取）。
      const firstText = entry.querySelector("[data-interaction-entry-summary]") as Element;
      expect(firstText).not.toBeNull();
      expect(icon!.compareDocumentPosition(firstText) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });
});

/**
 * 批次04 反馈（2026-12-24 晚装包 2026-12-24-06 后）：折叠行行首的方向图标和右侧
 * 文字基线不齐——有的偏高、有的偏低，三种方向的图标各不一样。根因：图标盒子在
 * items-start 行里顶对齐（比首行行盒中心系统性偏高 ≈1.25px）+ 三枚 lucide 图标
 * 墨迹在 24 视口里的质心不同（Send 偏上 ≈1.9u、Inbox 偏下 ≈1.9u、CircleDashed 居中）。
 * jsdom 不算布局——契约用对齐容器与位移类名盖住（R2D-1 ~ R2D-3）。
 *
 * 批次05 反馈（2026-12-25 早，真机量过）修订：容器高度从固定 h-4 改成 h-[1lh]（按行高算），
 * 行高单源在行容器（leading-snug）——R2D-1 / R2D-3 的容器断言跟着改；R2D-2 光学位移不变。
 */
describe("方向图标与文字对齐（批次04 反馈；批次05 修订容器契约）", () => {
  const cardOf = (direction: string) =>
    card({
      v: 1,
      direction,
      kind: "message",
      title: "给 codex 发送了 1 条消息（第 3 步）",
      entries: [{ id: 1, at: 100, detail: "dispatch", summary: "派活（第 3 步）", content: "把登录页做好" }],
    });

  it("R2D-1 折叠行行首图标统一套首行高对齐容器（批次05 修订：h-[1lh] + items-center，行容器 leading-snug），三向同款", () => {
    for (const direction of ["to_executor", "from_executor", "none"]) {
      const { container, unmount } = render(<InteractionCard code={cardOf(direction)} />);
      const row = (container.querySelector("[data-interaction-card]") as HTMLElement)
        .firstElementChild as HTMLElement;
      const wrap = row.querySelector("[data-interaction-direction-icon]") as HTMLElement;
      expect(wrap).not.toBeNull();
      // 一个行盒高的对齐容器（lh 按元素自己的 line-height 算），容器内 items-center 垂直居中到首行中心；
      // 行高单源在行容器（leading-snug），容器与标题继承同一份——不再靠固定 h-4 碰巧 ≈ 行盒。
      expect(wrap).toHaveClass("h-[1lh]", "items-center");
      expect(wrap).not.toHaveClass("h-4");
      expect(row).toHaveClass("leading-snug");
      // 行容器保持 items-start（内层行）：标题可换行，图标贴首行。
      expect(row.firstElementChild).toHaveClass("items-start");
      // 图标本体仍是 14×14（需求16 图标规矩），在容器里面。
      const icon = wrap.querySelector('svg[role="img"]') as Element;
      expect(icon).not.toBeNull();
      expect(icon).toHaveClass("h-3.5", "w-3.5");
      unmount();
    }
  });

  it("R2D-2 三向光学对齐（批次05 按像素重算）：Send 下压 0.125em、Inbox 不补、中性不补（证据：栅格化墨迹质心 Send 0.42 / Inbox 0.53 / CircleDashed 0.50，文字墨迹中心比行盒中心低 ≈0.037em）", () => {
    // 三向各查各的（不写分支——lint 的 no-conditional-expect 不给过）：
    // Send 墨迹偏上 → 下压 0.125em（随字号缩放）；Inbox 原始墨迹已对上文字、不补；中性居中 → 无位移。
    const iconOf = (direction: string) => {
      const { container, unmount } = render(<InteractionCard code={cardOf(direction)} />);
      const icon = (
        container.querySelector("[data-interaction-direction-icon]") as HTMLElement
      ).querySelector("svg");
      unmount();
      return icon as Element;
    };
    // svg 的 className 是 SVGAnimatedString，取 class 属性当字符串查。
    const classOf = (direction: string) => iconOf(direction).getAttribute("class") ?? "";
    expect(iconOf("to_executor")).toHaveClass("translate-y-[0.125em]");
    expect(classOf("to_executor")).not.toMatch(/-translate-y/);
    expect(classOf("from_executor")).not.toMatch(/translate-y/);
    expect(classOf("none")).not.toMatch(/translate-y/);
  });

  it("R2D-3 展开后条目行首同款对齐容器（与折叠行同一套；批次05 修订：h-[1lh] + 行容器 leading-snug）", () => {
    const { container } = render(<InteractionCard code={cardOf("to_executor")} />);
    fireEvent.click(screen.getByRole("button", { name: "展开" }));
    const entries = container.querySelector("[data-interaction-entries]") as HTMLElement;
    const list = [...entries.querySelectorAll("[data-interaction-entry]")];
    expect(list.length).toBeGreaterThan(0);
    for (const entry of list) {
      const wrap = entry.querySelector("[data-interaction-direction-icon]") as HTMLElement;
      expect(wrap).not.toBeNull();
      expect(wrap).toHaveClass("h-[1lh]", "items-center");
      expect(entry.firstElementChild).toHaveClass("leading-snug");
      const icon = wrap.querySelector('svg[role="img"]') as Element;
      expect(icon).toHaveClass("h-3.5", "w-3.5");
    }
  });
});

/**
 * 批次05 反馈（2026-12-25 早装包 2026-12-25-01 后）：折叠行行首方向图标明显比文字高、几乎不在同一行
 * （字号「最大」）。真浏览器量四种组合（字号 standard / huge × DPR 1 / 1.5）：会话路图标中心比第一行
 * 文字中心高 7.0 ~ 10.4px，看板直挂 0 / ±1——病根是卡片的 <p> 吃到 `.markdown-prose p` 的 0.625em 段距
 * （margin-top 7.03 / 9.38px，规则写在 @layer 外、压过工具类），标题整段被顶到行顶以下；图标容器本身
 * （批次04 的 h-4）与行盒只差 0.2 ~ 0.3px。jsdom 不算布局——用结构契约盖住：卡内不出现 <p>（R2E-1）、
 * 容器高度按 lh 算且行高单源在行容器（R2E-2 / R2E-3）；真实几何由一次性 Playwright 量法脚本证明（R2E-5）。
 */
describe("卡片段落不吃正文段距 + 图标跟行盒走（批次05 反馈）", () => {
  const cardOf = (direction: string, withResult = false) =>
    card({
      v: 1,
      direction,
      kind: "tool",
      title: "复核第 64 步：通过",
      entries: [
        {
          id: 1,
          at: 100,
          detail: "review",
          summary: "复核第 64 步：通过",
          content: "对照方案与验收标准看了一遍。",
          ...(withResult ? { resultState: "ok" as const, resultNote: "可以进入下一步" } : {}),
        },
      ],
    });

  it("R2E-1 卡片段落不吃正文段距：标题 / 摘要 / 正文 / 结果行都不是 <p>，在 .markdown-prose 下渲染同样成立", () => {
    // 会话路：卡片整段在 .markdown-prose（message-view.tsx:426）下；看板直挂不在——两种挂法同一组件。
    const sessionMount = render(
      <div className="markdown-prose">
        <InteractionCard code={cardOf("none", true)} reserveCopyZone />
      </div>,
    );
    const card0 = sessionMount.container.querySelector("[data-interaction-card]") as HTMLElement;
    // 折叠态：卡内没有 <p>（.markdown-prose p 的 0.625em 段距就打不到它）。
    expect(card0.querySelectorAll("p")).toHaveLength(0);
    expect(card0.querySelector("[data-interaction-title]")?.tagName).toBe("DIV");
    fireEvent.click(within(card0).getByRole("button", { name: "展开" }));
    // 展开态：摘要 / 正文 / 结果行也都不是 <p>，且都还是块级元素。
    expect(card0.querySelectorAll("p")).toHaveLength(0);
    expect(card0.querySelector("[data-interaction-entry-summary]")?.tagName).toBe("DIV");
    expect(card0.querySelector("[data-interaction-result='ok']")?.tagName).toBe("DIV");
    const entry = card0.querySelector("[data-interaction-entry]") as HTMLElement;
    const textBlock = entry.firstElementChild!.lastElementChild!;
    expect(textBlock.children).toHaveLength(3);
    for (const el of Array.from(textBlock.children)) expect(el.tagName).toBe("DIV");
    sessionMount.unmount();
    // 看板直挂（不带外壳、不给 reserveCopyZone）：同一副结构。
    const board = render(<InteractionCard code={cardOf("to_executor", true)} />);
    expect(board.container.querySelectorAll("[data-interaction-card] p")).toHaveLength(0);
  });

  it("R2E-2 对齐容器跟行盒走：h-[1lh] + items-center（不再是 h-4），行高单源在行容器（leading-snug），图标本体 h-3.5 w-3.5", () => {
    for (const direction of ["to_executor", "from_executor", "none"]) {
      const { container, unmount } = render(<InteractionCard code={cardOf(direction)} />);
      const row = (container.querySelector("[data-interaction-card]") as HTMLElement)
        .firstElementChild as HTMLElement;
      const wrap = row.querySelector("[data-interaction-direction-icon]") as HTMLElement;
      expect(wrap).toHaveClass("h-[1lh]", "w-3.5", "shrink-0", "items-center");
      expect(wrap.className).not.toMatch(/\bh-4\b/);
      // 行高单源：折叠行容器 leading-snug；容器与标题都不再各写一份 leading。
      expect(row).toHaveClass("leading-snug");
      expect(row.querySelector("[data-interaction-title]")).not.toHaveClass("leading-snug");
      // 图标本体与可访问名不变（E114 / E126）。
      const icon = wrap.querySelector('svg[role="img"]') as Element;
      expect(icon).toHaveClass("h-3.5", "w-3.5");
      expect((icon.getAttribute("aria-label") ?? "").length).toBeGreaterThan(0);
      unmount();
    }
  });

  it("R2E-3 展开后条目行同款：条目行容器 leading-snug、图标容器 h-[1lh]、在第一段文本前面；会话路 / 看板直挂同一套", () => {
    for (const reserveCopyZone of [true, false]) {
      const { container, unmount } = render(<InteractionCard code={cardOf("from_executor")} reserveCopyZone={reserveCopyZone} />);
      fireEvent.click(screen.getByRole("button", { name: "展开" }));
      const entries = container.querySelector("[data-interaction-entries]") as HTMLElement;
      const list = [...entries.querySelectorAll("[data-interaction-entry]")];
      expect(list.length).toBeGreaterThan(0);
      for (const entry of list) {
        const entryRow = entry.firstElementChild as HTMLElement;
        expect(entryRow).toHaveClass("leading-snug", "items-start");
        const wrap = entryRow.querySelector("[data-interaction-direction-icon]") as HTMLElement;
        expect(wrap).toHaveClass("h-[1lh]", "items-center");
        expect(wrap.className).not.toMatch(/\bh-4\b/);
        const firstText = entry.querySelector("[data-interaction-entry-summary]") as Element;
        expect(wrap.compareDocumentPosition(firstText) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        // 正文与结果行段距是组件自己声明的 mt-0.5（不再被正文段距压掉）。
        expect(entry.querySelector("[data-interaction-entry-summary]")!.nextElementSibling).toHaveClass("mt-0.5");
      }
      unmount();
    }
  });
});
