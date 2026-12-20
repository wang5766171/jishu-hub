/**
 * plan-capsule.mjs ——「主会话的方案面板在胶囊上方展开」的场景块（两条都要模型：各建一个测试任务，主智能体出方案）。
 *
 * - PC-1  点胶囊，面板在胶囊正上方展开：竖中线对准胶囊、下沿离胶囊 8px、左右不伸出会话区域；宽度按方案给
 *         （一步一列、两三步两三列、四步两列、五步以上三列，每列的宽度固定，再被会话区域截住）；高度不超过
 *         「胶囊上方到会话区域顶上」；面板里就是方案卡。把视口拉窄：面板被会话区域截住，还对着胶囊；还原后回去。
 *         Esc 收起后面板从页面上拿掉；再点开、点面板外也收起。
 * - PC-2  步骤多的方案：视口按量到的内容高调矮到「装不下」，面板到最大高度就停，里面能滚到底（最后一张步骤卡
 *         看得见）。主智能体给的步骤少到怎么调矮也量不出滚动时如实跳过（没测到）。
 *
 * 展开和收起的那段动效本身不在这里断言（时序上的事，靠帧取证人工看一遍）；这里量的是动效走完以后的落位。
 *
 * 纪律同别的指挥台积木：只走用户能走的路；CDP 只调读命令做观测；等待都有上限。测试建的任务和项目留着。
 */
import { DEFAULT_VIEWPORT, expect } from "../lib-pw.mjs";
import { ccRestore, createTask, prepareProjects, showChat, waitTask } from "./command-center.mjs";

/** 每列多宽（rem）：两列要方案卡的内容宽到 42rem、三列到 56rem，面板比内容宽出两层内边距、描边和一条滚动条。 */
const PANEL_WIDTH_REM = { 1: 30, 2: 51, 3: 61 };
/** 方案卡排几列的门槛（卡片内容宽，rem）。 */
const CARD_COLUMNS_REM = [42, 56];
/** 面板离胶囊上方那一组浮动物、离会话区域两边和顶上的距离（px）。 */
const GAP = 8;
const EDGE = 12;
const NARROW_VIEWPORT = { width: 880, height: 814 };
/** 内容比面板高出去多少才算「装不下、要滚」：不到这个数只是边角，不算。 */
const MEANINGFUL_OVERFLOW = 60;

const columnsOf = (stepCount) => (stepCount <= 1 ? 1 : stepCount === 2 ? 2 : stepCount === 3 ? 3 : stepCount === 4 ? 2 : 3);
const capsuleOf = (ctx) => ctx.page.locator("[data-lead-plan-capsule]");
const openPanel = (ctx) => ctx.page.locator('[data-lead-plan-panel][data-open="true"]');
const anyPanel = (ctx) => ctx.page.locator("[data-lead-plan-panel]");

const THREE_STEP_GOAL = (p) =>
  `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。做三件互不依赖的小事，分成三步、每步一件事：第一步新建 a.txt，写一行 A；第二步新建 b.txt，写一行 B；第三步新建 c.txt，写一行 C。`;
const MANY_STEP_GOAL = (p) =>
  `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。把 1.txt 到 24.txt 这 24 个文件各建出来，每个文件里写它自己的文件名一行。严格分成 24 步：第 N 步只做一件事——新建 N.txt（N 从 1 到 24）并提交；不要合并步骤，不要减少步数。`;

/** 面板、胶囊、会话区域现在的几何（视口坐标，px）。 */
const measure = (ctx) =>
  ctx.page.evaluate(() => {
    const box = (el) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { x: b.x, y: b.y, w: b.width, h: b.height, r: b.right, b: b.bottom };
    };
    const panel = document.querySelector("[data-lead-plan-panel]");
    const grid = panel?.querySelector("[data-plan-card-steps]");
    return {
      capsule: box(document.querySelector("[data-lead-plan-capsule]")),
      grid: box(grid),
      group: box(document.querySelector("[data-composer-above]")),
      column: box(document.querySelector("[data-chat-column]")),
      panel: box(panel),
      tiles: grid ? [...grid.children].filter((el) => el.hasAttribute("data-tile-renders")).map(box) : [],
      rem: parseFloat(getComputedStyle(document.documentElement).fontSize),
      panelBox: panel ? { scrollH: panel.scrollHeight, clientH: panel.clientHeight, maxHeight: parseFloat(panel.style.maxHeight) } : null,
      win: { w: innerWidth, h: innerHeight },
    };
  });

/** 按步数该给多宽；会话区域放不下就取放得下的。 */
function expectedWidth(m, stepCount) {
  return Math.min(PANEL_WIDTH_REM[columnsOf(stepCount)] * m.rem, m.group.w - EDGE * 2);
}

function assertAnchored(m, stepCount) {
  const { capsule, panel, group, column } = m;
  const centerDiff = Math.abs((capsule.x + capsule.r) / 2 - (panel.x + panel.r) / 2);
  if (centerDiff > 1) throw new Error(`面板的竖中线没对准胶囊：胶囊中线 ${((capsule.x + capsule.r) / 2).toFixed(1)}，面板中线 ${((panel.x + panel.r) / 2).toFixed(1)}`);
  const gap = capsule.y - panel.b;
  if (Math.abs(gap - GAP) > 1) throw new Error(`面板下沿离胶囊上沿 ${gap.toFixed(1)}px，应是 ${GAP}px`);
  if (panel.x < group.x + EDGE - 1 || panel.r > group.r - EDGE + 1) {
    throw new Error(`面板伸出会话区域：面板 ${panel.x.toFixed(1)} ~ ${panel.r.toFixed(1)}，会话区域 ${group.x.toFixed(1)} ~ ${group.r.toFixed(1)}`);
  }
  if (panel.y < column.y + GAP - 1) throw new Error(`面板顶上越过会话区域：面板顶 ${panel.y.toFixed(1)}，会话区域顶 ${column.y.toFixed(1)}`);
  if (panel.b - panel.y > m.panelBox.maxHeight + 1.5) throw new Error(`面板高 ${(panel.b - panel.y).toFixed(1)}px，超过了上限 ${m.panelBox.maxHeight.toFixed(1)}px`);
  const want = expectedWidth(m, stepCount);
  if (Math.abs(panel.w - want) > 1.5) throw new Error(`面板宽 ${panel.w.toFixed(1)}px，按 ${stepCount} 步（${columnsOf(stepCount)} 列）应是 ${want.toFixed(1)}px`);
  // 实际排出来几列：一行里的步骤卡张数。没被会话区域截住时，按几列给的宽度就得排得下几列。
  if (m.tiles.length === 0) throw new Error("面板里没有步骤卡");
  const firstRow = m.tiles.filter((tile) => Math.abs(tile.y - m.tiles[0].y) < 2).length;
  const clamped = panel.w < PANEL_WIDTH_REM[columnsOf(stepCount)] * m.rem - 1;
  const roomFor = m.grid.w >= CARD_COLUMNS_REM[1] * m.rem ? 3 : m.grid.w >= CARD_COLUMNS_REM[0] * m.rem ? 2 : 1;
  if (firstRow !== Math.min(roomFor, m.tiles.length)) {
    throw new Error(`方案卡一行排了 ${firstRow} 张，按内容宽 ${m.grid.w.toFixed(1)}px 应该排得下 ${roomFor} 列`);
  }
  if (!clamped && firstRow !== Math.min(columnsOf(stepCount), m.tiles.length)) {
    throw new Error(`按 ${columnsOf(stepCount)} 列给了宽度（${panel.w.toFixed(1)}px），方案卡实际一行只排出 ${firstRow} 张（内容宽 ${m.grid.w.toFixed(1)}px）`);
  }
  return { centerDiff, gap, width: panel.w, height: panel.b - panel.y, columns: firstRow, clamped: panel.w < PANEL_WIDTH_REM[columnsOf(stepCount)] * m.rem - 1 };
}

/** 点开面板，等动效走完再量。 */
async function openAndSettle(ctx) {
  await capsuleOf(ctx).click();
  await expect(openPanel(ctx)).toBeVisible({ timeout: 15000 });
  await ctx.page.waitForTimeout(800);
  return measure(ctx);
}

async function waitConversationLaidOut(ctx) {
  // 胶囊落在输入框上方（不在标题栏后面）才算主会话页挂好了。
  await ctx.page.waitForFunction(
    () => {
      const capsule = document.querySelector("[data-lead-plan-capsule]");
      return capsule !== null && capsule.getBoundingClientRect().top > 60;
    },
    null,
    { timeout: 30000 },
  );
  await ctx.page.waitForTimeout(500);
}

export const planCapsuleCases = [
  {
    id: "PC-1",
    name: "方案面板在胶囊上方展开：中线对胶囊、不伸出会话区域、宽度按方案给；视口拉窄被截住、还原后回去；收起后从页面上拿掉",
    feature: "主会话 · 方案胶囊",
    steps:
      "登记一次性项目 → 经表单建一个三步的任务（不开始执行）→ 等方案落地 → 会话页点胶囊 → 量面板、看方案卡 → 视口拉窄再量 → 还原再量 → Esc 收起 → 再点开、点面板外收起",
    expect:
      "面板竖中线 = 胶囊竖中线（差不过 1px）；下沿离胶囊上沿 8px；左右都在会话区域里；三步三列、宽度 59rem（被会话区域截住时取放得下的宽度）；高度不超过上限；面板里是方案卡。视口 880 宽：宽度 = 会话区域宽 − 24px，中线、间距照旧。还原后宽度回去。Esc 以后面板不在页面上",
    needs: "model",
    timeoutMs: 600000,
    run: async (ctx) => {
      await prepareProjects(ctx, "e2e-pc1-", 1);
      const proj = ctx.state.ccProjects.at(-1);
      const task = await createTask(ctx, {
        goal: THREE_STEP_GOAL(proj),
        acceptance: "项目里有 a.txt、b.txt、c.txt，各一行",
        scope: [proj.name],
        tier: "全托管",
        autoRun: false,
      });
      const planned = await waitTask(ctx, task.id, (d) => d.steps.length > 0 && d.task.status !== "dispatching", { budgetMs: 300000 });
      if (planned.timedOut || planned.detail.steps.length === 0) throw new Error(`方案没有落地：${JSON.stringify(planned.detail?.task?.status ?? null)}`);
      const stepCount = planned.detail.steps.length;

      await showChat(ctx);
      await expect(capsuleOf(ctx)).toBeVisible({ timeout: 30000 });
      await waitConversationLaidOut(ctx);
      await expect(capsuleOf(ctx)).toHaveAttribute("aria-expanded", "false");
      await expect(anyPanel(ctx)).toHaveCount(0);

      const wide = await openAndSettle(ctx);
      const facts = assertAnchored(wide, stepCount);
      await expect(openPanel(ctx).locator('[data-plan-card][data-plan-card-latest="true"]')).toBeVisible();
      await expect(openPanel(ctx).locator('[data-step-append]')).toBeVisible();
      await ctx.shot("PC1-展开");

      // 视口拉窄：面板被会话区域截住，还对着胶囊。
      await ctx.app.setViewport(NARROW_VIEWPORT);
      await ctx.page.waitForTimeout(1000);
      const narrow = await measure(ctx);
      if (narrow.win.w !== NARROW_VIEWPORT.width) {
        ctx.state.narrowNotMeasured = `视口仿真没生效（宽度仍是 ${narrow.win.w}）`;
      } else {
        const narrowFacts = assertAnchored(narrow, stepCount);
        if (!narrowFacts.clamped) throw new Error(`视口拉窄到 ${NARROW_VIEWPORT.width} 以后面板没有被会话区域截住（宽 ${narrowFacts.width.toFixed(1)}px）`);
        ctx.state.narrowColumns = narrowFacts.columns;
        await ctx.shot("PC1-视口拉窄");
      }
      await ctx.app.setViewport(DEFAULT_VIEWPORT);
      await ctx.page.waitForTimeout(1000);
      const back = await measure(ctx);
      const backFacts = assertAnchored(back, stepCount);

      // Esc 收起：动效走完面板从页面上拿掉。
      await ctx.page.keyboard.press("Escape");
      await expect(anyPanel(ctx)).toHaveCount(0, { timeout: 5000 });
      await expect(capsuleOf(ctx)).toHaveAttribute("aria-expanded", "false");
      // 再点开还在；点面板外面收起。
      await capsuleOf(ctx).click();
      await expect(openPanel(ctx)).toBeVisible({ timeout: 15000 });
      await ctx.page.waitForTimeout(800);
      const again = await measure(ctx);
      await ctx.page.mouse.click(again.column.x + 40, again.column.y + 60);
      await expect(anyPanel(ctx)).toHaveCount(0, { timeout: 5000 });
      return {
        任务: task.id,
        步数: stepCount,
        宽视口: { 中线差: facts.centerDiff, 间距: facts.gap, 宽: Math.round(facts.width), 高: Math.round(facts.height), 一行几张: facts.columns },
        窄视口: ctx.state.narrowNotMeasured ?? { 宽: Math.round(narrow.panel.w), 会话区域宽: Math.round(narrow.group.w), 一行几张: ctx.state.narrowColumns },
        还原后宽: Math.round(backFacts.width),
        项目: proj.name,
      };
    },
    restore: ccRestore,
  },
  {
    id: "PC-2",
    name: "步骤多的方案：面板到最大高度就停、里面能滚到底",
    feature: "主会话 · 方案胶囊",
    steps:
      "登记一次性项目 → 经表单建一个 24 步的任务（不开始执行）→ 等方案落地 → 会话页点开量内容有多高、收起 → 视口调矮到「内容装不下」→ 点开 → 量面板、滚到底 → 截图 → 视口还原",
    expect:
      "视口矮下来以后面板高度 = 上限；内容比面板高出 60px 以上（真的装不下）；面板顶不越过会话区域；还没滚的时候最后一张步骤卡看不见，滚到底整个露出来",
    needs: "model",
    timeoutMs: 900000,
    // 判别线：内容装不下时面板没有停在上限 / 面板里滚不动 / 滚到底最后一张卡被裁 —— 会红
    run: async (ctx) => {
      await prepareProjects(ctx, "e2e-pc2-", 1);
      const proj = ctx.state.ccProjects.at(-1);
      const task = await createTask(ctx, {
        goal: MANY_STEP_GOAL(proj),
        acceptance: "项目里有 1.txt ~ 24.txt",
        scope: [proj.name],
        tier: "全托管",
        autoRun: false,
      });
      const planned = await waitTask(ctx, task.id, (d) => d.steps.length > 0 && d.task.status !== "dispatching", { budgetMs: 300000 });
      if (planned.timedOut || planned.detail.steps.length === 0) throw new Error(`方案没有落地：${JSON.stringify(planned.detail?.task?.status ?? null)}`);
      const stepCount = planned.detail.steps.length;

      await showChat(ctx);
      await expect(capsuleOf(ctx)).toBeVisible({ timeout: 30000 });
      await waitConversationLaidOut(ctx);
      // 先在默认的视口里量两样：内容有多高、胶囊离视口底多远。主智能体不一定照着「24 步」给，所以不写死视口的高度，
      // 而是按量到的内容高算出一个「装不下」的高度：面板的上限 = 内容高 − 150。
      const roomy = await openAndSettle(ctx);
      const contentH = roomy.panelBox.scrollH;
      const capsuleAboveBottom = roomy.win.h - roomy.capsule.y;
      await ctx.page.keyboard.press("Escape");
      await expect(anyPanel(ctx)).toHaveCount(0, { timeout: 5000 });
      const targetMax = contentH - (MEANINGFUL_OVERFLOW + 90);
      if (targetMax < 120) ctx.skip(`主智能体只给了 ${stepCount} 步（内容高 ${contentH}px），矮视口里也量不出滚动——这一条没测到`);
      // 上限 = 胶囊顶 − 8 − 会话区域顶 − 8；胶囊顶 = 视口高 − capsuleAboveBottom；会话区域顶 ≈ 40。
      const shortH = Math.round(targetMax + GAP + roomy.column.y + GAP + capsuleAboveBottom);
      try {
        await ctx.app.setViewport({ width: DEFAULT_VIEWPORT.width, height: shortH });
        await ctx.page.waitForTimeout(1000);
        const sized = await measure(ctx);
        if (sized.win.h !== shortH) throw new Error(`视口没调到 ${shortH} 高（现在是 ${sized.win.h}）——这一条要在矮视口里才量得出滚动`);
        const m = await openAndSettle(ctx);
        assertAnchored(m, stepCount);
        if (m.panelBox.scrollH <= m.panelBox.clientH + MEANINGFUL_OVERFLOW) {
          ctx.skip(`内容只比面板高出不到 ${MEANINGFUL_OVERFLOW}px，量不出滚动——这一条没测到`);
        }
        const height = m.panel.b - m.panel.y;
        if (Math.abs(height - m.panelBox.maxHeight) > 1.5) throw new Error(`面板高 ${height.toFixed(1)}px，没有停在上限 ${m.panelBox.maxHeight.toFixed(1)}px`);
        if (m.panel.y < m.column.y + GAP - 1) throw new Error(`面板顶上越过会话区域：面板顶 ${m.panel.y.toFixed(1)}，会话区域顶 ${m.column.y.toFixed(1)}`);
        // 还没滚的时候，最后一张卡在面板下面看不见；滚到底才整个露出来。
        const hiddenLast = m.tiles.at(-1);
        if (hiddenLast.b <= m.panel.b + 1) throw new Error("还没滚的时候最后一张步骤卡就已经露在面板里，量不出滚动");
        await ctx.shot("PC2-滚到顶");
        await openPanel(ctx).evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
        await ctx.page.waitForTimeout(300);
        const bottom = await measure(ctx);
        const last = bottom.tiles.at(-1);
        if (!last) throw new Error("面板里没有步骤卡");
        if (last.y < bottom.panel.y - 1 || last.b > bottom.panel.b + 1) {
          throw new Error(`滚到底以后最后一张步骤卡没有整个露出来：卡 ${last.y.toFixed(0)} ~ ${last.b.toFixed(0)}，面板 ${bottom.panel.y.toFixed(0)} ~ ${bottom.panel.b.toFixed(0)}`);
        }
        await ctx.shot("PC2-滚到底");
        await ctx.page.keyboard.press("Escape");
        await expect(anyPanel(ctx)).toHaveCount(0, { timeout: 5000 });
        return {
          任务: task.id,
          步数: stepCount,
          默认视口: { 高: roomy.win.h, 内容高: contentH, 面板高: Math.round(roomy.panel.h), 上限: Math.round(roomy.panelBox.maxHeight) },
          矮视口: { 高: shortH, 面板高: Math.round(height), 上限: Math.round(m.panelBox.maxHeight), 内容高: m.panelBox.scrollH },
          一行几张: m.tiles.filter((tile) => Math.abs(tile.y - m.tiles[0].y) < 2).length,
          项目: proj.name,
        };
      } finally {
        await ctx.app.setViewport(DEFAULT_VIEWPORT);
      }
    },
    restore: ccRestore,
  },
];
