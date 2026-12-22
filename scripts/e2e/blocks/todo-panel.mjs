/**
 * 积木：待办面板自动弹开与停靠（用例编号 R13-TP1）。
 *
 * 需要模型（一律 flash；真实路径——真的让智能体用 todo 工具建待办）：
 * - R13-TP1  新对话发一句「建几条待办再做事」：智能体第一条 todo create 出现时，
 *            面板**自己弹开**（全程不点能力中心），且停靠在右缘（data-panel-slot="right"，
 *            不再默认悬浮右上角）；面板里「正在进行」分组可见；
 *            回合结束后点会话区空白，面板保持展开（停靠槽点外面不缩成胶囊，
 *            最大化与否都成立——最大化时点外本来就早退）。
 *
 * 布局记忆（localStorage 的 jishu-hub.session-layout.v5）属于面板层的本地状态：
 * 用例开始时记下、清掉（保证「无记录 = 按声明默认停靠」），收尾原样写回——与其他
 * 用例「本机存储记了开合就原样还」同一规矩，不动用户其他面板的位置记忆。
 * 真机复现「不自动弹」的旧缺陷判据：开发实例上跑这条用例时开日志中心，面板类别里
 * 应出现「自动打开（工具触发）：session.todo-board」——修前这条日志一次也不会出现。
 * 测试会话留在项目里（真实路径用例同一规矩）。
 */
import { expect } from "../lib-pw.mjs";
import { findSessionFilesById, listSessions } from "./common-v0100.mjs";
import fs from "node:fs";

const PANEL = '[data-panel-id="session.todo-board"]';
const LAYOUT_KEY = "jishu-hub.session-layout.v5";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 停止钮（回合进行中的标志）。 */
const stopButton = (page) => page.locator('button[title="停止"]').first();

/** 会话落盘里有没有 todo 工具的 create 调用（判断「没弹」是不是因为智能体没建待办）。
 * 取当前项目清单里最新的一个会话（刚建的对话在最前）的落盘文件；读不到返回 null
 * （不替用例下结论）。 */
async function sessionUsedTodo(ctx) {
  try {
    await new Promise((r) => setTimeout(r, 2000)); // 落盘稍等
    const list = await listSessions(ctx);
    const id = list[0]?.id;
    if (!id) return null;
    const files = findSessionFilesById(String(id), ctx.since ?? 0);
    if (!files.length) return null;
    const text = fs.readFileSync(files[files.length - 1], "utf8");
    return /"name"\s*:\s*"todo"|"tool"\s*:\s*"todo"/.test(text) && /"action"\s*:\s*"create"/.test(text);
  } catch {
    return null; // 读不到落盘时不替用例下结论
  }
}

export const todoPanelCases = [
  {
    id: "R13-TP1",
    name: "智能体建第一条待办时面板自己弹开、停靠右缘；点会话区不缩成胶囊；「正在进行」分组可见",
    feature: "待办面板自动弹开与停靠",
    steps:
      "记下并清掉布局记忆（保证无记录）→ 新对话 → 发一句「用 todo 工具建 2 条待办再逐条做」→ 回合进行中盯面板自己弹开（不点能力中心）→ 核停靠槽位、分组 → 等回合结束 → 点会话区空白 → 核面板还在 → 截图 → 布局记忆原样写回",
    expect:
      "第一条 todo create 出现后面板自动展开（全程没碰能力中心）；面板停靠右缘（data-panel-slot=\"right\"），不是悬浮在右上角；面板里「正在进行」分组可见；点会话区空白后面板保持展开（不缩成胶囊）。智能体这轮没建待办时如实跳过（读会话落盘核对）",
    needs: "model",
    timeoutMs: 300000,
    run: async (ctx) => {
      const { app, page } = ctx;

      // ── 布局记忆：记 → 清（无记录 = 按声明默认停靠）→（收尾）原样写回 ──
      const prevLayout = await page.evaluate((k) => window.localStorage.getItem(k), LAYOUT_KEY);
      await page.evaluate((k) => window.localStorage.removeItem(k), LAYOUT_KEY);

      try {
        await app.ensureWorkspace();
        if (app.closeGuideCards) await app.closeGuideCards();
        await app.newConversation();
        ctx.state.sessionsCreated = (ctx.state.sessionsCreated ?? 0) + 1;
        ctx.since = Date.now();
        await expect(page.locator('[data-session-hub-button]').first(), "会话页的能力中心按钮").toBeVisible({ timeout: 20000 });
        const openedBefore = await page.locator(PANEL).count();
        if (openedBefore) {
          throw new Error("还没发消息面板就已经开着——布局记忆没清干净，或别的路径先展开了它，判据不成立");
        }

        // 发话：明确让它用 todo 工具建待办
        await app.send("请先用 todo 工具创建 2 条待办（比如「整理目录」「写总结」），然后逐条把它们做完。");

        // 盯面板自己弹开：回合进行中轮询；回合结束了还没弹就核对落盘定性
        let opened = false;
        const deadline = Date.now() + 150000;
        while (Date.now() < deadline) {
          if (await page.locator(PANEL).isVisible().catch(() => false)) {
            opened = true;
            break;
          }
          if (!(await stopButton(page).isVisible().catch(() => false))) {
            // 回合已结束：确认真没弹——定性是「没建待办」还是「该弹没弹」
            const used = await sessionUsedTodo(ctx);
            if (used === false) {
              ctx.skip("智能体这一轮没有调用 todo 工具建待办（落盘里无 create）——自动弹开没走到，本轮如实跳过");
            }
            if (used === true) {
              throw new Error("回合结束后面板也没有弹开（落盘里有 todo create）——「不自动弹」旧缺陷复现");
            }
            ctx.skip("回合已结束、面板没弹，且读不到会话落盘定性——本轮如实跳过");
          }
          await sleep(600);
        }
        if (!opened) throw new Error("150 秒内面板没有自己弹开（回合仍在进行）");

        // 弹开的样子：停靠右缘（确认58），面板里有「正在进行」分组
        const panel = page.locator(PANEL).first();
        await expect(panel, "面板应可见").toBeVisible();
        const slot = await panel.getAttribute("data-panel-slot");
        if (slot !== "right") {
          throw new Error(`面板弹开时的槽位是「${slot}」，应为 right（默认停靠右边侧边栏）`);
        }
        await expect(panel.getByText("正在进行"), "面板里的「正在进行」分组").toBeVisible({ timeout: 10000 });
        await ctx.shot("R13-TP1-面板自己弹开-停靠右缘");

        // 等回合收场（待办执行可能要一阵；等不了太久的部分按 busy 判据收）
        const turnDeadline = Date.now() + 180000;
        while (Date.now() < turnDeadline) {
          if (!(await stopButton(page).isVisible().catch(() => false))) break;
          await sleep(1000);
        }

        // 点会话区空白（避开面板与能力中心）——停靠面板不缩成胶囊
        await page.mouse.click(300, 400);
        await sleep(600);
        await expect(panel, "点会话区空白后面板应保持展开（停靠槽点外面不缩胶囊）").toBeVisible();
        await ctx.shot("R13-TP1-点会话区后面板还在");

        return {
          弹开: "是（回合进行中，未碰能力中心）",
          槽位: slot,
          分组: "正在进行可见",
          点外面: "保持展开",
        };
      } finally {
        // 布局记忆原样写回（原来没有就保持没有）
        if (prevLayout === null) {
          await page.evaluate((k) => window.localStorage.removeItem(k), LAYOUT_KEY).catch(() => {});
        } else {
          await page.evaluate(([k, v]) => window.localStorage.setItem(k, v), [LAYOUT_KEY, prevLayout]).catch(() => {});
        }
      }
    },
    restore: async (ctx) => {
      // 布局记忆在 run 的 finally 里已还原；这里兜底核对
      const key = await ctx.page.evaluate(() => window.localStorage.getItem("jishu-hub.session-layout.v5") === null);
      return `布局记忆核对完成（${key ? "无记录" : "已按用例开始前的值写回"}）`;
    },
  },
];
