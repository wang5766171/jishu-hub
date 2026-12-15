/**
 * 智能体切换器旁边的只读模型名：只管画调用方给的名字（正在回答 / 最近回答用的模型，取值在
 * useReplyModel）；没有名字时整个不渲染。真实像素与悬停表现由场景包在开发实例上走，这里锚定行为语义。
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ActiveModelLabel } from "./active-model-label";

// 两份文案跟着语言走：组件的可见文字与提示必须全部来自 t()，英文态界面不出现汉字。
const i18n = vi.hoisted(() => ({
  lang: "zh" as "zh" | "en",
  messages: {
    "sessions.currentModelHint": {
      zh: "在这里回答的模型；要换请在输入框里切换",
      en: "The model that answers here — switch it in the composer",
    },
  } as Record<string, { zh: string; en: string }>,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => i18n.messages[key]?.[i18n.lang] ?? key,
  }),
}));

// 断言式取件：没渲染出来直接判失败（“不渲染”的用例用 querySelector 另查）。
const labelNode = () => {
  const node = document.querySelector("[data-active-model-label]");
  if (!node) throw new Error("只读模型名没有渲染出来");
  return node as HTMLElement;
};

afterEach(() => {
  cleanup();
  i18n.lang = "zh";
});

describe("智能体切换器旁的只读模型名", () => {
  it("有模型时显示模型名：只是文字不是控件（span、不是按钮、不可聚焦），悬停给全名加一句说明", () => {
    render(<ActiveModelLabel label="智谱 AI · glm-5.3-flash" />);
    const node = labelNode();
    expect(node).toHaveTextContent("智谱 AI · glm-5.3-flash");
    expect(node.tagName).toBe("SPAN");
    expect(node.querySelector("button")).toBeNull();
    expect(node).not.toHaveAttribute("tabindex");
    expect(node.getAttribute("title")).toContain("智谱 AI · glm-5.3-flash");
    expect(node.getAttribute("title")).toContain("在这里回答的模型；要换请在输入框里切换");
  });

  it("没有模型（第三方智能体没有清单 / 还没读到）：整个不渲染，不占位不报错", () => {
    const { container } = render(<ActiveModelLabel label={null} />);
    expect(document.querySelector("[data-active-model-label]")).toBeNull();
    expect(container.textContent).toBe("");
  });

  it("名字换了就跟着换，名字没了就不画（取值在调用方，这里不留旧值）", () => {
    const view = render(<ActiveModelLabel label="glm-5.3" />);
    expect(labelNode()).toHaveTextContent("glm-5.3");
    view.rerender(<ActiveModelLabel label="glm-5.3-flash" />);
    expect(labelNode()).toHaveTextContent("glm-5.3-flash");
    view.rerender(<ActiveModelLabel label={null} />);
    expect(document.querySelector("[data-active-model-label]")).toBeNull();
  });

  it("英文态显示英文：提示是英文，可见文字与提示里都没有汉字", () => {
    i18n.lang = "en";
    render(<ActiveModelLabel label="Zhipu · glm-5.3-flash" />);
    const node = labelNode();
    expect(node.getAttribute("title")).toContain("The model that answers here — switch it in the composer");
    expect(node.textContent ?? "").not.toMatch(/[\u4e00-\u9fff]/);
    expect(node.getAttribute("title") ?? "").not.toMatch(/[\u4e00-\u9fff]/);
  });
});
