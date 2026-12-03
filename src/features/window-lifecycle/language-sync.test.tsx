/**
 * v0.10.0 需求7（收口批评审 P1）：界面语言同步给后端——托盘菜单的文字跟界面语言。
 * 对应用例 docs/v0.10.0/收口批/tests/06-测试清单.md（评审修复轮）。
 */
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const invokeCommand = vi.hoisted(() =>
  vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>().mockResolvedValue(undefined),
);
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));

import i18n from "@/i18n";
import { LanguageSync, backendLanguage } from "./language-sync";

const savedLanguages = () =>
  invokeCommand.mock.calls
    .filter(([cmd]) => cmd === "save_language")
    .map(([, args]) => (args as { lang: string } | undefined)?.lang);

describe("LanguageSync（界面语言同步给后端，托盘菜单据此取文字）", () => {
  afterEach(() => {
    cleanup();
    invokeCommand.mockClear();
  });

  it("挂载时同步一次当前语言；切换语言再同步一次", async () => {
    const before = i18n.language;
    render(<LanguageSync />);
    await waitFor(() => expect(savedLanguages()).toEqual([backendLanguage(before)]));
    await act(async () => {
      await i18n.changeLanguage("en");
    });
    await waitFor(() => expect(savedLanguages()).toContain("en"));
    await act(async () => {
      await i18n.changeLanguage("zh");
    });
    await waitFor(() => expect(savedLanguages()).toContain("zh"));
    // 测试环境里的语言切回去，别的用例不受影响
    await act(async () => {
      await i18n.changeLanguage(before);
    });
  });

  it("卸载后不再同步", async () => {
    const before = i18n.language;
    const { unmount } = render(<LanguageSync />);
    unmount();
    invokeCommand.mockClear();
    await act(async () => {
      await i18n.changeLanguage("en");
    });
    await act(async () => {
      await i18n.changeLanguage(before);
    });
    expect(savedLanguages()).toEqual([]);
  });

  it("语言标记归成后端认的两个值", () => {
    expect(backendLanguage("en")).toBe("en");
    expect(backendLanguage("en-US")).toBe("en");
    expect(backendLanguage("zh")).toBe("zh");
    expect(backendLanguage("zh-CN")).toBe("zh");
    expect(backendLanguage(undefined)).toBe("zh");
  });
});
