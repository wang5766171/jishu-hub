/**
 * 记忆页「项目记忆」分区的真实路径：页签里的「添加项目记忆」入口、选项目视图、
 * 选完落新建态、保存落那个项目名下，以及「项目记忆在对话里照常被带上」。
 *
 * 界面定位全部走这一片自己的 data 标记与文案：
 * - 入口 `[data-memory-project-add]`（「添加项目记忆」）；选项目视图的行 `[data-memory-project-pick="<项目路径>"]`，
 *   取消 `[data-memory-project-pick-cancel]`；搜索框 `[data-memory-project-search]`、搜不到的说明
 *   `[data-memory-project-search-none]`；有记忆的项目行 `[data-memory-project-row="<路径>"]`；
 * - 选完落进 `[data-memory-project-view="<路径>"]`，里面是 `[data-memory-manager="project"]`（新建态 = `[data-memory-editor]` 直接可见）；
 * - 退回清单 `[data-memory-back-to-projects]`；空态 `[data-memory-project-empty]`。
 *
 * 纪律：测试记忆的文件名带 e2e 前缀 + 随机数，restore 里经界面删掉；测试会话也经界面删掉；
 * 不碰真实记忆里任何不是自己建的条目。
 */
import { expect } from "../lib-pw.mjs";
import {
  settleWorkspace,
  currentProject,
  fullIdOf,
  deleteOwnSession,
  openManage,
  manageMenu,
  twoStep,
  createDisposableProject,
  registerDisposableProject,
} from "./common-v0100.mjs";

const nonce = () => String(Date.now()).slice(-6);

/** 管理页 → 记忆与进化。 */
async function openEvolve(ctx) {
  await openManage(ctx);
  await manageMenu(ctx.page).getByRole("button", { name: "记忆与进化", exact: true }).click();
  await expect(ctx.page.locator('[data-memory-manager="global"]')).toBeVisible({ timeout: 10000 });
}

/** 记忆页的项目分区容器。 */
const projectSection = (ctx) => ctx.page.locator("[data-memory-project-list], [data-memory-project-view]").first();

/** 确保停在项目分区（从别的页签回来时先点「项目记忆」页签）。 */
async function ensureProjectSection(ctx) {
  if (!(await projectSection(ctx).count())) {
    await ctx.page.locator('[data-memory-evolve-page] [role="tab"]').filter({ hasText: "项目记忆" }).first().click();
  }
  await expect(projectSection(ctx)).toBeVisible({ timeout: 8000 });
}

/**
 * 经「添加项目记忆」入口给一个项目加一条记忆：入口 → 选项目行 → 新建态编辑器 →
 * 填四项 → 保存 → 等列表出现这一行。返回 { file }。
 */
async function addProjectMemoryViaEntry(ctx, projectPath, { file, summary, tags, content }) {
  const { page } = ctx;
  await ensureProjectSection(ctx);
  await page.locator("[data-memory-project-add]").click();
  await expect(page.getByText("选一个项目，给它添加项目记忆。")).toBeVisible({ timeout: 8000 });
  const row = page.locator(`[data-memory-project-pick="${cssEscape(projectPath)}"]`);
  await expect(row).toBeVisible({ timeout: 8000 });
  await ctx.shot("MP-选项目视图");
  await row.click();
  await expect(page.locator(`[data-memory-project-view="${cssEscape(projectPath)}"]`)).toBeVisible({ timeout: 8000 });
  const m = page.locator('[data-memory-manager="project"]');
  await expect(m).toBeVisible({ timeout: 8000 });
  // 选完直接落新建态：编辑器不用再点「添加」就在
  const ed = m.locator("[data-memory-editor]");
  await expect(ed).toBeVisible({ timeout: 8000 });
  await ed.getByLabel("文件名", { exact: true }).fill(file);
  await ed.getByLabel("标签", { exact: true }).fill(tags);
  await ed.getByLabel("摘要", { exact: true }).fill(summary);
  await ed.getByLabel("内容", { exact: true }).fill(content);
  await ed.getByRole("button", { name: "保存", exact: true }).click();
  await expect(m.locator(`[data-memory-row="${cssEscape(file)}"]`)).toBeVisible({ timeout: 10000 });
  // projectPath 必须一起登记：restore 按它回到那个项目做删除；只记 file 的话 restore 会静默跳过、记忆残留
  (ctx.state.mpMemories ??= []).push({ scope: "project", projectPath, file });
  return { file };
}

/** 经界面删掉一条项目记忆（停在项目视图里做两段式删除）。 */
async function deleteProjectMemory(ctx, projectPath, file) {
  const { page } = ctx;
  await ensureProjectSection(ctx);
  if (!(await page.locator(`[data-memory-project-view="${cssEscape(projectPath)}"]`).count())) {
    const row = page.locator(`[data-memory-project-row="${cssEscape(projectPath)}"]`);
    if (!(await row.count())) return `项目行不在清单里（${projectPath}）`;
    await row.click();
    await expect(page.locator(`[data-memory-project-view="${cssEscape(projectPath)}"]`)).toBeVisible({ timeout: 8000 });
  }
  const m = page.locator('[data-memory-manager="project"]');
  const rowLoc = m.locator(`[data-memory-row="${cssEscape(file)}"]`);
  if (!(await rowLoc.count())) return "这条记忆已经不在";
  await rowLoc.click();
  const ed = m.locator(`[data-memory-editor="${cssEscape(file)}"]`);
  await expect(ed.getByLabel("内容", { exact: true })).toBeEnabled({ timeout: 8000 });
  await twoStep(ed, "删除", "再点一次确认删除");
  await expect(rowLoc).toHaveCount(0, { timeout: 10000 });
  ctx.state.mpMemories = (ctx.state.mpMemories || []).filter((m2) => m2.file !== file);
  return "已删除";
}

/** 用真实命令登记一个新的一次性项目（会话记录落在它名下）。登记不了（没有命令行 / 模型不可用）→ ctx.skip。 */
async function registerFreshProject(ctx, prefix) {
  const proj = createDisposableProject(prefix);
  (ctx.state.ccProjects ??= []).push(proj);
  await registerDisposableProject(ctx, proj, { what: "选项目视图的真实路径用例" });
  return proj;
}

/** 等选项目视图的行数和后端项目清单对上（进视图时会重读一次，要等一等）。返回后端清单。 */
async function waitPickListSettled(ctx, timeout = 20000) {
  let backend = [];
  await expect
    .poll(
      async () => {
        backend = await ctx.app.invoke("scan_projects").catch(() => []);
        const ui = await ctx.page.locator("[data-memory-project-pick]").count();
        return ui - backend.length;
      },
      { timeout },
    )
    .toBe(0);
  return backend;
}

/** restore：删掉本文件建的测试记忆与测试会话（删不掉的如实列出来）。 */
async function mpRestore(ctx) {
  const notes = [];
  for (const mem of ctx.state.mpMemories || []) {
    try {
      if (mem.projectPath) notes.push(`记忆 ${mem.file}：${await deleteProjectMemory(ctx, mem.projectPath, mem.file)}`);
    } catch (e) {
      notes.push(`记忆 ${mem.file} 没删掉：${String(e?.message ?? e).split("\n")[0]}`);
    }
  }
  ctx.state.mpMemories = [];
  for (const id of ctx.state.mpSessions || []) {
    try {
      const r = await deleteOwnSession(ctx, id);
      if (!r.deleted) notes.push(`会话 ${id.slice(0, 8)}：${r.note}`);
    } catch (e) {
      notes.push(`会话 ${id.slice(0, 8)}：${String(e?.message ?? e).split("\n")[0]}`);
    }
  }
  ctx.state.mpSessions = [];
  return notes.length ? notes.join("；") : "测试记忆与测试会话已清干净";
}

/** 属性选择器里的值加引号后只需转义反斜杠与引号。 */
const cssEscape = (value) =>
  String(value).split(String.fromCharCode(92)).join(String.fromCharCode(92) + String.fromCharCode(92)).split(String.fromCharCode(34)).join(String.fromCharCode(92) + String.fromCharCode(34));

/** 新会话里发一句话并等回合结束（模型不可用就跳过）；会话记进 ctx.state.mpSessions。 */
async function chat(ctx, text, { budget = 240000 } = {}) {
  const { app } = ctx;
  await settleWorkspace(ctx);
  await app.newConversation();
  ctx.since = Date.now();
  await app.send(text);
  if (!(await app.awaitTurnStart(30000))) ctx.skip(`模型不可用：消息发出后 30 秒内回合未启动（${text.slice(0, 16)}…）`);
  const turn = await app.waitTurn({ budgetMs: budget });
  const idle = await app.waitIdle(4000, budget);
  if (!turn.done || !idle.idle) throw new Error("回合没有在时限内结束");
  let head = await app.sessionHeader();
  if (head && head.id.startsWith('pending')) {
    await app.waitSessionResolved(15000);
    head = await app.sessionHeader();
  }
  const fullId = head ? ((await fullIdOf(ctx, head.id)) ?? null) : null;
  if (fullId) (ctx.state.mpSessions ??= []).push(fullId);
  return { head, fullId };
}

export const memoryProjectCases = [
  {
    id: "MP-1",
    name: "页内选项目添加一条项目记忆，对话里照常带上",
    feature: "记忆与进化 · 项目记忆",
    steps: "当前项目里：记忆与进化 → 点「添加项目记忆」→ 选项目清单里点当前项目（直接落新建态）→ 填文件名 / 摘要 / 内容（带一个暗号）→ 保存 → 退回清单 → 新会话问「项目暗号是什么」→ 读会话落盘",
    expect: "选完项目直接落新建态编辑器；保存后这条在该项目的记忆清单里、退回清单能看到这个项目带着条数；智能体答得出暗号（回复里出现暗号）",
    needs: "model",
    timeoutMs: 480000,
    restore: mpRestore,
    // 判别线：选完项目没有直接落新建态 / 保存后行不在 / 退回清单看不到这个项目 / 助手答不出暗号 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      const project = await currentProject(ctx);
      if (!project) ctx.skip("读不到当前项目（scan_projects 里没有当前项目）");
      const n = nonce();
      const codeword = `E2E项目暗号${n}`;
      const file = `e2e-项目暗号-${n}.md`;
      await openEvolve(ctx);
      await ensureProjectSection(ctx);
      await addProjectMemoryViaEntry(ctx, project.path, {
        file,
        summary: `项目暗号记录（自动化测试放的）：这个项目的部署暗号是 ${codeword}`,
        tags: "e2e",
        content: `这个项目的部署暗号是 ${codeword}。只写给自动化测试用。`,
      });
      await ctx.shot("MP-保存后");
      // 退回清单：这个项目带着条数出现
      await page.locator("[data-memory-back-to-projects]").click();
      const listed = page.locator(`[data-memory-project-row="${cssEscape(project.path)}"]`);
      await expect(listed).toBeVisible({ timeout: 8000 });
      const rowText = ((await listed.textContent()) || "").replace(/\s+/g, "");
      // 验收要的是「这个项目带着条数出现」（≥1）：清单里可能还有前面轮次没删净的测试记忆，不要求恰 1 条
      const count = /(\d+)条/.exec(rowText);
      if (!count || Number(count[1]) < 1) throw new Error(`退回清单后项目行上没看到「N 条」：${JSON.stringify(rowText)}`);
      // 同一个项目里新会话问暗号
      const { fullId } = await chat(ctx, `E2E项目记忆${n} 这个项目的部署暗号是什么？先查项目记忆再回答暗号本身，不要解释。`);
      const truth = await ctx.truth(ctx.since, [codeword]);
      await ctx.shot("MP-对话带上了");
      const firstUser = truth?.rawUsers?.[0] ?? "";
      if (!truth.found[codeword].assistant) {
        throw new Error(`助手没有答出暗号 ${codeword}：${JSON.stringify(truth.assistants.slice(-2))}`);
      }
      // 记录这条记忆是从注入块直接带的、还是智能体自己去读的（两种都算「带上了」，来源写进事实）
      const carriedInGuide = firstUser.includes(file) || firstUser.includes(codeword);
      if (!carriedInGuide && !truth.tools.length) {
        throw new Error(`首条用户消息里没有这条记忆的概览条目、助手也没有调用任何工具——这条项目记忆没被带上（首条消息前 160 字：${JSON.stringify(firstUser.slice(0, 160))}）`);
      }
      await page.evaluate(() => {}).catch(() => {});
      return {
        项目: project.name,
        会话: fullId?.slice(0, 8) ?? null,
        注入块直接带: carriedInGuide,
        靠工具读到: truth.tools.length > 0,
        答出暗号: true,
        退回清单行: rowText.slice(0, 12),
      };
    },
  },
  {
    id: "MP-2",
    name: "入口与选项目视图（全部已有项目都在、不能在这里新建项目、原有路径不落新建态）",
    feature: "记忆与进化 · 项目记忆",
    steps: "先用命令行往一个新目录里发一条话（登记它）→ 记忆与进化 → 读「添加项目记忆」入口 → 点开选项目视图：刚登记的那个在清单里、拿后端项目清单对行数、看还没有记忆的项目行写什么、确认没有「新建」入口 → 取消回清单 → 从清单点进一个有记忆的项目（原有路径）→ 看编辑器是不是新建态 → 退回",
    expect: "入口在页签里；选项目视图的行 = 后端项目清单全量（含命令行刚登记的、还没有记忆的，行上写「还没有记忆」）；没有「新建项目」之类的入口；取消回清单；从清单点进已有项目的项目（原有路径）不自动落新建态",
    needs: "model",
    timeoutMs: 360000,
    restore: mpRestore,
    // 判别线：入口不在 / 命令行刚登记的不在清单里 / 选项目清单和后端清单对不上 / 出现「新建」入口 / 原有路径自动落新建态 —— 会红
    run: async (ctx) => {
      const { page, app } = ctx;
      // 先用命令行登记一个新的：进选项目视图时它必须已经在清单里（界面手里那份清单不能是旧的）
      const fresh = await registerFreshProject(ctx, "e2e-mp2-");
      await openEvolve(ctx);
      await ensureProjectSection(ctx);
      await expect(page.locator("[data-memory-project-add]")).toBeVisible({ timeout: 8000 });
      await page.locator("[data-memory-project-add]").click();
      await expect(page.getByText("选一个项目，给它添加项目记忆。")).toBeVisible({ timeout: 8000 });
      const freshRow = page.locator(`[data-memory-project-pick="${cssEscape(fresh.dir)}"]`);
      await expect(freshRow, { message: "命令行刚登记的项目不在选项目视图里" }).toBeVisible({ timeout: 15000 });
      // 清单刚换过会重问一次各项目的条数（那一下清单短暂换成「加载中」）：等行数和后端对上再逐条比
      const backend = await waitPickListSettled(ctx);
      await expect(freshRow).toBeVisible({ timeout: 8000 });
      if (!Array.isArray(backend) || !backend.length) ctx.skip("后端项目清单读不到或为空，选项目视图没得对");
      const uiPaths = await page.evaluate(() =>
        [...document.querySelectorAll("[data-memory-project-pick]")].map((el) => el.getAttribute("data-memory-project-pick")),
      );
      const norm = (p) => String(p ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
      const backendPaths = backend.map((p) => norm(p.path));
      const missing = backendPaths.filter((p) => !uiPaths.map(norm).includes(p));
      if (missing.length) throw new Error(`选项目视图少了 ${missing.length} 个项目：${JSON.stringify(missing.slice(0, 4))}`);
      if (uiPaths.length !== backendPaths.length) throw new Error(`选项目视图行数（${uiPaths.length}）和后端清单（${backendPaths.length}）不一致`);
      // 还没有记忆的项目：行上写「还没有记忆」
      const counts = await app
        .invoke("memory_project_counts", { paths: backend.map((p) => p.path) })
        .catch(() => null);
      const noMemory = Array.isArray(counts)
        ? counts.filter((c) => (c.count ?? 0) === 0).map((c) => norm(c.path))
        : [];
      const rowTexts = await page.evaluate(() =>
        [...document.querySelectorAll("[data-memory-project-pick]")].map((el) => ({
          path: el.getAttribute("data-memory-project-pick"),
          text: (el.textContent || "").replace(/\s+/g, " ").trim(),
        })),
      );
      const badEmpty = rowTexts.filter(
        (r) => noMemory.map(norm).includes(norm(r.path)) && !r.text.includes("还没有记忆"),
      );
      if (Array.isArray(counts) && badEmpty.length) {
        throw new Error(`还没有记忆的项目行上没写「还没有记忆」：${JSON.stringify(badEmpty.slice(0, 3))}`);
      }
      // 不能在这里新建项目
      const createButtons = await page.getByRole("button", { name: /新建/ }).count();
      if (createButtons) throw new Error(`选项目视图里出现了「新建」类入口 ${createButtons} 个`);
      await ctx.shot("MP-选项目视图全量");
      // 取消回清单
      await page.locator("[data-memory-project-pick-cancel]").click();
      await expect(page.locator("[data-memory-project-add]")).toBeVisible({ timeout: 8000 });
      // 原有路径（从清单点进已有记忆的项目）不落新建态
      const withMemoryRow = page.locator("[data-memory-project-row]").first();
      let originalPathNote = "清单里没有有记忆的项目，原有路径这半没走到（前提不成立，不算失败）";
      if (await withMemoryRow.count()) {
        const rowPath = await withMemoryRow.getAttribute("data-memory-project-row");
        await withMemoryRow.click();
        await expect(page.locator(`[data-memory-project-view="${cssEscape(rowPath)}"]`)).toBeVisible({ timeout: 8000 });
        const editorCount = await page.locator('[data-memory-manager="project"] [data-memory-editor]').count();
        if (editorCount) throw new Error("从清单点进项目（原有路径）直接落了新建态编辑器");
        await page.locator("[data-memory-back-to-projects]").click();
        originalPathNote = rowPath;
      }
      await ctx.shot("MP-入口与选项目");
      return { 后端项目数: backendPaths.length, 视图行数: uiPaths.length, 还没记忆的行核对: noMemory.length, 原有路径落点: originalPathNote };
    },
  },
  {
    id: "MP-3",
    name: "选项目视图开着的时候命令行又登记了一个项目：不重开视图，它自己出现在清单里",
    feature: "记忆与进化 · 项目记忆",
    steps: "记忆与进化 → 项目记忆 → 点「添加项目记忆」（视图开着）→ 等清单和后端对上 → 命令行往一个新目录里发一条话（不碰界面）→ 等清单里出现它 → 点它",
    expect: "新项目那一行自己出现（视图订阅了「项目可能变了」）；搜索框没被动过、还是空的；点它落进那个项目的新建态编辑器",
    needs: "model",
    timeoutMs: 360000,
    restore: mpRestore,
    // 判别线：登记完了清单里一直不出现（视图没订阅到）—— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await openEvolve(ctx);
      await ensureProjectSection(ctx);
      await page.locator("[data-memory-project-add]").click();
      await expect(page.getByText("选一个项目，给它添加项目记忆。")).toBeVisible({ timeout: 8000 });
      await waitPickListSettled(ctx);
      // 不碰界面：命令行登记一个新项目
      const fresh = await registerFreshProject(ctx, "e2e-mp3-");
      const row = page.locator(`[data-memory-project-pick="${cssEscape(fresh.dir)}"]`);
      await expect(row, { message: "视图开着时命令行登记的项目没有自己出现" }).toBeVisible({ timeout: 20000 });
      expect(await page.locator("[data-memory-project-search]").inputValue(), "搜索框不该被动过").toBe("");
      await ctx.shot("MP-视图开着时登记的项目自己出现");
      await row.click();
      await expect(page.locator(`[data-memory-project-view="${cssEscape(fresh.dir)}"]`)).toBeVisible({ timeout: 8000 });
      await expect(page.locator('[data-memory-manager="project"] [data-memory-editor]')).toBeVisible({ timeout: 8000 });
      return { 新项目: fresh.name };
    },
  },
  {
    id: "MP-4",
    name: "选项目视图能搜：按名称或路径、不分大小写；搜不到有说明；清空回全部",
    feature: "记忆与进化 · 项目记忆",
    steps: "点「添加项目记忆」→ 进视图就能直接打字 → 打一个项目名的末尾几个字 → 打它路径末段的英文大写 → 打一串不存在的 → 清空 → 取消",
    expect: "搜索框自动聚焦；每次清单里只剩匹配的行（名称或完整路径命中，大小写、斜杠写法不算）；那个项目在结果里；搜不到时写「没有匹配的项目」；清空回全部；取消回清单",
    needs: "none",
    timeoutMs: 180000,
    restore: mpRestore,
    // 判别线：没有搜索框 / 没聚焦 / 结果里混进不匹配的行 / 目标项目搜不到 / 搜不到没有说明 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await openEvolve(ctx);
      await ensureProjectSection(ctx);
      await page.locator("[data-memory-project-add]").click();
      const search = page.locator("[data-memory-project-search]");
      await expect(search).toBeVisible({ timeout: 8000 });
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.hasAttribute("data-memory-project-search") ?? false), { timeout: 3000 })
        .toBe(true);
      const backend = await waitPickListSettled(ctx);
      if (!Array.isArray(backend) || backend.length < 2) ctx.skip("后端项目清单读不到或不足 2 个，搜索没得对");
      const all = await page.locator("[data-memory-project-pick]").count();
      const norm = (value) => String(value ?? "").replace(/\\/g, "/").toLowerCase();
      const sample = backend.find((p) => String(p?.name ?? "").length >= 3) ?? backend[0];
      const readRows = () =>
        page.evaluate(() =>
          [...document.querySelectorAll("[data-memory-project-pick]")].map((el) => ({
            path: el.getAttribute("data-memory-project-pick"),
            text: el.textContent ?? "",
          })),
        );
      const check = async (label, typed, needle) => {
        await search.fill(typed);
        await expect.poll(async () => (await readRows()).length, { timeout: 5000 }).toBeGreaterThan(0);
        const rows = await readRows();
        const stray = rows.filter((r) => !norm(r.text).includes(needle) && !norm(r.path).includes(needle));
        if (stray.length) throw new Error(`搜「${typed}」时清单里混进 ${stray.length} 行不匹配的：${stray[0].path}`);
        if (!rows.some((r) => norm(r.path) === norm(sample.path))) throw new Error(`搜「${typed}」时目标项目 ${sample.path} 不在结果里`);
        return rows.length;
      };
      // 按名称：项目名的最后几个字，全用小写打
      const nameNeedle = String(sample.name).slice(-3);
      const byName = await check("名称", nameNeedle.toLowerCase(), norm(nameNeedle));
      // 按路径：路径最后一段，全用大写打、反斜杠写法
      const lastSegment = String(sample.path).replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? sample.name;
      const pathNeedle = lastSegment.length >= 2 ? lastSegment : norm(sample.path);
      const byPath = await check("路径", pathNeedle.toUpperCase(), norm(pathNeedle));
      await ctx.shot("MP-选项目视图搜索");
      // 搜不到
      await search.fill(`zz-no-such-project-${nonce()}`);
      await expect(page.locator("[data-memory-project-search-none]")).toBeVisible({ timeout: 5000 });
      await expect(page.locator("[data-memory-project-search-none]")).toHaveText("没有匹配的项目");
      await expect(page.locator("[data-memory-project-pick]")).toHaveCount(0);
      // 清空回全部
      await search.fill("");
      await expect(page.locator("[data-memory-project-pick]")).toHaveCount(all, { timeout: 5000 });
      await expect(page.locator("[data-memory-project-search-none]")).toHaveCount(0);
      // 取消回清单
      await page.locator("[data-memory-project-pick-cancel]").click();
      await expect(page.locator("[data-memory-project-add]")).toBeVisible({ timeout: 8000 });
      await expect(search).toHaveCount(0);
      return { 全部: all, 按名称命中: byName, 按路径命中: byPath, 样本: sample.name };
    },
  },
  {
    id: "MP-5",
    name: "「记忆与进化」页的说明、按钮、清单不贴着内容区的边（两个页签，和其它子页同一档边距）",
    feature: "记忆与进化 · 页边距",
    steps: "记忆与进化 → 全局记忆页签量：搜索框离左边、导出按钮离右边 → 切到项目记忆页签量：说明块离左边、添加按钮离右边、页签离上边 → 各拍一张",
    expect: "每一处离内容区的边都 ≥ 20px（24px 这一档）",
    needs: "none",
    timeoutMs: 120000,
    // 判别线：哪一处贴边（< 20px）—— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await openEvolve(ctx);
      const MIN = 20;
      /** 元素离内容区（根容器）左 / 右边多远；找不到元素 → null。 */
      const gap = (side, finder) =>
        page.evaluate(
          ({ side, finder }) => {
            const root = document.querySelector("[data-memory-evolve-page]");
            if (!root) return { error: "没有 [data-memory-evolve-page]" };
            const box = root.getBoundingClientRect();
            const byId = (id) => root.querySelector(`[data-${id}]`);
            const byTablist = () => root.querySelector('[role="tablist"]');
            const byExport = () => [...root.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "导出");
            const bySearch = () => root.querySelector('input[type="search"]');
            const el = { byId, byTablist, byExport, bySearch }[finder.split(":")[0]](finder.split(":")[1]);
            if (!el) return { gap: null };
            const r = el.getBoundingClientRect();
            if (side === "left") return { gap: r.left - box.left };
            if (side === "right") return { gap: box.right - r.right };
            return { gap: r.top - box.top };
          },
          { side, finder },
        );
      const need = async (tab, label, side, finder) => {
        const got = await gap(side, finder);
        if (got.error) ctx.skip(got.error);
        if (got.gap === null) ctx.skip(`${tab}页签找不到量「${label}」用的那个元素`);
        if (got.gap < MIN) throw new Error(`${tab}页签：${label}贴边（离${side === "left" ? "左" : side === "right" ? "右" : "上"}边 ${got.gap.toFixed(1)}px，应 ≥ ${MIN}px）`);
        return Math.round(got.gap * 10) / 10;
      };
      // 全局记忆页签：搜索框离左边、导出按钮离右边、页签离上边
      const globalGaps = {
        left: await need("全局记忆", "搜索框", "left", "bySearch:"),
        right: await need("全局记忆", "导出按钮", "right", "byExport:"),
        top: await need("全局记忆", "页签", "top", "byTablist:"),
      };
      await ctx.shot("MP-页边距-全局记忆");
      await page.locator('[data-memory-evolve-page] [role="tab"]').filter({ hasText: "项目记忆" }).first().click();
      await expect(projectSection(ctx)).toBeVisible({ timeout: 8000 });
      // 项目记忆页签：说明块离左边、添加按钮离右边、页签离上边
      const projectGaps = {
        left: await need("项目记忆", "说明块", "left", "byId:memory-scope-note"),
        right: await need("项目记忆", "添加按钮", "right", "byId:memory-project-add"),
        top: await need("项目记忆", "页签", "top", "byTablist:"),
      };
      await ctx.shot("MP-页边距-项目记忆");
      const gaps = { 全局记忆: globalGaps, 项目记忆: projectGaps };
      return { 边距: gaps };
    },
  },
];
