/**
 * 积木：混合插件向导的实时预览（不需要模型与网络）。
 *
 * 向导右侧的预览走的就是正式装载那条路：源码写盘 → 按地址取脚本 → 注册 → 渲染。HW-1 量三样：
 * 预览栏在弹窗正文的可视区里、三种内容源的预览都画得出模拟数据、预览区里没有「预览失败」。
 * 只看预览，不点「保存并安装」，不建插件。
 *
 * 为什么要在真机上量：这三样坏了都不报错——取脚本的地址不对是预览区里一行红字，生成的代码不是
 * 普通 JavaScript 也是一行红字，编辑器那一栏被长代码行撑开时预览栏整个落到弹窗外面。叠在一起
 * 看上去只是「向导里没有预览」。单测里的替身量不出位置和地址对不对。
 */
import { expect } from "../lib-pw.mjs";
import { openManage, settleWorkspace } from "./common-v0100.mjs";

/** 预览栏的位置和它里面的文字。按「实时预览」这个标签找预览栏，不靠栅格的列宽类名。 */
const previewState = (page) =>
  page.evaluate(() => {
    const dlg = document.querySelector('[role="dialog"][aria-label="混合插件向导"]');
    const label =
      dlg && [...dlg.querySelectorAll("div")].find((d) => d.children.length === 0 && d.textContent.trim().startsWith("实时预览"));
    const box = label?.parentElement?.children[1] ?? null;
    const scroller = dlg?.querySelector(".overflow-y-auto") ?? null;
    if (!dlg || !box || !scroller) return null;
    return {
      previewRight: Math.round(box.getBoundingClientRect().right),
      visibleRight: Math.round(scroller.getBoundingClientRect().right),
      overflow: scroller.scrollWidth - scroller.clientWidth,
      text: (box.innerText || "").trim(),
    };
  });

/** 走到混合插件向导：管理 → 插件中心 → 新建插件 → 展开手动向导 → 混合代码向导，填上名称。 */
async function openWizard(ctx) {
  const { page, app } = ctx;
  await openManage(ctx);
  await app.navClick(page.getByRole("button", { name: /^(插件中心|Plugins)$/ }).first(), { sig: "新建插件" });
  await page.getByRole("button", { name: "新建插件", exact: true }).click();
  const expand = page.getByText("想自己配？展开手动向导", { exact: true });
  await expect(expand).toBeVisible({ timeout: 8000 });
  await expand.click();
  const card = page.getByRole("button", { name: /^混合代码向导/ });
  await expect(card).toBeVisible({ timeout: 5000 });
  await card.click();
  const dialog = page.getByRole("dialog", { name: "混合插件向导", exact: true });
  await expect(dialog).toBeVisible({ timeout: 8000 });
  await dialog.getByPlaceholder("如：轮次花销").fill("预览核对");
  await expect(dialog.getByText("session.预览核对", { exact: true })).toBeVisible({ timeout: 5000 });
  return dialog;
}

/** 内容源 → 预览里该出现的那一行（模拟数据：消息流 / 流状态 3 条，轮次视图 2 轮）。 */
const SOURCES = [
  ["messages", "共 3 条"],
  ["turns", "共 2 轮"],
  ["stream-state", "共 3 条"],
];

async function closeWizard(ctx) {
  await ctx.page.keyboard.press("Escape").catch(() => {});
  await ctx.app.sleep(300);
  await ctx.page.keyboard.press("Escape").catch(() => {});
  await settleWorkspace(ctx).catch(() => {});
}

export const hybridWizardCases = [
  {
    id: "HW-1",
    name: "混合插件向导的实时预览装得起来、预览栏在弹窗里",
    feature: "插件中心 · 新建插件 · 手动向导 · 混合代码向导",
    steps: "管理 → 插件中心 → 新建插件 → 展开手动向导 → 混合代码向导 → 填名称 → 量预览栏和弹窗正文的位置 → 依次选「消息流」「轮次视图」「流状态」，每种都读预览栏里的文字 → 取消",
    expect: "预览栏的右沿不超出弹窗正文、弹窗正文不横向溢出；三种内容源的预览都画出模拟数据，预览区里没有「预览失败」",
    needs: "none",
    restore: async (ctx) => {
      await closeWizard(ctx);
      return "回会话工作区；只看了预览，没有建插件";
    },
    // 判别线：取脚本的地址多拼一层目录（404）→ 预览区写「预览失败」；生成的代码不是普通 JavaScript
    // → 预览区写「预览失败」；编辑器那一栏被长代码行撑开 → 预览栏的右沿超出弹窗正文。三种都会红。
    run: async (ctx) => {
      const { page } = ctx;
      const dialog = await openWizard(ctx);
      const layout = await previewState(page);
      if (!layout) throw new Error("向导里没找到预览栏（「实时预览」标签旁边那一块）");
      if (layout.previewRight > layout.visibleRight) {
        throw new Error(`预览栏的右沿在 ${layout.previewRight}，弹窗正文只到 ${layout.visibleRight}——预览栏在弹窗外面`);
      }
      if (layout.overflow > 1) throw new Error(`弹窗正文横向溢出了 ${layout.overflow} 像素`);

      const seen = {};
      for (const [type, line] of SOURCES) {
        await page.locator("select").filter({ has: page.locator(`option[value="${type}"]`) }).selectOption(type);
        // 等预览换内容：画出该有的那一行，或者写出「预览失败」——两种到了哪一种都往下判，不干等满超时
        const shown = dialog.getByText(line, { exact: false }).first();
        const failed = dialog.getByText("预览失败", { exact: true });
        await expect(shown.or(failed).first()).toBeVisible({ timeout: 15000 });
        if (await failed.count()) {
          const state = await previewState(page);
          throw new Error(`「${type}」的预览失败了：${state.text.slice(0, 200)}`);
        }
        await expect(dialog.getByText("预览装载中…", { exact: true })).toHaveCount(0, { timeout: 10000 });
        const state = await previewState(page);
        if (state.text.includes("预览失败")) throw new Error(`「${type}」的预览失败了：${state.text.slice(0, 200)}`);
        seen[type] = state.text.replace(/\n/g, " / ").slice(0, 120);
        await ctx.shot(`HW-1-${type}`);
      }
      await closeWizard(ctx);
      return { 预览栏右沿: layout.previewRight, 弹窗正文右沿: layout.visibleRight, 各内容源的预览: seen };
    },
  },
];
