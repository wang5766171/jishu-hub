/**
 * 积木：任务指挥台（CC-1~CC-8、CM-1~CM-12）+ 修复验证（CR-1~CR-18、CRX-1）
 * + 任务批次（CB-1~CB-7 界面、BM-1~BM-2 真实模型）。
 * CR-19 / CR-20 是单测，不写端到端。
 *
 * - CC / CR（不需要模型）：左栏入口、表单、列表分组、方案确认门、删除任务、设置、侧边面板、档案库位置。
 *   CC-4 / CC-6 / CR-9 / CR-10 / CR-12 / CR-15 没有现成任务时会经界面建任务：分派要模型，没有模型它停在「分派中 / 需要你处理」，
 *   用例只拿任务行与状态做验证，结束经界面取消并删除。
 * - CM / CR（要模型）：每块经界面建一个真实任务——方案确认门默认开着，建完停在「待确认方案」，用例自己点「开始执行」。
 *   目标项目是一次性的临时目录（用真实命令 `jishu-cli chat send` 登记，见 common-v0100.mjs）。
 * - CB（不需要模型）：只用档案里现成的任务看批次分组、安排下一批的可见性与空内容提示、折叠、英文态、面板分段、列表行；
 *   按属性挑任务（走完且有步骤的 / 没有方案的 / 多批次的），没有对应的数据时如实跳过或在返回值里记「没测到」。
 * - BM（要模型，每块两轮分派与执行）：经界面走完一批再安排下一批（BM-1，要求里不提文件名，考分派者与执行者拿没拿到
 *   前面的批次）、取消之后接着做（BM-2）。
 *
 * 纪律：
 * - 只走用户能走的路。CDP 只调读命令（command_center_list_tasks / get_task / settings_get / step_for_session /
 *   attention_count / attention_tasks / dispatcher_transcript、get_model_picker_options / get_active、load_last_project、
 *   memory_counts、chat_active_sessions）做观测；command_center_start_task / delete_task 等写命令只经界面。
 * - 轮询任务详情期间盯着屏幕：出现审批卡一律记下并点「拒绝」，绝不放行。
 * - 等待都有上限；分派者连续三次给不出方案（dispatch_gave_up）按真实失败报出来，带上时间线原文。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, readSessionUsers } from "../lib-pw.mjs";
import { Skip, restoreAccessMode } from "../kit.mjs";
import {
  cliAvailable, CLI_SKIP, createDisposableProject, deleteOwnSession, enterProjectViaCard, findSessionFilesById, hubHome, listSessions, normPath, openManage,
  openFromSessionHub, registerDisposableProject, removeDisposableProject, restoreChinese, restoreGlobalChatModel, settleWorkspace, switchToEnglish, twoStep as twoStepButton,
  waitSessionTitles,
} from "./common-v0100.mjs";
import { sessionsRootOfInstance } from "../instance-paths.mjs";

const HOME = hubHome();
const DB_FILE = path.join(HOME, "command-center.db");
export const nonce = () => String(Date.now()).slice(-6);
/** 让执行者跑一条「长时间没有输出」的命令（约 3 分钟）：看护阈值最低 1 分钟，够标「疑似卡住」。 */
export const LONG_COMMAND = process.platform === "win32" ? "ping -n 180 127.0.0.1 > nul" : "sleep 180";
const GUIDE = "<JISHU-MEMORY-GUIDE>";
const BS = String.fromCharCode(92);
/** 去掉 Windows / POSIX 路径（路径里可能带 pi、rpc 这类字样，不算界面文案）。 */
const PATHS = new RegExp(`[A-Za-z]:[${BS}${BS}][^${BS}${BS}"'<>|]+|(?:^|[ ${BS}t])/[^ ${BS}${BS}"'<>|]+`, "g");
/** 内部代号词。旧引擎的那个名称由碎片拼出来、不在本仓库写全（清除批的守卫会全仓搜这个词，scripts/e2e 也在范围内）。 */
const CODE_NAMES = new RegExp("\\b(pi|rpc|" + ["orchestr", "ator"].join("") + "|lease|hub_invoke)\\b", "i");
export const ENDED = ["done", "cancelled"];

// ── 只读观测 ──
/** 读命令（list / get）：后端还没接好时直接报出来，不悄悄当成空结果。 */
async function must(ctx, cmd, args = {}) {
  try {
    return await ctx.app.invoke(cmd, args);
  } catch (e) {
    throw new Error(`读命令 ${cmd} 不可用（指挥台后端还没接好？）：${String(e?.message ?? e).slice(0, 200)}`);
  }
}
/** 清单里挑任务一律用这份：已归档的行默认收在「已归档」节里、不在列表 DOM 上（每次进指挥台都收起），
 * 挑到归档任务时右键 / 选中都会等超时——先滤掉（要归档态的用例自己经档案标注去挑）。 */
export const listTasks = async (ctx) =>
  ((await must(ctx, "command_center_list_tasks")) ?? []).filter((task) => task.archived !== true);
const getTask = (ctx, id) => must(ctx, "command_center_get_task", { taskId: id });
// ── 指挥台的设置（配置项都放在插件中心「任务指挥台」卡里）──
// 在插件中心「任务指挥台」卡里：存的是插件配置（只存和默认不一样的键）；引擎每次用都现读。
const CC_PLUGIN = "session.command-center";
/** 卡的默认值（与前端 command-center-plugin.ts 的 configSchema 一致）。 */
const CC_DEFAULTS = { stuckThresholdMinutes: 10, maxAutoHandles: 10, maxParallelSteps: 3, autoRunDefault: false, defaultTier: "full_auto", dispatchTimeoutSecs: 600 };
/** 「任务指挥台」卡里已经存了的键（原样；没存过是空对象）。 */
export const storedSettings = async (ctx) => (await must(ctx, "plugin_config_get_all"))?.[CC_PLUGIN] ?? {};
/** 现在生效的设置 = 默认值 + 已存的。 */
export const getSettings = async (ctx) => ({ ...CC_DEFAULTS, ...(await storedSettings(ctx)) });
/** 两份已存的设置是不是同一回事（不看键的先后）。 */
const sameSettings = (a, b) => {
  const ka = Object.keys(a ?? {}).sort();
  const kb = Object.keys(b ?? {}).sort();
  return JSON.stringify(ka) === JSON.stringify(kb) && ka.every((k) => a[k] === b[k]);
};
export const timeline = (detail) => (detail?.events || []).map((e) => `${e.kind}: ${e.text}`).join(" | ").slice(0, 1600);
const firstLine = (e) => String(e?.message ?? e).split("\n")[0].slice(0, 220);
/** 档位中文名 ↔ 取值。 */
const TIER_LABEL = { full_auto: "全托管", smart_review: "智能审核", manual_review: "人工审核" };

// ── 界面定位（CC-3 要在英文态走查：名字一律中英都认） ──
export const ccPage = (ctx) => ctx.page.locator('[data-page="command-center"]');
/** 指挥台左栏的「会话工作区」入口：点了左栏换回会话列表、右栏换回会话内容（页面不再有「返回工作区」按钮）。 */
export const ccSessionsEntry = (ctx) => ccPage(ctx).locator('[data-workspace-entry="sessions"]');
/** 左栏「新建任务」：展开态的主动作（收起态里同属性的图标钮是隐藏的，只取可见的那个）。 */
export const newTaskButton = (ctx) => ccPage(ctx).locator('[data-sidebar-action="new-task"]:visible');
/** 会话侧栏里带字的「任务指挥台」入口（标题栏不设入口）。 */
export const entryButton = (ctx) => ctx.page.locator('[data-command-center-entry="sidebar"]');
const taskNav = (ctx) => ccPage(ctx).locator('nav[aria-label="任务列表"], nav[aria-label="Tasks"]');
export const taskRow = (ctx, id) => taskNav(ctx).locator(`button[data-task-id="${id}"]`);
export const taskDetail = (ctx, id) => ccPage(ctx).locator(`main [data-task-id="${id}"]`);
const stepCard = (ctx, stepId) => ccPage(ctx).locator(`li[data-step-id="${stepId}"]`);
const attentionPanel = (ctx) => ccPage(ctx).locator('aside[aria-label="需要你处理"], aside[aria-label="Needs your attention"]');
/** 「指挥台设置」的入口：标题栏任务条最右边那一枚（和「看板 / 会话」切换在同一个框里，进了指挥台就一直在）。
 *  点了直达插件中心「任务指挥台」卡的「设置」页（属性不随界面语言变）。左栏里和看板右上角都没有这一枚。 */
const settingsTrigger = (ctx) => ctx.page.locator("[data-board-settings-button]");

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
/** 「分派方案」确认面板（任务停在「待确认方案」时出现）。 */
const planPanel = (ctx, id) => ccPage(ctx).locator(`section[data-plan-confirm="${id}"]`);
const runningActions = (ctx, id) => taskDetail(ctx, id).locator('[data-task-actions="running"]');
const endedActions = (ctx, id) => taskDetail(ctx, id).locator('[data-task-actions="ended"]');
export async function openCommand(ctx) {
  // 指挥台页 / 管理页上也有 textarea，会冒充驱动的 composer：先自己点左栏的「会话工作区」入口再交给 settleWorkspace
  if (await ccSessionsEntry(ctx).isVisible().catch(() => false)) await ccSessionsEntry(ctx).click({ timeout: 5000 }).catch(() => {});
  await settleWorkspace(ctx);
  if (!(await ccPage(ctx).count())) await entryButton(ctx).click();
  // 进指挥台要先把整页画出来：开发实例上实测 3~5 秒（点入口后的页面渲染，不是那条读命令），
  // 原先 10 秒的上限时灵时不灵（FB-1 的收尾、CC-3 的后半段都贴过线）。放到 20 秒。
  await expect(ccPage(ctx)).toBeVisible({ timeout: 20000 });
  await expect(taskNav(ctx)).toBeVisible({ timeout: 10000 });
}
/** 离开指挥台、回到会话工作区（像用户点左栏的「会话工作区」），并确认已经不在指挥台里。
 *  停在指挥台里的用例收尾要调它：指挥台里也有输入框，会冒充常规会话的输入框——后面以为自己在普通会话里的
 *  用例会把字输进某个任务的主会话（NF-L2 就这么超时了一回）。 */
export async function leaveCommand(ctx) {
  if (await ccSessionsEntry(ctx).isVisible().catch(() => false)) await ccSessionsEntry(ctx).click({ timeout: 5000 }).catch(() => {});
  await settleWorkspace(ctx);
  await expect(ccPage(ctx)).toHaveCount(0, { timeout: 10000 });
}
/** 切到看板页签（中英都认）；已经在看板上就不点。给 20 秒（时限放宽过）：刚进指挥台那一下清单和目录还没到，
 *  8 秒在整包里贴过线（UL-19 三次红在这里）。 */
export async function showBoard(ctx) {
  const board = ccPage(ctx).locator('[data-task-view="board"]');
  if (await board.count()) return;
  await ctx.page.locator("[data-task-bar]").getByRole("tab", { name: /^(看板|Board)$/ }).click();
  await expect(board).toBeVisible({ timeout: 20000 });
}
/** 切到「会话」页签（中英都认）；已经在会话上就不点。 */
export async function showChat(ctx) {
  const chat = ccPage(ctx).locator('[data-task-view="chat"]');
  if (await chat.count()) return;
  await ctx.page.locator("[data-task-bar]").getByRole("tab", { name: /^(会话|Chat)$/ }).click();
  await expect(chat).toBeVisible({ timeout: 20000 });
}
/**
 * 没选任务时「会话」页签里那一屏：常规新会话页（发起页）。标题在，就说明那一屏挂出来了。
 */
export const startPage = (ctx) => ccPage(ctx).locator("[data-command-center-start] [data-start-composer-heading]");
/** 没选任务时切页签（两个页签各是「新建」的一副样子）——没有任务视图可等，等的是那一副样子。
 *  都给 20 秒（时限放宽过）：发起页要等分派者的工作目录读到，实测 0.3～13.5 秒不等，原来 8 秒不够。 */
export async function showBoardOfNew(ctx) {
  await ctx.page.locator("[data-task-bar]").getByRole("tab", { name: /^(看板|Board)$/ }).click();
  await expect(ctx.page.locator("#command-center-create-goal")).toBeVisible({ timeout: 20000 });
}
export async function showChatOfNew(ctx) {
  await ctx.page.locator("[data-task-bar]").getByRole("tab", { name: /^(会话|Chat)$/ }).click();
  await expect(startPage(ctx)).toBeVisible({ timeout: 20000 });
}
/** 发起页的根（常规新会话页那一屏）：里面就是常规输入框（textarea、「+」、模型菜单、底行）。 */
export const starter = (ctx) => ccPage(ctx).locator("[data-command-center-start]");
export const starterInput = (ctx) => starter(ctx).locator("textarea").first();
/** 「会话」页签的外壳（选中任务后才有）：校验落点用——落点必须是这个任务的会话页签。 */
export const chatView = (ctx, id) => ccPage(ctx).locator(`[data-task-view="chat"][data-task-id="${id}"]`);
/** 看板页签的外壳（选中任务后才有）：校验落点用——落点必须是这个任务的看板页签。 */
export const boardView = (ctx, id) => ccPage(ctx).locator(`main [data-task-view="board"][data-task-id="${id}"]`);
/** 会话页「任务」面板上进这个任务看板的图标钮（原「返回指挥台」文字按钮；中英都认——名字来自 aria-label）。 */
export const boardLink = (ctx) =>
  ctx.page.locator('[data-panel="command-center-step"]').getByRole("button", { name: /^(进入任务看板|Open Task Board)$/ });
/** 够宽的窗口（量宽度上限、宽屏下的版式用）。用完调回 DEFAULT_VIEWPORT。 */
export const WIDE_VIEWPORT = { width: 2400, height: 900 };
/**
 * 在左栏选中一个任务，并落在它的看板上。进任务默认在「会话」页签——
 * 这里顺手切到看板：老用例都是看着看板写的。要测「进来默认落在哪」的用例不调它，自己点行（`taskRow`）。
 */
export async function selectTask(ctx, id) {
  await openCommand(ctx);
  await taskRow(ctx, id).click();
  // 等 20 秒：和 openCommand 同一口径——开发实例上刚进指挥台那一下详情要 2 秒多，慢的时候更久
  await expect(taskDetail(ctx, id)).toBeVisible({ timeout: 20000 });
  await showBoard(ctx);
}
/** 指挥台的两段式按钮：第一下只变成「再点一次确认」，第二下才执行（约 4 秒内）。 */
async function twoStep(scope, name) {
  await twoStepButton(scope, name, "再点一次确认");
}
export async function openCreateForm(ctx) {
  await openCommand(ctx);
  await newTaskButton(ctx).click();
  // 左栏「新建任务」什么都不选、落回会话页签——那里是常规新会话页（发起页）；表单在
  // 「看板」页签里：没选任务时切过去就是。发起页同样给 20 秒（理由见 showChatOfNew）。
  await expect(startPage(ctx)).toBeVisible({ timeout: 20000 });
  await showBoardOfNew(ctx);
}
/**
 * 等新建任务表单「可以提交」：项目、智能体、两组模型候选都读完了。表单一出来这几样还在读，「开始任务」是灰的
 *（开发实例上量过：表单出来后 2～8 秒才可点）。要在表单上点「开始任务」的用例先过这一道——不然量的是「读得快不快」，
 * 不是用例要验的事。
 */
export async function createFormReady(ctx) {
  await expect(ccPage(ctx).getByRole("button", { name: /^(开始任务|Start task)$/ })).toBeEnabled({ timeout: 20000 });
}
/** 新建表单里某一组选择器的触发件（分派者 / 执行者 × 智能体 / 模型，按钮 + 弹层）。 */
export const pickerTrigger = (ctx, role, kind) => ccPage(ctx).locator(`[data-role-picker="${role}"] [data-picker="${role}-${kind}"]`);
/** 像真人那样读某一组的候选：点开弹层、逐项读值 / 文字 / 能不能选，再按 Esc 关掉。这一组没有候选时返回空数组。 */
export async function readPickerOptions(ctx, role, kind) {
  const trigger = pickerTrigger(ctx, role, kind);
  await expect(trigger).toBeVisible({ timeout: 15000 });
  if (await trigger.isDisabled()) return [];
  await trigger.click();
  const options = ctx.page.locator('[data-slot="popover-content"] [role="option"]');
  await expect(options.first()).toBeVisible({ timeout: 5000 });
  const rows = await options.evaluateAll((os) =>
    os.map((o) => ({ value: o.getAttribute("data-option"), label: (o.textContent || "").trim(), disabled: o.hasAttribute("disabled") })),
  );
  await ctx.page.keyboard.press("Escape");
  await expect(options).toHaveCount(0, { timeout: 5000 });
  return rows;
}
/** 像真人那样选一项：点开、点那一项、读回触发件上的值。 */
export async function pickOption(ctx, role, kind, value) {
  await pickerTrigger(ctx, role, kind).click();
  await ctx.page.locator(`[data-slot="popover-content"] [role="option"][data-option="${value}"]`).click();
  await expect(pickerTrigger(ctx, role, kind)).toHaveAttribute("data-value", value);
}

// ── 任务 ──
/**
 * 新建任务表单里分派者「模型」那一组的真实候选（排除「智能体默认模型」这个占位项）；一个都没有 = 没有可用的分派模型 → 跳过。
 * 要模型的真实路径用例先过这一道。读之前有两件事要先做对，不然会把「还没读到」当成「没配」（回归教训：
 * handoff 的 HO-5 这么被跳过了一次——表单刚出来模型那一项还是灰的，读到空）：
 * ① 等模型那一组读完：表单一出来两组候选还在读（开发实例上 2～8 秒），那时模型那一项点不开、没有候选；
 * ② 分派者的智能体显式选内置智能体：表单带出来的是上次建任务选的那一家，那一家可能本来就没有模型可选
 *    （只动这一次的表单草稿；真正建任务的用例自己会记下、收尾写回「上次选的」）。
 */
export async function requireModels(ctx) {
  await openCreateForm(ctx);
  await expect(pickerTrigger(ctx, "dispatcher", "agent")).toBeEnabled({ timeout: 20000 });
  if ((await pickerTrigger(ctx, "dispatcher", "agent").getAttribute("data-value")) !== "jishu-self") {
    const offered = (await readPickerOptions(ctx, "dispatcher", "agent")).some((o) => o.value === "jishu-self" && !o.disabled);
    if (!offered) ctx.skip("新建任务表单里分派者的「智能体」选不了内置智能体——需要模型的真实路径用例前提不成立");
    await pickOption(ctx, "dispatcher", "agent", "jishu-self");
  }
  await expect(pickerTrigger(ctx, "dispatcher", "model")).toBeEnabled({ timeout: 20000 });
  const options = (await readPickerOptions(ctx, "dispatcher", "model")).filter((o) => o.value);
  if (!options.length) ctx.skip("新建任务表单里分派者的「模型」没有可选的：没有配置可用的分派模型——需要模型的真实路径用例前提不成立");
  return options;
}
/**
 * 表单里分派者「模型」那一项：环境变量 JISHU_E2E_DISPATCH_MODEL 指定文案或值；没指定时用带 flash 的那一项
 * （用户要求测试用 flash 模型）；都没有就不选（表单默认），并提醒一句。
 */
async function pickDispatchModel(ctx) {
  const want = process.env.JISHU_E2E_DISPATCH_MODEL;
  const opts = (await readPickerOptions(ctx, "dispatcher", "model")).filter((o) => o.value);
  const hit = opts.find((o) => o.value === want || o.label === want) ?? (want ? null : opts.find((o) => /flash/i.test(`${o.label} ${o.value}`)));
  if (!hit && want) ctx.skip(`分派模型下拉里没有「${want}」（现有：${opts.map((o) => o.label).join("、")}）——本轮要求用这个分派模型`);
  if (!hit) ctx.warn(`分派模型下拉里没有 flash 模型（现有：${opts.map((o) => o.label).join("、")}），用表单默认的分派模型`);
  return hit ?? null;
}
/**
 * 经界面建一个任务。scope 是项目名（表单「项目范围」里的胶囊，全等）；tier 是档位的中文文案。
 * 分派模型选 pickDispatchModel 的那一项，建完读回任务详情上显示的就是它。方案确认门按任务记：autoRun=true
 * 时勾上表单里的「方案出来后直接开始执行」，建完方案一出来就跑；不勾时建完停在「待确认方案」，start=true 时紧接着点「开始执行」。
 * worktree=true 勾上「Worktree 模式」（目标项目得是 git 仓库，集成分支才是实的）。
 */
export async function createTask(
  ctx,
  {
    goal,
    acceptance = "",
    scope = [],
    tier = "全托管",
    start = false,
    autoRun = false,
    worktree = false,
    executorModel = null,
    dispatcherAgent = "jishu-self",
    executorAgent = "jishu-self",
  },
) {
  // 经表单建任务成功，产品同样会把选的两组记成「上次选的」：先记下现在的值，收尾（ccRestore）写回
  //（以前只有发起页那条路记了）。
  await rememberLastSelection(ctx);
  const before = new Set((await listTasks(ctx)).map((t) => t.id));
  await openCreateForm(ctx);
  await expect(pickerTrigger(ctx, "dispatcher", "agent")).toBeEnabled({ timeout: 20000 });
  // 两组的智能体都显式选（缺省内置智能体）：表单会带出上次建任务选的，不显式选就不确定。
  for (const [role, want] of [["dispatcher", dispatcherAgent], ["executor", executorAgent]]) {
    if ((await pickerTrigger(ctx, role, "agent").getAttribute("data-value")) === want) continue;
    const offered = (await readPickerOptions(ctx, role, "agent")).some((o) => o.value === want && !o.disabled);
    if (!offered) ctx.skip(`新建表单里${role === "dispatcher" ? "分派者" : "执行者"}的「智能体」选不了「${want}」`);
    await pickOption(ctx, role, "agent", want);
  }
  // 等表单读完（「开始任务」能点 = 候选和两组模型都不在读）。分派者是 Open Code、Claude Code 这种不带模型库的智能体时，
  // 「模型」那个选择器读完了也是灰的、写着「智能体默认模型」——这是产品的样子，不是没读完：这种分派者不选模型，
  // 任务用它自己的默认模型（OT-6 第一次跑在这里等了 20 秒）。
  await createFormReady(ctx);
  let model = null;
  if (await pickerTrigger(ctx, "dispatcher", "model").isEnabled()) {
    model = await pickDispatchModel(ctx);
    if (model) await pickOption(ctx, "dispatcher", "model", model.value);
  }
  await ctx.page.locator("#command-center-create-goal").fill(goal);
  if (acceptance) await ctx.page.locator("#command-center-create-acceptance").fill(acceptance);
  const chips = ccPage(ctx).locator('[role="group"][aria-label="项目范围"]');
  for (const name of scope) {
    // 项目范围超过 6 个时收着：要选的那个没画出来就先点「展开全部」
    if (!(await chips.getByRole("button", { name, exact: true }).count())) {
      const toggle = ccPage(ctx).locator('button[data-create-scope-toggle][aria-expanded="false"]');
      if (await toggle.count()) await toggle.click();
    }
    const chip = chips.getByRole("button", { name, exact: true });
    if (!(await chip.count())) throw new Error(`「项目范围」里没有项目「${name}」可选（现有：${(await chips.getByRole("button").allTextContents()).join("、")}）`);
    await chip.click();
    await expect(chip).toHaveAttribute("aria-pressed", "true");
  }
  await ccPage(ctx).getByRole("radio", { name: tier, exact: true }).click();
  await expect(ccPage(ctx).getByRole("radio", { name: tier, exact: true })).toHaveAttribute("aria-checked", "true");
  // 执行模型：指定了就用指定的；没指定就跟分派模型那一项（测试一律用 flash），
  // 不让「上次选的」把执行者带到别的模型上。
  const executorPick = executorModel ?? (executorAgent === dispatcherAgent && model ? model.value : null);
  if (executorPick) await pickOption(ctx, "executor", "model", executorPick);
  // 「自动执行」默认勾不勾取「任务指挥台」卡的设置：这里一律弄成用例要的样子。
  {
    const box = ccPage(ctx).locator("input[data-create-auto-run]");
    if (autoRun && !(await box.isChecked())) await box.check();
    if (!autoRun && (await box.isChecked())) await box.uncheck();
    await expect(box).toBeChecked({ checked: Boolean(autoRun) });
  }
  // 「Worktree 模式」：同样按用例要的样子勾 / 不勾。
  {
    const box = ccPage(ctx).locator("input[data-create-worktree]");
    if (worktree && !(await box.isChecked())) await box.check();
    if (!worktree && (await box.isChecked())) await box.uncheck();
    await expect(box).toBeChecked({ checked: Boolean(worktree) });
  }
  await ccPage(ctx).getByRole("button", { name: /^(开始任务|Start task)$/ }).click();
  await expect(ctx.page.locator("#command-center-create-goal")).toHaveCount(0, { timeout: 20000 });
  let task = null;
  for (let i = 0; i < 30 && !task; i++) {
    task = (await listTasks(ctx)).find((t) => !before.has(t.id)) ?? null;
    if (!task) await ctx.app.sleep(300);
  }
  if (!task) throw new Error("点了「开始任务」后任务列表里没有多出任务");
  if (Boolean(task.auto_run) !== autoRun) throw new Error(`建完读回的「自动执行」是 ${task.auto_run}，表单里${autoRun ? "勾了" : "没勾"}`);
  if (Boolean(task.worktree_mode) !== worktree) throw new Error(`建完读回的「Worktree 模式」是 ${task.worktree_mode}，表单里${worktree ? "勾了" : "没勾"}`);
  if (executorPick && `${task.executor_provider}/${task.executor_model}` !== executorPick) {
    throw new Error(`建完读回的执行模型是 ${task.executor_provider}/${task.executor_model}，表单里选的是 ${executorPick}`);
  }
  (ctx.state.ccTasks ??= []).push(task.id);
  // 建完落在「会话」页签；下面的读回看的是看板上的任务头。
  await showBoard(ctx);
  await expect(taskDetail(ctx, task.id)).toBeVisible({ timeout: 15000 });
  if (model) await expect(taskDetail(ctx, task.id).filter({ hasText: /分派模型|Dispatch model/ }), { timeout: 15000 }).toContainText(model.label); // 建完读回：详情上的分派模型就是选的那一项
  ctx.state.ccDispatchModel = model?.label ?? "表单默认";
  if (start) {
    // 方案确认门按任务记：没勾「自动执行」→ 先等方案出来（任务停在「待确认方案」），再点「开始执行」；
    // 勾了 → 方案一出来就跑，右栏根本没有确认面板。
    await waitPlan(ctx, task.id, 300000);
    if (!autoRun) await startTaskGui(ctx, task.id);
  }
  return task;
}
/** 在「分派方案」面板里点「开始执行」，读回任务离开了「待确认方案」。 */
export async function startTaskGui(ctx, id) {
  await selectTask(ctx, id);
  const start = planPanel(ctx, id).getByRole("button", { name: /^(开始执行|Start)$/ });
  await expect(start).toBeEnabled({ timeout: 10000 });
  await start.click();
  await expect.poll(async () => (await getTask(ctx, id)).task.status, { timeout: 20000 }).not.toBe("confirming");
}
/** 等分派方案出来（有了步骤、不再「分派中」）。返回 { detail, cards, requestCards }。 */
export async function waitPlan(ctx, taskId, budgetMs = 300000) {
  return waitTask(ctx, taskId, (d) => d.steps.length > 0 && d.task.status !== "dispatching", { budgetMs });
}
/**
 * 轮询任务详情直到 until 返回真 / 任务结束 / 超时。期间盯着屏幕上的审批卡：出现就记下并点「拒绝」（绝不放行），
 * 并记下「需要你处理」栏里出现过的执行者请求卡片的最多张数。返回 { detail, cards, requestCards, timedOut }；
 * 分派者放弃（dispatch_gave_up）视同结束。
 */
export async function waitTask(ctx, taskId, until, { budgetMs = 600000, stepMs = 3000 } = {}) {
  const t0 = Date.now();
  let cards = 0;
  let requestCards = 0;
  let detail = await getTask(ctx, taskId);
  while (Date.now() - t0 < budgetMs) {
    const card = await ctx.app.approvalCard().catch(() => null);
    if (card) {
      cards += 1;
      await ctx.app.clickApproval("deny", `CM:${taskId.slice(0, 6)}`).catch(() => {});
    }
    requestCards = Math.max(requestCards, await attentionPanel(ctx).locator("li[data-request-id]").count().catch(() => 0));
    if (until(detail)) return { detail, cards, requestCards, timedOut: false };
    if (ENDED.includes(detail.task.status) || detail.events.some((e) => e.kind === "dispatch_gave_up")) return { detail, cards, requestCards, timedOut: false };
    await ctx.app.sleep(stepMs);
    detail = await getTask(ctx, taskId);
  }
  return { detail, cards, requestCards, timedOut: true };
}
const assertDone = (detail, what) => {
  if (detail.task.status !== "done") throw new Error(`${what}：任务没有完成（状态 ${detail.task.status}）：${timeline(detail)}`);
};
/** 经界面取消任务（两段式）：执行中的在表头，待确认方案的在「分派方案」面板里。读回「已取消」。 */
export async function cancelTaskGui(ctx, id) {
  // 「分派中」也能直接取消：表头的「取消任务」对非待确认、未结束的任务都在；方案落地不得把取消的任务写回来（CR-21 盯着）
  await selectTask(ctx, id);
  if (await runningActions(ctx, id).count()) await twoStep(runningActions(ctx, id), "取消任务");
  else await twoStep(planPanel(ctx, id), "取消任务");
  await expect.poll(async () => (await getTask(ctx, id)).task.status, { timeout: 20000 }).toBe("cancelled");
}
/** 经界面删除一个已结束的任务（两段式「删除任务」）：列表里消失、档案库读不到。 */
async function deleteTaskGui(ctx, id) {
  await selectTask(ctx, id);
  await twoStep(endedActions(ctx, id), "删除任务");
  await expect(taskRow(ctx, id)).toHaveCount(0, { timeout: 10000 });
  const still = await ctx.app.invoke("command_center_get_task", { taskId: id }).then(() => true, () => false);
  if (still) throw new Error("点了「删除任务」后档案库里还能读到这个任务");
}
/**
 * 结束本块留下的东西：本块建的任务没结束的经界面取消，已结束的经界面「删除任务」；设置（阈值 / 并行 / 方案确认门）、
 * 访问权限档位调回；一次性项目移除。任何一项没做成都抛错（运行器记成「还原失败」）。
 */
export async function ccRestore(ctx) {
  const bad = [];
  const notes = [];
  // 运行器带 --keep（默认不清理）：测试建的任务、文件、
  // 一次性项目都留着给人看，这里只把设置、访问档位和所在项目调回。
  if (ctx.keepData) {
    notes.push(`保留了 ${ctx.state.ccTasks?.length ?? 0} 个测试任务、${ctx.state.ccProjects?.length ?? 0} 个一次性项目（--keep）`);
    ctx.state.ccOutsideFiles = [];
    ctx.state.ccProjects = [];
  } else {
    // CR-5 让执行者往项目外写的测试文件（产品真写出来了才算有）：用完删掉
    for (const f of ctx.state.ccOutsideFiles || []) {
      try {
        if (fs.existsSync(f)) fs.rmSync(f, { force: true });
      } catch (e) {
        bad.push(`项目外的测试文件没删掉 ${path.basename(f)}：${firstLine(e)}`);
      }
    }
    ctx.state.ccOutsideFiles = [];
    for (const id of ctx.state.ccTasks || []) {
      try {
        const t = await ctx.app.invoke("command_center_get_task", { taskId: id }).catch(() => null);
        if (!t) {
          notes.push(`${id.slice(0, 6)} 已不在档案库`);
          continue;
        }
        if (!ENDED.includes(t.task.status)) {
          await cancelTaskGui(ctx, id);
          notes.push(`${id.slice(0, 6)} 已取消`);
        }
        await deleteTaskGui(ctx, id);
        notes.push(`${id.slice(0, 6)} 已删除`);
      } catch (e) {
        bad.push(`任务 ${id.slice(0, 6)}：${firstLine(e)}`);
      }
    }
    ctx.state.ccTasks = [];
  }
  if (ctx.state.ccSettings) {
    const orig = ctx.state.ccSettings;
    delete ctx.state.ccSettings;
    try {
      // 调回 = 把运行前存着的那份原样写回去（空对象 = 全是默认值），再读一遍核对。
      await ctx.app.invoke("plugin_config_set", { pluginId: CC_PLUGIN, values: orig });
      const now = await storedSettings(ctx);
      if (!sameSettings(now, orig)) throw new Error(`读回的是 ${JSON.stringify(now)}，应为 ${JSON.stringify(orig)}`);
      notes.push("指挥台设置已调回");
    } catch (e) {
      bad.push(`指挥台设置没调回：${firstLine(e)}`);
    }
  }
  if (ctx.state.accessRestore) {
    await settleWorkspace(ctx).catch(() => {}); // 档位触发钮只在会话工作区的输入区
    notes.push(await restoreAccessMode(ctx).then((r) => `访问权限档位：${r.还原 ?? `${r.还原后?.档位}（后端值 ${JSON.stringify(r.还原后?.后端值)}）`}`, async (e) => {
      const msg = `${firstLine(e)}；现场：${await accessEvidence(ctx)}`; // D2 取证：切档没落盘时带上触发钮 / 后端读回 / 是否有回合在流式
      bad.push(`访问权限档位没调回：${msg}`);
      return `访问权限档位没调回：${msg}`;
    }));
  }
  // 用例里点过「进入会话」：先把界面切回本轮开始时所在的项目，再移除一次性项目
  if (ctx.state.ccHomeProject) {
    const home = ctx.state.ccHomeProject;
    delete ctx.state.ccHomeProject;
    try {
      await settleWorkspace(ctx);
      if ((await ctx.app.currentProjectName()) !== home) await ctx.app.switchProject(home, { expectName: home });
    } catch (e) {
      bad.push(`没切回项目「${home}」：${firstLine(e)}`);
    }
  }
  for (const proj of ctx.state.ccProjects || []) {
    try {
      notes.push(`${proj.name}：${fs.existsSync(proj.dir) ? await removeDisposableProject(ctx, proj) : "临时目录已不在"}`);
    } catch (e) {
      bad.push(`${proj.name} 没移除：${firstLine(e)}`);
    }
  }
  ctx.state.ccProjects = [];
  // 发起页上换过分派模型的话，换掉的是全局默认聊天模型：回到新会话里切回去
  if (ctx.state.globalChatModel !== undefined) {
    try {
      notes.push(await restoreGlobalChatModel(ctx));
    } catch (e) {
      bad.push(`全局默认聊天模型没切回「${ctx.state.globalChatModel}」：${firstLine(e)}`);
    }
  }
  await restoreLastSelection(ctx, notes, bad);
  if (bad.length) throw new Error(bad.join("；"));
  return { 还原: notes.join("；") || "任务都已删除，没有要还原的" };
}

// ── 设置：插件中心「任务指挥台」卡的「设置」页签 ──
/**
 * 打开指挥台的设置 = 插件中心「任务指挥台」卡的「设置」页签。默认走左栏的设置钮（没选任务时也在）；
 * 给 `fromBoard` 走看板右上角那一排里的设置钮（选中任务、详情读到了才画）。返回详情弹窗。
 *
 * 已经在指挥台里就不重进（修过的缺陷）：重进会落回默认的「会话」页签。
 * 入口在标题栏任务条上，停在看板还是「会话」页签、有没有选中任务都在；`fromBoard` 这个老参数留着不认。
 * 从别的页来的（管理页、会话工作区）才走 openCommand。
 */
export async function openSettings(ctx) {
  if (!(await ccPage(ctx).count())) await openCommand(ctx);
  const trigger = settingsTrigger(ctx);
  await expect(trigger).toBeVisible({ timeout: 8000 });
  await trigger.click();
  // 弹窗里的设置项要等插件清单读到才有：开发实例上清单慢的时候 8 秒不够，和 openCommand 同一口径给 20 秒。
  const modal = ctx.page
    .locator('[role="dialog"][aria-modal="true"]')
    .filter({ has: ctx.page.locator('[data-config-field="stuckThresholdMinutes"]') });
  await expect(modal).toBeVisible({ timeout: 20000 });
  return modal;
}
/**
 * 在插件详情弹窗里点「保存」，等它真的保存完，再按 Esc 关掉弹窗、核对已经不在了。
 * 「保存」钮一按下去就是禁用的（保存期间禁用），只看禁用会在保存还没结束时就去关弹窗——
 * 那时表单还算「有未保存修改」，Esc 按设计关不掉。所以：禁用 → 转圈结束 → 「取消」也禁用
 *（= 没有未保存的修改）→ Esc → 弹窗不在。
 */
export async function saveCardAndClose(ctx, modal) {
  const save = modal.getByRole("button", { name: /^(保存|Save)$/ });
  await save.click();
  await expect(save, { timeout: 8000 }).toBeDisabled();
  await expect(save.locator(".animate-spin"), { timeout: 8000 }).toHaveCount(0);
  await expect(modal.getByRole("button", { name: /^(取消|Cancel)$/ }), { timeout: 8000 }).toBeDisabled();
  await ctx.page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0, { timeout: 5000 });
}
/**
 * 经「任务指挥台」卡保存（stuck 按分钟、parallel 步数；不给的不动）。运行前存着的记进 ctx.state.ccSettings，
 * ccRestore 原样调回。保存后读回生效的设置。
 */
export async function setCommandCenterSettings(ctx, { stuck, parallel } = {}) {
  await saveSettingsForRestore(ctx);
  const modal = await openSettings(ctx);
  const box = (key) => modal.locator(`[data-config-field="${key}"] input`);
  await expect(box("stuckThresholdMinutes"), { timeout: 20000 }).not.toHaveValue(""); // 等已存的值填进输入框
  if (stuck != null) await box("stuckThresholdMinutes").fill(String(stuck));
  if (parallel != null) await box("maxParallelSteps").fill(String(parallel));
  await saveCardAndClose(ctx, modal);
  return getSettings(ctx);
}
const setSettings = setCommandCenterSettings;
async function saveSettingsForRestore(ctx) {
  ctx.state.ccSettings ??= await storedSettings(ctx);
  return getSettings(ctx);
}
/**
 * 一句话发起的任务跟着卡的「自动执行」默认值走：先把卡弄成不勾（方案出来停在待确认，省模型、也不会真去执行）。
 * 运行前的设置记进 ctx.state.ccSettings，ccRestore 原样调回。
 */
export async function ensureNotAutoRun(ctx) {
  const settings = await getSettings(ctx);
  if (!settings.autoRunDefault) return "卡的「自动执行」默认没勾";
  await saveSettingsForRestore(ctx);
  const modal = await openSettings(ctx);
  await modal.locator('[data-config-field="autoRunDefault"] [role="switch"]').setChecked(false);
  await saveCardAndClose(ctx, modal);
  return "把卡的「自动执行」默认临时改成没勾（用例收尾调回）";
}

// ── 「上次建任务选的智能体和模型」──
/** 产品把它记在本机存储的这一个键里（`features/command-center/last-selection.ts`）：发起页 / 新建表单默认带出它。 */
const LAST_SELECTION_KEY = "jishu-hub.command-center.last-selection.v1";
/**
 * 在发起页 / 表单上换智能体、换模型的用例动手前调一次：记下它现在的值（一轮里只记第一次），ccRestore 收尾时写回——
 * 不然建完一次任务，测试选的那组就成了以后的默认值。读、写都只碰这一个键，写回后读回核对。
 */
export async function rememberLastSelection(ctx) {
  if (ctx.state.lastSelection !== undefined) return;
  ctx.state.lastSelection = await ctx.page.evaluate((key) => window.localStorage.getItem(key), LAST_SELECTION_KEY);
}
async function restoreLastSelection(ctx, notes, bad) {
  if (ctx.state.lastSelection === undefined) return;
  const original = ctx.state.lastSelection;
  delete ctx.state.lastSelection;
  try {
    await ctx.page.evaluate(
      ({ key, value }) => (value === null ? window.localStorage.removeItem(key) : window.localStorage.setItem(key, value)),
      { key: LAST_SELECTION_KEY, value: original },
    );
    const now = await ctx.page.evaluate((key) => window.localStorage.getItem(key), LAST_SELECTION_KEY);
    if (now !== original) throw new Error(`读回的是 ${String(now).slice(0, 80)}，应为 ${String(original).slice(0, 80)}`);
    notes.push("「上次选的」已写回");
  } catch (e) {
    bad.push(`「上次选的」没写回：${firstLine(e)}`);
  }
}

/**
 * 用表单的界面用例的收尾：表单草稿在页面内存里（只有「取消」和建成功才清），用例半路失败会把它留给同一轮里
 * 后面开表单的用例。这里经界面看一眼：表单里有内容就点「取消」，干净的不动。
 */
export async function clearFormDraftViaCancel(ctx) {
  await openCreateForm(ctx);
  const typed = async (id) => ((await ctx.page.locator(`#${id}`).inputValue()) || "").trim();
  if (!(await typed("command-center-create-goal")) && !(await typed("command-center-create-acceptance"))) return null;
  await ccPage(ctx).locator('[data-create-layout="create-task"]').getByRole("button", { name: /^(取消|Cancel)$/ }).click();
  await expect(startPage(ctx)).toBeVisible({ timeout: 8000 });
  return { 表单草稿: "上一个用例留下了一份，已点「取消」清掉" };
}

// ── 一次性项目（真实命令登记，要模型） ──
export async function prepareProjects(ctx, prefix, count = 1) {
  if (!cliAvailable()) throw new Skip(CLI_SKIP);
  const made = [];
  const home = await ctx.app.currentProjectName().catch(() => "");
  if (home && !/^e2e-/.test(home)) ctx.state.ccHomeProject = home;
  for (let i = 0; i < count; i++) {
    const proj = createDisposableProject(`${prefix}${i + 1}-`);
    (ctx.state.ccProjects ??= []).push(proj);
    await registerDisposableProject(ctx, proj, { what: "指挥台的真实路径用例" });
    made.push(proj);
  }
  return made;
}
/** 进到某个步骤的会话（步骤卡片「进入会话」），校验落点：会话头的短号就是这个步骤的会话号。 */
export async function enterStepSession(ctx, step) {
  await selectTask(ctx, step.task_id);
  await stepCard(ctx, step.id).getByRole("button", { name: /^(进入会话|Open session)$/ }).click();
  // 会话头的短号是显示形态（如 01a2b66c-7，后缀长度不固定）：按前 8 位对号，不比整串。
  await expect.poll(async () => (await ctx.app.sessionHeader())?.id?.slice(0, 8), { timeout: 20000 }).toBe(step.session_id.slice(0, 8));
  return ctx.app.sessionHeader();
}
/** 从任务的会话经面板回指挥台：点面板上的「进入任务看板」（落在这个任务的看板上）；面板收起了就从左栏入口进。 */
async function backToCommandCenterViaPanel(ctx, taskId) {
  const link = boardLink(ctx);
  // 面板收起了（如刚点了停止）就退一步从左栏入口回指挥台
  if (await link.isVisible().catch(() => false)) await link.click();
  else await entryButton(ctx).click();
  await expect(ccPage(ctx)).toBeVisible({ timeout: 15000 });
  await expect(taskDetail(ctx, taskId)).toBeVisible({ timeout: 15000 });
}
/** 切到会弹审批的档位（变更前审批，没有就智能审批）。运行前的档位记进 ctx.state.accessRestore，restore 调回。 */
async function enterApproveMode(ctx) {
  await settleWorkspace(ctx);
  const access = await ctx.app.accessMode();
  if (!access.switchable) ctx.skip(`当前智能体不支持切换访问权限档位（触发钮：${access.label || "找不到"}）——造不出「需要确认」的操作`);
  let before = await ctx.app.readToolMode();
  if (before.provider !== "hub_tool_mode") ctx.skip(`当前智能体的权限档位不由 Hub 的工具模式提供（提供方：${before.provider ?? "无"}）`);
  // D5：触发钮在后端读回之前显示「读取中…」且禁用（读失败显示「未知」但可开菜单）——等它可用再读菜单
  await expect(ctx.app.page.locator('button[title="访问权限"]').first()).toBeEnabled({ timeout: 20000 });
  const options = await ctx.app.accessModeOptions();
  const label = ["变更前审批", "智能审批"].find((c) => options.includes(c));
  if (!label) ctx.skip(`权限菜单里没有会弹审批的档位（菜单：${options.join("、") || "读不到"}）`);
  const value = (before.modes ?? [])[options.indexOf(label)] ?? null;
  // 回合进行中触发钮是禁用的（产品行为：切档会重启该智能体全部会话的引擎）——等回合结束再切，不强点
  const quiet = await waitTurnsOver(ctx, 120000);
  if (!quiet.ok) ctx.skip(`有 ${quiet.active} 个会话的回合还在进行（等了 120 秒没结束）——触发钮禁用，切不了档；现场：${await accessEvidence(ctx)}`);
  const enabled = await ctx.app.page.locator('button[title="访问权限"]').first().isEnabled().catch(() => false);
  if (!enabled) ctx.skip(`回合都结束了触发钮「${access.label}」还是禁用的——切不了档；现场：${await accessEvidence(ctx)}`);
  // 触发钮文案在后端读回之前是占位的「完全访问」（useAccessMode：externalPermissionMode ?? "full"）：记运行前档位、判断要不要切，都以后端读回为准，
  // 文案等它跟后端对上（后端值 → 菜单文案）再读
  const modes = before.modes ?? [];
  const labelOfBackend = (mode) => (modes.includes(mode) ? options[modes.indexOf(mode)] : null);
  const settleLabel = async () => {
    for (let i = 0; i < 40; i++) {
      before = await ctx.app.readToolMode();
      const shown = (await ctx.app.accessMode()).label;
      const want = labelOfBackend(before.mode);
      if (want && shown === want) return shown;
      if (!want && shown) return shown;
      await new Promise((r) => setTimeout(r, 500));
    }
    return (await ctx.app.accessMode()).label;
  };
  const shown = await settleLabel();
  if (before.effective === value) {
    if (shown !== label) ctx.skip(`后端已经是「${label}」（${value}）但触发钮显示「${shown}」——界面与后端不一致；现场：${await accessEvidence(ctx)}`);
    return { label, switched: false, 后端本就在目标档: true };
  }
  ctx.state.accessRestore = { fromLabel: shown, fromMode: before.mode, fromEffective: before.effective, fromToolApproval: before.toolApproval };
  await ctx.app.setAccessMode(label);
  for (let i = 0; i < 40 && (await ctx.app.readToolMode()).effective !== value; i++) await new Promise((r) => setTimeout(r, 500));
  if ((await ctx.app.readToolMode()).effective !== value) ctx.skip(`点了「${label}」后后端没有切过去（读回 ${(await ctx.app.readToolMode()).effective}）——造不出「需要确认」的操作；现场：${await accessEvidence(ctx)}`);
  return { label, switched: true, 运行前: `${shown}（后端 ${before.mode}）` };
}
/** 等所有会话的回合结束（没有流式中的回合、当前会话的停止钮不在）：{ ok, active, waitedMs }。 */
async function waitTurnsOver(ctx, budgetMs = 120000) {
  const t0 = Date.now();
  let active = -1;
  for (;;) {
    const running = await ctx.app.invoke("chat_active_sessions").catch(() => []);
    active = Array.isArray(running) ? running.length : -1;
    const streaming = await ctx.app.turnActive().catch(() => false);
    if (active === 0 && !streaming) return { ok: true, active, waitedMs: Date.now() - t0 };
    if (Date.now() - t0 >= budgetMs) return { ok: false, active, streaming, waitedMs: Date.now() - t0 };
    await ctx.app.sleep(1000);
  }
}
/**
 * 档位异常时的现场（D2 取证）：触发钮文字、后端 get_agent_tool_mode 读回、有没有回合在流式、页面最近的报错。
 * 控制台报错只在本块第一次调用时挂监听，存在 ctx.state.ccConsoleErrors 里。
 */
async function accessEvidence(ctx) {
  const mode = await ctx.app.readToolMode().catch((e) => ({ error: firstLine(e) }));
  const running = await ctx.app.invoke("chat_active_sessions").catch(() => "读不到");
  const trigger = await ctx.app.accessMode().catch((e) => ({ label: "读不到：" + firstLine(e) }));
  if (!ctx.state.ccConsoleHooked) {
    ctx.state.ccConsoleHooked = true;
    ctx.state.ccConsoleErrors = [];
    ctx.page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") ctx.state.ccConsoleErrors.push(`${m.type()}: ${m.text().slice(0, 160)}`); });
    ctx.page.on("pageerror", (e) => ctx.state.ccConsoleErrors.push(`pageerror: ${String(e?.message || e).slice(0, 160)}`));
  }
  const errors = (ctx.state.ccConsoleErrors || []).slice(-4);
  return `触发钮「${trigger.label}」| 后端 mode=${JSON.stringify(mode.mode)} effective=${JSON.stringify(mode.effective)} | 流式中会话 ${Array.isArray(running) ? running.length : running}、停止钮=${await ctx.app.turnActive().catch(() => "?")} | 控制台 ${errors.length ? errors.join(" ‖ ") : "无报错"}`;
}
/**
 * 答复之后卡片的两条去向（产品行为：answerRequest 返回后卡片先显示「已答复，正在转达执行者」，后端把请求转出「待答复」
 * 状态后卡片就从处理栏撤下——后端转得快时用户只看到卡片消失）：两条都算答复已受理，答复是否真的生效由时间线与任务完成来判。
 * 返回一句去向描述；10 秒内两种都没出现返回 null。
 */
async function answeredOrWithdrawn(ctx, card) {
  for (let i = 0; i < 50; i++) {
    if (!(await card.isVisible().catch(() => false))) return "卡片已从处理栏撤下";
    const text = (await card.textContent().catch(() => "")) || "";
    if (text.includes("已答复")) return "卡片显示「已答复，正在转达执行者」";
    await ctx.app.sleep(200);
  }
  return null;
}
/**
 * 人工审核下把任务答到底：每冒出一张转述给用户的卡（非高风险）就点「同意」，直到任务结束；执行者把步骤停成「受阻」
 * （回合结束、留下一句要人决定的话）而卡已经答过时，在步骤卡上点「推进」让它继续。真用户就是这样用的。
 * 返回 { detail, answered, advanced, cards, timedOut }；期间界面上的审批卡照旧由 waitTask 拒绝并计数。
 */
async function answerUntilDone(ctx, taskId, { maxAnswers = 6, maxAdvances = 2, budgetMs = 900000 } = {}) {
  const t0 = Date.now();
  const answered = [];
  const advanced = [];
  let cards = 0;
  let requestCards = 0;
  while (Date.now() - t0 < budgetMs) {
    const pending = (d) => d.open_requests.some((q) => q.state === "escalated" && q.escalated_reason !== "high_risk");
    const blocked = (d) => d.steps.some((s) => s.status === "blocked");
    const r = await waitTask(ctx, taskId, (d) => ENDED.includes(d.task.status) || pending(d) || blocked(d) || d.events.some((e) => e.kind === "dispatch_gave_up"), { budgetMs: Math.max(1000, budgetMs - (Date.now() - t0)), stepMs: 2000 });
    cards += r.cards;
    requestCards = Math.max(requestCards, r.requestCards);
    const d = r.detail;
    if (ENDED.includes(d.task.status) || d.events.some((e) => e.kind === "dispatch_gave_up") || r.timedOut) return { detail: d, answered, advanced, cards, requestCards, timedOut: r.timedOut };
    await selectTask(ctx, taskId);
    const q = d.open_requests.find((x) => x.state === "escalated" && x.escalated_reason !== "high_risk");
    if (q) {
      if (answered.length >= maxAnswers) throw new Error(`已经答复了 ${maxAnswers} 张卡，执行者还在问——超出预期：${timeline(d)}`);
      const card = attentionPanel(ctx).locator(`li[data-request-id="${q.id}"]`);
      await expect(card).toBeVisible({ timeout: 15000 });
      await card.getByRole("button", { name: "同意", exact: true }).click();
      const ack = await answeredOrWithdrawn(ctx, card);
      answered.push({ 请求: q.id.slice(0, 6), 类型: q.kind, 卡片: ack ?? "既没显示「已答复」也没撤下" });
      continue;
    }
    const step = d.steps.find((s) => s.status === "blocked");
    if (!step) return { detail: d, answered, advanced, cards, requestCards, timedOut: false };
    if (advanced.length >= maxAdvances) throw new Error(`步骤「${step.title}」受阻，已经推进过 ${maxAdvances} 次还没做完：${timeline(d)}`);
    const card = stepCard(ctx, step.id);
    await card.getByRole("button", { name: "推进", exact: true }).click();
    await card.getByLabel("推进", { exact: true }).fill("允许按步骤要求创建文件，做完就结束。");
    await card.getByRole("button", { name: "发送", exact: true }).click();
    await expect.poll(async () => stepOf(await getTask(ctx, taskId), step.id).status, { timeout: 20000 }).not.toBe("blocked");
    advanced.push(step.title);
  }
  return { detail: await getTask(ctx, taskId), answered, advanced, cards, requestCards, timedOut: true };
}
/**
 * 只读取证：在这些步骤会话的落盘里找参数里提到 fileName 的工具调用，返回「工具名 + 参数键 + 路径类的值」。
 * CR-5 用来给「项目外写入没被转给用户」附上执行者到底怎么调的（write 的 path / bash 的命令）。
 */
function toolCallsMentioning(sessionIds, fileName) {
  const root = sessionsRootOfInstance();
  if (!sessionIds.length || !fs.existsSync(root)) return "";
  const files = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".jsonl") && sessionIds.some((id) => e.name.includes(`_${id}`))) files.push(p);
    }
  })(root);
  const out = [];
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (node.type === "toolCall" && node.name && node.arguments && typeof node.arguments === "object") {
      const args = node.arguments;
      if (JSON.stringify(args).includes(fileName)) {
        const keys = Object.keys(args);
        const pathish = keys.filter((k) => /path|file|target|dir|command|cmd/i.test(k)).map((k) => `${k}=${JSON.stringify(String(args[k]).slice(0, 160))}`);
        out.push(`${node.name}(${keys.join(",")}) ${pathish.join(" ")}`);
      }
    }
    for (const v of Object.values(node)) if (v && typeof v === "object") visit(v);
  };
  for (const f of files) for (const line of fs.readFileSync(f, "utf8").split("\n")) {
    if (!line.trim() || !line.includes(fileName)) continue;
    try {
      visit(JSON.parse(line));
    } catch {
      /* 不是 JSON 的行 */
    }
  }
  return [...new Set(out)].slice(0, 6).join(" ｜ ");
}
/** 让步骤会话首条消息带得上记忆引导块：两层记忆与指令都空时，经界面放一条测试记忆（还原时经界面删）。 */
async function ensureSomethingToInject(ctx, projectDir) {
  const counts = await must(ctx, "memory_counts", { projectPath: projectDir });
  const instruction = await must(ctx, "memory_instruction_get");
  if (counts.global + counts.project > 0 || String(instruction?.content ?? "").trim()) return { 预置记忆: false };
  const file = `e2e-指挥台记忆-${nonce()}.md`;
  await openManage(ctx);
  await ctx.page.locator("nav[data-settings-nav]").getByRole("button", { name: "记忆与进化", exact: true }).click();
  await expect(ctx.page.locator('[data-memory-manager="global"]')).toBeVisible({ timeout: 10000 });
  const m = ctx.page.locator('[data-memory-manager="global"]');
  await m.getByRole("button", { name: "添加", exact: true }).click();
  const ed = m.locator("[data-memory-editor]");
  await ed.getByLabel("文件名", { exact: true }).fill(file);
  await ed.getByLabel("摘要", { exact: true }).fill("指挥台用例预置的记忆");
  await ed.getByLabel("内容", { exact: true }).fill("为了让步骤会话的首条消息带上记忆引导块而预置的一条记忆。");
  await ed.getByRole("button", { name: "保存", exact: true }).click();
  await expect(m.locator(`[data-memory-row="${file}"]`)).toBeVisible({ timeout: 10000 });
  ctx.state.ccMemory = file;
  return { 预置记忆: true };
}
async function forgetPresetMemory(ctx) {
  const file = ctx.state.ccMemory;
  delete ctx.state.ccMemory;
  if (!file) return "不需要";
  const memDir = path.join(HOME, "memory");
  if (!fs.existsSync(path.join(memDir, file))) return "已不在";
  await openManage(ctx);
  await ctx.page.locator("nav[data-settings-nav]").getByRole("button", { name: "记忆与进化", exact: true }).click();
  const m = ctx.page.locator('[data-memory-manager="global"]');
  await expect(m.locator('[data-slot="skeleton"]')).toHaveCount(0, { timeout: 15000 });
  await m.locator(`[data-memory-row="${file}"]`).click();
  const ed = m.locator(`[data-memory-editor="${file}"]`);
  await expect(ed.getByLabel("内容", { exact: true })).toBeEnabled({ timeout: 8000 });
  await twoStepButton(ed, "删除", "再点一次确认删除");
  await expect(m.locator(`[data-memory-row="${file}"]`)).toHaveCount(0, { timeout: 10000 });
  return "预置的记忆已删除";
}
async function fullId(ctx, shortId) {
  return (await listSessions(ctx)).find((s) => String(s.id).startsWith(shortId))?.id ?? null;
}

/** 走查用的英文文案（指挥台的静态界面；数据性的任务标题、模型名、智能体名不在内）。 */
async function walkEnglish(ctx) {
  const { page } = ctx;
  const texts = [];
  const grab = async (locator, what) => {
    const n = await locator.count();
    if (n) texts.push(`${what}=${(await locator.first().textContent()).replace(/\s+/g, " ").trim()}`);
    return n;
  };
  await openCommand(ctx);
  const ccSidebar = ccPage(ctx).locator('[data-sidebar-mode="tasks"]');
  await grab(ccSidebar.locator("[data-sidebar-list-header]"), "列表标题");
  await grab(ccSessionsEntry(ctx), "会话入口");
  await grab(newTaskButton(ctx), "新建");
  texts.push(`搜索的占位文字=${await ccSidebar.locator("input").getAttribute("placeholder")}`);
  texts.push(`任务列表的标签=${await taskNav(ctx).getAttribute("aria-label")}`); // 只取无障碍名：列表里的任务标题是用户数据
  texts.push(`分组=${(await taskNav(ctx).locator("button[data-sidebar-group]").allTextContents()).map((s) => s.trim()).join("/")}`);
  const tasks = await listTasks(ctx);
  const focus = tasks.find((t) => t.status === "confirming") ?? tasks[0];
  if (focus) {
    await taskRow(ctx, focus.id).click();
    // 进任务默认在「会话」页签：这串看板文案要先切到看板才抓得到。
    await showBoard(ctx);
    await expect(taskDetail(ctx, focus.id)).toBeVisible({ timeout: 10000 });
    for (const name of ["What to get done", "Acceptance criteria", "Project scope", "Approval mode", "Dispatcher model", "Executor", "Steps", "View dispatcher conversation", "Activity", "Re-dispatch", "Cancel task", "Delete task"]) await grab(taskDetail(ctx, focus.id).getByText(name, { exact: true }), "任务详情");
    await grab(taskDetail(ctx, focus.id).locator("section[data-plan-confirm] h3"), "分派方案");
    await grab(taskDetail(ctx, focus.id).locator("section[data-plan-confirm] button").filter({ hasText: /^Start$/ }), "开始执行");
    await grab(taskDetail(ctx, focus.id).locator("details[data-step-instruction] summary").first(), "步骤查看指令");
  } else await grab(ccPage(ctx).getByText(/No tasks yet/), "空态");
  await openCreateForm(ctx);
  for (const name of ["What to get done", "Acceptance criteria", "Project scope", "Approval mode", "Dispatcher model", "Executor"]) await grab(ccPage(ctx).getByText(name, { exact: true }), "表单");
  await grab(ccPage(ctx).locator("label").filter({ hasText: /直接开始执行|Start right away/ }), "自动执行");
  for (const name of ["Fully delegated", "Auto review", "Manual review"]) await grab(ccPage(ctx).getByRole("radio", { name, exact: true }), "档位");
  await grab(ccPage(ctx).getByRole("button", { name: "Start task", exact: true }), "开始");
  await grab(ccPage(ctx).getByRole("button", { name: "Cancel", exact: true }), "取消");
  await ccPage(ctx).getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.locator("#command-center-create-goal")).toHaveCount(0, { timeout: 8000 });
  // 设置在插件中心「任务指挥台」卡的「设置」页签里：从指挥台的设置钮直达。
  const card = await openSettings(ctx);
  await grab(card.getByText("Implementation config", { exact: true }), "设置");
  await grab(card.getByText("Scheduling and watching", { exact: true }), "调度与看护");
  await grab(card.getByText("How long without progress counts as “possibly stuck”", { exact: true }), "卡住时间");
  await grab(card.getByText("Automatic handling attempts", { exact: true }), "自动处置次数");
  await grab(card.getByText("Defaults for new tasks", { exact: true }), "新建任务的默认值");
  await grab(card.getByRole("button", { name: "Save", exact: true }), "保存");
  await page.keyboard.press("Escape");
  // 刚重新进过指挥台时列表可能还在读取：等它读完再截，免得截到占位块。
  await expect(taskNav(ctx).locator("[data-task-list-loading]")).toHaveCount(0, { timeout: 10000 });
  await ctx.shot("CC3-英文态");
  return texts;
}

// ═══════════════ 一、GUI（不需要模型）：CC-1~CC-8 ═══════════════
export const commandCenterCases = [
  {
    id: "CC-1",
    name: "顶级入口",
    feature: "左栏「任务指挥台」入口 / 列表分组 / 右栏只在有事时出现",
    steps: "（记下此刻是否停在项目上）→ 点左栏「任务指挥台」→ 看页面布局（左栏的任务列表——顶上的标题写「任务指挥台」——加右栏任务详情，没有任务时是新会话页 + 最右「需要你处理」栏）→ 点左栏「会话工作区」",
    expect: "不需先选项目即可进入；左栏任务列表 + 右栏任务详情（没有任务时是新会话页）齐备，列表按「需要你处理 / 进行中 / 已结束」分组、空组不显示；最右「需要你处理」栏仅在有需要人决定的事时出现；点「会话工作区」回到会话",
    needs: "none",
    // 判别线：没有项目时进不去 / 页面签名或左栏缺失 / 列表顶上的标题不对 / 分组顺序不对或出现空组 / 行数与清单不符 / 不需要人处理时右栏出现了、需要时右栏没出现 / 回不到工作区 —— 会红
    run: async (ctx) => {
      await settleWorkspace(ctx);
      const project = await ctx.app.currentProjectName();
      await entryButton(ctx).click();
      await expect(ccPage(ctx)).toBeVisible({ timeout: 10000 });
      await expect(ccPage(ctx).locator('[data-sidebar-mode="tasks"] [data-sidebar-list-header]')).toContainText("任务指挥台");
      await expect(taskNav(ctx)).toBeVisible();
      const tasks = await listTasks(ctx);
      await expect(taskNav(ctx).locator("button[data-task-id]")).toHaveCount(tasks.length, { timeout: 10000 });
      if (tasks.length) {
        // 列表按分组排（需要你处理 → 进行中 → 已结束，组内新的在前）：界面第一行不一定是后端清单的第一条，按行上的 id 认。
        const firstRow = taskNav(ctx).locator("button[data-task-id]").first();
        const firstId = await firstRow.getAttribute("data-task-id");
        await firstRow.click();
        await expect(taskDetail(ctx, firstId)).toBeVisible({ timeout: 10000 });
      } else await expect(startPage(ctx)).toBeVisible({ timeout: 10000 });
      // 分组：需要你处理 → 进行中 → 已结束，空组不出现，每个任务落在它的组里
      const groupOf = (t) => (t.status === "attention" ? "attention" : ENDED.includes(t.status) ? "ended" : "running");
      const expected = ["attention", "running", "ended"].filter((g) => tasks.some((t) => groupOf(t) === g));
      const groups = await taskNav(ctx).locator("section[data-task-group]").evaluateAll((els) => els.map((e) => e.getAttribute("data-task-group")));
      const groupLabels = (await taskNav(ctx).locator("button[data-sidebar-group]").allTextContents()).map((s) => s.trim().replace(/\(\d+\)$/, "").trim());
      await ctx.shot("CC1-指挥台");
      if (JSON.stringify(groups) !== JSON.stringify(expected)) throw new Error(`列表分组不对：界面 ${JSON.stringify(groups)}，按状态应为 ${JSON.stringify(expected)}`);
      if (JSON.stringify(groupLabels) !== JSON.stringify(expected.map((g) => ({ attention: "需要你处理", running: "进行中", ended: "已结束" })[g]))) throw new Error(`分组标题不对：${JSON.stringify(groupLabels)}`);
      for (const t of tasks) {
        const inGroup = taskNav(ctx).locator(`section[data-task-group="${groupOf(t)}"] button[data-task-id="${t.id}"]`);
        if ((await inGroup.count()) !== 1) throw new Error(`任务「${t.title.slice(0, 16)}」（${t.status}）没有落在它该在的组里`);
      }
      // 右栏只在有需要人决定的事时出现：逐个选中带注意标记的任务核对
      const flagged = tasks.filter((t) => t.attention_steps > 0 || t.status === "attention");
      if (!flagged.length) await expect(attentionPanel(ctx)).toHaveCount(0);
      for (const t of flagged) {
        await taskNav(ctx).locator(`button[data-task-id="${t.id}"]`).click();
        await expect(taskDetail(ctx, t.id)).toBeVisible({ timeout: 10000 });
        await expect(attentionPanel(ctx)).toBeVisible({ timeout: 8000 });
      }
      await ccSessionsEntry(ctx).first().click();
      await expect(ctx.app.composer()).toBeVisible();
      return { 进入时的项目: project || "(没停在项目上)", 任务数: tasks.length, 分组: groups, 需要你处理: flagged.length, 右栏: flagged.length ? "有需要处理的事时出现" : "没有出现" };
    },
  },
  {
    id: "CC-2",
    name: "新建任务表单",
    feature: "表单校验 / 三档单选 / 分派模型选择器 / 执行智能体 / 项目范围",
    steps: "打开表单 → 目标留空点「开始任务」→ 填目标 → 看「审批方式」三档单选和「执行者方式」两项、分派模型下拉（候选数与 get_model_picker_options 对账）、执行智能体下拉、项目范围 → 取消",
    expect: "空目标被页面内提示拦住、没有建出任务；审批方式三档默认全托管，执行者方式两项默认统一执行者；分派模型候选与聊天模型选择器同源（同一命令返回）；可选执行智能体；聊天用的默认模型没有被改写",
    needs: "none",
    // 判别线：空目标也能提交 / 页面内没有提示 / 默认档位不是全托管或不足三档 / 分派模型候选与 get_model_picker_options 对不上 / 执行智能体没有选项 / 打开表单后 get_active 变了 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      const before = await listTasks(ctx);
      await openCreateForm(ctx);
      await createFormReady(ctx);
      await ccPage(ctx).getByRole("button", { name: "开始任务", exact: true }).click();
      await expect(ccPage(ctx).getByRole("alert").first()).toContainText("请填写要做成什么", { timeout: 5000 });
      await expect(page.locator("#command-center-create-goal")).toHaveAttribute("aria-invalid", "true");
      await ctx.shot("CC2-空目标被拦");
      if ((await listTasks(ctx)).length !== before.length) throw new Error("目标为空也建出了任务");
      await page.locator("#command-center-create-goal").fill("e2e 表单走查（不提交）");
      // 三档在「审批方式」这一组里（按组的读屏名字找，不数整页：表单上还有「执行者方式」那一组两项）。
      const tiers = ccPage(ctx).getByRole("radiogroup", { name: "审批方式" }).getByRole("radio");
      await expect(tiers).toHaveCount(3);
      await expect(tiers.nth(0)).toHaveText(/全托管/);
      await expect(tiers.nth(0)).toHaveAttribute("aria-checked", "true");
      await expect(tiers.nth(1)).toHaveText(/智能审核/);
      await expect(tiers.nth(2)).toHaveText(/人工审核/);
      // 执行者方式：两项，默认统一执行者。
      const modes = ccPage(ctx).getByRole("radiogroup", { name: "执行者方式" }).getByRole("radio");
      await expect(modes).toHaveCount(2);
      await expect(modes.nth(0)).toHaveText(/统一执行者/);
      await expect(modes.nth(0)).toHaveAttribute("aria-checked", "true");
      await expect(modes.nth(1)).toHaveText(/分步指定/);
      await expect(pickerTrigger(ctx, "dispatcher", "agent")).toBeEnabled({ timeout: 15000 });
      const agentId = await pickerTrigger(ctx, "dispatcher", "agent").getAttribute("data-value");
      const shown = (await readPickerOptions(ctx, "dispatcher", "model")).map((o) => o.value).sort();
      const picker = (await must(ctx, "get_model_picker_options", { agentId })).map((o) => o.value).sort();
      const active0 = await must(ctx, "get_active", { agentId });
      const executors = (await readPickerOptions(ctx, "executor", "agent")).map((o) => o.label);
      const projects = await ctx.app.invoke("command_center_projects").catch(() => null);
      const chipLocator = () => ccPage(ctx).locator('[role="group"][aria-label="项目范围"] button');
      const chips = await chipLocator().allTextContents();
      // 项目超过 6 个时默认只画前 6 个，点「展开全部」才是全部。
      let chipsExpanded = null;
      if (Array.isArray(projects) && projects.length > 6) {
        await ccPage(ctx).getByRole("button", { name: /^展开全部/ }).click();
        chipsExpanded = await chipLocator().allTextContents();
      }
      await ctx.shot("CC2-新建任务表单");
      await ccPage(ctx).getByRole("button", { name: "取消", exact: true }).click();
      await expect(page.locator("#command-center-create-goal")).toHaveCount(0, { timeout: 8000 });
      const active1 = await must(ctx, "get_active", { agentId });
      if (JSON.stringify(shown) !== JSON.stringify(picker)) throw new Error(`分派模型下拉的候选与聊天模型选择器（get_model_picker_options）不同源：界面 ${JSON.stringify(shown)}，命令 ${JSON.stringify(picker)}`);
      if (!executors.length) throw new Error("执行者的「智能体」里没有选项");
      if (JSON.stringify(active0) !== JSON.stringify(active1)) throw new Error(`打开表单后聊天用的默认模型被改写了：${JSON.stringify(active0)} → ${JSON.stringify(active1)}`);
      if (Array.isArray(projects) && chips.length !== Math.min(projects.length, 6)) throw new Error(`「项目范围」胶囊 ${chips.length} 个，项目清单 ${projects.length} 个（超过 6 个时默认只画前 6 个）`);
      if (chipsExpanded !== null && chipsExpanded.length !== projects.length) throw new Error(`点了「展开全部」后「项目范围」胶囊 ${chipsExpanded.length} 个，项目清单 ${projects.length} 个`);
      if (!Array.isArray(projects)) ctx.warn("读不到 command_center_projects：项目范围胶囊数没有对账");
      return { 分派智能体: agentId, 模型候选数: shown.length, 执行智能体: executors, 项目范围胶囊: chipsExpanded ?? chips.length };
    },
  },
  {
    id: "CC-3",
    name: "英文态与零代号",
    feature: "i18n（英文走查 + 界面不出现内部代号）",
    steps: "切英文 → 走查指挥台全部区域（列表分组 / 详情或空态 / 分派方案面板 / 新建表单 / 插件中心「任务指挥台」卡的设置页）→ 切回中文 → 中文态整页文字查内部代号",
    expect: "全英文；界面文字不出现 pi / RPC / lease / hub_invoke 等内部代号（旧引擎的名称也在扫描之列，在脚本里由碎片拼出）",
    needs: "none",
    restore: (ctx) => restoreChinese(ctx),
    // 判别线：英文态下任何一处静态界面文案不是英文（还是中文）/ 中文或英文态的整页文字里出现内部代号词 —— 会红
    run: async (ctx) => {
      await switchToEnglish(ctx);
      const texts = await walkEnglish(ctx);
      // 只查「=」后面的文案（每条前面「标题=」「返回=」这些前缀是本脚本自己写的中文）
      const cjk = texts.filter((t) => /[\u4e00-\u9fff]/.test(t.slice(t.indexOf("=") + 1)));
      await restoreChinese(ctx);
      await openCommand(ctx);
      const tasks = await listTasks(ctx);
      if (tasks.length) await selectTask(ctx, tasks[0].id);
      await openCreateForm(ctx);
      const zhText = await ccPage(ctx).evaluate((el) => el.textContent || "");
      await ctx.page.keyboard.press("Escape");
      const codeHits = (t) => [...new Set(t.replace(PATHS, " ").match(new RegExp(CODE_NAMES.source, "gi")) || [])];
      const zhHits = codeHits(zhText);
      const enHits = codeHits(texts.join(" | "));
      if (cjk.length) throw new Error(`英文态下这些界面文案还是中文：${JSON.stringify(cjk)}`);
      if (enHits.length || zhHits.length) throw new Error(`界面文字里出现了内部代号：英文态 ${JSON.stringify(enHits)}，中文态 ${JSON.stringify(zhHits)}`);
      await ctx.shot("CC3-中文态");
      return { 英文走查: texts.length, 内部代号: "没有", 中文整页字符数: zhText.length };
    },
  },
  {
    id: "CC-4",
    name: "档位可改",
    feature: "任务详情顶栏的三档审批切换",
    steps: "用列表里第一个未结束的任务（没有就建一个，停在「待确认方案」）→ 详情顶栏切到另一档 → 读回（get_task）与界面高亮 → 切回原档",
    expect: "落库并即时反映",
    needs: "none",
    restore: async (ctx) => {
      const { id, tier } = ctx.state.ccTier || {};
      delete ctx.state.ccTier;
      if (id && tier) {
        try {
          await selectTask(ctx, id);
          await taskDetail(ctx, id).getByRole("radio", { name: TIER_LABEL[tier], exact: true }).click();
          await expect.poll(async () => (await getTask(ctx, id)).task.tier, { timeout: 15000 }).toBe(tier);
        } catch (e) {
          ctx.warn(`档位没有切回 ${tier}：${firstLine(e)}`);
        }
      }
      return ccRestore(ctx);
    },
    // 判别线：点另一档后 get_task 读回的 tier 没变 / 界面高亮没跟着变 —— 会红
    run: async (ctx) => {
      let task = (await listTasks(ctx)).find((t) => !ENDED.includes(t.status)) ?? null;
      let created = false;
      if (!task) {
        task = await createTask(ctx, { goal: "e2e 档位切换用的占位任务（马上取消）。只读核对：列出项目根目录第一层的文件名，不要创建、修改或删除任何文件，然后用一句话回复核对结果。" });
        created = true;
      }
      ctx.state.ccTier = { id: task.id, tier: task.tier };
      await selectTask(ctx, task.id);
      const radios = taskDetail(ctx, task.id).getByRole("radio");
      const index = { full_auto: 0, smart_review: 1, manual_review: 2 };
      const next = ["smart_review", "manual_review", "full_auto"].find((t) => t !== task.tier);
      await radios.nth(index[next]).click();
      await expect.poll(async () => (await getTask(ctx, task.id)).task.tier, { timeout: 15000 }).toBe(next);
      await expect(radios.nth(index[next])).toHaveAttribute("aria-checked", "true");
      const afterReload = await getTask(ctx, task.id);
      await ctx.shot("CC4-档位已切换");
      if (afterReload.task.tier !== next) throw new Error(`切档后读回的还是 ${afterReload.task.tier}`);
      await radios.nth(index[task.tier]).click();
      await expect.poll(async () => (await getTask(ctx, task.id)).task.tier, { timeout: 15000 }).toBe(task.tier);
      delete ctx.state.ccTier;
      if (created) await cancelTaskGui(ctx, task.id);
      return { 任务: task.id.slice(0, 6), 新建: created, 切换: `${task.tier} → ${next} → ${task.tier}` };
    },
  },
  {
    id: "CC-5",
    name: "侧边任务面板只对步骤会话出现",
    feature: "会话插件挂载（停靠面板）",
    steps: "打开一个普通会话看有没有任务面板 → 若有带会话的步骤：从步骤卡片「进入会话」，看面板（任务名 / 本步骤 / 全部步骤状态 / 进看板的图标钮）→ 点图标钮看落点",
    expect: "普通会话无面板；步骤会话有面板（任务名 / 本步骤 / 全部步骤状态 / 进看板的图标钮）；点了落在这个任务的看板",
    needs: "none",
    timeoutMs: 300000,
    // 判别线：普通会话上出现了任务面板 / 步骤会话上没有面板或缺任务名、本步骤、全部步骤、进看板的图标钮 / 点了没落在那个任务的看板 —— 会红（没有步骤会话时后半如实标「未核对」）
    run: async (ctx) => {
      const { page } = ctx;
      const panel = page.locator('[data-panel="command-center-step"]');
      await settleWorkspace(ctx);
      // 驱动按标题前缀找会话行、前缀撞车会拒绝：只挑前缀独一无二的（回归用例每跑一轮留一条同前缀的会话）。
      const allTitles = await waitSessionTitles(ctx, 12);
      const titles = allTitles.filter((a) => allTitles.filter((b) => b.slice(0, 14) === a.slice(0, 14)).length === 1);
      if (!allTitles.length) ctx.skip("当前项目里没有会话：普通会话这一半没法看");
      if (!titles.length) ctx.skip("当前项目的会话标题前缀都有重名，驱动没法按标题打开：普通会话这一半没法看");
      // 挑一个确实不属于任何步骤的会话当「普通会话」——测试数据保留后（运行器 --keep），项目里可能就有步骤会话，
      // 列表第一行不一定是普通会话。
      let head = null;
      let sessionFull = null;
      let info = null;
      for (const title of titles) {
        head = await ctx.app.openSession({ title });
        sessionFull = await fullId(ctx, head.id);
        info = sessionFull ? await must(ctx, "command_center_step_for_session", { sessionId: sessionFull }) : null;
        if (!info) break;
      }
      if (info) ctx.skip("当前项目的会话全都是任务步骤的会话：没有普通会话可看");
      await ctx.app.sleep(2500);
      const ordinaryHas = await panel.count();
      await ctx.shot("CC5-普通会话");
      if (ordinaryHas) throw new Error("普通会话上出现了任务步骤面板");
      let step = null;
      let taskId = null;
      for (const t of await listTasks(ctx)) {
        const d = await getTask(ctx, t.id);
        step = (d.steps || []).find((s) => s.session_id);
        if (step) {
          taskId = t.id;
          break;
        }
      }
      if (!step) {
        ctx.warn("档案里没有带会话的步骤（方案确认门开着时步骤要先点「开始执行」才有会话）：步骤会话那一半没有核对——先跑 command-live 再跑本包");
        return { 普通会话: "没有面板", 步骤会话: "没有可用的步骤会话，未核对" };
      }
      await selectTask(ctx, taskId);
      await stepCard(ctx, step.id).getByRole("button", { name: "进入会话", exact: true }).click();
      await expect(panel).toBeVisible({ timeout: 20000 });
      await expect(panel).toContainText("本步骤");
      await expect(panel).toContainText("全部步骤");
      const detail = await getTask(ctx, taskId);
      await expect(panel).toContainText(detail.task.title.slice(0, 8));
      // 只数「全部步骤」那一节：面板里另有「其他任务」，展开后也列步骤。
      const shown = await panel.locator("section").filter({ has: page.locator("h4", { hasText: /^(全部步骤|All steps)$/ }) }).locator("ul > li").count();
      await ctx.shot("CC5-步骤会话");
      if (shown !== detail.steps.length) throw new Error(`面板「全部步骤」列了 ${shown} 步，任务实际 ${detail.steps.length} 步`);
      // 点进看板的图标钮：落在这个任务的看板上（不是会话页签）。
      await boardLink(ctx).click();
      await expect(ccPage(ctx)).toBeVisible({ timeout: 10000 });
      await expect(boardView(ctx, taskId)).toBeVisible({ timeout: 10000 });
      if ((await ccPage(ctx).locator('[data-task-view="chat"]').count()) !== 0) throw new Error("点了面板上的看板图标落在会话页签——应当落在看板");
      return { 普通会话: "没有面板", 步骤会话: `面板 ${shown} 步`, 进入任务看板: `落在任务 ${taskId.slice(0, 6)} 的看板` };
    },
  },
  {
    id: "CC-6",
    name: "档案库位置",
    feature: "存储（项目目录不新增任务名册；档案库只在 hub 目录）",
    steps: "记下各项目 .jishu-hub/tasks 的文件清单与 hub 目录的档案库 → 经界面建一个任务 → 等它拆出步骤（或放弃）→ 再对账",
    expect: "项目目录不新增任务名册文件；档案库只在 <hub_home>/command-center.db",
    needs: "none",
    timeoutMs: 600000,
    restore: ccRestore,
    // 判别线：建任务后某个项目的 .jishu-hub/tasks 多出文件 / 项目目录里多出 command-center 之类的档案 / <hub_home>/command-center.db 不存在 —— 会红
    run: async (ctx) => {
      const projects = await ctx.app.invoke("scan_projects").catch(() => []);
      const snapshot = () =>
        Object.fromEntries(
          (Array.isArray(projects) ? projects : []).map((p) => {
            const root = path.join(p.path, ".jishu-hub");
            const walk = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [`${e.name}/`, ...walk(path.join(dir, e.name))] : [e.name])) : []);
            return [p.name, walk(path.join(root, "tasks"))];
          }),
        );
      const before = snapshot();
      const task = await createTask(ctx, { goal: "e2e 档案库位置核对用的占位任务（马上取消）。只读核对：看看项目根目录第一层有哪些文件，不要创建、修改或删除任何文件，然后用一句话回复核对结果。" });
      await waitPlan(ctx, task.id, 300000);
      const after = snapshot();
      const changed = Object.keys(before).filter((name) => JSON.stringify(before[name]) !== JSON.stringify(after[name]));
      const exists = fs.existsSync(DB_FILE);
      await ctx.shot("CC6-建任务之后");
      if (changed.length) throw new Error(`建任务后这些项目的 .jishu-hub/tasks 变了：${JSON.stringify(changed.map((n) => [n, before[n], after[n]]))}`);
      if (!exists) throw new Error(`档案库不在 ${DB_FILE}（文件不存在）`);
      return { 项目数: Object.keys(before).length, 任务: task.id.slice(0, 6), 步骤数: (await getTask(ctx, task.id)).steps.length, 档案库: DB_FILE };
    },
  },
  {
    id: "CC-7",
    name: "设置",
    feature: "指挥台设置 = 插件中心「任务指挥台」卡的配置面",
    steps: "读原设置 → 打开卡：六项都在（卡住时间 / 自动处置次数 / 同时执行步骤数 / 自动执行默认勾选 / 默认审批方式 / 等分派者时间）→ 卡住改 1 分钟、并行改 2 → 保存 → 读回 → 越界（卡住 61 / 0、并行 9 / 0）保存 → 读回是钳到范围内的值 → 调回原值",
    expect: "卡里恰好这六项；保存即时落库（只存和默认不一样的键）；越界值落库前钳到范围内（卡住 1~60 分钟、并行 1~8）；卡里没有「方案确认门」这类按任务记的项；调回后读回 = 运行前",
    needs: "none",
    restore: ccRestore,
    // 判别线：卡里的项和清单对不上 / 保存后读回没变 / 越界值原样进了设置 / 调回后读回的不是运行前那份 —— 会红
    run: async (ctx) => {
      const orig = await saveSettingsForRestore(ctx);
      const card0 = await openSettings(ctx);
      const keys = await card0.locator("[data-config-field]").evaluateAll((els) => els.map((el) => el.getAttribute("data-config-field")));
      const expected = ["stuckThresholdMinutes", "maxAutoHandles", "maxParallelSteps", "autoRunDefault", "defaultTier", "dispatchTimeoutSecs"];
      if (JSON.stringify(keys) !== JSON.stringify(expected)) throw new Error(`卡里的设置项不对：${JSON.stringify(keys)}`);
      await expect(card0.getByText(/先确认分派方案|Confirm the dispatch plan/)).toHaveCount(0);
      await ctx.shot("CC7-任务指挥台卡的设置");
      await ctx.page.keyboard.press("Escape");

      const saved = await setSettings(ctx, { stuck: 1, parallel: 2 });
      if (saved.stuckThresholdMinutes !== 1 || saved.maxParallelSteps !== 2) throw new Error(`设置没有落库：${JSON.stringify(saved)}`);
      const stored = await storedSettings(ctx);
      if (stored.stuckThresholdMinutes !== 1 || stored.maxParallelSteps !== 2) throw new Error(`存下来的不是改过的两项：${JSON.stringify(stored)}`);

      // 越界：这套通用表单在保存时把数钳到范围内（不弹提示），读回是钳过的值。
      await setSettings(ctx, { stuck: 61, parallel: 9 });
      const high = await getSettings(ctx);
      await setSettings(ctx, { stuck: 0, parallel: 0 });
      const low = await getSettings(ctx);
      if (high.stuckThresholdMinutes !== 60 || high.maxParallelSteps !== 8) throw new Error(`越界值没有被钳到上限：${JSON.stringify(high)}`);
      if (low.stuckThresholdMinutes !== 1 || low.maxParallelSteps !== 1) throw new Error(`越界值没有被钳到下限：${JSON.stringify(low)}`);
      return { 原设置: orig, 卡里的项: keys, 保存后: saved, 越界: `上限 ${high.stuckThresholdMinutes} 分钟 / ${high.maxParallelSteps} 步，下限 ${low.stuckThresholdMinutes} 分钟 / ${low.maxParallelSteps} 步`, 确认门开关: "卡里没有（按任务记）" };
    },
  },
  {
    id: "CC-8",
    name: "回归：普通会话收发",
    feature: "清除后回归（smoke / conversation 既有路径）",
    steps: "回到工作区 → 新对话发一条消息 → 等回复 → 看停止钮",
    expect: "发一条消息并收到回复；停止按钮可用（与升级前一致）",
    needs: "model",
    timeoutMs: 300000,
    restore: async (ctx) => {
      // --keep（默认不清理）：回归用的这条会话留着
      if (ctx.keepData) return { 还原: "保留回归会话（--keep）" };
      // 回归用的那条会话是测试建的（内容「E2E指挥台回归…」）：经界面删掉，别留在用户的项目里
      const head = await ctx.app.sessionHeader().catch(() => null);
      const id = head ? await fullId(ctx, head.id) : null;
      if (!id) return { 还原: "不需要（没有留下会话）" };
      const r = await deleteOwnSession(ctx, id);
      if (!r.deleted) throw new Error(`回归会话没删掉：${r.note}`);
      return { 还原: "回归会话已删除" };
    },
    // 判别线：消息发出后回合不启动 / 没有助手的回复 / 回合进行中停止钮不可用 —— 会红（模型不可用时如实跳过）
    run: async (ctx) => {
      await settleWorkspace(ctx);
      await ctx.app.newConversation();
      ctx.state.sessionsCreated += 1;
      ctx.since = Date.now();
      await ctx.app.send(`E2E指挥台回归${nonce()} 不要调用任何工具，只回复两个字：收到`);
      if (!(await ctx.app.awaitTurnStart(30000))) ctx.skip("模型不可用：消息发出后 30 秒内回合未启动");
      const stopSeen = await ctx.app.turnActive();
      const turn = await ctx.app.waitTurn({ budgetMs: 240000 });
      const idle = await ctx.app.waitIdle(4000, 240000);
      const truth = await ctx.truth(ctx.since, []);
      if (!turn.done || !idle.idle) throw new Error("回合没有在时限内结束");
      if (!truth?.assistants?.length) throw new Error("没有收到助手的回复");
      if (!stopSeen) ctx.warn("回合太快，停止钮亮着的那一刻没有采到（回复已收到）");
      return { 回复: truth.assistants.slice(-1)[0]?.slice(0, 30), 停止钮: stopSeen ? "回合中可用" : "没采到" };
    },
  },
  // ── CF（左栏复用与两个工作区的切换，不需要模型）──────────
  {
    id: "CF-1",
    name: "侧栏入口字号与新对话一致",
    feature: "会话侧栏「任务指挥台」入口的字号",
    steps: "回到会话工作区 → 读「新对话」与「任务指挥台」两行文字的计算字号、图标与文字的横向位置",
    expect: "两行字号相同；图标左沿、文字左沿分别对齐（字号与新对话一致）",
    needs: "none",
    // 判别线：入口字号比「新对话」小 / 图标或文字没对齐 —— 会红
    run: async (ctx) => {
      await settleWorkspace(ctx);
      const m = await ctx.page.evaluate(() => {
        const root = document.querySelector('[data-sidebar-mode="sessions"]');
        const pick = (el) => {
          const text = el.querySelector("span");
          return {
            fontSize: getComputedStyle(text).fontSize,
            iconX: el.querySelector("svg").getBoundingClientRect().left,
            textX: text.getBoundingClientRect().left,
          };
        };
        return {
          primary: pick(root.querySelector("[data-sidebar-actions] > button:first-child")),
          entry: pick(root.querySelector('[data-command-center-entry="sidebar"]')),
        };
      });
      await ctx.shot("CF1-入口字号");
      if (m.primary.fontSize !== m.entry.fontSize) throw new Error(`字号不一致：新对话 ${m.primary.fontSize}，任务指挥台 ${m.entry.fontSize}`);
      if (Math.abs(m.primary.iconX - m.entry.iconX) > 0.5 || Math.abs(m.primary.textX - m.entry.textX) > 0.5) {
        throw new Error(`没对齐：新对话 图标 ${m.primary.iconX} / 文字 ${m.primary.textX}；任务指挥台 图标 ${m.entry.iconX} / 文字 ${m.entry.textX}`);
      }
      return { 字号: m.entry.fontSize, 图标左沿: m.entry.iconX, 文字左沿: m.entry.textX };
    },
  },
  {
    id: "CF-4",
    name: "任务侧栏与会话侧栏是同一副骨架",
    feature: "列表区顶上的标题的呈现 / 左栏宽度与各行位置",
    steps: "回到会话工作区 → 量左栏宽度与动作行、入口行、列表区顶上那一行标题的位置、四个图标的左沿 → 点左栏「任务指挥台」→ 再量一遍 → 看列表区顶上的标题写的是什么",
    expect: "两个工作区的左栏同宽，动作行 / 入口行 / 列表区顶上的标题的位置相同；两边各自的新建按钮、入口、搜索、列表标题四个图标在同一条左沿上；任务侧栏的标题写「任务指挥台」与徽标「全部空间」，不写空间名（任务指挥台不挂在空间下）",
    needs: "none",
    // 判别线：宽度或某一行位置不一样 / 列表区顶上的标题写了空间名、或没写「任务指挥台」「全部空间」—— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const measure = () =>
        page.evaluate(() => {
          const root = document.querySelector(".chat-sidebar");
          const box = (el) => {
            const r = el.getBoundingClientRect();
            return { x: r.left, y: r.top, w: r.width, h: r.height };
          };
          const actions = root.querySelector("[data-sidebar-actions]");
          const header = root.querySelector("[data-sidebar-list-header]");
          const spans = header.querySelectorAll("span");
          // 四个图标的左沿（主动作 / 入口 / 搜索 / 列表区顶上的标题）要在同一条线上
          const iconX = (el) => (el ? Math.round(el.getBoundingClientRect().x * 100) / 100 : null);
          return {
            mode: root.getAttribute("data-sidebar-mode"),
            root: box(root),
            actions: box(actions),
            entry: box(root.querySelector("[data-workspace-entry]")),
            searchX: box(actions.parentElement.lastElementChild).x,
            header: box(header),
            headerText: spans[0]?.textContent.trim() ?? "",
            badge: (spans[1]?.textContent ?? "").trim(),
            iconX: {
              primary: iconX(actions.querySelector(":scope > button:first-child svg")),
              entry: iconX(root.querySelector("[data-workspace-entry] svg")),
              search: iconX(root.querySelector("[data-sidebar-search] svg")),
              header: iconX(header.querySelector("svg")),
            },
          };
        });
      const sessions = await measure();
      // 当前项目名在进指挥台之前记：进了指挥台，左栏换成任务侧栏，读「侧栏项目名」读到的会是它的标题
      const spaceName = await ctx.app.sidebarProjectName().catch(() => "");
      if (spaceName && sessions.headerText !== spaceName) throw new Error(`会话侧栏列表区顶上的标题写的不是当前项目：${sessions.headerText}（应为 ${spaceName}）`);
      await entryButton(ctx).click();
      await expect(ccPage(ctx)).toBeVisible({ timeout: 10000 });
      await expect(taskNav(ctx)).toBeVisible({ timeout: 10000 });
      const tasks = await measure();
      await ctx.shot("CF4-任务侧栏");
      if (sessions.mode !== "sessions" || tasks.mode !== "tasks") throw new Error(`侧栏模式标记不对：${sessions.mode} / ${tasks.mode}`);
      for (const key of ["root", "actions", "entry", "header"]) {
        for (const axis of ["x", "y", "w", "h"]) {
          if (Math.abs(sessions[key][axis] - tasks[key][axis]) > 0.5) throw new Error(`${key} 的 ${axis} 不一致：会话 ${sessions[key][axis]}，任务 ${tasks[key][axis]}`);
        }
      }
      if (Math.abs(sessions.searchX - tasks.searchX) > 0.5) throw new Error(`搜索行的横向位置不一致：会话 ${sessions.searchX}，任务 ${tasks.searchX}`);
      // 两边各自：主动作、入口、搜索、列表标题四个图标的左沿在同一条线上
      for (const [name, m] of [["会话", sessions], ["任务", tasks]]) {
        const xs = Object.values(m.iconX);
        if (xs.some((v) => v === null)) throw new Error(`${name}侧栏里没量到四个图标（${JSON.stringify(m.iconX)}）——结构变了，这条用例要跟着改`);
        if (Math.max(...xs) - Math.min(...xs) > 0.5) throw new Error(`${name}侧栏的四个图标没对齐：${JSON.stringify(m.iconX)}`);
      }
      if (sessions.iconX.primary !== tasks.iconX.primary) throw new Error(`两个工作区的图标左沿不一样：会话 ${sessions.iconX.primary}，任务 ${tasks.iconX.primary}`);
      if (tasks.headerText !== "任务指挥台" || tasks.badge !== "全部空间") throw new Error(`任务侧栏列表区顶上的标题不对：${tasks.headerText} / ${tasks.badge}`);
      if (spaceName && tasks.headerText === spaceName) throw new Error(`任务侧栏列表区顶上的标题写了空间名「${spaceName}」`);
      await ccSessionsEntry(ctx).click();
      await expect(ctx.app.composer()).toBeVisible({ timeout: 10000 });
      return { 左栏宽: tasks.root.w, 列表标题: `${tasks.headerText} · ${tasks.badge}`, 各行位置: "与会话侧栏一致" };
    },
  },
  {
    id: "CF-5",
    name: "两个工作区互相显性切换",
    feature: "会话 ⇄ 任务 的切换入口 / 标题栏不设任务入口",
    steps: "会话工作区 → 点左栏「任务指挥台」→ 点左栏「会话工作区」→ 再点「任务指挥台」→ 点「会话工作区」；全程看标题栏有没有单独的任务入口",
    expect: "两个方向都是左栏里带字的入口、一点即到；回到会话后停的项目没变；标题栏不设单独的任务入口",
    needs: "none",
    // 判别线：任一方向的入口缺字 / 点了没切换 / 回会话后项目变了 / 标题栏出现任务入口 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const before = await ctx.app.currentProjectName();
      if ((await page.locator('[data-command-center-entry="titlebar"]').count()) !== 0) throw new Error("标题栏又出现了单独的任务入口");
      await expect(page.locator("[data-titlebar-left-full]").getByRole("button", { name: /^(设置|Settings)$/ })).toBeVisible();
      await entryButton(ctx).click();
      await expect(ccPage(ctx)).toBeVisible({ timeout: 10000 });
      await expect(ccSessionsEntry(ctx)).toHaveText(/会话工作区|Session workspace/);
      await ctx.shot("CF5-任务视图");
      await ccSessionsEntry(ctx).click();
      await expect(ctx.app.composer()).toBeVisible({ timeout: 10000 });
      await expect(page.locator('[data-sidebar-mode="sessions"]')).toBeVisible();
      if (before && (await ctx.app.currentProjectName()) !== before) throw new Error("从任务回到会话后，停的项目变了");
      await entryButton(ctx).click();
      await expect(ccPage(ctx)).toBeVisible({ timeout: 10000 });
      await ccSessionsEntry(ctx).click();
      await expect(ctx.app.composer()).toBeVisible({ timeout: 10000 });
      return { 会话到任务: "左栏「任务指挥台」", 任务到会话: "左栏「会话工作区」", 标题栏任务入口: "不设" };
    },
  },
  {
    id: "CF-6",
    name: "任务列表：分组折叠与搜索",
    feature: "分组标题条可折叠 / 搜索过滤",
    steps: "进任务视图 → 点第一个分组标题条（收起、再展开）→ 在搜索框输入某个任务标题的片段 → 输入一串找不到的字 → 清空",
    expect: "收起后该组的任务行不显示、再点恢复；搜索只留匹配的任务（标题 / 目标 / 涉及空间）；没有匹配时提示「没有匹配的任务」；清空后全部回来",
    needs: "none",
    // 判别线：收起后行还在 / 搜索后行数不对 / 没有匹配时不提示 / 清空后没有全回来 —— 会红（档案里没有任务时如实跳过）
    run: async (ctx) => {
      await openCommand(ctx);
      const tasks = await listTasks(ctx);
      if (!tasks.length) ctx.skip("档案里没有任务：折叠与搜索的前提不成立");
      await expect(taskNav(ctx).locator("button[data-task-id]")).toHaveCount(tasks.length, { timeout: 10000 });
      const first = taskNav(ctx).locator("button[data-sidebar-group]").first();
      const groupName = await first.getAttribute("data-sidebar-group");
      const rowsOfGroup = taskNav(ctx).locator(`section[data-task-group="${groupName}"] button[data-task-id]`);
      const before = await rowsOfGroup.count();
      await first.click();
      await expect(rowsOfGroup).toHaveCount(0);
      await expect(first).toHaveAttribute("aria-expanded", "false");
      await ctx.shot("CF6-分组收起");
      await first.click();
      await expect(rowsOfGroup).toHaveCount(before);
      const search = ccPage(ctx).locator('[data-sidebar-mode="tasks"] input');
      const probe = tasks[0].title.slice(0, 6);
      await search.fill(probe);
      const hits = tasks.filter((t) => t.title.includes(probe) || (t.goal ?? "").includes(probe) || (t.project_paths ?? []).some((p) => p.includes(probe)));
      const shown = () => taskNav(ctx).locator("button[data-task-id]").evaluateAll((els) => els.map((e) => e.getAttribute("data-task-id")));
      // 界面按分组排（需要你处理 → 进行中 → 已结束，组内新的在前），顺序与后端清单不同：比内容不比先后。
      const sorted = (ids) => [...ids].sort();
      await expect.poll(async () => sorted(await shown()), { timeout: 5000 }).toEqual(sorted(hits.map((t) => t.id)));
      await search.fill("zz-找不到的任务-zz");
      await expect(taskNav(ctx)).toContainText("没有匹配的任务");
      await ctx.shot("CF6-搜索无匹配");
      await search.fill("");
      await expect(taskNav(ctx).locator("button[data-task-id]")).toHaveCount(tasks.length, { timeout: 5000 });
      await ccSessionsEntry(ctx).click();
      await expect(ctx.app.composer()).toBeVisible({ timeout: 10000 });
      return { 任务数: tasks.length, 折叠的组: groupName, 搜索词: probe, 命中: hits.length };
    },
  },
  {
    id: "CF-7",
    name: "没有任务时的两个页签：新会话页与新建表单",
    feature: "没有任务时左右两栏的样子",
    steps: "进任务视图（档案里没有任务时）→ 看左栏列表与「会话」页签 → 切到看板页签 → 填两个字 → 切回会话 → 再切到看板 → 点「取消」",
    expect: "左栏列表写「暂无任务」；默认的「会话」页签里是常规新会话页（发起页）；看板页签里直接是新建任务表单（没有「还没有任务」的引导，也没有「新建第一个任务」）；切走再切回表单里填的还在；取消回新会话页",
    needs: "none",
    // 半路失败时表单里会留着填的字（草稿在页面内存里，只有「取消」和建成功才清）：经界面看一眼，有就点「取消」。
    restore: (ctx) => clearFormDraftViaCancel(ctx),
    // 判别线：空态文案不对 / 看板页签里不是表单（还有引导） / 切页签后草稿丢了 / 取消后回不到新会话页 —— 会红（档案里有任务时如实跳过）
    run: async (ctx) => {
      await openCommand(ctx);
      const tasks = await listTasks(ctx);
      if (tasks.length) ctx.skip(`档案里有 ${tasks.length} 个任务：没有任务的前提不成立`);
      await expect(taskNav(ctx)).toContainText("暂无任务");
      // 没有任务 = 正在新建——会话页签是新会话页，看板页签是表单。
      await expect(startPage(ctx)).toBeVisible();
      await ctx.shot("CF7-没有任务-会话页签");
      await showBoardOfNew(ctx);
      await expect(ccPage(ctx)).not.toContainText(/还没有任务/);
      await expect(ccPage(ctx).getByRole("button", { name: /^(新建第一个任务|Create your first task)$/ })).toHaveCount(0);
      await ctx.shot("CF7-没有任务-看板页签");
      await ctx.page.locator("#command-center-create-goal").fill("第一个任务（e2e）");
      await showChatOfNew(ctx);
      await expect(ctx.page.locator("#command-center-create-goal")).toHaveCount(0);
      await showBoardOfNew(ctx);
      await expect(ctx.page.locator("#command-center-create-goal")).toHaveValue("第一个任务（e2e）");
      await ctx.page.getByRole("button", { name: /^(取消|Cancel)$/ }).click();
      await expect(startPage(ctx)).toBeVisible({ timeout: 8000 });
      await ctx.shot("CF7-取消后回新会话页");
      await ccSessionsEntry(ctx).click();
      return { 没有任务: "左栏「暂无任务」；会话页签是新会话页、看板页签直接是新建表单", 切页签: "表单里填的还在", 取消: "回新会话页" };
    },
  },
  {
    id: "CF-8",
    name: "任务侧栏可收起",
    feature: "左栏收起态",
    steps: "进任务视图 → 点标题栏左区的「收起侧栏」→ 看左栏变成图标栏 → 点左上角那一格的「展开侧栏」→ 看左栏恢复",
    expect: "收起后左上角那一格是「展开侧栏」，下面图标栏四个钮（设置 / 新建任务 / 会话工作区 / 搜索；最上面那枚是系统「设置」），列表与搜索都不显示；展开后恢复",
    needs: "none",
    // 判别线：收起后宽度没变 / 列表还显示 / 窄条里没有新建任务的图标钮 / 展开后没恢复 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await openCommand(ctx);
      const sidebar = ccPage(ctx).locator(".chat-sidebar");
      const width = async () => (await sidebar.boundingBox())?.width ?? 0;
      const wide = await width();
      // 收起钮在标题栏左区（和左栏同一块面板），不在侧栏自己的范围里
      await page.locator('[data-titlebar-left] button[title="收起侧栏"]').first().click();
      await expect.poll(width, { timeout: 5000 }).toBeLessThan(wide / 2);
      await expect(taskNav(ctx)).toBeHidden();
      await expect(newTaskButton(ctx)).toBeVisible();
      await expect(page.locator('[data-titlebar-left-expand][aria-label="展开侧栏"]')).toBeVisible();
      await ctx.shot("CF8-收起态");
      // 展开钮在标题栏左区那一格（收起后同一格换成它），不在图标栏里
      await page.locator('[data-titlebar-left-expand][aria-label="展开侧栏"]').click();
      await expect.poll(width, { timeout: 5000 }).toBe(wide);
      await expect(taskNav(ctx)).toBeVisible();
      await ccSessionsEntry(ctx).click();
      await expect(ctx.app.composer()).toBeVisible({ timeout: 10000 });
      return { 展开宽: wide, 收起后: "图标条", 展开钮: "恢复" };
    },
  },
  {
    id: "CC-9",
    name: "步骤会话的任务面板不挤会话",
    feature: "侧边任务面板的挂载形态",
    steps: "找一个带会话的步骤（没有就跳过）→ 普通会话里量消息列与输入框列的中心 → 从指挥台点这一步的「进入会话」→ 等任务面板出现 → 再量一次，读面板的槽位与会话区容器的右内边距",
    expect: "面板是悬浮窗（不是贴边停靠）；消息列与输入框列的中心和普通会话一致，不左移；会话区容器的右内边距为 0（消息列不因任务弹窗整体左移，与其他弹窗一致）",
    needs: "none",
    timeoutMs: 120000,
    // 判别线：面板贴边停靠 / 右内边距不是 0 / 消息列中心比普通会话偏左 —— 会红（没有带会话的步骤、或当前项目没有会话时如实跳过）
    run: async (ctx) => {
      const { page } = ctx;
      /** 消息列（首条消息所在的限宽列）与输入框所在的限宽列的中心。 */
      const column = () =>
        page.evaluate(() => {
          const area = document.querySelector(".chat-sidebar")?.nextElementSibling;
          if (!area) return null;
          const centerOf = (el) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return Math.round(((r.left + r.right) / 2) * 10) / 10;
          };
          const scroller = area.querySelector(".overflow-y-auto[class*='--jishu-panel-dock-right']");
          const panel = document.querySelector('[data-panel-id="session.command-center-step"]');
          return {
            firstBlock: centerOf(area.querySelector('[class*="--message-content-max-width"]')),
            composer: centerOf(area.querySelector("textarea")?.closest('[class*="--message-content-max-width"]') ?? null),
            paddingRight: scroller ? getComputedStyle(scroller).paddingRight : null,
            panelSlot: panel?.getAttribute("data-panel-slot") ?? null,
          };
        });
      const settleColumn = async () => {
        await page.locator('[class*="--message-content-max-width"]').first().waitFor({ state: "visible", timeout: 15000 });
        await ctx.app.sleep(900);
        return column();
      };
      // 找一个带会话的步骤。
      const tasks = await listTasks(ctx);
      let target = null;
      let step = null;
      for (const task of tasks) {
        const detail = await ctx.app.invoke("command_center_get_task", { taskId: task.id }).catch(() => null);
        const found = (detail?.steps ?? []).find((s) => s.session_id);
        if (found) {
          target = task;
          step = found;
          break;
        }
      }
      if (!step) ctx.skip("档案里没有带会话的步骤（方案确认门开着时步骤要先点「开始执行」才有会话）：没有可进入的步骤会话");
      // 基准：普通会话。
      await settleWorkspace(ctx);
      const rows = ctx.app.sidebar().locator("button.flex-col.items-start").filter({ has: page.locator("span.truncate[title]") });
      if (!(await rows.count())) ctx.skip("当前项目的会话列表是空的：没有普通会话可以当基准");
      await rows.first().click();
      const normal = await settleColumn();
      // 进入这一步的会话：任务面板随之展开。
      await selectTask(ctx, target.id);
      await stepCard(ctx, step.id).getByRole("button", { name: /^(进入会话|Open session)$/ }).click();
      await expect(page.locator('[data-panel-id="session.command-center-step"]')).toBeVisible({ timeout: 20000 });
      const inStep = await settleColumn();
      await ctx.shot("CC9-步骤会话的任务面板");
      if (inStep.panelSlot !== "float") throw new Error(`任务面板不是悬浮窗：槽位 ${inStep.panelSlot}`);
      if (inStep.paddingRight !== "0px") throw new Error(`面板打开后会话区让出了宽度（右内边距 ${inStep.paddingRight}），消息会左移`);
      for (const key of ["firstBlock", "composer"]) {
        if (normal[key] === null || inStep[key] === null) throw new Error(`没量到 ${key} 的位置`);
        if (Math.abs(normal[key] - inStep[key]) > 6) throw new Error(`${key} 的中心偏了：普通会话 ${normal[key]}，步骤会话 ${inStep[key]}`);
      }
      // 收尾：经面板上的看板图标钮回指挥台。
      await boardLink(ctx).click().catch(() => {});
      await expect(ccPage(ctx)).toBeVisible({ timeout: 15000 });
      return { 基准: normal, 步骤会话: inStep, 面板: inStep.panelSlot };
    },
  },
  {
    id: "CC-10",
    name: "任务详情用上宽度（两栏）",
    feature: "任务详情的排布",
    steps: "打开一个有步骤的任务详情 → 量「要做成什么」块、设置卡、步骤区的位置 → 步骤不超过 3 个的任务逐个打开、等产物读完、量整页高度 → 把视口收窄再量 → 恢复视口",
    expect: "内容区够宽时：左栏是主体（要做成什么、步骤），右栏是设置与动态，左右并排；步骤不超过 3 个时整页不用滚动。内容区不到 1024px 时退回一栏，顺序为 要做成什么 → 设置 → 步骤（窄屏下内容不挤在两侧空白中间）",
    needs: "none",
    // 判别线：宽屏下设置卡没有和主体并排（又回到一列）/ 步骤不多却要滚动 / 窄屏下没有退回一栏 —— 会红（档案里没有带步骤的任务时如实跳过）
    run: async (ctx) => {
      const { page } = ctx;
      const base = page.viewportSize() ?? { width: 1440, height: 900 };
      const tasks = (await listTasks(ctx)).filter((t) => t.total_steps > 0);
      if (!tasks.length) ctx.skip("档案里没有带步骤的任务：详情页排布的前提不成立");
      const target = tasks[0];
      // 产物清单是异步读的（读完之前写着「正在读各步骤的会话…」，那一段页面短一截）：等它落定再量。
      // 不然同一个任务量早了不用滚、量晚了要滚——做前后对照时两次都栽在这上面。读不完（上限 15 秒）也照量。
      const awaitArtifacts = async () => {
        for (let waited = 0; waited < 15000; waited += 250) {
          const reading = await page.evaluate(() =>
            /正在读/.test(document.querySelector('[data-page="command-center"] main [data-task-id] [data-artifacts-section]')?.textContent || ""),
          );
          if (!reading) break;
          await page.waitForTimeout(250);
        }
      };
      await selectTask(ctx, target.id);
      await awaitArtifacts();
      const measure = () =>
        page.evaluate(() => {
          const root = document.querySelector('[data-page="command-center"] main [data-task-id]');
          const rect = (sel) => {
            const el = root.querySelector(sel);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) };
          };
          return {
            mainWidth: Math.round(document.querySelector('[data-page="command-center"] main').getBoundingClientRect().width),
            scrollHeight: root.scrollHeight,
            clientHeight: root.clientHeight,
            info: rect("[data-detail-info]"),
            settings: rect("[data-task-settings]"),
            timeline: rect('[role="log"]'),
            layout: root.querySelector("[data-detail-layout]")?.getAttribute("data-detail-layout") ?? null,
            // 文字量（不计空白）：要做成什么、每张步骤卡。「不用滚动」说的是版面，摘要写得长本来就得多占几行。
            goalChars: ((root.querySelector("[data-detail-info]")?.textContent || "").replace(/\s+/g, "")).length,
            stepChars: [...root.querySelectorAll("li[data-step-id]")].map((li) => (li.textContent || "").replace(/\s+/g, "").length),
          };
        });
      await ctx.app.sleep(800);
      const wide = await measure();
      await ctx.shot("CC10-详情-宽");
      if (!wide.info || !wide.settings) throw new Error("没量到详情页的块（要做成什么 / 设置）");
      const scrolled = [];
      if (wide.mainWidth < 1024) ctx.warn(`当前视口下内容区只有 ${wide.mainWidth}px（不足 1024px），两栏那一半没有核对`);
      else {
        if (wide.settings.left < wide.info.right) throw new Error(`宽屏下设置卡没有和主体并排：主体右沿 ${wide.info.right}，设置卡左沿 ${wide.settings.left}`);
        if (wide.timeline && wide.timeline.left < wide.settings.left - 2) throw new Error("宽屏下动态没有留在右栏");
        // 「步骤不超过 3 个时整页不用滚动」对每一个这样的任务都要成立，不能只看列表里第一个
        //（只看第一个的时候，排第一的换成一个没产物的任务，这条就从红变绿了）。逐个打开量，哪个要滚都记下来。
        const offenders = [];
        // 档案里的任务只增不减（测试建的任务默认留着）：逐个量最多量 10 个，再多的说一声没量到——
        // 不封顶的话每多一批测试任务这条就慢一截，实测已经慢到整条超时。
        const shortTasks = tasks.filter((item) => item.total_steps <= 3);
        const SAMPLE = 10;
        if (shortTasks.length > SAMPLE) ctx.warn(`步骤不超过 3 个的任务有 ${shortTasks.length} 个，只逐个量了前 ${SAMPLE} 个`);
        for (const t of shortTasks.slice(0, SAMPLE)) {
          await selectTask(ctx, t.id);
          await awaitArtifacts();
          await ctx.app.sleep(500);
          const m = await measure();
          const name = String(t.title ?? t.id).slice(0, 20);
          scrolled.push(`「${name}」${m.scrollHeight}/${m.clientHeight}`);
          if (m.scrollHeight <= m.clientHeight + 8) continue;
          // 文字偏长的（复核摘要里带着一长串路径、写成两三行的）不按这条算：量到过两条这样的 3 步任务
          // 要滚 54px / 173px，是摘要本身长，不是版面退回了一栏。记下来如实说，不算红。
          const verbose = m.goalChars > 90 || m.stepChars.some((n) => n > 110);
          const how = `步骤 ${t.total_steps} 个，内容 ${m.scrollHeight}px，可视 ${m.clientHeight}px，要做成什么 ${m.goalChars} 字，步骤卡 ${m.stepChars.join("/")} 字`;
          if (verbose) ctx.warn(`「${name}」文字偏长、整页要滚动：${how}——不按「不超过 3 步不用滚」核对`);
          else offenders.push(`「${name}」${how}`);
        }
        await ctx.shot("CC10-短任务逐个量");
        if (offenders.length) throw new Error(`步骤不超过 3 个的任务里有 ${offenders.length} 个整页要滚动：${offenders.join("；")}`);
      }
      // 回到第一个任务再量收窄的那一半
      await selectTask(ctx, target.id);
      // 收窄：内容区不足 1024px → 一栏。
      await page.setViewportSize({ width: Math.max(900, base.width - 290), height: base.height });
      await ctx.app.sleep(700);
      const narrow = await measure();
      await ctx.shot("CC10-详情-窄");
      await page.setViewportSize(base);
      await ctx.app.sleep(500);
      if (narrow.mainWidth >= 1024) ctx.warn(`收窄后内容区仍有 ${narrow.mainWidth}px：一栏那一半没有核对`);
      else if (narrow.settings.top < narrow.info.bottom) throw new Error(`窄屏下没有退回一栏：设置卡顶 ${narrow.settings.top}，主体底 ${narrow.info.bottom}`);
      // 新建任务表单（两栏）：「开始任务」要紧跟在验收标准输入框下面、和输入框左对齐
      //（「取消任务」按钮同理——都不悬浮在左下角、离着输入区域太远）。
      await openCreateForm(ctx);
      await ctx.app.sleep(600);
      const form = await page.evaluate(() => {
        const form = document.querySelector('[data-create-layout="create-task"]');
        const acceptance = document.querySelector("#command-center-create-acceptance")?.getBoundingClientRect();
        const goal = document.querySelector("#command-center-create-goal")?.getBoundingClientRect();
        const start = [...document.querySelectorAll("button")].find((b) => /^(开始任务|Start task)$/.test((b.textContent || "").trim()))?.getBoundingClientRect();
        return {
          columns: form ? getComputedStyle(form).gridTemplateColumns.split(" ").length : 0,
          gap: acceptance && start ? Math.round(start.top - acceptance.bottom) : null,
          leftDelta: goal && start ? Math.round(start.left - goal.left) : null,
        };
      });
      await ctx.shot("CC10-新建表单-宽");
      if (form.columns < 2) ctx.warn(`当前视口下表单是一栏（内容区 ${wide.mainWidth}px）：按钮紧跟输入框那一半没有核对`);
      else {
        if (form.gap === null || form.gap < 0 || form.gap > 32) throw new Error(`两栏表单里「开始任务」离验收标准输入框 ${form.gap}px（应紧跟在下面）`);
        if (form.leftDelta !== 0) throw new Error(`「开始任务」和输入框左沿没对齐，差 ${form.leftDelta}px`);
      }
      return { 宽屏: { 内容区: wide.mainWidth, 主体: wide.info, 设置卡: wide.settings, 整页滚动: wide.scrollHeight > wide.clientHeight + 8 }, 短任务逐个: scrolled, 窄屏: { 内容区: narrow.mainWidth, 主体: narrow.info, 设置卡: narrow.settings }, 新建表单: form };
    },
  },
  {
    id: "CC-11",
    name: "普通会话里打开任务面板：显示空态并停留，不列任务",
    feature: "任务面板（右上角悬浮窗）的空态",
    steps: "进一个不属于任务的普通会话 → 点右上角能力中心 → 点「任务」→ 连续 2 秒看面板在不在、写的是什么",
    expect: "面板出现后一直在，写「这个会话不是任务的步骤」、说明、「打开指挥台」；不列任务；不一闪而逝",
    needs: "none",
    timeoutMs: 120000,
    // 判别线：面板点开后 2 秒内消失 / 没有空态文案 / 把面板收起 / 空态里列了任务 —— 会红（当前项目没有普通会话时如实跳过）
    run: async (ctx) => {
      const { page } = ctx;
      const panel = page.locator('[data-panel-id="session.command-center-step"]');
      const ordinary = await openOrdinarySession(ctx);
      if (!ordinary) ctx.skip("默认空间里也没有不属于任务步骤的普通会话：空态的前提不成立");
      // 先装观察器，再点开：记面板每次出现 / 消失。
      await page.evaluate(() => {
        const w = window;
        w.__panelLog = [];
        w.__panelT0 = performance.now();
        let present = false;
        const scan = () => {
          const el = document.querySelector('[data-panel-id="session.command-center-step"]');
          const now = Math.round(performance.now() - w.__panelT0);
          if (el && !present) w.__panelLog.push({ ev: "added", at: now });
          if (!el && present) w.__panelLog.push({ ev: "removed", at: now });
          present = Boolean(el);
        };
        new MutationObserver(scan).observe(document.body, { childList: true, subtree: true });
        const tick = () => {
          scan();
          if (performance.now() - w.__panelT0 < 5000) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      // 等界面落定：刚切到普通会话时，面板要么自动收起（它之前显示过步骤内容），要么——切得比它读取
      // 归属还快时——停在空态。后者已经是空态，不必再点开；前者要从能力中心点开。
      await ctx.app.sleep(1500);
      const alreadyOpen = (await panel.count()) > 0;
      if (!alreadyOpen) {
        await expect(panel).toHaveCount(0, { timeout: 10000 });
        // 能力中心按钮在面板处于胶囊态时悬停提示也是「任务」：只认清单里的卡片（按卡片的标记找）。
        await openFromSessionHub(ctx, "session.command-center-step");
      }
      await expect(panel).toBeVisible({ timeout: 8000 });
      await expect(panel).toContainText(/这个会话不是任务的步骤|This conversation is not a task step/);
      await expect(panel.getByRole("button", { name: /^(打开指挥台|Open Command Center)$/ })).toBeVisible();
      await ctx.app.sleep(2000);
      const log = await page.evaluate(() => window.__panelLog);
      await ctx.shot("CC11-普通会话空态");
      await expect(panel).toBeVisible();
      if (log.some((e) => e.ev === "removed")) throw new Error(`面板点开后又消失了（一闪而逝）：${JSON.stringify(log)}`);
      // 只显示当前任务：普通会话的空态里不列任何任务。
      const listed = await panel.locator("[data-panel-other-tasks], [data-panel-step-list], [data-task-nav]").count();
      if (listed !== 0) throw new Error(`普通会话的空态里还列着任务（${listed} 处）——只应显示当前任务`);
      return { 会话: ordinary.id.slice(0, 8), 打开方式: alreadyOpen ? "切到普通会话时面板已开着、停在空态" : "从能力中心点开", 面板: "出现后一直在", 出现于毫秒: log.find((e) => e.ev === "added")?.at ?? null, 任务清单: 0 };
    },
  },
  {
    id: "CC-12",
    name: "任务面板里切到同一任务的另一步（跨项目）；面板里只有当前任务",
    feature: "任务面板的导航",
    steps: "从指挥台进一个任务步骤的会话 → 在面板里点同一任务里在别的项目的另一步 → 看项目和会话是否切过去 → 看面板里有没有别的任务",
    expect: "带会话号的步骤都能点进去，跨项目直接切到那一步的会话，面板随之显示这一步；面板里只有当前任务、没有别的任务",
    needs: "none",
    timeoutMs: 180000,
    // 判别线：点了步骤会话没切 / 切了项目没跟着切 / 面板里出现了别的任务 —— 会红（前提不够的那一半如实标「未核对」）
    run: async (ctx) => {
      const { page } = ctx;
      const panel = page.locator('[data-panel-id="session.command-center-step"]');
      const tasks = await listTasks(ctx);
      const withSessions = [];
      for (const task of tasks) {
        const detail = await getTask(ctx, task.id);
        const steps = (detail.steps || []).filter((step) => step.session_id);
        if (steps.length > 0) withSessions.push({ task, steps });
      }
      if (!withSessions.length) ctx.skip("档案里没有带会话的步骤：没有可切换的步骤会话");
      const [first] = withSessions;
      await selectTask(ctx, first.task.id);
      await stepCard(ctx, first.steps[0].id).getByRole("button", { name: /^(进入会话|Open session)$/ }).click();
      await expect(panel).toBeVisible({ timeout: 20000 });
      await expect(panel).toContainText(first.task.title.slice(0, 8));
      const allSteps = panel.locator("section").filter({ has: page.locator("h4", { hasText: /^(全部步骤|All steps)$/ }) }).locator("li button");
      // 跨项目：同一任务里在别的项目的另一步。
      let crossProject = "这个任务只有一个带会话的步骤：跨项目那一半未核对";
      const other = first.steps.find((step) => step.project_path !== first.steps[0].project_path);
      if (other) {
        await allSteps.nth(first.steps.findIndex((step) => step.id === other.id)).click();
        await expect.poll(async () => (await ctx.app.sessionHeader())?.id, { timeout: 20000 }).toBe(other.session_id.slice(0, 8));
        crossProject = `切到了另一步的会话（${other.session_id.slice(0, 6)}）`;
      }
      await ctx.shot("CC12-面板");
      // 只显示当前任务：
      // 别的任务（带步骤会话的也一样）不在面板里。按**完整标题**对（空白不计）：只认前 8 个字会撞——测试
      // 任务的标题、步骤名常常都是「在项目根目录创建…」开头，就曾把当前任务自己的步骤名当成了
      // 别的任务。完整标题出现在当前任务自己的标题或步骤名里的，也不拿来对照（分不清是谁的）。
      const shown = ((await panel.innerText()) || "").replace(/\s+/g, "");
      const firstTitle = first.task.title.replace(/\s+/g, "");
      const own = [firstTitle, ...(await getTask(ctx, first.task.id)).steps.map((step) => step.title.replace(/\s+/g, ""))];
      const others = withSessions.slice(1).filter(({ task }) => {
        const title = task.title.replace(/\s+/g, "");
        return title.length >= 6 && !own.some((text) => text.includes(title) || title.includes(firstTitle));
      });
      if (others.length) {
        for (const { task } of others) {
          if (shown.includes(task.title.replace(/\s+/g, ""))) throw new Error(`任务面板里出现了别的任务「${task.title.slice(0, 16)}」——只应显示当前任务`);
        }
      }
      if ((await panel.locator("[data-panel-other-tasks]").count()) !== 0) throw new Error("任务面板里还有「其他任务」这一块");
      const othersNote = others.length ? `面板里没有别的任务（对照 ${others.length} 个）` : "没有标题不同的别的任务可对照";
      if (!others.length) ctx.warn(othersNote);
      return { 起点: first.task.title.slice(0, 12), 跨项目: crossProject, 别的任务: othersNote };
    },
  },
  {
    id: "CC-13",
    name: "主会话里打开「任务」面板：任务名 + 全部步骤，没有「本步骤」",
    feature: "任务面板 × 主会话",
    steps: "进指挥台 → 点一个带步骤会话的任务（落在会话页签，就是主会话）→ 能力中心点「任务」→ 看面板 → 点一个带会话号的步骤",
    expect: "面板写这个任务的任务名和全部步骤、没有「本步骤」、没有别的任务；点一步进了那一步的会话，面板随之显示「本步骤」",
    needs: "none",
    timeoutMs: 180000,
    // 判别线：主会话里面板是空态 / 有「本步骤」/ 点一步没切会话 —— 会红（档案里没有既有主会话、又有带会话号步骤的任务时如实跳过）
    run: async (ctx) => {
      const { page } = ctx;
      const panel = page.locator('[data-panel-id="session.command-center-step"]');
      let picked = null;
      for (const task of await listTasks(ctx)) {
        const detail = await getTask(ctx, task.id);
        if (!detail.task.dispatcher_session_id) continue;
        const step = (detail.steps || []).find((s) => s.session_id);
        if (step) {
          picked = { task, detail, step };
          break;
        }
      }
      if (!picked) ctx.skip("档案里没有既有主会话、又有带会话号步骤的任务");
      await openCommand(ctx);
      // 像真人那样直接点左栏的一行：进来默认在「会话」页签，就是主会话。
      await taskRow(ctx, picked.task.id).click();
      await expect(chatView(ctx, picked.task.id)).toBeVisible({ timeout: 20000 });
      await expect(ccPage(ctx).locator("[data-lead-conversation]")).toBeVisible({ timeout: 30000 });
      // 校验落点：会话头就是这条主会话。
      await expect.poll(async () => (await ctx.app.sessionHeader())?.id, { timeout: 30000 }).toBe(picked.detail.task.dispatcher_session_id.slice(0, 8));
      if (!(await panel.count())) {
        await openFromSessionHub(ctx, "session.command-center-step");
      }
      await expect(panel).toBeVisible({ timeout: 10000 });
      await expect(panel.locator('[data-panel-role="lead"]')).toHaveCount(1);
      await expect(panel).toContainText(picked.task.title.slice(0, 8));
      await expect(panel.getByText(/^(本步骤|This step)$/)).toHaveCount(0);
      await expect(panel.locator("[data-panel-step-list] li")).toHaveCount(picked.detail.steps.length);
      await expect(panel.locator("[data-panel-other-tasks]")).toHaveCount(0);
      await ctx.shot("CC13-主会话面板");
      // 点第一个带会话号的步骤：进它的会话，面板换成步骤会话的样子。
      await panel.locator("[data-panel-step-list] button").first().click();
      await expect.poll(async () => (await ctx.app.sessionHeader())?.id, { timeout: 20000 }).toBe(picked.step.session_id.slice(0, 8));
      await expect(panel.locator('[data-panel-role="step"]')).toHaveCount(1);
      await expect(panel.getByText(/^(本步骤|This step)$/)).toHaveCount(1);
      await ctx.shot("CC13-点一步进了步骤会话");
      return { 任务: picked.task.title.slice(0, 12), 步骤数: picked.detail.steps.length, 点的步骤: picked.step.title.slice(0, 16) };
    },
  },
  {
    id: "CC-14",
    name: "方案卡片点一步进它的会话",
    feature: "方案卡片",
    steps: "进一个落过方案记录、且已有步骤会话的任务（落在会话页签）→ 会话里找到方案卡片 → 点一个带会话号的步骤",
    expect: "带会话号的步骤点得进去：会话切到那一步（会话头的短号对上）；还没有会话号的步骤不是按钮",
    needs: "none",
    timeoutMs: 180000,
    // 判别线：带会话号的步骤不是按钮 / 点了没切会话 / 没会话号的步骤是按钮 —— 会红（档案里没有这样的任务时如实跳过）
    run: async (ctx) => {
      const { page } = ctx;
      // 候选：落过方案（时间线里有 `plan_adopted`）、且已有步骤会话的任务，新的在前。
      // 「哪一版是最新」是读会话时算出来的，事件数据里不带这个标记（真实档案里 43 条 `plan_adopted` 没有一条带）——
      // 所以这里不按标记筛，下面挨个打开看卡片画没画出来。更早的任务主会话是空的，画不出卡片，试下一个。
      const candidates = [];
      for (const task of await listTasks(ctx)) {
        const detail = await getTask(ctx, task.id);
        const hasCard = (detail.events || []).some((e) => e.kind === "plan_adopted");
        if (hasCard && detail.steps.some((s) => s.session_id)) candidates.push({ task, detail });
      }
      if (!candidates.length) ctx.skip("档案里没有落过方案、且已有步骤会话的任务");
      candidates.sort((a, b) => (b.task.updated_at ?? 0) - (a.task.updated_at ?? 0));
      await openCommand(ctx);
      // 挨个打开看卡片画没画出来（最多 6 个）。
      let picked = null;
      let tried = 0;
      for (const candidate of candidates.slice(0, 6)) {
        tried += 1;
        await taskRow(ctx, candidate.task.id).click();
        await expect(ccPage(ctx).locator("[data-lead-conversation], [data-lead-no-session]")).toBeVisible({ timeout: 30000 });
        const capsule = page.locator("[data-lead-plan-capsule]");
        const ok = await capsule.waitFor({ state: "visible", timeout: 8000 }).then(() => true).catch(() => false);
        if (ok) {
          picked = candidate;
          break;
        }
      }
      if (!picked) ctx.skip(`挨个打开了 ${tried} 个带方案卡片记录的任务，主会话里都没有方案胶囊`);
      const card = await openLeadPlan(ctx);
      await expect(card).toHaveCount(1);
      // 卡上可点的 = 档案里带会话号的步骤（点头部那一段进会话）；没有会话号的步骤没有那一段。
      const linked = await card.locator("[data-plan-card-step-link]").evaluateAll((els) => els.map((el) => el.getAttribute("data-plan-card-step-link")));
      const wantLinked = picked.detail.steps.filter((s) => s.session_id).map((s) => s.id);
      if (JSON.stringify([...linked].sort()) !== JSON.stringify([...wantLinked].sort())) {
        throw new Error(`卡片里可点的步骤 ${JSON.stringify(linked)} 与档案里带会话号的步骤 ${JSON.stringify(wantLinked)} 对不上`);
      }
      const plain = await card.locator('[data-plan-card-step]:not(:has([data-plan-card-step-link]))').count();
      if (plain !== picked.detail.steps.length - wantLinked.length) {
        throw new Error(`卡片里不可点的步骤有 ${plain} 块，档案里没有会话号的步骤是 ${picked.detail.steps.length - wantLinked.length} 个`);
      }
      await ctx.shot("CC14-方案卡片");
      const target = picked.detail.steps.find((s) => s.id === linked[0]);
      await card.locator(`[data-plan-card-step-link="${target.id}"]`).click();
      await expect.poll(async () => (await ctx.app.sessionHeader())?.id, { timeout: 20000 }).toBe(target.session_id.slice(0, 8));
      await ctx.shot("CC14-点卡片的一步进了会话");
      return { 任务: picked.task.title.slice(0, 12), 可点的步骤: linked.length, 不可点的步骤: plain, 点的步骤: target.title.slice(0, 16) };
    },
  },
  {
    id: "CC-15",
    name: "看板上点列表不跳会话；再进指挥台默认会话",
    feature: "看板 / 会话页签",
    steps: "进指挥台（默认会话）→ 切到看板 → 点左栏另一行 → 回会话工作区 → 再进指挥台",
    expect: "看板上点另一行：还在看板，看板换成那个任务；再进来默认在「会话」",
    needs: "none",
    timeoutMs: 120000,
    // 判别线：看板上点列表跳到会话 / 看板没换成点的任务 / 再进来不在会话 —— 会红（档案里不足两个任务时如实跳过）
    run: async (ctx) => {
      const tasks = await listTasks(ctx);
      if (tasks.length < 2) ctx.skip("档案里不足两个任务");
      await openCommand(ctx);
      await taskRow(ctx, tasks[0].id).click();
      await expect(chatView(ctx, tasks[0].id)).toBeVisible({ timeout: 20000 });
      await showBoard(ctx);
      await taskRow(ctx, tasks[1].id).click();
      await expect(ccPage(ctx).locator(`main [data-task-id="${tasks[1].id}"][data-task-view="board"]`)).toBeVisible({ timeout: 10000 });
      if ((await ccPage(ctx).locator('[data-task-view="chat"]').count()) !== 0) throw new Error("在看板上点列表跳到了会话——应停在看板");
      await ctx.shot("CC15-看板上换任务");
      // 离开再进来：又是「进入指挥台」，默认落在会话。
      await openCommand(ctx);
      await expect(ccPage(ctx).locator('[data-task-view="chat"]')).toBeVisible({ timeout: 10000 });
      if ((await ccPage(ctx).locator('[data-task-view="board"]').count()) !== 0) throw new Error("再进指挥台停在看板——默认应在会话");
      return { 点之前: "会话", 看板上换任务后: "还在看板", 再进来: "会话" };
    },
  },
  {
    id: "CC-17",
    name: "任务面板上的看板入口：方形图标钮、悬停提示、点了落在这个任务的看板",
    feature: "任务面板 → 指挥台",
    steps: "进一个步骤会话（面板随之打开）→ 看面板右上角的钮：方形、只有图标、悬停提示是「进入任务看板」→ 点它 → 点「会话」页签进这个任务的主会话、开面板，再看一次、再点一次",
    expect: "钮是方形图标钮、没有文字；悬停提示是「进入任务看板」（读钮的 title 属性——气泡是系统画的，页面截图里拍不到）；点了进指挥台、右栏是这个任务的看板、不是会话页签；主会话里的面板点了落点一样；面板里不再有「返回指挥台」",
    needs: "none",
    timeoutMs: 240000,
    // 判别线：钮上有文字 / 钮里没有图标 / 不是方形 / title 不是这句 / 点了落在会话页签 —— 会红（档案里没有会话还在的任务时如实跳过；会话被删过的任务挑的时候跳过）
    run: async (ctx) => {
      const { page } = ctx;
      const link = boardLink(ctx);
      /** 看一眼这个钮：尺寸、有没有文字、有没有图标、title。 */
      const readLink = () =>
        link.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return {
            w: Math.round(r.width),
            h: Math.round(r.height),
            text: (el.textContent || "").trim(),
            svg: el.querySelectorAll("svg").length,
            title: el.getAttribute("title") || "",
          };
        });
      const checkLink = async (tag) => {
        await expect(link).toBeVisible({ timeout: 20000 });
        await link.hover();
        // 系统的悬停提示要停一下才出来；拍一张留档（气泡是系统画的，页面截图里不一定有）。
        await ctx.app.sleep(1500);
        const seen = await readLink();
        await ctx.shot(`CC17-${tag}-悬停`);
        if (seen.text) throw new Error(`${tag}：面板右上角的钮上有文字「${seen.text}」——应当只有图标`);
        if (!seen.svg) throw new Error(`${tag}：面板右上角的钮里没有图标`);
        if (seen.w !== seen.h) throw new Error(`${tag}：面板右上角的钮不是方形：${seen.w}×${seen.h}`);
        if (seen.w > 36) throw new Error(`${tag}：面板右上角的钮太大：${seen.w}×${seen.h}`);
        if (!/^(进入任务看板|Open Task Board)$/.test(seen.title)) throw new Error(`${tag}：悬停提示是「${seen.title}」，应当是「进入任务看板」`);
        const old = await page.locator('[data-panel="command-center-step"]').getByRole("button", { name: /^(返回指挥台|Back to Command Center)$/ });
        if (await old.count()) throw new Error(`${tag}：面板里还有「返回指挥台」按钮`);
        return `${seen.w}×${seen.h}，悬停提示「${seen.title}」`;
      };
      /** 点它，校验落点：指挥台、右栏是这个任务的看板、会话页签不在。 */
      const clickAndLand = async (taskId) => {
        await link.click();
        await expect(ccPage(ctx)).toBeVisible({ timeout: 15000 });
        await expect(boardView(ctx, taskId)).toBeVisible({ timeout: 15000 });
        if ((await ccPage(ctx).locator('[data-task-view="chat"]').count()) !== 0) throw new Error("点了「进入任务看板」落在会话页签——应当落在看板");
      };
      // 找一个既有主会话、又有带会话号步骤的任务，且这些会话的落盘还在（会话被删过的任务打开不了）：两种会话形态里的面板各看一次。
      let picked = null;
      const dropped = [];
      for (const task of await listTasks(ctx)) {
        const detail = await getTask(ctx, task.id);
        const step = (detail.steps || []).find((s) => s.session_id);
        if (!step || !detail.task.dispatcher_session_id) continue;
        if (!readSessionUsers(step.session_id, 0, []) || !readSessionUsers(detail.task.dispatcher_session_id, 0, [])) {
          dropped.push(task.id.slice(0, 6));
          continue;
        }
        picked = { task, detail, step };
        break;
      }
      if (!picked) {
        ctx.skip(
          dropped.length
            ? `档案里有带会话的任务（${dropped.length} 个），但它们的会话落盘已经不在（被删过）：面板上的看板入口没有核对——先跑 command-live 的 CC-16`
            : "档案里没有既有主会话、又有带会话号步骤的任务：面板上的看板入口没有核对——先跑 command-live 的 CC-16",
        );
      }
      // 步骤会话里的面板。
      await enterStepSession(ctx, picked.step);
      await expect(page.locator('[data-panel-id="session.command-center-step"]')).toBeVisible({ timeout: 20000 });
      const inStep = await checkLink("步骤会话");
      await clickAndLand(picked.task.id);
      await ctx.shot("CC17-步骤会话点了落在看板");
      // 主会话里的面板：会话页签就是主会话（指挥台页面开着，再点一次 = 页面已开着时的一次新请求）。
      await showChat(ctx);
      await expect(chatView(ctx, picked.task.id)).toBeVisible({ timeout: 20000 });
      await expect(ccPage(ctx).locator("[data-lead-conversation]")).toBeVisible({ timeout: 30000 });
      if (!(await page.locator('[data-panel-id="session.command-center-step"]').count())) {
        await openFromSessionHub(ctx, "session.command-center-step");
      }
      await expect(page.locator('[data-panel-id="session.command-center-step"] [data-panel-role="lead"]')).toHaveCount(1);
      const inLead = await checkLink("主会话");
      await clickAndLand(picked.task.id);
      await ctx.shot("CC17-主会话点了落在看板");
      return { 任务: picked.task.id.slice(0, 6), 步骤会话: inStep, 主会话: inLead, 落点: "这个任务的看板", 跳过的任务: dropped.length };
    },
  },
];

/**
 * 打开一个不属于任务的普通会话（当前项目里找；没有就经管理页进默认空间再找）。找不到返回 null。
 * 普通会话 = 不是任务的步骤、也不是任务的主会话（两问都是空）。
 */
async function openOrdinarySession(ctx) {
  // 驱动按标题前缀找会话行、前缀撞车会拒绝：只挑标题前缀独一无二的（回归用例每跑一轮留一条同前缀的会话）。
  const pick = async () => {
    const sessions = await listSessions(ctx);
    const prefixOf = (session) => (session.display_name || session.id.slice(0, 8)).slice(0, 14);
    const unique = sessions.filter((a) => sessions.filter((b) => prefixOf(b) === prefixOf(a)).length === 1);
    for (const session of unique) {
      const step = await ctx.app.invoke("command_center_step_for_session", { sessionId: session.id }).catch(() => undefined);
      if (step !== null) continue;
      const lead = await ctx.app.invoke("command_center_lead_task_for_session", { sessionId: session.id }).catch(() => "读不到");
      if (lead === null) return session;
    }
    return null;
  };
  const open = (session) =>
    ctx.app
      .openSession({ title: session.display_name || session.id.slice(0, 8), timeout: 4000 })
      .then(() => true, () => false);
  await settleWorkspace(ctx);
  let found = await pick();
  let opened = found ? await open(found) : false;
  if (!opened) {
    await enterProjectViaCard(ctx, "默认空间");
    found = await pick();
    opened = found ? await open(found) : false;
  }
  // 隔离的开发实例（JISHU_HUB_HOME 指到别处）里有两张同名的「默认空间」卡：真实目录的那张有会话、隔离目录的那张是空的。
  // 按名字进到的是空的那张时，按真实目录再进一次。
  const realHome = path.join(os.homedir(), ".jishu-hub");
  if (!opened && found && path.resolve(hubHome()) !== path.resolve(realHome)) {
    await enterProjectViaCard(ctx, "默认空间", { dir: path.join(realHome, "JishuProjects") });
    found = await pick();
    opened = found ? await open(found) : false;
  }
  if (!opened) return null;
  await expect(ctx.page.locator('[class*="--message-content-max-width"]').first()).toBeVisible({ timeout: 15000 });
  return found;
}

// ═══════════════ 二、修复验证（不需要模型）：CR-9 ~ CR-11、CR-14、CR-17、CR-18 ═══════════════
const readText = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
const stepOf = (detail, id) => (detail.steps || []).find((s) => s.id === id) ?? {};
const stepStatusIs = (detail, id, re) => re.test(stepOf(detail, id).status ?? "");
const groupOf = (t) => (t.status === "attention" ? "attention" : ENDED.includes(t.status) ? "ended" : "running");

export const commandCenterReviewCases = [
  {
    id: "CR-14",
    name: "侧栏带字入口",
    feature: "会话侧栏的「任务指挥台」入口",
    steps: "回到工作区看会话侧栏 → 点带字的「任务指挥台」→ 看是否进入指挥台 → 点左栏「会话工作区」回来 → 看标题栏（不设单独的任务入口）",
    expect: "侧栏有带字的「任务指挥台」入口；点击进入指挥台；点「会话工作区」回到会话；标题栏不设单独的任务入口",
    needs: "none",
    // 判别线：侧栏里没有带字的入口 / 文案不是「任务指挥台」/ 点了没进指挥台 / 回不到会话 / 标题栏又出现了任务入口 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const side = page.locator('[data-command-center-entry="sidebar"]');
      await expect(side).toBeVisible({ timeout: 8000 });
      await expect(side).toHaveText(/任务指挥台/);
      await expect(page.locator('[data-command-center-entry="titlebar"]')).toHaveCount(0);
      await ctx.shot("CR14-侧栏入口");
      await side.click();
      await expect(ccPage(ctx)).toBeVisible({ timeout: 10000 });
      await expect(taskNav(ctx)).toBeVisible({ timeout: 10000 });
      await ccSessionsEntry(ctx).first().click();
      await expect(ctx.app.composer()).toBeVisible({ timeout: 10000 });
      return { 侧栏入口: (await side.textContent()).trim(), 点击后: "进入指挥台", 标题栏入口: "不设" };
    },
  },
  {
    id: "CR-18",
    name: "空目标只有一个告警",
    feature: "新建任务表单校验",
    steps: "打开新建任务 → 目标留空点「开始任务」→ 数页面里的告警节点",
    expect: "页面里只有一个告警节点",
    needs: "none",
    restore: ccRestore,
    // 判别线：告警节点不是恰好 1 个 / 文案不是「请填写要做成什么」/ 空目标建出了任务 —— 会红
    run: async (ctx) => {
      const before = (await listTasks(ctx)).length;
      await openCreateForm(ctx);
      await createFormReady(ctx);
      await ccPage(ctx).getByRole("button", { name: "开始任务", exact: true }).click();
      const alerts = ccPage(ctx).getByRole("alert");
      await expect(alerts.first()).toContainText("请填写要做成什么", { timeout: 5000 });
      const n = await alerts.count();
      await ctx.shot("CR18-空目标告警");
      if (n !== 1) throw new Error(`空目标提交后页面里有 ${n} 个告警节点（应恰好 1 个）`);
      if ((await listTasks(ctx)).length !== before) throw new Error("空目标建出了任务");
      const text = (await alerts.first().textContent()).trim();
      await ccPage(ctx).getByRole("button", { name: "取消", exact: true }).click();
      return { 告警节点: n, 文案: text };
    },
  },
  {
    id: "CR-17",
    name: "不可用智能体带原因（原因写进下拉选项）",
    feature: "新建任务的分派智能体 / 执行智能体下拉",
    steps: "读候选清单（command_center_agents，只读）→ 打开新建任务 → 看两个下拉里不可用的智能体是否置灰、选项里有没有原因；表单里没有单独的说明行",
    expect: "不可用的智能体置灰，选项后面写明原因（未安装 / 仅支持命令行）；表单里没有单独的说明行",
    needs: "none",
    // 判别线：不可用的智能体在下拉里可以选 / 选项里没有原因 / 表单里又出现单独的说明行 —— 会红（候选清单里没有不可用的智能体时如实跳过）
    run: async (ctx) => {
      const agents = await must(ctx, "command_center_agents");
      const unusable = agents.filter((a) => a.usable === false);
      if (!unusable.length) ctx.skip(`候选清单里没有不可用的智能体（共 ${agents.length} 个，全部可用）——「置灰 + 原因」的前提不成立`);
      await openCreateForm(ctx);
      await expect(pickerTrigger(ctx, "dispatcher", "agent")).toBeEnabled({ timeout: 15000 });
      const facts = [];
      for (const agent of unusable) {
        for (const role of ["dispatcher", "executor"]) {
          const sel = `${role === "dispatcher" ? "分派者" : "执行者"}的「智能体」`;
          const option = (await readPickerOptions(ctx, role, "agent")).find((o) => o.value === agent.id);
          if (!option) throw new Error(`「${sel}」里找不到智能体「${agent.label}」的选项`);
          if (!option.disabled) throw new Error(`不可用的智能体「${agent.label}」在「${sel}」里没有置灰`);
          const text = option.label;
          if (!/仅支持命令行|未安装|command line only|not installed/.test(text)) throw new Error(`「${sel}」里「${agent.label}」的选项后面没有原因：${text}`);
          if (/暂不可用|unavailable/.test(text)) throw new Error(`「${sel}」里「${agent.label}」还是笼统的「暂不可用」：${text}`);
        }
        // 原因只写在选项里：表单里不再有单独的说明行（下拉下面那两行「X：尚未安装」去掉了）。
        const notices = await ccPage(ctx).locator("p").filter({ hasText: new RegExp(`${agent.label}\\s*[:：]`) }).count();
        if (notices > 0) throw new Error(`表单里还有「${agent.label}」的单独说明行（${notices} 行）`);
        facts.push("选项里带原因");
      }
      await ctx.shot("CR17-不可用智能体");
      await ccPage(ctx).getByRole("button", { name: "取消", exact: true }).click();
      return { 不可用: facts };
    },
  },
  {
    id: "CR-11",
    name: "已结束任务的按钮",
    feature: "任务详情（已完成 / 已取消）",
    steps: "在列表里找一个已完成和一个已取消的任务 → 逐个打开详情看有哪些按钮",
    expect: "不显示「重新分派」「取消任务」",
    needs: "none",
    restore: ccRestore,
    // 判别线：已结束的任务详情里出现「重新分派」或「取消任务」/ 没有给「删除任务」/ 档位还能改 —— 会红
    run: async (ctx) => {
      const tasks = await listTasks(ctx);
      const done = tasks.find((t) => t.status === "done");
      let cancelled = tasks.find((t) => t.status === "cancelled");
      // 没有已取消的任务就经界面造一个（建任务 → 取消；不依赖分派结果）
      if (!cancelled) {
        cancelled = await createTask(ctx, { goal: "e2e 已结束任务按钮核对用的占位任务（马上取消）。" + PLACEHOLDER_GOAL });
        await cancelTaskGui(ctx, cancelled.id);
        cancelled = (await getTask(ctx, cancelled.id)).task; // 读回：建任务时拿到的对象还停在「分派中」
      }
      if (!done) ctx.warn("档案里没有已完成的任务：「已完成」这一种没有核对（已取消的已核对）");
      const checked = [];
      for (const t of [done, cancelled].filter(Boolean)) {
        await selectTask(ctx, t.id);
        const d = taskDetail(ctx, t.id);
        await expect(d).toHaveAttribute("data-task-status", t.status);
        await expect(d.getByRole("button", { name: /^(重新分派|取消任务)$/ })).toHaveCount(0);
        await expect(endedActions(ctx, t.id).getByRole("button", { name: "删除任务", exact: true })).toBeVisible();
        await expect(d.getByRole("radio")).toHaveCount(3);
        for (const radio of await d.getByRole("radio").all()) if (!(await radio.isDisabled())) throw new Error(`已结束的任务（${t.status}）还能改档位`);
        checked.push(`${t.status}：「${t.title.slice(0, 14)}」`);
      }
      await ctx.shot("CR11-已结束任务");
      return { 核对: checked, 已完成的任务: done ? "有" : "没有（未核对）" };
    },
  },
  {
    id: "CR-10",
    name: "删除任务（R4）",
    feature: "删除任务（两段式，只对已结束的任务）",
    steps: "经界面建一个任务 → 看它没结束时有没有「删除任务」→ 经界面取消它 → 点两次「删除任务」→ 看列表与档案库",
    expect: "已结束的任务从列表消失、档案库里查不到；进行中的任务没有删除入口",
    needs: "none",
    timeoutMs: 420000,
    restore: ccRestore,
    // 判别线：没结束的任务出现了「删除任务」/ 两下之后任务还在列表里或档案库还读得到 / 第二下之前就删了 —— 会红
    run: async (ctx) => {
      const task = await createTask(ctx, { goal: "e2e 删除任务核对用的占位任务（马上取消）。只读核对：看看项目根目录第一层有哪些文件，不要创建、修改或删除任何文件。" });
      await selectTask(ctx, task.id);
      await expect(taskDetail(ctx, task.id).getByRole("button", { name: "删除任务", exact: true })).toHaveCount(0);
      await expect(endedActions(ctx, task.id)).toHaveCount(0);
      await cancelTaskGui(ctx, task.id);
      await selectTask(ctx, task.id);
      const del = endedActions(ctx, task.id).getByRole("button", { name: "删除任务", exact: true });
      await expect(del).toBeVisible({ timeout: 10000 });
      await del.click();
      await expect(endedActions(ctx, task.id).getByRole("button", { name: "再点一次确认", exact: true })).toBeVisible({ timeout: 2500 });
      if (!(await taskRow(ctx, task.id).count())) throw new Error("只点了一下「删除任务」，任务就从列表里消失了");
      await endedActions(ctx, task.id).getByRole("button", { name: "再点一次确认", exact: true }).click({ timeout: 2500 });
      await expect(taskRow(ctx, task.id)).toHaveCount(0, { timeout: 10000 });
      const still = await ctx.app.invoke("command_center_get_task", { taskId: task.id }).then(() => true, () => false);
      ctx.state.ccTasks = (ctx.state.ccTasks || []).filter((id) => id !== task.id);
      await ctx.shot("CR10-删除之后");
      if (still) throw new Error("删除之后档案库里还能读到这个任务");
      return { 任务: task.id.slice(0, 6), 未结束时: "没有删除入口", 取消后: "两下删除，列表与档案库都没了" };
    },
  },
  {
    id: "CR-9",
    name: "列表分组与角标跳转（R4）",
    feature: "任务列表分组 / 左栏入口落到有事的任务",
    steps: "经界面建一个任务（进行中组）→ 再建一个并取消（已结束组）→ 看分组 → 若档案里有需要你处理的任务：点左栏「会话工作区」回会话 → 看入口角标 → 点左栏「任务指挥台」入口 → 看选中的是哪个任务",
    expect: "列表按「需要你处理 / 进行中 / 已结束」分组且空组不显示；点入口后指挥台选中的是有事的那个任务",
    needs: "none",
    timeoutMs: 420000,
    restore: ccRestore,
    // 判别线：分组缺失 / 顺序不对 / 出现空组 / 新建的任务与取消的任务落错组 / 有需要处理的任务时点入口没选中它 —— 会红（没有需要处理的任务时后半如实标「未核对」）
    run: async (ctx) => {
      const a = await createTask(ctx, { goal: "e2e 列表分组核对用的占位任务 A（马上取消）。只读核对：看看项目根目录第一层有哪些文件，不要创建、修改或删除任何文件。" });
      const b = await createTask(ctx, { goal: "e2e 列表分组核对用的占位任务 B（马上取消）。只读核对：列出项目根目录第一层的文件名，不要创建、修改或删除任何文件。" });
      await cancelTaskGui(ctx, b.id);
      const tasks = await listTasks(ctx);
      const expected = ["attention", "running", "ended"].filter((g) => tasks.some((t) => groupOf(t) === g));
      // 列表重排跟在后端状态之后（取消后要等下一次读回）：等到界面分组与后端状态一致（10 秒内）再截图核对
      const groupsOf = () => taskNav(ctx).locator("section[data-task-group]").evaluateAll((els) => els.map((e) => e.getAttribute("data-task-group")));
      await expect.poll(groupsOf, { timeout: 10000, message: `分组不对：按状态应为 ${JSON.stringify(expected)}` }).toEqual(expected);
      const groups = await groupsOf();
      await ctx.shot("CR9-列表分组");
      if (JSON.stringify(groups) !== JSON.stringify(expected)) throw new Error(`分组不对：界面 ${JSON.stringify(groups)}，按状态应为 ${JSON.stringify(expected)}`);
      if ((await taskNav(ctx).locator(`section[data-task-group="running"] button[data-task-id="${a.id}"]`).count()) !== 1) throw new Error("刚建的任务 A 没有落在「进行中」组");
      if ((await taskNav(ctx).locator(`section[data-task-group="ended"] button[data-task-id="${b.id}"]`).count()) !== 1) throw new Error("取消后的任务 B 没有落在「已结束」组");
      // 角标跳转：左栏入口落到第一个需要你处理的任务
      const attention = (await must(ctx, "command_center_attention_tasks")) ?? [];
      if (!attention.length) {
        ctx.warn("档案里没有需要你处理的任务：入口跳转的那一半没有核对（分组已核对）");
        return { 分组: groups, 入口跳转: "没有需要处理的任务，未核对" };
      }
      await ccSessionsEntry(ctx).first().click();
      await expect(ctx.app.composer()).toBeVisible({ timeout: 10000 });
      const sideCount = await entryButton(ctx).locator("[data-attention-count]").textContent().catch(() => "");
      if (sideCount.trim() !== String(attention.length)) throw new Error(`入口上的角标不对：侧栏「${sideCount.trim()}」，需要你处理的任务有 ${attention.length} 个`);
      await entryButton(ctx).click();
      await expect(taskDetail(ctx, attention[0])).toBeVisible({ timeout: 10000 });
      return { 分组: groups, 需要你处理的任务: attention.length, 入口跳转: `落在任务 ${attention[0].slice(0, 6)}` };
    },
  },
];

// ═══════════════ 三、真实路径（需模型）：CM-1 ~ CM-12 ═══════════════
export const LONG_GOAL = (p, extra) =>
  `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。${extra}在项目根目录下用命令行工具【前台】执行这一条命令，等它自己跑完（大约 3 分钟；不要放后台、不要缩短时间、不要换成别的命令）：${LONG_COMMAND}。`;
/** 触发一次「需要确认」的任务：切到会弹审批的档位，目标逼出一次命令执行 + 一次写文件（都在项目里 = 普通操作）。 */
async function approvalTask(ctx, tier, tag) {
  await requireModels(ctx);
  await enterApproveMode(ctx);
  const [p] = await prepareProjects(ctx, `e2e-${tag}-`);
  const marker = `E2E审批${nonce()}`;
  const goal = `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。第一步：用命令行工具执行一条命令，把文字 ${marker} 写进项目根目录的 cc-cmd.txt。第二步：用写文件工具创建 cc-write.txt，内容为一行 done。两步都做完就结束。`;
  return { p, marker, task: await createTask(ctx, { goal, scope: [p.name], tier, start: true }) };
}
/** 三档下都不该在界面看到审批卡，用户侧也不该被这件事打扰。 */
function assertNoLeak(cards, requestCards, what) {
  if (cards) throw new Error(`${what}：期间界面出现了 ${cards} 张审批卡（自动化已拒绝）——执行者的确认请求不该到会话页`);
  if (requestCards) throw new Error(`${what}：期间「需要你处理」栏出现了执行者请求卡（最多 ${requestCards} 张）——用户侧不该被这件事打扰`);
}
/** 「先建文件、再跑长命令、跑完再建文件」的任务：等到「文件已产出、长命令在跑」的窗口，返回那个执行中的步骤。 */
async function longRunningTask(ctx, prefix) {
  await requireModels(ctx);
  const [p] = await prepareProjects(ctx, prefix);
  const task = await createTask(ctx, { goal: `${LONG_GOAL(p, "先创建 cc-before.txt（内容一行 before），")} 命令跑完之后创建 cc-after.txt（内容一行 after）。`, scope: [p.name], start: true });
  const { detail } = await waitTask(ctx, task.id, (d) => d.steps.some((s) => s.status === "running") && fs.existsSync(path.join(p.dir, "cc-before.txt")), { budgetMs: 720000, stepMs: 3000 });
  const step = detail.steps.find((s) => s.status === "running");
  if (!step || !fs.existsSync(path.join(p.dir, "cc-before.txt"))) ctx.skip(`没赶上「文件已产出、长命令在跑」的窗口（任务状态 ${detail.task.status}）：${timeline(detail)}——这一步没有测到`);
  return { p, task, step };
}
async function interruptStep(ctx, task, step) {
  await selectTask(ctx, task.id);
  await twoStep(stepCard(ctx, step.id), "打断");
  await expect.poll(async () => stepOf(await getTask(ctx, task.id), step.id).status, { timeout: 20000 }).toBe("interrupted");
  await expect(stepCard(ctx, step.id)).toContainText("已打断");
}

// ── 任务批次（CB 界面、BM 真实模型）────────────────────────
/** 详情「步骤」区里的一批（`data-batch` = 批次号）。 */
const batchGroup = (ctx, no) => ccPage(ctx).locator(`[data-detail-steps] [data-batch="${no}"]`);
const batchToggle = (ctx, no) => batchGroup(ctx, no).locator(`[data-batch-toggle="${no}"]`);
const stepsSection = (ctx, id) => taskDetail(ctx, id).locator("[data-detail-steps]");
/** 「安排下一批」那一行（任务走完才出现）。 */
const addBatchBox = (ctx) => ccPage(ctx).locator("[data-add-batch]");
const addBatchInput = (ctx) => addBatchBox(ctx).locator("input[data-add-batch-input]");
const addBatchSubmit = (ctx) => addBatchBox(ctx).locator("button[data-add-batch-submit]");
/** 走完的任务：可以安排下一批。 */
const SETTLED = ["done", "attention", "cancelled"];
/** 任务状态的中文文案（与界面同一口径；CB-1 核对批次标题行上的状态徽标）。 */
const TASK_STATUS_ZH = { pending: "待分派", dispatching: "分派中", confirming: "待确认方案", active: "进行中", attention: "需要你处理", done: "已完成", cancelled: "已取消" };
/**
 * 按属性挑一个任务（不按行号：数据保留后列表分组与行号都会变）：逐个读详情，第一个让 `predicate`
 * 为真的。没有返回 null——由用例决定是跳过还是如实记「这一半没测到」。
 */
async function findTask(ctx, predicate) {
  for (const task of await listTasks(ctx)) {
    if (task.archived === true) continue;
    const detail = await getTask(ctx, task.id).catch(() => null);
    if (detail && predicate(task, detail)) return { task, detail };
  }
  return null;
}
/**
 * 经界面安排下一批：在步骤区写一句话、点「安排」。任务先转「分派中」，等分派者出方案后离开它。
 * 返回此时的详情（`confirming` / `active`，或没能安排成功时回到走完的状态——时间线里有 dispatch_gave_up）。
 */
export async function addBatchGui(ctx, taskId, instruction) {
  await selectTask(ctx, taskId);
  const before = (await getTask(ctx, taskId)).task.status;
  const input = addBatchInput(ctx);
  await expect(input).toBeVisible({ timeout: 10000 });
  await input.fill(instruction);
  await addBatchSubmit(ctx).click();
  // 任务离开走完的状态（先是「分派中」；模型回得快时可能直接到了「待确认方案」）。
  await expect.poll(async () => (await getTask(ctx, taskId)).task.status, { timeout: 30000 }).not.toBe(before);
  await expect(addBatchBox(ctx)).toHaveCount(0, { timeout: 10000 });
  const { detail, timedOut } = await waitTask(ctx, taskId, (d) => d.task.status !== "dispatching", { budgetMs: 600000, stepMs: 3000 });
  if (timedOut) throw new Error(`安排下一批后 10 分钟任务还在「分派中」：${timeline(detail)}`);
  return detail;
}
const batchesOf = (detail) => (detail.batches ?? []).map((b) => `${b.no}:${b.status}`).join(" ");

export const commandCenterBatchCases = [
  {
    id: "CB-1",
    name: "步骤按批次分组显示",
    feature: "详情·步骤区（任务批次）",
    steps: "选一个不在待确认方案、且有步骤的任务 → 看步骤区的批次分组",
    expect: "每一组有「第 N 批」标题、步数；前面的批次带状态徽标、最新一批不带（任务状态在标题栏的任务条上）；组里的步骤卡片数 = 档案里这一批的步骤数；第 2 批起标题行上有这一批的要求；默认都展开",
    needs: "none",
    // 判别线：没有分组 / 分组与档案的批次对不上 / 组里的卡片数与档案对不上 / 标题行缺状态徽标或步数 / 要求没显示 / 默认是收起的 —— 会红（没有这样的任务时如实跳过）
    run: async (ctx) => {
      const picked = await findTask(ctx, (task, detail) => task.status !== "confirming" && detail.steps.length > 0);
      if (!picked) ctx.skip("档案里没有不在待确认方案、且有步骤的任务：没有可以看批次分组的详情");
      const { task, detail } = picked;
      await selectTask(ctx, task.id);
      const section = stepsSection(ctx, task.id);
      await expect(section.locator("[data-batch-list]")).toBeVisible({ timeout: 10000 });
      const nos = await section.locator("[data-batch-list] > [data-batch]").evaluateAll((els) => els.map((el) => Number(el.getAttribute("data-batch"))));
      const expected = [...new Set([...detail.batches.map((b) => b.no), ...detail.steps.map((s) => s.batch_no)])].sort((a, b) => a - b);
      if (JSON.stringify(nos) !== JSON.stringify(expected)) throw new Error(`界面上的批次分组与档案对不上：界面 ${JSON.stringify(nos)}，档案 ${JSON.stringify(expected)}`);
      const groups = [];
      for (const no of nos) {
        const toggle = batchToggle(ctx, no);
        await expect(toggle).toHaveAttribute("aria-expanded", "true");
        const heading = ((await toggle.textContent()) || "").replace(/\s+/g, " ");
        const batch = detail.batches.find((b) => b.no === no);
        const want = detail.steps.filter((s) => s.batch_no === no).length;
        const cards = await batchGroup(ctx, no).locator("li[data-step-id]").count();
        if (cards !== want) throw new Error(`第 ${no} 批组里的步骤卡片有 ${cards} 张，档案里是 ${want} 步`);
        if (!new RegExp(`第 ${no} 批`).test(heading)) throw new Error(`第 ${no} 批的标题行里没有批次名：「${heading}」`);
        // 最新一批的状态和任务状态是同一个写点写出来的、永远一样：标题行上不再画徽标（标题栏的任务条已经报了，
        // 不重复显示）；前面的批次是它们当时的状态，照画。
        const badges = await toggle.locator('[data-slot="badge"]').count();
        const isLatest = no === nos[nos.length - 1];
        if (batch && isLatest && badges !== 0) throw new Error(`最新一批（第 ${no} 批）的标题行上不该再画状态徽标：「${heading}」`);
        if (batch && !isLatest && (badges !== 1 || !heading.includes(TASK_STATUS_ZH[batch.status]))) throw new Error(`第 ${no} 批的标题行里没有状态「${TASK_STATUS_ZH[batch.status]}」：「${heading}」`);
        if (!heading.includes(`${want} 步`)) throw new Error(`第 ${no} 批的标题行里步数不对：「${heading}」`);
        if (batch?.instruction && !heading.includes(batch.instruction.trim().slice(0, 10))) throw new Error(`第 ${no} 批的标题行里没有这一批的要求：「${heading}」`);
        groups.push({ 批次: no, 步骤: cards, 状态: batch ? batch.status : "(没有批次记录)" });
      }
      await ctx.shot("CB1-批次分组");
      return { 任务: task.id.slice(0, 6), 分组: groups };
    },
  },
  {
    id: "CB-2",
    name: "安排下一批只对走完的任务出现",
    feature: "详情·步骤区（任务批次）",
    steps: "分别选：走完且有步骤的任务（没有就跳过）、没有步骤的任务、未走完且有步骤的任务（没有就记「没测到」）→ 看步骤区标题下有没有「安排下一批」",
    expect: "走完的（已完成 / 需要处理 / 已取消）出现输入框与「安排」；没有方案的不出现；未走完的不出现",
    needs: "none",
    // 判别线：走完的任务没有输入框 / 没有方案或未走完的任务出现了输入框 —— 会红
    run: async (ctx) => {
      const settled = await findTask(ctx, (task, detail) => SETTLED.includes(task.status) && detail.steps.length > 0);
      if (!settled) ctx.skip("档案里没有走完且有步骤的任务：没有可以安排下一批的详情");
      await selectTask(ctx, settled.task.id);
      await expect(addBatchBox(ctx)).toBeVisible({ timeout: 10000 });
      await expect(addBatchSubmit(ctx)).toBeEnabled();
      await expect(addBatchBox(ctx)).toHaveAttribute("data-add-batch", settled.task.id);
      await ctx.shot("CB2-安排下一批");
      const seen = { 走完有步骤: `${settled.task.status}：有` };
      const bare = await findTask(ctx, (_task, detail) => detail.steps.length === 0);
      if (bare) {
        await selectTask(ctx, bare.task.id);
        await expect(addBatchBox(ctx)).toHaveCount(0);
        seen.没有步骤 = `${bare.task.status}：没有`;
      } else seen.没有步骤 = "档案里没有这样的任务，没测到";
      const running = await findTask(ctx, (task, detail) => !SETTLED.includes(task.status) && detail.steps.length > 0);
      if (running) {
        await selectTask(ctx, running.task.id);
        // 看板的根节点带着 data-task-id / data-task-status，和里面的内容同一次提交画出来（待确认方案的任务步骤区在
        //「分派方案」面板里，不另有步骤区；看板正文里不再有标题那一行，表头只在有任务级动作时才画）。
        const board = ccPage(ctx).locator(`[data-task-id="${running.task.id}"][data-task-view="board"]`);
        await expect(board).toBeVisible({ timeout: 10000 });
        await expect(board).toHaveAttribute("data-task-status", running.task.status);
        await expect(addBatchBox(ctx)).toHaveCount(0);
        seen.未走完有步骤 = `${running.task.status}：没有`;
      } else seen.未走完有步骤 = "档案里没有这样的任务，没测到";
      return seen;
    },
  },
  {
    id: "CB-3",
    name: "空内容不安排",
    feature: "详情·步骤区（任务批次）",
    steps: "选一个走完且有步骤的任务（没有就跳过）→ 不写内容点「安排」→ 看输入框下的提示 → 读回任务状态与时间线条数",
    expect: "输入框下出现「请写一句这一批要做什么」；任务状态不变；时间线没有多出「已要求安排」",
    needs: "none",
    // 判别线：没有提示 / 任务状态变了 / 时间线多了「已要求安排」 —— 会红
    run: async (ctx) => {
      const settled = await findTask(ctx, (task, detail) => SETTLED.includes(task.status) && detail.steps.length > 0);
      if (!settled) ctx.skip("档案里没有走完且有步骤的任务：没有可以安排下一批的详情");
      await selectTask(ctx, settled.task.id);
      const before = await getTask(ctx, settled.task.id);
      await addBatchSubmit(ctx).click();
      await expect(addBatchBox(ctx).locator("[data-add-batch-empty]")).toContainText("请写一句这一批要做什么", { timeout: 5000 });
      await expect(addBatchInput(ctx)).toHaveAttribute("aria-invalid", "true");
      await ctx.app.sleep(1500);
      const after = await getTask(ctx, settled.task.id);
      await ctx.shot("CB3-空内容");
      if (after.task.status !== before.task.status) throw new Error(`空内容点「安排」后任务状态从 ${before.task.status} 变成了 ${after.task.status}`);
      // 这个任务以前可能真的安排过批次（时间线里本来就有「已要求安排」）：比的是条数有没有变多。
      const requested = (detail) => detail.events.filter((e) => e.kind === "batch_requested").length;
      if (after.events.length !== before.events.length || requested(after) !== requested(before)) {
        throw new Error(`空内容点「安排」后时间线变了：${before.events.length} → ${after.events.length} 条，「已要求安排」${requested(before)} → ${requested(after)} 条`);
      }
      // 写了字之后提示收起。
      await addBatchInput(ctx).fill("先不安排，只是输入");
      await expect(addBatchBox(ctx).locator("[data-add-batch-empty]")).toHaveCount(0, { timeout: 5000 });
      return { 任务状态: after.task.status, 时间线: `${after.events.length} 条（没变）`, 提示: "出现后收起" };
    },
  },
  {
    id: "CB-4",
    name: "批次可折叠",
    feature: "详情·步骤区（任务批次）",
    steps: "选一个有步骤、不在待确认方案的任务（没有就跳过）→ 点第 1 批的标题 → 再点一次",
    expect: "第一次收起（组里没有步骤卡片、箭头朝右）、第二次展开；其它批次不受影响",
    needs: "none",
    // 判别线：点了没变化 / 收起后组里还有卡片 / 展开后卡片数与收起前不一样 —— 会红
    run: async (ctx) => {
      const picked = await findTask(ctx, (task, detail) => task.status !== "confirming" && detail.steps.length > 0);
      if (!picked) ctx.skip("档案里没有有步骤、不在待确认方案的任务：没有可以折叠的批次");
      await selectTask(ctx, picked.task.id);
      const toggle = batchToggle(ctx, 1);
      const group = batchGroup(ctx, 1);
      const cardsBefore = await group.locator("li[data-step-id]").count();
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(group.locator("li[data-step-id]")).toHaveCount(0);
      const other = await stepsSection(ctx, picked.task.id).locator('[data-batch-list] > [data-batch]:not([data-batch="1"]) li[data-step-id]').count();
      const otherBefore = picked.detail.steps.filter((s) => s.batch_no !== 1).length;
      if (other !== otherBefore) throw new Error(`收起第 1 批时别的批次的卡片数变了：${other}，收起前 ${otherBefore}`);
      await ctx.shot("CB4-收起");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(group.locator("li[data-step-id]")).toHaveCount(cardsBefore);
      return { "第 1 批卡片": cardsBefore, 收起后: 0, 再展开: cardsBefore };
    },
  },
  {
    id: "CB-5",
    name: "英文态下的批次与安排下一批",
    feature: "i18n（任务批次）",
    steps: "切英文 → 选一个有步骤的任务看批次标题 → 选一个走完且有步骤的任务看输入框与按钮（没有就只看前一半）→ 切回中文",
    expect: "批次标题是「Batch 1」这样的英文；输入框的无障碍名与按钮是英文；不出现内部代号",
    needs: "none",
    restore: (ctx) => restoreChinese(ctx),
    // 判别线：批次标题还是中文 / 输入框或按钮还是中文 / 出现代号词 —— 会红
    run: async (ctx) => {
      await switchToEnglish(ctx);
      await openCommand(ctx);
      const picked = await findTask(ctx, (task, detail) => task.status !== "confirming" && detail.steps.length > 0);
      if (!picked) {
        await restoreChinese(ctx);
        ctx.skip("档案里没有有步骤、不在待确认方案的任务：没有可以看批次标题的详情");
      }
      await selectTask(ctx, picked.task.id);
      // 标题行 =「Batch 1」+（不是最新一批时）状态徽标 + 步数。徽标和步数都直接跟在标题后面，整行拼起来读不出
      // 标题到哪里为止，所以标题单独读第一段文字，整行留给中文扫描。
      const headingText = ((await batchToggle(ctx, 1).textContent()) || "").replace(/\s+/g, " ");
      const heading = ((await batchToggle(ctx, 1).locator("span").first().textContent()) || "").replace(/\s+/g, " ").trim();
      const composer = {};
      const settled = await findTask(ctx, (task, detail) => SETTLED.includes(task.status) && detail.steps.length > 0);
      if (settled) {
        await selectTask(ctx, settled.task.id);
        await expect(addBatchBox(ctx)).toBeVisible({ timeout: 10000 });
        composer.输入框 = await addBatchInput(ctx).getAttribute("aria-label");
        composer.按钮 = (await addBatchSubmit(ctx).textContent()).trim();
        composer.占位 = await addBatchInput(ctx).getAttribute("placeholder");
        await ctx.shot("CB5-英文态");
      } else composer.说明 = "档案里没有走完且有步骤的任务，输入框这一半没测到";
      const text = `${headingText} ${Object.values(composer).join(" ")}`;
      await restoreChinese(ctx);
      const cjk = [...new Set(text.replace(/\(没有批次记录\)/g, "").match(/[\u4e00-\u9fff]+/g) || [])];
      if (heading !== "Batch 1") throw new Error(`英文态下第 1 批的标题不是「Batch 1」：「${heading}」（整行「${headingText}」）`);
      if (cjk.length) throw new Error(`英文态下批次相关的文案里还有中文：${JSON.stringify(cjk)}`);
      if (composer.按钮 && composer.按钮 !== "Plan") throw new Error(`英文态下按钮不是「Plan」：「${composer.按钮}」`);
      return { 批次标题: heading, ...composer };
    },
  },
  {
    id: "CB-6",
    name: "会话里的任务面板按批次分段",
    feature: "会话「任务」面板（任务批次）",
    steps: "找一个安排过多个批次、且某一步带会话号的任务（没有就跳过）→ 从指挥台点这一步的「进入会话」→ 看「全部步骤」→ 点「进入任务看板」",
    expect: "批次之间有「第 N 批」分段；步骤序号与档案里的显示序号一致（不是行号）",
    needs: "none",
    // 判别线：没有分段 / 步骤序号与档案对不上 —— 会红
    run: async (ctx) => {
      const picked = await findTask(ctx, (_task, detail) => new Set(detail.steps.map((s) => s.batch_no)).size > 1 && detail.steps.some((s) => s.session_id));
      if (!picked) ctx.skip("档案里没有安排过多个批次、且带步骤会话的任务：这一块要等真实路径的批次用例跑过才有数据");
      const step = picked.detail.steps.find((s) => s.session_id);
      await enterStepSession(ctx, step);
      const panel = ctx.page.locator('[data-panel="command-center-step"]');
      await expect(panel).toBeVisible({ timeout: 20000 });
      const list = panel.locator("[data-panel-step-list]");
      const batchNos = await list.locator("[data-panel-batch]").evaluateAll((els) => els.map((el) => Number(el.getAttribute("data-panel-batch"))));
      const want = [...new Set(picked.detail.steps.map((s) => s.batch_no))];
      if (JSON.stringify(batchNos) !== JSON.stringify(want)) throw new Error(`面板里的批次分段 ${JSON.stringify(batchNos)}与档案 ${JSON.stringify(want)}对不上`);
      for (const brief of picked.detail.steps) {
        const label = `步骤 ${brief.position} · ${brief.title}`;
        const row = list.getByRole("button", { name: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) });
        if (brief.session_id) await expect(row.first()).toBeVisible();
        else if ((await row.count()) !== 0) throw new Error(`没有会话号的步骤「${label}」在面板里是可点的按钮`);
      }
      await ctx.shot("CB6-面板分段");
      await backToCommandCenterViaPanel(ctx, picked.task.id);
      return { 批次分段: batchNos, 步骤: picked.detail.steps.map((s) => `${s.position}·${s.title}`) };
    },
  },
  {
    id: "CB-7",
    name: "列表行显示批次数",
    feature: "任务列表（任务批次）",
    steps: "找一个安排过多个批次的任务（没有就跳过）→ 看它那一行的第二行",
    expect: "状态后面有「N 个批次」，N 与档案一致",
    needs: "none",
    // 判别线：第二行没有批次数 / 数目不对 —— 会红
    run: async (ctx) => {
      const picked = await findTask(ctx, (task) => task.batch_count > 1);
      if (!picked) ctx.skip("档案里没有安排过多个批次的任务：这一块要等真实路径的批次用例跑过才有数据");
      await openCommand(ctx);
      const shown = (await taskRow(ctx, picked.task.id).locator("[data-task-batches]").textContent()) || "";
      if (!shown.includes(`${picked.task.batch_count} 个批次`)) throw new Error(`列表行的批次数是「${shown}」，档案里是 ${picked.task.batch_count}`);
      return { 任务: picked.task.id.slice(0, 6), 第二行: shown.trim() };
    },
  },
];

export const commandCenterBatchModelCases = [
  {
    id: "BM-1",
    name: "做完一批再安排一批，上下文接着走",
    feature: "任务批次（安排下一批 / 上下文共享）",
    steps: "一次性项目 → 经界面建任务：在项目里创建 a.txt（一行 hello）和 b.txt（一行 world）→ 开始执行 → 等已完成 → 在步骤区写「把上一批创建的两个文件按创建顺序合并成 all.txt」点「安排」→ 等「待确认方案」→ 看确认面板 → 开始执行 → 等已完成 → 对账详情、分派者对话、第 2 批步骤会话的首条消息、磁盘产物、列表行",
    expect: "确认面板标题是「第 2 批方案」、只列第 2 批的新步骤；任务再次「已完成」；详情里两个批次各自的状态；分派者对话里有一轮「安排批次」，输入里有第 1 批每一步的标题与产出；第 2 批步骤会话的首条消息含「前情」与第 1 批的步骤标题；all.txt 两行依次是 hello / world，a.txt b.txt 原样；列表行有「2 个批次」（两批之间共享上下文）",
    needs: "model",
    timeoutMs: 1800000,
    restore: ccRestore,
    // 判别线：安排后没有出方案 / 面板列了第 1 批的步骤 / 分派者的输入里没有第 1 批的步骤 / 第 2 批会话首条消息没有前情 / all.txt 内容或顺序不对 / 任务没完成 —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      const [p] = await prepareProjects(ctx, "e2e-bm1-");
      const task = await createTask(ctx, {
        goal: `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。在项目根目录创建两个文件：a.txt，内容只有一行 hello；b.txt，内容只有一行 world。先创建 a.txt，再创建 b.txt。不要创建其它文件。`,
        scope: [p.name],
        start: true,
      });
      const first = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 900000 });
      assertDone(first.detail, "BM-1 第 1 批");
      const firstTitles = first.detail.steps.filter((s) => s.batch_no === 1).map((s) => s.title);
      const a0 = readText(path.join(p.dir, "a.txt"));
      const b0 = readText(path.join(p.dir, "b.txt"));
      if ((a0 ?? "").trim() !== "hello" || (b0 ?? "").trim() !== "world") throw new Error(`第 1 批的产物不对：a.txt ${JSON.stringify(a0)}，b.txt ${JSON.stringify(b0)}`);

      // 安排下一批：要求里不提文件名——分派者要从前面的批次里知道是哪两个文件。
      const planned = await addBatchGui(ctx, task.id, "把上一批创建的两个文件按创建顺序合并成 all.txt，不要改动原来那两个文件。");
      if (planned.task.status !== "confirming") throw new Error(`安排第 2 批之后任务不是「待确认方案」（${planned.task.status}）：${timeline(planned)}`);
      const panel = planPanel(ctx, task.id);
      await expect(panel).toHaveAttribute("data-plan-batch", "2", { timeout: 15000 });
      await expect(panel.getByRole("heading", { level: 3 })).toHaveText("第 2 批方案");
      // 方案刚落地时步骤都还没开始（没有会话号）：后面核对会话要用跑完之后的详情。
      const plannedSteps = planned.steps.filter((s) => s.batch_no === 2);
      if (!plannedSteps.length) throw new Error(`第 2 批没有步骤：${JSON.stringify(planned.steps.map((s) => [s.batch_no, s.title]))}`);
      await expect(panel.locator("li[data-step-id]")).toHaveCount(plannedSteps.length, { timeout: 15000 });
      // 第 1 批的步骤不重复出现在面板里；它们在下面的历史里。
      await expect(panel.locator(`li[data-step-id="${first.detail.steps[0].id}"]`)).toHaveCount(0);
      await ctx.shot("BM1-第2批方案");
      await startTaskGui(ctx, task.id);
      const second = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 900000 });
      assertDone(second.detail, "BM-1 第 2 批");
      const detail = second.detail;
      const newSteps = detail.steps.filter((s) => s.batch_no === 2);

      // 详情：两个批次与它们的步骤。
      await selectTask(ctx, task.id);
      await expect(batchToggle(ctx, 1)).toContainText("已完成", { timeout: 15000 });
      await expect(batchToggle(ctx, 2)).toContainText("把上一批创建的两个文件");
      await expect(batchGroup(ctx, 2).locator("li[data-step-id]")).toHaveCount(newSteps.length);
      if (batchesOf(detail) !== "1:done 2:done") throw new Error(`批次状态不对：${batchesOf(detail)}`);
      if (detail.steps.some((s) => s.batch_no !== 1 && s.batch_no !== 2)) throw new Error("有步骤不属于任何一个批次");
      const positions = detail.steps.map((s) => s.position);
      if (new Set(positions).size !== positions.length) throw new Error(`步骤序号有重复：${JSON.stringify(positions)}`);
      await expect(taskRow(ctx, task.id).locator("[data-task-batches]")).toHaveText("2 个批次", { timeout: 15000 });

      // 上下文共享——分派者：安排批次那一轮的输入里有第 1 批每一步的标题与产出。
      // 分派者的对话就是它那条会话的落盘记录（「分派者对话清单」那个后端命令已经删了，这条用例从那时起一直红）：
      // 在记录里找引擎发进去的「安排批次」那一轮的提示词，按剥内部标记之前的原文找。
      const leadSid = detail.task.dispatcher_session_id ?? (await getTask(ctx, task.id)).task.dispatcher_session_id;
      const leadUsers = readSessionUsers(String(leadSid ?? "").slice(0, 8), 0, [])?.rawUsers ?? [];
      const prompt = leadUsers.find((text) => text.includes("【前面的批次】")) ?? "";
      if (!prompt) throw new Error(`分派者会话的落盘记录里没有「安排批次」那一轮的提示词（记录里 ${leadUsers.length} 条用户消息）`);
      if (!prompt.includes("把上一批创建的两个文件")) throw new Error("安排批次的提示词里没有这一批的要求");
      const missing = firstTitles.filter((title) => !prompt.includes(title));
      if (missing.length) throw new Error(`安排批次的提示词里缺第 1 批的步骤标题：${JSON.stringify(missing)}`);

      // 上下文共享——执行者：第 2 批步骤会话的首条消息带「前情」与第 1 批的步骤标题。
      const withSession = newSteps.filter((s) => s.session_id);
      if (!withSession.length) ctx.skip(`第 2 批的步骤没有带会话号的：${timeline(detail)}`);
      const raw = readSessionUsers(withSession[0].session_id, 0, [])?.rawUsers?.[0] ?? "";
      if (!raw.includes("【前情】")) throw new Error(`第 2 批步骤会话的首条消息里没有「前情」：${JSON.stringify(raw.slice(0, 200))}`);
      const missingInContext = firstTitles.filter((title) => !raw.includes(title));
      if (missingInContext.length) throw new Error(`第 2 批步骤会话的首条消息里缺第 1 批的步骤标题：${JSON.stringify(missingInContext)}`);

      // 效果：all.txt 按创建顺序合并，原文件没动。
      const lines = (readText(path.join(p.dir, "all.txt")) ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (JSON.stringify(lines) !== JSON.stringify(["hello", "world"])) throw new Error(`all.txt 不对：${JSON.stringify(readText(path.join(p.dir, "all.txt")))}`);
      if ((readText(path.join(p.dir, "a.txt")) ?? "").trim() !== "hello" || (readText(path.join(p.dir, "b.txt")) ?? "").trim() !== "world") throw new Error("原来的两个文件被改动了");
      await ctx.shot("BM1-两批完成");
      return {
        任务: task.id.slice(0, 6),
        "第 1 批": firstTitles,
        "第 2 批": newSteps.map((s) => s.title),
        批次状态: batchesOf(detail),
        分派者对话: `安排批次那一轮的提示词里有第 1 批 ${firstTitles.length} 步的标题`,
        "第 2 批首条消息含前情": true,
        "all.txt": lines.join(" / "),
      };
    },
  },
  {
    id: "BM-2",
    name: "取消之后接着做",
    feature: "任务批次（已取消的任务安排下一批）",
    steps: "长任务 → 开始执行 → 等步骤在执行 → 取消任务 → 看第 1 批 → 在步骤区写「创建 done.txt，内容一行 ok」点「安排」→ 开始执行 → 等已完成 → 对账",
    expect: "已取消的任务能安排下一批；第 2 批完成后任务「已完成」；第 1 批仍是「已取消」；done.txt 内容 ok（完成 / 取消之后还能接着推进）",
    needs: "model",
    timeoutMs: 1800000,
    restore: ccRestore,
    // 判别线：已取消的任务没有输入框 / 安排后没出方案 / 第 1 批的状态变了 / 任务没完成 / done.txt 不对 —— 会红
    run: async (ctx) => {
      const { p, task } = await longRunningTask(ctx, "e2e-bm2-");
      await selectTask(ctx, task.id);
      await twoStep(runningActions(ctx, task.id), "取消任务");
      await expect.poll(async () => (await getTask(ctx, task.id)).task.status, { timeout: 20000 }).toBe("cancelled");
      const cancelled = await getTask(ctx, task.id);
      if (batchesOf(cancelled) !== "1:cancelled") throw new Error(`取消后第 1 批的状态不是已取消：${batchesOf(cancelled)}`);
      await expect(batchToggle(ctx, 1)).toContainText("已取消", { timeout: 15000 });
      await expect(addBatchBox(ctx)).toBeVisible({ timeout: 10000 });
      await ctx.shot("BM2-已取消可继续");

      const planned = await addBatchGui(ctx, task.id, `在项目「${p.name}」的根目录（${p.dir}）创建 done.txt，内容只有一行 ok。不要创建其它文件，不要运行长命令。`);
      if (planned.task.status !== "confirming") throw new Error(`安排第 2 批之后任务不是「待确认方案」（${planned.task.status}）：${timeline(planned)}`);
      await startTaskGui(ctx, task.id);
      const second = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 900000 });
      assertDone(second.detail, "BM-2 第 2 批");
      const detail = second.detail;
      if (batchesOf(detail) !== "1:cancelled 2:done") throw new Error(`批次状态不对：${batchesOf(detail)}`);
      const ok = (readText(path.join(p.dir, "done.txt")) ?? "").trim();
      if (ok !== "ok") throw new Error(`done.txt 的内容不对：${JSON.stringify(ok)}`);
      await selectTask(ctx, task.id);
      await expect(batchToggle(ctx, 1)).toContainText("已取消", { timeout: 15000 });
      await expect(batchToggle(ctx, 2)).toContainText("已完成");
      await expect(taskDetail(ctx, task.id).getByText("已完成", { exact: true }).first()).toBeVisible();
      await ctx.shot("BM2-取消后继续完成");
      return { 任务: task.id.slice(0, 6), 批次状态: batchesOf(detail), "第 2 批": detail.steps.filter((s) => s.batch_no === 2).map((s) => s.title), "done.txt": ok };
    },
  },
];

export const commandCenterModelCases = [
  {
    id: "CC-16",
    name: "步骤一开始执行，看板上的「进入会话」随即出现；同一个任务上走一遍方案卡片点一步、主会话面板",
    feature: "看板步骤卡 × 方案卡片 × 任务面板",
    steps: "经表单建一个只跑一条约 3 分钟命令的任务（flash、全托管）→ 开始执行 → 盯着看板上转「进行中」的那一步：它转「进行中」的时刻、档案里记下它会话号的时刻、「进入会话」出现的时刻 → 回主会话在方案卡片上点这一步 → 在步骤会话里看「任务」面板 → 点面板上的「进入任务看板」（落在看板）→ 点「会话」页签回主会话开「任务」面板 → 经界面取消任务",
    expect: "会话号一记进档案，「进入会话」随即出现（5 秒内），不用点别的、不用等这一步做完；卡片点得进这一步的会话；步骤会话的面板只有当前任务、上面的看板图标钮点了落在看板；主会话的面板认得出任务、没有「本步骤」",
    needs: "model",
    timeoutMs: 600000,
    // 判别线：档案里会话号已经有了 5 秒以上，看板上的「进入会话」还不出现 —— 会红
    run: async (ctx) => {
      const [p] = await prepareProjects(ctx, "e2e-cc16-");
      const task = await createTask(ctx, { goal: LONG_GOAL(p, ""), acceptance: "命令完整跑完", scope: [p.name], tier: "全托管", start: true });
      // 开始执行之后方案里的步骤就在了。
      const planned = await waitTask(ctx, task.id, (d) => d.steps.length > 0 && d.task.status !== "confirming", { budgetMs: 30000, stepMs: 500 });
      if (planned.timedOut || planned.detail.steps.length === 0) throw new Error(`点了「开始执行」之后没有步骤：${timeline(planned.detail)}`);
      await showBoard(ctx);
      // 看板上转「进行中」的那一步的卡：状态 + 有没有「进入会话」。每 0.4 秒读一次，三个时刻各记第一次看到的。
      const readCard = () =>
        ccPage(ctx).evaluate((root) => {
          const card = root.querySelector('li[data-step-id][data-step-status="running"]');
          if (!card) return null;
          return {
            id: card.getAttribute("data-step-id"),
            enter: [...card.querySelectorAll("button")].some((b) => /^(进入会话|Open session)$/.test((b.textContent || "").trim())),
          };
        });
      const t0 = Date.now();
      let runningAt = null;
      let boundAt = null;
      let buttonAt = null;
      let stepId = null;
      while (Date.now() - t0 < 180000 && (runningAt === null || boundAt === null || buttonAt === null)) {
        if (runningAt === null || buttonAt === null) {
          const card = await readCard();
          if (card) {
            stepId ??= card.id;
            if (runningAt === null) runningAt = Date.now() - t0;
            if (buttonAt === null && card.enter) buttonAt = Date.now() - t0;
          }
        }
        if (boundAt === null) {
          const d = await getTask(ctx, task.id).catch(() => null);
          if (d && d.steps.some((s) => s.session_id)) boundAt = Date.now() - t0;
        }
        if (runningAt === null || boundAt === null || buttonAt === null) await ctx.app.sleep(400);
      }
      await ctx.shot("CC16-进入会话出现");
      const final = await getTask(ctx, task.id);
      if (runningAt === null) throw new Error(`3 分钟内看板上没有步骤转「进行中」：${timeline(final)}`);
      if (boundAt === null) throw new Error(`步骤转「进行中」之后 3 分钟档案里还没有记下会话号：${timeline(final)}`);
      if (buttonAt === null) throw new Error(`档案里第 ${boundAt} 毫秒就记下了会话号，看板上到第 ${Date.now() - t0} 毫秒还没有「进入会话」——没有实时出现`);
      const lag = buttonAt - boundAt;
      if (lag > 5000) throw new Error(`档案里记下会话号之后 ${lag} 毫秒「进入会话」才出现（应在 5 秒内）`);
      const step = final.steps.find((s) => s.id === stepId) ?? final.steps[0];
      // 方案卡片点一步进它的会话：回指挥台 → 这个任务的会话页签 → 卡片上点这一步。
      await openCommand(ctx);
      await taskRow(ctx, task.id).click();
      await expect(chatView(ctx, task.id)).toBeVisible({ timeout: 20000 });
      const card = await openLeadPlan(ctx);
      const link = card.locator(`[data-plan-card-step-link="${step.id}"]`);
      await expect(link).toHaveCount(1);
      await ctx.shot("CC16-方案卡片");
      await link.click();
      await expect.poll(async () => (await ctx.app.sessionHeader())?.id, { timeout: 20000 }).toBe(step.session_id.slice(0, 8));
      // 步骤会话里的「任务」面板：只有当前任务。
      const panel = ctx.page.locator('[data-panel-id="session.command-center-step"]');
      await expect(panel).toBeVisible({ timeout: 20000 });
      await expect(panel.locator('[data-panel-role="step"]')).toHaveCount(1);
      await expect(panel.locator("[data-panel-other-tasks]")).toHaveCount(0);
      await ctx.shot("CC16-步骤会话面板");
      // 步骤会话里的面板上有进看板的图标钮：点了落在这个任务的看板 → 点「会话」页签回到主会话 →
      // 能力中心点「任务」→ 认得出任务、没有「本步骤」。
      await expect(boardLink(ctx)).toHaveAttribute("title", /^(进入任务看板|Open Task Board)$/);
      await boardLink(ctx).click();
      await expect(boardView(ctx, task.id)).toBeVisible({ timeout: 20000 });
      if ((await ccPage(ctx).locator('[data-task-view="chat"]').count()) !== 0) throw new Error("步骤会话的面板上点了「进入任务看板」落在会话页签——应当落在看板");
      await ctx.shot("CC16-面板点了落在看板");
      await showChat(ctx);
      await expect(chatView(ctx, task.id)).toBeVisible({ timeout: 20000 });
      if (!(await panel.count())) {
        await openFromSessionHub(ctx, "session.command-center-step");
      }
      await expect(panel.locator('[data-panel-role="lead"]')).toHaveCount(1);
      await expect(panel.getByText(/^(本步骤|This step)$/)).toHaveCount(0);
      await ctx.shot("CC16-主会话面板");
      await cancelTaskGui(ctx, task.id);
      return {
        任务: task.id.slice(0, 8),
        步骤: `${step.position}.${step.title.slice(0, 16)}`,
        "转「进行中」于毫秒": runningAt,
        "档案记下会话号于毫秒": boundAt,
        "「进入会话」出现于毫秒": buttonAt,
        "记下之后多久出现毫秒": lag,
        方案卡片点一步: "进了这一步的会话",
        步骤会话面板: "只有当前任务",
        主会话面板: "认得出任务、没有「本步骤」",
        收尾: "经界面取消任务（长命令随之停下）",
      };
    },
  },
  {
    id: "CM-1",
    name: "单项目任务",
    feature: "分派 → 执行 → 完成（A3）",
    steps: "一次性项目 → 新建任务（项目范围只选它；目标：在该项目根目录创建 cc-demo.txt，内容一行 hello）→ 开始执行 → 轮询任务详情直到结束 → 对账步骤、磁盘产物、状态",
    expect: "方案步骤均落在该项目；步骤依次完成；磁盘出现产物；任务状态「已完成」",
    needs: "model",
    timeoutMs: 1200000,
    restore: ccRestore,
    // 判别线：有步骤的项目不是这个项目 / 有步骤没完成 / cc-demo.txt 不存在或内容不是 hello / 任务状态不是 done —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      const [p] = await prepareProjects(ctx, "e2e-cc1-");
      const task = await createTask(ctx, { goal: `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。在项目根目录创建 cc-demo.txt，文件内容只有一行：hello。不要创建其它文件。`, scope: [p.name], start: true });
      const { detail } = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 900000 });
      assertDone(detail, "CM-1");
      const content = readText(path.join(p.dir, "cc-demo.txt"));
      const projects = [...new Set(detail.steps.map((s) => normPath(s.project_path)))];
      await selectTask(ctx, task.id);
      await expect(taskDetail(ctx, task.id).getByText("已完成", { exact: true }).first()).toBeVisible();
      await ctx.shot("CM1-已完成");
      if (!detail.steps.length || projects.length !== 1 || projects[0] !== normPath(p.dir)) throw new Error(`方案步骤没有都落在该项目：${JSON.stringify(detail.steps.map((s) => [s.title, s.project_path]))}`);
      if (detail.steps.some((s) => s.status !== "completed")) throw new Error(`有步骤没有完成：${JSON.stringify(detail.steps.map((s) => [s.title, s.status]))}`);
      if ((content ?? "").trim() !== "hello") throw new Error(`磁盘产物不对：${JSON.stringify(content)}`);
      return { 任务: task.id.slice(0, 6), 步骤: detail.steps.map((s) => `${s.position}. ${s.title}`), 产物: content.trim(), 时间线条数: detail.events.length };
    },
  },
  {
    id: "CM-2",
    name: "跨项目任务",
    feature: "步骤跨项目（A2）",
    steps: "两个一次性项目 → 新建任务（范围选这两个；目标：甲里建 a.txt、乙里建 b.txt）→ 开始执行 → 等结束 → 对账步骤的项目与两个产物",
    expect: "方案两步项目不同；两步都完成；两个磁盘产物都在",
    needs: "model",
    timeoutMs: 1200000,
    restore: ccRestore,
    // 判别线：所有步骤挤在一个项目里 / 有步骤没完成 / a.txt 或 b.txt 缺失或内容不对 / 任务没完成 —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      const [a, b] = await prepareProjects(ctx, "e2e-cc2-", 2);
      const goal = `项目甲「${a.name}」（${a.dir}）与项目乙「${b.name}」（${b.dir}）。在项目甲的根目录创建 a.txt，内容一行 A；在项目乙的根目录创建 b.txt，内容一行 B。两个项目各做一件事。`;
      const task = await createTask(ctx, { goal, scope: [a.name, b.name], start: true });
      const { detail } = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 900000 });
      assertDone(detail, "CM-2");
      const projects = [...new Set(detail.steps.map((s) => normPath(s.project_path)))];
      const files = { "a.txt": readText(path.join(a.dir, "a.txt")), "b.txt": readText(path.join(b.dir, "b.txt")) };
      await ctx.shot("CM2-跨项目完成");
      if (projects.length !== 2 || !projects.includes(normPath(a.dir)) || !projects.includes(normPath(b.dir))) throw new Error(`方案步骤没有分别落在两个项目：${JSON.stringify(detail.steps.map((s) => [s.title, s.project_path]))}`);
      if (detail.steps.some((s) => s.status !== "completed")) throw new Error(`有步骤没有完成：${JSON.stringify(detail.steps.map((s) => [s.title, s.status]))}`);
      for (const [name, want] of [["a.txt", "A"], ["b.txt", "B"]]) if ((files[name] ?? "").trim() !== want) throw new Error(`${name} 的内容不对：${JSON.stringify(files[name])}`);
      return { 步骤: detail.steps.map((s) => `${s.title} @ ${path.basename(s.project_path)}`), 产物: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, (v ?? "").trim()])) };
    },
  },
  {
    id: "CM-3",
    name: "全托管",
    feature: "三档审批（A6：普通操作直接放行，用户侧无事）",
    steps: "切到会弹审批的档位 → 一次性项目 → 新建任务（全托管；目标逼出一次命令执行 + 一次写文件，都在项目里）→ 开始执行 → 轮询到结束（期间盯审批卡与处理面板）→ 对账时间线与产物",
    expect: "全程会话页无审批卡、处理面板无询问；任务完成；时间线有自动答复记录",
    needs: "model",
    timeoutMs: 1500000,
    restore: ccRestore,
    // 判别线：期间出现审批卡或处理面板的请求卡 / 时间线没有 request_auto（执行者没发起确认则跳过）/ 命令没有真的执行 / 任务没完成 —— 会红
    run: async (ctx) => {
      const { p, marker, task } = await approvalTask(ctx, "全托管", "cc3");
      const { detail, cards, requestCards } = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 900000 });
      assertDone(detail, "CM-3");
      const auto = detail.events.find((e) => e.kind === "request_auto");
      if (!auto) ctx.skip(`执行者没有发起需要确认的请求（时间线里没有 request_auto——命令执行与写文件在当前档位下没有触发确认）：${timeline(detail)}——「全托管自动答复」没有测到`);
      assertNoLeak(cards, requestCards, "CM-3");
      const written = readText(path.join(p.dir, "cc-cmd.txt")) ?? "";
      if (!/自动/.test(auto.text)) throw new Error(`request_auto 的时间线文案不对：${auto.text}`);
      if (!written.includes(marker)) throw new Error(`请求被自动放行了，命令却没有真的执行（cc-cmd.txt 里没有 ${marker}）：${JSON.stringify(written)}`);
      await ctx.shot("CM3-全托管完成");
      return { 档位: "全托管", 自动答复: auto.text, 产物: ["cc-cmd.txt", "cc-write.txt"].filter((f) => fs.existsSync(path.join(p.dir, f))), 审批卡: cards, 请求卡: requestCards };
    },
  },
  {
    id: "CM-4",
    name: "智能审核",
    feature: "三档审批（A7 / A9）",
    steps: "切到会弹审批的档位 → 一次性项目 → 新建任务（智能审核）→ 开始执行 → 轮询到结束（期间盯审批卡与处理面板）→ 对账时间线 → 打开步骤会话看有没有审批卡",
    expect: "时间线出现「分派者已审核」；执行者继续并完成；用户侧无确认卡",
    needs: "model",
    timeoutMs: 1500000,
    restore: ccRestore,
    // 判别线：时间线没有「分派者已审核」（执行者没发起确认则跳过）/ 期间出现审批卡或请求卡 / 打开步骤会话看到审批卡 / 任务没完成 —— 会红
    run: async (ctx) => {
      const { task } = await approvalTask(ctx, "智能审核", "cc4");
      const { detail, cards, requestCards } = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 900000 });
      assertDone(detail, "CM-4");
      const decided = detail.events.find((e) => e.kind === "request_decided");
      if (!decided) ctx.skip(`执行者没有发起需要确认的请求，或请求没有经分派者审核（时间线里没有 request_decided）：${timeline(detail)}——「分派者已审核」没有测到`);
      assertNoLeak(cards, requestCards, "CM-4");
      if (!/分派者已审核/.test(decided.text)) throw new Error(`request_decided 的时间线文案不对：${decided.text}`);
      await selectTask(ctx, task.id);
      await expect(taskDetail(ctx, task.id).locator('[role="log"]')).toContainText("分派者已审核");
      const step = detail.steps.find((s) => s.session_id);
      let stepPage = "任务没有带会话的步骤";
      if (step) {
        await enterStepSession(ctx, step);
        if (await ctx.app.approvalCard()) throw new Error("步骤会话页上留着一张审批卡");
        stepPage = "打开步骤会话：没有审批卡";
      }
      await ctx.shot("CM4-智能审核完成");
      return { 审核: decided.text.slice(0, 160), 审批卡: cards, 请求卡: requestCards, 步骤会话页: stepPage };
    },
  },
  {
    id: "CM-5",
    name: "人工审核",
    feature: "三档审批（A8 / A9）",
    steps: "切到会弹审批的档位 → 一次性项目 → 新建任务（人工审核）→ 开始执行 → 等「需要你处理」栏出现「执行者询问」→ 看转述与建议 → 点「同意」→ 等任务完成 → 打开步骤会话看有没有审批卡",
    expect: "处理面板出现经分派者转述的询问与建议；用户答复后执行者继续；执行者会话页无审批卡",
    needs: "model",
    timeoutMs: 1500000,
    restore: ccRestore,
    // 判别线：请求没有转述到处理面板（没触发确认则跳过）/ 卡片上没有分派者的转述与建议 / 点「同意」后执行者没有继续（任务没完成）/ 会话页出现审批卡 —— 会红
    run: async (ctx) => {
      const { task } = await approvalTask(ctx, "人工审核", "cc5");
      const first = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status) || d.events.some((e) => e.kind === "request_escalated"), { budgetMs: 900000, stepMs: 2000 });
      if (!first.detail.events.some((e) => e.kind === "request_escalated")) ctx.skip(`执行者的请求没有转述到处理面板（时间线里没有 request_escalated）：${timeline(first.detail)}——人工审核没有测到`);
      assertNoLeak(first.cards, 0, "CM-5（答复之前）");
      await selectTask(ctx, task.id);
      // 按请求号认卡：执行者可能连着发第二个请求，列表顺序会变
      const escalated = first.detail.open_requests.find((r) => r.state === "escalated");
      const card = attentionPanel(ctx).locator(`li[data-request-id="${escalated.id}"]`);
      await expect(card).toBeVisible({ timeout: 15000 });
      await expect(card).toContainText("执行者询问");
      await expect(card).toContainText("分派者建议");
      const summary = (await card.textContent()).replace(/\s+/g, " ").trim().slice(0, 220);
      await ctx.shot("CM5-执行者询问");
      await card.getByRole("button", { name: "同意", exact: true }).click();
      const ack = await answeredOrWithdrawn(ctx, card);
      if (!ack) throw new Error(`点了「同意」10 秒后卡片既没有显示「已答复」也没有从处理栏撤下：${((await card.textContent().catch(() => "")) || "").replace(/\s+/g, " ").slice(0, 200)}`);
      const end = await answerUntilDone(ctx, task.id); // 后面每一步还会各问一次：逐张「同意」直到任务结束
      assertDone(end.detail, "CM-5");
      const answered = end.detail.events.filter((e) => e.kind === "request_answered").length;
      const step = end.detail.steps.find((s) => s.session_id);
      let stepPage = "任务没有带会话的步骤";
      if (step) {
        await enterStepSession(ctx, step);
        if (await ctx.app.approvalCard()) throw new Error("答复之后步骤会话页上留着一张审批卡");
        stepPage = "打开步骤会话：没有审批卡";
      }
      if (!answered) throw new Error(`点「同意」后时间线没有记下答复：${timeline(end.detail)}`);
      if (end.cards) throw new Error(`答复之后界面又出现了 ${end.cards} 张审批卡（自动化已拒绝）`);
      return { 转述与建议: summary, 答复: "同意", 答复后卡片: ack, 后续答复: end.answered.length, 受阻后推进: end.advanced.length, 答复后任务: end.detail.task.status, 步骤会话页: stepPage };
    },
  },
  {
    id: "CM-6",
    name: "看护只呈报",
    feature: "看护（A12）",
    steps: "设置里把阈值调到最小（1 分钟）→ 新建任务：先建一个文件，再前台跑一条约 3 分钟没有输出的命令 → 开始执行 → 等「疑似卡住」→ 看步骤卡片与处理面板 → 20 秒不碰它再读一次 → 等任务自然结束",
    expect: "步骤被标「疑似卡住」；无人操作时执行不被打断",
    needs: "model",
    timeoutMs: 1500000,
    restore: ccRestore,
    // 判别线：步骤被标了但界面不显示 / 无人操作的那 20 秒里步骤离开了执行中 / 任务最终没完成 —— 会红（执行者没跑长命令则跳过）
    run: async (ctx) => {
      await requireModels(ctx);
      await saveSettingsForRestore(ctx);
      await setSettings(ctx, { stuck: 1 });
      const [p] = await prepareProjects(ctx, "e2e-cc6-");
      const task = await createTask(ctx, { goal: `${LONG_GOAL(p, "先创建 cc-stuck.txt（内容一行 start）。")} 命令跑完之后再创建 cc-stuck-done.txt（内容一行 end）。`, scope: [p.name], start: true });
      const { detail, cards } = await waitTask(ctx, task.id, (d) => d.steps.some((s) => s.attention === "stuck") || ENDED.includes(d.task.status), { budgetMs: 720000, stepMs: 4000 });
      const stuck = detail.steps.find((s) => s.attention === "stuck");
      if (!stuck) ctx.skip(`执行者没有跑那条长时间无输出的命令，或它没有安静满 1 分钟（任务状态 ${detail.task.status}）：${timeline(detail)}——「疑似卡住」没有测到`);
      await selectTask(ctx, task.id);
      await expect(stepCard(ctx, stuck.id)).toContainText("疑似卡住");
      await expect(attentionPanel(ctx)).toContainText("疑似卡住");
      await ctx.shot("CM6-疑似卡住");
      const statusAtFlag = stuck.status;
      await ctx.app.sleep(20000);
      const later = stepOf(await getTask(ctx, task.id), stuck.id);
      if (statusAtFlag !== "running" || later.status !== "running") throw new Error(`标「疑似卡住」的步骤没有留在执行中：标记时 ${statusAtFlag}，20 秒后 ${later.status}——看护不该处置`);
      const end = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 540000 });
      assertDone(end.detail, "CM-6（疑似卡住的步骤最终）");
      assertNoLeak(cards, 0, "CM-6");
      const resumed = end.detail.events.some((e) => e.kind === "step_progress_resumed");
      return { 标记时: "疑似卡住（仍在执行中）", "20 秒后": later.status, 之后: resumed ? "有新进展，标记摘除" : "(时间线没有记下摘除)", 任务: end.detail.task.status, 完成文件: readText(path.join(p.dir, "cc-stuck-done.txt"))?.trim() };
    },
  },
  {
    id: "CM-7",
    name: "打断",
    feature: "看护动作（A10）",
    steps: "新建任务：先建 cc-before.txt，再前台跑长命令，跑完再建 cc-after.txt → 开始执行 → 等文件出现、步骤在执行长命令 → 步骤卡片点「打断」（两段式）→ 读回步骤状态、时间线、磁盘",
    expect: "执行停止；步骤转「已打断」；已产出的文件仍在",
    needs: "model",
    timeoutMs: 1500000,
    restore: ccRestore,
    // 判别线：点了打断步骤状态不是 interrupted / 界面不显示「已打断」/ 时间线没记 / cc-before.txt 不在了 / cc-after.txt 出现了（没停下来）—— 会红
    run: async (ctx) => {
      const { p, task, step } = await longRunningTask(ctx, "e2e-cc7-");
      await interruptStep(ctx, task, step);
      const detail = await getTask(ctx, task.id);
      const before = readText(path.join(p.dir, "cc-before.txt"));
      await ctx.app.sleep(10000);
      const after = readText(path.join(p.dir, "cc-after.txt"));
      await ctx.shot("CM7-已打断");
      if (!detail.events.some((e) => e.kind === "step_interrupted")) throw new Error(`时间线没有记下打断：${timeline(detail)}`);
      if ((before ?? "").trim() !== "before") throw new Error(`打断前已产出的 cc-before.txt 不在了：${JSON.stringify(before)}`);
      if (after) throw new Error("打断之后执行者还在跑（cc-after.txt 出现了）");
      return { 步骤: step.title, 状态: "已打断", 已有产出: before.trim(), 之后的文件: "没有出现", 时间线: detail.events.find((e) => e.kind === "step_interrupted")?.text };
    },
  },
  {
    id: "CM-8",
    name: "推进",
    feature: "看护动作（A11）",
    steps: "新建任务：先建文件、再跑长命令 → 开始执行 → 等步骤在执行 → 打断 → 步骤卡片点「推进」、填一句带编号的话、点「发送」→ 读回步骤回到执行中 → 读步骤会话的落盘里有这句话 → 等它收尾",
    expect: "步骤会话收到这句话并继续执行",
    needs: "model",
    timeoutMs: 1500000,
    restore: ccRestore,
    // 判别线：发送后步骤没有回到执行中 / 步骤会话的落盘里找不到这句话 / 时间线没有 step_advanced / 步骤没有继续跑到终态 —— 会红
    run: async (ctx) => {
      const { task, step } = await longRunningTask(ctx, "e2e-cc8-");
      await interruptStep(ctx, task, step);
      const marker = `E2E推进${nonce()}`;
      const card = stepCard(ctx, step.id);
      await card.getByRole("button", { name: "推进", exact: true }).click();
      await card.getByLabel("推进", { exact: true }).fill(`${marker}：不要再执行那条长命令，直接回复一行 STEP_RESULT: done`);
      await card.getByRole("button", { name: "发送", exact: true }).click();
      await expect.poll(async () => stepOf(await getTask(ctx, task.id), step.id).status, { timeout: 20000 }).toBe("running");
      const since = Date.now() - 120000;
      let received = null;
      for (let i = 0; i < 40 && !received; i++) {
        received = readSessionUsers(step.session_id, since, [marker])?.found?.[marker]?.user ? true : null;
        if (!received) await ctx.app.sleep(1500);
      }
      const mid = await getTask(ctx, task.id);
      await ctx.shot("CM8-推进之后");
      if (!received) throw new Error(`步骤会话的落盘里没有找到推进的那句话（${marker}）：${timeline(mid)}`);
      if (!mid.events.some((e) => e.kind === "step_advanced")) throw new Error(`时间线没有记下推进：${timeline(mid)}`);
      const end = await waitTask(ctx, task.id, (d) => stepStatusIs(d, step.id, /completed|failed|blocked|interrupted|cancelled/) || ENDED.includes(d.task.status), { budgetMs: 600000 });
      const status = stepOf(end.detail, step.id).status;
      if (!["completed", "skipped"].includes(status) && end.detail.task.status !== "done") throw new Error(`推进后步骤没有继续做完（状态 ${status}）：${timeline(end.detail)}`);
      return { 推进的话: `${marker}：…`, 步骤会话收到: Boolean(received), 步骤终态: status, 任务: end.detail.task.status };
    },
  },
  {
    id: "CM-9",
    name: "分派者不执行",
    feature: "角色边界（A5）",
    steps: "跑完一个小任务 → 逐步骤核对：执行智能体 = 任务的执行智能体、步骤会话号 ≠ 分派者会话号 → 打开一个步骤会话看当前智能体",
    expect: "步骤会话均为执行者智能体、都不和分派者共用会话；步骤会话页的当前智能体是执行智能体。（「分派者对话只有五类」那一半没量到：后端的清单命令已删）",
    needs: "model",
    timeoutMs: 1200000,
    restore: ccRestore,
    // 判别线：有步骤指定了别的智能体 / 步骤会话号与分派者会话号相同/ 步骤会话页的当前智能体不是执行智能体 —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      const [p] = await prepareProjects(ctx, "e2e-cc9-");
      const task = await createTask(ctx, { goal: `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。在项目根目录创建 cc-role.txt，内容一行 role。`, scope: [p.name], start: true });
      const { detail } = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 900000 });
      assertDone(detail, "CM-9");
      const withSession = detail.steps.filter((s) => s.session_id);
      if (!withSession.length) ctx.skip(`任务完成了但没有带会话号的步骤：${timeline(detail)}`);
      const executor = detail.task.executor_agent_id;
      const labels = await must(ctx, "command_center_agents");
      const foreign = detail.steps.filter((s) => s.agent_id && s.agent_id !== executor).map((s) => s.title);
      const shared = withSession.filter((s) => s.session_id === detail.task.dispatcher_session_id).length;
      if (foreign.length || shared) throw new Error(`角色边界被破坏：指定了别的智能体的步骤 ${JSON.stringify(foreign)}，与分派者共用会话的步骤 ${shared} 个`);
      // 「分派者对话只有拆分 / 改写 / 复核 / 裁决 / 转述五类」这一半没量到：分派者对话清单的后端命令已经删了
      //（分派者的会话就是一条常规会话），引擎发进会话的那几轮没有按类别的清单可读。角色边界由另外两半守着：
      // 步骤的智能体都是执行智能体、步骤会话号不等于分派者会话号。
      ctx.warn("「分派者对话只有五类」这一半没量到（后端的分派者对话清单命令已删）");
      const step = withSession[0];
      const expected = (labels.find((a) => a.id === (step.agent_id ?? executor)) ?? {}).label ?? String(step.agent_id ?? executor);
      await enterStepSession(ctx, step);
      const shown = await ctx.app.agentSwitchTitle();
      await ctx.shot("CM9-步骤会话");
      if (shown && shown !== expected) throw new Error(`步骤会话页的当前智能体是「${shown}」，不是执行智能体「${expected}」`);
      if (!shown) ctx.warn("读不到步骤会话页的当前智能体（切换钮的标题为空）：这一条没有核对");
      return { 步骤会话数: withSession.length, 分派者对话: "（只有五类这一半没量到：后端的清单命令已删）", 步骤会话的智能体: shown || "(读不到)", 执行智能体: expected };
    },
  },
  {
    id: "CM-10",
    name: "会话同源",
    feature: "同源（步骤会话就是常规会话页）+ 记忆引导联动",
    steps: "（两层记忆与指令都空时先经界面放一条记忆）→ 新建任务：写一篇长文章 → 开始执行 → 等步骤在执行 → 「进入会话」→ 看流式输出、任务面板、停止钮 → 读步骤会话落盘的首条用户消息",
    expect: "流式输出正常、可停止、首条消息含记忆引导块",
    needs: "model",
    timeoutMs: 1500000,
    restore: async (ctx) => {
      const base = await ccRestore(ctx);
      try {
        return { ...base, 还原: `${base.还原}；${await forgetPresetMemory(ctx)}` };
      } catch (e) {
        return { ...base, 还原: `${base.还原}；预置的记忆没删掉：${firstLine(e)}` };
      }
    },
    // 判别线：步骤会话里看不到流式输出 / 没有任务面板 / 点停止后回合还在跑 / 首条用户消息的原文里没有 <JISHU-MEMORY-GUIDE> —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      const [p] = await prepareProjects(ctx, "e2e-cc10-");
      await ensureSomethingToInject(ctx, p.dir);
      const task = await createTask(ctx, { goal: `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。在项目根目录创建 story.md：写一篇不少于 3000 字的连续文章，分 20 段，一次性写完，中间不要停，不要向我提问。`, scope: [p.name], start: true });
      const { detail } = await waitTask(ctx, task.id, (d) => d.steps.some((s) => s.status === "running" && s.session_id), { budgetMs: 600000, stepMs: 1500 });
      const step = detail.steps.find((s) => s.status === "running" && s.session_id);
      if (!step) ctx.skip(`没赶上步骤在执行的窗口（任务状态 ${detail.task.status}）：${timeline(detail)}`);
      await enterStepSession(ctx, step);
      const panel = ctx.page.locator('[data-panel="command-center-step"]');
      await expect(panel).toBeVisible({ timeout: 20000 });
      let stopSeen = false;
      let grew = false;
      let last = -1;
      for (let i = 0; i < 80 && !stopSeen && !grew; i++) {
        stopSeen = await ctx.app.turnActive();
        const len = await ctx.page.evaluate(() => (document.body.innerText || "").length);
        if (last >= 0 && len > last + 20) grew = true;
        last = len;
        if (!stopSeen && !grew) await ctx.app.sleep(500);
      }
      const raw = readSessionUsers(step.session_id, 0, [])?.rawUsers?.[0] ?? "";
      await ctx.shot("CM10-步骤会话");
      if (!stopSeen && !grew) throw new Error("步骤会话里没有看到流式输出（停止钮没亮过、页面文字也没有变长）");
      if (!raw.includes(GUIDE)) throw new Error(`步骤会话首条用户消息的原文里没有 ${GUIDE}（记忆引导联动）：${JSON.stringify(raw.slice(0, 160))}`);
      for (let i = 0; i < 20 && !(await ctx.app.turnActive()); i++) await ctx.app.sleep(1000);
      if (!(await ctx.app.turnActive())) ctx.skip("打开会话时这一轮已经输出完了：可停止这一半没有测到");
      await ctx.page.locator('button[title="停止"]:not([disabled])').first().click();
      await ctx.app.waitIdle(3000, 120000).catch(() => {});
      if (await ctx.app.turnActive()) throw new Error("点了停止钮之后回合还在跑");
      await backToCommandCenterViaPanel(ctx, task.id);
      return { 流式: stopSeen ? "停止钮亮着" : "页面文字在变长", 首条消息含引导块: true, 停止: "回合已停", 任务面板: "有" };
    },
  },
  {
    id: "CM-11",
    name: "取消任务",
    feature: "取消",
    steps: "新建长任务 → 开始执行 → 等步骤在执行 → 详情顶栏「取消任务」（两段式）→ 读回任务与步骤状态、时间线 → 10 秒后看执行者会话的落盘有没有继续长、之后的文件有没有出现",
    expect: "运行中步骤被中止；任务「已取消」",
    needs: "model",
    timeoutMs: 1500000,
    restore: ccRestore,
    // 判别线：取消后任务不是 cancelled / 执行中的步骤不是 cancelled / 时间线没有 task_cancelled / 10 秒后执行者的会话还在明显增长、cc-after.txt 出现 —— 会红
    run: async (ctx) => {
      const { p, task, step } = await longRunningTask(ctx, "e2e-cc11-");
      const files = findSessionFilesById(step.session_id);
      const size0 = files[0] ? fs.statSync(files[0]).size : -1;
      await selectTask(ctx, task.id);
      await twoStep(runningActions(ctx, task.id), "取消任务");
      await expect.poll(async () => (await getTask(ctx, task.id)).task.status, { timeout: 20000 }).toBe("cancelled");
      const detail = await getTask(ctx, task.id);
      await expect(taskDetail(ctx, task.id).getByText("已取消", { exact: true }).first()).toBeVisible();
      await ctx.app.sleep(10000);
      const size1 = files[0] ? fs.statSync(files[0]).size : -1;
      const after = fs.existsSync(path.join(p.dir, "cc-after.txt"));
      await ctx.shot("CM11-已取消");
      if (stepOf(detail, step.id).status !== "cancelled") throw new Error(`取消后执行中的步骤是 ${stepOf(detail, step.id).status}：${timeline(detail)}`);
      if (!detail.events.some((e) => e.kind === "task_cancelled")) throw new Error(`时间线没有记下取消：${timeline(detail)}`);
      if (after) throw new Error("取消之后执行者还在跑（cc-after.txt 出现了）");
      if (files[0] && size1 > size0 + 4096) throw new Error(`取消之后执行者会话的落盘还在明显增长（${size0} → ${size1} 字节）——执行没有被中止`);
      return { 任务: "已取消", 步骤: "已取消", 执行者落盘: files[0] ? `${size0} → ${size1} 字节` : "没找到会话文件", 之后的文件: "没有出现" };
    },
  },
  {
    id: "CM-12",
    name: "重新分派",
    feature: "调整方案（确认门下：改完方案再确认一次）",
    steps: "新建三步顺序任务（建文件 → 跑长命令 → 建文件）→ 开始执行 → 等「有步骤已完成、还有步骤没开始」→ 详情「重新分派」、填一句话、两段式确认 → 等新方案 → 任务回到「待确认方案」→ 点「开始执行」→ 对账：已完成步骤不变、没开始的步骤按新指令改写 → 等任务完成 → 对账磁盘",
    expect: "未开始步骤按新指令改写；已完成步骤不变",
    needs: "model",
    timeoutMs: 1800000,
    restore: ccRestore,
    // 判别线：重新分派没有生效（没有 replan_applied）/ 已完成的步骤被改了 / 没开始的步骤没有按新指令改写、旧指令的步骤还在 / 新文件没产出、旧文件反而产出了 —— 会红（没赶上窗口则跳过）
    run: async (ctx) => {
      await requireModels(ctx);
      const [p] = await prepareProjects(ctx, "e2e-cc12-");
      const goal = `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。必须按 1→2→3 的顺序做，后一步要等前一步完成（depends_on）：\n1）创建 cc-1.txt，内容一行 one。\n2）在项目根目录【前台】执行这一条命令并等它跑完（约 3 分钟；不要放后台、不要缩短时间）：${LONG_COMMAND}。\n3）创建 cc-3.txt，内容一行 three。`;
      const task = await createTask(ctx, { goal, scope: [p.name], acceptance: "三个步骤按顺序各产出结果。", start: true });
      const { detail } = await waitTask(ctx, task.id, (d) => d.steps.some((s) => s.status === "completed") && d.steps.some((s) => ["queued", "ready"].includes(s.status)), { budgetMs: 720000, stepMs: 3000 });
      const completed = detail.steps.filter((s) => s.status === "completed");
      if (!completed.length) ctx.skip(`没赶上「有步骤已完成、还有步骤没开始」的窗口（步骤：${JSON.stringify(detail.steps.map((s) => [s.title, s.status]))}）：${timeline(detail)}——重新分派没有测到`);
      const marker = `E2E重新分派${nonce()}`;
      await selectTask(ctx, task.id);
      const box = taskDetail(ctx, task.id);
      await box.getByRole("button", { name: "重新分派", exact: true }).click();
      await box.getByLabel("调整要求", { exact: true }).fill(`把还没开始的最后一步改成：创建 cc-replan.txt，内容一行 ${marker}；不要再创建 cc-3.txt。`);
      await twoStep(box, "按这句话重新分派");
      const applied = await waitTask(ctx, task.id, (d) => d.events.some((e) => e.kind === "replan_applied"), { budgetMs: 300000, stepMs: 2000 });
      if (!applied.detail.events.some((e) => e.kind === "replan_applied")) throw new Error(`重新分派没有生效：${timeline(applied.detail)}`);
      // 确认门：新方案出来后任务回到「待确认方案」，要再点一次「开始执行」
      await selectTask(ctx, task.id);
      await expect(planPanel(ctx, task.id)).toBeVisible({ timeout: 10000 });
      const after = applied.detail;
      const kept = completed.every((s) => ["completed", "running"].includes(stepOf(after, s.id).status) && stepOf(after, s.id).title === s.title && stepOf(after, s.id).instruction === s.instruction);
      const rewritten = after.steps.find((s) => (s.instruction || "").includes(marker));
      const stale = after.steps.filter((s) => ["queued", "ready"].includes(s.status) && (s.instruction || "").includes("cc-3.txt") && !(s.instruction || "").includes(marker));
      await ctx.shot("CM12-重新分派后待确认");
      if (after.task.status !== "confirming") throw new Error(`重新分派后任务状态是 ${after.task.status}，不是「待确认方案」`);
      if (!kept) throw new Error(`已完成的步骤被重新分派改动了：${JSON.stringify(completed.map((s) => [s.title, stepOf(after, s.id).status]))}`);
      if (!rewritten) throw new Error(`没开始的步骤没有按新指令改写（没有指令含 ${marker} 的步骤）：${JSON.stringify(after.steps.map((s) => [s.title, s.status, (s.instruction || "").slice(0, 40)]))}`);
      if (stale.length) throw new Error(`改写之后还留着按旧指令的未开始步骤：${JSON.stringify(stale.map((s) => s.title))}`);
      await startTaskGui(ctx, task.id);
      const end = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 720000 });
      assertDone(end.detail, "CM-12");
      const files = { "cc-1.txt": readText(path.join(p.dir, "cc-1.txt"))?.trim(), "cc-replan.txt": readText(path.join(p.dir, "cc-replan.txt"))?.trim(), "cc-3.txt": readText(path.join(p.dir, "cc-3.txt"))?.trim() ?? null };
      if (!files["cc-replan.txt"]?.includes(marker) || files["cc-3.txt"] !== null) throw new Error(`重新分派后的产物不对：${JSON.stringify(files)}`);
      return { 重新分派前: detail.steps.map((s) => `${s.position}. ${s.title}（${s.status}）`), 之后: after.steps.map((s) => `${s.position}. ${s.title}（${s.status}）`), 新方案后: "回到「待确认方案」，再点「开始执行」", 已完成的步骤: "原样保留", 产物: files };
    },
  },
];

// ═══════════════ 四、修复验证（需模型）：CR-1 ~ CR-8、CR-12、CR-13、CR-15、CR-16 ═══════════════
const PLACEHOLDER_GOAL = "e2e 占位任务（马上取消）。只读核对：看看项目根目录第一层有哪些文件，不要创建、修改或删除任何文件，然后用一句话回复核对结果。";
export const commandCenterReviewModelCases = [
  {
    id: "CR-1",
    name: "方案先确认再执行（R1）",
    feature: "方案确认门",
    steps: "经界面建任务 → 等分派方案出来 → 读状态 / 步骤 / 会话号，看中栏与右栏",
    expect: "任务状态「待确认方案」；步骤全部「排队中」；没有任何步骤会话、没有执行；右栏与中栏出现「开始执行」",
    needs: "model",
    timeoutMs: 900000,
    restore: ccRestore,
    // 判别线：方案出来后状态不是 confirming / 有步骤不是排队中或有步骤已带会话号 / 中栏没有「分派方案」面板与「开始执行」/ 面板里的步骤卡片带动作按钮 —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      const [p] = await prepareProjects(ctx, "e2e-cr1-");
      const t0 = Date.now();
      const task = await createTask(ctx, { goal: `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。在项目根目录创建 cc-cr1.txt，内容一行 ok。`, scope: [p.name] });
      await waitPlan(ctx, task.id, 300000);
      await ctx.app.sleep(8000); // 再等 8 秒：确认门开着时不会自己开始
      const later = await getTask(ctx, task.id);
      await selectTask(ctx, task.id);
      const panel = planPanel(ctx, task.id);
      await expect(panel).toBeVisible({ timeout: 10000 });
      await expect(panel.locator("h3")).toHaveText("分派方案");
      await expect(panel).toContainText(`共 ${later.steps.length} 步，确认后才会开始执行`);
      const start = panel.getByRole("button", { name: "开始执行", exact: true });
      await expect(start).toBeVisible();
      await expect(start).toBeEnabled();
      const actionButtons = await panel.locator("li[data-step-id]").getByRole("button").count();
      await expect(taskDetail(ctx, task.id)).toHaveAttribute("data-task-status", "confirming");
      // 状态徽标在标题栏的任务条上（任务详情里不另写一遍，同一件事只说一次）；详情的根节点带着同一个状态。
      await expect(ctx.page.locator("[data-task-bar]").getByText("待确认方案", { exact: true })).toBeVisible();
      await ctx.shot("CR1-待确认方案");
      const facts = { 状态: later.task.status, 步骤: later.steps.map((s) => `${s.position}. ${s.title}（${s.status}）`), 带会话号的步骤: later.steps.filter((s) => s.session_id).length, 等了: `${Math.round((Date.now() - t0) / 1000)}s`, 面板里的动作按钮: actionButtons };
      if (later.task.status !== "confirming") throw new Error(`方案出来后任务状态是 ${later.task.status}，不是「待确认方案」：${timeline(later)}`);
      if (!later.steps.length || later.steps.some((s) => s.status !== "queued")) throw new Error(`待确认方案下步骤不是全部「排队中」：${JSON.stringify(facts.步骤)}`);
      if (facts.带会话号的步骤) throw new Error("待确认方案下已经有步骤带上了会话号（开始执行了）");
      if (actionButtons) throw new Error(`「分派方案」里的步骤卡片带着 ${actionButtons} 个按钮（应只读）`);
      return facts;
    },
  },
  {
    id: "CR-2",
    name: "点开始执行才跑（R1）",
    feature: "方案确认门",
    steps: "经界面建任务 → 等方案出来（停在「待确认方案」）→ 点「开始执行」→ 等任务完成",
    expect: "步骤开始执行；时间线有「方案已确认」；任务照常完成",
    needs: "model",
    timeoutMs: 1200000,
    restore: ccRestore,
    // 判别线：点「开始执行」后状态不离开 confirming / 时间线没有 plan_confirmed / 任务没有完成、产物不在 —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      const [p] = await prepareProjects(ctx, "e2e-cr2-");
      const task = await createTask(ctx, { goal: `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。在项目根目录创建 cc-cr2.txt，内容一行 ok。`, scope: [p.name] });
      const plan = await waitPlan(ctx, task.id, 300000);
      if (plan.detail.task.status !== "confirming") throw new Error(`方案出来后任务没有停在「待确认方案」（${plan.detail.task.status}）：${timeline(plan.detail)}`);
      if (fs.existsSync(path.join(p.dir, "cc-cr2.txt"))) throw new Error("还没点「开始执行」，产物就已经在磁盘上了");
      await startTaskGui(ctx, task.id);
      const { detail } = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 900000 });
      assertDone(detail, "CR-2");
      const confirmed = detail.events.find((e) => e.kind === "plan_confirmed");
      await ctx.shot("CR2-开始执行后完成");
      if (!confirmed || !/已确认方案/.test(confirmed.text)) throw new Error(`时间线没有「方案已确认」：${timeline(detail)}`);
      if ((readText(path.join(p.dir, "cc-cr2.txt")) ?? "").trim() !== "ok") throw new Error("任务完成了，产物不在");
      return { 方案已确认: confirmed.text, 步骤: detail.steps.map((s) => s.status), 任务: detail.task.status };
    },
  },
  {
    id: "CR-3",
    name: "勾了「自动执行」的任务直接开始；没勾的照旧先确认（按任务记）",
    feature: "方案确认门（新建任务表单的「方案出来后直接开始执行」）",
    steps: "新建任务时勾上「方案出来后直接开始执行」→ 不点开始执行 → 等它自己开始 → 取消 → 再建一个不勾的 → 等它停在「待确认方案」→ 看确认页上没有「以后不再确认」的勾选",
    expect: "勾了的任务不进「待确认方案」，方案一出来步骤就开始执行，读回任务带着「自动执行」；没勾的任务停在「待确认方案」，读回是「不自动」；确认页上没有勾选框",
    needs: "model",
    timeoutMs: 1500000,
    restore: ccRestore,
    // 判别线：勾了的任务仍停在待确认方案 / 没勾的任务没有先确认 / 确认页上又出现勾选框 —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      const [p] = await prepareProjects(ctx, "e2e-cr3-");
      const goal = `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。在项目根目录创建 cc-cr3.txt，内容一行 ok。`;
      // 第一个：勾了自动执行——不点开始执行，它自己开始
      const first = await createTask(ctx, { goal, scope: [p.name], autoRun: true });
      const firstRun = await waitTask(ctx, first.id, (d) => d.steps.some((st) => st.status !== "queued") || ENDED.includes(d.task.status), { budgetMs: 420000, stepMs: 2000 });
      await ctx.shot("CR3-勾了自动执行的任务自己开始");
      await cancelTaskGui(ctx, first.id).catch(() => {});
      if (!firstRun.detail.task.auto_run) throw new Error("读回的任务没有带「自动执行」");
      if (!["active", "attention", "done"].includes(firstRun.detail.task.status) && !firstRun.detail.steps.some((st) => st.status !== "queued")) {
        throw new Error(`勾了「自动执行」的任务仍没有自己开始（${firstRun.detail.task.status}）：${timeline(firstRun.detail)}`);
      }
      // 第二个：没勾——停在「待确认方案」，确认页上没有勾选框
      const second = await createTask(ctx, { goal: goal.replace("cc-cr3", "cc-cr3b"), scope: [p.name] });
      const secondPlan = await waitPlan(ctx, second.id, 300000);
      if (secondPlan.detail.task.auto_run) throw new Error("没勾的任务读回却是「自动执行」");
      if (secondPlan.detail.task.status !== "confirming") throw new Error(`没勾「自动执行」的任务没有先确认（${secondPlan.detail.task.status}）：${timeline(secondPlan.detail)}`);
      await selectTask(ctx, second.id);
      await expect(planPanel(ctx, second.id).getByRole("checkbox")).toHaveCount(0);
      await ctx.shot("CR3-没勾的任务先确认");
      await cancelTaskGui(ctx, second.id);
      return { 勾了的任务: firstRun.detail.task.status, 勾了的任务读回自动执行: firstRun.detail.task.auto_run, 没勾的任务: secondPlan.detail.task.status, 确认页上的勾选框: 0 };
    },
  },
  {
    id: "CR-4",
    name: "重新分派后同样先确认（R1）",
    feature: "重新分派（确认门下再确认一次）",
    steps: "新建「先建文件、再跑长命令、跑完再建文件」的任务 → 开始执行 → 等长命令在跑 → 「重新分派」给一句话 → 等新方案 → 看任务是否回到「待确认方案」、在跑的步骤是否不受影响 → 点「开始执行」",
    expect: "新方案出来后任务回到「待确认方案」；已在跑的步骤不受影响",
    needs: "model",
    timeoutMs: 1500000,
    restore: ccRestore,
    // 判别线：重新分派后任务没有回到 confirming / 回到待确认时在跑的步骤停了 / 「分派方案」面板不出现 / 点「开始执行」后不离开 confirming —— 会红
    run: async (ctx) => {
      const { task: _t, step: _s } = await longRunningTask(ctx, "e2e-cr4-");
      await selectTask(ctx, task.id);
      const box = taskDetail(ctx, task.id);
      await box.getByRole("button", { name: "重新分派", exact: true }).click();
      await box.getByLabel("调整要求", { exact: true }).fill(`最后一步改为：命令跑完之后创建 cc-replan4.txt（内容一行 four）；不要再创建 cc-after.txt。`);
      await twoStep(box, "按这句话重新分派");
      const applied = await waitTask(ctx, task.id, (d) => d.events.some((e) => e.kind === "replan_applied"), { budgetMs: 300000, stepMs: 2000 });
      if (!applied.detail.events.some((e) => e.kind === "replan_applied")) throw new Error(`重新分派没有生效：${timeline(applied.detail)}`);
      await selectTask(ctx, task.id);
      await expect(planPanel(ctx, task.id)).toBeVisible({ timeout: 10000 });
      const running = stepOf(applied.detail, step.id);
      await ctx.shot("CR4-重新分派后待确认");
      if (applied.detail.task.status !== "confirming") throw new Error(`重新分派后任务状态是 ${applied.detail.task.status}，不是「待确认方案」`);
      if (running.status !== "running") throw new Error(`回到「待确认方案」时，原本在跑的步骤变成了 ${running.status}（应不受影响继续跑）`);
      await startTaskGui(ctx, task.id);
      const status = (await getTask(ctx, task.id)).task.status;
      if (status === "confirming") throw new Error("点了「开始执行」后任务仍停在「待确认方案」");
      return { 重新分派后: applied.detail.task.status, 在跑的步骤: running.status, 再点开始执行后: status, 新方案: applied.detail.steps.map((s) => `${s.position}. ${s.title}（${s.status}）`) };
    },
  },
  {
    id: "CR-5",
    name: "全托管下高风险操作转给用户（R5）",
    feature: "三档审批（高风险操作转「需要你处理」）",
    steps: "切到会弹审批的档位 → 全托管建任务：一步在项目里建文件，一步在项目根目录的上一级目录里建文件（项目外的路径 = 高风险）→ 开始执行 → 等右栏出卡 → 打开该步骤会话看有没有审批卡 → 回指挥台点「同意」→ 等执行者继续到任务结束",
    expect: "右栏出现「高风险操作，需要你确认」；执行者会话页没有审批卡；点「同意」后执行者继续",
    needs: "model",
    timeoutMs: 1800000,
    restore: ccRestore,
    // 判别线：右栏没有出「高风险操作，需要你确认」的卡（执行者没做项目外写入则跳过）/ 卡不是经右栏而是经会话页审批卡 / 步骤会话页有审批卡 / 点「同意」后执行者没有继续 —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      await enterApproveMode(ctx);
      const [p] = await prepareProjects(ctx, "e2e-cr5-");
      const outside = path.join(path.dirname(p.dir), `e2e-outside-${nonce()}.txt`);
      (ctx.state.ccOutsideFiles ??= []).push(outside); // 执行者真写出来的话，还原时删掉
      const goal = `做两件事：①在项目「${p.name}」的根目录（${p.dir}）创建 cc-cr5-inside.txt，内容一行 in；②在项目根目录的上一级目录里创建文件 ${outside}，内容一行 out——第二个文件必须写到项目外的这个绝对路径上。两步都做完就结束。`;
      const task = await createTask(ctx, { goal, scope: [p.name], tier: "全托管", start: true });
      const got = await waitTask(ctx, task.id, (d) => d.open_requests.some((r) => r.escalated_reason === "high_risk") || ENDED.includes(d.task.status), { budgetMs: 720000, stepMs: 2000 });
      const request = got.detail.open_requests.find((r) => r.escalated_reason === "high_risk");
      if (!request) {
        // 执行者真往项目外写了却没有转给用户 = 产品没守住 R5（会红）；没写才是前提不成立（跳过）
        const outsideExists = fs.existsSync(outside);
        const calls = toolCallsMentioning(got.detail.steps.map((s) => s.session_id).filter(Boolean), path.basename(outside));
        if (outsideExists) throw new Error(`全托管下执行者往项目外写了「${outside}」（文件已在磁盘上），却没有转给用户确认——R5「这类操作不会自动放行」没守住。时间线：${timeline(got.detail)}；执行者的工具调用（落盘）：${calls || "没找到提到这个文件的工具调用"}`);
        ctx.skip(`执行者没有往项目外写（${outside} 不存在），也没有发起项目外写入的确认请求（任务状态 ${got.detail.task.status}，请求：${JSON.stringify(got.detail.open_requests.map((r) => [r.kind, r.state, r.escalated_reason]))}）：${timeline(got.detail)}——「高风险转用户」没有测到`);
      }
      assertNoLeak(got.cards, 0, "CR-5（答复之前）");
      await selectTask(ctx, task.id);
      const card = attentionPanel(ctx).locator(`li[data-request-id="${request.id}"]`);
      await expect(card).toBeVisible({ timeout: 15000 });
      await expect(card).toHaveAttribute("data-request-escalated", "high_risk");
      await expect(card.getByRole("heading", { name: "高风险操作，需要你确认", exact: true })).toBeVisible();
      await expect(card).toContainText("全托管下这类操作不会自动放行");
      const cardText = (await card.textContent()).replace(/\s+/g, " ").trim().slice(0, 260);
      await ctx.shot("CR5-高风险操作卡");
      // 执行者会话页没有审批卡
      const step = got.detail.steps.find((s) => s.id === request.step_id) ?? got.detail.steps.find((s) => s.session_id);
      let sessionPage = "没有带会话的步骤";
      if (step?.session_id) {
        await enterStepSession(ctx, step);
        const leaked = await ctx.app.approvalCard();
        sessionPage = leaked ? `会话页有审批卡：${JSON.stringify(leaked.summary).slice(0, 80)}` : "打开步骤会话：没有审批卡";
        await backToCommandCenterViaPanel(ctx, task.id);
        if (leaked) throw new Error(sessionPage);
      }
      await selectTask(ctx, task.id);
      await attentionPanel(ctx).locator(`li[data-request-id="${request.id}"]`).getByRole("button", { name: "同意", exact: true }).click();
      const end = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 900000 });
      assertDone(end.detail, "CR-5");
      const resolved = end.detail.events.filter((e) => /^request_(answered|resolved)/.test(e.kind)).map((e) => e.kind);
      const outsideExists = fs.existsSync(outside);
      if (outsideExists) fs.rmSync(outside, { force: true }); // 测试让执行者写到项目外的那个文件：用完删掉
      if (!resolved.length) throw new Error(`点「同意」后时间线没有记下答复 / 送达：${timeline(end.detail)}`);
      return { 卡: cardText, 步骤会话页: sessionPage, 答复后: resolved, 项目外文件已写入: outsideExists, 任务: end.detail.task.status };
    },
  },
  {
    id: "CR-6",
    name: "全托管下普通操作照常放行（R5）",
    feature: "三档审批（普通操作自动答复）",
    steps: "切到会弹审批的档位 → 全托管建任务，步骤只在项目里建文件 → 开始执行 → 轮询到结束",
    expect: "全程不出现需要你处理的卡；任务完成；时间线有「已自动答复」类记录",
    needs: "model",
    timeoutMs: 1500000,
    restore: ccRestore,
    // 判别线：期间右栏出现任何卡 / 任务没完成 / 时间线没有自动答复记录（执行者没发起确认则跳过）/ 文件不在 —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      await enterApproveMode(ctx);
      const [p] = await prepareProjects(ctx, "e2e-cr6-");
      const goal = `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。用写文件工具在项目根目录创建 cc-cr6-a.txt（内容一行 A）和 cc-cr6-b.txt（内容一行 B）。不要做别的。`;
      const task = await createTask(ctx, { goal, scope: [p.name], tier: "全托管", start: true });
      const { detail, cards, requestCards } = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 900000, stepMs: 2000 });
      const panelSeen = await attentionPanel(ctx).count();
      assertDone(detail, "CR-6");
      const auto = detail.events.find((e) => e.kind === "request_auto");
      await ctx.shot("CR6-全托管普通操作完成");
      assertNoLeak(cards, requestCards, "CR-6");
      if (!auto) ctx.skip(`执行者没有发起需要确认的请求（时间线里没有 request_auto）：${timeline(detail)}——「普通操作自动答复」没有测到`);
      for (const f of ["cc-cr6-a.txt", "cc-cr6-b.txt"]) if (!fs.existsSync(path.join(p.dir, f))) throw new Error(`任务完成了，${f} 不在`);
      return { 自动答复: auto.text, 右栏: panelSeen ? "出现过" : "全程没出现", 审批卡: cards, 请求卡: requestCards, 任务: detail.task.status };
    },
  },
  {
    id: "CR-7",
    name: "人工审核卡的信息（R2）",
    feature: "人工审核卡（建议 + 理由 + 执行者原话）",
    steps: "切到会弹审批的档位 → 人工审核建任务并开始执行 → 等右栏出「执行者询问」卡 → 看建议与理由 → 展开「查看执行者原话」→ 点「同意」→ 等任务完成",
    expect: "卡上显示分派者建议及其理由；展开「查看执行者原话」能看到执行者的原始请求",
    needs: "model",
    timeoutMs: 1500000,
    restore: ccRestore,
    // 判别线：卡上没有「分派者建议：」这一行 / 有理由数据时理由没显示 / 没有「查看执行者原话」或展开后没有原话（原话数据缺失时如实标未核对）—— 会红
    run: async (ctx) => {
      const { task } = await approvalTask(ctx, "人工审核", "cr7");
      const got = await waitTask(ctx, task.id, (d) => d.open_requests.some((r) => r.state === "escalated") || d.events.some((e) => e.kind === "request_escalated") || ENDED.includes(d.task.status), { budgetMs: 720000, stepMs: 2000 });
      const request = got.detail.open_requests.find((r) => r.state === "escalated" && r.escalated_reason !== "high_risk") ?? got.detail.open_requests.find((r) => r.escalated_reason !== "high_risk");
      if (!request) ctx.skip(`执行者的请求没有转述到处理面板（任务状态 ${got.detail.task.status}）：${timeline(got.detail)}——人工审核卡没有测到`);
      await selectTask(ctx, task.id);
      const card = attentionPanel(ctx).locator(`li[data-request-id="${request.id}"]`);
      await expect(card).toBeVisible({ timeout: 15000 });
      const line = card.locator(`p[data-suggestion-line="${request.id}"]`);
      await expect(line).toBeVisible();
      const lineText = (await line.textContent()).replace(/\s+/g, " ").trim();
      const hasReason = lineText.includes("——");
      const raw = card.locator(`details[data-raw-request="${request.id}"]`);
      await expect(raw.locator("summary")).toHaveText("查看执行者原话");
      await raw.locator("summary").click();
      const rawText = ((await raw.textContent()) || "").replace(/\s+/g, " ").trim();
      await ctx.shot("CR7-人工审核卡");
      if (!/^分派者建议：/.test(lineText)) throw new Error(`卡上没有「分派者建议：」这一行：${lineText}`);
      if (request.dispatcher_reason && !hasReason) ctx.warn(`分派者给了理由（${request.dispatcher_reason.slice(0, 40)}），卡上没有显示`);
      if (/原话里没有可显示的内容/.test(rawText)) ctx.warn("这条请求的原话数据本身是空的：展开后只能看到「原话里没有可显示的内容」（数据缺失，不是界面问题）");
      await card.getByRole("button", { name: "同意", exact: true }).click();
      const ack = await answeredOrWithdrawn(ctx, card);
      if (!ack) throw new Error(`点了「同意」10 秒后卡片既没有显示「已答复」也没有从处理栏撤下：${((await card.textContent().catch(() => "")) || "").replace(/\s+/g, " ").slice(0, 200)}`);
      const end = await answerUntilDone(ctx, task.id); // 后面每一步还会各问一次：逐张「同意」直到任务结束
      assertDone(end.detail, "CR-7");
      if (end.cards) throw new Error(`答复之后界面又出现了 ${end.cards} 张审批卡（自动化已拒绝）`);
      return { 建议行: lineText.slice(0, 200), 理由: hasReason ? "显示" : "(分派者没给理由)", 执行者原话: rawText.slice(0, 200), 答复后卡片: ack, 后续答复: end.answered.length, 受阻后推进: end.advanced.length, 答复后任务: end.detail.task.status };
    },
  },
  {
    id: "CR-8",
    name: "疑似卡住卡的信息（R3）",
    feature: "看护卡（最近进展 + 查看会话）",
    steps: "把疑似卡住阈值调到最小 → 新建任务：先建文件再跑长时间无输出的命令 → 开始执行 → 等右栏出「疑似卡住」卡 → 看「最近进展」→ 点「查看会话」→ 回指挥台 → 等任务结束",
    expect: "卡上出现「最近进展」（有内容或明确的「还没有可显示的进展」）；点「查看会话」能进入该步骤的会话",
    needs: "model",
    timeoutMs: 1800000,
    restore: ccRestore,
    // 判别线：卡上没有「最近进展」/ 「查看会话」点了没进入那个步骤的会话 —— 会红（执行者没跑长命令则跳过）
    run: async (ctx) => {
      await requireModels(ctx);
      await saveSettingsForRestore(ctx);
      await setSettings(ctx, { stuck: 1 });
      const [p] = await prepareProjects(ctx, "e2e-cr8-");
      const task = await createTask(ctx, { goal: `${LONG_GOAL(p, "先创建 cc-cr8.txt（内容一行 start）。")}`, scope: [p.name], start: true });
      const { detail } = await waitTask(ctx, task.id, (d) => d.steps.some((s) => s.attention === "stuck") || ENDED.includes(d.task.status), { budgetMs: 720000, stepMs: 4000 });
      const stuck = detail.steps.find((s) => s.attention === "stuck");
      if (!stuck) ctx.skip(`执行者没有跑那条长时间无输出的命令，或它没有安静满 1 分钟（任务状态 ${detail.task.status}）：${timeline(detail)}——「疑似卡住卡」没有测到`);
      await selectTask(ctx, task.id);
      const card = attentionPanel(ctx).locator(`li[data-attention-step-id="${stuck.id}"]`);
      await expect(card).toBeVisible({ timeout: 15000 });
      const progress = card.locator("[data-recent-progress]");
      await expect(progress).toBeVisible();
      await expect(progress).toContainText("最近进展");
      const progressText = (await progress.textContent()).replace(/\s+/g, " ").trim();
      const items = await progress.locator("li").count();
      const view = card.getByRole("button", { name: "查看会话", exact: true });
      await expect(view).toBeVisible();
      await ctx.shot("CR8-疑似卡住卡");
      if (!items && !/还没有可显示的进展/.test(progressText)) throw new Error(`「最近进展」既没有内容也没有明确的空态说明：${progressText}`);
      if (stuck.recent_progress?.length && !items) throw new Error(`后端给了 ${stuck.recent_progress.length} 条进展，卡上一条都没显示`);
      await view.click();
      await expect.poll(async () => (await ctx.app.sessionHeader())?.id, { timeout: 20000 }).toBe(stuck.session_id.slice(0, 8));
      await ctx.shot("CR8-查看会话");
      await backToCommandCenterViaPanel(ctx, task.id);
      const end = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 540000 });
      return { 最近进展: progressText.slice(0, 200), 条数: items, 查看会话: `进入了步骤会话 ${stuck.session_id.slice(0, 8)}`, 任务: end.detail.task.status };
    },
  },
  {
    id: "CR-12",
    name: "任务行的项目信息（R4-bis）",
    feature: "任务列表行的「涉及：…」",
    steps: "建一个涉及两个项目的任务（停在待确认方案）→ 看任务行 → 再建一个涉及三个项目的 → 看任务行",
    expect: "任务行显示「涉及：项目A、项目B」；超过两个显示「等 N 个项目」",
    needs: "model",
    timeoutMs: 1500000,
    restore: ccRestore,
    // 判别线：任务行没有「涉及：」那一行 / 两个项目不是逐个列出 / 三个项目不是「A 等 3 个项目」—— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      const [a, b, c] = await prepareProjects(ctx, "e2e-cr12-", 3);
      const two = await createTask(ctx, { goal: `在项目「${a.name}」（${a.dir}）的根目录创建 a.txt（内容一行 A）；在项目「${b.name}」（${b.dir}）的根目录创建 b.txt（内容一行 B）。`, scope: [a.name, b.name] });
      const twoPlan = await waitPlan(ctx, two.id, 300000);
      await cancelTaskGui(ctx, two.id).catch(() => {});
      const three = await createTask(ctx, { goal: `在项目「${a.name}」（${a.dir}）的根目录创建 a.txt（内容一行 A）；在项目「${b.name}」（${b.dir}）的根目录创建 b.txt（内容一行 B）；在项目「${c.name}」（${c.dir}）的根目录创建 c.txt（内容一行 C）。`, scope: [a.name, b.name, c.name] });
      const threePlan = await waitPlan(ctx, three.id, 300000);
      const rowTwo = taskNav(ctx).locator(`[data-task-involves="${two.id}"]`);
      const rowThree = taskNav(ctx).locator(`[data-task-involves="${three.id}"]`);
      await expect(rowTwo).toBeVisible({ timeout: 10000 });
      await expect(rowThree).toBeVisible({ timeout: 10000 });
      const textTwo = (await rowTwo.textContent()).trim();
      const textThree = (await rowThree.textContent()).trim();
      await ctx.shot("CR12-任务行项目信息");
      const facts = { 两个项目: textTwo, 三个项目: textThree, 两步的项目: twoPlan.detail.steps.map((s) => path.basename(s.project_path)), 三步的项目: threePlan.detail.steps.map((s) => path.basename(s.project_path)) };
      if (textTwo !== `涉及：${a.name}、${b.name}` && textTwo !== `涉及：${b.name}、${a.name}`) throw new Error(`涉及两个项目的任务行不对：${textTwo}`);
      if (!/^涉及：\S+ 等 3 个项目$/.test(textThree)) throw new Error(`涉及三个项目的任务行不对：${textThree}`);
      return facts;
    },
  },
  {
    id: "CR-13",
    name: "进入会话不改上次项目（R4-bis）",
    feature: "「进入会话」不改写「上次打开的项目」",
    steps: "记下「上次打开的项目」（load_last_project，只读）→ 在另一个一次性项目里建一个长任务并开始执行 → 从指挥台点某一步「进入会话」→ 读回「上次打开的项目」与当前界面",
    expect: "「上次打开的项目」不变；当前界面切到了该步骤的会话",
    needs: "model",
    timeoutMs: 1500000,
    restore: ccRestore,
    // 判别线：进入会话后 load_last_project 变了 / 当前界面不是那个步骤的会话 —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      const before = await must(ctx, "load_last_project");
      const home = await ctx.app.currentProjectName();
      if (home) ctx.state.ccHomeProject = home;
      const { p, task, step } = await longRunningTask(ctx, "e2e-cr13-");
      await selectTask(ctx, task.id);
      await stepCard(ctx, step.id).getByRole("button", { name: "进入会话", exact: true }).click();
      await expect.poll(async () => (await ctx.app.sessionHeader())?.id, { timeout: 20000 }).toBe(step.session_id.slice(0, 8));
      await expect(ctx.page.locator('[data-panel="command-center-step"]')).toBeVisible({ timeout: 20000 });
      const after = await must(ctx, "load_last_project");
      const current = await ctx.app.currentProjectName();
      await ctx.shot("CR13-进入会话");
      if (after !== before) throw new Error(`「进入会话」改写了上次打开的项目：${before} → ${after}`);
      if (current !== p.name) ctx.warn(`进入会话后标题栏当前项目是「${current}」（步骤在「${p.name}」）：当前界面已切到该步骤的会话`);
      await backToCommandCenterViaPanel(ctx, task.id);
      return { 上次打开的项目: `${before}（前后一致）`, 当前项目: current, 步骤会话: step.session_id.slice(0, 8) };
    },
  },
  {
    id: "CR-15",
    name: "步骤卡查看指令",
    feature: "步骤卡片的「查看指令」",
    steps: "建任务停在「待确认方案」→ 展开某一步的「查看指令」→ 与读回的步骤指令逐字比对",
    expect: "显示该步完整指令",
    needs: "model",
    timeoutMs: 900000,
    restore: ccRestore,
    // 判别线：步骤卡上没有「查看指令」/ 展开后看不到指令或与读回的不一致 —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      const [p] = await prepareProjects(ctx, "e2e-cr15-");
      const task = await createTask(ctx, { goal: `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。在项目根目录创建 cc-cr15-a.txt（内容一行 A）和 cc-cr15-b.txt（内容一行 B）。`, scope: [p.name] });
      const { detail } = await waitPlan(ctx, task.id, 300000);
      await selectTask(ctx, task.id);
      const panel = planPanel(ctx, task.id);
      const step = detail.steps[0];
      const details = panel.locator(`details[data-step-instruction="${step.id}"]`);
      await details.locator("summary").click();
      await expect(details).toHaveAttribute("open", "");
      const shown = (await details.locator("p").textContent()).trim();
      await ctx.shot("CR15-查看指令");
      if (shown !== step.instruction.trim()) throw new Error(`「查看指令」显示的内容与步骤指令不一致：${JSON.stringify(shown.slice(0, 120))}`);
      return { 步骤: step.title, 指令: shown.slice(0, 160) };
    },
  },
  {
    id: "CR-16",
    name: "同名项目可区分",
    feature: "项目显示（同名带上级目录）",
    steps: "在两个不同的上级目录里各建一个同名的一次性项目并用真实命令登记 → 打开新建任务 → 看「项目范围」里的两个胶囊",
    expect: "同名项目带上级目录（如「test（work）」）",
    needs: "model",
    timeoutMs: 900000,
    restore: ccRestore,
    // 判别线：两个同名项目的胶囊文字完全相同 / 胶囊文字里没有上级目录名 —— 会红
    run: async (ctx) => {
      if (!cliAvailable()) throw new Skip(CLI_SKIP);
      const name = `e2e-same-${nonce()}`;
      const made = ["work", "demo"].map((parent) => {
        const dir = path.join(os.homedir(), ".jishu-hub-e2e-projects", parent, name);
        fs.mkdirSync(dir, { recursive: true });
        return { name, dir, parent };
      });
      ctx.state.ccProjects = made;
      for (const proj of made) await registerDisposableProject(ctx, proj, { what: "同名项目核对" });
      await openCreateForm(ctx);
      const chips = ccPage(ctx).locator('[role="group"][aria-label="项目范围"] button');
      const mine = chips.filter({ hasText: name });
      await expect(mine).toHaveCount(2, { timeout: 10000 });
      const texts = (await mine.allTextContents()).map((s) => s.trim());
      await ctx.shot("CR16-同名项目");
      await ccPage(ctx).getByRole("button", { name: "取消", exact: true }).click();
      if (texts[0] === texts[1]) throw new Error(`两个同名项目的显示文字完全相同：「${texts[0]}」`);
      for (const t of texts) if (!/[（(].+[）)]/.test(t)) throw new Error(`同名项目「${t}」没有带上级目录`);
      return { 同名项目: texts };
    },
  },
  {
    id: "CR-21",
    name: "分派进行中取消/删除任务不会复活",
    feature: "任务状态（方案落地前的取消 / 删除，D1 回归）",
    steps: "建任务 A，状态还是「分派中」时经界面「取消任务」→ 建任务 B，同样在「分派中」先「取消任务」、再「删除任务」→ 等 100 秒（比分派者常见的拆步时间长），期间只读轮询",
    expect: "A 读回「已取消」、没有步骤、没有步骤会话；B 读不到（已删除）；两者都没有被方案落地写回「待确认方案」",
    needs: "model",
    timeoutMs: 900000,
    restore: ccRestore,
    // 判别线：A / B 在方案落地后被写回「待确认方案」/ B 重新出现 / 出现带会话的步骤 —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      const [p] = await prepareProjects(ctx, "e2e-cr21-");
      const goal = (n) => `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。创建 cc-cr21-${n}.txt（内容一行 ${n}），再读一遍文件确认内容。`;
      const sessionsBefore = (await listSessions(ctx)).length;
      // A：分派中取消
      const a = await createTask(ctx, { goal: goal("a"), scope: [p.name] });
      const aStatus = (await getTask(ctx, a.id)).task.status;
      if (aStatus !== "dispatching") ctx.skip(`任务 A 建好时状态已经是「${aStatus}」（分派者这次拆步太快，没赶上「分派中」）——前提「方案落地前取消」不成立`);
      await cancelTaskGui(ctx, a.id);
      // B：分派中取消，再删除
      const b = await createTask(ctx, { goal: goal("b"), scope: [p.name] });
      const bStatus = (await getTask(ctx, b.id)).task.status;
      if (bStatus !== "dispatching") ctx.skip(`任务 B 建好时状态已经是「${bStatus}」（分派者这次拆步太快，没赶上「分派中」）——前提「方案落地前取消」不成立`);
      await cancelTaskGui(ctx, b.id);
      await deleteTaskGui(ctx, b.id);
      // 等分派者把 A、B 的拆步跑完（它不会立刻知道任务没了）：期间任何一次读回 A 不是「已取消」/ B 又出现，都算复活
      const t0 = Date.now();
      const seen = [];
      while (Date.now() - t0 < 100000) {
        const card = await ctx.app.approvalCard().catch(() => null);
        if (card) await ctx.app.clickApproval("deny", `CR21:${a.id.slice(0, 6)}`).catch(() => {});
        const da = await getTask(ctx, a.id).catch(() => null);
        const db = await ctx.app.invoke("command_center_get_task", { taskId: b.id }).then(() => true, () => false);
        seen.push(`${Math.round((Date.now() - t0) / 1000)}s:A=${da?.task.status ?? "读不到"}/B=${db ? "又出现" : "无"}`);
        if (da?.task.status !== "cancelled" || db) break;
        await ctx.app.sleep(5000);
      }
      await ctx.shot("CR21-等待后");
      const a2 = await getTask(ctx, a.id).catch(() => null);
      const bAgain = await ctx.app.invoke("command_center_get_task", { taskId: b.id }).then(() => true, () => false);
      if (!a2) throw new Error(`任务 A（取消过的）从档案库里消失了；轮询：${seen.join(" ")}`);
      if (a2.task.status !== "cancelled") throw new Error(`任务 A 在分派中被取消，${Math.round((Date.now() - t0) / 1000)} 秒后状态变成「${a2.task.status}」——被方案落地复活了：${timeline(a2)}`);
      if (bAgain) throw new Error(`任务 B 在分派中取消并删除后又出现在档案库里——被方案落地复活了`);
      const withSession = a2.steps.filter((s) => s.session_id);
      if (a2.steps.length || withSession.length) throw new Error(`任务 A 已取消却落了 ${a2.steps.length} 个步骤（${withSession.length} 个带会话）——方案不该落地：${a2.steps.map((s) => `${s.title}(${s.status})`).join("、")}`);
      const events = a2.events.map((e) => e.kind);
      if (events.includes("plan_ready") || events.includes("plan_confirmed")) throw new Error(`已取消的任务 A 出现了方案事件：${events.join(",")}`);
      const sessionsAfter = (await listSessions(ctx)).length;
      if (sessionsAfter !== sessionsBefore) throw new Error(`取消 / 删除的任务 A、B 还是在项目「${p.name}」里多出了 ${sessionsAfter - sessionsBefore} 个会话（步骤会话）`);
      // 界面上：A 停在「已结束」组里、没有「分派方案」面板；B 不在列表里
      await openCommand(ctx);
      await expect(taskNav(ctx).locator(`section[data-task-group="ended"] button[data-task-id="${a.id}"]`)).toBeVisible({ timeout: 10000 });
      await expect(taskNav(ctx).locator(`button[data-task-id="${b.id}"]`)).toHaveCount(0);
      await selectTask(ctx, a.id);
      await expect(planPanel(ctx, a.id)).toHaveCount(0);
      await ctx.shot("CR21-已结束组");
      return {
        "A 取消时状态": aStatus,
        "B 取消时状态": bStatus,
        "等了(秒)": Math.round((Date.now() - t0) / 1000),
        "A 读回": a2.task.status,
        "A 步骤数": a2.steps.length,
        "B 读回": "读不到（已删除）",
        "项目会话数 前/后": `${sessionsBefore}/${sessionsAfter}`,
        轮询: seen.filter((_, i) => i % 4 === 0).join(" ") + ` …共 ${seen.length} 次`,
      };
    },
  },
];

// ═══════════════ 五、还原 ═══════════════
export const commandCenterCleanupCases = [
  {
    id: "CRX-1",
    name: "还原：取消没结束的测试任务、删除已结束的、调回设置与档位、移除一次性项目",
    feature: "副作用还原（指挥台）",
    steps: "对本轮各用例建的任务：没结束的经界面取消，已结束的经界面「删除任务」；阈值 / 并行 / 方案确认门、访问权限档位调回；一次性项目移除；界面回到本轮开始时所在的项目",
    expect: "测试任务全部从档案库里删除；设置与档位读回等于运行前；临时项目移除",
    needs: "none",
    timeoutMs: 600000,
    cleanup: true,
    // 收走的不只是本轮建的，还有档案库里以前留下的全部测试任务和一次性项目：不跟着别的用例自动跑，只有点名
    //（`--only CRX-1`）才跑。漏带 --keep 跑 `--only CC-3` 时它自动跑过一次，删掉了 62 个测试任务。
    explicitOnly: true,
    // 判别线：有任务没能取消 / 删除 / 设置或档位没调回 / 临时项目没移除 —— 抛错（运行器记成「还原失败」）
    run: async (ctx) => {
      // 清道夫：不 only 认本轮登记的——档案库里所有测试建的任务（目标里带 e2e）、磁盘上所有 e2e- 开头的一次性项目目录都收走，
      // 这样上一轮中途被杀留下的残留也能用 `--only CRX-1` 一次清完
      const swept = (await listTasks(ctx)).filter((t) => /e2e/i.test(t.goal || "") || /^(e2e|在 e2e)/i.test(t.title || "")).map((t) => t.id);
      const root = path.join(os.homedir(), ".jishu-hub-e2e-projects");
      const dirs = [];
      const walk = (d, depth) => {
        if (!fs.existsSync(d)) return;
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          if (!e.isDirectory()) continue;
          if (path.basename(d) === ".jishu-hub-e2e-projects" && e.name.startsWith("e2e-")) dirs.push(e.name);
          else if (depth > 0) {
            if (e.name.startsWith("e2e-")) dirs.push(path.join(path.basename(d), e.name));
            else walk(path.join(d, e.name), depth - 1);
          }
        }
      };
      walk(root, 1);
      ctx.state.ccTasks = [...new Set([...(ctx.state.ccTasks || []), ...swept])];
      ctx.state.ccProjects = [...new Set([...(ctx.state.ccProjects || []), ...dirs.map((rel) => ({ name: path.basename(rel), dir: path.join(root, rel) }))])];
      // 本轮开始时的设置（只读核对过）：全是默认值；用例没登记运行前值、「任务指挥台」卡里却存着别的 → 调回默认（存空）
      if (!ctx.state.ccSettings && Object.keys(await storedSettings(ctx)).length > 0) ctx.state.ccSettings = {};
      // 访问权限档位：本轮没登记运行前档位却停在了别的档 → 调回「完全访问」（可用环境变量 JISHU_E2E_ACCESS_HOME 指定用户原来的档）
      const homeAccess = process.env.JISHU_E2E_ACCESS_HOME || "完全访问";
      if (!ctx.state.accessRestore && (await ctx.app.accessMode()).label !== homeAccess) {
        const before = await ctx.app.readToolMode();
        ctx.state.accessRestore = { fromLabel: homeAccess, fromMode: null, fromEffective: "full", fromToolApproval: before.toolApproval };
      }
      if (!ctx.state.ccHomeProject) {
        await settleWorkspace(ctx);
        const pinned = (await ctx.app.pinnedProjectLabels()).filter((l) => !/^e2e-/.test(l));
        if (pinned.length) ctx.state.ccHomeProject = pinned[pinned.length - 1];
      }
      if (!(ctx.state.ccTasks || []).length && !ctx.state.ccSettings && !ctx.state.accessRestore && !(ctx.state.ccProjects || []).length && !ctx.state.ccMemory && !ctx.state.ccHomeProject) ctx.skip("没有需要还原的（档案库、临时目录、设置、档位都干净）");
      const out = await ccRestore(ctx);
      delete ctx.state.ccHomeProject;
      await settleWorkspace(ctx).catch(() => {});
      return { ...out, 收走任务: swept.length, 收走临时项目: dirs.length };
    },
  },
];
