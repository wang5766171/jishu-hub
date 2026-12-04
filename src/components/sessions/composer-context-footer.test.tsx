/**
 * 输入框下面那一行（v0.10.0 需求10-会话输入框优化，用户：「输入框下方的项目和智能体选择这俩离着太远了」）。
 * jsdom 不排版：这里锚定「宽度上限加在哪一层」；真实像素在开发实例上量（需求10 tests/06 的 IN-D1 / IN-D2）。
 * 用例：需求10 tests/06-测试清单.md IN-G1 / IN-G2。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ComposerContextFooter, ComposerFooterItem } from "./composer-context-footer";

const classes = (element: Element) => (element.getAttribute("class") ?? "").split(/\s+/);

describe("输入框下面那一行（需求10）", () => {
  it("IN-G1 宽度上限加在「项目」这一组上（它是这一行的直接子元素，百分比按这一行算）；里面的文字只留「可收缩 + 省略号」，没有自己的宽度上限", () => {
    const { container } = render(
      <ComposerContextFooter>
        <ComposerFooterItem
          item="project"
          icon={<i data-icon="" />}
          label="D:\\一个很长很长很长的项目路径\\再长一点"
          labelTitle="项目路径"
          trigger={<button type="button">切换</button>}
        />
      </ComposerContextFooter>,
    );
    const row = container.querySelector("[data-composer-footer]") as HTMLElement;
    const group = row.querySelector(":scope > [data-composer-footer-item='project']") as HTMLElement;
    expect(group).not.toBeNull();
    expect(classes(group)).toEqual(expect.arrayContaining(["flex", "min-w-0", "max-w-[45%]", "items-center"]));
    const text = group.querySelector(":scope > span[title='项目路径']") as HTMLElement;
    expect(classes(text)).toEqual(expect.arrayContaining(["min-w-0", "truncate"]));
    // 上限不在文字上（以前在：组按完整路径撑开、文字再被压窄，多出来的地方空着，把后面的智能体选择推远）。
    expect(classes(text).some((name) => name.startsWith("max-w-"))).toBe(false);
  });

  it("IN-G2 常规新会话页那一行的「项目」用的是这个件（不是另写的一份）；这一行各项之间只隔自己的间距", () => {
    const source = readFileSync(resolve(process.cwd(), "src/pages/chat-page.tsx"), "utf8");
    expect(source).toMatch(/<ComposerFooterItem\s+item="project"/);
    expect(source).not.toContain("max-w-[45%]");
    const { container } = render(
      <ComposerContextFooter>
        <span>甲</span>
        <span>乙</span>
      </ComposerContextFooter>,
    );
    const row = container.querySelector("[data-composer-footer]") as HTMLElement;
    expect(classes(row)).toContain("gap-x-4");
    // 组与组之间没有额外的外边距把选择器推远。
    expect(classes(row).some((name) => name.startsWith("justify-"))).toBe(false);
  });
});
