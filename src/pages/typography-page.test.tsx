/**
 * 「排版」页（v0.10.1 需求1 D-6：字号迁出主题）。
 * 读回来之前画占位、不画成一个确定的档位；读出来是两组四选一；点了就存；没存上退回并把原因显示出来。
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockInvoke = vi.fn();
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: (...args: unknown[]) => mockInvoke(...args) }));

import { resetFontSizeStoreForTest } from "@/hooks/use-font-size";
import { TypographyPage } from "./typography-page";

const option = (role: string, level: string) => document.querySelector(`[data-font-size-option="${role}:${level}"]`) as HTMLInputElement | null;

describe("排版页", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFontSizeStoreForTest();
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "load_font_sizes") return [null, null];
      if (cmd === "save_font_sizes") return null;
      throw new Error(`不该调这个命令：${cmd}`);
    });
  });

  it("读回来之前是占位：一个单选钮都不画；读出来才是两组四选一，标准档选中", async () => {
    let resolve!: (value: [string | null, string | null]) => void;
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "load_font_sizes") return new Promise<[string | null, string | null]>((done) => { resolve = done; });
      return null;
    });
    render(<TypographyPage />);
    expect(document.querySelector("[data-typography-loading]")).not.toBeNull();
    expect(document.querySelectorAll("input[type=radio]")).toHaveLength(0);
    await act(async () => {
      resolve([null, null]);
    });
    await waitFor(() => expect(document.querySelectorAll("input[type=radio]")).toHaveLength(8));
    expect(document.querySelector("[data-typography-loading]")).toBeNull();
    expect(option("base", "standard")?.checked).toBe(true);
    expect(option("prose", "standard")?.checked).toBe(true);
  });

  it("点了就存：先按新的画，两个档位一起存给后端", async () => {
    render(<TypographyPage />);
    await waitFor(() => expect(option("base", "standard")).not.toBeNull());
    await act(async () => {
      option("base", "large")?.click();
    });
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith("save_font_sizes", { fontSizeBase: "large", fontSizeProse: "standard" }));
    expect(option("base", "large")?.checked).toBe(true);
    expect(document.querySelector("[data-typography-error]")).toBeNull();
  });

  it("没存上：退回原档，原因显示出来", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "save_font_sizes") throw new Error("disk full");
      return [null, null];
    });
    render(<TypographyPage />);
    await waitFor(() => expect(option("base", "standard")).not.toBeNull());
    await act(async () => {
      option("prose", "huge")?.click();
    });
    await waitFor(() => expect(document.querySelector("[data-typography-error]")).not.toBeNull());
    expect(option("prose", "huge")?.checked).toBe(false);
    expect(option("prose", "standard")?.checked).toBe(true);
    expect(document.querySelector("[data-typography-error]")?.textContent).toContain("disk full");
  });

  it("选项上带着像素值，标题是「排版」", async () => {
    render(<TypographyPage />);
    await waitFor(() => expect(option("base", "huge")).not.toBeNull());
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("排版");
    expect(option("base", "huge")?.parentElement?.textContent).toContain("20px");
  });
});
