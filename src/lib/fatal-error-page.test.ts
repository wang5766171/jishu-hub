/**
 * 全局兜底错误页（v0.10.0 收口批 D 项 UI 走查 P0）：没人接的异常 / 没人处理的 Promise 拒绝把界面换成的那一页。
 * 走查时它是一页写死的英文红字加堆栈：没说出了什么事、没有恢复入口、错误消息直接拼进 innerHTML。
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import i18n from "@/i18n";
import { describeReason, installFatalErrorHandlers } from "./fatal-error-page";

const CJK = /[\u4e00-\u9fff]/;

/** 每个用例装一套新的处理器；unhandledrejection 监听是挂在 window 上的，用例之间记下来拆掉。 */
let addedListeners: Array<[string, EventListenerOrEventListenerObject]> = [];
let spy: MockInstance<typeof window.addEventListener> | null = null;

function install() {
  const reload = vi.fn();
  let suppressed = false;
  installFatalErrorHandlers(window, {
    isSuppressed: () => suppressed,
    isBenign: (message) => typeof message === "string" && message.includes("ResizeObserver loop"),
    reload,
  });
  return { reload, suppress: (value: boolean) => { suppressed = value; } };
}

const throwUnhandled = (message: string, error?: Error, source = "http://tauri.localhost/assets/index.js") =>
  window.onerror?.(message, source, 3, 13, error);

const rejectUnhandled = (reason: unknown): PromiseRejectionEvent => {
  const event = new Event("unhandledrejection", { cancelable: true }) as PromiseRejectionEvent;
  Object.defineProperty(event, "reason", { value: reason });
  window.dispatchEvent(event);
  return event;
};

const page = () => document.querySelector<HTMLElement>("[data-frontend-error]");
/** 这一页里看得见的块：去掉样式表和那条拖动区域。 */
const blocks = () =>
  [...(page()?.children ?? [])].filter((el) => el.tagName !== "STYLE" && !el.hasAttribute("data-tauri-drag-region"));
const pageText = () =>
  blocks()
    .map((el) => el.textContent ?? "")
    .join("");

beforeEach(() => {
  document.body.innerHTML = '<div id="app">界面还在</div>';
  window.onerror = null;
  addedListeners = [];
  // 只记录、照样挂上：用例里的派发要打到真实监听
  const realAdd = window.addEventListener.bind(window);
  spy = vi.spyOn(window, "addEventListener").mockImplementation((type, listener, options) => {
    if (listener) addedListeners.push([type, listener]);
    realAdd(type, listener, options);
  });
});

afterEach(async () => {
  for (const [type, listener] of addedListeners) window.removeEventListener(type, listener);
  spy?.mockRestore();
  spy = null;
  window.onerror = null;
  document.body.replaceChildren();
  await i18n.changeLanguage("zh");
});

describe("全局兜底错误页", () => {
  it("没人接的异常：换成三段式错误页，带「重新加载」，技术信息默认收起", () => {
    const { reload } = install();
    const error = new Error("界面炸了");
    error.stack = "Error: 界面炸了\n    at Boom (index.js:3:13)";
    throwUnhandled("Uncaught Error: 界面炸了", error);

    expect(document.getElementById("app")).toBeNull();
    expect(page()?.getAttribute("data-frontend-error-kind")).toBe("error");
    expect(pageText()).toContain("界面出了点问题");
    expect(pageText()).toContain("界面碰到一个没预料到的错误");
    expect(pageText()).toContain("多半是这一版的缺陷");
    expect(pageText()).toContain("发到项目的 issue");
    // 三段式的顺序：出了什么事 → 为什么 → 怎么办（「重新加载」在「怎么办」里），技术信息垫底
    expect(blocks().map((el) => el.tagName)).toEqual(["H1", "P", "P", "BUTTON", "P", "DETAILS"]);
    expect(page()?.getAttribute("role")).toBe("alertdialog");
    expect(page()?.getAttribute("aria-labelledby")).toBe("fatal-error-title");
    expect(document.getElementById("fatal-error-title")).toBe(blocks()[0]);
    // 窗口标题栏随界面一起没了：留一条能拖的区域
    expect(page()?.querySelector("[data-tauri-drag-region]")).not.toBeNull();

    const details = page()?.querySelector("details");
    expect(details?.open).toBe(false);
    expect(details?.querySelector("pre")?.textContent).toContain("Uncaught Error: 界面炸了");
    expect(details?.querySelector("pre")?.textContent).toContain("http://tauri.localhost/assets/index.js:3:13");
    expect(details?.querySelector("pre")?.textContent).toContain("at Boom (index.js:3:13)");

    const button = page()?.querySelector<HTMLButtonElement>("[data-frontend-error-reload]");
    expect(button?.textContent).toBe("重新加载界面");
    // 焦点挪进这一页：键盘一按回车就是「重新加载」
    expect(document.activeElement).toBe(button);
    button?.click();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("矮窗口（悬浮窗）换紧凑一档：「重新加载」提到标题正下方，样式表里改的每个旋钮正文里都接着", () => {
    install();
    throwUnhandled("Uncaught Error: 炸了");
    const style = page()?.querySelector("style")?.textContent ?? "";
    expect(style).toContain("@media (max-height: 240px)");
    // 顺序：标题（-2）→「重新加载」（-1）→ 其余（默认 0）
    expect(style).toContain("--fatal-title-order: -2");
    expect(style).toContain("--fatal-action-order: -1");
    const knobs = [...style.matchAll(/(--fatal-[a-z-]+)\s*:/g)].map((m) => m[1]);
    const inline = [page()!, ...(page()?.querySelectorAll<HTMLElement>("*") ?? [])]
      .map((el) => el.getAttribute("style") ?? "")
      .join("\n");
    for (const knob of knobs) {
      expect(inline, knob).toContain(`var(${knob},`);
    }
  });

  it("错误消息当文字写：消息里带 HTML 也不会变成元素", () => {
    install();
    throwUnhandled("Uncaught Error: <img src=x onerror=alert(1)>");
    expect(page()?.querySelector("img")).toBeNull();
    expect(pageText()).toContain("<img src=x onerror=alert(1)>");
  });

  it("没人处理的 Promise 拒绝：走同一页，原因压成一句话；不标「已处理」，留给运行器的 pageerror 看", () => {
    install();
    const error = new Error("后来失败了");
    error.stack = "Error: 后来失败了\n    at load (chunk.js:1:1)";
    const event = rejectUnhandled(error);
    expect(event.defaultPrevented).toBe(false);
    expect(page()?.getAttribute("data-frontend-error-kind")).toBe("rejection");
    expect(page()?.querySelector("details pre")?.textContent).toContain("后来失败了");
    expect(page()?.querySelector("details pre")?.textContent).toContain("at load (chunk.js:1:1)");
  });

  it("ResizeObserver 回环是良性报告：异常不换页，拒绝被标记为已处理", () => {
    install();
    const benign = "ResizeObserver loop completed with undelivered notifications.";
    throwUnhandled(benign);
    expect(page()).toBeNull();
    expect(document.getElementById("app")?.textContent).toBe("界面还在");
    // 良性判定认的是字符串消息（和 fatal-error-handlers.ts 的 isBenignResizeObserverLoop 同口径）
    const event = rejectUnhandled(benign);
    expect(event.defaultPrevented).toBe(true);
    expect(page()).toBeNull();
  });

  it("子系统认领期间，全局处理器对异常让路", () => {
    const { suppress } = install();
    suppress(true);
    throwUnhandled("Uncaught Error: 插件脚本抛的");
    expect(page()).toBeNull();
    suppress(false);
    throwUnhandled("Uncaught Error: 认领结束后");
    expect(pageText()).toContain("认领结束后");
  });

  it("认领只管异常这一路：认领期间没人处理的拒绝照样换页（和此前一致）", () => {
    const { suppress } = install();
    suppress(true);
    rejectUnhandled(new Error("认领期间的拒绝"));
    expect(pageText()).toContain("认领期间的拒绝");
  });

  it("已经停在错误页上：后来的错误不重画，留着第一条", () => {
    install();
    throwUnhandled("Uncaught Error: 第一条");
    throwUnhandled("Uncaught Error: 第二条");
    rejectUnhandled(new Error("第三条"));
    expect(pageText()).toContain("第一条");
    expect(pageText()).not.toContain("第二条");
    expect(pageText()).not.toContain("第三条");
    expect(page()?.getAttribute("data-frontend-error-kind")).toBe("error");
  });

  it("英文界面整页英文：六条文案各钉一个片段，不露 key 原文", async () => {
    await i18n.changeLanguage("en");
    install();
    throwUnhandled("Uncaught Error: exploded");
    const text = pageText();
    expect(text).toContain("Something went wrong");
    expect(text).toContain("The interface hit an unexpected error");
    expect(text).toContain("Agents keep running in the background");
    expect(text).toContain("post them to the project's issues");
    expect(text).toContain("Reload interface");
    expect(text).toContain("Technical details (for troubleshooting)");
    expect(text).not.toContain("errorBoundary.");
    expect(CJK.test(text)).toBe(false);
  });
});

describe("处理器先于应用代码装好（二轮评审 P1-2）", () => {
  const read = (rel: string) => readFileSync(join(__dirname, "..", rel), "utf-8");

  it("main.tsx 第一个 import 就是它；./app 不再静态 import（P-6：悬浮窗分支不背主应用模块图）；正文里不再自己装", () => {
    const main = read("main.tsx");
    const imports = [...main.matchAll(/^import\s[^;]+;/gm)].map((m) => m[0]);
    expect(imports[0]).toContain('import "@/lib/fatal-error-handlers"');
    // 修复轮 C（P-6）：./app 改成非悬浮分支里的动态 import——静态依赖会让悬浮窗也先背主应用
    // 整图（含三个顶级页的启动预热）才渲染自己的视图；动态取的运行时顺序不变（处理器仍是
    // 静态第一个、先于 app 图求值）。
    expect(imports.some((line) => line.includes('from "./app"'))).toBe(false);
    expect(main.indexOf('if (isFloating)')).toBeGreaterThan(-1);
    expect(main.indexOf('import("./app")')).toBeGreaterThan(main.indexOf('if (isFloating)'));
    expect(main).not.toMatch(/installFatalErrorHandlers\(/);
  });

  it("副作用模块在顶层就把处理器装上（抑制窗口 + 良性判定都接了）", () => {
    const source = read("lib/fatal-error-handlers.ts");
    expect(source).toMatch(
      /^installFatalErrorHandlers\(window, \{ isSuppressed, isBenign: isBenignResizeObserverLoop \}\);$/m,
    );
  });
});

describe("describeReason", () => {
  it("Error 取消息、字符串原样、别的值压成 JSON，压不出来也不抛", () => {
    expect(describeReason(new Error("坏了"))).toBe("坏了");
    expect(describeReason(new RangeError(""))).toBe("RangeError");
    expect(describeReason("就是一句")).toBe("就是一句");
    expect(describeReason({ code: 42 })).toBe('{"code":42}');
    expect(describeReason(undefined)).toBe("undefined");
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(describeReason(circular)).toBe(String(circular));
    // 原型是 null 的对象又带环：JSON 压不了、String() 也抛——只报类型，不把原拒绝原因换成一句 TypeError
    const bare = Object.create(null);
    bare.self = bare;
    expect(describeReason(bare)).toBe("[object Object]");
  });
});
