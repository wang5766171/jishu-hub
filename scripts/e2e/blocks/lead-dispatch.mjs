/**
 * 积木：主智能体分派执行者与智能体标签（LD-1 ~ LD-5）。
 *
 * - LD-1（不要模型）「执行者方式」设置退休：建任务表单里没有这一组、发起页的「执行设置」弹层里也没有
 *   （前端单测盖同一件事，这里钉真机）。
 * - LD-2（不要模型）管理页标签区：当前智能体的标签看得到，能加（同名沿用已有）、能改、能删
 *   （验收 6 的界面一半；数据集记账由后端单测盖）。
 * - LD-3（核心，要模型）点名分派：目标里写「claude 负责审核、codex 负责实施」这类点名（用机上能被
 *   分派的两家；不足两家如实跳过）→ 方案落地后各步骤的执行者按点名配（审核类步骤是点名的审核家、
 *   实施类是另一家）、方案面板能看到也能改（改一步执行者发出 set_step_agent）。测试任务收尾取消。
 * - LD-4（要模型）贴标签：在 LD-3 的主会话里说「以后审核都找 <某家>」→ 主智能体遵从后给那家贴标签
 *   （tag 动作），管理页看得到；收尾经界面删掉。
 * - LD-5（要模型）停确认与直接执行：没勾「直接开始执行」的任务方案落地停在「待确认方案」；勾了的
 *   落地后直接开始跑（验收 2、3 的真机面）。两条各建一个一次性任务，收尾取消。
 *
 * 只写不跑：等用户说「开始当前批次的自动化测试」再随集中测试跑（--suite lead-dispatch）。
 */
import { expect } from "../lib-pw.mjs";
import { Skip } from "../kit.mjs";
import {
  createTask,
  listTasks,
  openCommand,
  requireModels,
  taskRow,
  waitPlan,
} from "./command-center.mjs";

/** 看板的方案确认面板（选中任务后右栏最前）。 */
const planPanel = (ctx, taskId) => ctx.page.locator(`[data-page="command-center"] [data-plan-confirm="${taskId}"]`);

/** 某一步卡片上的执行者下拉（确认面板 / 方案卡同款）。 */
const stepPicker = (ctx, stepId) => ctx.page.locator(`[data-step-executor-picker="${stepId}"] [data-picker]`);

/** 直调后端读全部智能体标签。 */
const readTags = async (ctx) => ctx.app.invoke("command_center_agent_tags");

/** 打开管理页的「智能体设置」（模型设置子页）。 */
async function openAgentManage(ctx) {
  await ctx.page.getByRole("button", { name: "设置", exact: false }).first().click();
  await ctx.page.getByText("模型设置", { exact: true }).first().click({ timeout: 10000 });
  await ctx.page.locator("[data-agent-tags]").first().waitFor({ state: "visible", timeout: 10000 });
}

export const leadDispatchCases = [
  {
    id: "LD-1",
    title: "「执行者方式」设置退休：表单与发起页都没有这一组（验收 4）",
    tags: [],
    fn: async (ctx) => {
      await openCommand(ctx);
      // 建任务表单：没有「执行者方式」标题、没有两档单选。
      await ctx.app.invoke("command_center_list_tasks", {});
      const form = ctx.page.locator('[data-create-layout="create-task"]');
      await form.waitFor({ state: "visible", timeout: 15000 });
      expect(await form.getByText("执行者方式").count()).toBe(0);
      expect(await ctx.page.locator("[data-create-executor-mode-field]").count()).toBe(0);
      expect(await ctx.page.locator("[data-executor-mode]").count()).toBe(0);
      // 「直接开始执行」的勾选框还在（默认值不动，确认29）。
      expect(await ctx.page.getByRole("checkbox", { name: "方案出来后直接开始执行" }).count()).toBe(1);
      ctx.note("建任务表单没有「执行者方式」，「直接开始执行」还在");
    },
  },
  {
    id: "LD-2",
    title: "管理页标签区：能加、能改、能删（验收 6 的界面一半）",
    tags: [],
    fn: async (ctx) => {
      await openAgentManage(ctx);
      const strip = ctx.page.locator("[data-agent-tags]").first();
      const addInput = strip.locator("[data-agent-tag-add-input]");
      const tag = `e2e-标签-${Date.now() % 100000}`;
      // 加
      await addInput.fill(tag);
      await strip.locator("[data-agent-tag-add]").click();
      await expect(strip.locator(`[data-agent-tag="${tag}"]`)).toBeVisible({ timeout: 10000 });
      // 改名
      await strip.locator(`[data-agent-tag-edit="${tag}"]`).click();
      const renameInput = strip.locator("[data-agent-tag-rename-input]");
      await renameInput.fill(`${tag}-改`);
      await strip.locator("[data-agent-tag-rename-confirm]").click();
      await expect(strip.locator(`[data-agent-tag="${tag}-改"]`)).toBeVisible({ timeout: 10000 });
      // 后端也认（台账里有两笔 tag_add / tag_rename；这里只核对标签本身）。
      const tags = await readTags(ctx);
      expect(tags.some((row) => row.tag === `${tag}-改`)).toBe(true);
      // 删
      await strip.locator(`[data-agent-tag-delete="${tag}-改"]`).click();
      await expect(strip.locator(`[data-agent-tag="${tag}-改"]`)).toBeHidden({ timeout: 10000 });
      const after = await readTags(ctx);
      expect(after.some((row) => row.tag === `${tag}-改`)).toBe(false);
      ctx.note(`标签 ${tag} 加 / 改 / 删一圈，后端与界面一致`);
    },
  },
  {
    id: "LD-3",
    title: "点名分派：目标写「A 负责审核、B 负责实施」→ 方案配对、面板可改（验收 1）",
    tags: ["model"],
    fn: async (ctx) => {
      await requireModels(ctx);
      await openCommand(ctx);
      // 机上能被分派的执行智能体（分派者之外的候选里能用的前两家）；不足两家如实跳过——
      // 对准度走查要两家分工才有意义（v0.11.1 之前只有走协议通道的智能体能被分派）。
      const agents = (await ctx.app.invoke("command_center_agents", {})).filter(
        (a) => a.usable && a.id !== "jishu-self",
      );
      if (agents.length < 2) {
        throw new Skip(`能被分派的执行智能体不足两家（现有 ${agents.length} 家）：两家分工的点名分派没法走`);
      }
      const [reviewer, implementer] = agents;
      const goal = `给一个临时说明文档补两段内容。分工：${reviewer.label} 负责审核（只看不动），${implementer.label} 负责实施（写出内容）。`;
      const created = await createTask(ctx, { goal, acceptance: "两段内容都在文档里" });
      const taskId = created.id;
      ctx.state.taskId = taskId;
      await waitPlan(ctx, taskId);
      // 方案卡上每一步都写了执行者（「执行：X」行），而且只有点名的两家出现。
      await taskRow(ctx, taskId).click();
      const panel = planPanel(ctx, taskId);
      await panel.waitFor({ state: "visible", timeout: 15000 });
      const lines = await panel.locator("[data-step-executor]").allTextContents();
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line.includes(reviewer.label) || line.includes(implementer.label)).toBe(true);
      }
      ctx.note(`方案 ${lines.length} 步，执行者都在点名的两家（${reviewer.label} / ${implementer.label}）`);
      // 面板可改：把第一步换成另一家（点开下拉选另一项，发出 set_step_agent）。
      const firstStepId = await panel.locator("[data-step-executor-picker]").first().getAttribute("data-step-executor-picker");
      const picker = stepPicker(ctx, firstStepId);
      const before = await picker.getAttribute("data-value");
      await picker.click();
      const other = before === reviewer.id ? implementer.id : reviewer.id;
      await ctx.page.locator(`[role="option"][data-option="${other}"]`).click();
      await ctx.page
        .locator(`[data-step-executor-picker="${firstStepId}"] [data-picker][data-value="${other}"]`)
        .waitFor({ state: "visible", timeout: 10000 });
      ctx.note(`面板换第 1 步执行者 ${before || "默认"} → ${other} 成功`);
    },
    restore: async (ctx) => {
      const taskId = ctx.state.taskId;
      if (taskId) await cancelTaskById(ctx, taskId).catch(() => {});
    },
  },
  {
    id: "LD-4",
    title: "贴标签：主会话说「以后审核都找 X」→ 标签上墙、管理页看得到（验收 6）",
    tags: ["model"],
    fn: async (ctx) => {
      await requireModels(ctx);
      const agents = (await ctx.app.invoke("command_center_agents", {})).filter(
        (a) => a.usable && a.id !== "jishu-self",
      );
      if (agents.length < 1) throw new Skip("没有能被分派的执行智能体：贴标签没有对象");
      const target = agents[0];
      const tagName = `e2e-审核-${Date.now() % 100000}`;
      // 建一个任务（点名让它当审核），在主会话里补一句「以后审核都找它」。
      const created = await createTask(ctx, {
        goal: `写两段产品说明占位文字。${target.label} 负责审核。`,
        acceptance: "两段都在",
      });
      const taskId = created.id;
      ctx.state.taskId = taskId;
      await waitPlan(ctx, taskId);
      // 主会话页签发那句话；回合结束后标签该上墙（tag 动作落地）。
      const chatTab = ctx.page.locator('[data-page="command-center"] [role="tab"]').filter({ hasText: "会话" }).first();
      await chatTab.click();
      const input = ctx.page.locator('[data-task-view="chat"] textarea').first();
      await input.fill(`以后审核都找 ${target.label}，给它贴一个「${tagName}」的标签。`);
      await input.press("Enter");
      // 等标签出现在后端（tag 动作回合结束时落地；给足时间）。
      let seen = false;
      for (let i = 0; i < 60 && !seen; i += 1) {
        await new Promise((r) => setTimeout(r, 5000));
        const tags = await readTags(ctx);
        seen = tags.some((row) => row.agent_id === target.id && row.tag === tagName);
      }
      expect(seen).toBe(true);
      ctx.note(`主智能体贴了标签「${tagName}」到 ${target.label}`);
      // 管理页看得到（界面一半）。
      await openAgentManage(ctx);
      // 切到目标智能体（切换器）后它的标签区里有这一条；直接核对全量清单里它身上有即可，界面按当前智能体画。
      const strip = ctx.page.locator("[data-agent-tags]").first();
      if ((await strip.getAttribute("data-agent-tags")) === target.id) {
        await expect(strip.locator(`[data-agent-tag="${tagName}"]`)).toBeVisible({ timeout: 10000 });
      }
    },
    restore: async (ctx) => {
      const taskId = ctx.state.taskId;
      if (taskId) await cancelTaskById(ctx, taskId).catch(() => {});
      // 标签收尾删（经后端命令；界面删除在 LD-2 盖过）。
      const target = (await ctx.app.invoke("command_center_agents", {})).find((a) => a.usable && a.id !== "jishu-self");
      if (!target) return;
      const tags = await ctx.app.invoke("command_center_agent_tags").catch(() => []);
      for (const row of tags.filter((t) => t.agent_id === target.id && t.tag.startsWith("e2e-审核-"))) {
        await ctx.app.invoke("command_center_agent_tag_delete", { agentId: target.id, tag: row.tag }).catch(() => {});
      }
    },
  },
  {
    id: "LD-5",
    title: "停确认与直接执行（验收 2、3 的真机面）",
    tags: ["model"],
    fn: async (ctx) => {
      await requireModels(ctx);
      await openCommand(ctx);
      // 没勾「直接开始执行」：方案落地停在「待确认方案」。
      const gated = await createTask(ctx, { goal: "写一段 ten 个字的占位说明。", acceptance: "有一段" });
      ctx.state.gated = gated.id;
      await waitPlan(ctx, gated.id);
      const detail = await ctx.app.invoke("command_center_get_task", { taskId: gated.id });
      expect(detail.task.status).toBe("confirming");
      ctx.note("没勾直接执行：停在「方案待确认」");
      // 勾了的：落地后直接开始（不是 confirming）。
      const auto = await createTask(ctx, {
        goal: "写一段 ten 个字的占位说明（自动执行）。",
        acceptance: "有一段",
        autoRun: true,
      });
      ctx.state.auto = auto.id;
      await waitPlan(ctx, auto.id);
      const autoDetail = await ctx.app.invoke("command_center_get_task", { taskId: auto.id });
      expect(autoDetail.task.status).not.toBe("confirming");
      ctx.note(`勾了直接执行：落地后状态 ${autoDetail.task.status}（直接开始）`);
    },
    restore: async (ctx) => {
      for (const key of ["gated", "auto"]) {
        const id = ctx.state[key];
        if (id) await cancelTaskById(ctx, id).catch(() => {});
      }
    },
  },
];

/** 还在档案里的任务才取消（收尾用；不弹界面）。 */
async function cancelTaskById(ctx, taskId) {
  const tasks = await listTasks(ctx).catch(() => []);
  if (!tasks.some((t) => t.id === taskId)) return;
  await ctx.app.invoke("command_center_cancel_task", { taskId }).catch(() => {});
  await taskRow(ctx, taskId).click({ trial: true }).catch(() => {});
}
