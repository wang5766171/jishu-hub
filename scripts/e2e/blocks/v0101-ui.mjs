/**
 * 积木：UI 规范与交互改造的界面层（不需要模型与网络）。
 * 覆盖氛围光（外观页的开关、会话页的氛围层、滚动时光斑停下来、拨回关）、弹窗与命令面板的面
 * 自己带不透明的底（背景图配色下全局底色是透明的）、输入区聚焦光晕、全局兜底页的三段式与重新加载。
 *
 * 氛围光是真实设置：用例动开关之前把运行前的值记进 ctx.state.ambientRestore，各块的 restore 钩子
 * 拨回并读回（成败、超时、被中断都会执行）。要在会话里量的几块，当前项目一个标题唯一的会话都没有时
 * 如实跳过。UL-9 会故意让页面抛一个异常，页面错误记录里因此多一条。
 *
 * B 高频面刷新的几块：UL-11 / UL-12 侧栏（行系统、折叠）、UL-13 输入区、UL-14 消息区与工具卡、UL-15 git 分支浮层、UL-16 标签栏、
 * UL-17 / UL-18 产物中心换归属不收起（看板、会话页）。
 * UL-29 启动落在哪个项目上（加载层底下不画没有项目的会话页）；UL-30 关当前标签时接盘的标签要打得开（固定名单里有项目已经不在清单里）；UL-31 关不了的时候不画关闭钮（别的标签一个个关到只剩当前一个、经「+」再开一个；收尾把关掉的标签开回来）；UL-32 移除项目以后经「打开目录」加回来（系统的「选择文件夹」窗口用窗口消息回答，只认开发实例的进程；管理页上选的不是内置智能体时如实跳过）。
 * UL-19 指挥台：任务条徽标完整、看板和新建表单按令牌（卡片 / 单选卡 / 行）。
 * UL-22 标题栏窗框融合：一排 40px、没有底线，左区和页面左栏同宽同底同一条右缘线、跟着侧栏一起收起，标签条落在内容的底色上，拖拽区纪律还在。
 * C 决策信息常驻：UL-24 上下文水位环默认装、窄宽下还在、指挥台会话页签同款；UL-25 用量看板的保温花费单列、和账对得上；
 * UL-26 回合花销挂件默认装、和账对得上、没有价格信息时不冒充 0。
 * UL-15 的分支徽标只在 git 仓库的项目里出现：当前项目没有时经「+」切到环境变量 JISHU_UI_GIT_PROJECT
 * 指定的项目，收尾切回原来的项目（restoreTabsAfterPlus）。
 */
import { escapeRegExp, expect } from "../lib-pw.mjs";
import { appearanceEntry } from "../steps/switch-theme.mjs";
import { formatMoney, turnCostSymbol } from "../../lib/money.mjs";
import os from "node:os";
import path from "node:path";
import { artifactCenter, closeArtifactCenter, closeNativeFolderPicker, closeProjectTab, createDisposableProject, currentProject, devInstanceRunning, openArtifactCenterFromHub, openFromSessionHub, listPlusProjects, listSessions, manageMenu, openManage, openProjectViaPlus, pickFolderInNativeDialog, pinnedTabs, projectCard, projectKnown, projectSearchBox, refreshProjects, removeProjectViaGui, restoreChinese, restoreTabsAfterPlus, settleWorkspace, switchToEnglish, waitSessionTitles, withSlowCommand } from "./common-v0100.mjs";
import { ccSessionsEntry, newTaskButton, openCommand, showBoard, showBoardOfNew, showChat, startPage, starterInput } from "./command-center.mjs";

/** 标题栏标签条现在放不放得下、有几个标签。 */
const tabStripState = (ctx) =>
  ctx.page.evaluate(() => {
    const strip = document.querySelector("[data-tab-strip]");
    return strip
      ? { overflowing: strip.scrollWidth > strip.clientWidth + 1, tabs: strip.querySelectorAll("[data-project-tab]").length }
      : { overflowing: false, tabs: 0 };
  });
/**
 * 开跑前标签条里已经堆着一排标签（跑了一整天的用例各留下几个）时，先把固定标签关到只剩几个为止：UL-16 量的是
 * 「加到放不下的那一下，标签条自己滚到看得见当前标签」，开跑前就已经放着不下的话这一步什么都量不到
 * （两次都红在「标签条放不下，却停在最左边」）。当前标签关不掉（它没有「关闭标签」钮），不动它。
 * 运行前的标签先记在 ctx.state.tabsBeforePlus 里（和 openProjectViaPlus 第一次调时记的是同一份）：这样收尾时
 * 关掉又开回来的那些算「原先就固定着的」，不会被当成这一趟新加的关掉。关掉的名字记在 ctx.state.tabRoomClosed。
 */
async function makeTabRoom(ctx) {
  if (!ctx.state.tabsBeforePlus) {
    ctx.state.tabsBeforePlus = { fromName: await ctx.app.currentProjectName(), pinned: await pinnedTabs(ctx), added: [] };
  }
  const closed = [];
  // 开着的标签可能有三四十个（每个场景包都留下几个）：一个一个关，关到放得下还能再加两三个为止。
  for (let i = 0; i < 60; i++) {
    const state = await tabStripState(ctx);
    // 留出至少能再加两三个的空位（一个标签最窄 7.5rem，条带宽的时候放得下 8 个）
    if (!state.overflowing && state.tabs <= 5) break;
    const current = await ctx.app.currentProjectName();
    const victim = (await pinnedTabs(ctx)).find((tab) => tab.name !== current);
    if (!victim) break;
    if (await closeProjectTab(ctx, victim.name)) closed.push(victim.name);
  }
  ctx.state.tabRoomClosed = closed;
  return closed;
}
/** makeTabRoom 的收尾：开跑前关掉的标签，这一趟没有再经「+」开回来的，开回来。 */
async function restoreTabRoom(ctx) {
  const closed = ctx.state.tabRoomClosed ?? [];
  ctx.state.tabRoomClosed = [];
  const reopened = [];
  for (const name of closed) {
    if ((await pinnedTabs(ctx)).some((tab) => tab.name === name)) continue;
    await openProjectViaPlus(ctx, name);
    reopened.push(name);
  }
  return closed.length ? `开跑前先关了 ${closed.length} 个标签腾地方，收尾开回来 ${reopened.length} 个` : "";
}
/** UL-16 的收尾：先开回腾地方时关掉的，再按 openProjectViaPlus 的规矩切回原来的项目、关掉这一趟新加的。 */
async function restoreAfterTabStrip(ctx) {
  const room = await restoreTabRoom(ctx);
  const tabs = await restoreTabsAfterPlus(ctx);
  return [room, tabs].filter(Boolean).join("；");
}
/**
 * UL-30 的收尾：被移除的那个一次性项目重新添加回清单（界面「打开目录」选完目录后调的就是同一条命令），再按
 * openProjectViaPlus 的规矩切回原来的项目、关掉这一趟新加的标签。
 * 没加回来时不吞掉：写进返回的那句话里（这个项目要到项目管理页里经「打开目录」手动添加）。
 */
async function restoreAfterHiddenTab(ctx) {
  const notes = [];
  const hidden = ctx.state.tabCloseHidden;
  ctx.state.tabCloseHidden = null;
  if (hidden && !(await projectKnown(ctx, hidden.dir).catch(() => true))) {
    try {
      await ctx.app.invoke("add_project", { agentId: hidden.agentId, path: hidden.dir });
      await refreshProjects(ctx);
      notes.push(
        (await projectKnown(ctx, hidden.dir))
          ? `「${hidden.name}」已重新添加回清单`
          : `「${hidden.name}」还没回到清单里，要到项目管理页里经「打开目录」手动添加`,
      );
    } catch (e) {
      notes.push(`「${hidden.name}」没加回清单，要到项目管理页里经「打开目录」手动添加：${String(e?.message ?? e).slice(0, 120)}`);
    }
  }
  await settleWorkspace(ctx).catch(() => {});
  const tabs = await restoreTabsAfterPlus(ctx).catch((e) => `标签没收回去：${String(e?.message ?? e).slice(0, 120)}`);
  if (tabs) notes.push(tabs);
  return notes.join("；");
}

const ambientSwitch = (app) => app.page.locator("[data-ambient-light-switch]");
const ambientChecked = async (app) => (await ambientSwitch(app).getAttribute("aria-checked")) === "true";
const ambientLayer = (app) => app.page.locator("[data-ambient-light]");

/** 进外观页，等氛围光那一组的开关画出来（读回来之前那个位置是一块占位）。返回开关现在开没开。 */
async function openAppearance(ctx) {
  await openManage(ctx);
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

/**
 * 打开一个「消息区在滚」的会话并校验落点。「输入区和消息列同宽」这条只有在滚的会话里才分得出修没修
 * （不在滚时没有滚动条，修没修都相等——收起修复重跑那次样本碰巧不在滚，宽度那一条就没红）。
 * 样本按属性挑：逐个打开标题唯一的会话，等消息画出来、隔一会儿连拍两次「在滚且高度不变」才算；
 * 都不在滚返回 null（调用方退回第一个会话并如实记「没量到」）。
 */
async function openScrollingSession(ctx, maxTry = 12) {
  const { page } = ctx;
  await settleWorkspace(ctx);
  const titles = await waitSessionTitles(ctx, 30);
  const unique = titles.filter((t, i, a) => a.indexOf(t) === a.lastIndexOf(t));
  /** 消息区的滚动容器在不在滚；连拍两次（隔 700ms）高度一样才算数——刚打开时消息还在往里画。 */
  const scrollingStably = async () => {
    const once = () =>
      page.evaluate(() => {
        const column = document.querySelector(".message-stream > div.mx-auto");
        let scroller = column ? column.parentElement : null;
        while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
        return scroller ? { on: scroller.scrollHeight > scroller.clientHeight, h: scroller.scrollHeight } : { on: false, h: 0 };
      });
    const a = await once();
    if (!a.on) return false;
    await new Promise((r) => setTimeout(r, 700));
    const b = await once();
    return b.on && b.h === a.h;
  };
  for (const title of unique.slice(0, maxTry)) {
    const head = await ctx.app.openSession({ title }).catch(() => null);
    if (!head) continue;
    await page.locator(".message-stream > div.mx-auto").first().waitFor({ state: "visible", timeout: 20000 }).catch(() => {});
    if (await scrollingStably()) return head;
  }
  return null;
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

/** 等一个条件成立（每 300 毫秒问一次）；超时抛错。 */
async function waitUntil(check, what, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`等「${what}」超时（${timeoutMs} 毫秒）`);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

/**
 * 管理页 → 智能体设置 → 行为与权限，等 Jishu 智能体那一页画出来（有「缓存保温」那张卡）。
 * 这一页选的不是 Jishu 智能体时经切换器切过去。返回管理页当前选中的智能体 id。
 */
async function openBehaviorPageOfJishu(ctx) {
  const { page } = ctx;
  await openManage(ctx);
  await manageMenu(page).locator('button[title="行为与权限"]').first().click();
  await page.locator("#jishu-cache-warming, [data-agent-switcher]").first().waitFor({ state: "visible", timeout: 15000 });
  if (!(await page.locator("[data-cache-warming]").count())) {
    const option = page
      .locator('[data-agent-switcher-option="jishu-self"], [data-agent-switcher-option="jishu"]')
      .first();
    if (!(await option.count()) && !(await page.locator("[data-agent-switcher]").count())) {
      ctx.skip("这一页没有智能体切换器，进不到 Jishu 智能体的行为页");
    }
    await page.locator("[data-agent-switcher]").first().click();
    await option.waitFor({ state: "visible", timeout: 5000 });
    await option.click();
  }
  await page.locator("[data-cache-warming]").waitFor({ state: "visible", timeout: 15000 });
  if (await page.locator("[data-config-read]").count()) {
    throw new Error("行为页还停在「在读 / 没读出来」的状态——存着的设置没读到就不该画出可改的控件");
  }
  return manageAgentIdOf(ctx);
}

/** 管理页当前选中的智能体 id（字符串）。 */
async function manageAgentIdOf(ctx) {
  const value = await ctx.page.locator("[data-agent-switcher]").first().getAttribute("data-agent-switcher");
  if (typeof value !== "string" || !value) throw new Error("管理页上读不到当前选中的智能体");
  return value;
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
    feature: "输入区（光效令牌）",
    steps: "回到工作区 → 读输入区没聚焦时的投影 → 点一下输入框 → 再读",
    expect: "聚焦后投影变了，而且多出的那一层带强调色（浅色 / 彩色配色 36,99,235；深色配色 59,130,246）",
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
      // 两种配色各认一种强调色。括号不能省：少了括号，深色那一支成了「246 后面紧跟右括号」，
      // 带透明度的 rgba(59, 130, 246, 0.12) 就对不上
      if (!/rgba?\((?:36, 99, 235|59, 130, 246)/.test(focused)) throw new Error(`聚焦后的投影里没有强调色光晕：「${focused.slice(0, 160)}」`);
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
    feature: "插件中心 · 核心引擎卡片",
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
  {
    id: "UL-11",
    name: "侧栏行系统：32px 行、色块缩进、重按钮、安静滚动条、底部渐隐",
    feature: "会话页 / 指挥台的左栏（紧凑工作台）",
    steps: "打开一个会话 → 量侧栏：会话行的高、左右缩进、圆角、有没有分隔线；分组标题有没有底色和边线；「新对话」的高、圆角、投影；小图标钮的尺寸；「新对话」「任务指挥台」「搜索」「目录名」四个图标的左沿在不在同一条线上、目录名离它上面那条边够不够远 → 鼠标进列表前后再进列表，读滚动条拇指的颜色 → 把窗口压矮让列表能滚，看底部渐隐在不在、滚到底还在不在 → 窗口恢复",
    expect: "会话行高 32px、左右各缩进 3px、圆角 10px、没有分隔线；分组标题是说明字（没有底色和边线）；「新对话」38px 高、12px 圆角、有投影；小图标钮 28px 正方；四个图标的左沿在同一条线上（差不超过 0.5px）、目录名离上边不少于 8px；滚动条拇指平时透明、指针进列表后有颜色、离开半秒后淡走；列表还能往下滚时底部有渐隐，滚到底没有",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      if (!(await openASession(ctx))) ctx.skip("当前项目一个标题唯一的会话都没有");
      await ctx.app.sleep(400); // 刚点过的那一行底色还在过渡，等它停
      const box = (el) => {
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return { x: r.x, y: r.y, w: r.width, h: r.height, radius: cs.borderRadius, bt: cs.borderTopWidth, bb: cs.borderBottomWidth, bl: parseFloat(cs.borderLeftWidth), br: parseFloat(cs.borderRightWidth), bg: cs.backgroundColor, shadow: cs.boxShadow };
        };
      const read = () =>
        page.evaluate((boxSource) => {
          const box = new Function("el", `return (${boxSource})(el)`);
          const sidebar = document.querySelector(".chat-sidebar");
          const rows = [...sidebar.querySelectorAll("[data-sidebar-list] button.flex-col.items-start")];
          const header = sidebar.querySelector("[data-sidebar-group]");
          const primary = sidebar.querySelector("[data-sidebar-actions] > button:first-child");
          const icons = [...sidebar.querySelectorAll("[data-sidebar-actions] > button:not(:first-child)")];
          const scroller = sidebar.querySelector("[data-sidebar-list]");
          // 四个图标的左沿（新对话 / 任务指挥台 / 搜索 / 目录名）要在同一条线上；目录名离它上面那条边要有间距
          const iconX = (el) => (el ? Math.round(el.getBoundingClientRect().x * 100) / 100 : null);
          const listHeader = sidebar.querySelector("[data-sidebar-list-header]");
          const headerBlock = sidebar.querySelector(":scope > [data-sidebar-fold]");
          return {
            sidebar: box(sidebar),
            scroller: box(scroller),
            scrollerPadding: getComputedStyle(scroller).paddingLeft,
            // 列表能滚时右边那条 6px 的滚动条占着位置：行的右边离侧栏就多出这一段
            scrollbar: scroller.offsetWidth - scroller.clientWidth,
            rows: rows.slice(0, 3).map(box),
            rowCount: rows.length,
            header: { ...box(header), cls: header.className },
            primary: box(primary),
            icons: icons.map(box),
            iconX: {
              primary: iconX(primary.querySelector("svg")),
              entry: iconX(sidebar.querySelector("[data-workspace-entry] svg")),
              search: iconX(sidebar.querySelector("[data-sidebar-search] svg")),
              listHeader: iconX(listHeader?.querySelector("svg")),
            },
            // 分组标题（「今天」「更早」）的文字左沿也在那条图标线上
            groupTitleX: iconX(header.querySelector("span")),
            // 目录名那一行自己带着上留白：量的是「看得到的东西」（图标）离上面那条边多远
            headerGap: listHeader && headerBlock && listHeader.querySelector("svg") ? Math.round((listHeader.querySelector("svg").getBoundingClientRect().top - headerBlock.getBoundingClientRect().bottom) * 100) / 100 : null,
            thumb: getComputedStyle(scroller, "::-webkit-scrollbar-thumb").backgroundColor,
          };
        }, box.toString());
      const near = (a, b, tol = 0.6) => Math.abs(a - b) <= tol;
      const bad = [];
      const g1 = await read();
      if (!g1.rowCount) ctx.skip("当前项目侧栏里一个会话行都没有");
      // 右边的缩进从内容区量：侧栏自己还有一条右边线
      const sidebarInnerRight = g1.sidebar.x + g1.sidebar.w - g1.sidebar.br;
      for (const [i, row] of g1.rows.entries()) {
        if (!near(row.h, 32, 1)) bad.push(`第 ${i + 1} 个会话行高 ${row.h.toFixed(1)}px（应为 32）`);
        if (!near(row.x - g1.sidebar.x - g1.sidebar.bl, 3, 0.6)) bad.push(`第 ${i + 1} 个会话行左边离侧栏 ${((row.x - g1.sidebar.x - g1.sidebar.bl)).toFixed(1)}px（应为 3）`);
        if (!near(sidebarInnerRight - (row.x + row.w), 3 + g1.scrollbar, 0.6)) bad.push(`第 ${i + 1} 个会话行右边离侧栏 ${(sidebarInnerRight - row.x - row.w).toFixed(1)}px（应为 3${g1.scrollbar ? ` + 滚动条 ${g1.scrollbar}` : ""}）`);
        if (!near(parseFloat(row.radius), 10, 0.6)) bad.push(`第 ${i + 1} 个会话行圆角 ${row.radius}（应为 10px）`);
        if (row.bb !== "0px") bad.push(`第 ${i + 1} 个会话行还有底边线 ${row.bb}`);
      }
      if (g1.header.bg !== "rgba(0, 0, 0, 0)" || g1.header.bt !== "0px" || g1.header.bb !== "0px") bad.push(`分组标题还有底色或边线（${g1.header.bg} / ${g1.header.bt} / ${g1.header.bb}）`);
      if (!near(g1.primary.h, 38, 1)) bad.push(`「新对话」高 ${g1.primary.h.toFixed(1)}px（应为 38）`);
      if (!near(parseFloat(g1.primary.radius), 12, 0.6)) bad.push(`「新对话」圆角 ${g1.primary.radius}（应为 12px）`);
      if (g1.primary.shadow === "none") bad.push("「新对话」没有投影");
      for (const icon of g1.icons) {
        if (!near(icon.w, 28, 1) || !near(icon.h, 28, 1)) bad.push(`小图标钮 ${icon.w.toFixed(1)}×${icon.h.toFixed(1)}px（应为 28×28）`);
      }
      // 四个图标在同一条左沿上；目录名离上面那条边留够间距
      const iconNames = { primary: "新对话", entry: "任务指挥台", search: "搜索", listHeader: "目录名" };
      const iconXs = Object.values(g1.iconX);
      if (iconXs.some((v) => v === null)) bad.push(`侧栏里没量到四个图标（${JSON.stringify(g1.iconX)}）——结构变了，这条用例要跟着改`);
      else if (Math.max(...iconXs) - Math.min(...iconXs) > 0.5) {
        bad.push(`四个图标没对齐：${Object.entries(g1.iconX).map(([k, v]) => `${iconNames[k]} ${v}px`).join("、")}`);
      }
      if (g1.headerGap === null) bad.push("没量到目录名离它上面那条边的距离——结构变了，这条用例要跟着改");
      else if (g1.headerGap < 8) bad.push(`目录名离上边太近：${g1.headerGap}px（应不少于 8）`);
      if (g1.groupTitleX === null) bad.push("没量到分组标题的左沿——结构变了，这条用例要跟着改");
      else if (Math.abs(g1.groupTitleX - g1.iconX.primary) > 0.5) bad.push(`分组标题（「${g1.header.cls ? "今天 / 更早" : ""}」）的左沿在 ${g1.groupTitleX}px，没和上面的图标（${g1.iconX.primary}px）对齐`);
      await ctx.shot("UL-11-侧栏行系统");

      // 安静滚动条：先把指针挪到消息区（刚才点会话行，指针还停在列表上）→ 拇指淡走 → 进列表有颜色 → 离开半秒后淡走
      const list = page.locator(".chat-sidebar [data-sidebar-list]");
      const thumbNow = () => page.evaluate(() => getComputedStyle(document.querySelector(".chat-sidebar [data-sidebar-list]"), "::-webkit-scrollbar-thumb").backgroundColor);
      await page.mouse.move(g1.sidebar.x + g1.sidebar.w + 300, 300);
      await ctx.app.sleep(1100);
      const idleThumb = await thumbNow();
      if (idleThumb !== "rgba(0, 0, 0, 0)") bad.push(`指针不在列表上时滚动条拇指是「${idleThumb}」（应透明）`);
      await list.hover({ position: { x: 60, y: 40 } });
      await ctx.app.sleep(500);
      const hoverThumb = await thumbNow();
      if (hoverThumb === "rgba(0, 0, 0, 0)") bad.push("指针进了列表，滚动条拇指还是透明的");
      await page.mouse.move(g1.sidebar.x + g1.sidebar.w + 300, 300);
      await ctx.app.sleep(1100);
      const leftThumb = await thumbNow();
      if (leftThumb !== "rgba(0, 0, 0, 0)") bad.push(`指针离开一秒多，滚动条拇指还是「${leftThumb}」（应淡走）`);

      // 底部渐隐：把窗口压矮让列表能滚。压多矮看当前项目有多少会话——会话少的项目要压得很矮才滚得动，
      // 压到 240px 高还滚不动就如实说这一段没量到（视口由驱动的调试口会话模拟，改也走驱动的同一个会话，截图才对得上）
      const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
      const scrollable = () => list.evaluate((el) => el.scrollHeight > el.clientHeight + 1);
      let short = null;
      for (const height of [420, 340, 280, 240]) {
        await ctx.app.setViewport({ width: viewport.width, height });
        await ctx.app.sleep(600);
        if (await scrollable()) {
          short = height;
          break;
        }
      }
      let fadeFacts = null;
      if (short === null) {
        ctx.warn("当前项目会话太少，窗口压到 240px 高列表也滚不动：底部渐隐这一段没量到");
      } else {
        const fadeWhenScrollable = await page.locator("[data-sidebar-list-fade]").count();
        if (fadeWhenScrollable !== 1) bad.push(`列表能滚时底部渐隐 ${fadeWhenScrollable} 个（应为 1）`);
        await ctx.shot("UL-11-底部渐隐");
        await list.evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
        await ctx.app.sleep(500);
        const fadeAtBottom = await page.locator("[data-sidebar-list-fade]").count();
        if (fadeAtBottom !== 0) bad.push(`滚到底后底部渐隐还有 ${fadeAtBottom} 个（应为 0）`);
        fadeFacts = { 窗口高压到: short, 能滚时: fadeWhenScrollable, 滚到底: fadeAtBottom };
      }
      await ctx.app.setViewport(viewport);
      await ctx.app.sleep(400);
      if (bad.length) throw new Error(bad.join("；"));
      return { 会话行数: g1.rowCount, 行: g1.rows[0], 新对话: g1.primary, 拇指: { 平时: idleThumb, 悬停: hoverThumb, 离开后: leftThumb }, 底部渐隐: fadeFacts };
    },
  },
  {
    id: "UL-12",
    name: "侧栏折叠：先淡出再滑动，收起后左上角是「展开侧栏」、下面是四个钮的图标栏",
    feature: "会话页 / 指挥台的左栏折叠（紧凑工作台）",
    steps: "打开一个会话 → 在页面里挂一个逐帧采样器 → 点「收起侧栏」→ 看采样：内容先变淡、宽度后变、图标栏最后才出现 → 量收起后的侧栏、左上角那一格的「展开侧栏」和图标栏的四个钮 → 点图标栏上的「搜索」：侧栏展开、搜索框拿到焦点 → 再收起、点左上角的「展开侧栏」→ 到指挥台把收起 / 展开再做一遍",
    expect: "淡出开始到宽度开始变不少于 60 毫秒；图标栏在宽度滑到头之后才出现；收起后侧栏宽 56px，左上角那一格是「展开侧栏」（向右展开的图标，和下面图标栏的钮同一条中轴线、同底色），图标栏四个钮（设置 / 新对话 / 任务指挥台 / 搜索）都有名字、都是 32px 正方；点「搜索」展开后焦点在搜索框；指挥台那边的图标栏是「设置 / 新建任务 / 会话工作区 / 搜索」（指挥台设置的入口在标题栏任务条上）",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      if (!(await openASession(ctx))) ctx.skip("当前项目一个标题唯一的会话都没有");
      const bad = [];
      const sidebar = page.locator(".chat-sidebar");
      const startSampler = () =>
        page.evaluate(() => {
          const el = document.querySelector(".chat-sidebar");
          const content = el.querySelector(":scope > [data-sidebar-fold]");
          const rail = el.querySelector(":scope > [data-sidebar-rail]");
          const samples = [];
          const t0 = performance.now();
          const tick = () => {
            samples.push({
              t: Math.round(performance.now() - t0),
              stage: el.getAttribute("data-sidebar-stage"),
              w: Math.round(el.getBoundingClientRect().width * 10) / 10,
              c: Math.round(parseFloat(getComputedStyle(content).opacity) * 100),
              r: Math.round(parseFloat(getComputedStyle(rail).opacity) * 100),
            });
            window.__foldRaf = requestAnimationFrame(tick);
          };
          window.__fold = samples;
          window.__foldRaf = requestAnimationFrame(tick);
        });
      const stopSampler = () =>
        page.evaluate(() => {
          cancelAnimationFrame(window.__foldRaf);
          return window.__fold;
        });
      /** 收起或展开一次，返回逐帧采样。 */
      const foldOnce = async (clickSelector, wantStage) => {
        await startSampler();
        await page.locator(clickSelector).first().click();
        await page.waitForFunction((want) => document.querySelector(".chat-sidebar")?.getAttribute("data-sidebar-stage") === want, wantStage, { timeout: 5000 });
        await ctx.app.sleep(350); // 最后一段淡入走完
        return stopSampler();
      };
      /**
       * 读一遍逐帧采样。收起：内容先淡出，宽度才开始变，图标栏在宽度滑到头之后才出现；
       * 展开：图标栏先淡出，宽度才开始变，内容在宽度滑到头之后才出现。
       */
      const judge = (samples, label, direction) => {
        const widths = samples.map((s) => s.w);
        const startW = widths[0];
        const endW = direction === "collapse" ? Math.min(...widths) : Math.max(...widths);
        const firstOf = (test) => samples.find(test)?.t;
        const fadeStart = firstOf((s) => (direction === "collapse" ? s.c : s.r) < 100);
        const slideStart = firstOf((s) => Math.abs(s.w - startW) > 0.5);
        const slideEnd = firstOf((s) => Math.abs(s.w - endW) <= 0.5);
        const otherShown = firstOf((s) => (direction === "collapse" ? s.r : s.c) > 0 && s.t > (fadeStart ?? 0) + 20);
        if (fadeStart === undefined) bad.push(`${label}：没看到先淡出的那一段`);
        if (slideStart === undefined) bad.push(`${label}：宽度没有滑动`);
        if (fadeStart !== undefined && slideStart !== undefined && slideStart - fadeStart < 60)
          bad.push(`${label}：宽度在淡出开始后 ${slideStart - fadeStart} 毫秒就动了（应先淡出约 100 毫秒）`);
        if (slideEnd !== undefined && otherShown !== undefined && otherShown < slideEnd)
          bad.push(`${label}：另一边在宽度滑到头之前就出现了（${otherShown} 毫秒，滑到头是 ${slideEnd} 毫秒）`);
        return { 起始宽: startW, 停在宽: endW, 淡出开始: fadeStart, 开始滑: slideStart, 滑到头: slideEnd, 另一边出现: otherShown, 帧数: samples.length };
      };

      // 收起
      const collapse = await foldOnce('button[title="收起侧栏"]', "collapsed");
      const collapseFacts = judge(collapse, "收起", "collapse");
      const rail = page.locator(".chat-sidebar [data-sidebar-rail]");
      const railBox = await rail.evaluate((el) => ({
        w: el.parentElement.getBoundingClientRect().width,
        bg: getComputedStyle(el).backgroundColor,
        buttons: [...el.querySelectorAll("button")].map((b) => {
          const r = b.getBoundingClientRect();
          return { title: b.getAttribute("title"), w: r.width, h: r.height, x: r.x, cx: r.x + r.width / 2 };
        }),
      }));
      if (Math.abs(railBox.w - 56.25) > 1) bad.push(`收起后侧栏宽 ${railBox.w.toFixed(1)}px（应约 56）`);
      const wantTitles = ["设置", "新对话", "任务指挥台", "搜索会话"];
      const gotTitles = railBox.buttons.map((b) => b.title);
      if (gotTitles.join("|") !== wantTitles.join("|")) bad.push(`图标栏的钮是「${gotTitles.join("、")}」（应为「${wantTitles.join("、")}」）`);
      for (const b of railBox.buttons) {
        if (Math.abs(b.w - 32) > 1 || Math.abs(b.h - 32) > 1) bad.push(`「${b.title}」是 ${b.w.toFixed(1)}×${b.h.toFixed(1)}px（应 32×32）`);
      }
      // 左上角那一格的「展开侧栏」：和图标栏的钮同一条中轴线、同一个尺寸、同一块底色（收起和展开要对应）
      const expandBox = await page.locator("[data-titlebar-left-expand]").evaluate((b) => {
        const r = b.getBoundingClientRect();
        const cell = b.closest("[data-titlebar-left]");
        return { title: b.getAttribute("title"), w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2, cellBg: getComputedStyle(cell).backgroundColor, cellW: cell.getBoundingClientRect().width, icon: b.querySelector("svg")?.getAttribute("class") ?? "" };
      });
      if (expandBox.title !== "展开侧栏") bad.push(`左上角那一格是「${expandBox.title}」（应是 展开侧栏）`);
      if (!expandBox.icon.includes("panel-left-open")) bad.push(`「展开侧栏」的图标不是「向右展开」（${expandBox.icon.slice(0, 60)}）`);
      if (Math.abs(expandBox.w - 32) > 1 || Math.abs(expandBox.h - 32) > 1) bad.push(`「展开侧栏」是 ${expandBox.w.toFixed(1)}×${expandBox.h.toFixed(1)}px（应 32×32，和图标栏的钮一样）`);
      for (const b of railBox.buttons) {
        if (Math.abs(b.cx - expandBox.cx) > 0.6) bad.push(`「${b.title}」的中轴线在 ${b.cx.toFixed(1)}px，「展开侧栏」在 ${expandBox.cx.toFixed(1)}px（应在同一条线上）`);
      }
      if (Math.abs(expandBox.cy - 20) > 1) bad.push(`「展开侧栏」没有落在标题栏那一排的正中（中心 y=${expandBox.cy.toFixed(1)}，应约 20）`);
      if (expandBox.cellBg !== railBox.bg) bad.push(`左上角那一格的底色 ${expandBox.cellBg} 和图标栏 ${railBox.bg} 不一样`);
      await ctx.shot("UL-12-图标栏");

      // 图标栏上的「搜索」：展开，焦点落在搜索框
      await rail.locator('button[title="搜索会话"]').click();
      await page.waitForFunction(() => document.querySelector(".chat-sidebar")?.getAttribute("data-sidebar-stage") === "expanded", null, { timeout: 5000 });
      await ctx.app.sleep(350);
      const focused = await page.evaluate(() => ({
        placeholder: document.activeElement?.getAttribute("placeholder") ?? document.activeElement?.tagName,
        w: document.querySelector(".chat-sidebar").getBoundingClientRect().width,
      }));
      if (!String(focused.placeholder).includes("搜索")) bad.push(`点「搜索」展开后焦点在「${focused.placeholder}」（应在搜索框）`);
      if (Math.abs(focused.w - 225) > 1) bad.push(`展开后侧栏宽 ${focused.w.toFixed(1)}px（应约 225）`);
      // 展开回来以后左上角那一格不再有「展开侧栏」（换成标志 + 软件名那一排）
      if ((await page.locator("[data-titlebar-left-expand]").count()) !== 0) bad.push("展开态左上角那一格还留着「展开侧栏」");

      // 再收起、点左上角的「展开侧栏」
      await foldOnce('button[title="收起侧栏"]', "collapsed");
      const expand = await foldOnce("[data-titlebar-left-expand]", "expanded");
      const expandFacts = judge(expand, "展开", "expand");

      // 指挥台那边的图标栏
      await page.locator('[data-workspace-entry="command-center"]').first().click();
      await page.locator('[data-page="command-center"]').first().waitFor({ state: "visible", timeout: 20000 });
      await ctx.app.sleep(1500);
      await foldOnce('button[title="收起侧栏"]', "collapsed");
      const taskRail = await page.locator(".chat-sidebar [data-sidebar-rail]").evaluate((el) => ({
        w: el.parentElement.getBoundingClientRect().width,
        titles: [...el.querySelectorAll("button")].map((b) => b.getAttribute("title")),
      }));
      const wantTaskTitles = ["设置", "新建任务", "会话工作区", "搜索会话"];
      if (taskRail.titles.join("|") !== wantTaskTitles.join("|")) bad.push(`指挥台的图标栏是「${taskRail.titles.join("、")}」（应为「${wantTaskTitles.join("、")}」）`);
      if (Math.abs(taskRail.w - 56.25) > 1) bad.push(`指挥台收起后侧栏宽 ${taskRail.w.toFixed(1)}px（应约 56）`);
      if ((await page.locator('[data-titlebar-left-expand][title="展开侧栏"]').count()) !== 1) bad.push("指挥台收起后左上角那一格没有「展开侧栏」");
      await ctx.shot("UL-12-图标栏-指挥台");
      await page.locator("[data-titlebar-left-expand]").click();
      await page.waitForFunction(() => document.querySelector(".chat-sidebar")?.getAttribute("data-sidebar-stage") === "expanded", null, { timeout: 5000 });
      // 回会话工作区
      await page.locator('[data-page="command-center"] [data-workspace-entry="sessions"]').first().click().catch(() => {});

      if (bad.length) throw new Error(bad.join("；"));
      return { 收起: collapseFacts, 展开: expandFacts, 图标栏: railBox, 展开钮: expandBox, 指挥台图标栏: taskRail, 点搜索后: focused };
    },
  },
  {
    id: "UL-13",
    name: "输入区：和消息列同宽，窄的时候工具条不折行",
    feature: "输入区（紧凑工作台）",
    steps: "打开一个消息区在滚的会话（当前项目没有这样的会话时打开第一个会话，并如实记「在滚的状态没量到」）→ 量输入区和消息列的宽、滚动条占的宽、输入区外壳右边让的宽、输入区的圆角、工具条上钮的高度和圆角 → 把视口压到 800 宽量一遍 → 经能力中心打开产物中心（右侧栏展开）再量：工具条几行、底下那一行几行、输入区多高 → 关右侧栏、视口恢复",
    expect: "输入区和消息列的内容区一样宽（在滚的会话里也一样）；消息区的滚动容器常留着滚动条的位置，输入区外壳右边让出的宽 = 滚动条占的宽；输入区圆角 18px；工具条上的钮都是 28px 高、圆角 10px；800 宽时工具条一行；800 宽 + 右侧栏展开时工具条不超过两行、底下那一行一行、输入区高度按工具条几行走（一行时不超过 158px，两行时不超过 190px）",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      // 样本按属性挑：同宽那一条只有在滚的会话里才分得出修没修。找不到在滚的就退回第一个会话，并在结果里记明。
      const scrollHead = await openScrollingSession(ctx);
      if (!scrollHead) {
        if (!(await openASession(ctx))) ctx.skip("当前项目一个标题唯一的会话都没有");
        ctx.warn("当前项目没有消息区在滚的会话（看了前 12 个标题唯一的会话）：在滚的状态下输入区和消息列同宽这一条没量到");
      }
      const bad = [];
      /** 量输入区。行数按「中心点」数：同一行的成员中心点相差不到 1 像素，相邻两行至少隔 28 像素。 */
      const measure = () =>
        page.evaluate(() => {
          const panel = document.querySelector("[data-composer-panel]");
          const r = panel.getBoundingClientRect();
          const column = document.querySelector(".message-stream > div.mx-auto");
          // 消息列内容区 = 那一列的宽减去它自己的左右内边距
          const cs = column ? getComputedStyle(column) : null;
          const columnInner = column ? column.getBoundingClientRect().width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) : 0;
          const toolbar = panel.querySelector(":scope > div:nth-of-type(2) > div");
          const chips = [...toolbar.querySelectorAll("button")].filter((b) => b.getBoundingClientRect().width > 0);
          const footer = panel.querySelector("[data-composer-footer]");
          const footerItems = footer ? [...footer.querySelectorAll("button, [data-composer-footer-item]")].filter((el) => el.getBoundingClientRect().width > 0) : [];
          const rowsOf = (els) => {
            const centers = els.map((el) => { const b = el.getBoundingClientRect(); return b.top + b.height / 2; }).sort((a, b) => a - b);
            return centers.filter((y, i) => i === 0 || y - centers[i - 1] > 10).length;
          };
          const isRing = (b) => /上下文/.test(b.getAttribute("aria-label") || "");
          // 消息区的滚动容器（往上第一个 overflow 是 auto / scroll 的祖先；消息列在它里面）：它的滚动条占多宽、
          // 输入区外壳（往上第二层，relative shrink-0 那个）右边让了多少（两边要一样，输入区和消息列才同宽）
          let scroller = column ? column.parentElement : null;
          while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
          const scs = scroller ? getComputedStyle(scroller) : null;
          const composerShell = panel.parentElement?.parentElement ?? null;
          return {
            面板宽: Math.round(r.width * 10) / 10,
            面板高: Math.round(r.height * 10) / 10,
            消息列内容宽: Math.round(columnInner * 10) / 10,
            圆角: getComputedStyle(panel).borderRadius,
            滚动条占宽: scroller ? scroller.offsetWidth - scroller.clientWidth : null,
            滚动容器常留滚动条位: scs ? scs.scrollbarGutter : null,
            输入区外壳右边让了: composerShell ? Math.round(parseFloat(getComputedStyle(composerShell).marginRight) * 10) / 10 : null,
            消息区在滚: scroller ? scroller.scrollHeight > scroller.clientHeight : null,
            工具条行数: rowsOf(chips),
            钮: chips.filter((b) => !isRing(b)).map((b) => ({ 名: (b.getAttribute("aria-label") || b.getAttribute("title") || "").slice(0, 14), 高: Math.round(b.getBoundingClientRect().height * 10) / 10, 宽: Math.round(b.getBoundingClientRect().width * 10) / 10, 圆角: getComputedStyle(b).borderRadius, 文字宽: Math.round(b.querySelector("span:not(.sr-only)")?.getBoundingClientRect().width ?? 0) })),
            脚注行数: footer ? rowsOf(footerItems) : 0,
            右侧栏: Math.round(document.querySelector("[data-right-sidebar]")?.getBoundingClientRect().width ?? 0),
          };
        });
      /** 高度和圆角什么时候都查；宽度只在「只剩图标」时查（文字藏起来了就该是正方）。 */
      const check = (m, label, { maxToolbarRows, maxFooterRows, maxHeight = 0 }) => {
        for (const chip of m.钮) {
          if (Math.abs(chip.高 - 28) > 0.6) bad.push(`${label}：「${chip.名}」高 ${chip.高}px（应 28）`);
          if (Math.abs(parseFloat(chip.圆角) - 10) > 0.6) bad.push(`${label}：「${chip.名}」圆角 ${chip.圆角}（应 10px）`);
          if (chip.文字宽 === 0 && Math.abs(chip.宽 - 28) > 0.6) bad.push(`${label}：「${chip.名}」只剩图标时宽 ${chip.宽}px（应 28）`);
        }
        if (m.工具条行数 > maxToolbarRows) bad.push(`${label}：工具条 ${m.工具条行数} 行（应不超过 ${maxToolbarRows}）`);
        if (m.脚注行数 > maxFooterRows) bad.push(`${label}：底下那一行 ${m.脚注行数} 行（应不超过 ${maxFooterRows}）`);
        if (maxHeight && m.面板高 > maxHeight) bad.push(`${label}：输入区高 ${m.面板高}px（超过 ${maxHeight}）`);
      };

      const wide = await measure();
      // 以前只在「消息区没在滚」的会话里相等——一滚动，经典滚动条占掉的宽度让消息列的「70%」变小（差 4.2px）。
      // 现在滚动容器常留着滚动条的位置、输入区外壳右边让出同样的宽度，在不在滚都该相等。
      if (Math.abs(wide.面板宽 - wide.消息列内容宽) > 1) bad.push(`输入区宽 ${wide.面板宽}px，消息列内容区宽 ${wide.消息列内容宽}px（应一样；滚动条占 ${wide.滚动条占宽}px、输入区外壳右边让了 ${wide.输入区外壳右边让了}px、消息区${wide.消息区在滚 ? "在" : "没在"}滚）`);
      if (wide.滚动容器常留滚动条位 !== "stable") bad.push(`消息区滚动容器没有常留滚动条的位置（scrollbar-gutter: ${wide.滚动容器常留滚动条位}）`);
      if (wide.滚动条占宽 !== null && Math.abs(wide.滚动条占宽 - wide.输入区外壳右边让了) > 0.6) bad.push(`输入区外壳右边让了 ${wide.输入区外壳右边让了}px，滚动条占 ${wide.滚动条占宽}px（应一样）`);
      if (wide.圆角 !== "18px") bad.push(`输入区圆角 ${wide.圆角}（应 18px）`);
      check(wide, "1440 宽", { maxToolbarRows: 1, maxFooterRows: 1 });
      await ctx.shot("UL-13-输入区-1440");

      const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
      await ctx.app.setViewport({ width: 800, height: viewport.height });
      await ctx.app.sleep(700);
      const narrow = await measure();
      check(narrow, "800 宽", { maxToolbarRows: 1, maxFooterRows: 1 });

      // 右侧栏展开：能力中心 → 产物中心
      for (let i = 0; i < 3 && !(await page.locator("[data-session-hub-list]").count()); i++) {
        await page.locator("[data-session-hub-button]").click();
        await ctx.app.sleep(700);
      }
      await page.locator('[data-session-hub-entry="session.artifacts"]').click();
      await ctx.app.sleep(1500);
      const squeezed = await measure();
      // 高度预算按工具条几行走：两行工具条本身就比一行高约 34px（实测：文本框一块 76 + 两行工具条 67.3 + 底下那一行 39.9 = 183.2；
      // 一行工具条时是 151.4）。预算不能按「一行」写死——同一条里允许「不超过两行」：
      // git 项目在这么窄的时候多一枚分支徽标，输入区又有水位环、回合花销这些常驻占用，工具条折成两行就超了。
      check(squeezed, "800 宽 + 右侧栏", {
        maxToolbarRows: 2,
        maxFooterRows: 1,
        maxHeight: squeezed.工具条行数 <= 1 ? 158 : 190,
      });
      if (squeezed.右侧栏 === 0) bad.push("右侧栏没有打开，这一段等于没测");
      await ctx.shot("UL-13-输入区-800加右侧栏");

      // 收：视口恢复，整页重载把右侧栏收掉（点能力中心里的那一项关不掉它，只能收起成胶囊；胶囊会压着
      // 右上角的能力中心按钮，留给后面的用例会点不着）。右侧栏开着的样子不落盘，重载后就是干净的会话页。
      await ctx.app.setViewport(viewport);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.locator(".chat-sidebar").waitFor({ state: "visible", timeout: 60000 });
      await ctx.app.sleep(800);
      if (bad.length) throw new Error(bad.join("；"));
      return { 样本: scrollHead ? "消息区在滚的会话" : "没找到在滚的会话，量的是不在滚的", "1440": wide, "800": { 面板宽: narrow.面板宽, 工具条高: narrow.工具条高 }, "800加右侧栏": squeezed };
    },
  },
  {
    id: "UL-14",
    name: "消息区与工具卡：气泡淡底、工具卡不铺投影带状态点、间距分级",
    feature: "消息区 / 工具卡（紧凑工作台）",
    steps: "打开一个带用户气泡的会话 → 量气泡：圆角、内边距、底色是不是淡底、字色；量消息行之间的间距 → 找「已工作」那一行：圆角、有没有投影、表头多高、有没有状态点、表头铺没铺底色 → 展开它，量里面的工具卡 → 回放的消息行没有入场动画",
    expect: "气泡 18px 圆角、上下 10px / 左右 16px、底色跟配色走（等于配色给的用户气泡底色：浅色 / 彩色是带透明度的淡底、不是实色；深色是实色）、字是正文字色；消息行之间 12px；工具卡 14px 圆角、没有投影、表头不低于 32px、不铺底色、最前面有状态点；回放的消息行没有入场动画",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      if (!(await openASession(ctx))) ctx.skip("当前项目一个标题唯一的会话都没有");
      // 刚重载过页面时消息行要过一会儿才画出来：先等气泡，别把「还没画」当成「没有」
      await page.locator('[data-user-message] [class*="message-user-bg"]').first().waitFor({ state: "attached", timeout: 15000 }).catch(() => {});
      await ctx.app.sleep(400);
      const bad = [];
      const px = (value) => parseFloat(value);
      const facts = await page.evaluate(() => {
        const bubble = document.querySelector('[data-user-message] [class*="message-user-bg"]');
        // 配色给的气泡底色：往气泡所在的位置挂一个临时探针读同一个令牌再摘掉——主题插件可以逐名覆盖
        // 这个令牌（官方示范主题「午夜蓝」就把它换成实色蓝），所以不能拿某一个配色的数写死
        let themeBg = null;
        if (bubble) {
          const probe = document.createElement("span");
          probe.style.cssText = "position:absolute;pointer-events:none;background:var(--message-user-bg)";
          bubble.parentElement.appendChild(probe);
          themeBg = getComputedStyle(probe).backgroundColor;
          probe.remove();
        }
        // 消息行 = 列表容器（.message-stream 下面那一层）的直接子元素；第一遍选择器少写了一层，量到 0 行还不报错
        const rows = [...document.querySelectorAll('[data-turn-scope="main"] .message-stream > div > [data-message-index]')];
        const work = document.querySelector("[data-turn-work]");
        const workHeader = work?.querySelector("[data-turn-work-toggle]");
        const card = (el) => {
          const cs = getComputedStyle(el);
          return { radius: cs.borderRadius, shadow: cs.boxShadow, border: cs.borderTopWidth + " " + cs.borderTopStyle };
        };
        const header = (el) => {
          if (!el) return null;
          const cs = getComputedStyle(el);
          return { h: el.getBoundingClientRect().height, bg: cs.backgroundColor, fontSize: cs.fontSize, dot: el.querySelector("[data-tool-status-dot]")?.getAttribute("data-tool-status-dot") ?? null };
        };
        return {
          bubble: bubble
            ? { ...card(bubble), padding: getComputedStyle(bubble).padding, bg: getComputedStyle(bubble).backgroundColor, themeBg, fg: getComputedStyle(bubble).color, wrapMax: getComputedStyle(bubble.parentElement).maxWidth, wrapRatio: +(bubble.parentElement.getBoundingClientRect().width / bubble.parentElement.parentElement.getBoundingClientRect().width).toFixed(3) }
            : null,
          rowGaps: rows.slice(1).map((row, i) => +(row.getBoundingClientRect().top - rows[i].getBoundingClientRect().bottom).toFixed(1)),
          // 正文字色按解析后的颜色比（令牌原文是 hsl，气泡上读到的是 rgb）
          foreground: getComputedStyle(document.body).color,
          theme: document.documentElement.getAttribute("data-theme"),
          work: work ? { ...card(work), header: header(workHeader) } : null,
          animated: rows.filter((el) => getComputedStyle(el).animationName !== "none").length,
        };
      });
      if (!facts.bubble) ctx.skip("这个会话里没有用户气泡");
      if (facts.bubble.radius !== "18px") bad.push(`气泡圆角 ${facts.bubble.radius}（应 18px）`);
      const pad = facts.bubble.padding.split(" ").map(px);
      if (Math.abs(pad[0] - 9.4) > 0.6 || Math.abs(pad[1] - 15) > 0.6) bad.push(`气泡内边距 ${facts.bubble.padding}（应约 9.4px 15px）`);
      if (facts.bubble.shadow !== "none") bad.push(`气泡带投影 ${facts.bubble.shadow}`);
      // 气泡底色跟配色走（index.css 的 --message-user-bg；主题插件可以逐名覆盖它）：量到的必须等于配色
      // 给的值。浅色 / 彩色是带透明度的强调色淡底；深色是实色（深底上叠半透明强调色会发灰）
      const bubbleAlpha = /rgba?\(([^)]+)\)/.exec(facts.bubble.bg)?.[1]?.split(/[ ,/]+/).map(Number)[3] ?? 1;
      if (facts.bubble.bg !== facts.bubble.themeBg) bad.push(`气泡底色 ${facts.bubble.bg}，配色给的是 ${facts.bubble.themeBg}`);
      if (facts.theme === "dark") {
        if (bubbleAlpha < 1) bad.push(`气泡底色 ${facts.bubble.bg}（深色配色应是实色）`);
      } else if (!(bubbleAlpha < 0.2)) {
        bad.push(`气泡底色 ${facts.bubble.bg}（${facts.theme || "当前"}配色下应是带透明度的淡底）`);
      }
      if (facts.bubble.fg !== facts.foreground) bad.push(`气泡字色 ${facts.bubble.fg}，正文字色 ${facts.foreground}（应一样）`);
      if (facts.bubble.wrapMax !== "70%") bad.push(`气泡限宽 ${facts.bubble.wrapMax}（应 70%）`);
      if (facts.rowGaps.length < 1) bad.push("这个会话只有一行消息，间距和入场动画这两条没量到——换一个多轮的会话");
      for (const gap of facts.rowGaps) if (Math.abs(gap - 12) > 0.6) bad.push(`消息行之间 ${gap}px（应 12）`);
      if (facts.animated) bad.push(`回放的消息行有 ${facts.animated} 行带着入场动画`);
      if (!facts.work) {
        ctx.warn("这个会话里没有「已工作」那一行，工具卡这一段没量到");
      } else {
        if (facts.work.radius !== "14px") bad.push(`「已工作」圆角 ${facts.work.radius}（应 14px）`);
        if (facts.work.shadow !== "none") bad.push(`「已工作」带投影 ${facts.work.shadow}`);
        if (facts.work.header.h < 31.5) bad.push(`「已工作」表头高 ${facts.work.header.h.toFixed(1)}px（应不低于 32）`);
        if (facts.work.header.bg !== "rgba(0, 0, 0, 0)") bad.push(`「已工作」表头铺了底色 ${facts.work.header.bg}`);
        if (!facts.work.header.dot) bad.push("「已工作」表头没有状态点");
      }
      await ctx.shot("UL-14-消息区");
      // 展开看里面的工具卡
      if (facts.work) {
        await page.locator("[data-turn-work-toggle]").first().click();
        await ctx.app.sleep(500);
        // 量之前把鼠标挪开：点完「已工作」，展开的第一张工具卡的表头正好落在鼠标底下，量到的是悬停底色（踩过：
        // 换了一个会话当样本就红在「表头铺了底色 rgba(38, 49, 72, 0.06)」，挪开鼠标就是透明的）
        await page.mouse.move(1, 1);
        await ctx.app.sleep(300);
        const inner = await page.evaluate(() => {
          const dot = document.querySelector("[data-turn-work] [data-tool-status-dot]");
          if (!dot) return null;
          const head = dot.closest("button");
          const cardEl = head.parentElement;
          const cs = getComputedStyle(cardEl);
          const list = head.parentElement.parentElement;
          const cards = [...list.children].filter((el) => el.querySelector("[data-tool-status-dot]"));
          const gaps = cards.slice(1).map((el, i) => +(el.getBoundingClientRect().top - cards[i].getBoundingClientRect().bottom).toFixed(1));
          return { radius: cs.borderRadius, shadow: cs.boxShadow, headerH: head.getBoundingClientRect().height, headerBg: getComputedStyle(head).backgroundColor, dots: [...list.querySelectorAll("[data-tool-status-dot]")].map((d) => d.getAttribute("data-tool-status-dot")), gaps, fontSize: getComputedStyle(dot.nextElementSibling ?? dot).fontSize };
        });
        if (!inner) {
          ctx.warn("展开「已工作」后里面没有带状态点的工具卡");
        } else {
          facts.inner = inner;
          if (inner.radius !== "14px") bad.push(`工具卡圆角 ${inner.radius}（应 14px）`);
          if (inner.shadow !== "none") bad.push(`工具卡带投影 ${inner.shadow}`);
          if (inner.headerH < 31.5) bad.push(`工具卡表头高 ${inner.headerH.toFixed(1)}px（应不低于 32）`);
          if (inner.headerBg !== "rgba(0, 0, 0, 0)") bad.push(`工具卡表头铺了底色 ${inner.headerBg}`);
          for (const gap of inner.gaps) if (Math.abs(gap - 3.75) > 0.6) bad.push(`展开的过程行之间 ${gap}px（应约 4）`);
          if (pxSafe(inner.fontSize) < 10.9) bad.push(`工具卡表头里有 ${inner.fontSize} 的字（低于 11px）`);
        }
        await ctx.shot("UL-14-工具卡展开");
      }
      if (bad.length) throw new Error(bad.join("；"));
      return facts;
    },
  },
  {
    id: "UL-15",
    name: "git 分支浮层：打开时不露半行，滚到底头一行也对齐",
    feature: "会话页 · git 分支浮层",
    steps: "（当前项目不是 git 仓库时，经「+」切到 JISHU_UI_GIT_PROJECT 指定的项目）→ 打开一个会话 → 点输入区上的分支徽标 → 量清单：滚动位置、有没有只露半截的行 → 在清单上滚滚轮到底再量 → 输一个筛完还多于一屏的搜索词，看清单回没回到顶部 → 关掉浮层、切回原来的项目",
    expect: "打开时滚动位置是 0、没有哪一行只露半截；滚到底时头一行正好贴着清单上沿；搜索后清单回到顶部",
    needs: "none",
    restore: restoreTabsAfterPlus,
    run: async (ctx) => {
      const { page } = ctx;
      // 分支徽标只在 git 仓库的项目里出现：当前项目没有，就去环境变量指定的那个项目
      await settleWorkspace(ctx);
      if (!(await page.locator("[data-git-branch]").count())) {
        const wanted = process.env.JISHU_UI_GIT_PROJECT;
        if (!wanted) ctx.skip("当前项目不是 git 仓库（输入区上没有分支徽标）；可以设 JISHU_UI_GIT_PROJECT=<项目名> 指定一个 git 项目");
        await openProjectViaPlus(ctx, wanted);
      }
      if (!(await openASession(ctx))) ctx.skip("当前项目一个标题唯一的会话都没有");
      await page.locator("[data-git-branch]").first().click();
      await page.locator("[data-git-branch-list]").first().waitFor({ state: "visible", timeout: 8000 });
      await ctx.app.sleep(500);
      const bad = [];
      /** 清单的滚动位置、整行几个、与可视区有交集却只露了一截的行。 */
      const measure = () =>
        page.evaluate(() => {
          const list = document.querySelector("[data-git-branch-list]");
          const box = list.getBoundingClientRect();
          const rows = [...list.querySelectorAll("[data-git-branch-item]")];
          const spans = rows.map((row, index) => {
            const r = row.getBoundingClientRect();
            return { index, top: r.top - box.top, bottom: r.bottom - box.top, h: r.height };
          });
          const whole = spans.filter((v) => v.top >= -0.5 && v.bottom <= box.height + 0.5).length;
          const partial = spans
            .filter((v) => v.bottom > 0.5 && v.top < box.height - 0.5 && (v.top < -0.5 || v.bottom > box.height + 0.5))
            .map((v) => ({ 第几行: v.index + 1, 露出: +(Math.min(v.bottom, box.height) - Math.max(v.top, 0)).toFixed(1) }));
          return {
            scrollTop: +list.scrollTop.toFixed(1),
            maxScroll: +(list.scrollHeight - list.clientHeight).toFixed(1),
            clientHeight: list.clientHeight,
            rowH: +(spans[0]?.h ?? 0).toFixed(2),
            rows: rows.length,
            whole,
            partial,
          };
        });
      const noPartial = (m, label) => {
        for (const p of m.partial) bad.push(`${label}：第 ${p.第几行} 行只露出 ${p.露出}px（行高 ${m.rowH}）`);
      };
      const opened = await measure();
      if (opened.scrollTop !== 0) bad.push(`刚打开时清单已经滚到 ${opened.scrollTop}px（应是 0）`);
      noPartial(opened, "刚打开");
      await ctx.shot("UL-15-git浮层-打开");
      const facts = { 打开: opened };
      if (opened.maxScroll < 1) {
        ctx.warn(`这个项目只有 ${opened.rows} 条本地分支，不到一屏：滚到底、搜索那两步没量到`);
      } else {
        // 在清单上滚滚轮到底（和用户找靠后的分支是同一个动作）
        const box = await page.locator("[data-git-branch-list]").first().boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.wheel(0, 10000);
        await ctx.app.sleep(600);
        const bottom = await measure();
        if (Math.abs(bottom.scrollTop - opened.maxScroll) > 1) bad.push(`滚轮到底后停在 ${bottom.scrollTop}px（应到 ${opened.maxScroll}px）`);
        noPartial(bottom, "滚到底");
        facts.滚到底 = bottom;
        await ctx.shot("UL-15-git浮层-滚到底");
        // 搜索词取最长的、筛完还比一屏多的公共前缀：筛完仍要溢出，才量得出「回没回到顶部」
        const perScreen = Math.floor(opened.clientHeight / opened.rowH);
        const prefix = await page.evaluate((need) => {
          const names = [...document.querySelectorAll("[data-git-branch-item]")].map((el) => (el.getAttribute("data-git-branch-item") || "").toLowerCase());
          const first = names[0] ?? "";
          let best = null;
          for (let len = 1; len <= first.length; len++) {
            const head = first.slice(0, len);
            if (names.filter((n) => n.includes(head)).length > need) best = head;
            else break;
          }
          return best;
        }, perScreen);
        if (!prefix) ctx.warn("找不到一个筛完还多于一屏的搜索词：搜索那一步没量到");
        else {
          await page.locator("[data-git-branch-search]").first().fill(prefix);
          await ctx.app.sleep(400);
          const searched = await measure();
          if (searched.scrollTop !== 0) bad.push(`在清单里滚到底之后搜索，清单停在 ${searched.scrollTop}px（应回到顶部）`);
          noPartial(searched, "搜索之后");
          facts.搜索 = { 搜索词: prefix, ...searched };
          await page.locator("[data-git-branch-search]").first().fill("");
        }
      }
      await page.keyboard.press("Escape");
      await page.locator("[data-git-branch-menu]").first().waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
      if (bad.length) throw new Error(bad.join("；"));
      return facts;
    },
  },
  {
    id: "UL-16",
    name: "标签栏：标签不窄于可读宽度，放不下时横向滚",
    feature: "标题栏 · 项目标签栏",
    steps: "读运行前的标签 → 经「+」逐个加项目标签，加到标签条放不下为止 → 量每个标签的宽、名字露出几个字、悬浮提示 → 在标签条上滚滚轮，量滚动位置和哪一头渐隐 → 再经「+」打开一个项目，量当前标签在不在视野里 → 视口压到 800 宽再量一遍标签宽 → 关掉这一趟加的标签、切回原来的项目",
    expect: "每个标签都不窄于 7.5rem（约 112px）；名字放不下时也至少留 4 个字；悬浮提示写全称和路径；放不下时滚滚轮标签条横着滚、藏着标签的那一头渐隐；经「+」新打开的当前标签整个在视野里",
    needs: "none",
    restore: restoreAfterTabStrip,
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const bad = [];
      // 开跑前标签条已经堆满的话先腾地方（见 makeTabRoom）。
      await makeTabRoom(ctx);
      /** 标签条和每个标签：宽、名字的宽、截没截断、悬浮提示、在不在视野里。 */
      const measure = () =>
        page.evaluate(() => {
          const strip = document.querySelector("[data-tab-strip]");
          const box = strip.getBoundingClientRect();
          const style = getComputedStyle(strip);
          const tabs = [...strip.querySelectorAll("[data-project-tab]")].map((el) => {
            const label = el.querySelector("span.truncate");
            const r = el.getBoundingClientRect();
            return {
              text: label.textContent,
              w: +r.width.toFixed(1),
              labelW: +label.getBoundingClientRect().width.toFixed(1),
              truncated: label.scrollWidth > label.clientWidth,
              title: el.getAttribute("title"),
              current: !el.hasAttribute("draggable"),
              inView: r.left >= box.left - 0.5 && r.right <= box.right + 0.5,
            };
          });
          return {
            viewport: [window.innerWidth, window.innerHeight],
            stripW: strip.clientWidth,
            scrollW: strip.scrollWidth,
            scrollLeft: +strip.scrollLeft.toFixed(1),
            overflowing: strip.scrollWidth > strip.clientWidth + 1,
            fade: strip.getAttribute("data-tab-overflow"),
            mask: style.maskImage || style.webkitMaskImage,
            tabs,
          };
        });
      // 最小可读宽度按根字号算（7.5rem）；一个汉字按标签的字号算
      const units = await page.evaluate(() => {
        const label = document.querySelector("[data-tab-strip] span.truncate");
        return { rem: parseFloat(getComputedStyle(document.documentElement).fontSize), char: label ? parseFloat(getComputedStyle(label).fontSize) : 12 };
      });
      const minWidth = 7.5 * units.rem;
      const check = (m, label) => {
        if (!m.tabs.length) bad.push(`${label}：标签条上一个标签都没有`);
        for (const tab of m.tabs) {
          if (tab.w < minWidth - 0.6) bad.push(`${label}：「${tab.text}」宽 ${tab.w}px（应不低于 ${minWidth.toFixed(1)}）`);
          if (tab.truncated && tab.labelW < 4 * units.char - 0.6) bad.push(`${label}：「${tab.text}」被截断后名字只剩 ${tab.labelW}px（不够 4 个字）`);
          if (!tab.title || !tab.title.startsWith(tab.text + "\n")) bad.push(`${label}：「${tab.text}」的悬浮提示是「${tab.title}」（应以全称开头，第二行是路径）`);
        }
      };

      const before = await measure();
      check(before, "运行前");
      const facts = { 运行前: { 标签数: before.tabs.length, 条带宽: before.stripW, 内容宽: before.scrollW, 最窄: Math.min(...before.tabs.map((t) => t.w)) } };
      if (!before.overflowing) {
        // 还放得下：滚滚轮不该动
        const box = await page.locator("[data-tab-strip]").first().boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.wheel(0, 120);
        await ctx.app.sleep(300);
        if ((await measure()).scrollLeft !== 0) bad.push("标签条放得下，滚滚轮却动了");
      }

      // 经「+」逐个加项目标签，加到放不下为止（最多 12 个；项目不够就如实说）。
      // 哪些已经开着按路径认（标签的悬浮提示第二行就是路径）。
      const norm = (dir) => String(dir).replaceAll("\\", "/").toLowerCase().replace(/\/+$/, "");
      const openDirs = new Set(before.tabs.map((t) => norm((t.title || "").split("\n")[1] ?? "")));
      let full = before;
      const addedNames = [];
      for (let i = 0; i < 12 && !full.overflowing; i++) {
        const fresh = (await listPlusProjects(ctx)).find((item) => item.dir && !openDirs.has(norm(item.dir)));
        if (!fresh) break;
        const opened = await openProjectViaPlus(ctx, fresh.name);
        openDirs.add(norm(opened.dir));
        addedNames.push(opened.name);
        full = await measure();
      }
      facts.加标签 = { 加了几个: addedNames.length, 名字: addedNames };
      check(full, "加到放不下");
      await ctx.shot("UL-16-标签栏-放不下");

      if (!full.overflowing) {
        ctx.warn(`「+」清单里的项目不够多（这一趟加了 ${addedNames.length} 个），标签条始终放得下：横向滚动那几步没量到`);
      } else {
        // 刚经「+」打开的项目排在最末尾：标签条自己滚到看得见它，左边藏着标签 → 左边渐隐
        //（只滚到看得见当前标签为止，末尾那 7.5px 留白可能还没滚到头，所以右边也可能标着渐隐）
        const current = full.tabs.find((t) => t.current);
        if (current && !current.inView) bad.push("经「+」新打开的当前标签没有整个露在视野里");
        if (!(full.scrollLeft > 0)) bad.push(`标签条放不下，却停在最左边（滚动位置 ${full.scrollLeft}）`);
        if (full.fade !== "left" && full.fade !== "both") bad.push(`左边藏着标签，渐隐标的是「${full.fade}」（应 left 或 both）`);
        if (!/linear-gradient/.test(full.mask)) bad.push(`标签条没有渐隐遮罩（读到「${full.mask}」）`);
        facts.放不下 = { 标签数: full.tabs.length, 条带宽: full.stripW, 内容宽: full.scrollW, 滚动位置: full.scrollLeft, 渐隐: full.fade, 最窄: Math.min(...full.tabs.map((t) => t.w)), 最窄的名字: full.tabs.reduce((a, b) => (a.w < b.w ? a : b)).text };

        // 在标签条上滚滚轮：往左滚回去，再往右滚一段
        const box = await page.locator("[data-tab-strip]").first().boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.wheel(0, -10000);
        await ctx.app.sleep(500);
        const left = await measure();
        if (Math.abs(left.scrollLeft) > 1) bad.push(`滚轮往左滚到底后停在 ${left.scrollLeft}（应 0）`);
        if (left.fade !== "right") bad.push(`右边藏着标签，渐隐标的是「${left.fade}」（应 right）`);
        check(left, "滚到最左边");
        await page.mouse.wheel(0, 200);
        await ctx.app.sleep(500);
        const mid = await measure();
        if (mid.scrollLeft <= left.scrollLeft + 1) bad.push(`在标签条上滚滚轮，滚动位置没变（${left.scrollLeft} → ${mid.scrollLeft}）`);
        check(mid, "滚轮滚过之后");
        facts.滚轮 = { 到底: left.scrollLeft, 渐隐: left.fade, 往回滚: mid.scrollLeft, 渐隐之后: mid.fade };
        await ctx.shot("UL-16-标签栏-滚轮之后");
      }

      // 窄窗口：标签多时最容易挤成「j…」，压到 800 宽再量一遍
      const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
      await ctx.app.setViewport({ width: 800, height: viewport.height });
      await ctx.app.sleep(700);
      const narrow = await measure();
      check(narrow, "800 宽");
      facts["800宽"] = { 标签数: narrow.tabs.length, 条带宽: narrow.stripW, 内容宽: narrow.scrollW, 最窄: Math.min(...narrow.tabs.map((t) => t.w)), 渐隐: narrow.fade };
      await ctx.shot("UL-16-标签栏-800宽");
      await ctx.app.setViewport(viewport);
      await ctx.app.sleep(400);

      if (bad.length) throw new Error(bad.join("；"));
      return facts;
    },
  },
  {
    id: "UL-17",
    name: "看板：切到没有产物的任务时，产物中心不收起",
    feature: "任务指挥台 · 看板 · 产物中心",
    steps: "进指挥台的看板 → 在左栏逐个点任务，找一个有产物的和一个没有产物的（最多看 30 个）→ 在有产物的任务上点「打开产物中心」→ 点到没产物的任务上 → 点回有产物的任务 → 再点到没产物的任务、点空态里的「关闭产物中心」→ 回有产物的任务重新打开 → 关掉最后一个文件标签（右侧栏随之收掉）→ 回会话工作区",
    expect: "产物中心开着的时候切到没产物的任务：右侧栏还在（没收成胶囊）、标题还是产物中心、里面是一句空态和「关闭产物中心」；切回去列的还是这个任务的产物；空态里点「关闭产物中心」右侧栏收掉；关掉最后一个文件标签右侧栏收掉。选中的任务有要处理的事时，产物中心一关、「需要你处理」那一栏会自己弹回来——这时只核产物的标签都关掉了",
    needs: "none",
    restore: async (ctx) => {
      // 回会话工作区；产物中心要是还开着，整页重载收掉（空态下它没有可点的关闭钮）
      await ccSessionsEntry(ctx).click({ timeout: 5000 }).catch(() => {});
      let note = "产物中心没开着";
      if (await ctx.page.locator("[data-right-sidebar]").count()) {
        await ctx.page.reload({ waitUntil: "domcontentloaded" });
        await ctx.page.locator(".chat-sidebar").waitFor({ state: "visible", timeout: 60000 });
        note = "整页重载，收掉了开着的右侧栏";
      }
      return note;
    },
    run: async (ctx) => {
      const { page } = ctx;
      await openCommand(ctx);
      await showBoard(ctx);
      const nav = page.locator('[data-page="command-center"] nav[aria-label="任务列表"]');
      await page.locator('[data-page="command-center"] [data-task-list-loading]').waitFor({ state: "detached", timeout: 15000 }).catch(() => {});
      const ids = await nav.locator("button[data-task-id]").evaluateAll((els) => els.map((el) => el.getAttribute("data-task-id")));
      /** 点一个任务、等它的看板画出来、等产物区读完，返回它有几个产物文件、有没有「打开产物中心」的入口。 */
      /** 等产物区落定再读：刚切过去有一帧还是「0 个文件、也没在读」，读早了会把有产物的当成没产物。
       *  连续两次读到同一个数、且这期间没在读，才算落定。 */
      const pick = async (id) => {
        await nav.locator(`button[data-task-id="${id}"]`).click();
        await page.locator(`main [data-task-view="board"][data-task-id="${id}"]`).waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
        // 「有几个产物」读标题旁的计数，不数列表里的行：读不出来的文件（内容损坏、被挪走了）在列表里另画，
        //  数行会把它当成「没有产物」，可产物中心里照样列着它。没产物 = 计数是 0 且画着空态。
        const read = () =>
          page.evaluate(() => {
            const section = document.querySelector("main [data-artifacts-section]");
            const count = Number((section?.querySelector("[data-artifact-count]")?.textContent || "").replace(/[^\d]/g, ""));
            return {
              files: Number.isFinite(count) ? count : 0,
              empty: !!section?.querySelector("[data-artifact-empty]"),
              openCenter: !!section?.querySelector("[data-artifact-open-center]"),
              loading: !!document.querySelector("main [data-artifact-loading], main [data-artifact-center-off]"),
            };
          });
        let last = await read();
        let same = 0;
        for (let i = 0; i < 24; i++) {
          await ctx.app.sleep(250);
          const now = await read();
          same = now.files === last.files && now.openCenter === last.openCenter && !now.loading ? same + 1 : 0;
          last = now;
          if (same >= 1) break;
        }
        return last;
      };
      let withArtifacts = null;
      let without = null;
      let scanned = 0;
      for (const id of ids.slice(0, 30)) {
        const fact = await pick(id);
        scanned++;
        if (!withArtifacts && fact.files > 0 && fact.openCenter) withArtifacts = id;
        if (!without && fact.files === 0 && fact.empty) without = id;
        if (withArtifacts && without) break;
      }
      if (!withArtifacts) ctx.skip(`看了 ${scanned} 个任务，没有带产物（且有「打开产物中心」入口）的——这条没量到`);
      if (!without) ctx.skip(`看了 ${scanned} 个任务，每个都有产物，找不到「没产物的任务」——这条没量到`);
      const bad = [];

      await pick(withArtifacts);
      await page.locator("main [data-artifacts-section] [data-artifact-open-center]").first().click();
      await page.locator("[data-right-sidebar]").first().waitFor({ state: "visible", timeout: 8000 });
      await ctx.app.sleep(1000);
      const opened = await artifactCenter(page);
      if (!opened.open || opened.tabs === 0) bad.push(`点「打开产物中心」之后右侧栏没列出产物：${JSON.stringify(opened)}`);
      await ctx.shot("UL-17-看板-产物中心开着");

      await pick(without);
      await ctx.app.sleep(500);
      const switched = await artifactCenter(page);
      if (!switched.open || switched.collapsed || switched.capsule) bad.push(`切到没产物的任务后产物中心被收掉了：${JSON.stringify(switched)}`);
      else if (switched.tabs !== 0 || !switched.emptyText) bad.push(`切到没产物的任务后产物中心里不是一句空态：${JSON.stringify(switched)}`);
      await ctx.shot("UL-17-看板-切到没产物的任务");

      // 面板一直开着切回去：列的还是这个任务的产物
      await pick(withArtifacts);
      await ctx.app.sleep(600);
      const back = await artifactCenter(page);
      if (!back.open || back.tabs === 0) bad.push(`切回有产物的任务后产物中心没有列它的产物：${JSON.stringify(back)}`);

      // 选中的任务有要处理的事时，产物中心一关、右侧栏空了，「需要你处理」那一栏会自己弹回来（看板
      // right-sidebar.tsx 的自动打开）。这时算「关掉了」：核的是产物的标签都不在了；
      // 没有要处理的事才核整个收掉。按左栏顺序挑任务，挑到「需要你处理」那一组里的任务是常有的事。
      const attentionIsBack = (state) => state.open && state.tabs === 0 && state.attention;
      // 再切到没产物的任务：空态里的「关闭产物中心」是出口（空态下没有文件标签可关）
      await pick(without);
      await ctx.app.sleep(500);
      const emptyCloseNote = await closeArtifactCenter(ctx);
      const afterEmptyClose = await artifactCenter(page);
      if (afterEmptyClose.capsule || (afterEmptyClose.open && !attentionIsBack(afterEmptyClose)))
        bad.push(`空态里点了「关闭产物中心」，右侧栏还在：${JSON.stringify(afterEmptyClose)}`);

      await pick(withArtifacts);
      await page.locator("main [data-artifacts-section] [data-artifact-open-center]").first().click();
      await page.locator("[data-right-sidebar]").first().waitFor({ state: "visible", timeout: 8000 });
      await ctx.app.sleep(900);
      const reopened = await artifactCenter(page);
      if (!reopened.open || reopened.tabs === 0) bad.push(`关掉以后在有产物的任务上重新打开，产物中心没有列出产物：${JSON.stringify(reopened)}`);
      // 关掉最后一个文件标签 = 收掉右侧栏（照旧）；选中的任务有要处理的事时留着的是「需要你处理」那一栏
      const closeNote = await closeArtifactCenter(ctx);
      const closed = await artifactCenter(page);
      if (closed.capsule || (closed.open && !attentionIsBack(closed))) bad.push(`关掉最后一个标签后右侧栏还在：${JSON.stringify(closed)}`);
      if (bad.length) throw new Error(bad.join("；"));
      return {
        看了几个任务: scanned,
        有产物的任务: withArtifacts,
        没产物的任务: without,
        打开后: opened,
        切到没产物的任务: switched,
        切回来: back,
        空态里关: emptyCloseNote,
        重新打开: reopened,
        关掉: closeNote,
        关掉之后: closed,
      };
    },
  },
  {
    id: "UL-18",
    name: "会话页：人点开的产物中心，切会话不收起（切到新对话照旧收掉）",
    feature: "会话页 · 产物中心",
    steps: "（设了 JISHU_UI_ARTIFACT_PROJECT 时先经「+」切到那个项目）→ 打开第一个会话 → 从能力中心点开产物中心 → 逐个切会话，找一个有产物的和一个没产物的（最多看 10 个）→ 切到没产物的会话 → 点空态里的「关闭产物中心」→ 回到有产物的会话、从能力中心点开 → 点「新对话」→ 回到会话从能力中心点开 → 关掉最后一个文件标签（右侧栏随之收掉）",
    expect: "切到没产物的会话：右侧栏还在（没收成胶囊）、里面是一句空态；空态里点「关闭产物中心」右侧栏收掉；切回有产物的会话列的还是它的产物。点「新对话」：右侧栏收掉、不留胶囊——新对话页没有画右侧栏的宿主，这是原有行为；关掉最后一个文件标签右侧栏收掉",
    needs: "none",
    restore: async (ctx) => {
      const note = await restoreTabsAfterPlus(ctx);
      if (await ctx.page.locator("[data-right-sidebar]").count()) {
        await ctx.page.reload({ waitUntil: "domcontentloaded" });
        await ctx.page.locator(".chat-sidebar").waitFor({ state: "visible", timeout: 60000 });
        return `${note}；整页重载，收掉了开着的右侧栏`;
      }
      return note;
    },
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const wanted = process.env.JISHU_UI_ARTIFACT_PROJECT;
      if (wanted && (await ctx.app.currentProjectName()) !== wanted) await openProjectViaPlus(ctx, wanted);
      const openFromHub = () => openArtifactCenterFromHub(ctx);
      const titles = await waitSessionTitles(ctx, 20);
      // 只看标题在侧栏里独一无二的会话（重名的会话行按标题点不开）
      const unique = titles.filter((t) => titles.indexOf(t) === titles.lastIndexOf(t));
      let withArtifacts = null;
      let without = null;
      const scanned = [];
      for (const title of unique.slice(0, 10)) {
        await ctx.app.openSession({ title });
        if (!(await page.locator("[data-right-sidebar]").count())) await openFromHub();
        await ctx.app.sleep(700);
        const state = await artifactCenter(page);
        scanned.push({ title, open: state.open, tabs: state.tabs });
        if (state.open && state.tabs > 0 && !withArtifacts) withArtifacts = title;
        if (state.open && state.tabs === 0 && !without) without = title;
        if (withArtifacts && without) break;
      }
      if (!withArtifacts) ctx.skip(`看了 ${scanned.length} 个会话，产物中心里都没有文件——可以设 JISHU_UI_ARTIFACT_PROJECT=<项目名> 指一个有产物的项目；这条没量到`);
      const bad = [];

      await ctx.app.openSession({ title: withArtifacts });
      await ctx.app.sleep(900);
      if (!(await page.locator("[data-right-sidebar]").count())) await openFromHub();
      const start = await artifactCenter(page);
      if (!start.open || start.tabs === 0) bad.push(`有产物的会话上产物中心没开着、没列出文件：${JSON.stringify(start)}`);
      await ctx.shot("UL-18-会话页-产物中心开着");

      let switched = null;
      let emptyCloseNote = null;
      let back = null;
      if (without) {
        await ctx.app.openSession({ title: without });
        await ctx.app.sleep(700);
        switched = await artifactCenter(page);
        if (!switched.open || switched.collapsed || switched.capsule) bad.push(`切到没产物的会话后产物中心被收掉了：${JSON.stringify(switched)}`);
        else if (switched.tabs !== 0 || !switched.emptyText) bad.push(`切到没产物的会话后产物中心里不是一句空态：${JSON.stringify(switched)}`);
        await ctx.shot("UL-18-会话页-切到没产物的会话");
        if (!switched.open) {
          // 修前的行为：切到没产物的会话面板自己收了。回到有产物的会话重新点开，接着往下量
          await ctx.app.openSession({ title: withArtifacts });
          await openFromHub();
        } else {
          // 空态里的「关闭产物中心」是出口（空态下没有文件标签可关）
          emptyCloseNote = await closeArtifactCenter(ctx);
          const afterEmptyClose = await artifactCenter(page);
          if (afterEmptyClose.open || afterEmptyClose.capsule) bad.push(`空态里点了「关闭产物中心」，右侧栏还在：${JSON.stringify(afterEmptyClose)}`);
        }
      } else {
        ctx.warn("侧栏里没有没产物的会话：切会话不收、空态里的关闭钮这两步没量到");
      }
      // 切回有产物的会话：面板要是还开着，列的还是它的产物；关掉了就从能力中心点开
      await ctx.app.openSession({ title: withArtifacts });
      await ctx.app.sleep(900);
      if (!(await page.locator("[data-right-sidebar]").count())) await openFromHub();
      back = await artifactCenter(page);
      if (!back.open || back.tabs === 0) bad.push(`切回有产物的会话后产物中心没有列它的产物：${JSON.stringify(back)}`);

      // 点「新对话」：原有行为是收掉——新对话页不渲染右侧栏的宿主，留着就是一条空白的让位（修复22）
      await page.getByRole("button", { name: /^(新对话|New chat)$/ }).first().click();
      await page.locator("textarea").first().waitFor({ state: "visible", timeout: 10000 });
      await ctx.app.sleep(800);
      const fresh = await artifactCenter(page);
      if (fresh.open || fresh.capsule) bad.push(`点「新对话」后右侧栏还在（新对话页没有画它的宿主，应整个收掉、也不留胶囊）：${JSON.stringify(fresh)}`);

      // 回到会话：面板是关着的，从能力中心点开，再关掉最后一个标签（右侧栏随之收掉）
      await ctx.app.openSession({ title: withArtifacts });
      await ctx.app.sleep(900);
      const reopened = await artifactCenter(page);
      if (reopened.open) bad.push(`点「新对话」收掉之后，回到会话产物中心自己又开了：${JSON.stringify(reopened)}`);
      await openFromHub();
      const user = await artifactCenter(page);
      if (!user.open || user.tabs === 0) bad.push(`回到会话从能力中心点开后，产物中心没有列出文件：${JSON.stringify(user)}`);
      const closeNote = await closeArtifactCenter(ctx);
      const closed = await artifactCenter(page);
      if (closed.open || closed.capsule) bad.push(`关掉最后一个标签后右侧栏还在：${JSON.stringify(closed)}`);
      if (bad.length) throw new Error(bad.join("；"));
      return { 看过的会话: scanned, 有产物的: withArtifacts, 没产物的: without, 开始: start, 切到没产物的会话: switched, 空态里关: emptyCloseNote, 切回来: back, 新对话: fresh, 重新点开: user, 关掉: closeNote };
    },
  },
  {
    id: "UL-19",
    name: "指挥台：任务条徽标完整，看板和新建表单按令牌（卡片 14px、hairline 描边、中性选中态、32px 行）",
    feature: "任务指挥台 · 任务条 / 看板 / 新建任务表单（紧凑工作台）",
    steps: "进指挥台看板 → 选标题最长的任务 → 量任务条（标题、状态徽标、切换钮的宽和截断）和看板上的卡片 / 单选卡 / 行 → 视口压到 800 再量一遍 → 左栏「新建任务」→「看板」页签的表单：量角色卡、审批档，展开一个选择器量选项行 → 取消表单 → 回会话工作区",
    expect: "任务条：状态徽标永远不截断，标题在放得下时完整、放不下时才截断；看板和表单：一级卡片 14px 圆角 + hairline 默认描边（透明度 10%）；审批档选中的是中性选中底（浅色 / 彩色 10%、深色 12%）+ 最强一档描边（16%），未选的是默认描边；动态框不描边、用填充；批次标题行和产物文件行 32px；输入框和旁边的小按钮同高",
    needs: "none",
    restore: async (ctx) => {
      await ctx.app.setViewport({ width: 1440, height: 900 }).catch(() => {});
      await ccSessionsEntry(ctx).click({ timeout: 5000 }).catch(() => {});
      return "回会话工作区";
    },
    run: async (ctx) => {
      const { page } = ctx;
      await openCommand(ctx);
      const nav = page.locator('[data-page="command-center"] nav[aria-label="任务列表"], [data-page="command-center"] nav[aria-label="Tasks"]');
      // 先等任务清单读到（20 秒）再切页签（时限放宽过）：openCommand 只等到外壳和清单这个 <nav> 可见，刚进指挥台那一下清单还是空的，
      // 紧接着点「看板」整包里三次红在这里（失败现场：左栏一个任务都没有、内容区空白）
      await page.locator('[data-page="command-center"] [data-task-list-loading]').waitFor({ state: "detached", timeout: 20000 }).catch(() => {});
      await nav.locator("button[data-task-id]").first().waitFor({ state: "attached", timeout: 20000 }).catch(() => {});
      await showBoard(ctx);
      const ids = await nav.locator("button[data-task-id]").evaluateAll((els) => els.map((el) => ({ id: el.getAttribute("data-task-id"), len: (el.textContent || "").trim().length })));
      if (!ids.length) ctx.skip("档案里一个任务都没有——这条没量到");
      ids.sort((a, b) => b.len - a.len);
      const picked = ids[0].id;
      await nav.locator(`button[data-task-id="${picked}"]`).click();
      // 点了任务落在「会话」页签；等详情读出来再切回看板，两步都给 20 秒（和 selectTask 同一口径）：
      // 刚起的实例上第一次打开这条任务的会话要十来秒（输入区还在「读取中」），原来写死 10 秒 / 8 秒会红
      await page.locator(`main [data-task-id="${picked}"]`).waitFor({ state: "visible", timeout: 20000 });
      await page.locator("[data-task-bar]").getByRole("tab", { name: /^(看板|Board)$/ }).click();
      await page.locator(`main [data-task-view="board"][data-task-id="${picked}"]`).waitFor({ state: "visible", timeout: 20000 });
      await ctx.app.sleep(1200);

      const bad = [];
      // 中性选中底跟配色走（index.css 的 --interactive-bg-active）：浅色 / 彩色是墨色 10%，深色是白色 12%
      const theme = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
      const selectedBgA = theme === "dark" ? 0.12 : 0.1;
      /** 颜色里的不透明度：`rgba(…, 0.1)` 取第四个，`oklab(… / 0.4)` 取斜杠后面的；不透明算 1。 */
      const measure = () =>
        page.evaluate(() => {
          const alpha = (color) => {
            const slash = /\/\s*([\d.]+)\s*\)/.exec(color);
            if (slash) return +slash[1];
            const rgb = /rgba?\(([^)]+)\)/.exec(color);
            if (rgb) {
              const parts = rgb[1].split(/[ ,/]+/).filter(Boolean);
              return parts.length === 4 ? +parts[3] : 1;
            }
            return 1;
          };
          const look = (el) => {
            if (!el) return null;
            const cs = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return {
              h: +r.height.toFixed(1),
              w: +r.width.toFixed(1),
              radius: parseFloat(cs.borderTopLeftRadius),
              borderW: parseFloat(cs.borderTopWidth),
              borderA: alpha(cs.borderTopColor),
              bgA: alpha(cs.backgroundColor),
              text: (el.textContent || "").trim().slice(0, 40),
              clipped: el.scrollWidth > el.clientWidth + 1,
            };
          };
          const bar = document.querySelector("[data-task-bar]");
          return {
            viewport: window.innerWidth,
            // 任务条 = 状态徽标 + 进度（+ 需要你处理的角标）+ 页签切换（没有任务名）
            taskBar: bar
              ? {
                  children: [...bar.children].map((el) => ({ ...look(el), kind: el.hasAttribute("data-task-bar-progress") ? "progress" : el.hasAttribute("data-task-bar-modes") ? "modes" : el.hasAttribute("data-task-bar-attention") ? "attention" : el.hasAttribute("data-task-bar-running") ? "running" : "status" })),
                }
              : null,
            settingsCard: look(document.querySelector("[data-task-settings] > div")),
            tierChecked: look(document.querySelector('[data-tier][aria-checked="true"]')),
            tierUnchecked: look(document.querySelector('[data-tier][aria-checked="false"]')),
            stepCard: look(document.querySelector("main li[data-step-id]")),
            timeline: look(document.querySelector('[data-task-settings] ~ section [role="log"]')),
            batchRow: look(document.querySelector("[data-batch-toggle]")),
            artifactRow: look(document.querySelector("main [data-artifact-file]")),
            input: look(document.querySelector("[data-add-batch-input]")),
            button: look(document.querySelector("[data-add-batch-submit]")),
            selectedTaskRow: look(document.querySelector('nav[aria-label="任务列表"] button[data-task-id][aria-current], nav[aria-label="任务列表"] button[data-task-id].bg-active')),
          };
        });
      const near = (value, want, tolerance, label) => {
        if (Math.abs(value - want) > tolerance) bad.push(`${label}：${value}（应约 ${want}）`);
      };
      /** 看板上跟宽度无关的那几条。 */
      const checkBoard = (m, label) => {
        if (!m.taskBar) bad.push(`${label}：没找到标题栏的任务条`);
        for (const part of m.taskBar?.children ?? []) {
          if (part.clipped) bad.push(`${label}：任务条上的「${part.text}」被截断了`);
        }
        if (m.settingsCard) {
          near(m.settingsCard.radius, 14, 0.6, `${label}：任务设置卡圆角`);
          if (m.settingsCard.borderW > 1.01) bad.push(`${label}：任务设置卡描边 ${m.settingsCard.borderW}px（应是 hairline）`);
          near(m.settingsCard.borderA, 0.1, 0.015, `${label}：任务设置卡描边透明度`);
        }
        if (m.tierChecked) {
          near(m.tierChecked.borderA, 0.16, 0.015, `${label}：审批档选中的描边透明度`);
          near(m.tierChecked.bgA, selectedBgA, 0.015, `${label}：审批档选中的底色透明度`);
        }
        if (m.tierUnchecked) {
          near(m.tierUnchecked.borderA, 0.1, 0.015, `${label}：审批档未选的描边透明度`);
          if (m.tierUnchecked.bgA !== 0) bad.push(`${label}：审批档未选的铺了底色`);
        }
        if (m.stepCard) {
          near(m.stepCard.radius, 14, 0.6, `${label}：步骤卡圆角`);
          near(m.stepCard.borderA, 0.1, 0.015, `${label}：步骤卡描边透明度`);
        }
        if (m.timeline && m.timeline.borderW > 0) bad.push(`${label}：动态框还描着边`);
        for (const [key, name] of [["batchRow", "批次标题行"], ["artifactRow", "产物文件行"]]) {
          if (m[key] && m[key].h < 31.5) bad.push(`${label}：${name}高 ${m[key].h}px（应不低于 32）`);
          if (m[key]) near(m[key].radius, 10, 0.6, `${label}：${name}圆角`);
        }
        if (m.input && m.button && Math.abs(m.input.h - m.button.h) > 0.6) bad.push(`${label}：输入框 ${m.input.h}px 和旁边的按钮 ${m.button.h}px 不同高`);
        if (m.selectedTaskRow) near(m.selectedTaskRow.bgA, selectedBgA, 0.015, `${label}：选中的任务行底色透明度`);
      };

      const wide = await measure();
      checkBoard(wide, "1440 宽");
      await ctx.shot("UL-19-看板-1440");

      const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
      await ctx.app.setViewport({ width: 800, height: viewport.height });
      await ctx.app.sleep(800);
      const narrow = await measure();
      checkBoard(narrow, "800 宽");
      await ctx.shot("UL-19-看板-800");
      await ctx.app.setViewport(viewport);
      await ctx.app.sleep(400);

      // 新建任务表单（看板页签、没选任务）
      await newTaskButton(ctx).click();
      await ctx.app.sleep(800);
      await showBoardOfNew(ctx);
      // 智能体 / 模型清单是异步读的：读到之前选择器都是灰的。等第一个能点的选择器出现（或者到时间为止）
      const picker = page.locator('[data-page="command-center"] [data-picker]:not([disabled])').first();
      await picker.waitFor({ state: "attached", timeout: 12000 }).catch(() => {});
      await ctx.app.sleep(600);
      const form = await page.evaluate(() => {
        const alpha = (color) => {
          const slash = /\/\s*([\d.]+)\s*\)/.exec(color);
          if (slash) return +slash[1];
          const rgb = /rgba?\(([^)]+)\)/.exec(color);
          if (rgb) {
            const parts = rgb[1].split(/[ ,/]+/).filter(Boolean);
            return parts.length === 4 ? +parts[3] : 1;
          }
          return 1;
        };
        const look = (el) => {
          if (!el) return null;
          const cs = getComputedStyle(el);
          return { radius: parseFloat(cs.borderTopLeftRadius), borderA: alpha(cs.borderTopColor), bgA: alpha(cs.backgroundColor) };
        };
        return {
          dispatcher: look(document.querySelector('[data-role-picker="dispatcher"]')),
          executor: look(document.querySelector('[data-role-picker="executor"]')),
          tierChecked: look(document.querySelector('[data-tier][aria-checked="true"]')),
        };
      });
      if (form.executor) {
        near(form.executor.radius, 14, 0.6, "新建表单：执行者卡圆角");
        near(form.executor.borderA, 0.1, 0.015, "新建表单：执行者卡描边透明度");
      }
      if (form.dispatcher) near(form.dispatcher.radius, 14, 0.6, "新建表单：分派者卡圆角");
      if (form.tierChecked) near(form.tierChecked.bgA, selectedBgA, 0.015, "新建表单：审批档选中的底色透明度");
      await ctx.shot("UL-19-新建任务表单");
      // 展开一个能点的选择器：选项行 32px
      let optionRow = null;
      if (await picker.count()) {
        await picker.click();
        await page.locator('[role="option"]').first().waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
        await ctx.app.sleep(400);
        optionRow = await page.evaluate(() => {
          const el = document.querySelector('[role="option"]');
          if (!el) return null;
          const cs = getComputedStyle(el);
          return { h: +el.getBoundingClientRect().height.toFixed(1), radius: parseFloat(cs.borderTopLeftRadius) };
        });
        if (!optionRow) ctx.warn("选择器点开以后没有选项（清单还在读）：选项行没量到");
        else {
          if (optionRow.h < 31.5) bad.push(`选择器的选项行高 ${optionRow.h}px（应不低于 32）`);
          near(optionRow.radius, 10, 0.6, "选择器的选项行圆角");
        }
        await ctx.shot("UL-19-选择器展开");
        await page.keyboard.press("Escape");
        await ctx.app.sleep(300);
      } else {
        ctx.warn("新建表单上没有能点的选择器：选项行没量到");
      }
      // 取消表单 = 回「会话」页签的新会话页（还是「新建」，什么都不选）
      await page.getByRole("button", { name: /^(取消|Cancel)$/ }).first().click().catch(() => {});

      if (bad.length) throw new Error(bad.join("；"));
      const strip = (m) => (m ? { 高: m.h, 宽: m.w, 圆角: m.radius, 描边透明度: m.borderA, 底色透明度: m.bgA } : null);
      return {
        "任务条 1440": wide.taskBar?.children.map((c) => ({ 哪一块: c.kind, 文字: c.text, 宽: c.w, 截断: c.clipped })),
        "任务条 800": narrow.taskBar?.children.map((c) => ({ 哪一块: c.kind, 文字: c.text, 宽: c.w, 截断: c.clipped })),
        "看板 1440": { 任务设置卡: strip(wide.settingsCard), 审批档选中: strip(wide.tierChecked), 审批档未选: strip(wide.tierUnchecked), 步骤卡: strip(wide.stepCard), 批次标题行高: wide.batchRow?.h, 产物文件行高: wide.artifactRow?.h, 动态框: wide.timeline ? { 描边: wide.timeline.borderW, 底色透明度: wide.timeline.bgA } : null, 输入框高: wide.input?.h, 按钮高: wide.button?.h },
        新建表单: form,
        选项行: optionRow,
      };
    },
  },
  {
    id: "UL-20",
    name: "记忆：搜索框的占位放得下且有悬浮全称；列表框、页签、编辑卡、钉住页按令牌（卡片 14px、控件 32px、钉住页自带不透明的面）",
    feature: "管理页「记忆与进化」「个性化指令」、会话里的钉住页（紧凑工作台）",
    steps: "管理 → 记忆与进化：量搜索框（占位文字放不放得下、悬浮提示）、两个筛选、列表框、页签；视口压到 800 再量一遍 → 个性化指令：量编辑卡 → 切英文读一次搜索框的悬浮提示，切回中文 →（当前项目有标题唯一的会话时）进会话 → 能力中心 → 对话记忆 → 打开钉住页：量标题行、面、列表框 → 返回会话",
    expect: "中文界面下搜索框的占位文字完整放得下、悬浮提示就是占位文字；搜索框和筛选高 32px；列表框 14px 圆角 + hairline 默认描边（透明度 10%）+ 不透明的卡片面；页签容器 14px 圆角 + 默认描边；列表是空的时候空态文案还是「让 AI 记住你：添加第一条记忆」；英文界面下占位可能放不下（英文比中文长），但悬浮提示是完整的英文；个性化指令的编辑卡 14px 圆角 + 默认描边；钉住页标题行 36px、面是自己的不透明底（不是只写全局底色）、列表框是卡片",
    needs: "none",
    restore: async (ctx) => {
      await ctx.app.setViewport({ width: 1440, height: 900 }).catch(() => {});
      await restoreChinese(ctx);
      await settleWorkspace(ctx);
      return "视口、界面语言、页面都放回；没有建任何东西";
    },
    // 判别线：占位被截 / 悬浮提示和占位对不上 / 控件不是 32px / 列表框不是卡片（10px 圆角、透明底）/ 页签还是实色旧描边 /
    // 空态文案被改 / 钉住页只写全局底色（背景图配色下透出底下的消息）—— 会红
    run: async (ctx) => {
      const { page } = ctx;
      const bad = [];
      const near = (value, want, tolerance, label) => {
        if (Math.abs(value - want) > tolerance) bad.push(`${label}：${value}（应约 ${want}）`);
      };
      /** 记忆列表那一栏：搜索框（按输入框的字体量占位文字的宽，和扣掉内边距后的可用宽比）、筛选、列表框、页签。 */
      const measureMemory = () =>
        page.evaluate(() => {
          const alpha = (color) => {
            const slash = /\/\s*([\d.]+)\s*\)/.exec(color);
            if (slash) return +slash[1];
            const rgb = /rgba?\(([^)]+)\)/.exec(color);
            if (rgb) {
              const parts = rgb[1].split(/[ ,/]+/).filter(Boolean);
              return parts.length === 4 ? +parts[3] : 1;
            }
            return 1;
          };
          const look = (el) => {
            if (!el) return null;
            const cs = getComputedStyle(el);
            return { h: +el.getBoundingClientRect().height.toFixed(1), radius: parseFloat(cs.borderTopLeftRadius), borderA: alpha(cs.borderTopColor), bgA: alpha(cs.backgroundColor) };
          };
          const input = document.querySelector('[data-memory-list] input[type="search"]');
          let search = null;
          if (input) {
            const cs = getComputedStyle(input);
            const canvas = document.createElement("canvas").getContext("2d");
            canvas.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
            const textW = canvas.measureText(input.placeholder).width;
            const available = input.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
            search = { placeholder: input.placeholder, title: input.getAttribute("title"), ...look(input), fits: textW <= available, textW: +textW.toFixed(1), available: +available.toFixed(1) };
          }
          const listBox = document.querySelector('[data-memory-list] [role="listbox"]');
          return {
            search,
            selects: [...document.querySelectorAll("[data-memory-list] select")].map(look),
            listBox: look(listBox),
            tabs: look(document.querySelector("[data-memory-evolve-tabs]")),
            rows: document.querySelectorAll("[data-memory-row]").length,
            emptyText: listBox ? (listBox.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40) : "",
          };
        });
      /** 等清单读到再量（跑回归时拍早过）：读出来之前列表框是一片空白——既没有行、也没有空态那句话，
       *  整页刚重载时最长空了 2.5 秒；切完语言重新进来也一样。等到「有行」或「有字」为止。 */
      const waitMemorySettled = async () => {
        await page.locator("[data-memory-list]").waitFor({ state: "visible", timeout: 20000 });
        await page.waitForFunction(
          () => {
            const box = document.querySelector('[data-memory-list] [role="listbox"]');
            return !!box && ((box.textContent || "").trim().length > 0 || document.querySelectorAll("[data-memory-row]").length > 0);
          },
          null,
          { timeout: 20000 },
        );
        await ctx.app.sleep(300);
      };
      const openMemoryPage = async () => {
        await openManage(ctx);
        await manageMenu(page).getByRole("button", { name: /^(记忆与进化|Memory)/ }).click();
        await page.locator("[data-memory-evolve-page]").waitFor({ state: "visible", timeout: 20000 });
        await waitMemorySettled();
      };
      const isZh = (m) => Boolean(m.search && /[\u4e00-\u9fff]/.test(m.search.placeholder));
      /** 跟界面语言无关的那几条；`requireFit` = 占位文字必须放得下（中文要求；英文比中文长，只要求悬浮提示完整）。 */
      const checkMemory = (m, label, requireFit) => {
        if (!m.search) {
          bad.push(`${label}：没找到记忆列表的搜索框`);
          return;
        }
        if (m.search.title !== m.search.placeholder) bad.push(`${label}：搜索框的悬浮提示「${m.search.title}」和占位文字「${m.search.placeholder}」不一致`);
        if (requireFit && !m.search.fits) bad.push(`${label}：搜索框的占位文字被截断了（要 ${m.search.textW}px，只有 ${m.search.available}px）`);
        near(m.search.h, 32, 0.6, `${label}：搜索框高`);
        if (m.selects.length !== 2) bad.push(`${label}：筛选下拉 ${m.selects.length} 个（应 2 个）`);
        for (const s of m.selects) near(s.h, 32, 0.6, `${label}：筛选下拉高`);
        if (!m.listBox) bad.push(`${label}：没找到列表框`);
        else {
          near(m.listBox.radius, 14, 0.6, `${label}：列表框圆角`);
          near(m.listBox.borderA, 0.1, 0.015, `${label}：列表框描边透明度`);
          if (m.listBox.bgA !== 1) bad.push(`${label}：列表框的底不是不透明的卡片面（透明度 ${m.listBox.bgA}）`);
        }
        if (m.tabs) {
          near(m.tabs.radius, 14, 0.6, `${label}：页签容器圆角`);
          near(m.tabs.borderA, 0.1, 0.015, `${label}：页签容器描边透明度`);
        }
        // 空态的写法是走查认可的样板（空态都有下一步）：改了就不对了
        if (m.rows === 0 && !/^(让 AI 记住你：添加第一条记忆|Let the AI remember you)/.test(m.emptyText)) bad.push(`${label}：空态文案变了：「${m.emptyText}」`);
      };

      await openMemoryPage();
      const wide = await measureMemory();
      checkMemory(wide, "记忆与进化", isZh(wide));
      await ctx.shot("UL20-记忆与进化");

      const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
      await ctx.app.setViewport({ width: 800, height: viewport.height });
      await ctx.app.sleep(700);
      const narrow = await measureMemory();
      checkMemory(narrow, "800 宽", isZh(narrow));
      await ctx.shot("UL20-记忆与进化-800");
      await ctx.app.setViewport(viewport);
      await ctx.app.sleep(400);

      // 个性化指令：编辑区是一张卡
      await manageMenu(page).getByRole("button", { name: /^(个性化指令|Personal)/ }).click();
      await page.locator("main textarea, textarea").first().waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
      await ctx.app.sleep(600);
      const instruction = await page.evaluate(() => {
        const card = document.querySelector("textarea")?.parentElement;
        if (!card) return null;
        const cs = getComputedStyle(card);
        const rgb = /rgba?\(([^)]+)\)/.exec(cs.borderTopColor);
        const parts = rgb ? rgb[1].split(/[ ,/]+/).filter(Boolean) : [];
        return { radius: parseFloat(cs.borderTopLeftRadius), borderA: parts.length === 4 ? +parts[3] : 1 };
      });
      if (instruction) {
        near(instruction.radius, 14, 0.6, "个性化指令：编辑卡圆角");
        near(instruction.borderA, 0.1, 0.015, "个性化指令：编辑卡描边透明度");
      } else ctx.warn("个性化指令页上没找到编辑区：编辑卡没量到");
      await ctx.shot("UL20-个性化指令");

      // 英文：占位比中文长，不要求放得下；悬浮提示必须是完整的英文
      await switchToEnglish(ctx);
      await manageMenu(page).getByRole("button", { name: /^Memory/ }).click();
      await waitMemorySettled();
      const english = await measureMemory();
      if (isZh(english)) {
        await restoreChinese(ctx);
        ctx.skip("切英文没有成功：英文那一半没量到");
      }
      checkMemory(english, "英文界面", false);
      await ctx.shot("UL20-记忆与进化-英文");
      await restoreChinese(ctx);

      // 钉住页：盖在消息区上，要自带不透明的面
      await settleWorkspace(ctx);
      const titles = await waitSessionTitles(ctx, 30);
      const title = titles.find((t) => titles.indexOf(t) === titles.lastIndexOf(t));
      let pinned = null;
      if (title) {
        await ctx.app.openSession({ title });
        await ctx.app.sleep(1500);
        await openFromSessionHub(ctx, "session.dialog-memory");
        await page.locator("[data-memory-open-pinned]").click();
        await page.locator("[data-session-pinned-page]").waitFor({ state: "visible", timeout: 10000 });
        await ctx.app.sleep(1000);
        pinned = await page.evaluate(() => {
          const root = document.querySelector("[data-session-pinned-page]");
          const cs = getComputedStyle(root);
          const header = root.querySelector("header");
          const listBox = root.querySelector('[role="listbox"]');
          const lb = listBox ? getComputedStyle(listBox) : null;
          return {
            // 面走的是 background-image（两层纯色叠底）；只写全局底色的页这里会是 none
            ownSurface: cs.backgroundImage.trim().startsWith("linear-gradient"),
            headerH: header ? +header.getBoundingClientRect().height.toFixed(1) : null,
            listBoxRadius: lb ? parseFloat(lb.borderTopLeftRadius) : null,
          };
        });
        if (!pinned.ownSurface) bad.push("钉住页没有自带不透明的面（背景图配色下会透出底下的消息）");
        if (pinned.headerH !== null) near(pinned.headerH, 36, 0.6, "钉住页标题行高");
        if (pinned.listBoxRadius !== null) near(pinned.listBoxRadius, 14, 0.6, "钉住页列表框圆角");
        await ctx.shot("UL20-钉住页");
        await page.locator("[data-session-pinned-page]").getByRole("button", { name: /返回会话|Back to chat/ }).first().click().catch(() => {});
      } else ctx.warn("当前项目没有标题唯一的会话：钉住页没量到");

      if (bad.length) throw new Error(bad.join("；"));
      const strip = (m) => (m ? { 高: m.h, 圆角: m.radius, 描边透明度: m.borderA, 底色透明度: m.bgA } : null);
      return {
        搜索框: wide.search ? { 占位: wide.search.placeholder, 悬浮提示: wide.search.title, 高: wide.search.h, 占位文字宽: wide.search.textW, 可用宽: wide.search.available, 放得下: wide.search.fits } : null,
        筛选下拉高: wide.selects.map((s) => s.h),
        列表框: strip(wide.listBox),
        页签容器: strip(wide.tabs),
        "800 宽搜索框放得下": narrow.search?.fits ?? null,
        个性化指令编辑卡: instruction,
        英文搜索框: english.search ? { 占位: english.search.placeholder, 悬浮提示完整: english.search.title === english.search.placeholder, 放得下: english.search.fits } : null,
        钉住页: pinned,
      };
    },
  },
  {
    id: "UL-21",
    name: "日志中心窄宽不折行：800 宽 + 右栏展开时筛选片最多两行、日志正文占得到整行；外壳、胶囊、小钮按令牌",
    feature: "公共右栏 / 日志中心（紧凑工作台）",
    steps: "进会话 → 能力中心 → 日志中心 → 1440 宽量：外壳标题行和描边、动作行的高、筛选片的行数和高、小钮的高；点「收起」量胶囊的高，点胶囊展开；视口压到 800 再量：筛选片行数、每条日志正文的宽；恢复视口，整页重载把右栏收掉",
    expect: "外壳标题行 44px、左描边透明度 10%；动作行不超过 45px；筛选片和小钮高 28px；1440 宽筛选片一行；800 宽筛选片不超过两行，有日志的时候每条正文不低于 200px 宽（不再挤在分类后面只剩十来个字）；收起后的胶囊 28px 高",
    needs: "none",
    restore: async (ctx) => {
      await ctx.app.setViewport({ width: 1440, height: 900 }).catch(() => {});
      // 右侧栏要是还开着，整页重载收掉（和 UL-17 / UL-18 同一个做法）
      await ctx.page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
      await ctx.app.sleep(2500);
      await settleWorkspace(ctx);
      return "视口恢复、右侧栏收掉、回会话工作区";
    },
    // 判别线：筛选片折到三行以上 / 日志正文挤在分类后面很窄 / 外壳还是实色旧描边 / 胶囊、小钮不是 28px —— 会红。
    // 只在开发构建上跑得过（日志中心要开发日志可用；正式构建里没开「强制开启」时如实跳过）。
    run: async (ctx) => {
      const { page } = ctx;
      const bad = [];
      const near = (value, want, tolerance, label) => {
        if (Math.abs(value - want) > tolerance) bad.push(`${label}：${value}（应约 ${want}）`);
      };
      /** 日志中心此刻的样子：外壳、动作行、筛选片（按每片的上沿算行数）、前几条日志的正文。 */
      const measure = () =>
        page.evaluate(() => {
          const alpha = (color) => {
            const slash = /\/\s*([\d.]+)\s*\)/.exec(color);
            if (slash) return +slash[1];
            const rgb = /rgba?\(([^)]+)\)/.exec(color);
            if (rgb) {
              const parts = rgb[1].split(/[ ,/]+/).filter(Boolean);
              return parts.length === 4 ? +parts[3] : 1;
            }
            return 1;
          };
          const h = (el) => (el ? +el.getBoundingClientRect().height.toFixed(1) : null);
          const aside = document.querySelector("[data-right-sidebar]");
          const panel = document.querySelector("[data-dev-log-panel]");
          if (!aside || !panel) return null;
          const acs = getComputedStyle(aside);
          // 外壳的第一个孩子是拖拽条（有调整宽度的回调时才有），标题行是带 data-right-sidebar-title 的那一行的父级
          const title = aside.querySelector("[data-right-sidebar-title]");
          const toolbar = panel.querySelector("[data-dev-log-toolbar]");
          const filters = panel.querySelector("[data-dev-log-filters]");
          // 筛选片按长相找（圆角的切换钮），不靠标记：标记没了（有人把两块又并回一个横排）下面会直接判红，行数照样量得到
          const chips = [...panel.querySelectorAll("button.rounded-full")];
          const chipRows = [...new Set(chips.map((c) => Math.round(c.getBoundingClientRect().top)))].length;
          const bodyWidths = [...panel.querySelectorAll("[data-dev-log-body]")].slice(0, 8).map((b) => +b.getBoundingClientRect().width.toFixed(1));
          const entries = [...panel.querySelectorAll("button.rounded-full")].length ? [...panel.lastElementChild.children] : [];
          return {
            asideW: +aside.getBoundingClientRect().width.toFixed(1),
            headerH: title ? +title.parentElement.getBoundingClientRect().height.toFixed(1) : null,
            asideBorderA: alpha(acs.borderLeftColor),
            toolbarH: h(toolbar),
            hasToolbar: toolbar !== null,
            hasFilters: filters !== null,
            filtersH: h(filters),
            chipRows,
            chipH: chips.length ? +chips[0].getBoundingClientRect().height.toFixed(1) : null,
            chipCount: chips.length,
            iconButtonH: toolbar ? h(toolbar.querySelector("button:not(.border)")) : null,
            entryCount: entries.length,
            bodyWidths,
          };
        });

      await settleWorkspace(ctx);
      const titles = await waitSessionTitles(ctx, 30);
      const title = titles.find((t) => titles.indexOf(t) === titles.lastIndexOf(t));
      if (!title) ctx.skip("当前项目没有标题唯一的会话：日志中心没量到");
      await ctx.app.openSession({ title });
      await ctx.app.sleep(1500);
      await openFromSessionHub(ctx, "session.dev-log");
      await page.locator("[data-dev-log-panel]").waitFor({ state: "visible", timeout: 15000 });
      await ctx.app.sleep(1000);

      const wide = await measure();
      near(wide.asideBorderA, 0.1, 0.015, "外壳左描边透明度");
      if (wide.headerH !== null) near(wide.headerH, 44, 0.6, "外壳标题行高");
      // 两块都在：计数和动作一横排、筛选片自己一块（并回一个横排就是挤在一起的老样子）
      if (!wide.hasToolbar) bad.push("日志中心的计数和动作没有自己的一横排（工具栏的结构变了）");
      if (!wide.hasFilters) bad.push("日志中心的筛选片没有自己的一块（又和计数、按钮挤回同一个横排了）");
      if (wide.toolbarH !== null && wide.toolbarH > 45) bad.push(`动作行高 ${wide.toolbarH}px（应不超过 45）`);
      if (wide.chipCount !== 10) bad.push(`筛选片 ${wide.chipCount} 个（应 10 个）`);
      else near(wide.chipH, 28, 0.6, "筛选片高");
      if (wide.iconButtonH !== null) near(wide.iconButtonH, 28, 0.6, "小钮高");
      if (wide.chipRows > 1) bad.push(`${Math.round(wide.asideW)}px 宽的右栏里筛选片折成 ${wide.chipRows} 行（应一行）`);
      await ctx.shot("UL21-日志中心-1440");

      // 收起成胶囊再展开
      await page.locator("[data-right-sidebar-collapse]").first().click();
      const capsule = page.locator("[data-right-sidebar-capsule]").first();
      await capsule.waitFor({ state: "visible", timeout: 8000 });
      const capsuleH = await capsule.evaluate((el) => +el.getBoundingClientRect().height.toFixed(1));
      near(capsuleH, 28, 0.6, "收起后的胶囊高");
      await ctx.shot("UL21-收起成胶囊");
      await capsule.click();
      await page.locator("[data-dev-log-panel]").waitFor({ state: "visible", timeout: 10000 });
      await ctx.app.sleep(600);

      const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
      await ctx.app.setViewport({ width: 800, height: viewport.height });
      await ctx.app.sleep(900);
      const narrow = await measure();
      if (narrow.chipRows > 2) bad.push(`800 宽（右栏 ${narrow.asideW}px）筛选片折成 ${narrow.chipRows} 行（应不超过两行）`);
      if (narrow.toolbarH !== null && narrow.toolbarH > 45) bad.push(`800 宽动作行高 ${narrow.toolbarH}px（应不超过 45）`);
      if (narrow.bodyWidths.length === 0) {
        // 有日志却没有「正文」标记 = 正文不再是一个能整体换行的单元（老样子：挤在分类后面逐字折）
        if (narrow.entryCount > 0) bad.push(`800 宽有 ${narrow.entryCount} 条日志，可正文不是一个整体（${narrow.bodyWidths.length} 处正文标记）`);
        else ctx.warn("日志中心里一条日志都没有：正文的宽没量到（刚启动的实例会这样，操作几下再跑）");
      } else {
        const narrowest = Math.min(...narrow.bodyWidths);
        if (narrowest < 200) bad.push(`800 宽日志正文最窄只有 ${narrowest}px（应不低于 200）`);
      }
      await ctx.shot("UL21-日志中心-800");

      if (bad.length) throw new Error(bad.join("；"));
      return {
        "外壳": { 标题行高: wide.headerH, 左描边透明度: wide.asideBorderA },
        "1440": { 右栏宽: wide.asideW, 动作行高: wide.toolbarH, 筛选片行数: wide.chipRows, 筛选片高: wide.chipH, 小钮高: wide.iconButtonH },
        胶囊高: capsuleH,
        "800": { 右栏宽: narrow.asideW, 动作行高: narrow.toolbarH, 筛选片行数: narrow.chipRows, 筛选片块高: narrow.filtersH, 正文宽: narrow.bodyWidths },
      };
    },
  },
  {
    id: "UL-22",
    name: "标题栏窗框融合：一排 40px、没有底线；左区和页面左栏同宽、同底、同一条右缘线，收起时跟着收；标签条落在内容的底色上；拖拽区纪律还在",
    feature: "标题栏（紧凑工作台）",
    steps: "会话工作区量标题栏：一排的高、有没有底线、底色；左区的右缘和底色，和下面侧栏的右缘 / 紧挨着的那一块比；首个项目标签的左沿、每个标签和「+」是不是贴着这一排的底边；拖拽区属性（哪些地方能拖、按钮是不是都在不让拖的那一层里）。点「收起侧栏」等停稳：左区的宽、底色、里面还剩什么。点「展开侧栏」等停稳：回到展开的样子。进指挥台量左区和侧栏右缘；进管理页量左区和左栏的右缘、底色",
    expect: "标题栏 40px、没有底线、底色 = 页面底色；展开时左区右缘 = 侧栏右缘、底色 = 侧栏紧挨着的那一块（头部块）；收起后左区宽 = 图标栏宽、底色 = 图标栏那一块、里面只有「展开侧栏」一枚；首个标签的左沿 = 左区右缘；每个标签的底边 = 这一排的底边，「+」的底边比一排的底边高 5px；拖拽区：一排、左区、标签区空白能拖，按钮没有一个落在能拖的那一层里；指挥台和管理页的左区同样和左栏对齐",
    needs: "none",
    // 判别线：一排还是 41px 或还有底线 / 左区比侧栏宽或窄、底色对不上 / 收起后左区没收或按钮没了 / 标签或「+」浮起来 / 拖拽区属性丢了 —— 会红。
    // 左区只认 data-titlebar-left（这次新加的结构）；找不到直接判红，不当成「没量到」。
    restore: async (ctx) => {
      const stage = await ctx.page.locator(".chat-sidebar").first().getAttribute("data-sidebar-stage").catch(() => null);
      if (stage && stage !== "expanded") {
        await ctx.page.locator("[data-titlebar-left-expand]").first().click().catch(() => {});
        await ctx.app.sleep(900);
      }
      await settleWorkspace(ctx);
      return "侧栏展开、回会话工作区";
    },
    run: async (ctx) => {
      const { page } = ctx;
      const bad = [];
      const near = (value, want, tolerance, label) => {
        if (Math.abs(value - want) > tolerance) bad.push(`${label}：${value}（应约 ${want}）`);
      };
      /** 此刻标题栏和它周围的样子（数字都取两位小数）。 */
      const measure = () =>
        page.evaluate(() => {
          const num = (v) => +Number(v).toFixed(2);
          const rect = (el) => {
            if (!el) return null;
            const b = el.getBoundingClientRect();
            return { x: num(b.x), y: num(b.y), w: num(b.width), h: num(b.height), right: num(b.right), bottom: num(b.bottom) };
          };
          const cs = (el) => getComputedStyle(el);
          const bar = document.querySelector("[data-titlebar]");
          const left = document.querySelector("[data-titlebar-left]");
          const sidebar = document.querySelector(".chat-sidebar");
          // 页面底色：拿一个临时元素把「全局底色」那个令牌解析出来（比在页面上找一块空白的底更稳）
          const probe = document.createElement("div");
          probe.style.background = "var(--color-background)";
          document.body.appendChild(probe);
          const pageBg = cs(probe).backgroundColor;
          probe.remove();
          const manageNav = document.querySelector(".w-52.border-r");
          // 左区里此刻看得见的按钮（藏起来的两组按透明度 / 宽度筛掉）：名字取悬浮提示，没有就取文字
          const leftButtons = left
            ? [...left.querySelectorAll("button")]
                .filter((b) => b.getBoundingClientRect().width > 0)
                .filter((b) => {
                  const layer = b.closest("[data-titlebar-left-full], [data-titlebar-left-compact]") ?? b;
                  return cs(layer).display !== "none" && +cs(layer).opacity > 0.5;
                })
                .map((b) => b.getAttribute("title") || b.textContent.trim())
            : [];
          // 拖拽区：从按钮往上找，碰到的第一个声明决定它在不在能拖的那一层里
          const buttonsInDrag = bar
            ? [...bar.querySelectorAll("button")].filter((b) => {
                for (let n = b; n && bar.contains(n); n = n.parentElement) {
                  const region = cs(n).webkitAppRegion;
                  if (region === "no-drag") return false;
                  if (region === "drag") return true;
                }
                return true;
              }).length
            : -1;
          // 标签条放不下时会横向滚动（滚轮能滚、当前标签会滚进视野）：首个标签的左沿要算上滚过去的宽再比
          const strip = document.querySelector("[data-tab-strip]");
          return {
            bar: bar ? { ...rect(bar), bg: cs(bar).backgroundColor, borderBottom: cs(bar).borderBottomWidth } : null,
            left: left ? { ...rect(left), bg: cs(left).backgroundColor, borderRightW: cs(left).borderRightWidth, borderBottom: cs(left).borderBottomWidth } : null,
            leftButtons,
            pageBg,
            sidebar: sidebar
              ? { ...rect(sidebar), stage: sidebar.getAttribute("data-sidebar-stage"), bg: cs(sidebar).backgroundColor, headerBg: cs(sidebar.querySelector(":scope > [data-sidebar-fold]") ?? sidebar).backgroundColor }
              : null,
            manageNav: manageNav ? { ...rect(manageNav), bg: cs(manageNav).backgroundColor } : null,
            strip: strip ? { ...rect(strip), scrollLeft: num(strip.scrollLeft), scrollWidth: strip.scrollWidth, clientWidth: strip.clientWidth, overflow: strip.getAttribute("data-tab-overflow") } : null,
            tabs: [...document.querySelectorAll("[data-tab-strip] > [data-project-tab]")].map((el) => rect(el)),
            newTab: rect(document.querySelector("[data-tab-new]")),
            regions: bar
              ? { bar: cs(bar).webkitAppRegion, left: left ? cs(left).webkitAppRegion : null, tabZone: bar.children[1] ? cs(bar.children[1]).webkitAppRegion : null, buttonsInDrag }
              : null,
          };
        });
      /** 三个工作区共用的一段核对：一排的高和底线、底色、左区对左栏、拖拽区。 */
      const checkCommon = (m, label, anchor) => {
        if (!m.bar || !m.left) throw new Error(`${label}：没找到标题栏或它的左区（data-titlebar / data-titlebar-left）——结构变了，这条用例要跟着改`);
        near(m.bar.h, 40, 0.6, `${label}：标题栏一排的高`);
        if (parseFloat(m.bar.borderBottom) !== 0) bad.push(`${label}：标题栏还有底线（${m.bar.borderBottom}）`);
        if (m.bar.bg !== m.pageBg) bad.push(`${label}：标题栏的底色 ${m.bar.bg} 不是页面底色 ${m.pageBg}`);
        if (parseFloat(m.left.borderBottom) !== 0) bad.push(`${label}：左区和它下面那一块之间还有横线`);
        if (!anchor) throw new Error(`${label}：没找到页面左栏——左区没有东西可对`);
        near(m.left.right, anchor.right, 0.6, `${label}：左区右缘对左栏右缘`);
        if (parseFloat(m.left.borderRightW) === 0) bad.push(`${label}：左区右缘没有线`);
        if (m.regions.bar !== "drag" || m.regions.left !== "drag") bad.push(`${label}：标题栏或左区的拖拽区属性丢了（${JSON.stringify(m.regions)}）`);
        if (m.regions.buttonsInDrag !== 0) bad.push(`${label}：${m.regions.buttonsInDrag} 个按钮落在能拖动窗口的那一层里`);
      };

      /** 标签条的头在不在左区的右缘上：标签条自己的左沿，和首个标签的起点（加上标签条滚过去的宽）都要对上。
       *  项目标签多到放不下时标签条会滚动（测试建的项目攒到 14 个标签时，当前标签被滚进视野，
       *  首个标签的左沿量出来是 -415——不是没对齐，是量法没算滚动）。 */
      const checkTabStart = (m, label) => {
        if (!m.strip) throw new Error(`${label}：没找到标签条（data-tab-strip）——结构变了，这条用例要跟着改`);
        near(m.strip.x, m.left.right, 0.6, `${label}：标签条的左沿对左区右缘`);
        if (!m.tabs.length) throw new Error(`${label}：标题栏里没有项目标签——标签这一半没量到`);
        near(m.tabs[0].x + m.strip.scrollLeft, m.left.right, 0.6, `${label}：首个项目标签的起点（算上滚过去的宽）对左区右缘`);
      };

      await settleWorkspace(ctx);
      await page.waitForTimeout(600);
      const expanded = await measure();
      checkCommon(expanded, "展开", expanded.sidebar);
      if (expanded.regions.tabZone !== "drag") bad.push(`标签区的空白不能拖动窗口了（${expanded.regions.tabZone}）`);
      if (expanded.left.bg !== expanded.sidebar.headerBg) bad.push(`展开时左区的底色 ${expanded.left.bg} 不是侧栏紧挨着的那一块 ${expanded.sidebar.headerBg}`);
      // 左区只放按钮：「收起侧栏」+「设置」（收起后一枚都没有——设置在图标栏里）。会折叠的左栏在报才有「收起侧栏」
      const LEFT_BUTTONS = "收起侧栏、设置";
      if (expanded.leftButtons.join("、") !== LEFT_BUTTONS) bad.push(`展开时左区里是「${expanded.leftButtons.join("、")}」（应是 ${LEFT_BUTTONS}）`);
      checkTabStart(expanded, "展开");
      for (const t of expanded.tabs) near(t.bottom, expanded.bar.bottom, 0.6, "标签贴着这一排的底边");
      if (!expanded.newTab) throw new Error("标题栏里没有「+」——这一半没量到");
      near(expanded.newTab.bottom, expanded.bar.bottom - 5, 0.8, "「+」贴着这一排的底边");
      await ctx.shot("UL22-会话工作区-展开");

      await page.locator('button[title="收起侧栏"]').first().click();
      await page.waitForFunction(() => document.querySelector(".chat-sidebar")?.getAttribute("data-sidebar-stage") === "collapsed", null, { timeout: 8000 });
      await page.waitForTimeout(600);
      const collapsed = await measure();
      checkCommon(collapsed, "收起", collapsed.sidebar);
      near(collapsed.left.w, collapsed.sidebar.w, 0.6, "收起后左区宽对图标栏宽");
      // 收起后左区紧挨着的是图标栏（面板面）：那一格和它同底——那一格里的「展开侧栏」是图标栏的第一个钮
      if (collapsed.left.bg !== collapsed.sidebar.headerBg) bad.push(`收起后左区的底色 ${collapsed.left.bg} 不是图标栏那一块 ${collapsed.sidebar.headerBg}`);
      if (collapsed.leftButtons.join("、") !== "展开侧栏") bad.push(`收起后左区里是「${collapsed.leftButtons.join("、")}」（应只有 展开侧栏）`);
      if (collapsed.tabs.length && collapsed.sidebar.stage === "collapsed") checkTabStart(collapsed, "收起后");
      await ctx.shot("UL22-会话工作区-收起");

      await page.locator("[data-titlebar-left-expand]").first().click();
      await page.waitForFunction(() => document.querySelector(".chat-sidebar")?.getAttribute("data-sidebar-stage") === "expanded", null, { timeout: 8000 });
      await page.waitForTimeout(600);
      const again = await measure();
      near(again.left.right, expanded.left.right, 0.6, "展开回来后左区右缘");
      if (again.left.bg !== expanded.left.bg) bad.push(`展开回来后左区的底色 ${again.left.bg} 和原来 ${expanded.left.bg} 不一样`);
      if (again.leftButtons.join("、") !== LEFT_BUTTONS) bad.push(`展开回来后左区里是「${again.leftButtons.join("、")}」（应是 ${LEFT_BUTTONS}）`);

      // 指挥台：任务侧栏
      await page.locator('[data-workspace-entry="command-center"]').first().click();
      await page.locator('[data-page="command-center"]').first().waitFor({ state: "visible", timeout: 20000 });
      await page.waitForTimeout(1500);
      const command = await measure();
      checkCommon(command, "指挥台", command.sidebar);
      if (command.leftButtons.join("、") !== LEFT_BUTTONS) bad.push(`指挥台左区里是「${command.leftButtons.join("、")}」（应是 ${LEFT_BUTTONS}）`);
      await ctx.shot("UL22-指挥台");
      await page.locator('[data-page="command-center"] [data-workspace-entry="sessions"]').first().click();
      await page.locator('[data-page="command-center"]').first().waitFor({ state: "hidden", timeout: 15000 }).catch(() => {});

      // 管理页：左边是分组菜单那一栏
      await openManage(ctx);
      await page.waitForTimeout(1200);
      const manage = await measure();
      checkCommon(manage, "管理页", manage.manageNav);
      if (manage.left.bg !== manage.manageNav.bg) bad.push(`管理页左区的底色 ${manage.left.bg} 不是左栏的底 ${manage.manageNav.bg}`);
      if (manage.leftButtons.join("、") !== "设置") bad.push(`设置页左区里是「${manage.leftButtons.join("、")}」（应是 设置）`);
      await ctx.shot("UL22-管理页");

      if (bad.length) throw new Error(bad.join("；"));
      return {
        "一排": { 高: expanded.bar.h, 底色: expanded.bar.bg, 页面底色: expanded.pageBg },
        展开时: { 左区宽: expanded.left.w, 侧栏右缘: expanded.sidebar.right, 左区底色: expanded.left.bg, 侧栏头部块底色: expanded.sidebar.headerBg, 标签条左沿: expanded.strip.x, 首个标签左沿: expanded.tabs[0].x, 标签条滚过去的宽: expanded.strip.scrollLeft, 标签条放不放得下: expanded.strip.scrollWidth > expanded.strip.clientWidth ? `放不下（滚了 ${expanded.strip.scrollLeft}px，${expanded.strip.overflow}）` : "放得下", 标签数: expanded.tabs.length, "标签底边 / 一排底边": `${expanded.tabs[0].bottom} / ${expanded.bar.bottom}`, "「+」底边": expanded.newTab.bottom },
        收起后: { 左区宽: collapsed.left.w, 图标栏宽: collapsed.sidebar.w, 左区底色: collapsed.left.bg, 侧栏底色: collapsed.sidebar.bg, 左区里: collapsed.leftButtons },
        指挥台: { 左区右缘: command.left.right, 侧栏右缘: command.sidebar.right },
        管理页: { 左区右缘: manage.left.right, 左栏右缘: manage.manageNav.right, 左区底色: manage.left.bg, 左栏底色: manage.manageNav.bg },
        拖拽区: expanded.regions,
      };
    },
  },
  {
    id: "UL-23",
    name: "新对话页的空态是一套：最上面是品牌区（标记 + 一句话），下面照旧是场景推荐条和输入区；指挥台的发起页也是这一块",
    feature: "会话页 · 新对话空态（空态合并）",
    steps: "回会话工作区 → 侧栏「新对话」→ 读根字号 → 量标记（2.5rem 见方——根字号 15px 时 37.5px、图片加载成功、和标题同一条中线、底边到标题顶 1rem）、标题里带着当前项目名、标记和标题栏左上角是同一张图、标题下面是推荐条（有推荐项时）和输入框 → 截图 → 视口压到 800 宽再量一遍 → 切英文、再进一次新对话读标题 → 进指挥台点左栏「新建任务」，量发起页上的同一个标记 → 收尾恢复视口、切回中文、回会话工作区",
    expect: "标记 2.5rem 见方（跟着全局字号走）、图片加载成功、水平居中于标题、与标题间距 1rem；标题里是当前项目名；标题下面是推荐条（当前项目有推荐项时）和输入框；800 宽下不变、输入框底边在视口里；英文下标题是英文、带着项目名；指挥台发起页有同一个标记、尺寸相同",
    needs: "none",
    restore: async (ctx) => {
      await ctx.app.setViewport({ width: 1440, height: 900 }).catch(() => {});
      await restoreChinese(ctx);
      await ccSessionsEntry(ctx).click({ timeout: 5000 }).catch(() => {});
      return "恢复视口、切回中文、回会话工作区";
    },
    // 判别线：没有标记 / 标记不是 40 / 标记和标题不同轴或间距不是 16 / 标题不在推荐条和输入框上方 / 800 宽下输入框被挤出视口 /
    // 英文标题不是英文 / 发起页没有标记 —— 会红。推荐条当前项目没有推荐项时如实记一句，不算失败。
    run: async (ctx) => {
      const { page } = ctx;
      const bad = [];
      const round = (n) => Math.round(n * 10) / 10;
      const near = (value, want, label) => {
        if (Math.abs(value - want) > 0.6) bad.push(`${label}：${round(value)}（应约 ${round(want)}）`);
      };
      /** 等标记的图片加载完（最多 5 秒）；加载不出来时下面的断言会红，这里只是别量早了。 */
      const waitMarkLoaded = () =>
        page
          .waitForFunction(() => {
            const m = document.querySelector("[data-start-composer-mark]");
            return Boolean(m && m.complete && m.naturalWidth > 0);
          }, null, { timeout: 5000 })
          .catch(() => {});
      /** 量空态这一块：标记、标题、推荐条、输入框。发起页在指挥台里，常规新对话页在会话区——两处都从品牌区往上找它的容器。 */
      const measure = () =>
        page.evaluate(() => {
          const brand = document.querySelector("[data-start-composer-brand]");
          const root = document.querySelector("[data-command-center-start]") ?? brand?.parentElement ?? null;
          if (!root) return null;
          const rect = (el) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, w: r.width, h: r.height, bottom: r.bottom, cx: (r.left + r.right) / 2 };
          };
          const mark = root.querySelector("[data-start-composer-mark]");
          const heading = root.querySelector("[data-start-composer-heading]");
          const input = root.querySelector("textarea");
          const strip = root.querySelector("[data-scene-suggest]");
          const path = (img) => (img ? new URL(img.currentSrc || img.src).pathname : "");
          return {
            mark: rect(mark),
            markLoaded: mark ? mark.complete && mark.naturalWidth > 0 : false,
            markPath: path(mark),
            titlebarLogoPath: path(document.querySelector("[data-titlebar] img")),
            heading: rect(heading),
            headingText: (heading?.textContent || "").trim(),
            strip: strip ? { top: strip.getBoundingClientRect().top, items: strip.querySelectorAll("button").length } : null,
            input: rect(input),
            viewportH: window.innerHeight,
            // 根字号：标记的边长和间距是按 rem 定的（2.5rem / 1rem，跟着全局字号走），这台机器的根字号是 15px——换算过来是 37.5 / 15
            rootFont: parseFloat(getComputedStyle(document.documentElement).fontSize),
          };
        });
      const check = (m, label) => {
        if (!m) {
          bad.push(`${label}：没找到空态这一块`);
          return null;
        }
        // 标记不在就是没有品牌区——直接判红，不当成「没量到」
        if (!m.mark || !m.heading || !m.input) {
          bad.push(`${label}：品牌区不全（标记在=${Boolean(m.mark)}、标题在=${Boolean(m.heading)}、输入框在=${Boolean(m.input)}）`);
          return m;
        }
        near(m.mark.w, m.rootFont * 2.5, `${label}：标记宽`);
        near(m.mark.h, m.rootFont * 2.5, `${label}：标记高`);
        if (!m.markLoaded) bad.push(`${label}：标记的图片没有加载成功`);
        near(m.mark.cx, m.heading.cx, `${label}：标记相对标题的水平中线`);
        near(m.heading.y - m.mark.bottom, m.rootFont, `${label}：标记底边到标题顶`);
        if (m.heading.bottom > m.input.y) bad.push(`${label}：标题不在输入框上方`);
        if (m.strip && m.heading.bottom > m.strip.top) bad.push(`${label}：推荐条不在标题下面`);
        if (m.input.bottom > m.viewportH) bad.push(`${label}：输入框底边 ${round(m.input.bottom)} 超出视口高 ${m.viewportH}`);
        return m;
      };

      await settleWorkspace(ctx);
      await ctx.app.click("新对话");
      await expect(page.locator("[data-start-composer-heading]")).toBeVisible({ timeout: 10000 });
      await waitMarkLoaded();
      await page.waitForTimeout(400);
      const wide = check(await measure(), "1440 宽");
      if (wide?.heading) {
        const name = /^我们应该在 (.+?) 中构建什么？$/.exec(wide.headingText)?.[1];
        if (!name) bad.push(`1440 宽：标题是「${wide.headingText}」，不是「我们应该在 X 中构建什么？」`);
        if (wide.markPath !== wide.titlebarLogoPath) bad.push(`1440 宽：标记用的图（${wide.markPath}）和标题栏左上角的（${wide.titlebarLogoPath}）不是同一张`);
        if (!wide.strip) ctx.warn("当前项目没有推荐项：推荐条还在不在这一条没量到");
        else if (wide.strip.items === 0) bad.push("1440 宽：推荐条里一个按钮都没有");
      }
      await ctx.shot("UL23-新对话页-1440");

      const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
      await ctx.app.setViewport({ width: 800, height: viewport.height });
      await page.waitForTimeout(600);
      check(await measure(), "800 宽");
      await ctx.shot("UL23-新对话页-800");
      await ctx.app.setViewport(viewport);
      await page.waitForTimeout(400);

      await switchToEnglish(ctx);
      await settleWorkspace(ctx);
      await ctx.app.sidebar().getByRole("button", { name: /^New [Cc]hat$/ }).first().click();
      await expect(page.locator("[data-start-composer-heading]")).toBeVisible({ timeout: 10000 });
      await waitMarkLoaded();
      await page.waitForTimeout(400);
      const en = check(await measure(), "英文");
      if (en && !/^What should we build in .+\?$/.test(en.headingText)) bad.push(`英文：标题是「${en.headingText}」`);
      await ctx.shot("UL23-新对话页-英文");
      await restoreChinese(ctx);

      // 指挥台的发起页：像真人那样进指挥台 → 点左栏「新建任务」
      await openCommand(ctx);
      await newTaskButton(ctx).click();
      await expect(startPage(ctx)).toBeVisible({ timeout: 20000 });
      await waitMarkLoaded();
      await page.waitForTimeout(400);
      const start = check(await measure(), "指挥台发起页");
      if (start?.mark && wide?.mark) near(start.mark.w, wide.mark.w, "指挥台发起页的标记宽对常规新对话页");
      await ctx.shot("UL23-指挥台发起页");
      await ccSessionsEntry(ctx).click({ timeout: 5000 }).catch(() => {});

      if (bad.length) throw new Error(bad.join("；"));
      return {
        根字号: wide ? round(wide.rootFont) : null,
        标记: wide ? { 宽: round(wide.mark.w), 高: round(wide.mark.h), 到标题: round(wide.heading.y - wide.mark.bottom), 图: wide.markPath } : null,
        标题: wide?.headingText,
        推荐条: wide ? (wide.strip ? `${wide.strip.items} 个按钮` : "当前项目没有推荐项") : null,
        英文标题: en?.headingText,
        指挥台发起页: start ? { 标记宽: round(start.mark.w), 标题: start.headingText } : null,
      };
    },
  },
  {
    id: "UL-24",
    name: "上下文水位环默认装、窄宽下还在、指挥台的会话页签里是同一个",
    feature: "会话页 · 输入区尾部 / 上下文水位环",
    steps: "读后端：水位环插件是启用的、当前项目里有带水位数据的会话（没有就如实跳过）→ 打开那个会话，量水位环（在、可见、约 24px、提示是「上下文已用 N%」），点开看详情、按 Esc 收起 → 打开日志中心、视口压到 800 再量 → 整页重载、进指挥台选第一个任务切到「会话」页签再量 → 收尾恢复视口、整页重载收掉右侧栏、回会话工作区",
    expect: "会话页 1440 和 800 + 右栏展开时水位环都在、可见、尺寸相同（约 24px），提示是「上下文已用 N%」；点开有详情（已用多少 / 共多少）；指挥台会话页签里那个任务的会话有水位数据时同一个环也在",
    needs: "none",
    restore: async (ctx) => {
      await ctx.app.setViewport({ width: 1440, height: 900 }).catch(() => {});
      await ctx.page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
      await ctx.app.sleep(2500);
      await settleWorkspace(ctx);
      return "视口恢复、右侧栏收掉、回会话工作区";
    },
    // 判别线：插件被停用（前提不成立，跳过）/ 有水位数据的会话里找不到环 / 环不可见 / 提示不是「已用 N%」/ 800 + 右栏时消失或变小 —— 会红。
    // 环自己只画一个 24px 的圆钮（任何宽度都是图标态）；指挥台的会话页签嵌的就是常规会话页。
    run: async (ctx) => {
      const { page } = ctx;
      const plugins = await ctx.app.invoke("plugin_list").catch(() => null);
      const ringPlugin = (plugins?.plugins ?? []).find((p) => p.id === "session.context-ring");
      if (!ringPlugin) ctx.skip("插件清单里没有「上下文水位环」");
      if (!ringPlugin.enabled) ctx.skip("「上下文水位环」在这台机器上被停用了——默认装的前提不成立");
      const sessions = await listSessions(ctx);
      if (!sessions.length) ctx.skip("当前项目一个会话都没有——水位环要有对话过的会话才画");
      const titles = await ctx.app.listSessionTitles(60);
      // 样本按属性挑：后端记着剩余量、而且标题在侧栏里是唯一的（重名的会话没法按标题打开）
      let sample = null;
      for (const s of sessions) {
        const title = s.display_name || s.id.slice(0, 8);
        if (titles.filter((t) => t === title).length !== 1) continue;
        // 只读：挑一个后端记着剩余量的会话当样本
        const u = await ctx.app.invoke("get_session_usage", { sessionId: s.id }).catch(() => null);
        if (u && u.context_remaining != null && u.context_window_total) {
          sample = s;
          break;
        }
      }
      if (!sample) ctx.skip("当前项目里没有「标题唯一、而且后端记着水位」的会话（没对话过、引擎不报剩余量，或者标题都重名）");
      const title = sample.display_name || sample.id.slice(0, 8);
      /** 水位环此刻的样子。按长相找（圆钮上的悬浮提示），不认新标记——标记不在而提示在，照样量得到。 */
      const measure = () =>
        page.evaluate(() => {
          const b = document.querySelector("button[data-context-ring]");
          const byLook = b ?? [...document.querySelectorAll('button[aria-haspopup="dialog"]')].find((x) => /上下文已用 \d+%/.test(x.getAttribute("title") ?? ""));
          if (!byLook) return null;
          const r = byLook.getBoundingClientRect();
          return { w: Math.round(r.width), h: Math.round(r.height), title: byLook.getAttribute("title"), visible: r.width > 0 && r.height > 0 && getComputedStyle(byLook).visibility === "visible" };
        });
      const check = (m, label) => {
        if (!m) throw new Error(`${label}：这个会话后端记着水位，页面上却没找到水位环`);
        if (!m.visible) throw new Error(`${label}：水位环不可见`);
        if (!/^上下文已用 \d+%$/.test(m.title ?? "")) throw new Error(`${label}：提示是「${m.title}」`);
      };

      await settleWorkspace(ctx);
      await ctx.app.openSession({ title });
      await ctx.app.sleep(1500);
      const wide = await measure();
      check(wide, "会话页 1440");
      await ctx.shot("UL24-会话页-1440");

      // 点开有详情：弹层里写着已用多少 / 共多少；按 Esc 收起
      const ringButton = page
        .locator('button[data-context-ring], button[aria-haspopup="dialog"][title^="上下文已用"]')
        .first();
      await ringButton.click();
      const detail = page.getByText(/已用 [\d.]+[kM]? \/ [\d.]+[kM]? tokens/);
      await detail.waitFor({ state: "visible", timeout: 5000 });
      const detailText = (await detail.first().textContent())?.trim() ?? "";
      await ctx.shot("UL24-会话页-点开详情");
      await page.keyboard.press("Escape");
      await ctx.app.sleep(500);
      if (await detail.count()) throw new Error("按 Esc 之后水位环的详情没收起");

      await openFromSessionHub(ctx, "session.dev-log");
      const hasLog = await page.locator("[data-dev-log-panel]").waitFor({ state: "visible", timeout: 8000 }).then(() => true).catch(() => false);
      let narrow = null;
      if (hasLog) {
        const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
        await ctx.app.setViewport({ width: 800, height: viewport.height });
        await ctx.app.sleep(900);
        narrow = await measure();
        check(narrow, "会话页 800 + 日志中心");
        if (narrow.w !== wide.w) throw new Error(`800 + 右栏时水位环从 ${wide.w}px 变成 ${narrow.w}px——不该跟着缩`);
        await ctx.shot("UL24-会话页-800-日志中心");
        await ctx.app.setViewport(viewport);
      } else ctx.warn("日志中心在这台机器上打不开：800 + 右栏那一处没量到");

      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector(".chat-sidebar", { timeout: 30000 });
      await ctx.app.sleep(2000);
      await openCommand(ctx);
      const cc = page.locator('[data-page="command-center"]');
      const nav = cc.locator('nav[aria-label="任务列表"], nav[aria-label="Tasks"]');
      await cc.locator("[data-task-list-loading]").waitFor({ state: "detached", timeout: 20000 }).catch(() => {});
      const ids = await nav.locator("button[data-task-id]").evaluateAll((els) => els.map((el) => el.getAttribute("data-task-id")));
      let inCommand = null;
      if (ids.length) {
        await nav.locator(`button[data-task-id="${ids[0]}"]`).click();
        await page.locator(`main [data-task-id="${ids[0]}"]`).waitFor({ state: "visible", timeout: 20000 });
        await showChat(ctx);
        await ctx.app.sleep(2000);
        inCommand = await measure();
        // 那个任务的会话要是没有水位数据，环本来就不画——如实记一句，不算红
        if (inCommand) check(inCommand, "指挥台会话页签");
        else ctx.warn("指挥台里选中的那个任务的会话没有水位数据：这一处没量到");
        await ctx.shot("UL24-指挥台会话页签");
      } else ctx.warn("档案里一个任务都没有：指挥台会话页签那一处没量到");

      return {
        样本: `「${title.slice(0, 24)}」`,
        "会话页 1440": wide,
        "点开详情": detailText,
        "800 + 日志中心": narrow,
        "指挥台会话页签": inCommand ?? "那个任务的会话没有水位数据，没量到",
      };
    },
  },
  {
    id: "UL-25",
    name: "用量看板：保温花费单列，和账对得上",
    feature: "会话页 · 能力中心 → 用量看板 / 用量账",
    steps: "只读问后端要总览（保温几笔、多少钱、累计成本多少）→ 打开当前项目里一个标题唯一的会话 → 能力中心点「用量看板」→ 等总览读出来 → 对照：账里没有保温就没有「保温花费」那一格；有就那一格写着同样的金额和次数 → 收尾把看板收起为胶囊、回会话工作区",
    expect: "后端的总览带保温各列（老账本打开时补了那张表）；账里没有保温时看板不出现那一格；有保温时那一格的金额和次数与总览一致",
    needs: "none",
    // 面板的开合是记着的，整页重载收不掉它（第一版写的就是重载——面板一直开着，被 UL-26 的截图拍到了）。
    // 产品里面板用完的常态就是「收起为胶囊」，收尾照这个来。
    restore: async (ctx) => {
      const panel = ctx.page.locator('[data-panel-id="session.usage"]');
      if (await panel.count()) {
        await panel
          .locator('button[title="收起为胶囊"], button[title="Collapse to capsule"]')
          .first()
          .click({ timeout: 4000 })
          .catch(() => {});
        await ctx.app.sleep(400);
      }
      await settleWorkspace(ctx);
      return "用量看板收起为胶囊（面板用完的常态）、回会话工作区";
    },
    // 判别线：后端总览里没有保温各列（记账没接上）/ 账里有保温而看板没有那一格 / 账里没有而看板有 / 金额或次数对不上 /
    // 回合金额的符号和实际币种对不上（没套套餐价格、是引擎记的美元，却写 ¥）—— 会红。
    // 渠道不支持保温的机器上账里是 0 笔：这里量到的是「没有就不显示」那一半；「有就单列」那一半由用量看板的单测（UP-1）守，
    // 记账那一段由「真引擎事件流过一遍记账」的 Rust 测试守（夹具是 engine-probe.mjs 录的）。
    run: async (ctx) => {
      const { page } = ctx;
      const overview = await ctx.app.invoke("usage_overview");
      const totals = overview?.totals;
      if (!totals || typeof totals.warm_count !== "number" || typeof totals.warm_cost !== "number") {
        throw new Error("后端的用量总览里没有保温各列——保温记账没接上");
      }
      await settleWorkspace(ctx);
      const opened = await openASession(ctx);
      if (!opened) ctx.skip("当前项目一个标题唯一的会话都没有——用量看板要有打开的会话才进得去");
      await openFromSessionHub(ctx, "session.usage");
      await page.getByText("用量总览", { exact: true }).waitFor({ state: "visible", timeout: 15000 });
      // 总览读到之后才有「会话数」那一格
      await page.getByText("会话数", { exact: true }).waitFor({ state: "visible", timeout: 15000 });
      /** 写着某个标签的那一格里的全部文字（按长相找，不认标记）。 */
      const tileText = async (label) =>
        (await page.getByText(label, { exact: true }).locator("xpath=ancestor::div[contains(@class,'rounded-md')][1]").first().textContent()) ?? "";
      const warmLabels = await page.getByText("保温花费", { exact: true }).count();
      const marked = await page.locator("[data-usage-warm]").count();
      if (warmLabels !== marked) throw new Error(`「保温花费」那一格：按文字找到 ${warmLabels} 处、按标记找到 ${marked} 处——对不上`);
      let shown = null;
      if (totals.warm_count > 0) {
        if (warmLabels !== 1) throw new Error(`账里有 ${totals.warm_count} 笔保温，看板上却没有「保温花费」那一格`);
        const text = (await tileText("保温花费")).trim();
        const wantCost = formatMoney("$", totals.warm_cost);
        if (!text.includes(wantCost)) throw new Error(`「保温花费」那一格写的是「${text}」，账里是 ${wantCost}`);
        if (!text.includes(`保温 ${totals.warm_count} 次`)) throw new Error(`「保温花费」那一格写的是「${text}」，账里是 ${totals.warm_count} 次`);
        shown = text;
      } else if (warmLabels) {
        throw new Error("账里一笔保温都没有，看板上却有「保温花费」那一格");
      }
      // 累计成本那一格还是回合的数，符号按实际币种：套了套餐价格是元（¥），没套是引擎记的美元（$）
      if ((await page.getByText("累计成本", { exact: true }).count()) === 1) {
        const costText = (await tileText("累计成本")).trim();
        const wantCost = `${turnCostSymbol(overview.pricing_applied)}${totals.total_cost.toFixed(2)}`;
        if (!costText.includes(wantCost)) {
          throw new Error(
            `「累计成本」那一格写的是「${costText}」，账里回合成本是 ${wantCost}（${overview.pricing_applied ? "套了套餐价格" : "没套套餐价格，是引擎记的美元"}）`,
          );
        }
      }
      await ctx.shot("UL25-用量看板");
      return {
        样本: `「${opened.title.slice(0, 24)}」`,
        账: { 保温笔数: totals.warm_count, 保温花费: totals.warm_cost, 累计成本: totals.total_cost },
        看板: { 保温那一格: shown ?? "账里没有保温，不出现" },
      };
    },
  },
  {
    id: "UL-26",
    name: "回合花销挂件默认装，和账对得上；没有价格信息时不冒充 0",
    feature: "会话页 · 输入区尾部 / 回合花销挂件",
    steps: "读后端：回合花销插件是启用的 → 挑一个标题唯一、后端记着用量的会话（有价格信息的优先），打开它 → 只读问这个会话的用量（本轮、累计、保温）→ 对照输入区那一行：有价格信息 → 挂件在，本轮金额、保温那一段和账一样，落在水位环左边、和环同一行；一点价格信息都没有 → 挂件不在 → 挂件在的时候：打开日志中心、视口压到 800 再量（文字收成图标，还在那一行上）→ 收尾恢复视口、整页重载、回会话工作区",
    expect: "插件默认启用；有价格信息时挂件写的数和账对得上、在水位环左边、和环同一行；800 + 右栏时文字收成图标不折行；没有价格信息时挂件不出现、不写 0",
    needs: "none",
    restore: async (ctx) => {
      await ctx.app.setViewport({ width: 1440, height: 900 }).catch(() => {});
      await ctx.page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
      await ctx.app.sleep(2500);
      await settleWorkspace(ctx);
      return "视口恢复、整页重载收掉面板、回会话工作区";
    },
    // 判别线：插件清单里没有它（后端没登记）/ 被启用着却画不出来 / 金额或保温那一段和账对不上（符号也算：没套套餐价格却写 ¥）/
    // 跑到水位环右边或另一行 / 没有价格信息却画了一个 0 / 800 + 右栏时文字没收起 —— 会红。
    // 引擎没报价格的模型（比如免费的 flash）记下来是 0：那是「不知道价格」，挂件不画——
    // 想看挂件长什么样，要配套餐价格（~/.jishu-hub/usage-pricing.json）或换有价格的模型。
    run: async (ctx) => {
      const { page } = ctx;
      const plugins = await ctx.app.invoke("plugin_list").catch(() => null);
      const widget = (plugins?.plugins ?? []).find((p) => p.id === "session.turn-cost");
      if (!widget) throw new Error("插件清单里没有「回合花销」——后端的内置清单没登记");
      if (!widget.enabled) ctx.skip("「回合花销」在这台机器上被停用了——默认装的前提不成立");
      const sessions = await listSessions(ctx);
      if (!sessions.length) ctx.skip("当前项目一个会话都没有——挂件要有对话过的会话才有账可对");
      const titles = await ctx.app.listSessionTitles(60);
      // 样本按属性挑：标题唯一、后端记着用量；有价格信息（累计大于 0 或有保温）的优先
      let sample = null;
      let usage = null;
      for (const s of sessions) {
        const title = s.display_name || s.id.slice(0, 8);
        if (titles.filter((t) => t === title).length !== 1) continue;
        // 只读：这个会话在账本里的一行
        const u = await ctx.app.invoke("get_session_usage", { sessionId: s.id }).catch(() => null);
        if (!u || typeof u.turn_cost !== "number") continue;
        if (!sample) {
          sample = s;
          usage = u;
        }
        if (u.total_cost > 0 || u.warm_count > 0) {
          sample = s;
          usage = u;
          break;
        }
      }
      if (!sample) ctx.skip("当前项目里没有「标题唯一、而且后端记着用量」的会话");
      const title = sample.display_name || sample.id.slice(0, 8);
      const hasPrice = usage.total_cost > 0 || usage.warm_count > 0;
      const wantParts = [];
      // 本轮金额的符号按实际币种：套了套餐价格是元（¥），没套是引擎记的美元（$）
      if (usage.total_cost > 0) wantParts.push(`本轮 ${formatMoney(turnCostSymbol(usage.pricing_applied), usage.turn_cost)}`);
      if (usage.warm_count > 0) wantParts.push(`保温 ${formatMoney("$", usage.warm_cost)}`);
      /** 挂件此刻的样子。按长相找（悬浮提示的开头），不认新标记——标记不在而提示在，照样量得到。 */
      const measure = () =>
        page.evaluate(() => {
          const marked = document.querySelector("[data-turn-cost]");
          const byLook =
            marked ??
            [...document.querySelectorAll("span[title]")].find((x) =>
              /^(本轮花费 |这场对话没有记到回合花费)/.test(x.getAttribute("title") ?? ""),
            );
          if (!byLook) return null;
          const r = byLook.getBoundingClientRect();
          const ring = document.querySelector("button[data-context-ring]");
          const rr = ring ? ring.getBoundingClientRect() : null;
          const parts = [...byLook.querySelectorAll("[data-turn-cost-part]")].map((el) => ({
            text: el.textContent ?? "",
            shown: getComputedStyle(el).display !== "none",
          }));
          const icon = byLook.querySelector("svg");
          return {
            text: byLook.textContent ?? "",
            title: byLook.getAttribute("title") ?? "",
            visible: r.width > 0 && r.height > 0,
            midY: Math.round(r.top + r.height / 2),
            left: Math.round(r.left),
            ring: rr ? { midY: Math.round(rr.top + rr.height / 2), left: Math.round(rr.left) } : null,
            parts,
            iconShown: icon ? getComputedStyle(icon).display !== "none" : null,
          };
        });

      await settleWorkspace(ctx);
      await ctx.app.openSession({ title });
      await ctx.app.sleep(1500);
      const wide = await measure();
      if (!hasPrice) {
        if (wide) {
          throw new Error(`这个会话一点价格信息都没有（累计 0、没有保温），输入区那一行却画了挂件：「${wide.text}」——不该冒充 0`);
        }
      } else {
        if (!wide) {
          throw new Error(
            `账里这个会话有价格信息（本轮 ${usage.turn_cost}、累计 ${usage.total_cost}、保温 ${usage.warm_count} 笔），输入区那一行却没找到回合花销挂件`,
          );
        }
        const shownParts = wide.parts.filter((p) => p.shown).map((p) => p.text);
        if (JSON.stringify(shownParts) !== JSON.stringify(wantParts)) {
          throw new Error(`挂件写的是 ${JSON.stringify(shownParts)}，账里是 ${JSON.stringify(wantParts)}`);
        }
        if (!wide.visible) throw new Error("回合花销挂件不可见");
        if (wide.ring) {
          if (wide.left >= wide.ring.left) throw new Error("回合花销挂件跑到了水位环右边——该在环的左边");
          if (Math.abs(wide.midY - wide.ring.midY) > 4) {
            throw new Error(`回合花销挂件（中线 ${wide.midY}）和水位环（中线 ${wide.ring.midY}）不在同一行`);
          }
        }
      }
      await ctx.shot("UL26-会话页-1440");

      let narrow = null;
      if (wide) {
        await openFromSessionHub(ctx, "session.dev-log");
        const hasLog = await page.locator("[data-dev-log-panel]").waitFor({ state: "visible", timeout: 8000 }).then(() => true).catch(() => false);
        if (hasLog) {
          const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
          await ctx.app.setViewport({ width: 800, height: viewport.height });
          await ctx.app.sleep(900);
          narrow = await measure();
          if (!narrow || !narrow.visible) throw new Error("800 + 日志中心时回合花销挂件不见了");
          if (narrow.parts.some((p) => p.shown)) throw new Error("800 + 日志中心时挂件的文字没收起（该只剩图标）");
          if (narrow.iconShown !== true) throw new Error("800 + 日志中心时挂件的图标没显示");
          if (narrow.ring && narrow.left >= narrow.ring.left) throw new Error("800 + 日志中心时挂件跑到了水位环右边");
          await ctx.shot("UL26-会话页-800-日志中心");
          await ctx.app.setViewport(viewport);
        } else ctx.warn("日志中心在这台机器上打不开：800 + 右栏那一处没量到");
      }

      return {
        样本: `「${title.slice(0, 24)}」`,
        账: { 本轮: usage.turn_cost, 累计: usage.total_cost, 保温笔数: usage.warm_count, 保温花费: usage.warm_cost },
        挂件: wide
          ? {
              文字: wide.parts.map((p) => p.text),
              在水位环左边: wide.ring ? wide.left < wide.ring.left : "这个会话没有水位环，没量",
              悬停提示: wide.title,
            }
          : "一点价格信息都没有，不出现",
        "800 + 日志中心": narrow ? { 文字收起: true, 图标在: narrow.iconShown } : "没量到",
      };
    },
  },
  {
    id: "UL-27",
    name: "行为页的「缓存保温」三选一：选了就落盘，重载后回显一致",
    feature: "管理页 → 智能体设置 → 行为与权限 / 缓存保温",
    steps: "只读问后端现在的保温模式和整份设置 → 管理页 → 行为与权限 → 找到「缓存保温」那张卡，下拉选中的要和后端一致（没设过时显示 hub 的默认「只在生成时」）→ 选另一个 → 页头「保存」能点了 → 点保存 → 只读问后端：落盘的就是选的那个，别的键一个没动 → 整页重载、再进这一页 → 下拉还是刚才选的 → 收尾选回原来的那一个并保存、回会话工作区",
    expect: "下拉和后端一致；选了哪个落盘的就是哪个（off / streaming / idle 之一）；别的键不动；重载后回显一致",
    needs: "none",
    restore: async (ctx) => {
      const want = ctx.state.cacheWarmingRestore;
      delete ctx.state.cacheWarmingRestore;
      if (want === undefined) return "不需要（没改成）";
      try {
        await chooseWarmingAndSave(ctx, want);
        return `保温模式选回「${want}」`;
      } catch (error) {
        return `保温模式想选回「${want}」没成：${String(error?.message ?? error)}`;
      } finally {
        await settleWorkspace(ctx).catch(() => {});
      }
    },
    // 判别线：这一页找不到那张卡 / 下拉和后端对不上 / 选了保存不了 / 落盘的不是选的那个 / 别的键动了 / 重载后回显变了 —— 会红。
    // 这条用例会真的改设置（保温模式）再改回去：收尾在 restore 里，成败都会执行。
    run: async (ctx) => {
      const { page } = ctx;
      const agentId = await openBehaviorPageOfJishu(ctx);
      const warmingSelect = () => page.locator("#jishu-cache-warming");
      const options = await warmingSelect().locator("option").evaluateAll((els) => els.map((el) => el.value));
      if (JSON.stringify(options) !== JSON.stringify(["off", "streaming", "idle"])) {
        throw new Error(`下拉里的选项是 ${JSON.stringify(options)}——该是 off / streaming / idle`);
      }
      /** 只读：后端这一份设置。 */
      const configNow = async () => ctx.app.invoke("load_config", { agentId });
      const before = await configNow();
      const beforeMode = typeof before?.cacheWarming === "string" ? before.cacheWarming : null;
      const shown = await warmingSelect().inputValue();
      const wantShown = beforeMode === "off" || beforeMode === "idle" ? beforeMode : "streaming";
      if (shown !== wantShown) {
        throw new Error(`后端存的保温模式是「${beforeMode ?? "（没设）"}」，下拉选中的却是「${shown}」`);
      }
      const pick = wantShown === "off" ? "idle" : "off";
      await chooseWarmingAndSave(ctx, pick);
      ctx.state.cacheWarmingRestore = wantShown;

      const after = await configNow();
      const rest = (config) => {
        const copy = { ...config };
        delete copy.cacheWarming;
        return JSON.stringify(copy);
      };
      if (rest(after) !== rest(before)) throw new Error("保存保温模式时别的设置也动了");
      await ctx.shot("UL27-行为页-缓存保温");

      // 整页重载再进这一页：回显
      await page.reload({ waitUntil: "domcontentloaded" });
      await ctx.app.sleep(2500);
      await openBehaviorPageOfJishu(ctx);
      const echoed = await warmingSelect().inputValue();
      if (echoed !== pick) throw new Error(`重载后下拉选中的是「${echoed}」，刚才保存的是「${pick}」`);
      ctx.state.cacheWarmingRestore = wantShown;
      return {
        智能体: agentId,
        原来的模式: beforeMode ?? "没设过（显示 hub 默认「只在生成时」）",
        选成: pick,
        落盘: after.cacheWarming,
        重载后回显: echoed,
      };
    },
  },
  {
    id: "UL-28",
    name: "两处「还没读到」不下结论：记忆页的计数写「–」、指挥台发起页画占位",
    feature: "管理页「记忆与进化」底下的计数行；指挥台的发起页",
    steps: "在页面上挂一个观察器（逐次改动记下某一处出现过的每一版文字，不靠轮询）→ 管理 → 记忆与进化：清单读到之前计数行写「–」、不写「共 0 条」，读到之后是真实数量 → 回会话工作区 → 重新挂观察器 → 进指挥台：分派者的工作目录读到之前，发起页有占位、写着「读取中…」、没有输入框，读到之后换成会话页 → 回会话工作区",
    expect: "记忆页：加载中那一行出现过、文字是「–」、从没写过「共 0 条」；最后是带数字的计数。发起页：占位出现过、带「读取中…」和至少两块占位条、占位期间输入框是 0 个；最后输入框在、占位没了",
    needs: "none",
    restore: async (ctx) => {
      await ccSessionsEntry(ctx).click({ timeout: 5000 }).catch(() => {});
      await settleWorkspace(ctx).catch(() => {});
      return "回会话工作区；没有建任何东西";
    },
    // 判别线：记忆页读回来之前计数行写的是「共 0 条」、或者读出来之前那一行根本没出现——
    // 发起页目录读到之前没有占位、占位里没有「读取中…」、占位期间就挂了输入框——会红。
    // 两段都只有毫秒到几百毫秒，所以靠观察器逐次改动记，不靠轮询（轮询会漏）。
    run: async (ctx) => {
      const { page } = ctx;
      const WATCH = "__ul28Watch";
      /** 从现在起盯着 selector：记它出现过的每一版文字（去重）、带 aria-busy 那一段出现过的每一版文字、占位条和输入框最多几个、带 busy 的时候输入框最多几个。 */
      const watch = (selector) =>
        page.evaluate(
          ({ key, sel }) => {
            window[key] = window[key] || {};
            const state = { texts: [], busyTexts: [], pulsesMax: 0, busySeen: false, textBoxesWhileBusy: 0, busyFrom: null, busyTo: null };
            window[key][sel] = state;
            const sample = () => {
              const el = document.querySelector(sel);
              if (!el) return;
              const text = (el.textContent || "").trim();
              if (!state.texts.includes(text)) state.texts.push(text);
              state.pulsesMax = Math.max(state.pulsesMax, el.querySelectorAll(".animate-pulse").length);
              if (el.getAttribute("aria-busy") === "true") {
                state.busySeen = true;
                if (!state.busyTexts.includes(text)) state.busyTexts.push(text);
                state.textBoxesWhileBusy = Math.max(state.textBoxesWhileBusy, el.querySelectorAll("textarea, input").length);
                // 「加载中」那一段的墙上时间（毫秒）：连拍按它挑帧
                const now = performance.timeOrigin + performance.now();
                if (state.busyFrom === null) state.busyFrom = now;
                state.busyTo = now;
              }
            };
            const observer = new MutationObserver(sample);
            observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
            window[key][`${sel}:observer`] = observer;
            sample();
          },
          { key: WATCH, sel: selector },
        );
      const unwatch = (selector) =>
        page.evaluate(
          ({ key, sel }) => {
            (window[key]?.[`${sel}:observer`])?.disconnect?.();
            return window[key]?.[sel] ?? null;
          },
          { key: WATCH, sel: selector },
        );

      // ── 记忆页的计数行 ──
      const countSelector = '[data-testid="memory-count"]';
      await watch(countSelector);
      await openManage(ctx);
      // 「读清单」那一次请求拖慢 4 秒（只拖、不改应答），给「计数还是 –」那一屏截一张；拦不到就不截，不影响判定。
      await withSlowCommand(ctx, /memory_list/, 4000, async () => {
        await manageMenu(page).getByRole("button", { name: /^(记忆与进化|Memory)/ }).click();
        await page
          .locator('[data-testid="memory-count"][aria-busy="true"]')
          .waitFor({ state: "visible", timeout: 4000 })
          .then(() => ctx.shot("UL28-记忆页-清单还没读到"))
          .catch(() => {});
      });
      await waitUntil(
        async () => /\d/.test((await page.locator(countSelector).textContent()) ?? ""),
        "记忆页的计数读到（带数字）",
        20000,
      );
      await page.waitForTimeout(300);
      const count = await unwatch(countSelector);
      const finalCount = ((await page.locator(countSelector).textContent()) ?? "").trim();
      // 加载中那一段出现过的每一版文字都只能是「–」。读到之后写「共 0 条」是对的（这份记忆真的是空的），
      // 所以只判「加载中写没写结论」，不判「出现过共 0 条」。
      if (!count?.busySeen || (count.busyTexts ?? []).length === 0) {
        throw new Error(`记忆页清单读到之前，计数行没有过「加载中」那一段（出现过的文字：${JSON.stringify(count?.texts)}）`);
      }
      const concludedWhileLoading = (count.busyTexts ?? []).filter((text) => text !== "–");
      if (concludedWhileLoading.length > 0) {
        throw new Error(`记忆页清单还没读到，计数行就写了结论：${JSON.stringify(concludedWhileLoading)}`);
      }
      if (count.texts[0] !== "–") {
        throw new Error(`记忆页计数行第一次出现的文字不是「–」（出现过的文字：${JSON.stringify(count.texts)}）`);
      }
      await ctx.shot("UL28-记忆页-计数读到");

      // ── 指挥台的发起页 ──
      await settleWorkspace(ctx);
      const startSelector = "[data-command-center-start]";
      await watch(startSelector);
      await openCommand(ctx);
      if (!(await startPage(ctx).isVisible().catch(() => false))) {
        // 进来时落在哪里不固定（上次选中的任务会被记着）：发起页已经在就直接看它（观察器是进来之前挂的），
        // 否则像真人那样点左栏「新建任务」——发起页这时是重新挂上的，正好经过「目录还没读到」那一段。
        // 这一段只有几十到几百毫秒，截不到。为了让它停在屏幕上给人看一眼：把「问后端要工作目录」那一次请求
        // 拖慢 4 秒（只拖、不改应答），像真人一样点「新建任务」，截一张「目录还没读到」。拦不到就不截，不影响判定。
        await withSlowCommand(ctx, /lead_workspace/, 4000, async () => {
          await newTaskButton(ctx).click();
          await page
            .locator("[data-command-center-start][data-start-loading='true']")
            .waitFor({ state: "visible", timeout: 4000 })
            .then(() => ctx.shot("UL28-指挥台发起页-目录还没读到"))
            .catch(() => {});
        });
      }
      await expect(startPage(ctx)).toBeVisible({ timeout: 20000 });
      await page.waitForTimeout(600);
      const start = await unwatch(startSelector);
      const startTexts = start?.texts ?? [];
      if (!start?.busySeen) throw new Error("进指挥台时发起页没有画过占位（没有带 aria-busy 的那一段）");
      if (!startTexts.some((text) => /读取中|Loading/.test(text))) {
        throw new Error(`发起页目录读到之前没有写「读取中…」（出现过的文字：${JSON.stringify(startTexts.map((t) => t.slice(0, 40)))}）`);
      }
      if ((start.pulsesMax ?? 0) < 2) throw new Error(`发起页的占位条只有 ${start.pulsesMax} 块（该有标题和输入框两块）`);
      if (start.textBoxesWhileBusy > 0) throw new Error(`发起页还在读目录的时候就挂了 ${start.textBoxesWhileBusy} 个输入框`);
      if (await page.locator("[data-start-loading]").count()) throw new Error("目录读到之后占位还在");
      await expect(starterInput(ctx)).toBeVisible({ timeout: 15000 });
      await ctx.shot("UL28-指挥台发起页-目录读到");
      await ccSessionsEntry(ctx).click({ timeout: 5000 }).catch(() => {});
      await settleWorkspace(ctx).catch(() => {});

      return {
        记忆页计数行出现过的文字: count.texts,
        加载中出现过的文字: count.busyTexts,
        记忆页最后的计数: finalCount,
        发起页占位条: start.pulsesMax,
        发起页占位期间输入框: start.textBoxesWhileBusy,
      };
    },
  },
  {
    id: "UL-29",
    name: "启动过程中不画「请选择项目」那一页：加载层底下没有会话页，加载层一撤就是落定的项目",
    feature: "应用启动时落在哪个项目上（上次打开的项目 → 默认空间）",
    steps: "在页面一建立时挂一个观察器（页面每改一次就记一眼：加载层在不在、有没有「请选择项目」、底下有没有会话页）→ 整页重载（走的就是启动那一条路）→ 等界面落定 → 取出记录",
    expect: "从头到尾没出现过「请选择项目」；会话页一出现，侧栏项目名就是重载前的那个项目；加载层至少出现过一次，整屏的加载层撤了以后不留「会话页还没出来」的空档，也不先只剩一层盖内容区的转圈",
    needs: "none",
    restore: async (ctx) => {
      await settleWorkspace(ctx).catch(() => {});
      return "界面落定在启动后该在的项目上；没有建任何东西";
    },
    // 判别线：启动时先按「没有项目」画会话页、加载层再盖上去（半透明的加载层底下「请选择项目 / 切换」透出来）——会红。
    // 观察器要在页面脚本之前就位（新文档建立时先执行），否则应用的第一帧就记不到。
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const before = await ctx.app.currentProjectName();
      const NO_PROJECT = "请选择项目";
      // 观察器要在页面脚本之前就位（新文档建立时先执行）；它只跟着这一次连接活，运行器断开就没有了
      await page.addInitScript(() => {
          const NO_PROJECT = "请选择项目";
          const st = { frames: 0, overlayFrames: 0, overlayWithChat: 0, innerOnlyFrames: 0, sawNoProject: false, noProjectFrames: 0, chatFrames: 0, chatWithoutProject: 0, gapFrames: 0, overlaySeen: false, firstChatLabel: null, timeline: [], lastKey: "" };
          window.__startupWatch = st;
          /** 加载层有两种落点：盖着整个应用的那一层（挂在整个应用的最外层上），和只盖内容区的那一层（等代码块的时候）。
           *  两层可能同时在，所以要一层一层看，不能只看找到的第一个。里面都有一个转圈的环。 */
          const overlays = () => {
            const found = { outer: false, inner: false };
            for (const spin of document.querySelectorAll(".animate-spin.border-t-primary")) {
              const box = spin.closest("div.absolute.inset-0.z-50");
              if (!box) continue;
              if (box.parentElement && box.parentElement.classList.contains("h-screen")) found.outer = true;
              else found.inner = true;
            }
            return found;
          };
          const sample = () => {
            const body = document.body;
            if (!body) return;
            const found = overlays();
            const overlay = found.outer || found.inner;
            const sidebar = document.querySelector(".chat-sidebar");
            // 目录名在会话列表区顶上的那一行（搜索框下面）；第一块里只有「新对话 / 任务指挥台 / 搜索」
            const nameRow = sidebar ? sidebar.querySelector("[data-sidebar-list-header]") : null;
            const label = nameRow ? (nameRow.textContent || "").trim() : "";
            const noProject = (body.innerText || "").includes(NO_PROJECT);
            st.frames += 1;
            if (overlay) { st.overlayFrames += 1; st.overlaySeen = true; }
            else if (st.overlaySeen && !sidebar) st.gapFrames += 1;
            // 整屏的撤了、只剩盖内容区的那一层：标题栏先亮出来、内容区还在转圈——会闪一下
            if (found.inner && !found.outer && st.overlaySeen) st.innerOnlyFrames += 1;
            if (noProject) { st.sawNoProject = true; st.noProjectFrames += 1; }
            if (sidebar) {
              st.chatFrames += 1;
              if (st.firstChatLabel === null) st.firstChatLabel = label;
              if (!label || label.includes(NO_PROJECT)) st.chatWithoutProject += 1;
            }
            if (overlay && sidebar) st.overlayWithChat += 1;
            const key = found.outer + "|" + found.inner + "|" + noProject + "|" + (!!sidebar) + "|" + label;
            if (key !== st.lastKey) { st.lastKey = key; st.timeline.push({ t: Math.round(performance.now()), outer: found.outer, inner: found.inner, noProject, chat: !!sidebar, label: label.slice(0, 30) }); }
          };
          const arm = () => {
            if (!document.documentElement) { setTimeout(arm, 0); return; }
            new MutationObserver(sample).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
            sample();
          };
          arm();
      });
        await page.reload({ waitUntil: "load" });
        await ctx.app.ensureWorkspace();
        await waitSessionTitles(ctx, 12, 15000);
        await ctx.app.sleep(400);
        const record = await page.evaluate(() => {
          const st = window.__startupWatch;
          if (!st) return null;
          return {
            frames: st.frames,
            overlayFrames: st.overlayFrames,
            overlayWithChat: st.overlayWithChat,
            innerOnlyFrames: st.innerOnlyFrames,
            gapFrames: st.gapFrames,
            sawNoProject: st.sawNoProject,
            noProjectFrames: st.noProjectFrames,
            chatFrames: st.chatFrames,
            chatWithoutProject: st.chatWithoutProject,
            firstChatLabel: st.firstChatLabel,
            timeline: st.timeline.slice(0, 14),
            label: (document.querySelector(".chat-sidebar [data-sidebar-list-header]")?.textContent || "").trim(),
          };
        });
        await ctx.shot("UL29-启动落定以后");
        if (!record) throw new Error("观察器没有装上（页面一建立时的那段没记到），这一条没量到");
        if (record.overlayFrames === 0) throw new Error("没见到加载层（重载以后一上来就是落定的界面？），这一条没量到");
        if (record.sawNoProject) throw new Error(`启动过程中出现过「${NO_PROJECT}」（${record.noProjectFrames} 拍）：${JSON.stringify(record.timeline)}`);
        if (record.gapFrames > 0) throw new Error(`加载层撤了、会话页还没出来，中间空了 ${record.gapFrames} 拍：${JSON.stringify(record.timeline)}`);
        if (record.innerOnlyFrames > 0) throw new Error(`整屏的加载层撤了以后只剩盖内容区的那一层（标题栏先亮、内容区还在转圈，${record.innerOnlyFrames} 拍）：${JSON.stringify(record.timeline)}`);
        if (record.chatWithoutProject > 0) throw new Error(`会话页画出来的时候侧栏列表顶上还没有目录名（${record.chatWithoutProject} 拍）：${JSON.stringify(record.timeline)}`);
        if (!record.label.startsWith(before)) throw new Error(`落定以后侧栏列表顶上是「${record.label}」，重载前的项目是「${before}」`);
        if (!String(record.firstChatLabel ?? "").startsWith(before)) throw new Error(`会话页第一拍侧栏项目名是「${record.firstChatLabel}」，应是「${before}」`);
        if (!record.timeline.some((step) => step.chat && !step.outer && !step.inner)) throw new Error(`记录里没有「加载层已撤、会话页已画」的一拍：${JSON.stringify(record.timeline)}`);
        return {
          记了几拍: record.frames,
          加载层几拍: record.overlayFrames,
          加载层和会话页同时在的几拍: record.overlayWithChat,
          只剩内容区加载层的几拍: record.innerOnlyFrames,
          空档几拍: record.gapFrames,
          会话页第一拍的项目名: record.firstChatLabel,
          经过: record.timeline,
        };
    },
  },
  {
    id: "UL-30",
    name: "固定名单里有打不开的项目时，关当前标签落到旁边打得开的标签上；移除以后项目管理页底部没有「已隐藏的项目」",
    feature: "标题栏 · 项目标签栏（关闭当前标签）",
    steps: "经「+」开两个一次性的测试项目（先甲后乙）→ 点甲的标签、再点乙的标签（甲固定在乙左边）→ 到项目管理里把甲从清单里移除（甲的标签跟着消失，固定名单里还留着它；看项目管理页底部有没有「已隐藏的项目」那一块）→ 回会话工作区 → 点当前标签（乙）右边的关闭 → 看落到了哪个标签",
    expect: "甲被移除以后它的标签不在了、项目清单里也读不到它，项目管理页底部没有「已隐藏的项目」和「取消隐藏」；点「关闭当前项目」以后乙的标签没了，落到甲左边打得开的那个标签上",
    needs: "none",
    restore: restoreAfterHiddenTab,
    // 判别线：接盘的标签是从固定名单里「当前标签左边那一个」取的，不挑「打不打得开」——左边那个的项目已经不在清单里时，
    // 找不到能切过去的项目，点了关闭什么都不发生——会红。移除以后项目管理页底部出现「已隐藏的项目」那一块——会红
    //（甲登记在手动添加清单里，是被移除的项目里界面上列得出来的那一种）。
    // 甲是新登记的一次性项目（空目录，留着不删）；乙是测试项目目录（JISHU_E2E_PROJECTS_DIR 或 ~/.jishu-hub-e2e-projects）下现成的一个，
    // 没有就再登记一个。移除以后收尾把它重新添加回清单。
    run: async (ctx) => {
      const { app, page } = ctx;
      await settleWorkspace(ctx);
      const norm = (dir) => String(dir).replaceAll("\\", "/").toLowerCase().replace(/\/+$/, "");
      const projectsDir = norm(process.env.JISHU_E2E_PROJECTS_DIR || path.join(os.homedir(), ".jishu-hub-e2e-projects"));
      /** 标签条上现在的样子：固定名单（原样）、画出来的标签（名字 + 路径 + 是不是当前）。 */
      const snapshot = () =>
        page.evaluate(() => ({
          pins: JSON.parse(localStorage.getItem("jishu-titlebar-pinned-projects") || "[]"),
          tabs: [...document.querySelectorAll("[data-project-tab]")].map((el) => ({
            name: (el.querySelector("span.truncate")?.textContent || "").trim(),
            dir: (el.getAttribute("title") || "").split("\n")[1] ?? "",
            current: !el.hasAttribute("draggable"),
          })),
        }));
      const pinnedTab = (name) =>
        page
          .locator("div[data-project-tab][draggable]")
          .filter({ has: page.locator("span.truncate", { hasText: new RegExp("^" + escapeRegExp(name) + "$") }) })
          .first();

      const start = await snapshot();
      // 甲：新登记一个一次性的测试项目。登记走「手动添加清单」那条路（界面「添加项目」选完目录后调的就是同一条命令）：
      // 收尾时按同一个目录再添加一次，它就回到清单里
      const agents = (await app.invoke("agent_list_statuses").catch(() => [])) || [];
      const agentId = agents.find((agent) => agent.id !== "jishu-self" && agent.health?.installed)?.id ?? null;
      if (!agentId) ctx.skip("没有别的已安装智能体，登记不了一次性项目：造不出「固定名单里有打不开的项目」，这条没量到");
      const register = async (prefix) => {
        const proj = createDisposableProject(prefix);
        await app.invoke("add_project", { agentId, path: proj.dir });
        return proj;
      };
      const a = await register("e2e-tabclose-a");
      // 乙：测试项目目录下现成的一个；没有就再登记一个一次性的
      const openDirs = new Set(start.tabs.map((t) => norm(t.dir)));
      const spare = (await listPlusProjects(ctx)).find((item) => norm(item.dir).startsWith(projectsDir + "/") && !openDirs.has(norm(item.dir)));
      const b = spare ?? (await register("e2e-tabclose-b"));
      // 应用自己的项目清单要点「刷新项目」才更新（真实用户也是这么看到新目录的）
      await refreshProjects(ctx);
      await settleWorkspace(ctx);
      const plusHas = async (dir) => (await listPlusProjects(ctx)).some((item) => norm(item.dir) === norm(dir));
      await waitUntil(async () => (await plusHas(a.dir)) && (await plusHas(b.dir)), "「+」的清单里有甲和乙", 15000);
      await openProjectViaPlus(ctx, a.name);
      await openProjectViaPlus(ctx, b.name);
      // 点甲、再点乙：乙是当前标签（固定着的），甲固定在乙左边
      await pinnedTab(a.name).click();
      await waitSessionTitles(ctx, 30);
      await pinnedTab(b.name).click();
      await waitSessionTitles(ctx, 30);
      const before = await snapshot();
      const aAt = before.tabs.findIndex((t) => t.name === a.name);
      const bAt = before.tabs.findIndex((t) => t.name === b.name && t.current);
      if (aAt < 1 || bAt !== aAt + 1) throw new Error(`摆不出「甲在乙左边」：${JSON.stringify(before.tabs.map((t) => (t.current ? "*" : "") + t.name))}`);
      const expected = before.tabs[aAt - 1].name;

      // 把甲从清单里移除：界面上的「移除项目」（从列表隐藏，不删文件）。记下来，收尾重新添加回清单
      ctx.state.tabCloseHidden = { name: a.name, dir: a.dir, agentId };
      await removeProjectViaGui(ctx, a.name, { dir: a.dir });
      // 移除以后还站在项目管理页上：滚到最底下看，不该有「已隐藏的项目」那一块。等一下再数——那一块是移除以后异步补画的
      await page.waitForTimeout(1500);
      await page.mouse.move(800, 500);
      await page.mouse.wheel(0, 100000);
      await page.waitForTimeout(600);
      const hiddenBlock = {
        区块: await page.getByTestId("hidden-projects-section").count(),
        标题: await page.getByRole("button", { name: /已隐藏的项目/ }).count(),
        取消隐藏: await page.getByRole("button", { name: /^取消隐藏/ }).count(),
      };
      await ctx.shot("UL30-移除以后的项目管理页最底下");
      if (hiddenBlock.区块 || hiddenBlock.标题 || hiddenBlock.取消隐藏) {
        throw new Error(`移除以后项目管理页最底下还有「已隐藏的项目」那一块：${JSON.stringify(hiddenBlock)}`);
      }
      const stillKnown = await projectKnown(ctx, a.dir);
      await settleWorkspace(ctx);
      const afterRemove = await snapshot();
      await ctx.shot("UL30-甲移除以后");

      // 点当前标签（乙）右边的关闭
      await page.locator('[data-project-tab]:not([draggable]) > button').last().click();
      await ctx.app.sleep(800);
      const after = await snapshot();
      const landed = await app.currentProjectName();
      await ctx.shot("UL30-关掉乙以后");
      const shown = (s) => s.tabs.map((t) => (t.current ? "*" : "") + t.name);

      if (stillKnown) throw new Error("甲没有被移除：项目清单里还读得到它");
      if (afterRemove.tabs.some((t) => t.name === a.name)) throw new Error(`甲移除以后标签条上还有它：${shown(afterRemove)}`);
      if (!afterRemove.tabs.some((t) => t.name === b.name && t.current)) throw new Error(`移除甲以后当前标签不是乙了：${shown(afterRemove)}`);
      if (after.tabs.some((t) => t.name === b.name)) throw new Error(`点了「关闭当前项目」以后乙的标签还在（标签 ${shown(after)}；固定名单 ${after.pins.length} 个，其中甲还在名单里）`);
      if (landed !== expected) throw new Error(`关掉乙以后落在了「${landed}」，应落到甲左边打得开的「${expected}」`);
      return {
        甲: a.name,
        乙: b.name,
        甲左边打得开的: expected,
        移除甲以后: shown(afterRemove),
        关掉乙以后: shown(after),
        落在: landed,
        移除以后项目管理页底部: hiddenBlock,
        留下的: `一次性项目「${a.name}」${spare ? "" : `、「${b.name}」`}（空目录，登记在手动添加清单里，留着不删）`,
      };
    },
  },
  {
    id: "UL-31",
    name: "关不了的时候不画关闭钮：除当前标签以外没有别的打得开的标签时，当前标签上没有「关闭当前项目」",
    feature: "标题栏 · 项目标签栏（关闭当前标签）",
    steps: "像人一样把别的标签一个一个关掉，关到只剩当前这一个 → 看当前标签上有没有「关闭当前项目」、量它多宽 → 经「+」再开一个项目 → 点回原来那个标签，看关闭钮出来了没有、标签宽度变没变 → 点关闭钮关掉它（落到新开的那个上）→ 经「+」把原来那个开回来，再看一眼",
    expect: "只剩当前一个标签时没有关闭钮；除它以外还有打得开的标签时关闭钮在；同一个标签在这两种情况下一样宽（不画关闭钮时留等宽的占位）；关掉以后落到旁边那个标签上，那一个又没有关闭钮了",
    needs: "none",
    restore: restoreAfterTabStrip,
    // 判别线：关不了的时候仍画着关闭钮（点了没反应）/ 不画关闭钮时标签宽度变了 —— 会红。
    // 开跑前关掉的标签，收尾经「+」开回来（顺序可能和原先不一样）。新开的那个优先用测试项目目录下现成的。
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      if (!ctx.state.tabsBeforePlus) {
        ctx.state.tabsBeforePlus = { fromName: await ctx.app.currentProjectName(), pinned: await pinnedTabs(ctx), added: [] };
      }
      const closeButton = () => page.locator('[data-project-tab]:not([draggable]) button[title="关闭当前项目"]');
      /** 当前标签的样子：有没有关闭钮、多宽、标签条上一共几个标签。按长相找（钮的悬浮提示），不靠新加的标记。 */
      const look = async () => ({
        closeButtons: await closeButton().count(),
        tabs: await page.locator("[data-project-tab]").count(),
        width: Math.round((await page.locator("[data-project-tab]:not([draggable])").first().boundingBox())?.width ?? 0),
        name: await ctx.app.currentProjectName(),
      });
      // 一个一个关别的标签，关到只剩当前这一个。固定名单里可能有打不开的条目（标签条不画它们），不用管。
      const closed = [];
      for (let i = 0; i < 80; i++) {
        const current = await ctx.app.currentProjectName();
        const victim = (await pinnedTabs(ctx)).find((tab) => tab.name !== current);
        if (!victim) break;
        if (!(await closeProjectTab(ctx, victim.name))) break;
        closed.push(victim.name);
      }
      ctx.state.tabRoomClosed = closed;
      const alone = await look();
      await ctx.shot("UL31-只剩当前一个标签");
      const x = alone.name;

      // 经「+」再开一个：测试项目目录下现成的一个；没有就取清单里第一个别的项目
      const norm = (dir) => String(dir).replaceAll("\\", "/").toLowerCase().replace(/\/+$/, "");
      const projectsDir = norm(process.env.JISHU_E2E_PROJECTS_DIR || path.join(os.homedir(), ".jishu-hub-e2e-projects"));
      const listed = await listPlusProjects(ctx);
      const spare = listed.find((item) => norm(item.dir).startsWith(projectsDir + "/") && item.name !== x) ?? listed.find((item) => item.name !== x);
      if (!spare) ctx.skip("「+」的清单里没有别的项目可开：造不出「有两个标签」，这一条没量到");
      const y = await openProjectViaPlus(ctx, spare.name);
      const opened = await look();
      await ctx.shot("UL31-开出第二个以后");

      // 点回原来那个标签：它现在是当前标签、旁边有打得开的 → 关闭钮在；宽度和独自一个时一样
      await page
        .locator("div[draggable][title]")
        .filter({ has: page.locator("span.truncate", { hasText: new RegExp("^" + escapeRegExp(x) + "$") }) })
        .first()
        .click();
      await waitSessionTitles(ctx, 30);
      const xShown = await look();
      await ctx.shot("UL31-点回原来那个标签");

      // 点关闭钮：落到新开的那个标签上；它成了独自一个 → 又没有关闭钮了
      await closeButton().first().click();
      await page.waitForTimeout(800);
      const back = await look();
      await ctx.shot("UL31-关掉原来那个标签以后");

      // 经「+」把原来那个开回来（收尾要落在它上面），再看一眼：旁边有打得开的标签，关闭钮在
      await openProjectViaPlus(ctx, x);
      const again = await look();

      if (alone.tabs !== 1) throw new Error(`别的标签都关了以后标签条上还有 ${alone.tabs} 个：${JSON.stringify(await pinnedTabs(ctx))}`);
      if (alone.closeButtons !== 0) throw new Error(`只剩当前一个标签（关不了）时，标签上还画着 ${alone.closeButtons} 个「关闭当前项目」`);
      if (opened.name !== y.name) throw new Error(`经「+」开了「${y.name}」，当前项目却是「${opened.name}」`);
      if (opened.closeButtons !== 1) throw new Error(`旁边有打得开的标签时，当前标签上「关闭当前项目」有 ${opened.closeButtons} 个（应 1 个）`);
      if (xShown.name !== x) throw new Error(`点回原来的标签以后当前项目是「${xShown.name}」，应是「${x}」`);
      if (xShown.closeButtons !== 1) throw new Error(`「${x}」旁边有打得开的标签时，「关闭当前项目」有 ${xShown.closeButtons} 个（应 1 个）`);
      if (Math.abs(xShown.width - alone.width) > 1) {
        throw new Error(`同一个标签，独自一个时宽 ${alone.width}px、有关闭钮时宽 ${xShown.width}px：不画关闭钮时标签宽度变了`);
      }
      if (back.name !== y.name) throw new Error(`关掉「${x}」以后落在了「${back.name}」，应落到「${y.name}」`);
      if (back.closeButtons !== 0 || back.tabs !== 1) throw new Error(`关掉以后「${y.name}」独自一个标签（${back.tabs} 个），「关闭当前项目」还有 ${back.closeButtons} 个`);
      if (again.name !== x || again.closeButtons !== 1) throw new Error(`经「+」开回「${x}」以后：当前是「${again.name}」、「关闭当前项目」${again.closeButtons} 个`);
      return {
        原来的标签: x,
        开跑前关掉的别的标签: closed.length,
        新开的那个: y.name,
        独自一个时: { 关闭钮: alone.closeButtons, 标签宽: alone.width },
        旁边有打得开的标签时: { 关闭钮: xShown.closeButtons, 标签宽: xShown.width },
        关掉以后落在: back.name,
      };
    },
  },
  {
    id: "UL-32",
    name: "移除项目以后经「打开目录」加回来：项目回到清单里，切到别的项目它的标签还在",
    feature: "项目管理页 · 移除项目 / 打开目录",
    steps: "找一个只用内置智能体的测试项目 → 经界面「移除项目」（确认框里写着「项目已移除，可再次添加进行管理」）→ 点「打开目录」、在系统的「选择文件夹」窗口里选回这个目录 → 看应用是不是进到了这个项目 → 切回原来的项目 → 看它的标签还在不在、「+」的清单和项目管理页里有没有它",
    expect: "确认框写的是「项目已移除，可再次添加进行管理」；加回来以后应用进到这个项目，它在项目清单里、「+」的清单里、项目管理页的卡片里；切回原来的项目以后它的标签还在标签条上",
    needs: "none",
    restore: async (ctx) => {
      const notes = [];
      notes.push(await closeNativeFolderPicker());
      const target = ctx.state.addBackTarget;
      ctx.state.addBackTarget = null;
      if (target) {
        try {
          // 没加回来的：按「打开目录」调的同一条命令重新添加（管理页上选中的是哪个智能体，就按界面那样用哪一个），再点「刷新项目」
          if (!(await projectKnown(ctx, target.path))) await ctx.app.invoke("add_project", { agentId: target.agent, path: target.path });
          await refreshProjects(ctx);
          if (target.closeTab && (await pinnedTabs(ctx)).some((tab) => tab.name === target.name)) await closeProjectTab(ctx, target.name);
        } catch (e) {
          notes.push(`没收干净：${String(e?.message ?? e).slice(0, 120)}`);
        }
      }
      await settleWorkspace(ctx).catch(() => {});
      return notes.filter(Boolean).join("；") || "不需要";
    },
    // 判别线：加回来以后项目不在清单里（「+」里没有、项目管理页没有卡片）/ 切走以后它的标签没了 —— 会红。
    // 「打开目录」用的是管理页上选中的那一个智能体：这一条要它是内置智能体（它的添加动作只建会话目录，不会把项目
    // 从「已移除」里放出来——放到所有智能体共用的那一层去放）；管理页上选的是别家时如实跳过。
    run: async (ctx) => {
      const { app, page } = ctx;
      await settleWorkspace(ctx);
      // 系统的「选择文件夹」窗口只有开发实例的进程能回答（积木只认它）：直启的包上这一条量不到
      if (!(await devInstanceRunning())) ctx.skip("系统的「选择文件夹」窗口只有开发实例能回答——直启的包上这一条量不到");
      const manageAgent = await page.evaluate(() => localStorage.getItem("jishu-hub.manageAgentId"));
      if (manageAgent && manageAgent !== "jishu-self") ctx.skip(`管理页上选中的智能体是「${manageAgent}」，这一条要的是内置智能体：没量到`);
      const norm = (dir) => String(dir).replaceAll("\\", "/").toLowerCase().replace(/\/+$/, "");
      const projectsDir = norm(process.env.JISHU_E2E_PROJECTS_DIR || path.join(os.homedir(), ".jishu-hub-e2e-projects"));
      const from = await app.currentProjectName();
      const proj = (await app.invoke("scan_projects")).find(
        (p) =>
          norm(p.path).startsWith(projectsDir + "/") &&
          p.name !== from &&
          Array.isArray(p.agent_ids) &&
          p.agent_ids.length === 1 &&
          p.agent_ids[0] === "jishu-self",
      );
      if (!proj) ctx.skip("测试项目目录下没有只用内置智能体的项目：这一条没量到");
      const tabWasOpen = (await pinnedTabs(ctx)).some((tab) => tab.name === proj.name);
      ctx.state.addBackTarget = { name: proj.name, path: proj.path, agent: manageAgent ?? "jishu-self", closeTab: !tabWasOpen };

      // 移除（确认框的文字由 removeProjectViaGui 认：认不到就等不到框）
      await removeProjectViaGui(ctx, proj.name, { dir: proj.path });
      if (await projectKnown(ctx, proj.path)) throw new Error("移除以后项目清单里还有它");
      await ctx.shot("UL32-移除以后");

      // 打开目录：系统的「选择文件夹」窗口用窗口消息回答
      await openManage(ctx);
      await page.getByRole("button", { name: "打开目录", exact: true }).first().click({ timeout: 8000 });
      await pickFolderInNativeDialog(proj.path);
      await expect.poll(() => app.currentProjectName(), { timeout: 20000 }).toBe(proj.name);
      await waitSessionTitles(ctx, 30);
      await ctx.shot("UL32-加回来以后");

      const inList = await projectKnown(ctx, proj.path);
      const inPlus = (await listPlusProjects(ctx)).some((item) => item.name === proj.name);
      await openManage(ctx);
      await page.locator('button[title="刷新项目"]').click();
      await app.sleep(800);
      const box = projectSearchBox(page);
      await box.fill(proj.name);
      const hasCard = await projectCard(page, proj.name).first().isVisible().catch(() => false);
      await box.fill("");
      await ctx.shot("UL32-加回来以后的项目管理页");

      // 切回原来的项目：它的标签该还在
      await settleWorkspace(ctx);
      await page
        .locator("div[draggable][title]")
        .filter({ has: page.locator("span.truncate", { hasText: new RegExp("^" + escapeRegExp(from) + "$") }) })
        .first()
        .click();
      await waitSessionTitles(ctx, 30);
      const tabs = (await pinnedTabs(ctx)).map((tab) => tab.name);
      await ctx.shot("UL32-切回原来的项目以后");

      const bad = [];
      if (!inList) bad.push("加回来以后项目清单里没有它");
      if (!inPlus) bad.push("「+」的清单里没有它");
      if (!hasCard) bad.push("项目管理页里没有它的卡片");
      if (!tabs.includes(proj.name)) bad.push(`切回「${from}」以后它的标签不在标签条上了（标签：${tabs.join("、") || "无"}）`);
      if (bad.length) throw new Error(bad.join("；"));
      // 这一趟多出来的标签收掉（原先开着的不动）
      if (!tabWasOpen) await closeProjectTab(ctx, proj.name);
      return {
        管理页上选中的智能体: manageAgent ?? "内置智能体（没另存过，取默认）",
        项目: proj.name,
        确认框: "项目已移除，可再次添加进行管理",
        加回来以后进到了: proj.name,
        在项目清单里: inList,
        "在「+」的清单里": inPlus,
        项目管理页的卡片: hasCard,
        切回以后它的标签在: true,
      };
    },
  },
  {
    id: "UL-33",
    name: "标签记着的会话已经不在了：点那个标签进新对话，不打开一个标题是会话号的空对话",
    feature: "标题栏 · 项目标签栏（点标签回到哪个会话）",
    steps: "经「+」开一个别的项目 → 往浏览器本地存储里把这个项目「上一次有动静的会话」改成一个不存在的会话号、整页重载 → 点回原来的标签 → 再点这个项目的标签 → 看落在哪、本地存储里那条记录还在不在 → 再点一次它的标签 → 关掉它",
    expect: "点标签落在新对话页（有那句标题和输入框，没有消息，页面上找不到那串会话号）；本地存储里那条失效的记录允许还留着（D11：不清它——记录只在「有回合在跑」时才更新）；再点一次也只是停在这个项目的新对话页",
    needs: "none",
    restore: async (ctx) => {
      await settleWorkspace(ctx).catch(() => {});
      const tabs = await restoreTabsAfterPlus(ctx).catch((e) => `标签没收回去：${String(e?.message ?? e).slice(0, 120)}`);
      return tabs || "不需要";
    },
    // 判别线：进去是一个空的、标题是那串会话号的对话（以前就是这样）/ 再点一次又进了那个空对话 —— 会红。
    // 本地存储里那条失效的记录允许还留着（D11：不清它——记录只在「有回合在跑」时才更新，删掉的会话不会被盖掉）；
    // 这里不真删会话，直接把记录改成一个不存在的会话号。
    // 标签条只在启动时读这份存储，改完要整页重载它才认。
    run: async (ctx) => {
      const { app, page } = ctx;
      await settleWorkspace(ctx);
      const from = await app.currentProjectName();
      const spare = (await listPlusProjects(ctx)).find((item) => item.name !== from);
      if (!spare) ctx.skip("「+」的清单里没有别的项目可开：造不出「两个标签」，这一条没量到");
      const tabWasOpen = (await pinnedTabs(ctx)).some((tab) => tab.name === spare.name);
      await openProjectViaPlus(ctx, spare.name);
      await waitSessionTitles(ctx, 30);
      const other = await app.currentProjectName();
      // 标题栏显示的是显示名（可能是改过的自定义名，比如「默认空间」），清单里按名字对不上——两样都对一遍；
      // 不带运行器给的目录（那是开跑时那个项目的，现在当前项目已经换了）
      const encoded = (await currentProject({ app, page, state: {} }))?.encoded_name;
      if (!encoded) throw new Error(`项目清单里找不到当前项目「${other}」`);
      // 会话头只画会话号的前 8 位：找不到会话时标题和旁边那串都是这 8 位
      const dead = "e2e-stale-session-0000";
      const mark = dead.slice(0, 8);
      await page.evaluate(
        ({ encoded, dead }) => {
          const KEY = "jishu-titlebar-last-session";
          const map = JSON.parse(localStorage.getItem(KEY) || "{}");
          map[encoded] = { sessionId: dead, agentId: "jishu-self" };
          localStorage.setItem(KEY, JSON.stringify(map));
        },
        { encoded, dead },
      );
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.locator(".chat-sidebar").waitFor({ state: "visible", timeout: 60000 });
      await settleWorkspace(ctx);
      const readLast = () =>
        page.evaluate((encoded) => JSON.parse(localStorage.getItem("jishu-titlebar-last-session") || "{}")[encoded] ?? null, encoded);
      // 标签按它一直在的标记找，不按 draggable：标签一点成「当前」就不带 draggable 了，点下去那一下元素被重画，
      // 按 draggable 找会一直等到超时（其实已经切过去了）
      const tabOf = (name) =>
        page
          .locator("[data-project-tab]")
          .filter({ has: page.locator("span.truncate", { hasText: new RegExp("^" + escapeRegExp(name) + "$") }) })
          .first();
      const pageText = async () => (await page.locator("body").innerText()).replace(/\s+/g, " ");
      if ((await readLast())?.sessionId !== dead) throw new Error("本地存储里没写进那条失效记录");

      // 先回到原来的标签，再点它的标签：这一次点标签回落到那条记录
      await tabOf(from).click();
      await settleWorkspace(ctx);
      if ((await app.currentProjectName()) !== from) throw new Error(`点回「${from}」的标签以后当前项目不是它`);
      await tabOf(other).click();
      await waitSessionTitles(ctx, 30);
      await page.waitForTimeout(500);
      await ctx.shot("UL33-点标签以后");
      const landed = await app.currentProjectName();
      const text = await pageText();
      const stored = await readLast();

      // 再点一次（它已经是当前标签）：只是停在这个项目的新对话页
      await tabOf(other).click();
      await page.waitForTimeout(600);
      const textAgain = await pageText();
      if (!tabWasOpen) await closeProjectTab(ctx, other);

      const bad = [];
      if (landed !== other) bad.push(`点「${other}」的标签以后当前项目是「${landed}」`);
      if (text.includes(mark)) bad.push("页面上出现了那个不存在的会话号（进了一个空对话）");
      if (!/中构建什么|What should we build in/.test(text)) bad.push("没有落在新对话页（找不到那句标题）");
      if (textAgain.includes(mark)) bad.push("再点一次标签又出现了那个会话号");
      if (bad.length) throw new Error(bad.join("；"));
      return { 原来的标签: from, 点的是: other, 落在: "新对话页", 失效记录: stored?.sessionId === dead ? "还留着（允许）" : "没了" };
    },
  },
  {
    id: "UL-34",
    name: "会话头：「智能体 · 模型」和操作钮之间有一道分界线，两边各留出间距",
    feature: "会话页 · 会话头",
    steps: "打开一个会话 → 量会话头右半边：分界线在模型名（或智能体）之后、第一枚操作钮之前，1px 宽、16px 高；线到左边身份那段不少于 8px、到右边第一枚钮不少于 8px；分界线只画一条、不给读屏念",
    expect: "「谁在回答」（智能体 + 模型）和「操作钮」（悬浮 / 刷新 / 终端 / 重命名 / 插件动作）之间有一道竖线，两边各不少于 8px；线上下居中于那一排",
    needs: "none",
    // 判别线：没有分界线 / 线的位置不对（不在身份之后、操作钮之前）/ 线紧贴着哪一边（不到 8px）—— 会红
    run: async (ctx) => {
      const { page } = ctx;
      if (!(await openASession(ctx))) ctx.skip("当前项目一个标题唯一的会话都没有");
      await ctx.app.sleep(400);
      const m = await page.evaluate(() => {
        const divider = document.querySelector("[data-session-head-divider]");
        if (!divider) return null;
        const r = divider.getBoundingClientRect();
        const left = divider.previousElementSibling; // 模型名（第三方智能体没有模型清单时是智能体）
        const right = divider.nextElementSibling; // 第一枚操作钮
        const lr = left?.getBoundingClientRect();
        const rr = right?.getBoundingClientRect();
        const header = divider.closest("[data-session-title]")?.parentElement?.parentElement;
        const hr = header?.getBoundingClientRect();
        return {
          w: r.width,
          h: r.height,
          top: r.top,
          bottom: r.bottom,
          bg: getComputedStyle(divider).backgroundColor,
          gapLeft: lr ? r.left - lr.right : null,
          gapRight: rr ? rr.left - r.right : null,
          leftKind: left?.hasAttribute("data-active-model-label") ? "model" : left?.hasAttribute("data-handoff-switcher") ? "switcher" : (left?.tagName ?? null),
          rightTitle: right?.getAttribute("title"),
          headerCenter: hr ? (hr.top + hr.bottom) / 2 : null,
          dividers: document.querySelectorAll("[data-session-head-divider]").length,
          ariaHidden: divider.getAttribute("aria-hidden"),
        };
      });
      if (!m) throw new Error("会话头里没有分界线（data-session-head-divider）——结构变了，这条用例要跟着改");
      const bad = [];
      if (m.w < 0.6 || m.w > 1.1) bad.push(`分界线宽 ${m.w.toFixed(2)}px（应 1px）`);
      if (Math.abs(m.h - 16) > 1) bad.push(`分界线高 ${m.h.toFixed(1)}px（应 16）`);
      if (m.gapLeft === null || m.gapLeft < 8) bad.push(`分界线离左边的身份那段 ${m.gapLeft}px（应不少于 8）`);
      if (m.gapRight === null || m.gapRight < 8) bad.push(`分界线离右边第一枚操作钮 ${m.gapRight}px（应不少于 8）`);
      if (!["model", "switcher"].includes(m.leftKind)) bad.push(`分界线左边不是模型名 / 智能体（是 ${m.leftKind}）`);
      if (!m.rightTitle) bad.push("分界线右边不是操作钮（没有悬浮提示）");
      if (m.headerCenter !== null && Math.abs((m.top + m.bottom) / 2 - m.headerCenter) > 1) bad.push("分界线没有落在会话头那一排的正中");
      if (m.dividers !== 1) bad.push(`会话头里有 ${m.dividers} 道分界线（应 1 道）`);
      if (m.ariaHidden !== "true") bad.push("分界线没有对读屏隐藏");
      await ctx.shot("UL-34-会话头分界线");
      if (bad.length) throw new Error(bad.join("；"));
      return { 线: `${m.w.toFixed(2)}×${m.h.toFixed(1)}px`, 离左边: m.gapLeft, 离右边: m.gapRight, 左边是: m.leftKind, 右边是: m.rightTitle };
    },
  },
  {
    id: "UL-35",
    name: "设置页：标题栏不画项目标签；「返回」回哪去照来处——从会话工作区进来的写「返回工作区」、回会话工作区，从任务指挥台进来的写「返回任务指挥台」、回指挥台",
    feature: "设置页 / 标题栏 / 导航",
    steps: "会话工作区 → 点标题栏左上角的「设置」→ 看标题栏中间有没有项目标签和「+」、读返回钮上的字 → 点返回，看落点 → 进任务指挥台 → 点任务条上的齿轮（指挥台设置）→ 按 Esc 关掉弹窗 → 读返回钮上的字 → 点返回，看落点",
    expect: "设置页上标题栏中间没有项目标签、没有「+」；从会话工作区进来时返回钮写「返回工作区」，点了回会话工作区；从任务指挥台进来时写「返回任务指挥台」，点了回指挥台",
    needs: "none",
    restore: async (ctx) => {
      await ctx.page.keyboard.press("Escape").catch(() => {});
      await settleWorkspace(ctx).catch(() => {});
    },
    // 判别线：设置页上还有项目标签或「+」/ 从指挥台进来时返回钮还写「返回工作区」/ 点了返回没回到来处 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      const bad = [];
      const onSettings = async () =>
        page.evaluate(() => ({
          tabs: document.querySelectorAll("[data-tab-strip] > [data-project-tab]").length,
          strip: Boolean(document.querySelector("[data-tab-strip]")),
          plus: Boolean(document.querySelector("[data-tab-new]")),
          backLabel: document.querySelector("[data-manage-back]")?.textContent?.trim() ?? null,
          backTarget: document.querySelector("[data-manage-back]")?.getAttribute("data-back-target") ?? null,
        }));

      // 1) 从会话工作区进设置
      await settleWorkspace(ctx);
      await page.locator("[data-titlebar-left-full] [data-titlebar-settings]").click();
      await expect(page.locator("[data-manage-back]")).toBeVisible({ timeout: 8000 });
      await page.waitForTimeout(400);
      let s = await onSettings();
      if (s.strip || s.tabs > 0) bad.push(`设置页上标题栏还有项目标签（${s.tabs} 个）`);
      if (s.plus) bad.push("设置页上标题栏还有「+」");
      if (s.backLabel !== "返回工作区") bad.push(`从会话工作区进来的，返回钮写的是「${s.backLabel}」（应是 返回工作区）`);
      await ctx.shot("UL35-设置页-从会话工作区进");
      await page.locator("[data-manage-back]").click();
      await expect(ctx.app.composer()).toBeVisible({ timeout: 8000 });

      // 2) 从任务指挥台进设置（任务条上的齿轮 = 指挥台设置，落在插件中心那张卡的设置弹窗上）
      await page.locator('[data-workspace-entry="command-center"]').first().click();
      await page.locator('[data-page="command-center"]').first().waitFor({ state: "visible", timeout: 20000 });
      await page.waitForTimeout(1200);
      await page.locator("[data-board-settings-button]").click();
      await expect(page.locator('[role="dialog"][aria-modal="true"]')).toBeVisible({ timeout: 20000 });
      await page.keyboard.press("Escape");
      await expect(page.locator('[role="dialog"][aria-modal="true"]')).toBeHidden({ timeout: 8000 }).catch(() => {});
      await expect(page.locator("[data-manage-back]")).toBeVisible({ timeout: 8000 });
      await page.waitForTimeout(400);
      s = await onSettings();
      if (s.strip || s.tabs > 0) bad.push(`（指挥台进来）设置页上标题栏还有项目标签（${s.tabs} 个）`);
      if (s.plus) bad.push("（指挥台进来）设置页上标题栏还有「+」");
      if (s.backLabel !== "返回任务指挥台" || s.backTarget !== "command") bad.push(`从任务指挥台进来的，返回钮写的是「${s.backLabel}」（应是 返回任务指挥台）`);
      await ctx.shot("UL35-设置页-从指挥台进");
      await page.locator("[data-manage-back]").click();
      await expect(page.locator('[data-page="command-center"]')).toBeVisible({ timeout: 10000 });
      const landed = await page.locator('[data-page="command-center"]').count();
      if (!landed) bad.push("点了「返回任务指挥台」没有回到指挥台");

      if (bad.length) throw new Error(bad.join("；"));
      return { 标签数: s.tabs, 从会话工作区进: "返回工作区 → 回会话工作区", 从指挥台进: `${s.backLabel} → 回指挥台` };
    },
  },
];

/** 行为页上把「缓存保温」选成 mode 并点页头「保存」，等后端落盘、页面重读（下拉显示的就是 mode）。 */
async function chooseWarmingAndSave(ctx, mode) {
  const { page } = ctx;
  await openBehaviorPageOfJishu(ctx);
  const agentId = await manageAgentIdOf(ctx);
  await page.locator("#jishu-cache-warming").selectOption(mode);
  const save = page.getByRole("button", { name: "保存", exact: true }).first();
  await waitUntil(async () => save.isEnabled(), `页头「保存」能点（选了 ${mode} 之后）`, 8000);
  await save.click();
  await waitUntil(
    async () =>
      (await ctx.app.invoke("load_config", { agentId }))?.cacheWarming === mode &&
      (await page.locator("#jishu-cache-warming").inputValue()) === mode,
    `保温模式「${mode}」落盘并且页面重读到`,
    15000,
  );
}

function pxSafe(value) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : 99;
}

// 给别的场景包用的几块：进行为页、读当前智能体、等一个条件成立（notices 场景包从这里拿）。
export { manageAgentIdOf, openBehaviorPageOfJishu, waitUntil };
