/**
 * 新对话页空态的品牌区（v0.10.1 需求1 B2-7，HDS Batch 6；评审 S2）。
 *
 * 空态只有一套：品牌区（标记 + 一句话）在最上面，下面是 v0.9.8 就有的场景推荐条和输入区；
 * 装后引导卡在插件市场页，照旧。评审的硬约束是「现有的推荐条与装后引导卡都要保留，要拿掉任何现有入口先问用户」，
 * 所以这里除了量品牌区自己，还守着那两个入口的挂载点没被拿掉。
 * 真实页面上的尺寸和三个配色的样子由场景包 `v0101-ui` 的 UL-23 在开发实例上量。
 */
import fs from "node:fs";
import path from "node:path";
import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const themeState = vi.hoisted(() => ({ theme: "colorful" }));
vi.mock("@/hooks/use-theme", () => ({
  useTheme: () => ({ theme: themeState.theme }),
}));
// 两张图标在测试里会被内联成 data: 地址，看不出是哪一张——换成认得出来的假路径
vi.mock("@/assets/logo.svg", () => ({ default: "/stub-logo.svg" }));
vi.mock("@/assets/logo-light.svg", () => ({ default: "/stub-logo-light.svg" }));

import { StartComposerBrand } from "./start-composer-brand";

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, "../..", rel), "utf8");
const brand = () => document.querySelector("[data-start-composer-brand]") as HTMLElement;
const mark = () => document.querySelector("[data-start-composer-mark]") as HTMLImageElement;
const heading = () => document.querySelector("[data-start-composer-heading]") as HTMLElement;
const renderBrand = () =>
  render(
    <StartComposerBrand
      heading={
        <>
          我们应该在 <strong>默认空间</strong> 中构建什么？
        </>
      }
    />,
  );

describe("新对话页空态的品牌区", () => {
  beforeEach(() => {
    themeState.theme = "colorful";
  });

  it("SC-1 标记在最上面、一句话在它下面：标记是装饰（不给读屏念、拖不走），那句话是这一页的标题", () => {
    renderBrand();
    expect(heading().tagName).toBe("H1");
    expect(heading()).toHaveTextContent("我们应该在 默认空间 中构建什么？");
    expect(mark().alt).toBe("");
    expect(mark().draggable).toBe(false);
    // 标记在前、标题在后，而且是品牌区里仅有的两样
    expect(brand().children.length).toBe(2);
    expect(brand().firstElementChild).toBe(mark());
    expect(brand().lastElementChild).toBe(heading());
    // 标记 2.5rem 见方（根字号 16px 时 40px；这台机器根字号 15px，真机上是 37.5px）、圆角走 14px 那一档；和标题隔 1rem；标题和下面的推荐条 / 输入区之间还是原来的 3.5rem
    expect(mark().className).toMatch(/\bh-10\b/);
    expect(mark().className).toMatch(/\bw-10\b/);
    expect(mark().className).toContain("rounded-lg");
    expect(mark().className).toContain("mb-4");
    expect(brand().className).toContain("mb-14");
  });

  it.each([
    ["light", "/stub-logo-light.svg"],
    ["colorful", "/stub-logo.svg"],
    ["dark", "/stub-logo.svg"],
    ["theme--midnight", "/stub-logo.svg"],
  ])("SC-2 %s 配色下的标记用 %s（和标题栏同一个规矩：只有浅色配色用浅色版）", (theme, want) => {
    themeState.theme = theme;
    renderBrand();
    expect(mark().src.endsWith(want)).toBe(true);
    expect(mark().src.endsWith(want === "/stub-logo-light.svg" ? "/stub-logo.svg" : "/stub-logo-light.svg")).toBe(false);
  });

  it("SC-3 源码守卫：会话页的空态用的是它，标题的定位标记还在，场景推荐条的开关没动", () => {
    const chatPage = read("pages/chat-page.tsx");
    // 顶上那一行：画品牌标题。「发起后那句话顶替标题」的老做法没有了——指挥台发起后这一页当场换成会话页的
    // 样子（ChatPage 的 `launchPending`，2026-12-14 公司体验反馈第 6 条），那句话在消息列第一行。
    expect(chatPage).toMatch(/showStartComposer \?\s*\(\s*(?:\/\/[^\n]*\n\s*)*<StartComposerBrand\b/);
    expect(chatPage).not.toContain("startLeading");
    // 空态只有一套：这一段里不再另写一个标题
    const startBranch = chatPage.slice(chatPage.indexOf("showStartComposer ? (\n") >= 0 ? chatPage.indexOf("showStartComposer ? (\n") : chatPage.indexOf("{showStartComposer ? ("));
    expect(startBranch).not.toMatch(/<h1\b/);
    expect(read("components/sessions/start-composer-brand.tsx")).toContain("data-start-composer-heading");
    expect(chatPage).toContain("showSceneSuggest={showStartComposer}");
  });

  it("SC-4 现有的两个入口还在：场景推荐条（输入区里）和装后引导卡", () => {
    // v0.10.1 需求5：建议条写的是依据（basis：输入 / 项目），不再是旧的数据源分级（origin）；
    // 装后引导卡从市场页提成全局出口——宿主挂在应用层，市场页把「装了什么」交给出口。
    expect(read("components/sessions/chat-input.tsx")).toMatch(/data-scene-suggest=\{sceneSuggest\.basis\}/);
    expect(read("app.tsx")).toMatch(/<InstallGuideHost\b/);
    expect(read("pages/plugin-market.tsx")).toMatch(/showInstallGuide\(/);
  });
});
