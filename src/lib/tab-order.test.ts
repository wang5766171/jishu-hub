/**
 * Tab 会依次停在哪里（v0.10.1 需求1 E-4）：tabStops / tabPressesTo 的规则。
 * jsdom 没有布局，这里只判不靠布局也判得出来的那几条。
 */
import { describe, expect, it } from "vitest";
import { tabPressesTo, tabStops } from "./tab-order";

const html = (markup: string) => {
  const root = document.createElement("div");
  root.innerHTML = markup;
  document.body.appendChild(root);
  return root;
};

const ids = (root: ParentNode) => tabStops(root).map((el) => el.id || el.tagName.toLowerCase());

describe("tabStops：文档顺序上能按 Tab 停下的元素", () => {
  it("按钮、链接、输入框、下拉、文本域都停；顺序照文档", () => {
    const root = html(`
      <button id="b">甲</button>
      <a id="a" href="#">乙</a>
      <input id="i" />
      <select id="s"><option>1</option></select>
      <textarea id="t"></textarea>
    `);
    expect(ids(root)).toEqual(["b", "a", "i", "s", "t"]);
  });

  it("tabindex=-1 的不停（脚本可以聚焦，Tab 不在它上面停）；tabindex=0 的停", () => {
    const root = html(`
      <button id="skip">跳</button>
      <div id="region" tabindex="-1">区域</div>
      <button id="row-1" tabindex="-1">一</button>
      <button id="row-2" tabindex="0">二</button>
      <button id="row-3" tabindex="-1">三</button>
      <div id="custom" tabindex="0">自制控件</div>
    `);
    expect(ids(root)).toEqual(["skip", "row-2", "custom"]);
  });

  it("禁用的控件、隐藏输入、hidden 和 inert 整块都不停", () => {
    const root = html(`
      <button id="off" disabled>禁用</button>
      <input id="hidden-input" type="hidden" />
      <div id="hidden-block" hidden><button id="in-hidden">藏在 hidden 里</button></div>
      <div id="inert-block" inert><button id="in-inert">藏在 inert 里</button><a href="#" id="link-in-inert">链接</a></div>
      <input id="file" type="file" />
    `);
    expect(ids(root)).toEqual(["file"]);
  });

  it("没给 root 就是整份文档", () => {
    document.body.innerHTML = '<button id="only">只有一个</button>';
    expect(ids(document)).toEqual(["only"]);
  });
});

describe("tabPressesTo：从开头按几次 Tab 停到它", () => {
  it("它自己是一站：第几站就是几", () => {
    const root = html(`
      <button id="a">甲</button>
      <button id="b" tabindex="-1">乙</button>
      <button id="c">丙</button>
      <textarea id="d"></textarea>
    `);
    expect(tabPressesTo(root.querySelector("#a") as Element, root)).toBe(1);
    expect(tabPressesTo(root.querySelector("#d") as Element, root)).toBe(3);
  });

  it("它是一块区域（自己不是一站）：数它前面有几站，再 +1——下一站就是它里面第一个控件", () => {
    const root = html(`
      <button id="a">甲</button>
      <button id="b">乙</button>
      <div id="region" tabindex="-1"><span>文字</span><button id="in-1">里一</button><button id="in-2">里二</button></div>
      <button id="after">后面</button>
    `);
    expect(tabPressesTo(root.querySelector("#region") as Element, root)).toBe(3);
  });

  it("区域里一个能停的控件都没有：到不了，返回 -1", () => {
    const root = html('<button id="a">甲</button><div id="empty" tabindex="-1"><p>只有字</p></div>');
    expect(tabPressesTo(root.querySelector("#empty") as Element, root)).toBe(-1);
  });
});
