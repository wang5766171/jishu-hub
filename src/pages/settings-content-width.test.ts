/**
 * 设置类页面内容区不限宽（v0.10.3 需求17 批次02 反馈，2026-12-23）。
 *
 * 批次01 曾按确认73 给各页根容器加 `max-w-(--settings-content-max-w)`（1080px 限宽）；
 * 用户看实机后反馈「空着一半太不协调」，裁决改全宽、去掉限宽（原话记在
 * develop/ 需求17 批次02 的 01-反馈原文）。jsdom 不做真实布局，「随窗口铺满」的
 * 落地是反向声明——这里做两件可判定的事：
 * 1. 样式表里不再有 `--settings-content-max-w` 变量（限宽变量删干净，加回来即红）；
 * 2. 范围清单里的每一页根容器都不再带 `max-w-(--settings-content-max-w)` 类
 *    （漏摘一页就是那一页在宽窗口下右边仍空一大块）。
 * 「全宽观感协调、1440 档不出横向滚动条」的视觉验收走集中测试的真机走查。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(path.join(import.meta.dirname, "..", "..", rel), "utf8");

/**
 * 范围清单（批次01 加过限宽的页面级根容器，git grep 全量对齐；验收标准 1 的页面都在里面）。
 * 配置模版页头（template-manager.tsx）在批次01 的清单里漏计、类实际也加了，本批补齐。
 */
const SCOPED_ROOTS: Array<[string, string]> = [
  ["外观", "src/pages/appearance-page.tsx"],
  ["排版", "src/pages/typography-page.tsx"],
  ["窗口", "src/pages/window-page.tsx"],
  ["快捷键清单", "src/pages/shortcuts-page.tsx"],
  ["快捷命令", "src/pages/commands-page.tsx"],
  ["插件中心", "src/pages/plugins-page.tsx"],
  ["项目", "src/pages/projects-page.tsx"],
  ["个性化指令", "src/pages/memory-instruction-page.tsx"],
  ["记忆与进化", "src/pages/memory-evolve-page.tsx"],
  ["插件推荐", "src/pages/recommend-page.tsx"],
  ["模型 / 行为与权限 / 模版 / 备份 / 高级（ConfigPageShell 一处盖五页）", "src/components/config/config-page-shell.tsx"],
  ["配置模版页头（批次01 清单漏计，本批按 git grep 补齐）", "src/components/config/template-manager.tsx"],
  ["高级设置的 raw 配置页", "src/agents/config-pages/raw.tsx"],
  ["记忆库面板（记忆与进化的内容块）", "src/features/memory/memory-manager.tsx"],
];

describe("设置类页面的内容区不限宽（批次02 反馈：改全宽）", () => {
  it("样式表里不再有 --settings-content-max-w 变量", () => {
    expect(read("src/index.css")).not.toMatch(/--settings-content-max-w/);
  });

  it("范围清单里的每一页根容器都不再带 max-w-(--settings-content-max-w)", () => {
    for (const [name, rel] of SCOPED_ROOTS) {
      expect(read(rel).includes("max-w-(--settings-content-max-w)"), `${name}（${rel}）仍带着限宽类`).toBe(false);
    }
  });
});
