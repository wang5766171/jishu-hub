/**
 * 记忆页「项目记忆」分区的真实路径：页签里的「添加项目记忆」入口、选项目视图、
 * 选完落新建态、保存落那个项目名下，以及「项目记忆在对话里照常被带上」。
 *
 * 界面定位全部走这一片自己的 data 标记与文案：
 * - 入口 `[data-memory-project-add]`（「添加项目记忆」）；选项目视图的行 `[data-memory-project-pick="<项目路径>"]`，
 *   取消 `[data-memory-project-pick-cancel]`；有记忆的项目行 `[data-memory-project-row="<路径>"]`；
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
    steps: "记忆与进化 → 读「添加项目记忆」入口 → 点开选项目视图：拿后端项目清单对行数、看还没有记忆的项目行写什么、确认没有「新建」入口 → 取消回清单 → 从清单点进一个有记忆的项目（原有路径）→ 看编辑器是不是新建态 → 退回",
    expect: "入口在页签里；选项目视图的行 = 后端项目清单全量（含还没有记忆的，行上写「还没有记忆」）；没有「新建项目」之类的入口；取消回清单；从清单点进已有项目的项目（原有路径）不自动落新建态",
    needs: "none",
    timeoutMs: 180000,
    restore: mpRestore,
    // 判别线：入口不在 / 选项目清单和后端清单对不上 / 出现「新建」入口 / 原有路径自动落新建态 —— 会红
    run: async (ctx) => {
      const { page, app } = ctx;
      await openEvolve(ctx);
      await ensureProjectSection(ctx);
      await expect(page.locator("[data-memory-project-add]")).toBeVisible({ timeout: 8000 });
      await page.locator("[data-memory-project-add]").click();
      await expect(page.getByText("选一个项目，给它添加项目记忆。")).toBeVisible({ timeout: 8000 });
      const backend = await app.invoke("scan_projects").catch(() => null);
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
];
