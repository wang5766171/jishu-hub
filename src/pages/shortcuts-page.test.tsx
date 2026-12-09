/**
 * 快捷键清单页（v0.10.1 需求1 E-4）：只列不改。
 * 三件事：页面上列着这些；每一条的文字中英文都有；清单没有说谎——上面写着的按键行为在源码里还在
 * （哪处行为改了、清单没跟着改，这里会红）。
 */
import fs from "node:fs";
import path from "node:path";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import zh from "@/i18n/zh.json";
import en from "@/i18n/en.json";
import { ShortcutsPage } from "./shortcuts-page";

type Dict = Record<string, Record<string, string>>;
const ZH = zh as unknown as Dict;
const EN = en as unknown as Dict;
const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), "utf8");

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

beforeEach(() => {
  cleanup();
});

afterEach(async () => {
  // 先卸载再换语言：不然挂着的事还在，换语言会让它们重画
  cleanup();
  await i18n.changeLanguage("zh");
});

describe("页面上列着这些", () => {
  it("四组：会话列表 / 输入框 / 建议列表 / 全局；一共 14 条", () => {
    render(<ShortcutsPage />);
    const groups = screen.getAllByRole("list").map((list) => list.getAttribute("aria-label"));
    expect(groups).toEqual(["会话列表", "输入框", "输入框上方的建议列表打开时", "全局"]);
    expect(document.querySelectorAll("[data-shortcut-entry]")).toHaveLength(14);
    expect(screen.getByRole("heading", { level: 2, name: "快捷键" })).toBeTruthy();
  });

  it("会话列表那一组列全了：上下移动、Home / End 到两头、回车打开（v0.10.1 评审 ㉑：漏了 Home / End）", () => {
    render(<ShortcutsPage />);
    const group = screen.getByRole("list", { name: "会话列表" });
    const entries = [...group.querySelectorAll("[data-shortcut-entry]")].map((row) => ({
      keys: [...row.querySelectorAll("kbd")].map((cap) => cap.textContent),
      text: row.lastElementChild?.textContent ?? "",
    }));
    expect(entries).toEqual([
      { keys: ["↑", "↓"], text: "在会话列表里上下移动" },
      { keys: ["Home", "End"], text: "跳到列表的第一条 / 最后一条" },
      { keys: ["Enter"], text: "打开停着的那条会话" },
    ]);
  });

  it("发送、换行、命令面板、保存、跳到主内容都在，键帽写法是「+」和「/」", () => {
    render(<ShortcutsPage />);
    const capsOf = (description: string) =>
      within(screen.getByText(description).closest("li") as HTMLElement)
        .getAllByText(/^[A-Za-z↑↓]+$/)
        .map((node) => node.textContent);
    expect(capsOf("发送消息")).toEqual(["Enter"]);
    expect(capsOf("换行")).toEqual(["Shift", "Enter"]);
    expect(capsOf("打开命令面板，按名字找插件")).toEqual(["Ctrl", "K"]);
    expect(capsOf("在会话列表里上下移动")).toEqual(["↑", "↓"]);
    expect(screen.getByText("保存正在编辑的内容（记忆、指令这几页的编辑区）")).toBeTruthy();
    expect(screen.getByText(/跳到主内容/)).toBeTruthy();
    // 两个键之间的符号
    const row = screen.getByText("换行").closest("li") as HTMLElement;
    expect(row.textContent).toContain("Shift+Enter");
    expect(screen.getByText("在会话列表里上下移动").closest("li")?.textContent).toContain("↑/↓");
  });

  it("只列不改：这一页没有任何能改东西的控件", () => {
    render(<ShortcutsPage />);
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(screen.queryAllByRole("checkbox")).toEqual([]);
    expect(screen.queryAllByRole("combobox")).toEqual([]);
    expect(document.querySelectorAll("input, select, textarea")).toHaveLength(0);
  });

  it("英文界面全英文", async () => {
    await i18n.changeLanguage("en");
    render(<ShortcutsPage />);
    expect(screen.getByRole("heading", { level: 2, name: "Shortcuts" })).toBeTruthy();
    expect(screen.getByText("Send the message")).toBeTruthy();
    expect(screen.getByText("Insert a line break")).toBeTruthy();
    for (const node of screen.getAllByText(/./)) {
      expect(node.textContent).not.toMatch(/[\u3400-\u9fff]/);
    }
  });
});

describe("词表", () => {
  it("shortcuts 命名空间 zh / en 键一致、没有空值；页面上每一条都不是没翻译的键", () => {
    const zk = Object.keys(ZH.shortcuts).sort();
    expect(Object.keys(EN.shortcuts).sort()).toEqual(zk);
    for (const key of zk) {
      expect(ZH.shortcuts[key], key).toBeTruthy();
      expect(EN.shortcuts[key], key).toBeTruthy();
      expect(EN.shortcuts[key], key).not.toMatch(/[\u3400-\u9fff]/);
    }
    render(<ShortcutsPage />);
    for (const text of screen.getAllByText(/./)) {
      expect(text.textContent).not.toMatch(/^(shortcuts|manage)\./);
    }
    for (const key of ["menuShortcuts", "pageDescShortcuts"]) {
      expect(ZH.manage[key], key).toBeTruthy();
      expect(EN.manage[key], key).toBeTruthy();
    }
  });

  it("页面的文字都在词表里（没有写死的）", () => {
    const source = read("shortcuts-page.tsx");
    // 组件源码里除了注释，不该有当文字用的汉字
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/[\u3400-\u9fff]/);
  });
});

describe("清单没有说谎：上面写着的按键行为，源码里还在", () => {
  it("输入框：Enter 发送、Shift+Enter 换行；↑ / ↓ 翻历史；建议列表里 ↑ / ↓ 选、Tab 或 Enter 填入、Esc 收起", () => {
    const input = read("../components/sessions/chat-input.tsx");
    expect(input).toMatch(/e\.key === "Enter" && !e\.shiftKey\)\s*\{\s*e\.preventDefault\(\);\s*handleSend\(\)/);
    expect(input).toContain("输入历史导航");
    expect(input).toMatch(/e\.key === "Tab" \|\| \(e\.key === "Enter" && !e\.shiftKey\)/);
    expect(input).toContain("closeSuggestions()");
  });

  it("全局：Ctrl+K 命令面板；Ctrl+S 保存；Esc 关浮层；页面第一站是「跳到主内容」", () => {
    const palette = read("../components/command-palette.tsx");
    expect(palette).toMatch(/\(e\.ctrlKey \|\| e\.metaKey\) && e\.key\.toLowerCase\(\) === "k"/);
    const save = read("../features/memory/use-ctrl-save.ts");
    expect(save).toContain('e.key.toLowerCase() === "s"');
    const dismiss = read("../hooks/use-dismiss.ts");
    expect(dismiss).toContain('e.key !== "Escape"');
    const app = read("../app.tsx");
    expect(app).toContain("<SkipToMainLink />");
    expect(read("../components/skip-to-main.tsx")).toContain("[data-composer-panel] textarea:not([disabled])");
  });

  it("会话列表：↑ / ↓ 在会话之间走，Home / End 到两头，回车打开（行是按钮）", () => {
    const sections = read("../components/sidebar/session-list-sections.tsx");
    expect(sections).toContain('event.key === "ArrowDown"');
    expect(sections).toContain('event.key === "ArrowUp"');
    // 清单上新列的 Home / End：处理按键的那一段里确实按这两个键分支，不是别处碰巧有这两个词
    expect(sections).toContain('if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;');
    expect(sections).toContain('else if (event.key === "Home") next = 0;');
    expect(sections).toContain('else next = visibleIds.length - 1;');
  });
});
