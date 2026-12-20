/**
 * 积木：「任务指挥台优化完善」——按步骤指定执行智能体、主智能体动作块在直播里的占位、
 * 出方案超时 / 人点停止之后的去向。用例编号见各条的 id / feature。
 *
 * - CQ-1 ~ CQ-3、CQ-9、CQ-13   不要模型：新建任务表单的「执行者方式」；统一执行者的任务各处不多显示；「没有拿到方案」的那张卡；英文态；
 *                  换执行者重做时目标不能用于任务，后端拒绝
 * - CQ-4 ~ CQ-8、CQ-10、CQ-11   要模型（一律 flash）：方案确认面板逐步选执行者；会话方案卡片 / 右上角任务弹窗 /「…」里换人；
 *                  真实出方案不闪代码块；第一次尝试不受「等分派者回应的时间」限制（CQ-7）；点一次停止就停（CQ-8）；
 *                  混合执行者的任务跑完；叫主智能体换执行者。（老的 CQ-12「超时之后点重试」已随「出方案改成一段」退役，
 *                  编号让给「任务模式下不提供只读」的新用例。）
 * - CQ-12   要模型（「任务模式下不提供只读模式」）：普通对话切「只读模式」后，
 *                  发起页 / 主会话 / 步骤会话里访问权限都选不到只读、按钮显示「完全访问」，小任务照常执行完，
 *                  普通对话的档位没被改。会切换访问档位（开头记下、收尾被动过才切回并读回核对）。
 *
 * 纪律同别的指挥台积木：只走用户能走的路。CDP 只调读命令（command_center_list_tasks / get_task / command_center_agents /
 * plugin_config_get_all）做观测；换执行者、重试、取消都经界面点。唯一的例外是 CQ-13：经命令层发两次「换执行者重做」，
 * 两次都必须被后端拒绝（界面上不能用于任务的智能体点不到，这道后端校验只有从命令层够得着）。等待都有上限；审批卡一律拒绝；
 * 主智能体给不出方案（dispatch_gave_up）按真实失败报出来，带上时间线原文。前提不满足（没有第二个能用的智能体、没赶上点停止、
 * 模型在超时前就出了方案）如实跳过，不算通过。
 *
 * 本积木写于集中开发期间，还没有在开发实例上实跑过（实跑留给集中测试）：选择器取自 `src/features/command-center/` 里的
 * data-* 标记，按钮名字取自词表 `commandCenter.*`（中英都认）。
 */
import fs from "node:fs";
import path from "node:path";
import { expect, readSessionUsers } from "../lib-pw.mjs";
import { openFromSessionHub, restoreChinese, switchToEnglish } from "./common-v0100.mjs";
import {
  cancelTaskGui,
  ccPage,
  ccRestore,
  ENDED,
  ensureNotAutoRun,
  enterStepSession,
  getSettings,
  listTasks,
  LONG_COMMAND,
  newTaskButton,
  nonce,
  openCommand,
  openCreateForm,
  openSettings,
  pickOption,
  pickerTrigger,
  prepareProjects,
  readPickerOptions,
  rememberLastSelection,
  saveCardAndClose,
  selectTask,
  showBoard,
  showChat,
  startPage,
  storedSettings,
  taskDetail,
  timeline,
  waitTask,
} from "./command-center.mjs";
import { answerQuestion, getTask, leadConv, planDivider, questionCards, startFromConversation, stopButton } from "./seventh-feedback.mjs";

const BUILTIN = "jishu-self";
const MODE_GROUP = /^(执行者方式|Executor mode)$/;
const MODE_UNIFIED = /^(统一执行者|Single executor)$/;
const MODE_PER_STEP = /^(分步指定执行者|Per-step executors)$/;
/** 步骤卡 / 方案卡片 / 任务弹窗里「执行：X」那一行（换了执行者、后面还带模型时也是它开头）。 */
const EXECUTOR_LINE = /^执行：|^Runs with: /;
const START_TASK = /^(开始任务|Start task)$/;
const START_RUN = /^(开始执行|Start)$/;
const RETRY = /^(重试|Retry)$/;
const ADJUST = /^(调整方案|Adjust plan)$/;
const CANCEL_TASK = /^(取消任务|Cancel task)$/;
const CANCEL = /^(取消|Cancel)$/;
/** 新方案落了地（时间线上比「人说要改」更晚的这两种记录之一）。 */
const PLAN_LANDED = ["plan_awaiting_confirmation", "plan_adopted"];

const modeGroup = (ctx) => ctx.page.getByRole("radiogroup", { name: MODE_GROUP });
const modeRadio = (ctx, which) => ctx.page.getByRole("radio", { name: which === "per_step" ? MODE_PER_STEP : MODE_UNIFIED });
const autoRunBox = (ctx) => ccPage(ctx).locator("input[data-create-auto-run]");
const formCancel = (ctx) => ccPage(ctx).locator('[data-create-layout="create-task"]').getByRole("button", { name: CANCEL });
const planPanel = (ctx, id) => ctx.page.locator(`section[data-plan-confirm="${id}"]`);
const planFailedCard = (ctx) => ctx.page.locator("[data-plan-failed]");
const taskPopup = (ctx) => ctx.page.locator('[data-panel="command-center-step"]');
const latestPlanCard = (ctx) => ctx.page.locator('[data-plan-card][data-plan-card-latest="true"]');
/** 主会话的方案卡收进了输入框上方的胶囊：默认折叠，点胶囊在胶囊上方展开面板。
 *  返回面板里的那张卡；面板已开着就直接给。 */
async function openLeadPlan(ctx) {
  const capsule = ctx.page.locator("[data-lead-plan-capsule]");
  await expect(capsule).toBeVisible({ timeout: 30000 });
  // 只认面板里的那张卡：方案刚落地那一拍，消息里可能短暂画着一张只有标题的卡（详情还没到），
  // 按「页面上有没有卡」判会误以为面板开着、不去点胶囊。
  // 只认「开着」的那一块（data-open="true"）：面板收起时有一段收走的动效，那半秒里它还在页面上。
  const panel = ctx.page.locator('[data-lead-plan-panel][data-open="true"]');
  if (!(await panel.count())) {
    await capsule.click();
    await expect(panel).toBeVisible({ timeout: 15000 });
  }
  return panel.locator('[data-plan-card][data-plan-card-latest="true"]');
}

/** 收起方案面板（Esc）。 */
async function closeLeadPlan(ctx) {
  await ctx.page.keyboard.press("Escape");
  await expect(ctx.page.locator("[data-lead-plan-panel]")).toHaveCount(0, { timeout: 5000 });
}
const stepCardOf = (ctx, taskId, stepId) => taskDetail(ctx, taskId).locator(`li[data-step-id="${stepId}"]`);
const optionOf = (ctx, value) => ctx.page.locator(`[data-slot="popover-content"] [role="option"][data-option="${value}"]`);
const agentsOf = async (ctx) => (await ctx.app.invoke("command_center_agents").catch(() => null)) ?? [];
const byPosition = (steps) => [...steps].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
const isIdle = (step) => step.status === "queued" || step.status === "ready";

/** 能给任务用的智能体里，除内置的那家之外的第一家；没有 → null。 */
const otherUsable = (agents) => agents.find((agent) => agent.usable && agent.id !== BUILTIN) ?? null;
const roster = (agents) => agents.map((a) => `${a.label}${a.usable ? "" : "（不可用）"}`).join("、") || "没有";

/** 关掉开着的浮层（Esc），等它没了。 */
async function closePopovers(ctx) {
  await ctx.page.keyboard.press("Escape");
  await expect(ctx.page.locator('[data-slot="popover-content"]')).toHaveCount(0, { timeout: 5000 });
}

/** 像真人那样读某个下拉的候选：点开、逐项读值 / 文字 / 能不能选，Esc 关掉。 */
async function readOptionsOf(ctx, trigger) {
  await expect(trigger).toBeVisible({ timeout: 15000 });
  await trigger.click();
  const options = ctx.page.locator('[data-slot="popover-content"] [role="option"]');
  await expect(options.first()).toBeVisible({ timeout: 5000 });
  const rows = await options.evaluateAll((os) =>
    os.map((o) => ({
      value: o.getAttribute("data-option"),
      label: (o.textContent || "").trim(),
      disabled: o.hasAttribute("disabled"),
    })),
  );
  await closePopovers(ctx);
  return rows;
}

/** 分派者那一组里带 flash 的那一项（环境变量 JISHU_E2E_DISPATCH_MODEL 指定文案或值）；都没有 → null。 */
async function flashDispatcherModel(ctx) {
  const options = (await readPickerOptions(ctx, "dispatcher", "model")).filter((o) => o.value);
  const want = process.env.JISHU_E2E_DISPATCH_MODEL;
  const hit =
    options.find((o) => o.value === want || o.label === want) ?? (want ? null : options.find((o) => /flash/i.test(`${o.label} ${o.value}`)));
  if (!hit && want) ctx.skip(`分派模型下拉里没有「${want}」（现有：${options.map((o) => o.label).join("、")}）`);
  if (!hit) ctx.warn(`分派模型下拉里没有 flash 模型（现有：${options.map((o) => o.label).join("、")}），用表单默认的分派模型`);
  return hit ?? null;
}

/** 档案里挑一个满足条件的任务（最近有动静的在前）；没有 → null。 */
async function pickTask(ctx, predicate) {
  const tasks = (await listTasks(ctx)).filter(predicate);
  if (!tasks.length) return null;
  return [...tasks].sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))[0];
}

/** 「需要你处理」的右侧栏要是收成了胶囊（上一条用例或用户收的），点胶囊放回来；没收就不动。 */
async function expandAttention(ctx) {
  if (await ctx.page.locator('[data-right-sidebar][data-command-center-sidebar="attention"]').count()) return;
  const capsule = ctx.page.locator('[data-right-sidebar-capsule="需要你处理"], [data-right-sidebar-capsule="Needs your attention"]');
  if (await capsule.count()) await capsule.first().click();
}

/** 某一块界面文字里的汉字（英文态走查用；智能体名、项目名、时间线原文是数据，不在被查的元素里）。 */
async function cjkOf(locator) {
  const text = ((await locator.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();
  const hits = text.match(/[\u3400-\u9fff]+/g);
  return { text, cjk: hits ? [...new Set(hits)].join("、") : "" };
}

/** 会话页里此刻看得见的文字（压成一行）。 */
const convText = (ctx) =>
  leadConv(ctx)
    .innerText()
    .then((text) => text.replace(/\s+/g, " "))
    .catch(() => "");

/**
 * 经界面建一个「分步指定执行者」的任务（看板页签的新建任务表单），分派者 / 执行者都是内置智能体、分派模型 flash。
 * 和 `command-center.mjs` 的 `createTask` 同一条路，多的只是先点「分步指定执行者」、核对「方案出来后直接开始执行」
 * 这时勾不了。建完落在这个任务的看板上。
 */
async function createPerStepTask(ctx, { goal, scope = [] }) {
  await rememberLastSelection(ctx);
  const before = new Set((await listTasks(ctx)).map((t) => t.id));
  await openCreateForm(ctx);
  await expect(pickerTrigger(ctx, "dispatcher", "agent")).toBeEnabled({ timeout: 20000 });
  for (const role of ["dispatcher", "executor"]) {
    if ((await pickerTrigger(ctx, role, "agent").getAttribute("data-value")) === BUILTIN) continue;
    const offered = (await readPickerOptions(ctx, role, "agent")).some((o) => o.value === BUILTIN && !o.disabled);
    if (!offered) ctx.skip(`新建表单里${role === "dispatcher" ? "分派者" : "执行者"}的「智能体」选不了内置智能体`);
    await pickOption(ctx, role, "agent", BUILTIN);
  }
  await expect(pickerTrigger(ctx, "dispatcher", "model")).toBeEnabled({ timeout: 20000 });
  const model = await flashDispatcherModel(ctx);
  if (model) {
    await pickOption(ctx, "dispatcher", "model", model.value);
    await pickOption(ctx, "executor", "model", model.value);
  }
  await ctx.page.locator("#command-center-create-goal").fill(goal);
  const chips = ccPage(ctx).locator('[role="group"][aria-label="项目范围"]');
  for (const name of scope) {
    if (!(await chips.getByRole("button", { name, exact: true }).count())) {
      const toggle = ccPage(ctx).locator('button[data-create-scope-toggle][aria-expanded="false"]');
      if (await toggle.count()) await toggle.click();
    }
    const chip = chips.getByRole("button", { name, exact: true });
    if (!(await chip.count())) throw new Error(`「项目范围」里没有项目「${name}」可选`);
    await chip.click();
    await expect(chip).toHaveAttribute("aria-pressed", "true");
  }
  await ccPage(ctx).getByRole("radio", { name: "全托管", exact: true }).click();

  // 「执行者方式」：默认统一；点「分步指定执行者」之后「方案出来后直接开始执行」必须是灰的、没勾。
  await expect(modeGroup(ctx)).toHaveAttribute("data-create-executor-mode", "unified");
  await modeRadio(ctx, "per_step").click();
  await expect(modeGroup(ctx)).toHaveAttribute("data-create-executor-mode", "per_step");
  await expect(autoRunBox(ctx)).toBeDisabled();
  await expect(autoRunBox(ctx)).not.toBeChecked();

  await ccPage(ctx).getByRole("button", { name: START_TASK }).click();
  await expect(ctx.page.locator("#command-center-create-goal")).toHaveCount(0, { timeout: 20000 });
  let task = null;
  for (let i = 0; i < 40 && !task; i++) {
    task = (await listTasks(ctx)).find((t) => !before.has(t.id)) ?? null;
    if (!task) await ctx.app.sleep(300);
  }
  if (!task) throw new Error("点了「开始任务」后任务列表里没有多出任务");
  if (task.executor_mode !== "per_step") throw new Error(`建完读回的「执行者方式」是「${task.executor_mode}」，应是 per_step`);
  if (task.auto_run) throw new Error("分步指定的任务读回的「自动执行」竟是勾着的");
  (ctx.state.ccTasks ??= []).push(task.id);
  await showBoard(ctx);
  await expect(taskDetail(ctx, task.id)).toBeVisible({ timeout: 15000 });
  return task;
}

/** 等方案落地（或没拿到方案）。分步指定的任务出了方案一定停在「方案待确认」。 */
async function waitPerStepPlan(ctx, task, budgetMs = 300000) {
  const { detail } = await waitTask(ctx, task.id, (d) => d.steps.length > 0 && d.task.status !== "dispatching", { budgetMs });
  if (detail.task.status !== "confirming" || !detail.steps.length) {
    throw new Error(`方案没有停在「待确认方案」（状态 ${detail.task.status}）：${timeline(detail)}`);
  }
  return detail;
}

/** 在主智能体的会话里说一句（输入框打字、回车），等这句话的人的气泡出现。 */
async function sayToLead(ctx, text) {
  const conv = leadConv(ctx);
  await expect(conv).toBeVisible({ timeout: 20000 });
  const input = conv.locator("textarea").first();
  await expect(input).toBeEditable({ timeout: 30000 });
  await input.fill(text);
  await input.press("Enter");
  await expect(conv.locator('[data-user-message="true"]').filter({ hasText: text.slice(0, 12) })).toHaveCount(1, { timeout: 15000 });
}

/** 在方案确认面板里把某一步换成某个智能体（经下拉点）。 */
async function pickExecutorInPanel(ctx, taskId, stepId, agentId) {
  const trigger = planPanel(ctx, taskId).locator(`[data-step-executor-picker="${stepId}"] [data-picker="plan-agent"]`);
  await expect(trigger).toHaveAttribute("data-value", "", { timeout: 15000 });
  await trigger.click();
  await optionOf(ctx, agentId).click();
  await expect(trigger).toHaveAttribute("data-value", agentId, { timeout: 15000 });
}

/**
 * 「800 宽 + 右栏展开」量方案确认面板：面板里每张步骤卡的「执行：」那一行不折行、
 * 下拉和那一行都没被挤出面板、整页没出横向滚动条。量完把视口调回。返回量到的数。
 */
async function measureNarrow(ctx, panel, shotName) {
  const viewport = await ctx.page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  try {
    await ctx.app.setViewport({ width: 800, height: viewport.height });
    await ctx.app.sleep(900);
    await expandAttention(ctx);
    await expect(panel).toBeVisible({ timeout: 10000 });
    const got = await panel.evaluate((root) => {
      const px = (value) => Math.round(value);
      const vw = window.innerWidth;
      const box = root.getBoundingClientRect();
      const lines = [...root.querySelectorAll("[data-step-executor]")].map((el) => {
        const r = el.getBoundingClientRect();
        const font = parseFloat(getComputedStyle(el).fontSize) || 12;
        return { text: (el.textContent || "").trim().slice(0, 30), right: px(r.right), wrapped: r.height > font * 2 };
      });
      const pickers = [...root.querySelectorAll('[data-step-executor-picker] [data-picker="plan-agent"]')].map((el) => {
        const r = el.getBoundingClientRect();
        return { right: px(r.right), h: px(r.height) };
      });
      return {
        vw,
        docScrollW: document.documentElement.scrollWidth,
        panelOverflow: root.scrollWidth > root.clientWidth + 1,
        outside: [...lines, ...pickers].filter((x) => x.right > box.right + 1 || x.right > vw + 1).length,
        wrapped: lines.filter((line) => line.wrapped).map((line) => line.text),
        pickerHeights: [...new Set(pickers.map((p) => p.h))],
      };
    });
    await ctx.shot(shotName);
    return got;
  } finally {
    await ctx.app.setViewport(viewport);
    await ctx.app.sleep(400);
  }
}

/** 收尾：表单要是还开着（半路失败留下的草稿），经界面点「取消」。 */
async function clearFormDraft(ctx) {
  try {
    await openCreateForm(ctx);
    const typed = async (id) => ((await ctx.page.locator(`#${id}`).inputValue().catch(() => "")) || "").trim();
    if (!(await typed("command-center-create-goal")) && !(await typed("command-center-create-acceptance"))) return;
    await formCancel(ctx).click();
    await expect(startPage(ctx)).toBeVisible({ timeout: 8000 });
  } catch {
    // 收不掉不拖累结果（运行器会自己清输入框）。
  }
}

/**
 * 当前聊天智能体切回内置的。进过别家智能体的步骤会话（混合执行者那些用例）之后它会停在那一家，
 * 后面登记一次性项目的命令行跟着它走、会话记录就落不到内置智能体名下（CQ-11 因此被跳过过）。
 * 这一包都是按「内置智能体当原执行者」写的，所以收尾回内置的；菜单里没有这一项（这台机器没装）就什么都不做。
 */
async function backToBuiltinAgent(ctx) {
  const { app, page } = ctx;
  const want = "jishu-self";
  if ((await app.chatAgentId().catch(() => null)) === want) return;
  const trigger = page.locator("button[data-agent-switcher]").first();
  if (!(await trigger.isVisible().catch(() => false))) return;
  await trigger.click();
  const option = page.locator(`button[data-agent-switcher-option="${want}"]`).first();
  if (await option.isVisible().catch(() => false)) await option.click();
  else await page.keyboard.press("Escape").catch(() => {});
}

// ── CQ-12（「任务模式下不提供只读模式」）的几样 ──────────────

/** 发起页「+」右边那枚胶囊（审批方式；中英都认）点开后的选项文字——这一屏没有工具权限入口。 */
async function starterChipOptions(ctx) {
  const chip = ctx.page.locator('button[title="审批方式"], button[title="Approval mode"]').first();
  await expect(chip).toBeVisible({ timeout: 15000 });
  await ctx.app.dismiss();
  await chip.click();
  // 菜单项是触发钮的兄弟节点、自身没有 title（与访问权限菜单同一副 DOM，读法照 lib-pw 的 accessModeOptions）
  const items = chip.locator("xpath=..").locator("button:not([title])");
  await items.first().waitFor({ state: "visible", timeout: 3000 }).catch(() => {});
  const labels = [];
  for (const item of await items.all()) {
    const label = ((await item.locator("span").first().textContent().catch(() => "")) || "").trim();
    if (label) labels.push(label);
  }
  await ctx.app.dismiss();
  return labels;
}

/** 读当前输入区那枚访问权限胶囊：等它脱离「读取中…」，回标签与菜单选项。 */
async function accessFacts(ctx) {
  const trigger = ctx.page.locator('button[title="访问权限"]').first();
  await expect(trigger).toBeVisible({ timeout: 15000 });
  await expect
    .poll(async () => ((await trigger.textContent()) || "").trim(), { timeout: 20000 })
    .not.toBe("读取中…");
  const label = ((await trigger.textContent()) || "").trim();
  const options = await ctx.app.accessModeOptions();
  return { label, options };
}

/** 记运行前的访问档位（写法照 model-defaults-live：读不回来（undefined）与「未设置」（null）分开记）。 */
async function snapshotToolMode(ctx) {
  const agentId = await ctx.app.chatAgentId();
  const mode = await ctx.app.invoke("get_agent_tool_mode", { agentId }).catch(() => undefined);
  ctx.state.cq12ToolMode = { agentId, mode: mode ?? null };
  return ctx.state.cq12ToolMode;
}

/** 档位归位：与运行前一致就什么都不做；被动过就切回并读回核对。原值「未设置」（null）时设回「完全访问」——
 *  两档行为一样（未设置按完全访问生效），宁可丢显示、不许停在只读。 */
async function restoreToolModeCq12(ctx) {
  const saved = ctx.state.cq12ToolMode;
  if (!saved) return null;
  ctx.state.cq12ToolMode = null;
  const current = await ctx.app.invoke("get_agent_tool_mode", { agentId: saved.agentId }).catch(() => undefined);
  if (current === undefined) return "访问档位读不回来，没动";
  if ((current ?? null) === (saved.mode ?? null)) return "访问档位与运行前一致（没动过）";
  const want = saved.mode ?? "full";
  await ctx.app.invoke("set_agent_tool_mode", { agentId: saved.agentId, mode: want });
  const back = await ctx.app.invoke("get_agent_tool_mode", { agentId: saved.agentId });
  if ((back ?? null) !== want) {
    throw new Error(`还原核对不过：访问档位读回 ${back ?? "（空）"}，要的是 ${want}`);
  }
  return saved.mode == null
    ? `访问档位运行中被改过（读回 ${current}）——已设回「完全访问」（运行前是「未设置」，两档行为一样，显示不再回「未设置」）`
    : `访问档位运行中被改过（读回 ${current}）——已切回运行前的「${saved.mode}」`;
}

async function restorePolish(ctx) {
  try {
    return await ccRestore(ctx);
  } finally {
    ctx.state.sfTaskId = null;
    await backToBuiltinAgent(ctx).catch(() => {});
    await restoreChinese(ctx).catch(() => {});
  }
}

/** 本轮已经判定模型不可用就如实跳过。 */
const requireModel = (ctx) => {
  if (ctx.state.modelOk === false) ctx.skip("模型不可用（本轮已判定）");
};

/** 进某个步骤的会话，核对任务面板的「本步骤」写着执行者（分步指定的任务，S7）。 */
async function checkCurrentStepLine(ctx, step, taskId) {
  await enterStepSession(ctx, step);
  await expect(ctx.page.locator('[data-panel-id="session.command-center-step"]')).toBeVisible({ timeout: 20000 });
  const line = taskPopup(ctx).locator("[data-panel-step-executor-current]");
  await expect(line).toHaveText(EXECUTOR_LINE);
  const task = (await getTask(ctx, taskId)).task;
  const label = (await agentsOf(ctx)).find((a) => a.id === (step.agent_id ?? task.executor_agent_id))?.label ?? "";
  if (label) await expect(line).toContainText(label);
  return (await line.innerText()).trim();
}

/** 三步依次做的一次性任务目标（`first` 是第 1 步要做的事）。 */
const threeStepsGoal = (p, first) =>
  `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。必须按 1→2→3 的顺序做，后一步要等前一步完成（depends_on）：\n` +
  `1）${first}\n2）在项目根目录创建 cq-b.txt，内容一行 B。\n3）在项目根目录创建 cq-c.txt，内容一行 C。\n不要创建别的文件。（e2e ${nonce()}）`;

// ── 不要模型 ──────────────────────────────────────────────────────────────

export const commandCenterPolishCases = [
  {
    id: "CQ-1",
    name: "新建任务表单的「执行者方式」：默认统一执行者；切到「分步指定执行者」时「方案出来后直接开始执行」置灰、没勾、写明原因；切回去恢复",
    feature: "按步骤指定执行智能体 · 新建任务表单",
    steps: "左栏「新建任务」→ 切到「看板」页签（新建任务表单）→ 看「执行者方式」默认项 → 点「分步指定执行者」→ 看「方案出来后直接开始执行」和它下面的说明 → 点「统一执行者」→ 方向键再选一次 → 点「取消」",
    expect: "默认选着「统一执行者」；切到分步指定后勾选框禁用、没勾、下面写着原因，执行者那张卡的说明变成「作为每一步的默认执行者…」；切回去勾选框恢复成原来的样子；在「统一执行者」上按下方向键选到「分步指定执行者」；点「取消」回到发起页、任务列表没有多出任务",
    needs: "none",
    restore: async (ctx) => {
      await clearFormDraft(ctx);
    },
    // 判别线：默认不是统一 / 切到分步指定后还能勾 / 没写原因 / 切回去勾选框没恢复 / 取消后建了任务 —— 会红。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      const before = (await listTasks(ctx)).length;
      await openCreateForm(ctx);
      await expect(ctx.page.locator("#command-center-create-goal")).toBeVisible({ timeout: 20000 });
      await expect(pickerTrigger(ctx, "dispatcher", "agent")).toBeEnabled({ timeout: 20000 });

      await expect(modeGroup(ctx)).toHaveAttribute("data-create-executor-mode", "unified");
      await expect(modeRadio(ctx, "unified")).toHaveAttribute("aria-checked", "true");
      await expect(modeRadio(ctx, "per_step")).toHaveAttribute("aria-checked", "false");
      const box = autoRunBox(ctx);
      await expect(box).toBeEnabled();
      const checkedAtStart = await box.isChecked();
      await expect(ctx.page.getByText(/^(按步骤动手做|Does the actual work of each step)$/).first()).toBeVisible();

      await modeRadio(ctx, "per_step").click();
      await expect(modeGroup(ctx)).toHaveAttribute("data-create-executor-mode", "per_step");
      await expect(box).toBeDisabled();
      await expect(box).not.toBeChecked();
      await expect(ctx.page.locator("[data-create-auto-run-off]")).toHaveText(/分步指定的任务要先为每一步选执行者|never start right away/);
      await expect(ctx.page.getByText(/作为每一步的默认执行者|Used as the default for every step/).first()).toBeVisible();
      await ctx.shot(`CQ1-分步指定-${nonce()}`);

      await modeRadio(ctx, "unified").click();
      await expect(modeGroup(ctx)).toHaveAttribute("data-create-executor-mode", "unified");
      await expect(box).toBeEnabled();
      if ((await box.isChecked()) !== checkedAtStart) throw new Error("切回统一执行者后勾选框没有恢复成原来的样子");
      await expect(ctx.page.locator("[data-create-auto-run-off]")).toHaveCount(0);

      // 键盘：在「统一执行者」上按下方向键，选到「分步指定执行者」。
      await modeRadio(ctx, "unified").focus();
      await ctx.page.keyboard.press("ArrowDown");
      await expect(modeRadio(ctx, "per_step")).toHaveAttribute("aria-checked", "true");
      await expect(box).toBeDisabled();

      await formCancel(ctx).click();
      await expect(startPage(ctx)).toBeVisible({ timeout: 8000 });
      await ctx.app.sleep(400);
      if ((await listTasks(ctx)).length !== before) throw new Error("点了「取消」之后任务列表里多出了任务");
      return {
        默认: "统一执行者",
        分步指定时: "勾选框禁用、没勾、写了原因",
        切回去: checkedAtStart ? "恢复成勾着" : "恢复成没勾",
        键盘: "方向键选得中",
        取消后新建的任务数: 0,
      };
    },
  },
  {
    id: "CQ-2",
    name: "统一执行者的任务：看板步骤卡、方案确认面板、会话里的方案卡片、右上角任务弹窗都不显示每一步的执行者，也没有换执行者的入口",
    feature: "按步骤指定执行智能体 · 统一执行者不多显示",
    steps: "档案里挑一个统一执行者、已经有步骤的任务 → 看它的看板 → 切到「会话」页签看方案卡片 → 从能力中心打开「任务」面板",
    expect: "步骤卡上没有「执行：」那一行、没有「…」、没有执行者下拉、没有「全部恢复默认」；会话里的方案卡片不写执行者、没有下拉；任务面板的步骤行不写执行者",
    needs: "none",
    // 判别线：统一执行者的任务里出现了执行者那一行 / 「…」/ 执行者下拉 / 「全部恢复默认」—— 会红。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      const task = await pickTask(ctx, (t) => t.executor_mode === "unified" && t.total_steps > 0 && t.status !== "cancelled");
      if (!task) ctx.skip("档案里没有统一执行者、已经有步骤的任务（指挥台场景包 / 真实模型用例建过的才有）");
      await selectTask(ctx, task.id);
      const detailBox = taskDetail(ctx, task.id);
      await expect(detailBox.locator("li[data-step-id]").first()).toBeVisible({ timeout: 15000 });
      for (const selector of ["[data-step-executor]", "[data-step-more]", '[data-picker="plan-agent"]', "[data-plan-reset-executors]"]) {
        await expect(detailBox.locator(selector)).toHaveCount(0);
      }
      await ctx.shot(`CQ2-看板-${nonce()}`);

      const notes = {};
      await showChat(ctx);
      if (await leadConv(ctx).isVisible().catch(() => false)) {
        const capsule = ctx.page.locator("[data-lead-plan-capsule]");
        if (await capsule.count()) {
          const card = await openLeadPlan(ctx);
          await expect(card.locator("[data-plan-card-executor-picker]")).toHaveCount(0);
          await expect(card.locator('[data-picker="plan-card-agent"]')).toHaveCount(0);
          notes.方案卡片 = "没有两栏、没有下拉";
          await closeLeadPlan(ctx);
        } else notes.方案卡片 = "这条会话里没有方案胶囊，没测到";
        if (!(await ctx.page.locator('[data-panel-id="session.command-center-step"]').count())) {
          await openFromSessionHub(ctx, "session.command-center-step");
        }
        await expect(taskPopup(ctx)).toBeVisible({ timeout: 15000 });
        await expect(taskPopup(ctx).locator("[data-panel-step-executor], [data-panel-step-executor-current]")).toHaveCount(0);
        notes.任务面板 = "步骤行不写执行者";
        await ctx.shot(`CQ2-任务面板-${nonce()}`);
      } else {
        ctx.warn("这条任务的会话落盘已不在：会话里的方案卡片和任务面板没测到");
        notes.方案卡片 = "没测到";
        notes.任务面板 = "没测到";
      }
      return { 任务: task.id.slice(0, 8), 状态: task.status, 步骤数: task.total_steps, 看板: "没有执行者、没有「…」", ...notes };
    },
  },
  {
    id: "CQ-3",
    name: "出方案没拿到方案（超时 / 人点了停止）的任务：「需要你处理」里有一张「没有拿到方案」的卡，写明原因，给重试 / 调整方案 / 取消任务",
    feature: "出方案超时 / 人点停止之后的去向",
    steps: "档案里挑一个停在「需要你处理」、一个步骤都没有的任务 → 看右侧栏里的卡 → 点「调整方案」看输入框",
    expect: "卡上写着「没有拿到方案」和时间线上放弃的那一句原因；有重试、调整方案、取消任务三个按钮；点「调整方案」出一行输入框（不点任何会改任务的按钮）",
    needs: "none",
    // 判别线：没有这张卡 / 卡上没有原因 / 少了哪个按钮 / 点「调整方案」没有输入框 —— 会红。
    // 档案里没有这样的任务时如实跳过（CQ-7、CQ-8 跑过之后会留下一个；带 --cleanup 跑时收尾会删掉）。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      const task = await pickTask(ctx, (t) => t.status === "attention" && t.total_steps === 0);
      if (!task) ctx.skip("档案里没有「需要你处理」且还没有方案的任务（CQ-7 / CQ-8 建过、没清理的才有）");
      const detail = await getTask(ctx, task.id);
      const reason = [...detail.events].reverse().find((e) => e.kind === "dispatch_gave_up")?.text ?? "";
      await selectTask(ctx, task.id);
      await expandAttention(ctx);
      const card = planFailedCard(ctx);
      await expect(card).toBeVisible({ timeout: 15000 });
      await expect(card.locator("h3")).toHaveText(/^(没有拿到方案|No plan was produced)$/);
      if (reason) await expect(card).toContainText(reason.slice(0, 24));
      for (const name of [RETRY, ADJUST, CANCEL_TASK]) await expect(card.getByRole("button", { name })).toBeVisible();
      await ctx.shot(`CQ3-没有拿到方案-${nonce()}`);
      await card.getByRole("button", { name: ADJUST }).click();
      await expect(card.getByRole("textbox", { name: /^(调整要求|Adjustment)$/ })).toBeVisible();
      await ctx.shot(`CQ3-调整方案-${nonce()}`);
      // 什么都不点：这一块只看卡的模样。
      return { 任务: task.id.slice(0, 8), 原因: reason.slice(0, 80), 按钮: "重试 / 调整方案 / 取消任务", 调整方案: "点开有一行输入框" };
    },
  },
  {
    id: "CQ-9",
    name: "英文界面：执行者方式、分步指定时的说明、方案确认面板的执行者下拉与「Reset all to default」、「No plan was produced」的卡都是英文",
    feature: "按步骤指定执行智能体 · i18n",
    steps: "切英文 → 打开新建任务表单看「执行者方式」两项和分步指定时的说明 → 点「取消」→ 档案里有待确认方案的分步指定任务就看一眼方案确认面板 → 档案里有「没有拿到方案」的任务就看一眼那张卡 → 收尾切回中文",
    expect: "「Executor mode」「Single executor」「Per-step executors」；分步指定时勾选框下面那句是英文、这几块自己的文字里没有汉字；方案确认面板的执行者下拉第一项是「Default (…)」、改过之后按钮是「Reset all to default」；卡是「No plan was produced」，三个按钮是英文",
    needs: "none",
    restore: async (ctx) => {
      await clearFormDraft(ctx);
      await restoreChinese(ctx).catch(() => {});
    },
    // 判别线：英文界面下这几处出现汉字（智能体名、项目名、步骤标题、时间线原文是数据，不在被查的元素里）—— 会红。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      await switchToEnglish(ctx);
      await openCreateForm(ctx);
      await expect(ctx.page.locator("#command-center-create-goal")).toBeVisible({ timeout: 20000 });
      await expect(pickerTrigger(ctx, "dispatcher", "agent")).toBeEnabled({ timeout: 20000 });
      await expect(modeGroup(ctx)).toHaveAttribute("data-create-executor-mode", "unified");
      await modeRadio(ctx, "per_step").click();
      await expect(autoRunBox(ctx)).toBeDisabled();
      const off = await cjkOf(ctx.page.locator("[data-create-auto-run-off]"));
      if (!/never start right away/.test(off.text)) throw new Error(`英文界面下分步指定的说明不是英文那句：「${off.text}」`);
      const field = await cjkOf(ctx.page.locator("[data-create-executor-mode-field]"));
      if (field.cjk) throw new Error(`英文界面下「执行者方式」里有汉字（${field.cjk}）：「${field.text.slice(0, 120)}」`);
      await ctx.shot(`CQ9-English-${nonce()}`);
      await formCancel(ctx).click();
      await expect(startPage(ctx)).toBeVisible({ timeout: 8000 });

      const notes = {};
      const perStep = await pickTask(ctx, (t) => t.executor_mode === "per_step" && t.total_steps > 0 && t.status === "confirming");
      if (perStep) {
        await selectTask(ctx, perStep.id);
        await expandAttention(ctx);
        const panel = planPanel(ctx, perStep.id);
        await expect(panel).toBeVisible({ timeout: 15000 });
        const rows = await readOptionsOf(ctx, panel.locator('[data-picker="plan-agent"]').first());
        if (!rows[0] || !/^Default \(.+\)$/.test(rows[0].label)) throw new Error(`英文界面下拉第一项不是「Default (…)」：${JSON.stringify(rows[0])}`);
        const changed = await panel
          .locator('[data-picker="plan-agent"]')
          .evaluateAll((els) => els.filter((el) => (el.getAttribute("data-value") || "") !== "").length);
        const reset = panel.locator("[data-plan-reset-executors]");
        await expect(reset).toHaveCount(changed > 0 ? 1 : 0);
        if (changed > 0) await expect(reset).toHaveText("Reset all to default");
        notes.方案确认面板 = `下拉第一项「${rows[0].label}」`;
      } else {
        ctx.warn("档案里没有待确认方案的分步指定任务：方案确认面板的英文没测到");
        notes.方案确认面板 = "没测到";
      }
      const failed = await pickTask(ctx, (t) => t.status === "attention" && t.total_steps === 0);
      if (failed) {
        await selectTask(ctx, failed.id);
        await expandAttention(ctx);
        const card = planFailedCard(ctx);
        await expect(card).toBeVisible({ timeout: 15000 });
        await expect(card.locator("h3")).toHaveText("No plan was produced");
        for (const name of [RETRY, ADJUST, CANCEL_TASK]) await expect(card.getByRole("button", { name })).toBeVisible();
        notes.没有拿到方案的卡 = "英文";
      } else {
        ctx.warn("档案里没有「没有拿到方案」的任务：这张卡的英文没测到");
        notes.没有拿到方案的卡 = "没测到";
      }
      await ctx.shot(`CQ9-English-档案-${nonce()}`);
      return { 新建表单: "Executor mode / Single executor / Per-step executors", ...notes };
    },
  },
  {
    id: "CQ-13",
    name: "「换执行者重做」：要换成的智能体不能用于任务时，后端拒绝、这一步原样不动（界面上的置灰只是提示）",
    feature: "换执行者重做 × 候选校验",
    steps: "档案里挑一个走完的、有已做完 / 失败 / 已打断步骤的任务（没有就如实跳过）→ 拿一个不在可用列表里的智能体号去换执行者重做 → 再拿清单里装了、但不能用于任务的那一家（有就核）→ 读回这一步和时间线",
    expect: "后端拒绝，写明不能用于任务的原因；这一步一个字段没变，时间线也没多一笔",
    needs: "none",
    // 判别线：后端没拦（那一次调用返回成功）/ 这一步被换了人 / 时间线上多了「换执行者重做」—— 会红。
    // 这一条是本积木唯一的例外：经命令层发「换执行者重做」。界面上不能用于任务的智能体本来就是置灰的、点不到，
    // 这一道后端校验只有从命令层才够得着；发出去的两次都必须被拒绝。挑的是走完的任务：没有在跑的步骤，
    // 读回前后不一样就只能是这两次调用动了它。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      const task = await pickTask(ctx, (t) => (t.status === "done" || t.status === "cancelled") && t.completed_steps > 0);
      if (!task) ctx.skip("档案里没有走完的、带已完成步骤的任务：这一条的前提不成立");
      const before = await getTask(ctx, task.id);
      const step = byPosition(before.steps).find((s) => ["completed", "failed", "interrupted"].includes(s.status));
      if (!step) ctx.skip(`任务 ${task.id.slice(0, 8)} 没有已做完 / 失败 / 已打断的步骤`);
      const agents = await agentsOf(ctx);
      const refusedWith = async (agentId) => {
        try {
          await ctx.app.invoke("session_handoff_redo_step", { stepId: step.id, agentId, reason: "e2e：核后端拦不拦" });
          return null;
        } catch (error) {
          return String(error?.message ?? error);
        }
      };
      // ① 不在可用列表里的
      const ghost = await refusedWith("e2e-no-such-agent");
      if (!ghost) throw new Error("拿一个不在可用列表里的智能体去换执行者重做，后端没有拦");
      if (!ghost.includes("不能用于任务") || !ghost.includes("不能换它重做这一步")) throw new Error(`拒绝的理由不对：「${ghost}」`);
      // ② 清单里有、但不能用于任务的那一家（没装 / 事件不经过指挥台）；清单里没有就如实记下
      const unusable = agents.find((a) => !a.usable) ?? null;
      const listed = unusable ? await refusedWith(unusable.id) : null;
      if (unusable && (!listed || !listed.includes("不能换它重做这一步"))) {
        throw new Error(`拿清单里不能用于任务的「${unusable.label}」去换执行者重做，后端没拦或者理由不对：「${listed}」`);
      }
      // 读回：这一步、时间线都没动
      const after = await getTask(ctx, task.id);
      const same = after.steps.find((s) => s.id === step.id);
      if (JSON.stringify(same) !== JSON.stringify(step)) throw new Error(`被拒绝的那一次还是动了这一步：${JSON.stringify(step)} → ${JSON.stringify(same)}`);
      if (after.events.length !== before.events.length) throw new Error(`被拒绝的那一次还在时间线上多写了 ${after.events.length - before.events.length} 笔`);
      await ctx.shot(`CQ13-被拒绝后-${nonce()}`);
      return {
        任务: task.id.slice(0, 8),
        步骤: step.position,
        不在可用列表里的: ghost,
        "装了但不能用于任务的": unusable ? listed : "清单里没有这样的智能体，这一半没核到",
        读回: "这一步、时间线都没变",
      };
    },
  },
];

// ── 要模型（一律 flash）──────────────────────────────────────────────────

/** 方案很长的目标：让分派者出方案那一轮明显超过最短的等待时间（60 秒）。 */
const longPlanGoal = (p, steps, chars) =>
  `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。给这个项目写一份完整的使用说明，拆成很多小步来做：` +
  `方案至少要有 ${steps} 步，每一步只做一小件事，写清楚具体做什么（不少于 ${chars} 个字）和怎样算做完；不要合并步骤、不要省略、不要只给概要。不要创建别的文件。（e2e ${nonce()}）`;

/** 主智能体先问人时替人答一句（只答一次），让它接着出方案。 */
async function answerOnce(ctx, conv, state) {
  if (state.answered || (await questionCards(conv).count()) === 0) return;
  state.answered = true;
  await answerQuestion(ctx, { customText: "不用再确认，按你定的直接出方案。" }).catch(() => {});
}

export const commandCenterPolishModelCases = [
  {
    id: "CQ-4",
    name: "分步指定的任务：方案确认面板每张步骤卡带执行者下拉、默认都选着默认执行者；主智能体不替你挑；换一步再「全部恢复默认」；800 宽 + 右栏展开不折行",
    feature: "按步骤指定执行智能体 · 方案确认面板",
    steps: "一次性项目 → 新建任务表单选「分步指定执行者」建任务（分派模型 flash）→ 等方案出来 → 看「分派方案」面板 → 压到 800 宽量一遍 → 把第 2 步换成另一个可用的智能体 → 点「全部恢复默认」→ 取消任务",
    expect: "任务停在待确认方案；每张卡都有执行者下拉、选中的都是「默认（默认执行者）」（方案里每一步的执行者都是空的），卡上没有「…」；下拉第一项是默认，不能用的智能体照常列出、禁用；800 宽 + 右栏展开时「执行：」那一行不折行、下拉不出面板、整页没有横向滚动条；换完第 2 步读回就是那一家、时间线多一笔执行者变更；恢复默认后都回到默认、时间线再多一笔，任务还在待确认方案",
    needs: "model",
    timeoutMs: 900000,
    restore: restorePolish,
    // 判别线：方案出来后直接开始执行了 / 下拉的个数不等于步骤数 / 默认项不是默认执行者 / 某一步被主智能体指定了执行者 / 不能用的智能体选得了 /
    // 800 宽下折行、被挤出面板或整页出横向滚动条 / 换了读回不是那一家 / 时间线没有这一笔 / 「全部恢复默认」没出现或点了没恢复 —— 会红。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      requireModel(ctx);
      const [p] = await prepareProjects(ctx, "e2e-cq4-");
      const task = await createPerStepTask(ctx, {
        goal: threeStepsGoal(p, "在项目根目录创建 cq-a.txt，内容一行 A。"),
        scope: [p.name],
      });
      const detail = await waitPerStepPlan(ctx, task);
      await selectTask(ctx, task.id);
      await expandAttention(ctx);
      const panel = planPanel(ctx, task.id);
      await expect(panel).toBeVisible({ timeout: 15000 });
      const problems = [];

      const pickers = panel.locator('[data-picker="plan-agent"]');
      await expect(pickers).toHaveCount(detail.steps.length);
      for (let i = 0; i < detail.steps.length; i += 1) await expect(pickers.nth(i)).toHaveAttribute("data-value", "");
      if (detail.steps.some((step) => (step.agent_id ?? "") !== "")) {
        problems.push(`主智能体替你挑了执行者：${JSON.stringify(detail.steps.map((step) => [step.position, step.agent_id]))}`);
      }
      await expect(panel.locator("[data-step-executor]")).toHaveCount(detail.steps.length);
      for (let i = 0; i < detail.steps.length; i += 1) await expect(panel.locator("[data-step-executor]").nth(i)).toHaveText(EXECUTOR_LINE);
      await expect(panel.locator("[data-step-more]")).toHaveCount(0);
      await expect(panel.locator("[data-plan-reset-executors]")).toHaveCount(0);

      // 800 宽 + 右栏展开。
      const narrow = await measureNarrow(ctx, panel, `CQ4-800宽-${nonce()}`);
      if (narrow.docScrollW > narrow.vw + 1) problems.push(`800 宽时整页出了横向滚动条（滚动宽 ${narrow.docScrollW}，视口 ${narrow.vw}）`);
      if (narrow.outside > 0) problems.push(`800 宽时有 ${narrow.outside} 处被挤出面板`);
      if (narrow.panelOverflow) problems.push("800 宽时方案确认面板自己横向溢出");
      if (narrow.wrapped.length) problems.push(`800 宽时「执行：」那一行折了行：「${narrow.wrapped.join("」「")}」`);
      await ctx.shot(`CQ4-方案确认面板-${nonce()}`);

      // 下拉的候选：第一项是「默认（…）」；不能用的智能体照常列出、禁用。
      const rows = await readOptionsOf(ctx, pickers.first());
      if (!rows[0] || rows[0].value !== "" || !/^默认（.+）$|^Default \(.+\)$/.test(rows[0].label)) {
        problems.push(`下拉第一项不是「默认（默认执行者）」：${JSON.stringify(rows[0])}`);
      }
      const agents = await agentsOf(ctx);
      for (const agent of agents.filter((a) => !a.usable)) {
        const row = rows.find((r) => r.value === agent.id);
        if (!row || !row.disabled) problems.push(`不能用的智能体「${agent.id}」在下拉里${row ? "没有禁用" : "没有列出来"}`);
      }

      // 换第 2 步（除默认执行者外要有别的可用智能体才换得了）。
      const other = otherUsable(agents);
      const switched = other !== null && detail.steps.length >= 2;
      if (other !== null && detail.steps.length >= 2) {
        const stepId = byPosition(detail.steps)[1].id;
        await pickers.nth(1).click();
        await optionOf(ctx, other.id).click();
        await expect(pickers.nth(1)).toHaveAttribute("data-value", other.id, { timeout: 15000 });
        await expect(panel.locator(`[data-step-executor="${stepId}"]`)).toContainText(EXECUTOR_LINE);
        const afterSwitch = await getTask(ctx, task.id);
        const agentAfterSwitch = afterSwitch.steps.find((s) => s.id === stepId)?.agent_id ?? "";
        if (agentAfterSwitch !== other.id) problems.push(`换完读回，第 2 步的执行者是「${agentAfterSwitch || "默认"}」，不是「${other.label}」`);
        if (!afterSwitch.events.some((e) => e.kind === "step_agent_changed" && e.step_id === stepId)) problems.push("换了执行者，时间线里没有这一笔");
        await ctx.shot(`CQ4-换了第2步-${nonce()}`);

        await panel.locator("[data-plan-reset-executors]").click();
        await expect(pickers.nth(1)).toHaveAttribute("data-value", "", { timeout: 15000 });
        await expect(panel.locator("[data-plan-reset-executors]")).toHaveCount(0);
        const reset = await getTask(ctx, task.id);
        if (reset.steps.some((s) => (s.agent_id ?? "") !== "")) {
          problems.push(`「全部恢复默认」之后还有步骤指定着执行者：${JSON.stringify(reset.steps.map((s) => [s.position, s.agent_id]))}`);
        }
        const changes = reset.events.filter((e) => e.kind === "step_agent_changed").length;
        if (changes !== 2) problems.push(`「全部恢复默认」之后时间线里执行者变更应有 2 笔，实际 ${changes} 笔`);
        if (reset.task.status !== "confirming") problems.push(`换执行者之后任务状态变成了「${reset.task.status}」，应还在待确认方案`);
      } else {
        ctx.warn("除默认执行者外没有别的可用智能体（或方案不足两步）：换执行者 / 全部恢复默认没测到");
      }
      await cancelTaskGui(ctx, task.id);
      if (problems.length) throw new Error(problems.join("；"));
      return {
        任务: task.id.slice(0, 8),
        步骤数: detail.steps.length,
        下拉: `${detail.steps.length} 个，默认都选着默认执行者`,
        候选第一项: rows[0]?.label,
        "800宽": `整页滚动宽 ${narrow.docScrollW} / 视口 ${narrow.vw}，下拉高 ${narrow.pickerHeights.join("/")}px`,
        换执行者与恢复默认: switched ? `换成 ${other.label}，再全部恢复默认` : "没测到",
      };
    },
  },
  {
    id: "CQ-5",
    name: "分步指定的任务：会话里的方案卡片每一步显示执行者、待确认时能在卡片上换；看板面板同步；开始后执行中的步骤没有「…」、还没开始的有，在「…」里换人；右上角任务弹窗和步骤会话的「本步骤」也写执行者",
    feature: "按步骤指定执行智能体 · 方案卡片 / 步骤卡「…」/ 任务弹窗",
    steps: "一次性项目 → 分步指定建任务（第 1 步先跑一条约 3 分钟的命令，后两步等着）→ 等方案 → 会话页签：在方案卡片上把最后一步换成另一个可用智能体 → 回看板看面板同步 → 点「开始执行」→ 等第 1 步在跑：执行中的步骤没有「…」、还没开始的有 → 在「…」里换一步 → 会话页签打开右上角「任务」弹窗 → 进正在跑的那一步的会话看「本步骤」→ 取消任务",
    expect: "卡片每一步写着「执行：」、待确认且没开始的步骤带下拉，换了之后档案里就是那一家、时间线有一笔，看板的面板同步；开始后执行中的步骤没有「…」，还没开始的有；在「…」里换完档案和时间线都对；任务弹窗每一步写着执行者；步骤会话的「本步骤」也写着",
    needs: "model",
    timeoutMs: 1500000,
    restore: restorePolish,
    // 判别线：卡片不写执行者 / 待确认的步骤没有下拉 / 换了档案没变 / 看板面板没同步 / 执行中的步骤还有「…」/ 还没开始的没有 /
    // 在「…」里换完档案或时间线不对 / 任务弹窗或「本步骤」不写执行者 —— 会红。
    // 除内置智能体外没有别的可用智能体时如实跳过；方案把几步排成同时开始时「…」那一半如实记没测到。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      requireModel(ctx);
      const agents = await agentsOf(ctx);
      const other = otherUsable(agents);
      if (!other) ctx.skip(`除内置智能体外没有别的可用智能体（现有：${roster(agents)}）：换执行者这条真实路径前提不成立`);
      const [p] = await prepareProjects(ctx, "e2e-cq5-");
      const task = await createPerStepTask(ctx, {
        goal: threeStepsGoal(
          p,
          `在项目根目录【前台】执行这一条命令并等它跑完（约 3 分钟；不要放后台、不要缩短时间、不要换成别的命令）：${LONG_COMMAND}；跑完后在项目根目录创建 cq-a.txt，内容一行 A。`,
        ),
        scope: [p.name],
      });
      const landed = await waitPerStepPlan(ctx, task);
      if (landed.steps.length < 2) ctx.skip(`方案只有 ${landed.steps.length} 步，换执行者之后的对照看不出来`);
      const ordered = byPosition(landed.steps);
      const problems = [];

      // 会话里的方案卡：点输入框上方的胶囊展开面板；每一步固定两栏。
      await showChat(ctx);
      const card = await openLeadPlan(ctx);
      const tiles = card.locator("[data-plan-card-step]");
      await expect(tiles).toHaveCount(landed.steps.length);
      for (let i = 0; i < landed.steps.length; i += 1) await expect(tiles.nth(i).locator('[data-picker="plan-card-agent"]')).toHaveAttribute("data-value", "");
      const last = ordered[ordered.length - 1];
      const lastTile = card.locator(`[data-plan-card-step="${last.id}"]`);
      const lastPicker = lastTile.locator('[data-picker="plan-card-agent"]');
      await expect(lastPicker).toHaveAttribute("data-value", "");
      await ctx.shot(`CQ5-会话卡片-${nonce()}`);
      await lastPicker.click();
      await optionOf(ctx, other.id).click();
      await expect(lastPicker).toHaveAttribute("data-value", other.id, { timeout: 15000 });
      await expect(lastPicker).toContainText(other.label);
      const switched = await getTask(ctx, task.id);
      if ((switched.steps.find((s) => s.id === last.id)?.agent_id ?? "") !== other.id) problems.push("在方案卡片上换了最后一步，档案里没变");
      if (!switched.events.some((e) => e.kind === "step_agent_changed" && e.step_id === last.id)) problems.push("在方案卡片上换了执行者，时间线里没有这一笔");

      // 看板的方案确认面板：和卡片是同一份数据（先收起方案面板，它开着时接住整页的点击）。
      await closeLeadPlan(ctx);
      await selectTask(ctx, task.id);
      await expandAttention(ctx);
      const panel = planPanel(ctx, task.id);
      await expect(panel).toBeVisible({ timeout: 15000 });
      await expect(panel.locator(`[data-step-executor-picker="${last.id}"] [data-picker="plan-agent"]`)).toHaveAttribute("data-value", other.id);
      await ctx.shot(`CQ5-看板同步-${nonce()}`);

      // 开始执行：等有一步正在跑、有了会话；执行中的步骤没有「…」，还没开始的有。
      await panel.getByRole("button", { name: START_RUN }).click();
      await expect
        .poll(async () => (await getTask(ctx, task.id)).task.status, { timeout: 30000 })
        .not.toBe("confirming");
      await expect
        .poll(async () => (await getTask(ctx, task.id)).steps.some((s) => s.status === "running" && s.session_id), { timeout: 120000 })
        .toBe(true);
      const running = await getTask(ctx, task.id);
      const runningStep = running.steps.find((s) => s.status === "running" && s.session_id) ?? null;
      if (!runningStep) throw new Error(`点了「开始执行」之后没有正在执行的步骤：${timeline(running)}`);
      for (const step of running.steps) {
        const row = stepCardOf(ctx, task.id, step.id);
        await expect(row.locator("[data-step-executor]")).toHaveText(EXECUTOR_LINE);
        if (step.status === "running") await expect(row.locator("[data-step-more]")).toHaveCount(0);
        if (isIdle(step)) await expect(row.locator("[data-step-more]")).toHaveCount(1);
      }
      await ctx.shot(`CQ5-执行中-${nonce()}`);

      // 在「…」里改一步还没开始的执行者。「换执行者」并进了「编辑」：
      // 「…」→ 编辑（data-step-more-item="edit"）→ 卡片底部出编辑表单（data-step-editor="edit"，
      // 带步骤号）→ 表单里「执行者」下拉（data-picker="step-editor-agent"）选别家 → 保存
      // （data-step-editor-submit）。直接调整会记一版方案（时间线上 plan_revision 那一笔）。
      const idle = byPosition(running.steps).find((s) => s.id !== runningStep.id && isIdle(s)) ?? null;
      let switchedByMore = "没测到";
      if (idle) {
        const row = stepCardOf(ctx, task.id, idle.id);
        await row.locator("[data-step-more]").click();
        await ctx.page.locator('[data-step-more-item="edit"]').click();
        const editor = row.locator(`[data-step-editor="edit"][data-step-editor-step="${idle.id}"]`);
        await expect(editor).toBeVisible({ timeout: 15000 });
        const picker = editor.locator('[data-picker="step-editor-agent"]');
        await expect(picker).toHaveAttribute("data-value", "");
        await picker.click();
        await optionOf(ctx, other.id).click();
        await expect(picker).toHaveAttribute("data-value", other.id, { timeout: 15000 });
        await editor.locator("[data-step-editor-submit]").click();
        await expect(editor).toHaveCount(0, { timeout: 15000 });
        const afterMore = await getTask(ctx, task.id);
        if ((afterMore.steps.find((s) => s.id === idle.id)?.agent_id ?? "") !== other.id) problems.push(`在「…」里换了第 ${idle.position} 步，档案里没变`);
        if (!afterMore.events.some((e) => e.kind === "plan_revision")) problems.push("直接编辑了步骤，时间线里没有方案修订那一笔");
        switchedByMore = `第 ${idle.position} 步换成 ${other.label}`;
      } else {
        ctx.warn("除了正在跑的那一步，别的步骤都已经开始了：在「…」里改执行者没测到");
      }

      // 右上角「任务」弹窗（主智能体的会话里）：每一步写着执行者。
      await showChat(ctx);
      if (!(await ctx.page.locator('[data-panel-id="session.command-center-step"]').count())) {
        await openFromSessionHub(ctx, "session.command-center-step");
      }
      await expect(taskPopup(ctx)).toBeVisible({ timeout: 15000 });
      const executorRows = taskPopup(ctx).locator("[data-panel-step-list] [data-panel-step-executor]");
      await expect(executorRows).toHaveCount(running.steps.length);
      for (let i = 0; i < running.steps.length; i += 1) await expect(executorRows.nth(i)).toHaveText(EXECUTOR_LINE);
      await ctx.shot(`CQ5-任务弹窗-${nonce()}`);

      // 步骤会话里的「本步骤」也写执行者。
      const currentLine = await checkCurrentStepLine(ctx, runningStep, task.id);

      await cancelTaskGui(ctx, task.id);
      if (problems.length) throw new Error(problems.join("；"));
      return {
        任务: task.id.slice(0, 8),
        会话卡片: `每一步写执行者；最后一步换成 ${other.label}`,
        看板面板: "同步",
        执行中: "正在执行的步骤没有「…」，还没开始的有",
        "在「…」里换": switchedByMore,
        任务弹窗: "每一步写执行者",
        本步骤: currentLine,
      };
    },
  },
  {
    id: "CQ-6",
    name: "真实出方案不闪代码块：一句话发起一个事项明确的任务，从主智能体回话到方案落地一直盯着会话——没有 jishu-action 代码块、不露方案原文，直接是方案卡片",
    feature: "动作块在直播里的显示",
    steps: "一次性项目 → 一句话发起任务（事项明确）→ 主智能体回话那一轮每 150 毫秒读一次会话、出方案那一轮每 700 毫秒读一次 → 等方案落地 → 核对方案卡片 → 读主智能体会话的落盘记录，看方案是经工具交的还是在回复里写动作块交的",
    expect: "全程没有把动作块当普通代码块画出来（代码块的语言是 jishu-action、或文字里露出 jishu-action），也没露出方案的原文；方案卡片上的步骤 = 任务的步骤；任务停在待确认方案。方案怎么交的以落盘记录为准：调了 jishu_action 工具 = 经工具交，回复文字里没有动作块，「正在读取主智能体的决定…」的占位和「主智能体的决定」小条按设计不画；没调工具 = 在回复里写动作块，这时占位和小条该看得到，看不到才算没核对",
    needs: "model",
    timeoutMs: 900000,
    restore: restorePolish,
    // 判别线：直播期间出现了语言是 jishu-action 的普通代码块 / 露出了 jishu-action 字样或方案原文 /
    // 卡片和任务步骤对不上 / 方案没停在待确认方案 —— 会红。
    // 占位和小条只在「主智能体在回复末尾写动作块」那条路上出现：内置智能体经 jishu_action 工具交动作，一次调用就把
    // 验收标准和方案一起交上来，那次调用后面紧跟的是方案卡片——这两样不画是设计，不能记成没核对；走哪条路读落盘记录。
    // 写动作块的那种智能体由 one-turn 的 OT-3 走。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      requireModel(ctx);
      await ensureNotAutoRun(ctx);
      const [p] = await prepareProjects(ctx, "e2e-cq6-");
      const goal = `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。只做一件事：在项目根目录创建 cq-l2.txt，内容一行 hi。不要创建别的文件。（e2e ${nonce()}）`;
      const task = await startFromConversation(ctx, goal);
      const conv = leadConv(ctx);
      const leaks = [];
      let sawPending = false;
      let sawDecision = false;
      let leakShot = false;
      let detail = await getTask(ctx, task.id);
      const t0 = Date.now();
      while (Date.now() - t0 < 420000) {
        const approval = await ctx.app.approvalCard().catch(() => null);
        if (approval) await ctx.app.clickApproval("deny", `CQ6:${task.id.slice(0, 6)}`).catch(() => {});
        const snapshot = await conv
          .evaluate((root) => {
            const codes = [...root.querySelectorAll("pre code")].map((el) => ({
              language: typeof el.className === "string" ? el.className : "",
              text: el.textContent || "",
            }));
            return {
              raw: codes.filter((c) => /(^|\s)language-jishu-action(\s|$)/.test(c.language) || c.text.includes("jishu-action")),
              pending: root.querySelectorAll('[data-lead-action="pending"]').length,
              decisions: root.querySelectorAll("[data-lead-action]").length - root.querySelectorAll('[data-lead-action="pending"]').length,
              text: root.textContent || "",
            };
          })
          .catch(() => null);
        if (snapshot) {
          for (const block of snapshot.raw) leaks.push(`动作块按普通代码块画了出来：「${block.text.slice(0, 60)}」`);
          for (const needle of ["jishu-action", '"depends_on"', "```jishu-plan", "JISHU-", "你是任务分派者"]) {
            if (snapshot.text.includes(needle)) leaks.push(`会话里露出了「${needle}」`);
          }
          if (snapshot.pending > 0) {
            if (!sawPending) await ctx.shot(`CQ6-占位-${nonce()}`);
            sawPending = true;
          }
          if (snapshot.decisions > 0) sawDecision = true;
          if (snapshot.raw.length && !leakShot) {
            leakShot = true;
            await ctx.shot(`CQ6-泄漏现场-${nonce()}`);
          }
        }
        if (leaks.length > 6) break;
        if (
          (detail.steps.length > 0 && detail.task.status !== "dispatching") ||
          ENDED.includes(detail.task.status) ||
          detail.events.some((e) => e.kind === "dispatch_gave_up" || e.kind === "talk_action_failed")
        ) {
          break;
        }
        await ctx.app.sleep(300);
        detail = await getTask(ctx, task.id);
      }
      if (leaks.length) {
        await cancelTaskGui(ctx, task.id).catch(() => {});
        throw new Error([...new Set(leaks)].join("；"));
      }
      if (detail.task.status !== "confirming" || !detail.steps.length) {
        throw new Error(`方案没有停在「待确认方案」（状态 ${detail.task.status}）：${timeline(detail)}`);
      }
      const card = await openLeadPlan(ctx);
      await expect(card).toHaveAttribute("data-plan-card-state", "awaiting");
      await expect(card.locator("[data-plan-card-step]")).toHaveCount(detail.steps.length);
      for (const step of detail.steps) await expect(card.locator(`[data-plan-card-step="${step.id}"]`)).toContainText(step.title);
      await expect(planDivider(ctx)).toHaveCount(0);
      // 方案是怎么交的，以主智能体会话的落盘记录为准（工具结果里有没有 jishu_action）：
      // 经工具交的，回复文字里没有动作块，占位和小条按设计不画；在回复里写动作块交的，这两样该看得到
      const leadSid = detail.task.dispatcher_session_id;
      const viaTool =
        leadSid && !leadSid.startsWith("pending-")
          ? (readSessionUsers(leadSid.slice(0, 8), ctx.since, [])?.tools.some((t) => t.name === "jishu_action") ?? null)
          : null;
      if (viaTool === null) {
        ctx.warn("读不到主智能体会话的落盘记录，分不清方案是经工具交的还是在回复里写动作块交的：「占位」「主智能体的决定」这两条没核对");
      } else if (!viaTool) {
        if (!sawPending) ctx.warn("主智能体在回复里写了动作块，却没看到占位「正在读取主智能体的决定…」");
        if (!sawDecision) ctx.warn("主智能体在回复里写了动作块，会话里却没有「主智能体的决定」小条");
      }
      await ctx.shot(`CQ6-方案落地-${nonce()}`);
      await closeLeadPlan(ctx);
      await showBoard(ctx);
      await cancelTaskGui(ctx, task.id);
      return {
        任务: task.id.slice(0, 8),
        分派模型: `${task.dispatcher_provider}/${task.dispatcher_model}`,
        泄漏: 0,
        方案怎么交的: viaTool === null ? "分不清" : viaTool ? "经工具" : "回复里写动作块",
        看到占位: sawPending,
        "看到「主智能体的决定」": sawDecision,
        方案步骤: detail.steps.map((s) => s.title),
      };
    },
  },
  {
    id: "CQ-7",
    name: "出方案的第一次尝试不受「等分派者回应的时间」限制：时限调到 60 秒，主智能体过了 60 秒才交方案也照样落地、不转「需要你处理」",
    feature: "第一次尝试没有超时（超时收场只在「交了方案但不合格、引擎带着批注重问」时才有）",
    steps: "把「等分派者回应的时间」临时改成最短（60 秒）→ 一句话发起一个方案很长的任务 → 等它交方案 → 看这一轮用了多久、任务最后停在哪 → 取消任务",
    expect: "时间线里没有「等待分派者回应超时」；方案落地、任务停在待确认方案。这一轮不足 60 秒就出了方案时，「过了时限也不放弃」没量到——如实跳过（设置照旧由收尾调回）",
    needs: "model",
    timeoutMs: 900000,
    restore: restorePolish,
    // 判别线：第一次尝试超过时限之后任务转了「需要你处理」、时间线里出现「等待分派者回应超时」/ 方案没落地 —— 会红。
    // 这条验的是「引擎不再等考卷」；超时自己的收场（重问超时、不自动重试）由后端用例钉着，真实模型下造不出稳定的「重问超时」前提。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      requireModel(ctx);
      await ensureNotAutoRun(ctx);
      ctx.state.ccSettings ??= await storedSettings(ctx);
      const modal = await openSettings(ctx);
      const box = modal.locator('[data-config-field="dispatchTimeoutSecs"] input');
      await expect(box, { timeout: 20000 }).not.toHaveValue("");
      await box.fill("60");
      await saveCardAndClose(ctx, modal);
      if ((await getSettings(ctx)).dispatchTimeoutSecs !== 60) throw new Error(`「等分派者回应的时间」没改成 60 秒：${JSON.stringify(await getSettings(ctx))}`);

      const [p] = await prepareProjects(ctx, "e2e-cq7-");
      const t0 = Date.now();
      const task = await startFromConversation(ctx, longPlanGoal(p, 30, 60));
      const watched = await waitTask(ctx, task.id, (d) => d.steps.length > 0 && d.task.status !== "dispatching", { budgetMs: 600000, stepMs: 1000 });
      const seconds = Math.round((Date.now() - t0) / 1000);
      const detail = watched.detail;
      const gaveUp = [...detail.events].reverse().find((e) => e.kind === "dispatch_gave_up");
      if (gaveUp?.text.includes("等待分派者回应超时")) {
        await cancelTaskGui(ctx, task.id).catch(() => {});
        throw new Error(`第一次尝试被「等分派者回应的时间」打断了（用了 ${seconds} 秒）：${gaveUp.text}`);
      }
      if (detail.task.status !== "confirming" || !detail.steps.length) {
        throw new Error(`方案没有落地（状态 ${detail.task.status}，用了 ${seconds} 秒）：${timeline(detail)}`);
      }
      await ctx.shot(`CQ7-方案落地-${nonce()}`);
      if (seconds < 65) {
        ctx.skip(`方案 ${seconds} 秒就出来了（时限 60 秒），「过了时限也不放弃」没量到；方案落地、时间线里没有超时记录`);
      }
      await cancelTaskGui(ctx, task.id);
      return {
        任务: task.id.slice(0, 8),
        时限: "60 秒",
        这一轮用了: `${seconds} 秒`,
        时间线里的超时记录: 0,
        结局: "方案落地，停在待确认方案",
      };
    },
  },
  {
    id: "CQ-8",
    name: "出方案期间点一次停止：这一轮停下、任务停在「还没有方案」，时间线上什么都不记，引擎不自己重来",
    feature: "出方案期间的停止钮（第一次尝试就是普通会话，停了不转「需要你处理」、也不留提示）",
    steps: "一句话发起一个步骤多的任务 → 等主智能体开始输出 → 点一次停止 → 看任务、时间线 → 等十秒确认没有自己重来 → 取消任务（停了之后接着说一句让方案落地，由 one-turn 的 OT-4 验）",
    expect: "点一次这一轮就停；任务还是「还没有方案」、没有转「需要你处理」；时间线上没有多出任何提示（没有「没交方案」、没有「没有正常结束」）；十秒内会话里没有再自己起一轮",
    needs: "model",
    timeoutMs: 900000,
    restore: restorePolish,
    // 判别线：点了一次之后引擎自己又来（会话里又起了流、或出现「正在出方案」分隔线）/ 任务转了「需要你处理」/ 时间线上多了「没交方案」
    // 或「没有正常结束」那一笔 —— 会红。出方案太快、没赶上点停止（点之前方案已经落地，或它已经开始收尾）：如实跳过。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      requireModel(ctx);
      await ensureNotAutoRun(ctx);
      const [p] = await prepareProjects(ctx, "e2e-cq8-");
      const task = await startFromConversation(ctx, longPlanGoal(p, 20, 50));
      const conv = leadConv(ctx);
      // 主智能体可能先用提问卡问：问了就替人答一句让它接着出方案。等它开始输出（停止钮在）。
      const deadline = Date.now() + 300000;
      const answerState = { answered: false };
      let current = await getTask(ctx, task.id);
      while (Date.now() < deadline) {
        if ((await stopButton(conv).count()) > 0) break;
        if (current.steps.length > 0 || ENDED.includes(current.task.status) || current.events.some((e) => e.kind === "dispatch_gave_up")) break;
        await answerOnce(ctx, conv, answerState);
        await ctx.app.sleep(200);
        current = await getTask(ctx, task.id);
      }
      if (!(await stopButton(conv).count()) || current.steps.length > 0) {
        ctx.skip(`没赶上点停止（方案已经出来或它还没开始输出）：${timeline(current)}`);
      }
      await ctx.shot(`CQ8-出方案期间-${nonce()}`);
      await stopButton(conv).first().click();
      await expect(stopButton(conv)).toHaveCount(0, { timeout: 30000 });
      let detail = await getTask(ctx, task.id);
      if (detail.steps.length) ctx.skip("点停止生效之前方案就已经落地了：没赶上");

      // 十秒之内：引擎不自己重来。
      let restarted = false;
      for (let i = 0; i < 14; i++) {
        await ctx.app.sleep(700);
        if ((await stopButton(conv).count()) > 0 || (await planDivider(ctx).count()) > 0) restarted = true;
      }
      if (restarted) throw new Error("点了停止之后会话里又自己起了一轮：引擎自己重来了");
      detail = await getTask(ctx, task.id);
      if (detail.task.status !== "pending") throw new Error(`点了停止之后任务状态是「${detail.task.status}」，应停在还没有方案：${timeline(detail)}`);
      if (detail.events.some((e) => e.kind === "lead_no_plan" || e.kind === "talk_failed" || e.text.includes("点了停止"))) {
        throw new Error(`点了停止之后时间线上多出了提示：${timeline(detail)}`);
      }
      if (detail.events.some((e) => e.text.includes("正在重试"))) throw new Error(`点了停止之后时间线里还有「正在重试」：${timeline(detail)}`);
      await expect(ctx.page.locator("[data-plan-status]")).toHaveCount(0);
      await ctx.shot(`CQ8-点停止之后-${nonce()}`);
      await cancelTaskGui(ctx, task.id);
      return {
        任务: task.id.slice(0, 8),
        点停止之后: "这一轮停下，任务停在还没有方案，时间线上什么都不记",
        十秒内: "没有自己重来",
      };
    },
  },
  {
    id: "CQ-10",
    name: "混合执行者的真实任务：分步指定的三步任务，第 2 步换成另一个智能体，开始执行——三步各由指定的智能体做完，第 2 步的卡片写着它和它实际用的模型",
    feature: "按步骤指定执行智能体 · 真实执行",
    steps: "一次性项目 → 分步指定建任务（三步依次做）→ 等方案 → 在方案确认面板里把第 2 步换成另一个可用智能体 → 点「开始执行」→ 等任务结束 → 读任务、看板上三张步骤卡 → 进第 2 步的会话看「本步骤」→ 看项目里的三个文件",
    expect: "三步都是已完成、任务是已完成；第 1、3 步没有单独指定执行者（用默认的内置智能体），第 2 步是换过去的那一家、有自己的会话；第 2 步的卡片写着那一家，换了执行者、后端也给得出它实际用的模型时后面还带着模型；第 2 步会话里的「本步骤」写着那一家；项目里三个文件都在",
    needs: "model",
    timeoutMs: 1800000,
    restore: restorePolish,
    // 判别线：任务没做完 / 第 2 步不是换过去的那家在执行（档案里的执行者不对）/ 第 2 步没有自己的会话 / 卡片或「本步骤」不写那一家 /
    // 三个文件有不在的 —— 会红。没有第二个能用的智能体、或没构建 jishu-cli 时如实跳过。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      requireModel(ctx);
      const agents = await agentsOf(ctx);
      const other = otherUsable(agents);
      if (!other) ctx.skip(`除内置智能体外没有别的可用智能体（现有：${roster(agents)}）：混合执行者这条真实路径前提不成立`);
      const [p] = await prepareProjects(ctx, "e2e-cq10-");
      const task = await createPerStepTask(ctx, {
        goal: threeStepsGoal(p, "在项目根目录创建 cq-a.txt，内容一行 A。"),
        scope: [p.name],
      });
      const landed = await waitPerStepPlan(ctx, task);
      const planned = byPosition(landed.steps);
      if (planned.length !== 3) ctx.skip(`方案是 ${planned.length} 步（要三步）：${planned.map((s) => s.title).join(" / ")}`);
      await selectTask(ctx, task.id);
      await expandAttention(ctx);
      const panel = planPanel(ctx, task.id);
      await expect(panel).toBeVisible({ timeout: 15000 });
      await pickExecutorInPanel(ctx, task.id, planned[1].id, other.id);

      await panel.getByRole("button", { name: START_RUN }).click();
      const { detail } = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 1500000 });
      if (detail.task.status !== "done") throw new Error(`任务没有做完（状态 ${detail.task.status}）：${timeline(detail)}`);
      const finished = byPosition(detail.steps);
      const problems = [];
      if (finished.length !== 3) problems.push(`做完时是 ${finished.length} 步（方案是 3 步）`);
      for (const step of finished) if (step.status !== "completed") problems.push(`第 ${step.position} 步是「${step.status}」：${step.error ?? ""}`);
      for (const [index, step] of finished.entries()) {
        const want = index === 1 ? other.id : "";
        if ((step.agent_id ?? "") !== want) problems.push(`第 ${step.position} 步的执行者是「${step.agent_id ?? "默认"}」，应是「${want || "默认"}」`);
        if (!step.session_id) problems.push(`第 ${step.position} 步没有自己的会话`);
      }

      await selectTask(ctx, task.id);
      for (const step of finished) await expect(stepCardOf(ctx, task.id, step.id).locator("[data-step-executor]")).toHaveText(EXECUTOR_LINE);
      const second = finished[1];
      const secondLine = stepCardOf(ctx, task.id, second.id).locator("[data-step-executor]");
      await expect(secondLine).toContainText(other.label);
      const modelShown = (await stepCardOf(ctx, task.id, second.id).locator("[data-step-model]").count()) > 0;
      const secondText = (await secondLine.innerText()).trim();
      await ctx.shot(`CQ10-做完-${nonce()}`);

      const currentLine = await checkCurrentStepLine(ctx, second, task.id);

      const files = ["cq-a.txt", "cq-b.txt", "cq-c.txt"].map((name) => ({ name, there: fs.existsSync(path.join(p.dir, name)) }));
      for (const file of files) if (!file.there) problems.push(`项目里没有 ${file.name}`);
      if (problems.length) throw new Error(problems.join("；"));
      return {
        任务: task.id.slice(0, 8),
        执行者: finished.map((step) => `第 ${step.position} 步：${step.agent_id ? other.label : "内置智能体"}`),
        "第 2 步卡片": `${secondText}${modelShown ? "" : "（没带模型：后端没给出这家实际用的模型）"}`,
        本步骤: currentLine,
        文件: files.map((file) => `${file.name}${file.there ? "在" : "不在"}`).join("、"),
      };
    },
  },
  {
    id: "CQ-11",
    name: "叫主智能体换执行者：分步指定的任务出了方案，先手工把第 3 步换成另一个智能体，再在会话里说「第 2 步让那家做」——新方案第 2 步是那一家、手工指定的第 3 步还在、会话卡片更新",
    feature: "按步骤指定执行智能体 · 主智能体的话术与方案合并",
    steps: "一次性项目 → 分步指定建任务（三步依次做）→ 等方案 → 在方案确认面板里把第 3 步换成另一个可用智能体 → 切到会话页签，跟主智能体说「第 2 步让那家做，其它不变」→ 等新方案回到待确认 → 读任务、看会话里的新卡片 → 取消任务",
    expect: "主智能体把这句话当成调整方案（时间线有「分派者按你的意思调整方案」），新方案回到待确认方案；第 2 步的执行者是那一家、第 3 步手工指定的那一家还在、第 1 步仍是默认；会话里只有一张卡片，第 2、3 步那一格写着那一家；会话里不露「执行者：」这类内部字样",
    needs: "model",
    timeoutMs: 1200000,
    restore: restorePolish,
    // 判别线：主智能体没当成调整方案（时间线没有那一笔）/ 新方案没回到待确认 / 第 2 步不是那一家 / 第 3 步手工指定的丢了 /
    // 会话里的卡片没更新或露出了话术里的字样 —— 会红。没有第二个能用的智能体时如实跳过。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      requireModel(ctx);
      const agents = await agentsOf(ctx);
      const other = otherUsable(agents);
      if (!other) ctx.skip(`除内置智能体外没有别的可用智能体（现有：${roster(agents)}）：叫主智能体换执行者这条真实路径前提不成立`);
      const [p] = await prepareProjects(ctx, "e2e-cq11-");
      const task = await createPerStepTask(ctx, {
        goal: threeStepsGoal(p, "在项目根目录创建 cq-a.txt，内容一行 A。"),
        scope: [p.name],
      });
      const landed = await waitPerStepPlan(ctx, task);
      const planned = byPosition(landed.steps);
      if (planned.length !== 3) ctx.skip(`方案是 ${planned.length} 步（要三步）：${planned.map((s) => s.title).join(" / ")}`);
      await selectTask(ctx, task.id);
      await expandAttention(ctx);
      const panel = planPanel(ctx, task.id);
      await expect(panel).toBeVisible({ timeout: 15000 });
      await pickExecutorInPanel(ctx, task.id, planned[2].id, other.id);

      // 切到会话页签，跟主智能体说一句。
      await showChat(ctx);
      const before = await getTask(ctx, task.id);
      const seq = before.events.reduce((max, e) => Math.max(max, e.seq ?? 0), 0);
      const ask = `第 2 步让「${other.label}」做，其它步骤都不变，不要增减步骤。（e2e ${nonce()}）`;
      await sayToLead(ctx, ask);
      const { detail: changed, timedOut } = await waitTask(
        ctx,
        task.id,
        (d) => d.task.status === "confirming" && d.events.some((e) => (e.seq ?? 0) > seq && PLAN_LANDED.includes(e.kind)),
        { budgetMs: 480000, stepMs: 1000 },
      );
      if (!changed.events.some((e) => (e.seq ?? 0) > seq && e.kind === "talk_replan_requested")) {
        throw new Error(`主智能体没把这句话当成调整方案：${timeline(changed)}`);
      }
      if (timedOut || changed.task.status !== "confirming") {
        throw new Error(`等了 8 分钟，新方案没有回到待确认方案（状态 ${changed.task.status}）：${timeline(changed)}`);
      }
      const fresh = byPosition(changed.steps);
      const named = (step) => (step.agent_id ? (step.agent_id === other.id ? other.label : step.agent_id) : "默认");
      const problems = [];
      if (fresh.length !== 3) problems.push(`新方案是 ${fresh.length} 步（原来 3 步）：${fresh.map((s) => s.title).join(" / ")}`);
      const secondFresh = fresh[1];
      const thirdFresh = fresh[2];
      if (!secondFresh || secondFresh.agent_id !== other.id) problems.push(`新方案第 2 步的执行者是「${secondFresh ? named(secondFresh) : "没有这一步"}」，应是「${other.label}」`);
      if (!thirdFresh || thirdFresh.agent_id !== other.id) problems.push(`新方案第 3 步的执行者是「${thirdFresh ? named(thirdFresh) : "没有这一步"}」，手工指定的「${other.label}」丢了`);
      if (fresh[0] && (fresh[0].agent_id ?? "") !== "") problems.push(`新方案第 1 步被指定了执行者「${fresh[0].agent_id}」，应是默认`);

      const card = await openLeadPlan(ctx);
      await expect(card).toHaveAttribute("data-plan-card-state", "awaiting");
      await expect(card.locator("[data-plan-card-step]")).toHaveCount(changed.steps.length);
      if (secondFresh) await expect(card.locator(`[data-plan-card-step="${secondFresh.id}"] [data-picker="plan-card-agent"]`)).toHaveAttribute("data-value", other.id);
      if (thirdFresh) await expect(card.locator(`[data-plan-card-step="${thirdFresh.id}"] [data-picker="plan-card-agent"]`)).toHaveAttribute("data-value", other.id);
      if (/；执行者：|【执行者方式】|你是任务分派者/.test(await convText(ctx))) problems.push("会话里露出了话术里的字样");
      await ctx.shot(`CQ11-新方案-${nonce()}`);
      await closeLeadPlan(ctx);
      await showBoard(ctx);
      await cancelTaskGui(ctx, task.id);
      if (problems.length) throw new Error(problems.join("；"));
      return {
        任务: task.id.slice(0, 8),
        你说的: ask.replace(/（e2e [^）]*）$/, ""),
        新方案的执行者: fresh.map((step) => `第 ${step.position} 步：${named(step)}`),
        会话卡片: "只有一张，第 2、3 步写着那一家",
      };
    },
   },
  {
    id: "CQ-12",
    name: "任务模式下选不到只读（D19）：普通对话切「只读模式」后，发起页没有工具权限入口、主会话与步骤会话的访问权限显示「完全访问」且菜单里没有只读，小任务照常执行完；回到普通对话档位还是只读",
    feature: "访问权限档位 / 任务指挥台（任务模式下不提供只读模式）",
    steps:
      "记运行前的访问档位 → 普通对话里点开访问权限、选「只读模式」→ 指挥台发起页：那一排的胶囊是审批方式（点开只有三档审批方式，没有「只读模式」，这一屏没有工具权限入口）→ 一句话发一个小任务（一步、写一个文件）→ 主会话：访问权限按钮显示「完全访问」、菜单里没有只读 → 方案卡片出现，点「开始执行」→ 等步骤执行完（没有停在「待分派」）→ 进步骤会话：按钮同样显示「完全访问」、菜单里没有只读 → 回到普通对话（新对话）：按钮还是「只读模式」、菜单里还有只读 → 收尾把档位切回运行前（被动过才切回并读回核对）",
    expect:
      "全局只读时：发起页选不到只读（那一格是审批方式）；主会话与步骤会话的按钮都显示「完全访问」（按生效档位显示，显示的是事实）、菜单里没有「只读模式」；小任务从方案落地到步骤执行完一路不停在「待分派」，时间线上没有「主智能体这一轮没有交方案」，项目里真的写出了那个文件；普通对话的按钮还是「只读模式」、菜单里还有只读（全局设置没被改）",
    needs: "model",
    timeoutMs: 1200000,
    restore: async (ctx) => {
      const base = await restorePolish(ctx);
      const toolMode = await restoreToolModeCq12(ctx).catch((e) => {
        throw new Error(`访问档位没归位：${String(e).slice(0, 160)}`);
      });
      return { 还原: [base?.还原, toolMode].filter(Boolean).join("；") || "没有要还原的" };
    },
    // 判别线：发起页的胶囊里有只读 / 主会话或步骤会话的按钮不显示「完全访问」、菜单里有只读 /
    // 任务停在「待分派」（时间线有 dispatch_gave_up）/ 文件没写出来 / 普通对话的档位被改 —— 会红。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      requireModel(ctx);
      await ensureNotAutoRun(ctx);
      const [p] = await prepareProjects(ctx, "e2e-cq12-");
      const fileName = `cq-ro-${nonce()}.txt`;

      // ── 1. 普通对话里切「只读模式」（先记运行前的档位，收尾切回）。
      await snapshotToolMode(ctx);
      const switched = await ctx.app.setAccessMode("只读模式");
      if (!switched.switched && switched.before !== "只读模式") {
        ctx.skip(`普通对话里切不到「只读模式」（当前「${switched.before}」，菜单里没有这一档）——当前智能体的权限档位不由 Hub 工具模式提供`);
      }

      // ── 2. 发起页：那一排的胶囊是审批方式，菜单里没有只读；这一屏没有工具权限入口。
      await openCommand(ctx);
      await newTaskButton(ctx).click();
      await expect(startPage(ctx)).toBeVisible({ timeout: 20000 });
      const chipOptions = await starterChipOptions(ctx);
      if (chipOptions.some((label) => label.includes("只读"))) {
        throw new Error(`发起页那枚胶囊的菜单里有只读：${chipOptions.join("、")}`);
      }
      const startAccess = await ctx.page
        .locator('[data-command-center-start] button[title="访问权限"]')
        .count();
      if (startAccess) throw new Error("发起页出现了工具权限入口（应只有审批方式那一格）");

      // ── 3. 一句话发一个小任务（一步、写一个文件），等方案落地。
      const goal = `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。只做一件事：在项目根目录创建 ${fileName}，内容一行 ok。不要创建别的文件。（e2e ${nonce()}）`;
      const task = await startFromConversation(ctx, goal);
      const landed = await waitTask(
        ctx,
        task.id,
        (d) => (d.steps.length > 0 && d.task.status === "confirming") || ENDED.includes(d.task.status),
        { budgetMs: 420000, stepMs: 1000 },
      );
      if (landed.detail.events.some((e) => e.kind === "dispatch_gave_up" || e.kind === "talk_action_failed")) {
        throw new Error(`只读档下主智能体没能交方案（这正是 D19 要修的）：${timeline(landed.detail)}`);
      }
      if (landed.detail.task.status !== "confirming" || !landed.detail.steps.length) {
        throw new Error(`方案没有落地（状态 ${landed.detail.task.status}）：${timeline(landed.detail)}`);
      }

      // ── 4. 主会话：按钮显示「完全访问」（生效档位），菜单里没有只读。
      await showChat(ctx);
      // 方案落地那一拍，主会话这一轮可能还没收尾——回合进行中访问权限的触发钮是禁用的，菜单读不到选项。等它收尾再读。
      await expect(stopButton(leadConv(ctx))).toHaveCount(0, { timeout: 180000 });
      const leadAccess = await accessFacts(ctx);
      await ctx.shot(`CQ12-主会话访问权限-${nonce()}`);
      if (leadAccess.label !== "完全访问") throw new Error(`主会话的访问权限按钮显示「${leadAccess.label}」，应显示「完全访问」`);
      if (!leadAccess.options.length) throw new Error("主会话的访问权限菜单读不到选项（可能回合还在进行，触发钮禁用）");
      if (leadAccess.options.includes("只读模式")) throw new Error(`主会话的菜单里有只读：${leadAccess.options.join("、")}`);

      // ── 5. 方案卡片出现 → 开始执行 → 等步骤执行完（没有停在「待分派」）。
      await selectTask(ctx, task.id);
      await expandAttention(ctx);
      const panel = planPanel(ctx, task.id);
      await expect(panel).toBeVisible({ timeout: 15000 });
      await panel.getByRole("button", { name: START_RUN }).click();
      const end = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 600000, stepMs: 2000 });
      if (end.detail.task.status !== "done") {
        throw new Error(`任务没有执行完（状态 ${end.detail.task.status}）：${timeline(end.detail)}`);
      }
      if (end.detail.events.some((e) => e.kind === "dispatch_gave_up")) {
        throw new Error(`时间线上有「主智能体没有交方案」：${timeline(end.detail)}`);
      }
      if (!fs.existsSync(path.join(p.dir, fileName))) {
        throw new Error(`步骤说做完了，项目里却没有 ${fileName}（只读白名单挡住了写文件——D19 没生效）`);
      }

      // ── 6. 进步骤会话：按钮同样显示「完全访问」、菜单里没有只读。
      const stepped = end.detail.steps.find((st) => st.session_id) ?? null;
      if (!stepped) ctx.skip(`任务完成了，但没有任何步骤记下会话号——步骤会话这一半没核对：${timeline(end.detail)}`);
      await enterStepSession(ctx, stepped);
      const stepAccess = await accessFacts(ctx);
      await ctx.shot(`CQ12-步骤会话访问权限-${nonce()}`);
      if (stepAccess.label !== "完全访问") throw new Error(`步骤会话的访问权限按钮显示「${stepAccess.label}」，应显示「完全访问」`);
      if (stepAccess.options.length && stepAccess.options.includes("只读模式")) {
        throw new Error(`步骤会话的菜单里有只读：${stepAccess.options.join("、")}`);
      }

      // ── 7. 回到普通对话（新对话）：按钮还是「只读模式」、菜单里还有只读（全局设置没被改）。
      await ctx.app.newConversation();
      const back = await accessFacts(ctx);
      if (back.label !== "只读模式") throw new Error(`回到普通对话，访问权限按钮显示「${back.label}」，应还是「只读模式」（全局设置被任务改了）`);
      if (back.options.length && !back.options.includes("只读模式")) {
        throw new Error(`回到普通对话，菜单里没有只读了：${back.options.join("、")}`);
      }
      await ctx.shot(`CQ12-普通对话档位未变-${nonce()}`);
      return {
        任务: task.id.slice(0, 8),
        方案步骤: end.detail.steps.map((st) => st.title),
        写出的文件: fileName,
        主会话: `${leadAccess.label}｜菜单 ${leadAccess.options.length} 档`,
        步骤会话: `${stepAccess.label}｜菜单 ${stepAccess.options.length} 档`,
        普通对话: back.label,
        任务结束状态: end.detail.task.status,
      };
    },
  },
];
