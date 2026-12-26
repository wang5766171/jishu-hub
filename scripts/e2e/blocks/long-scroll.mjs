/**
 * 积木：长会话滚动到底与导航条定位（R8-01 ~ R8-07，先写未跑）。
 *
 * 长会话只画最近 120 行、更早的行按 200px 占位（确认36 不动）。这一包钉的是三条路修对后的
 * 用户可见结果：
 * - R8-01 点导航条最上面几根：那一轮的提问顶对齐视口顶、偏差 ≤ 2px（#1·核心）；
 * - R8-02 「滚到底」按钮、导航条最底下那根：最后一行底边贴消息区底边、缝隙 ≤ 24px
 *   （列表 py-3 的 12px + 余量；不再停在一截之上）（#2·核心）；
 * - R8-03 到底后停 2.5s 仍在底（复核收尾开启贴底跟随；新内容来了跟着走的动态段由前端
 *   单测覆盖——真实路径要模型，随集中测试跑 command-live 式造话）（#3·核心）；
 * - R8-04 停在很早的位置，亮条（data-active）就是所在那一轮（#4·核心）；
 * - R8-05 搜索跳转不回归：命中被放到视口内（样板不动，共用量法回归）（#5）；
 * - R8-06 切走再切回，落点不变（±2px）（#6）；
 * - R8-07 帧率量数（#7）：滚动 5 秒采样 rAF 帧间隔，数字进结果——改后在本实例量，
 *   改前基线在已装的不含这些改动的那份包上用同一条脚本量，集中测试对账；
 *   「不比改前卡」的结论由两份数字对账给出，本用例只如实报数。
 *
 * 长会话：用已有的（侧栏会话按会话文件行数挑最长的，行数 ≥ 250 才算「长」——一两百轮
 * 对话约 300+ 行，250 是够用的下界）；没有合用的如实跳过并写明造数办法（挑一个项目、
 * 对着它的某个会话多发几十轮——要模型，随集中测试造）。都不需要模型；不改任何设置，
 * 切走的会话在收尾切回；R8-06 的落点在用例内自我还原。
 *
 * 观察方式（判据以 DOM 为准，不按调色板类名）：
 * - 滚动容器：主列表 [data-turn-scope="main"] 的最近可滚祖先（会话页 flat 模式下是消息区那一层 overflow-y-auto，viewport 助手按它找）；
 * - 轮次行：[data-turn-scope="main"] [data-turn-index="N"]；消息行 [data-message-index]；
 * - 导航条横杠：[data-turn-rail-item="N"]；亮条：横杠里的 span[data-active="true"]；
 * - 滚到底按钮：button[title="滚动到底部"]；
 * - 「滚动稳定」：轮询 scrollTop，连续 700ms 变化 ≤ 1px 视为稳（覆盖 smooth 动画与
 *   复核补滚之间的间隔；最长等 12s）。
 */
import { Skip } from "../kit.mjs";
import { openFromSessionHub } from "./common-v0100.mjs";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { sessionsRootOfInstance } from "../instance-paths.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 算「长会话」的文件行数下界（一两百轮 ≈ 300+ 行；250 是够用的下界）。 */
const LONG_SESSION_LINES = 250;
/** 顶对齐判据（验收 #1「前后不差一行」的可执行口径：提问顶对齐视口顶）。 */
const TOP_ALIGN_TOLERANCE_PX = 2;
/** 贴底判据（验收 #2：最后一行底边贴消息区底边；列表自身 py-3 = 12px + 余量）。 */
const BOTTOM_GAP_TOLERANCE_PX = 24;

/** 消息区主列表（内容画出来了的标志）；flat 模式下滚动容器是它的最近可滚祖先，不是它自己。 */
const viewport = (page) => page.locator('[data-turn-scope="main"]').first();

/** 页面里找到消息区的滚动容器（主列表的最近 overflow 祖先；flat 模式下是消息区那一层 overflow-y-auto）。 */
const VP_FINDER =
  "(() => { const scope = document.querySelector('[data-turn-scope=\"main\"]'); let el = scope && scope.parentElement; while (el && el !== document.body) { if (/(auto|scroll)/.test(getComputedStyle(el).overflowY)) return el; el = el.parentElement; } return null; })()";

/** 当前 scrollTop（量在滚动容器上）。 */
const scrollTopOf = async (page) => page.evaluate(`(() => { const el = ${VP_FINDER}; return el ? el.scrollTop : 0; })()`);

/** 等滚动稳定：连续 stableMs 变化 ≤ 1px 视为稳；超时返回最后位置（如实，不抛）。 */
async function waitScrollSettled(ctx, { stableMs = 700, timeout = 12000 } = {}) {
  const deadline = Date.now() + timeout;
  let last = await scrollTopOf(ctx.page);
  let stableSince = 0;
  while (Date.now() < deadline) {
    await sleep(120);
    const top = await scrollTopOf(ctx.page);
    if (Math.abs(top - last) <= 1) {
      if (!stableSince) stableSince = Date.now();
      if (Date.now() - stableSince >= stableMs) return top;
    } else {
      stableSince = 0;
    }
    last = top;
  }
  return last;
}

/** 第 turnIndex 轮行顶到消息区顶的偏差（正 = 行在视口顶下方；null = 行不在页面上）。 */
const topAlignDelta = (page, turnIndex) =>
  page.evaluate(
    (idx) => {
      const scope = document.querySelector('[data-turn-scope="main"]');
      let vp = scope && scope.parentElement;
      while (vp && vp !== document.body) {
        if (/(auto|scroll)/.test(getComputedStyle(vp).overflowY)) break;
        vp = vp.parentElement;
      }
      const row = document.querySelector(`[data-turn-scope="main"] [data-turn-index="${idx}"]`);
      if (!vp || !row) return null;
      return Math.round(row.getBoundingClientRect().top - vp.getBoundingClientRect().top);
    },
    turnIndex,
  );

/** 最后一行底边到消息区底边的缝隙（非负 = 行底在容器底之上；null = 没有行）。 */
const bottomGap = (page) =>
  page.evaluate(() => {
    const scope = document.querySelector('[data-turn-scope="main"]');
    let vp = scope && scope.parentElement;
    while (vp && vp !== document.body) {
      if (/(auto|scroll)/.test(getComputedStyle(vp).overflowY)) break;
      vp = vp.parentElement;
    }
    const rows = document.querySelectorAll('[data-turn-scope="main"] [data-message-index]');
    if (!vp || rows.length === 0) return null;
    return Math.round(vp.getBoundingClientRect().bottom - rows[rows.length - 1].getBoundingClientRect().bottom);
  });

/** 导航条横杠数（= 轮次数）。没有导航条返回 0。 */
const railCount = (page) => page.locator('[data-turn-rail-item]').count();

/** 当前亮着的是哪一根（data-active 所在横杠的序号；没有 = null）。 */
const activeRailIndex = (page) =>
  page.evaluate(() => {
    const lit = document.querySelector('[data-turn-rail-item] span[data-active="true"]');
    const bar = lit?.closest("[data-turn-rail-item]");
    return bar ? Number(bar.getAttribute("data-turn-rail-item")) : null;
  });

/**
 * 挑当前项目里最长的会话：侧栏行的 data-session-id → 会话文件（文件名含 _<会话号>.jsonl）
 * 按行数取最大。返回 { id, title, lines }；行数不足 LONG_SESSION_LINES 抛 Skip（写明造数办法）。
 */
async function pickLongestSession(ctx) {
  const rows = ctx.page.locator(".chat-sidebar [data-session-id]");
  const n = await rows.count();
  if (!n) throw new Skip("当前项目侧栏没有任何会话（先有会话再来）");
  const candidates = [];
  for (let i = 0; i < Math.min(n, 30); i++) {
    const id = await rows.nth(i).getAttribute("data-session-id");
    const title = ((await rows.nth(i).textContent()) || "").trim().slice(0, 30);
    if (!id) continue;
    candidates.push({ id, title, lines: 0 });
  }
  // 会话文件行数（读不到的按 0 算——量不了的不入选）
  let root;
  try {
    root = sessionsRootOfInstance();
    const projectDirs = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
    for (const c of candidates) {
      for (const dir of projectDirs) {
        const p = join(root, dir.name);
        for (const name of readdirSync(p)) {
          if (name.endsWith(".jsonl") && name.includes(`_${c.id}`)) {
            const fp = join(p, name);
            if (statSync(fp).size > 0) c.lines = readFileSync(fp, "utf8").split("\n").length;
          }
        }
      }
    }
  } catch {
    throw new Skip("读不到这个实例的会话文件根目录（JISHU_AGENT_SESSIONS_DIR / 智能体目录），挑不出长会话");
  }
  candidates.sort((a, b) => b.lines - a.lines);
  const best = candidates[0];
  if (!best || best.lines < LONG_SESSION_LINES) {
    throw new Skip(
      `当前项目最长的会话只有 ${best ? best.lines : 0} 行会话记录（要 ≥ ${LONG_SESSION_LINES} 行才够「长」）。` +
        ` 造数办法：挑常用项目里的一个长会话（几十上百轮对话），或随集中测试用真实长会话跑（对着一个会话多发几十轮要模型，开发期不跑）`,
    );
  }
  return best;
}

/** 打开侧栏里某个会话（按标题精确点行；落点校验交给 lib-pw 的 openSession）。 */
async function openByTitle(ctx, title) {
  const row = ctx.page.locator(".chat-sidebar [data-session-id]").filter({ hasText: title.slice(0, 16) }).first();
  await row.click();
  await sleep(400);
}

/** 点导航条第 index 根并等滚动稳。 */
async function jumpAndSettle(ctx, index) {
  await ctx.page.locator(`[data-turn-rail-item="${index}"]`).click();
  return waitScrollSettled(ctx);
}

export const longScrollCases = [
  {
    id: "R8-01",
    name: "点导航条最上面几根：那一轮提问顶对齐视口顶",
    feature: "长会话滚动到底与导航条定位",
    steps: "挑当前项目最长的会话打开 → 点导航条最上面三根（第 0 / 1 / 2 轮）各一次，每次等滚动稳定 → 量目标行顶到消息区容器顶的偏差",
    expect: "每一根点完落定后，那一轮行的提问顶与消息区顶的偏差 ≤ 2px（前后不差一行的可执行口径）；偏差超出的如实报数判不过",
    needs: "none",
    // 判别线：点横杠落点偏差 > 2px（按 200px 占位估高、一次滚动不复核的旧做法必红）——会红
    run: async (ctx) => {
      const best = await pickLongestSession(ctx);
      await openByTitle(ctx, best.title);
      await viewport(ctx.page).waitFor({ state: "visible", timeout: 8000 });
      const total = await railCount(ctx.page);
      if (total < 3) throw new Skip(`导航条只有 ${total} 根横杠，量不了「最上面几根」（会话不够长）`);
      const results = [];
      for (const index of [0, 1, 2]) {
        await jumpAndSettle(ctx, index);
        const delta = await topAlignDelta(ctx.page, index);
        results.push({ 轮: index, 偏差px: delta });
        if (delta === null) throw new Error(`点第 ${index} 根后页面上找不到第 ${index} 轮的行（扩窗没生效或落点远在视口外）`);
        if (Math.abs(delta) > TOP_ALIGN_TOLERANCE_PX) {
          throw new Error(`点导航条第 ${index} 根：目标行顶偏差 ${delta}px（判据 ≤ ${TOP_ALIGN_TOLERANCE_PX}px）——定位没按真实高度算或复核没补`);
        }
        await ctx.shot(`R801-第${index}轮`);
      }
      return { 会话行数: best.lines, 各轮偏差: results.map((r) => `#${r.轮}:${r.偏差px}px`).join(" ") };
    },
  },
  {
    id: "R8-02",
    name: "「滚到底」按钮与导航条最底下那根：最后一行底边贴消息区底边",
    feature: "长会话滚动到底与导航条定位",
    steps: "长会话先点导航条第 0 根到顶 → 点「滚到底」按钮等稳 → 量最后一行底边到容器底的缝隙 → 再点导航条最底下那根等稳再量",
    expect: "两条路落定后最后一行底边到消息区底边的缝隙 ≤ 24px（列表自身留白 12px + 余量）——不再停在一截之上",
    needs: "none",
    // 判别线：缝隙 > 24px（按当时文档底一次 smooth 不复核的旧做法必红）——会红
    run: async (ctx) => {
      const best = await pickLongestSession(ctx);
      await openByTitle(ctx, best.title);
      await viewport(ctx.page).waitFor({ state: "visible", timeout: 8000 });
      const total = await railCount(ctx.page);
      if (total < 1) throw new Skip("导航条没有横杠（会话里没有用户轮次），量不了");
      const gaps = [];
      await jumpAndSettle(ctx, 0); // 到顶
      const btn = ctx.page.locator('button[title="滚动到底部"]').first();
      await btn.waitFor({ state: "visible", timeout: 6000 });
      await btn.click();
      await waitScrollSettled(ctx);
      const byButton = await bottomGap(ctx.page);
      gaps.push({ 路: "滚到底按钮", 缝隙px: byButton });
      await ctx.shot("R802-滚到底按钮");
      await ctx.page.locator(`[data-turn-rail-item="${total - 1}"]`).click();
      await waitScrollSettled(ctx);
      const byRail = await bottomGap(ctx.page);
      gaps.push({ 路: `导航条最底下那根（第 ${total - 1} 轮）`, 缝隙px: byRail });
      await ctx.shot("R802-导航条最底");
      for (const g of gaps) {
        if (g.缝隙px === null) throw new Error(`${g.路}：落定后页面上没有消息行可量`);
        if (g.缝隙px > BOTTOM_GAP_TOLERANCE_PX) {
          throw new Error(`${g.路}：最后一行底边到消息区底边还差 ${g.缝隙px}px（判据 ≤ ${BOTTOM_GAP_TOLERANCE_PX}px）——没滚到真正的底`);
        }
      }
      return { 会话行数: best.lines, 各路缝隙: gaps.map((g) => `${g.路}:${g.缝隙px}px`).join("；") };
    },
  },
  {
    id: "R8-03",
    name: "到底后停 2.5 秒仍在底（贴底跟随开着）",
    feature: "长会话滚动到底与导航条定位",
    steps: "长会话点「滚到底」按钮等稳 → 记 scrollTop → 停 2.5 秒 → 再量 scrollTop",
    expect: "停在底部（|前后差| ≤ 2px）——复核收尾开启的贴底跟随没有把视图拽离，也没有自己漂移。「新内容来了跟着走」的动态段由前端单测覆盖（随包单测 use-chat-scroll.test），真实路径要模型造新话，随集中测试跑",
    needs: "none",
    // 判别线：滚到底后自己漂离底部，或根本没到底（离底 > 24px）——会红
    run: async (ctx) => {
      const best = await pickLongestSession(ctx);
      await openByTitle(ctx, best.title);
      await viewport(ctx.page).waitFor({ state: "visible", timeout: 8000 });
      const btn = ctx.page.locator('button[title="滚动到底部"]').first();
      await btn.waitFor({ state: "visible", timeout: 6000 }).catch(async () => {
        // 已经在底部（按钮不出现）也算前提成立：先点导航条第 0 根把视图弄到底部之外
        const total = await railCount(ctx.page);
        if (total < 1) throw new Skip("会话没有轮次且已在底部，造不出「离底」前提");
        await jumpAndSettle(ctx, 0);
        await btn.waitFor({ state: "visible", timeout: 6000 });
      });
      await btn.click();
      const settled = await waitScrollSettled(ctx);
      const gap = await bottomGap(ctx.page);
      if (gap !== null && gap > BOTTOM_GAP_TOLERANCE_PX) throw new Error(`滚到底就没到位（缝隙 ${gap}px）`);
      const at = await scrollTopOf(ctx.page);
      await sleep(2500);
      const after = await scrollTopOf(ctx.page);
      await ctx.shot("R803-停2.5s后");
      if (Math.abs(after - at) > 2) throw new Error(`停 2.5s 后视图自己挪了（${at} → ${after}）——跟随没开或漂移`);
      return { 会话行数: best.lines, 落定位置: Math.round(settled), 停二点五秒后: Math.round(after), 缝隙px: gap };
    },
  },
  {
    id: "R8-04",
    name: "停在很早的位置：亮条就是所在那一轮",
    feature: "长会话滚动到底与导航条定位",
    steps: "长会话点导航条第 1 根（很早的位置）等稳 → 读亮条（span[data-active] 所在横杠的序号）→ 再点第 3 根等稳再读",
    expect: "亮条序号与所点的横杠一致（不是「先记住的别的轮」）；页面亮着的横杠恰好一根",
    needs: "none",
    // 判别线：亮条不是所在轮 / 亮了多根 / 没有亮的（旧「先记住你点的」+ 只认画出来的行的
    // 侦测在长会话早期位置会亮错）——会红
    run: async (ctx) => {
      const best = await pickLongestSession(ctx);
      await openByTitle(ctx, best.title);
      await viewport(ctx.page).waitFor({ state: "visible", timeout: 8000 });
      const total = await railCount(ctx.page);
      if (total < 4) throw new Skip(`导航条只有 ${total} 根，量不了「很早的位置」（会话不够长）`);
      const reads = [];
      for (const index of [1, 3]) {
        await jumpAndSettle(ctx, index);
        const lit = await activeRailIndex(ctx.page);
        reads.push({ 点了: index, 亮了: lit });
        if (lit !== index) throw new Error(`停在第 ${index} 轮，导航条亮的是第 ${lit} 根——亮条没按视口顶那一行算`);
        const litCount = await ctx.page.locator('[data-turn-rail-item] span[data-active="true"]').count();
        if (litCount !== 1) throw new Error(`亮着的横杠有 ${litCount} 根（要恰好 1 根）`);
        await ctx.shot(`R804-停第${index}轮`);
      }
      return { 会话行数: best.lines, 核对: reads.map((r) => `点${r.点了}亮${r.亮了}`).join("、") };
    },
  },
  {
    id: "R8-05",
    name: "搜索跳转不回归：命中被放进视口",
    feature: "长会话滚动到底与导航条定位（共用量法的样板，不动也要回归）",
    steps: "长会话从能力中心打开消息搜索面板，输入会话里必有的词（取最后一条消息正文的前 6 个字）→ 面板里列出命中条目（每条一个可点的「消息 N」按钮）→ 点最靠前的一条（离当前位置最远）→ 等滚动稳 → 量命中的那条消息行是否落进消息区视口",
    expect: "点命中条目后，含命中词的那条消息行落在消息区视口内（垂直方向与视口相交）——搜索跳转的量法没有因这次改动偏掉",
    needs: "none",
    // 判别线：点「下一处」后命中不在视口内（共用量法被改坏）——会红
    run: async (ctx) => {
      const best = await pickLongestSession(ctx);
      await openByTitle(ctx, best.title);
      await viewport(ctx.page).waitFor({ state: "visible", timeout: 8000 });
      // 取搜索词：用户气泡的正文前几个字。气泡行的 textContent 带着发话方标签（「用户」），
      // 直接从头切会把标签切进词里（面板里查不到）——从标签后面起切，切出来的词在面板里
      // 查不到命中时再换下一段（长句的中间一段），都查不到才跳过
      const wordCandidates = await ctx.page.evaluate(() => {
        const users = [...document.querySelectorAll('[data-turn-scope="main"] [data-user-message="true"]')];
        const texts = [];
        for (let i = users.length - 1; i >= 0 && texts.length < 4; i--) {
          const text = (users[i].textContent || "").replace(/\s+/g, " ").trim();
          if (text.length >= 12) texts.push(text);
        }
        return texts.flatMap((t) => [t.slice(2, 8).trim(), t.slice(Math.floor(t.length / 2), Math.floor(t.length / 2) + 6).trim()]).filter((w) => w.length >= 4);
      });
      if (!wordCandidates.length) throw new Skip("消息区没有可取词的用户气泡（会话是空的）");
      // 消息搜索是能力中心里的悬浮面板（不是侧栏搜索）：从能力中心点开它的卡片，输入框才在页面上
      await openFromSessionHub(ctx, "session.search");
      const input = ctx.page.locator('input[placeholder="搜索消息…"]').first();
      await input.waitFor({ state: "visible", timeout: 8000 });
      // 消息搜索面板是命中条目列表（每条一个可点的按钮，不是「N / M」计数器）；
      // 逐个候选词试到面板里出现命中条目为止
      const panel = ctx.page.locator('[data-panel-id="session.search"]');
      const entryBtns = panel.getByRole("button", { name: /^消息 \d+/ });
      let sample = null;
      let entryCount = 0;
      for (const w of wordCandidates) {
        await input.fill(w);
        await sleep(900); // 等搜索计划（延迟生效）落地
        entryCount = await entryBtns.count();
        if (entryCount > 0) {
          sample = w;
          break;
        }
      }
      if (!sample) {
        // 还原：面板收起为胶囊再跳
        await ctx.page
          .locator('[data-panel-id="session.search"]')
          .getByRole("button", { name: /收起为胶囊/ })
          .first()
          .click()
          .catch(() => {});
        throw new Skip(`候选词都在面板里查不到命中（试了 ${wordCandidates.length} 个：${wordCandidates.slice(0, 3).join("、")}）`);
      }
      let pick = 0;
      const names = await entryBtns.allTextContents();
      const num = (s) => Number((/消息 (\d+)/.exec(s) || [0, 0])[1]);
      pick = names.reduce((bestI, s, i) => (num(s) < num(names[bestI]) ? i : bestI), 0);
      const targetName = names[pick];
      const scrollTopBefore = await scrollTopOf(ctx.page);
      await entryBtns.nth(pick).click();
      await waitScrollSettled(ctx, { stableMs: 600, timeout: 8000 });
      const inView = await ctx.page.evaluate(
        (word) => {
          const scope = document.querySelector('[data-turn-scope="main"]');
          let vp = scope && scope.parentElement;
          while (vp && vp !== document.body) {
            if (/(auto|scroll)/.test(getComputedStyle(vp).overflowY)) break;
            vp = vp.parentElement;
          }
          if (!vp) return false;
          const vr = vp.getBoundingClientRect();
          const rows = [...document.querySelectorAll('[data-turn-scope="main"] [data-message-index]')].filter((r) =>
            (r.textContent || "").includes(word),
          );
          // 所有含命中词的行里只要有一行在视口里就算「命中被放进视口」（跳转目标行自己）
          const hit = rows.find((r) => {
            const b = r.getBoundingClientRect();
            return b.bottom > vr.top && b.top < vr.bottom;
          });
          return !!hit;
        },
        sample,
      );
      await ctx.shot("R805-命中条目跳转");
      // 还原：把搜索面板收起为胶囊（面板开合是记着的，不收会给后面的用例留一个开着的右侧栏）
      await ctx.page
        .locator('[data-panel-id="session.search"]')
        .getByRole("button", { name: /收起为胶囊/ })
        .first()
        .click()
        .catch(() => {});
      if (!inView) {
        throw new Error(
          `搜索「${sample}」点命中条目「${targetName}」后，含该词的消息行不在消息区视口内（条目 ${entryCount} 条，跳转前 scrollTop ${Math.round(scrollTopBefore)}）——搜索跳转回归了`,
        );
      }
      return { 会话行数: best.lines, 词: sample, 命中条目: entryCount, 点的条目: targetName.trim(), 跳转前: Math.round(scrollTopBefore), 命中在视口内: "是" };
    },
  },
  {
    id: "R8-06",
    name: "切走再切回来：落点不变",
    feature: "长会话滚动到底与导航条定位",
    steps: "长会话点导航条第 1 根等稳 → 记 scrollTop → 切到侧栏另一个会话再切回来 → 等画面稳定 → 再量 scrollTop",
    expect: "落点与切走时一致（±2px）——v0.9.7 需求9 的落位置规矩没有被这次「定位怎么算」的改动带偏",
    needs: "none",
    // 判别线：切回来落点差 > 2px（量高定位改坏恢复链）——会红
    run: async (ctx) => {
      const best = await pickLongestSession(ctx);
      await openByTitle(ctx, best.title);
      await viewport(ctx.page).waitFor({ state: "visible", timeout: 8000 });
      const total = await railCount(ctx.page);
      if (total < 2) throw new Skip("导航条不足 2 根，造不出「停在中途」");
      await jumpAndSettle(ctx, 1);
      const before = await scrollTopOf(ctx.page);
      // 切走：侧栏挑另一个会话
      const rows = ctx.page.locator(".chat-sidebar [data-session-id]");
      const n = await rows.count();
      if (n < 2) throw new Skip("侧栏只有这一个会话，切不走");
      const otherTitle = ((await rows.nth(n - 1).textContent()) || "").trim().slice(0, 16);
      if (otherTitle.includes(best.title.slice(0, 16)) === false) {
        await rows.nth(n - 1).click();
        await sleep(600);
      } else if (n >= 2) {
        await rows.nth(0).click();
        await sleep(600);
      }
      // 切回
      await openByTitle(ctx, best.title);
      await waitScrollSettled(ctx, { stableMs: 700, timeout: 15000 });
      const after = await scrollTopOf(ctx.page);
      await ctx.shot("R806-切回后");
      const diff = Math.abs(after - before);
      if (diff > 2) throw new Error(`切走再切回：落点 ${Math.round(before)} → ${Math.round(after)}（差 ${Math.round(diff)}px > 2px）——落点变了`);
      return { 会话行数: best.lines, 切走时: Math.round(before), 切回后: Math.round(after), 差px: Math.round(diff) };
    },
  },
  {
    id: "R8-07",
    name: "长会话滚动帧率量数（改后数字；改前基线在 2026-12-23-01 包上用同一条脚本量）",
    feature: "长会话滚动到底与导航条定位",
    steps: "长会话从顶部开始 → 5 秒内程序性匀速向下滚到最底（每帧 scrollTop += 40）→ 采样全程 rAF 帧间隔，报：帧数、平均 fps、最长帧间隔、p90 帧间隔",
    expect: "拿到数字即过（量数用例）：判据「不比改前卡」由集中测试把这份改后数字与已装的不含这些改动的那份包（同一条脚本）量出的基线对账得出；对账结论记进测试记录与实施报告",
    needs: "none",
    // 判别线：量不到帧样本（页面冻结 / rAF 不跑）或采样窗内滚动没发生——会红
    run: async (ctx) => {
      const best = await pickLongestSession(ctx);
      await openByTitle(ctx, best.title);
      await viewport(ctx.page).waitFor({ state: "visible", timeout: 8000 });
      await jumpAndSettle(ctx, 0); // 从顶部开始
      const sample = await ctx.page.evaluate(
        () =>
          new Promise((resolve) => {
            const scope0 = document.querySelector('[data-turn-scope="main"]');
            let vp = scope0 && scope0.parentElement;
            while (vp && vp !== document.body) {
              if (/(auto|scroll)/.test(getComputedStyle(vp).overflowY)) break;
              vp = vp.parentElement;
            }
            if (!vp) return resolve(null);
            const gaps = [];
            let last = performance.now();
            let frames = 0;
            const started = last;
            const tick = (now) => {
              gaps.push(now - last);
              last = now;
              frames++;
              vp.scrollTop = Math.min(vp.scrollTop + 40, vp.scrollHeight - vp.clientHeight);
              if (now - started < 5000 && vp.scrollTop < vp.scrollHeight - vp.clientHeight - 1) {
                requestAnimationFrame(tick);
              } else {
                gaps.sort((a, b) => a - b);
                const p90 = gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * 0.9))];
                resolve({
                  ms: Math.round(now - started),
                  frames,
                  fps: Math.round((frames / ((now - started) / 1000)) * 10) / 10,
                  maxGapMs: Math.round(gaps[gaps.length - 1]),
                  p90GapMs: Math.round(p90),
                  scrolledTo: Math.round(vp.scrollTop),
                  docHeight: vp.scrollHeight,
                });
              }
            };
            requestAnimationFrame(tick);
          }),
      );
      await ctx.shot("R807-帧率采样");
      if (!sample || sample.frames < 30) throw new Error(`采样没量到足够的帧（${sample ? sample.frames : 0} 帧 / 5 秒窗）——页面冻结或滚动没发生`);
      return {
        会话行数: best.lines,
        窗口ms: sample.ms,
        帧数: sample.frames,
        平均fps: sample.fps,
        最长帧间隔ms: sample.maxGapMs,
        p90帧间隔ms: sample.p90GapMs,
        改前基线: "留集中测试：在已装的不含这些改动的那份包上跑同一条脚本量基线，两份对账",
      };
    },
  },
];
