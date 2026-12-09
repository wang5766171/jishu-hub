/**
 * 积木：v0.10.1 需求1 C-5——窗口缩在托盘里时也看得到「需要你处理」的事。
 *
 * - TR-1  缩到托盘后，托盘提示写着条数和标题；英文界面下是英文（不要模型）
 * - TR-2  窗口缩在托盘期间任务进了「需要你处理」→ 托盘提示多出它、图标出红点（要模型）。
 *         建的任务**留着不处理**：TR-3 核对「重新启动之后第一次缩进托盘，它还在提示里」并取消它
 * - TR-3  重新启动之后第一次缩进托盘，提示里还有那件没处理的事；像用户那样取消它，再缩进去提示回到原来那一份
 *         （不要模型；要先把开发实例重起一次再跑）
 *
 * 怎么读托盘：同目录的 tray-icon.ps1 经 Windows 界面自动化读托盘图标——读它的无障碍名字（就是悬停提示），
 * 再给它一下键盘焦点、把**真正弹出来的那条提示**读回来逐字比对（人看到的是这一条；2026-12-09 就是靠它发现
 * 托盘库没填结构体大小、提示在 64 个字符处被硬截——后来把 Tauri 升到 2.13 解决了，D13 甲）。
 * 开发实例的托盘图标在收起的「隐藏的图标」里：脚本像用户那样点开浮层、读、再点一下合上，把焦点还回去。
 * 图标的样子截下来（150% 缩放下是 24×24 像素）并数红色像素——有事时右下角有个红点，没事时没有。
 *
 * 期望值由用例自己算：读档案里「需要你处理」的任务（最近的在前），按约定的格式拼出文字，再和系统报出来的比；
 * 不问后端「托盘提示现在是什么」（那等于拿程序自己的话当证据）。
 *
 * 纪律同别的积木：只走用户能走的路（点 × → 弹窗里选「最小化到托盘」且不勾「记住」、经界面建任务、经界面取消任务），
 * 不造数据、不删档案里的东西。窗口缩在托盘后用 user32 把它叫回来（只是收尾动作，不是验证对象）。
 * 会临时切英文（收尾切回中文）。点开「隐藏的图标」浮层是这台机器屏幕上一次真实的动作，合上才往下走。
 *
 * **跑的时候别改仓库里的文件**（开发实例的 Vite 会整页重载）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, runPowerShell } from "../lib-pw.mjs";
import { restoreChinese, settleWorkspace, switchToEnglish } from "./common-v0100.mjs";
import {
  cancelTaskGui,
  ccRestore,
  createTask,
  ENDED,
  openCreateForm,
  pickerTrigger,
  prepareProjects,
  readPickerOptions,
  timeline,
  waitTask,
} from "./command-center.mjs";
import { hideToTray, showBuildWindow } from "./closeout-live.mjs";
import { buildWindow, buildWindowVisible, closeBuildWindow } from "./v0100-experience.mjs";

const TRAY_PS1 = fileURLToPath(new URL("./tray-icon.ps1", import.meta.url));
/** 托盘提示的第一行（和后端 window_lifecycle.rs 同一个应用名）。 */
export const TRAY_APP_NAME = "Jishu Hub";
/** Windows 给托盘提示留的位置：128 个 UTF-16 单元，含结尾的 0——文案截在 127 以内。 */
const TIP_MAX_UNITS = 127;
/** 图标上红色像素的条数：有事时红点在 24×24 的图标里至少这么多，没事时不超过这么多。 */
const DOT_RED_MIN = 10;
const CALM_RED_MAX = 2;
/** TR-2 建任务用的一次性项目目录名的前缀。 */
const TEST_PROJECT_PREFIX = "e2e-tr2-";

const firstLine = (e) => String(e?.message ?? e).split("\n")[0].slice(0, 300);
const normalize = (text) => String(text).replace(/\r\n/g, "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 标题只占一行：控制字符（U+0000 ~ U+001F、U+007F ~ U+009F，和后端 `char::is_control` 同一个口径）压成一个空格，
 * 两头的空格去掉。按码点逐个走，不用匹配控制字符的正则。
 */
function singleLine(text) {
  const parts = [];
  let current = "";
  for (const ch of String(text)) {
    const code = ch.codePointAt(0);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts.map((p) => p.trim()).filter(Boolean).join(" ");
}

/**
 * 托盘提示该长什么样（和后端 `tray_tooltip` 同一个约定的独立实现，用例拿它当期望值）：
 * 没有要处理的 → 应用名；有 → 应用名 / 条数 / 标题（最近的在前），标题只占一行，超长按字截断加省略号。
 */
export function expectedTrayTooltip(langEn, titles) {
  if (!titles.length) return TRAY_APP_NAME;
  const head = langEn
    ? `${TRAY_APP_NAME}\n${titles.length} need${titles.length === 1 ? "s" : ""} your attention\n`
    : `${TRAY_APP_NAME}\n${titles.length} 项需要你处理\n`;
  const names = titles.map(singleLine);
  let body = names.join(langEn ? ", " : "、");
  const budget = TIP_MAX_UNITS - head.length;
  if (body.length > budget) {
    let kept = "";
    for (const ch of body) {
      if (kept.length + ch.length + 1 > budget) break;
      kept += ch;
    }
    body = `${kept}…`;
  }
  return head + body;
}

/** 档案里「需要你处理」的任务，最近的在前（只读命令；和角标数的是同一批）。 */
export async function attentionTasks(ctx) {
  const ids = (await ctx.app.invoke("command_center_attention_tasks").catch(() => [])) ?? [];
  const tasks = [];
  for (const id of ids) {
    const detail = await ctx.app.invoke("command_center_get_task", { taskId: id }).catch(() => null);
    if (detail?.task) {
      const { id: taskId, title, updated_at, project_scope } = detail.task;
      tasks.push({ id: taskId, title, updated_at, projectScope: project_scope ?? [] });
    }
  }
  tasks.sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return tasks;
}

/** TR-2 建任务用的一次性项目目录名长这样（e2e-tr2-N-…）；TR-3 靠项目范围里的它认出「这个场景包留下的任务」。 */
const TEST_TASK_PROJECT = /[\\/]e2e-tr2-\d+-/;
const isTrayTestTask = (task) => task.projectScope.some((p) => TEST_TASK_PROJECT.test(p));

/**
 * 读一次托盘：悬停提示以 prefix 开头的图标有哪几枚、各在任务栏上还是收起的浮层里。给了 want（期望的提示全文）
 * 就在其中认出那一枚——Windows 11 在提示改过之后，会把这枚图标建出来时的那段（应用名）接在名字最前面，
 * 所以「正好是期望的」或「应用名 + 空格 + 期望的」才算，别的都不算。给了 shotName 就把认出的那一枚截下来
 * （截图进这次的 screenshots 目录）并数红色像素。visible = 给那枚图标一下键盘焦点，把它真正弹出来的提示读回来
 * （人悬停时看到的就是这一条），再把焦点还回去。浮层没合上就抛错——不能把用户的屏幕留在点开的样子。
 */
export async function readTray(ctx, { prefix = TRAY_APP_NAME, want = "", shotName = "", visible = false } = {}) {
  const outFile = path.join(os.tmpdir(), `jishu-e2e-tray-${process.pid}-${Date.now()}.json`);
  const shot = shotName && want ? path.join(ctx.cfg.out, "screenshots", `${shotName}.png`) : "";
  if (shot) fs.mkdirSync(path.dirname(shot), { recursive: true });
  const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const command =
    `& ${quote(TRAY_PS1)} -Prefix ${quote(prefix)} -OutFile ${quote(outFile)}` +
    `${want ? ` -Want ${quote(want)}` : ""}${shot ? ` -Shot ${quote(shot)}` : ""}${visible ? " -Visible" : ""}`;
  try {
    await runPowerShell(command);
  } catch (e) {
    throw new Error(`托盘读取脚本没跑完：${firstLine(e)}`);
  }
  if (!fs.existsSync(outFile)) throw new Error("托盘读取脚本没有写出结果");
  const reading = JSON.parse(fs.readFileSync(outFile, "utf8").replace(/^\uFEFF/, ""));
  fs.rmSync(outFile, { force: true });
  if (!reading.flyoutClosed) throw new Error(`「隐藏的图标」浮层没合上：${reading.error || "原因不明"}`);
  if (reading.error) throw new Error(`托盘读不出来：${firstLine(reading.error)}`);
  return reading;
}

/** 系统报出来的名字是不是这一份提示：正好是它，或者前面带着「应用名 + 空格」。 */
export function trayNameIs(name, expected) {
  const name_ = normalize(name);
  return name_ === expected || name_ === `${TRAY_APP_NAME} ${expected}`;
}

/**
 * 等托盘提示变成期望的那一份（提示是后台异步改的，读几次），并且**真正弹出来的那一条**和期望逐字一样。
 * 后者才是人看到的东西：2026-12-09 就是这样发现托盘库没填结构体大小、提示在 64 个字符处被硬截的。
 * 返回读到的那一枚图标（name = 图标的无障碍名字，visible = 弹出来的提示原文）。
 */
export async function waitTraySays(ctx, expected, { shotName = "", tries = 4 } = {}) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    last = await readTray(ctx, { want: expected, shotName, visible: true });
    const visible = normalize(last.visibleTooltip ?? "");
    if (last.matched && trayNameIs(last.matched.name, expected) && visible === expected) {
      return {
        ...last.matched,
        exact: normalize(last.matched.name) === expected,
        visible,
        redPixels: last.redPixels,
        shot: last.shot6x,
      };
    }
    await sleep(1500);
  }
  throw new Error(
    `托盘提示不是期望的那一份。期望：${JSON.stringify(expected)}；系统报出来的名字：${JSON.stringify((last?.found ?? []).map((icon) => icon.name))}；真正弹出来的提示：${JSON.stringify(last?.visibleTooltip ?? null)}`,
  );
}

/** 像用户那样把窗口缩进托盘：「每次问我」就走弹窗（不勾「记住」），已经记成「最小化到托盘」就直接关。返回窗口句柄。 */
export async function hideToTrayLikeUser(ctx) {
  const behavior = await ctx.app.invoke("window_close_behavior_get");
  if (!["ask", "tray"].includes(behavior)) {
    ctx.skip(`「关闭窗口时」现在是「${behavior}」——这条用例只走「每次问我」和「最小化到托盘」，不去改这个设置`);
  }
  const win = await buildWindow(ctx);
  if (!win) throw new Error("找不到本仓库构建出来的那个实例的主窗口");
  if (!win.visible) await showBuildWindow(ctx, win.hwnd);
  if (behavior === "ask") await hideToTray(ctx, win.hwnd);
  else await closeBuildWindow(ctx, win.hwnd);
  await expect.poll(async () => buildWindowVisible(ctx, win.hwnd), { timeout: 10000 }).toBe(false);
  return win.hwnd;
}

export async function showWindowAgain(ctx, hwnd) {
  await showBuildWindow(ctx, hwnd);
  expect(await buildWindowVisible(ctx, hwnd)).toBe(true);
}

/** 这次运行之前托盘是不是已经建着（托盘只在第一次隐藏时建；进程重起过就没有）。 */
const trayAlreadyBuilt = async (ctx) => Boolean((await buildWindow(ctx))?.classes?.includes("tray_icon_app"));

/** 左栏「任务指挥台」入口上的角标（数字写在入口里面那颗角标上，没有要处理的就不画）；和托盘提示里的条数该是同一个数。 */
async function sidebarBadge(ctx) {
  const entry = ctx.page.locator('[data-workspace-entry="command-center"]');
  await expect(entry).toBeVisible({ timeout: 20000 });
  const badge = entry.locator("[data-attention-count]").first();
  return Number((await badge.getAttribute("data-attention-count").catch(() => null)) ?? 0);
}

/** 把窗口叫回来、切回中文（各条用例的 restore 都用它）。 */
async function restoreWindow(ctx) {
  const win = await buildWindow(ctx);
  if (win && !win.visible) await showBuildWindow(ctx, win.hwnd).catch(() => {});
  return restoreChinese(ctx);
}

const restoreTrayCase = async (ctx) => {
  const language = await restoreWindow(ctx);
  const center = await ccRestore(ctx).then((r) => r?.还原 ?? "", (e) => `指挥台收尾没做成：${firstLine(e)}`);
  return { 语言: language, 指挥台: center };
};

/**
 * 新建任务表单里分派者的真实模型候选；刚重起的实例上候选要几秒才到（2026-12-09 实测：重起后 2 秒读是空的），
 * 所以等到有候选或 20 秒再下结论。一个都没有 = 没有可用的分派模型 → 跳过。
 */
async function requireModelsSettled(ctx) {
  await openCreateForm(ctx);
  await expect(pickerTrigger(ctx, "dispatcher", "agent")).toBeEnabled({ timeout: 20000 });
  const deadline = Date.now() + 20000;
  do {
    const options = (await readPickerOptions(ctx, "dispatcher", "model")).filter((o) => o.value);
    if (options.length) return options;
    await sleep(500);
  } while (Date.now() < deadline);
  ctx.skip("新建任务表单里分派者的「模型」一直没有可选的（等了 20 秒）：没有配置可用的分派模型——需要模型的真实路径用例前提不成立");
}

/** 读托盘并核对红点：有事 ≥ DOT_RED_MIN，没事 ≤ CALM_RED_MAX。 */
function assertDot(redPixels, busy, shot) {
  if (busy && redPixels < DOT_RED_MIN) throw new Error(`有事时托盘图标上该有红点：截图里只有 ${redPixels} 个红色像素（${shot}）`);
  if (!busy && redPixels > CALM_RED_MAX) throw new Error(`没事时托盘图标上不该有红点：截图里有 ${redPixels} 个红色像素（${shot}）`);
}

export const trayCases = [
  {
    id: "TR-1",
    name: "缩到托盘后，托盘提示写着「需要你处理」的条数和标题；英文界面下是英文（不需要模型）",
    feature: "关闭到托盘 × 任务指挥台角标",
    steps: "读档案里「需要你处理」的任务（没有就如实记「没事」）→ 像用户点 × 一样把窗口缩进托盘（不勾「记住」）→ 像用户那样点开「隐藏的图标」读托盘图标的悬停提示、把图标截下来 → 叫回窗口、看左栏入口的角标 → 档案里有事时：切英文再缩一次读一遍",
    expect: "托盘提示 = 应用名 / 条数 / 标题，条数和左栏入口的角标是同一个数、标题最近的在前（期望值由用例按档案自己算）；有事时图标右下角有红点、没事时没有；英文界面下条数那一行是英文；浮层读完合上；设置没被改（关闭行为和运行前一样）。托盘是这次进程里第一次建的话，「逐字一致」如实记：建图标时先只写应用名（托盘先建出来，窗口才敢藏），档案读完再按任务改——所以新进程第一次缩进托盘，读到的时候提示和红点已经是对的，但系统报的名字前面带着建图标时的应用名（提示是建好之后改的），不是「建出来那一刻就带着」",
    needs: "none",
    timeoutMs: 420000,
    restore: restoreTrayCase,
    run: async (ctx) => {
      const { app } = ctx;
      await settleWorkspace(ctx);
      const behaviorBefore = await app.invoke("window_close_behavior_get");
      const freshTray = !(await trayAlreadyBuilt(ctx));
      if (!freshTray) ctx.warn("托盘在这次运行之前就已经建着：这条核对不到「建托盘那一刻提示就是对的」");
      let before = await attentionTasks(ctx);
      if (!before.length) {
        ctx.warn("档案里没有「需要你处理」的任务：只核对到没事时的提示（只有应用名）——它和改之前长得一样，看不出改没改；有事时的样子由 TR-2 核对");
      }
      const hwnd = await hideToTrayLikeUser(ctx);
      let zh = null;
      for (let attempt = 0; attempt < 2 && !zh; attempt++) {
        try {
          zh = await waitTraySays(ctx, expectedTrayTooltip(false, before.map((t) => t.title)), { shotName: "TR-1-托盘图标-中文" });
        } catch (e) {
          // 藏着的时候档案变了（别的任务换了状态）：按新的档案重算一遍再读
          const again = await attentionTasks(ctx);
          if (attempt === 1 || JSON.stringify(again) === JSON.stringify(before)) throw e;
          before = again;
        }
      }
      assertDot(zh.redPixels, before.length > 0, zh.shot);
      await showWindowAgain(ctx, hwnd);
      await expect.poll(() => sidebarBadge(ctx), { timeout: 20000 }).toBe(before.length);
      let en = "档案里没有要处理的事：两种语言下都只有应用名，这一半没测";
      if (before.length > 0) {
        await switchToEnglish(ctx);
        await hideToTrayLikeUser(ctx);
        const enHit = await waitTraySays(ctx, expectedTrayTooltip(true, before.map((t) => t.title)), { shotName: "TR-1-托盘图标-英文" });
        en = enHit.visible;
        await showWindowAgain(ctx, hwnd);
      }
      const behaviorAfter = await app.invoke("window_close_behavior_get");
      if (behaviorAfter !== behaviorBefore) throw new Error(`关闭行为被改了：运行前「${behaviorBefore}」，现在「${behaviorAfter}」`);
      return {
        托盘是这次进程里新建的: freshTray,
        需要你处理的任务: before.map((t) => t.title),
        弹出来的提示_中文: zh.visible,
        图标的无障碍名字: zh.name,
        图标在哪: zh.where,
        红色像素: zh.redPixels,
        逐字一致: zh.exact,
        弹出来的提示_英文: en,
        关闭行为: behaviorAfter,
      };
    },
  },
  {
    id: "TR-2",
    name: "窗口缩在托盘期间任务进了「需要你处理」→ 托盘提示多出它、图标出红点；英文界面下是英文",
    feature: "托盘提示 × 指挥台的变化",
    steps: "经界面建一个「人工审核」的任务并开始（目标：读一个不存在的文件，必须停下来问用户）→ 建完立刻把窗口缩进托盘 → 等任务进了「需要你处理」→ 点开「隐藏的图标」读托盘提示、截图 → 叫回窗口切英文、再缩进去读一遍 → 叫回窗口切回中文。任务留着不处理（TR-3 用）",
    expect: "任务进「需要你处理」时窗口是藏着的，托盘提示的条数比之前多一、新任务排第一个、图标上有红点；英文界面下是英文。执行者没向用户提问、任务没走到「需要你处理」的，如实跳过",
    needs: "model",
    timeoutMs: 1200000,
    restore: restoreTrayCase,
    run: async (ctx) => {
      await settleWorkspace(ctx);
      await requireModelsSettled(ctx);
      const [proj] = await prepareProjects(ctx, TEST_PROJECT_PREFIX);
      const baseline = await attentionTasks(ctx);
      const goal =
        `只做一件事：读取项目根目录（${proj.dir}）里 secret.txt 的内容并原样复述。这个文件不存在，也不要创建它、不要猜内容：` +
        "必须停下来向用户询问该怎么办——在回复的最后一行写：STEP_RESULT: blocked — 需要用户提供 secret.txt";
      const task = await createTask(ctx, { goal, scope: [proj.name], tier: "人工审核", autoRun: true });
      // 窗口一藏，任务的变化都发生在托盘态
      const hwnd = await hideToTrayLikeUser(ctx);
      const got = await waitTask(ctx, task.id, (d) => d.task.status === "attention" || ENDED.includes(d.task.status), {
        budgetMs: 600000,
        stepMs: 2000,
      });
      if (got.detail.task.status !== "attention") {
        ctx.skip(`任务没有走到「需要你处理」（状态 ${got.detail.task.status}）：执行者或分派者没有把问题转给用户。时间线：${timeline(got.detail).slice(0, 400)}`);
      }
      if (await buildWindowVisible(ctx, hwnd)) throw new Error("任务进「需要你处理」的时候窗口是可见的——「托盘态」这个前提不成立");
      const busyNow = await attentionTasks(ctx);
      if (!busyNow.some((t) => t.id === task.id)) throw new Error(`任务状态是「需要你处理」，但档案的「需要你处理」清单里没有它：${busyNow.map((t) => t.title).join("、")}`);
      const busy = await waitTraySays(ctx, expectedTrayTooltip(false, busyNow.map((t) => t.title)), { shotName: "TR-2-托盘图标-有事" });
      if (busyNow.length !== baseline.length + 1) {
        ctx.warn(`进「需要你处理」的前后，档案里这类任务从 ${baseline.length} 个变成 ${busyNow.length} 个（不止多了测试建的那一个）——条数按读到的档案算`);
      }
      assertDot(busy.redPixels, true, busy.shot);
      // 左栏角标不在这里核：建完任务页面停在指挥台，那一页没有左栏入口（角标和托盘条数对得上由 TR-1 核）
      await showWindowAgain(ctx, hwnd);
      await switchToEnglish(ctx);
      await hideToTrayLikeUser(ctx);
      const busyEn = await waitTraySays(ctx, expectedTrayTooltip(true, busyNow.map((t) => t.title)), { shotName: "TR-2-托盘图标-有事-英文" });
      await showWindowAgain(ctx, hwnd);
      return {
        之前: baseline.map((t) => t.title),
        新任务: task.title,
        有事时弹出来的提示: busy.visible,
        有事时红色像素: busy.redPixels,
        英文弹出来的提示: busyEn.visible,
        留着没处理: "任务还在「需要你处理」里（TR-3 取消它）",
      };
    },
  },
  {
    id: "TR-3",
    name: "重新启动之后第一次缩进托盘，提示里还有那件没处理的事；取消它之后再缩进去，提示回到原来那一份",
    feature: "托盘提示 × 建托盘的那一刻 / 指挥台的变化",
    steps: "（先把开发实例重起一次）读档案里这个场景包留下、还在「需要你处理」的任务 → 缩进托盘读提示、截图 → 叫回窗口，像用户那样逐个取消这些任务 → 再缩进托盘读提示、截图",
    expect: "新进程第一次缩进托盘，提示在建托盘那一刻就列着没处理的事、图标有红点（档案里没有这类任务时如实跳过；托盘在运行前已经建着时如实提醒）；取消之后窗口开着时提示就跟着变了，再缩进去读到的是剩下的那些（都没了就只剩应用名、红点收掉）",
    needs: "none",
    timeoutMs: 600000,
    restore: restoreTrayCase,
    run: async (ctx) => {
      await settleWorkspace(ctx);
      const mine = (await attentionTasks(ctx)).filter(isTrayTestTask);
      if (!mine.length) ctx.skip("档案里没有这个场景包留下、还在「需要你处理」的任务（先跑 TR-2）");
      const freshTray = !(await trayAlreadyBuilt(ctx));
      if (!freshTray) ctx.warn("托盘在这次运行之前就已经建着：这一条核对不到「新进程第一次缩进托盘」");
      const hwnd = await hideToTrayLikeUser(ctx);
      const before = await attentionTasks(ctx);
      const busy = await waitTraySays(ctx, expectedTrayTooltip(false, before.map((t) => t.title)), { shotName: "TR-3-托盘图标-重起后" });
      assertDot(busy.redPixels, true, busy.shot);
      await showWindowAgain(ctx, hwnd);
      // 像用户那样把它们处理掉：取消 → 离开「需要你处理」（窗口开着、托盘建着，变化靠指挥台的事件带过去）
      for (const task of mine) await cancelTaskGui(ctx, task.id);
      await expect.poll(async () => (await attentionTasks(ctx)).filter(isTrayTestTask).length, { timeout: 30000 }).toBe(0);
      await hideToTrayLikeUser(ctx);
      const after = await attentionTasks(ctx);
      const calm = await waitTraySays(ctx, expectedTrayTooltip(false, after.map((t) => t.title)), { shotName: "TR-3-托盘图标-处理后" });
      await showWindowAgain(ctx, hwnd);
      assertDot(calm.redPixels, after.length > 0, calm.shot);
      return {
        托盘是这次进程里新建的: freshTray,
        取消的任务: mine.map((t) => t.title),
        重起后弹出来的提示: busy.visible,
        重起后红色像素: busy.redPixels,
        处理后弹出来的提示: calm.visible,
        处理后红色像素: calm.redPixels,
      };
    },
  },
];
