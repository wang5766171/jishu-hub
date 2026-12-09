/**
 * 氛围光（v0.10.1 需求1 A4-3；清单 B01-CU-38）。
 *
 * 两半：
 * - 行为（jsdom）：默认关、开着才画、没存上退回原样、系统开了「减少动效」不画、外观页那一行读回来之前是占位。
 * - 纪律（读源码和样式表）：氛围层里没有滤镜（模糊只写在渐变的色标里）、漂浮只动 transform、
 *   26 秒 / 34 秒来回、宿主自成叠放上下文、前后端的命令名对得上。
 * 后端那一头的默认值（没设置过 = 关）由 Rust 用例守着（src-tauri/src/hub_state_tests.rs）。
 */
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  getAmbientLight: vi.fn(),
  setAmbientLight: vi.fn(),
}));
vi.mock("./api", () => api);
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => (key.startsWith("common.") ? (fallback ?? key) : key),
  }),
}));

/** jsdom 没有 matchMedia：按参数里说的给结果（只认「减少动效」这一条）。 */
function stubReducedMotion(reduce: boolean) {
  const listeners = new Set<() => void>();
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: reduce && query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addEventListener: (_type: string, listener: () => void) => {
        listeners.add(listener);
      },
      removeEventListener: (_type: string, listener: () => void) => {
        listeners.delete(listener);
      },
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

type AmbientModule = typeof import("./ambient-light");
let ambient: AmbientModule;
let setting: typeof import("./ambient-light-setting");

beforeEach(async () => {
  // 每条用例一个全新的仓库（模块里的开关状态不跨用例）；开关那一行和它用的是同一个仓库
  vi.resetModules();
  api.getAmbientLight.mockReset();
  api.setAmbientLight.mockReset();
  stubReducedMotion(false);
  ambient = await import("./ambient-light");
  setting = await import("./ambient-light-setting");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("氛围光 · 行为", () => {
  it("没开过：读出来是关，页面上没有氛围层", async () => {
    api.getAmbientLight.mockResolvedValue(false);
    const { container } = render(<ambient.AmbientLightLayer />);
    await waitFor(() => expect(api.getAmbientLight).toHaveBeenCalledTimes(1));
    expect(container.querySelector("[data-ambient-light]")).toBeNull();
    expect(container.querySelectorAll("[data-ambient-blob]")).toHaveLength(0);
  });

  it("开着：层和两个光斑都画出来；关掉就没了", async () => {
    api.getAmbientLight.mockResolvedValue(true);
    api.setAmbientLight.mockResolvedValue(false);
    const { container } = render(<ambient.AmbientLightLayer />);
    await waitFor(() => expect(container.querySelectorAll("[data-ambient-blob]")).toHaveLength(2));
    await act(async () => {
      await ambient.changeAmbientLight(false);
    });
    expect(api.setAmbientLight).toHaveBeenCalledWith(false);
    expect(container.querySelector("[data-ambient-light]")).toBeNull();
  });

  it("没存上：退回原样（层还在），原因留在状态里", async () => {
    api.getAmbientLight.mockResolvedValue(true);
    api.setAmbientLight.mockRejectedValue(new Error("disk full"));
    const { result } = renderHook(() => ambient.useAmbientLight());
    await act(async () => {
      await ambient.loadAmbientLight();
    });
    expect(result.current.enabled).toBe(true);
    await act(async () => {
      await expect(ambient.changeAmbientLight(false)).rejects.toThrow("disk full");
    });
    expect(result.current.enabled).toBe(true);
    expect(result.current.error).toBeTruthy();
  });

  it("系统开了「减少动效」：开着也不画", async () => {
    stubReducedMotion(true);
    api.getAmbientLight.mockResolvedValue(true);
    const { container } = render(<ambient.AmbientLightLayer />);
    await waitFor(() => expect(api.getAmbientLight).toHaveBeenCalledTimes(1));
    expect(container.querySelector("[data-ambient-light]")).toBeNull();
  });

  it("内容区滚动时光斑停下来；最后一次滚动之后一会儿再接着漂（v0.10.1 A4-4：动着的动画 + 滚动会掉帧）", async () => {
    api.getAmbientLight.mockResolvedValue(true);
    const { container, unmount } = render(
      <div data-host="">
        <ambient.AmbientLightLayer />
        <div data-scroller />
      </div>,
    );
    await waitFor(() => expect(container.querySelector("[data-ambient-light]")).not.toBeNull());
    const layer = container.querySelector("[data-ambient-light]") as HTMLElement;
    const scroller = container.querySelector("[data-scroller]") as HTMLElement;
    expect(layer.hasAttribute("data-ambient-paused")).toBe(false);

    // 层画出来之后再接管 window.setTimeout（「停多久再接着漂」靠它）；时间由手写的队列说了算
    let seq = 0;
    let now = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    vi.spyOn(window, "setTimeout").mockImplementation(((fn: () => void, ms = 0) => {
      timers.set(++seq, { at: now + ms, fn });
      return seq;
    }) as unknown as typeof window.setTimeout);
    vi.spyOn(window, "clearTimeout").mockImplementation(((id?: number) => {
      if (id !== undefined) timers.delete(id);
    }) as unknown as typeof window.clearTimeout);
    const elapse = (ms: number) => {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at > now) continue;
        timers.delete(id);
        act(() => timer.fn());
      }
    };
    // 滚动事件不冒泡：从里面的滚动容器上派发，靠宿主的捕获监听接到
    const scroll = () => act(() => { scroller.dispatchEvent(new Event("scroll")); });

    scroll();
    expect(layer.hasAttribute("data-ambient-paused"), "一滚就停").toBe(true);
    elapse(150);
    expect(layer.hasAttribute("data-ambient-paused"), "停了 150 毫秒还没到点，继续停").toBe(true);
    scroll();
    elapse(150);
    expect(layer.hasAttribute("data-ambient-paused"), "又滚了一下，重新计时：这才过了 150 毫秒").toBe(true);
    elapse(150);
    expect(layer.hasAttribute("data-ambient-paused"), "最后一次滚动之后过了 300 毫秒，接着漂").toBe(false);

    // 滚动着的时候卸载：排着的定时器要清掉，监听要摘掉
    scroll();
    expect(timers.size, "滚动之后排着一个「接着漂」的定时").toBe(1);
    unmount();
    expect(timers.size, "卸载后不留定时器").toBe(0);
  });

  it("外观页那一行：读回来之前是占位，不画成一个确定的「关着」；读出来才是开关", async () => {
    let resolve!: (value: boolean) => void;
    api.getAmbientLight.mockReturnValue(
      new Promise<boolean>((done) => {
        resolve = done;
      }),
    );
    render(<setting.AmbientLightSetting />);
    expect(document.querySelector("[data-ambient-light-loading]")).not.toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    await act(async () => {
      resolve(true);
    });
    const control = await screen.findByRole("switch");
    expect(control).toHaveAttribute("aria-labelledby", "ambient-light-label");
    expect(control).toHaveAttribute("aria-checked", "true");
  });

  it("外观页那一行：拨一下就去存；没存上把原因显示出来、开关退回去", async () => {
    api.getAmbientLight.mockResolvedValue(false);
    api.setAmbientLight.mockRejectedValue(new Error("boom"));
    render(<setting.AmbientLightSetting />);
    const control = await screen.findByRole("switch");
    await act(async () => {
      control.click();
    });
    expect(api.setAmbientLight).toHaveBeenCalledWith(true);
    await waitFor(() => expect(document.querySelector("[data-ambient-light-error]")).not.toBeNull());
    expect(control).toHaveAttribute("aria-checked", "false");
  });

  // v0.10.1 评审 P2-5：读失败时开关画成确定的「关」、没有重试钮；快速连点两次乐观更新互相覆盖。
  it("外观页那一行：读失败不说成「关着」——说出原因并给「重试」；点了重试重新读，读到以后才是开关", async () => {
    api.getAmbientLight.mockRejectedValueOnce(new Error("读不到设置"));
    render(<setting.AmbientLightSetting />);
    const retry = await screen.findByRole("button", { name: "重试" });
    expect(document.querySelector("[data-ambient-light-error]")).toHaveTextContent("读不到设置");
    expect(screen.queryByRole("switch"), "读不到就是不知道，不画成一个确定的「关着」").toBeNull();

    api.getAmbientLight.mockResolvedValue(true);
    await act(async () => {
      fireEvent.click(retry);
    });
    const control = await screen.findByRole("switch");
    expect(control).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(document.querySelector("[data-ambient-light-error]")).toBeNull();
    expect(api.getAmbientLight).toHaveBeenCalledTimes(2);
  });

  it("外观页那一行：存的时候开关先禁用，连点只存一次；存完恢复可用", async () => {
    api.getAmbientLight.mockResolvedValue(false);
    let finishSave!: (value: boolean) => void;
    api.setAmbientLight.mockReturnValue(
      new Promise<boolean>((done) => {
        finishSave = done;
      }),
    );
    render(<setting.AmbientLightSetting />);
    const control = await screen.findByRole("switch");
    await act(async () => {
      control.click();
    });
    expect(api.setAmbientLight).toHaveBeenCalledTimes(1);
    expect(control, "存着的时候开关是禁用的").toBeDisabled();
    await act(async () => {
      control.click();
    });
    expect(api.setAmbientLight, "连点只存一次").toHaveBeenCalledTimes(1);
    await act(async () => {
      finishSave(true);
    });
    await waitFor(() => expect(control).toBeEnabled());
    expect(control).toHaveAttribute("aria-checked", "true");
  });

  it("存着的时候再来的改动不接：乐观值不被后一次盖掉，最后以存下来的值为准", async () => {
    api.getAmbientLight.mockResolvedValue(false);
    const { result } = renderHook(() => ambient.useAmbientLight());
    await act(async () => {
      await ambient.loadAmbientLight();
    });
    let finishFirst!: (value: boolean) => void;
    api.setAmbientLight.mockReturnValueOnce(
      new Promise<boolean>((done) => {
        finishFirst = done;
      }),
    );
    let first!: Promise<void>;
    act(() => {
      first = ambient.changeAmbientLight(true);
    });
    // 第一次还没存完，又来一次反着的
    await act(async () => {
      await ambient.changeAmbientLight(false);
    });
    expect(result.current.enabled, "后一次不该把前一次的乐观值盖掉").toBe(true);
    expect(api.setAmbientLight).toHaveBeenCalledTimes(1);
    await act(async () => {
      finishFirst(true);
      await first;
    });
    expect(result.current.enabled).toBe(true);
    expect(result.current.saving).toBe(false);
  });
});

describe("氛围光 · 纪律（读源码和样式表）", () => {
  const css = readFileSync(join(__dirname, "../../index.css"), "utf8");
  /** 一条条规则：选择器 + 花括号里的内容（先去掉注释，@media / @keyframes 里层的小块各成一条）。 */
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selector: match[1].trim().replace(/\s+/g, " "),
    body: match[2],
  }));
  const bodyOf = (selector: string) => rules.find((rule) => rule.selector === selector)?.body ?? "";

  it("氛围层里没有滤镜：模糊只写在渐变的色标里", () => {
    const ambientRules = rules.filter((rule) => /data-ambient/.test(rule.selector));
    expect(ambientRules.length).toBeGreaterThanOrEqual(4);
    for (const rule of ambientRules) expect(/\bfilter\s*:/.test(rule.body), rule.selector).toBe(false);
    for (const name of ["--ambient-blob-a", "--ambient-blob-b"]) {
      const value = css.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1];
      expect(value, name).toContain("radial-gradient(");
      expect(value, name).toContain("transparent 70%");
    }
  });

  it("漂浮只动 transform，26 秒 / 34 秒来回；will-change 只挂在光斑上", () => {
    const frames = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/@keyframes ambient-drift-(a|b)\s*\{([\s\S]*?)\n\}/g)];
    expect(frames.map((frame) => frame[1])).toEqual(["a", "b"]);
    for (const frame of frames) {
      expect([...frame[2].matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]), `ambient-drift-${frame[1]}`).toEqual(["transform", "transform"]);
    }
    expect(css).toMatch(/animation: ambient-drift-a 26s var\(--ease\) infinite alternate;/);
    expect(css).toMatch(/animation: ambient-drift-b 34s var\(--ease\) infinite alternate;/);
    const carriers = rules.filter((rule) => /will-change\s*:/.test(rule.body)).map((rule) => rule.selector);
    expect(carriers).toEqual(['[data-ambient-blob]']);
  });

  it("滚动时光斑停下来：样式表里有这条规则（动着的动画 + 滚动会掉帧，真机上量出来的）", () => {
    // 样式表去注释之后的样子：选择器三层嵌套写在一个块里
    expect(css.replace(/\/\*[\s\S]*?\*\//g, "")).toMatch(/\[data-ambient-light\]\[data-ambient-paused\] \[data-ambient-blob\]\s*\{\s*animation-play-state:\s*paused;\s*\}/);
  });

  it("排在宿主底色上面、所有内容后面：层是 z-index -1，宿主自成叠放上下文；上下两头渐隐", () => {
    const layer = bodyOf("[data-ambient-light]");
    expect(layer).toMatch(/z-index:\s*-1;/);
    expect(layer).toMatch(/pointer-events:\s*none;/);
    // 页头和输入区的外层是不透明的底：光斑画到它们边上会被切出一条直边，所以这一层上下两头渐隐
    //（认标准写法那一行，不认带 -webkit- 前缀的那一行）
    expect(layer).toMatch(/(?:^|[\r\n])\s*mask-image:\s*linear-gradient\(to bottom, transparent \d+px, #000 \d+px, #000 calc\(100% - \d+px\), transparent calc\(100% - \d+px\)\);/);
    const page = readFileSync(join(__dirname, "../../pages/chat-page.tsx"), "utf8").split(/\r?\n/);
    const host = page.findIndex((line) => line.includes("relative isolate flex-1 min-h-0"));
    expect(host, "chat-page 的内容区要自成叠放上下文（isolate）").toBeGreaterThanOrEqual(0);
    expect(page[host + 1]).toContain("<AmbientLightLayer />");
  });

  it("系统开了「减少动效」：样式表里也有一层保险", () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\[data-ambient-light\]\s*\{\s*display:\s*none;/);
  });

  it("前后端对得上：命令名在前端调用、后端命令、登记表里是同一个", () => {
    const apiText = readFileSync(join(__dirname, "api.ts"), "utf8");
    const rust = readFileSync(join(__dirname, "../../../src-tauri/src/commands/settings.rs"), "utf8");
    const registry = readFileSync(join(__dirname, "../../../src-tauri/src/lib.rs"), "utf8");
    const registered = registry.split(/\r?\n/).map((line) => line.trim());
    for (const name of ["get_ambient_light", "set_ambient_light"]) {
      expect(apiText, name).toContain(`"${name}"`);
      expect(rust, name).toContain(`fn ${name}(`);
      // 登记表里要有一行正好是它（注释掉的、拼错的不算）
      expect(registered, name).toContain(`commands::settings::${name},`);
    }
  });
});
