/**
 * 区块标题行 / 设置行两个共用件（v0.10.3 需求17）。
 *
 * 需求17 的两条规矩在这里可判定的部分（jsdom 量不了真实像素，量类名；真机视觉留给集中测试）：
 * - 区块标题行：操作紧跟标题——容器**不再两端对齐**（没有 justify-between），标题块和操作块
 *   相邻、同一个 gap；没有操作时行尾什么都不放；
 * - 设置行：整行一条看得见的边界（圆角 + 细边行卡片），「说明在左控件在右」是结构本身
 *   （data-setting-row 标记，守卫不查这一种）。
 * 守卫（scripts/guard/checks/section-row-alignment.mjs）拦「再手写标题 + 两端对齐 + 操作」，
 * 它的先红后绿在需求17 批次01 的实施里真实跑过（换前 8 处红、换后范围内清零）。
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SectionHeaderRow } from "./section-header-row";
import { SettingRow } from "./setting-row";

const rowIn = (container: HTMLElement) =>
  container.querySelector("[data-section-header-row]") as HTMLElement;
const settingIn = (container: HTMLElement) =>
  container.querySelector("[data-setting-row]") as HTMLElement;

afterEach(cleanup);

describe("SectionHeaderRow（区块标题行）", () => {
  it("操作紧跟标题：标题块和操作块相邻、同一个 gap，容器不再两端对齐（没有 justify-between）", () => {
    const { container } = render(
      <SectionHeaderRow
        heading={<h3>我的配色</h3>}
        actions={<button type="button">新增配色</button>}
      />,
    );
    const row = rowIn(container);
    expect(row.className).toMatch(/\bgap-3\b/);
    expect(row.className).not.toMatch(/justify-between/);
    // 相邻：标题块后面就是操作块，中间不再隔一个被推到最右的空档
    const slots = Array.from(row.children, (node) => node.textContent);
    expect(slots).toEqual(["我的配色", "新增配色"]);
    expect(screen.getByRole("button", { name: "新增配色" })).toBeInTheDocument();
  });

  it("行自带 mb-3（和原来 SectionTitle 的默认间距同档）；没有操作时行尾什么都不放", () => {
    const { container } = render(<SectionHeaderRow heading={<h3>个性化指令</h3>} />);
    const row = rowIn(container);
    expect(row.className).toMatch(/\bmb-3\b/);
    expect(row.children).toHaveLength(1);
  });

  it("多行标题块用 align=start：操作和标题首行对齐（items-start）", () => {
    const { container } = render(
      <SectionHeaderRow
        align="start"
        heading={<div><h2>插件中心</h2><p>描述</p></div>}
        actions={<button type="button">创建插件</button>}
      />,
    );
    expect(rowIn(container).className).toMatch(/\bitems-start\b/);
  });
});

describe("SettingRow（设置行）", () => {
  it("整行一条看得见的边界（圆角 + 细边行卡片）；说明在左控件在右是结构本身（有 justify-between、data-setting-row 标记）", () => {
    const { container } = render(
      <SettingRow
        label={<span id="row-label">氛围光</span>}
        description="会话内容区背景里两团慢慢漂的淡光"
        control={<button type="button" role="switch" aria-checked={false} aria-labelledby="row-label">开关</button>}
      />,
    );
    const row = settingIn(container);
    expect(row.className).toMatch(/\brounded-md\b/);
    expect(row.className).toMatch(/\bborder\b/);
    expect(row.className).toMatch(/\bborder-l1\b/);
    expect(row.className).toMatch(/justify-between/);
    // 控件在右侧槽里（shrink-0 不被压）
    expect(row.lastElementChild?.className).toMatch(/\bshrink-0\b/);
    expect(screen.getByRole("switch", { name: "氛围光" })).toBeInTheDocument();
  });

  it("没有说明和控件时不画空槽", () => {
    const { container } = render(<SettingRow label={<span>只有标题</span>} />);
    const row = settingIn(container);
    expect(row.children).toHaveLength(1);
    expect(row.textContent).toBe("只有标题");
  });
});
