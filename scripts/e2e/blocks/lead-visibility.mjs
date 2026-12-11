/**
 * 主智能体的会话不该出现在常规会话区（2026-12-05 上午；用户原话与裁决见需求2 `00-原始需求.md` §二十四，用例清单
 * 需求2 `tests/06-测试清单.md` §三十）。
 *
 * 覆盖什么（要模型，一律 flash；开发实例或安装包都行，**hub 目录应当是隔离的**——跑在真实 hub 目录上时 LV-D2 会在
 * 真实的主智能体工作目录里留一条测试会话，这个目录从此作为项目出现在项目页里；隔离目录也别放在系统临时目录下：
 * 扫描规则是「临时目录不算项目」，LV-D2 的后半会因此误报）：
 * - LV-D1  发起一个任务，等主智能体回话 → 回常规会话区：项目清单里没有主智能体的工作目录，会话清单里没有主智能体的
 *          会话（点名要才给）→ 项目页搜不到它的卡片（先拿当前项目做对照）→ 回任务区，「会话」页签照旧看得到主智能体的对话；
 * - LV-D2  把主智能体的工作目录当项目添加进去（项目页「打开目录」→ 系统的选目录对话框，由 user32 代填路径；选完应用直接
 *          进它的工作区）→ 左栏的条数 = 普通会话的条数（主智能体的会话一条不列）→ 在里面开一条普通会话 → 项目页清单里有
 *          这个项目、左栏和普通会话清单各多 1 条 → 搜这条普通会话自己的暗号恰好命中 1 条、搜主智能体那段话里的词 0 命中
 *          （暗号每次运行都不一样：别的用例也往这个项目里留过普通会话，用例不挑数据）。
 *
 * 纪律同 command-center.mjs：只走用户能走的路，CDP 只调读命令做观测（唯一的写是系统对话框那一下，等同人选了目录）；
 * 测试建的任务、会话、添加的项目留着（--keep），所以两条都能重复跑（各处都比「之前」多 1）。发起页和聊天页上换掉的模型，
 * 收尾时写回。
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { expect, readSessionUsers, runPowerShell } from "../lib-pw.mjs";
import {
  normPath,
  openManage,
  pickChatModel,
  projectCard,
  projectCardByDir,
  projectKnown,
  projectSearchBox,
  refreshProjects,
  ROOT,
  settleWorkspace,
  sidebarRows,
} from "./common-v0100.mjs";
import {
  ccRestore,
  ccSessionsEntry,
  chatView,
  listTasks,
  nonce,
  openCommand,
  showChat,
  taskRow,
} from "./command-center.mjs";
import { finishTask, getTask, leadConv, startFromConversation, waitLeadReply } from "./seventh-feedback.mjs";
import { nativeDialog } from "./memory.mjs";

/** 常规会话页左栏的搜索框（只搜本项目的会话）。 */
const sidebarSearch = (ctx) => ctx.app.sidebar().locator('input[placeholder*="搜索"]').first();

/** 这个实例的进程号：对话框属于 Tauri 宿主进程。同一台机器上装着开发实例和安装版两个「Jishu Hub」窗口时按标题分不出是哪一个：
 *  按程序路径认（环境变量 JISHU_HUB_EXE 指明的那个，否则仓库 target 目录下的那个）。 */
async function hostPid() {
  const root = process.env.JISHU_HUB_EXE
    ? `'${process.env.JISHU_HUB_EXE.replace(/'/g, "''")}'`
    : `'${path.join(ROOT, "src-tauri", "target").replace(/'/g, "''")}'`;
  const script =
    `$p = Get-Process jishu-hub -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq ${root} -or ($_.Path -and $_.Path.StartsWith(${root})) } | Select-Object -ExpandProperty Id;` +
    " if ($p) { ($p | Select-Object -First 1) }";
  const out = (await runPowerShell(script).catch(() => "")) || "";
  const pid = Number(out.trim().split(/\r?\n/)[0]);
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}

/** 点「打开目录」的同时驱动系统的选目录对话框：把 `dir` 填进去并确认。返回 { ok, detail, pid }。 */
async function addProjectViaDialog(ctx, dir) {
  const pid = await hostPid();
  if (!pid) return { ok: false, pid, detail: "按程序路径找不到这个实例的进程号" };
  const button = ctx.page.getByRole("button", { name: /^(打开目录|Open directory)$/ });
  await expect(button).toBeEnabled({ timeout: 10000 });
  // 对话框是模态的：点下去那一下会等到对话框关掉才返回，所以先挂上驱动、再点。
  const driving = nativeDialog(ctx, { value: dir, pid });
  await button.click({ noWaitAfter: true }).catch(() => {});
  const result = await driving;
  return { ...result, pid };
}

async function leadSessionOfAnyTask(ctx) {
  if (ctx.state.lvLead) return ctx.state.lvLead;
  const tasks = await listTasks(ctx);
  for (const task of tasks) {
    const info = await ctx.app.invoke("command_center_lead_session", { taskId: task.id }).catch(() => null);
    if (info && info.session_id) {
      ctx.state.lvLead = info;
      return info;
    }
  }
  return null;
}

/** 核对落点：左栏的项目名（左栏首元素的文字里还带着下面几个按钮的字，只比开头一段）。 */
/** 数左栏的会话行时最多数这么多。这个工作目录里的普通会话会越攒越多（每跑一次 LV-D2 留一条，别的用例也往这里留），
 *  测试数据默认又不清理——2026-12-11 攒到 51 条时写死的 50 把「各多 1 条」卡红了（左栏数到 50、清单 51）。 */
const SIDEBAR_COUNT_LIMIT = 500;

async function expectSidebarProject(ctx, name) {
  await expect.poll(async () => ((await ctx.app.sidebarProjectName()) || "").slice(0, name.length), { timeout: 10000 }).toBe(name);
}

/** 主智能体那段话里的一个词：同一轮跑过 LV-D1 就用它埋的词；否则取主智能体会话里人说的第一句话里最长的一段汉字。 */
function leadNeedle(ctx, lead) {
  if (ctx.state.lvMarker) return ctx.state.lvMarker;
  const first = String(readSessionUsers(lead.session_id, 0)?.users?.[0] || "");
  const longest = (first.match(/[\u4e00-\u9fff]{4,}/g) || []).sort((a, b) => b.length - a.length)[0];
  if (longest) return longest.slice(0, 6);
  const word = first.replace(/\s+/g, " ").trim().slice(0, 8);
  if (word) return word;
  ctx.skip("主智能体的会话里读不出人说的第一句话，没法定搜索词");
}

export const leadVisibilityCases = [
  {
    id: "LV-D1",
    name: "发起任务后，常规会话区里找不到主智能体的会话；任务区照旧看得到",
    feature: "常规会话 × 主智能体会话（v0.10.0 需求2 装包后反馈，用户：「任务主会话，在常规会话中也能看到……常规会话区不应该能看到才对」）",
    steps: "指挥台「新建任务」→ 新会话页里打一句话发起 → 等主智能体回话 → 读项目清单和主智能体工作目录的会话清单（默认 / 点名要）→ 回会话工作区、进项目页搜「dispatcher」→ 截图 → 回指挥台点开这个任务的「会话」页签 → 截图",
    expect: "项目清单里没有主智能体的工作目录；默认读的会话清单里没有主智能体的会话，点名要（includeLead）时才有；项目页搜不到它；任务详情的「会话」页签里主智能体的对话还在；截图人看过",
    needs: "model",
    restore: async (ctx) => {
      if (ctx.state.sfTaskId) await finishTask(ctx, ctx.state.sfTaskId);
      return ccRestore(ctx);
    },
    // 判别线：项目清单里有主智能体的工作目录 / 默认的会话清单里有主智能体会话 / 任务区的「会话」页签打不开 —— 会红
    run: async (ctx) => {
      await ctx.app.gone("正在初始化智能体引擎", 120000);
      const marker = `青栎${nonce().slice(0, 4)}`;
      const goal = `在 docs 目录下写一份关于「${marker}」的说明文档，一段话即可`;
      const task = await startFromConversation(ctx, goal);
      await waitLeadReply(ctx, { budgetMs: 180000, stopAtQuestion: true });
      const lead = await ctx.app.invoke("command_center_lead_session", { taskId: task.id });
      if (!lead.session_id) throw new Error("主智能体已经回话了，档案里还没有它的会话号");
      ctx.state.lvLead = lead;
      ctx.state.lvMarker = marker;

      // 会话清单：默认不列主智能体的会话；点名要才给。
      const agentId = lead.agent_id || (await ctx.app.chatAgentId());
      const regular = await ctx.app.invoke("list_sessions", { agentId, encodedName: lead.project_encoded });
      const marked = await ctx.app.invoke("list_sessions", { agentId, encodedName: lead.project_encoded, includeLead: true });
      if (!Array.isArray(marked) || !marked.some((s) => s.id === lead.session_id)) {
        throw new Error(`点名要主智能体会话时清单里也没有它（${Array.isArray(marked) ? marked.length : "不是清单"} 条）——任务区的会话页会打不开`);
      }
      if (Array.isArray(regular) && regular.some((s) => s.id === lead.session_id)) {
        throw new Error(`常规会话清单（默认）里有主智能体的会话（共 ${regular.length} 条）`);
      }

      // 项目清单：目录里只有打了标的主智能体会话时，不算项目。（里面已经有人的普通会话——比如 LV-D2 留下的——
      // 那它照常是项目，这一条只记事实；那种情况归 LV-D2 判。）
      const projects = await ctx.app.invoke("scan_projects");
      const listed = (projects || []).find((p) => normPath(p.path) === normPath(lead.project_path));
      if (Array.isArray(regular) && regular.length === 0 && listed) {
        throw new Error(`项目清单里有主智能体的工作目录（${lead.project_path}，报它的是 ${listed.agent_ids?.join("/")}）——目录里只有主智能体的会话时不该算项目`);
      }
      const ordinaryHere = Array.isArray(regular) ? regular.length : NaN;

      // 界面：回会话工作区、项目页点「刷新项目」，搜主智能体的工作目录。先拿一个一定在的项目做对照（搜得到），
      // 再搜它：目录里只有主智能体会话时搜不到卡片。搜索词用 hub 目录那一段（主智能体工作目录在
      // <hub 目录>/command-center/dispatcher）——只搜「dispatcher」会把别的 hub 目录下的同名项目也搜出来。
      await ccSessionsEntry(ctx).click();
      await settleWorkspace(ctx);
      await refreshProjects(ctx);
      const box = projectSearchBox(ctx.page);
      const control = (await ctx.app.currentProjectName()) || "";
      if (control) {
        await box.fill(control);
        const found = await projectCard(ctx.page, control).count();
        if (found < 1) ctx.warn(`项目页搜当前项目「${control}」没搜到卡片（${found} 张）——下面「搜不到主智能体的工作目录」说明不了问题`);
      } else {
        ctx.warn("读不到当前项目的名字，项目页的搜索没做对照");
      }
      // <hub 目录>/command-center/dispatcher：往上两级是 hub 目录
      const hubDirName = path.basename(path.dirname(path.dirname(lead.project_path)));
      await box.fill(hubDirName);
      await expect(projectCardByDir(ctx.page, lead.project_path)).toHaveCount(ordinaryHere === 0 ? 0 : 1, { timeout: 8000 });
      await ctx.shot(ordinaryHere === 0 ? "LV-D1-项目页里没有主智能体的工作目录" : "LV-D1-项目页里主智能体的工作目录（里面有普通会话）");
      await box.fill("");
      await settleWorkspace(ctx);
      await ctx.shot("LV-D1-常规会话区的左栏");

      // 任务区：这个任务的「会话」页签里主智能体的对话还在。
      await openCommand(ctx);
      await taskRow(ctx, task.id).click();
      await expect(chatView(ctx, task.id)).toBeVisible({ timeout: 15000 });
      await showChat(ctx);
      await expect(leadConv(ctx)).toBeVisible({ timeout: 30000 });
      const users = await leadConv(ctx).locator('[data-user-message="true"]').count();
      if (users < 1) throw new Error("任务区的「会话」页签里没有你说的那句话");
      await ctx.shot("LV-D1-任务区的会话页签里主智能体的对话还在");

      const current = await getTask(ctx, task.id);
      return {
        任务: task.id.slice(0, 12),
        "主智能体的会话": lead.session_id.slice(0, 12),
        项目清单: listed ? `有（目录里有 ${ordinaryHere} 条普通会话）` : "没有主智能体的工作目录",
        "会话清单（默认）": `${Array.isArray(regular) ? regular.length : "?" } 条，不含主智能体会话`,
        "会话清单（点名要）": `${marked.length} 条`,
        任务状态: current.task.status,
      };
    },
  },
  {
    id: "LV-D2",
    name: "主智能体的工作目录里有人的普通会话时照常是项目：只列普通会话，搜不到主智能体的话",
    feature: "常规会话 × 项目列表（用户：「用户万一就在这个项目里进行普通对话你咋弄」）",
    steps: "项目页「打开目录」→ 系统对话框里选主智能体的工作目录（选完应用直接进它的工作区）→ 核对落点 → 记下左栏和两份会话清单（默认 / 点名要）→ 聊天模型换成 flash → 新对话发一句 → 等回话 → 看项目页清单、左栏 → 搜索框里先搜普通会话自己的话（要命中）、再搜主智能体那段话里的词（要 0 命中）→ 截图",
    expect: "选完目录进的是主智能体工作目录的工作区；左栏的条数 = 普通会话的条数（主智能体的会话一条不列），两份清单差着的主智能体会话至少 1 条；开一条普通会话后项目页清单里有这个项目、左栏和普通会话清单各多 1 条；搜这条普通会话自己的暗号恰好命中它 1 条，搜主智能体那段话里的词 0 命中；截图人看过",
    needs: "model",
    restore: async (ctx) => {
      // 用例中途失败时搜索词会留在搜索框里（搜索态下后面的用例全在另一个界面上跑）——先清掉。
      await sidebarSearch(ctx).fill("").catch(() => {});
      // 聊天页换过的模型写回（它是全局的激活模型）。
      if (ctx.state.lvChatModelBefore) {
        const before = ctx.state.lvChatModelBefore;
        delete ctx.state.lvChatModelBefore;
        await settleWorkspace(ctx);
        await pickChatModel(ctx, { label: before }).catch((e) => ctx.warn(`聊天模型没切回「${before}」：${String(e?.message ?? e).slice(0, 120)}`));
      }
      return { 还原: "聊天模型已写回；添加的项目和那条普通会话留着" };
    },
    // 判别线：左栏的条数多于普通会话的条数（列了主智能体的会话）/ 开了普通会话以后项目清单里没有它 / 左栏没跟着多 1 条 /
    // 搜主智能体的话有命中 —— 会红。可以重复跑（--keep 留下的普通会话算在「之前」里，各处都比「之前」多 1）
    run: async (ctx) => {
      const lead = await leadSessionOfAnyTask(ctx);
      if (!lead) ctx.skip("这个 hub 目录里还没有带主智能体会话的任务（先跑 LV-D1）");
      const projectName = path.basename(lead.project_path);
      const agentId = lead.agent_id || (await ctx.app.chatAgentId());
      const listRegular = () => ctx.app.invoke("list_sessions", { agentId, encodedName: lead.project_encoded });
      const listMarked = () => ctx.app.invoke("list_sessions", { agentId, encodedName: lead.project_encoded, includeLead: true });

      // ① 项目页「打开目录」→ 系统对话框里选主智能体的工作目录。选完应用直接进这个项目的工作区（核对落点：左栏的项目名）。
      await openManage(ctx);
      const dialog = await addProjectViaDialog(ctx, lead.project_path);
      if (!dialog.ok) {
        // 对话框是系统窗口，页面上的 Esc 关不掉它：驱动不了就按「取消」收掉，别把模态对话框留在实例上。
        const cancelled = dialog.pid ? await nativeDialog(ctx, { value: "", act: "cancel", pid: dialog.pid }) : { detail: "没有进程号" };
        ctx.skip(`驱动不了系统的选目录对话框（${dialog.detail}；取消：${cancelled.detail}）：「把主智能体工作目录添加成项目」这半没走到`);
      }
      await expect(ctx.app.composer()).toBeVisible({ timeout: 15000 });
      await expectSidebarProject(ctx, projectName);
      await ctx.app.sleep(1500);
      // 刚添加时项目清单里有没有它只记事实不判（目录里还没有普通会话时它本来就不进清单，有了才进）。
      const listedAtEntry = await projectKnown(ctx, lead.project_path);

      // ② 左栏的条数要等于普通会话的条数；两份清单差着的（主智能体的会话）至少 1 条，否则这条用例说明不了问题。
      const regularBefore = await listRegular();
      const markedBefore = await listMarked();
      const count = (list) => (Array.isArray(list) ? list.length : NaN);
      if (!Array.isArray(regularBefore) || !Array.isArray(markedBefore)) throw new Error("读不到主智能体工作目录的会话清单（list_sessions）");
      if (regularBefore.some((s) => s.id === lead.session_id)) throw new Error("常规会话清单里有主智能体的会话");
      const hiddenHere = markedBefore.length - regularBefore.length;
      if (hiddenHere < 1) throw new Error(`点名要主智能体会话时清单没有变多（${markedBefore.length} / ${regularBefore.length}）——这个目录里没有打了标的主智能体会话`);
      const titlesBefore = (await ctx.app.listSessionTitles(SIDEBAR_COUNT_LIMIT)).filter(Boolean);
      if (titlesBefore.length !== regularBefore.length) {
        throw new Error(`刚进主智能体的工作目录，左栏 ${titlesBefore.length} 条、普通会话清单 ${regularBefore.length} 条——左栏多列了主智能体的会话`);
      }
      await ctx.shot("LV-D2-刚进去左栏里只有普通会话");

      // ③ 开一条普通会话（flash）。聊天模型是全局的激活模型：先记下当前的，收尾时写回。
      const trigger = ctx.page.locator('button[aria-label="选择模型"], button[aria-label="Active model"], button[aria-label="Pick model"]').first();
      await expect(trigger).toBeEnabled({ timeout: 20000 });
      const modelBefore = ((await trigger.textContent()) || "").trim();
      ctx.state.lvChatModelBefore = modelBefore;
      const shown = (await trigger.getAttribute("title")) || modelBefore;
      if (!/flash/i.test(shown)) {
        await trigger.click();
        const flash = ctx.page.locator("button[title*='flash' i]").first();
        if (await flash.isVisible({ timeout: 5000 }).catch(() => false)) {
          await flash.click();
          await expect(trigger).toHaveAttribute("title", /flash/i, { timeout: 5000 });
        } else {
          await ctx.page.keyboard.press("Escape").catch(() => {});
          ctx.warn(`聊天模型当前是「${shown}」，菜单里没找到 flash：这条普通会话用的不是 flash`);
        }
      }
      await ctx.app.newConversation();
      // 暗号每次运行都不一样：这台 hub 目录上别的用例也往这个项目里留过普通会话，用一句固定的话去搜，命中的不止这一条
      //（2026-12-11 两次都因此红：命中 1 条 / 2 条，普通会话 25 条 / 26 条）。
      const ownToken = `登记暗号${randomUUID().slice(0, 8)}`;
      const hello = `${ownToken}：不要调用任何工具，只回复一个字：好`;
      await ctx.app.send(hello);
      await ctx.app.waitTurn({ budgetMs: 120000 });
      await ctx.app.sleep(1500);

      // ④ 有了普通会话，这个目录照常是项目：项目页清单里有它。
      let known = false;
      for (let i = 0; i < 20 && !known; i++) {
        await ctx.app.sleep(500);
        known = await projectKnown(ctx, lead.project_path);
      }
      if (!known) throw new Error(`开了一条普通会话之后，项目清单里还是没有主智能体的工作目录（${lead.project_path}）`);
      // 项目页的清单是进应用时取的：像真人一样点一下「刷新项目」，再搜它的卡片。
      await refreshProjects(ctx);
      await projectSearchBox(ctx.page).fill(projectName);
      await expect(projectCardByDir(ctx.page, lead.project_path)).toHaveCount(1, { timeout: 8000 });
      await ctx.shot("LV-D2-有了普通会话之后项目页里有它");
      await projectSearchBox(ctx.page).fill("");
      await settleWorkspace(ctx);
      await expectSidebarProject(ctx, projectName);

      // ⑤ 左栏和普通会话清单各多 1 条（多的只是这条普通会话）。
      const regular = await listRegular();
      const marked = await listMarked();
      if (count(regular) !== regularBefore.length + 1) throw new Error(`开了一条普通会话之后，普通会话清单 ${count(regular)} 条（之前 ${regularBefore.length} 条，应为多 1 条）`);
      if (count(marked) !== markedBefore.length + 1) throw new Error(`开了一条普通会话之后，点名要的清单 ${count(marked)} 条（之前 ${markedBefore.length} 条，应为多 1 条）`);
      const titles = (await ctx.app.listSessionTitles(SIDEBAR_COUNT_LIMIT)).filter(Boolean);
      if (titles.length !== regular.length) throw new Error(`开了一条普通会话之后，左栏 ${titles.length} 条、普通会话清单 ${regular.length} 条——对不上`);
      await ctx.shot("LV-D2-左栏里只有普通会话");

      // ⑥ 搜索：先搜这条普通会话自己的暗号，要恰好命中它这一条（搜索按内容找得到刚聊完的话）；
      //    再搜主智能体那段话里的词，要 0 命中。
      const search = sidebarSearch(ctx);
      await search.fill(ownToken);
      await ctx.app.sleep(1200);
      const own = await sidebarRows(ctx.app).count();
      if (own !== 1) {
        throw new Error(`在左栏搜这条普通会话自己的暗号「${ownToken}」命中 ${own} 条（应为 1 条）——搜索没按内容找到这条普通会话，「搜主智能体的话 0 命中」说明不了问题`);
      }
      const needle = leadNeedle(ctx, lead);
      await search.fill(needle);
      await ctx.app.sleep(1200);
      const hits = await sidebarRows(ctx.app).count();
      if (hits !== 0) throw new Error(`在左栏搜主智能体那段话里的词「${needle}」，命中了 ${hits} 条`);
      await ctx.shot("LV-D2-搜主智能体的话没有命中");
      await search.fill("");
      return {
        项目: `${projectName}（「打开目录」添加）`,
        "刚进工作区时项目清单里有它": listedAtEntry ? "有" : "没有",
        "左栏 / 普通会话清单（之前）": `${titlesBefore.length} 条`,
        "点名要的清单（之前）": `${markedBefore.length} 条（多出的 ${hiddenHere} 条是主智能体的会话）`,
        "左栏 / 普通会话清单（之后）": `${titles.length} 条`,
        搜索: `普通会话自己的话 ${own} 命中；主智能体的话「${needle}」0 命中`,
      };
    },
  },
];
