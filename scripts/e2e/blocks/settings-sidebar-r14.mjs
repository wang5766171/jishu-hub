/**
 * settings-sidebar-r14.mjs —— 设置页左栏放不放得下、文案对齐按钮（v0.10.3 需求14，先写未跑）。
 *
 * 覆盖什么（真机路径；三块都不要模型与网络）：
 * - R14-01  视口 1440×900 进设置页：左栏 5 组 16 项不用滚动全看得见——nav 的 scrollHeight ≤ clientHeight
 *           （量不出溢出）、16 个页签的矩形逐个完整落在导航可视区里、最后一项是「快捷键」；截图留档
 *           （改前 / 改后对比的「改后」那一张）。布局量数（1440×900 超出多少、从哪档窗口高度开始放不下）
 *           在这一块顺带记进返回值，供实施报告回填。
 * - R14-02  视口压矮（1440×700）：导航标出 data-nav-scrollable、底部渐隐（data-settings-nav-fade）看得见；
 *           滚到底后渐隐收掉、data-nav-at-bottom 标出、最后一项「快捷键」的矩形在可视区里。量完还原视口。
 * - R14-03  文案和按钮同名（真页面渲染出来的）：模型设置页上渲染出的引导文案（未配密钥的「点「应用」后」
 *           一句、或「添加自定义渠道」表单的「点页头「应用」后」一句）含「应用」、不再拿「保存」当页头动作；
 *           切英文同一句含 "Apply"。只读页面文本，不点任何保存 / 添加 / 应用；页面上两种引导都没有时
 *          （渠道全配好了密钥）如实跳过——单测（src/config-hints-button-match.test.ts）钉住了文案键本身。
 *
 * 纪律同别的积木：只走用户能走的路；只读不动——不改渠道、不填密钥、不切激活；视口仿真由 restore 清掉。
 */
import { expect } from "../lib-pw.mjs";
import { openManage, settleWorkspace } from "./common-v0100.mjs";

/** 进设置页并把左栏的布局量数拿回来（nav 滚动量、16 个页签的矩形与可视区关系、最后一项）。 */
async function measureNav(page) {
  await page.locator("[data-settings-tab]").first().waitFor({ state: "visible", timeout: 15000 });
  return page.evaluate(() => {
    const nav = document.querySelector("[data-settings-nav]");
    if (!nav) return { error: "no [data-settings-nav]" };
    const n = nav.getBoundingClientRect();
    const tabs = [...nav.querySelectorAll("[data-settings-tab]")].map((el) => {
      const b = el.getBoundingClientRect();
      return {
        id: el.getAttribute("data-settings-tab"),
        label: el.textContent.trim(),
        fits: b.top >= n.top - 1 && b.bottom <= n.bottom + 1,
        overflowPx: Math.round(b.bottom - n.bottom),
      };
    });
    return {
      scrollH: nav.scrollHeight,
      clientH: nav.clientHeight,
      scrollable: nav.hasAttribute("data-nav-scrollable"),
      atBottom: nav.hasAttribute("data-nav-at-bottom"),
      tabCount: tabs.length,
      tabs,
      lastTab: tabs[tabs.length - 1] ?? null,
      navBottom: Math.round(n.bottom),
      winH: innerHeight,
    };
  });
}

export const settingsSidebarR14Cases = [
  {
    id: "R14-01",
    name: "1440×900 下左栏 5 组 16 项不用滚动全看得见，最后一项「快捷键」",
    feature: "设置页左栏（pages/manage-page.tsx · settings-tabs.ts）",
    steps: "视口 1440×900 → 进设置 → 量 [data-settings-nav] 的滚动量与 16 个页签的矩形 → 截图留档",
    expect: "scrollHeight ≤ clientHeight（量不出溢出）、data-nav-scrollable 不在；16 个页签逐个完整落在导航可视区里；最后一项 id=shortcuts（快捷键）",
    needs: "none",
    restore: async (ctx) => {
      await ctx.app.setViewport(null).catch(() => {});
      await ctx.app.page.locator('[data-manage-back]').first().click({ timeout: 5000 }).catch(() => {});
      await settleWorkspace(ctx).catch(() => {});
      return "视口仿真清掉、回会话工作区；没有建任何东西、没改设置";
    },
    // 判别线：量出溢出 / 有页签落在可视区外 / 最后一项不是快捷键 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await ctx.app.setViewport({ width: 1440, height: 900 });
      await openManage(ctx);
      const m = await measureNav(page);
      if (m.error) throw new Error(m.error);
      if (m.scrollH > m.clientH + 1) {
        throw new Error(`1440×900 下左栏还是要滚：内容 ${m.scrollH}px > 可视 ${m.clientH}px（超出 ${m.scrollH - m.clientH}px）`);
      }
      if (m.scrollable) throw new Error("量不出溢出但 data-nav-scrollable 在——滚动提示状态不对");
      if (m.tabCount !== 16) throw new Error(`左栏页签 ${m.tabCount} 个，应是 16 个（结构守卫另有一条，这里先拦住）`);
      const unfits = m.tabs.filter((t) => !t.fits);
      if (unfits.length > 0) {
        throw new Error(`有 ${unfits.length} 个页签不在可视区：${unfits.map((t) => `${t.label}(超出${t.overflowPx}px)`).join("、")}`);
      }
      if (m.lastTab?.id !== "shortcuts") throw new Error(`最后一项是 ${m.lastTab?.id}，应是 shortcuts（快捷键）`);
      await ctx.shot("R14-01-1440x900-全看得见");
      return {
        scrollH: m.scrollH,
        clientH: m.clientH,
        slackPx: m.clientH - m.scrollH,
        winH: m.winH,
        lastTab: m.lastTab.label,
      };
    },
  },
  {
    id: "R14-02",
    name: "窗口压矮放不下：底部渐隐看得见，滚到底渐隐收、最后一项够得着",
    feature: "设置页左栏滚动提示（use-settings-nav-overflow.ts · index.css）",
    steps: "视口压到 1440×700 → 量导航标出要滚、渐隐在 → 把导航滚到底 → 渐隐收、最后一项矩形进可视区 → 还原视口",
    expect: "放不下时 data-nav-scrollable 在、[data-settings-nav-fade] 可见；滚到底 data-nav-at-bottom 在、渐隐不可见、shortcuts 的矩形完整落在导航可视区",
    needs: "none",
    restore: async (ctx) => {
      await ctx.app.setViewport(null).catch(() => {});
      await ctx.app.page.locator('[data-manage-back]').first().click({ timeout: 5000 }).catch(() => {});
      await settleWorkspace(ctx).catch(() => {});
      return "视口仿真清掉、回会话工作区；没有建任何东西、没改设置";
    },
    // 判别线：放不下却没有渐隐 / 滚到底渐隐不收 / 滚不到底 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await ctx.app.setViewport({ width: 1440, height: 700 });
      await openManage(ctx);
      const m = await measureNav(page);
      if (m.error) throw new Error(m.error);
      if (m.scrollH <= m.clientH + 1) {
        ctx.skip(`1440×700 下左栏竟放得下（内容 ${m.scrollH}px ≤ 可视 ${m.clientH}px），造不出放不下的场景`);
      }
      if (!m.scrollable) throw new Error("放不下但 data-nav-scrollable 不在——溢出测量没工作");
      const fade = page.locator("[data-settings-nav-fade]");
      if ((await fade.count()) === 0) throw new Error("放不下但底部渐隐没画");
      await expect(fade).toBeVisible();
      await ctx.shot("R14-02-700-渐隐在");

      // 滚到底：程序滚（真实滚轮不可控），等状态属性跟上
      await page.evaluate(() => {
        const nav = document.querySelector("[data-settings-nav]");
        nav.scrollTop = nav.scrollHeight;
      });
      await page.waitForFunction(() => document.querySelector("[data-settings-nav]")?.hasAttribute("data-nav-at-bottom"), null, { timeout: 5000 });
      if ((await fade.count()) !== 0) throw new Error("滚到底了渐隐还在");
      const bottom = await page.evaluate(() => {
        const nav = document.querySelector("[data-settings-nav]");
        const n = nav.getBoundingClientRect();
        const last = nav.querySelector('[data-settings-tab="shortcuts"]')?.getBoundingClientRect();
        return last ? { fits: last.top >= n.top - 1 && last.bottom <= n.bottom + 1 } : { fits: false };
      });
      if (!bottom.fits) throw new Error("滚到底了「快捷键」还是不在可视区里");
      await ctx.shot("R14-02-700-滚到底-渐隐收");
      return { scrollH: m.scrollH, clientH: m.clientH, overflowPx: m.scrollH - m.clientH };
    },
  },
  {
    id: "R14-03",
    name: "说明文字和按钮同名：渲染出的引导写「应用」，中英文都对",
    feature: "模型与渠道设置文案（i18n config.probeNoKey / config.customProvidersHint）",
    steps: "进设置 → 模型设置 → 读页面上渲染出的引导文案（未配密钥那句或「添加自定义渠道」表单那句）→ 切英文再读一次 → 不点任何按钮",
    expect: "中文含「应用」且不拿「保存」当页头动作；英文含 \"Apply\"；只读，不改渠道不填密钥",
    needs: "none",
    restore: async (ctx) => {
      await ctx.app.page.locator('[data-manage-back]').first().click({ timeout: 5000 }).catch(() => {});
      await settleWorkspace(ctx).catch(() => {});
      return "回会话工作区；全程只读页面文本，没有改渠道、没填密钥、没切激活";
    },
    // 判别线：渲染出的引导含「保存」/ 不含「应用」 / 英文缺 Apply —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await openManage(ctx);
      await page.locator('[data-settings-tab="agent-models"]').click();
      await page.locator('[data-settings-tab="agent-models"][aria-current="page"]').waitFor({ timeout: 10000 });
      // 等模型设置页的内容挂稳（渠道表单/模型清单是异步读的）
      await page.waitForLoadState?.("networkidle").catch(() => {});
      await page.waitForTimeout(800);

      const zhHit = page.getByText(/点「应用」后|点页头「应用」后/).first();
      if ((await page.getByText(/点「应用」后|点页头「应用」后/).count()) === 0) {
        ctx.skip("模型设置页上没有渲染出未配密钥的引导（渠道都配好了密钥）——集中测试时挑一个没配的渠道核这句");
      }
      const zhText = await zhHit.textContent();
      if (!zhText.includes("应用")) throw new Error(`渲染出的引导不含「应用」：${zhText}`);
      if (/页头「保存」|并保存后/.test(zhText)) throw new Error(`渲染出的引导还拿「保存」当页头动作：${zhText}`);

      // 英文态读同一句（经左栏语言钮切，收尾由块级 restore 的 settleWorkspace 不负责切回——这里读完即切回）
      const langBtn = page.locator("button", { hasText: /English|中文/ }).first();
      await langBtn.click();
      await page.waitForTimeout(300);
      const enCount = await page.getByText(/click "Apply"|clicking "Apply" in the header/).count();
      const enText = enCount > 0 ? await page.getByText(/click "Apply"|clicking "Apply" in the header/).first().textContent() : "";
      // 切回中文（探针纪律：界面语言要还原）
      await langBtn.click();
      await page.waitForTimeout(300);
      if (enCount === 0) {
        ctx.warn("英文态没有找到对应的引导（可能这一态只在中文读过那一刻渲染）——英文句由单测钉住，这里记未核对");
      } else if (!enText.includes("Apply")) {
        throw new Error(`英文引导不含 Apply：${enText}`);
      }
      return { zhText, enText: enText || "（未核对）" };
    },
  },
];
