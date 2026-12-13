// v0.10.1 需求5 F1 / H3：装后引导卡的全局出口、多件汇总、只知 ref 时的资料解析、星级依据。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import i18n from "@/i18n";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));

import {
  InstallGuideHost,
  collectGuideInfo,
  dismissInstallGuide,
  peekInstallGuide,
  requestNavigateConfigLater,
  setInstallGuideActions,
  showGuideForRefs,
  showInstallGuide,
  takePendingNavigateConfig,
  useInstallGuide,
} from "./guide-card";
import { starsBasisText } from "./stars";

const info = (title: string, extra: Partial<Parameters<typeof showInstallGuide>[0][number]> = {}) => ({
  title,
  kind: "plugin" as const,
  description: `${title} 的说明`,
  ...extra,
});

describe("装后引导卡的全局出口（F1）", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });

  beforeEach(() => {
    invokeCommand.mockReset();
    dismissInstallGuide();
    setInstallGuideActions(null);
  });

  it("一个出口、一次一张：后来的追加到同一张；同一件同一类型重复出现时替换不叠行", () => {
    showInstallGuide([info("件甲")]);
    showInstallGuide([info("件乙", { kind: "skill" }), info("件丙")]);
    expect(peekInstallGuide().map((i) => i.title)).toEqual(["件甲", "件乙", "件丙"]);
    // 件甲又装了一次（同一件同一类型）：换掉旧行，不摆两行。
    showInstallGuide([info("件甲", { description: "新的说明" })]);
    const rows = peekInstallGuide();
    expect(rows.map((i) => i.title)).toEqual(["件甲", "件乙", "件丙"]);
    expect(rows[0].description).toBe("新的说明");
    // 空数组什么都不做。
    showInstallGuide([]);
    expect(peekInstallGuide()).toHaveLength(3);
    dismissInstallGuide();
    expect(peekInstallGuide()).toEqual([]);
  });

  it("多件是一张汇总卡：每件一行；需要配置的行有「去配置」", async () => {
    function Probe() {
      useInstallGuide();
      return null;
    }
    showInstallGuide([
      info("写后诊断"),
      info("深度研究", { kind: "skill", requiresApiKey: true, usageHint: "多轮检索并汇总成报告" }),
    ]);
    const navigateConfig = vi.fn();
    setInstallGuideActions({ navigateConfig, guiAdapt: vi.fn() });
    render(
      <>
        <Probe />
        <InstallGuideHost />
      </>,
    );
    const card = document.querySelector('[data-install-guide="summary"]');
    expect(card).toBeTruthy();
    expect(card?.textContent).toContain("装好了 2 件");
    expect(screen.getByText("写后诊断")).toBeInTheDocument();
    expect(screen.getByText("深度研究")).toBeInTheDocument();
    // 只有需要配置的那一行有「去配置」。
    expect(screen.getAllByText(/需要配置：API Key/)).toHaveLength(1);
    fireEvent.click(screen.getAllByText(/需要配置：API Key/)[0]);
    expect(navigateConfig).toHaveBeenCalledTimes(1);
    // × 关掉：280ms 退出动画后清空。
    await act(async () => {
      fireEvent.click(screen.getByTitle("关闭"));
    });
    await waitFor(() => expect(peekInstallGuide()).toEqual([]), { timeout: 2000 });
  });

  it("主界面还没挂上时点「去配置」：记成待办，应用层取走一次", () => {
    expect(takePendingNavigateConfig()).toBe(false);
    requestNavigateConfigLater();
    expect(takePendingNavigateConfig()).toBe(true);
    expect(takePendingNavigateConfig()).toBe(false);
  });

  it("只知道 ref：官方件取精选清单、技能补取详情、扩展取扩展库说明与登记簿", async () => {
    invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
      switch (cmd) {
        case "market_list_curated":
          return Promise.resolve([
            { id: "pi-lens", kind: "pi-package", title: "写后诊断", description: "写完代码自动体检", usage_hint: "写完这段代码做一次体检" },
          ]);
        case "skillhub_detail":
          if (args.slug === "research") {
            return Promise.resolve({ slug: "research", name: "深度研究", description: "多轮检索并汇总成报告。第二句", requires_api_key: true });
          }
          // 别的技能取不到详情。
          return Promise.reject(new Error("not found"));
        case "piindex_search":
          return Promise.resolve([
            { name: "Rust Lens", description: "rust 代码浏览扩展", npm_package: "npm:rust-lens", install_command: "pi install npm:rust-lens" },
          ]);
        case "extension_registry_list":
          return Promise.resolve([
            { pkg_key: "npm:rust-lens", adapters: [{ plugin_id: "rust-lens-panel" }], gui_verdict: "noneeded" },
          ]);
        default:
          return Promise.resolve([]);
      }
    });
    const rows = await collectGuideInfo([
      { ref: "curated:pi-lens" },
      { ref: "skillhub:research" },
      // 手里已有说明与要不要配置：不再取详情。
      { ref: "skillhub:other", title: "技能乙", description: "手里的说明", requiresApiKey: false },
      { ref: "pi:npm:rust-lens" },
      { ref: "skillhub:missing-skill" },
    ]);
    expect(rows[0]).toMatchObject({ title: "写后诊断", kind: "extension", description: "写完代码自动体检", usageHint: "写完这段代码做一次体检" });
    expect(rows[1]).toMatchObject({ title: "深度研究", kind: "skill", requiresApiKey: true, usageHint: "在会话里说：使用「多轮检索并汇总成报告」完成对应任务" });
    expect(invokeCommand).not.toHaveBeenCalledWith("skillhub_detail", { slug: "other" });
    expect(rows[2]).toMatchObject({ title: "技能乙", description: "手里的说明", requiresApiKey: false });
    expect(rows[3]).toMatchObject({
      title: "Rust Lens",
      kind: "extension",
      description: "rust 代码浏览扩展",
      packageName: "npm:rust-lens",
      // 登记簿里已适配：不出适配按钮，改示由谁提供界面。
      guiAdaptable: false,
      providedBy: "rust-lens-panel",
    });
    // 详情取不到、手里也没有说明：这一行什么都不说得了，不出。
    expect(rows).toHaveLength(4);
  });

  it("装完一批：把装成的 ref 解成卡片行交给出口；读不到资料就不出、不抛", async () => {
    invokeCommand.mockImplementation((cmd: string) =>
      cmd === "market_list_curated" ? Promise.resolve([{ id: "pi-lens", kind: "pi-package", title: "写后诊断", description: "d" }]) : Promise.resolve([]),
    );
    await showGuideForRefs([{ ref: "curated:pi-lens" }]);
    expect(peekInstallGuide().map((i) => i.title)).toEqual(["写后诊断"]);
    // 命令报错：引导卡是后续说明，读不到就不出——不影响已经装好的东西。
    invokeCommand.mockImplementation(() => Promise.reject(new Error("读不到")));
    await expect(showGuideForRefs([{ ref: "curated:pi-lens" }, { ref: "skillhub:x" }])).resolves.toBeUndefined();
    expect(peekInstallGuide()).toHaveLength(1);
  });

  it("宿主挂在应用根的错误边界里面（R1-11）：卡片渲染出错不带倒整个应用", () => {
    // 结构守卫：装后引导卡的宿主必须落在 <ErrorBoundary>…</ErrorBoundary> 之间。
    // 整个 App 树（ThemeProvider/AgentProvider/全部页面）在单测里起不起来——
    // 行为用例做不了，这里盯住 app.tsx 里的 JSX 摆放（与 button-names 等守卫同一写法）。
    const app = readFileSync(join(__dirname, "..", "..", "app.tsx"), "utf8");
    const boundaryAt = app.indexOf("<ErrorBoundary>");
    const boundaryEnd = app.indexOf("</ErrorBoundary>", boundaryAt);
    const hostAt = app.indexOf("<InstallGuideHost");
    expect(boundaryAt).toBeGreaterThan(-1);
    expect(boundaryEnd).toBeGreaterThan(boundaryAt);
    expect(hostAt).toBeGreaterThan(-1);
    expect(hostAt).toBeGreaterThan(boundaryAt);
    expect(hostAt).toBeLessThan(boundaryEnd);
  });
});

describe("星级的依据（H3）", () => {
  const t = i18n.t.bind(i18n);
  it("官方件 = 官方；第三方件按货架行上记的依据；没有依据的不标", () => {
    expect(starsBasisText({ ref: "curated:pi-lens", stars: 4 }, t)).toBe("官方");
    expect(starsBasisText({ ref: "skillhub:a", stars: 4, stars_basis: "skillhub-score", stars_note: "1234.5" }, t)).toBe("技能市场评分 1234.5");
    expect(starsBasisText({ ref: "pi:npm:x", stars: 4, stars_basis: "weekly-downloads", stars_note: "88" }, t)).toBe("周下载 88");
    expect(starsBasisText({ ref: "pi:npm:x", stars: 4, stars_basis: "github-stars", stars_note: "12" }, t)).toBe("GitHub ★12");
    expect(starsBasisText({ ref: "skillhub:a", stars: 4, stars_basis: "tested" }, t)).toBe("实测");
    // 旧数据只有默认三星：不编一个依据出来。
    expect(starsBasisText({ ref: "skillhub:a", stars: 3, stars_basis: "signals" }, t)).toBeNull();
    expect(starsBasisText({ ref: "skillhub:a", stars: 3 }, t)).toBeNull();
  });
  it("依据里的数字最多留一位小数（技能市场的评分原样带十几位小数，照原样显示没人读得懂）", () => {
    // 真机上输入框建议条里的原样：技能市场接口给的是双精度浮点，同步时按原样记进货架行。
    expect(starsBasisText({ ref: "skillhub:python", stars: 5, stars_basis: "skillhub-score", stars_note: "75492.66044697959" }, t)).toBe("技能市场评分 75492.7");
    expect(starsBasisText({ ref: "skillhub:python-ml", stars: 5, stars_basis: "skillhub-score", stars_note: "65457.93654630122" }, t)).toBe("技能市场评分 65457.9");
    // 第二位小数进位：进到整数、进掉末尾的 0 都不留在字面上。
    expect(starsBasisText({ ref: "skillhub:a", stars: 5, stars_basis: "skillhub-score", stars_note: "1234.96" }, t)).toBe("技能市场评分 1235");
    expect(starsBasisText({ ref: "skillhub:a", stars: 5, stars_basis: "skillhub-score", stars_note: "1200.04" }, t)).toBe("技能市场评分 1200");
    expect(starsBasisText({ ref: "skillhub:a", stars: 5, stars_basis: "skillhub-score", stars_note: "1200.0" }, t)).toBe("技能市场评分 1200");
    // 整数部分超过双精度能逐位表示的范围：只截不舍，不能被舍成另一个数。
    expect(starsBasisText({ ref: "skillhub:a", stars: 5, stars_basis: "skillhub-score", stars_note: "12345678901234567.89" }, t)).toBe("技能市场评分 12345678901234567.8");
    // 整数、本来就只有一位小数的、不是纯数字的（带单位 / 千分位 / 文字）都不动。
    expect(starsBasisText({ ref: "skillhub:a", stars: 5, stars_basis: "skillhub-score", stars_note: "1234.5" }, t)).toBe("技能市场评分 1234.5");
    expect(starsBasisText({ ref: "pi:npm:x", stars: 4, stars_basis: "weekly-downloads", stars_note: "12345" }, t)).toBe("周下载 12345");
    expect(starsBasisText({ ref: "pi:npm:x", stars: 4, stars_basis: "weekly-downloads", stars_note: "12,345" }, t)).toBe("周下载 12,345");
    expect(starsBasisText({ ref: "pi:npm:x", stars: 4, stars_basis: "github-stars", stars_note: "1.2 万" }, t)).toBe("GitHub ★1.2 万");
  });
});
