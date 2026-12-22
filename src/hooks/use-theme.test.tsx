/**
 * 主题三态（preference 与 resolved 分离）。
 *
 * 守的是状态模型本身：用户选的（preference，持久化）和实际生效的（resolved，可派生）是两件事。
 * - 回落只改 resolved：用户的选择原样留着，也不往盘上写任何东西；
 * - 切走以后才回来的旧回报不算数；
 * - 默认主题前后端是同一个值（D-6：之前后端 colorful、前端 dark）；
 * - setThemeTransient 和「激活成功后幂等回写」确实删了。
 * 后端那头的缺省值由本文件读 settings.rs 对账。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockInvoke = vi.fn();
const mockEmit = vi.fn();
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: (...args: unknown[]) => mockInvoke(...args) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
  emit: (...args: unknown[]) => mockEmit(...args),
}));
vi.mock("@/hooks/use-font-size", () => ({ useFontSizePreference: () => undefined }));
vi.mock("@/hooks/use-density", () => ({ useDensityPreference: () => undefined }));

import { DEFAULT_THEME, ThemeProvider, isBuiltinTheme, useTheme } from "./use-theme";

const STORAGE_KEY = "jishu-hub-theme";

function Probe({ onChange }: { onChange?: (value: unknown) => void }) {
  const value = useTheme();
  onChange?.(value);
  return <span data-probe-theme={String(value.theme)} />;
}

/** 渲染一个订阅者，返回「最新一次读到的上下文」。 */
function setup(preference: string | null) {
  localStorage.setItem(STORAGE_KEY, preference ?? "");
  const seen: { current: ReturnType<typeof useTheme> | null } = { current: null };
  const utils = render(
    <ThemeProvider>
      <Probe onChange={(value) => { seen.current = value as ReturnType<typeof useTheme>; }} />
    </ThemeProvider>,
  );
  return { ...utils, seen };
}

const backendDefault = () => {
  const rust = readFileSync(join(__dirname, "../../src-tauri/src/commands/settings.rs"), "utf8");
  const m = /pub\(crate\) fn load_theme\(\)[\s\S]*?unwrap_or_else\(\|\| "([a-z]+)"\.to_string\(\)\)/.exec(rust);
  return m?.[1] ?? null;
};

beforeEach(() => {
  vi.clearAllMocks();
  mockEmit.mockResolvedValue(undefined);
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-jishu-theme");
  // 后端：读主题 → 存着的那一个（没存过就是本地快照，再没有才缺省）；保存 → 成功
  let stored: string | null = null;
  mockInvoke.mockImplementation(async (cmd: string, args?: { theme?: string }) => {
    if (cmd === "load_theme") return stored ?? (localStorage.getItem(STORAGE_KEY) || backendDefault());
    if (cmd === "save_theme") {
      stored = args?.theme ?? null;
      return null;
    }
    return null;
  });
});

describe("主题三态：用户选的和实际生效的分开", () => {
  it("默认主题前后端是同一个值", () => {
    expect(backendDefault()).toBe(DEFAULT_THEME);
    expect(DEFAULT_THEME).toBe("colorful");
  });

  it("选的是内置档：立刻就是生效的，基座属性设上去", async () => {
    localStorage.setItem(STORAGE_KEY, "light");
    const { seen } = setup("light");
    await waitFor(() => expect(seen.current?.status).toEqual({ state: "ready" }));
    expect(seen.current?.preference).toBe("light");
    expect(seen.current?.theme).toBe("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  });

  it("没设置过：用默认那一档（和后端缺省一致）", async () => {
    const { seen } = setup(null);
    await waitFor(() => expect(seen.current?.preference).toBe(DEFAULT_THEME));
    expect(seen.current?.status).toEqual({ state: "ready" });
    expect(document.documentElement.getAttribute("data-theme")).toBe(DEFAULT_THEME);
    // 默认值不该被当成一次「保存」写回后端
    expect(mockInvoke.mock.calls.map((c) => c[0])).not.toContain("save_theme");
  });

  it("选的是主题插件：装载器还没回报时是 loading；回报回落只改「实际生效的」，用户的选择不动、不写盘", async () => {
    const { seen } = setup("session.theme-forest");
    const { reportResolution } = seen.current as ReturnType<typeof useTheme>;
    expect(seen.current?.status).toEqual({ state: "loading" });
    expect(seen.current?.theme).toBe("session.theme-forest");
    await act(async () => {
      reportResolution("session.theme-forest", { state: "fallback", reason: "disabled", to: "dark" });
    });
    expect(seen.current?.preference).toBe("session.theme-forest");
    expect(seen.current?.theme).toBe("dark");
    expect(seen.current?.status).toEqual({ state: "fallback", reason: "disabled", to: "dark" });
    // 回落到内置档：基座属性由这边设
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    // 回落不是持久化：既不写本地快照、也不写后端
    expect(localStorage.getItem(STORAGE_KEY)).toBe("session.theme-forest");
    expect(mockInvoke.mock.calls.map((c) => c[0])).not.toContain("save_theme");
  });

  it("回报就绪：生效的就是用户选的那个", async () => {
    const { seen } = setup("session.theme-forest");
    const { reportResolution } = seen.current as ReturnType<typeof useTheme>;
    await act(async () => {
      reportResolution("session.theme-forest", { state: "ready" });
    });
    expect(seen.current?.status).toEqual({ state: "ready" });
    expect(seen.current?.theme).toBe("session.theme-forest");
  });

  it("切走以后才回来的旧回报不算数", async () => {
    const { seen } = setup("session.theme-a");
    const { reportResolution, setTheme } = seen.current as ReturnType<typeof useTheme>;
    await act(async () => {
      setTheme("session.theme-b");
    });
    await act(async () => {
      // a 的装载结果这时候才回来
      reportResolution("session.theme-a", { state: "fallback", reason: "missing", to: "dark" });
    });
    expect(seen.current?.preference).toBe("session.theme-b");
    expect(seen.current?.status).toEqual({ state: "loading" });
    // b 自己的回报才算
    await act(async () => {
      reportResolution("session.theme-b", { state: "ready" });
    });
    expect(seen.current?.status).toEqual({ state: "ready" });
  });

  it("换了主题：上一个主题的回报状态不带过来", async () => {
    const { seen } = setup("session.theme-a");
    const { reportResolution, setTheme } = seen.current as ReturnType<typeof useTheme>;
    await act(async () => {
      reportResolution("session.theme-a", { state: "fallback", reason: "disabled", to: "dark" });
    });
    await act(async () => {
      setTheme("session.theme-b");
    });
    expect(seen.current?.status).toEqual({ state: "loading" });
    expect(seen.current?.theme).toBe("session.theme-b");
  });

  it("后端读回来的那一份比装载器的回报晚到：不能把已经回报的结果冲掉（否则永远停在装载中）", async () => {
    let resolveLoad!: (value: string) => void;
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "load_theme") return new Promise<string>((done) => { resolveLoad = done; });
      return null;
    });
    const { seen } = setup("session.theme-forest");
    await act(async () => {
      (seen.current as ReturnType<typeof useTheme>).reportResolution("session.theme-forest", { state: "ready" });
    });
    await act(async () => {
      resolveLoad("session.theme-forest");
    });
    expect(seen.current?.status).toEqual({ state: "ready" });
  });

  it("点了一下已经选中的内置卡：不算一次改动", async () => {
    const { seen } = setup("dark");
    await act(async () => {
      (seen.current as ReturnType<typeof useTheme>).setTheme("dark");
    });
    await waitFor(() => expect(seen.current?.status).toEqual({ state: "ready" }));
    expect(localStorage.getItem(STORAGE_KEY)).toBe("dark");
  });
});

describe("选主题：先按新的画，没存上退回去", () => {
  it("选了就落本地快照并存给后端", async () => {
    const { seen } = setup("dark");
    await act(async () => {
      (seen.current as ReturnType<typeof useTheme>).setTheme("light");
    });
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith("save_theme", { theme: "light" }));
    expect(localStorage.getItem(STORAGE_KEY)).toBe("light");
    expect(seen.current?.saveError).toBeNull();
  });

  it("v0.10.3 需求21：切主题广播 theme-changed（开着的悬浮窗跟变），载荷带新主题", async () => {
    mockEmit.mockResolvedValue(undefined);
    const { seen } = setup("dark");
    await act(async () => {
      (seen.current as ReturnType<typeof useTheme>).setTheme("light");
    });
    await waitFor(() => expect(mockEmit).toHaveBeenCalledWith("theme-changed", { theme: "light" }));
  });

  it("没存上：退回原来那一个，原因留给页面显示", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "save_theme") throw new Error("disk full");
      return "dark";
    });
    const { seen } = setup("dark");
    await act(async () => {
      (seen.current as ReturnType<typeof useTheme>).setTheme("light");
    });
    await waitFor(() => expect(seen.current?.saveError).toBeTruthy());
    expect(seen.current?.preference).toBe("dark");
    expect(localStorage.getItem(STORAGE_KEY)).toBe("dark");
  });
});

describe("启动：读后端那一份", () => {
  it("本地快照和后端不一致时以后端为准", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => (cmd === "load_theme" ? "dark" : null));
    const { seen } = setup("light");
    await waitFor(() => expect(seen.current?.preference).toBe("dark"));
    expect(localStorage.getItem(STORAGE_KEY)).toBe("dark");
  });

  it("后端还没返回时人已经自己选了：晚到的旧值不覆盖", async () => {
    let resolveLoad!: (value: string) => void;
    mockInvoke.mockImplementation(async (cmd: string, args?: { theme?: string }) => {
      if (cmd === "load_theme") return new Promise<string>((done) => { resolveLoad = done; });
      if (cmd === "save_theme") return args?.theme ?? null;
      return null;
    });
    const { seen } = setup("dark");
    await act(async () => {
      (seen.current as ReturnType<typeof useTheme>).setTheme("light");
    });
    await act(async () => {
      resolveLoad("dark");
    });
    expect(seen.current?.preference).toBe("light");
  });
});

describe("setThemeTransient 和幂等回写确实删了", () => {
  it("上下文里没有 setThemeTransient；装载器不再往盘上写主题", () => {
    const { seen } = setup("dark");
    expect("setThemeTransient" in (seen.current as object)).toBe(false);
    const loader = readFileSync(join(__dirname, "../features/theme/plugin-theme.tsx"), "utf8");
    // 注释里会提到它的名字，所以查的是「调用」
    expect(loader).not.toMatch(/setThemeTransient\(/);
    expect(loader).not.toMatch(/save_theme|setTheme\(/);
  });

  it("isBuiltinTheme 只认三档", () => {
    expect(isBuiltinTheme("light") && isBuiltinTheme("colorful") && isBuiltinTheme("dark")).toBe(true);
    expect(isBuiltinTheme("session.theme-midnight")).toBe(false);
  });
});
