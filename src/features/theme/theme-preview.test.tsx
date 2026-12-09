/**
 * 主题预览（v0.10.1 需求1 D-5「同一份 CSS，两处渲染」）。
 * 预览是一个真实的主题子树：靠属性和注入的样式表换色，里面不写死任何颜色。
 */
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ThemePreview, PREVIEW_HEIGHT, PREVIEW_WIDTH } from "./theme-preview";

describe("主题预览：真实的主题子树", () => {
  it("插件主题：子树根带三个属性，样式表原样注入在里面", () => {
    const css = '[data-jishu-theme="session.theme-x"] {\n  --color-background: #0b1220;\n}';
    const { container } = render(
      <ThemePreview size="full" spec={{ kind: "plugin", id: "session.theme-x", base: "dark", css }} />,
    );
    const root = container.querySelector("[data-jishu-theme-preview]") as HTMLElement;
    expect(root.getAttribute("data-theme")).toBe("dark");
    expect(root.getAttribute("data-jishu-theme")).toBe("session.theme-x");
    expect(root.querySelector("style")?.textContent).toBe(css);
    expect(root.style.width).toBe(`${PREVIEW_WIDTH}px`);
    expect(root.style.transform).toBe("");
  });

  it("内置主题：只带基座属性，没有样式表", () => {
    const { container } = render(<ThemePreview spec={{ kind: "builtin", theme: "colorful" }} />);
    const root = container.querySelector("[data-jishu-theme-preview]") as HTMLElement;
    expect(root.getAttribute("data-theme")).toBe("colorful");
    expect(root.hasAttribute("data-jishu-theme")).toBe(false);
    expect(root.querySelector("style")).toBeNull();
  });

  it("插件主题：只注入主题块那一段——作者追加在后面的规则（不带主题限定的全局规则）不进预览（v0.10.1 评审 ⑫）", () => {
    const block = '[data-jishu-theme="session.theme-x"] {\n  --color-background: #0b1220;\n  background-image: url("http://asset.localhost/bg.jpg");\n}';
    const css = [block, "", "/* 自定义 CSS */", "body { display: none; }", ".chat-sidebar { background: red; }", '[data-jishu-theme="session.theme-x"] .bubble { border-radius: 16px; }'].join("\n");
    const { container } = render(
      <ThemePreview size="full" spec={{ kind: "plugin", id: "session.theme-x", base: "dark", css }} />,
    );
    const root = container.querySelector("[data-jishu-theme-preview]") as HTMLElement;
    const sheet = root.querySelector("style")?.textContent ?? "";
    // 主题块原样在里面（背景图那行也在）；后面的规则一条都不在——不然打开外观页，没选中的主题的 body { display: none } 也会生效
    expect(sheet).toBe(block);
    expect(sheet).not.toContain("display: none");
    expect(sheet).not.toContain("chat-sidebar");
    expect(sheet).not.toContain("bubble");
  });

  it("向导里正在做的那个：预览里注入的就是那一段主题块（和保存下来的是同一段）", () => {
    const block = '[data-jishu-theme="jishu-theme-draft"] {\n  --color-primary: #4985e8;\n}';
    const { container } = render(<ThemePreview size="full" spec={{ kind: "draft", id: "jishu-theme-draft", base: "dark", css: block }} />);
    expect((container.querySelector("[data-jishu-theme-preview] style")?.textContent)).toBe(block);
  });

  it("外观页的卡片是同一个组件缩到一半（160×100）；预设条上的小样再小一档", () => {
    const { container } = render(<ThemePreview spec={{ kind: "builtin", theme: "dark" }} />);
    const frame = container.querySelector("[data-jishu-theme-preview-frame=card]") as HTMLElement;
    expect(frame.style.width).toBe("160px");
    expect(frame.style.height).toBe(`${PREVIEW_HEIGHT / 2}px`);
    const inner = frame.querySelector("[data-jishu-theme-preview]") as HTMLElement;
    expect(inner.style.transform).toBe("scale(0.5)");
    const thumb = render(<ThemePreview size="thumb" spec={{ kind: "builtin", theme: "dark" }} />);
    expect((thumb.container.querySelector("[data-jishu-theme-preview]") as HTMLElement).style.transform).toBe("scale(0.3125)");
  });

  it("里面不写死颜色：除了画布的尺寸和缩放，没有任何行内样式", () => {
    const { container } = render(<ThemePreview size="full" spec={{ kind: "builtin", theme: "light" }} />);
    // 外面那层框只有尺寸；子树根只有尺寸和缩放。除此以外任何元素都不该带行内样式（颜色全走令牌）
    const styled = [...container.querySelectorAll("[style]")].filter(
      (el) => !el.hasAttribute("data-jishu-theme-preview") && !el.hasAttribute("data-jishu-theme-preview-frame"),
    );
    expect(styled).toEqual([]);
    const root = container.querySelector("[data-jishu-theme-preview]") as HTMLElement;
    // 用的就是界面上那些类：行高、控件高度、圆角都读令牌
    expect(root.innerHTML).toContain("h-(--row-h)");
    expect(root.innerHTML).toContain("var(--message-user-bg)");
    expect(root.innerHTML).toContain("bg-primary");
    // 里面没有真的按钮（外观页的卡片本身是按钮）
    expect(root.querySelectorAll("button")).toHaveLength(0);
  });

  it("里面的字走翻译（中文界面下是中文）", () => {
    const { container } = render(<ThemePreview size="full" spec={{ kind: "builtin", theme: "dark" }} />);
    expect(container.textContent).toContain("新对话");
    expect(container.textContent).toContain("发送");
  });
});
