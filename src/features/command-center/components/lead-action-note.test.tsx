/**
 * 「主智能体的决定」小条的折叠（v0.10.2 需求15 第 1 条，决策 E4）：「调整方案」「安排下一批」两种
 * 文字超过两行或 160 字时默认折叠——只留第一句（到第一个句号或分号，最多 60 字）和一个「展开」，
 * 原地展开、保留换行；短的不折。别的种类照旧整行。
 */
import i18n from "@/i18n";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import { LEAD_ACTION_FOLD_CHARS, LEAD_ACTION_HEAD_CHARS, LeadActionNote, leadActionFoldable, leadActionHead } from "./lead-action-note";

const action = (doc: Record<string, unknown>) => JSON.stringify(doc);

/** 没有换行、没有句读的一段长文：前缀 + 一串顿号 + 收尾。 */
const longFlat = (chars: number, tail = ""): string => {
  const head = "把登录页的验证码换成滑块拼图";
  return head + "、".repeat(Math.max(chars, head.length + 1) - head.length) + tail;
};

describe("折叠的判定与第一句（纯函数）", () => {
  it("超过 160 字、或换行超过两行 → 折；短的不折", () => {
    expect(leadActionFoldable(longFlat(LEAD_ACTION_FOLD_CHARS + 1))).toBe(true);
    expect(leadActionFoldable("第一行\n第二行\n第三行")).toBe(true);
    expect(leadActionFoldable("只有一句短话")).toBe(false);
    expect(leadActionFoldable("一句。\n第二句。")).toBe(false);
    // 恰好 160 字、恰好两行：都不超过，不折。
    expect(leadActionFoldable(longFlat(LEAD_ACTION_FOLD_CHARS))).toBe(false);
  });

  it("第一句到第一个句号或分号为止：句读收尾不补省略号，换行截断或半句截断补", () => {
    expect(leadActionHead("步骤 3 的内容照旧；把第 5 步删掉。后面还有")).toBe("步骤 3 的内容照旧；");
    expect(leadActionHead("先只做登录页。后面的以后再说")).toBe("先只做登录页。");
    expect(leadActionHead("换行也算一句的界\n第二行\n第三行")).toBe("换行也算一句的界…");
    // 没有句读的长文：截到 60 字、补省略号，一共不超过 61 个字。
    const cut = leadActionHead(longFlat(200, "。"));
    expect(cut.length).toBe(LEAD_ACTION_HEAD_CHARS + 1);
    expect(cut.endsWith("…")).toBe(true);
  });
});

describe("「主智能体的决定」小条：超长默认折叠", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });

  it("「调整方案」超过 160 字：默认只留第一句和一个「展开」，点开原地看全文、保留换行，再点收起", () => {
    const instruction = "先只做登录页，注册页下一批再做。" + "接着把验证码的参数改成可配置，" + longFlat(200) + "\n最后补一份说明文档。";
    const { container } = render(<LeadActionNote code={action({ type: "replan", instruction })} />);
    const note = container.querySelector("[data-lead-action]") as HTMLElement;
    expect(note).toHaveAttribute("data-lead-action", "replan");
    expect(note).toHaveAttribute("data-lead-action-folded", "true");
    // 默认只有第一句（到第一个句号），后面那句不出现。
    expect(note).toHaveTextContent("主智能体的决定：调整方案——先只做登录页，注册页下一批再做。");
    expect(note).not.toHaveTextContent("最后补一份说明文档");
    const fold = screen.getByRole("button", { name: "展开" });
    expect(fold).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(fold);
    // 原地展开：全文都在这一条里，换行保留（whitespace-pre-wrap）。
    expect(note).not.toHaveAttribute("data-lead-action-folded");
    expect(note).toHaveTextContent("最后补一份说明文档。");
    expect(note.className.split(/\s+/)).toContain("whitespace-pre-wrap");
    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    expect(note).toHaveAttribute("data-lead-action-folded", "true");
    expect(note).not.toHaveTextContent("最后补一份说明文档");
  });

  it("「安排下一批」同样折；「第 N 步这样做」不折——那是人交代的话，照旧整行", () => {
    const long = longFlat(200);
    const { container } = render(
      <>
        <LeadActionNote code={action({ type: "add_batch", instruction: long })} />
        <LeadActionNote code={action({ type: "instruct", step: 5, text: long })} />
      </>,
    );
    const notes = container.querySelectorAll("[data-lead-action]");
    expect(notes[0]).toHaveAttribute("data-lead-action", "add_batch");
    expect(notes[0]).toHaveAttribute("data-lead-action-folded", "true");
    expect(notes[0]).toHaveTextContent("展开");
    expect(notes[1]).toHaveAttribute("data-lead-action", "instruct");
    expect(notes[1]).not.toHaveAttribute("data-lead-action-folded");
    expect(notes[1]).not.toHaveTextContent("展开");
    expect(notes[1]).toHaveTextContent(`主智能体的决定：第 5 步这样做——${long}`);
  });

  it("短的（两行以内、160 字以内）不折：没有「展开」，整行照旧", () => {
    const instruction = "去掉第 3 步对登录页的依赖。\n第 5 步的项目换成 alpha。";
    const { container } = render(<LeadActionNote code={action({ type: "replan", instruction })} />);
    const note = container.querySelector("[data-lead-action]") as HTMLElement;
    expect(note).not.toHaveAttribute("data-lead-action-folded");
    expect(note).not.toHaveTextContent("展开");
    expect(note).toHaveTextContent("主智能体的决定：调整方案——去掉第 3 步对登录页的依赖。");
    expect(note).toHaveTextContent("第 5 步的项目换成 alpha。");
    expect(note.className.split(/\s+/)).not.toContain("whitespace-pre-wrap");
  });

  it("折起来的第一句截到 60 字为止，半句上补省略号", () => {
    const instruction = longFlat(200, "。");
    const { container } = render(<LeadActionNote code={action({ type: "replan", instruction })} />);
    const note = container.querySelector("[data-lead-action]") as HTMLElement;
    const shown = note.textContent ?? "";
    const prefix = "主智能体的决定：调整方案——";
    expect(shown.startsWith(prefix)).toBe(true);
    expect(shown.endsWith("…展开")).toBe(true);
    // 截出的那一句（含省略号）不超过 61 个字。
    expect(shown.length - prefix.length - "展开".length).toBe(LEAD_ACTION_HEAD_CHARS + 1);
  });
});
