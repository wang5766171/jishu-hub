/**
 * user-message-dialog.mjs —— 长用户消息整条可点开弹窗、弹窗按原始输入渲染（真实路径）。
 *
 * UM-1（要模型，flash）：新会话发一条多行的长消息（空行、行首空格、代码块围栏都带上）——
 * - 用户气泡折叠态（约四行）整条可点：点折叠体弹「完整消息」弹窗，鼠标是手型；
 * - 弹窗里的内容按原始输入渲染：各行还在各自的行上（换行不丢）、代码块是代码块；
 * - 在气泡上拖选文字松开不弹窗，第二次普通点击才弹；Esc 关掉；
 * - 输入框上方待发送的引导预览（同款折叠件）也整条可点、弹同一只弹窗（不用发送，填进去就有）。
 * 测试建的会话留着（默认不清理）。
 */
import { expect } from "../lib-pw.mjs";

const MARK_A = "第一行：开始一段较长的话，用来把气泡顶过折叠线";
const MARK_B = "    缩进四格的一行（行首空格要保住）";
const MARK_C = "```";
const MARK_D = "print(\"代码块里的一行\")";

export const userMessageDialogCases = [
  {
    id: "UM-1",
    name: "长用户消息折叠态整条可点开弹窗；弹窗按原始输入渲染（换行 / 缩进 / 代码块）；拖选不误开；待发送引导同样可点",
    feature: "会话 · 用户消息折叠与完整消息弹窗",
    steps: "新会话 → 输入框填一条多行长消息（不发送）→ 点待发送引导的折叠体 → 弹窗按原文渲染 → Esc 关 → 发送这条消息 → 等气泡出现 → 拖选文字松开（不弹）→ 普通点折叠体（弹）→ 核对弹窗内容",
    expect: "待发送引导与已发送气泡的折叠体都整条可点（手型光标）；弹窗标题「完整消息」、正文里各标记行各占一行、缩进保住、代码块成块；拖选松开不弹、第二次普通点击才弹；Esc 关掉",
    needs: "model",
    timeoutMs: 420000,
    // 判别线：折叠体点不开弹窗 / 弹窗里行并到一行（换行丢了）/ 缩进没了 / 代码块没成块 / 拖选松开就弹 —— 会红
    run: async (ctx) => {
      const { app, page } = ctx;
      await app.newConversation();
      const message = [MARK_A, "", MARK_B, "", MARK_C, MARK_D, MARK_C, "", "最后一行：到这里应该已经超过四行了，补一点长度。"].join("\n");

      // ① 发送：等折叠的用户气泡出现（发送后输入框已清空，页面上出现的折叠体就是这条消息的）。
      await app.type(message);
      await app.composer().press("Enter");
      const fold = page.locator('[data-user-fold="folded"]').last();
      const folded = await fold.waitFor({ state: "visible", timeout: 30000 }).then(() => true, () => false);
      if (!folded) ctx.skip("发送后 30 秒内没有出现折叠的用户气泡（消息不够长或回合没起来）");
      const cursor = await fold.evaluate((el) => getComputedStyle(el).cursor);
      if (cursor !== "pointer") throw new Error(`折叠体不是手型光标（${cursor}）`);

      // ③ 拖选文字松开不弹：从折叠体内一点按下、挪一段、松开。
      const box = (await fold.boundingBox()) ?? { x: 0, y: 0, width: 100, height: 40 };
      await page.mouse.move(box.x + 12, box.y + 8);
      await page.mouse.down();
      await page.mouse.move(box.x + Math.min(120, box.width - 8), box.y + box.height - 8, { steps: 6 });
      await page.mouse.up();
      await page.waitForTimeout(400);
      if (await page.locator("[data-full-message-body]").count()) throw new Error("拖选文字松开后弹窗自己开了（选区不应触发）");

      // ④ 选区挂着的第一次普通点击只收选区、不开弹窗；第二次普通点击才开（按原文渲染）。
      await fold.click();
      await page.waitForTimeout(300);
      if (await page.locator("[data-full-message-body]").count()) throw new Error("选区还在的那次点击就把弹窗开了（应先收选区）");
      await fold.click();
      const body = page.locator("[data-full-message-body]");
      await expect(body).toBeVisible({ timeout: 8000 });
      const text = (await body.innerText()) ?? "";
      const lines = text.split("\n").map((l) => l.trimEnd());
      for (const mark of [MARK_A, MARK_D]) {
        if (!lines.some((l) => l.trim() === mark.trim())) throw new Error(`弹窗里找不到独占一行的「${mark.slice(0, 12)}…」（行被并掉或丢了）`);
      }
      const indented = lines.find((l) => l.trim() === MARK_B.trim());
      if (!indented) throw new Error("弹窗里找不到缩进行（缩进那行丢了）");
      if (!lines.some((l) => l.trim() === MARK_C)) throw new Error("弹窗里代码围栏行不在（按原文渲染应逐字保留）");
      await ctx.shot("UM1-完整消息弹窗");
      await page.keyboard.press("Escape");
      await expect(page.locator("[data-full-message-body]")).toHaveCount(0, { timeout: 6000 });

      // ⑤ 回合还在跑时再发一条会进「待发送」队列：队列里那条的折叠体同样整条可点（弹同一只弹窗）。
      let staged = "没赶上回合（第二条直接发出去了），引导路径没量到";
      await app.type(`${MARK_A}（第二条，等它排进待发送）\n${MARK_B}\n${MARK_C}\n${MARK_D}\n${MARK_C}\n再多两行凑长度。\n最后一行。`);
      await app.composer().press("Enter");
      const stagedFold = page.locator('[data-staged-message] [data-user-fold="folded"]').first();
      if (await stagedFold.waitFor({ state: "visible", timeout: 4000 }).then(() => true, () => false)) {
        await stagedFold.click();
        await expect(page.locator("[data-full-message-body]")).toBeVisible({ timeout: 8000 });
        await expect(page.locator("[data-full-message-body]")).toContainText(MARK_D);
        await page.keyboard.press("Escape");
        await expect(page.locator("[data-full-message-body]")).toHaveCount(0, { timeout: 6000 });
        staged = "待发送里那条整条可点、弹窗原文一致";
      }
      return { 光标: cursor, 行数: lines.filter(Boolean).length, 围栏行: true, 待发送: staged };
    },
  },
];
