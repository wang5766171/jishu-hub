/**
 * git-worktree.mjs ——「git 浮层 Worktree」的积木。
 *
 * 会话输入框「+」号旁边的 git 分支能力（Worktree 一栏）：识别到当前项目是 git 项目才出现。
 *
 * 验收口径：打开开关后这个对话里的命令在工作树里跑、主目录 git status 不变；
 * 浮层显示工作树的路径与分支；停用并清理后目录消失、之后的命令回主目录；有没提交的改动时不删并说明；
 * 回合进行中置灰；非 git 项目不显示这一栏。
 *
 * 什么在这里验、什么不在：
 * - git 的建 / 列 / 删、排除行幂等、超时，在 Rust 单测里（`src-tauri/src/git_worktree.rs` 的 tests，临时仓库）；
 *   浮层长什么样、什么时候灰，在前端单测里（`git-branch-badge.worktree.test.tsx`）；
 * - 这里验**真实路径**：界面上打开开关 → 智能体真的在工作树里跑了 `pwd`（以会话落盘里的工具结果为准）→
 *   停用并清理 → 回到主目录。让智能体跑的命令只有 `pwd`；机器停在会弹审批的档位时只点「仅本次允许」放行 `pwd`，
 *   别的一律拒绝。
 *
 * 一次性项目用真实命令登记进项目列表（要模型、要已构建的 jishu-cli），缺一则如实跳过；仓库的提交身份只挂在
 * 那一次 `git -c` 上，不写任何配置文件，不碰用户任何一个真实的仓库。
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { expect } from "../lib-pw.mjs";
import {
  backToWorkspaceButton, enterProjectViaCard, findSessionFileByCwd, fullIdOf, listPlusProjects, openProjectViaPlus,
  removeDisposableProject, restoreChinese, restoreTabsAfterPlus, sessionsRoot, settleWorkspace, switchToEnglish,
} from "./common-v0100.mjs";
import { prepareProjects } from "./command-center.mjs";

// ── 小工具 ──

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 在测试自己的一次性项目里跑 git（只读查询 + 建这个仓库）。别的块要在一次性仓库上核对分支 / 工作树也用它。 */
export const git = (dir, args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** 提交用的身份：只挂在这一次 git 命令上（-c），不写任何配置文件。 */
const GIT_IDENTITY = ["-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid"];

/** 「Worktree」一栏只属于声明了这个能力位的智能体（Rust `AgentCapabilities::WORKTREE_SESSION` = 1 << 38）。 */
const WORKTREE_SESSION_BIT = 1n << 38n;
/** hub 建的工作树都在项目的这个目录下（E5：`<项目>/.jishu-hub/worktrees/`）。 */
const WORKTREE_MARKER = ".jishu-hub/worktrees";

const slash = (s) => String(s ?? "").split("\\").join("/").toLowerCase();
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

/** 打开「本次使用 Worktree」：点开关，等到这一栏换成路径 + 分支 +「停用并清理」。返回工作树的绝对路径。 */
async function turnOn(ctx) {
  const { page } = ctx;
  await openGitPopover(ctx);
  await expect(wtRow(page)).toBeVisible({ timeout: 8000 });
  await expect(wtToggle(page)).toBeVisible();
  if ((await wtToggle(page).getAttribute("aria-checked")) !== "false") throw new Error("开关已经不是关着的了——这个对话已经备着工作树");
  if (await wtToggle(page).isDisabled()) throw new Error("开关是灰的：这个项目里有回合在跑，或这个对话已经开始");
  await wtToggle(page).click();
  // 建工作树要把整个仓库检出一份：大仓库要一会儿
  await expect(wtStop(page)).toBeVisible({ timeout: 180000 });
  await expect(wtStop(page)).toBeEnabled({ timeout: 180000 });
  const shown = await wtRow(page).locator("[data-git-worktree-path]").getAttribute("title");
  if (!shown) throw new Error("这一栏没有给出工作树的路径");
  const branchText = ((await wtRow(page).locator("[data-git-worktree-branch]").textContent()) || "").trim();
  return { wtPath: shown, branchText };
}

/** 点「停用并清理」，等到这一栏收拾完（换回开关，或者停下来说明没删掉）。 */
async function stopAndClean(ctx) {
  const { page } = ctx;
  await expect(wtStop(page)).toBeEnabled({ timeout: 180000 });
  await wtStop(page).click();
  await expect
    .poll(async () => Boolean((await wtToggle(page).count()) > 0 || (await noticeText(page)) || (await errorText(page))), { timeout: 180000 })
    .toBeTruthy();
  // 操作收尾（按钮上的转圈停了）
  await expect.poll(async () => (await wtStop(page).count()) === 0 || (await wtStop(page).isEnabled()), { timeout: 180000 }).toBe(true);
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
/**
 * 只读观察：从现在起记下分支徽标每次变成什么样（文字变了才记一笔），挂在页面上；
 * `takeBadgeRecord` 取走并停止。用来判「发第一句前后、不开浮层，徽标有没有露出过主目录的分支」
 * （只看最后一眼不够——徽标先错后对，末尾那一眼也是对的）。
 */
async function recordBadge(page) {
  await page.evaluate(() => {
    const badgeTextNow = () => {
      const el = document.querySelector("[data-git-branch]");
      return el ? (el.textContent || "").replace(/\s+/g, "").trim() : "";
    };
    const seen = [];
    const read = () => {
      const text = badgeTextNow();
      if (seen.length === 0 || seen[seen.length - 1].text !== text) seen.push({ at: Math.round(performance.now()), text });
    };
    const obs = new MutationObserver(read);
    obs.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["data-git-branch"],
    });
    read();
    window.__gw2Badge = { seen, obs, read };
  });
}

/** 取走 `recordBadge` 记下的每一眼，并停止观察。没挂过就回空数组。 */
async function takeBadgeRecord(page) {
  return page.evaluate(() => {
    const record = window.__gw2Badge;
    if (!record) return [];
    record.obs.disconnect();
    record.read();
    return record.seen;
  });
}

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

/** 收尾一次性项目；做不成只记一句警告（不让收尾失败盖过用例本身的结果）。 */
async function removeQuietly(ctx, proj) {
  try {
    await removeDisposableProject(ctx, proj);
  } catch (e) {
    ctx.warn?.(`一次性项目「${proj.name}」收尾没做成：${String(e?.message || e).split("\n")[0]}`);
  } finally {
    try {
      fs.rmSync(proj.dir, { recursive: true, force: true });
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
    name: "非 git 项目没有徽标；「Worktree」一栏只属于声明了能力位的智能体（只读问后端）",
    feature: "git 分支浮层 · Worktree 一栏",
    steps: "经「+」切到一个非 git 项目 → 看输入框 → 问后端：哪些智能体声明了 WORKTREE_SESSION、它们和别的智能体对一个 git 项目各回什么",
    expect: "非 git 项目不画徽标；声明了能力位的智能体回 { active, pending }（没有工作树时两项都是 null），没声明的回 null",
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
          if (!got || !("active" in got) || !("pending" in got)) throw new Error(`声明了能力位的智能体「${id}」对一个 git 项目回的不是 { active, pending }：${JSON.stringify(got)}`);
        }
      }
      // 非 git 项目：声明了能力位的智能体问过去，也没有工作树
      for (const id of supporters) {
        const got = await ctx.app.invoke("git_worktree_info", { projectPath: plain.dir, agentId: id, sessionId: null });
        if (got && (got.active || got.pending)) throw new Error(`非 git 项目「${plain.name}」问出了工作树：${JSON.stringify(got).slice(0, 200)}`);
      }
      await ctx.shot("GW1-非git项目没有徽标");
      return { 非git项目: plain.name, 声明能力位的: supporters, 别的智能体: agents.length - supporters.length, 核对的git项目: gitOne?.name ?? "清单里没有 git 项目（这一半没测到）" };
    },
    restore: async (ctx) => restoreTabsAfterPlus(ctx),
  },
  {
    id: "GW-5",
    name: "英文界面：这一栏全英文（标题、开关、说明），徽标和分支清单也是",
    feature: "git 分支浮层 · Worktree 一栏",
    steps: "切英文 → 回会话工作区、经「+」进一个 git 项目 → 新对话 → 打开分支浮层 → 读最下面一栏",
    expect: "这一栏是 Worktree / Use a worktree for this conversation，不含汉字；徽标在",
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
      // 不读路径那一行：工作树的路径里带着项目目录的名字，那是用户的数据（可能本来就是中文）
      const rowText =
        (await wtRow(page).evaluate((node) => {
          const clone = node.cloneNode(true);
          clone.querySelectorAll("[data-git-worktree-path]").forEach((el) => el.remove());
          return clone.textContent || "";
        })) || "";
      if (CJK.test(rowText)) throw new Error(`英文界面下这一栏里有汉字：「${rowText.trim().slice(0, 120)}」`);
      if (!/Worktree/.test(rowText)) throw new Error(`这一栏的标题不是 Worktree：「${rowText.trim().slice(0, 120)}」`);
      // 没备着工作树时这一栏是开关；已经备着时是「停用并清理」按钮——两种都是英文
      if ((await wtToggle(page).count()) && !/Use a worktree for this conversation/.test(rowText)) {
        throw new Error(`开关的文字不是英文的那一句：「${rowText.trim().slice(0, 120)}」`);
      }
      if ((await wtStop(page).count()) && !/Stop & clean up/.test(rowText)) {
        throw new Error(`按钮的文字不是英文的那一句：「${rowText.trim().slice(0, 120)}」`);
      }
      await ctx.shot("GW5-英文态");
      await closeGitPopover(ctx);
      return { 项目: items[0].name, 这一栏: rowText.replace(/\s+/g, " ").trim().slice(0, 160), 备着工作树: (await wtStop(page).count()) > 0 };
    },
    // 先切回中文再收标签：关标签的按钮在英文态下标题不一样（收标签的助手只认中文标题）
    restore: async (ctx) => `${await restoreChinese(ctx)}；${await restoreTabsAfterPlus(ctx)}`,
  },
];

// ── 需要模型的（一次性项目要用真实命令登记；GW-2 / GW-4 / GW-6 另要让智能体真的跑命令）──

export const gitWorktreeModelCases = [
  {
    id: "GW-2",
    name: "打开开关 → 命令在工作树里跑、主目录不变 → 浮层显示路径与分支 → 停用并清理 → 回到主目录",
    feature: "git 分支浮层 · Worktree 一栏（真实路径）",
    steps:
      "登记一次性项目并建成 git 仓库 → 新对话打开分支浮层、开「本次使用 Worktree」→ 核对磁盘与 git → 让它跑 pwd → 再开浮层 → 点「停用并清理」→ 再让它跑 pwd",
    expect:
      "工作树在 <项目>/.jishu-hub/worktrees/ 下、git worktree list 列着它、主目录 git status 不变；第一次 pwd 是工作树路径，会话记录仍归在项目的会话目录下；浮层显示路径与分支和「停用并清理」；停用后目录消失、不再列出，第二次 pwd 是项目目录",
    needs: "model",
    timeoutMs: 900000,
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const proj = await disposableGitProject(ctx);
      await enterGitProject(ctx, proj);
      await ctx.app.closeGuideCards();

      // 新对话、开关还没打开：最下面一栏是关着的开关
      await ctx.app.newConversation();
      await openGitPopover(ctx);
      await expect(wtRow(page)).toBeVisible({ timeout: 8000 });
      await expect(wtToggle(page)).toHaveAttribute("aria-checked", "false");
      await expect(wtStop(page)).toHaveCount(0);
      await ctx.shot("GW2-新对话的开关");
      const { wtPath, branchText } = await turnOn(ctx);
      await ctx.shot("GW2-开关打开后");

      // 磁盘与 git：工作树在约定的目录下、登记在 git 里、主目录的 git 状态不变
      if (!slash(wtPath).startsWith(`${slash(proj.dir)}/${WORKTREE_MARKER}/`)) throw new Error(`工作树不在 ${WORKTREE_MARKER} 下：${wtPath}`);
      if (!fs.existsSync(wtPath)) throw new Error(`工作树目录不在：${wtPath}`);
      if (!worktreePaths(proj.dir).includes(slash(wtPath))) throw new Error(`git worktree list 里没有它：${wtPath}`);
      const exclude = fs.readFileSync(path.join(proj.dir, ".git", "info", "exclude"), "utf8");
      if (!exclude.split(/\r?\n/).some((line) => line.trim() === "/.jishu-hub/worktrees/")) throw new Error(`.git/info/exclude 里没有工作树那一行：${JSON.stringify(exclude)}`);
      const wtBranch = git(wtPath, ["branch", "--show-current"]);
      if (!branchText.includes(wtBranch)) throw new Error(`这一栏写的分支是「${branchText}」，工作树在「${wtBranch}」`);
      // 开关一打开，这个对话的命令就在工作树里跑了：徽标说的就该是工作树的分支（真机上看到过：
      // 第一句话发出去之前徽标还是主目录的分支，这时候切分支改的是主目录）
      if ((await badgeText(page)) !== wtBranch) throw new Error(`开关打开之后徽标是「${await badgeText(page)}」，应是工作树的分支「${wtBranch}」`);
      if (wtBranch === proj.mainBranch) throw new Error("工作树和主目录在同一个分支上——没有另开分支");
      const statusAfterOn = git(proj.dir, ["status", "--porcelain"]);
      if (statusAfterOn !== proj.status) throw new Error(`打开开关后主目录的 git 状态变了：之前 ${JSON.stringify(proj.status)}，现在 ${JSON.stringify(statusAfterOn)}`);
      if (git(proj.dir, ["branch", "--show-current"]) !== proj.mainBranch) throw new Error("主目录的分支被换了");

      // 命令在工作树里跑；主目录一个文件没动
      await closeGitPopover(ctx);
      ctx.state.sessionsCreated += 1;
      await recordBadge(page);
      const first = await askPwd(ctx);
      if (!first) ctx.skip("模型没有执行 pwd（落盘里没有工具结果也没有回复）——验不了命令在哪个目录里跑");
      if (!first.includes(WORKTREE_MARKER) || !first.includes(slash(path.basename(wtPath)))) {
        throw new Error(`在工作树里跑的 pwd 不是工作树的路径（应含 ${WORKTREE_MARKER}/${path.basename(wtPath)}）：${first.slice(0, 300)}`);
      }
      const statusAfterRun = git(proj.dir, ["status", "--porcelain"]);
      if (statusAfterRun !== proj.status) throw new Error(`在工作树里跑过命令后主目录的 git 状态变了：之前 ${JSON.stringify(proj.status)}，现在 ${JSON.stringify(statusAfterRun)}`);
      // 第一句发完、会话号换成真实号之后，**不开浮层**：徽标得一直是工作树的分支（
      // 以前会话号一解析出来，后端按「引擎的会话头还没有」答了「不在」，前端把它记下来，徽标变回
      // 主目录的分支，要打开一次浮层才恢复——真机截图里拍到过）。
      // 光看最后一眼不够（先错后对时最后一眼也是对的），所以从发消息之前就逐次记徽标变成了什么样。
      await expect.poll(() => badgeText(page), { timeout: 10000 }).toBe(wtBranch);
      const badgeSeen = await takeBadgeRecord(page);
      const wrongOnes = badgeSeen.filter((sample) => sample.text && sample.text !== wtBranch);
      if (!badgeSeen.length) throw new Error("没记到徽标的任何一眼（观察器没挂上）");
      if (wrongOnes.length) {
        throw new Error(
          `发第一句前后、没开浮层，徽标露出过别的分支 ${wrongOnes.length} 眼：${JSON.stringify(wrongOnes.slice(0, 6))}——应始终是工作树的分支「${wtBranch}」`,
        );
      }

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

      // 再开浮层：路径、分支、「停用并清理」；徽标说的是工作树的分支
      await openGitPopover(ctx);
      await expect(wtRow(page).locator("[data-git-worktree-path]")).toContainText(`${WORKTREE_MARKER}/${path.basename(wtPath)}`.split("\\").join("/"));
      await expect(wtRow(page).locator("[data-git-worktree-branch]")).toContainText(wtBranch);
      await expect(wtStop(page)).toBeEnabled();
      await expect(wtToggle(page)).toHaveCount(0);
      if ((await badgeText(page)) !== wtBranch) throw new Error(`徽标是「${await badgeText(page)}」，应为工作树的分支「${wtBranch}」`);
      await ctx.shot("GW2-在工作树里的会话");
      const listed = await ctx.app.invoke("git_branch_info", { projectPath: proj.dir, worktreePath: wtPath });
      if (listed?.current !== wtBranch) throw new Error(`git_branch_info 带工作树路径读到的分支是「${listed?.current}」，应为「${wtBranch}」`);
      const inMain = await ctx.app.invoke("git_branch_info", { projectPath: proj.dir, worktreePath: null });
      if (inMain?.current !== proj.mainBranch) throw new Error(`git_branch_info 不带工作树路径读到「${inMain?.current}」，主目录应在「${proj.mainBranch}」`);

      // 停用并清理：目录消失、不再列出；分支留着；徽标换回主目录的分支
      await stopAndClean(ctx);
      if (fs.existsSync(wtPath)) throw new Error(`停用并清理之后工作树目录还在：${wtPath}`);
      if (worktreePaths(proj.dir).includes(slash(wtPath))) throw new Error("停用并清理之后 git worktree list 里还有它");
      if (!git(proj.dir, ["branch", "--list", wtBranch])) throw new Error(`清理之后分支「${wtBranch}」没了——只删目录，分支该留着`);
      await expect.poll(() => badgeText(page), { timeout: 10000 }).toBe(proj.mainBranch);
      if (!(await noticeText(page)).includes("已停用")) ctx.warn(`停用之后的提示不是「已停用」那一句，而是：「${await noticeText(page)}」`);
      await ctx.shot("GW2-停用并清理之后");
      await closeGitPopover(ctx);

      // 之后的命令回主目录
      const second = await askPwd(ctx);
      if (!second) ctx.skip("停用之后模型没有执行 pwd——验不了命令回到了主目录");
      if (second.includes(WORKTREE_MARKER)) throw new Error(`停用之后 pwd 还在工作树里：${second.slice(0, 300)}`);
      if (!second.includes(slash(path.basename(proj.dir)))) throw new Error(`停用之后 pwd 不是项目目录（应含 ${path.basename(proj.dir)}）：${second.slice(0, 300)}`);
      if (fs.existsSync(wtPath)) throw new Error("回主目录跑过一轮之后工作树目录又回来了");
      return {
        项目: proj.name,
        工作树: wtPath,
        工作树分支: wtBranch,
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
    name: "工作树里有没提交的改动：停用被挡下并说明原因，目录还在；处理掉之后能清理",
    feature: "git 分支浮层 · Worktree 一栏（停用并清理）",
    steps: "登记一次性 git 项目 → 新对话打开开关 → 往工作树里放一个没提交的文件 → 点「停用并清理」→ 读提示、看目录 → 删掉那个文件 → 再点一次",
    expect: "第一次：说明「工作树里有没提交的改动」，目录还在、git worktree list 还列着它；删掉之后第二次：目录消失、提示已清理",
    needs: "model",
    timeoutMs: 600000,
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const proj = await disposableGitProject(ctx);
      await enterGitProject(ctx, proj);
      await ctx.app.closeGuideCards();
      await ctx.app.newConversation();
      const { wtPath } = await turnOn(ctx);
      const dirtyFile = path.join(wtPath, "e2e-dirty.txt");
      fs.writeFileSync(dirtyFile, "没提交的改动\n");
      await stopAndClean(ctx);
      const why = await errorText(page);
      if (!why.includes("没提交的改动")) throw new Error(`有改动时停用的提示不是那一句：「${why.slice(0, 160)}」`);
      if (!fs.existsSync(wtPath)) throw new Error("有没提交的改动，工作树目录却被删了");
      if (!worktreePaths(proj.dir).includes(slash(wtPath))) throw new Error("有没提交的改动，git worktree list 里却没有它了");
      await expect(wtStop(page)).toBeVisible();
      await ctx.shot("GW3-有改动不删");
      // 处理掉改动之后再点：就清掉了
      fs.rmSync(dirtyFile);
      await stopAndClean(ctx);
      if (fs.existsSync(wtPath)) throw new Error(`改动处理掉之后工作树目录还在：${wtPath}`);
      if (worktreePaths(proj.dir).includes(slash(wtPath))) throw new Error("改动处理掉之后 git worktree list 里还有它");
      await expect(wtToggle(page)).toBeVisible();
      await ctx.shot("GW3-清理之后");
      return { 项目: proj.name, 工作树: wtPath, 挡下时的说明: why.slice(0, 120), 之后的提示: await noticeText(page) };
    },
    restore: cleanupHook,
  },
  {
    id: "GW-4",
    name: "回合进行中：这一栏的「停用并清理」和分支操作都置灰；回合结束恢复",
    feature: "git 分支浮层 · Worktree 一栏（回合进行中）",
    steps: "登记一次性 git 项目 → 新对话打开开关 → 发一条慢消息 → 回合进行中打开浮层看这一栏 → 等回合结束 → 再开浮层",
    expect: "进行中：开关 /「停用并清理」和切换、拉取、新建一样是灰的，写着「回合进行中」；结束后「停用并清理」能点",
    needs: "model",
    timeoutMs: 900000,
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const proj = await disposableGitProject(ctx);
      await enterGitProject(ctx, proj);
      await ctx.app.closeGuideCards();
      await ctx.app.newConversation();
      const { wtPath } = await turnOn(ctx);
      await closeGitPopover(ctx);
      ctx.state.sessionsCreated += 1;
      await ctx.app.send("请从 1 数到 400，每个数字单独写一行，不要调用任何工具。");
      if (!(await ctx.app.awaitTurnStart(30000))) ctx.skip("模型不可用：30 秒内回合未启动");
      await openGitPopover(ctx);
      await expect(wtRow(page)).toBeVisible({ timeout: 8000 });
      // 先确认回合还在跑：答得太快就错过了这一幕，如实跳过，不拿结束后的画面冒充
      const stopButton = page.locator('button[title="停止"]:not([disabled])').first();
      if (!(await stopButton.isVisible().catch(() => false))) ctx.skip("模型答得太快，回合已经结束了——没赶上「回合进行中」的那一幕");
      await expect(wtStop(page)).toBeDisabled();
      await expect(page.locator("[data-git-branch-pull]")).toBeDisabled();
      await expect(page.locator("[data-git-branch-new]")).toBeDisabled();
      await expect(menu(page)).toContainText("回合进行中");
      await expect(wtStop(page)).toBeDisabled();
      await ctx.shot("GW4-回合进行中置灰");
      await closeGitPopover(ctx);
      await ctx.app.waitTurn({ budgetMs: 240000 });
      await openGitPopover(ctx);
      await expect(wtStop(page)).toBeEnabled({ timeout: 10000 });
      if (!fs.existsSync(wtPath)) throw new Error("回合跑完之后工作树目录不在了");
      await ctx.shot("GW4-回合结束恢复");
      await closeGitPopover(ctx);
      return { 项目: proj.name, 工作树: wtPath, 进行中: "「停用并清理」、拉取、新建都是灰的", 结束后: "「停用并清理」能点了" };
    },
    restore: cleanupHook,
  },
  {
    id: "GW-6",
    name: "回归：在工作树里的会话，切分支 / 新建分支都发生在工作树里，主目录不动",
    feature: "git 分支浮层 × Worktree 一栏",
    steps: "登记一次性 git 项目（另带一条 feature/existing）→ 新对话打开开关 → 让它跑一次 pwd（会话落在工作树里）→ 浮层里点 feature/existing → 新建分支 → 每一步对比工作树和主目录各自的当前分支",
    expect: "徽标和两个目录的真实分支一致：工作树跟着切、跟着新建；主目录一直在原来的分支上",
    needs: "model",
    timeoutMs: 900000,
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const proj = await disposableGitProject(ctx, { branches: ["feature/existing"] });
      await enterGitProject(ctx, proj);
      await ctx.app.closeGuideCards();
      await ctx.app.newConversation();
      const { wtPath } = await turnOn(ctx);
      await closeGitPopover(ctx);
      ctx.state.sessionsCreated += 1;
      const ran = await askPwd(ctx);
      if (!ran) ctx.skip("模型没有执行 pwd——会话还没落在工作树里");
      const wtBranch = git(wtPath, ["branch", "--show-current"]);
      const mainBranchOf = () => git(proj.dir, ["branch", "--show-current"]);

      await openGitPopover(ctx);
      await expect.poll(() => badgeText(page), { timeout: 10000 }).toBe(wtBranch);
      await page.locator('[data-git-branch-item="feature/existing"]').click();
      await expect.poll(() => badgeText(page), { timeout: 60000 }).toBe("feature/existing");
      await expect(menu(page)).toHaveCount(0, { timeout: 5000 });
      if (git(wtPath, ["branch", "--show-current"]) !== "feature/existing") throw new Error("点了 feature/existing，工作树没有切过去");
      if (mainBranchOf() !== proj.mainBranch) throw new Error(`工作树里切分支，主目录的分支却变成了「${mainBranchOf()}」`);

      const name = `feature/e2e-${String(Date.now()).slice(-6)}`;
      await openGitPopover(ctx);
      await page.locator("[data-git-branch-new]").click();
      await page.locator("[data-git-branch-name]").fill(name);
      await page.locator("[data-git-branch-name]").press("Enter");
      await expect.poll(() => badgeText(page), { timeout: 60000 }).toBe(name);
      if (git(wtPath, ["branch", "--show-current"]) !== name) throw new Error(`工作树里没有建出并切到「${name}」`);
      if (!git(proj.dir, ["branch", "--list", name])) throw new Error(`仓库里没有分支「${name}」`);
      if (mainBranchOf() !== proj.mainBranch) throw new Error(`工作树里新建分支，主目录的分支却变成了「${mainBranchOf()}」`);
      if (git(proj.dir, ["status", "--porcelain"]) !== proj.status) throw new Error("工作树里切了两次分支，主目录的 git 状态变了");
      // 浮层还开着：「Worktree」那一栏写着的分支也是新的这一条（真机上看到过：徽标换了，这一栏还写着上一个）
      await expect(wtRow(page).locator("[data-git-worktree-branch]")).toContainText(name, { timeout: 10000 });
      await ctx.shot("GW6-工作树里切过分支之后");
      await closeGitPopover(ctx);
      return { 项目: proj.name, 工作树: wtPath, 工作树的分支: [wtBranch, "feature/existing", name], 主目录一直在: proj.mainBranch };
    },
    restore: cleanupHook,
  },
];

// ── Worktree 模式（开模式不建树、智能体建树换树、子代理的树）──

/** 打开「Worktree 模式」：点开关，等到它勾上（不建树，浮层里还是开关）。 */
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

/** 让智能体跑一句话（不是 pwd），等回合结束。 */
async function ask(ctx, text) {
  const since = Date.now();
  await ctx.app.send(text);
  if (!(await ctx.app.awaitTurnStart(30000))) ctx.skip("模型不可用：30 秒内回合未启动");
  await ctx.app.waitTurn({ budgetMs: 240000, approvals: "allow" });
  return since;
}

/** hub 这一侧给子代理起的树根（Rust 注入 PI_SUBAGENTS_WORKTREE_DIR 的那个值）：`<hub 数据目录>/worktrees`。 */
export const subagentRoot = () => path.join(hubHome(), "worktrees");

export const gitWorktreeModeCases = [
  {
    id: "GW-7",
    name: "Worktree 模式：打开不建树 → 徽标「Worktree」→ 智能体建树换过去 → 下一句在新树里、徽标带分支 → 整组清理",
    feature: "git 分支浮层 · Worktree 模式（真实路径）",
    steps:
      "登记一次性 git 项目 → 新对话打开「Worktree 模式」→ 核对磁盘（没有建任何树）、徽标只显示「Worktree」→ 让它用工作树工具建一棵并进入 → 再让它跑 pwd → 浮层里一组一行、徽标「Worktree · 分支」→ 点「停用并清理」→ 目录消失、徽标回到主目录分支",
    expect:
      "打开开关后没有建任何工作树（git worktree list 只有主目录）、徽标只显示「Worktree」；建树换过去之后下一句 pwd 是那棵树的路径（会话记录仍归在项目的会话目录下）、徽标变成「Worktree · <分支>」；停用并清理后树的目录消失、徽标回到主目录的分支",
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

      // 打开模式：不建树（磁盘上什么都没有），徽标只显示「Worktree」
      await turnModeOn(ctx);
      const listed = worktreePaths(proj.dir);
      if (listed.length > 1) throw new Error(`打开模式就建了树：${listed.join("、")}`);
      if (fs.existsSync(path.join(proj.dir, ".jishu-hub", "worktrees"))) throw new Error("打开模式就建了放工作树的目录");
      await expect.poll(() => badgeText(page), { timeout: 10000 }).toBe("Worktree");
      await ctx.shot("GW7-模式打开、还在主目录");

      // 让它建一棵并进入（工具的回话里写明下一回合才在新树里）
      await ask(
        ctx,
        "用 jishu_worktree 工具做两件事：先 create（不指定名字、不给基点），再用它回的 path 调 enter。除此之外什么都不要做，不要自己跑 git 命令。",
      );
      const made = worktreePaths(proj.dir).filter((p) => p.includes(`${WORKTREE_MARKER}/`));
      if (made.length < 1) throw new Error(`智能体建过之后也没有工作树：${made.join("、")}`);
      const wtPath = made[0];

      // 下一句在新树里：pwd 是那棵树的路径
      const ran = await askPwd(ctx);
      if (!ran) ctx.skip("模型没有执行 pwd");
      if (!ran.includes(slash(wtPath))) throw new Error(`第二句的 pwd 不在新树里：${ran}（树：${wtPath}）`);
      // 会话记录仍归在项目的会话目录下
      const wtBranch = git(wtPath, ["branch", "--show-current"]);
      await expect.poll(() => badgeText(page), { timeout: 10000 }).toBe(`Worktree·${wtBranch}`);
      await openGitPopover(ctx);
      const rows = wtRow(page).locator("[data-git-worktree-tree]");
      await expect(rows.first()).toBeVisible({ timeout: 10000 });
      await expect(rows).toHaveCount(1, { timeout: 10000 });
      await ctx.shot("GW7-进了树之后");
      await closeGitPopover(ctx);

      // 整组清理：目录消失，徽标回到主目录的分支
      await openGitPopover(ctx);
      await expect(wtStop(page)).toBeEnabled({ timeout: 10000 });
      await wtStop(page).click();
      await expect
        .poll(() => worktreePaths(proj.dir).filter((p) => p.includes(`${WORKTREE_MARKER}/`)).length, { timeout: 180000 })
        .toBe(0);
      await expect.poll(() => badgeText(page), { timeout: 10000 }).toBe(proj.mainBranch);
      if (git(proj.dir, ["status", "--porcelain"]) !== proj.status) throw new Error("整组清理动了主目录的 git 状态");
      await ctx.shot("GW7-整组清理之后");
      return { 项目: proj.name, 建的树: wtPath, 树的分支: wtBranch, 主目录一直在: proj.mainBranch };
    },
    restore: cleanupHook,
  },
  {
    id: "GW-8",
    name: "子代理的树：浮层里列出来、谁在用写「子代理」，停用并清理不删它",
    feature: "git 分支浮层 · Worktree 模式（子代理）",
    steps:
      "登记一次性 git 项目 → 新对话打开「Worktree 模式」→ 让它派一个子代理在自己的工作树里把 a.txt 复制成 b.txt → 打开浮层 → 核对子代理的行 → 点「停用并清理」→ 子代理的树还在",
    expect:
      "浮层里有一行 pi-worktree-* 的树（路径在 hub 数据目录的 worktrees 下、谁在用写「子代理」），那一行没有可点的「清理」；停用并清理之后 hub 自己建的树删掉了，子代理的树原样留着",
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
        "派一个子代理，让它在自己的工作树里把这个仓库的 a.txt 复制成 b.txt（不要提交）。等子代理做完，回一句「做完了」。",
      );
      // 子代理的树：在 hub 数据目录的 worktrees/<项目目录名>/ 下，名字带 pi-worktree- 前缀
      const repoDir = path.basename(proj.dir);
      const subRoot = path.join(subagentRoot(ctx), repoDir);
      let subPaths = [];
      if (fs.existsSync(subRoot)) {
        subPaths = fs
          .readdirSync(subRoot)
          .filter((name) => name.startsWith("pi-worktree-"))
          .map((name) => path.join(subRoot, name));
      }
      if (subPaths.length === 0) ctx.skip("子代理没有建自己的工作树（pi-subagents 的 worktree 没开或没派子代理）");
      const subPath = subPaths[0];

      await openGitPopover(ctx);
      // 路径写法（分隔符）可能和磁盘不同：按内容找那一行
      const rowByText = wtRow(page).locator("[data-git-worktree-tree]", { hasText: "pi-worktree-" }).first();
      await expect(rowByText).toBeVisible({ timeout: 10000 });
      await expect(rowByText).toContainText("子代理");
      // 子代理的行不给「清理」（hub 只列不删）
      await expect(rowByText.locator("[data-git-worktree-clean]")).toBeDisabled();
      await ctx.shot("GW8-子代理的树");

      // 停用并清理：hub 自己建的树（此时没有）删掉，子代理的树留着
      await wtStop(page).click();
      await expect.poll(async () => (await noticeText(page)) || (await errorText(page)), { timeout: 180000 }).toBeTruthy();
      if (!fs.existsSync(subPath)) throw new Error("停用并清理把子代理的树删掉了");
      await ctx.shot("GW8-清理之后子代理的树还在");
      return { 项目: proj.name, 子代理的树: subPath };
    },
    restore: cleanupHook,
  },
];
