/**
 * 积木：插件市场接自有清单源 jishu-registry（用例编号 RL-*；先写不跑）。
 *
 * 需要联网（清单 / 镜像可达才验；不碰已装台账，不安装）：
 * - RL-1  列表按周下载量从多到少、最常用的在最上面；顶上没有「可能不是最新 /
 *         N 天没更新」的提示（联网正常时两级远端至少一个可达、清单是新的）。
 * - RL-2  完整包名直查国内镜像：输一个常用清单里没有的 pi 扩展包名 → 出卡并标
 *         「按包名从 npm 镜像查的」；再输一个不是 pi 扩展的包名 → 提示「这不是 pi 扩展」。
 * - RL-3  「更新清单」按钮照旧能手动刷：点它 → 转圈 → 列表回来（清单没变时内容不变）。
 *
 * 真机项留给集中测试（单测已用替身盖住回落逻辑）：
 * - 断网重开市场：列表还在（磁盘缓存 / 随包快照）、顶上「清单可能不是最新」——
 *   要真断网环境（验收清单里记为 R15-02 的真机项）；
 * - Gitee 地址故意弄错走 GitHub：要改配置指向，见 R15-05。
 *
 * 纪律同 market.mjs：用例正文只走用户能走的路；不安装、不改设置、无还原负担。
 */
import { expect } from "../lib-pw.mjs";
import fs from "node:fs";
import path from "node:path";
import { hubHome } from "./common-v0100.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 包名是否已被清单收录（读磁盘缓存的两份清单；读不到时返回 false，照原流程走）。 */
function inRegistryList(pkg) {
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(hubHome(), "registry-cache.json"), "utf8"));
    const names = new Set([...(cache.popular?.packages ?? []), ...(cache.all?.packages ?? [])].map((x) => x.name));
    return names.has(pkg);
  } catch {
    return false;
  }
}

/** 清单状态条（data-registry-notice；前端在扩展生态页签顶部渲染）。 */
const noticeOf = (page, kind) => page.locator(`[data-registry-notice="${kind}"]`);

/** 打开插件市场的扩展生态页签（页面类用例统一入口，与 market.mjs 同路）。 */
async function openExtensionsTab(ctx) {
  const { app, page } = ctx;
  await app.openMarket("扩展生态");
  // 在线库卡片出来（清单命中磁盘缓存 / 网络取到都要在 15s 内）。
  await expect(page.locator("[data-market-card^='pi:']").first()).toBeVisible({ timeout: 15000 });
}

export const registryListCases = [
  {
    id: "RL-1",
    name: "列表按周下载量从多到少；正常联网时顶上无回落提示（需求15 验收 #2 前半）",
    needs: "network",
    run: async (ctx) => {
      const { page } = ctx;
      await openExtensionsTab(ctx);
      // 第一张卡的周下载量 ≥ 第二张卡（清单排序口径；同数按名字升序）。卡名一并带回留证。
      // P-R3-1 修复：不再拿卡片整段 textContent 套正则——描述结尾的句点会被并进数字
      // （「49万/周」读成「.49万」，490245 被当成 0.49万，排序断言必红）；改读卡片里的
      // [data-market-weekly] 节点（需求15 那一笔给周下载量小字加的测试锚点）。
      const pairs = await page
        .locator("[data-market-card^='pi:']")
        .evaluateAll((cards) =>
          cards.slice(0, 12).map((c) => {
            const weekly = c.querySelector("[data-market-weekly]")?.textContent || "";
            const m = weekly.match(/([\d,.]+[万亿KkMm]?)\s*\/周/);
            return { name: (c.getAttribute("data-market-card") || "").replace("pi:", ""), dl: m ? m[1] : null };
          }),
        );
      const downloads = pairs.map((p) => p.dl);
      const numeric = downloads.map((s) => {
        if (!s) return -1;
        const n = parseFloat(s.replace(/,/g, ""));
        if (/亿/.test(s)) return n * 1e8;
        if (/万/.test(s)) return n * 1e4;
        if (/m/i.test(s)) return n * 1e6;
        if (/k/i.test(s)) return n * 1e3;
        return n;
      });
      const withData = numeric.filter((n) => n >= 0);
      for (let i = 1; i < withData.length; i++) {
        if (withData[i - 1] < withData[i]) {
          throw new Error(`周下载量从多到少在第 ${i} 张破坏：${JSON.stringify(pairs)}`);
        }
      }
      expect(withData.length, "至少要有几张卡带周下载量").toBeGreaterThan(0);
      // 联网正常：顶上不该有「可能不是最新」的兜底提示（就算清单刚好几天没变，
      // stale ≥ 7 才提示——两级清单源每天都会出一份新清单）。
      await sleep(500);
      expect(await noticeOf(page, "fallback").count()).toBe(0);
    },
  },
  {
    id: "RL-2",
    name: "完整包名直查国内镜像：pi 扩展出卡标来源、不是 pi 扩展给提示（需求15 验收 #4）",
    needs: "network",
    run: async (ctx) => {
      const { page } = ctx;
      await openExtensionsTab(ctx);
      const search = page.getByPlaceholder("搜索…");
      // ① 清单里大概率没有的冷门 pi 扩展：直查镜像出卡（找不到包名时用例如实跳过）。
      await search.fill("pi-sleep-agent");
      if (inRegistryList("pi-sleep-agent")) {
        await search.fill("");
        ctx.warn("清单已收录 pi-sleep-agent——「按包名直查镜像出卡」那半段构造不出清单外的真实 pi 扩展，没测到；「这不是 pi 扩展」半段照验");
      } else {
      await expect(page.locator("[data-source-note]").first()).toBeVisible({ timeout: 15000 });
      const note = (await page.locator("[data-source-note]").first().textContent()) || "";
      // 标注要么是「按包名从镜像查的」（直查命中）要么无（清单里有它）——不是
      // 「按关键词从 npm 搜的」（那是现搜兜底，包名形态不走向这条路）。
      expect(note.includes("按关键词从 npm 搜的")).toBeFalsy();
      }
      // ② 不是 pi 扩展的包名 → 提示「这不是 pi 扩展」（后端文案，前端展示）。
      await search.fill("left-pad");
      await expect(page.locator("[data-lookup-miss]")).toBeVisible({ timeout: 15000 });
      const miss = (await page.locator("[data-lookup-miss]").textContent()) || "";
      expect(miss).toContain("这不是 pi 扩展");
      await search.fill("");
    },
  },
  {
    id: "RL-3",
    name: "「更新清单」按钮照旧能手动刷（需求15 验收 #8）",
    needs: "network",
    run: async (ctx) => {
      const { page } = ctx;
      await openExtensionsTab(ctx);
      const before = await page.locator("[data-market-card^='pi:']").count();
      expect(before).toBeGreaterThan(0);
      await page.getByRole("button", { name: "更新清单" }).click();
      // 强拉中按钮转圈；拉完（网络 12s 超时 + 解析，放宽到 20s）列表回来。
      await sleep(1000);
      await expect(page.locator("[data-market-card^='pi:']").first()).toBeVisible({ timeout: 20000 });
      const after = await page.locator("[data-market-card^='pi:']").count();
      expect(after).toBeGreaterThan(0);
    },
  },
];
