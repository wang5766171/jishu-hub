/**
 * 积木：v0.10.1 需求1 UI规范与交互改造·A 部分的界面层（不需要模型与网络）。
 * 覆盖氛围光（外观页的开关、会话页的氛围层、滚动时光斑停下来、拨回关）、弹窗与命令面板的面
 * 自己带不透明的底（背景图配色下全局底色是透明的）、输入区聚焦光晕、全局兜底页的三段式与重新加载。
 *
 * 氛围光是真实设置：用例动开关之前把运行前的值记进 ctx.state.ambientRestore，各块的 restore 钩子
 * 拨回并读回（成败、超时、被中断都会执行）。要在会话里量的几块，当前项目一个标题唯一的会话都没有时
 * 如实跳过。UL-9 会故意让页面抛一个异常，页面错误记录里因此多一条。
 */
import { escapeRegExp } from "../lib-pw.mjs";
import { manageMenu, restoreChinese, settleWorkspace, switchToEnglish, waitSessionTitles } from "./common-v0100.mjs";

/** 标题栏的「外观」钮（读屏名字随语言变，title 不变）。 */
const appearanceEntry = (app) => app.page.locator('button[title="外观设置"]').first();
const ambientSwitch = (app) => app.page.locator("[data-ambient-light-switch]");
const ambientChecked = async (app) => (await ambientSwitch(app).getAttribute("aria-checked")) === "true";
const ambientLayer = (app) => app.page.locator("[data-ambient-light]");

/** 进外观页，等氛围光那一组的开关画出来（读回来之前那个位置是一块占位）。返回开关现在开没开。 */
async function openAppearance(ctx) {
  await settleWorkspace(ctx);
  await appearanceEntry(ctx.app).click();
  await ambientSwitch(ctx.app).waitFor({ state: "visible", timeout: 20000 });
  return ambientChecked(ctx.app);
}

/** 把氛围光拨到目标状态并读回。 */
async function setAmbient(ctx, on) {
  if ((await openAppearance(ctx)) !== on) {
    await ambientSwitch(ctx.app).click();
    await ctx.app.page.waitForFunction(
      (want) => document.querySelector("[data-ambient-light-switch]")?.getAttribute("aria-checked") === String(want),
      on,
      { timeout: 8000 },
    );
  }
  return ambientChecked(ctx.app);
}

/** 第一次要动开关之前记下运行前的值（之后几块共用，不重复读）。 */
async function rememberAmbient(ctx) {
  if (typeof ctx.state.ambientRestore !== "boolean") ctx.state.ambientRestore = await openAppearance(ctx);
}

/** 拨回运行前的状态并读回——登记在各块的 restore 上。 */
async function restoreAmbient(ctx) {
  if (typeof ctx.state.ambientRestore !== "boolean") return "不需要（本轮没碰氛围光开关）";
  const want = ctx.state.ambientRestore;
  if ((await setAmbient(ctx, want)) !== want) throw new Error(`氛围光开关没有拨回「${want ? "开" : "关"}」`);
  return `已拨回「${want ? "开" : "关"}」`;
}

/** 系统开着「减少动画」时氛围光不画：要量氛围层的几块据此跳过。 */
const reducedMotion = (ctx) => ctx.page.evaluate(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);

/** 打开当前项目侧栏里标题唯一的那个会话并校验落点；一个都没有（或标题全部重名）时返回 null。 */
async function openASession(ctx) {
  await settleWorkspace(ctx);
  const titles = await waitSessionTitles(ctx, 30);
  const title = titles.find((t) => titles.indexOf(t) === titles.lastIndexOf(t));
  return title ? ctx.app.openSession({ title }) : null;
}

/** 右键刚打开的会话那一行 →「重命名」，等弹窗出来；没有可用会话时返回 null。 */
async function openRenameDialog(ctx) {
  const head = await openASession(ctx);
  if (!head) return null;
  await ctx.app.sidebar().getByRole("button", { name: new RegExp("^" + escapeRegExp(head.title) + "\\s") }).click({ button: "right" });
  await ctx.page.getByRole("menuitem", { name: "重命名", exact: true }).click();
  const dialog = ctx.page.locator('[data-slot="dialog-content"]').first();
  await dialog.waitFor({ state: "visible", timeout: 8000 });
  return dialog;
}

/** 面板自己带的底：computed backgroundImage 以 linear-gradient 开头（两层纯色叠底，不靠可能透明的全局底色）。 */
const ownSurface = (locator) => locator.evaluate((el) => getComputedStyle(el).backgroundImage.slice(0, 60));
const needsSurface = (name, bg) => {
  if (!bg.startsWith("linear-gradient")) throw new Error(`${name}没有画自己的底（读到「${bg}」）——背景图配色下会透出去`);
};

export const v0101UiCases = [
  {
    id: "UL-1",
    name: "外观页有「氛围光」一组",
    feature: "外观页 · 氛围光开关（A4）",
    steps: "进外观页 → 数氛围光那一组 → 读组里的二级标题和开关 → 回工作区",
    expect: "恰好一组；二级标题「氛围光」就是开关的读屏名字；开关读得出开 / 关",
    needs: "none",
    run: async (ctx) => {
      const on = await openAppearance(ctx);
      const group = ctx.page.locator("[data-ambient-light-setting]");
      const groups = await group.count();
      const label = await ctx.page.evaluate(
        (id) => (document.getElementById(id)?.textContent || "").trim(),
        await ambientSwitch(ctx.app).getAttribute("aria-labelledby"),
      );
      const headings = (await group.getByRole("heading", { level: 3 }).allTextContents()).map((h) => h.trim());
      if (groups !== 1) throw new Error(`外观页有 ${groups} 组氛围光`);
      if (label !== "氛围光" || headings.join("｜") !== "氛围光") throw new Error(`开关的读屏名字是「${label}」，组里的二级标题是「${headings.join("｜")}」`);
      await ctx.shot("UL-1-外观页-氛围光");
      await settleWorkspace(ctx);
      return { 开关: on ? "开" : "关" };
    },
  },
  {
    id: "UL-2",
    name: "拨开氛围光后会话页出现氛围层",
    feature: "会话页 · 氛围光（A4）",
    steps: "外观页把氛围光拨开 → 打开一个会话 → 读氛围层：光斑个数、光斑动画、有没有滤镜",
    expect: "氛围层在，里面两个光斑各有一个漂移动画，没有滤镜",
    needs: "none",
    restore: restoreAmbient,
    run: async (ctx) => {
      await rememberAmbient(ctx);
      if (await reducedMotion(ctx)) ctx.skip("系统开着「减少动画」，氛围光不画");
      await setAmbient(ctx, true);
      if (!(await openASession(ctx))) ctx.skip("当前项目一个标题唯一的会话都没有");
      const layer = await ctx.page.evaluate(() => {
        const el = document.querySelector("[data-ambient-light]");
        if (!el) return null;
        const blobs = [...el.querySelectorAll("[data-ambient-blob]")].map((b) => getComputedStyle(b).animationName);
        return { blobs, filter: getComputedStyle(el).filter };
      });
      if (!layer) throw new Error("氛围光开着，会话页里没有氛围层");
      if (layer.blobs.length !== 2 || !layer.blobs.every((n) => n.startsWith("ambient-drift"))) throw new Error(`光斑动画是「${layer.blobs.join(" / ")}」`);
      if (layer.filter !== "none") throw new Error(`氛围层带着滤镜「${layer.filter}」`);
      await ctx.shot("UL-2-氛围光开着");
      return { 光斑动画: layer.blobs };
    },
  },
  {
    id: "UL-3",
    name: "内容区滚动时光斑停下来，停下之后接着漂",
    feature: "会话页 · 氛围光滚动暂停（A4 补修）",
    steps: "氛围光开着 → 打开一个会话 → 在内容区上派发一次滚动 → 30 毫秒后看动画停没停 → 再等 450 毫秒看恢复没有",
    expect: "滚动后光斑动画是暂停的；停下不到半秒就恢复播放",
    needs: "none",
    restore: restoreAmbient,
    run: async (ctx) => {
      await rememberAmbient(ctx);
      if (await reducedMotion(ctx)) ctx.skip("系统开着「减少动画」，氛围光不画");
      await setAmbient(ctx, true);
      if (!(await openASession(ctx))) ctx.skip("当前项目一个标题唯一的会话都没有");
      const seen = await ctx.page.evaluate(async () => {
        const wait = (ms) => new Promise((done) => setTimeout(done, ms));
        const layer = document.querySelector("[data-ambient-light]");
        if (!layer) return { missing: true };
        const playState = () => getComputedStyle(layer.querySelector("[data-ambient-blob]")).animationPlayState;
        layer.parentElement.dispatchEvent(new Event("scroll"));
        await wait(30);
        const during = layer.hasAttribute("data-ambient-paused");
        const stateDuring = playState();
        await wait(450);
        return { during, stateDuring, after: layer.hasAttribute("data-ambient-paused"), stateAfter: playState() };
      });
      if (seen.missing) throw new Error("氛围光开着，会话页里没有氛围层");
      if (!seen.during || seen.stateDuring !== "paused") throw new Error(`滚动后 30 毫秒光斑没停下（暂停标记 ${seen.during}，动画 ${seen.stateDuring || "没读到"}）`);
      if (seen.after || seen.stateAfter !== "running") throw new Error(`停下 450 毫秒后还没接着漂（暂停标记 ${seen.after}，动画 ${seen.stateAfter}）`);
      return seen;
    },
  },
  {
    id: "UL-4",
    name: "拨回关后氛围层消失",
    feature: "外观页 · 氛围光开关（A4）",
    steps: "氛围光拨开 → 打开一个会话确认有氛围层 → 外观页拨回关 → 再打开会话 → 数氛围层",
    expect: "开着时有氛围层；拨回关后一个都不剩",
    needs: "none",
    restore: restoreAmbient,
    run: async (ctx) => {
      await rememberAmbient(ctx);
      if (await reducedMotion(ctx)) ctx.skip("系统开着「减少动画」，氛围光不画");
      await setAmbient(ctx, true);
      if (!(await openASession(ctx))) ctx.skip("当前项目一个标题唯一的会话都没有");
      const opened = await ambientLayer(ctx.app).count();
      if (opened !== 1) throw new Error(`氛围光开着时会话页有 ${opened} 个氛围层`);
      await setAmbient(ctx, false);
      await openASession(ctx);
      const left = await ambientLayer(ctx.app).count();
      if (left !== 0) throw new Error(`拨回关后氛围层还有 ${left} 个`);
      await ctx.shot("UL-4-氛围光关着");
      return { 开着: opened, 关后: left };
    },
  },
  {
    id: "UL-5",
    name: "弹窗的面自己带不透明的底",
    feature: "弹窗面板（A4-1 补修：背景图配色下弹窗透明）",
    steps: "打开一个会话 → 右键那一行 →「重命名」→ 读弹窗面的底 → 按 Esc 关掉",
    expect: "弹窗面画了两层纯色的底（不靠全局底色）",
    needs: "none",
    run: async (ctx) => {
      const dialog = await openRenameDialog(ctx);
      if (!dialog) ctx.skip("当前项目一个标题唯一的会话都没有");
      const bg = await ownSurface(dialog);
      needsSurface("重命名弹窗的面", bg);
      await ctx.shot("UL-5-重命名弹窗");
      await ctx.page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached", timeout: 8000 });
      return { 底: bg.slice(0, 60) };
    },
  },
  {
    id: "UL-6",
    name: "弹窗里的「取消」是描边按钮",
    feature: "按钮形态（A1-4 描边与交互态）",
    steps: "打开重命名弹窗 → 找文字是「取消」的按钮 → 看它的样式 → 按 Esc 关掉",
    expect: "「取消」带着描边按钮的投影（shadow-lift）",
    needs: "none",
    run: async (ctx) => {
      const dialog = await openRenameDialog(ctx);
      if (!dialog) ctx.skip("当前项目一个标题唯一的会话都没有");
      const cancel = dialog.getByRole("button", { name: "取消", exact: true });
      const cls = (await cancel.getAttribute("class")) || "";
      if (!cls.includes("shadow-lift")) throw new Error(`「取消」的样式里没有描边按钮的投影（${cls.slice(0, 120)}）`);
      await ctx.page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached", timeout: 8000 });
      return { 样式: cls.slice(0, 120) };
    },
  },
  {
    id: "UL-7",
    name: "输入区聚焦时叠一圈光晕",
    feature: "输入区（A4-3 光效令牌）",
    steps: "回到工作区 → 读输入区没聚焦时的投影 → 点一下输入框 → 再读",
    expect: "聚焦后投影变了，而且多出的那一层带强调色（浅色配色 36,99,235；深色配色 59,130,246）",
    needs: "none",
    run: async (ctx) => {
      await settleWorkspace(ctx);
      const panel = ctx.page.locator("[data-composer-panel]").first();
      const shadowOf = () => panel.evaluate((el) => getComputedStyle(el).boxShadow);
      const idle = await shadowOf();
      await panel.locator("textarea").click();
      await ctx.app.sleep(600);
      const focused = await shadowOf();
      if (idle === focused) throw new Error("输入区聚焦后投影没有变");
      if (!/rgba?\(36, 99, 235|rgba?\(59, 130, 246\)/.test(focused)) throw new Error(`聚焦后的投影里没有强调色光晕：「${focused.slice(0, 160)}」`);
      await ctx.shot("UL-7-输入区聚焦");
      const layers = (s) => s.split(")").length - 1;
      return { 投影层数: `${layers(idle)} → ${layers(focused)}` };
    },
  },
  {
    id: "UL-8",
    name: "命令面板的面自己带不透明的底",
    feature: "命令面板（A4-1 补修）",
    steps: "回到工作区按 Ctrl+K → 读命令面板的底 → 按 Esc 关掉",
    expect: "面板画了两层纯色的底（不靠全局底色）",
    needs: "none",
    run: async (ctx) => {
      await settleWorkspace(ctx);
      await ctx.page.keyboard.press("Control+k");
      const panel = ctx.page.locator('[class*="var(--surface-panel)"]').filter({ has: ctx.page.locator("input") }).first();
      await panel.waitFor({ state: "visible", timeout: 6000 });
      const bg = await ownSurface(panel);
      needsSurface("命令面板的面", bg);
      await ctx.shot("UL-8-命令面板");
      await ctx.page.keyboard.press("Escape");
      await panel.waitFor({ state: "detached", timeout: 6000 });
      return { 底: bg.slice(0, 60) };
    },
  },
  {
    id: "UL-9",
    name: "全局兜底页是三段式，重新加载能恢复",
    feature: "全局兜底页（A3-1 错误三段式）",
    steps: "回到工作区 → 让页面抛一个异常 → 等兜底页 → 读它的段落 → 点「重新加载界面」→ 等输入框回来",
    expect: "兜底页有「出了什么事 / 为什么 / 怎么办」三段和重新加载按钮；点完回到工作区",
    needs: "none",
    run: async (ctx) => {
      await settleWorkspace(ctx);
      await ctx.page.evaluate(() => setTimeout(() => { throw new Error("界面自动化：故意抛一个异常，看兜底页"); }, 0));
      const crashed = ctx.page.locator("[data-frontend-error]");
      await crashed.waitFor({ state: "visible", timeout: 8000 });
      const parts = await ctx.page.evaluate(() => [...document.querySelectorAll("[data-error-part]")].map((n) => n.getAttribute("data-error-part")));
      const missing = ["what", "why", "how"].filter((need) => !parts.includes(need));
      if (missing.length) throw new Error(`兜底页缺这几段：${missing.join("、")}（现有 ${parts.join("、")}）`);
      await ctx.shot("UL-9-全局兜底页");
      await ctx.page.locator("[data-frontend-error-reload]").click();
      await ctx.app.composer().first().waitFor({ state: "visible", timeout: 30000 });
      return { 段: parts.join("、") };
    },
  },
  {
    id: "UL-10",
    name: "插件中心「核心引擎」在英文界面下没有中文",
    feature: "插件中心 · 核心引擎卡片（B4-1）",
    steps: "切到英文 → 管理页「Plugins」→「Core engines」页签 → 逐张读卡片的名字和说明 → 切回中文",
    expect: "每张卡都有名字和说明，都不含汉字",
    needs: "none",
    restore: restoreChinese,
    run: async (ctx) => {
      await switchToEnglish(ctx);
      await manageMenu(ctx.page).getByRole("button", { name: /^Plugins/ }).click();
      await ctx.page.locator("[data-plugin-card]").first().waitFor({ state: "visible", timeout: 20000 });
      await ctx.page.getByRole("button", { name: /^Core engines/ }).click();
      await ctx.app.sleep(600);
      const cards = await ctx.page.evaluate(() =>
        [...document.querySelectorAll("[data-plugin-card]")].map((card) => ({
          id: card.getAttribute("data-plugin-card"),
          name: card.querySelector("span.truncate")?.textContent ?? "",
          description: card.querySelector(".line-clamp-2")?.textContent ?? "",
        })),
      );
      if (!cards.length) ctx.skip("核心引擎页签上一张卡都没有");
      const cjk = /[\u3400-\u9fff]/;
      const offenders = cards.flatMap((c) => [
        ...(c.name.trim() === "" || cjk.test(c.name) ? [`${c.id}：名字「${c.name}」`] : []),
        ...(c.description.trim() === "" || cjk.test(c.description) ? [`${c.id}：说明「${c.description.slice(0, 40)}」`] : []),
      ]);
      await ctx.shot("UL-10-核心引擎-英文");
      if (offenders.length) throw new Error(`核心引擎页签 ${cards.length} 张卡里 ${offenders.length} 处不合：${offenders.join("；")}`);
      return { 卡片数: cards.length };
    },
  },
];
