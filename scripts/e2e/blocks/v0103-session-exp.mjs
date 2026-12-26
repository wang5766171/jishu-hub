/**
 * 积木：会话体验三件——压缩后的分隔线留得住、输入区草稿含附件跨页不丢、往来卡片渲染的界面判据。
 *
 * - 压缩分隔线（要模型）：新会话发两条各约 9 万字符的接口清单 → /compact → 「上下文已压缩」分隔线在；
 *   点「新对话」切走再切回、整页重载回放，分隔线都还在；另开一个没压缩过的普通会话没有分隔线。
 *   造数与压缩 mechanics 与 compact 场景包同款（两条大消息让引擎落得了切点；一条不够）。
 * - 草稿含附件（不要模型）：新对话页打字不发送 + 挂一张演示图 → 切设置页再回，文字与图都在；
 *   切到侧栏另一个会话不串（那边输入框是空的）→ 切回新对话页草稿原样；深浅主题各截一张。
 * - 发送成功清空（要模型）：带文字 + 图的草稿发送，回合结束后输入框与附件都清掉。
 * - 往来卡片渲染（不要模型）：档案里现成任务的主会话里找往来卡片（data-interaction-card），核
 *   折叠行不露 JSON、展开钮与复制钮不重叠、方向图标对齐首行且带可访问名；深浅主题各截一张供视觉审核。
 *
 * 前提：往来卡片那条要档案里有带主会话且真有往来记录的任务（跑过真实任务 / 复核过的都有），
 * 合用的没有时如实跳过并写明造数办法。压缩两条会占模型用量并在当前项目留下测试会话（默认保留）。
 */
import { expect } from "../lib-pw.mjs";
import { Skip } from "../kit.mjs";
import { listTasks, selectTask, boardView, chatView } from "./command-center.mjs";
import { currentTheme, selectTheme, settingsEntry } from "../steps/switch-theme.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 一份「接口清单」（与 compact 场景包同款形状）：lines 行、每行约 130 字符。 */
function apiSpec(start, lines) {
  const methods = ["GET", "POST", "PUT", "DELETE"];
  const resources = ["agent", "interface", "skill", "plugin", "session", "task", "artifact", "channel"];
  const fields = ["id", "name", "version", "status", "owner", "updatedAt"];
  const out = [];
  for (let i = 0; i < lines; i++) {
    const n = start + i;
    const resource = resources[n % resources.length];
    const f1 = fields[n % fields.length];
    const f2 = fields[(n * 7 + 3) % fields.length];
    out.push(
      `${String(n).padStart(6, "0")} ${methods[n % methods.length]} /api/v1/${resource}s/{${resource}Id}/${f1} desc=${resource}-${f1}-query-${n} auth=accessKey scope=${f2} tags=release_${(n % 17) + 1}`,
    );
  }
  return out.join("\n");
}

const SPEC_LINES = 700;
const sendBtn = (page) => page.locator('button[title="发送"]').first();
const divider = (page) => page.locator('[data-phase="compaction"]').last();
const TERMINAL = /上下文已压缩|上下文压缩已取消|上下文压缩失败/;
/** 输入区下方附件预览里的那张图（只在输入区面板里找；图片附件的 alt 是序号标签（图片N / Image N），不是文件名，
 *  不限定在面板里的话，消息里已发出去的图会跟「不串」这类断言打架）。 */
const attachmentImg = (page) => page.locator('[data-composer-panel] img[alt^="图片"], [data-composer-panel] img[alt^="Image"]').first();
/** 聊天输入框：限定在输入区面板里（有的会话开着文件预览面板，那里还有一枚「对文件下指令」的输入框，
 *  按全局第一个 textarea 找会拿到它）。 */
const composerArea = (app) => app.page.locator('[data-composer-panel] textarea').first();

/** 侧栏按会话短号点行（短号 8 位，行上的 data-session-id 是完整会话号——前缀匹配）。 */
async function openById(ctx, id) {
  const row = ctx.page.locator(`.chat-sidebar [data-session-id^="${id}"]`).first();
  await row.click({ timeout: 10000 });
  await sleep(800);
}

/** 输入区预览条里图片附件的张数。 */
const attachmentCount = (page) => page.locator('[data-composer-panel] img[alt^="图片"], [data-composer-panel] img[alt^="Image"]').count();
/** 挂一张图并确认挂上（预览图多出一张才算；attachByPasteEvent 的返回值只看占位文案变没变，
 *  附件多张时占位不变、返回假但实际挂上了）。 */
async function attachImage(ctx, file) {
  const before = await attachmentCount(ctx.page);
  await ctx.app.attachByPasteEvent(file, { name: "demo-chart.png" }).catch(() => null);
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if ((await attachmentCount(ctx.page)) > before) return;
    await sleep(400);
  }
  throw new Error("附件没有挂上（合成粘贴事件后 8 秒内预览图没有多出来）");
}

export const sessionExpCases = [
  {
    id: "R26-A1",
    name: "压缩后的「上下文已压缩」分隔线在，切走切回与整页重载（磁盘回放）都还在",
    feature: "会话压缩分隔线",
    steps: "新会话发两条各约 9 万字符的接口清单（各等回合结束）→ 输入 /compact 点发送 → 等分隔线到终态「上下文已压缩」→ 点「新对话」切走再按会话号切回 → 核分隔线还在 → 整页重载后回到该会话 → 核分隔线还在 → 另开一个普通会话发一句短消息 → 核没有分隔线",
    expect: "压缩完成时分隔线在且是终态文案；切走切回在；整页重载（磁盘回放）在；普通会话没有分隔线",
    needs: "model",
    timeoutMs: 1500000,
    run: async (ctx) => {
      const { app, page } = ctx;
      await app.ensureWorkspace();
      await app.newConversation();
      const nonce = String(Date.now()).slice(-6);
      const specA = apiSpec(11, SPEC_LINES);
      const specB = apiSpec(11 + SPEC_LINES, SPEC_LINES);
      await app.send(`下面是第一份接口清单（编号 ${nonce}），先记住，之后会用到。这一条只回复两个字：收到。\n\n${specA}`);
      let r = await app.waitTurn({ budgetMs: 600000, settleMs: 4000 });
      if (!r.done) throw new Error("第一条大消息的回合 10 分钟没结束");
      await app.type(`下面是第二份接口清单（编号 ${nonce}），同样先记住。这一条只回复两个字：好的。\n\n${specB}`, { append: true });
      await app.composer().press("Enter");
      r = await app.waitTurn({ budgetMs: 600000, settleMs: 4000 });
      if (!r.done) throw new Error("第二条大消息的回合 10 分钟没结束");
      const head = await app.sessionHeader();
      if (!head) throw new Error("读不到会话头（压缩前提不成立）");

      await app.type("/compact ");
      await sendBtn(page).click();
      await expect(app.composer()).toHaveValue("", { timeout: 5000 });
      await expect(divider(page)).toBeVisible({ timeout: 30000 });
      let text = "";
      const deadline = Date.now() + 300000;
      while (Date.now() < deadline) {
        text = ((await divider(page).textContent().catch(() => "")) || "").trim();
        if (TERMINAL.test(text)) break;
        await sleep(500);
      }
      if (!/上下文已压缩/.test(text)) {
        if (/压缩失败|压缩已取消/.test(text)) throw new Error(`压缩没有成功走到终态：「${text.slice(0, 80)}」`);
        throw new Error(`压缩 5 分钟没到终态（分隔线现在是「${text.slice(0, 40)}」）`);
      }
      await ctx.shot("R26-A1-压缩完成");
      const dividerCount = await page.locator('[data-phase="compaction"]').count();

      // 切走（新对话）再切回
      await app.newConversation();
      await openById(ctx, head.id);
      await expect(divider(page)).toBeVisible({ timeout: 8000 });
      await expect(divider(page)).toHaveText(/上下文已压缩/);
      await ctx.shot("R26-A1-切走切回");

      // 整页重载（磁盘回放）
      await page.reload({ waitUntil: "domcontentloaded" });
      await composerArea(app).waitFor({ state: "visible", timeout: 30000 });
      await openById(ctx, head.id);
      await expect(divider(page)).toBeVisible({ timeout: 8000 });
      await expect(divider(page)).toHaveText(/上下文已压缩/);
      await ctx.shot("R26-A1-整页重载回放");

      // 普通会话不变：新开一条只发短消息的会话，没有分隔线
      await app.newConversation();
      await app.send(`这条只是确认普通会话没有压缩分隔线（编号 ${nonce}）。只回：明白。`);
      r = await app.waitTurn({ budgetMs: 240000, settleMs: 4000 });
      if (!r.done) throw new Error("普通会话的短回合 4 分钟没结束");
      const anyDivider = await page.locator('[data-phase="compaction"]').count();
      await ctx.shot("R26-A1-普通会话");
      if (anyDivider > 0) throw new Error(`没压缩过的普通会话里出现了 ${anyDivider} 条压缩分隔线`);

      return {
        压缩会话: head.id,
        分隔线终态: text.slice(0, 40),
        压缩会话内分隔线数: dividerCount,
        普通会话分隔线数: anyDivider,
      };
    },
  },
  {
    id: "R28-A1",
    name: "输入区草稿（文字 + 图片附件）切设置页再回不丢、切会话不串",
    feature: "输入区草稿缓存含附件",
    steps: "新对话页打一句不发送 → 挂一张演示图（合成粘贴事件）→ 核预览在 → 进设置页再回会话工作区 → 核文字与图都在 → 切到侧栏另一个会话 → 核那边输入框是空的、没有图 → 切回新对话页 → 核草稿原样 → 深浅主题各截一张（收尾切回原主题）",
    expect: "草稿（文字 + 附件）跨页面往返不丢；切到别的会话不串；两种主题下预览都正常画出",
    needs: "none",
    restore: async (ctx) => {
      if (ctx.state.themeBefore !== undefined) await selectTheme(ctx, ctx.state.themeBefore);
    },
    run: async (ctx) => {
      const { app, page } = ctx;
      await app.ensureWorkspace();
      const themeBefore = await currentTheme(ctx);
      ctx.state.themeBefore = themeBefore;
      await app.newConversation();
      const nonce = String(Date.now()).slice(-6);
      const draftText = `草稿附件走查 ${nonce}：这段文字没有发送`;
      await app.type(draftText);
      const file = ctx.fixture("demo-chart.png");
      await attachImage(ctx, file);
      await expect(attachmentImg(page)).toBeVisible({ timeout: 5000 });
      await ctx.shot("R28-A1-草稿含图-暗色");

      // 进设置页再回
      await settingsEntry(app).click();
      await page.locator("[data-settings-nav]").waitFor({ state: "visible", timeout: 10000 });
      await page.locator("[data-manage-back]").click();
      await composerArea(app).waitFor({ state: "visible", timeout: 15000 });
      await expect(composerArea(app)).toHaveValue(draftText);
      await expect(attachmentImg(page)).toBeVisible({ timeout: 5000 });

      // 切到侧栏另一个会话：不串
      const titles = await app.listSessionTitles(5);
      if (titles.length < 1) throw new Skip("侧栏没有别的会话可切（串不串核不了）");
      await app.openSession({ title: titles[0] });
      await expect(composerArea(app)).toHaveValue("");
      if (await attachmentImg(page).count()) throw new Error("切到别的会话，那边的输入区画着新对话页的附件——草稿串了");
      // 切回新对话页：草稿原样。不走路由库 newConversation（它会先把残留草稿清空）——
      // 这里要验的就是产品自己的草稿恢复，直接点「新对话」钮；附件预览的恢复比文字晚
      // （要从草稿存里读回 base64 再挂预览），给它更长一点的简免窗
      await app.click("新对话");
      await composerArea(app).waitFor({ state: "visible", timeout: 10000 });
      await expect(composerArea(app)).toHaveValue(draftText, { timeout: 8000 });
      await expect(attachmentImg(page)).toBeVisible({ timeout: 10000 });
      await ctx.shot("R28-A1-切回草稿还在");

      // 深浅主题各一张（收尾切回）：切主题要进外观页，切完先回工作区再核草稿还在
      await selectTheme(ctx, "light");
      await page.locator("[data-manage-back]").click();
      await composerArea(app).waitFor({ state: "visible", timeout: 15000 });
      await expect(composerArea(app)).toHaveValue(draftText, { timeout: 8000 });
      await expect(attachmentImg(page)).toBeVisible({ timeout: 8000 });
      await ctx.shot("R28-A1-草稿含图-浅色");
      await selectTheme(ctx, themeBefore);
      await page.locator("[data-manage-back]").click();
      await composerArea(app).waitFor({ state: "visible", timeout: 15000 });

      // 清掉这条草稿（不留半截输入给后面的用例）
      await composerArea(app).fill("");
      return { 草稿字数: draftText.length, 附件: "demo-chart.png", 挂接方式: "合成粘贴事件（不占系统剪贴板）", 对照会话: titles[0] };
    },
  },
  {
    id: "R28-A2",
    name: "带附件的草稿发送成功后清空（文字与附件都不留）",
    feature: "输入区草稿缓存含附件",
    steps: "新对话页打一句 + 挂一张演示图 → 回车发送 → 等回合结束 → 核输入框为空、附件预览没了",
    expect: "发送成功后输入框清空、附件清空（发送失败保留的那一半由组件单测盖）",
    needs: "model",
    timeoutMs: 400000,
    run: async (ctx) => {
      const { app, page } = ctx;
      await app.ensureWorkspace();
      await app.newConversation();
      const nonce = String(Date.now()).slice(-6);
      await app.type(`发送清空走查 ${nonce}：这句话带着一张图发出，只回：收到。`);
      const file = ctx.fixture("demo-chart.png");
      await attachImage(ctx, file);
      await expect(attachmentImg(page)).toBeVisible({ timeout: 5000 });
      await app.composer().press("Enter");
      const r = await app.waitTurn({ budgetMs: 300000, settleMs: 4000 });
      if (!r.done) throw new Error("回合 5 分钟没结束（清空断言没意义）");
      await ctx.shot("R28-A2-发送后");
      await expect(composerArea(app)).toHaveValue("");
      const left = await page.locator('[data-composer-panel] img[alt^="图片"], [data-composer-panel] img[alt^="Image"]').count();
      if (left > 0) throw new Error(`发送成功后附件预览还留着 ${left} 张`);
      return { 发送: "成功", 输入框: "已清空", 附件: "已清空" };
    },
  },
  {
    id: "R2-A1",
    name: "往来卡片渲染：折叠行不露 JSON、按钮不重叠、方向图标对齐首行且带可访问名",
    feature: "主会话往来卡片渲染",
    steps: "档案里找一个带主会话且真有往来卡片的任务（逐个试，最多 10 个）→ 停在「会话」页签 → 核每张卡（data-interaction-card）：折叠行文案不匹配 JSON 特征、标题非空 → 核「展开」钮与代码块复制钮的盒子不相交 → 核方向图标（data-interaction-direction-icon）中心与标题首行行盒中心偏差 ≤ 2px、svg 带可访问名 → 展开一张核条目行与结果行是文案不是 JSON → 深浅主题各截一张（收尾切回原主题）",
    expect: "卡片画的是折叠行文案与条目文案（不是原始 JSON）；「展开」与复制两颗钮都各自可见可点、盒子不相交；三向方向图标对齐首行、读得出名字；两种主题下截图留档供视觉审核",
    needs: "none",
    restore: async (ctx) => {
      if (ctx.state.themeBefore !== undefined) await selectTheme(ctx, ctx.state.themeBefore);
    },
    run: async (ctx) => {
      const { app, page } = ctx;
      await app.ensureWorkspace();
      const themeBefore = await currentTheme(ctx);
      ctx.state.themeBefore = themeBefore;
      const tasks = await listTasks(ctx);
      let chat = null;
      let used = null;
      // 挑带往来卡片的任务：先在看板上核（步骤卡的「最近一条往来」与动态里的卡片——看板不虚拟化、
      // 数据到了就画；主会话里的历史卡片在长会话里会被虚拟化裁掉，只有最近落在末尾的在 DOM 里）。
      // 看板有卡的那个任务再切「会话」页签量（会话路径的卡片带着复制钮，重叠检查只有这条路径有意义）。
      for (const t of tasks.slice(0, 40)) {
        if (!t.dispatcher_session_id) continue;
        try {
          await selectTask(ctx, t.id);
          const board = boardView(ctx, t.id);
          await board.waitFor({ state: "visible", timeout: 8000 });
          await sleep(800); // 等详情数据（步骤卡 / 动态）读完再数
          const stepIc = await board.locator("[data-step-interaction]").count();
          const tlIc = await board.locator('[data-task-timeline] [data-interaction-card]').count();
          if (stepIc + tlIc === 0) continue;
          await page.locator('[data-task-bar-modes] button[data-view-mode="chat"]').click();
          const view = chatView(ctx, t.id);
          await view.waitFor({ state: "visible", timeout: 8000 });
          await view.locator('[data-turn-scope="main"] [data-message-index]').first().waitFor({ state: "visible", timeout: 8000 }).catch(() => null);
          await sleep(500);
          if ((await view.locator("[data-interaction-card]").count()) > 0) {
            chat = view;
            used = t;
            break;
          }
        } catch {
          continue;
        }
      }
      if (!chat) {
        throw new Skip(`前 ${Math.min(40, tasks.length)} 个带主会话的任务里都没有往来卡片——造数：跑一个真实任务让它派活 / 复核过，再来`);
      }

      const jsonish = /\{\s*"|"entries"|"direction"\s*:|"summary"\s*:|\\n\s*"|^\s*\{/;
      const facts = { 卡片数: 0, 展开的钮: 0, 图标数: 0, 对齐超差: [], 无名图标: 0, 露JSON: [], 重叠对: [] };
      const cards = chat.locator("[data-interaction-card]");
      facts.卡片数 = await cards.count();
      if (!facts.卡片数) throw new Error("选中任务的主会话里没有往来卡片（挑选逻辑与计数不一致）");

      const measure = async () => {
        const n = await cards.count();
        for (let i = 0; i < n; i++) {
          const card = cards.nth(i);
          const title = card.locator("[data-interaction-title]").first();
          await expect(title).not.toBeEmpty();
          const text = (await card.textContent()) || "";
          if (jsonish.test(text)) facts.露JSON.push(i);
          // 按钮不重叠：卡内可见钮两两盒子不相交（「展开」vs 代码块右下角的复制钮是重点对）
          const btns = card.locator("button:visible");
          const rects = [];
          const cnt = await btns.count();
          for (let b = 0; b < cnt; b++) rects.push(await btns.nth(b).boundingBox());
          for (let a = 0; a < rects.length; a++) {
            for (let b = a + 1; b < rects.length; b++) {
              const A = rects[a];
              const B = rects[b];
              if (!A || !B) continue;
              const ox = Math.min(A.x + A.width, B.x + B.width) - Math.max(A.x, B.x);
              const oy = Math.min(A.y + A.height, B.y + B.height) - Math.max(A.y, B.y);
              if (ox > 1 && oy > 1) facts.重叠对.push(`卡${i}钮${a}×钮${b}(${Math.round(ox)}×${Math.round(oy)})`);
            }
          }
          // 图标对齐 + 可访问名：只量卡头那一枚（卡里第一枚方向图标——展开后的条目行各有各的对齐基准，
          // 拿条目图标跟卡头标题比对会误报；验收的「图标对齐首行」说的是折叠行/卡头那一枚）
          const icons = card.locator("[data-interaction-direction-icon]");
          const iconN = await icons.count();
          facts.图标数 += iconN;
          const icon = icons.first();
          {
            const ir = await icon.boundingBox();
            const tr = (await title.boundingBox()) || (await card.locator("[data-interaction-title]").first().boundingBox());
            const svg = icon.locator("svg[role='img']");
            const name = await svg.getAttribute("aria-label").catch(() => null);
            if (!name) facts.无名图标 += 1;
            if (ir && tr) {
              const lineH = ir.height; // 容器高 = 1lh，即首行行盒高
              const delta = ir.y + ir.height / 2 - (tr.y + lineH / 2);
              if (Math.abs(delta) > 2) facts.对齐超差.push(`卡${i}头图:${delta.toFixed(1)}px`);
            }
          }
        }
      };
      await measure();
      await ctx.shot("R2-A1-往来卡片-暗色");

      // 展开第一张：条目行 / 结果行是文案不是 JSON
      const expand = chat.locator("[data-interaction-card] [data-interaction-expand]").first();
      if (await expand.count()) {
        await expand.click();
        await sleep(400);
        facts.展开的钮 = await chat.locator("[data-interaction-card] [data-interaction-expand]").count();
        await measure();
        await ctx.shot("R2-A1-展开条目-暗色");
      }
      await selectTheme(ctx, "light");
      await sleep(600);
      await ctx.shot("R2-A1-往来卡片-浅色");
      await measure();
      await selectTheme(ctx, themeBefore);

      if (facts.露JSON.length) throw new Error(`第 ${facts.露JSON.join(",")} 张卡片的可见文本里有 JSON 特征（原始内容露出来了）`);
      if (facts.重叠对.length) throw new Error(`卡片里有钮盒子相交：${facts.重叠对.slice(0, 5).join("；")}`);
      if (facts.无名图标) throw new Error(`${facts.无名图标} 个方向图标没有可访问名（aria-label）`);
      if (facts.对齐超差.length) throw new Error(`方向图标中心偏离首行行盒中心超 2px：${facts.对齐超差.slice(0, 5).join("；")}`);
      return { 用了任务: used.title, ...facts, 截图: "深浅主题各一张（见 测试/截图/）" };
    },
  },
];
