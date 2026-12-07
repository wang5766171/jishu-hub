/**
 * 装包后第八轮反馈（2026-12-05 凌晨；用户原话与裁决见需求2 `00-原始需求.md` §二十二、需求10 `00-原始需求.md`；用例清单
 * 需求2 `tests/06-测试清单.md` §二十九、需求10 `tests/06-测试清单.md`）。
 *
 * 覆盖什么：
 * - EF-1（EC-D1 + EC-G6k 的界面半截）
 *                          指挥台的发起页就是常规新会话页那一屏（标题、输入框、「+」、审批方式胶囊、模型菜单、底行的
 *                          项目范围 + 智能体；没有思考档位、没有工具权限胶囊、没有「填写表单新建」；1440 与 2400 两个宽度
 *                          都量、都截图）；斜杠命令面板里没有扩展命令；手输一条扩展命令 → 弹窗提示、不建任务；
 * - EF-2（ED-D1）          新会话页 ⇄ 新建表单随页签切换，表单里填的切走再切回还在；取消回新会话页；
 * - EF-3（IN-D1 / IN-D2）  输入框下面那一行「项目」和「智能体」之间只隔这一行自己的间距（需求10：用户：「输入框下方的
 *                          项目和智能体选择这俩离着太远了」）——常规新会话页与指挥台的发起页各量一次，1440 与 2400 两个宽度，
 *                          常规页另加一个窄窗口（路径被省略时）；
 * - EF-4（EC-D2 / EC-D3）  发起页上选的四样（智能体 / 模型 / 审批方式 / 项目范围）都进了建任务的入参；「+」挂一个技能
 *                          （有「扩展」分组的话再挂一个扩展）发起，主智能体会话的第一句里带着它、任务标题和目标里不带
 *                          （要模型，flash）。
 *
 * 要模型的另外几条（EB-D1 事项明确不问、EB-D2 真问了只问一次且带「不填」）在 seventh-feedback.mjs 的 SF-3 / SF-4 / SF-4b /
 * SF-4c 里（同一句话发起的全链，出方案期间那一套盯屏幕在那里）。
 *
 * 纪律同 command-center.mjs：只走用户能走的路，CDP 只调读命令做观测；测试建的任务、一次性项目留着（--keep）。
 * 发起页上换掉的智能体 / 模型建完任务会被产品记成「上次选的」：EF-4 动手前记下原来的值，收尾时写回（rememberLastSelection）。
 */
import { DEFAULT_VIEWPORT, expect, readSessionUsers } from "../lib-pw.mjs";
import { normPath, settleWorkspace } from "./common-v0100.mjs";
import {
  cancelTaskGui,
  ccPage,
  ccRestore,
  ccSessionsEntry,
  chatView,
  clearFormDraftViaCancel,
  ENDED,
  ensureNotAutoRun,
  listTasks,
  newTaskButton,
  nonce,
  openCommand,
  prepareProjects,
  rememberLastSelection,
  showBoardOfNew,
  showChatOfNew,
  starter,
  starterInput,
  startPage,
  WIDE_VIEWPORT,
} from "./command-center.mjs";

/** 像真人那样：进指挥台 → 点左栏「新建任务」→ 落在会话页签的新会话页（常规会话页那一屏）。 */
async function openStartPage(ctx) {
  // 包上冷启动的头几十秒，顶部挂着「正在初始化智能体引擎…」，这时斜杠命令清单还是空的（面板写「没有匹配的命令」）。
  // 等横幅没了再操作；开发实例上、已经初始化好的实例上没有这条横幅，直接过（12-05 包上冒烟 EF-1 头一轮败在这里）。
  await ctx.app.gone("正在初始化智能体引擎", 120000);
  await openCommand(ctx);
  await newTaskButton(ctx).click();
  // 发起页给 20 秒（2026-12-08 改）：分派者的工作目录没读到之前那一屏是一片空白，开发实例上实测 0.3～13.5 秒不等
  await expect(startPage(ctx)).toBeVisible({ timeout: 20000 });
  await expect(starterInput(ctx)).toBeEditable({ timeout: 15000 });
}

/** 读斜杠命令面板里的命令：名字和来源（内建命令没有来源；动态命令是 prompt / skill / extension）。先由调用方在输入框里打了「/」。 */
async function readSlashPanel(scope) {
  const items = scope.locator("button[data-slash-name]").filter({ visible: true });
  await expect(items.first()).toBeVisible({ timeout: 15000 });
  return items.evaluateAll((els) =>
    els.map((e) => ({ name: e.getAttribute("data-slash-name"), source: e.getAttribute("data-slash-source") || "local" })),
  );
}

/**
 * 量输入框下面那一行：各项的左右缘、同一行上相邻两项之间的空隙、这一行声明的列间距、第一项（「项目」这一组）和它里面
 * 文字的宽度；另点名量两样（二轮评审 R2-B P1-1：只量「组的盒子右缘 → 智能体」的话，修复前后读数一样——修复前空白
 * 落在组的盒子**里面**，组盒子的右缘没动，撤掉修复它不会红）：
 * - `visibleGap`：项目这一组里**最后一个看得见的东西**（切换钮）的右缘 → 智能体切换器的左缘。智能体切换器按
 *   `data-agent-switcher` 认，不按位置（没有模型行的智能体上，位置上的邻居是别的元素）。
 * - `groupSlack`：项目这一组的右缘 − 组里最后一个东西的右缘。这一组贴着自己的内容时是 0；修复前是一百多像素。
 * `pairGap`（第一项盒子的右缘 → 右边同一行上紧挨着的那一项）照旧记着，判别靠上面两样。
 * jsdom 量不了（没有排版），所以量在开发实例上。
 */
async function measureFooterRow(root) {
  return root.evaluate((node) => {
    const row = node.matches("[data-composer-footer]") ? node : node.querySelector("[data-composer-footer]");
    if (!row) return null;
    const round = (value) => Math.round(value * 10) / 10;
    const items = [...row.children].map((el) => {
      const r = el.getBoundingClientRect();
      return {
        item: el.getAttribute("data-composer-footer-item") || el.getAttribute("aria-label") || el.tagName.toLowerCase(),
        left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width,
      };
    });
    // 同一行上：左右紧挨着，并且上下有重叠。不按「顶边差不到 2px」判——两样东西高度不一样、在这一行里居中，顶边本来
    // 就不齐（项目组 22.5px、切换器 26.25px，差 1.875px，只赢一点点），字号档一调大就会误判成折行（三轮评审 R3）。
    const sameRowNeighbours = (a, b) => b.left >= a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
    // 只量同一行上紧挨着的两项（折行了的不算）。
    const gaps = [];
    for (let i = 1; i < items.length; i++) {
      if (sameRowNeighbours(items[i - 1], items[i])) gaps.push(round(items[i].left - items[i - 1].right));
    }
    const nextOfFirst = items.slice(1).find((it) => sameRowNeighbours(items[0], it));
    const style = getComputedStyle(row);
    const group = row.querySelector("[data-composer-footer-item]");
    const text = group ? group.querySelector("span[title]") : null;
    const lastInGroup = group
      ? ([...group.children].filter((el) => el.getBoundingClientRect().width > 0).pop() ?? null)
      : null;
    const agent = row.querySelector("[data-agent-switcher]");
    const lastBox = lastInGroup?.getBoundingClientRect() ?? null;
    const groupBox = group?.getBoundingClientRect() ?? null;
    return {
      items,
      gaps,
      pairGap: nextOfFirst ? round(nextOfFirst.left - items[0].right) : null,
      declaredGap: style.columnGap,
      rowWidth: Math.round(row.getBoundingClientRect().width),
      firstTextTruncated: text ? text.scrollWidth > text.clientWidth + 1 : null,
      firstGroupWidth: groupBox ? round(groupBox.width) : null,
      firstTextWidth: text ? round(text.getBoundingClientRect().width) : null,
      visibleGap: lastBox && agent ? round(agent.getBoundingClientRect().left - lastBox.right) : null,
      groupSlack: lastBox && groupBox ? round(groupBox.right - lastBox.right) : null,
    };
  });
}

const describeFooter = (geo) =>
  `${geo.items.map((it) => `${it.item} 宽 ${Math.round(it.width * 10) / 10}`).join("；")}；「${geo.items[0]?.item}」到「${geo.items[1]?.item}」空 ${geo.pairGap ?? "（不在同一行）"}px；组里最后一个东西（切换钮）到智能体切换器空 ${geo.visibleGap ?? "（量不到）"}px；组的右缘比它里面最后一个东西靠右 ${geo.groupSlack ?? "（量不到）"}px；同一行相邻两项的空隙 ${geo.gaps.join(" / ") || "（没有）"}px（这一行声明 ${geo.declaredGap}）；第一项文字宽 ${geo.firstTextWidth}、整组宽 ${geo.firstGroupWidth}、文字被省略=${geo.firstTextTruncated}`;

/** 发起页这一屏的版式：标题和输入框都居中在主区里（常规新会话页那一副，不是靠左另画的表单）。 */
async function measureStartLayout(ctx) {
  return starter(ctx).evaluate((root) => {
    const main = root.closest("[data-command-center-main]") ?? root.parentElement;
    const m = main.getBoundingClientRect();
    const h = root.querySelector("[data-start-composer-heading]").getBoundingClientRect();
    // 输入框面板：新会话那一屏的面板类名和常规会话不同（圆角更大），按「包着输入框、宽度是内容列的那一层」找。
    const panel = root.querySelector("textarea").closest("div[class*='message-content-max-width']");
    if (!panel) throw new Error("发起页里找不到输入框面板（输入框外面宽度是内容列的那一层）");
    const p = panel.getBoundingClientRect();
    const center = (r) => (r.left + r.right) / 2;
    return {
      mainWidth: Math.round(m.width),
      mainCenter: Math.round(center(m)),
      headingOffset: Math.round((center(h) - center(m)) * 10) / 10,
      panelOffset: Math.round((center(p) - center(m)) * 10) / 10,
      panelWidth: Math.round(p.width),
      headingAbovePanel: h.bottom <= p.top,
    };
  });
}

/** 版式是否居中（标题、输入框都在主区正中，标题在输入框上方）；不居中返回一句描述，居中返回 null。 */
const layoutProblem = (layout, what) =>
  Math.abs(layout.headingOffset) > 2 || Math.abs(layout.panelOffset) > 2 || !layout.headingAbovePanel
    ? `${what}：发起页的标题 / 输入框没有居中在主区里（标题偏 ${layout.headingOffset}px、输入框偏 ${layout.panelOffset}px、标题在输入框上方=${layout.headingAbovePanel}）——不是常规新会话页那一副版式`
    : null;

export const eighthFeedbackCases = [
  {
    id: "EF-1",
    name: "指挥台的发起页就是常规新会话页那一屏：标题、输入框、「+」、审批方式胶囊、模型、底行的项目范围与智能体；斜杠面板里没有扩展命令、手输也不发",
    feature: "发起页 × 版式（装包后第八轮反馈第 3 条，用户：「直接用如图3所示的新会话页面不就行了吗，相当于图3页面进行适配」）",
    steps: "进指挥台 → 点左栏「新建任务」→ 读新会话页上有什么、量标题和输入框是不是居中 → 截图（1440）→ 窗口拉到 2400 再量、再截一张 → 调回 → 输入「/」读斜杠命令面板 → 回会话工作区新开对话输入「/」读那边的面板 → 再回发起页手输一条那边的扩展命令、点发送 → 看弹窗和任务数",
    expect: "标题「想完成什么？直接说」和输入框都居中在主区里（1440 和 2400 都是；和常规新会话页同一副版式）；有输入框、「+」（添加上下文）、审批方式胶囊（三档之一）、模型菜单、底行「项目范围：不限」和智能体切换器；没有思考档位下拉、没有工具权限的「完全访问」、没有「填写表单新建」；斜杠命令面板里只有提示模板和技能（没有扩展命令）；手输一条扩展命令点发送：弹窗说这里不能用扩展命令、那句话还在输入框里、没有建出任务；截图人看过",
    needs: "none",
    restore: async (ctx) => {
      // 超时 / 中断时 finally 里的驱动已被停用，窗口大小交给运行器用真驱动调回。
      if (!ctx.state.efWide) return null;
      ctx.state.efWide = false;
      await ctx.app.setViewport(DEFAULT_VIEWPORT);
      return { 窗口: "已调回默认尺寸" };
    },
    // 判别线：没有「+」/ 胶囊不是审批方式（还是工具权限）/ 有思考档位下拉 / 有「填写表单新建」/ 标题或输入框不居中 /
    // 斜杠面板里出现扩展命令 / 手输扩展命令被当成一句话发出去（建了任务） —— 会红
    run: async (ctx) => {
      await openStartPage(ctx);
      await expect(startPage(ctx)).toHaveText(/想完成什么/);
      await expect(starterInput(ctx)).toHaveAttribute("placeholder", /登录页|验证码|例如/);
      await expect(starter(ctx).getByRole("button", { name: /^(发送|Send)$/ })).toBeDisabled();
      // 「+」还在（用户：「+号的功能保留」）。
      await expect(starter(ctx).getByRole("button", { name: /^(添加上下文|Add context)$/ })).toBeVisible();
      // 「+」右边那个胶囊是审批方式（用户：「将审批方式换到+号旁边这个完全访问，也就是任务会话这里不选工具权限了，这里选审批方式」）。
      const chip = starter(ctx).locator("button[title='审批方式']");
      await expect(chip).toBeVisible();
      const chipText = ((await chip.textContent()) || "").replace(/\s+/g, "").trim();
      if (!/^(全托管|智能审核|人工审核)$/.test(chipText)) throw new Error(`「+」右边的胶囊写着「${chipText}」，不是三档审批方式之一`);
      await expect(starter(ctx).locator("button[title='访问权限']")).toHaveCount(0);
      await expect(starter(ctx).getByText("完全访问")).toHaveCount(0);
      await expect(starter(ctx).getByRole("button", { name: /^(填写表单新建|Use the form instead)$/ })).toHaveCount(0);
      // 模型菜单在；没有思考档位下拉（任务的分派模型没有这一项）。
      await expect(starter(ctx).locator("[data-model-trigger]")).toBeVisible({ timeout: 20000 });
      await expect(starter(ctx).locator('button[aria-label="思考深度"], button[aria-label="Thinking depth"]')).toHaveCount(0);
      // 底行：项目范围（默认不限）+ 智能体切换器（这页选的智能体就是分派者）。
      await expect(starter(ctx).locator("[data-composer-footer-item='scope']")).toContainText("不限", { timeout: 15000 });
      const switcher = starter(ctx).locator("[data-agent-switcher]");
      await expect(switcher).toBeVisible({ timeout: 15000 });
      const switcherName = (await switcher.getAttribute("data-agent-switcher")) || "";
      if (!switcherName) throw new Error("底行的智能体切换器上没有当前智能体");
      const footerButtons = starter(ctx).locator("[data-composer-footer] button");
      const footerState = await footerButtons.evaluateAll((els) => els.map((e) => e.getAttribute("title") || e.getAttribute("aria-label") || (e.textContent || "").trim()));

      const layout = await measureStartLayout(ctx);
      const problem = layoutProblem(layout, "1440");
      if (problem) throw new Error(problem);
      await ctx.shot("EF1-发起页-1440");
      ctx.state.efWide = true;
      await ctx.app.setViewport(WIDE_VIEWPORT);
      await ctx.app.sleep(600);
      const wide = await measureStartLayout(ctx);
      await ctx.shot("EF1-发起页-2400");
      await ctx.app.setViewport(DEFAULT_VIEWPORT);
      ctx.state.efWide = false;
      const wideProblem = layoutProblem(wide, "2400");
      if (wideProblem) throw new Error(wideProblem);

      // 斜杠命令面板：发起页只列提示模板和技能（扩展命令由引擎立即执行、不起回合，当成任务的第一句发出去任务就停在「还没有方案」）。
      await starterInput(ctx).fill("/");
      const startPanel = await readSlashPanel(starter(ctx));
      const foreign = startPanel.filter((item) => !["local", "prompt", "skill"].includes(item.source));
      if (foreign.length) throw new Error(`发起页的斜杠命令面板里有扩展命令：${foreign.map((f) => `/${f.name}（${f.source}）`).join("、")}`);
      await ctx.shot("EF1-发起页-斜杠命令面板");
      await starterInput(ctx).fill("");

      // 对照：常规新会话页的斜杠面板（同一台机器上有哪些扩展命令）。
      await ccSessionsEntry(ctx).click();
      await settleWorkspace(ctx);
      await ctx.app.newConversation();
      const regularComposer = ctx.app.composer().first();
      await regularComposer.fill("/");
      const regularPanel = await readSlashPanel(ctx.page);
      await ctx.shot("EF1-常规新会话页-斜杠命令面板");
      await regularComposer.fill("");
      const onlyOnRegular = regularPanel.filter((item) => !startPanel.some((s) => s.name === item.name));
      const extensions = regularPanel.filter((item) => item.source === "extension");

      // 手输一条扩展命令（面板里不列，人可能照着常规页的习惯打）：发送时不发出去，弹窗说清楚；那句话留在输入框里；不建任务。
      let typedNote = "常规新会话页上一条扩展命令都没有：「手输扩展命令被拦住」这半没测";
      if (!extensions.length) {
        ctx.warn("这台机器的常规新会话页一条扩展命令都没有：发起页「不列扩展命令、手输也不发」的前提没成立，只核对了面板里的来源");
      } else {
        const command = `/${extensions[0].name}`;
        await openStartPage(ctx);
        const tasksBefore = (await listTasks(ctx)).length;
        await starterInput(ctx).fill(command);
        // 点发送钮（不按回车：面板按子串匹配时，回车可能选中别的命令）。
        await starter(ctx).getByRole("button", { name: /^(发送|Send)$/ }).click();
        const dialog = ctx.page.getByRole("dialog").filter({ hasText: "发起任务时不能用扩展命令" });
        await expect(dialog).toBeVisible({ timeout: 8000 });
        await ctx.shot("EF1-发起页手输扩展命令-弹窗提示");
        await dialog.getByRole("button", { name: /^(知道了|确定|OK|Got it|关闭|Close)$/ }).click();
        await expect(dialog).toBeHidden({ timeout: 5000 });
        await expect(starterInput(ctx)).toHaveValue(command);
        const tasksAfter = (await listTasks(ctx)).length;
        if (tasksAfter !== tasksBefore) throw new Error(`发起页手输扩展命令「${command}」之后任务列表多了任务（${tasksBefore} → ${tasksAfter}）——它被当成一句话发出去了`);
        typedNote = `手输 ${command}：弹窗提示、那句话还在输入框里、没建任务`;
      }
      return {
        版式: `1440：标题偏 ${layout.headingOffset}px、输入框偏 ${layout.panelOffset}px、输入框宽 ${layout.panelWidth}px（主区 ${layout.mainWidth}px）；2400：标题偏 ${wide.headingOffset}px、输入框偏 ${wide.panelOffset}px、输入框宽 ${wide.panelWidth}px（主区 ${wide.mainWidth}px）`,
        "「+」右边的胶囊": `审批方式：${chipText}`,
        底行: `${footerState.join(" / ")}（切换器当前是 ${switcherName}）`,
        发起页的斜杠面板: startPanel.map((i) => `${i.name}（${i.source}）`).join("、") || "（空）",
        只在常规页列出的: onlyOnRegular.map((i) => `${i.name}（${i.source}）`).join("、") || "（无）",
        "手输扩展命令": typedNote,
        截图: "EF1-发起页-1440 / EF1-发起页-2400 / 两张斜杠命令面板 / EF1-发起页手输扩展命令-弹窗提示",
      };
    },
  },
  {
    id: "EF-2",
    name: "新会话页 ⇄ 新建表单随页签切换：表单里打到一半切走再切回还在；取消回新会话页",
    feature: "页签 × 新建（装包后第八轮反馈第 4 条，用户：「填写表单新建的按钮不需要在会话下面保留，我切换上方tab的时候……自然就进入看板的新任务界面」）",
    steps: "进指挥台 → 点左栏「新建任务」→ 新会话页里打半句（不发送）→ 点页签「看板」→ 表单里填目标、验收标准、点一个项目、选「人工审核」→ 截图 → 点页签「会话」→ 看新会话页里那半句还在 → 再点「看板」→ 读表单 → 点「取消」→ 看回到了哪",
    expect: "新会话页里打的那半句切走再切回还在；看板页签里直接是新建任务表单；表单里填的目标 / 验收标准 / 项目范围 / 审批方式切走再切回都还在；取消回「会话」页签的新会话页、表单里填的不再带出来；全程没有建任务；截图人看过",
    needs: "none",
    // 半路失败时表单里会留着东西（草稿在页面内存里，只有「取消」和建成功才清）：经界面看一眼，有就点「取消」。
    restore: (ctx) => clearFormDraftViaCancel(ctx),
    // 判别线：看板页签里不是表单 / 切走再切回草稿丢了 / 新会话页里打的字丢了 / 取消后停在表单或选中了任务 / 建出了任务 —— 会红
    run: async (ctx) => {
      const before = (await listTasks(ctx)).length;
      await openStartPage(ctx);
      const half = `给报表页加导出（e2e ${nonce()}）`;
      await starterInput(ctx).fill(half);
      await showBoardOfNew(ctx);
      await expect(ctx.page.locator("#command-center-create-goal")).toBeVisible();
      await expect(starter(ctx)).toHaveCount(0);
      const goal = `做一个销售报表页，能按月筛选。（e2e ${nonce()}）`;
      await ctx.page.locator("#command-center-create-goal").fill(goal);
      await ctx.page.locator("#command-center-create-acceptance").fill("能按月筛选、能导出 CSV");
      const scopeChip = ccPage(ctx).locator("[data-create-scope] button[title]").first();
      // 项目清单读到之前「项目范围」里一个项目都没有（那一行写着「读取中…」）：表单出来后还要 0～9 秒、机器忙时十秒以上
      //（2026-12-08 开发实例上量过 4 轮，另有一轮等了 10 秒没等到）。先等到有项目可点再点。
      await expect(scopeChip).toBeVisible({ timeout: 20000 });
      await scopeChip.click();
      await expect(scopeChip).toHaveAttribute("aria-pressed", "true");
      await ccPage(ctx).getByRole("radio", { name: "人工审核" }).click();
      await expect(ccPage(ctx).getByRole("radio", { name: "人工审核" })).toHaveAttribute("aria-checked", "true");
      await ctx.shot("EF2-看板页签是表单-填了一半");

      await showChatOfNew(ctx);
      await expect(starterInput(ctx)).toHaveValue(half);
      await ctx.shot("EF2-切回会话-半句还在");
      await showBoardOfNew(ctx);
      await expect(ctx.page.locator("#command-center-create-goal")).toHaveValue(goal);
      await expect(ctx.page.locator("#command-center-create-acceptance")).toHaveValue("能按月筛选、能导出 CSV");
      await expect(scopeChip).toHaveAttribute("aria-pressed", "true");
      await expect(ccPage(ctx).getByRole("radio", { name: "人工审核" })).toHaveAttribute("aria-checked", "true");
      await ctx.shot("EF2-再切回看板-表单内容还在");

      await ccPage(ctx).getByRole("button", { name: /^(取消|Cancel)$/ }).click();
      await expect(startPage(ctx)).toBeVisible({ timeout: 20000 });
      await expect(ctx.page.locator("#command-center-create-goal")).toHaveCount(0);
      // 取消后再进表单是干净的；没有选中任何任务；没有建出任务。
      await showBoardOfNew(ctx);
      await expect(ctx.page.locator("#command-center-create-goal")).toHaveValue("");
      await expect(ctx.page.locator("#command-center-create-acceptance")).toHaveValue("");
      if ((await listTasks(ctx)).length !== before) throw new Error("进进出出表单，任务列表里多了任务");
      await showChatOfNew(ctx);
      if (await ccPage(ctx).locator("[data-task-view]").count()) throw new Error("取消表单后选中了一个任务——应什么都不选");
      return {
        新会话页里打的: "切走再切回还在",
        表单: "看板页签直接是表单；目标 / 验收标准 / 项目范围 / 审批方式切走再切回都在",
        取消: "回会话页签的新会话页，表单清空，没有选中任务",
        建出的任务: 0,
        截图: "EF2-看板页签是表单-填了一半 / EF2-切回会话-半句还在 / EF2-再切回看板-表单内容还在",
      };
    },
  },
  {
    id: "EF-3",
    name: "输入框下面那一行：「项目」和「智能体」之间只隔这一行自己的间距（常规新会话页与指挥台发起页，1440 / 2400）",
    feature: "输入框底行 × 间距（v0.10.0 需求10，用户：「输入框下方的项目和智能体选择这俩离着太远了」）",
    steps: "会话工作区新开对话 → 量底行：「项目」这一组里最后一个东西（切换钮）的右缘到「智能体」切换器的左缘、这一组的右缘是不是贴着它里面的东西 → 截图 → 窗口拉到 2400 再量、再截 → 收窄到 720 让路径显示成省略号再量、再截 → 调回 → 进指挥台点「新建任务」→ 等底行的智能体切换器画出来 → 量发起页底行同样的两样 → 截图 → 窗口拉到 2400 再量、再截 → 调回",
    expect: "常规新会话页底行：「项目路径」这一组贴着自己的内容（组的右缘和它里面切换钮的右缘差不过 1.5 像素），从切换钮到「智能体」切换器看得见的空隙 = 这一行声明的间距（本机 15 像素，上下 1.5）；2400 宽同样；窗口窄到路径被省略时（这一行没折行的话）智能体仍紧跟在后面、间距不变；发起页底行「项目范围」这一组同样两条（1440 与 2400）；截图人看过",
    needs: "none",
    restore: async (ctx) => {
      // 超时 / 中断时 finally 里的驱动已被停用，窗口大小交给运行器用真驱动调回。
      if (!ctx.state.efWide) return null;
      ctx.state.efWide = false;
      await ctx.app.setViewport(DEFAULT_VIEWPORT);
      return { 窗口: "已调回默认尺寸" };
    },
    // 判别线：「项目」这一组的右缘比它里面最后一个东西靠右得多（修复前 125.6 像素：空白留在组的里面）/ 从切换钮到「智能体」
    // 看得见的空隙明显大于声明的间距 / 智能体被挤到别的行 —— 会红。只比「组的盒子右缘 → 智能体」不行，那个读数修复前后一样。
    run: async (ctx) => {
      const TOLERANCE = 1.5;
      /**
       * 这一行合不合规矩，判两样：①「项目」这一组贴着自己的内容（组的右缘 = 组里最后一个东西的右缘）；②从组里最后一个
       * 东西（切换钮）到智能体切换器、看得见的空隙 = 声明的列间距。同一行上其余紧挨着的两项也是这个间距。
       * 只比「组的盒子右缘 → 智能体」不够：修复前空白落在组的盒子里面，那个读数修复前后一样。
       * `wrappedOk`：窄窗口下这一行折了行不算错（只核对了间距的前提没成立，由调用方记一笔）。返回不对的那些。
       */
      const judge = (geo, what, { wrappedOk = false } = {}) => {
        const out = [];
        const declared = Number.parseFloat(geo.declaredGap);
        if (!Number.isFinite(declared)) {
          return [`${what}：这一行的列间距读出来是「${geo.declaredGap}」，不是像素值——量到的空隙 ${geo.gaps.join(" / ") || "（没有）"}px 没法比`];
        }
        if (geo.pairGap === null) {
          if (!wrappedOk) out.push(`${what}：「${geo.items[0]?.item}」右边同一行上没有紧挨着的项（智能体切换器折到别的行去了，或者不在）`);
        } else if (Math.abs(geo.pairGap - declared) > TOLERANCE) {
          out.push(`${what}：「${geo.items[0]?.item}」到「${geo.items[1]?.item}」之间空了 ${geo.pairGap}px（这一行声明的是 ${geo.declaredGap}）`);
        }
        if (geo.groupSlack === null) {
          out.push(`${what}：量不到「${geo.items[0]?.item}」这一组的右缘（这一组不在，或者里面没有东西）`);
        } else if (Math.abs(geo.groupSlack) > TOLERANCE) {
          out.push(`${what}：「${geo.items[0]?.item}」这一组的右缘比它里面最后一个东西的右缘还靠右 ${geo.groupSlack}px——空白留在组的里面，把后面的智能体选择推远了`);
        }
        if (geo.pairGap !== null) {
          if (geo.visibleGap === null) {
            out.push(`${what}：量不到从「${geo.items[0]?.item}」这一组里最后一个东西到智能体切换器的空隙（切换器不在这一行上）`);
          } else if (Math.abs(geo.visibleGap - declared) > TOLERANCE) {
            out.push(`${what}：从「${geo.items[0]?.item}」这一组里最后一个东西（切换钮）到「智能体」切换器，看得见的空隙是 ${geo.visibleGap}px（这一行声明的是 ${geo.declaredGap}）`);
          }
        }
        for (const gap of geo.gaps) {
          if (Math.abs(gap - declared) > TOLERANCE) out.push(`${what}：同一行相邻两项之间空了 ${gap}px（这一行声明的是 ${geo.declaredGap}）`);
        }
        return out;
      };
      const visibleFooter = () => ctx.page.locator("[data-composer-footer]").filter({ visible: true }).first();

      await settleWorkspace(ctx);
      await ctx.app.newConversation();
      await expect(ctx.app.composer().first()).toBeVisible();
      await expect(visibleFooter()).toBeVisible({ timeout: 10000 });
      const regular = await measureFooterRow(visibleFooter());
      if (!regular || regular.items.length < 2) throw new Error(`常规新会话页的输入框下面没有「项目 + 智能体」那一行（读到 ${regular?.items.length ?? 0} 项）`);
      await ctx.shot("EF3-常规新会话页底行-1440");
      const bad = judge(regular, "常规新会话页 1440");
      ctx.state.efWide = true;
      await ctx.app.setViewport(WIDE_VIEWPORT);
      await ctx.app.sleep(600);
      const regularWide = await measureFooterRow(visibleFooter());
      await ctx.shot("EF3-常规新会话页底行-2400");
      bad.push(...judge(regularWide, "常规新会话页 2400"));
      // 路径长到被省略的时候（上限是这一行的 45%：把窗口收窄，让路径显示成省略号）也不把智能体推开。
      await ctx.app.setViewport({ width: 720, height: 900 });
      await ctx.app.sleep(600);
      const regularNarrow = await measureFooterRow(visibleFooter());
      await ctx.shot("EF3-常规新会话页底行-窄窗口路径省略");
      if (!regularNarrow.firstTextTruncated) ctx.warn(`窗口收到 720 宽时路径仍没被省略（文字宽 ${regularNarrow.firstTextWidth}、整组宽 ${regularNarrow.firstGroupWidth}）：「省略时不推开」这半的前提没成立，只核对了间距`);
      if (regularNarrow.pairGap === null) ctx.warn("窗口收到 720 宽时底行折行了：「窄窗口下智能体仍紧跟在后面」的前提没成立（只核对 1440 / 2400）");
      bad.push(...judge(regularNarrow, "常规新会话页窄窗口", { wrappedOk: true }));
      await ctx.app.setViewport(DEFAULT_VIEWPORT);
      ctx.state.efWide = false;

      await openStartPage(ctx);
      // 底行第二项是智能体切换器：候选清单到了才画出来（没到时只有「项目范围」一项），等它在再量。
      await expect(starter(ctx).locator("[data-agent-switcher]")).toBeVisible({ timeout: 20000 });
      const startGeo = await measureFooterRow(starter(ctx));
      if (!startGeo || startGeo.items.length < 2) throw new Error(`发起页的输入框下面没有「项目范围 + 智能体」那一行（读到 ${startGeo?.items.length ?? 0} 项）`);
      await ctx.shot("EF3-发起页底行-1440");
      bad.push(...judge(startGeo, "指挥台发起页 1440"));
      ctx.state.efWide = true;
      await ctx.app.setViewport(WIDE_VIEWPORT);
      await ctx.app.sleep(600);
      const startWide = await measureFooterRow(starter(ctx));
      await ctx.shot("EF3-发起页底行-2400");
      await ctx.app.setViewport(DEFAULT_VIEWPORT);
      ctx.state.efWide = false;
      bad.push(...judge(startWide, "指挥台发起页 2400"));
      if (bad.length) throw new Error(bad.join("；"));
      return {
        "常规新会话页 1440": describeFooter(regular),
        "常规新会话页 2400": describeFooter(regularWide),
        "常规新会话页窄窗口（720）": describeFooter(regularNarrow),
        "指挥台发起页 1440": describeFooter(startGeo),
        "指挥台发起页 2400": describeFooter(startWide),
        截图: "EF3-常规新会话页底行-1440 / -2400 / -窄窗口路径省略 / EF3-发起页底行-1440 / -2400",
      };
    },
  },
  {
    id: "EF-4",
    name: "发起页上选的四样都进了建任务入参；「+」挂一个技能（有扩展分组再挂一个扩展）发起：主智能体会话的第一句里带着它、任务标题和目标里不带",
    feature: "发起页 × 分派者 / 分派模型 / 审批方式 / 项目范围 /「+」（装包后第八轮反馈第 3 条，用户：「图3选择的智能体和模型就是分派智能体，将审批方式换到+号旁边……+号的功能保留，发起任务也可以添加一些技能、扩展等」）",
    steps: "把卡的「自动执行」默认弄成不勾、建一个一次性项目 → 进指挥台 → 点左栏「新建任务」→ 有别的已安装、带 flash 模型的智能体就在底行切一个 → 模型菜单选 flash → 胶囊选「人工审核」→ 底行项目范围选那个一次性项目 → 点「+」→ Skill → 点第一项（有「扩展」分组也挂第一项）→ 打一句目标 → 回车 → 落在新任务的会话页签上 → 读任务详情 → 读主智能体会话的第一句 → 截图 → 取消任务",
    expect: "落在新任务的「会话」页签上；任务的分派模型、审批档、项目范围 = 页面上选的；换了智能体的话分派者也是选的那个；任务目标就是打的那一句、标题里也不带挂的东西（`@[名]`）；主智能体会话的第一条用户消息里带着 `@[名]`；会话里第一条用户气泡画着挂的东西",
    needs: "model",
    timeoutMs: 600000,
    restore: (ctx) => ccRestore(ctx),
    // 判别线：落点不是新任务的会话页签 / 页面上选的没进任务（模型 / 审批档 / 项目范围 / 分派者任一对不上）/ 任务目标或标题里带着
    // `@[名]` / 主智能体会话的第一句里没有它 / 第一条用户气泡里没画它 —— 会红。没有可挂的技能（扩展）时，对应那一半如实记一笔。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      // 不拿用户真实项目清单里的第一个当任务范围：用一次性项目。卡上「自动执行」若默认开着，方案一落地就真去执行——先关掉。
      const autoRunNote = await ensureNotAutoRun(ctx);
      const [proj] = await prepareProjects(ctx, "e2e-ef4-");
      await openStartPage(ctx);
      const startedAt = Date.now();
      await rememberLastSelection(ctx);
      // 候选清单（项目 / 智能体 / 模型）是到了才画的：先等底行的智能体切换器画出来再数东西。刚打开发起页那一下底行只有
      // 「项目范围」、右下角也还没有模型菜单——那时数出来的「没有」只是「还没画」（二轮评审 R2-B P1-3；EF-3 首跑败在同一处）。
      const modelTrigger = starter(ctx).locator("[data-model-trigger]");
      const modelMenu = starter(ctx).locator("[data-model-menu]");
      const flashOption = modelMenu.locator("button[title*='flash' i]");
      const switcher = starter(ctx).locator("[data-agent-switcher]");
      const optionOf = (id) => starter(ctx).locator(`[data-agent-switcher-option="${id}"]`);
      const options = starter(ctx).locator("[data-agent-switcher-option]");
      try {
        await expect(switcher).toBeVisible({ timeout: 20000 });
      } catch {
        ctx.skip("发起页的底行 20 秒内没有画出智能体切换器——候选清单没到齐，这一条的前提不成立");
      }

      // 1）分派者：底行的切换器里有别的已安装、任务能用的智能体就切一个看看（没安装的那几项点了会弹安装引导，不碰）。
      //    切过去以后它的模型菜单里没有 flash 就切回来：测试一律用 flash（12-05 实测：切到一个没配模型的智能体，
      //    任务能建、主智能体那一轮起不来——那是环境里那个智能体没配模型，不是这页的问题）。
      const agents = (await ctx.app.invoke("command_center_agents")) ?? [];
      let agentNote;
      let expectAgent = null;
      const currentId = (await switcher.getAttribute("data-agent-switcher")) || "";
      const labelOf = (id) => agents.find((a) => a.id === id)?.label ?? id;
      const candidate = agents.find((a) => a.id !== currentId && a.usable !== false && a.unusable_reason == null) ?? null;
      if (candidate) {
        // 下拉里的选项是点开才画出来的：先点开，再看那个智能体在不在里面（没点开就数，数出来永远是 0——
        // 二轮评审 R2-B P1-2：以前这里因此从来没切过，日志里却写着「没有别的智能体」）。
        await switcher.click();
        await expect(options.first()).toBeVisible({ timeout: 5000 });
        if (await optionOf(candidate.id).count()) {
          await optionOf(candidate.id).click();
          await expect(switcher).toHaveAttribute("data-agent-switcher", candidate.id, { timeout: 5000 });
          await ctx.app.sleep(900);
          let flashThere = false;
          // 模型菜单是有候选才画的：最多等 10 秒，等不到就是「这个智能体没有可选模型」。
          await expect(modelTrigger).toBeVisible({ timeout: 10000 }).catch(() => {});
          if (await modelTrigger.count()) {
            await modelTrigger.click();
            // 菜单是弹出层：点到它画出来再数选项（刚点完就数会数成 0）。
            await expect(modelMenu).toBeVisible({ timeout: 5000 });
            flashThere = (await flashOption.count()) > 0;
            // 看完就收起（这个菜单不认 Esc，再点一下触发件才收）。
            await modelTrigger.click();
            await expect(modelMenu).toBeHidden({ timeout: 5000 });
          }
          if (flashThere) {
            expectAgent = candidate.id;
            agentNote = `切到 ${candidate.label}`;
          } else {
            // 切回原来那个。
            await switcher.click();
            await optionOf(currentId).click();
            await expect(switcher).toHaveAttribute("data-agent-switcher", currentId, { timeout: 5000 });
            agentNote = `切到 ${candidate.label} 看了一眼：它的模型菜单里没有 flash，切回 ${labelOf(currentId)}`;
          }
        } else {
          // 不在候选里：把下拉收起来（再点一下切换器），如实记一笔。
          await switcher.click();
          await expect(options.first()).toBeHidden({ timeout: 5000 });
          agentNote = `${candidate.label} 不在切换器的候选里，没切`;
        }
      } else {
        agentNote = "任务能用的智能体只有一个，没切";
      }

      // 2）分派模型：菜单里选 flash（测试一律用 flash；这一组建完任务会被记成「上次选的」，收尾写回）。
      // 右下角的模型菜单是有候选才画的：最多等 20 秒，等不到就是「分派者没有可选模型」，如实跳过并写明等了多久。
      await expect(modelTrigger).toBeVisible({ timeout: 20000 }).catch(() => {});
      if (!(await modelTrigger.count())) {
        ctx.skip(`分派者（${agentNote}）没有可选模型：发起页右下角 20 秒内没有画出模型菜单——先把它的模型配上再跑`);
      }
      await expect(modelTrigger).toBeVisible({ timeout: 15000 });
      await modelTrigger.click();
      await expect(modelMenu).toBeVisible({ timeout: 5000 });
      if (!(await flashOption.count())) {
        await modelTrigger.click();
        await expect(modelMenu).toBeHidden({ timeout: 5000 });
        ctx.skip("发起页的模型候选里没有 flash——先把聊天页的模型换成 flash 再跑");
      }
      const modelValue = (await flashOption.first().getAttribute("title")) ?? "";
      await flashOption.first().click();
      await expect(modelTrigger).toHaveAttribute("title", /flash/i, { timeout: 5000 });
      // 3）审批方式：选「人工审核」。
      const chip = starter(ctx).locator("button[title='审批方式']");
      await chip.click();
      await starter(ctx).getByRole("button", { name: /^人工审核/ }).click();
      await expect(chip).toContainText("人工审核");
      // 4）项目范围：选那一次性项目（第一项是「不限」）。
      const scopeTrigger = starter(ctx).locator("[data-picker='scope']");
      await expect(scopeTrigger).toBeEnabled({ timeout: 15000 });
      await scopeTrigger.click();
      const scopeOptions = ctx.page.locator("[role='option'][data-option]").filter({ visible: true });
      await expect(scopeOptions.first()).toBeVisible({ timeout: 5000 });
      const scopeValues = await scopeOptions.evaluateAll((els) => els.map((e) => e.getAttribute("data-option") || ""));
      const scopeIndex = scopeValues.findIndex((value) => value && normPath(value) === normPath(proj.dir));
      if (scopeIndex < 0) {
        await ctx.page.keyboard.press("Escape");
        ctx.skip(`发起页的项目范围里没有刚登记的一次性项目「${proj.name}」（候选 ${scopeValues.length - 1} 个）`);
      }
      const scopePath = scopeValues[scopeIndex];
      await scopeOptions.nth(scopeIndex).click();
      await expect(scopeTrigger).toHaveAttribute("data-value", scopePath);
      // 5）「+」→ Skill → 第一项（有「扩展」分组的话再挂它的第一项）：往输入框里插 `@[名]`。
      const plusButton = starter(ctx).getByRole("button", { name: /^(添加上下文|Add context)$/ });
      /** 打开「+」，进某个分组（Skill / 扩展），点该类别的第一项。没有这个分组或组里没有东西 → null（菜单留着开着，调用方收）。 */
      const attachFirstOf = async (category, sectionName) => {
        await plusButton.click();
        const menu = ctx.app.plusMenu();
        await expect(menu).toBeVisible({ timeout: 5000 });
        const group = menu.locator("button[aria-expanded]").filter({ hasText: new RegExp(`^${sectionName}`) });
        if (!(await group.count())) return null;
        await group.click();
        const first = menu.locator(`button[data-tool-category='${category}']`).first();
        if (!(await first.count())) return null;
        const name = (await first.getAttribute("data-tool-name")) ?? "";
        await first.click();
        return name ? { token: `@[${name}]`, name } : null;
      };
      const skill = await attachFirstOf("skill", "Skill");
      const extension = skill ? await attachFirstOf("extension", "扩展|Extensions?") : null;
      // 没挂成的时候「+」菜单还开着：收起来（这类自绘菜单不认 Esc，用驱动库的收弹层）。
      if (await ctx.app.plusMenu().isVisible().catch(() => false)) await ctx.app.dismiss();
      if (!skill) ctx.warn("这台机器上「+」里没有可挂的技能：「挂技能发起」这半没测（页面上选的四样照常验）");
      const attached = [skill, extension].filter(Boolean);
      const bad = [];
      // 「+」点完那一项，产品自己往输入框里插了 `@[名]`：核对它（二轮评审 R2-B P2-7：下面会重写整段，不先核对的话
      // 「+」的插入坏了这条用例发现不了）。
      const inserted = await starterInput(ctx).inputValue();
      for (const a of attached) {
        if (!inserted.includes(a.token)) {
          bad.push(`点「+」里的「${a.name}」之后，输入框里没有出现 ${a.token}（读到：「${inserted.slice(0, 60)}」）——「+」的插入没起作用`);
        }
      }

      const goal = `给项目「${proj.name}」写一份使用说明文档。（e2e ${nonce()}）`;
      await starterInput(ctx).fill(`${attached.map((a) => a.token).join(" ")}${attached.length ? " " : ""}${goal}`);
      await expect(starter(ctx).getByRole("button", { name: /^(发送|Send)$/ })).toBeEnabled({ timeout: 20000 });
      const before = new Set((await listTasks(ctx)).map((t) => t.id));
      await starterInput(ctx).press("Enter");
      let task = null;
      for (let i = 0; i < 40 && !task; i++) {
        task = (await listTasks(ctx)).find((t) => !before.has(t.id)) ?? null;
        if (!task) await ctx.app.sleep(300);
      }
      if (!task) throw new Error("回车之后任务列表里没有多出任务");
      (ctx.state.ccTasks ??= []).push(task.id);

      // 页面上选的 → 任务详情（刚建完那一下后端可能还没把详情读全：读到分派模型为止，最多等 6 秒）。
      let t = null;
      for (let i = 0; i < 15; i++) {
        t = (await ctx.app.invoke("command_center_get_task", { taskId: task.id })).task;
        if (t.dispatcher_provider) break;
        await ctx.app.sleep(400);
      }
      const slash = modelValue.indexOf("/");
      const provider = modelValue.slice(0, slash);
      const model = modelValue.slice(slash + 1);
      if (t.dispatcher_provider !== provider || t.dispatcher_model !== model) {
        bad.push(`分派模型：页面选的是 ${modelValue}，任务里是 ${t.dispatcher_provider}/${t.dispatcher_model}`);
      }
      if (t.tier !== "manual_review") bad.push(`审批档：页面选的是 人工审核，任务里是 ${t.tier}`);
      const scope = (t.project_scope ?? []).map(normPath);
      if (scope.length !== 1 || scope[0] !== normPath(scopePath)) bad.push(`项目范围：页面选的是 ${scopePath}，任务里是 ${JSON.stringify(t.project_scope)}`);
      if (expectAgent && t.dispatcher_agent_id !== expectAgent) bad.push(`分派者：页面切到了 ${expectAgent}，任务里是 ${t.dispatcher_agent_id}`);
      if (t.goal.trim() !== goal) bad.push(`任务目标是「${t.goal.slice(0, 60)}」，应是打的那一句（不带挂的东西）「${goal.slice(0, 40)}」`);
      for (const a of attached) {
        if (String(t.title ?? "").includes(a.token) || String(t.title ?? "").includes(a.name)) {
          bad.push(`任务标题「${String(t.title).slice(0, 60)}」里带着挂上去的「${a.name}」`);
        }
      }

      // 落在新任务的「会话」页签上（校验落点：是这一个任务的会话页签）。
      await expect(chatView(ctx, task.id)).toBeVisible({ timeout: 20000 });
      const conv = ccPage(ctx).locator("[data-lead-conversation]");
      await expect(conv).toBeVisible({ timeout: 30000 });

      // 主智能体会话的第一句里带着挂的东西（会话落盘的原文）。
      let sessionNote = attached.length ? "" : "（没挂技能）";
      if (attached.length) {
        // 分派者的会话是建完任务才拉起来的：会话号最多等 20 秒。
        let info = null;
        for (let i = 0; i < 40 && !info?.session_id; i++) {
          info = await ctx.app.invoke("command_center_lead_session", { taskId: task.id }).catch(() => null);
          if (!info?.session_id) await ctx.app.sleep(500);
        }
        const sessionId = info?.session_id;
        if (!sessionId) {
          bad.push("任务建完了，分派者的会话号还没解析出来（没读到第一句）");
        } else {
          const wanted = attached.map((a) => a.token);
          let read = null;
          for (let i = 0; i < 30 && !wanted.every((token) => read?.found?.[token]?.user); i++) {
            read = readSessionUsers(String(sessionId).slice(0, 8), startedAt - 1000, wanted);
            if (!wanted.every((token) => read?.found?.[token]?.user)) await ctx.app.sleep(500);
          }
          const missing = wanted.filter((token) => !read?.found?.[token]?.user);
          sessionNote = missing.length ? `会话落盘里没找到 ${missing.join("、")}` : `第一句用户消息里带着 ${wanted.join("、")}`;
          if (missing.length) bad.push(`主智能体会话的第一句里没有 ${missing.join("、")}`);
        }
      }
      // 第一条用户气泡画着挂的东西：等它画出来（最多 15 秒）；画不出来就如实记「没核对」，不悄悄算过。
      let bubbleText = "";
      if (attached.length) {
        const firstBubble = conv.locator('[data-user-message="true"]').first();
        try {
          await expect(firstBubble).toBeVisible({ timeout: 15000 });
        } catch {
          ctx.warn("会话里第一条用户气泡 15 秒还没画出来：「气泡里画着挂的东西」没核对（见截图）");
        }
        bubbleText = ((await firstBubble.textContent().catch(() => "")) || "").replace(/\s+/g, " ");
        if (bubbleText) {
          for (const a of attached) {
            if (!bubbleText.includes(a.name)) bad.push(`会话里第一条用户气泡里没有「${a.name}」（读到：${bubbleText.slice(0, 60)}）`);
          }
        }
      }
      await ctx.shot(`EF4-发起后落在会话-${nonce()}`);
      const current = t.status;
      if (!ENDED.includes(current)) await cancelTaskGui(ctx, task.id);
      if (bad.length) throw new Error(bad.join("；"));
      return {
        任务: task.id.slice(0, 8),
        页面上选的: `模型 ${modelValue} / 人工审核 / 项目范围 ${proj.name} / ${agentNote}`,
        任务里记的: `${t.dispatcher_agent_id} · ${t.dispatcher_provider}/${t.dispatcher_model} · ${t.tier} · 范围 ${JSON.stringify(t.project_scope)}`,
        任务标题: String(t.title ?? "").slice(0, 60),
        任务目标: t.goal.slice(0, 60),
        "「+」挂的": attached.length ? attached.map((a) => a.token).join("、") : "（这台机器没有可挂的技能，这半没测）",
        主智能体会话第一句: sessionNote,
        会话里第一条气泡: attached.length ? (bubbleText ? bubbleText.slice(0, 60) : "（没画出来，见截图）") : "（没挂技能，不核对）",
        自动执行默认: autoRunNote,
        收尾: `${current} → 已取消任务（数据留着）`,
      };
    },
  },
];
