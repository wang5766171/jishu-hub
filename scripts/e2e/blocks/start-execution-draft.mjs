/**
 * 发起页的「执行设置」胶囊与选择记忆（用例编号 SD-1 起）。
 *
 * 覆盖什么：
 * - SD-1  「执行设置」按钮恒显示「执行设置」：没动过 / 选分步 / 勾或关「方案出来后直接开始执行」，
 *         按钮上的字都不变，不带后缀也不带记号；弹层里的控件照常（执行者方式、执行者、勾选框；
 *         分步时勾选框禁用并写原因）；英文界面按钮写「Execution settings」、无障碍名跟字一致；
 * - SD-2  发起页上选的审批方式 / 「方案出来后直接开始执行」 / 执行者方式 / 项目范围切页签不丢：
 *         切到看板的新建表单是同一组；在表单里改了，切回发起页也是改后的；目标 / 验收标准两格发起页不碰。
 *
 * 纪律同 command-center.mjs：只走用户能走的路；不建任务、不改设置文件。发起页和新建表单共用一份草稿
 * （页面状态），用例里动过的选择由 restore 经界面点一次「取消」清掉；SD-1 的英文态由 restore 切回中文。
 */
import { expect } from "../lib-pw.mjs";
import { restoreChinese, switchToEnglish } from "./common-v0100.mjs";
import {
  ccPage,
  leaveCommand,
  listTasks,
  newTaskButton,
  openCommand,
  openCreateForm,
  showBoardOfNew,
  showChatOfNew,
  starter,
  starterInput,
  startPage,
} from "./command-center.mjs";

/** 进指挥台 → 点左栏「新建任务」→ 等发起页挂出来、能打字。 */
async function openStart(ctx) {
  await ctx.app.gone("正在初始化智能体引擎", 120000);
  await openCommand(ctx);
  await newTaskButton(ctx).click();
  await expect(startPage(ctx)).toBeVisible({ timeout: 20000 });
  await expect(starterInput(ctx)).toBeEditable({ timeout: 15000 });
}

/** 「执行设置」胶囊和它弹层里的控件（弹层画在页面顶层的传送门里，不在发起页自己的范围里）。 */
const execChip = (ctx) => starter(ctx).locator("[data-execution-settings-chip]");
const execPopover = (ctx) => ctx.page.locator("[data-execution-settings-popover]");
const execMode = (ctx) => execPopover(ctx).getByRole("radiogroup", { name: /执行者方式|Executor mode/ });
const execAuto = (ctx) => execPopover(ctx).getByRole("checkbox", { name: /方案出来后直接开始执行|Start right away/ });

/** 胶囊的无障碍名（和它显示的字一致）。 */
const chipLabel = async (chip) => ((await chip.getAttribute("aria-label")) || "").trim();

/** 无条件清草稿：进表单点「取消」（草稿只有「取消」和建成功才清；cancel 后回到发起页）。 */
async function clearDraftViaCancel(ctx) {
  await openCreateForm(ctx);
  const form = ccPage(ctx).locator('[data-create-layout="create-task"]');
  await expect(form).toBeVisible({ timeout: 15000 });
  await form.getByRole("button", { name: /^(取消|Cancel)$/ }).click();
  await expect(startPage(ctx)).toBeVisible({ timeout: 10000 });
}

export const startExecutionDraftCases = [
  {
    id: "SD-1",
    name: "「执行设置」按钮恒显示「执行设置」：动过什么都不带后缀和记号；弹层照常；英文界面写「Execution settings」",
    feature: "发起页 × 执行设置胶囊（按钮上的字恒定，想看选了什么点开弹层）",
    steps: "进指挥台 → 点左栏「新建任务」→ 读没动过的按钮 → 点开弹层（执行者方式 / 执行者 / 勾选框）→ 选「分步指定执行者」读按钮 → 切回「统一执行者」→ 点一下勾选框（勾或关，按设置的原样取反）读按钮 → 再点回去读按钮 → 截图 → 切英文读按钮和底行 → 切回中文",
    expect: "没动过、选分步、动过「方案出来后直接开始执行」、再点回去，四种情形按钮的无障碍名和显示的字都是「执行设置」，按钮的样式类不变（不带后缀也不带记号）；弹层里执行者方式可选、执行者在、分步时勾选框禁用并写着原因；英文界面按钮写「Execution settings」、无障碍名跟它显示的字一致、底行的项目范围和智能体不破版；截图人看过",
    needs: "none",
    restore: async (ctx) => {
      const notes = [];
      if (ctx.state.sdEnglish) {
        ctx.state.sdEnglish = false;
        notes.push(String(await restoreChinese(ctx)));
      }
      // 动过的执行者方式 / 「方案出来后直接开始执行」进了草稿：进表单点「取消」清掉，别留给后面的用例。
      await clearDraftViaCancel(ctx);
      notes.push("动过的选择进了草稿，已点「取消」清掉");
      await leaveCommand(ctx);
      return notes.join("；");
    },
    // 判别线：按钮带出后缀（「· 分步」「· 直接执行」）/ 动过与没动过按钮的字或样式不一样 /
    // 分步时勾选框没禁用 / 英文界面按钮不是「Execution settings」或无障碍名跟字不一致 —— 会红
    run: async (ctx) => {
      await openStart(ctx);
      const chip = execChip(ctx);
      await expect(chip).toBeVisible({ timeout: 15000 });
      // 没动过
      const classes0 = await chip.getAttribute("class");
      expect(await chipLabel(chip)).toBe("执行设置");
      // 弹层里的控件
      await chip.click();
      const popover = execPopover(ctx);
      await expect(popover).toBeVisible({ timeout: 10000 });
      const mode = execMode(ctx);
      await expect(mode).toBeVisible({ timeout: 10000 });
      await expect(mode.locator('[data-executor-mode="unified"]')).toHaveAttribute("aria-checked", "true");
      await expect(popover.locator("[data-role-picker='executor']")).toBeVisible();
      const auto = execAuto(ctx);
      await expect(auto).toBeVisible();
      // 选了分步：按钮还是「执行设置」；勾选框禁用、写着原因
      await mode.locator('[data-executor-mode="per_step"]').click();
      expect(await chipLabel(chip)).toBe("执行设置");
      await expect(auto).toBeDisabled();
      await expect(popover.locator("[data-start-auto-run-off]")).toBeVisible();
      await ctx.shot("SD1-选分步-按钮恒显示");
      // 切回统一执行者：勾选框恢复可用
      await mode.locator('[data-executor-mode="unified"]').click();
      await expect(auto).toBeEnabled();
      const initial = await auto.isChecked();
      // 动一下（勾或关，按原样取反）：按钮还是「执行设置」
      await auto.click();
      expect(await auto.isChecked()).toBe(!initial);
      expect(await chipLabel(chip)).toBe("执行设置");
      // 再点回去：还是「执行设置」，样式类和没动过的一个样（不带记号）
      await auto.click();
      expect(await auto.isChecked()).toBe(initial);
      expect(await chipLabel(chip)).toBe("执行设置");
      expect(await chip.getAttribute("class")).toBe(classes0);
      await ctx.shot("SD1-动过再点回去-按钮恒显示");
      // 英文界面：按钮写「Execution settings」、无障碍名跟它显示的字一致、底行不破版
      await switchToEnglish(ctx);
      ctx.state.sdEnglish = true;
      await openStart(ctx);
      const chipEn = execChip(ctx);
      await expect(chipEn).toBeVisible({ timeout: 15000 });
      const ariaEn = await chipLabel(chipEn);
      const shownEnRaw = await chipEn.locator("[data-execution-settings-label]").textContent();
      const shownEn = (shownEnRaw || "").trim();
      if (ariaEn !== "Execution settings") throw new Error(`英文界面按钮的无障碍名是「${ariaEn}」，应为「Execution settings」`);
      if (shownEn !== ariaEn) throw new Error(`英文界面按钮显示「${shownEn}」、无障碍名却是「${ariaEn}」，两者不一致`);
      await expect(starter(ctx).locator("[data-composer-footer-item='scope']")).toBeVisible();
      await expect(starter(ctx).locator("[data-agent-switcher]")).toBeVisible();
      await ctx.shot("SD1-英文界面-ExecutionSettings");
      return {
        "按钮上的字": "没动过 / 选分步 / 动过直接执行 / 再点回去，四种情形都是「执行设置」，样式类不变",
        弹层: "执行者方式、执行者、勾选框都在；分步时勾选框禁用、写着原因",
        英文界面: `按钮 = aria 名 = 「Execution settings」；底行的项目范围和智能体都在`,
        截图: "SD1-选分步-按钮恒显示 / SD1-动过再点回去-按钮恒显示 / SD1-英文界面-ExecutionSettings",
      };
    },
  },
  {
    id: "SD-2",
    name: "发起页选的审批方式 / 直接执行 / 执行者方式 / 项目范围切页签不丢：看板表单是同一组；表单里改了切回发起页跟着变",
    feature: "发起页 × 草稿（和看板的新建任务表单共用一份，切页签、切页签来回都在）",
    steps: "进指挥台 → 点左栏「新建任务」→ 发起页上审批方式选「人工审核」、项目范围勾一个、执行设置里切一次执行者方式、点一下「方案出来后直接开始执行」（记下动过的值）→ 点页签「看板」读表单 → 表单里审批方式改「智能审核」、项目范围再勾一个 → 截图 → 点页签「会话」读发起页 → 截图",
    expect: "看板表单里：审批方式 = 人工审核、项目范围勾着同一个、执行者方式 = 动过后的那一个、「方案出来后直接开始执行」= 动过的值；目标 / 验收标准两格是空的（发起页不碰）；表单里改的审批方式和项目范围，切回发起页后审批胶囊显示智能审核、项目范围是两个；全程没有建任务",
    needs: "none",
    restore: async (ctx) => {
      // 动过的选择进了草稿：进表单点「取消」清掉，别留给后面的用例。
      await clearDraftViaCancel(ctx);
      await leaveCommand(ctx);
      return "动过的选择进了草稿，已点「取消」清掉";
    },
    // 判别线：切到看板表单四项没跟上来 / 表单里改的切回发起页没跟着变 / 目标或验收标准冒出了字 / 多建了任务 —— 会红
    run: async (ctx) => {
      const before = (await listTasks(ctx)).length;
      await openStart(ctx);
      // 审批方式 → 人工审核（选项是弹层里的普通按钮：第一行是档名、下面一行描述）
      await starter(ctx).locator("button[title='审批方式']").click();
      await starter(ctx).getByRole("button", { name: /^人工审核/ }).click();
      await expect(starter(ctx).locator("button[title='审批方式']")).toContainText("人工审核", { timeout: 8000 });
      // 项目范围 → 勾清单里的第一个项目（第一项是「不限项目」）
      const scopeTrigger = starter(ctx).locator("[data-picker='scope']");
      await scopeTrigger.click();
      const firstProject = ctx.page.getByRole("option").nth(1);
      await expect(firstProject).toBeVisible({ timeout: 20000 });
      const firstPath = await firstProject.getAttribute("data-option");
      if (!firstPath) throw new Error("项目清单里第一个项目的 data-option 读不到（候选还没到齐？）");
      await firstProject.click();
      await expect(scopeTrigger).toHaveAttribute("data-value", firstPath, { timeout: 8000 });
      // 像真人一样收起清单（Esc）：项目清单开着的时候点「执行设置」，那一下会被弹层拿去关自己、胶囊收不到
      await ctx.page.keyboard.press("Escape");
      await expect(ctx.page.locator("[data-scope-popover]")).toBeHidden({ timeout: 5000 });
      // 执行设置：执行者方式切到分步再切回统一（动过、值是统一）；「方案出来后直接开始执行」点一下（动过、值取反）
      await execChip(ctx).click();
      await expect(execPopover(ctx)).toBeVisible({ timeout: 10000 });
      const mode = execMode(ctx);
      await expect(mode).toBeVisible({ timeout: 10000 });
      await mode.locator('[data-executor-mode="per_step"]').click();
      await mode.locator('[data-executor-mode="unified"]').click();
      const auto = execAuto(ctx);
      const autoInitial = await auto.isChecked();
      await auto.click();
      const autoPicked = !autoInitial;
      expect(await auto.isChecked()).toBe(autoPicked);
      await ctx.shot("SD2-发起页-选了四项");
      // 切「看板」：表单里是同一组
      await showBoardOfNew(ctx);
      const form = ccPage(ctx).locator('[data-create-layout="create-task"]');
      await expect(form).toBeVisible({ timeout: 15000 });
      await expect(form.getByRole("radio", { name: "人工审核" })).toHaveAttribute("aria-checked", "true", { timeout: 10000 });
      const formMode = form.getByRole("radiogroup", { name: "执行者方式" });
      await expect(formMode.locator('[data-executor-mode="unified"]')).toHaveAttribute("aria-checked", "true");
      const formAuto = form.locator("[data-create-auto-run]");
      expect(((await formAuto.getAttribute("data-create-auto-run")) || "")) .toBe(autoPicked ? "true" : "false");
      // getByTitle 而不是 CSS 属性选择器：路径里的反斜杠在 CSS 里是转义字符；项目清单读到还要几秒（这台机器上百个项目），另给足时间
      const scopeChip = form.getByTitle(firstPath, { exact: true });
      await expect(scopeChip).toBeVisible({ timeout: 30000 });
      await expect(scopeChip).toHaveAttribute("aria-pressed", "true");
      await expect(form.locator("#command-center-create-goal")).toHaveValue("");
      await expect(form.locator("#command-center-create-acceptance")).toHaveValue("");
      // 在表单里改：审批方式 → 智能审核；项目范围再勾一个（已选的排最前，first 就是刚从发起页带过来的那个；
      // 点第一个还没勾上的。先取它的 title 再按 title 钉住断言——.first() 在点击后重渲染时会重新解析到下一个没勾的）
      await form.getByRole("radio", { name: "智能审核" }).click();
      const secondProject = form.locator("[data-create-scope] button[title][aria-pressed='false']").first();
      await expect(secondProject).toBeVisible({ timeout: 30000 });
      const secondPath = await secondProject.getAttribute("title");
      if (!secondPath) throw new Error("表单项目清单里找不到还没勾上的项目（本机项目清单太小？）");
      const secondChip = form.getByTitle(secondPath, { exact: true });
      await secondChip.click();
      await expect(secondChip).toHaveAttribute("aria-pressed", "true");
      await ctx.shot("SD2-看板表单-同一组-改了两项");
      // 切回「会话」：改过的两项跟着变
      await showChatOfNew(ctx);
      await expect(startPage(ctx)).toBeVisible({ timeout: 15000 });
      await expect(starter(ctx).locator("button[title='审批方式']")).toContainText("智能审核", { timeout: 8000 });
      const dataValue = ((await scopeTrigger.getAttribute("data-value")) || "");
      if (!dataValue.includes(firstPath)) throw new Error(`切回发起页后项目范围里没有第一个项目（data-value=${dataValue}）`);
      if (!dataValue.includes(secondPath)) throw new Error(`切回发起页后项目范围里没有表单里新勾的第二个（data-value=${dataValue}）`);
      await ctx.shot("SD2-切回发起页-跟着变");
      if ((await listTasks(ctx)).length !== before) throw new Error("切页签进出，任务列表里多了任务");
      return {
        发起页选的: "审批方式=人工审核、项目范围=第一个项目、执行者方式动过（统一）、直接执行动过",
        切看板表单: "四项都是同一组；目标 / 验收标准两格是空的",
        表单里改的: "审批方式=智能审核、项目范围多勾一个",
        切回发起页: "审批胶囊=智能审核、项目范围 = 第一个 + 表单新勾的那个",
        建出的任务: 0,
        截图: "SD2-发起页-选了四项 / SD2-看板表单-同一组-改了两项 / SD2-切回发起页-跟着变",
      };
    },
  },
];
