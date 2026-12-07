/**
 * 输入区工具条上的钮和胶囊（v0.10.1 需求1 B2-3，风格「紧凑工作台」）。
 *
 * 四个文件里的胶囊（输入区自己的 + 分支 / 权限 / 发送、分支浮层的触发件、模型菜单、思考档位）共用一份几何：
 * 28px 高、圆角与列表里的行一致；行宽不到 560px 时只剩图标并收成正方。哪一处退回自己写的一套，这里就红。
 * jsdom 里没有布局、也不认容器查询，真实像素由场景包 `v0101-ui` 的 UL-13 在开发实例上量。
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, "../..", rel), "utf8");
const linesWith = (rel: string, needle: string) =>
  read(rel)
    .split(/\r?\n/)
    .filter((line) => line.includes(needle));

describe("输入区工具条：一份几何，处处引用", () => {
  it("常量本身：28px 高；只剩图标时宽等于高、不要左右内边距", () => {
    const source = read("components/sessions/composer-chip.ts");
    expect(source).toContain('COMPOSER_CHIP_HEIGHT_CLASS = "h-(--control-h-sm)"');
    expect(source).toContain("COMPOSER_CHIP_ICON_ONLY_CLASS = \"@max-[559px]:w-(--control-h-sm) @max-[559px]:justify-center @max-[559px]:px-0\"");
  });

  it("输入区自己的钮、分支浮层触发件、模型菜单、思考档位都引用了这两个常量", () => {
    // [文件, 引用高度的行至少几行, 引用「只剩图标」的行至少几行]。
    // 输入区自己：「添加上下文」「停止 / 发送」本来就是正方图标钮，只用高度；「访问权限」胶囊两个都用。
    const users: Array<[string, number, number]> = [
      ["components/sessions/chat-input.tsx", 4, 1],
      ["features/git-branch/git-branch-badge.tsx", 1, 1],
      ["components/sessions/model-picker-menu.tsx", 1, 1],
      ["components/sessions/thinking-level-select.tsx", 1, 1],
    ];
    for (const [file, heightAtLeast, squareAtLeast] of users) {
      const height = linesWith(file, "COMPOSER_CHIP_HEIGHT_CLASS").filter((l) => !l.includes("import"));
      const square = linesWith(file, "COMPOSER_CHIP_ICON_ONLY_CLASS").filter((l) => !l.includes("import"));
      expect(height.length, `${file} 里的 COMPOSER_CHIP_HEIGHT_CLASS`).toBeGreaterThanOrEqual(heightAtLeast);
      expect(square.length, `${file} 里的 COMPOSER_CHIP_ICON_ONLY_CLASS`).toBeGreaterThanOrEqual(squareAtLeast);
      expect(read(file)).toMatch(/import \{[^}]*COMPOSER_CHIP_HEIGHT_CLASS[^}]*\} from "(?:\.\/|@\/components\/sessions\/)composer-chip"/);
    }
  });

  it("这些文件里不再各写各的高度与圆角（h-7 / h-8 / rounded-full 不出现在胶囊那一行上）", () => {
    for (const file of [
      "components/sessions/chat-input.tsx",
      "features/git-branch/git-branch-badge.tsx",
      "components/sessions/model-picker-menu.tsx",
      "components/sessions/thinking-level-select.tsx",
    ]) {
      const lines = read(file).split(/\r?\n/);
      lines.forEach((line, at) => {
        if (!line.includes("COMPOSER_CHIP_HEIGHT_CLASS") || line.includes("import")) return;
        expect(line, `${file}：${line.trim()}`).not.toMatch(/\b(h-7|h-8|size-8|rounded-full)\b/);
        // 常量和圆角可能分行写（cn(…) 里一行一个参数）：连同它上面三行一起看，这一处要有圆角
        expect(lines.slice(Math.max(0, at - 3), at + 1).join("\n"), `${file}：${line.trim()} 这一处`).toMatch(/\brounded-md\b/);
      });
    }
  });

  it("容器查询声明在行外面一层（声明容器的那一个查不了自己）：行自己的留白和间距才收得紧", () => {
    const lines = read("components/sessions/chat-input.tsx").split(/\r?\n/);
    const at = lines.findIndex((l) => l.trim() === '<div className="@container">');
    expect(at, "没找到只声明 @container 的那一层").toBeGreaterThan(-1);
    expect(lines[at + 1].trim()).toMatch(/^<div className="flex items-end justify-between gap-2 [^"]*@max-\[559px\]:gap-[\w.]+ [^"]*@max-\[559px\]:px-[\w.]+">$/);
    expect(lines[at + 1]).not.toContain("@container");
  });

  it("输入区下面那一行不换行", () => {
    const footer = linesWith("components/sessions/composer-context-footer.tsx", "flex-nowrap");
    expect(footer.length).toBeGreaterThanOrEqual(1);
    expect(read("components/sessions/composer-context-footer.tsx")).not.toMatch(/flex-wrap/);
  });
});
