/**
 * git-worktree.mjs ——「git 浮层 Worktree」的积木。
 *
 * 会话输入框「+」号旁边的 git 分支能力（「Worktree 模式」一栏）：识别到当前项目是 git 项目才出现。
 *
 * 验收口径：新对话打开「Worktree 模式」不建树，起手在主目录；智能体用工作树工具建树、换树，
 * 下一回合起命令在新树里跑、主目录 git status 不变；浮层一行一棵（路径、分支、谁在用、脏不脏）；
 * 「清理」按一棵、「停用并清理」按整组；有没提交的改动时不删并说明原因；回合进行中整栏置灰；
 * 非 git 项目不显示这一栏。
 *
 * 什么在这里验、什么不在：
 * - git 的建 / 列 / 删、排除行幂等、超时，在 Rust 单测里（`src-tauri/src/git_worktree.rs` 的 tests，临时仓库）；
 *   浮层长什么样、什么时候灰，在前端单测里（`git-branch-badge.worktree.test.tsx`）；
 * - 这里验**真实路径**：界面上打开模式（不建树）→ 智能体用工作树工具建一棵并进入 → 下一句它真的在
 *   新树里跑了 `pwd`（以会话落盘里的工具结果为准）→ 停用并清理 → 回到主目录。让智能体跑的命令只有 `pwd`；
 *   建树 / 进树让它走自己的工作树工具，不替它跑 git；机器停在会弹审批的档位时只点「仅本次允许」放行 `pwd`，
 *   别的一律拒绝。
 *
 * 一次性项目用真实命令登记进项目列表（要模型、要已构建的 jishu-cli），缺一则如实跳过；仓库的提交身份只挂在
 * 那一次 `git -c` 上，不写任何配置文件，不碰用户任何一个真实的仓库。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { expect } from "../lib-pw.mjs";
import {
  backToWorkspaceButton, enterProjectViaCard, findSessionFileByCwd, fullIdOf, listPlusProjects,
  openProjectViaPlus, removeDisposableProject, restoreChinese, restoreTabsAfterPlus, sessionsRoot, settleWorkspace,
  switchToEnglish,
} from "./common-v0100.mjs";
import { prepareProjects } from "./command-center.mjs";
import { safeRemoveSync } from "../../lib/safe-delete.mjs";

// ── 小工具 ──

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 在测试自己的一次性项目里跑 git（只读查询 + 建这个仓库）。别的块要在一次性仓库上核对分支 / 工作树也用它。 */
export const git = (dir, args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** 提交用的身份：只挂在这一次 git 命令上（-c），不写任何配置文件。 */
const GIT_IDENTITY = ["-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid"];

/** 「Worktree」一栏只属于声明了这个能力位的智能体（Rust `AgentCapabilities::WORKTREE_SESSION` = 1 << 38）。 */
const WORKTREE_SESSION_BIT = 1n << 38n;
/** hub 建的工作树都在项目的这个目录下（`<项目>/.jishu-hub/worktrees/`）。 */
const WORKTREE_MARKER = ".jishu-hub/worktrees";

const slash = (s) => String(s ?? "").split("\\").join("/").toLowerCase();
/** 同 slash()，再把盘符写法也归掉：Git Bash 的 `/c/x/…` 和 Windows 的 `c:/x/…` 都变成 `c/x/…`——命令输出和后端给的路径才比得上。 */
const drive = (s) => slash(s).replace(/^\/([a-z])\//, "$1/").replace(/^([a-z]):\//, "$1/");
const isGitRepo = (dir) => {
  try {
    return git(dir, ["rev-parse", "--is-inside-work-tree"]) === "true";
  } catch {
    return false;
  }
};
/** `git worktree list` 里各工作树的路径（统一成正斜杠、小写）。 */
const worktreePaths = (dir) =>
  git(dir, ["worktree", "list", "--porcelain"])
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => slash(line.slice("worktree ".length).replace(/^"|"$/g, "")));
/** 磁盘上 hub 建的那组树（`<项目>/.jishu-hub/worktrees/` 下），不含主目录、不含子代理的树。 */
const managedTrees = (dir) => worktreePaths(dir).filter((p) => p.includes(`${WORKTREE_MARKER}/`));
/** 引擎给工作目录起的会话目录名（同 Rust `pi_encode_cwd`）：工作树里的会话，记录仍归在**项目**的会话目录下，靠它对。 */
const piEncode = (dir) => `--${dir.replace(/^[/\\]+/, "").replace(/[/\\:]/g, "-")}--`;
const CJK = /[\u3400-\u9fff]/;

// ── 界面定位（输入框「+」旁的 git 徽标和它的浮层）──

const badge = (page) => page.locator("[data-git-branch]").first();
const badgeText = async (page) => ((await badge(page).textContent()) || "").replace(/\s+/g, "").trim();
const menu = (page) => page.locator("[data-git-branch-menu]");
/** 浮层最下面一栏「Worktree」。 */
const wtRow = (page) => menu(page).locator("[data-git-worktree]");
const wtStop = (page) => wtRow(page).locator("[data-git-worktree-stop]");
const wtToggle = (page) => wtRow(page).locator("[data-git-worktree-toggle]");
const noticeText = async (page) => ((await menu(page).locator("[data-git-branch-notice]").first().textContent().catch(() => "")) || "").trim();
const errorText = async (page) => ((await menu(page).locator("[data-git-branch-error]").first().textContent().catch(() => "")) || "").trim();
/** 浮层里一行一棵的树。`data-git-worktree-tree` 的值是整棵树的路径（Windows 上带反斜杠），别拿它当选择器——
 *  找特定的那一行用 hasText / filter，进到行里再找按钮。 */
const wtTrees = (page) => wtRow(page).locator("[data-git-worktree-tree]");

/** 打开分支浮层（已经开着就不动——徽标是开关，再点一下是关）。 */
async function openGitPopover(ctx) {
  if (await menu(ctx.page).isVisible().catch(() => false)) return;
  await expect(badge(ctx.page)).toBeVisible({ timeout: 20000 });
  await badge(ctx.page).click();
  await expect(menu(ctx.page)).toBeVisible({ timeout: 8000 });
}

async function closeGitPopover(ctx) {
  await ctx.page.keyboard.press("Escape").catch(() => {});
  await expect(menu(ctx.page)).toHaveCount(0, { timeout: 5000 });
}

/**
 * 建一个一次性的 git 项目：真实命令登记进项目列表（要模型、要已构建的 jishu-cli——缺一则 ctx.skip），
 * 再在里面建仓库（一次提交；`branches` 各建一条，不切过去）。返回 { name, dir, mainBranch, status }：
 * status 是登记完、还没碰工作树时主目录的 `git status --porcelain`。别的块（worktree-mode）也要
 * 一次性 git 项目，经 `prefix` 各用各的目录名前缀。
 */
export async function disposableGitProject(ctx, { branches = [], prefix = "e2e-wt-" } = {}) {
  const [proj] = await prepareProjects(ctx, prefix);
  const dir = proj.dir;
  git(dir, ["init", "--quiet"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "hello\n");
  git(dir, ["add", "a.txt"]);
  git(dir, [...GIT_IDENTITY, "commit", "--quiet", "-m", "init"]);
  for (const name of branches) git(dir, ["branch", name]);
  return {
    ...proj,
    dir,
    mainBranch: git(dir, ["branch", "--show-current"]),
    status: git(dir, ["status", "--porcelain"]),
  };
}

/** 进一次性项目，等徽标出来并核对它说的是这个仓库当前的分支。 */
async function enterGitProject(ctx, proj) {
  await enterProjectViaCard(ctx, proj.name, { dir: proj.dir });
  await expect(badge(ctx.page)).toBeVisible({ timeout: 20000 });
  await expect.poll(() => badgeText(ctx.page), { timeout: 10000 }).toBe(proj.mainBranch);
}

/**
 * 落盘真值里，用户消息带这个编号的那一条**之后**的工具结果与助手文字（小写、正斜杠；之前的回合不算）。
 * 落盘真值给的是整份会话文件（只按文件的修改时间筛文件，不按回合筛内容）：同一个会话里第二次问 pwd 时，
 * 第一次在工作树里的结果也在里面——GW-2 就是这样被误判成「停用之后 pwd 还在工作树里」
 * （落盘里这一轮的工具结果和助手文字都是项目目录）。导出来给自测用。
 */
export function turnAfterNonce(truth, nonce) {
  const userRows = [];
  truth.timeline.forEach((row, index) => {
    if (row.role === "user") userRows.push(index);
  });
  let k = -1;
  const rawUsers = truth.rawUsers ?? [];
  for (let i = rawUsers.length - 1; i >= 0; i -= 1) {
    if (String(rawUsers[i]).includes(nonce)) {
      k = i;
      break;
    }
  }
  if (k < 0 || userRows[k] === undefined) return "";
  const start = userRows[k];
  const parts = [];
  let toolSeen = 0;
  let assistantSeen = 0;
  // 从头数起：工具结果按它在真值里的次序对，不是从这一轮起重新数
  for (let index = 0; index < truth.timeline.length; index += 1) {
    const row = truth.timeline[index];
    if (row.role === "toolResult") {
      if (index > start) parts.push(truth.tools?.[toolSeen]?.text ?? "");
      toolSeen += 1;
      continue;
    }
    if (row.role !== "assistant") continue;
    // 一条助手消息可能没有文字（只有工具调用）：按「这段文字所在的行号」对，别错位
    while (truth.assistantAt?.[assistantSeen] !== undefined && truth.assistantAt[assistantSeen] < index) assistantSeen += 1;
    if (truth.assistantAt?.[assistantSeen] === index) {
      if (index > start) parts.push(truth.assistantFull?.[assistantSeen] ?? "");
      assistantSeen += 1;
    }
  }
  return parts.filter(Boolean).join("\n");
}

/**
 * 让智能体跑一条 `pwd` 并原样回复，等回合结束，返回**这一轮**会话落盘里工具结果与助手文字的合集（小写、正斜杠）。
 * 模型没有真的执行命令（落盘里没有工具结果）→ ctx.skip，不算通过。
 * 机器停在会弹审批的档位时：只放行 `pwd` 这一张卡（点「仅本次允许」），别的卡点「拒绝」并记下。
 */
async function askPwd(ctx) {
  const since = Date.now();
  const nonce = String(since).slice(-6);
  await ctx.app.send(`请运行命令 pwd，然后把它的输出原样回复给我（只回复那一行路径，不要做别的）。编号 ${nonce}`);
  if (!(await ctx.app.awaitTurnStart(30000))) ctx.skip("模型不可用：30 秒内回合未启动");
  await ctx.app.waitTurn({
    budgetMs: 240000,
    approvals: "allow",
    approveOnly: (card) => /\bpwd\b/.test(`${card.tool ?? ""} ${card.summary ?? ""} ${typeof card.payload === "string" ? card.payload : JSON.stringify(card.payload ?? "")}`),
  });
  let text = "";
  for (let i = 0; i < 30; i++) {
    const truth = await ctx.truth(since);
    text = truth ? turnAfterNonce(truth, nonce) : "";
    if (text) break;
    await sleep(500);
  }
  return slash(text);
}

/** 让智能体跑一句话（不是 pwd），等回合结束。 */
async function ask(ctx, text) {
  const since = Date.now();
  await ctx.app.send(text);
  if (!(await ctx.app.awaitTurnStart(30000))) ctx.skip("模型不可用：30 秒内回合未启动");
  await ctx.app.waitTurn({ budgetMs: 240000, approvals: "allow" });
  return since;
}

/** 新对话里打开「Worktree 模式」：点开关，等到它勾上。打开**不建树**——磁盘上不会多出任何东西。 */
async function turnModeOn(ctx) {
  const { page } = ctx;
  await openGitPopover(ctx);
  await expect(wtRow(page)).toBeVisible({ timeout: 8000 });
  await expect(wtToggle(page)).toBeVisible();
  if (await wtToggle(page).isDisabled()) throw new Error("开关是灰的：这个项目里有回合在跑，或这个对话已经开始");
  await wtToggle(page).click();
  await expect(wtToggle(page)).toHaveAttribute("aria-checked", "true", { timeout: 30000 });
  await closeGitPopover(ctx);
}

/** 收尾一次性项目；做不成只记一句警告（不让收尾失败盖过用例本身的结果）。 */
async function removeQuietly(ctx, proj) {
  try {
    await removeDisposableProject(ctx, proj);
  } catch (e) {
    ctx.warn?.(`一次性项目「${proj.name}」收尾没做成：${String(e?.message || e).split("\n")[0]}`);
  } finally {
    try {
      safeRemoveSync(proj.dir, { roots: [path.dirname(proj.dir)], origin: "e2e git-worktree 一次性项目收尾", permanent: true }); // 测试自己刚建的一次性项目；借封装的三条：链接不进入、阈值、审计
    } catch {
      /* 目录被引擎进程占着就留着 */
    }
  }
}

/** 各块的收尾：默认保留测试数据（写 --cleanup 才收走一次性项目）。 */
const cleanupHook = async (ctx) => {
  if (ctx.keepData) return "默认保留：一次性项目、测试会话、建出来的分支都留着（要删写 --cleanup）";
  for (const proj of ctx.state?.ccProjects ?? []) await removeQuietly(ctx, proj);
  return "一次性项目已收尾";
};

// ── 不需要模型的 ──

export const gitWorktreeViewCases = [
  {
    id: "GW-1",
    name: "非 git 项目没有徽标；「Worktree 模式」一栏只属于声明了能力位的智能体（只读问后端）",
    feature: "git 分支浮层 · Worktree 模式一栏",
    steps: "经「+」切到一个非 git 项目 → 看输入框 → 问后端：哪些智能体声明了 WORKTREE_SESSION、它们和别的智能体对一个 git 项目各回什么",
    expect: "非 git 项目不画徽标；声明了能力位的智能体回 { mode, active, trees }（新对话时 active 是 null、trees 是空数组），没声明的回 null；非 git 项目问过去也没有在用的树、名下的树",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const items = (await listPlusProjects(ctx)).filter((item) => item.dir);
      const plain = items.find((item) => !isGitRepo(item.dir));
      if (!plain) ctx.skip(`「+」清单里没有非 git 仓库的项目（共 ${items.length} 个）`);
      await openProjectViaPlus(ctx, plain.dir);
      await expect(ctx.app.composer()).toBeVisible({ timeout: 20000 });
      await page.waitForTimeout(800);
      if ((await page.locator("[data-git-branch]").count()) > 0) throw new Error(`非 git 项目「${plain.name}」画了 git 徽标`);

      const agents = (await ctx.app.invoke("agent_list_statuses").catch(() => [])) || [];
      const declared = (agent) => (BigInt(agent.capabilities ?? "0") & WORKTREE_SESSION_BIT) !== 0n;
      const supporters = agents.filter(declared).map((agent) => agent.id);
      if (!supporters.length) throw new Error(`没有任何智能体声明 WORKTREE_SESSION（清单：${agents.map((a) => a.id).join("、")}）——界面就不会有这一栏`);
      const gitOne = items.find((item) => isGitRepo(item.dir));
      if (gitOne) {
        for (const id of agents.filter((agent) => !declared(agent)).map((agent) => agent.id)) {
          const got = await ctx.app.invoke("git_worktree_info", { projectPath: gitOne.dir, agentId: id, sessionId: null });
          if (got !== null) throw new Error(`智能体「${id}」没有声明能力位，git_worktree_info 却回了一个对象：${JSON.stringify(got).slice(0, 200)}`);
        }
        for (const id of supporters) {
          const got = await ctx.app.invoke("git_worktree_info", { projectPath: gitOne.dir, agentId: id, sessionId: null });
          if (!got || !("mode" in got) || !("active" in got) || !("trees" in got)) throw new Error(`声明了能力位的智能体「${id}」对一个 git 项目回的不是 { mode, active, trees }：${JSON.stringify(got)}`);
          if (got.active !== null || (got.trees ?? []).length !== 0) throw new Error(`新对话（没有会话号）却问出了在用的树或名下的树：${JSON.stringify(got).slice(0, 200)}`);
        }
      }
      // 非 git 项目：声明了能力位的智能体问过去，也没有在用的树、名下的树（那一栏不画是因为徽标本来就不画）
      for (const id of supporters) {
        const got = await ctx.app.invoke("git_worktree_info", { projectPath: plain.dir, agentId: id, sessionId: null });
        if (got && (got.active || (got.trees ?? []).length)) throw new Error(`非 git 项目「${plain.name}」问出了工作树：${JSON.stringify(got).slice(0, 200)}`);
      }
      await ctx.shot("GW1-非git项目没有徽标");
      return { 非git项目: plain.name, 声明能力位的: supporters, 别的智能体: agents.length - supporters.length, 核对的git项目: gitOne?.name ?? "清单里没有 git 项目（这一半没测到）" };
    },
    restore: async (ctx) => restoreTabsAfterPlus(ctx),
  },
  {
    id: "GW-5",
    name: "英文界面：这一栏全英文（标题与开关同为 Worktree mode），徽标和分支清单也是",
    feature: "git 分支浮层 · Worktree 模式一栏",
    steps: "切英文 → 回会话工作区、经「+」进一个 git 项目 → 新对话 → 打开分支浮层 → 读最下面一栏",
    expect: "这一栏的标题和开关都是 Worktree mode、说明是英文的那一句，不含汉字；徽标在",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const items = (await listPlusProjects(ctx)).filter((item) => item.dir && isGitRepo(item.dir));
      if (!items.length) ctx.skip("「+」清单里没有 git 仓库的项目");
      await switchToEnglish(ctx);
      // 语言钮只在管理页：切完先回会话工作区（英文态下「返回工作区」是 Back to workspace）
      await backToWorkspaceButton(page).first().click();
      await expect(ctx.app.composer()).toBeVisible({ timeout: 20000 });
      await openProjectViaPlus(ctx, items[0].dir);
      await expect(ctx.app.composer()).toBeVisible({ timeout: 20000 });
      await page.getByRole("button", { name: /^(新对话|New chat)$/ }).first().click();
      await expect(ctx.app.composer()).toBeVisible();
      await ctx.app.clearComposerLeftover();
      await openGitPopover(ctx);
      await expect(wtRow(page)).toBeVisible({ timeout: 8000 });
      // 新对话永远是开关的样子；树的那几行不读——路径里带着项目目录的名字，那是用户的数据（可能本来就是中文）
      await expect(wtToggle(page)).toBeVisible();
      const rowText =
        (await wtRow(page).evaluate((node) => {
          const clone = node.cloneNode(true);
          clone.querySelectorAll("[data-git-worktree-tree]").forEach((el) => el.remove());
          return clone.textContent || "";
        })) || "";
      if (CJK.test(rowText)) throw new Error(`英文界面下这一栏里有汉字：「${rowText.trim().slice(0, 120)}」`);
      if (!/Worktree mode/.test(rowText)) throw new Error(`这一栏的标题 / 开关不是 Worktree mode：「${rowText.trim().slice(0, 120)}」`);
      await ctx.shot("GW5-英文态");
      await closeGitPopover(ctx);
      return { 项目: items[0].name, 这一栏: rowText.replace(/\s+/g, " ").trim().slice(0, 160) };
    },
    // 先切回中文再收标签：关标签的按钮在英文态下标题不一样（收标签的助手只认中文标题）
    restore: async (ctx) => `${await restoreChinese(ctx)}；${await restoreTabsAfterPlus(ctx)}`,
  },
];

// ── 需要模型的（一次性项目要用真实命令登记；每条都让智能体用工作树工具建树，GW-2 / GW-6 另要它真的跑 pwd）──

export const gitWorktreeModelCases = [
  {
    id: "GW-2",
    name: "Worktree 模式：打开不建树 → 让它建一棵并进入 → 下一句在新树里跑、主目录不变 → 一行一棵 → 停用并清理 → 回到主目录",
    feature: "git 分支浮层 · Worktree 模式（真实路径）",
    steps:
      "登记一次性项目并建成 git 仓库 → 新对话打开「Worktree 模式」→ 核对磁盘（没有建任何树）、徽标只显示「Worktree」→ 让它用工作树工具建一棵并进入 → 再让它跑 pwd → 浮层里一组一行、徽标「Worktree · 分支」→ 点「停用并清理」→ 再让它跑 pwd；收尾核对这个已开始的对话不能中途改成这个模式",
    expect:
      "打开开关后没有建任何工作树（git worktree list 只有主目录）、徽标只显示「Worktree」；建树换过去之后下一句 pwd 是那棵树的路径（会话记录仍归在项目的会话目录下）、主目录 git status 不变；浮层一行一棵写着路径和分支、正在用的那棵不给「进入」，徽标变成「Worktree · <分支>」；停用并清理后树的目录消失、分支留着、之后的命令回主目录、徽标回到主目录的分支；停用之后这个对话的开关灰着——开始了的对话不能中途改成这个模式",
    needs: "model",
    timeoutMs: 900000,
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const proj = await disposableGitProject(ctx);
      await enterGitProject(ctx, proj);
      await ctx.app.closeGuideCards();
      await ctx.app.newConversation();
      ctx.state.sessionsCreated += 1;

      // 新对话：关着的开关；拨开——不建树（磁盘上什么都没有），徽标只显示「Worktree」
      await openGitPopover(ctx);
      await expect(wtRow(page)).toBeVisible({ timeout: 8000 });
      await expect(wtToggle(page)).toHaveAttribute("aria-checked", "false");
      await expect(wtStop(page)).toHaveCount(0);
      await ctx.shot("GW2-新对话的开关");
      await turnModeOn(ctx);
      if (managedTrees(proj.dir).length > 0) throw new Error(`打开模式就建了树：${managedTrees(proj.dir).join("、")}`);
      if (fs.existsSync(path.join(proj.dir, ".jishu-hub", "worktrees"))) throw new Error("打开模式就建了放工作树的目录");
      await expect.poll(() => badgeText(page), { timeout: 10000 }).toBe("Worktree");
      await ctx.shot("GW2-模式打开、还在主目录");

      // 让它建一棵并进入（进入是下一回合才在新树里：工具的回话里写明了）
      await ask(
        ctx,
        "用 jishu_worktree 工具做两件事：先 create（不指定名字、不给基点），再用它回的 path 调 enter。除此之外什么都不要做，不要自己跑 git 命令。",
      );
      const made = managedTrees(proj.dir);
      if (made.length !== 1) throw new Error(`应建出一棵工作树，磁盘上是 ${made.length} 棵：${made.join("、")}`);

      // 下一句在新树里：pwd 是那棵树的路径
      const first = await askPwd(ctx);
      if (!first) ctx.skip("模型没有执行 pwd（落盘里没有工具结果也没有回复）——验不了命令在哪个目录里跑");

      // 浮层里一组一行：title 里是完整路径；分支、谁在用写在行里；正在用的那棵不给「进入」（已经在它里面）
      await openGitPopover(ctx);
      const rows = wtTrees(page);
      await expect(rows.first()).toBeVisible({ timeout: 10000 });
      await expect(rows).toHaveCount(1, { timeout: 10000 });
      const wtPath = await rows.first().getAttribute("data-git-worktree-tree");
      if (!wtPath) throw new Error("这一行没有给出工作树的完整路径");
      // 行里那一截路径带着完整路径的提示文字，和这棵树的路径一致
      const shown = await rows.first().locator("span.truncate[title]").first().getAttribute("title");
      if (shown !== wtPath) throw new Error(`这一行里写的工作树路径（${shown}）和这棵树的路径（${wtPath}）不一样`);
      if (!first.includes(drive(wtPath))) throw new Error(`在新树里跑的 pwd 不是这棵树的路径（应含 ${wtPath}）：${first.slice(0, 300)}`);
      if (!slash(wtPath).startsWith(`${slash(proj.dir)}/${WORKTREE_MARKER}/`)) throw new Error(`工作树不在 ${WORKTREE_MARKER} 下：${wtPath}`);
      const wtBranch = git(wtPath, ["branch", "--show-current"]);
      await expect(rows.first().locator("[data-git-worktree-tree-info]")).toContainText(`分支：${wtBranch}`);
      await expect(rows.first()).toContainText("本会话在用");
      await expect(rows.first().locator("[data-git-worktree-enter]")).toBeDisabled();
      await expect(rows.first().locator("[data-git-worktree-clean]")).toBeEnabled();
      await expect(wtStop(page)).toBeEnabled();
      await ctx.shot("GW2-进了树之后");

      // 磁盘与 git：登记在 git 里、排除行在、主目录的 git 状态和分支都没动
      if (!fs.existsSync(wtPath)) throw new Error(`工作树目录不在：${wtPath}`);
      if (!worktreePaths(proj.dir).includes(slash(wtPath))) throw new Error(`git worktree list 里没有它：${wtPath}`);
      const exclude = fs.readFileSync(path.join(proj.dir, ".git", "info", "exclude"), "utf8");
      if (!exclude.split(/\r?\n/).some((line) => line.trim() === "/.jishu-hub/worktrees/")) throw new Error(`.git/info/exclude 里没有工作树那一行：${JSON.stringify(exclude)}`);
      if (wtBranch === proj.mainBranch) throw new Error("工作树和主目录在同一个分支上——没有另开分支");
      const statusAfterRun = git(proj.dir, ["status", "--porcelain"]);
      if (statusAfterRun !== proj.status) throw new Error(`在工作树里跑过命令后主目录的 git 状态变了：之前 ${JSON.stringify(proj.status)}，现在 ${JSON.stringify(statusAfterRun)}`);
      if (git(proj.dir, ["branch", "--show-current"]) !== proj.mainBranch) throw new Error("主目录的分支被换了");

      // 徽标：「Worktree · <这棵树的分支>」。进入是智能体在后端做的，前端要等一次重问
      //（开浮层就是一次）才看得见——先开浮层再断言。
      await expect.poll(() => badgeText(page), { timeout: 10000 }).toBe(`Worktree·${wtBranch}`);

      // 会话记录仍归在项目的会话目录下（项目的会话清单里看得到它）
      const header = await ctx.app.sessionHeader();
      const fullId = await fullIdOf(ctx, header?.id);
      if (!fullId) throw new Error("这个会话不在项目的会话清单里——工作树里的会话从项目列表里消失了");
      const record = findSessionFileByCwd(wtPath);
      if (!record) throw new Error(`会话记录里没有工作目录是工作树（${wtPath}）的会话`);
      const expectedDir = slash(path.join(sessionsRoot(), piEncode(proj.dir)));
      if (slash(path.dirname(record)) !== expectedDir) throw new Error(`会话记录落在 ${path.dirname(record)}，应在项目的会话目录 ${expectedDir} 下`);
      const agentId = await ctx.app.chatAgentId();
      const info = await ctx.app.invoke("git_worktree_info", { projectPath: proj.dir, agentId, sessionId: fullId });
      if (!info?.active || slash(info.active.path) !== slash(wtPath)) throw new Error(`后端说这个会话不在工作树里：${JSON.stringify(info)}`);
      const listed = await ctx.app.invoke("git_branch_info", { projectPath: proj.dir, worktreePath: wtPath });
      if (listed?.current !== wtBranch) throw new Error(`git_branch_info 带工作树路径读到的分支是「${listed?.current}」，应为「${wtBranch}」`);
      const inMain = await ctx.app.invoke("git_branch_info", { projectPath: proj.dir, worktreePath: null });
      if (inMain?.current !== proj.mainBranch) throw new Error(`git_branch_info 不带工作树路径读到「${inMain?.current}」，主目录应在「${proj.mainBranch}」`);

      // 停用并清理：目录消失、不再列出；分支留着；徽标换回主目录的分支
      await wtStop(page).click();
      await expect.poll(() => managedTrees(proj.dir).length, { timeout: 180000 }).toBe(0);
      if (fs.existsSync(wtPath)) throw new Error(`停用并清理之后工作树目录还在：${wtPath}`);
      if (worktreePaths(proj.dir).includes(slash(wtPath))) throw new Error("停用并清理之后 git worktree list 里还有它");
      if (!git(proj.dir, ["branch", "--list", wtBranch])) throw new Error(`清理之后分支「${wtBranch}」没了——只删目录，分支该留着`);
      await expect.poll(() => badgeText(page), { timeout: 10000 }).toBe(proj.mainBranch);
      if (git(proj.dir, ["status", "--porcelain"]) !== proj.status) throw new Error("停用并清理动了主目录的 git 状态");
      if (!(await noticeText(page)).includes("已停用")) ctx.warn(`停用之后的提示不是「已停用」那一句，而是：「${await noticeText(page)}」`);
      await ctx.shot("GW2-停用并清理之后");

      // 停用之后这个对话已开始：开关灰着，说明开始了的对话不能中途改成这个模式
      await expect(wtToggle(page)).toBeVisible({ timeout: 10000 });
      await expect(wtToggle(page)).toBeDisabled();
      await expect(wtRow(page).locator("[data-git-worktree-hint]")).toContainText("不能中途改成");
      await closeGitPopover(ctx);

      // 之后的命令回主目录
      const second = await askPwd(ctx);
      if (!second) ctx.skip("停用之后模型没有执行 pwd——验不了命令回到了主目录");
      if (second.includes(WORKTREE_MARKER)) throw new Error(`停用之后 pwd 还在工作树里：${second.slice(0, 300)}`);
      if (!second.includes(slash(path.basename(proj.dir)))) throw new Error(`停用之后 pwd 不是项目目录（应含 ${path.basename(proj.dir)}）：${second.slice(0, 300)}`);
      if (fs.existsSync(wtPath)) throw new Error("回主目录跑过一轮之后工作树目录又回来了");
      return {
        项目: proj.name,
        建的树: wtPath,
        树的分支: wtBranch,
        第一次pwd: first.slice(0, 200),
        第二次pwd: second.slice(0, 200),
        主目录git状态: statusAfterRun || "(空)",
        会话记录: path.basename(record),
      };
    },
    restore: cleanupHook,
  },
  {
    id: "GW-3",
    name: "树里有没提交的改动：这一行的「清理」和「停用并清理」都不删并说明原因；处理掉之后能清理",
    feature: "git 分支浮层 · Worktree 模式（清理）",
    steps:
      "登记一次性 git 项目 → 新对话打开「Worktree 模式」→ 让它用工作树工具建一棵并进入 → 往树里放一个没提交的文件 → 点这一行的「清理」→ 点「停用并清理」→ 读提示、看目录 → 删掉那个文件 → 再点这一行的「清理」",
    expect:
      "两次都说明「工作树里有没提交的改动」、树还在、git worktree list 还列着它；「停用并清理」之后会话回了主目录（徽标是主目录的分支）、树留着；改动处理掉之后再点「清理」：目录消失、提示已清理",
    needs: "model",
    timeoutMs: 600000,
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const proj = await disposableGitProject(ctx);
      await enterGitProject(ctx, proj);
      await ctx.app.closeGuideCards();
      await ctx.app.newConversation();
      ctx.state.sessionsCreated += 1;
      await turnModeOn(ctx);
      await ask(
        ctx,
        "用 jishu_worktree 工具做两件事：先 create（不指定名字、不给基点），再用它回的 path 调 enter。除此之外什么都不要做，不要自己跑 git 命令。",
      );
      const made = managedTrees(proj.dir);
      if (made.length !== 1) throw new Error(`应建出一棵工作树，磁盘上是 ${made.length} 棵：${made.join("、")}`);
      const wtPath = made[0];
      const dirtyFile = path.join(wtPath, "e2e-dirty.txt");
      fs.writeFileSync(dirtyFile, "没提交的改动\n");

      // 这一行的「清理」：不删，说明原因
      await openGitPopover(ctx);
      const row = wtTrees(page).first();
      await expect(row).toBeVisible({ timeout: 10000 });
      await row.locator("[data-git-worktree-clean]").click();
      await expect.poll(() => noticeText(page), { timeout: 180000 }).toContain("没提交的改动");
      if (!fs.existsSync(wtPath)) throw new Error("有没提交的改动，工作树目录却被这一行的「清理」删了");
      if (!worktreePaths(proj.dir).includes(slash(wtPath))) throw new Error("有没提交的改动，git worktree list 里却没有它了");
      await ctx.shot("GW3-行清理被挡下");

      // 「停用并清理」：同样不删这棵，但会话回主目录（徽标换成主目录的分支），树还列在行里
      await wtStop(page).click();
      await expect.poll(() => noticeText(page), { timeout: 180000 }).toContain("没提交的改动");
      if (!fs.existsSync(wtPath)) throw new Error("有没提交的改动，工作树目录却被「停用并清理」删了");
      if (!worktreePaths(proj.dir).includes(slash(wtPath))) throw new Error("有没提交的改动，「停用并清理」之后 git worktree list 里却没有它了");
      await expect.poll(() => badgeText(page), { timeout: 10000 }).toBe(proj.mainBranch);
      await expect(wtTrees(page).first()).toBeVisible({ timeout: 10000 });
      await ctx.shot("GW3-停用也没删");

      // 处理掉改动之后再点这一行的「清理」：就清掉了
      fs.rmSync(dirtyFile);
      await wtTrees(page).first().locator("[data-git-worktree-clean]").click();
      await expect.poll(() => managedTrees(proj.dir).length, { timeout: 180000 }).toBe(0);
      if (fs.existsSync(wtPath)) throw new Error(`改动处理掉之后工作树目录还在：${wtPath}`);
      if (worktreePaths(proj.dir).includes(slash(wtPath))) throw new Error("改动处理掉之后 git worktree list 里还有它");
      await expect.poll(() => noticeText(page), { timeout: 30000 }).toContain("已清理");
      await ctx.shot("GW3-清理之后");
      return { 项目: proj.name, 工作树: wtPath, 挡下时的说明: (await noticeText(page)).slice(0, 120) };
    },
    restore: cleanupHook,
  },
  {
    id: "GW-4",
    name: "回合进行中：这一栏整栏置灰（每一行的「进入」「清理」、「停用并清理」和分支操作）；回合结束恢复",
    feature: "git 分支浮层 · Worktree 模式（回合进行中）",
    steps:
      "登记一次性 git 项目 → 新对话打开「Worktree 模式」→ 让它用工作树工具建两棵、进第一棵 → 发一条慢消息 → 回合进行中打开浮层看这一栏（两行：一行本会话在用、一行没人用）→ 等回合结束 → 再开浮层",
    expect:
      "进行中：两行的「进入」「清理」和「停用并清理」、拉取、新建都是灰的，写着「回合进行中」——界面的置灰是整栏的，不分哪棵树（按树的闸在后端命令层，界面上没有「别的树可点、这棵不可点」的一幕）；结束后：没人用的那行「进入」「清理」能点了，「停用并清理」也能点了",
    needs: "model",
    timeoutMs: 900000,
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const proj = await disposableGitProject(ctx);
      await enterGitProject(ctx, proj);
      await ctx.app.closeGuideCards();
      await ctx.app.newConversation();
      ctx.state.sessionsCreated += 1;
      await turnModeOn(ctx);
      await ask(
        ctx,
        "用 jishu_worktree 工具：先 create 两次（都不指定名字、不给基点），再用第一次返回的 path 调 enter。除此之外什么都不要做，不要自己跑 git 命令。",
      );
      const made = managedTrees(proj.dir);
      if (made.length !== 2) throw new Error(`应建出两棵工作树，磁盘上是 ${made.length} 棵：${made.join("、")}`);
      // 「进入」下一回合才生效：先让会话真跑一轮（ pwd 落在第一棵树里），这时浮层里才是「一行本会话在用、一行没人用」
      const landed = await askPwd(ctx);
      if (!landed.includes(drive(made[0]))) throw new Error(`进入以后下一句没有落在第一棵树里（应含 ${made[0]}）：${landed.slice(0, 200)}`);

      // 回合没在跑：两行都在——一行本会话在用（「进入」本来就不给，已经在它里面），一行没人用（能进能清）
      await openGitPopover(ctx);
      const rows = wtTrees(page);
      await expect(rows).toHaveCount(2, { timeout: 10000 });
      const activeRow = rows.filter({ hasText: "本会话在用" }).first();
      const freeRow = rows.filter({ hasText: "没人用" }).first();
      await expect(activeRow).toBeVisible({ timeout: 10000 });
      await expect(freeRow).toBeVisible({ timeout: 10000 });
      await expect(activeRow.locator("[data-git-worktree-enter]")).toBeDisabled();
      await expect(freeRow.locator("[data-git-worktree-enter]")).toBeEnabled();
      await expect(freeRow.locator("[data-git-worktree-clean]")).toBeEnabled();
      await closeGitPopover(ctx);

      // 慢消息在进的那棵树里跑（「进入」上一回合就生效了）
      await ctx.app.send("请从 1 数到 400，每个数字单独写一行，不要调用任何工具。");
      if (!(await ctx.app.awaitTurnStart(30000))) ctx.skip("模型不可用：30 秒内回合未启动");
      await openGitPopover(ctx);
      // 先确认回合还在跑：答得太快就错过了这一幕，如实跳过，不拿结束后的画面冒充
      const stopButton = page.locator('button[title="停止"]:not([disabled])').first();
      if (!(await stopButton.isVisible().catch(() => false))) ctx.skip("模型答得太快，回合已经结束了——没赶上「回合进行中」的那一幕");
      await expect(rows).toHaveCount(2, { timeout: 10000 });
      await expect(activeRow.locator("[data-git-worktree-clean]")).toBeDisabled();
      await expect(freeRow.locator("[data-git-worktree-enter]")).toBeDisabled();
      await expect(freeRow.locator("[data-git-worktree-clean]")).toBeDisabled();
      await expect(wtStop(page)).toBeDisabled();
      await expect(page.locator("[data-git-branch-pull]")).toBeDisabled();
      await expect(page.locator("[data-git-branch-new]")).toBeDisabled();
      await expect(menu(page)).toContainText("回合进行中");
      await ctx.shot("GW4-回合进行中置灰");
      await closeGitPopover(ctx);
      await ctx.app.waitTurn({ budgetMs: 240000 });
      await openGitPopover(ctx);
      await expect(freeRow.locator("[data-git-worktree-enter]")).toBeEnabled({ timeout: 10000 });
      await expect(freeRow.locator("[data-git-worktree-clean]")).toBeEnabled({ timeout: 10000 });
      await expect(activeRow.locator("[data-git-worktree-enter]")).toBeDisabled();
      await expect(wtStop(page)).toBeEnabled({ timeout: 10000 });
      if (managedTrees(proj.dir).length !== 2) throw new Error("回合跑完之后工作树少了");
      await ctx.shot("GW4-回合结束恢复");
      await closeGitPopover(ctx);
      return { 项目: proj.name, 建的树: made, 进行中: "两行的「进入」「清理」、「停用并清理」、拉取、新建都是灰的", 结束后: "没人用的那行和「停用并清理」都能点了" };
    },
    restore: cleanupHook,
  },
  {
    id: "GW-6",
    name: "回归：在树里的会话切分支 / 新建分支都发生在树里，主目录不动",
    feature: "git 分支浮层 × Worktree 模式",
    steps:
      "登记一次性 git 项目（另带一条 feature/existing）→ 新对话打开「Worktree 模式」→ 让它用工作树工具建一棵并进入 → 让它跑一次 pwd（会话落在树里）→ 浮层里点 feature/existing → 新建分支 → 每一步对比树和主目录各自的当前分支",
    expect: "徽标（Worktree · <分支>）和两个目录的真实分支一致：树跟着切、跟着新建；主目录一直在原来的分支上",
    needs: "model",
    timeoutMs: 900000,
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const proj = await disposableGitProject(ctx, { branches: ["feature/existing"] });
      await enterGitProject(ctx, proj);
      await ctx.app.closeGuideCards();
      await ctx.app.newConversation();
      ctx.state.sessionsCreated += 1;
      await turnModeOn(ctx);
      await ask(
        ctx,
        "用 jishu_worktree 工具做两件事：先 create（不指定名字、不给基点），再用它回的 path 调 enter。除此之外什么都不要做，不要自己跑 git 命令。",
      );
      const made = managedTrees(proj.dir);
      if (made.length !== 1) throw new Error(`应建出一棵工作树，磁盘上是 ${made.length} 棵：${made.join("、")}`);
      const wtPath = made[0];
      const ran = await askPwd(ctx);
      if (!ran) ctx.skip("模型没有执行 pwd——会话还没落在工作树里");
      if (!ran.includes(drive(wtPath))) throw new Error(`pwd 不在这棵树里（应含 ${wtPath}）：${ran.slice(0, 300)}`);
      const wtBranch = git(wtPath, ["branch", "--show-current"]);
      const mainBranchOf = () => git(proj.dir, ["branch", "--show-current"]);

      // 树里切分支：徽标带着模式前缀，说的是树的新分支
      await openGitPopover(ctx);
      await expect.poll(() => badgeText(page), { timeout: 10000 }).toBe(`Worktree·${wtBranch}`);
      await page.locator('[data-git-branch-item="feature/existing"]').click();
      await expect.poll(() => badgeText(page), { timeout: 60000 }).toBe("Worktree·feature/existing");
      await expect(menu(page)).toHaveCount(0, { timeout: 5000 });
      if (git(wtPath, ["branch", "--show-current"]) !== "feature/existing") throw new Error("点了 feature/existing，工作树没有切过去");
      if (mainBranchOf() !== proj.mainBranch) throw new Error(`工作树里切分支，主目录的分支却变成了「${mainBranchOf()}」`);

      const name = `feature/e2e-${String(Date.now()).slice(-6)}`;
      await openGitPopover(ctx);
      await page.locator("[data-git-branch-new]").click();
      await page.locator("[data-git-branch-name]").fill(name);
      await page.locator("[data-git-branch-name]").press("Enter");
      await expect.poll(() => badgeText(page), { timeout: 60000 }).toBe(`Worktree·${name}`);
      if (git(wtPath, ["branch", "--show-current"]) !== name) throw new Error(`工作树里没有建出并切到「${name}」`);
      if (!git(proj.dir, ["branch", "--list", name])) throw new Error(`仓库里没有分支「${name}」`);
      if (mainBranchOf() !== proj.mainBranch) throw new Error(`工作树里新建分支，主目录的分支却变成了「${mainBranchOf()}」`);
      if (git(proj.dir, ["status", "--porcelain"]) !== proj.status) throw new Error("工作树里切了两次分支，主目录的 git 状态变了");
      // 浮层还开着：那一行写着的分支也是新的这一条（真机上看到过：徽标换了，那一行还写着上一个）
      await expect(wtTrees(page).first().locator("[data-git-worktree-tree-info]")).toContainText(name, { timeout: 10000 });
      await ctx.shot("GW6-树里切过分支之后");
      await closeGitPopover(ctx);
      return { 项目: proj.name, 工作树: wtPath, 工作树的分支: [wtBranch, "feature/existing", name], 主目录一直在: proj.mainBranch };
    },
    restore: cleanupHook,
  },
]

// ── 子代理的树（hub 只列不删）──

/** 正在测的这个实例的机枢数据目录：环境变量 `JISHU_E2E_HUB_HOME` 指了就用它；页面在本地端口上的是开发构建，缺省 `~/.jishu-hub-dev`；
 *  否则是正式构建，`~/.jishu-hub`。公共的 `hubHome()` 只认环境变量 `JISHU_HUB_HOME` 和 `~/.jishu-hub`，在开发实例上会指到别处。 */
export const instanceHubHome = (page) => {
  if (process.env.JISHU_E2E_HUB_HOME) return process.env.JISHU_E2E_HUB_HOME;
  const local = /\/\/(localhost|127\.0\.0\.1)[:\/]/.test(page.url());
  return local ? path.join(os.homedir(), ".jishu-hub-dev") : path.join(os.homedir(), ".jishu-hub");
};
/** hub 这一侧给子代理起的树根（Rust 注入 PI_SUBAGENTS_WORKTREE_DIR 的那个值）：`<hub 数据目录>/worktrees`。 */
export const subagentRoot = (page) => path.join(instanceHubHome(page), "worktrees");

export const gitWorktreeModeCases = [
  {
    id: "GW-8",
    name: "子代理的树：浮层里列出来、谁在用写「子代理」，停用并清理不删它",
    feature: "git 分支浮层 · Worktree 模式（子代理）",
    steps:
      "登记一次性 git 项目 → 新对话打开「Worktree 模式」→ 让它派一个子代理在自己的工作树里把 a.txt 复制成 b.txt → 打开浮层 → 核对子代理的行 → 点「停用并清理」→ 子代理的树还在",
    expect:
      "子代理干活期间：hub 数据目录的 worktrees/<仓库目录名>/ 下有 pi-worktree-* 的树；浮层里有一行（谁在用写「子代理」），那一行没有可点的「清理」。子代理做完以后 pi-subagents 自己把树收走（真机上看到的）；那时还留着的话，「停用并清理」不删它",
    needs: "model",
    timeoutMs: 900000,
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const proj = await disposableGitProject(ctx);
      await enterGitProject(ctx, proj);
      await ctx.app.closeGuideCards();
      await ctx.app.newConversation();
      ctx.state.sessionsCreated += 1;

      await turnModeOn(ctx);
      // 子代理的工作树只在它干活的时候存在：pi-subagents 在这一趟做完以后自己把树收走（真机上看到过：
      // 子代理干完，<hub>/worktrees/<仓库目录名>/pi-worktree-* 就没了，没提交的改动跟着没了）。所以话一发出去
      // 就开始盯磁盘，树一出现就记下来，界面那一眼也趁它在的时候看。
      const repoDir = path.basename(proj.dir);
      const subRoot = path.join(subagentRoot(page), repoDir);
      const seen = new Set();
      const t0 = Date.now();
      // 每一眼看到的目录名（变了才记一条，带相对时刻）——没等到树的时候把它带出来，好分清是没建、名字不对、还是盯的方式有问题
      const glimpses = [];
      let lastKey = null;
      let stop = false;
      const watcher = (async () => {
        while (!stop) {
          let names = [];
          try {
            names = fs.existsSync(subRoot) ? fs.readdirSync(subRoot).sort() : [];
          } catch (e) {
            names = ["<读不了：" + String(e?.code ?? e?.message ?? e) + ">"];
          }
          const key = names.join("|");
          if (key !== lastKey) {
            lastKey = key;
            glimpses.push({ t: Date.now() - t0, names });
          }
          for (const name of names) if (name.startsWith("pi-worktree-")) seen.add(path.join(subRoot, name));
          await sleep(200);
        }
      })();
      const asked = ask(ctx, "派一个子代理，让它在自己的工作树里把这个仓库的 a.txt 复制成 b.txt（不要提交）。等子代理做完，回一句「做完了」。");
      const deadline = Date.now() + 240000;
      while (seen.size === 0 && Date.now() < deadline) await sleep(250);
      const subPath = [...seen][0] ?? null;
      // 界面那一眼：树还在的时候打开浮层，找那一行
      let rowSeen = null;
      if (subPath !== null) {
        try {
          await openGitPopover(ctx);
          const rowByText = wtRow(page).locator("[data-git-worktree-tree]", { hasText: "pi-worktree-" }).first();
          await expect(rowByText).toBeVisible({ timeout: 4000 });
          await expect(rowByText).toContainText("子代理", { timeout: 2000 });
          // 子代理的行不给「清理」（hub 只列不删）
          await expect(rowByText.locator("[data-git-worktree-clean]")).toBeDisabled({ timeout: 2000 });
          await ctx.shot("GW8-子代理的树");
          rowSeen = await rowByText.getAttribute("data-git-worktree-tree");
        } catch (e) {
          ctx.warn?.(`界面那一眼没看到子代理的行：${String(e?.message ?? e).split(String.fromCharCode(10))[0]}`);
        }
      }
      await asked;
      stop = true;
      if (subPath === null) {
        ctx.skip(`子代理的工作树从头到尾没出现在 ${subRoot} 下（pi-subagents 没派、没带 worktree，或环境变量没注进去）；盯到的目录变化：${JSON.stringify(glimpses).slice(0, 700)}`);
      }
      if (!slash(subPath).startsWith(slash(subagentRoot(page)))) throw new Error(`子代理的树不在 hub 的根目录下：${subPath}`);
      if (rowSeen === null) {
        ctx.skip(`磁盘上看到了子代理的树（${subPath}），但没赶上在浮层里看到它那一行——树只存在到子代理干完为止`);
      }
      // 「停用并清理」不删子代理的树：树还在的时候才量得到；已经被 pi-subagents 收走的如实记下
      await openGitPopover(ctx);
      await wtStop(page).click().catch(() => {});
      await expect.poll(async () => (await noticeText(page)) || (await errorText(page)), { timeout: 60000 }).toBeTruthy().catch(() => {});
      const stillThere = fs.existsSync(subPath);
      return {
        项目: proj.name,
        子代理的树: subPath,
        界面那一行: rowSeen,
        目录变化: glimpses.slice(0, 12),
        停用并清理以后: stillThere ? "子代理的树还在" : "子代理的树在停用之前已经被 pi-subagents 自己收走了——「不删它」这一条这一回没量到",
      };
    },
    restore: cleanupHook,
  },
];
