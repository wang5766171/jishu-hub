/**
 * 消息区与工具卡（v0.10.1 需求1 B2-4，风格「紧凑工作台」）。
 *
 * 守五件事：用户气泡的几何只有一份、内置配色的气泡底是强调色的淡底、工具卡不铺投影且表头带状态点、
 * 间距分级、消息区不加入场动画（试过，一轮里会重播）。jsdom 里没有布局，真实像素由场景包 `v0101-ui` 的 UL-14 在开发实例上量。
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { overallStatus } from "@/components/observability/tool-call-card/status-dot";

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, "../..", rel), "utf8");
const linesWith = (rel: string, needle: string) =>
  read(rel)
    .split(/\r?\n/)
    .filter((line) => line.includes(needle));
const TOOL_CARDS = [
  "components/observability/tool-call-card/ToolCallCard.tsx",
  "components/observability/tool-call-card/ToolGroup.tsx",
  "features/session-kernel/shell/turn-group-view.tsx",
];

describe("用户气泡", () => {
  it("几何只有一份：18px 圆角、上下 10px / 左右 16px、限宽 70%", () => {
    const source = read("components/sessions/user-bubble.ts");
    expect(source).toContain('USER_BUBBLE_WRAP_CLASS = "max-w-[70%] min-w-0 flex flex-col items-end"');
    expect(source).toContain('USER_BUBBLE_CLASS = "rounded-xl px-4 py-2.5 bg-[var(--message-user-bg)] text-[var(--message-user-fg)]"');
  });

  it("消息列表、流式消息（两处）、新会话页渲染气泡都引用它，不再各写一套", () => {
    const users: Array<[string, number]> = [
      ["components/sessions/message-view.tsx", 1],
      ["components/sessions/streaming-message.tsx", 2],
      ["pages/chat-page.tsx", 1],
    ];
    for (const [file, times] of users) {
      const used = (needle: string) => linesWith(file, needle).filter((l) => !l.includes("import ")).length;
      expect(used("USER_BUBBLE_CLASS"), `${file}：USER_BUBBLE_CLASS`).toBeGreaterThanOrEqual(times);
      expect(used("USER_BUBBLE_WRAP_CLASS"), file).toBeGreaterThanOrEqual(times);
      // 旧的写法一个不剩
      expect(linesWith(file, "max-w-[88%]").length, `${file}：max-w-[88%]`).toBe(0);
      expect(linesWith(file, "bg-[var(--message-user-bg)]").filter((l) => !l.includes("USER_BUBBLE_CLASS")).length, `${file}：自己写气泡底色`).toBe(0);
    }
  });

  it("内置配色的气泡底是强调色的淡底、字是正文字色（浅色 6% / 彩色 12% / 暗色偏蓝深灰）", () => {
    const css = read("index.css");
    // 工作区的行尾 LF / CRLF 都有（autocrlf），换行处两种都认
    expect(css).toMatch(/--message-user-bg: var\(--static-accent-530-a06\);\r?\n\s*--message-user-fg: var\(--color-foreground\);/);
    expect(css).toMatch(/--message-user-bg: var\(--static-accent-brand-a12\);\r?\n\s*--message-user-fg: var\(--color-foreground\);/);
    expect(css).toMatch(/--message-user-bg: var\(--static-tint-bluish-850\);/);
    // 实色品牌蓝和灰色不再当气泡底（灰阶换过名字，这条不认具体档号：映射到任何一档中性色都算）
    expect(css).not.toMatch(/--message-user-bg: var\(--static-accent-brand\);/);
    expect(css).not.toMatch(/--message-user-bg: var\(--static-neutral-/);
  });
});

describe("工具卡", () => {
  it("容器是 hairline 描边、不铺投影、不加圈", () => {
    for (const file of TOOL_CARDS) {
      const containers = linesWith(file, "rounded-lg");
      expect(containers.length, file).toBeGreaterThanOrEqual(1);
      for (const line of containers) {
        expect(line, `${file}：${line.trim()}`).not.toMatch(/\bshadow-/);
        expect(line, `${file}：${line.trim()}`).not.toMatch(/\bring-/);
      }
      expect(linesWith(file, "rounded-[8px]").length, `${file}：rounded-[8px]`).toBe(0);
    }
  });

  it("表头：最小高度是行高令牌（32px）、不铺底色、状态点在最前面", () => {
    for (const file of TOOL_CARDS) {
      const headers = linesWith(file, "min-h-(--row-h)").filter((l) => l.includes("px-3 py-1"));
      expect(headers.length, file).toBeGreaterThanOrEqual(1);
      expect(linesWith(file, "bg-[var(--tool-card-header-bg)]").length, `${file}：表头还铺着底色`).toBe(0);
      expect(read(file)).toMatch(/<ToolStatusDot status=\{/);
    }
  });

  it("状态点合起来算：有失败就是失败，还在跑就是在跑", () => {
    expect(overallStatus([])).toBe("success");
    expect(overallStatus(["success", "success"])).toBe("success");
    expect(overallStatus(["success", "error"])).toBe("error");
    expect(overallStatus(["error", "running"])).toBe("error");
    expect(overallStatus(["success", "running"])).toBe("running");
    expect(overallStatus(["pending"])).toBe("running");
    expect(overallStatus(["aborted", "aborted"])).toBe("aborted");
    expect(overallStatus(["aborted", "success"])).toBe("success");
  });

  it("工具卡里不再写低于字号下限的裸相对字号（0.7Xem）——那两档走「跟着正文缩放、但不小于下限」的令牌（text-badge / text-tool-caption）", () => {
    for (const file of [
      ...TOOL_CARDS,
      "components/observability/tool-call-card/status-badge.tsx",
      "components/observability/tool-call-card/bodies/ShellExecBody.tsx",
    ]) {
      expect(read(file), file).not.toMatch(/text-\[0\.7\dem\]/);
    }
  });
});

describe("间距与入场", () => {
  it("轮与轮之间 12px；展开后的过程行之间 4px", () => {
    for (const file of ["components/sessions/message-view.tsx", "components/sessions/streaming-message.tsx", "pages/chat-page.tsx", "features/session-kernel/shell/turn-group-view.tsx"]) {
      expect(linesWith(file, "space-y-(--space-3)").length, `${file}：12px`).toBeGreaterThanOrEqual(1);
      expect(linesWith(file, "space-y-2 ").length + linesWith(file, '"space-y-2"').length, `${file}：还是 space-y-2`).toBe(0);
    }
    expect(linesWith("features/session-kernel/shell/turn-group-view.tsx", "space-y-1 border-t border-l1 p-2").length).toBe(1);
    expect(linesWith("components/observability/tool-call-card/ToolGroup.tsx", "space-y-1 border-t border-l1 p-2").length).toBe(1);
  });

  it("消息区不加入场动画：样式表里的 message-appear 没有组件在用", () => {
    // B2-4 试过把它挂在新回合（流式那一块）上，真实模型实测一轮里那一块会挂载两三次、要滑入两下，撤掉了。
    // 要加回来，先弄清挂载顺序并让场景包 conversation 的 C5 过。
    for (const file of ["components/sessions/streaming-message.tsx", "components/sessions/message-view.tsx", "pages/chat-page.tsx", "features/session-kernel/shell/turn-group-view.tsx"]) {
      expect(linesWith(file, "message-appear").filter((l) => !l.includes("//")).length, file).toBe(0);
    }
  });
});
