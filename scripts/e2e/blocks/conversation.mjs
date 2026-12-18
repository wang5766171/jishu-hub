/**
 * 积木：对话类（需要已配置可用模型）。用例 C1（Enter 发送）/ I2（拖拽调序）/
 * C2（附件）/ J5（工具挂载旅程）/ C8（回合在别的页面上跑完，回来马上发话）。
 *
 * 每块自给自足：自己新建会话、自己等全部回合结束、自己读落盘真值——不依赖别的用例先跑。
 * 判定口径：「消息是否真发出 / 按什么顺序发出 / 助手是否回话」以会话落盘真值为准
 *（ctx.truth），界面计数会被侧栏与流式气泡污染。
 */
import { expect } from "../lib-pw.mjs";
import {
  artifactCenter,
  backToWorkspaceButton,
  closeArtifactCenter,
  fullIdOf,
  openArtifactCenterFromHub,
  openManage,
  pickChatModel,
  rememberGlobalChatModel,
  restoreGlobalChatModel,
  settleWorkspace,
  withSlowCommand,
} from "./common-v0100.mjs";

const MODEL_TRIGGER =
  'button[aria-label="选择模型"], button[aria-label="Active model"], button[aria-label="Pick model"]';

/** 新会话页的输入框上显示的就是全局默认聊天模型：换之前把它记下来（用例的 restore 用 restoreGlobalChatModel 切回）。 */
async function rememberChatModel(ctx) {
  const trigger = ctx.page.locator(MODEL_TRIGGER).first();
  await expect(trigger).toBeEnabled({ timeout: 20000 });
  await rememberGlobalChatModel(ctx, await trigger.textContent());
}

/**
 * 给输入框挂一个附件：真人路径（系统剪贴板放文件 + Ctrl+V）优先；走不成时回落到合成粘贴事件
 *（非可信事件，但走应用同一条粘贴处理链），并在结果里如实写明走的是哪条路、为什么。
 *
 * 系统剪贴板是用户的：驱动库占用之前先看里面是什么——图片 / 文件 / 别的非文本内容、
 * 或者读不出来（被别的进程占着）时**不占用**，直接回落；只有空剪贴板或纯文字才占用，用后还原并读回。
 * 占用了的记进 ctx.state.clipboard（报告里逐条写「已还原（读回一致）/ 未还原」）；
 * 没占用的把原因记进 ctx.state.clipboardUntouched。返回 { attached, via, clipboardRestored?, clipboardUntouched? }。
 */
async function attachFile(ctx) {
  const file = ctx.fixture("demo-chart.png");
  const fallback = (reason) => {
    ctx.state.clipboardFallback = (ctx.state.clipboardFallback || 0) + 1;
    ctx.state.clipboardFallbackReasons.push(reason);
  };
  let real;
  try {
    real = await ctx.app.attachByClipboard(file);
  } catch (e) {
    if (!/剪贴板|Clipboard|CLIXML/.test(String(e?.message || e))) throw e;
    // 占用之后才出错：驱动库已经还原过剪贴板（成没成挂在错误上）
    const restored = e.clipboardRestored === true;
    if (e.clipboardUntouched === true) ctx.state.clipboardUntouched.push(e.message);
    else ctx.state.clipboard.push({ clipboardRestored: restored });
    const reason = e.clipboardUntouched ? e.message : "系统剪贴板这条路径中途出错，剪贴板已按原内容放回";
    fallback(reason);
    const attached = await ctx.app.attachByPasteEvent(file, { name: "demo-chart.png" });
    return { attached, clipboardRestored: restored, clipboardUntouched: e.clipboardUntouched === true, via: `合成粘贴事件（${reason}）` };
  }
  if (real.clipboardUntouched) {
    // 没有占用系统剪贴板（里面是图片 / 文件 / 别的内容，或读不出来）：原因如实带进结果
    ctx.state.clipboardUntouched.push(real.reason);
    fallback(real.reason);
    const attached = await ctx.app.attachByPasteEvent(file, { name: "demo-chart.png" });
    return { attached, clipboardRestored: true, clipboardUntouched: true, via: `合成粘贴事件（${real.reason}）` };
  }
  ctx.state.clipboard.push(real);
  return { ...real, via: "系统剪贴板 + Ctrl+V" };
}

/** 新建一个测试会话（记数，供运行报告披露副作用）。 */
async function beginConversation(ctx) {
  await ctx.app.ensureWorkspace();
  await ctx.app.closeGuideCards();
  await ctx.app.newConversation();
  ctx.state.sessionsCreated += 1;
  ctx.since = Date.now();
}

/** 发出首条消息并确认回合真的启动；没启动 = 模型不可用 → 跳过并记下，后续对话用例直接跳过。 */
async function startTurn(ctx, text) {
  const { app, page } = ctx;
  if (ctx.state.modelOk === false) ctx.skip("模型不可用（本轮已判定：发送后回合未启动）");
  await beginConversation(ctx);
  await app.send(text);
  const started = await page.locator('button[title="停止"]').first().waitFor({ state: "visible", timeout: 15000 }).then(() => true, () => false);
  if (!started) {
    ctx.state.modelOk = false;
    ctx.skip("模型不可用：发送后 15 秒内回合未启动（请检查模型配置 / 网络）");
  }
  ctx.state.modelOk = true;
}

/** 等回合结束并确认真正空闲。approvals 用框架默认值（不表态）：本文件的提示词里只有 J5 可能让模型调工具，见 J5 处的说明。 */
async function finishTurn(ctx, { turnBudget = 120000, idleBudget = 120000 } = {}) {
  const turn = await ctx.app.waitTurn({ budgetMs: turnBudget });
  const idle = await ctx.app.waitIdle(4000, idleBudget);
  if (!turn.done || !idle.idle) throw new Error("回合未在时限内结束");
  return turn;
}

export const conversationCases = [
  {
    id: "C1",
    name: "回车发送消息",
    feature: "输入框键盘发送",
    steps: "新对话 → 输入文字 → 按回车（不点发送钮）→ 等回合结束",
    expect: "输入框清空、停止钮出现；落盘真值里有这条用户消息且有助手回复",
    needs: "model",
    run: async (ctx) => {
      const TEXT = "请只回复两个字：收到";
      await startTurn(ctx, TEXT);
      await expect(ctx.app.composer()).toHaveValue("");
      const turn = await finishTurn(ctx);
      const truth = await ctx.truth(ctx.since);
      if (!truth || !truth.users.includes(TEXT)) throw new Error("落盘真值里没有这条用户消息: " + JSON.stringify(truth?.users));
      if (!truth.assistants.length) throw new Error("落盘真值里没有助手回复");
      return { 发送方式: "Enter", 回合ms: turn.ms, 助手回复: truth.assistants.at(-1) };
    },
  },
  {
    id: "C5",
    name: "一轮里消息区不播入场动画（流式那一块会挂载多次，加了会重播）",
    feature: "消息区入场动画",
    steps: "新对话 → 在页面里挂监听：消息区的入场动画启动了几次、流式那一块被挂载了几次 → 发一句、等回合结束 → 再发一句、再等 → 读数；最后看回放的消息行有没有带着入场动画",
    expect: "两轮里消息区的入场动画一次都不启动；回放的消息行没有入场动画。（流式那一块一轮里会挂载两三次，所以现状不加入场动画——要加，先让这条用例量到的挂载次数变成 1）",
    run: async (ctx) => {
      const { app, page } = ctx;
      if (ctx.state.modelOk === false) ctx.skip("模型不可用（本轮已判定：发送后回合未启动）");
      /** 开一个新对话、挂上监听、发一句并等回合结束。返回累计读数：入场动画启动了几次、带那个类的元素挂了几次。 */
      const turnWithCounter = async (text) => {
        await beginConversation(ctx);
        await page.evaluate(() => {
          window.__entry = { starts: 0, mounts: 0 };
          document.addEventListener("animationstart", (event) => {
            if (event.target instanceof Element && event.target.closest('[data-turn-scope="main"], .message-stream') && getComputedStyle(event.target).animationName !== "none") window.__entry.starts++;
          }, true);
          // 新对话页还没有「消息区」那个范围标记（发完第一句、会话解析出来才有）：监听挂在整个页面上
          new MutationObserver((records) => {
            for (const record of records) {
              for (const node of record.addedNodes) {
                if (node instanceof Element && node.classList.contains("message-appear")) window.__entry.mounts++;
              }
            }
          }).observe(document.body, { childList: true, subtree: true });
        });
        await app.send(text);
        const started = await page.locator('button[title="停止"]').first().waitFor({ state: "visible", timeout: 15000 }).then(() => true, () => false);
        if (!started) {
          ctx.state.modelOk = false;
          ctx.skip("模型不可用：发送后 15 秒内回合未启动（请检查模型配置 / 网络）");
        }
        ctx.state.modelOk = true;
        await finishTurn(ctx);
        return page.evaluate(() => ({ ...window.__entry }));
      };
      await turnWithCounter("请只回复两个字：收到");
      const second = await turnWithCounter("再回复两个字：好的");
      const bad = [];
      // 监听是每轮重挂的、读数各自从 0 起
      if (second.starts !== 0) bad.push(`第二轮里消息区的动画启动了 ${second.starts} 次（现状不加入场动画，应 0 次）`);
      if (second.mounts !== 0) bad.push(`第二轮里带 message-appear 的元素挂了 ${second.mounts} 次（应 0）`);
      const replayAnimated = await page.evaluate(() =>
        [...document.querySelectorAll('[data-turn-scope="main"] .message-stream > div > [data-message-index]')].filter((el) => getComputedStyle(el).animationName !== "none").length,
      );
      if (replayAnimated) bad.push(`回放的消息行有 ${replayAnimated} 行带着入场动画`);
      if (bad.length) throw new Error(bad.join("；"));
      return { 第二轮: second };
    },
  },
  {
    id: "I2",
    name: "拖拽调序生效",
    feature: "流式中暂存消息的拖拽排序（A7 R2「合成 DragEvent 未生效」）",
    steps: "新对话发一个长任务 → 等会话 id 解析 → 暂存两条 → 把第二条拖到第一条位置 → 等全部投递",
    expect: "暂存卡片顺序反转；落盘真值里「第二条」排在「第一条」之前",
    needs: "model",
    run: async (ctx) => {
      const { app } = ctx;
      // 任务要足够长：本用例要求「暂存时回合还在进行」——数到 400 在模型快时 8 秒就结束，
      // 等 id 解析后再暂存就已经晚了（消息被直接发送，暂存区为空）。
      await startTurn(ctx, "请从 1 数到 1500，每个数字单独一行，其他什么都不要说。");
      // 先等 id 解析：本用例只验证拖拽调序（变量单一）；「解析完成前暂存」由 fixround 场景包的 F2 验证
      await app.waitSessionResolved(15000);
      await app.sleep(1200);
      await app.send("第一条暂存：只回复「一」");
      await expect(app.stagedGrips()).toHaveCount(1, { timeout: 8000 }); // 等第一条真正进暂存区再输第二条
      await app.send("第二条暂存：只回复「二」");
      await expect(app.stagedGrips()).toHaveCount(2, { timeout: 8000 });
      const before = await app.stagedTexts();
      await ctx.shot("I2-拖拽前");
      await app.stagedGrips().nth(1).dragTo(app.stagedRows().nth(0));
      const after = await app.stagedTexts();
      await ctx.shot("I2-拖拽后");
      if (!(after[0]?.includes("第二条") && after[1]?.includes("第一条"))) {
        throw new Error("暂存顺序未反转: " + JSON.stringify({ before, after }));
      }
      await finishTurn(ctx, { turnBudget: 240000, idleBudget: 240000 });
      const truth = await ctx.truth(ctx.since);
      const i1 = truth?.users.findIndex((u) => u.includes("第一条暂存")) ?? -1;
      const i2 = truth?.users.findIndex((u) => u.includes("第二条暂存")) ?? -1;
      if (i1 < 0 || i2 < 0 || !(i2 < i1)) throw new Error("落盘真值未按反转顺序投递: " + JSON.stringify(truth?.users));
      return { 拖拽前: before, 拖拽后: after, 落盘顺序: truth.users.map((u) => u.slice(0, 14)) };
    },
  },
  {
    id: "C2",
    name: "附件上传（剪贴板文件粘贴）",
    feature: "输入框附件（真人路径：系统剪贴板放文件 + Ctrl+V）",
    steps: "新对话 → 剪贴板放入演示图 → 输入框 Ctrl+V → 补正文 → 回车 → 等回合结束",
    expect: "输入框占位文案变化（附件挂上）；消息流出现图片；落盘真值里有这条消息",
    needs: "model",
    run: async (ctx) => {
      const { app, page } = ctx;
      if (process.platform !== "win32") ctx.skip("附件真人路径仅 Windows");
      if (ctx.state.modelOk === false) ctx.skip("模型不可用（本轮已判定）");
      await beginConversation(ctx);
      const att = await attachFile(ctx);
      if (!att.attached) ctx.skip("附件未挂上（当前智能体可能不支持附件）");
      await ctx.shot("C2-附件挂上");
      await app.type("这张图里有几根柱子？只回答数字。", { append: true });
      await app.composer().press("Enter");
      const started = await page.locator('button[title="停止"]').first().waitFor({ state: "visible", timeout: 15000 }).then(() => true, () => false);
      if (!started) {
        ctx.state.modelOk = false;
        ctx.skip("模型不可用：发送后 15 秒内回合未启动");
      }
      ctx.state.modelOk = true;
      const turn = await finishTurn(ctx);
      const imgs = await page.locator('img[src^="data:image"]').count();
      const truth = await ctx.truth(ctx.since);
      if (!truth?.users.some((u) => u.includes("这张图里有几根柱子"))) throw new Error("落盘真值里没有这条消息");
      await ctx.shot("C2-图片消息");
      const clipboard = att.clipboardUntouched ? `没有占用（${att.via}）` : att.clipboardRestored ? "占用过，已还原（读回一致）" : "占用过，未还原";
      return { 挂载方式: att.via, 系统剪贴板: clipboard, 回合ms: turn.ms, 页面图片数: imgs };
    },
  },
  {
    id: "C8",
    name: "回合在别的页面上跑完，回到会话页马上回车：这句话直接发出去，不停在待发送区",
    feature: "会话页刚回来、还没对完流式状态的那一小段里发消息（待发送区里的话只在回合结束时投递）",
    steps: "新对话发一条慢消息 → 回合进行中切到设置页（会话页卸掉，这一轮的「回合结束」它收不到）→ 等后端说回合结束 → 回会话页：拖住对账那一下的回答 2.5 秒，一进去就输入一句话回车 → 等这句话发出去、这一轮跑完",
    expect: "这句话直接作为新消息发出去（落盘真值里有它、有助手回复）；待发送区里不留东西",
    needs: "model",
    timeoutMs: 480000,
    run: async (ctx) => {
      const { app, page } = ctx;
      const SECOND = "这一句应该直接发出去：只回复「收到」。";
      await startTurn(ctx, "请从 1 数到 60，每个数字单独一行，全部写出来不要省略；数完以后只写「好了」。");
      await app.waitSessionResolved(15000);
      const fullId = await fullIdOf(ctx, (await app.sessionHeader())?.id);
      if (!fullId) throw new Error("读不到这个会话的完整会话号");
      // 回合还在跑的时候离开会话页：会话页卸掉，这一轮的「回合结束」它收不到
      await app.sleep(1500);
      await openManage(ctx);
      let active = true;
      const deadline = Date.now() + 240000;
      while (Date.now() < deadline) {
        active = await app.invoke("chat_turn_active", { sessionId: fullId });
        if (!active) break;
        await app.sleep(1000);
      }
      if (active) throw new Error("回合 4 分钟还没结束，这一条没量到");
      await app.sleep(2000);
      let typedMs = null;
      // 会话页一挂上就问后端「这个会话的回合还在不在」，答「不在」才把过期的流式状态清掉。
      // 这个回答晚到 2.5 秒 = 机器忙的那一下；真人这时候已经能打字、能回车。
      await withSlowCommand(ctx, /chat_turn_active/, 2500, async () => {
        await backToWorkspaceButton(page).first().click();
        await app.composer().waitFor({ state: "visible", timeout: 15000 });
        const t0 = Date.now();
        await app.type(SECOND);
        await app.composer().press("Enter");
        typedMs = Date.now() - t0;
      });
      // 对账那一下的回答松开以后才会有动静：等这句话落到会话里，最多等 40 秒
      let sent = false;
      const waitUntil = Date.now() + 40000;
      while (Date.now() < waitUntil) {
        const truth = await ctx.truth(ctx.since);
        if (truth?.users.some((u) => u.includes("这一句应该直接发出去"))) {
          sent = true;
          break;
        }
        await app.sleep(1000);
      }
      const staged = await app.stagedTexts();
      if (!sent) {
        await ctx.shot("C8-失败现场");
        throw new Error(`40 秒里这句话没有发出去：待发送区里是 ${JSON.stringify(staged)}`);
      }
      await finishTurn(ctx, { turnBudget: 180000, idleBudget: 60000 });
      const truth = await ctx.truth(ctx.since);
      const left = await app.stagedTexts();
      await ctx.shot(left.length ? "C8-失败现场" : "C8-直接发出去了");
      if (!truth.assistants.length) throw new Error("这句话发出去了，但没有助手回复");
      if (left.length) throw new Error(`发出去以后待发送区里还留着：${JSON.stringify(left)}`);
      return { 回会话页到回车: `${typedMs} ms`, 用户消息数: truth.users.length, 待发送区: left.length };
    },
  },
  {
    id: "J5",
    name: "工具挂载旅程",
    feature: "加号菜单挂载工具 → 胶囊 → 附件 → 发送",
    steps: "新对话 → 加号菜单选一个可挂载项（有平铺项点平铺项，否则进 Skill 子菜单）→ 挂附件 → 补正文 → 回车 → 等回合结束",
    expect: "输入框出现 @[名]；落盘首条用户消息保留 @[名] 字样",
    needs: "model",
    run: async (ctx) => {
      const { app, page } = ctx;
      const BAD = /^(附件|Skill|MCP|扩展|插件工具|输入素材|能力挂载)$/;
      await beginConversation(ctx);
      await app.clickTitle("添加上下文");
      const menu = app.plusMenu();
      await expect(menu.getByText("能力挂载", { exact: true })).toBeVisible();
      const items = menu.getByRole("button");
      const flat = [];
      for (let i = 0; i < (await items.count()); i++) {
        const t = (await items.nth(i).textContent()).trim();
        if (t && !BAD.test(t)) flat.push(t);
      }
      let picked;
      let viaSubmenu = false;
      if (flat.length) {
        picked = flat[0];
      } else {
        const sub = menu.getByRole("button", { name: "Skill", exact: true });
        if (!(await sub.isVisible().catch(() => false))) ctx.skip("加号菜单里没有可挂载的工具项");
        viaSubmenu = true;
        await sub.click();
        const skills = [];
        const all = menu.getByRole("button");
        for (let i = 0; i < (await all.count()); i++) {
          const t = (await all.nth(i).textContent()).trim();
          if (t && !BAD.test(t)) skills.push(t);
        }
        if (!skills.length) ctx.skip("Skill 子菜单为空（未安装技能）");
        picked = skills[0];
      }
      await menu.getByRole("button", { name: picked, exact: true }).click();
      await expect(app.composer()).toHaveValue(/@\[/);
      await ctx.shot("J5-胶囊注入");
      await app.dismiss();
      if (ctx.state.modelOk === false) ctx.skip(`已挂载「${picked}」；模型不可用，发送段跳过`);
      if (process.platform === "win32") {
        // 挂不上不阻断：附件已由 C2 单独验证（占没占用剪贴板、走没走成真人路径，attachFile 里已记账）
        await attachFile(ctx);
      }
      // 这条提示词会让模型去用挂上的工具。挂的是哪个工具运行时才知道——审批档下它可能弹审批卡：
      // 框架不替用户放行一个不认识的工具，等回合用默认值（不表态），真弹了用例失败并写明；
      // 断言（胶囊、落盘保留 @[名]）本身不依赖工具真的执行。
      await app.type("请用刚才挂载的工具告诉我你能做什么，一句话即可。", { append: true });
      await app.composer().press("Enter");
      const started = await page.locator('button[title="停止"]').first().waitFor({ state: "visible", timeout: 15000 }).then(() => true, () => false);
      if (!started) {
        ctx.state.modelOk = false;
        ctx.skip(`已挂载「${picked}」；模型不可用，发送段跳过`);
      }
      ctx.state.modelOk = true;
      const turn = await finishTurn(ctx);
      const truth = await ctx.truth(ctx.since);
      const first = truth?.users[0] ?? "";
      if (!first.includes(`@[${picked}]`)) throw new Error("落盘首条消息未保留 @[名] 字样: " + JSON.stringify(truth?.users));
      return { 挂载: picked, 经子菜单: viaSubmenu, 回合ms: turn.ms, 落盘首条: first.slice(0, 60) };
    },
  },
  {
    id: "C6",
    name: "智能体自己弹开的产物中心，切会话就收；人点开的切会话不收（要模型：preview_html）",
    feature: "会话页 · 产物中心",
    steps: "新对话 → 让智能体写一个 html 文件并用 preview_html 预览它 → 等回合结束 → 右侧栏应是它自己弹开的产物中心 → 点「新对话」→ 右侧栏应收掉 → 回到那个会话，从能力中心点开产物中心 → 切到别的会话 → 不应收 → 点「新对话」→ 应收掉 → 回到会话关掉最后一个标签",
    expect: "智能体自己弹开的（preview_html）：切到新对话就收，不把自动弹开的侧栏带进新会话；人从能力中心点开的：切到别的会话不收（给一句空态）；谁点开的，切到新对话都收——新对话页没有画右侧栏的宿主。测试会话和它写的那个 html 文件留在当前项目里",
    run: async (ctx) => {
      const { app, page } = ctx;
      const nonce = Date.now().toString(36);
      await startTurn(
        ctx,
        `e2e-preview-${nonce}：请在当前项目目录新建一个同名 .html 文件（内容一行字），然后调用 preview_html 工具预览它。只做这两件事，不要预览别的文件。`,
      );
      await finishTurn(ctx, { turnBudget: 180000 });
      const bad = [];
      // 预览请求可能晚于最后一行文字才到：等右侧栏自己弹开
      let auto = null;
      for (let i = 0; i < 16; i++) {
        auto = await artifactCenter(page);
        if (auto.open) break;
        await app.sleep(500);
      }
      if (!auto?.open) ctx.skip(`智能体这一轮没有用 preview_html（右侧栏没有自己弹开）——这条没量到；会话标题以 e2e-preview-${nonce} 开头，留在当前项目里`);
      const facts = { 自己弹开: auto };
      if (auto.tabs === 0) bad.push(`自己弹开的产物中心里没有文件标签：${JSON.stringify(auto)}`);
      await ctx.shot("C6-自己弹开的产物中心");
      // 这个会话的标题是模型起的（重跑会重名），不能按标题找：记下会话头的短号，回去时点侧栏最新的一行再核对短号
      for (let i = 0; i < 20 && !(await app.sessionHeader()); i++) await app.sleep(300);
      const head = await app.sessionHeader();
      if (!head) throw new Error("回合结束后会话头还没有短号，回不到这个会话");
      facts.会话 = head;
      /** 点侧栏前几行，点到会话头的短号对上为止（刚看过的会话可能被顶到最前面，不能只点第一行）。 */
      const backToTestSession = async () => {
        const landed = () =>
          page.evaluate(
            (want) =>
              [...document.querySelectorAll("span.font-mono")].some((e) => {
                const r = e.getBoundingClientRect();
                return r.top >= 0 && r.top < 90 && r.left > 230 && (e.textContent || "").trim() === want;
              }),
            head.id,
          );
        for (let i = 0; i < 6; i++) {
          if (await landed()) break;
          await app.sidebar().locator("button.flex-col.items-start").nth(i).click();
          await app.sleep(500);
        }
        await page.waitForFunction(
          (want) =>
            [...document.querySelectorAll("span.font-mono")].some((e) => {
              const r = e.getBoundingClientRect();
              return r.top >= 0 && r.top < 90 && r.left > 230 && (e.textContent || "").trim() === want;
            }),
          head.id,
          { timeout: 5000 },
        );
        await app.sleep(600);
      };

      /** 点左栏「新对话」回到新会话页，等输入框出来。 */
      const toNewConversation = async () => {
        await page.getByRole("button", { name: /^(新对话|New chat)$/ }).first().click();
        await page.locator("textarea").first().waitFor({ state: "visible", timeout: 10000 });
        await app.sleep(800);
      };
      // ① 自己弹开的：切到新对话要收（修复22）
      await toNewConversation();
      const afterAuto = await artifactCenter(page);
      facts.自己弹开的切到新对话 = afterAuto;
      if (afterAuto.open || afterAuto.capsule) bad.push(`智能体自己弹开的产物中心，切到新对话后还在：${JSON.stringify(afterAuto)}`);

      // ② 人从能力中心点开的：切到别的会话不收（会话 → 会话）；点「新对话」照旧收掉——
      //    新对话页不渲染右侧栏的宿主，留着就是一条空白的让位（修复22）
      await backToTestSession();
      await openArtifactCenterFromHub(ctx);
      const user = await artifactCenter(page);
      facts.人点开 = user;
      if (!user.open || user.tabs === 0) bad.push(`回到会话从能力中心点开后，产物中心没有列出文件：${JSON.stringify(user)}`);
      const others = (await app.listSessionTitles(8)).filter((t, i, all) => t !== head.title && all.indexOf(t) === all.lastIndexOf(t));
      if (others[0]) {
        await app.openSession({ title: others[0] });
        await app.sleep(800);
        const afterSwitch = await artifactCenter(page);
        facts.人点开的切到别的会话 = afterSwitch;
        if (!afterSwitch.open || afterSwitch.collapsed || afterSwitch.capsule) bad.push(`人点开的产物中心，切到别的会话被收掉了：${JSON.stringify(afterSwitch)}`);
        await ctx.shot("C6-人点开的切到别的会话");
      } else {
        ctx.warn("侧栏里没有别的标题独一无二的会话：「人点开的切会话不收」这一步没量到");
      }
      await backToTestSession();
      await app.sleep(600);
      // 修前的行为是切会话就自己收了：那样的话回到会话面板是关着的，重新点开再往下量
      if (!(await page.locator("[data-right-sidebar]").count())) await openArtifactCenterFromHub(ctx);
      await toNewConversation();
      const afterUser = await artifactCenter(page);
      facts.人点开的切到新对话 = afterUser;
      if (afterUser.open || afterUser.capsule) bad.push(`点「新对话」后右侧栏还在（新对话页没有画它的宿主，应整个收掉、也不留胶囊）：${JSON.stringify(afterUser)}`);

      // 回到会话，关掉最后一个标签（右侧栏随之收掉）
      await backToTestSession();
      await openArtifactCenterFromHub(ctx);
      await app.sleep(600);
      facts.关掉 = await closeArtifactCenter(ctx);
      const closed = await artifactCenter(page);
      if (closed.open || closed.capsule) bad.push(`关掉最后一个标签后右侧栏还在：${JSON.stringify(closed)}`);
      if (bad.length) throw new Error(bad.join("；"));
      return facts;
    },
  },
  {
    id: "C7",
    name: "读不出来的方案卡：写明读不出来、原文默认收起可展开，不画空壳（要模型）",
    feature: "会话页 · 方案卡片",
    steps: "新对话 → 让模型原样输出一个语言标注是 jishu-plan、内容不是方案的代码块 → 等回合结束 → 消息里应是一张失败的方案卡：一句说明 + 默认收起的原文 → 点开原文看得到 → 回到新对话",
    expect: "卡片写明这张方案卡读不出来；原文默认收起、点开能看到那句话；卡片上没有任何操作钮（不是只有角标的空壳）。测试会话留在当前项目里",
    run: async (ctx) => {
      const { app, page } = ctx;
      const line = `这不是一份方案-${Date.now().toString(36)}，读不出来。`;
      await startTurn(
        ctx,
        `请只输出一个代码块，前后不要有任何其他文字。代码块的语言标注写 jishu-plan，代码块的内容原样写这一行：${line}`,
      );
      await finishTurn(ctx, { turnBudget: 120000 });
      const broken = page.locator("[data-plan-card-broken]").last();
      if (!(await broken.count())) ctx.skip("模型没有按要求输出带 jishu-plan 标注的代码块——这条没量到；测试会话留在当前项目里");
      const bad = [];
      const before = await broken.evaluate((el) => {
        const details = el.querySelector("details");
        const pre = el.querySelector("pre");
        return {
          说明: (el.querySelector("p")?.textContent || "").trim(),
          原文标题: (el.querySelector("summary")?.textContent || "").trim(),
          默认收起: details ? !details.open : null,
          原文在卡片里: !!pre && (pre.textContent || "").includes("这不是一份方案"),
          操作钮数: el.querySelectorAll("button").length,
          // 同一条消息里除了这张卡，不该再有另一张「正常」的方案卡
          正常方案卡: document.querySelectorAll("[data-plan-card]").length,
        };
      });
      if (!before.说明) bad.push("失败态里没有说明文字");
      if (before.默认收起 !== true) bad.push(`原文没有默认收起（details.open = ${before.默认收起}）`);
      if (!before.原文在卡片里) bad.push("卡片里找不到原文");
      if (before.操作钮数 > 0) bad.push(`失败态里有 ${before.操作钮数} 个操作钮（不该有）`);
      if (before.正常方案卡 > 0) bad.push("读不出来的内容还画了一张正常的方案卡");
      await ctx.shot("C7-方案卡失败态");
      // 点开原文
      await broken.locator("summary").click();
      await app.sleep(300);
      const after = await broken.evaluate((el) => {
        const pre = el.querySelector("pre");
        const r = pre?.getBoundingClientRect();
        return { 展开: !!el.querySelector("details")?.open, 原文看得见: !!r && r.height > 0 && getComputedStyle(pre).visibility !== "hidden" };
      });
      if (!after.展开 || !after.原文看得见) bad.push(`点开原文以后没看到原文：${JSON.stringify(after)}`);
      await ctx.shot("C7-方案卡失败态-原文展开");
      if (bad.length) throw new Error(bad.join("；"));
      return { 点开前: before, 点开后: after };
    },
  },
  {
    id: "C9",
    name: "会话头右上角的模型名是正在回答的模型",
    feature: "会话头只读模型名",
    steps: "新对话 → 用模型甲发一句、等回合结束 → 输入框里换成乙、不发送 → 切到别的会话再回来 → 用乙发一句、等回合结束 → 再换回甲、不发送",
    expect: "右上角显示的是正在回答 / 最近一条回答用的模型：甲答完是甲；换成乙没发还是甲；乙答完才是乙；再换回甲没发还是乙。模型清单里只有一个模型时如实跳过（甲取带 flash 的那个，乙取另一个——乙那一轮只发一句短话）。在新会话里换模型改的是全局默认：开跑前记下，收尾切回",
    needs: "model",
    restore: restoreGlobalChatModel,
    run: async (ctx) => {
      const { app, page } = ctx;
      await app.gone("正在初始化智能体引擎", 120000);
      await app.ensureWorkspace();
      await app.closeGuideCards();
      await settleWorkspace(ctx);
      const trigger = page.locator(MODEL_TRIGGER).first();
      await expect(trigger).toBeEnabled({ timeout: 20000 });
      await trigger.click();
      await app.sleep(600);
      const labels = await page.evaluate(() =>
        [...document.querySelectorAll("button[title]")]
          .filter((b) => (b.getAttribute("title") ?? "").includes("/") && b.getBoundingClientRect().height > 0)
          .map((b) => (b.textContent || "").trim())
          .filter((text) => text.length > 0));
      await page.keyboard.press("Escape");
      const a = labels.find((text) => /flash/i.test(text));
      const b = labels.find((text) => text !== a);
      if (!a || !b) ctx.skip(`模型清单里凑不出两个模型（${labels.join("、") || "空"}）`);
      const header = async () =>
        ((await page.locator("[data-active-model-label]").first().textContent().catch(() => null)) ?? "").trim() || null;
      const rows = app.sidebar().locator("button.flex-col.items-start").filter({ has: page.locator("span.truncate[title]") });
      const bad = [];
      await app.newConversation();
      await expect(page.locator("textarea").first()).toBeEditable({ timeout: 15000 });
      await rememberChatModel(ctx);
      await pickChatModel(ctx, { label: a });
      await app.send("请只回复两个字：收到");
      await app.waitTurn({ budgetMs: 120000 });
      await app.waitIdle(3000, 60000);
      const afterA = await header();
      if (afterA !== a) bad.push(`用甲答完，右上角是「${afterA}」，应为「${a}」`);
      const mine = (await app.sessionHeader())?.id;
      await pickChatModel(ctx, { label: b });
      await app.sleep(800);
      const afterPickB = await header();
      if (afterPickB !== a) bad.push(`换成乙没发送，右上角变成了「${afterPickB}」`);
      let afterBack = "没有别的会话可切";
      if ((await rows.count()) > 1) {
        await rows.nth(1).click();
        await app.sleep(1200);
        await rows.first().click();
        await app.sleep(2500);
        if (mine) await expect.poll(async () => (await app.sessionHeader())?.id, { timeout: 10000 }).toBe(mine);
        afterBack = await header();
        if (afterBack !== a) bad.push(`切走再回来（乙还没发），右上角是「${afterBack}」`);
      }
      await app.send("请只回复两个字：收到");
      await app.waitTurn({ budgetMs: 120000 });
      await app.waitIdle(3000, 60000);
      const afterB = await header();
      if (afterB !== b) bad.push(`用乙答完，右上角是「${afterB}」，应为「${b}」`);
      await pickChatModel(ctx, { label: a });
      await app.sleep(800);
      const afterPickA2 = await header();
      if (afterPickA2 !== b) bad.push(`再换回甲没发送，右上角变成了「${afterPickA2}」`);
      await ctx.shot("C9-会话头模型名");
      if (bad.length) throw new Error(bad.join("；"));
      return { 甲: a, 乙: b, 甲答完: afterA, 换乙没发: afterPickB, 切走回来: afterBack, 乙答完: afterB, 换回甲没发: afterPickA2 };
    },
  },
  {
    id: "C10",
    name: "提问卡挂着的时候切到别的页面再回来：活卡还在、答得了、回合接着走",
    feature: "等回答的提问卡",
    steps: "新对话 → 让智能体用提问工具问一个问题（选项二选一，答完复述）→ 等活卡出来 → 切到任务指挥台 → 回到会话 → 读活卡 → 选第一项提交 → 等回合结束",
    expect: "回来以后输入框上方那张能选、能提交的活卡还在（不是只剩一张写着「（未回答）」的只读卡）；答了以后回合接着走完，助手复述你的选择，会话不再显示进行中。模型没有调提问工具时如实跳过",
    needs: "model",
    run: async (ctx) => {
      const { app, page } = ctx;
      await app.gone("正在初始化智能体引擎", 120000);
      await app.ensureWorkspace();
      await app.closeGuideCards();
      await settleWorkspace(ctx);
      const card = page.locator("[data-interaction-composer]").first();
      const rows = app.sidebar().locator("button.flex-col.items-start").filter({ has: page.locator("span.truncate[title]") });
      await app.newConversation();
      await expect(page.locator("textarea").first()).toBeEditable({ timeout: 15000 });
      await app.send("请调用 ask_user_question 工具问我一个问题：喜欢红色还是蓝色？给我两个选项。等我回答以后，把我的选择复述一遍，不要做别的事。");
      const raised = await card.waitFor({ state: "visible", timeout: 60000 }).then(() => true, () => false);
      if (!raised) {
        await app.waitTurn({ budgetMs: 120000 }).catch(() => {});
        ctx.skip("模型没有调提问工具，活卡没出来");
      }
      await app.sleep(800);
      const mine = (await app.sessionHeader())?.id;
      const before = {
        options: await card.locator("button[aria-pressed]").count(),
        submit: await card.locator("button").filter({ hasText: /提交|Submit/ }).count(),
      };
      // 切到任务指挥台（会话页整个卸掉），再回到这个会话
      await page.locator('[data-workspace-entry="command-center"]').first().click();
      await page.locator('[data-page="command-center"]').first().waitFor({ state: "visible", timeout: 15000 });
      await app.sleep(1500);
      await page.locator('[data-page="command-center"] [data-workspace-entry="sessions"]').first().click();
      await page.waitForFunction(() => !document.querySelector('[data-page="command-center"]'), null, { timeout: 15000 });
      await app.sleep(800);
      // 回来点的是自己那个会话的行（按会话号找，不点第一行）：清单按最近活跃排序，
      // 别的会话（比如同项目里另一个正在干活的对话）随时会插到最前面。
      await app.sidebar().locator(`button[data-session-id^="${mine}"]`).first().click();
      await app.sleep(3000);
      if (mine) await expect.poll(async () => (await app.sessionHeader())?.id, { timeout: 10000 }).toBe(mine);
      const back = {
        options: await card.locator("button[aria-pressed]").count(),
        submit: await card.locator("button").filter({ hasText: /提交|Submit/ }).count(),
        stop: await page.locator('button[title="停止"]').count(),
      };
      await ctx.shot("C10-回到会话");
      const bad = [];
      if (back.options === 0 || back.submit === 0) bad.push(`回到会话以后活卡没了（选项 ${back.options} 个、提交钮 ${back.submit} 个）——引擎还在等这一答，人答不了`);
      if (bad.length) {
        // 别把挂着的回合留给下一条用例
        const stop = page.locator('button[title="停止"]').first();
        if (await stop.count()) await stop.click();
        throw new Error(bad.join("；"));
      }
      const chosen = ((await card.locator("button[aria-pressed]").first().textContent()) || "").replace(/\s+/g, " ").trim();
      await card.locator("button[aria-pressed]").first().click();
      await card.locator("button").filter({ hasText: /提交|Submit/ }).first().click();
      await app.waitTurn({ budgetMs: 120000 });
      await app.waitIdle(3000, 60000);
      const unanswered = await page.evaluate(() =>
        [...document.querySelectorAll("p.font-semibold.leading-relaxed")].filter((p) => /未回答|No answer/.test(p.textContent || "")).length);
      const stillStopping = await page.locator('button[title="停止"]').count();
      if (unanswered > 0) bad.push("答完了，消息里那张只读的提问卡还写着「（未回答）」");
      if (stillStopping > 0) bad.push("答完了会话还显示进行中");
      await ctx.shot("C10-答完");
      if (bad.length) throw new Error(bad.join("；"));
      return { 切走前: before, 回来后: back, 选的: chosen, 答完还写着未回答的卡: unanswered, 答完还在进行中: stillStopping > 0 };
    },
  },
  {
    id: "C11",
    name: "智能体问了、人答了的那一轮结束以后：右上角的模型名还是这一轮用的模型",
    feature: "会话头只读模型名",
    steps: "新对话 → 先用甲答一句短的 → 输入框里换成乙 → 让智能体用提问工具问一个问题（答完复述）→ 活卡出来时读右上角 → 选第一项提交 → 等回合结束 → 再读右上角",
    expect: "活卡出来时右上角是乙；答完、回合结束以后还是乙——不退回上一轮的甲。这一轮走的是「带问答卡」那条提交路。模型清单里只有一个模型时如实跳过；模型没有调提问工具时如实跳过。在新会话里换模型改的是全局默认：开跑前记下，收尾切回",
    needs: "model",
    restore: restoreGlobalChatModel,
    run: async (ctx) => {
      const { app, page } = ctx;
      await app.gone("正在初始化智能体引擎", 120000);
      await app.ensureWorkspace();
      await app.closeGuideCards();
      await settleWorkspace(ctx);
      const trigger = page.locator(MODEL_TRIGGER).first();
      await expect(trigger).toBeEnabled({ timeout: 20000 });
      await trigger.click();
      await app.sleep(600);
      const labels = await page.evaluate(() =>
        [...document.querySelectorAll("button[title]")]
          .filter((b) => (b.getAttribute("title") ?? "").includes("/") && b.getBoundingClientRect().height > 0)
          .map((b) => (b.textContent || "").trim())
          .filter((text) => text.length > 0));
      await page.keyboard.press("Escape");
      // 带提问卡的那一轮用 flash；另一个模型只答一句短的，为的是会话里有一条「上一个模型的回复」
      const b = labels.find((text) => /flash/i.test(text));
      const a = labels.find((text) => text !== b);
      if (!a || !b) ctx.skip(`模型清单里凑不出两个模型（${labels.join("、") || "空"}）`);
      const header = async () =>
        ((await page.locator("[data-active-model-label]").first().textContent().catch(() => null)) ?? "").trim() || null;
      await app.newConversation();
      await expect(page.locator("textarea").first()).toBeEditable({ timeout: 15000 });
      await rememberChatModel(ctx);
      await pickChatModel(ctx, { label: a });
      await app.send("请只回复两个字：收到");
      await app.waitTurn({ budgetMs: 120000 });
      await app.waitIdle(3000, 60000);
      const afterA = await header();
      if (afterA !== a) throw new Error(`准备这一步就不对：用甲答完，右上角是「${afterA}」，应为「${a}」`);
      await pickChatModel(ctx, { label: b });
      const card = page.locator("[data-interaction-composer]").first();
      await app.send("请调用 ask_user_question 工具问我一个问题：喜欢红色还是蓝色？给我两个选项。等我回答以后，把我的选择复述一遍，不要做别的事。");
      const raised = await card.waitFor({ state: "visible", timeout: 60000 }).then(() => true, () => false);
      if (!raised) {
        await app.waitTurn({ budgetMs: 120000 }).catch(() => {});
        ctx.skip("模型没有调提问工具，活卡没出来");
      }
      await app.sleep(500);
      const whileAsking = await header();
      await card.locator("button[aria-pressed]").first().click();
      await card.locator("button").filter({ hasText: /提交|Submit/ }).first().click();
      await app.waitTurn({ budgetMs: 120000 });
      await app.waitIdle(3000, 60000);
      const afterAnswer = await header();
      await ctx.shot("C11-带提问卡的一轮答完");
      const bad = [];
      if (whileAsking !== b) bad.push(`活卡出来时右上角是「${whileAsking}」，应为「${b}」`);
      if (afterAnswer !== b) bad.push(`带提问卡的这一轮答完，右上角是「${afterAnswer}」，应还是「${b}」`);
      if (bad.length) throw new Error(bad.join("；"));
      return { 甲: a, 乙: b, 甲答完: afterA, 提问时: whileAsking, 带提问卡的一轮答完: afterAnswer };
    },
  },
];
