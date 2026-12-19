/**
 * handoff.mjs ——「跨智能体会话共享」的积木。
 *
 * 一段对话做到一半换个智能体接着做：会话头上选目标 → 在原会话上切（不新增会话、不自动发消息）→
 * 接手的智能体收到一段 hub 写的接力说明（跟在新一段的第一条消息后面，会话里不画出来）→ 会话页按分段看，
 * 别家的那几段默认收着。
 *
 * 什么在这里验、什么不在：
 * - 库、接力说明的裁剪、引擎那边的切段，在 Rust 单测里（`src-tauri/src/session_handoff/`、
 *   `command_center/tests/handoff.rs`，临时目录）；折叠 / 说明卡 / 执行历史的长相在前端单测里
 *   （`src/features/session-handoff/`）；
 * - 这里验**真实路径**：经界面切换 → 读后端（只读命令 `session_handoff_lookup` / `session_handoff_for_step` /
 *   `list_sessions`）→ 发一条消息 → 以会话落盘为准核对「接力说明跟在新一段的第一条用户消息后面、只跟这一次」。
 *
 * 前提：要模型的几条各建自己的测试会话（默认留着）。HO-2 / HO-3 另需一个装好、配好模型的第二家智能体，
 * HO-5 另需一个能给任务用的第二家执行者和已构建的 jishu-cli（一次性项目）——缺哪样如实跳过。
 * 聚合会话记在 `<hub_home>/session-handoffs.db`，是产品的数据，测试建的默认留着。现在
 * hub 不往 `<hub_home>/handoffs/` 写全文副本：接手的智能体拿到的是各家自己那份会话记录的路径。
 */

/**
 * 接力说明里「上一家那段原会话记录在哪」那一行：从登记的原文里取出来，核对文件真的在磁盘上。
 * 各家的存法不同：一个会话一个文件，或者所有会话在一个 SQLite 库里——括号里那一句是 hub 按存法加的。
 * 返回那一行的路径；对不上 → 抛错。
 */
function originalRecordOf(ctx, handoffText, label, what) {
  const line = String(handoffText)
    .split("\n")
    .find((row) => row.startsWith(`- ${label}：`));
  check(Boolean(line), `${what}：接力说明里没有「${label} 那段原会话记录在哪」这一行：${String(handoffText).slice(-500)}`);
  const path = line.slice(label.length + 3).replace(/（JSONL，每行一条记录）$|（SQLite 数据库，.*$/, "");
  check(Boolean(path) && fs.existsSync(path), `${what}：接力说明里指的原会话记录不在磁盘上：「${path}」（${line}）`);
  return path;
}
import fs from "node:fs";
import path from "node:path";
import { expect } from "../lib-pw.mjs";
import { currentProject, findSessionFilesById, hubHome } from "./common-v0100.mjs";
import {
  ccRestore, chatView, createTask, ENDED, openCommand, prepareProjects, requireModels,
  selectTask, taskRow, timeline, waitTask,
} from "./command-center.mjs";

// ── 小工具 ──

const nonce = () => String(Date.now()).slice(-6);
/** 内部提示词的标记对（与 Rust `agent/internal_prompts.rs` 的 HANDOFF_OPEN / HANDOFF_CLOSE 同一个约定）。 */
const MARKER = "<JISHU-AGENT-HANDOFF>";
const MARKER_CLOSE = "</JISHU-AGENT-HANDOFF>";
/** 内置智能体的 id（这家的一条会话一个文件，按会话号在磁盘上找得到）。 */
const BUILTIN = "jishu-self";
/** 回合进行中切换钮上的提示（zh 词典 `sessionHandoff.busyHint`）。 */
const BUSY_HINT = "正在回复，先等这一轮结束或先停止再切换";
const SWITCH_TITLE = "切换智能体";
const count = (text, part) => String(text ?? "").split(part).length - 1;
const firstLine = (e) => String(e?.message ?? e).split("\n")[0].slice(0, 300);

/** 一条断言不成立就把原因原样抛出来（后端读回来的值用这句话说清楚，不靠断言库的默认话术）。 */
const check = (ok, what) => {
  if (!ok) throw new Error(what);
};

/** 当前项目在某个智能体名下的会话清单（`list_sessions`，只读）。 */
async function sessionsOf(ctx, agentId) {
  const info = await currentProject(ctx);
  if (!info) throw new Error("读不到当前项目在项目清单里的记录（scan_projects）——没法读会话清单");
  const rows = await ctx.app.invoke("list_sessions", { agentId, encodedName: info.encoded_name }).catch(() => []);
  return Array.isArray(rows) ? rows : [];
}

const textOfMessage = (message) => {
  const content = message?.content;
  if (typeof content === "string") return content;
  return (content || []).map((block) => (block && block.type === "text" ? block.text || "" : "")).join("\n");
};

/** 读后端：这条会话是不是某个聚合会话的当前一段（只读；不是 → null）。后端读不了直接报出来，不当成「没有」。 */
async function lookup(ctx, agentId, sessionKey) {
  try {
    return await ctx.app.invoke("session_handoff_lookup", { agentId, sessionId: sessionKey });
  } catch (e) {
    throw new Error(`session_handoff_lookup 读不了（后端没编进去？）：${firstLine(e)}`);
  }
}

/**
 * 会话头的 8 位短号 → 完整会话号。会话号是按时间排的（UUID v7），同一分钟里建的两条前 8 位一模一样
 *（实测过：相邻两条用例建的会话都是 01a25adc 开头）——对上多条时取最近活跃的那条，不取清单里碰巧排第一的那条。
 */
function fullIdOfRows(rows, shortId) {
  const hits = rows.filter((row) => String(row.id).startsWith(shortId));
  if (!hits.length) return null;
  const stamp = (row) => Math.max(Number(row.last_active ?? 0) || 0, Number(row.started_at ?? 0) || 0);
  return [...hits].sort((a, b) => stamp(b) - stamp(a))[0].id;
}

/**
 * 当前智能体名下、第一段的原生会话是 nativeKey 的那个聚合会话（临时键和真实会话号都认）。
 * 切换之后界面停在目标智能体名下，从它的会话清单逐行反查最稳。
 */
async function aggregateOf(ctx, agentId, nativeKey) {
  const rows = await sessionsOf(ctx, agentId);
  // 当前一段会话号还没出来的那一行（临时键）刚切换过、排在最前面：先看它。
  const ordered = [...rows].sort((a, b) => Number(String(b.id).startsWith("pending-")) - Number(String(a.id).startsWith("pending-")));
  for (const row of ordered) {
    const found = await lookup(ctx, agentId, row.id).catch(() => null);
    if (found && found.segments && found.segments[0] && found.segments[0].session_key === nativeKey) return found;
  }
  return null;
}

const statusesOf = async (ctx) => (await ctx.app.invoke("agent_list_statuses").catch(() => [])) || [];
const installedOf = (status) => Boolean(status?.health?.installed || status?.config_dir_exists);
const labelOf = (statuses, id) => statuses.find((status) => status.id === id)?.display_name || id;

// ── 界面定位（钩子见 src/features/session-handoff/components/）──

const switcherOf = (ctx, agentId) => ctx.page.locator(`button[data-handoff-switcher="${agentId}"]`);
const menu = (ctx) => ctx.page.locator("[data-handoff-menu]");
const headerTitle = async (ctx) => ((await ctx.page.locator("[data-session-title]").first().textContent().catch(() => "")) || "").trim();
/** 消息行（同 lib-pw `awaitTurnStart` 的口径）。 */
const messageRows = (ctx) => ctx.page.locator('[data-turn-scope="main"] [data-message-index]');
/** 侧栏的会话行（同 lib-pw `listSessionTitles` 的口径）。 */
const sidebarRows = (page) => page.locator(".chat-sidebar button.flex-col.items-start");

const menuOptions = (ctx) =>
  menu(ctx)
    .locator("[data-handoff-option]")
    .evaluateAll((els) =>
      els.map((el) => ({
        id: el.getAttribute("data-handoff-option"),
        usable: el.getAttribute("data-handoff-option-usable") === "true",
        disabled: el.getAttribute("aria-disabled") === "true",
        title: el.getAttribute("title") || "",
        text: (el.textContent || "").replace(/\s+/g, " ").trim(),
      })),
    );

async function closeSwitcher(ctx) {
  await ctx.page.keyboard.press("Escape").catch(() => {});
  await expect(menu(ctx)).toHaveCount(0, { timeout: 5000 });
}

/** 打开会话头的切换菜单。这一段还在回复时切换钮是灰的——这里直接报错（置灰本身归 HO-4 验）。
 *  已经开着就不点（同一条用例里先开着看有哪些可选的、再去选，是常事——再点一下就关上了）。 */
async function openSwitcher(ctx, currentId) {
  const trigger = switcherOf(ctx, currentId);
  await expect(trigger).toBeVisible({ timeout: 15000 });
  if (await trigger.isDisabled()) {
    throw new Error(`打开切换菜单时切换钮是灰的（提示：「${await trigger.getAttribute("title")}」）——用例要先等这一段的回合结束`);
  }
  if ((await menu(ctx).count()) > 0 && (await trigger.getAttribute("aria-expanded")) === "true") return;
  await trigger.click();
  try {
    await expect(menu(ctx)).toBeVisible({ timeout: 5000 });
  } catch (error) {
    // 没出来：把那一刻的样子记下来（钮展没展开、菜单在不在 DOM 里、多大）
    const scene = await ctx.page.evaluate((id) => {
      const button = document.querySelector(`button[data-handoff-switcher="${id}"]`);
      const menus = [...document.querySelectorAll("[data-handoff-menu]")];
      return {
        灰: button?.disabled ?? null,
        展开: button?.getAttribute("aria-expanded") ?? null,
        菜单数: menus.length,
        菜单: menus.map((m) => {
          const r = m.getBoundingClientRect();
          return `${Math.round(r.width)}x${Math.round(r.height)} 选项=${m.querySelectorAll("[data-handoff-option]").length}`;
        }),
      };
    }, currentId);
    throw new Error(`点了切换钮 5 秒内菜单没出来：${JSON.stringify(scene)}｜${String(error).split("\n")[0]}`);
  }
}

/**
 * 菜单里能选的那一家里挑一个（不是当前这家）；没有就收起菜单、返回 null。
 * 先挑谁：环境变量 JISHU_HANDOFF_TARGET 里点名的（逗号隔开，按先后）优先——有的机器上某一家「装着」但起不来
 *（有的机器：Codex 的全局包早就没了、只剩一个失效的快捷方式，菜单上还列着它能选）；没点名就挑菜单里第一个能选的。
 */
async function pickTarget(ctx, currentId) {
  const options = await menuOptions(ctx);
  const usable = options.filter((option) => option.usable && option.id !== currentId);
  const preferred = String(process.env.JISHU_HANDOFF_TARGET ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  const target =
    preferred.map((id) => usable.find((option) => option.id === id)).find(Boolean) ?? usable[0] ?? null;
  if (!target) await closeSwitcher(ctx);
  return target;
}

/**
 * 经会话头切到 targetId：选它 → 当前智能体变成它 → 会话页停到新一段上。返回切换前会话头的标题。
 * 切换不发消息（这里只点菜单，不发任何东西）。
 */
async function switchTo(ctx, currentId, targetId) {
  const { page } = ctx;
  const titleBefore = await headerTitle(ctx);
  await openSwitcher(ctx, currentId);
  const option = page.locator(`[data-handoff-menu] [data-handoff-option="${targetId}"]`);
  await expect(option).toHaveAttribute("data-handoff-option-usable", "true");
  await option.click();
  await expect(menu(ctx)).toHaveCount(0, { timeout: 5000 });
  await expect.poll(() => ctx.app.chatAgentId(), { timeout: 15000 }).toBe(targetId);
  // 页面跟着换了智能体、把新一段打开之后，会话头上的切换钮写着新智能体。
  await expect(switcherOf(ctx, targetId)).toBeVisible({ timeout: 20000 });
  return titleBefore;
}

/**
 * 发一条消息并等回合结束。回合起不来 = 模型不可用 → 跳过（`primary` 是真时记进 ctx.state.modelOk，
 * 后续要模型的用例据此直接跳过；第二家智能体起不来只记在自己的标记上，不连累别的场景包）。
 */
async function sayAndWait(ctx, text, who, { primary = true } = {}) {
  const { app } = ctx;
  await app.send(text);
  const started = await app.awaitTurnStart(20000);
  if (!started) {
    if (primary) ctx.state.modelOk = false;
    else ctx.state.handoffSecondAgentOk = false;
    ctx.skip(`模型不可用：${who}发送后 20 秒内回合未启动（请检查这家智能体的模型配置 / 网络）`);
  }
  const turn = await app.waitTurn({ budgetMs: 240000 });
  check(turn.done, `${who}的回合 4 分钟没有结束`);
}

// ── 当前智能体（经输入区的智能体菜单；写法同 claude-transport.mjs 的 pickChatAgent——那边是文件内助手，不导出）──

const shownSwitchers = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("button[data-agent-switcher]")].filter((b) => b.getBoundingClientRect().height > 0).map((b) => b.getAttribute("data-agent-switcher")),
  );

async function pickChatAgent(ctx, id) {
  const { app, page } = ctx;
  const visible = await shownSwitchers(page);
  if (!visible.length) ctx.skip("会话页的输入区里找不到切换智能体的按钮");
  if (visible.length === 1 && visible[0] === id) return;
  const before = visible[0];
  await page.locator(`button[data-agent-switcher="${before}"]`).first().click();
  const option = page.locator(`button[data-agent-switcher-option="${id}"]`);
  if (!(await option.first().isVisible().catch(() => false))) {
    await app.dismiss();
    ctx.skip(`输入区的智能体菜单里没有「${id}」这一项（现在选的是 ${before}）`);
  }
  await option.first().click();
  await expect(page.locator(`button[data-agent-switcher="${id}"]`).first()).toBeVisible({ timeout: 8000 });
  await expect.poll(() => app.chatAgentId(), { timeout: 8000 }).toBe(id);
}

/** 运行前的当前智能体（整轮只记一次）。 */
async function rememberChatAgent(ctx) {
  if (!ctx.state.handoffAgentRestore) ctx.state.handoffAgentRestore = { id: await ctx.app.chatAgentId() };
  return ctx.state.handoffAgentRestore.id;
}

/**
 * restore 钩子：在一个空的新对话上把当前智能体调回运行前的那一家（不改动已经打开着的会话），读回核对。
 * 跳过类的信号在这里一律算还原失败——还原钩子里没有「跳过」这回事。
 */
async function restoreChatAgent(ctx) {
  const { app } = ctx;
  const saved = ctx.state.handoffAgentRestore;
  if (!saved || !saved.id) return `本来就是 ${await app.chatAgentId()}`;
  try {
    if ((await app.chatAgentId()) !== saved.id) {
      await app.ensureWorkspace();
      await app.newConversation();
      await pickChatAgent(ctx, saved.id);
    }
    const now = await app.chatAgentId();
    check(now === saved.id, `读回的当前智能体是 ${now}`);
    return `当前智能体停在 ${saved.id}`;
  } catch (e) {
    throw new Error(`当前智能体没调回 ${saved.id}：${firstLine(e)}`);
  }
}

/** 每块开头：回工作区、清残留、等引擎初始化的横幅过去。 */
async function enter(ctx) {
  const { app } = ctx;
  await app.ensureWorkspace();
  await app.closeGuideCards();
  await expect(ctx.page.getByText("正在初始化智能体引擎")).toBeHidden({ timeout: 120000 }).catch(() => {});
}

export const handoffCases = [
  {
    id: "HO-1",
    name: "会话头的切换入口：当前那家标「当前」不可选、没装的置灰写原因；没切换过的会话后端没有聚合会话",
    feature: "会话头的切换入口 × 聚合会话反查",
    steps: "回到工作区 → 打开当前项目里当前智能体最近的一条普通会话（后端反查为空的那一条）→ 读会话头的切换钮 → 点开逐家读候选（只读）→ 按 Esc 收起",
    expect: "切换钮上写的是当前智能体、能点；菜单里每家智能体一行：当前的不可选并标「当前」，没装的不可选并写「还没有安装」，其余能选；反查命令对这条会话返回空；收起菜单后会话没变",
    needs: "none",
    run: async (ctx) => {
      const { app, page } = ctx;
      await enter(ctx);
      const agentId = await app.chatAgentId();
      if (!agentId) ctx.skip("读不到当前聊天智能体");
      const statuses = await statusesOf(ctx);
      if (!statuses.length) ctx.skip("agent_list_statuses 读不到");
      const titles = await app.listSessionTitles(8);
      if (!titles.length) ctx.skip("当前项目里当前智能体还没有会话——先随便发一句话再来");

      // 最近的一条是聚合会话也没关系：往回找一条普通的。
      let opened = null;
      for (let i = 0; i < Math.min(titles.length, 5) && !opened; i++) {
        const row = sidebarRows(page).nth(i);
        if (!(await row.count())) break;
        await row.click();
        const deadline = Date.now() + 10000;
        let head = null;
        while (Date.now() < deadline && !head) {
          head = await app.sessionHeader();
          if (!head) await app.sleep(200);
        }
        if (!head) continue;
        const full = fullIdOfRows(await sessionsOf(ctx, agentId), head.id);
        if (!full) continue;
        if ((await lookup(ctx, agentId, full)) === null) opened = { head, full };
      }
      if (!opened) ctx.skip("当前项目最近的几条会话都是切换过智能体的聚合会话，找不到一条普通的");

      const trigger = switcherOf(ctx, agentId);
      await expect(trigger).toBeVisible({ timeout: 10000 });
      if (await trigger.isDisabled()) ctx.skip("这条会话正在回复，切换钮是灰的（置灰归 HO-4 验）");
      check(((await trigger.textContent()) || "").includes(labelOf(statuses, agentId)), `切换钮上写的不是当前智能体「${labelOf(statuses, agentId)}」`);
      await trigger.click();
      await expect(menu(ctx)).toBeVisible({ timeout: 5000 });
      const options = await menuOptions(ctx);
      check(options.length === statuses.length, `菜单里有 ${options.length} 家，智能体清单里有 ${statuses.length} 家`);
      let uninstalled = 0;
      for (const status of statuses) {
        const option = options.find((item) => item.id === status.id);
        check(Boolean(option), `菜单里没有「${status.id}」`);
        const current = status.id === agentId;
        const installed = installedOf(status);
        check(option.disabled === !(installed && !current), `「${status.id}」能不能选不对：已装 ${installed}、当前 ${current}、菜单里不可选 ${option.disabled}`);
        check(option.usable === (installed && !current), `「${status.id}」的 data-handoff-option-usable 不对：${option.usable}`);
        if (current) check(option.text.includes("当前"), `当前这一家（${status.id}）没标「当前」：${option.text}`);
        if (!installed) {
          uninstalled += 1;
          check(option.text.includes("还没有安装") && option.title === "还没有安装", `没装的「${status.id}」没写原因：${option.text} / ${option.title}`);
        }
        // 装了、也不是当前，却不能选：只能是「任务里不能用」（这一条是任务的步骤会话时）。
        if (installed && !current && !option.usable) check(option.text.includes("任务里不能用"), `「${status.id}」装了却不能选，又没写原因：${option.text}`);
      }
      if (!uninstalled) ctx.warn("这台机器上的智能体都装着：「没装的置灰写原因」这一条没验到");

      check((await lookup(ctx, agentId, opened.full)) === null, "没切换过的会话，后端反查却读到了聚合会话");
      await ctx.shot("HO1-切换菜单");
      await closeSwitcher(ctx);
      check((await app.sessionHeader())?.id === opened.head.id, "收起菜单后会话变了");
      return { 会话: opened.full.slice(0, 8), 候选: options.map((option) => `${option.id}${option.disabled ? "（不可选）" : ""}`), 没装的: uninstalled };
    },
  },

  {
    id: "HO-2",
    name: "在原会话上切换：界面当场换到新一段、不自动发消息；新一段的第一条消息带着接力说明",
    feature: "会话头切换入口 × 聚合会话 × 说明卡 × 会话列表归属",
    steps: "新对话里发一条、等回合结束 → 会话头上选另一家能用的智能体 → 读界面和后端 → 在新一段里发一条、等回合结束 → 读界面、后端和接力说明里指的原会话记录 → 点组头展开 / 收起",
    expect: "切换后当前智能体是目标那家、会话头的标题不变、上一家那段收着（组头写着它、几轮、起止时间）、输入框是空的、没有回合在跑；后端两段：第二段会话号待定、接力说明只登记没发送，里面写着上一家那段原会话记录的路径、文件真在磁盘上（hub 不另抄全文）；原智能体名下不再单列这条会话。新一段发完第一条：第二段有了真实会话号、接力说明不再待发；会话里在第一条用户消息上方有一张说明卡（收起时一行「已从 A 切到 B · 时间」，点开是那次发的原文），会话内容里不出现内部提示词；当前智能体名下那一行跨段带着上一家的消息；展开组头看得到上一家的消息、再点收起",
    needs: "model",
    timeoutMs: 600000,
    restore: restoreChatAgent,
    // 判别线：切换后输入框被自动发了消息 / 后端第二段的 handoff_pending 在第一条发出后还是真 / 说明卡不在第一条用户消息上方 / 界面出现 <JISHU-AGENT-HANDOFF> —— 会红
    run: async (ctx) => {
      const { app, page } = ctx;
      await enter(ctx);
      if (ctx.state.modelOk === false) ctx.skip("模型不可用（本轮已判定）");
      if (ctx.state.handoffSecondAgentOk === false) ctx.skip("第二家智能体的模型不可用（本轮已判定）");
      const agentA = await rememberChatAgent(ctx);
      const statuses = await statusesOf(ctx);
      const labelA = labelOf(statuses, agentA);
      const m1 = `e2e-HO2-${nonce()} 帮我看一下这个项目的登录功能，先只回复两个字：收到`;

      await app.newConversation();
      await sayAndWait(ctx, m1, "切换前");
      await app.waitSessionResolved(30000);
      const head = await app.sessionHeader();
      check(Boolean(head?.id), "发出第一条消息后会话头上读不到会话号");
      const sessionA = fullIdOfRows(await sessionsOf(ctx, agentA), head.id);
      check(Boolean(sessionA), `当前智能体名下的会话清单里没有会话号以 ${head.id} 开头的那一条`);
      check((await sessionsOf(ctx, agentA)).some((row) => row.id === sessionA), "切换之前这条会话就列在当前智能体名下（前提）");

      // 选目标：菜单里能选的第一家。
      await openSwitcher(ctx, agentA);
      const target = await pickTarget(ctx, agentA);
      if (!target) {
        ctx.skip(
          `切换菜单里除了当前这家没有能选的（要有另一个装好的智能体；现在：${(await statusesOf(ctx)).map((status) => `${status.id}${installedOf(status) ? "" : "（没装）"}`).join("、") || "读不到"}）`,
        );
      }
      const agentB = target.id;
      const labelB = labelOf(statuses, agentB);
      const sessionsBBefore = (await sessionsOf(ctx, agentB)).map((row) => row.id);

      const title = await switchTo(ctx, agentA, agentB);
      // 界面当场变：上一家那段收着；标题不变；没有自动发消息。
      const group0 = page.locator('[data-handoff-group="0"]');
      await expect(group0).toHaveAttribute("data-handoff-collapsed", "true", { timeout: 20000 });
      await expect(group0).toContainText(labelA);
      await expect(group0.locator("[data-handoff-group-meta]")).toHaveText(/· \d+ 轮 · \d{2}:\d{2} – \d{2}:\d{2}/, { timeout: 10000 });
      check((await headerTitle(ctx)) === title, `切换后会话头的标题变了：切换前「${title}」、现在「${await headerTitle(ctx)}」（标题一个）`);
      await expect(messageRows(ctx).filter({ hasText: m1.slice(0, 14) })).toHaveCount(0);
      await expect(page.locator("[data-handoff-card]")).toHaveCount(0); // 说明卡等新一段的第一条正要发出时才画
      await expect(app.composer()).toHaveValue("");
      check(!(await app.turnActive()), "切换之后有回合在跑——切换不该自动发任何消息");

      // 后端：两段，第二段会话号待定、接力说明只登记没发送。hub 不另抄全文——库里没有记录文件，
      // 接手的智能体拿到的是上一家自己那份会话记录的路径，文件真在磁盘上。
      const created = await aggregateOf(ctx, agentB, sessionA);
      check(Boolean(created), "切换之后后端找不到这个聚合会话（目标智能体名下按第一段的原生会话反查）");
      check(created.segments.length === 2, `切换后聚合会话里有 ${created.segments.length} 段（应当 2 段）`);
      check(created.current_agent_id === agentB, `聚合会话的当前智能体是 ${created.current_agent_id}（应当 ${agentB}）`);
      const first = created.segments[0];
      const second = created.segments[1];
      check(first.agent_id === agentA && first.session_key === sessionA, `第一段不是切换前那家：${first.agent_id} / ${first.session_key}`);
      check(first.pending === false && first.end_at !== null, "上一家那一段没收尾（缺结束时刻）");
      check(second.agent_id === agentB && second.switched_from === agentA, `第二段：${second.agent_id}（从 ${second.switched_from} 切过来）`);
      check(second.pending === true, `新一段的会话号不该这么早出来：${second.session_key}`);
      check(second.handoff_pending === true, "接力说明应当只登记、没发送（handoff_pending）");
      check(String(second.handoff_text).includes("【接力说明】") && String(second.handoff_text).includes(m1.slice(0, 14)), "登记的接力说明里没有「切换前用户说过的话」");
      check(!second.record_path && !second.record_chars, `hub 又另抄了一份全文记录：${second.record_path}`);
      const original = originalRecordOf(ctx, second.handoff_text, labelA, "切换后");
      const handoffsDir = path.join(hubHome(), "handoffs");
      check(!fs.existsSync(handoffsDir) || fs.readdirSync(handoffsDir).every((name) => !name.startsWith(created.id)), "hub 数据目录下出现了这次切换的全文记录");
      // 上一家是内置智能体时，接力说明指的就是它这条会话自己的记录文件（按会话号在磁盘上找得到的那一个）。
      if (agentA === BUILTIN) {
        const mine = findSessionFilesById(sessionA, 0)[0];
        check(Boolean(mine) && path.resolve(mine) === path.resolve(original), `接力说明指的不是上一家这条会话自己的记录文件：${original} / ${mine}`);
      }
      // 会话列表归属：只列在目标那家名下（会话号没出来也占一行），原来那家名下不再单列。
      const pendingRow = (await sessionsOf(ctx, agentB)).find((row) => row.id === second.session_key);
      check(Boolean(pendingRow), "目标智能体名下没有列出这个聚合会话（当前一段的会话号还没出来，应当占一行）");
      check(!(await sessionsOf(ctx, agentA)).some((row) => row.id === sessionA), "上一家名下还单列着这条会话");
      await ctx.shot("HO2-切换后");

      // 新一段里发第一条：接力说明跟在它后面发出去。
      const m2 = `e2e-HO2-${nonce()} 接着上一位的做：只回复两个字：好的`;
      await app.send(m2);
      const started = await app.awaitTurnStart(20000);
      if (!started) {
        ctx.state.handoffSecondAgentOk = false;
        ctx.skip(`模型不可用：「${labelB}」发送后 20 秒内回合未启动（请检查这家智能体的模型配置 / 网络）`);
      }
      // 流式期间：说明卡画在正要发出的那条消息上方（回合很短时这里可能已经收场，只记不断）。
      const cardWhileStreaming = (await page.locator("[data-handoff-card]").count().catch(() => 0)) > 0;
      const turn = await app.waitTurn({ budgetMs: 240000 });
      check(turn.done, `「${labelB}」的回合 4 分钟没有结束`);

      // 这一家的引擎根本没起来时（如：全局包没了、只剩失效的快捷方式，菜单上还列着它能选），
      // 回合起来了又马上收场、会话号一直解析不出来，界面上那句话是引擎的报错原文。这是环境不具备，不是跨智能体切换的行为
      // 错了——如实跳过，要用 JISHU_HANDOFF_TARGET 指名另一家。会话号没出来、界面上却不是报错的，照旧算失败。
      let shortB = null;
      try {
        shortB = await app.waitSessionResolved(30000);
      } catch (e) {
        // 界面上那句话：回合收场之后的报错不在回放的消息列表里也在回合范围里，整页是最后的兜底
        const scopes = page.locator("[data-turn-scope]");
        const said = (((await scopes.count()) ? await scopes.last().textContent().catch(() => "") : "") || (await page.locator("body").textContent().catch(() => "")) || "")
          .replace(/\s+/g, " ")
          .trim();
        const engineFailed = /(app-server|stderr ---|connection loop|exited with|Error:|MODULE_NOT_FOUND|没能启动|起不来|启动失败)/i.test(said);
        if (!engineFailed) throw e;
        ctx.state.handoffSecondAgentOk = false;
        ctx.skip(`「${labelB}」的引擎在这台机器上起不来（${firstLine(e)}）：${said.slice(0, 160)}`);
      }
      const sessionB = fullIdOfRows(await sessionsOf(ctx, agentB), shortB);
      check(Boolean(sessionB), `目标智能体名下的会话清单里没有会话号以 ${shortB} 开头的那一条`);
      const aggregate = (await lookup(ctx, agentB, second.session_key).catch(() => null)) ?? (await lookup(ctx, agentB, sessionB).catch(() => null));
      check(Boolean(aggregate), "新一段发了第一条之后读不到这个聚合会话");
      check(aggregate.segments.length === 2, `聚合会话里有 ${aggregate.segments.length} 段（应当 2 段）`);
      const sent = aggregate.segments[1];
      check(sent.session_key === sessionB, `第二段的会话号是 ${sent.session_key}，会话头上是 ${sessionB}`);
      check(sent.pending === false && sent.handoff_pending === false, "第一条发出之后接力说明不该再待发");
      check(sent.carried_user_ordinal === 0, `接力说明挂在第二段的第 ${Number(sent.carried_user_ordinal) + 1} 条用户消息上（应当第 1 条）`);
      check(sent.turns === 1, `第二段算出来 ${sent.turns} 轮（应当 1 轮）`);
      check(!sent.record_path && !sent.record_chars, "第一条发出之后 hub 另抄了一份全文记录");
      originalRecordOf(ctx, sent.handoff_text, labelA, "第一条发出之后");

      // 界面：说明卡在新一段第一条用户消息的上方、第一段组头的下方；收着的时候会话里没有接力说明。
      const card = page.locator('[data-handoff-card="1"]');
      await expect(card).toBeVisible({ timeout: 15000 });
      const line = ((await card.locator("[data-handoff-card-line]").textContent()) || "").trim();
      check(/^已从 .+ 切到 .+ · \d{2}:\d{2}$/.test(line), `说明卡那一行不是「已从 A 切到 B · 时间」：${line}`);
      check(line.includes(labelA) && line.includes(labelB), `说明卡那一行没写全两家：${line}`);
      const layout = await page.evaluate((needle) => {
        const card = document.querySelector('[data-handoff-card="1"]');
        const group = document.querySelector('[data-handoff-group="0"]');
        const mine = [...document.querySelectorAll('[data-turn-scope="main"] [data-message-index]')].find((row) => (row.textContent || "").includes(needle));
        const above = (a, b) => Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));
        return { card: Boolean(card), group: Boolean(group), mine: Boolean(mine), cardAboveMine: above(card, mine), groupAboveCard: above(group, card) };
      }, m2.slice(0, 14));
      check(layout.cardAboveMine && layout.groupAboveCard, `说明卡的位置不对（应当在第二段第一条用户消息上方、第一段组头下方）：${JSON.stringify(layout)}`);
      const shown = await page.evaluate(() => document.body.textContent || "");
      check(!shown.includes(MARKER), "界面上出现了内部提示词的标记");
      // 点开是那一次发的原文，里面带着上一家那段原会话记录的路径；hub 不另抄全文，所以没有「打开会话记录文件
      // 所在位置」那一行（只有这一版之前切换过的旧分段才有）。
      await card.locator("[data-handoff-card-toggle]").click();
      await expect(card.locator("[data-handoff-card-content]")).toBeVisible({ timeout: 5000 });
      const content = ((await card.locator("[data-handoff-card-content]").textContent()) || "").trim();
      check(content === String(sent.handoff_text).trim(), "点开说明卡看到的不是后端登记的那段原文");
      check(content.includes("接力说明") && content.includes(labelA), "说明卡的原文里没有「从哪家切过来」");
      check(content.includes(original), "说明卡的原文里没有上一家那段原会话记录的路径");
      check((await card.locator("[data-handoff-reveal-record]").count()) === 0, "hub 不另抄全文：说明卡上不该再有「打开会话记录文件所在位置」");
      await ctx.shot("HO2-说明卡点开");
      await card.locator("[data-handoff-card-toggle]").click();
      await expect(card.locator("[data-handoff-card-content]")).toHaveCount(0, { timeout: 5000 });

      // 展开上一家那段：它的消息出现；再点收起。
      const rowsBefore = await messageRows(ctx).count();
      await page.locator('[data-handoff-toggle="0"]').click();
      await expect(group0).toHaveAttribute("data-handoff-collapsed", "false", { timeout: 5000 });
      await expect(messageRows(ctx).filter({ hasText: m1.slice(0, 14) })).toHaveCount(1, { timeout: 10000 });
      check((await messageRows(ctx).count()) > rowsBefore, "展开之后消息行没有变多");
      await ctx.shot("HO2-展开上一家那段");
      await page.locator('[data-handoff-toggle="0"]').click();
      await expect(group0).toHaveAttribute("data-handoff-collapsed", "true", { timeout: 5000 });
      await expect(messageRows(ctx).filter({ hasText: m1.slice(0, 14) })).toHaveCount(0, { timeout: 10000 });

      // 会话列表归属：上一家名下没有；当前这家名下那一行跨段（侧栏搜索靠它搜到上一家那段）、标题一个。
      check(!(await sessionsOf(ctx, agentA)).some((row) => row.id === sessionA), "上一家名下还单列着这条会话（应当只列在当前智能体名下）");
      const rowB = (await sessionsOf(ctx, agentB)).find((row) => row.id === sessionB);
      check(Boolean(rowB), "当前智能体名下找不到它这一段的原生会话那一行");
      const joined = (rowB.messages || []).map(textOfMessage).join("\n");
      check(joined.includes(m1.slice(0, 14)) && joined.includes(m2.slice(0, 14)), "当前智能体名下那一行的消息没有跨段");
      check(!joined.includes(MARKER), "会话清单里的消息带着内部提示词的标记");
      check(!title || rowB.display_name === title, `那一行的标题是「${rowB.display_name}」，会话头上是「${title}」（标题一个）`);
      return {
        聚合会话: aggregate.id.slice(0, 8),
        "A → B": `${labelA} → ${labelB}`,
        上一家那段的原会话记录: original,
        另抄的全文记录: "没有",
        流式中说明卡: cardWhileStreaming ? "画出来了" : "没赶上（回合短）",
        展开前后的消息行: `${rowsBefore} → ${await messageRows(ctx).count()}`,
        "B 名下原有的会话数": sessionsBBefore.length,
      };
    },
  },

  {
    id: "HO-3",
    name: "切回之前用过的智能体：接着它原来那段聊，说明卡写「切回」，接力说明写它不在的这段时间",
    feature: "聚合会话 × 切回 × 会话落盘",
    steps: "在内置智能体的新对话里发一条 → 切到另一家、在它那一段发一条 → 再切回内置智能体（菜单里它标着「之前用过」）→ 读界面和后端 → 再发一条、等回合结束 → 读后端和这一条的落盘",
    expect: "切回去之后会话头还是原来那条会话的号、标题不变、前面两段都收着；后端三段：第三段接着内置智能体原来的会话、从它上一段结束的地方算起、接力说明待发、内容是「你不在的这段时间里」的事（带切回来之前那家的话），不含它自己做过的那段；发完一条：这一条用户消息后面跟着接力说明，且整份落盘里只有这一条带；界面上第三段的说明卡写「已从 B 切回 A · 时间」",
    needs: "model",
    timeoutMs: 900000,
    restore: restoreChatAgent,
    // 判别线：切回去之后会话头的会话号变了 / 落盘里带标记的用户消息不止一条 / 切换前发的那条也带了标记 / 第三段的说明卡写的是「切到」不是「切回」 —— 会红
    run: async (ctx) => {
      const { app, page } = ctx;
      await enter(ctx);
      if (ctx.state.modelOk === false) ctx.skip("模型不可用（本轮已判定）");
      if (ctx.state.handoffSecondAgentOk === false) ctx.skip("第二家智能体的模型不可用（本轮已判定）");
      await rememberChatAgent(ctx);
      // 第一家一律用内置智能体：它的会话落盘在 ~/.jishu-agent 下，ctx.truth 读得到。
      const agentA = "jishu-self";
      const statuses = await statusesOf(ctx);
      const labelA = labelOf(statuses, agentA);
      const m1 = `e2e-HO3-${nonce()} 我在做一个注册页，先只回复两个字：收到`;

      await app.newConversation();
      await pickChatAgent(ctx, agentA);
      await sayAndWait(ctx, m1, "切走前");
      await app.waitSessionResolved(30000);
      const shortA = (await app.sessionHeader())?.id ?? "";
      check(/^[0-9a-f]{8}$/.test(shortA), `会话头上的会话号读不出来：「${shortA}」`);
      const sessionA = fullIdOfRows(await sessionsOf(ctx, agentA), shortA);
      check(Boolean(sessionA), `内置智能体名下的会话清单里没有会话号以 ${shortA} 开头的那一条`);

      await openSwitcher(ctx, agentA);
      const target = await pickTarget(ctx, agentA);
      if (!target) {
        ctx.skip(
          `切换菜单里除了当前这家没有能选的（要有另一个装好的智能体；现在：${(await statusesOf(ctx)).map((status) => `${status.id}${installedOf(status) ? "" : "（没装）"}`).join("、") || "读不到"}）`,
        );
      }
      const agentB = target.id;
      const labelB = labelOf(statuses, agentB);
      const title = await switchTo(ctx, agentA, agentB);
      const m2 = `e2e-HO3-${nonce()} 我不在的时候请先只回复两个字：好的`;
      await sayAndWait(ctx, m2, `「${labelB}」那一段`, { primary: false });
      await app.waitSessionResolved(30000);

      // 切回：菜单里它标着「之前用过」。
      await openSwitcher(ctx, agentB);
      const optionA = page.locator(`[data-handoff-menu] [data-handoff-option="${agentA}"]`);
      await expect(optionA).toHaveAttribute("data-handoff-option-usable", "true");
      check(((await optionA.textContent()) || "").includes("之前用过"), `切回之前菜单里「${labelA}」没标「之前用过」：${await optionA.textContent()}`);
      await optionA.click();
      await expect(menu(ctx)).toHaveCount(0, { timeout: 5000 });
      await expect.poll(() => app.chatAgentId(), { timeout: 15000 }).toBe(agentA);
      await expect.poll(async () => (await app.sessionHeader())?.id, { timeout: 30000 }).toBe(shortA);
      await expect(page.locator('[data-handoff-group="0"][data-handoff-collapsed="true"]')).toBeVisible({ timeout: 20000 });
      await expect(page.locator('[data-handoff-group="1"][data-handoff-collapsed="true"]')).toBeVisible();
      check((await headerTitle(ctx)) === title, `切回去之后会话头的标题变了：${await headerTitle(ctx)}`);

      const before = await aggregateOf(ctx, agentA, sessionA);
      check(Boolean(before), "切回去之后后端找不到这个聚合会话");
      check(before.segments.length === 3, `聚合会话里有 ${before.segments.length} 段（应当 3 段）`);
      const [seg0, seg1, back] = before.segments;
      check(seg1.agent_id === agentB && seg1.end_at !== null, `中间那一段不是「${labelB}」或者没收尾`);
      check(back.agent_id === agentA && back.session_key === sessionA && back.pending === false, `切回去这一段没有接着原来的会话：${back.agent_id} / ${back.session_key}`);
      check(back.start_index === seg0.end_index, `切回去这一段从第 ${back.start_index} 条开始，它上一段到第 ${seg0.end_index} 条`);
      check(back.switched_from === agentB, `第三段记的「从谁切过来」是 ${back.switched_from}`);
      check(back.handoff_pending === true, "切回去的接力说明应当待发");
      const promptBack = String(back.handoff_text);
      check(promptBack.includes("你不在的这段时间里") && promptBack.includes(labelB), `切回去的接力说明不是「它不在的这段时间」的说法：${promptBack.slice(0, 80)}`);
      check(promptBack.includes(m2.slice(0, 14)), "切回去的接力说明里没有它不在的时候用户说的话");
      check(!promptBack.includes(m1.slice(0, 14)), "它自己之前做过的那段又被交给它了");
      check(!promptBack.includes("这是重做"), "普通会话的接力说明里出现了重做的说法");
      // 切回时只把「它不在的这段时间」那一段（B 的）原会话记录的路径交给它——自己那段不列，hub 不另抄全文。
      const originalBack = originalRecordOf(ctx, promptBack, labelB, "切回去之后");
      check(!promptBack.split("\n").some((row) => row.startsWith(`- ${labelA}：`)), "切回去的接力说明里又把它自己那段原会话记录列了一遍");
      const ownFile = findSessionFilesById(sessionA, 0)[0];
      check(Boolean(ownFile) && !promptBack.includes(ownFile), "切回去的接力说明里出现了它自己那条会话的记录文件的路径");
      check(!back.record_path && !back.record_chars, "切回去那一刻 hub 另抄了一份全文记录");
      await ctx.shot("HO3-切回后");

      // 切回去之后发的第一条：接力说明跟在它后面，而且只跟这一条。
      const m3 = `e2e-HO3-${nonce()} 我回来了，请只回复两个字：继续`;
      await sayAndWait(ctx, m3, "切回后");
      const after = await aggregateOf(ctx, agentA, sessionA);
      check(Boolean(after) && after.segments.length === 3, "发完之后聚合会话的段数变了");
      const sent = after.segments[2];
      check(sent.handoff_pending === false, "切回去的第一条发出之后接力说明不该再待发");
      check(sent.carried_user_ordinal === 0, `接力说明挂在第三段的第 ${Number(sent.carried_user_ordinal) + 1} 条用户消息上（应当第 1 条）`);
      check(sent.turns === 1, `第三段算出来 ${sent.turns} 轮（应当 1 轮）`);

      const truth = await ctx.truth(ctx.since, [m3.slice(0, 14)]);
      check(Boolean(truth), "没找到这条会话的落盘文件");
      const carriers = truth.rawUsers.filter((raw) => raw.includes(MARKER));
      check(carriers.length === 1, `落盘里带着内部提示词标记的用户消息有 ${carriers.length} 条（应当只有切回去之后的第一条）`);
      const carrier = String(carriers[0]);
      check(carrier.includes(m3.slice(0, 14)) && carrier.includes("你不在的这段时间里"), "带标记的那条不是切回去之后发的那条，或者里面没有接力说明");
      check(carrier.trim().endsWith(MARKER_CLOSE), "接力说明没有收尾标记");
      check(carrier.indexOf(m3.slice(0, 14)) < carrier.indexOf(MARKER), "接力说明没跟在用户那条消息的后面");
      check(truth.rawUsers.some((raw) => raw.includes(m1.slice(0, 14)) && !raw.includes(MARKER)), "切走之前发的那条消息也带了标记");
      check(truth.users.some((text) => text.startsWith(m3.slice(0, 14)) && !text.includes("接力说明")), "剥掉注入块之后那条消息不只剩用户自己说的话");
      const files = findSessionFilesById(sessionA, ctx.since);
      check(files.length > 0, `按会话号 ${shortA} 找不到落盘文件`);
      const rawFile = fs.readFileSync(files[0], "utf8");
      const opens = count(rawFile, MARKER);
      const closes = count(rawFile, MARKER_CLOSE);
      check(opens === 1 && closes === 1, `整份落盘文件里标记出现：开头 ${opens} 次、收尾 ${closes} 次（应当各 1 次）`);

      // 界面：第三段的说明卡写「切回」；点开是「它不在的这段时间」。
      const card = page.locator('[data-handoff-card="2"]');
      await expect(card).toBeVisible({ timeout: 15000 });
      const line = ((await card.locator("[data-handoff-card-line]").textContent()) || "").trim();
      check(/^已从 .+ 切回 .+ · \d{2}:\d{2}$/.test(line), `第三段的说明卡不是「已从 B 切回 A · 时间」：${line}`);
      check(line.includes(labelA) && line.includes(labelB), `说明卡那一行没写全两家：${line}`);
      await card.locator("[data-handoff-card-toggle]").click();
      await expect(card.locator("[data-handoff-card-content]")).toBeVisible({ timeout: 5000 });
      check(((await card.locator("[data-handoff-card-content]").textContent()) || "").includes("你不在的这段时间里"), "说明卡点开不是「它不在的这段时间」的原文");
      await ctx.shot("HO3-切回的说明卡");
      return {
        会话: shortA,
        "A → B → A": `${labelA} → ${labelB} → ${labelA}`,
        段数: after.segments.length,
        第三段起始下标: `${back.start_index}（上一段到 ${seg0.end_index}）`,
        "切回时交给它的原会话记录": originalBack,
        带标记的用户消息: carriers.length,
        "整份文件里标记": `开头 ${opens} 次、收尾 ${closes} 次`,
        落盘文件: files[0] ? files[0].split(/[\\/]/).pop() : "",
      };
    },
  },

  {
    id: "HO-4",
    name: "这一段还在回复时切换钮置灰、点了不开菜单，后端也拒绝；回合结束恢复",
    feature: "会话头的切换入口 × 后端的忙碌检查",
    steps: "新对话里发一条要数很久的消息 → 回合进行中读会话头的切换钮、点一下、直接调切换命令 → 等回合结束 → 再读、点开菜单、按 Esc",
    expect: "回合进行中：切换钮灰的、提示是「正在回复，先等这一轮结束或先停止再切换」，点了菜单不开，直接调切换命令后端回 HANDOFF_BUSY；回合结束：切换钮恢复、提示回到「切换智能体」、菜单点得开",
    needs: "model",
    timeoutMs: 600000,
    restore: restoreChatAgent,
    // 判别线：回合进行中切换钮是亮的 / 菜单点得开 / 直接调切换命令没有回 HANDOFF_BUSY（测试会话被切走了） —— 会红
    run: async (ctx) => {
      const { app } = ctx;
      await enter(ctx);
      if (ctx.state.modelOk === false) ctx.skip("模型不可用（本轮已判定）");
      const agentId = await rememberChatAgent(ctx);
      await app.newConversation();
      const m1 = `e2e-HO4-${nonce()} 请从 1 数到 150，每个数字单独占一行，只输出数字，不要输出任何别的内容。`;
      await app.send(m1);
      const started = await app.awaitTurnStart(20000);
      if (!started) {
        ctx.state.modelOk = false;
        ctx.skip("模型不可用：发送后 20 秒内回合未启动（请检查模型配置 / 网络）");
      }

      const trigger = switcherOf(ctx, agentId);
      await expect(trigger).toBeVisible({ timeout: 10000 });
      const disabledMidTurn = await trigger.isDisabled().catch(() => null);
      check(disabledMidTurn !== null, "回合进行中读不到会话头的切换钮");
      if (disabledMidTurn === false) {
        // 模型几秒就答完了，没赶上置灰的那一窗：先等回合收场再跳过，别把这条留给下一条用例。
        await app.waitTurn({ budgetMs: 240000 });
        ctx.skip("回合太短（模型几秒就答完了），没赶上切换钮置灰的那一窗——换个慢一点的模型或加长要数到的数再跑");
      }
      check((await trigger.getAttribute("title")) === BUSY_HINT, `回合进行中切换钮上的提示是「${await trigger.getAttribute("title")}」`);
      // 点了也不开菜单（置灰的钮不响应点击）。
      await trigger.click({ force: true, timeout: 2000 }).catch(() => {});
      check((await menu(ctx).count()) === 0, "回合进行中切换菜单点开了");

      // 后端也挡：直接调切换命令，只接受被拒绝这一种结果。
      const other = (await statusesOf(ctx)).find((status) => status.id !== agentId && installedOf(status));
      let sessionId = null;
      for (let i = 0; i < 50 && !sessionId; i++) {
        const idText = await app.headerIdText();
        if (/^[0-9a-f]{8}$/.test(idText)) sessionId = fullIdOfRows(await sessionsOf(ctx, agentId), idText);
        if (sessionId || !(await app.turnActive())) break;
        await app.sleep(200);
      }
      let backend = "没验（回合先结束了，会话号还没出来）";
      if (sessionId && (await app.turnActive())) {
        if (!other) ctx.warn("没有第二个装好的智能体：后端「回合进行中拒绝切换」这一条没验到");
        else {
          const info = await currentProject(ctx);
          const outcome = await app
            .invoke("session_handoff_switch", {
              handoffId: null,
              agentId,
              sessionId,
              targetAgentId: other.id,
              projectPath: info.path,
              projectEncoded: info.encoded_name,
              title: null,
              reason: null,
            })
            .then(() => null, (e) => firstLine(e));
          // 驱动库经 page.evaluate 调命令，报错文字前面带着「page.evaluate: 」——按「里面有没有这个前缀」认
          check(outcome !== null && outcome.includes("HANDOFF_BUSY:"), `回合进行中直接调切换命令，后端的回答是：${outcome ?? "切换成功了（不该）"}`);
          backend = outcome;
        }
      }
      await ctx.shot("HO4-回合中置灰");

      const turn = await app.waitTurn({ budgetMs: 300000 });
      check(turn.done, "回合 5 分钟没有结束");
      await expect(trigger).toBeEnabled({ timeout: 20000 });
      check((await trigger.getAttribute("title")) === SWITCH_TITLE, `回合结束后切换钮上的提示是「${await trigger.getAttribute("title")}」`);
      await trigger.click();
      await expect(menu(ctx)).toBeVisible({ timeout: 5000 });
      await closeSwitcher(ctx);
      // 这条会话没被切走：反查还是空。
      const settled = await app.waitSessionResolved(30000);
      const full = fullIdOfRows(await sessionsOf(ctx, agentId), settled);
      check(Boolean(full) && (await lookup(ctx, agentId, full)) === null, "回合进行中的切换没有真的被挡住：这条会话成了聚合会话");
      return { 会话: String(full).slice(0, 8), 回合毫秒: turn.ms, 后端的回答: backend };
    },
  },

  {
    id: "HO-5",
    name: "看板上「换执行者重做」：在步骤会话上切段，执行历史记两回、方案卡片写「之前：A」、新执行者收到带着不满意之处的重做说明",
    feature: "看板步骤卡 × 换执行者重做 × 执行历史 × 方案卡片",
    steps: "一次性项目里经表单建一个一步的小任务并跑完 → 看板上这一步点「换执行者重做」→ 选另一个执行者、写一句不满意的地方 → 确认 → 等任务再跑完 → 读后端（这一步的聚合会话、时间线）→ 读步骤卡的执行历史、方案卡片的「之前：A」→ 点「查看会话」进步骤会话",
    expect: "确认后这一步回到执行中、换那家执行者重做；后端：这一步有了聚合会话（来源是这一步、原执行者那段已收尾、最后一段是新执行者）、时间线上有「换执行者重做」、给新执行者的那段说明带着任务目标 / 这一步的指令 / 不满意的地方、并且已经发出去了；步骤卡上「第 2 次 · B」，执行历史里「第 1 次 · A · …（被替换）」；方案卡片这一步写着「之前：A」；进步骤会话：原执行者那段收着",
    needs: "model",
    timeoutMs: 1500000,
    restore: async (ctx) => {
      const agent = await restoreChatAgent(ctx);
      const out = await ccRestore(ctx);
      return { ...out, 当前智能体: agent };
    },
    // 判别线：确认之后这一步没有再跑 / 后端没有这一步的聚合会话或者来源不是这一步 / 给新执行者的说明里没有不满意的地方 / 步骤卡没有执行历史 / 方案卡片没有「之前：A」 —— 会红
    run: async (ctx) => {
      const { app, page } = ctx;
      await enter(ctx);
      if (ctx.state.modelOk === false) ctx.skip("模型不可用（本轮已判定）");
      await rememberChatAgent(ctx);
      const agents = (await app.invoke("command_center_agents").catch(() => null)) || [];
      const usable = agents.filter((agent) => agent.usable);
      if (usable.length < 2) ctx.skip(`能给任务用的执行者只有 ${usable.length} 家（${usable.map((agent) => agent.label).join("、") || "没有"}）——换不了执行者`);
      const executorA = usable.find((agent) => agent.id === "jishu-self");
      if (!executorA) ctx.skip("内置智能体不能给这个任务当执行者——这一条按内置智能体当原执行者写的");
      const executorB = usable.find((agent) => agent.id !== executorA.id);
      // 要模型的真实路径：分派者的模型候选读得到才往下走（等表单读完、分派者选内置智能体之后再读，
      // 不把「还没读到」当成「没配」——回归里这一条这么被跳过过一次）。
      await requireModels(ctx);

      const [p] = await prepareProjects(ctx, "e2e-ho5-");
      const tag = nonce();
      const task = await createTask(ctx, {
        goal: `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。在项目根目录创建 ho-demo.txt，文件内容只有一行：hello-${tag}。不要创建其它文件。`,
        scope: [p.name],
        tier: "全托管",
        start: true,
        executorAgent: executorA.id,
      });
      const first = await waitTask(ctx, task.id, (detail) => ENDED.includes(detail.task.status), { budgetMs: 900000 });
      if (first.detail.task.status !== "done") throw new Error(`第一次没有跑完（状态 ${first.detail.task.status}）：${timeline(first.detail)}`);
      const step = [...first.detail.steps].sort((a, b) => (a.position ?? 0) - (b.position ?? 0)).find((item) => item.status === "completed");
      check(Boolean(step), `任务做完了却没有已完成的步骤：${timeline(first.detail)}`);
      if (step.agent_id && step.agent_id !== executorA.id) ctx.skip(`方案给这一步单独指定了执行者「${step.agent_id}」——这一条按内置智能体当原执行者写的`);

      // 看板上这一步：「换执行者重做」→ 选执行者 → 写一句不满意的地方 → 确认。
      await selectTask(ctx, task.id);
      const card = page.locator(`li[data-step-id="${step.id}"]`);
      const toggle = card.locator(`[data-step-redo-toggle="${step.id}"]`);
      await expect(toggle).toBeVisible({ timeout: 20000 });
      check((await card.locator(`[data-step-history="${step.id}"]`).count()) === 0, "没换过执行者的步骤就画了执行历史");
      await toggle.click();
      const panel = page.locator(`[data-step-redo-panel="${step.id}"]`);
      await expect(panel).toBeVisible({ timeout: 5000 });
      await panel.locator('[data-picker="redo-agent"]').click();
      const option = page.locator(`[role="option"][data-option="${executorB.id}"]`);
      await expect(option).toBeVisible({ timeout: 5000 });
      check((await option.getAttribute("aria-disabled")) !== "true", `执行者菜单里「${executorB.label}」不可选`);
      // 现在的执行者不可选（要选一个和现在不同的）。
      const current = page.locator(`[role="option"][data-option="${executorA.id}"]`);
      if (await current.count()) check((await current.getAttribute("aria-disabled")) === "true", `执行者菜单里现在的执行者「${executorA.label}」竟然可选`);
      await option.click();
      const reason = `e2e-HO5-${tag} 文件里还要再加一行 world`;
      await panel.locator("input").fill(reason);
      await ctx.shot("HO5-换执行者重做");
      await panel.getByRole("button", { name: "重做", exact: true }).click();
      await expect(panel).toHaveCount(0, { timeout: 30000 });

      // 等它再跑完：盯着后端——这一步离开「做完」、有了聚合会话、任务重新结束。
      const settledStatuses = ["completed", "failed", "interrupted", "blocked", "skipped", "cancelled"];
      const deadline = Date.now() + 1200000;
      let sawRunning = false;
      let detail = null;
      let redo = null;
      while (Date.now() < deadline) {
        const approval = await app.approvalCard().catch(() => null);
        if (approval) await app.clickApproval("deny", `HO5:${task.id.slice(0, 6)}`).catch(() => {});
        detail = (await app.invoke("command_center_get_task", { taskId: task.id }).catch(() => null)) ?? detail;
        redo = (await app.invoke("session_handoff_for_step", { stepId: step.id }).catch(() => null)) ?? redo;
        const now = detail?.steps.find((item) => item.id === step.id);
        if (now && !settledStatuses.includes(now.status)) sawRunning = true;
        if (redo && sawRunning && detail && ENDED.includes(detail.task.status) && now && settledStatuses.includes(now.status)) break;
        await app.sleep(3000);
      }
      check(Boolean(redo), "确认「重做」之后后端没有这一步的聚合会话（session_handoff_for_step）");
      check(sawRunning, "确认「重做」之后这一步没有回到执行中");
      check(Boolean(detail) && detail.task.status === "done", `重做之后任务没有跑完（状态 ${detail?.task.status}）：${detail ? timeline(detail) : "读不到任务"}`);

      const segments = redo.segments;
      check(redo.origin && redo.origin.kind === "step" && redo.origin.task_id === task.id && redo.origin.step_id === step.id, `聚合会话的来源不是这一步：${JSON.stringify(redo.origin)}`);
      check(segments.length >= 2, `这一步的聚合会话里有 ${segments.length} 段（应当至少 2 段）`);
      check(segments[0].agent_id === executorA.id && segments[0].end_at !== null && Boolean(segments[0].status), `第一段不是原执行者或者没收尾：${JSON.stringify(segments[0])}`);
      const last = segments[segments.length - 1];
      check(last.agent_id === executorB.id, `最后一段的执行者是 ${last.agent_id}（应当 ${executorB.id}）`);
      check(last.handoff_pending === false, "给新执行者的重做说明没有发出去（还在待发）");
      const prompt = String(last.handoff_text);
      check(prompt.includes("这是重做") && prompt.includes("【任务目标】") && prompt.includes("【这一步的指令】"), `给新执行者的说明不是重做的说法：${prompt.slice(0, 120)}`);
      check(prompt.includes(reason), "给新执行者的说明里没有用户不满意的地方");
      // hub 不另抄全文，新执行者拿到的是上一位执行者自己那份会话记录的路径（原执行者是内置智能体时，
      // 就是它这条步骤会话自己的记录文件）。
      check(!last.record_path && !last.record_chars, `hub 另抄了一份全文记录：${last.record_path}`);
      const original = originalRecordOf(ctx, prompt, executorA.label, "换人重做");
      const stepFile = findSessionFilesById(segments[0].session_key, 0)[0];
      if (executorA.id === BUILTIN) {
        check(Boolean(stepFile) && path.resolve(stepFile) === path.resolve(original), `重做说明指的不是上一位执行者这条步骤会话的记录文件：${original} / ${stepFile}`);
      }
      check(detail.events.some((event) => event.kind === "step_redo_switched"), `时间线上没有「换执行者重做」：${timeline(detail)}`);
      const afterStep = detail.steps.find((item) => item.id === step.id);
      check(afterStep.status === "completed", `重做之后这一步的状态是 ${afterStep.status}`);

      // 看板：执行历史。
      await selectTask(ctx, task.id);
      const history = card.locator(`[data-step-history="${step.id}"]`);
      await expect(history).toBeVisible({ timeout: 30000 });
      check((await history.getAttribute("data-step-attempts")) === String(segments.length), `执行历史的次数是 ${await history.getAttribute("data-step-attempts")}（应当 ${segments.length}）`);
      const historyText = (await history.textContent()) || "";
      check(historyText.includes(`第 ${segments.length} 次`) && historyText.includes(executorB.label), `步骤卡上没有「第 ${segments.length} 次 · ${executorB.label}」：${historyText}`);
      const list = card.locator("[data-step-history-list]");
      if (!(await list.evaluate((el) => el.open))) await list.locator("summary").click();
      const listText = (await list.textContent()) || "";
      check(listText.includes("第 1 次") && listText.includes(executorA.label) && listText.includes("被替换"), `执行历史的清单里没有「第 1 次 · ${executorA.label} · …（被替换）」：${listText}`);
      await ctx.shot("HO5-执行历史");

      // 方案卡（收进了输入框上方的胶囊，v0.10.2 需求15 批次03）：这一步的当前执行者后面写着「之前：A」。
      await openCommand(ctx);
      await taskRow(ctx, task.id).click();
      await expect(chatView(ctx, task.id)).toBeVisible({ timeout: 20000 });
      const capsule = page.locator("[data-lead-plan-capsule]");
      await expect(capsule).toBeVisible({ timeout: 30000 });
      await capsule.click();
      const planCard = page.locator('[data-plan-card][data-plan-card-latest="true"]');
      await expect(planCard).toBeVisible({ timeout: 15000 });
      const previous = planCard.locator(`[data-step-previous-executor="${step.id}"]`);
      await expect(previous).toHaveText(`之前：${executorA.label}`, { timeout: 30000 });
      await ctx.shot("HO5-方案卡片之前");
      await page.keyboard.press("Escape");
      await expect(page.locator("[data-lead-plan-panel]")).toHaveCount(0, { timeout: 5000 });

      // 进步骤会话：原执行者那一段收着。
      await selectTask(ctx, task.id);
      if (!(await list.evaluate((el) => el.open))) await list.locator("summary").click();
      await list.getByRole("button", { name: "查看会话", exact: true }).click();
      await expect(page.locator('[data-handoff-group="0"][data-handoff-collapsed="true"]')).toBeVisible({ timeout: 30000 });
      check((await app.chatAgentId()) === executorB.id, `进步骤会话之后当前智能体是 ${await app.chatAgentId()}（应当是新执行者）`);
      return {
        任务: task.id.slice(0, 8),
        步骤: `${step.position}.${step.title.slice(0, 16)}`,
        "A → B": `${executorA.label} → ${executorB.label}`,
        执行次数: segments.length,
        给新执行者的说明: `${prompt.length} 字`,
        上一位执行者的原会话记录: original,
        另抄的全文记录: "没有",
        ho: fs.existsSync(`${p.dir}/ho-demo.txt`) ? "ho-demo.txt 在" : "ho-demo.txt 不在",
      };
    },
  },
];
