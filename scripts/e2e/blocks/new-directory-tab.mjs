/**
 * 新目录的标签——「人主动添加的目录，一添加就算项目」（用例编号 R7-01 起）。
 *
 * 现状与根因（仓库需求文档的根因分析）：标签条只画「固定名单里、项目清单里找得到」的标签；新打开的目录原先要等
 * 第一句话落盘才进清单（内置智能体的添加动作只建会话目录、不写登记簿，清单也只认有会话的目录）——
 * 切走时它被固定进了名单、清单里却找不到，于是不画；没发消息点刷新 / 切智能体，当前项目还会被置空、
 * 弹回默认空间。修法在后端：添加即写登记簿 + 合并扫描给登记簿里目录还在的条目列出来（还没有会话也算）。
 *
 * 覆盖什么（验收标准逐条）：
 * - R7-01  「+」打开一个新目录、发一句话，不刷新不切智能体直接点别的标签 → 标签还在（#1·核心；要模型——
 *          发一句话用当时的默认模型，不切 flash；回合完没完不作判据，发出、会话落盘即够）；
 * - R7-02  同样操作、切走前点一次侧栏刷新 → 标签在（#2；要模型）；
 * - R7-03  进设置页手动刷新项目列表 → 标签在（#3 的手动刷新那半段，改前后都一样的对照；
 *          「重启」那半段由测试计划的重起点盖住，不在这条里做）；
 * - R7-04  打开新目录、还没发消息，点侧栏刷新 / 切一次智能体 → 还停在这个新目录里，不弹回默认空间（#4·核心；
 *          没有第二家已安装智能体时切智能体那一半如实跳过）；
 * - R7-05  打开新目录、没发消息就切走 → 回来还能回到这个目录（#5·核心）；
 * - R7-06  人点的关闭照旧（#6）：新目录标签上的关闭钮、右键「关闭其他」照常关得上；右键「关闭右侧」按
 *          设计口径（2026-12-26 用户裁定 D4：关闭右侧不含当前操作的标签）关掉右边固定名单里的标签，
 *          当前操作的标签保留、仍当前，左侧不动——没有任何自动清理。
 *
 * 公共前提：系统的「选择文件夹」窗口只有开发实例的进程能代答（积木只认它）——直启的包上
 * R7-01 ~ R7-06 都如实跳过（写明缘由）。测试打开的一次性目录（空目录，登记在手动添加清单里）
 * 留着不删；这一趟经标签条开过的标签收尾关掉、切回原来的项目。
 */
import { escapeRegExp } from "../lib-pw.mjs";
import {
  closeNativeFolderPicker,
  createDisposableProject,
  devInstanceRunning,
  listPlusProjects,
  pickFolderInNativeDialog,
  projectKnown,
  refreshProjects,
  settleWorkspace,
  waitSessionTitles,
} from "./common-v0100.mjs";

/** 一次性目录的路径归一（比路径用的写法）：正斜杠、小写、去尾斜杠。 */
const norm = (dir) => String(dir).replaceAll("\\", "/").toLowerCase().replace(/\/+$/, "");

/** 标签条上现在的样子：固定名单（原样）、画出来的标签（名字 + 路径 + 是不是当前）。 */
const tabSnapshot = (page) =>
  page.evaluate(() => ({
    pins: JSON.parse(localStorage.getItem("jishu-titlebar-pinned-projects") || "[]"),
    tabs: [...document.querySelectorAll("[data-project-tab]")].map((el) => ({
      name: (el.querySelector("span.truncate")?.textContent || "").trim(),
      dir: (el.getAttribute("title") || "").split("\n")[1] ?? "",
      current: !el.hasAttribute("draggable"),
    })),
  }));
const shownTabs = (snapshot) => snapshot.tabs.map((t) => (t.current ? "*" : "") + t.name).join("、");

/**
 * 经标题栏「+」→「打开新目录」打开一个目录（真实用户路径；系统的选择文件夹窗口用窗口消息代答）。
 * 登记完应用自己进到这个目录（新目录是当前项目）。返回 { name, dir }。
 */
async function openNewDirectoryViaPlus(ctx, dir, name) {
  const { page } = ctx;
  await page.locator("[data-tab-new]").first().click();
  const menu = page.locator("[data-tab-new-menu]").first();
  await menu.waitFor({ state: "visible", timeout: 8000 });
  await menu.locator("[data-tab-new-open-dir]").click();
  await pickFolderInNativeDialog(dir);
  await ctx.expect.poll(() => ctx.app.currentProjectName(), { timeout: 20000 }).toBe(name);
  await menu.waitFor({ state: "detached", timeout: 8000 }).catch(() => {});
  await waitSessionTitles(ctx, 30);
  return { name, dir };
}

/**
 * 备一个「可以切走的标签」：先在已打开的标签里找一个（不是当前项目）；没有就登记一个一次性项目。
 * 返回 { name, dir, wasOpen }。经「+」打开的项目由 openProjectViaPlus 记账（restore 统一关）。
 */
async function ensureSpareTab(ctx) {
  const { app } = ctx;
  const from = await app.currentProjectName();
  const listed = await listPlusProjects(ctx);
  const spare = listed.find((item) => item.name && item.name !== from);
  if (spare) {
    const { openProjectViaPlus } = await import("./common-v0100.mjs");
    const opened = await openProjectViaPlus(ctx, spare.name);
    return { name: opened.name, dir: opened.dir, wasOpen: opened.wasPinned };
  }
  const proj = createDisposableProject("e2e-r7-spare");
  const agents = (await app.invoke("agent_list_statuses").catch(() => [])) || [];
  const agentId = (await app.chatAgentId()) || agents[0]?.id;
  if (!agentId) ctx.skip("读不到当前智能体，登记不出备用的标签——这一条没量到");
  await app.invoke("add_project", { agentId, path: proj.dir });
  await refreshProjects(ctx);
  await waitSessionTitles(ctx, 30);
  const { openProjectViaPlus } = await import("./common-v0100.mjs");
  const opened = await openProjectViaPlus(ctx, proj.name);
  return { name: opened.name, dir: opened.dir, wasOpen: false };
}

/**
 * 本场景包的收尾：代答窗口没收掉就关掉；这一趟经「打开新目录」加的标签关掉；切回原来的项目。
 * 一次性目录与登记簿条目按约定留着不删（空目录，登记在手动添加清单里）。
 */
async function restoreAfterR7(ctx) {
  const notes = [];
  notes.push(await closeNativeFolderPicker());
  const saved = ctx.state.r7;
  ctx.state.r7 = null;
  if (!saved) return notes.filter(Boolean).join("；") || "不需要";
  await ctx.app.ensureWorkspace().catch(() => {});
  if ((await ctx.app.currentProjectName()) !== saved.fromName) {
    const back = ctx.page
      .locator("div[draggable][title]")
      .filter({ has: ctx.page.locator("span.truncate", { hasText: new RegExp("^" + escapeRegExp(saved.fromName) + "$") }) })
      .first();
    if (await back.count()) {
      await back.click();
      await waitSessionTitles(ctx, 30);
    } else {
      notes.push(`找不到原来的项目「${saved.fromName}」的标签，切不回去`);
    }
  }
  const closed = [];
  for (const dir of saved.openedDirs ?? []) {
    const tab = ctx.page
      .locator("[data-project-tab]")
      .filter({ has: ctx.page.locator("span.truncate", { hasText: new RegExp("^" + escapeRegExp(dir.name) + "$") }) });
    let n = await tab.count();
    for (let i = 0; i < 3 && n; i++) {
      await tab.first().hover();
      const close = tab.first().locator('button[title="关闭标签"]');
      if (await close.count()) {
        await close.first().click({ timeout: 5000 });
        closed.push(dir.name);
      }
      n = await tab.count();
    }
  }
  if (closed.length) notes.push(`关掉这一趟打开的标签：${closed.join("、")}`);
  if (saved.spareViaPlus) notes.push(saved.spareViaPlus);
  return notes.filter(Boolean).join("；") || "不需要";
}

/** 各条公用的开场：核对前提（开发实例在跑）、记运行前的项目与已开标签、备好一次性新目录。 */
async function begin(ctx) {
  const { app } = ctx;
  if (!(await devInstanceRunning())) {
    ctx.skip("系统的「选择文件夹」窗口只有开发实例的进程能代答——直启的包上这一条量不到");
  }
  await settleWorkspace(ctx);
  await app.closeGuideCards();
  const fromName = await app.currentProjectName();
  ctx.state.r7 = { fromName, openedDirs: [], spareViaPlus: null };
  const proj = createDisposableProject("e2e-r7-newdir");
  return { fromName, proj };
}

const R7_MESSAGE = "E2E R7 新目录登记核对：不要调用任何工具，只回复一个字：好";

/** 发一句话并等回合启动（发不出 / 20 秒不启动 → 如实跳过：模型不可用）。 */
async function sendFirstMessage(ctx) {
  await ctx.app.send(R7_MESSAGE);
  const started = await ctx.app.awaitTurnStart(20000, { text: R7_MESSAGE });
  if (!started) ctx.skip("消息发出后 20 秒内回合未启动——模型不可用，这一条没量到");
  return started;
}

export const newDirectoryTabCases = [
  {
    id: "R7-01",
    name: "新目录发一轮会话、不刷新不切智能体直接切走 → 标签还在（核心）",
    feature: "标题栏 · 项目标签栏（新目录的标签）",
    steps: "经「+」→「打开新目录」选一个一次性空目录（应用进到它）→ 再经「+」开一个别的项目的标签 → 在新目录里发一句话、等回合启动 → 不点刷新、不切智能体，直接点那个别的标签 → 看新目录的标签还在不在 → 点回它",
    expect: "切走以后新目录的标签还在标签条上（固定着、清单里找得到）；点回它还回到这个目录（改之前：标签不见）",
    needs: "model",
    timeoutMs: 420000,
    restore: restoreAfterR7,
    // 判别线：切走后新目录的标签不在了（清单里没有它）——会红。总则：「标签还在」不能靠「全部都画」，
    // 清单里没有的项目仍不画（R7 契约在前端单测里锁着）。
    run: async (ctx) => {
      const { page } = ctx;
      const { proj } = await begin(ctx);
      // 备一个可以切走的标签（先备标签再开新目录：新目录开完是当前项目，别把它顶掉）
      const spare = await ensureSpareTab(ctx);
      const fresh = await openNewDirectoryViaPlus(ctx, proj.dir, proj.name);
      ctx.state.r7.openedDirs.push(fresh);
      const landed = await tabSnapshot(page);
      if (!landed.tabs.some((t) => t.current && t.name === fresh.name)) {
        throw new Error(`打开新目录以后当前标签不是它（${shownTabs(landed)}）`);
      }
      await ctx.shot("R7-01-新目录开出来");
      // 发一句话（一轮会话），等回合启动；完没完不作判据——发出、落盘即够
      await sendFirstMessage(ctx);
      const idle = await ctx.app.waitIdle().then((r) => r.idle).catch(() => false);
      await ctx.shot("R7-01-发过话");
      // 切走：直接点别的标签
      await page
        .locator("div[data-project-tab][draggable]")
        .filter({ has: page.locator("span.truncate", { hasText: new RegExp("^" + escapeRegExp(spare.name) + "$") }) })
        .first()
        .click();
      await waitSessionTitles(ctx, 30);
      const after = await tabSnapshot(page);
      await ctx.shot("R7-01-切走以后");
      const stillThere = after.tabs.some((t) => t.name === fresh.name);
      // 点回它：还能回到这个目录
      let backOk = false;
      if (stillThere) {
        await page
          .locator("[data-project-tab]")
          .filter({ has: page.locator("span.truncate", { hasText: new RegExp("^" + escapeRegExp(fresh.name) + "$") }) })
          .first()
          .click();
        await waitSessionTitles(ctx, 30);
        backOk = (await ctx.app.currentProjectName()) === fresh.name;
      }
      if (!stillThere) throw new Error(`发过话切走以后新目录的标签不在了（标签：${shownTabs(after)}）`);
      if (!backOk) throw new Error(`点回新目录的标签没有回到它（当前：${await ctx.app.currentProjectName()}）`);
      return {
        新目录: fresh.name,
        发的一句话: R7_MESSAGE,
        回合等到了空闲: idle,
        切走以后: shownTabs(after),
        点回落在: await ctx.app.currentProjectName(),
        留下的: `一次性目录「${fresh.name}」（空目录，登记在手动添加清单里，留着不删）`,
      };
    },
  },
  {
    id: "R7-02",
    name: "同样操作、切走前点一次侧栏刷新 → 标签在",
    feature: "标题栏 · 项目标签栏（新目录的标签 / 刷新）",
    steps: "经「+」→「打开新目录」选一次性空目录 → 开一个别的项目的标签 → 在新目录里发一句话 → 点侧栏的刷新 → 还停在新目录 → 切到那个别的标签 → 看新目录的标签在不在",
    expect: "刷新以后还停在新目录里；切走以后它的标签在（这一条改之前也过——刷新会重扫清单；修后不刷新也在，见 R7-01）",
    needs: "model",
    timeoutMs: 420000,
    restore: restoreAfterR7,
    // 判别线：刷新把当前项目弹回默认空间 / 切走后标签不在——会红。
    run: async (ctx) => {
      const { page } = ctx;
      const { proj } = await begin(ctx);
      const spare = await ensureSpareTab(ctx);
      const fresh = await openNewDirectoryViaPlus(ctx, proj.dir, proj.name);
      ctx.state.r7.openedDirs.push(fresh);
      // 发一句话（同样操作含这一步）；完没完不作判据
      await sendFirstMessage(ctx);
      // 切走前点一次侧栏刷新（会话页侧栏动作行的「刷新」；它同时重扫项目清单）
      await page.locator('button[title="刷新列表"]').first().click({ timeout: 8000 });
      await ctx.app.sleep(1200);
      const afterRefresh = await ctx.app.currentProjectName();
      await ctx.shot("R7-02-刷新以后");
      if (afterRefresh !== fresh.name) {
        throw new Error(`点刷新以后不在新目录里了（当前：${afterRefresh}，应停在「${fresh.name}」）`);
      }
      await page
        .locator("div[data-project-tab][draggable]")
        .filter({ has: page.locator("span.truncate", { hasText: new RegExp("^" + escapeRegExp(spare.name) + "$") }) })
        .first()
        .click();
      await waitSessionTitles(ctx, 30);
      const after = await tabSnapshot(page);
      await ctx.shot("R7-02-切走以后");
      if (!after.tabs.some((t) => t.name === fresh.name)) {
        throw new Error(`刷新后切走，新目录的标签不在了（标签：${shownTabs(after)}）`);
      }
      return {
        新目录: fresh.name,
        刷新以后还停在: afterRefresh,
        切走以后: shownTabs(after),
      };
    },
  },
  {
    id: "R7-03",
    name: "手动刷新项目列表再回来，标签在（#3 的手动刷新那半段；重启那半段走测试计划的重起点）",
    feature: "标题栏 · 项目标签栏（对照：清单重扫）",
    steps: "经「+」→「打开新目录」选一次性空目录 → 切走（标签已在）→ 进设置页点「刷新项目」→ 回会话工作区 → 看新目录的标签在不在、「+」的清单里有没有它",
    expect: "刷新项目以后新目录还在清单里（「+」的清单里有它）、标签还在（改前后都一样——这一条对照「标签不见了的原因是清单没扫」；重启后标签还在由测试计划的重起分段盖住）",
    needs: "none",
    timeoutMs: 300000,
    restore: restoreAfterR7,
    // 判别线：手动刷新项目清单后新目录反而不在清单里 / 标签没了——会红。
    run: async (ctx) => {
      const { page } = ctx;
      const { proj } = await begin(ctx);
      const fresh = await openNewDirectoryViaPlus(ctx, proj.dir, proj.name);
      ctx.state.r7.openedDirs.push(fresh);
      // 切走（不切到别的标签的话，当前标签怎么都画，对照不了）：随便切到一个别的已开标签
      const tabs = await tabSnapshot(page);
      const other = tabs.tabs.find((t) => !t.current);
      if (!other) ctx.skip("没有别的已开标签可切——备一个：这一条没量到");
      await page
        .locator("div[data-project-tab][draggable]")
        .filter({ has: page.locator("span.truncate", { hasText: new RegExp("^" + escapeRegExp(other.name) + "$") }) })
        .first()
        .click();
      await waitSessionTitles(ctx, 30);
      // 进设置页手动刷新项目列表（真实用户路径）
      await refreshProjects(ctx);
      await ctx.app.ensureWorkspace();
      await waitSessionTitles(ctx, 30);
      const after = await tabSnapshot(page);
      const inPlus = (await listPlusProjects(ctx)).some((item) => norm(item.dir) === norm(fresh.dir));
      const known = await projectKnown(ctx, fresh.dir);
      await ctx.shot("R7-03-刷新项目以后");
      if (!known) throw new Error("手动刷新项目列表以后，新目录不在项目清单里");
      if (!inPlus) throw new Error("手动刷新项目列表以后，「+」的清单里没有新目录");
      if (!after.tabs.some((t) => t.name === fresh.name)) {
        throw new Error(`手动刷新项目列表以后，新目录的标签不在了（标签：${shownTabs(after)}）`);
      }
      return {
        新目录: fresh.name,
        在项目清单里: known,
        "在「+」的清单里": inPlus,
        标签在: true,
        重启那半段: "由测试计划的重起点盖住（重启后标签还在——固定名单持久 + 清单重扫仍列它）",
      };
    },
  },
  {
    id: "R7-04",
    name: "没发消息点刷新 / 切一次智能体 → 还停在新目录、不弹回默认空间（核心）",
    feature: "标题栏 · 项目标签栏（当前项目不从清单里掉）",
    steps: "经「+」→「打开新目录」选一次性空目录（不发消息）→ 点侧栏的刷新 → 看还停不停在新目录 → 再切一次智能体（有第二家已安装的才做，做完切回）→ 看还停不停在新目录",
    expect: "点刷新、切智能体以后都还停在这个新目录里（改之前：当前项目被置空、弹回默认空间）",
    needs: "none",
    timeoutMs: 300000,
    restore: restoreAfterR7,
    // 判别线：刷新 / 切智能体以后当前项目不是新目录（弹回默认空间）——会红。
    run: async (ctx) => {
      const { page } = ctx;
      const { proj } = await begin(ctx);
      const fresh = await openNewDirectoryViaPlus(ctx, proj.dir, proj.name);
      ctx.state.r7.openedDirs.push(fresh);
      // 半段一：点侧栏刷新
      await page.locator('button[title="刷新列表"]').first().click({ timeout: 8000 });
      await ctx.app.sleep(1200);
      const afterRefresh = await ctx.app.currentProjectName();
      await ctx.shot("R7-04-刷新以后");
      if (afterRefresh !== fresh.name) {
        throw new Error(`点刷新以后不在新目录里了（当前：${afterRefresh}，应停在「${fresh.name}」）`);
      }
      // 半段二：切一次智能体（需要第二家已安装的；没有就如实跳过这一半）
      let agentHalf = "没量到：只有内置智能体可用";
      const agents = (await ctx.app.invoke("agent_list_statuses").catch(() => [])) || [];
      const current = await ctx.app.chatAgentId();
      const other = agents.find((a) => a.id !== current && a.health?.installed);
      if (other) {
        const switcher = page.locator(`button[data-agent-switcher="${current}"]`).first();
        await switcher.click({ timeout: 8000 });
        const option = page.locator(`button[data-agent-switcher-option="${other.id}"]`);
        await option.first().click({ timeout: 8000 });
        await ctx.expect.poll(() => ctx.app.chatAgentId(), { timeout: 8000 }).toBe(other.id);
        await ctx.app.sleep(1500);
        const afterSwitch = await ctx.app.currentProjectName();
        await ctx.shot("R7-04-切智能体以后");
        if (afterSwitch !== fresh.name) {
          throw new Error(`切了智能体以后不在新目录里了（当前：${afterSwitch}，应停在「${fresh.name}」）`);
        }
        ctx.state.r7.agentToRestore = current;
        // 切回原智能体（收尾口径，放回原样）
        await page.locator(`button[data-agent-switcher="${other.id}"]`).first().click({ timeout: 8000 });
        await page.locator(`button[data-agent-switcher-option="${current}"]`).first().click({ timeout: 8000 });
        await ctx.expect.poll(() => ctx.app.chatAgentId(), { timeout: 8000 }).toBe(current);
        agentHalf = `切到「${other.id}」再切回，都停在新目录`;
      }
      return {
        新目录: fresh.name,
        刷新以后还停在: afterRefresh,
        切智能体: agentHalf,
      };
    },
  },
  {
    id: "R7-05",
    name: "没发消息就切走 → 回来还能回到这个目录（核心）",
    feature: "标题栏 · 项目标签栏（空目录的标签切走切回）",
    steps: "经「+」→「打开新目录」选一次性空目录（不发消息）→ 开一个别的项目的标签 → 点那个标签切走 → 看新目录的标签在不在 → 点回它 → 看落点",
    expect: "切走以后新目录的标签在（清单把还没有会话的它列出来了）；点回它还回到这个目录（改之前：标签不见，回不去）",
    needs: "none",
    timeoutMs: 300000,
    restore: restoreAfterR7,
    // 判别线：切走后标签不在（清单漏了还没有会话的登记目录）——会红。
    run: async (ctx) => {
      const { page } = ctx;
      const { proj } = await begin(ctx);
      const spare = await ensureSpareTab(ctx);
      const fresh = await openNewDirectoryViaPlus(ctx, proj.dir, proj.name);
      ctx.state.r7.openedDirs.push(fresh);
      await page
        .locator("div[data-project-tab][draggable]")
        .filter({ has: page.locator("span.truncate", { hasText: new RegExp("^" + escapeRegExp(spare.name) + "$") }) })
        .first()
        .click();
      await waitSessionTitles(ctx, 30);
      const after = await tabSnapshot(page);
      await ctx.shot("R7-05-切走以后");
      if (!after.tabs.some((t) => t.name === fresh.name)) {
        throw new Error(`没发消息切走，新目录的标签不在了（标签：${shownTabs(after)}）`);
      }
      await page
        .locator("[data-project-tab]")
        .filter({ has: page.locator("span.truncate", { hasText: new RegExp("^" + escapeRegExp(fresh.name) + "$") }) })
        .first()
        .click();
      await waitSessionTitles(ctx, 30);
      const landed = await ctx.app.currentProjectName();
      if (landed !== fresh.name) throw new Error(`点回新目录的标签没有回到它（当前：${landed}）`);
      return {
        新目录: fresh.name,
        切走以后: shownTabs(after),
        点回落在: landed,
        发没发消息: "没发——清单给登记簿里还没有会话的目录列条目（做法第 2 条）",
      };
    },
  },
  {
    id: "R7-06",
    name: "人点的关闭照旧：新目录标签的关闭钮、右键「关闭其他」「关闭右侧」照常（没有任何自动清理）",
    feature: "标题栏 · 项目标签栏（人点的关闭）",
    steps: "备两个标签（原项目 + 一个别的项目）→ 经「+」→「打开新目录」开一次性空目录（当前）→ 点当前标签的关闭钮（落到左边打得开的标签）→ 右键剩下的固定标签点「关闭其他」→ 再备一个固定标签 → 经「+」→「打开新目录」再开一次（当前、排在最右）→ 右键最左边的标签点「关闭右侧」→ 看每一步关掉的标签和落点（当前操作的标签应保留）",
    expect: "三种人点的关闭都照旧、落点按既有规则（关闭钮落到旁边打得开的标签；关闭其他只留被右键的那个；关闭右侧关掉右边固定名单里的标签、不包含当前操作的标签——2026-12-26 用户裁定 D4：当前操作的标签保留、其右侧全部关闭、左侧不动）——没有谁替人自动关标签",
    needs: "none",
    timeoutMs: 420000,
    restore: restoreAfterR7,
    // 判别线：关闭钮点不动 / 关闭其他没关干净 / 关闭右侧没关掉右边固定名单里的标签、或把当前操作的标签关了 / 落点不在被关标签的既有邻居上——会红。
    run: async (ctx) => {
      const { page } = ctx;
      const { proj } = await begin(ctx);
      const spare = await ensureSpareTab(ctx);
      const fresh = await openNewDirectoryViaPlus(ctx, proj.dir, proj.name);
      ctx.state.r7.openedDirs.push(fresh);
      const opened = () => tabSnapshot(page);

      // ① 关闭钮（当前标签）：新目录是当前标签，旁边有打得开的 → 有关闭钮，点了关上、落到旁边
      const closeBtn = page.locator('[data-project-tab]:not([draggable]) button[title="关闭当前项目"]');
      if (!(await closeBtn.count())) throw new Error("当前标签（新目录）上没有关闭钮——旁边明明有打得开的标签");
      await closeBtn.first().click();
      await waitSessionTitles(ctx, 30);
      const afterClose = await opened();
      if (afterClose.tabs.some((t) => t.name === fresh.name)) {
        throw new Error(`点了关闭钮，新目录的标签还在（标签：${shownTabs(afterClose)}）`);
      }
      const landedAfterClose = await ctx.app.currentProjectName();
      await ctx.shot("R7-06-关闭钮以后");
      if (![spare.name, ctx.state.r7.fromName].includes(landedAfterClose)) {
        throw new Error(`点了关闭钮落到了「${landedAfterClose}」，应落到旁边打得开的标签`);
      }

      // ② 关闭其他：右键剩下的固定标签之一，只留它
      const keepName = landedAfterClose;
      const otherFixed = afterClose.tabs.find((t) => t.name !== keepName);
      if (otherFixed) {
        await page
          .locator("div[data-project-tab]")
          .filter({ has: page.locator("span.truncate", { hasText: new RegExp("^" + escapeRegExp(otherFixed.name) + "$") }) })
          .first()
          .click({ button: "right" });
        await page.locator("[data-tab-menu-close-others]").first().click({ timeout: 8000 });
        await waitSessionTitles(ctx, 30);
        const afterOthers = await opened();
        await ctx.shot("R7-06-关闭其他以后");
        // 关闭其他保留的是被右键的那个（otherFixed）；当前被关时落到它（确认 36）
        if (
          afterOthers.tabs.length !== 1 ||
          !afterOthers.tabs[0].current ||
          afterOthers.tabs[0].name !== otherFixed.name
        ) {
          throw new Error(
            `「关闭其他」没关干净（标签：${shownTabs(afterOthers)}，应只剩被右键的「${otherFixed.name}」）`,
          );
        }
      }

      // ③ 关闭右侧（判据按 2026-12-26 用户裁定 D4 对齐设计：关闭右侧不含当前操作的标签）——
      // 再备一个固定标签 + 开一次新目录（当前、排在最右），右键最左边的标签点「关闭右侧」：
      // 关掉的是被右键者右边固定名单里的标签；当前操作的标签（新目录、非固定）保留且仍当前；左侧不动。
      await ensureSpareTab(ctx); // ② 的「关闭其他」把备用标签关掉了，重备一个（被右键者右边要有可关的固定标签）
      const fresh2 = await openNewDirectoryViaPlus(ctx, proj.dir, proj.name);
      ctx.state.r7.openedDirs.push({ ...fresh2, name: `${fresh2.name}（第二次）` });
      const beforeRight = await opened();
      const leftmost = beforeRight.tabs[0];
      const midPinned = beforeRight.tabs.slice(1, -1).map((t) => t.name); // 被右键者与当前标签之间的固定标签（应被关）
      await page
        .locator("[data-project-tab]")
        .filter({ has: page.locator("span.truncate", { hasText: new RegExp("^" + escapeRegExp(leftmost.name) + "$") }) })
        .first()
        .click({ button: "right" });
      await page.locator("[data-tab-menu-close-right]").first().click({ timeout: 8000 });
      await waitSessionTitles(ctx, 30);
      const afterRight = await opened();
      await ctx.shot("R7-06-关闭右侧以后");
      // 当前操作的标签保留：新目录标签（非固定、当前）还在、仍当前——D4：关闭右侧肯定不包含当前操作的标签
      if (!afterRight.tabs.some((t) => t.name === fresh2.name && t.current)) {
        throw new Error(`「关闭右侧」把当前操作的标签关掉了 / 不再当前（标签：${shownTabs(afterRight)}）`);
      }
      // 其右侧全部关闭：被右键者与当前标签之间的固定标签全部关掉
      const survivedMid = afterRight.tabs.filter((t) => midPinned.includes(t.name));
      if (survivedMid.length) {
        throw new Error(
          `「关闭右侧」没把右边固定名单里的标签关掉（残留：${survivedMid.map((t) => t.name).join("、")}，标签：${shownTabs(afterRight)}）`,
        );
      }
      // 左侧不动：被右键的最左标签还在最左
      if (afterRight.tabs[0]?.name !== leftmost.name) {
        throw new Error(`「关闭右侧」以后被右键的标签不在最左了（标签：${shownTabs(afterRight)}）`);
      }
      return {
        关闭钮: `新目录「${fresh.name}」关掉，落在「${landedAfterClose}」`,
        关闭其他: otherFixed ? `只留「${keepName}」` : "没有别的标签可关（跳过这一半核对）",
        关闭右侧: `右边的固定标签（${midPinned.join("、") || "无（当前标签右边没有固定标签）"}）关掉；当前操作的标签「${fresh2.name}」保留、仍当前；左侧（「${leftmost.name}」）不动——判据按 D4 裁决对齐设计（不含当前标签）`,
        留下的: `一次性目录「${fresh.name}」（空目录，登记在手动添加清单里，留着不删）`,
      };
    },
  },
];
