/**
 * 设置类页面内容区限最大宽度（v0.10.3 需求17，确认73）。
 *
 * jsdom 不做真实布局，量不了渲染像素；限宽的落地是一处声明式的东西——
 * 变量 `--settings-content-max-w`（1080px，按三档宽度推算定数，见 src/index.css 注释）
 * 加在范围内每页的根容器上（`max-w-(--settings-content-max-w)`）。这里做两件可判定的事：
 * 1. 变量在样式表里、值是 1080px；
 * 2. 范围清单里的每一页根容器都带着这个类（漏一页就是那一页在宽窗口下行又被拉到窗口边）。
 * 「窗口 2000px 宽操作挨着标题、1440 档不出横向滚动条」的视觉验收走集中测试的真机走查。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(path.join(import.meta.dirname, "..", "..", rel), "utf8");

/** 范围清单（v0.10.3 需求17 批次01 逐处核过的页面级根容器；验收标准 3 的页面都在里面）。 */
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
  ["高级设置的 raw 配置页", "src/agents/config-pages/raw.tsx"],
  ["记忆库面板（记忆与进化的内容块）", "src/features/memory/memory-manager.tsx"],
];

describe("设置类页面的内容区限最大宽度", () => {
  it("变量在样式表里，值是 1080px（确认73 的口径）", () => {
    const css = read("src/index.css");
    expect(css).toMatch(/--settings-content-max-w:\s*1080px/);
  });

  it("范围清单里的每一页根容器都带着 max-w-(--settings-content-max-w)", () => {
    for (const [name, rel] of SCOPED_ROOTS) {
      expect(read(rel).includes("max-w-(--settings-content-max-w)"), `${name}（${rel}）没限宽`).toBe(true);
    }
  });
});
