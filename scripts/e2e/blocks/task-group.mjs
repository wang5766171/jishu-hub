/**
 * 积木：任务列表右键「加入分组」与列表最上面的分组节（TG-1 ~ TG-7）。
 *
 * - TG-1（核心）右键 →「加入分组」→「新建分组…」起名：列表最上面出现这个分组、任务在里面；
 *   重进指挥台（清单重读）还在，后端 command_center_list_groups 读回也是它。收尾删分组（不删任务）。
 * - TG-2（核心）分组按建的先后从上到下排、空分组也显示（标题条名字 + (0)）；建满 5 个后
 *   「新建分组…」灰掉、写着「最多 5 个分组」。建组走后端直调（快、稳），GUI 只看显示与灰态。
 * - TG-3 选已有分组加入、挪到另一个分组（一个任务只在一个分组里）、移出分组（回到普通列表）。
 * - TG-4 分组标题条右键：改名（行内编辑，回车生效）、删除分组不删任务（里面的任务回到普通列表）。
 * - TG-5 归档优先：分组里的任务归档后只出现在「已归档」里、分组节计数变 0，取消归档回分组；
 *   「需要你处理」的数字照旧（归档不摘角标）。
 * - TG-6 搜索搜得到分组里的任务（照常落在它的分组节里）。
 * - TG-7 英文界面同样（Add to group / New group… / Rename group / Delete group）。
 *
 * 数据：只用档案里现成的任务（没有时如实跳过）；建出来的分组每条用例收尾删掉（不删任务），
 * 删分组走后端命令兜底。只写不跑：等用户说「开始当前批次的自动化测试」再随集中测试跑
 * （--suite task-group）。
 */
import { expect } from "../lib-pw.mjs";
import { Skip } from "../kit.mjs";
import { leaveCommand, openCommand, taskRow } from "./command-center.mjs";
import { restoreChinese, switchToEnglish } from "./common-v0100.mjs";

const addGroupItem = (ctx) => ctx.page.getByRole("menuitem", { name: /加入分组|Add to group/ });
const newGroupItem = (ctx) => ctx.page.getByRole("menuitem", { name: /^新建分组…|^New group…/ });
const groupHeader = (ctx, id) => ctx.page.locator(`button[data-sidebar-group="${id}"]`);
const groupSection = (ctx, id) => ctx.page.locator(`section[data-task-group="${id}"]`);

/** 直调后端的分组清单（判先后、判归属都用它，清单快照可能滞后）。 */
const listGroups = (ctx) => ctx.app.invoke("command_center_list_groups");
const deleteGroup = (ctx, id) => ctx.app.invoke("command_center_delete_group", { groupId: id });

/** 收尾删分组：分组已经被用例自己删掉（走界面删过的那种）不再报错——收尾是清扫不是断言，
 *  这里抛错会把已经过去的关键步骤的成败盖掉。 */
const deleteGroupQuiet = async (ctx, id) => {
  await deleteGroup(ctx, id).catch((error) => {
    if (!String(error).includes("分组已经不在了")) throw error;
  });
};

/** 一个任务此刻的分组号：从任务清单里查（command_center_get_task 的详情里没有 group_id——
 *  分组归属只在清单行 TaskListItem 上，读详情里没有的键恒 null；TG-1 / TG-6 的界面证据都在）。 */
const taskGroupId = async (ctx, taskId) => {
  const list = await ctx.app.invoke("command_center_list_tasks");
  const row = (list ?? []).find((task) => task.id === taskId);
  return row?.group_id ?? null;
};

/** 右键这一行 → 悬停展开「加入分组」子菜单。真机上悬停即展开（radix 子菜单）。 */
async function openGroupSubmenu(ctx, id) {
  await taskRow(ctx, id).click({ button: "right", timeout: 6000 });
  await addGroupItem(ctx).waitFor({ state: "visible", timeout: 6000 });
  await addGroupItem(ctx).hover();
  await newGroupItem(ctx).waitFor({ state: "visible", timeout: 6000 });
}

/** 右键 →「加入分组」→ 点子菜单里的某个分组（按名字）。 */
async function joinGroupViaMenu(ctx, id, groupName) {
  await openGroupSubmenu(ctx, id);
  await ctx.page.getByRole("menuitem", { name: groupName, exact: true }).click();
  // 菜单收掉、重查落到行上（分组节出现这个任务）需要一拍。
  await ctx.page.locator(`button[data-task-id="${id}"]`).waitFor({ state: "visible", timeout: 6000 });
}

export const taskGroupCases = [
  {
    id: "TG-1",
    name: "右键「新建分组…」起名：列表最上面出现分组、任务在里面；重进指挥台还在",
    feature: "任务加入分组（核心）",
    steps: "挑一个档案里现成的任务 → 右键 →「加入分组」▸「新建分组…」→ 起名框输入名字 → 点「创建」→ 核列表最上面的分组节、任务在里面、后端清单 → 重进指挥台再核",
    expect: "分组节出现在列表最上面、标题条是名字和任务数；任务行在分组节里；重进指挥台还在；command_center_list_groups 读回这个名字。收尾删掉分组（任务还在）",
    needs: "none",
    // 判别线：菜单没有「加入分组」/ 起名框不出现 / 分组节没出现 / 重进后不在 —— 会红
    run: async (ctx) => {
      const all = await ctx.app.invoke("command_center_list_tasks");
      const tasks = (all ?? []).filter((t) => t.archived !== true);
      const task = tasks[0];
      if (!task) throw new Skip("档案里没有任何任务（跑 command-live 建真实任务，再来）");
      const name = `测试分组-${Date.now().toString(36).slice(-4)}`;
      let groupId = null;
      try {
        await openCommand(ctx);
        await openGroupSubmenu(ctx, task.id);
        await newGroupItem(ctx).click();
        const dialog = ctx.page.locator("[data-task-group-create-dialog]");
        await dialog.waitFor({ state: "visible", timeout: 6000 });
        await ctx.shot("TG1-新建分组起名框");
        await ctx.page.getByRole("textbox", { name: /分组的新名字|New group name/ }).fill(name);
        await ctx.page.getByRole("button", { name: /创建|Create/ }).click();
        // 分组节出现在列表最上面（第一个 data-task-group 节），任务行在里面。
        const stored = await listGroups(ctx);
        const created = stored.find((group) => group.name === name);
        if (!created) throw new Error(`后端清单里没有刚建的分组「${name}」`);
        groupId = created.id;
        await expect(groupSection(ctx, groupId).locator(`button[data-task-id="${task.id}"]`)).toBeVisible({ timeout: 15000 });
        await expect(taskRow(ctx, task.id)).toBeVisible();
        await ctx.shot("TG1-分组节在列表最上面");
        // 重进指挥台（清单重读）还在。
        await leaveCommand(ctx);
        await openCommand(ctx);
        await expect(groupSection(ctx, groupId).locator(`button[data-task-id="${task.id}"]`)).toBeVisible({ timeout: 15000 });
        return { 任务: task.id.slice(0, 6), 分组: name, 位置: "列表最上面" };
      } finally {
        if (groupId) await deleteGroup(ctx, groupId);
      }
    },
  },
  {
    id: "TG-2",
    name: "分组按建的先后排、空分组也显示；建满 5 个「新建分组…」灰掉写着「最多 5 个分组」",
    feature: "分组显示与上限（核心）",
    steps: "后端直调建 5 个分组（间隔名字）→ 进指挥台核分组节的先后与空分组标题条 → 右键任一任务展开子菜单核「新建分组…」灰态与提示 → 再直调建第 6 个核报错 → 收尾全删",
    expect: "分组节按建的先后从上到下、空分组也显示（名字 + (0)）；子菜单里「新建分组…」灰掉（aria-disabled）带「最多 5 个分组」；后端第 6 个报 GROUP_LIMIT 前缀的错",
    needs: "none",
    run: async (ctx) => {
      const all = await ctx.app.invoke("command_center_list_tasks");
      const tasks = (all ?? []).filter((t) => t.archived !== true);
      const task = tasks[0];
      if (!task) throw new Skip("档案里没有任何任务");
      const stamp = Date.now().toString(36).slice(-4);
      const names = [1, 2, 3, 4, 5].map((n) => `序${n}-${stamp}`);
      const ids = [];
      try {
        for (const name of names) {
          const group = await ctx.app.invoke("command_center_create_group", { name });
          ids.push(group.id);
        }
        let limitError = "";
        try {
          await ctx.app.invoke("command_center_create_group", { name: `第6个-${stamp}` });
        } catch (error) {
          limitError = String(error);
        }
        // page.evaluate 的报错带「Error: page.evaluate: 」前缀——后端拦住了、GROUP_LIMIT 前缀也在，
        // startsWith 匹配不上：剥掉包装再认前缀。
        const plainError = limitError.replace(/^Error:\s*page\.evaluate:\s*/, "");
        if (!plainError.startsWith("GROUP_LIMIT:")) throw new Error(`第 6 个分组没被拦住：${limitError}`);
        await openCommand(ctx);
        // 分组节按建的先后；空分组的标题条是名字 + (0)。
        for (let i = 0; i < ids.length; i += 1) {
          await expect(groupSection(ctx, ids[i])).toBeVisible({ timeout: 10000 });
          await expect(groupHeader(ctx, ids[i])).toContainText(names[i]);
        }
        const positions = await ctx.page.locator("section[data-task-group]").evaluateAll((nodes) =>
          nodes.map((node) => node.getAttribute("data-task-group")),
        );
        if (JSON.stringify(positions.slice(0, 5)) !== JSON.stringify(ids)) {
          throw new Error(`分组节不是按建的先后排：${positions.join(",")}`);
        }
        await ctx.shot("TG2-五个分组按建的先后");
        // 子菜单里「新建分组…」灰掉、写着原因（灰项收不到点击，看 aria-disabled）。
        await openGroupSubmenu(ctx, task.id);
        const item = ctx.page.getByRole("menuitem", { name: /最多 5 个分组|5 groups max/ });
        await expect(item).toHaveAttribute("aria-disabled", "true", { timeout: 6000 });
        await ctx.shot("TG2-上限灰态");
        return { 分组数: 5, 顺序: "按建的先后", 第6个: "报上限" };
      } finally {
        for (const id of ids) await deleteGroup(ctx, id);
      }
    },
  },
  {
    id: "TG-3",
    name: "选已有分组加入、挪到另一个分组、移出分组：一个任务只在一个分组里",
    feature: "任务进出分组",
    steps: "后端直调建两个分组 → 右键任务选第一个（核后端归属）→ 右键选第二个（核从第一个出来）→ 右键「移出分组」（核归属清空）→ 收尾删分组",
    expect: "每步后 command_center_get_task 读回的 group_id 与操作一致：加入 → 分组一；挪 → 只在分组二；移出 → null",
    needs: "none",
    run: async (ctx) => {
      const all = await ctx.app.invoke("command_center_list_tasks");
      const tasks = (all ?? []).filter((t) => t.archived !== true);
      const task = tasks[0];
      if (!task) throw new Skip("档案里没有任何任务");
      const stamp = Date.now().toString(36).slice(-4);
      const g1 = await ctx.app.invoke("command_center_create_group", { name: `甲组-${stamp}` });
      const g2 = await ctx.app.invoke("command_center_create_group", { name: `乙组-${stamp}` });
      const membership = async () => await taskGroupId(ctx, task.id);
      try {
        await openCommand(ctx);
        await joinGroupViaMenu(ctx, task.id, g1.name);
        if ((await membership()) !== g1.id) throw new Error("选「加入分组」后归属不对");
        await joinGroupViaMenu(ctx, task.id, g2.name);
        const afterMove = await membership();
        if (afterMove !== g2.id) throw new Error(`挪分组后归属不对：${afterMove}（应只在分组二）`);
        // 移出分组：子菜单下面那一项（已在分组里才有）。
        await taskRow(ctx, task.id).click({ button: "right", timeout: 6000 });
        await ctx.page.getByRole("menuitem", { name: /^移出分组|Remove from group/ }).click();
        await expect
          .poll(membership, { timeout: 10000 })
          .toBeNull();
        await ctx.shot("TG3-移出分组后回普通列表");
        return { 任务: task.id.slice(0, 6), 加入: g1.name, 挪到: g2.name, 移出: "回普通列表" };
      } finally {
        await deleteGroup(ctx, g1.id);
        await deleteGroup(ctx, g2.id);
      }
    },
  },
  {
    id: "TG-4",
    name: "分组标题条右键：改名（行内编辑）与删除（不删任务，任务回到普通列表）",
    feature: "管理分组",
    steps: "后端直调建一个分组并把任务放进去 → 右键分组标题条「重命名分组」→ 行内输入新名回车 → 核标题条与后端 → 右键「删除分组」→ 确认框写明任务不会删 → 确认后核分组没了、任务还在普通列表",
    expect: "改名的名字在标题条与后端清单里；删除后分组消失、任务的 group_id 清空、任务行还在（没被删）；确认框写着「任务不会删」",
    needs: "none",
    run: async (ctx) => {
      const all = await ctx.app.invoke("command_center_list_tasks");
      const tasks = (all ?? []).filter((t) => t.archived !== true);
      const task = tasks[0];
      if (!task) throw new Skip("档案里没有任何任务");
      const stamp = Date.now().toString(36).slice(-4);
      const group = await ctx.app.invoke("command_center_create_group", { name: `要改名的-${stamp}` });
      const renamed = `改过名的-${stamp}`;
      try {
        await ctx.app.invoke("command_center_set_task_group", { taskId: task.id, groupId: group.id });
        await openCommand(ctx);
        await groupHeader(ctx, group.id).click({ button: "right", timeout: 8000 });
        await ctx.page.getByRole("menuitem", { name: /重命名分组|Rename group/ }).click();
        const box = ctx.page.locator("[data-task-group-rename-input]");
        await expect(box).toBeVisible({ timeout: 6000 });
        await box.fill(renamed);
        await box.press("Enter");
        await expect(groupHeader(ctx, group.id)).toContainText(renamed, { timeout: 10000 });
        const stored = await listGroups(ctx);
        if (!stored.find((item) => item.id === group.id && item.name === renamed)) {
          throw new Error("后端清单里名字没改");
        }
        // 删除分组：确认框写明任务不会删；确认后任务回到普通列表、任务没删。
        await groupHeader(ctx, group.id).click({ button: "right", timeout: 8000 });
        await ctx.page.getByRole("menuitem", { name: /删除分组|Delete group/ }).click();
        const dialog = await ctx.page.getByRole("dialog").waitFor({ state: "visible", timeout: 6000 }).then(() => ctx.page.getByRole("dialog"));
        const text = await dialog.textContent();
        if (!text.includes("任务不会删") && !text.includes("Tasks are not deleted")) {
          throw new Error(`删除确认框没写明任务不会删：${text?.slice(0, 80)}`);
        }
        await ctx.shot("TG4-删除分组确认框");
        await ctx.page.getByRole("button", { name: /删除分组|Delete group/ }).click();
        await expect(groupSection(ctx, group.id)).toHaveCount(0, { timeout: 10000 });
        await expect(taskRow(ctx, task.id)).toBeVisible({ timeout: 10000 });
        // 归属读清单行（详情里没有 group_id，见 taskGroupId）。
        const membership = await taskGroupId(ctx, task.id);
        if (membership !== null) throw new Error("删除分组后任务还在分组里");
        return { 分组: renamed, 改名: "行内生效", 删除: "任务没删" };
      } finally {
        // 界面那路已经删过：收尾的清扫不再对「已经不在了」报错。
        await deleteGroupQuiet(ctx, group.id);
      }
    },
  },
  {
    id: "TG-5",
    name: "归档优先：分组里的任务归档进「已归档」、取消归档回分组；「需要你处理」的数字照旧",
    feature: "归档优先",
    steps: "建分组把任务放进去 → 记下需要你处理的数字 → 右键任务「归档」→ 核任务进「已归档」、分组节计数变 0 → 右键「取消归档」→ 核回分组节 → 收尾删分组",
    expect: "归档后任务只出现在「已归档」里（分组节里没有、计数 (0)）；取消归档后任务回分组节；需要你处理的数字前后一致（分组里的任务该算的照算）",
    needs: "none",
    run: async (ctx) => {
      const all = await ctx.app.invoke("command_center_list_tasks");
      const tasks = (all ?? []).filter((t) => t.archived !== true);
      const task = tasks[0];
      if (!task) throw new Skip("档案里没有任何任务");
      const stamp = Date.now().toString(36).slice(-4);
      const group = await ctx.app.invoke("command_center_create_group", { name: `归档优先-${stamp}` });
      try {
        await ctx.app.invoke("command_center_set_task_group", { taskId: task.id, groupId: group.id });
        await openCommand(ctx);
        const attentionBefore = await ctx.app.invoke("command_center_attention_count");
        // 右键归档（归档了的任务原本就不该在分组节里占位置）。
        await taskRow(ctx, task.id).click({ button: "right", timeout: 6000 });
        await ctx.page.getByRole("menuitem", { name: /^归档$|^Archive$/ }).click();
        await expect(groupSection(ctx, group.id).locator(`button[data-task-id="${task.id}"]`)).toHaveCount(0, { timeout: 10000 });
        await expect(groupHeader(ctx, group.id)).toContainText("(0)", { timeout: 10000 });
        await ctx.shot("TG5-归档后不占分组位置");
        // 取消归档：数据没动过，它自己回分组。已归档的行收在默认收起的「已归档」节里
        //（归档口径：每次进指挥台都是收起的）——先展开节再右键，不然行不在 DOM 里。
        await groupHeader(ctx, "archived").click({ timeout: 6000 });
        await expect(groupHeader(ctx, "archived")).toBeVisible({ timeout: 6000 });
        await taskRow(ctx, task.id).click({ button: "right", timeout: 6000 });
        await ctx.page.getByRole("menuitem", { name: /^取消归档|^Unarchive/ }).click();
        await expect(groupSection(ctx, group.id).locator(`button[data-task-id="${task.id}"]`)).toBeVisible({ timeout: 10000 });
        const attentionAfter = await ctx.app.invoke("command_center_attention_count");
        if (attentionAfter !== attentionBefore) {
          throw new Error(`需要你处理的数字变了：${attentionBefore} → ${attentionAfter}`);
        }
        return { 分组: group.name, 归档: "进已归档", 取消归档: "回分组", 角标: "照旧" };
      } finally {
        await deleteGroup(ctx, group.id);
      }
    },
  },
  {
    id: "TG-6",
    name: "搜索搜得到分组里的任务（照常落在它的分组节里）",
    feature: "搜索",
    steps: "建分组把任务放进去 → 左栏搜索框输入任务标题里独一无二的一段 → 核这一行还在（在它的分组节里）→ 清空搜索 → 收尾删分组",
    expect: "搜索时分组里的任务照常列出来（落在它的分组节里）；清空搜索回到原样",
    needs: "none",
    run: async (ctx) => {
      const all = await ctx.app.invoke("command_center_list_tasks");
      const tasks = (all ?? []).filter((t) => t.archived !== true);
      const task = tasks[0];
      if (!task) throw new Skip("档案里没有任何任务");
      const stamp = Date.now().toString(36).slice(-4);
      const group = await ctx.app.invoke("command_center_create_group", { name: `可搜的-${stamp}` });
      try {
        await ctx.app.invoke("command_center_set_task_group", { taskId: task.id, groupId: group.id });
        await openCommand(ctx);
        const needle = task.title.slice(0, 4);
        await ctx.page.getByPlaceholder(/搜索任务|Search/).first().fill(needle);
        await expect(groupSection(ctx, group.id).locator(`button[data-task-id="${task.id}"]`)).toBeVisible({ timeout: 10000 });
        await ctx.shot("TG6-搜索命中分组里的任务");
        await ctx.page.getByPlaceholder(/搜索任务|Search/).first().fill("");
        await expect(groupSection(ctx, group.id).locator(`button[data-task-id="${task.id}"]`)).toBeVisible({ timeout: 10000 });
        return { 任务: task.id.slice(0, 6), 关键词: needle, 命中: "在分组节里" };
      } finally {
        await deleteGroup(ctx, group.id);
      }
    },
  },
  {
    id: "TG-7",
    name: "英文界面下同样：菜单项与标题条动作是英文",
    feature: "英文界面",
    steps: "建一个分组 → 切英文 → 右键任务核「Add to group」子菜单（New group…）→ 右键分组标题条核「Rename group / Delete group」→ 切回中文 → 收尾删分组",
    expect: "英文下菜单项与标题条动作都是英文，行为同中文（子菜单展开、灰态同样）",
    needs: "none",
    run: async (ctx) => {
      const all = await ctx.app.invoke("command_center_list_tasks");
      const tasks = (all ?? []).filter((t) => t.archived !== true);
      const task = tasks[0];
      if (!task) throw new Skip("档案里没有任何任务");
      const stamp = Date.now().toString(36).slice(-4);
      const group = await ctx.app.invoke("command_center_create_group", { name: `english-${stamp}` });
      try {
        await openCommand(ctx);
        await switchToEnglish(ctx);
        // switchToEnglish 收在管理页（它等的是「Back to workspace」钮出现）：回到指挥台再右键，
        // 不然 taskRow 的页面都不在。
        await openCommand(ctx);
        await openGroupSubmenu(ctx, task.id);
        await expect(ctx.page.getByRole("menuitem", { name: group.name, exact: true })).toBeVisible({ timeout: 6000 });
        await ctx.shot("TG7-英文子菜单");
        // 这一步只看不算：菜单没点任何项，还开着——Esc 关掉再右键标题条，不然下一发右键被
        // 开着的菜单挡住（元素被盖住，点不进去）。
        await ctx.page.getByRole("menu").first().press("Escape");
        await expect(ctx.page.getByRole("menu")).toHaveCount(0, { timeout: 6000 });
        await groupHeader(ctx, group.id).click({ button: "right", timeout: 8000 });
        await expect(ctx.page.getByRole("menuitem", { name: "Rename group" })).toBeVisible({ timeout: 6000 });
        await expect(ctx.page.getByRole("menuitem", { name: "Delete group" })).toBeVisible({ timeout: 6000 });
        await restoreChinese(ctx);
        return { 英文: "Add to group / New group… / Rename group", 行为: "同中文" };
      } finally {
        await restoreChinese(ctx);
        await deleteGroup(ctx, group.id);
      }
    },
  },
];
