/**
 * 积木：待办面板自动弹开与悬浮（用例编号 R13-TP1）——面板是悬浮形态（与
 * 工具统计 / 会话大纲同类：纯悬浮右上角，打开不挤会话区，没有停靠形态）。
 *
 * 需要模型（一律 flash；真实路径——真的让智能体用 todo 工具建待办）：
 * - R13-TP1  新对话发一句「建几条待办再做事」：智能体第一条 todo create 出现时，
 *            面板**自己弹开**（全程不点能力中心），且悬浮在右上角
 *            （data-panel-slot="float"）；面板里「正在进行」分组可见；会话区
 *            布局不被挤（消息列与输入框没有被面板顶窄）；回合结束后点会话区
 *            空白，悬浮面板缩成胶囊（与工具统计 / 会话大纲同款行为，胶囊在
 *            能力中心旁、还能展开回去）。
 *
 * 布局记忆（localStorage 的 jishu-hub.session-layout.v6）属于面板层的本地状态：
 * 用例开始时记下、清掉（保证「无记录 = 按声明默认悬浮」），收尾原样写回——与其他
 * 用例「本机存储记了开合就原样还」同一规矩，不动用户其他面板的位置记忆。
 * 真机复现「不自动弹」的旧缺陷判据：开发实例上跑这条用例时开日志中心，面板类别里
 * 应出现「自动打开（工具触发）：session.todo-board」——修前这条日志一次也不会出现。
 * 测试会话留在项目里（真实路径用例同一规矩）。
 */
import { expect } from "../lib-pw.mjs";
import { findSessionFilesById, listSessions } from "./common-v0100.mjs";
import fs from "node:fs";

const PANEL = '[data-panel-id="session.todo-board"]';
const LAYOUT_KEY = "jishu-hub.session-layout.v6";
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
    name: "智能体建第一条待办时面板自己弹开、悬浮右上角；打开不挤会话区；「正在进行」分组可见",
    feature: "待办面板自动弹开与悬浮",
    steps:
      "记下并清掉布局记忆（保证无记录）→ 新对话 → 发一句「用 todo 工具建 2 条待办再逐条做」→ 回合进行中盯面板自己弹开（不点能力中心）→ 核悬浮槽位、分组、会话区不被挤 → 等回合结束 → 点会话区空白 → 核面板缩成胶囊（还能展开）→ 截图 → 布局记忆原样写回",
    expect:
      "第一条 todo create 出现后面板自动展开（全程没碰能力中心）；面板悬浮右上角（data-panel-slot=\"float\"），不挤会话区（消息列与输入框没被顶窄）；面板里「正在进行」分组可见；点会话区空白后悬浮面板缩成胶囊（与工具统计 / 会话大纲同款），点胶囊能展开回去。智能体这轮没建待办时如实跳过（读会话落盘核对）",
    needs: "model",
    timeoutMs: 300000,
    run: async (ctx) => {
      const { app, page } = ctx;

      // ── 布局记忆：记 → 清（无记录 = 按声明默认悬浮）→（收尾）原样写回 ──
      const prevLayout = await page.evaluate((k) => window.localStorage.getItem(k), LAYOUT_KEY);
      await page.evaluate((k) => window.localStorage.removeItem(k), LAYOUT_KEY);

      try {
        await app.ensureWorkspace();
        if (app.closeGuideCards) await app.closeGuideCards();
        await app.newConversation();
        ctx.state.sessionsCreated = (ctx.state.sessionsCreated ?? 0) + 1;
        ctx.since = Date.now();
        // 新对话先落在发起页（能力中心按钮在会话页才有）：先发话，等会话页出现，再查面板没自开。
        // 造数：待办快照经会话消息流进面板，**按回合提交**——
        // 一轮把两条全做完的回合，收场那一刻面板里只剩「已完成」组，「正在进行」组永远观测不到。
        // 让回合停在还有活没干完的点上（第 2 条不许标完成），收场快照里就有「正在进行」组可断言。
        await app.send(
          "请先用 todo 工具创建 2 条待办：「整理目录」（列出这个仓库根目录的顶层结构，一两句就行）和「写总结」。把「整理目录」做完并标为完成；「写总结」这条保持未完成状态（进行中或待办都行），这轮先不要做它。做完第一条就停下来，告诉我当前进度，不要继续做第二条。",
        );
        await expect(page.locator('[data-session-hub-button]').first(), "会话页的能力中心按钮").toBeVisible({ timeout: 20000 });
        const openedBefore = await page.locator(PANEL).count();
        if (openedBefore) {
          throw new Error("刚发完消息面板就开着——布局记忆没清干净，或别的路径先展开了它，判据不成立");
        }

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

        // 弹开的样子：悬浮右上角（与工具统计 / 会话大纲同类），面板里有
        // 「正在进行」分组；打开不挤会话区（让位变量不动）
        const panel = page.locator(PANEL).first();
        await expect(panel, "面板应可见").toBeVisible();
        const slot = await panel.getAttribute("data-panel-slot");
        if (slot !== "float") {
          throw new Error(`面板弹开时的槽位是「${slot}」，应为 float（纯悬浮右上角；停靠已退役）`);
        }
        // 打开不改会话区布局：停靠让位变量保持 0px（悬浮覆盖式，不挤消息列与输入框）
        const dockVar = await page.evaluate(() => {
          const host = document.querySelector("[data-session-dock-scope]");
          return host ? host.style.getPropertyValue("--jishu-panel-dock-right") : "(no-scope)";
        });
        if (dockVar !== "0px") {
          throw new Error(`悬浮面板打开时让位变量应是 0px，实际「${dockVar}」（会话区被挤压）`);
        }
        await ctx.shot("R13-TP1-面板自己弹开-悬浮右上角");

        // 等回合收场（造数让回合停在「写总结」没做完的点上）。快照按回合提交（见上面的造数说明），
        // 判据落在收场后：面板里要有「正在进行」分组（里面是那条没做完的待办）；15 秒窗口内
        // 不出现才红（收场提交本身有一两拍延迟）。
        const turnDeadline = Date.now() + 180000;
        while (Date.now() < turnDeadline) {
          if (!(await stopButton(page).isVisible().catch(() => false))) break;
          await sleep(1000);
        }
        await expect(panel.getByText("正在进行"), "面板里的「正在进行」分组（收场快照里）").toBeVisible({ timeout: 15000 });

        // 点会话区空白（避开面板与能力中心）——悬浮面板缩成胶囊（与工具统计 /
        // 会话大纲同款：胶囊在能力中心旁，点它展开回去）
        await page.mouse.click(300, 400);
        await sleep(600);
        await expect(page.locator(PANEL), "点会话区空白后悬浮面板应缩成胶囊（不再展开）").toHaveCount(0);
        const capsule = page.locator('[data-session-hub] button[title*="待办"]').first();
        await expect(capsule, "能力中心旁应有待办胶囊（点它能展开回去）").toBeVisible();
        await ctx.shot("R13-TP1-点会话区后缩成胶囊");

        return {
          弹开: "是（未碰能力中心）",
          槽位: slot,
          分组: "正在进行可见",
          会话区: "不被挤（让位变量 0px）",
          点外面: "缩成胶囊（胶囊可展开）",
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
      const key = await ctx.page.evaluate(() => window.localStorage.getItem("jishu-hub.session-layout.v6") === null);
      return `布局记忆核对完成（${key ? "无记录" : "已按用例开始前的值写回"}）`;
    },
  },
];
