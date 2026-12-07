/**
 * 记忆列表（v0.10.1 需求1 B3-1）：搜索框的悬浮提示就是完整的占位文字。
 * 走查 UI-P2-2：列表一栏只有 19rem 宽，占位文字放不下被截成「搜索文件名、调…」，鼠标放上去也没有全称。
 */
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { MemoryList } from "./memory-list";
import { makeEntry } from "./__fixtures__/memory-backend";

vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: vi.fn() }));

const base = () => ({
  rows: [],
  selectedKey: null,
  dirtyFiles: new Set<string>(),
  creating: false,
  newDraftDirty: false,
  query: "",
  onQueryChange: vi.fn(),
  statusFilter: "all" as const,
  onStatusFilterChange: vi.fn(),
  tagFilter: "",
  onTagFilterChange: vi.fn(),
  tags: [],
  searching: false,
  loading: false,
  empty: true,
  onSelect: vi.fn(),
  onCleanup: vi.fn(),
  onCreate: vi.fn(),
});

describe("记忆列表的搜索框", () => {
  it("悬浮提示就是完整的占位文字（占位被截断时鼠标一放看得到全称）", () => {
    render(<MemoryList {...base()} />);
    const input = screen.getByRole("searchbox", { name: "搜索" });
    expect(input).toHaveAttribute("placeholder", "搜索文件名、摘要、标签或正文");
    // 应当红在哪（改动之前）：没有 title。
    expect(input).toHaveAttribute("title", "搜索文件名、摘要、标签或正文");
    expect(input.getAttribute("title")).toBe(input.getAttribute("placeholder"));
  });

  it("英文界面下悬浮提示跟着换成英文全称", async () => {
    await i18n.changeLanguage("en");
    try {
      render(<MemoryList {...base()} />);
      const input = screen.getByRole("searchbox", { name: "Search" });
      expect(input).toHaveAttribute("placeholder", "Search file name, summary, tags or content");
      expect(input.getAttribute("title")).toBe(input.getAttribute("placeholder"));
    } finally {
      await i18n.changeLanguage("zh");
    }
  });

  it("文件名和摘要被截断的行，悬浮提示给完整的文件名和摘要", () => {
    const file = "部署流程与回滚步骤（含灰度发布和数据库迁移的检查清单）.md";
    const snippet = "服务端发布前要跑完的三项检查：配置、迁移、回滚脚本；灰度先发一台并观察 15 分钟";
    render(<MemoryList {...base()} empty={false} rows={[{ entry: makeEntry(file, { summary: "服务端发布前要跑完的三项检查" }), snippet }]} />);
    // 两个筛选下拉里也有 option：只在列表框里找
    const row = within(screen.getByRole("listbox")).getByRole("option");
    expect(row).toHaveTextContent(file);
    // 应当红在哪（改动之前）：行上没有 title。
    expect(row).toHaveAttribute("title", `${file}\n${snippet}`);
  });

  it("失效的行悬浮提示照旧是那句说明（它唯一的操作是清理）", () => {
    render(<MemoryList {...base()} empty={false} rows={[{ entry: makeEntry("旧记忆.md", { missing_file: true }) }]} />);
    expect(within(screen.getByRole("listbox")).getByRole("option", { name: /旧记忆/ })).toHaveAttribute("title", "文件已不在磁盘上，可清理");
  });
});
