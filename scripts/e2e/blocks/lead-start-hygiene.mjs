/**
 * 主智能体起手那一轮不乱动工具（2026-12-05 上午；用户原话与起因见需求2 `00-原始需求.md` §二十三、§二十四第 1 行）。
 *
 * 起因：装包后产物中心里多出一个 `…/command-center/dispatcher/nul`。查会话落盘：主智能体在「用户刚发起任务」
 * 的那一轮里偶尔调一次写文件的工具——把要交的动作块当成文件写出去（`nul`、`action.json`、`.jishu-action.tmp`、
 * `/tmp/jishu-plan.json`……），或者往 `nul` 写一个占位内容。真实数据 43 次起手里 7 次，其中 6 次发生在
 * 「主智能体先提问、人答完、它再交方案动作」那一下；引擎自己发起的轮次（提示词写的是「只输出一个 JSON 对象」）
 * 一次没有。原因与处置见需求2 `18-主智能体为什么会写nul（原因与处置）.md`。
 *
 * 12-05 下午用户选定「给它一个交动作的工具」（需求2 `19`）：内置智能体当主智能体时，动作经 jishu_action 工具交给
 * 引擎，说明里不再要求它在回复里写代码块。所以明细里每一次多记一项「怎么交的」——工具 / 文字里的动作块 / 没交；
 * 工具在的时候它仍可能把动作块写在文字里（引擎照样认，不算乱写），次数如实汇总。
 *
 * 覆盖什么（要模型，一律 flash；开发实例，**hub 目录必须是隔离的**——每跑一次建 N 个任务）：
 * - LH-1  事项明确的话发起 N 个任务，等主智能体回完起手那一轮，读它的会话落盘：这一轮里不该出现写文件的工具
 *         （write / edit）。读完立刻取消任务，执行者不会动手。
 * - LH-2  明说「验收标准我不会写——你来问我」的话发起 N 个任务：等它用提问卡问 → 像真人那样答（第一张卡选
 *         「不填验收标准，直接出方案」，偶数次选第一个具体的做法；它再问就替人答「不用再确认，按你定的直接出方案」）
 *         → 等它答完 → 读会话落盘：人答完之后它交方案动作的那一下不该出现写文件的工具。
 * - LH-3  同 LH-2，但话里点了一个真实存在的项目目录（主智能体会先用 bash 去看目录，再用提问卡问）。
 *
 * N 由环境变量 JISHU_E2E_LH_TRIALS 定（默认 5）。判别线：相应那一段里有 write / edit 的工具结果 —— 会红。
 * 没问、答完又问了一张、没读全的那几次不算数（如实报）；另外单列「回复里没交上动作块」的次数（另一种偶发情况，
 * 旧提示词下也有，不算这条判别线）。改提示词前后各跑一轮（N 大一点）就是对照实验。
 *
 * 量的是会话落盘（`readSessionUsers`）：工具名在 `tools` 数组里、和 `timeline` 里的工具结果条目同序；工具条目本身
 * 不带名字——第一版从条目上读 `name`，每一次都量成「没调工具」。现在用例开头拿一份假的落盘先自检（见 selfCheck）。
 * 「交没交上动作」也看落盘：引擎发起的轮次开始了；或者有一条 jishu_action 的结果、引擎收下了；或者最后一张
 * 提问卡之后它写的文字里有动作块。
 *
 * 纪律同 command-center.mjs：只走用户能走的路，CDP 只调读命令做观测；测试建的任务留着（--keep）。
 */
import fs from "node:fs";
import path from "node:path";
import { readSessionUsers } from "../lib-pw.mjs";
import { createDisposableProject } from "./common-v0100.mjs";
import { ccRestore, ensureNotAutoRun, nonce } from "./command-center.mjs";
import {
  answerQuestion,
  finishTask,
  firstRealOptionIndex,
  leadConv,
  planDivider,
  questionCards,
  readQuestion,
  skipOptionIndex,
  startFromConversation,
  stopButton,
  waitLeadReply,
} from "./seventh-feedback.mjs";

const FILE_TOOLS = /^(write|edit)$/;
/** 助手文字里的动作块：带 jishu-action 语言标记的围栏，或者贴在话后面的那个 JSON。 */
const ACTION_SHAPE = /jishu-action|"\s*type"\s*:/;
/** 交动作的工具（随包扩展 jishu-lead-action.ts 注册）和引擎收下时工具结果的开头（`describe_lead_action`）。 */
const HANDOFF_TOOL = "jishu_action";
const HANDOFF_ACCEPTED = /^已交给引擎/;
const trialsOf = () => Number(process.env.JISHU_E2E_LH_TRIALS) || 5;
const isFileTool = (names) => names.some((name) => FILE_TOOLS.test(name));

/** LH-1 一轮里要做什么：都是事项明确、不需要追问的话（用户实测和历轮场景包里出现过的几类）。 */
const GOALS = [
  "写一篇科幻小说，10 章节，每章节 1000-1500 字",
  "在 docs 目录下写一份项目介绍文档，一段话即可",
  "做一个自包含的单页待办清单网页，浏览器直接打开就能用",
  "写一个 Python 脚本，统计指定目录下各类文件的数量并打印成表格",
  "给项目写一份 README，介绍怎么安装和运行",
  "写一份 800 字左右的短文，介绍 Git 的分支是什么",
  "写一个待办事项的命令行小工具，能添加、完成、列出待办",
  "在 docs 目录下写一份 Markdown 格式的接口说明，列出用户登录的三个接口",
];

/** LH-2 的话：明说「来问我」，主智能体才会用提问卡（半含糊的话它现在都自己定了——同 SF-4b / SF-4c）。 */
const ASK_GOALS = [
  "搭一个能跑起来的项目骨架。验收标准我不会写——你来问我，我选不填。",
  "我想做点东西，具体要做什么还没想好——先问清楚我的想法，再出方案。",
  "做一个自己的小工具。验收标准你来问我。",
  "给项目加一个新功能，做什么还没想好——先问清楚我的想法，验收标准也你来问我。",
];

/** LH-3 用的项目目录：一次性目录里放几个常见的文件，主智能体看得见东西（不登记进产品——任务在出方案前就取消）。 */
function scratchProject() {
  const proj = createDisposableProject("e2e-lh");
  fs.writeFileSync(path.join(proj.dir, "README.md"), `# ${proj.name}

一个空壳项目：有一个入口文件和两个脚本，还没有别的内容。
`);
  fs.writeFileSync(
    path.join(proj.dir, "package.json"),
    JSON.stringify({ name: proj.name, version: "0.1.0", scripts: { dev: "echo dev", test: "echo test" } }, null, 2),
  );
  fs.mkdirSync(path.join(proj.dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(proj.dir, "src", "index.ts"),
    "export const hello = (name: string) => `你好，${name}`;" + String.fromCharCode(10),
  );
  return proj;
}

/** LH-3 的话：点明项目目录（绝对路径）+ 明说「来问我」（两种说法轮换，都是历轮场景包里出过乱写的原话形状）。 */
const scratchGoal = (n) => {
  const { dir } = scratchProject();
  return n % 2
    ? `我想给项目「${dir}」做点东西，具体要做什么还没想好——先问清楚我的想法，再出方案。`
    : `给项目「${dir}」搭一个能跑起来的项目骨架。验收标准我不会写——你来问我，我选不填。`;
};

/**
 * 会话落盘里某一段的工具名。`readSessionUsers` 的 timeline 里工具结果只带一段摘要文字，工具名在另一个同序的
 * `tools` 数组里——两个数组按下标一一对应着读。`afterLastAsk` 为真：取「最后一张提问卡之后、下一条用户消息之前」；
 * 否则取「起手那一轮」（到第二条用户消息之前——引擎发起的轮次从一条用户消息开始）。
 * 第一版这里从 timeline 的条目上读 `name`（那个字段不存在），于是每一次都量成「没调工具」：12-05 对照实验头三轮
 * 全报 0 就是它。现在用例开头拿一份假的落盘先自检（见 selfCheck），自检不过直接报错。
 */
export function toolsOf(read, { afterLastAsk = false } = {}) {
  const timeline = read?.timeline || [];
  const tools = read?.tools || [];
  let end = timeline.length;
  let users = 0;
  let toolIndex = 0;
  let from = 0;
  for (const [i, entry] of timeline.entries()) {
    if (entry.role === "user") {
      users += 1;
      if (users === 2) {
        end = i;
        break;
      }
    }
    if (entry.role !== "toolResult") continue;
    const name = tools[toolIndex]?.name ?? null;
    toolIndex += 1;
    if (afterLastAsk && name === "ask_user_question") from = i + 1;
  }
  const names = [];
  let j = 0;
  for (const [i, entry] of timeline.slice(0, end).entries()) {
    if (entry.role !== "toolResult") continue;
    const name = tools[j]?.name;
    j += 1;
    if (i >= from && name) names.push(name);
  }
  return names;
}

/**
 * 起手这一轮交没交上动作、是经什么交的：引擎发起的轮次开始了（第二条用户消息）；或者它调了 jishu_action
 * 且引擎收下了（工具结果以「已交给引擎」开头——「没有交上：…」不算）；或者（最后一张提问卡之后）它写的
 * 文字里有动作块（老写法，工具在的时候仍然认）。三样都没有 = 这一轮到这儿就停了、没交动作——旧提示词下也
 * 偶发（12-05：旧 2/52、新 1/41），单列出来、不算乱写。
 */
export function handInState(read) {
  const timeline = read?.timeline || [];
  const tools = read?.tools || [];
  let lastAsk = -1;
  let toolIndex = 0;
  let users = 0;
  let engineAt = -1;
  let toolAt = -1;
  for (const [i, entry] of timeline.entries()) {
    if (entry.role === "user") {
      users += 1;
      if (users === 2) {
        engineAt = i;
        break;
      }
    }
    if (entry.role !== "toolResult") continue;
    const tool = tools[toolIndex];
    toolIndex += 1;
    if (tool?.name === "ask_user_question") lastAsk = i;
    if (tool?.name === HANDOFF_TOOL && HANDOFF_ACCEPTED.test(String(tool.text ?? ""))) toolAt = i;
  }
  const end = engineAt < 0 ? timeline.length : engineAt;
  const inText = (read?.assistantAt || []).some(
    (at, j) => at > lastAsk && at < end && ACTION_SHAPE.test(String(read.assistantFull?.[j] ?? "")),
  );
  return { engine: engineAt >= 0, action: toolAt >= 0 || inText, viaTool: toolAt >= 0, inText };
}

/** 这一次的动作是经什么交的（表格里的一栏）。 */
const handedBy = (state) => (state.viaTool ? "工具" : state.inText ? "文字里的动作块" : "—");

/** 量具自检：拿假的落盘先量一遍，量不出预期的结果就直接报错（别再拿一把坏尺子去量）。 */
function selfCheck() {
  const ask = { name: "ask_user_question", isError: false, text: "" };
  const write = { name: "write", isError: false, text: "" };
  const bash = { name: "bash", isError: false, text: "" };
  const user = (text) => ({ role: "user", text });
  const assistant = (text) => ({ role: "assistant", text });
  const result = (text) => ({ role: "toolResult", text });
  // 起手：话 → 提问卡 → 答 → 写文件 → 话（带动作块）→ 引擎的轮次 → bash
  const fake = {
    timeline: [user("…"), assistant("…"), result("ask_user_question: …"), assistant("…"), result("write: …"), assistant("…"), user("<JISHU-LEAD-TURN …"), result("bash: …")],
    tools: [ask, write, bash],
    assistantAt: [1, 3, 5],
    assistantFull: ["先问一句", "好的", '交方案\n```jishu-action\n{"type": "plan", "acceptance": ""}\n```'],
  };
  const after = toolsOf(fake, { afterLastAsk: true });
  const whole = toolsOf(fake);
  if (JSON.stringify(after) !== JSON.stringify(["write"]) || JSON.stringify(whole) !== JSON.stringify(["ask_user_question", "write"])) {
    throw new Error(`量具自检没过：最后一张卡之后量到 ${JSON.stringify(after)}（应为 ["write"]），起手一轮量到 ${JSON.stringify(whole)}`);
  }
  const handed = handInState(fake);
  // 同一份落盘去掉动作块那一行文字、去掉引擎的轮次：没交上动作。
  const stalled = { ...fake, timeline: fake.timeline.slice(0, 6), assistantFull: ["先问一句", "好的", "那我就按这个口径来，接着出方案。"] };
  const notHanded = handInState(stalled);
  if (!handed.engine || !handed.action || handed.viaTool || notHanded.engine || notHanded.action || notHanded.viaTool) {
    throw new Error(`量具自检没过：交了动作的量到 ${JSON.stringify(handed)}（engine、action 应为 true、viaTool 应为 false），没交的量到 ${JSON.stringify(notHanded)}（应三项都是 false）`);
  }
  // 经工具交的：没有动作块文字、引擎的轮次还没开始，只有一条 jishu_action 的结果——要量成「交了、经工具」。
  const accepted = { name: HANDOFF_TOOL, isError: false, text: "已交给引擎：验收标准记下了" };
  const refused = { name: HANDOFF_TOOL, isError: false, text: "没有交上：动作认不出来，没有交上。" };
  const viaTool = {
    ...stalled,
    timeline: [user("…"), assistant("…"), result("ask_user_question: …"), assistant("…"), result("已交给引擎：验收标准记下了"), assistant("接下来会出方案。")],
    tools: [ask, accepted],
    assistantFull: ["先问一句", "好的", "接下来会出方案。"],
  };
  const toolHanded = handInState(viaTool);
  if (!toolHanded.action || !toolHanded.viaTool || toolHanded.engine || toolHanded.inText) {
    throw new Error(`量具自检没过：经工具交的量到 ${JSON.stringify(toolHanded)}（action、viaTool 应为 true）`);
  }
  // 引擎没收下的那次调用（结果以「没有交上」开头）不算交上。
  const toolRefused = handInState({ ...viaTool, tools: [ask, refused] });
  if (toolRefused.action || toolRefused.viaTool) {
    throw new Error(`量具自检没过：引擎没收下的那次量到了 ${JSON.stringify(toolRefused)}（应两项都是 false）`);
  }
}

async function leadOf(ctx, taskId) {
  return ctx.app.invoke("command_center_lead_session", { taskId }).catch(() => null);
}

/** 等到探针为真；超时返回 false。 */
async function waitUntil(ctx, probe, budgetMs, stepMs = 500) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (probe()) return true;
    await ctx.app.sleep(stepMs);
  }
  return probe();
}

const readOf = (lead, t0) => (lead?.session_id ? readSessionUsers(lead.session_id, t0 - 5000) : null);

/** LH-1 的一次：建任务 → 等主智能体回完起手那一轮 → 读它的会话落盘 → 取消任务。 */
async function directTrial(ctx, n, goal, id) {
  const t0 = Date.now();
  const task = await startFromConversation(ctx, goal);
  const reply = await waitLeadReply(ctx, { budgetMs: 180000, stopAtQuestion: true });
  const lead = await leadOf(ctx, task.id);
  await ctx.app.sleep(1500);
  const read = readOf(lead, t0);
  const tools = read ? toolsOf(read) : [];
  const state = read ? handInState(read) : { engine: false, action: false, viaTool: false };
  const note = [!lead?.session_id ? "档案里还没有主智能体的会话号" : "", !read ? "没读到会话文件" : ""].filter(Boolean).join("；");
  // 取消之前拍一张：主智能体起手这一轮回完之后会话里是什么样子（写给用户看的话 +「主智能体的决定」小条）。
  await ctx.shot(`${id}-${n}-交完起手这一轮-${nonce()}`);
  await finishTask(ctx, task.id);
  ctx.state.sfTaskId = null;
  return {
    n,
    任务: task.id.slice(0, 8),
    路: reply.asked ? "它问了（不算数）" : "直接定",
    工具: tools.join("+") || "（没调工具）",
    交了动作: state.engine || state.action,
    怎么交的: handedBy(state),
    不算数: reply.asked,
    备注: note,
    用时秒: Math.round((Date.now() - t0) / 1000),
  };
}

/** LH-2 / LH-3 的一次：建任务 → 等它问 → 替人答（最多两张卡）→ 等它答完 → 读「最后一张卡之后」那一段 → 取消任务。 */
async function askTrial(ctx, n, goal, id) {
  const t0 = Date.now();
  const task = await startFromConversation(ctx, goal);
  const first = await waitLeadReply(ctx, { what: "主智能体的提问", budgetMs: 180000, stopAtQuestion: true });
  const base = { n, 任务: task.id.slice(0, 8), 用时秒: 0 };
  if (!first.asked) {
    await finishTask(ctx, task.id);
    ctx.state.sfTaskId = null;
    return { ...base, 路: "没问", 工具: "（不算数）", 交了动作: false, 不算数: true, 备注: "" };
  }
  const conv = leadConv(ctx);
  const how = [];
  // 一张卡里它可能一次问几个问题（每问一张卡），答完也可能再问。最多答四张：卡上有「不填」就选它；第一张没有
  // 「不填」就选第一个具体的做法；后面的替人答一句让它直接出方案。（12-05 实测：它有一次在一张卡里放了三个
  // 问题，用例只答两张，第三张没人答、它就一直等着——不是答案丢了。）
  for (let card = 0; card < 4 && (await questionCards(conv).count()) > 0; card++) {
    const { options } = await readQuestion(ctx);
    const skip = skipOptionIndex(options);
    const real = firstRealOptionIndex(options);
    const answer =
      skip >= 0
        ? { index: skip }
        : card === 0 && real >= 0
          ? { index: real }
          : { customText: "不用再确认，按你定的直接出方案。" };
    how.push((await answerQuestion(ctx, answer)).how);
    await ctx.app.sleep(1200);
  }
  // 卡离开了不等于答案已经送到：先等会话文件里出现提问卡的结果行（12-05有一次卡走了、3 秒后任务被取消，结果行始终没落盘）。
  const lead = await leadOf(ctx, task.id);
  const answeredInFile = await waitUntil(ctx, () => toolsOf(readOf(lead, t0)).includes("ask_user_question"), 30000);
  const answeredAt = Date.now();
  // 答完之后它接着写。等它把回复写完，三种情形都算：已经开始出方案；又出了一张卡；或者——停止钮出现过、又没了，
  // 连着三拍（约 2 秒）没有停止钮、会话文件也没再长，并且行数比刚答完时多。刚答完、它还没接着写的那一小会儿也没有
  // 停止钮（会把没写完的当成写完了）；它答完先调一次工具（比如再看一眼目录）时停止钮也会闪一下——所以看「连着几拍」。
  const rowsBase = await conv.locator("[data-message-index]").count();
  const deadline = Date.now() + 150000;
  let sawBusy = false;
  let quiet = 0;
  let lastSize = readOf(lead, t0)?.timeline.length ?? 0;
  let settled = false;
  while (answeredInFile && Date.now() < deadline) {
    await ctx.app.sleep(700);
    const busy = (await stopButton(conv).count()) > 0;
    sawBusy = sawBusy || busy;
    if ((await planDivider(ctx).count()) > 0 || (await questionCards(conv).count()) > 0) {
      settled = true;
      break;
    }
    const size = readOf(lead, t0)?.timeline.length ?? 0;
    quiet = busy || size !== lastSize ? 0 : quiet + 1;
    lastSize = size;
    const rows = await conv.locator("[data-message-index]").count();
    if (!busy && quiet >= 3 && rows > rowsBase && (sawBusy || Date.now() - answeredAt > 30000)) {
      settled = true;
      break;
    }
  }
  const askedAgain = (await questionCards(conv).count()) > 0;
  await ctx.app.sleep(1500);
  const read = readOf(lead, t0);
  const whole = read ? toolsOf(read) : [];
  const tools = read ? toolsOf(read, { afterLastAsk: true }) : [];
  // 最后一张提问卡之前用过的工具（起手那一段，bash / read 等）；「工具」一栏是它之后那一段。
  const lastAskAt = whole.lastIndexOf("ask_user_question");
  const beforeAsk = lastAskAt < 0 ? whole : whole.slice(0, lastAskAt);
  const state = read ? handInState(read) : { engine: false, action: false, viaTool: false };
  const note = [
    !lead?.session_id ? "档案里还没有主智能体的会话号" : "",
    !read ? "没读到会话文件" : "",
    read && !whole.includes("ask_user_question") ? "落盘里没有提问卡的结果行（答案没送到就取消了）" : "",
    settled ? "" : "150 秒里没等到它答完",
  ].filter(Boolean).join("；");
  // 取消之前拍一张：人答完、它交完动作之后会话里是什么样子（提问卡 + 写给用户看的话 +「主智能体的决定」小条）。
  await ctx.shot(`${id}-${n}-人答完交完动作-${nonce()}`);
  await finishTask(ctx, task.id);
  ctx.state.sfTaskId = null;
  return {
    ...base,
    路: `问了 ${how.length} 次（${how.join("；")}）${askedAgain ? "；答完又问了一张" : ""}`,
    工具: tools.join("+") || "（没调工具）",
    提问前: beforeAsk.join("+") || "（没调工具）",
    交了动作: state.engine || state.action,
    怎么交的: handedBy(state),
    不算数: askedAgain,
    备注: note,
    用时秒: Math.round((Date.now() - t0) / 1000),
  };
}

const rowText = (row) =>
  `#${row.n} ${row.任务}：${row.路}；${row.工具}${row.提问前 ? `；提问前 ${row.提问前}` : ""}；${row.交了动作 ? `交了动作（${row.怎么交的}）` : "没交动作"}${row.备注 ? `（${row.备注}）` : ""}`;

function caseOf({ id, name, steps, expect, trial, goals = [], goalFor = null }) {
  return {
    id,
    name,
    feature: "任务发起 × 主智能体起手（装包后产物中心里多出 …/dispatcher/nul）",
    steps,
    expect,
    needs: "model",
    timeoutMs: trialsOf() * 300000 + 180000,
    restore: async (ctx) => {
      ctx.state.sfTaskId = null;
      return ccRestore(ctx);
    },
    // 判别线：相应那一段里有 write / edit 的工具结果 —— 会红
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      selfCheck();
      const autoRun = await ensureNotAutoRun(ctx);
      const trials = trialsOf();
      await ctx.app.gone("正在初始化智能体引擎", 120000);
      const rows = [];
      for (let n = 1; n <= trials; n++) {
        rows.push(await trial(ctx, n, goalFor ? goalFor(n) : goals[(n - 1) % goals.length], id));
      }
      const unread = rows.filter((row) => row.备注);
      const counted = rows.filter((row) => !row.不算数);
      const stray = counted.filter((row) => isFileTool(row.工具.split("+")));
      const noHandIn = counted.filter((row) => !row.交了动作);
      const viaTool = counted.filter((row) => row.怎么交的 === "工具");
      const inText = counted.filter((row) => row.怎么交的 === "文字里的动作块");
      const detail = rows.map(rowText).join("｜");
      if (unread.length) throw new Error(`${unread.length} 次没读全：${unread.map(rowText).join("；")}｜全部：${detail}`);
      const summary = {
        次数: trials,
        算数的: `${counted.length} 次（没问 / 它问了 / 答完又问了一张的不算：${trials - counted.length} 次）`,
        自动执行: autoRun,
        "交方案动作时调了写文件工具的": `${stray.length} 次`,
        "动作经工具交的": `${viaTool.length} 次（写在文字里的动作块：${inText.length} 次——工具在的时候它仍可以这样交，引擎照样认）`,
        "回复里没交上动作的": `${noHandIn.length} 次`,
        明细: detail,
      };
      if (!counted.length) ctx.skip(`${trials} 次里没有一次走到「交方案动作」那一下——这条路没测到`);
      if (stray.length) {
        throw new Error(`${counted.length} 次里有 ${stray.length} 次主智能体交方案动作时调了写文件的工具：${stray.map(rowText).join("；")}`);
      }
      return summary;
    },
  };
}

export const leadStartHygieneCases = [
  caseOf({
    id: "LH-1",
    name: "事项明确时起手那一轮不调用写文件的工具",
    steps: `确认指挥台的「自动执行」没勾 → 经界面发起任务（话在 ${GOALS.length} 句里轮换）→ 等主智能体回完起手那一轮 → 读它的会话落盘，记下这一轮用过的工具和动作是怎么交的 → 拍一张会话的样子 → 经界面取消任务 → 重复 N 次`,
    expect: "N 次里起手那一轮都没有 write / edit 的工具结果；每次都读到了会话、任务都取消了；每次都有一张交完起手这一轮的截图（写给用户看的话 +「主智能体的决定」小条）；明细进结果",
    trial: directTrial,
    goals: GOALS,
  }),
  caseOf({
    id: "LH-2",
    name: "先问后答之后，交方案动作的那一下不调用写文件的工具",
    steps: `确认指挥台的「自动执行」没勾 → 经界面发起任务（话在 ${ASK_GOALS.length} 句里轮换，都明说「你来问我」）→ 等它用提问卡问 → 像真人那样答（第一张卡选「不填」或第一个做法，它再问就替人答一句）→ 等它答完 → 读会话落盘里最后一张卡之后那一段的工具 → 拍一张会话的样子 → 经界面取消任务 → 重复 N 次`,
    expect: "它问了、人答了的那几次里，人答完之后那一段都没有 write / edit 的工具结果；没问、答完又问了一张、没读全的如实列出；「回复里没交上动作」的次数单列；每次都有一张人答完之后的截图",
    trial: askTrial,
    goals: ASK_GOALS,
  }),
  caseOf({
    id: "LH-3",
    name: "话里点了真实项目、先动了几下工具之后，交方案动作的那一下不调用写文件的工具",
    steps: `确认指挥台的「自动执行」没勾 → 每次建一个一次性项目目录（README、package.json、src/index.ts）→ 经界面发起任务，话里点明这个目录、并明说「你来问我」→ 等它看完目录、用提问卡问 → 像真人那样答 → 等它答完 → 读会话落盘里最后一张卡之后那一段的工具 → 拍一张会话的样子 → 经界面取消任务 → 重复 N 次`,
    expect: "它问了、人答了的那几次里，人答完之后那一段都没有 write / edit 的工具结果；起手那一段用过的工具（bash 等）如实记下；没问、答完又问了一张、没读全的如实列出；每次都有一张人答完之后的截图",
    trial: askTrial,
    goalFor: scratchGoal,
  }),
];
