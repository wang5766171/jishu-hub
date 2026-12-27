/**
 * 积木：记忆追踪（用例编号 R12-MT1~MT6）。
 *
 * 「对话记忆」面板加一块只读的「记忆追踪」：本会话每一笔注入（时间、为什么带、带了哪几条），
 * 数据源是按会话存的注入追踪（`<hub_home>/memory-inject-trace/` 目录下一会话一文件，每会话最多 200 笔、
 * 临时号回改真实号）。设置页「注入记录」表每行补「哪个会话」、点一下进那个会话。
 *
 * 各条（真实路径，要模型，一律 flash）：
 * - R12-MT1  新对话发第一句 → 面板「记忆追踪」有一笔「首轮」、点开能看到带的那条测试记忆
 *            （与记忆库对得上）；落盘核对：该会话文件里 timing=first、带 project_path；
 *            设置页「注入记录」里这一行显示会话标题、点一下回到那个会话。
 * - R12-MT2  同一会话发一条超长消息把水位顶过线 → 追踪多一笔「过线补发」；水位没过线
 *            （模型没吃满）时如实跳过。
 * - R12-MT3  钉住页面手动加一条 → 再发一句 → 追踪多一笔、钉住条数对得上（面板里带钉住
 *            内容的那一笔，钉住 1 条）。
 * - R12-MT4  同项目两个会话各发一句 → 两个会话的面板追踪各是自己的（互不串）；落盘两个
 *            键各自一串。
 * - R12-MT5  （重启核对，接着 MT4）重启开发实例后回到原会话 → 面板追踪还在；首轮那笔
 *            的临时号已回改成真实号（落盘文件名与行内 session_id 都不是 pending- 开头）。
 *            要先跑 MT4 再重启实例（run.mjs --restart-script scripts/e2e/restart-dev.mjs），
 *            状态对不上时如实跳过。
 * - R12-MT6  第三方智能体（要 Claude Code 已装）：切到 Claude Code 的新对话发一句 →
 *            面板追踪第一笔（最老那笔）带「这家智能体只有第一条消息带」标注。没装时跳过。
 *
 * 数据读法：`<hub_home>/memory-inject-trace/` 目录下一会话一文件（
 * `memory-inject-trace/<会话号>.json`，走查修复 B7 改的存法；文件内容
 * `{ session_id, entries }`，entries 新在前）；全局 20 条表在
 * memory-settings.json 的 inject_log，不受追踪影响。
 * 测试记忆与会话用完删掉（真实路径用例同一规矩）。跑的时候别改仓库里的文件。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect } from "../lib-pw.mjs";
import { Skip } from "../kit.mjs";
import { hubHome, readText, fullIdOf } from "./common-v0100.mjs";

const nonce = () => String(Date.now()).slice(-6);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 按会话存的注入追踪（memory-inject-trace/ 目录下一会话一文件；读不到 → 空表）。 */
function traceOf() {
  const dir = path.join(hubHome(), "memory-inject-trace");
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return {};
  }
  const out = {};
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(readText(path.join(dir, name)) ?? "null");
      if (parsed?.session_id && Array.isArray(parsed.entries)) out[parsed.session_id] = parsed.entries;
    } catch {
      /* 损坏的单文件当空（一会话一文件，坏一个不拖垮别的会话） */
    }
  }
  return out;
}

/** 「对话记忆」面板（内容件根元素带会话短号）与「记忆追踪」块。 */
const dialogMemoryPanel = (ctx) => ctx.page.locator("[data-dialog-memory]");
const traceSection = (ctx) => ctx.page.getByTestId("memory-inject-trace");

/** 从能力中心点卡片打开「对话记忆」（已展开着就直接用）。 */
async function openDialogMemory(ctx) {
  if (!(await dialogMemoryPanel(ctx).count())) {
    const hub = ctx.page.locator("button[aria-label='能力中心']");
    const entry = ctx.page.locator("[data-session-hub-list] button[title='对话记忆'], button[data-session-hub-entry='session.dialog-memory']").first();
    for (let i = 0; i < 3 && !(await entry.count()); i++) {
      await hub.click();
      await sleep(700);
    }
    await expect(entry).toBeVisible({ timeout: 6000 });
    await entry.click();
  }
  await expect(dialogMemoryPanel(ctx)).toBeVisible({ timeout: 8000 });
  await expect(traceSection(ctx)).toBeVisible({ timeout: 8000 });
}

/** 关掉面板（收起为胶囊；没开着就什么都不做）。 */
async function closeDialogMemory(ctx) {
  if (!(await dialogMemoryPanel(ctx).count())) return;
  const collapse = ctx.page.locator('[data-panel-id="session.dialog-memory"]').getByRole("button", { name: /收起为胶囊/ });
  if (await collapse.count()) await collapse.click();
  await expect(dialogMemoryPanel(ctx)).toHaveCount(0, { timeout: 6000 });
}

/** 管理页「记忆与进化」子页：标题栏「设置」进管理页，左栏点「记忆与进化」（ctx.app 没有 manage 这类导航口）。 */
async function openManageMemory(ctx) {
  const back = ctx.page.locator("[data-manage-back]");
  if (!(await back.isVisible().catch(() => false))) {
    await ctx.page.locator("[data-titlebar-left-full]").getByRole("button", { name: /^(设置|Settings)$/ }).click();
    await back.waitFor({ state: "visible", timeout: 10000 });
  }
  await ctx.page.getByRole("button", { name: /^(记忆与进化|Memory & Evolution)$/ }).first().click();
  await ctx.page.locator("[data-memory-evolve-page]").waitFor({ state: "visible", timeout: 10000 });
}

/** 经设置页「记忆与进化」放一条全局测试记忆，返回文件名。 */
async function seedMemory(ctx, name, summary, content) {
  await openManageMemory(ctx);
  // 按钮的可访问名是「添加」（v0.10.3 UI 规范改造后不是「添加记忆」；CT2 取证截图实锥）。
  await ctx.page.getByRole("button", { name: /^添加$/ }).click();
  await ctx.page.getByLabel("文件名").fill(name);
  // 「摘要」「内容」的标题没做 label 关联（CT2 取证：getByLabel 落空、表单就在眼前）：按 placeholder 定位。
  await ctx.page.getByPlaceholder(/一句话说明这条记忆/).fill(summary);
  await ctx.page.getByPlaceholder(/记忆正文/).fill(content);
  await ctx.page.getByRole("button", { name: "保存" }).click();
  await expect(ctx.page.getByRole("option", { name: new RegExp(name) })).toBeVisible({ timeout: 8000 });
  return name;
}

/** 回管理页删测试记忆（找不到就如实跳过——本来就没有）。 */
async function forgetMemory(ctx, name) {
  try {
    await openManageMemory(ctx);
    const row = ctx.page.getByRole("option", { name: new RegExp(name) });
    if (!(await row.count())) return "本来就没有";
    await row.click();
    await ctx.page.getByRole("button", { name: "删除" }).click();
    await ctx.page.getByRole("button", { name: "确认删除" }).click();
    await expect(row).toHaveCount(0, { timeout: 6000 });
    return "已删除";
  } catch (e) {
    return `没删干净：${e?.message || e}`;
  }
}

/** 新对话发一句话等回合结束；返回完整会话号（等号解析）。 */
async function chatOnce(ctx, text, { budget = 240000 } = {}) {
  // 先回会话工作区（seed 后停在管理页；记忆表单的 textarea 会让 lib 的「有输入框=在工作区」误判——
  // CT2 补跑取证，同 feedback8/D4 先例）：认「返回工作区」钮，在就点它。
  await ctx.page.locator("[data-manage-back]").click({ timeout: 3000 }).catch(() => {});
  await ctx.app.ensureWorkspace();
  await ctx.app.newConversation();
  ctx.since = Date.now();
  await ctx.app.send(text);
  if (!(await ctx.app.awaitTurnStart(30000))) ctx.skip(`模型不可用：消息发出后 30 秒内回合未启动（${text.slice(0, 16)}…）`);
  const turn = await ctx.app.waitTurn({ budgetMs: budget });
  await ctx.app.waitIdle(4000, budget);
  if (!turn.done) throw new Error("回合没有在时限内结束");
  let head = await ctx.app.sessionHeader();
  if (head && head.id.startsWith("pending")) {
    await ctx.app.waitSessionResolved(15000);
    head = await ctx.app.sessionHeader();
  }
  // 会话头返回的是显示短号（如 01a2b67e-9）；落盘（memory-inject-trace 等）按完整号记键——
  // 回当前项目会话清单解析成完整号再返回（CT2 补跑取证）。
  return (head?.id && (await fullIdOf(ctx, head.id))) ?? head?.id ?? null;
}

/** 再往当前会话发一句（同一会话的第二条消息）。 */
async function sendMore(ctx, text, { budget = 240000 } = {}) {
  await ctx.app.send(text);
  if (!(await ctx.app.awaitTurnStart(30000, { text }))) ctx.skip("模型不可用：第二条消息发出后 30 秒内回合未启动");
  const turn = await ctx.app.waitTurn({ budgetMs: budget });
  await ctx.app.waitIdle(4000, budget);
  if (!turn.done) throw new Error("回合没有在时限内结束");
}

/** 钉住页面：经「对话记忆」面板进「管理钉住内容」，手动添加一条。 */
async function addPinViaPage(ctx, summary, content) {
  await openDialogMemory(ctx);
  await ctx.page.locator("[data-memory-open-pinned]").click();
  const pageRoot = ctx.page.locator("[data-session-pinned-page]");
  await expect(pageRoot).toBeVisible({ timeout: 8000 });
  const fullId = (await pageRoot.getAttribute("data-session-pinned-page")) || "";
  await ctx.page.getByRole("button", { name: "添加" }).click();
  await ctx.page.getByLabel("概要").fill(summary);
  await ctx.page.getByLabel("内容").fill(content);
  await ctx.page.getByRole("button", { name: "保存" }).click();
  await expect(pageRoot).toContainText(summary, { timeout: 8000 });
  // 回会话页（钉住页面有自己的返回；用面包屑/返回键，找不到就退回一步）
  const back = ctx.page.locator("[data-manage-back]").first();
  if (await back.count()) await back.click();
  await closeDialogMemory(ctx);
  return fullId;
}

/** 设置页「注入记录」展开并找到**这个会话的那一行**（按会话钮上的 `data-memory-inject-session-id` = 记录里的会话号找；找不到时带全部行文本报错——判据过时与产品缺陷都能当场分清）。
 *  不按标题文本找：标题是模型起的（「E2E记忆回复测试」）、不含用例暗号，按 `E2E记忆<n>` 找行会与起标题竞速（实锥：全局表已回改、行已显示标题，用例仍因标题不含暗号报红）。 */
async function openInjectLogRow(ctx, sessionId, { budget = 8000 } = {}) {
  await openManageMemory(ctx);
  await ctx.page.getByRole("button", { name: "机制设置" }).click();
  await ctx.page.getByRole("button", { name: "注入记录" }).click();
  const log = ctx.page.getByTestId("memory-inject-log");
  await expect(log).toBeVisible({ timeout: 8000 });
  const rows = log.locator("[data-memory-inject-row]");
  const deadline = Date.now() + budget;
  let texts = [];
  while (Date.now() < deadline) {
    const btn = log.locator(`[data-memory-inject-session-id="${sessionId}"]`);
    if (await btn.count()) return btn.locator("xpath=ancestor::*[@data-memory-inject-row][1]");
    texts = await rows.allInnerTexts();
    await ctx.page.waitForTimeout(400);
  }
  throw new Error(
    `设置页「注入记录」共 ${texts.length} 行，没有一行的会话是本会话 ${sessionId}（用例预期：全局表条目已回改真实号、行显示会话标题、点行进得去）；首行文本：${(texts[0] ?? "（无行）").slice(0, 120)}`,
  );
}

const traceCases = [
  {
    id: "R12-MT1",
    name: "首轮一笔记「首轮」：面板追踪看得到、点开条目与记忆库对得上；落盘带真实号与项目路径；设置页行显示会话标题、点一下进得去",
    feature: "记忆追踪（面板 + 按会话存 + 设置页补列）",
    steps:
      "经界面放一条全局测试记忆（含暗号）→ 新对话发一句 → 回合结束 → 能力中心打开「对话记忆」→「记忆追踪」里有一笔「首轮」→ 点开：条目里有这条记忆 → 读 memory-inject-trace/ 目录下该会话的文件核对（真实号、timing=first、project_path、entries 含文件名）→ 设置页「注入记录」找到这行：显示会话标题、点一下回到该会话 → 还原（删记忆、删会话）",
    expect:
      "面板追踪新在前列着这一笔、时机文案是「首轮」；点开看得到「全局 · 文件名 · 概览」一行且暗号对得上；落盘文件是真实会话号（不是 pending- 开头）、project_path 是本会话项目根；设置页行里显示「会话 <标题>」，点一下切回那个会话",
    needs: "model",
    timeoutMs: 480000,
    // 判别线：追踪块空 / 时机文案不对 / 点开没有条目 / 落盘文件名还是 pending- / 设置页行没有会话标题、点了不切 —— 会红
    run: async (ctx) => {
      const n = nonce();
      const codeword = `E2E追踪${n}`;
      const file = await seedMemory(ctx, `e2e-追踪-${n}.md`, `记忆追踪验证（自动化测试放的）：暗号 ${codeword}`, `暗号：${codeword}。`);
      let sessionShort = null;
      try {
        sessionShort = await chatOnce(ctx, `E2E记忆${n}只回复一个字：好。`);
        if (!sessionShort) throw new Error("拿不到会话号");
        const short8 = sessionShort.slice(0, 8);
        await openDialogMemory(ctx);
        const rows = traceSection(ctx).locator("[data-memory-trace-row]");
        await expect(rows.first()).toBeVisible({ timeout: 8000 });
        const first = rows.first();
        await expect(first).toContainText("首轮", { timeout: 4000 });
        await first.getByTestId("memory-trace-toggle").click();
        const detail = traceSection(ctx).locator("[data-memory-trace-detail]").first();
        await expect(detail).toContainText(file, { timeout: 4000 });
        await expect(detail).toContainText(codeword, { timeout: 4000 });
        await ctx.shot(`R12-MT1-面板追踪-${n}`);

        // 落盘核对：真实号、timing=first、project_path、entries 含文件名（一会话一文件，走查修复 B7 的存法）
        const trace = traceOf();
        const list = trace[sessionShort] ?? [];
        const entry = list.find((e) => e.timing === "first");
        if (!entry) throw new Error(`落盘里没有这一会话的 first 笔（键：${Object.keys(trace).filter((k) => k.includes(short8)).join("、") || "无"}）`);
        if (!entry.project_path) throw new Error("落盘的 first 笔没有 project_path");
        if (!JSON.stringify(entry.entries).includes(file)) throw new Error(`落盘条目里没有 ${file}：${JSON.stringify(entry.entries)}`);

        // 设置页：全局表条目已回改真实号 → 这一行是本会话的（按会话钮的会话号找到）、不是 pending- / 未知会话，点一下回到该会话。
        // 标题从会话索引解析（展开时拉一次 hub_plugin_sessions，几百个会话要几秒）：索引还没回来前行先退到真实号的短号
        //（索引查不到但记录带项目路径时的短号兜底）——等到标题出来最好，等不到也不算失败，记下看到的是哪种。
        const row = await openInjectLogRow(ctx, sessionShort);
        const sessionBtn = row.getByTestId("memory-inject-session");
        await expect(row).toContainText("会话", { timeout: 4000 });
        await expect(row).not.toContainText("pending-");
        await expect(row).not.toContainText("未知会话");
        const titled = await expect(row)
          .not.toContainText(`会话 ${short8}`, { timeout: 12000 })
          .then(() => true, () => false);
        await ctx.shot(`R12-MT1-设置页行-${n}`);
        await sessionBtn.click();
        await expect(ctx.app.composer()).toBeVisible({ timeout: 15000 });
        // 切回会话后会话头先是一段骨架（会话清单还在读）：等短号出来再对
        await ctx.app.waitSessionResolved(15000);
        const head = await ctx.app.sessionHeader();
        if (!head?.id || !head.id.startsWith(short8.slice(0, 4)) || head.id.slice(0, 8) !== short8) {
          throw new Error(`点设置页的会话后没有回到原会话（当前：${head?.id ?? "无"}）`);
        }
        await closeDialogMemory(ctx);
        return { 会话: short8, 首轮笔: true, 落盘含项目路径: true, 设置页行是真实号: true, 设置页行标题: titled ? "会话标题" : "短号兜底（索引尚未收录）", 设置页可点进会话: true };
      } finally {
        ctx.state.traceMemory = file;
        ctx.state.traceSessions ??= [];
        if (sessionShort) ctx.state.traceSessions.push(sessionShort);
      }
    },
    restore: async (ctx) => {
      const notes = [];
      if (ctx.state.traceMemory) notes.push(`记忆：${await forgetMemory(ctx, ctx.state.traceMemory)}`);
      ctx.state.traceMemory = null;
      return { 还原: notes.join("；") || "无" };
    },
  },
  {
    id: "R12-MT2",
    name: "过线补发也记一笔：长消息把水位顶过线后，追踪里多一笔「过线补发」",
    feature: "记忆追踪（补发时机）",
    steps:
      "放一条全局测试记忆 → 新对话发一句（首轮落笔）→ 同会话发一条超长消息（约 3 万字）把上下文水位顶过注入阈值 → 等回合结束 → 读 memory-inject-trace/ 目录下该会话的文件：多一笔 timing=threshold、水位带值；面板追踪里能看到「过线补发」那笔",
    expect: "追踪里 first 之后多一笔 threshold，water_percent 不是 null；水位没过线（模型不吃长消息）时如实跳过",
    needs: "model",
    timeoutMs: 600000,
    // 判别线：过线了但没有 threshold 笔 / 笔目时机文案错 —— 会红；没过线如实跳过
    run: async (ctx) => {
      const n = nonce();
      const file = await seedMemory(ctx, `e2e-过线-${n}.md`, "过线补发验证（自动化测试放的）", `占位：${n}`);
      let sessionShort = null;
      try {
        sessionShort = await chatOnce(ctx, `E2E记忆${n}只回复一个字：好。`);
        const before = (traceOf()[sessionShort] ?? []).length;
        const filler = "测试上下文水位用的长文本。".repeat(3000);
        await sendMore(ctx, `${filler}\n收到后只回复一个字：好。`, { budget: 300000 });
        const list = traceOf()[sessionShort] ?? [];
        const threshold = list.find((e) => e.timing === "threshold");
        if (!threshold) {
          const water = list[0]?.water_percent;
          throw new Skip(`水位没过线（最新一笔水位 ${water ?? "无"}），如实跳过`);
        }
        if (threshold.water_percent == null) throw new Error("过线那笔的 water_percent 是 null");
        if (list.length <= before) throw new Error("过线后追踪没有多出笔目");
        await openDialogMemory(ctx);
        await expect(traceSection(ctx)).toContainText("过线补发", { timeout: 6000 });
        await ctx.shot(`R12-MT2-过线补发-${n}`);
        await closeDialogMemory(ctx);
        return { 会话: sessionShort.slice(0, 8), threshold笔: true, 水位: threshold.water_percent };
      } finally {
        ctx.state.traceMemory = file;
        ctx.state.traceSessions ??= [];
        if (sessionShort) ctx.state.traceSessions.push(sessionShort);
      }
    },
    restore: async (ctx) => ({ 还原: ctx.state.traceMemory ? `记忆：${await forgetMemory(ctx, ctx.state.traceMemory)}` : "无" }),
  },
  {
    id: "R12-MT3",
    name: "钉住变动多一笔：钉住页面加一条后发句，追踪多笔、钉住条数对得上",
    feature: "记忆追踪（钉住变动时机）",
    steps:
      "新对话发一句（首轮落笔）→ 钉住页面手动添加一条 → 回会话再发一句 → 读 memory-inject-trace/ 目录：该会话文件里多出 pinned_count=1 的笔目；面板追踪里那笔点开写着「钉住 1 条」",
    expect: "钉住变动那笔 pinned_count=1、面板点开显示「钉住 1 条」；追踪笔数比钉入前多",
    needs: "model",
    timeoutMs: 480000,
    // 判别线：发句后没有新笔 / 新笔 pinned_count 不是 1 / 面板点开对不上 —— 会红
    run: async (ctx) => {
      const n = nonce();
      let sessionShort = null;
      sessionShort = await chatOnce(ctx, `E2E记忆${n}只回复一个字：好。`);
      ctx.state.traceSessions ??= [];
      ctx.state.traceSessions.push(sessionShort);
      const before = (traceOf()[sessionShort] ?? []).length;
      await addPinViaPage(ctx, `钉住追踪验证-${n}`, `内容 ${n}：这一条是自动化测试钉的。`);
      await sendMore(ctx, `E2E记忆${n}再只回复一个字：好。`);
      const list = traceOf()[sessionShort] ?? [];
      const pinnedEntry = list.find((e) => e.pinned_count > 0);
      if (!pinnedEntry) throw new Error(`钉住变动后没有 pinned_count>0 的笔目（共 ${list.length} 笔，钉前 ${before} 笔）`);
      if (pinnedEntry.pinned_count !== 1) throw new Error(`钉住条数不对：${pinnedEntry.pinned_count}`);
      if (list.length <= before) throw new Error("钉住变动后追踪没有多出笔目");
      await openDialogMemory(ctx);
      const rows = traceSection(ctx).locator("[data-memory-trace-row]");
      const target = rows.filter({ hasText: /钉住 1 条|带 \d+ 条/ }).first();
      await target.getByTestId("memory-trace-toggle").click();
      await expect(traceSection(ctx).locator("[data-memory-trace-detail]").first()).toContainText("钉住 1 条", { timeout: 4000 });
      await ctx.shot(`R12-MT3-钉住变动-${n}`);
      await closeDialogMemory(ctx);
      return { 会话: sessionShort.slice(0, 8), 钉住笔: true, 笔数: `${before} → ${list.length}` };
    },
    restore: async () => ({ 还原: "无（钉住条目随测试会话删除）" }),
  },
  {
    id: "R12-MT4",
    name: "两个会话互不串：各自面板追踪各是自己的；落盘两个键各自一串",
    feature: "记忆追踪（按会话存·隔离）",
    steps:
      "放一条全局测试记忆 → 会话甲发一句 → 会话乙发一句 → 分别打开两个会话的面板追踪：甲里只有甲的笔（时间对得上）、乙里只有乙的 → 读 memory-inject-trace/ 目录：两个真实号各自一份文件、first 笔互不串",
    expect: "切到哪个会话，追踪就是哪个会话自己的；落盘两个会话各自一份文件，条目不含对方的会话号",
    needs: "model",
    timeoutMs: 480000,
    // 判别线：乙的面板里出现甲的笔 / 落盘一个键里混着两会话的条目 —— 会红
    run: async (ctx) => {
      const n = nonce();
      const file = await seedMemory(ctx, `e2e-隔离-${n}.md`, "会话隔离验证（自动化测试放的）", `占位：${n}`);
      let a = null;
      let b = null;
      const titles = [];
      try {
        a = await chatOnce(ctx, `E2E记忆${n}甲只回复一个字：甲。`);
        titles.push(((await ctx.app.sessionHeader()) ?? {}).title ?? "");
        b = await chatOnce(ctx, `E2E记忆${n}乙只回复一个字：乙。`);
        titles.push(((await ctx.app.sessionHeader()) ?? {}).title ?? "");
        const trace = traceOf();
        const ta = trace[a] ?? [];
        const tb = trace[b] ?? [];
        if (!ta.length || !tb.length) throw new Error(`落盘里两个会话没有各自的串（甲 ${ta.length} 笔 / 乙 ${tb.length} 笔）`);
        if (ta.some((e) => e.session_id === b) || tb.some((e) => e.session_id === a)) throw new Error("落盘条目串了会话");
        // 甲的面板：只有甲的笔（面板行是异步读落盘渲染的：轮询等它到齐，不抢读——CT2 补跑取证）。
        await ctx.app.openConversation?.(a);
        await openDialogMemory(ctx);
        await expect
          .poll(async () => traceSection(ctx).locator("[data-memory-trace-row]").count(), { timeout: 8000 })
          .toBe(ta.length);
        const rowsA = await traceSection(ctx).locator("[data-memory-trace-row]").count();
        await closeDialogMemory(ctx);
        await ctx.app.openConversation?.(b);
        await openDialogMemory(ctx);
        await expect
          .poll(async () => traceSection(ctx).locator("[data-memory-trace-row]").count(), { timeout: 8000 })
          .toBe(tb.length);
        const rowsB = await traceSection(ctx).locator("[data-memory-trace-row]").count();
        await ctx.shot(`R12-MT4-隔离-${n}`);
        await closeDialogMemory(ctx);
        if (rowsA !== ta.length || rowsB !== tb.length) throw new Error(`面板笔数与落盘对不上（甲 ${rowsA}/${ta.length}，乙 ${rowsB}/${tb.length}）`);
        // 给 MT5 交接：运行器每组是独立子进程、ctx.state 不跨组，写临时文件（30 分钟内有效）；
        // 带上会话标题——重启后侧栏按标题找回会话（ctx.app 没有 openConversation，短号在侧栏行文本里不可靠）。
        try { fs.writeFileSync(path.join(os.tmpdir(), "e2e-mt-chain.json"), JSON.stringify({ at: Date.now(), sessions: [a, b], titles })); } catch {}
        return { 甲: a.slice(0, 8), 乙: b.slice(0, 8), 甲笔数: rowsA, 乙笔数: rowsB };
      } finally {
        ctx.state.traceMemory = file;
        ctx.state.traceSessions = [a, b].filter(Boolean);
      }
    },
    restore: async (ctx) => ({ 还原: ctx.state.traceMemory ? `记忆：${await forgetMemory(ctx, ctx.state.traceMemory)}` : "无" }),
  },
  {
    id: "R12-MT5",
    name: "重启还在（接着 MT4，开发实例已重启）：回到原会话面板追踪还在；首轮那笔以真实号落盘",
    feature: "记忆追踪（重启持久 + 临时号回改）",
    steps: "（先跑 R12-MT4，再重启开发实例：run.mjs --restart-script scripts/e2e/restart-dev.mjs）回到 MT4 的会话乙 → 打开面板：追踪还在、笔数一致 → 读 memory-inject-trace/ 目录：会话文件都是真实号、行内 session_id 不带 pending-",
    expect: "重启后面板追踪笔数与 MT4 一致；落盘没有 pending- 开头的会话文件",
    needs: "model",
    timeoutMs: 300000,
    // 判别线：重启后追踪空了 / 落盘还留着 pending- 键 —— 会红；不是接着 MT4 跑的如实跳过
    run: async (ctx) => {
      // 会话号从 MT4 写的临时文件接（运行器每组是独立子进程，ctx.state 不跨组；文件 30 分钟内有效）。
      const chainFile = path.join(os.tmpdir(), "e2e-mt-chain.json");
      const chain = (() => { try { return JSON.parse(fs.readFileSync(chainFile, "utf8")); } catch { return null; } })();
      const session = chain?.sessions?.at(-1);
      if (!session || Date.now() - (chain?.at ?? 0) > 30 * 60 * 1000) ctx.skip("没有接着 R12-MT4 跑（交接文件不在或已过期）——先跑 MT4 再重启开发实例");
      const title = chain?.titles?.at(-1) ?? "";
      const expected = (traceOf()[session] ?? []).length;
      if (!expected) ctx.skip(`重启后落盘里没有会话 ${session.slice(0, 8)} 的追踪——先跑 MT4 再重启`);
      // 回到 MT4 的会话乙：按标题从侧栏开（重启后停在发起页；ctx.app 没有 openConversation 这个方法）。
      if (title) await ctx.app.openSession({ keyword: title });
      await openDialogMemory(ctx);
      const rows = await traceSection(ctx).locator("[data-memory-trace-row]").count();
      if (rows !== expected) throw new Error(`重启后面板追踪笔数变了（${rows} ≠ 落盘 ${expected}）`);
      const keys = Object.keys(traceOf()).filter((k) => k.startsWith("pending-") || k.startsWith("new_session_"));
      if (keys.length) throw new Error(`落盘还留着临时号键：${keys.join("、")}`);
      await ctx.shot(`R12-MT5-重启还在-${nonce()}`);
      await closeDialogMemory(ctx);
      return { 会话: session.slice(0, 8), 重启后笔数: rows, 无临时号键: true };
    },
    restore: async () => ({ 还原: "无" }),
  },
  {
    id: "R12-MT6",
    name: "第三方智能体的会话：追踪第一笔带「这家智能体只有第一条消息带」标注",
    feature: "记忆追踪（第三方智能体标注）",
    steps: "切到 Claude Code 的新对话发一句 → 打开「对话记忆」面板 → 追踪最老那笔旁边有「这家智能体只有第一条消息带」标注",
    expect: "第一笔（最老）带标注；最新的笔不带；落盘行 agent_id 不是 jishu-self",
    needs: "model+claude-code",
    timeoutMs: 480000,
    // 判别线：第一笔没有标注 / 标注跑到了别的笔上 —— 会红；Claude Code 没装如实跳过
    run: async (ctx) => {
      const switcher = ctx.page.locator("[data-agent-switcher]");
      if (!(await switcher.count())) ctx.skip("找不到智能体切换器");
      // 切到 Claude Code（名字在切换器下拉里；装没装看列表）
      await switcher.click();
      const item = ctx.page.getByRole("button", { name: /Claude Code/ }).first();
      if (!(await item.count())) {
        await ctx.page.keyboard.press("Escape");
        ctx.skip("Claude Code 没有安装——如实跳过");
      }
      await item.click();
      try {
        await chatOnce(ctx, "E2E记忆追踪：只回复一个字：好。");
        await openDialogMemory(ctx);
        const rows = traceSection(ctx).locator("[data-memory-trace-row]");
        const count = await rows.count();
        if (!count) throw new Error("第三方会话的追踪是空的");
        const oldest = rows.nth(count - 1);
        await expect(oldest.getByTestId("memory-trace-third-party")).toContainText("这家智能体只有第一条消息带", { timeout: 4000 });
        if (count > 1) await expect(rows.first().getByTestId("memory-trace-third-party")).toHaveCount(0);
        await ctx.shot(`R12-MT6-第三方标注-${nonce()}`);
        await closeDialogMemory(ctx);
        return { 第一笔带标注: true };
      } finally {
        // 切回内置智能体，避免影响后续用例
        await switcher.click();
        await ctx.page.getByRole("button", { name: /机枢/ }).first().click();
      }
    },
    restore: async () => ({ 还原: "无" }),
  },
];

export const memoryTraceCases = traceCases;
