/**
 * 「错误三段式」组件（v0.10.1 需求1 A3-1，对应测试清单 B01-CU-5、CU-30、CU-34 第 ③ 条）。
 *
 * 走查「同物异形」里的「错误展示」：表单是一行红字、git 失败直出原文、整页报错才是三段式。
 * 现在做成一个组件——出了什么事 / 为什么 / 怎么办 + 默认收起的技术信息——三处共用。
 */
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import { ErrorNotice } from "./error-notice";
import { renderFatalErrorPage } from "@/lib/fatal-error-page";

const partsOf = (root: ParentNode) =>
  [...root.querySelectorAll("[data-error-part]")].map((el) => el.getAttribute("data-error-part"));

describe("ErrorNotice：出了什么事 / 为什么 / 怎么办 + 可展开的技术信息", () => {
  afterEach(async () => {
    await i18n.changeLanguage("zh");
  });

  it("CU-30 只给「出了什么事」：只画这一句，是一块警报；没有技术信息", () => {
    const { container } = render(<ErrorNotice what="新建分支失败" />);
    expect(partsOf(container)).toEqual(["what"]);
    expect(screen.getByRole("alert")).toHaveTextContent("新建分支失败");
    expect(container.querySelector("details")).toBeNull();
  });

  it("CU-30 给全了：按 出了什么事 → 为什么 → 怎么办 → 动作 → 技术信息 的顺序画；技术信息默认收起、点一下展开，里面的字原样当文字写", () => {
    const { container } = render(
      <ErrorNotice
        what="没能建成这个任务"
        why="分派者的模型读不出来。"
        how="到「模型设置」里给它选一个模型。"
        action={<button type="button">重试</button>}
        details={"code: 500\nmore <b>x</b>"}
      />,
    );
    expect(partsOf(container)).toEqual(["what", "why", "how", "action", "details"]);
    expect(screen.getByRole("alert")).toHaveTextContent("没能建成这个任务");
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
    expect(container.querySelector("summary")).toHaveTextContent("技术信息（排查用）");

    const details = container.querySelector("details") as HTMLDetailsElement;
    const text = container.querySelector("[data-error-details-text]") as HTMLElement;
    // 默认收起；展开 / 收起是浏览器对 <details> 的原生行为（jsdom 里点 summary 不会翻 open），
    // 所以这里只断言「画出来的时候是收着的」，展开的样子在真实界面上看（B01-CG-41）。
    expect(details.tagName).toBe("DETAILS");
    expect(details).not.toHaveAttribute("open");
    expect(text.tagName).toBe("PRE");
    expect(text.textContent).toBe("code: 500\nmore <b>x</b>");
    expect(text.querySelector("b"), "技术信息里的尖括号不能变成元素").toBeNull();
  });

  it("CU-30 为什么 / 怎么办给了空串、技术信息给了 null：都当没给，不画", () => {
    const { container } = render(<ErrorNotice what="出了点问题" why="" how={undefined} details={null} />);
    expect(partsOf(container)).toEqual(["what"]);
  });

  it("CU-30 紧凑档：带标记，字号小一档；默认档没有标记", () => {
    const compact = render(<ErrorNotice what="x" compact />).container.firstElementChild as HTMLElement;
    expect(compact).toHaveAttribute("data-compact");
    expect(compact.className).toMatch(/\btext-2xs\b/);
    const normal = render(<ErrorNotice what="x" />).container.firstElementChild as HTMLElement;
    expect(normal).not.toHaveAttribute("data-compact");
    expect(normal.className).toMatch(/\btext-xs\b/);
  });

  it("CU-5 中英双覆盖：技术信息的说法跟着界面语言走", async () => {
    await i18n.changeLanguage("en");
    const first = render(<ErrorNotice what="Something failed" details="raw" />).container;
    expect(first.querySelector("summary")).toHaveTextContent("Technical details (for troubleshooting)");
    first.remove();
    await i18n.changeLanguage("zh");
    const second = render(<ErrorNotice what="失败了" details="raw" />).container;
    expect(second.querySelector("summary")).toHaveTextContent("技术信息（排查用）");
  });

  it("CU-34③ 和全局兜底页同款：两边都有同样五段，段名对得上、文案一样", () => {
    const page = renderFatalErrorPage(document, { kind: "error", message: "boom", stack: "at x" }, () => {});
    const { container } = render(
      <ErrorNotice
        what={i18n.t("errorBoundary.fatalWhat")}
        why={i18n.t("errorBoundary.fatalWhy")}
        how={i18n.t("errorBoundary.fatalHow")}
        action={<button type="button">{i18n.t("errorBoundary.reload")}</button>}
        details="boom"
      />,
    );
    const pageParts = partsOf(page).filter((part) => part !== "title").sort();
    const componentParts = partsOf(container).sort();
    expect(pageParts).toEqual(["action", "details", "how", "what", "why"]);
    expect(componentParts).toEqual(pageParts);
    for (const part of ["what", "why", "how", "action"] as const) {
      const inPage = page.querySelector(`[data-error-part="${part}"]`)?.textContent?.trim();
      const inComponent = container.querySelector(`[data-error-part="${part}"]`)?.textContent?.trim();
      expect(inComponent, part).toBe(inPage);
    }
    expect(page.querySelector("[data-error-part='details'] summary")?.textContent).toBe(
      container.querySelector("[data-error-part='details'] summary")?.textContent,
    );
  });
});
