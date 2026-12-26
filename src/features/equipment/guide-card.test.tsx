// 装后引导卡的全局出口、多件汇总、只知 ref 时的资料解析、装备口径小字与数字规则。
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
import { equipBasisText, equipBasisTitle, formatScaleNumber } from "./stars";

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

describe("口径小字与数字规则", () => {
  const t = i18n.t.bind(i18n);
  it("官方件 = 官方；技能市场显示下载量，没有下载量只写市场名——不拿评分或收藏数顶替", () => {
    expect(equipBasisText({ ref: "curated:pi-lens" }, t)).toBe("官方");
    // 有下载量：写「下载 N」；数字走万单位。
    expect(equipBasisText({ ref: "skillhub:cic", stars_basis: "skillhub-score", stars_note: "85000", downloads: 2570628 }, t)).toBe("下载 257.06万");
    // 旧行（downloads 是 null）：只写「技能市场」，不显示 score 的值。
    expect(equipBasisText({ ref: "skillhub:a", stars_basis: "skillhub-score", stars_note: "1234.5" }, t)).toBe("技能市场");
    expect(equipBasisText({ ref: "skillhub:a", stars_basis: "skillhub-score" }, t)).toBe("技能市场");
  });
  it("扩展件的口径：周下载 / GitHub 星数（依据文字里没有星形符号）；没有依据的不标", () => {
    expect(equipBasisText({ ref: "pi:npm:x", stars_basis: "weekly-downloads", stars_note: "88" }, t)).toBe("周下载 88");
    expect(equipBasisText({ ref: "pi:npm:x", stars_basis: "weekly-downloads", stars_note: "12345" }, t)).toBe("周下载 1.23万");
    // 带千分位的不是这份代码定的格式：原样显示。
    expect(equipBasisText({ ref: "pi:npm:x", stars_basis: "weekly-downloads", stars_note: "12,345" }, t)).toBe("周下载 12,345");
    expect(equipBasisText({ ref: "pi:npm:x", stars_basis: "weekly-downloads" }, t)).toBe("周下载量");
    expect(equipBasisText({ ref: "pi:npm:x", stars_basis: "github-stars", stars_note: "12" }, t)).toBe("GitHub 星数 12");
    expect(equipBasisText({ ref: "pi:npm:x", stars_basis: "github-stars", stars_note: "1.2 万" }, t)).toBe("GitHub 星数 1.2 万");
    expect(equipBasisText({ ref: "skillhub:a", stars_basis: "tested" }, t)).toBe("实测");
    // 扩展件只有默认三星、没有依据：不编一个依据出来。技能市场的件哪怕没有依据码也写「技能市场」——
    // 那是它的出处（从市场详情入的行就是这一种），不是编出来的依据。
    expect(equipBasisText({ ref: "pi:npm:x", stars_basis: "signals" }, t)).toBeNull();
    expect(equipBasisText({ ref: "pi:npm:x" }, t)).toBeNull();
    expect(equipBasisText({ ref: "skillhub:a", stars_basis: "signals" }, t)).toBe("技能市场");
    expect(equipBasisText({ ref: "skillhub:a" }, t)).toBe("技能市场");
  });
  it("悬停提示留原始数字与字段名：下载量带取值日期（本地日期），周下载带原始数", () => {
    // 取中午：断言只看年月日，不受时区影响。
    const noon = new Date(2026, 11, 13, 12, 0, 0).getTime();
    expect(equipBasisTitle({ ref: "skillhub:cic", stars_basis: "skillhub-score", downloads: 2570628, downloads_at: noon }, t)).toBe(
      "downloads 2570628 · 2026-12-13 取值",
    );
    // 没有取值时间：只留字段名与原始数字。
    expect(equipBasisTitle({ ref: "skillhub:cic", stars_basis: "skillhub-score", downloads: 2570628 }, t)).toBe("downloads 2570628");
    // 下载量取不到：没有悬停提示。
    expect(equipBasisTitle({ ref: "skillhub:cic", stars_basis: "skillhub-score", stars_note: "85000" }, t)).toBeNull();
    expect(equipBasisTitle({ ref: "pi:npm:x", stars_basis: "weekly-downloads", stars_note: "12345" }, t)).toBe("weekly-downloads 12345");
  });
  it("数字规则（中文）：千位以下原样整数；一万及以上用万，最多两位小数、去尾随 0；非纯数字原样——P-R3-1 钉口径", () => {
    expect(formatScaleNumber(7, t)).toBe("7");
    expect(formatScaleNumber("1234", t)).toBe("1234");
    expect(formatScaleNumber("9999", t)).toBe("9999");
    expect(formatScaleNumber(10000, t)).toBe("1万");
    expect(formatScaleNumber(85000, t)).toBe("8.5万");
    // 集中测试 P-R3-1：两位小数起，数量级与尾数都在（490245 → 49.02万；原来一位小数写 49万、69883 会写 7万）。
    expect(formatScaleNumber(490245, t)).toBe("49.02万");
    expect(formatScaleNumber(69883, t)).toBe("6.99万");
    expect(formatScaleNumber(2570628, t)).toBe("257.06万");
    expect(formatScaleNumber("14431752", t)).toBe("1443.18万");
    // 本来就不足两位小数的不动；第二位小数四舍五入。
    expect(formatScaleNumber("1234.5", t)).toBe("1234.5");
    expect(formatScaleNumber("1234.56", t)).toBe("1234.56");
    expect(formatScaleNumber("1234.567", t)).toBe("1234.57");
    // 带单位 / 千分位 / 文字的不是这份代码定的格式：原样显示。
    expect(formatScaleNumber("12,345", t)).toBe("12,345");
    expect(formatScaleNumber("1.2 万", t)).toBe("1.2 万");
    // 取不到（null / undefined / 非有限数）：没有数字。
    expect(formatScaleNumber(null, t)).toBeNull();
    expect(formatScaleNumber(undefined, t)).toBeNull();
    expect(formatScaleNumber(Number.NaN, t)).toBeNull();
  });
  it("技能市场的件看的是「是不是技能市场的件」，不看星级依据码：从市场详情入的行（详情接口没有评分、依据码是 signals）有下载量就照样显示", () => {
    expect(equipBasisText({ ref: "skillhub:from-detail", stars_basis: "signals", downloads: 4330 }, t)).toBe("下载 4330");
    expect(equipBasisText({ ref: "skillhub:from-detail", stars_basis: "signals", stars_note: "" }, t)).toBe("技能市场");
    // 实测过的先标「实测」。
    expect(equipBasisText({ ref: "skillhub:tested", stars_basis: "tested", downloads: 4330 }, t)).toBe("实测");
  });
  it("数字规则（英文）：不出现汉字——百万以上用 M，一万到百万用 K；同样最多两位小数、去尾随 0", async () => {
    await i18n.changeLanguage("en");
    try {
      const enT = i18n.t.bind(i18n);
      expect(formatScaleNumber(9999, enT)).toBe("9999");
      expect(formatScaleNumber(10000, enT)).toBe("10K");
      expect(formatScaleNumber(85000, enT)).toBe("85K");
      expect(formatScaleNumber(2570628, enT)).toBe("2.57M");
      expect(formatScaleNumber("14431752", enT)).toBe("14.43M");
      // 英文界面里不许出现汉字。
      expect(formatScaleNumber(2570628, enT)).not.toMatch(/[\u4e00-\u9fff]/);
      expect(equipBasisText({ ref: "skillhub:cic", stars_basis: "skillhub-score", stars_note: "85000", downloads: 2570628 }, enT)).toBe("Downloads 2.57M");
      expect(equipBasisText({ ref: "skillhub:a", stars_basis: "skillhub-score", stars_note: "1234.5" }, enT)).toBe("Skill market");
      expect(equipBasisTitle({ ref: "skillhub:cic", stars_basis: "skillhub-score", downloads: 2570628, downloads_at: new Date(2026, 11, 13, 12, 0, 0).getTime() }, enT)).toBe(
        "downloads 2570628 · fetched 2026-12-13",
      );
    } finally {
      await i18n.changeLanguage("zh");
    }
  });
});
