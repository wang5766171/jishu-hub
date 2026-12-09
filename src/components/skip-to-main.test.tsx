/**
 * 「跳到主内容」（v0.10.1 需求1 E-4）：页面上的第一站，回车落到主操作上。
 * 落到哪、平时看不见、键盘走到才显出来、挂在标题栏前面（页面所有能停的地方之前）。
 */
import fs from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import { SkipToMainLink, focusMainAction } from "./skip-to-main";
import { tabStops } from "@/lib/tab-order";

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("落到哪", () => {
  it("有输入框的页面：焦点落在输入框上，中间的按钮一个都不经过", () => {
    render(
      <>
        <SkipToMainLink />
        <nav>{Array.from({ length: 20 }, (_, index) => <button key={index}>路过</button>)}</nav>
        <div data-composer-panel="">
          <textarea id="composer" />
        </div>
      </>,
    );
    const stops = tabStops(document);
    // 它是页面上的第一站；不靠它要按 22 次才到输入框
    expect(stops[0]).toBe(screen.getByRole("button", { name: "跳到主内容" }));
    expect(stops.indexOf(document.getElementById("composer") as HTMLElement)).toBe(21);
    fireEvent.click(stops[0]);
    expect(document.activeElement).toBe(document.getElementById("composer"));
  });

  it("页面点名了自己的主操作（data-main-action）时落在它上面", () => {
    document.body.innerHTML = '<div data-composer-panel=""><textarea id="composer"></textarea></div><input id="named" data-main-action="" />';
    render(<SkipToMainLink />);
    expect(focusMainAction()).toBe(true);
    expect(document.activeElement).toBe(document.getElementById("named"));
  });

  it("输入框被禁用时不落到它上面，落到主内容那一块", () => {
    document.body.innerHTML = '<div data-composer-panel=""><textarea id="off" disabled></textarea></div><section id="region" data-main-region=""></section>';
    render(<SkipToMainLink />);
    fireEvent.click(screen.getByRole("button", { name: "跳到主内容" }));
    expect(document.activeElement).toBe(document.getElementById("region"));
    // 区域自己不是 Tab 的一站：补上 tabindex=-1，下一站从它里面的第一个控件继续
    expect(document.getElementById("region")?.getAttribute("tabindex")).toBe("-1");
  });

  it("没有输入框：落到 data-main-region，其次页面自己的 main；藏起来的那一块不落", () => {
    document.body.innerHTML = `
      <main id="old" hidden><button>藏起来的</button></main>
      <div data-command-center-main=""><main id="cc"></main></div>
    `;
    render(<SkipToMainLink />);
    fireEvent.click(screen.getByRole("button", { name: "跳到主内容" }));
    expect(document.activeElement).toBe(document.getElementById("cc"));
    cleanup();
    document.body.innerHTML = '<div inert><main id="in-inert"></main></div><main id="real"></main>';
    render(<SkipToMainLink />);
    fireEvent.click(screen.getByRole("button", { name: "跳到主内容" }));
    expect(document.activeElement).toBe(document.getElementById("real"));
  });

  it("页面上没有可落的地方：不报错，焦点不动", () => {
    document.body.innerHTML = "<p>只有字</p>";
    render(<button id="elsewhere">别处</button>);
    const elsewhere = document.getElementById("elsewhere") as HTMLButtonElement;
    elsewhere.focus();
    expect(focusMainAction()).toBe(false);
    expect(document.activeElement).toBe(elsewhere);
  });
});

describe("平时看不见，键盘走到才显出来、带焦点框", () => {
  it("类名：平时透明、不给指针事件；focus-visible 才显出来并画焦点环（不写普通 focus:，鼠标点过的按钮不留框）", () => {
    render(<SkipToMainLink />);
    const link = screen.getByRole("button", { name: "跳到主内容" });
    const classes = link.className.split(/\s+/);
    for (const name of ["opacity-0", "pointer-events-none", "focus-visible:opacity-100", "focus-visible:pointer-events-auto", "focus-visible:ring-[3px]", "focus-visible:ring-ring/50"]) {
      expect(classes, name).toContain(name);
    }
    expect(classes.filter((name) => /(^|[\s])focus:(?!outline)/.test(name))).toEqual([]);
  });

  it("中英文都走词表", async () => {
    render(<SkipToMainLink />);
    expect(screen.getByRole("button", { name: "跳到主内容" })).toBeTruthy();
    cleanup();
    await act(async () => {
      await i18n.changeLanguage("en");
    });
    try {
      render(<SkipToMainLink />);
      expect(screen.getByRole("button", { name: "Skip to main content" })).toBeTruthy();
    } finally {
      await act(async () => {
        await i18n.changeLanguage("zh");
      });
    }
  });
});

describe("挂在应用外壳上", () => {
  it("排在标题栏前面（页面所有能停的地方之前），引导页那一支不挂", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../app.tsx"), "utf8");
    expect(source).toMatch(/<SkipToMainLink \/>\s*\n\s*<TitleBar\s+currentPage=\{currentPage\}/);
    // 整份外壳里只挂了这一处
    expect(source.split("<SkipToMainLink").length - 1).toBe(1);
  });
});
