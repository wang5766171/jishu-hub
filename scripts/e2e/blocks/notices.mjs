/**
 * 场景包：v0.10.1 需求1 D11 甲——会话里的四类提示（缓存未命中 / 保温花费 / 压缩花费 / 推理丢失）。
 *
 * 四类里这一包走两条真实路径：「缓存未命中」和「压缩花费」。这两条在这台机器的智谱渠道上走得出来
 * （渠道会报读到的缓存数——两轮长消息的第二轮只读到一百多个；手动压缩一定有用量）。另外两类走不出来：
 * 保温要标了缓存有效期的模型（本机渠道不保温）、推理丢失要真的提供商扣了推理——它们的判定靠真引擎录下来的
 * 夹具（scripts/e2e/blocks/engine-probe.mjs 的 notices / notices-idle 场景）在后端用例里走，这里不造数据。
 *
 * flash 没有价格，所以提示里只有 token 数、不带钱（引擎报的花费是 0，不到 1 分钱不写钱）。
 *
 * 这条用例会真的改设置（行为页的两个提示开关，存进 settings.json 的 notices）再改回去：开工时记下设置文件的
 * 原样，收尾在 restore 里逐字节写回、读回核对。会话留在项目里不删（用例自己新建）。
 * 断言不只靠新加的 data-notice：每一行先按长相（文字）找，找不到就是红；该写多少 token 是从会话落盘
 * 的用量里按引擎的规则现算的（只读），再和界面上写的对。
 *
 * **跑的时候别改仓库里的文件**：开发实例的 Vite 监着整个仓库，改一个 .md 也会让页面整页重载，用例就断了
 * （2026-12-09 第一遍就是这样失败的：压缩在跑的时候我改了两份文档）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect } from "../lib-pw.mjs";
import { backToWorkspaceButton, pickChatModel, restoreChinese, settleWorkspace, switchToEnglish } from "./common-v0100.mjs";
import { growCompactableSession, startCompaction, waitCompactionDone } from "./compact.mjs";
import { reloadIntoSession } from "./fix-round.mjs";
import { manageAgentIdOf, openBehaviorPageOfJishu, waitUntil } from "./v0101-ui.mjs";

/** Pi 设置里 notices 下的四个键（和界面、后端同序）。 */
const NOTICE_KEYS = ["cacheMisses", "cacheWarming", "compactionCosts", "reasoningDrops"];
/** 中文界面上四个开关的名字，位置和 NOTICE_KEYS 对应。 */
const LABELS_ZH = ["缓存未命中时提示", "显示保温花费", "显示压缩花费", "推理丢失时提示"];
/** 金额那一段：引擎报的花费不到 1 分钱就不写。 */
const COST_ZH = String.raw`(?:（约 \$\d+\.\d{2}）)?`;
const COST_EN = String.raw`(?: \(~\$\d+\.\d{2}\))?`;
/**
 * 四种提示行的样子（中英各两行）。缓存未命中那一行前面可能带「切换模型后」或「空闲 N 分钟后」。
 * 导出来给自测和别的场景包用。
 */
export const NOTICE_LINES = {
  missZh: new RegExp(String.raw`^(?:缓存未命中|切换模型后缓存未命中|空闲 \d+ 分钟后缓存未命中)：[\d.,]+[kM]? 个 token 重新计费` + COST_ZH + "$"),
  missEn: new RegExp(String.raw`^(?:Cache miss|Cache miss after model switch|Cache miss after \d+m idle): [\d.,]+[kM]? tokens re-billed` + COST_EN + "$"),
  compactZh: new RegExp(String.raw`^压缩：计费 [\d.,]+[kM]? 个 token` + COST_ZH + "$"),
  compactEn: new RegExp(String.raw`^Compaction: [\d.,]+[kM]? tokens billed` + COST_EN + "$"),
};

/** 引擎的门槛（和后端 session_notices 里的一样）：少读了这么多 token 以上、或多花了这么多钱才提示。 */
const NOTICE_MIN_TOKENS = 20_000;
const NOTICE_MIN_COST = 0.1;

/** 和界面同一个写法：千以下照原数，千留一位小数，百万留两位。 */
function tokensText(value) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return String(value);
}
const costText = (cost) => (cost >= 0.01 ? `约 $${cost.toFixed(2)}` : "");

const settingsPath = path.join(os.homedir(), ".jishu-agent", "agent", "settings.json");
/** 后端这一份设置里的四个开关：没设、不是布尔的当关（和界面、后端同一条规矩）。 */
const switchesIn = (config) => Object.fromEntries(NOTICE_KEYS.map((key) => [key, config?.notices?.[key] === true]));
/** 两个对象按排好序的键比（不看键的先后）。 */
const sameSwitches = (a, b) => NOTICE_KEYS.every((key) => a?.[key] === b?.[key]);
const lastLine = (page, pattern) => page.getByText(pattern).last();
/** 把一样东西滚到消息区中间、等一拍再截图——打开会话时视图停在开头，长会话看不到底下那几行。 */
async function lookAt(page, locator) {
  await locator.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(400);
}

/**
 * 会话落盘里的用量（只读，和 lib-pw 的「落盘真值」同一个找法：按会话号找最新的那份 jsonl）。
 * 返回 { assistants: [每条助手回复的用量], compaction: 压缩条目的用量 }；找不到文件返回 null。
 */
function sessionUsageOf(shortId) {
  const root = process.env.JISHU_AGENT_SESSIONS_DIR || path.join(os.homedir(), ".jishu-agent", "agent", "sessions");
  const hits = [];
  (function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.includes(`_${shortId}`) && entry.name.endsWith(".jsonl")) hits.push(full);
    }
  })(root);
  if (!hits.length) return null;
  hits.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  const out = { assistants: [], compaction: null };
  for (const line of fs.readFileSync(hits[0], "utf8").split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type === "message" && entry.message?.role === "assistant" && entry.message.usage) {
      out.assistants.push(entry.message.usage);
    } else if (entry.type === "compaction" && entry.usage) {
      out.compaction = entry.usage;
    }
  }
  return out;
}

const promptOf = (usage) => (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);

/**
 * 按引擎的规则，从落盘的用量里算出「最后一条助手回复该不该有缓存未命中的提示」。
 * 返回 { shown: false } 或 { shown: true, tokens, text }。只报可观察的事实：少读了多少个 token、多花了多少钱。
 */
function expectedMissLine(assistants) {
  if (assistants.length < 2) return { shown: false, why: "助手回复不足两条" };
  const previous = assistants[assistants.length - 2];
  const last = assistants[assistants.length - 1];
  const missed = Math.min(promptOf(previous), promptOf(last)) - (last.cacheRead ?? 0);
  if (missed <= 1024) return { shown: false, why: `只少读 ${missed} 个` };
  const paidTokens = (last.input ?? 0) + (last.cacheWrite ?? 0);
  const paidPerToken = paidTokens > 0 ? ((last.cost?.input ?? 0) + (last.cost?.cacheWrite ?? 0)) / paidTokens : 0;
  const readPerToken = (last.cacheRead ?? 0) > 0 ? (last.cost?.cacheRead ?? 0) / last.cacheRead : 0;
  const cost = missed * Math.max(0, paidPerToken - readPerToken);
  if (missed < NOTICE_MIN_TOKENS && cost < NOTICE_MIN_COST) return { shown: false, why: `少读 ${missed} 个、多花 $${cost}，不到门槛` };
  return { shown: true, tokens: missed, text: `缓存未命中：${tokensText(missed)} 个 token 重新计费${costText(cost) ? `（${costText(cost)}）` : ""}` };
}

/** 压缩花费那一行该写什么（按落盘的用量）。 */
function expectedCompactionLine(usage) {
  const tokens = promptOf(usage) + (usage.output ?? 0);
  const cost = usage.cost?.total ?? 0;
  return `压缩：计费 ${tokensText(tokens)} 个 token${costText(cost) ? `（${costText(cost)}）` : ""}`;
}

/**
 * 行为页上把四个开关勾成 want 的样子、点页头「保存」，等后端落盘。回到行为页之前先把工作区理顺。
 * want 和存着的一样时保存钮是灰的——调用方自己判断要不要调。
 */
async function setNoticesAndSave(ctx, want) {
  const { page } = ctx;
  await openBehaviorPageOfJishu(ctx);
  const agentId = await manageAgentIdOf(ctx);
  for (const key of NOTICE_KEYS) {
    const box = page.locator(`#jishu-notice-${key}`);
    await expect(box).toBeVisible({ timeout: 8000 });
    if ((await box.isChecked()) !== want[key]) await box.click();
  }
  const save = page.getByRole("button", { name: /^(保存|Save)$/ }).first();
  await waitUntil(async () => save.isEnabled(), "页头「保存」能点（动了开关之后）", 8000);
  await save.click();
  await waitUntil(async () => sameSwitches(switchesIn(await ctx.app.invoke("load_config", { agentId })), want), "四个开关落盘", 15000);
}

/**
 * 不重载页面回到指定会话（中英文界面下都认）：回工作区 → 侧栏搜索缩到这个会话 → 逐行点开、
 * 按会话头短 id 校验落点（读错会话会产生假缺陷）。要「重开会话」（读会话文件）用 reloadIntoSession。
 */
async function openSessionByKeyword(ctx, { shortId, keyword }) {
  const { app, page } = ctx;
  const back = backToWorkspaceButton(page);
  if (await back.isVisible().catch(() => false)) await back.first().click({ timeout: 5000 }).catch(() => {});
  await app.ensureWorkspace();
  const box = app.sidebar().locator("input").first();
  await box.fill(keyword);
  await app.sleep(1200);
  const rows = app.sidebar().locator("button.flex-col.items-start");
  const count = await rows.count();
  let head = null;
  for (let i = 0; i < Math.min(count, 5); i++) {
    await rows.nth(i).click();
    await app.sleep(500);
    head = await app.sessionHeader();
    if (head && head.id === shortId) break;
  }
  await box.fill("");
  if (!head || head.id !== shortId) throw new Error(`侧栏搜「${keyword}」没能回到会话 ${shortId}（会话头：${JSON.stringify(head)}；候选 ${count} 行）`);
}

/**
 * 在页面里量最后一条提示行（按 data-notice 选）：排不排在最后一条压缩分隔线之后、离消息区下沿被切掉多少、
 * 有没有被哪一层 overflow 是 hidden / clip 的祖先裁到。给 page.evaluate 用，所以不引用外面的东西。
 */
function measureLastLine(selector) {
  const lines = document.querySelectorAll(selector);
  const lastLine = lines[lines.length - 1];
  if (!lastLine) return { found: false };
  const dividers = document.querySelectorAll('[data-phase="compaction"]');
  const lastDivider = dividers[dividers.length - 1];
  let scroller = lastLine.parentElement;
  while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
  const lineBox = lastLine.getBoundingClientRect();
  const viewBox = scroller ? scroller.getBoundingClientRect() : null;
  let clippedBy = "";
  for (let node = lastLine.parentElement; node && node !== document.body; node = node.parentElement) {
    const style = getComputedStyle(node);
    const clips = /(hidden|clip)/.test(style.overflowY) || /(hidden|clip)/.test(style.overflowX);
    const box = node.getBoundingClientRect();
    if (clips && (lineBox.bottom > box.bottom + 1 || lineBox.top < box.top - 1)) {
      const names = String(node.className || "").split(/\s+/).filter(Boolean).slice(0, 3).join(".");
      clippedBy = `${node.tagName.toLowerCase()}${names ? "." + names : ""}（行 ${Math.round(lineBox.top)}~${Math.round(lineBox.bottom)}，格子 ${Math.round(box.top)}~${Math.round(box.bottom)}）`;
      break;
    }
    if (node === scroller) break;
  }
  return {
    found: true,
    followsDivider: Boolean(lastDivider && (lastDivider.compareDocumentPosition(lastLine) & Node.DOCUMENT_POSITION_FOLLOWING)),
    clippedPx: viewBox ? Math.max(0, Math.round(lineBox.bottom - viewBox.bottom)) : 0,
    clippedBy,
  };
}

/** 这一行没被哪一层 overflow 是 hidden / clip 的格子裁到；被裁了就报出是哪一层。 */
function assertNotClipped(placement, what) {
  if (!placement.found) throw new Error(`页面上找不到${what}那一行`);
  if (placement.clippedBy) throw new Error(`${what}那一行被裁掉了：${placement.clippedBy}`);
}

/** 这一行要整个露得出全貌：没被消息区下沿切、也没被哪一层格子裁（贴着底看的那一下用）。 */
function assertWholeLine(placement, what) {
  assertNotClipped(placement, what);
  if (placement.clippedPx > 2) throw new Error(`${what}那一行有 ${placement.clippedPx} 像素露不出全貌（消息区没有跟到底）`);
}

export const noticeCases = [
  {
    id: "NT-1",
    name: "压缩花费与缓存未命中：打开开关 → 两轮长消息（第二轮缓存没命中）→ 手动压缩 → 各有一行小字 → 重开会话还在 → 英文态 → 关掉开关重开就没了",
    feature: "管理页 → 行为与权限 → 花费与损失提示 / 会话里的提示行（需求1 D11 甲）",
    steps: "只读问后端现在的开关、记下设置文件的原样 → 行为页：四个开关都在、各有名字、勾选和后端一致 → 勾「缓存未命中时提示」「显示压缩花费」、页头保存 → 问后端：四个键都落盘、别的键一个没动 → 回会话工作区 → 新会话发两条很长的接口清单 → 按落盘的用量算出第二轮该不该有未命中提示：该有就找那一行、文字要对得上 → /compact 发送 → 等压缩完成 → 「上下文已压缩」分隔线下面一行「压缩：计费 N 个 token」，N 和落盘的用量对得上 → 整页重载回到这个会话：两行还在、和刚才写的一样 → 切英文：两行说英文 → 切回中文 → 取消两个勾选、保存 → 重载回会话：两行没了、分隔线和回复还在 → 再勾上、保存 → 重载回会话：两行回来 → 收尾把设置文件写回原样",
    expect: "开关勾了就落盘（notices 四个键一起写）、别的键不动；该提示的那一轮后面有一行小字、按文字找得到、写的 token 数和落盘的用量对得上；压缩之后分隔线正下方有一行；重开会话（读会话文件）还在；英文界面下是英文；关掉开关重开就没了、再打开又回来",
    needs: "model",
    timeoutMs: 1800000,
    // 这条用例会真的改设置再改回去：收尾在 restore 里，成败都会执行。设置文件按开工时的原样逐字节写回。
    restore: async (ctx) => {
      const parts = [];
      try {
        parts.push(await restoreChinese(ctx));
      } catch (error) {
        parts.push(`界面语言没切回中文：${String(error?.message ?? error)}`);
      }
      // 聊天模型调回运行前的那一个（换了才记）
      const modelBefore = ctx.state.noticesModelRestore;
      delete ctx.state.noticesModelRestore;
      if (modelBefore) {
        try {
          await pickChatModel(ctx, { value: modelBefore });
          parts.push(`聊天模型已调回 ${modelBefore}`);
        } catch (error) {
          parts.push(`聊天模型没调回「${modelBefore}」：${String(error?.message ?? error)}`);
        }
      }
      const snapshot = ctx.state.noticesSettingsSnapshot;
      delete ctx.state.noticesSettingsSnapshot;
      if (snapshot) {
        try {
          fs.writeFileSync(settingsPath, snapshot);
          parts.push(fs.readFileSync(settingsPath).equals(snapshot) ? "设置文件已写回运行前的原样" : "设置文件写回后和原样不一致");
        } catch (error) {
          parts.push(`设置文件想写回没成：${String(error?.message ?? error)}`);
        }
      } else if (snapshot === null) {
        parts.push("运行前没有设置文件——这次保存留下的那份没有删，请人工看一眼");
      } else {
        parts.push("不需要（没改成）");
      }
      await settleWorkspace(ctx).catch(() => {});
      return parts.join("；");
    },
    run: async (ctx) => {
      const { page } = ctx;
      if (ctx.state.modelOk === false) ctx.skip("模型不可用（本轮已判定）");
      const agentId = await openBehaviorPageOfJishu(ctx);
      const configNow = () => ctx.app.invoke("load_config", { agentId });
      const before = await configNow();
      const want0 = switchesIn(before);
      ctx.state.noticesSettingsSnapshot = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath) : null;

      // 四个开关都在「缓存保温」这张卡里、各有名字，勾选和后端一致
      for (const [index, key] of NOTICE_KEYS.entries()) {
        const box = page.locator(`#jishu-notice-${key}`);
        await expect(box).toBeVisible({ timeout: 8000 });
        const ownLabel = await box.evaluate((el) => (el.closest("label")?.textContent ?? "").trim());
        if (ownLabel !== LABELS_ZH[index]) throw new Error(`「${key}」那个开关旁边的名字是「${ownLabel}」，该是「${LABELS_ZH[index]}」`);
        if ((await box.isChecked()) !== want0[key]) throw new Error(`后端存的 ${key} 是${want0[key] ? "开" : "关"}，界面上却是${(await box.isChecked()) ? "勾上" : "没勾"}`);
      }
      if (!(await page.locator("[data-cache-warming]").first().evaluate((card, el) => card.contains(el), await page.locator("#jishu-notice-cacheMisses").elementHandle()))) {
        throw new Error("四个提示开关不在「缓存保温」这张卡里");
      }

      // 打开「缓存未命中时提示」「显示压缩花费」、保存：四个键一起落盘，别的键不动
      const wantOn = { ...want0, cacheMisses: true, compactionCosts: true };
      if (!sameSwitches(wantOn, want0)) await setNoticesAndSave(ctx, wantOn);
      const after = await configNow();
      const rest = (config) => {
        const copy = { ...config };
        delete copy.notices;
        return JSON.stringify(copy);
      };
      if (!sameSwitches(switchesIn(after), wantOn)) throw new Error(`落盘的开关是${JSON.stringify(after?.notices)}，该是${JSON.stringify(wantOn)}`);
      if (rest(after) !== rest(before)) throw new Error("保存提示开关时别的设置也动了");
      await ctx.shot("NT1-行为页-四个开关");

      // 新会话、两条很长的消息
      await settleWorkspace(ctx);
      // 测试一律用 flash：当前模型不是 flash 就在输入区的模型菜单里换成 flash（运行前的记在 ctx.state，收尾调回）
      const modelTrigger = page.locator('button[aria-label="选择模型"], button[aria-label="Active model"], button[aria-label="Pick model"]').first();
      await expect(modelTrigger).toBeEnabled({ timeout: 20000 });
      const modelTitle = (await modelTrigger.getAttribute("title")) ?? "";
      if (!/flash/i.test(modelTitle)) {
        await modelTrigger.click();
        const flash = page.locator('button[title*="flash" i]');
        const value = (await flash.count()) ? await flash.first().getAttribute("title") : null;
        await ctx.app.dismiss();
        if (!value) ctx.skip(`当前模型不是 flash（${modelTitle || "读不到"}），模型菜单里也没有带 flash 的——测试一律用 flash`);
        ctx.state.noticesModelRestore = modelTitle;
        await pickChatModel(ctx, { value });
      }
      const grown = await growCompactableSession(ctx);

      // 缓存未命中：按落盘的用量算该不该有、该写什么，再和界面上的那一行对
      const truth = sessionUsageOf(grown.shortId);
      if (!truth) throw new Error(`按会话号 ${grown.shortId} 找不到会话落盘的文件`);
      const miss = expectedMissLine(truth.assistants);
      let missText = "(这一轮没有未命中)";
      if (miss.shown) {
        await expect(lastLine(page, NOTICE_LINES.missZh)).toBeVisible({ timeout: 15000 });
        missText = (await lastLine(page, NOTICE_LINES.missZh).textContent()).trim();
        if (missText !== miss.text) throw new Error(`缓存未命中那一行写的是「${missText}」，按落盘的用量该是「${miss.text}」`);
        await expect(lastLine(page, NOTICE_LINES.missZh)).toHaveAttribute("data-notice", "cache_miss");
      }
      // 截图给人看：有那一行就滚到它，没有就滚到第二轮的回复；滚进来之后量一下有没有被格子裁到
      await lookAt(page, miss.shown ? lastLine(page, NOTICE_LINES.missZh) : page.getByText("好的").last());
      if (miss.shown) assertNotClipped(await page.evaluate(measureLastLine, '[data-notice="cache_miss"]'), "缓存未命中");
      await ctx.shot(miss.shown ? "NT1-第二轮回复下面的缓存未命中" : "NT1-第二轮回复（这一轮没有未命中）");

      // 手动压缩：分隔线正下方那一行，token 数和落盘的用量对得上
      await startCompaction(ctx);
      const final = await waitCompactionDone(ctx);
      if (final !== "上下文已压缩") throw new Error(`压缩没有成功结束：${final}`);
      const compactTruth = sessionUsageOf(grown.shortId);
      if (!compactTruth?.compaction) throw new Error("压缩结束了，会话落盘里却没有带用量的压缩条目");
      const compactWant = expectedCompactionLine(compactTruth.compaction);
      const line = lastLine(page, NOTICE_LINES.compactZh);
      await expect(line).toBeVisible({ timeout: 15000 });
      const lineText = (await line.textContent()).trim();
      if (lineText !== compactWant) throw new Error(`压缩那一行写的是「${lineText}」，按落盘的用量该是「${compactWant}」`);
      await expect(line).toHaveAttribute("data-notice", "compaction_cost");
      // 位置在页面里量：那一行排在最后一条压缩分隔线之后，并且整个露得出全貌——
      // ① 提交之后这一条比流里高出一行，贴着底看的人要跟着到底（不然被消息区的下沿切掉半截）；
      // ② 它的每一层 overflow 是 hidden / clip 的祖先都要把它整个装在里面（回放时每块包在一个
      //    overflow-hidden 的格子里——负边距会裁掉半截。两件都是真机上看到的）
      await page.waitForTimeout(600);
      const placement = await page.evaluate(measureLastLine, '[data-notice="compaction_cost"]');
      if (!placement.found) throw new Error("页面上找不到压缩分隔线或压缩花费那一行");
      if (!placement.followsDivider) throw new Error("压缩花费那一行没有排在「上下文已压缩」分隔线后面");
      assertWholeLine(placement, "压缩花费");
      await ctx.shot("NT1-压缩后-分隔线下面");
      // 再滚到中间拍一张：贴底时最底下那一行被输入区上方的渐隐盖着，截图里看着发虚
      await lookAt(page, line);
      await ctx.shot("NT1-压缩后-居中看");

      // 重开会话（读会话文件）：两行还在，写的和直播时一样
      await reloadIntoSession(ctx, { shortId: grown.shortId, keyword: grown.nonce });
      await expect(lastLine(page, NOTICE_LINES.compactZh)).toBeVisible({ timeout: 20000 });
      const reopened = (await lastLine(page, NOTICE_LINES.compactZh).textContent()).trim();
      if (reopened !== lineText) throw new Error(`重开会话后压缩那一行是「${reopened}」，直播时是「${lineText}」`);
      if (miss.shown) {
        await expect(lastLine(page, NOTICE_LINES.missZh)).toBeVisible({ timeout: 20000 });
        const missReopened = (await lastLine(page, NOTICE_LINES.missZh).textContent()).trim();
        if (missReopened !== missText) throw new Error(`重开会话后缓存未命中那一行是「${missReopened}」，直播时是「${missText}」`);
      }
      // 回放这条路上两行也要整个露得出全貌（每块包在 overflow-hidden 的格子里，裁就裁在这里）：
      // 打开会话时视图停在开头，先把它滚进来再量；这里只看有没有被哪一层格子裁到
      await lookAt(page, lastLine(page, NOTICE_LINES.compactZh));
      await page.waitForTimeout(300);
      assertNotClipped(await page.evaluate(measureLastLine, '[data-notice="compaction_cost"]'), "重开后压缩花费");
      if (miss.shown) {
        await lookAt(page, lastLine(page, NOTICE_LINES.missZh));
        await page.waitForTimeout(300);
        assertNotClipped(await page.evaluate(measureLastLine, '[data-notice="cache_miss"]'), "重开后缓存未命中");
      }
      await lookAt(page, lastLine(page, NOTICE_LINES.compactZh));
      await ctx.shot("NT1-重开会话");

      // 英文界面：两行说英文
      await switchToEnglish(ctx);
      await openSessionByKeyword(ctx, { shortId: grown.shortId, keyword: grown.nonce });
      await expect(lastLine(page, NOTICE_LINES.compactEn)).toBeVisible({ timeout: 20000 });
      const english = (await lastLine(page, NOTICE_LINES.compactEn).textContent()).trim();
      if (miss.shown) {
        await expect(lastLine(page, NOTICE_LINES.missEn)).toBeVisible({ timeout: 20000 });
      }
      const missEnglish = miss.shown ? (await lastLine(page, NOTICE_LINES.missEn).textContent()).trim() : "(这一轮没有未命中)";
      await lookAt(page, lastLine(page, NOTICE_LINES.compactEn));
      await ctx.shot("NT1-英文");
      await restoreChinese(ctx);

      // 关掉两个开关、重开会话：两行没了，回复和分隔线还在
      await setNoticesAndSave(ctx, { ...want0, cacheMisses: false, compactionCosts: false });
      await reloadIntoSession(ctx, { shortId: grown.shortId, keyword: grown.nonce });
      await expect(page.getByText("上下文已压缩").last()).toBeVisible({ timeout: 20000 });
      await expect(page.getByText(new RegExp(`第二份接口清单（编号 ${grown.nonce}）`)).first()).toBeVisible({ timeout: 15000 });
      // 重载后消息还在往里画：等一拍再数
      await ctx.app.sleep(1500);
      const leftAfterOff = (await page.getByText(NOTICE_LINES.compactZh).count()) + (await page.getByText(NOTICE_LINES.missZh).count());
      if (leftAfterOff) throw new Error(`关掉两个提示开关之后重开会话，会话里还有 ${leftAfterOff} 行提示`);
      await lookAt(page, page.getByText("上下文已压缩").last());
      await ctx.shot("NT1-关掉开关后重开");

      // 再打开、重开会话：以前的提示回来（开关只管画不画）
      await setNoticesAndSave(ctx, wantOn);
      await reloadIntoSession(ctx, { shortId: grown.shortId, keyword: grown.nonce });
      await expect(lastLine(page, NOTICE_LINES.compactZh)).toBeVisible({ timeout: 20000 });
      if (miss.shown) await expect(lastLine(page, NOTICE_LINES.missZh)).toBeVisible({ timeout: 20000 });
      await lookAt(page, lastLine(page, NOTICE_LINES.compactZh));
      await ctx.shot("NT1-再打开后重开");
      await settleWorkspace(ctx);

      return {
        ...grown,
        原来的开关: want0,
        落盘的开关: after?.notices,
        第二轮回复的用量: truth.assistants.at(-1),
        缓存未命中: miss.shown ? missText : `没有提示——${miss.why}`,
        结束状态: final,
        压缩的用量: compactTruth.compaction,
        压缩那一行: lineText,
        英文: { 压缩: english, 缓存未命中: missEnglish },
        重开后: "两行都在、和直播时一样",
        关掉开关后重开: "两行都没有",
      };
    },
  },
];
