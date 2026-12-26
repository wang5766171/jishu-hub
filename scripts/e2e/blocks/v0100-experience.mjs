/**
 * 积木：会话页体验补强 / 开关与设置作用域 / 关闭到托盘与退出保护。
 * 用例两层：GUI（CG）与真实路径（CM）；编号前缀 R5 / R6 / R7。
 *
 * 不需要模型：
 * - R5-CG5  git 项目显示徽标（和 `git branch --show-current` 一致，紧挨「+」）
 * - R5-CG6  非 git 项目不显示
 * - R5-CG8  标签栏「+」选已有项目 → 切过去
 * - R5-CG11 英文态走查（「+」与分支徽标两处；结束切回中文）
 * - R5-CG1  长命令卡默认三行（在现成会话里找带 ≥4 行命令的卡，点开「已工作」与工具组再量；找不到如实跳过——不为此造会话）
 * - R6-CG1  新对话页的思考档位是「默认」（不带上一个会话的）
 * - R6-CG2  已有会话各显示自己记录里的档位；回到新对话又是「默认」
 * - R6-CG3  插件中心「核心引擎」页签：随包扩展有开关、Jishu Agent 没有
 * - R6-CG7  英文态关闭确认弹窗走查（只点取消）
 * - R7-CG1  首次关闭弹窗（真点关闭：给开发实例的窗口发关闭消息）→ 两选项 + 「记住」默认勾上 → 取消窗口留着
 * - R7-CG2  设置页「关闭窗口时」三选一：点了落库，整页刷新后回显（用例内调回「每次问我」）
 * - R7-CG4  英文态走查（设置页「窗口」组与关闭弹窗，只点取消）
 * 需要模型：
 * - R5-CG7  临时仓库：下拉切到另一分支 / 新建分支 → 徽标与 git 一致（项目用 jishu-cli 真实登记，占一点模型用量）
 * - R6-CM1  A 会话选高档位跑一轮 → 新开 B 跑一轮 → B 的档位是模型默认、A 仍是高
 * - R7-CG3  回合在跑时请求退出 → 弹窗列出这个会话 → 「继续等待」留在程序里
 * 如实跳过：
 * - R5-CG9  「+」打开新目录（系统目录选择框自动化不了）
 * - R6-CG4 / R6-CG5 / R6-CG6 / R6-CP1  内置扩展真的关掉 / 再开 / 重启仍在——会改用户真实环境，等用户确认
 * - R7-CP   占位：这一组在下面的场景包 v0100-pack 里
 *
 * 场景包 v0100-pack（直启冒烟，要真实构建）：装包后用 start.mjs --exe 直启 target\release 的那个再跑。
 * - R7-CP1  首次关闭选「最小化到托盘」+「记住」→ 窗口隐藏、进程不变、托盘图标建出来、设置是 tray
 * - R7-CP2  缩在托盘时再启动一次 → 窗口回来、没有第二个实例（单实例只在正式构建里注册，开发实例上跳过）
 * - R7-CP3  记住生效：再点关闭不弹窗、直接进托盘
 * - R7-CP4  设置「直接退出」→ 回合在跑时点关闭走退出确认 → 继续等待 → 调回「每次问我」（要模型）
 * - R7-CP6  没有在跑的：不勾「记住」点「直接退出」→ 程序退出（跑完应用就没了，所以排在最后）
 * 托盘图标上的单击、托盘菜单里的「显示主窗口 / 退出」自动化点不到，留给人手点；R7-CP5（指挥台任务在跑）没进包。
 *
 * 纪律同别的积木：只走用户能走的路，CDP 只调读命令（三处例外写明理由：R7 用 PowerShell 给仓库构建的那个实例自己的窗口
 * 发关闭消息——关窗是系统行为，页内驱动不了；R7-CP2 像用户那样再启动一次程序——单实例唤起是进程间的事；
 * R5-CG7 在一次性目录里建 git 仓库——那是测试自己的目录）。v0100-pack 例外再加两处：R7-CP4 / R7-CP6 开头把关闭行为
 * 设置成「每次问我」（命令，为的是不依赖上一次跑完留下的值）。
 * 绝不碰安装版的进程（只按可执行文件路径找 target\debug 或 target\release 那两个）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { escapeRegExp, expect } from "../lib-pw.mjs";
import {
  enterProjectViaCard, manageMenu, openManage, refreshProjects, removeDisposableProject, restoreChinese, sessionsRoot, settleWorkspace,
  switchToEnglish,
} from "./common-v0100.mjs";
import { prepareProjects } from "./command-center.mjs";
import { safeRemoveSync } from "../../lib/safe-delete.mjs";

// ── 小工具 ──

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 在某个目录里跑 git（只用于测试自己的目录和只读查询）。 */
const git = (dir, args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

const badge = (page) => page.locator("[data-git-branch]").first();
const badgeText = async (page) => (await badge(page).textContent()).replace(/\s+/g, "").trim();

/** 这个目录在不在 git 仓库里（只读探测；没有 git / 不是仓库都算否）。 */
const isGitRepo = (dir) => {
  try {
    return (
      execFileSync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
        === "true"
    );
  } catch {
    return false;
  }
};

/** 项目清单：从标签栏「+」的清单里读（编码名 + 路径；清单里路径的斜杠方向不统一，统一成正斜杠）。 */
async function listProjectsViaMenu(ctx) {
  const { page } = ctx;
  await settleWorkspace(ctx);
  await page.locator("[data-tab-new]").click();
  await expect(page.locator("[data-tab-new-menu]")).toBeVisible();
  const items = await page.locator("[data-tab-new-project]").evaluateAll((nodes) =>
    nodes.map((n) => ({ enc: n.getAttribute("data-tab-new-project"), path: (n.getAttribute("title") || "").split("\\").join("/") })),
  );
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-tab-new-menu]")).toHaveCount(0, { timeout: 5000 });
  return items.filter((item) => item.enc && item.path);
}

/** 在「+」的清单里点一项（按编码名）。 */
async function switchToProjectByEnc(ctx, enc) {
  const { page } = ctx;
  await settleWorkspace(ctx);
  await page.locator("[data-tab-new]").click();
  await expect(page.locator("[data-tab-new-menu]")).toBeVisible();
  await page.locator(`[data-tab-new-project="${enc}"]`).click();
  await expect(page.locator("[data-tab-new-menu]")).toHaveCount(0, { timeout: 5000 });
}

/** 挑一个项目并切过去：git = 要 git 仓库 / 非 git 仓库。找不到如实跳过。 */
async function enterProject(ctx, { git: wantGit }) {
  const items = await listProjectsViaMenu(ctx);
  const picked = items.find((item) => isGitRepo(item.path) === wantGit);
  if (!picked) ctx.skip(`项目清单里没有${wantGit ? "" : "非"} git 仓库的项目（共 ${items.length} 个）`);
  await switchToProjectByEnc(ctx, picked.enc);
  await expect(ctx.app.composer()).toBeVisible({ timeout: 20000 });
  return picked;
}

/** 本仓库构建出来的那个实例（target\debug 或 target\release）的主窗口情况；找不到就返回 null。
 *  只按可执行文件路径认，绝不碰安装版。主窗口按窗口类名「Tauri Window」找（隐藏后 Get-Process 的
 *  MainWindowHandle 是 0，按类名找藏着的也找得到）；顺带带回进程的全部窗口类名——托盘图标在的话里面有「tray_icon_app」。 */
export async function buildWindow(ctx) {
  const script = `
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text;
public class W {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
  // 不叫 Main：Add-Type 把名为 Main 的静态方法当程序入口点，签名不对直接编译失败
  public static IntPtr FindMain(uint pid) {
    IntPtr found = IntPtr.Zero; IntPtr any = IntPtr.Zero;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid) { var c = new StringBuilder(256); GetClassName(h, c, 256); if (c.ToString() == "Tauri Window") { if (IsWindowVisible(h)) { found = h; return false; } if (any == IntPtr.Zero) any = h; } }
      return true;
    }, IntPtr.Zero);
    return found != IntPtr.Zero ? found : any;
  }
  public static string Classes(uint pid) {
    var sb = new StringBuilder();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid) { var c = new StringBuilder(256); GetClassName(h, c, 256); sb.Append(c.ToString()).Append(';'); }
      return true;
    }, IntPtr.Zero);
    return sb.ToString();
  }
}
"@
$bs = [char]92
$patterns = @(('target' + $bs + 'debug'), ('target' + $bs + 'release')) | ForEach-Object { '*' + $bs + $_ + $bs + 'jishu-hub.exe' }
$builds = @(Get-Process jishu-hub -ErrorAction SilentlyContinue | Where-Object { $p = $_.Path; $patterns | Where-Object { $p -like $_ } })
if ($builds.Count -eq 0) { Write-Output 'none'; exit 0 }
# 再启动唤起的那一小会儿会有两份：优先取有主窗口的那份（藏着的也算），不取马上要退的那个
$pick = $null
foreach ($c in $builds) { $hh = [W]::FindMain([uint32]$c.Id); if ($hh -ne [IntPtr]::Zero) { $pick = $c; $h = $hh; break } }
if (-not $pick) { $pick = $builds[0]; $h = $pick.MainWindowHandle }
Write-Output ("count=" + $builds.Count + " pid=" + $pick.Id + " hwnd=" + $h.ToInt64() + " visible=" + [W]::IsWindowVisible($h) + " release=" + ($pick.Path -like ('*' + $bs + 'release' + $bs + '*')) + " exe=" + $pick.Path + " classes=" + [W]::Classes([uint32]$pick.Id))
`;
  const out = await ctx.app.runPowerShell(script).catch(() => "none");
  const m = /count=(\d+) pid=(\d+) hwnd=(\d+) visible=(True|False) release=(True|False) exe=(.*) classes=(.*)/i.exec(out);
  if (!m) return null;
  return {
    count: Number(m[1]),
    pid: Number(m[2]),
    hwnd: m[3],
    visible: m[4] === "True",
    release: m[5] === "True",
    exe: m[6].trim(),
    classes: m[7],
  };
}

export async function withWindow(ctx, hwnd, body) {
  const script = `
Add-Type @"
using System; using System.Runtime.InteropServices;
public class W {
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
}
"@
$h = [IntPtr]::new([long]${hwnd})
${body}
`;
  return ctx.app.runPowerShell(script);
}
/** 像用户点窗口的 × 一样给它发关闭消息（不杀进程；拦不拦由产品决定）。 */
export const closeBuildWindow = (ctx, hwnd) => withWindow(ctx, hwnd, `[W]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null; Write-Output 'posted'`);
export const buildWindowVisible = async (ctx, hwnd) => (await withWindow(ctx, hwnd, `Write-Output ([W]::IsWindowVisible($h))`)).trim() === "True";

/** 窗口缩在托盘里时把它叫回来的办法之一：像用户那样再点一次程序图标（不带调试口参数再启动一次）。
 *  只有正式构建有单实例：第二份把自己交给已经开着的那个然后退出，原来那个把窗口叫出来。 */
async function relaunchToShow(ctx, exe) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"));
  if (process.env.WEBVIEW2_USER_DATA_FOLDER) env.WEBVIEW2_USER_DATA_FOLDER = `${process.env.WEBVIEW2_USER_DATA_FOLDER}-second`;
  const child = spawn(exe, [], { detached: true, stdio: "ignore", env });
  child.unref();
}

/** 思考档位选择器当前显示的文字。 */
const thinkingLabel = async (page) => (await page.locator('button[aria-label="思考深度"], button[aria-label="Thinking depth"]').first().textContent()).replace(/\s+/g, "").trim();

/** 读某个会话自己记录里的档位（只读命令）。 */
const readLevel = async (ctx, sessionId) =>
  ctx.app.invoke("session_thinking_level", { agentId: await ctx.app.chatAgentId(), sessionId });

/** 会话头的完整会话号。短号只有 8 位、相近时间建的会话会重复（测试连着建会话时常见）——
 *  同短号的几个里按会话头的标题认；认不出退回第一个。 */
async function fullIdOf(ctx, header, enc) {
  const sessions =
    (await ctx.app.invoke("list_sessions", { agentId: await ctx.app.chatAgentId(), encodedName: enc }).catch(() => [])) || [];
  const same = sessions.filter((s) => s.id.startsWith(header.id));
  return (same.find((s) => (s.display_name || "") === header.title) ?? same[0])?.id ?? null;
}

// ── 会话页体验补强 ──

/** 点开页面上收着的两层：回合的「已工作 N 项」与连着的工具组——不点开，里面的命令卡不在页面上。 */
async function expandCollapsedWork(page) {
  for (const collapsed of ['[data-turn-work-toggle][aria-expanded="false"]', '[data-tool-group-toggle][aria-expanded="false"]']) {
    const buttons = page.locator(collapsed);
    for (let round = 0; round < 12 && (await buttons.count()) > 0; round++) {
      await buttons.first().scrollIntoViewIfNeeded();
      await buttons.first().click();
      await sleep(200);
    }
  }
}

/** 这张命令卡的工具调用号（展开状态就是按它记的）：从组件的内部数据上读，只读；读不到回 null。 */
const callIdOf = (toggle) =>
  toggle.evaluate((el) => {
    const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
    let fiber = el[key];
    for (let i = 0; fiber && i < 16; i++, fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (!props || typeof props !== "object") continue;
      for (const value of Object.values(props)) {
        if (value && typeof value === "object" && typeof value.id === "string" && typeof value.name === "string") return value.id;
      }
    }
    return null;
  });

export const requirement5Cases = [
  {
    id: "R5-CG5",
    name: "git 项目显示分支徽标（和 git branch 一致，紧挨「+」）",
    feature: "输入框「+」旁 git 分支徽标",
    steps: "用「+」切到一个 git 仓库的项目 → 看徽标文字 → 对比 git branch --show-current → 量徽标和「+」的位置",
    expect: "徽标文字 = 当前分支名；徽标在「+」右边同一行（间隙 ≤ 8 像素）",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      const repo = await enterProject(ctx, { git: true });
      await expect(badge(page)).toBeVisible({ timeout: 20000 });
      const real = git(repo.path, ["branch", "--show-current"]);
      const shown = await badgeText(page);
      if (shown !== real) throw new Error(`徽标显示「${shown}」，git branch --show-current 是「${real}」`);
      await expect(badge(page)).toHaveAttribute("title", `当前分支：${real}`);
      const geo = await page.evaluate(() => {
        const b = document.querySelector("[data-git-branch]").getBoundingClientRect();
        const plus = [...document.querySelectorAll("button")].find((n) => n.getAttribute("title") === "添加上下文" && n.parentElement === document.querySelector("[data-git-branch]").parentElement);
        const p = plus.getBoundingClientRect();
        return { gap: Math.round(b.left - p.right), dy: Math.round(Math.abs(b.top - p.top)) };
      });
      if (geo.gap < 0 || geo.gap > 8 || geo.dy > 4) throw new Error(`徽标没有紧挨「+」：${JSON.stringify(geo)}`);
    },
  },
  {
    id: "R5-CG6",
    name: "非 git 项目不显示分支徽标、不报错",
    feature: "输入框「+」旁 git 分支徽标",
    steps: "用「+」切到一个不是 git 仓库的项目 → 等输入框出现 → 找徽标 → 看页面有没有报错",
    expect: "没有徽标；页面没有新增报错",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      await enterProject(ctx, { git: false });
      await sleep(1500);
      if ((await page.locator("[data-git-branch]").count()) !== 0) throw new Error("非 git 项目画出了分支徽标");
    },
  },
  {
    id: "R5-CG8",
    name: "标签栏「+」选已有项目 → 切过去",
    feature: "标签栏「新标签」",
    steps: "在一个 git 仓库的项目点「+」→ 清单里点一个非 git 仓库的项目 → 看侧栏项目名",
    expect: "侧栏项目名变成点的那一个；清单收起",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      await enterProject(ctx, { git: true });
      const before = await ctx.app.currentProjectName();
      await enterProject(ctx, { git: false });
      const after = await ctx.app.currentProjectName();
      if (after === before) throw new Error(`项目名没变（还是「${after}」）`);
      await expect.poll(() => ctx.app.sidebarProjectName(), { timeout: 10000 }).toContain(after);
    },
  },
  {
    id: "R5-CG11",
    name: "英文态走查：「+」和分支徽标两处全英文（结束切回中文）",
    feature: "i18n",
    steps: "切英文 → 回工作区 → 看「+」的提示文字和分支徽标的提示文字 → 打开分支浮层看文案",
    expect: "New tab / Current branch: … / Search branches / Pull updates / New branch",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      await switchToEnglish(ctx);
      await enterProject(ctx, { git: true });
      await expect(badge(page)).toBeVisible({ timeout: 20000 });
      await expect(page.locator("[data-tab-new]")).toHaveAttribute("title", "New tab");
      await expect(badge(page)).toHaveAttribute("title", /^Current branch: /);
      await badge(page).click();
      await expect(page.locator("[data-git-branch-menu]")).toBeVisible();
      const text = await page.locator("[data-git-branch-menu]").textContent();
      const placeholder = await page.locator("[data-git-branch-search]").getAttribute("placeholder");
      if (placeholder !== "Search branches") throw new Error(`搜索框提示是「${placeholder}」，应为 Search branches`);
      for (const word of ["Local branches", "Pull updates", "New branch"]) {
        if (!text.includes(word)) throw new Error(`分支浮层里没有「${word}」：${text.slice(0, 120)}`);
      }
      if (/[\u4e00-\u9fff]/.test(text.replace(/feature[^\s]*/g, ""))) throw new Error(`分支浮层里有中文：${text.slice(0, 120)}`);
      await page.keyboard.press("Escape");
    },
    restore: async (ctx) => restoreChinese(ctx),
  },
  {
    id: "R5-CG1",
    name: "长命令卡默认三行：展开全显、收起回三行（用现成会话里带 ≥4 行命令的卡）",
    feature: "命令卡折叠",
    steps:
      "在会话记录里找带 ≥4 行 shell 命令的会话 → 进那个项目打开它 → 点开「已工作」与工具组 → 找这张卡 → 量高度 → 点展开 → 量 → 点收起 → 量",
    expect: "回放的卡也是命令卡（后端补了渲染意图）；默认可见 3 行（按钮写明还有几行）；展开后全部可见；收起回 3 行",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const hits = findSessionsWithLongCommand();
      if (!hits.length) {
        ctx.skip("会话记录里没有带 ≥4 行命令的卡——不为这条造会话（单测与真实内核的 CSS 核对已覆盖折叠本身）");
      }
      const items = await listProjectsViaMenu(ctx);
      const candidates = hits.filter((h) => items.some((item) => item.enc.toLowerCase() === h.encoded.toLowerCase()));
      if (!candidates.length) {
        ctx.skip(`带 ≥4 行命令的 ${hits.length} 个会话都不属于项目清单里的项目（最近的一个属于 ${hits[0].encoded}）`);
      }
      const agentId = await ctx.app.chatAgentId();
      // 逐个候选试到「打开后页面上真有这张卡」为止：
      // - 指挥台分派者之类的会话不在项目的常规会话清单里；
      // - 清单里的 id 取自会话文件头，文件名是「时间戳_id」——两种都要认；
      // - 上下文压缩后同一个 id 会有好几个文件，打开的是哪个由应用定——打开后没有这张卡就换下一个。
      const loadEarlier = page.getByRole("button", { name: /加载更早的消息|Load earlier messages/ });
      const openWithCards = async (enc, sessionId) => {
        const sessions = await ctx.app.invoke("list_sessions", { agentId, encodedName: enc });
        const mine = (sessions || []).find((s) => s.id === sessionId || sessionId.endsWith(`_${s.id}`));
        if (!mine) return null;
        const title = mine.display_name || (mine.messages?.find((m) => m.role === "user")?.content?.[0]?.text ?? "").slice(0, 12);
        if (!title) return null;
        try {
          await ctx.app.openSession({ title });
        } catch {
          return null;
        }
        // 长会话只先渲染最近一段（上面是「加载更早的消息」）——点它把更早的行放出来，直到带展开按钮的卡出现
        for (let round = 0; round < 8; round++) {
          if ((await page.locator("[data-command-toggle]").count()) > 0) break;
          if ((await loadEarlier.count()) === 0) break;
          await loadEarlier.first().scrollIntoViewIfNeeded();
          await loadEarlier.first().click();
          await sleep(400);
        }
        // 完成的回合默认只显示正文，工具调用收在两层折叠里——都点开
        await expandCollapsedWork(page);
        const deadline = Date.now() + 4000;
        while ((await page.locator("[data-command-toggle]").count()) === 0 && Date.now() < deadline) await sleep(250);
        return (await page.locator("[data-command-toggle]").count()) > 0 ? title : null;
      };
      let opened = null;
      let openedEnc = null;
      const tried = [];
      for (const candidate of candidates.slice(0, 8)) {
        const item = items.find((one) => one.enc.toLowerCase() === candidate.encoded.toLowerCase());
        await switchToProjectByEnc(ctx, item.enc);
        await expect(ctx.app.composer()).toBeVisible({ timeout: 20000 });
        opened = await openWithCards(item.enc, candidate.sessionId);
        if (opened) {
          openedEnc = item.enc;
          break;
        }
        tried.push(candidate.sessionId.slice(0, 8));
      }
      if (!opened) {
        await ctx.shot("R5-CG1-没找到卡");
        ctx.skip(`带 ≥4 行命令的会话（候选 ${candidates.length} 个，试了 ${tried.length} 个）打开后页面上都没有带展开按钮的命令卡`);
      }
      // 页面上可能有好几张带展开按钮的卡（一行很长被自动折成多行的也有按钮）——挑逻辑行数最多的那张
      const toggles = page.locator("[data-command-toggle]");
      const count = await toggles.count();
      let toggle = null;
      let textEl = null;
      let logicalLines = 0;
      for (let i = 0; i < count; i++) {
        const candidate = toggles.nth(i);
        // 量的就是这张卡自己的命令文字（表头按钮里的那一段）
        const el = candidate.locator("xpath=..").locator("[data-command-text]");
        const lines = ((await el.textContent()) || "").split(/\r?\n/).length;
        if (!toggle || lines > logicalLines) {
          toggle = candidate;
          textEl = el;
          logicalLines = lines;
        }
      }
      // 这张卡要是以前被展开过（展开状态按卡记），先收回去再量
      if ((await toggle.textContent()).trim() === "收起") {
        await toggle.click();
        await sleep(300);
      }
      await toggle.scrollIntoViewIfNeeded();
      const lineHeight = await textEl.evaluate((n) => parseFloat(getComputedStyle(n).lineHeight));
      const height = async () => Math.round((await textEl.evaluate((n) => n.getBoundingClientRect().height)) / lineHeight);
      const label = (await toggle.textContent()).trim();
      const want = logicalLines > 3 ? `展开（还有 ${logicalLines - 3} 行）` : "展开";
      if (label !== want) throw new Error(`展开按钮写的是「${label}」，应为「${want}」`);
      const clamped = await height();
      if (clamped !== 3) throw new Error(`默认显示了 ${clamped} 行，应为 3`);
      await toggle.scrollIntoViewIfNeeded();
      await ctx.shot("R5-CG1-默认三行");
      await toggle.click();
      await sleep(300);
      const expanded = await height();
      if (expanded < Math.max(logicalLines, 4)) throw new Error(`点展开后只有 ${expanded} 行（命令共 ${logicalLines} 行）`);
      await toggle.scrollIntoViewIfNeeded();
      await ctx.shot("R5-CG1-展开");
      await toggle.click();
      await sleep(300);
      const back = await height();
      if (back !== 3) throw new Error(`点收起后是 ${back} 行，应为 3`);
      // 刷新保持（CG-3）：展开 → 整页刷新 → 重新打开这个会话 → 这张卡还是展开的；最后收回去。
      // 认卡按工具调用号（展开状态就是按它记的），读不到号时退回按整段命令文字——只按首行认会认错：
      // 同一个会话里会有首行相同的好几张卡（都是 `python -c "`），刷新前挑的是行数最多的那张。
      const callId = await callIdOf(toggle);
      const whole = (await textEl.textContent()) || "";
      await toggle.click();
      await sleep(300);
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(ctx.app.composer()).toBeVisible({ timeout: 20000 });
      await settleWorkspace(ctx);
      // 刷新后应用落在哪个项目不保证——切回这个会话所在的项目，等侧栏把它列出来
      await switchToProjectByEnc(ctx, openedEnc);
      const row = ctx.app.sidebar().getByRole("button", { name: new RegExp("^" + escapeRegExp(opened.slice(0, 8))) }).first();
      await expect(row).toBeVisible({ timeout: 20000 });
      await row.click();
      await expect.poll(async () => (await ctx.app.sessionHeader())?.title, { timeout: 10000 }).toBe(opened);
      // 刷新后消息要重新读：等回合的「已工作」画出来（命令卡在它里面，点开才有），再点开两层折叠，再等带展开按钮的卡
      await expect(page.locator("[data-turn-work-toggle]").first()).toBeVisible({ timeout: 30000 });
      await expandCollapsedWork(page);
      await expect(page.locator("[data-command-toggle]").first()).toBeVisible({ timeout: 15000 });
      const after = page.locator("[data-command-toggle]");
      let same = null;
      for (let i = 0; i < (await after.count()); i++) {
        const candidate = after.nth(i);
        const text = (await candidate.locator("xpath=..").locator("[data-command-text]").textContent()) || "";
        const id = callId ? await callIdOf(candidate) : null;
        if ((callId && id === callId) || (!callId && text === whole)) {
          same = candidate;
          break;
        }
      }
      if (!same) throw new Error("整页刷新后找不到同一张命令卡");
      if ((await same.textContent()).trim() !== "收起") throw new Error("整页刷新后这张卡收回去了——展开状态没保持");
      await same.scrollIntoViewIfNeeded();
      await ctx.shot("R5-CG1-刷新后仍展开");
      await same.click();
    },
  },
  {
    id: "R5-CG9",
    name: "「+」打开新目录（系统目录选择框）",
    feature: "标签栏「新标签」",
    steps: "点「+」→ 打开新目录",
    expect: "选临时目录 → 项目进左栏与标签栏并切过去",
    needs: "none",
    run: async (ctx) => ctx.skip("系统的目录选择框自动化驱动不了——这条留给人手点（单测 CU-8d 盖住了选完目录之后的流程）"),
  },
  {
    id: "R5-CG7",
    name: "临时仓库：下拉切到另一分支 / 新建分支 → 徽标与 git 一致（要模型：项目用 jishu-cli 真实登记）",
    feature: "输入框「+」旁 git 分支徽标",
    steps: "登记一个一次性项目 → 在里面建 git 仓库（main + feature/existing）→ 进项目 → 徽标 = main → 下拉点 feature/existing → 新建分支 → 每一步都对比 git branch --show-current",
    expect: "徽标跟着变；仓库的真实分支同步；不碰用户任何真实的仓库",
    needs: "model",
    timeoutMs: 600000,
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const [proj] = await prepareProjects(ctx, "e2e-git-");
      const dir = proj.dir.split("\\").join("/");
      git(dir, ["init", "--quiet"]);
      fs.writeFileSync(path.join(proj.dir, "a.txt"), "hello\n");
      git(dir, ["add", "a.txt"]);
      git(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "init"]);
      git(dir, ["branch", "feature/existing"]);
      await refreshProjects(ctx);
      await enterProjectViaCard(ctx, proj.name, { dir: proj.dir });
      await expect(badge(page)).toBeVisible({ timeout: 20000 });
      const mainBranch = git(dir, ["branch", "--show-current"]);
      if ((await badgeText(page)) !== mainBranch) throw new Error(`徽标是「${await badgeText(page)}」，应为「${mainBranch}」`);
      // 下拉切到 feature/existing
      await badge(page).click();
      await page.locator('[data-git-branch-item="feature/existing"]').click();
      await expect(badge(page)).toHaveText("feature/existing", { timeout: 15000 });
      await expect(page.locator("[data-git-branch-menu]")).toHaveCount(0, { timeout: 5000 });
      if (git(dir, ["branch", "--show-current"]) !== "feature/existing") throw new Error("仓库里没切过去");
      // 新建分支
      const name = `feature/e2e-${Date.now().toString().slice(-6)}`;
      await badge(page).click();
      await page.locator("[data-git-branch-new]").click();
      await page.locator("[data-git-branch-name]").fill(name);
      await page.locator("[data-git-branch-name]").press("Enter");
      await expect(badge(page)).toHaveText(name, { timeout: 15000 });
      if (git(dir, ["branch", "--show-current"]) !== name) throw new Error(`仓库里没建出「${name}」`);
      await ctx.shot("R5-CG7-新建分支后");
      await page.keyboard.press("Escape");
    },
    restore: async (ctx) => {
      if (ctx.keepData) return "带 --keep：一次性项目留着";
      for (const proj of ctx.state?.ccProjects ?? []) {
        await removeQuietly(ctx, proj);
      }
      return "一次性项目已收尾";
    },
  },
  {
    id: "R5-CG12",
    name: "标签栏「+」和标签文字在同一条水平线上（与每个标签文字的中心相差不超过 1.5 像素）",
    feature: "标签栏「新标签」（加号与标签文字同高居中）",
    steps: "回到会话工作区 → 量「+」的中心与每个标签文字的中心",
    expect: "「+」贴着标签栏底边（下边距 5 像素）；和每个标签文字中心的差 ≤ 1.5 像素",
    needs: "none",
    // 判别线：回到按整条标题栏居中（self-center）——比标签文字高出六七个像素 —— 会红。
    run: async (ctx) => {
      await settleWorkspace(ctx);
      const geo = await ctx.page.evaluate(() => {
        const plus = document.querySelector("[data-tab-new]");
        const wrapper = plus?.parentElement;
        const tabs = wrapper ? [...wrapper.firstElementChild.children] : [];
        const textCenter = (el) => {
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          let node;
          while ((node = walker.nextNode())) {
            if (!node.textContent.trim()) continue;
            const range = document.createRange();
            range.selectNodeContents(node);
            const r = range.getBoundingClientRect();
            return (r.top + r.bottom) / 2;
          }
          return null;
        };
        const b = plus.getBoundingClientRect();
        return {
          plusCenter: (b.top + b.bottom) / 2,
          bottomGap: wrapper.getBoundingClientRect().bottom - b.bottom,
          height: b.height,
          tabs: tabs.map((tab) => ({ text: tab.textContent.trim(), center: textCenter(tab), pinned: tab.hasAttribute("draggable") })),
        };
      });
      if (!geo.tabs.length) ctx.skip("标签栏里没有标签，没有可比的文字");
      const diffs = geo.tabs.map((tab) => ({ 标签: tab.text, 差: Math.round((geo.plusCenter - tab.center) * 10) / 10, 固定标签: tab.pinned }));
      for (const d of diffs) {
        if (Math.abs(d.差) > 1.5) throw new Error(`「+」比标签「${d.标签}」的文字中心${d.差 > 0 ? "低" : "高"} ${Math.abs(d.差)} 像素：${JSON.stringify(diffs)}`);
      }
      return { 加号下边距: Math.round(geo.bottomGap * 10) / 10, 加号高: geo.height, 与各标签文字中心的差: diffs };
    },
  },
];

/** 在会话记录里找带 ≥4 行 shell 命令的工具调用的会话，新的在前（只读）。 */
function findSessionsWithLongCommand() {
  const root = sessionsRoot();
  if (!fs.existsSync(root)) return [];
  const hits = [];
  for (const dir of fs.readdirSync(root)) {
    const full = path.join(root, dir);
    if (!fs.statSync(full).isDirectory()) continue;
    for (const file of fs.readdirSync(full)) {
      if (!file.endsWith(".jsonl")) continue;
      const fp = path.join(full, file);
      let raw;
      try {
        raw = fs.readFileSync(fp, "utf8");
      } catch {
        continue;
      }
      if (!/"command":"(?:[^"\\]|\\.)*\\n(?:[^"\\]|\\.)*\\n(?:[^"\\]|\\.)*\\n/.test(raw)) continue;
      let ok = false;
      let headerId = null;
      for (const line of raw.split("\n")) {
        const hasCommand = line.includes('"command"');
        if (!hasCommand && !line.includes('"type":"session"')) continue;
        let v;
        try {
          v = JSON.parse(line);
        } catch {
          continue;
        }
        if (v.type === "session" && typeof v.id === "string" && v.id) headerId = v.id;
        if (!hasCommand) continue;
        const msg = v.message || v;
        const content = msg.content;
        if (!Array.isArray(content)) continue;
        for (const block of content) {
          if (block?.type !== "toolCall" || typeof block.arguments?.command !== "string") continue;
          if (block.arguments.command.split(/\r?\n/).length >= 4) ok = true;
        }
      }
      if (ok) {
        hits.push({
          mtime: fs.statSync(fp).mtimeMs,
          encoded: dir.replace(/^-+|-+$/g, ""),
          sessionId: headerId || file.replace(/\.jsonl$/, ""),
          fileId: file.replace(/\.jsonl$/, ""),
        });
      }
    }
  }
  hits.sort((a, b) => b.mtime - a.mtime);
  return hits;
}

/** 收尾一次性项目；做不成只记一句警告（不让收尾失败盖过用例本身的结果）。 */
async function removeQuietly(ctx, proj) {
  try {
    await removeDisposableProject(ctx, proj);
  } catch (e) {
    ctx.warn?.(`一次性项目「${proj.name}」收尾没做成：${String(e?.message || e).split("\n")[0]}`);
  } finally {
    try {
      safeRemoveSync(proj.dir, { roots: [path.dirname(proj.dir)], origin: "e2e v0100 一次性项目收尾", permanent: true }); // 测试自己刚建的一次性项目；借封装的三条：链接不进入、阈值、审计
    } catch {
      /* 目录被占用就留着 */
    }
  }
}

// ── 开关与设置作用域 ──

export const requirement6Cases = [
  {
    id: "R6-CG1",
    name: "新对话页的思考档位继承「最近一次选择」；选过的记成一次性意图",
    feature: "思考等级按会话记 + 新会话继承最近选择",
    steps: "切到一个非 git 仓库的项目 → 点新对话 → 看档位选择器 → 选「高」→ 读后端 → 再点新对话",
    expect: "没有一次性选择时显示的是后端继承值（最近一次选择；从没选过才是「默认」）；选「高」后后端给下一个新会话记了 high；再点新对话回落到后端继承值",
    needs: "none",
    run: async (ctx) => {
      await enterProject(ctx, { git: false });
      await ctx.app.newConversation();
      await sleep(600);
      const agentId = await ctx.app.chatAgentId();
      // 页面显示 = 后端继承值（一次性选择 → 继承最近一次选择；这里刚进新对话页，没有一次性选择）
      const inherited = await ctx.app.invoke("session_thinking_level", { agentId, sessionId: null });
      const label = await thinkingLabel(ctx.page);
      const names = { off: "关闭", minimal: "极简", low: "低", medium: "中", high: "高", xhigh: "超高", max: "最大" };
      const want = inherited ? names[inherited] ?? inherited : "默认";
      if (label !== want) throw new Error(`新对话页的档位显示「${label}」，后端继承值是「${want}」`);
      // 选「高」：记成「下一个新会话」的一次性意图
      const selector = ctx.page.locator('button[aria-label="思考深度"], button[aria-label="Thinking depth"]').first();
      await selector.click();
      await ctx.page.locator("div[class*='z-50']").getByRole("button", { name: "高", exact: true }).first().click();
      await expect(selector).toHaveText("高", { timeout: 5000 });
      const pending = await ctx.app.invoke("session_thinking_level", { agentId, sessionId: null });
      if (pending !== "high") throw new Error(`选了「高」后，后端给下一个新会话记的是「${pending}」`);
      // 再点新对话：撤掉一次性选择，显示回落到后端继承值
      await ctx.app.newConversation();
      await sleep(600);
      const after = await ctx.app.invoke("session_thinking_level", { agentId, sessionId: null });
      const backLabel = await thinkingLabel(ctx.page);
      const backWant = after ? names[after] ?? after : "默认";
      if (backLabel !== backWant) throw new Error(`再点新对话后显示「${backLabel}」，后端值是「${backWant}」`);
    },
  },
  {
    id: "R6-CG2",
    name: "已有会话各显示自己记录里的档位；回到新对话显示的是后端继承值",
    feature: "思考等级按会话记 + 新会话继承最近选择",
    steps: "在非 git 仓库的那个项目里依次打开前几个会话 → 每个都对比「后端读回的档位」和界面文字 → 点新对话",
    expect: "每个会话的界面文字 = 它自己的档位（有档位的显示中文档名，没有的显示「默认」）；新对话显示后端继承值（最近一次选择；从没选过才是「默认」）",
    needs: "none",
    run: async (ctx) => {
      const plain = await enterProject(ctx, { git: false });
      const titles = await ctx.app.listSessionTitles(12);
      if (!titles.length) {
        ctx.skip(`项目「${plain.path}」里没有会话`);
      }
      const names = { off: "关闭", minimal: "极简", low: "低", medium: "中", high: "高", xhigh: "超高", max: "最大" };
      let distinct = new Set();
      for (const title of titles.slice(0, 5)) {
        // 同名会话可能有好几个（测试留下的「收到」…）：点第一个以这个标题开头的行，后面按会话头核对是哪一个
        const row = ctx.app.sidebar().getByRole("button", { name: new RegExp("^" + escapeRegExp(title)) }).first();
        await row.click();
        await sleep(900);
        const header = await ctx.app.sessionHeader();
        if (!header || !header.title.startsWith(title.slice(0, 6))) throw new Error(`点了「${title}」，会话头却是「${header?.title ?? "(无)"}」`);
        const fullId = await fullIdOf(ctx, header, plain.enc);
        const level = fullId ? await readLevel(ctx, fullId) : null;
        const label = await thinkingLabel(ctx.page);
        const want = level ? names[level] ?? level : "默认";
        if (label !== want) throw new Error(`会话「${header.title.slice(0, 12)}」界面显示「${label}」，它自己的档位是「${want}」`);
        distinct.add(want);
      }
      await ctx.app.newConversation();
      await sleep(600);
      // 新对话显示的是后端继承值（一次性选择 → 最近一次选择），不是某个已打开会话的档位
      const agentId = await ctx.app.chatAgentId();
      const inherited = await ctx.app.invoke("session_thinking_level", { agentId, sessionId: null });
      const back = await thinkingLabel(ctx.page);
      const backWant = inherited ? names[inherited] ?? inherited : "默认";
      if (back !== backWant) throw new Error(`回到新对话显示「${back}」，后端继承值是「${backWant}」`);
      if (distinct.size < 2) ctx.warn?.(`这 5 个会话的档位都一样（${[...distinct].join(" / ")}）——「各是各的」没被区分开，换几个会话再跑`);
    },
  },
  {
    id: "R6-CG3",
    name: "插件中心「核心引擎」页签：随包扩展有开关、Jishu Agent 没有",
    feature: "扩展可关闭",
    steps: "进插件中心 → 核心引擎页签 → 找五张随包扩展的卡 → 找 Jishu Agent 的卡",
    expect: "工具审批 / 批量守卫 / 会话上下文 / 插件工具调用 / 主智能体交动作 各有开关；没有卸载 / 编辑入口；Jishu Agent 没有开关",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      await openManage(ctx);
      await ctx.app.navClick(page.getByRole("button", { name: "插件中心", exact: true }), { sig: "插件" });
      await sleep(900);
      // 插件中心记着上次停在哪个分类（本机存储；全量里排在前面的外观场景包会把它留在「自定义与外观」）：
      // 这五张卡都在「核心引擎」里，不先点回去页面上根本没有它们。
      await page.getByRole("button", { name: /^(核心引擎|Core engines?)/ }).first().click();
      await sleep(500);
      // 卡片 = 名字往上第一个圆角容器
      const cardOf = (name) =>
        page
          .getByText(name, { exact: true })
          .first()
          .locator("xpath=ancestor::*[contains(@class,'rounded-lg')][1]");
      // 第五张「主智能体交动作」（主智能体交动作改走工具后加的）；关了它主智能体回到在回复里写动作块。
      for (const name of ["工具审批", "批量守卫", "会话上下文", "插件工具调用", "主智能体交动作"]) {
        const card = cardOf(name);
        await expect(card, `「${name}」的卡`).toBeVisible({ timeout: 10000 });
        await expect(card.getByRole("switch"), `「${name}」的开关`).toHaveCount(1);
        expect(await card.getByRole("button", { name: /卸载|编辑|删除/ }).count()).toBe(0);
      }
      const agent = cardOf("Jishu Agent");
      await expect(agent).toBeVisible({ timeout: 10000 });
      expect(await agent.getByRole("switch").count()).toBe(0);
      await ctx.shot("R6-CG3-核心引擎页签");
    },
  },
  {
    id: "R6-CG7",
    name: "英文态走查：关闭确认弹窗全英文（只点取消，不改任何开关；结束切回中文）",
    feature: "i18n",
    steps: "切英文 → 管理 → 插件中心 → 点「工具审批」开关 → 看确认弹窗 → 点取消 → 看开关没变",
    expect: "弹窗的标题句式、说明、两个按钮全是英文（卡名来自后端清单，是中文名，引号里原样带出）；取消后开关仍是开",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      await switchToEnglish(ctx);
      await page.getByRole("button", { name: /^Plugins/ }).first().click();
      await sleep(900);
      // 同 R6-CG3：先点回「核心引擎」页签，否则「工具审批」这张卡不在页面上。
      await page.getByRole("button", { name: /^(核心引擎|Core engines?)/ }).first().click();
      await sleep(500);
      const card = page.locator('[data-plugin-card="hub-ext.tool-approval"]');
      await expect(card).toBeVisible({ timeout: 10000 });
      await expect(card.getByRole("switch")).toHaveAttribute("aria-checked", "true");
      await card.getByRole("switch").click();
      const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog")).first();
      await expect(dialog).toBeVisible({ timeout: 5000 });
      const text = (await dialog.textContent()).replace(/\s+/g, " ");
      // 引号里是后端清单给的卡名（中文），不算界面文字
      const chrome = text.replace(/“[^”]*”/g, "“”");
      for (const word of ["Turn off “”?", "Safety extension", "Turn off anyway", "Cancel"]) {
        if (!chrome.includes(word)) throw new Error(`确认弹窗里没有「${word}」：${text.slice(0, 200)}`);
      }
      if (/[\u4e00-\u9fff]/.test(chrome)) throw new Error(`确认弹窗的界面文字里有中文：${chrome.slice(0, 200)}`);
      await ctx.shot("R6-CG7-英文关闭确认");
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(dialog).toBeHidden({ timeout: 5000 });
      await expect(card.getByRole("switch")).toHaveAttribute("aria-checked", "true");
    },
    restore: async (ctx) => restoreChinese(ctx),
  },
  {
    id: "R6-CG4",
    name: "关闭安全类有提示 / 关闭后入口消失 / 再开恢复 / 重启仍关（CG-4 ~ CG-6、CP-1）",
    feature: "扩展可关闭",
    steps: "在插件中心真的关掉一个内置扩展 → 看确认弹窗 → 开新会话看「+」菜单 → 再开 → 重启",
    expect: "见 tests/06 清单",
    needs: "none",
    run: async (ctx) =>
      ctx.skip("会真的改用户环境（启停内置扩展、改 plugins.json 和智能体的 settings.json）——按 jishu-auto-test 硬规则 9，等用户当次明确裁决后再跑"),
  },
  {
    id: "R6-CM1",
    name: "A 会话选高档位跑一轮 → 新开 B 继承「高」跑一轮；B 改选「超高」后再开的 C 继承「超高」（要模型）",
    feature: "新会话继承最近选择的思考等级（v0.10.3 需求23）",
    steps: "新对话 A：档位选「高」→ 发一句短的 → 等回合结束 → 读 A 的档位 → 新对话 B：显示「高」→ 发一句短的 → 等结束 → 读 B 的档位 → B 里改选「超高」发一句 → 新对话 C：显示「超高」",
    expect: "A 的档位 = 高；B 开出来时选择器就是「高」、跑完也是 high（继承最近选择，不再落模型默认「中」）；B 改「超高」后 C 显示「超高」",
    needs: "model",
    timeoutMs: 600000,
    run: async (ctx) => {
      const { page } = ctx;
      const plain = await enterProject(ctx, { git: false });
      await ctx.app.closeGuideCards();
      const encoded = plain.enc;
      const levelOf = async () => {
        const header = await ctx.app.sessionHeader();
        const fullId = await fullIdOf(ctx, header, encoded);
        for (let i = 0; i < 20 && !(await readLevel(ctx, fullId)); i++) await sleep(500);
        return readLevel(ctx, fullId);
      };
      const pickLevel = async (name) => {
        const selector = page.locator('button[aria-label="思考深度"], button[aria-label="Thinking depth"]').first();
        await selector.click();
        await page.locator("div[class*='z-50']").getByRole("button", { name, exact: true }).first().click();
        await expect(selector).toHaveText(name, { timeout: 5000 });
      };
      // A：选「高」跑一轮
      await ctx.app.newConversation();
      await pickLevel("高");
      await ctx.app.send(`只回复两个字：收到。${Date.now().toString().slice(-6)}`);
      if (!(await ctx.app.awaitTurnStart(30000))) ctx.skip("模型不可用：30 秒内回合未启动");
      await ctx.app.waitTurn({ budgetMs: 180000 });
      const levelA = await levelOf();
      if (levelA !== "high") throw new Error(`A 跑完后的档位是「${levelA}」，应为 high`);
      // B：新开的会话继承「高」（显示 + 实际跑的都是 high）
      await ctx.app.newConversation();
      await sleep(600);
      const labelB = await thinkingLabel(page);
      if (labelB !== "高") throw new Error(`新开的 B 显示「${labelB}」，应为「高」——没继承最近选择`);
      await ctx.app.send(`只回复两个字：收到。${Date.now().toString().slice(-6)}`);
      if (!(await ctx.app.awaitTurnStart(30000))) ctx.skip("模型不可用：30 秒内回合未启动");
      await ctx.app.waitTurn({ budgetMs: 180000 });
      const levelB = await levelOf();
      if (levelB !== "high") throw new Error(`B 的档位是「${levelB}」，应为 high——继承没生效，落到了模型默认档`);
      await ctx.shot("R6-CM1-B的档位");
      // B 里改选「超高」→ 再开的 C 继承「超高」（第二档挑当前模型菜单里一定有的：
      // flash 的表把 off/minimal/low 显式剔除，medium/high 未声明默认支持，xhigh/max 显式声明）
      await pickLevel("超高");
      await ctx.app.send(`只回复两个字：收到。${Date.now().toString().slice(-6)}`);
      if (!(await ctx.app.awaitTurnStart(30000))) ctx.skip("模型不可用：30 秒内回合未启动");
      await ctx.app.waitTurn({ budgetMs: 180000 });
      await ctx.app.newConversation();
      await sleep(600);
      const labelC = await thinkingLabel(page);
      if (labelC !== "超高") throw new Error(`B 改选「超高」后，新开的 C 显示「${labelC}」，应为「超高」——最近选择没跟着更新`);
    },
  },
];

// ── 关闭到托盘与退出保护 ──

export const requirement7Cases = [
  {
    id: "R7-CG1",
    name: "首次关闭弹窗：两选项 + 「记住」默认勾上；取消后窗口留着",
    feature: "关闭到托盘",
    steps: "确认设置是「每次问我」→ 给开发实例的窗口发关闭消息 → 看弹窗 → 点取消 → 看窗口还在",
    expect: "弹窗出现、勾选默认勾上、托盘按钮可用；取消后弹窗消失、窗口可见、程序还在",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      if ((await ctx.app.invoke("window_close_behavior_get")) !== "ask") {
        await ctx.app.invoke("window_close_behavior_set", { behavior: "ask" });
      }
      const win = await buildWindow(ctx);
      if (!win || !win.visible) ctx.skip("找不到仓库构建的可见窗口（只认 target\\debug 或 target\\release 那个进程）");
      await closeBuildWindow(ctx, win.hwnd);
      await expect(page.locator("[data-close-dialog]")).toBeVisible({ timeout: 10000 });
      await expect(page.getByRole("button", { name: "最小化到托盘" })).toBeEnabled();
      await expect(page.getByRole("button", { name: "直接退出" })).toBeEnabled();
      expect(await page.locator("[data-close-remember]").isChecked()).toBe(true);
      await ctx.shot("R7-CG1-首次关闭弹窗");
      await page.getByRole("button", { name: "取消", exact: true }).first().click();
      await expect(page.locator("[data-close-dialog]")).toHaveCount(0, { timeout: 5000 });
      if (!(await buildWindowVisible(ctx, win.hwnd))) throw new Error("点取消后窗口不见了");
      if ((await ctx.app.invoke("window_close_behavior_get")) !== "ask") throw new Error("点取消不该改设置");
    },
  },
  {
    id: "R7-CG2",
    name: "设置页「关闭窗口时」三选一：点了落库，整页刷新后回显（结束调回「每次问我」）",
    feature: "关闭到托盘 / 设置",
    steps: "管理 → 外观与排版 → 窗口 → 点「最小化到托盘」→ 读后端 → 整页刷新 → 再进窗口页 → 看选中项 → 点「每次问我」",
    expect: "落库为 tray；刷新后选中的仍是托盘；调回后是 ask",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      // 「关闭窗口时」从外观页底部提了出来，成了和外观平级的「窗口」页（在「外观与排版」组里）
      const openWindowPage = async () => {
        await openManage(ctx);
        await manageMenu(page).getByRole("button", { name: /^窗口/ }).first().click();
      };
      await openWindowPage();
      const option = (name) => page.locator("[data-close-behavior-setting]").getByRole("radio", { name });
      await expect(option("每次问我")).toBeVisible({ timeout: 10000 });
      await option("最小化到托盘").check();
      await expect.poll(() => ctx.app.invoke("window_close_behavior_get"), { timeout: 8000 }).toBe("tray");
      await page.reload({ waitUntil: "domcontentloaded" });
      await openWindowPage();
      await expect(option("最小化到托盘")).toBeChecked({ timeout: 10000 });
      await ctx.shot("R7-CG2-窗口页");
      await option("每次问我").check();
      await expect.poll(() => ctx.app.invoke("window_close_behavior_get"), { timeout: 8000 }).toBe("ask");
    },
    restore: async (ctx) => {
      await ctx.app.invoke("window_close_behavior_set", { behavior: "ask" }).catch(() => {});
      return { 还原: "关闭行为已调回「每次问我」" };
    },
  },
  {
    id: "R7-CG4",
    name: "英文态走查：设置页「窗口」页与首次关闭弹窗全英文（只点取消；结束切回中文）",
    feature: "i18n",
    steps: "切英文 → 管理 → Window（「关闭窗口时」单独成页）→ 看「关闭窗口时」三个选项 → 回工作区 → 给开发实例的窗口发关闭消息 → 看弹窗 → 点取消",
    expect: "设置项与弹窗全是英文；取消后窗口还在。退出确认弹窗要回合在跑才出，英文态没单独走（文字由 i18n 守卫与单测盖住）",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      if ((await ctx.app.invoke("window_close_behavior_get")) !== "ask") {
        await ctx.app.invoke("window_close_behavior_set", { behavior: "ask" });
      }
      await switchToEnglish(ctx);
      await manageMenu(page).getByRole("button", { name: /^Window/ }).first().click();
      const group = page.locator("[data-close-behavior-setting]");
      await expect(group).toBeVisible({ timeout: 10000 });
      for (const name of ["Ask every time", "Minimize to tray", "Quit"]) {
        await expect(group.getByRole("radio", { name })).toBeVisible();
      }
      const groupText = (await group.textContent()).replace(/\s+/g, " ");
      if (/[\u4e00-\u9fff]/.test(groupText)) throw new Error(`英文态下「窗口」页里有中文：${groupText.slice(0, 160)}`);
      await group.scrollIntoViewIfNeeded();
      await ctx.shot("R7-CG4-英文设置项");
      // 回工作区，真关一次窗口看弹窗
      await page.getByRole("button", { name: /Back to workspace/ }).first().click();
      await expect(ctx.app.composer()).toBeVisible({ timeout: 20000 });
      const win = await buildWindow(ctx);
      if (!win || !win.visible) ctx.skip("找不到仓库构建的可见窗口（只认 target\\debug 或 target\\release 那个进程）");
      await closeBuildWindow(ctx, win.hwnd);
      const dialog = page.locator("[data-close-dialog]");
      await expect(dialog).toBeVisible({ timeout: 10000 });
      const text = (await dialog.textContent()).replace(/\s+/g, " ");
      for (const word of ["Close Jishu Hub?", "Remember my choice", "Minimize to tray", "Quit", "Cancel"]) {
        if (!text.includes(word)) throw new Error(`英文关闭弹窗里没有「${word}」：${text.slice(0, 200)}`);
      }
      if (/[\u4e00-\u9fff]/.test(text)) throw new Error(`英文关闭弹窗里有中文：${text.slice(0, 200)}`);
      await ctx.shot("R7-CG4-英文关闭弹窗");
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(dialog).toHaveCount(0, { timeout: 5000 });
      if (!(await buildWindowVisible(ctx, win.hwnd))) throw new Error("点取消后窗口不见了");
    },
    restore: async (ctx) => restoreChinese(ctx),
  },
  {
    id: "R7-CP",
    name: "托盘常驻 / 再次启动唤起 / 有任务退出（CP-1 ~ CP-6，真实构建）",
    feature: "关闭到托盘 / 退出保护",
    steps: "装包后在真实构建上做",
    expect: "见 tests/06 清单",
    needs: "none",
    run: async (ctx) => ctx.skip("这几条要在真实构建上跑：装包后直启正式构建，跑场景包 v0100-pack（R7-CP1 ~ CP4、CP6）；托盘图标上的单击与托盘菜单留给人手点"),
  },
  {
    id: "R7-CG3",
    name: "回合在跑时请求退出 → 弹窗列出这个会话 → 「继续等待」留在程序里（要模型）",
    feature: "退出保护",
    steps: "新对话发一条慢消息 → 回合进行中请求退出 → 看弹窗和清单 → 点「继续等待」→ 弹窗消失、程序还在 → 等回合结束",
    expect: "弹窗出现；清单 ≥ 1 条、这个会话恰好列一条；继续等待后弹窗消失、后端的待确认令牌作废、回合没被打断",
    needs: "model",
    timeoutMs: 600000,
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      await ctx.app.closeGuideCards();
      await ctx.app.newConversation();
      const mark = Date.now().toString().slice(-6);
      await ctx.app.send(`不要调用任何工具。从 1 数到 120，每行一个数字，只输出数字。${mark}`);
      if (!(await ctx.app.awaitTurnStart(30000))) ctx.skip("模型不可用：30 秒内回合未启动");
      await ctx.app.invoke("request_quit");
      await expect(page.locator("[data-quit-dialog]")).toBeVisible({ timeout: 10000 });
      const items = await page.locator("[data-quit-dialog] [data-quit-items] li").allTextContents();
      if (!items.length) throw new Error("退出确认弹窗里没列出任何在跑的东西");
      // 新会话的第一回合里后端有临时号和真实号两条——清单里这个会话只能出现一次（曾经列了两遍）
      const hits = items.filter((text) => text.includes(mark));
      if (hits.length !== 1) throw new Error(`清单里这个会话出现了 ${hits.length} 次（应为 1 次）：${items.join(" / ")}`);
      await ctx.shot("R7-CG3-退出确认弹窗");
      await page.getByRole("button", { name: "继续等待", exact: true }).click();
      await expect(page.locator("[data-quit-dialog]")).toHaveCount(0, { timeout: 5000 });
      // 令牌作废：拿旧令牌去确认不该退（用读命令探一下程序还活着）
      if (!(await ctx.app.turnActive())) ctx.warn?.("点「继续等待」后回合已经不在了（可能是模型数得快）——这条没验到「不打断」");
      await ctx.app.waitTurn({ budgetMs: 240000 });
      if (!(await ctx.app.composer().isVisible())) throw new Error("回合结束后页面不在了");
    },
  },
  {
    id: "R7-CG5",
    name: "外观页的版式：组名是二级标题（比正文大、加粗）、组与组之间留 40 像素",
    feature: "外观页（组名的层级和间距要看得出来）",
    steps: "管理 → 外观 → 量页面上各组（系统配色 / 我的配色 …）组名的字号与正文比、量组与组之间的间距",
    expect: "「系统配色」「我的配色」的组名都是标题（h3）、加粗、字号 > 正文；页面标题比组名再大；相邻两组之间的间距 ≥ 40 像素（2.5rem）。「窗口」那一组不在这页了（提成了单独的「窗口」页），这里只量还留在外观页上的组",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      await openManage(ctx);
      await manageMenu(page).getByRole("button", { name: /^外观/ }).first().click();
      await expect(page.locator('[data-main-region] h2:text-is("外观")')).toBeVisible({ timeout: 15000 });
      const geo = await page.evaluate(() => {
        // 只看内容区：左侧菜单里也有「外观」两个字
        const title = [...document.querySelectorAll("[data-main-region] h2")].find((el) => el.textContent.trim() === "外观");
        const content = title?.closest(".space-y-10, .space-y-6");
        if (!content) return null;
        const leaf = (text) => [...content.querySelectorAll("*")].find((el) => el.children.length === 0 && el.textContent.trim() === text);
        const font = (el) => parseFloat(getComputedStyle(el).fontSize);
        // 页面上带二级标题的每一块，从上到下
        const blocks = [...content.children].filter((child) => child.querySelector("h3"));
        const headings = blocks.map((block) => {
          const el = block.querySelector("h3");
          return { text: el.textContent.trim(), tag: el.tagName, size: font(el), weight: getComputedStyle(el).fontWeight };
        });
        const gaps = [];
        for (let i = 1; i < blocks.length; i++) gaps.push(blocks[i].getBoundingClientRect().top - blocks[i - 1].getBoundingClientRect().bottom);
        return { headings, bodySize: font(leaf("暗色")), titleSize: font(title), rem: parseFloat(getComputedStyle(document.documentElement).fontSize), gaps };
      });
      if (!geo) throw new Error("外观页上没找到页面标题和它的容器");
      for (const wanted of ["系统配色", "我的配色"]) {
        if (!geo.headings.some((h) => h.text === wanted)) throw new Error(`外观页上没有「${wanted}」这一组的二级标题：${JSON.stringify(geo.headings.map((h) => h.text))}`);
      }
      const bad = [];
      for (const h of geo.headings) {
        if (h.tag !== "H3") bad.push(`「${h.text}」不是标题（是 <${h.tag}>）`);
        if (!(h.size > geo.bodySize)) bad.push(`「${h.text}」字号 ${h.size}，正文 ${geo.bodySize}（没有比正文大）`);
        if (Number(h.weight) < 600) bad.push(`「${h.text}」字重 ${h.weight}（没有加粗）`);
        if (!(geo.titleSize > h.size)) bad.push(`页面标题 ${geo.titleSize} 没有比「${h.text}」${h.size} 大`);
      }
      for (const gap of geo.gaps) if (gap < 2.4 * geo.rem) bad.push(`组间距 ${Math.round(gap)}，不足 40 像素（${Math.round(2.4 * geo.rem)}）`);
      await ctx.shot("R7-CG5-外观页版式");
      if (bad.length) throw new Error(bad.join("；"));
      return { 组名字号: geo.headings.map((h) => h.size), 正文字号: geo.bodySize, 页面标题字号: geo.titleSize, 组间距: geo.gaps.map((g) => Math.round(g)) };
    },
  },
];

// ── 直启冒烟（真实构建）──
//
// 场景包 v0100-pack：装包后用 `WEBVIEW2_USER_DATA_FOLDER=<临时目录> node scripts/e2e/start.mjs --exe <target/release/jishu-hub.exe>`
// 直启正式构建再跑。五条按顺序跑、后一条接着前一条的状态；最后一条跑完应用就退出了。
// 托盘图标上的单击、托盘菜单里的「显示主窗口 / 退出」自动化点不到（系统托盘不在页面里），留给人手点。

/** 关闭行为设置的落盘值（只读 state.json）：应用退出以后读不回命令，只能看文件。 */
function storedCloseBehavior() {
  try {
    const raw = fs.readFileSync(path.join(os.homedir(), ".jishu-hub", "state.json"), "utf8");
    return JSON.parse(raw).close_behavior ?? null;
  } catch {
    return undefined;
  }
}

export const requirement7PackCases = [
  {
    id: "R7-CP1",
    name: "首次关闭选「最小化到托盘」+「记住」→ 窗口隐藏、托盘图标建出来、设置变成托盘",
    feature: "关闭到托盘",
    steps: "确认设置是「每次问我」→ 给窗口发关闭消息 → 弹窗里（「记住」勾着）点「最小化到托盘」→ 看窗口 / 进程 / 托盘 / 设置",
    expect: "窗口不可见、进程还是原来那一个；进程里多出托盘图标对象（窗口类 tray_icon_app）；设置是 tray",
    needs: "build",
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const get = () => ctx.app.invoke("window_close_behavior_get");
      if ((await get()) !== "ask") await ctx.app.invoke("window_close_behavior_set", { behavior: "ask" });
      const win = await buildWindow(ctx);
      if (!win || !win.visible) ctx.skip("找不到仓库构建的可见窗口");
      if (win.classes.includes("tray_icon_app")) ctx.warn?.("还没隐藏就已经有托盘图标对象了——预期是首次隐藏时才建");
      await closeBuildWindow(ctx, win.hwnd);
      const dialog = page.locator("[data-close-dialog]");
      await expect(dialog).toBeVisible({ timeout: 10000 });
      expect(await page.locator("[data-close-remember]").isChecked()).toBe(true);
      await ctx.shot("R7-CP1-首次关闭弹窗");
      await dialog.getByRole("button", { name: "最小化到托盘", exact: true }).click();
      await expect(dialog).toHaveCount(0, { timeout: 8000 });
      await expect.poll(async () => (await buildWindow(ctx))?.visible, { timeout: 10000 }).toBe(false);
      const after = await buildWindow(ctx);
      if (after.count !== 1 || after.pid !== win.pid) {
        throw new Error(`窗口隐藏后进程变了：之前 ${win.pid}，现在 ${after.pid}（共 ${after.count} 个）`);
      }
      if (!after.classes.includes("tray_icon_app")) throw new Error(`窗口藏了，但进程里没有托盘图标对象（窗口类名：${after.classes.slice(0, 200)}）`);
      if ((await get()) !== "tray") throw new Error("勾着「记住」选了托盘，设置却不是 tray");
    },
  },
  {
    id: "R7-CP2",
    name: "窗口缩在托盘里时再点一次程序图标 → 窗口回来，没有第二个实例",
    feature: "关闭到托盘",
    steps: "（接着上一条，窗口藏着）→ 像用户那样再启动一次程序 → 等窗口可见 → 数仓库构建的进程",
    expect: "窗口可见、页面还能操作；仓库构建的进程只有一个，还是原来那个",
    needs: "build",
    run: async (ctx) => {
      const before = await buildWindow(ctx);
      if (!before) ctx.skip("找不到仓库构建的实例");
      if (before.visible) ctx.skip("窗口现在是可见的——这条要接着 R7-CP1（窗口已缩进托盘）跑");
      if (!before.release) ctx.skip("单实例插件只在正式构建里注册——开发实例上再启动会开出第二个实例，不跑");
      await relaunchToShow(ctx, before.exe);
      await expect.poll(async () => (await buildWindow(ctx))?.visible, { timeout: 30000 }).toBe(true);
      // 第二份把自己交出去之后要过一会儿才退：等它退干净再数
      await expect.poll(async () => (await buildWindow(ctx))?.count, { timeout: 15000 }).toBe(1);
      const after = await buildWindow(ctx);
      if (after.pid !== before.pid) throw new Error(`再启动后换了一个进程：之前 ${before.pid}，现在 ${after.pid}`);
      await expect(ctx.app.composer()).toBeVisible({ timeout: 15000 });
    },
  },
  {
    id: "R7-CP3",
    name: "记住生效：再点关闭不弹窗、直接藏进托盘",
    feature: "关闭到托盘",
    steps: "（设置是托盘、窗口可见）→ 给窗口发关闭消息 → 看有没有弹窗、窗口可不可见",
    expect: "没有弹窗；窗口隐藏；进程还是那一个",
    needs: "build",
    run: async (ctx) => {
      const { page } = ctx;
      if ((await ctx.app.invoke("window_close_behavior_get")) !== "tray") ctx.skip("设置不是「最小化到托盘」——要接着 R7-CP1 / R7-CP2 跑");
      const win = await buildWindow(ctx);
      if (!win || !win.visible) ctx.skip("窗口不可见——要接着 R7-CP2 跑");
      await closeBuildWindow(ctx, win.hwnd);
      await sleep(1500);
      if ((await page.locator("[data-close-dialog]").count()) !== 0) throw new Error("设置已经是托盘，点关闭还弹窗");
      await expect.poll(async () => (await buildWindow(ctx))?.visible, { timeout: 10000 }).toBe(false);
      const after = await buildWindow(ctx);
      if (after.count !== 1 || after.pid !== win.pid) throw new Error(`再关一次后进程变了：之前 ${win.pid}，现在 ${after.pid}`);
    },
  },
  {
    id: "R7-CP4",
    name: "设置改「直接退出」→ 回合在跑时点关闭走退出确认 → 继续等待 → 设置调回（要模型）",
    feature: "退出保护",
    steps: "窗口藏着就再启动一次叫回来 → 管理 → 外观与排版 → 窗口 → 选「直接退出」→ 回工作区新对话发一条慢消息 → 回合进行中点关闭 → 看退出确认弹窗 → 点「继续等待」→ 等回合结束 → 把设置调回「每次问我」",
    expect: "设置 quit 时点关闭不弹首次关闭弹窗、直接走退出确认；清单里有在跑的且这个会话只列一条；继续等待后窗口在、回合没断；结束时设置是 ask",
    needs: "model",
    timeoutMs: 600000,
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const get = () => ctx.app.invoke("window_close_behavior_get");
      let win = await buildWindow(ctx);
      if (!win) ctx.skip("找不到仓库构建的实例");
      if (!win.visible) {
        if (!win.release) ctx.skip("窗口藏着、又是开发实例（没有单实例）——叫不回来");
        await relaunchToShow(ctx, win.exe);
        await expect.poll(async () => (await buildWindow(ctx))?.visible, { timeout: 30000 }).toBe(true);
      }
      await openManage(ctx);
      // 「关闭窗口时」在单独的「窗口」页上
      await manageMenu(page).getByRole("button", { name: /^窗口/ }).first().click();
      await page.locator("[data-close-behavior-setting]").getByRole("radio", { name: "直接退出" }).check();
      await expect.poll(get, { timeout: 8000 }).toBe("quit");
      await page.locator("[data-manage-back]").first().click();
      await expect(ctx.app.composer()).toBeVisible({ timeout: 20000 });
      await ctx.app.closeGuideCards();
      await ctx.app.newConversation();
      const mark = Date.now().toString().slice(-6);
      await ctx.app.send(`不要调用任何工具。从 1 数到 600，每行一个数字，只输出数字。${mark}`);
      if (!(await ctx.app.awaitTurnStart(30000))) ctx.skip("模型不可用：30 秒内回合未启动");
      win = await buildWindow(ctx);
      await closeBuildWindow(ctx, win.hwnd);
      await expect(page.locator("[data-quit-dialog]")).toBeVisible({ timeout: 10000 });
      if ((await page.locator("[data-close-dialog]").count()) !== 0) throw new Error("设置是「直接退出」，点关闭还弹了首次关闭弹窗");
      const items = await page.locator("[data-quit-dialog] [data-quit-items] li").allTextContents();
      if (!items.length) throw new Error("退出确认弹窗里没列出任何在跑的东西");
      // 新会话的第一回合里后端有临时号和真实号两条——清单里这个会话只能出现一次（首跑时列了两遍的回归）
      const hits = items.filter((text) => text.includes(mark));
      if (hits.length !== 1) throw new Error(`清单里这个会话出现了 ${hits.length} 次（应为 1 次）：${items.join(" / ")}`);
      await ctx.shot("R7-CP4-设置退出时的确认弹窗");
      await page.getByRole("button", { name: "继续等待", exact: true }).click();
      await expect(page.locator("[data-quit-dialog]")).toHaveCount(0, { timeout: 5000 });
      if (!(await buildWindowVisible(ctx, win.hwnd))) throw new Error("点「继续等待」后窗口不见了");
      if (!(await ctx.app.turnActive())) ctx.warn?.("点「继续等待」后回合已经不在了（可能是模型数得快）——这条没验到「不打断」");
      await ctx.app.waitTurn({ budgetMs: 240000 });
      // 调回「每次问我」——经界面，和用户改设置是同一条路
      await openManage(ctx);
      await manageMenu(page).getByRole("button", { name: /^窗口/ }).first().click();
      await page.locator("[data-close-behavior-setting]").getByRole("radio", { name: "每次问我" }).check();
      await expect.poll(get, { timeout: 8000 }).toBe("ask");
    },
    restore: async (ctx) => {
      // 中途失败时也要调回：「直接退出」留在用户的状态里，下次点关闭就不问他了
      await ctx.app.invoke("window_close_behavior_set", { behavior: "ask" }).catch(() => {});
      return { 还原: "关闭行为已调回「每次问我」" };
    },
  },
  {
    id: "R7-CP6",
    name: "没有在跑的：弹窗里不勾「记住」点「直接退出」→ 不弹退出确认，程序退出",
    feature: "退出保护",
    steps: "确认设置是「每次问我」、没有回合在跑 → 给窗口发关闭消息 → 弹窗里取消勾选「记住」→ 点「直接退出」→ 看有没有退出确认弹窗、进程在不在",
    expect: "没有退出确认弹窗；进程在 20 秒内退出；设置没被改（落盘值与退出前相同）",
    needs: "build",
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      if ((await ctx.app.invoke("window_close_behavior_get")) !== "ask") await ctx.app.invoke("window_close_behavior_set", { behavior: "ask" });
      if (await ctx.app.turnActive()) ctx.skip("有回合在跑——这条验的是「没有在跑的直接退」");
      const win = await buildWindow(ctx);
      if (!win || !win.visible) ctx.skip("找不到仓库构建的可见窗口");
      const storedBefore = storedCloseBehavior();
      await closeBuildWindow(ctx, win.hwnd);
      const dialog = page.locator("[data-close-dialog]");
      await expect(dialog).toBeVisible({ timeout: 10000 });
      await ctx.shot("R7-CP6-直接退出前");
      await page.locator("[data-close-remember]").uncheck();
      await dialog.getByRole("button", { name: "直接退出", exact: true }).click();
      // 程序退出后页面就没了：数进程只走 PowerShell（不经过应用），弹窗在页面还在的每一刻看一眼
      let sawQuitDialog = false;
      const deadline = Date.now() + 20000;
      let left = await buildWindow(ctx);
      while (left && left.pid === win.pid && Date.now() < deadline) {
        sawQuitDialog ||= (await page.locator("[data-quit-dialog]").count().catch(() => 0)) > 0;
        await sleep(300);
        left = await buildWindow(ctx);
      }
      if (left && left.pid === win.pid) throw new Error(`点了「直接退出」20 秒后进程 ${win.pid} 还在`);
      if (sawQuitDialog) throw new Error("没有在跑的，点「直接退出」还弹了退出确认");
      const storedAfter = storedCloseBehavior();
      if (storedBefore !== undefined && storedAfter !== storedBefore) {
        throw new Error(`没勾「记住」，落盘的关闭行为却从 ${storedBefore} 变成了 ${storedAfter}`);
      }
    },
  },
];
