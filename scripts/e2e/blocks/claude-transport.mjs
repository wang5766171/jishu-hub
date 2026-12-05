/**
 * claude-transport.mjs —— Claude Code 两种启动方式下的发消息与按停止（v0.10.0 需求11 / 需求12）。
 *
 * Claude Code 默认经桥接程序（claude-agent-acp）启动；桥接程序不在时改走「命令行方式」——每轮单起一个
 * `claude -p <消息> …` 进程。两个缺陷都只在命令行方式下出现：
 *   需求11  消息里带双引号、竖线这些符号时整句发不出去（消息要经过 cmd，没按 cmd 的规则写）；
 *   需求12  第二轮起按停止停不了（停止时报的是第一轮的临时号，这一轮的进程登记在真实会话号下）。
 *
 * 怎么切到命令行方式：实例用 `node scripts/e2e/start.mjs --dead-bridge-shim` 启动（PATH 最前面放一个「快捷方式在、
 * 要运行的脚本不在」的桥接程序快捷方式——产品核对出它跑不起来，就按没装处理）。用例不认启动参数，只认产品的回答
 * （agent_list_statuses 里 claude-code 的 transport_bridge.installed）：桥接方式跑 CT-1 / CT-2，命令行方式跑
 * CT-3 ~ CT-6，对不上的如实跳过并写明怎么换方式。CT-7 是 Jishu Agent 的回归（停止时报的号改过，它不该受影响）。
 *
 * 「这一轮实际怎么启动的」以产品自己的 agent-dispatch 事件为准（后端每真起一个进程就发一条，带启动方式、进程号、
 * 这一轮用的会话号）——用例在页面里只挂一个监听，不改任何东西。连接型（桥接 / Jishu Agent）的进程长驻，第二轮起
 * 多半不再起新进程、也就没有这条事件；命令行方式每轮都有。
 *
 * 「按停止真的停了」怎么看（都从外面看，不替产品做事）：
 * - 界面：点「停止」后 40 秒内回合收场（停止钮消失、没有排队消息），并保持 8 秒、文字不再变长；
 * - 进程（命令行方式）：这一轮起的那个进程号已经不在；带着这句话的进程一个不剩（这一轮的命令行里有我们发的消息）；
 * - 气泡里的那一行字（命令行方式）：被停下来的那一轮，气泡末尾是一行「Process exited without a completion event」
 *   （普通文字）——既有表现，也是「是被停下来的、不是自己写完的」的凭据；哪天这行字没有了，这条判据要跟着改。
 * 停之前先等它真的往外写了 250 字以上再点：回合已经开始、离写完还远，「停没停」才看得出。模型先想很久才出字是常事，
 * 等满 90 秒还没出字、回合还在跑，这时也按（同理）。
 *
 * 会临时改的设置（每条用例的 restore 钩子都调回，带不带 --keep 都调回）：输入区的当前智能体（切到 Claude Code / Jishu
 * Agent）、CT-7 把聊天模型换成 flash。测试建的会话留在当前项目里。Claude Code 用的是它自己配置里的模型。
 */
import { expect, runPowerShell } from "../lib-pw.mjs";
import { pickChatModel } from "./common-v0100.mjs";

/** 要模型原样带回的一串符号：双引号、百分号、与、竖线、小于、大于、脱字符、括号、叹号——cmd 会特殊处理的都在里面。
 *  小于号后面跟数字（不是 <字母>）：模型不加代码块直接写在段落里时，渲染不会把它当成标签吃掉。 */
const ECHO = 'A"B%C&D|E<3F>G^H(I)J!K';
const echoAsk = () => `不要调用任何工具。把下面引号里的内容一个字符不改地原样回复，放在一个代码块里：「${ECHO}」`;
const shortAsk = () => "不要调用任何工具，只回复两个字：收到";
/** 让它写很久的话。稿件编号进命令行 → 进程的命令行里带着它，用来认「这一轮的进程」。 */
const storyAsk = (tag) =>
  `不要调用任何工具。写一篇不少于 8000 字的连续小说，分 60 段，一口气写完，中间不要停下来，也不要向我提问。稿件编号 ${tag}（不用写进正文）。`;
const nonce = () => String(Date.now()).slice(-6);

// ── 只读观测 ──
/**
 * 挂一个只读的监听：产品自己发的 agent-dispatch 事件（后端每真起一个进程发一条）。返回到现在为止记到的条数，
 * 之后用 dispatchesSince 取新增的。页面重载后要重挂；挂不上返回 null（调用方如实标「没核对」）。
 */
async function armDispatchTap(page) {
  const state = await page.evaluate(async () => {
    const T = window.__TAURI_INTERNALS__;
    if (!T || typeof T.transformCallback !== "function" || typeof T.invoke !== "function") return "no-internals";
    if (!Array.isArray(window.__e2eDispatchTap)) {
      window.__e2eDispatchTap = [];
      const handler = T.transformCallback((ev) => {
        if (!Array.isArray(window.__e2eDispatchTap)) window.__e2eDispatchTap = [];
        window.__e2eDispatchTap.push({ at: Date.now(), ...(ev?.payload || {}) });
      }, false);
      await T.invoke("plugin:event|listen", { event: "agent-dispatch", target: { kind: "Any" }, handler });
    }
    return window.__e2eDispatchTap.length;
  });
  return typeof state === "number" ? state : null;
}
const dispatchesSince = async (page, mark) => (mark == null ? [] : page.evaluate((n) => (window.__e2eDispatchTap || []).slice(n), mark));

/** 消息区（已经提交的消息 + 正在往外写的气泡 + 排队的消息）里的文字长度——量「还在不在往外写」。 */
const areaLength = () =>
  document.querySelector('[data-turn-scope="main"]')?.parentElement?.innerText?.length ?? (document.body.innerText || "").length;

/** 最后一轮里助手那一侧的全部文字（最后一条用户消息之后的各行；不含按钮里的字）。回合结束后读。 */
const lastTurnText = () => {
  const scope = document.querySelector('[data-turn-scope="main"]');
  if (!scope) return "";
  const rows = [...scope.querySelectorAll("[data-message-index]")];
  let start = -1;
  rows.forEach((r, i) => {
    if (r.hasAttribute("data-turn-index")) start = i;
  });
  const textOf = (row) => {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    let out = "";
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement;
      if (!el || el.closest("button, svg, script, style, nav")) continue;
      out += n.textContent;
    }
    return out;
  };
  return rows.slice(start + 1).map(textOf).join("\n");
};

/** 界面上看得见的红色提示条（回合进行中出的错…）的文字。 */
const errorBoxes = () =>
  [...document.querySelectorAll('[class*="bg-destructive/10"]')]
    .filter((el) => el.getBoundingClientRect().height > 0)
    .map((el) => (el.textContent || "").replace(/\s+/g, " ").trim())
    .filter(Boolean);

/** 命令行里带着这段文字的进程（只读）。命令行方式下这一轮的消息就在进程的命令行里——用它认出这一轮的进程。 */
async function processesCarrying(token) {
  const out = await runPowerShell(
    `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${token}*' } | ForEach-Object { '{0}|{1}' -f $_.ProcessId, $_.Name }`,
  ).catch(() => null);
  if (out == null) return null;
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [pid, name] = l.split("|");
      return { pid: Number(pid), name };
    });
}
const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};

// ── 切换当前智能体（经输入区的智能体菜单；运行前的选择记在 ctx.state，restore 钩子调回） ──
const shownSwitchers = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("button[data-agent-switcher]")].filter((b) => b.getBoundingClientRect().height > 0).map((b) => b.getAttribute("data-agent-switcher")),
  );
async function pickChatAgent(ctx, id) {
  const { app, page, expect } = ctx;
  const visible = await shownSwitchers(page);
  if (!visible.length) ctx.skip("会话页的输入区里找不到切换智能体的按钮");
  if (visible.length === 1 && visible[0] === id) return { before: id, after: id, switched: false };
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
  return { before, after: id, switched: true };
}
/** 进某条用例：回会话工作区、等初始化横幅消失、把当前智能体切到 id（运行前选的是谁记在 ctx.state.chatAgentRestore）。 */
async function enterWithAgent(ctx, id) {
  const { app, page } = ctx;
  await app.ensureWorkspace();
  await app.closeGuideCards();
  await expect(page.getByText("正在初始化智能体引擎")).toBeHidden({ timeout: 120000 }).catch(() => {});
  if ((await app.chatAgentId()) !== id) {
    if (!ctx.state.chatAgentRestore) ctx.state.chatAgentRestore = { id: await app.chatAgentId() };
    // 在一个空的新对话上切：不改动已经打开着的会话
    await app.newConversation();
    await pickChatAgent(ctx, id);
  }
  return (await app.invoke("agent_list_statuses").catch(() => [])) || [];
}
/** restore 钩子：当前智能体调回运行前的那一个（回合还在跑时先按一次停止、等它收场），读回核对。 */
async function restoreChatAgent(ctx) {
  const { app, expect } = ctx;
  const saved = ctx.state.chatAgentRestore;
  const notes = [];
  if (ctx.state.ctModelRestore) {
    const value = ctx.state.ctModelRestore;
    delete ctx.state.ctModelRestore;
    await pickChatModel(ctx, { value });
    notes.push(`聊天模型已调回 ${value}`);
  }
  if (!saved) return `本来就是 ${await app.chatAgentId()}${notes.length ? `；${notes.join("；")}` : ""}`;
  if (await app.turnActive()) {
    await ctx.page.locator('button[title="停止"]:not([disabled])').first().click({ timeout: 3000 }).catch(() => {});
    await app.waitIdle(3000, 60000).catch(() => {});
  }
  await app.cancelResidualDialog().catch(() => {});
  await app.ensureWorkspace();
  const current = await app.chatAgentId();
  if (current !== saved.id) {
    if ((await shownSwitchers(ctx.page)).length) await pickChatAgent(ctx, saved.id);
    else {
      await app.newConversation();
      await pickChatAgent(ctx, saved.id);
    }
  }
  await expect.poll(() => app.chatAgentId(), { timeout: 8000 }).toBe(saved.id);
  return `当前智能体已调回 ${saved.id}${notes.length ? `；${notes.join("；")}` : ""}`;
}
const restoreAll = async (ctx) => ({ 还原: await restoreChatAgent(ctx) });

// ── 发一句、等它答 ──
/** 发一句、等回合结束。返回这一轮的事实：多久起来、多久结束、助手答了什么、新出现的红色提示、这一轮起的进程。 */
async function say(ctx, text, { budgetMs = 180000 } = {}) {
  const { app, page } = ctx;
  const mark = await armDispatchTap(page);
  const errorsBefore = await page.evaluate(errorBoxes);
  const t0 = Date.now();
  await app.send(text);
  const started = await app.awaitTurnStart(45000, { text });
  const startMs = Date.now() - t0;
  const r = await app.waitTurn({ budgetMs, settleMs: 3000, approvals: "deny" });
  const reply = await page.evaluate(lastTurnText);
  const errors = (await page.evaluate(errorBoxes)).filter((e) => !errorsBefore.includes(e));
  return { started, startMs, done: r.done, ms: r.ms, reply, errors, dispatches: await dispatchesSince(page, mark), tap: mark != null };
}
const flat = (s) => String(s ?? "").replace(/\s+/g, "");
/** 回答里有没有原样带回那串符号；没有时说清是「答了但不一样」还是「回合报错了」。 */
function requireEcho(turn, what) {
  if (flat(turn.reply).includes(flat(ECHO))) return true;
  if (turn.errors.length) throw new Error(`${what}：回合没有答出来，界面提示「${turn.errors.join("｜").slice(0, 300)}」`);
  if (!turn.done) throw new Error(`${what}：回合 ${Math.round(turn.ms / 1000)} 秒内没有结束`);
  throw new Error(`${what}：回答里没有原样带回那串符号。回答的开头：「${turn.reply.replace(/\s+/g, " ").slice(0, 200)}」`);
}
/** 没有监听到 agent-dispatch 事件时如实标「没核对」，有则核对启动方式。 */
function requireTransport(ctx, turn, wanted, what) {
  if (!turn.tap) {
    ctx.warn("页面里挂不上 agent-dispatch 的监听：这一轮实际怎么启动的没有核对");
    return null;
  }
  if (!turn.dispatches.length) throw new Error(`${what.label}：没有记录到这一轮起的进程（agent-dispatch 事件）——新对话的第一轮一定会起一个进程`);
  const d = turn.dispatches[turn.dispatches.length - 1];
  if (d.transport !== wanted || d.agent_id !== what.agentId) {
    throw new Error(`${what.label}：这一轮实际是按「${d.transport}」（智能体 ${d.agent_id}）启动的，应当是「${wanted}」`);
  }
  return d;
}
/** 要它只回「收到」的一轮：答了就算过。 */
function requireShortReply(turn, what) {
  if (turn.errors.length) throw new Error(`${what}：回合报错「${turn.errors.join("｜").slice(0, 300)}」`);
  if (!turn.done) throw new Error(`${what}：回合 ${Math.round(turn.ms / 1000)} 秒内没有结束`);
  if (!flat(turn.reply).includes("收到")) throw new Error(`${what}：回答里没有「收到」。回答的开头：「${turn.reply.replace(/\s+/g, " ").slice(0, 160)}」`);
}

/** 这一轮用的会话号：临时号（新对话的第一轮）/ 真实会话号 / 别的（原样写出前几位）；没记到时写明没核对。 */
const idKind = (d, short) =>
  d
    ? String(d.session_id).startsWith("pending-")
      ? "临时号"
      : short && String(d.session_id).startsWith(short)
        ? "真实会话号"
        : `「${String(d.session_id).slice(0, 16)}」`
    : "（没核对）";

// ── 按停止 ──
/**
 * 往当前会话发一句要写很久的话，等它开始往外写（250 字以上）再点「停止」，然后看停没停。
 * 模型先想很久才出字是常事（实测 glm-5.3 想一分多钟）：等满 90 秒还没出字、回合还在跑，这时也按——要写 8000 字的
 * 回合离写完还远，照样看得出停没停。按之前回合已经自己结束的，是没赶上（跳过）。
 * 返回 { tag, phase, writtenBefore, writtenAfter, idleMs, pid, procsBefore, procsAfter, notice, dispatch }。
 */
async function stopLongTurn(ctx, { shotPrefix, idleBudgetMs = 40000 }) {
  const { app, page } = ctx;
  const tag = `E2ECT-${nonce()}`;
  const mark = await armDispatchTap(page);
  const errorsBefore = await page.evaluate(errorBoxes);
  const text = storyAsk(tag);
  await app.send(text);
  if (!(await app.awaitTurnStart(45000, { text }))) ctx.skip(`模型不可用：45 秒内回合没有启动（界面提示：${(await page.evaluate(errorBoxes)).join("｜").slice(0, 200) || "无"}）`);
  // 基线取在回合启动之后：这之后长出来的都是助手正在写的字
  const base = await page.evaluate(areaLength);
  const t0 = Date.now();
  let written = 0;
  let phase = "";
  while (Date.now() - t0 < 90000) {
    written = (await page.evaluate(areaLength)) - base;
    if (written >= 250) {
      phase = "正在写";
      break;
    }
    if (!(await app.turnActive()) && Date.now() - t0 > 8000) {
      await app.waitTurn({ budgetMs: 30000, settleMs: 3000, approvals: "deny" }).catch(() => {});
      const reply = await page.evaluate(lastTurnText);
      ctx.skip(`没赶上：写出 250 字之前这一轮就结束了（写了 ${Math.max(0, written)} 字${reply ? "，它答的是「" + reply.replace(/\s+/g, " ").slice(0, 80) + "」" : ""}）——测不到按停止`);
    }
    await app.sleep(400);
  }
  if (!phase) phase = "还在想、没出字";
  if (!(await app.turnActive())) ctx.skip(`没赶上：按停止之前这一轮就结束了（写了 ${Math.max(0, written)} 字）——测不到按停止`);
  // 还在想的那一段量出来可能是负的（「思考中…」换成「查看思考 深度思考中…」，字数反而少了几个）：按 0 记
  const writtenBefore = Math.max(0, written);
  const procsBefore = await processesCarrying(tag);
  const dispatches = await dispatchesSince(page, mark);
  const dispatch = dispatches[dispatches.length - 1] ?? null;
  await ctx.shot(`${shotPrefix}-按停止前`);
  const tClick = Date.now();
  await page.locator('button[title="停止"]:not([disabled])').first().click({ timeout: 5000 });
  // 停下来的样子：停止钮消失、没有排队消息，并保持 8 秒、文字不再变长
  let idleAt = null;
  let stableAt = null;
  let lastLen = -1;
  while (Date.now() - tClick < idleBudgetMs) {
    const busy = (await app.turnActive()) || (await app.stagedGrips().count()) > 0;
    if (busy) {
      idleAt = null;
      stableAt = null;
    } else {
      const len = await page.evaluate(areaLength);
      if (idleAt == null) {
        idleAt = Date.now();
        stableAt = idleAt;
        lastLen = len;
      } else if (len !== lastLen) {
        lastLen = len;
        stableAt = Date.now();
      }
      if (Date.now() - stableAt >= 8000) break;
    }
    await app.sleep(400);
  }
  const settled = idleAt != null && Date.now() - stableAt >= 8000;
  const idleMs = idleAt == null ? null : idleAt - tClick;
  const writtenAfter = (await page.evaluate(areaLength)) - base;
  const notice = (await page.evaluate(errorBoxes)).filter((e) => !errorsBefore.includes(e));
  // 命令行方式被停下来的那一轮，气泡末尾是一行「Process exited without a completion event」——普通文字，不是红色提示条
  //（包 #3 实测：回合收场后这行字跟着消息一起提交，样式和正文一样）。红色提示条和这行字都认。
  const stoppedText = await page.evaluate(lastTurnText);
  const exitNotice = /Process exited without a completion event/i.test(stoppedText) || notice.some((n) => /completion event|收尾事件/i.test(n));
  const pid = dispatch?.pid ?? null;
  const procsAfter = await processesCarrying(tag);
  await ctx.shot(`${shotPrefix}-按停止后`);
  return {
    tag,
    phase,
    writtenBefore,
    writtenAfter,
    idleMs,
    settled,
    pid,
    pidAlive: pid == null ? null : pidAlive(pid),
    procsBefore,
    procsAfter,
    notice,
    exitNotice,
    stoppedTail: stoppedText.replace(/\s+/g, " ").trim().slice(-60),
    dispatch,
    tap: mark != null,
  };
}
/** 停下来之后的三层判据（命令行方式）。 */
function requireStopped(ctx, r, what) {
  const facts = [];
  if (!r.settled) facts.push(`点了停止后 40 秒内回合没有收场${r.idleMs == null ? "" : `（中间停过一下又开始，${r.idleMs}ms）`}`);
  if (r.writtenAfter - r.writtenBefore > 2500) facts.push(`点了停止之后界面又多出了 ${r.writtenAfter - r.writtenBefore} 字`);
  if (r.pid != null && r.pidAlive) facts.push(`这一轮起的进程（${r.pid}）还活着`);
  if (r.procsAfter != null && r.procsAfter.length) facts.push(`带着这句话的进程还在：${JSON.stringify(r.procsAfter)}`);
  if (r.pid == null) ctx.warn("没记到这一轮起的进程号（agent-dispatch 事件）：进程停没停没有核对");
  if (r.procsBefore != null && !r.procsBefore.length) ctx.warn("按停止前没查到带着这句话的进程：进程这一层没有判别力");
  if (r.procsAfter == null) ctx.warn("按停止后查不到进程清单：带着这句话的进程还在不在没有核对");
  if (facts.length) throw new Error(`${what}：${facts.join("；")}`);
  if (!r.exitNotice) {
    throw new Error(
      `${what}：回合是收场了，但气泡里没有「Process exited without a completion event」这行字——看不出是被停下来的还是自己写完的（这一轮的末尾：「${r.stoppedTail}」；点了停止之后又写了 ${r.writtenAfter - r.writtenBefore} 字）`,
    );
  }
}

export const claudeTransportCases = [
  {
    id: "CT-1",
    name: "桥接方式：新对话里发一句带双引号、竖线这些符号的话，回答原样带回",
    feature: "Claude Code 桥接方式 / 发消息",
    steps: "读 Claude Code 的桥接程序状态（装着才跑）→ 输入区切到 Claude Code → 新对话发一句带「\" % & | < > ^ ( ) !」的话，要它原样回复 → 等回合结束 → 读回答",
    expect: "回合正常结束，这一轮是按桥接方式（acp_preferred）起的进程；回答里有那串符号，一个字符不差",
    needs: "model",
    timeoutMs: 360000,
    restore: restoreAll,
    run: async (ctx) => {
      const statuses = await enterWithAgent(ctx, "claude-code");
      const claude = statuses.find((a) => a?.id === "claude-code");
      if (!claude) ctx.skip("这台机器的智能体清单里没有 Claude Code");
      if (!claude.health?.installed) ctx.skip(`Claude Code 没装（${claude.health?.error ?? ""}）`);
      if (!claude.transport_bridge?.installed) {
        ctx.skip(`本实例的 Claude Code 走命令行方式（桥接程序「${claude.transport_bridge?.name ?? ""}」未安装）——这条要在桥接方式下跑：不带 --dead-bridge-shim 启动`);
      }
      await ctx.app.newConversation();
      const turn = await say(ctx, echoAsk());
      requireEcho(turn, "桥接方式新对话");
      const d = requireTransport(ctx, turn, "acp_preferred", { label: "桥接方式新对话", agentId: "claude-code" });
      await ctx.shot("CT1-桥接方式-回答原样带回");
      return { 启动方式: d?.transport ?? "（没核对）", 回合起来: `${turn.startMs}ms`, 回合结束: `${Math.round(turn.ms / 1000)} 秒`, 回答: turn.reply.replace(/\s+/g, " ").slice(0, 120) };
    },
  },
  {
    id: "CT-2",
    name: "桥接方式：第二轮按停止，回合停下；停完还能接着聊",
    feature: "Claude Code 桥接方式 / 停止",
    steps: "切到 Claude Code → 新对话先发一句短的 → 等它答 → 再发一句要写很久的话 → 等它写出 250 字以上（90 秒还没出字就等满 90 秒）→ 点「停止」→ 看回合 40 秒内收场并保持 8 秒 → 再发一句短的 → 等它答",
    expect: "按停止后回合收场、界面文字不再变长；之后再发一句照样答",
    needs: "model",
    timeoutMs: 600000,
    restore: restoreAll,
    run: async (ctx) => {
      const statuses = await enterWithAgent(ctx, "claude-code");
      const claude = statuses.find((a) => a?.id === "claude-code");
      if (!claude?.health?.installed) ctx.skip(`Claude Code 没装（${claude?.health?.error ?? "清单里没有"}）`);
      if (!claude.transport_bridge?.installed) {
        ctx.skip(`本实例的 Claude Code 走命令行方式（桥接程序「${claude.transport_bridge?.name ?? ""}」未安装）——这条要在桥接方式下跑：不带 --dead-bridge-shim 启动`);
      }
      await ctx.app.newConversation();
      const first = await say(ctx, shortAsk());
      requireShortReply(first, "桥接方式第一句");
      requireTransport(ctx, first, "acp_preferred", { label: "桥接方式第一句", agentId: "claude-code" });
      const header = await ctx.app.sessionHeader();
      const r = await stopLongTurn(ctx, { shotPrefix: "CT2-桥接方式第二轮" });
      if (!r.settled) throw new Error(`桥接方式第二轮按停止：40 秒内回合没有收场（点了停止之后又写了 ${r.writtenAfter - r.writtenBefore} 字）`);
      if (r.writtenAfter - r.writtenBefore > 2500) throw new Error(`桥接方式第二轮按停止：点了停止之后界面又多出了 ${r.writtenAfter - r.writtenBefore} 字`);
      const third = await say(ctx, shortAsk());
      requireShortReply(third, "桥接方式停止后的下一句");
      await ctx.shot("CT2-桥接方式-停完接着聊");
      return {
        会话: header?.id ?? "",
        第一句: `${Math.round(first.ms / 1000)} 秒`,
        按停止时: r.phase,
        按停止前已写: `${r.writtenBefore} 字`,
        停止后收场: r.idleMs == null ? "没有" : `${r.idleMs}ms`,
        停止后又写: `${r.writtenAfter - r.writtenBefore} 字`,
        气泡末尾: r.stoppedTail,
        新出现的提示: r.notice.slice(0, 2),
        停完下一句: `${Math.round(third.ms / 1000)} 秒`,
      };
    },
  },
  {
    id: "CT-3",
    name: "命令行方式：新对话里发同一句话，回答原样带回",
    feature: "Claude Code 命令行方式 / 发消息（需求11）",
    steps: "读桥接程序状态（没装才跑）→ 输入区切到 Claude Code → 新对话发一句带「\" % & | < > ^ ( ) !」的话，要它原样回复 → 等回合结束 → 读回答",
    expect: "回合正常结束，这一轮是按命令行方式（cli）起的进程；回答里有那串符号，一个字符不差",
    needs: "model",
    timeoutMs: 360000,
    restore: restoreAll,
    // 判别线（修前的样子）：消息没按 cmd 的规则写——竖线被当成管道、引号被吃掉，回合报错、没有回答 —— 会红
    run: async (ctx) => {
      const statuses = await enterWithAgent(ctx, "claude-code");
      const claude = statuses.find((a) => a?.id === "claude-code");
      if (!claude) ctx.skip("这台机器的智能体清单里没有 Claude Code");
      if (!claude.health?.installed) ctx.skip(`Claude Code 没装（${claude.health?.error ?? ""}）`);
      if (claude.transport_bridge?.installed) {
        ctx.skip(`本实例的 Claude Code 走桥接方式（桥接程序「${claude.transport_bridge?.name ?? ""}」装着）——这条要在命令行方式下跑：node scripts/e2e/start.mjs --dead-bridge-shim 启动`);
      }
      await ctx.app.newConversation();
      const turn = await say(ctx, echoAsk());
      requireEcho(turn, "命令行方式新对话");
      const d = requireTransport(ctx, turn, "cli", { label: "命令行方式新对话", agentId: "claude-code" });
      const header = await ctx.app.sessionHeader();
      await ctx.shot("CT3-命令行方式-回答原样带回");
      return {
        启动方式: d?.transport ?? "（没核对）",
        这一轮用的会话号: idKind(d, ""),
        会话头: header?.id ?? "",
        回合起来: `${turn.startMs}ms`,
        回合结束: `${Math.round(turn.ms / 1000)} 秒`,
        回答: turn.reply.replace(/\s+/g, " ").slice(0, 120),
      };
    },
  },
  {
    id: "CT-4",
    name: "命令行方式：接着聊第二轮（续聊），回答原样带回",
    feature: "Claude Code 命令行方式 / 续聊（需求11）",
    steps: "切到 Claude Code → 新对话先发一句短的 → 等它答、等会话号解析出来 → 第二轮发一句带「\" % & | < > ^ ( ) !」的话，要它原样回复（没带回再让它回一次）→ 等回合结束 → 读回答",
    expect: "第二轮照旧按命令行方式起进程、带的是真实会话号；回答里有那串符号，一个字符不差",
    needs: "model",
    timeoutMs: 420000,
    restore: restoreAll,
    run: async (ctx) => {
      const statuses = await enterWithAgent(ctx, "claude-code");
      const claude = statuses.find((a) => a?.id === "claude-code");
      if (!claude?.health?.installed) ctx.skip(`Claude Code 没装（${claude?.health?.error ?? "清单里没有"}）`);
      if (claude.transport_bridge?.installed) {
        ctx.skip(`本实例的 Claude Code 走桥接方式（桥接程序「${claude.transport_bridge?.name ?? ""}」装着）——这条要在命令行方式下跑：node scripts/e2e/start.mjs --dead-bridge-shim 启动`);
      }
      await ctx.app.newConversation();
      const first = await say(ctx, shortAsk());
      requireShortReply(first, "命令行方式第一句");
      const short = await ctx.app.waitSessionResolved(60000);
      let turn = await say(ctx, echoAsk());
      let attempts = 1;
      if (!flat(turn.reply).includes(flat(ECHO)) && !turn.errors.length && turn.done) {
        turn = await say(ctx, `上面那句话你没有原样回复。${echoAsk()}`);
        attempts = 2;
      }
      requireEcho(turn, "命令行方式续聊");
      const d = requireTransport(ctx, turn, "cli", { label: "命令行方式续聊", agentId: "claude-code" });
      const usedReal = d ? String(d.session_id).startsWith(short) : null;
      if (d && !usedReal) throw new Error(`命令行方式续聊：第二轮用的会话号是「${d.session_id}」，会话头是「${short}」——续聊没带上真实会话号`);
      await ctx.shot("CT4-命令行方式-续聊回答原样带回");
      return {
        会话头: short,
        第二轮用的会话号: d ? "真实会话号" : "（没核对）",
        第二轮让它回了几次: `${attempts} 次`,
        回合结束: `${Math.round(turn.ms / 1000)} 秒`,
        回答: turn.reply.replace(/\s+/g, " ").slice(0, 120),
      };
    },
  },
  {
    id: "CT-5",
    name: "命令行方式：第二轮按停止，回合真的停下；停完还能接着聊",
    feature: "Claude Code 命令行方式 / 停止（需求12）",
    steps: "切到 Claude Code → 新对话先发一句短的 → 等它答、等会话号解析出来 → 第二轮发一句要写很久的话 → 等它写出 250 字以上（90 秒还没出字就等满 90 秒）→ 点「停止」→ 看回合 40 秒内收场并保持 8 秒、这一轮起的进程不在了、带着这句话的进程一个不剩 → 第三轮再发一句短的 → 等它答",
    expect: "按停止后回合收场、文字不再变长；这一轮的进程已经结束；气泡末尾有一行「Process exited without a completion event」；之后再发一句照样答",
    needs: "model",
    timeoutMs: 600000,
    restore: restoreAll,
    // 判别线（修前的样子）：停止时报的是第一轮的临时号，后端找不到这一轮的进程——回合照跑到自己写完（约一分半）——「40 秒内回合没有收场」会红
    run: async (ctx) => {
      const statuses = await enterWithAgent(ctx, "claude-code");
      const claude = statuses.find((a) => a?.id === "claude-code");
      if (!claude?.health?.installed) ctx.skip(`Claude Code 没装（${claude?.health?.error ?? "清单里没有"}）`);
      if (claude.transport_bridge?.installed) {
        ctx.skip(`本实例的 Claude Code 走桥接方式（桥接程序「${claude.transport_bridge?.name ?? ""}」装着）——这条要在命令行方式下跑：node scripts/e2e/start.mjs --dead-bridge-shim 启动`);
      }
      await ctx.app.newConversation();
      const first = await say(ctx, shortAsk());
      requireShortReply(first, "命令行方式第一句");
      const short = await ctx.app.waitSessionResolved(60000);
      const r = await stopLongTurn(ctx, { shotPrefix: "CT5-命令行方式第二轮" });
      requireStopped(ctx, r, "命令行方式第二轮按停止");
      const d = requireTransport(ctx, { ...r, dispatches: r.dispatch ? [r.dispatch] : [] }, "cli", { label: "命令行方式第二轮", agentId: "claude-code" });
      if (d && !String(d.session_id).startsWith(short)) throw new Error(`命令行方式第二轮：这一轮用的会话号是「${d.session_id}」，会话头是「${short}」——没带上真实会话号`);
      const third = await say(ctx, shortAsk());
      requireShortReply(third, "命令行方式停止后的下一句");
      await ctx.shot("CT5-命令行方式-停完接着聊");
      return {
        会话头: short,
        第二轮用的会话号: idKind(d, short),
        按停止时: r.phase,
        按停止前已写: `${r.writtenBefore} 字`,
        按停止前的进程: r.procsBefore?.map((p) => p.name).join("、") ?? "（没查到）",
        停止后收场: `${r.idleMs}ms`,
        停止后又写: `${r.writtenAfter - r.writtenBefore} 字`,
        这一轮的进程: r.pid == null ? "（没记到）" : `已结束（${r.pid}）`,
        停止后带着这句话的进程: r.procsAfter == null ? "（没查到）" : `${r.procsAfter.length} 个`,
        气泡末尾: r.stoppedTail,
        新出现的提示: r.notice.slice(0, 2),
        停完下一句: `${Math.round(third.ms / 1000)} 秒`,
      };
    },
  },
  {
    id: "CT-6",
    name: "命令行方式：第一轮按停止，回合停下",
    feature: "Claude Code 命令行方式 / 停止",
    steps: "切到 Claude Code → 新对话发一句要写很久的话 → 等它写出 250 字以上（90 秒还没出字就等满 90 秒）→ 点「停止」→ 看回合 40 秒内收场并保持 8 秒、这一轮起的进程不在了、带着这句话的进程一个不剩",
    expect: "按停止后回合收场、文字不再变长；这一轮的进程已经结束；气泡末尾有一行「Process exited without a completion event」",
    needs: "model",
    timeoutMs: 480000,
    restore: restoreAll,
    run: async (ctx) => {
      const statuses = await enterWithAgent(ctx, "claude-code");
      const claude = statuses.find((a) => a?.id === "claude-code");
      if (!claude?.health?.installed) ctx.skip(`Claude Code 没装（${claude?.health?.error ?? "清单里没有"}）`);
      if (claude.transport_bridge?.installed) {
        ctx.skip(`本实例的 Claude Code 走桥接方式（桥接程序「${claude.transport_bridge?.name ?? ""}」装着）——这条要在命令行方式下跑：node scripts/e2e/start.mjs --dead-bridge-shim 启动`);
      }
      await ctx.app.newConversation();
      const r = await stopLongTurn(ctx, { shotPrefix: "CT6-命令行方式第一轮" });
      requireStopped(ctx, r, "命令行方式第一轮按停止");
      const d = requireTransport(ctx, { ...r, dispatches: r.dispatch ? [r.dispatch] : [] }, "cli", { label: "命令行方式第一轮", agentId: "claude-code" });
      return {
        这一轮用的会话号: idKind(d, ""),
        按停止时: r.phase,
        按停止前已写: `${r.writtenBefore} 字`,
        按停止前的进程: r.procsBefore?.map((p) => p.name).join("、") ?? "（没查到）",
        停止后收场: `${r.idleMs}ms`,
        停止后又写: `${r.writtenAfter - r.writtenBefore} 字`,
        这一轮的进程: r.pid == null ? "（没记到）" : `已结束（${r.pid}）`,
        停止后带着这句话的进程: r.procsAfter == null ? "（没查到）" : `${r.procsAfter.length} 个`,
        气泡末尾: r.stoppedTail,
        新出现的提示: r.notice.slice(0, 2),
      };
    },
  },
  {
    id: "CT-7",
    name: "Jishu Agent：第二轮按停止，回合停下；停完还能接着聊",
    feature: "Jishu Agent / 停止（需求12 改动后的回归）",
    steps: "输入区切到 Jishu Agent、模型换成 flash（本来就是就不动）→ 新对话先发一句短的 → 等它答、等会话号解析出来 → 第二轮发一句要写很久的话 → 等它写出 250 字以上（90 秒还没出字就等满 90 秒）→ 点「停止」→ 看回合 40 秒内收场并保持 8 秒 → 第三轮再发一句短的 → 等它答",
    expect: "按停止后回合收场、界面文字不再变长；之后再发一句照样答",
    needs: "model",
    timeoutMs: 600000,
    restore: restoreAll,
    run: async (ctx) => {
      await enterWithAgent(ctx, "jishu-self");
      // 测试一律用 flash：当前模型不是 flash 就在输入区的模型菜单里换成 flash（运行前的记在 ctx.state，restore 钩子调回）
      const { app, page } = ctx;
      const trigger = page.locator('button[aria-label="选择模型"], button[aria-label="Active model"], button[aria-label="Pick model"]').first();
      await expect(trigger).toBeEnabled({ timeout: 20000 });
      const beforeTitle = (await trigger.getAttribute("title")) ?? "";
      if (!/flash/i.test(beforeTitle)) {
        await trigger.click();
        const flash = page.locator('button[title*="flash" i]');
        const value = (await flash.count()) ? await flash.first().getAttribute("title") : null;
        await app.dismiss();
        if (!value) ctx.skip(`当前模型不是 flash（${beforeTitle || "读不到"}），模型菜单里也没有带 flash 的——测试一律用 flash`);
        ctx.state.ctModelRestore = beforeTitle;
        await pickChatModel(ctx, { value });
      }
      await app.newConversation();
      const first = await say(ctx, shortAsk());
      requireShortReply(first, "Jishu Agent 第一句");
      requireTransport(ctx, first, "pi_rpc", { label: "Jishu Agent 第一句", agentId: "jishu-self" });
      const short = await app.waitSessionResolved(60000);
      const r = await stopLongTurn(ctx, { shotPrefix: "CT7-Jishu-Agent第二轮" });
      if (!r.settled) throw new Error(`Jishu Agent 第二轮按停止：40 秒内回合没有收场（点了停止之后又写了 ${r.writtenAfter - r.writtenBefore} 字）`);
      if (r.writtenAfter - r.writtenBefore > 2500) throw new Error(`Jishu Agent 第二轮按停止：点了停止之后界面又多出了 ${r.writtenAfter - r.writtenBefore} 字`);
      const third = await say(ctx, shortAsk());
      requireShortReply(third, "Jishu Agent 停止后的下一句");
      await ctx.shot("CT7-Jishu-Agent-停完接着聊");
      return {
        会话头: short,
        模型: (await trigger.getAttribute("title")) ?? "",
        第一句: `${Math.round(first.ms / 1000)} 秒`,
        按停止时: r.phase,
        按停止前已写: `${r.writtenBefore} 字`,
        停止后收场: `${r.idleMs}ms`,
        停止后又写: `${r.writtenAfter - r.writtenBefore} 字`,
        气泡末尾: r.stoppedTail,
        新出现的提示: r.notice.slice(0, 2),
        停完下一句: `${Math.round(third.ms / 1000)} 秒`,
      };
    },
  },
];
