/**
 * 进行中步骤的呼吸点（需求25）：三处（看板徽标、方案卡步骤格、任务卡步骤行）同一套动效。
 * 用例 R25-6：组件只管形状与动效（颜色由使用处按所在面给主题工具类）；样式表对「减少动效」有关闭规则。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { StepRunningPulse } from "./step-running-pulse";

describe("StepRunningPulse（R25-6）", () => {
  it("渲染一枚带呼吸动画的状态点：data-running-pulse + .animate-breathing，读屏不可见（aria-hidden）", () => {
    const { container } = render(<StepRunningPulse className="bg-primary" />);
    const dot = container.querySelector("[data-running-pulse]") as HTMLElement;
    expect(dot).not.toBeNull();
    expect(dot.className.split(/\s+/)).toEqual(expect.arrayContaining(["animate-breathing", "rounded-full", "bg-primary"]));
    expect(dot).toHaveAttribute("aria-hidden", "true");
  });

  it("样式表对「减少动效」有关闭规则：系统开了减弱动效时呼吸点静止（双保险里的显式一条）", () => {
    const css = readFileSync(path.resolve(__dirname, "../../../index.css"), "utf8");
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]{0,200}\.animate-breathing\s*\{\s*animation:\s*none;/);
    // 呼吸动画本身是既有的（复用，不新开 keyframes）。
    expect(css).toMatch(/@keyframes breathing\s*\{/);
    expect(css).toMatch(/\.animate-breathing\s*\{\s*animation:\s*breathing /);
  });
});
