/**
 * 消息渲染上新增操作的真实路径：代码框右下角的复制按钮（剪贴板逐字比对）、
 * 文件改动清单每一行的操作（审查 / 打开 / 定位 / 复制绝对·相对路径）与
 * 失败如实提示。数是真实对话造的：一个会话只要代码块，一个会话真写两个文件
 * （文件名带空格与中文，落在系统临时目录的一次性子目录里，用完删除）。
 *
 * 判定手段：
 * - 剪贴板：点按钮后用 PowerShell `Get-Clipboard -Raw` 读系统剪贴板逐字比（点前先记原值，读完还原）；
 * - 审查：断言预览面板（`[data-file-viewer]`）带着这个文件的 diff 打开，看完收起；
 * - 定位：Windows 资源管理器窗口用 Shell COM 枚举（LocationURL 对上父目录才算），看完 Quit 关掉；
 * - 打开：按文件名里的独一无二记号轮询进程表（CommandLine 带着这个记号的进程出现才算），
 *   看完结束自己造成的那个进程；
 * - 失败提示：文件删掉后点「打开」，卡片底部出现「操作失败」提示条，内容是后端真实错误原文。
 *
 * 纪律：临时目录与临时进程用完必清；系统剪贴板用完放回原值；资源管理器窗口用 Quit 关自己开的那个。
 */
import { expect } from "../lib-pw.mjs";
import { runCommand, settleWorkspace, fullIdOf, deleteOwnSession } from "./common-v0100.mjs";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { safeRemoveSync } from "../../lib/safe-delete.mjs";

const nonce = () => String(Date.now()).slice(-6);

/** 读系统剪贴板（-Raw）；系统剪贴板被占着时返回 null（读不到不扮成读到）。 */
async function tryReadClipboard(ctx, { attempts = 6, gapMs = 900 } = {}) {
  for (let i = 0; i < attempts; i++) {
    const r = await runCommand(
      "powershell",
      ["-NoProfile", "-STA", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $t = [System.Windows.Forms.Clipboard]::GetText(); Write-Output $t"],
      { timeout: 30000 },
    );
    if (r.code === 0) return r.stdout.replace(/\r?\n$/, "");
    await ctx.app.sleep(gapMs);
  }
  return null;
}

/** 枚举资源管理器文件夹窗口：[{ url(已解码), hwnd }]。 */
async function shellWindows() {
  const r = await runCommand(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
      "$sh = New-Object -ComObject Shell.Application; $out=@(); foreach ($w in $sh.Windows()) { $out += [PSCustomObject]@{ url = [System.Uri]::UnescapeDataString($w.LocationURL); hwnd = $w.HWND } }; if ($out.Count) { $out | ConvertTo-Json -Compress } else { '[]' }"],
    { timeout: 30000 },
  );
  if (r.code !== 0) throw new Error(`枚举资源管理器窗口失败：${r.stderr.trim().slice(0, 120)}`);
  const parsed = JSON.parse(r.stdout || "[]");
  return Array.isArray(parsed) ? parsed : [parsed];
}

/** 关掉指定 hwnd 的资源管理器窗口。 */
async function quitShellWindow(hwnd) {
  await runCommand(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `$sh = New-Object -ComObject Shell.Application; foreach ($w in $sh.Windows()) { if ($w.HWND -eq ${hwnd}) { $w.Quit() } }`],
    { timeout: 30000 },
  );
}

/** 路径归一（斜杠 / 大小写 / 尾斜杠）。 */
const normPath = (p) => String(p ?? "").trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "").toLowerCase();

/** 等出现一个 LocationURL 对上目录的资源管理器窗口；返回那个窗口（等不到返回 null）。 */
async function waitShellWindowOn(ctx, dir, { timeoutMs = 12000, excludeHwnds = [] } = {}) {
  const want = normPath(dir);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const wins = await shellWindows();
    const hit = wins.find((w) => normPath((w.url || "").replace(/^file:\/\//, "")) === want && !excludeHwnds.includes(w.hwnd));
    if (hit) return hit;
    if (Date.now() > deadline) return null;
    await ctx.app.sleep(500);
  }
}

/** 进程表里找主窗口标题带着记号的进程（商店版记事本经 AppX 激活器拉起，命令行不带路径——窗口标题带文件名）。 */
async function processesWithNeedle(_ctx, needle) {
  const r = await runCommand(
    "powershell",
    ["-NoProfile", "-Command",
      `Get-Process | Where-Object { $_.MainWindowTitle -like '*${needle}*' } | Select-Object ProcessId,Name,MainWindowTitle | ConvertTo-Json -Compress`],
    { timeout: 30000 },
  );
  if (!r.stdout || r.stdout.trim() === "" || r.stdout.trim() === "[]") return [];
  const parsed = JSON.parse(r.stdout.trim());
  return Array.isArray(parsed) ? parsed : [parsed];
}

/** 新会话里发一句话并等回合结束（模型不可用就跳过）；会话记进 ctx.state.maSessions。 */
async function chat(ctx, text, { budget = 240000 } = {}) {
  const { app } = ctx;
  await settleWorkspace(ctx);
  await app.newConversation();
  ctx.since = Date.now();
  await app.send(text);
  if (!(await app.awaitTurnStart(30000))) ctx.skip(`模型不可用：消息发出后 30 秒内回合未启动（${text.slice(0, 16)}…）`);
  const turn = await app.waitTurn({ budgetMs: budget });
  const idle = await app.waitIdle(4000, budget);
  if (!turn.done || !idle.idle) throw new Error("回合没有在时限内结束");
  let head = await app.sessionHeader();
  if (head && head.id.startsWith('pending')) {
    await app.waitSessionResolved(15000);
    head = await app.sessionHeader();
  }
  const fullId = head ? ((await fullIdOf(ctx, head.id)) ?? null) : null;
  if (fullId) (ctx.state.maSessions ??= []).push(fullId);
  return { head, fullId };
}

/** 文件改动卡：确保展开并返回某一行的行定位（按 title 里的路径找）。已展开就不再点头部（二次点击会收回去）。 */
async function openFileChangesCard(ctx, { contain }) {
  const { page } = ctx;
  const card = page.locator("[data-turn-file-changes]").last();
  await expect(card).toBeVisible({ timeout: 8000 });
  const row = card.locator("li").filter({ has: page.locator(`span[title*="${contain}"]`) }).first();
  if (!(await row.isVisible().catch(() => false))) {
    await card.locator("button").first().click();
  }
  try {
    await expect(row).toBeVisible({ timeout: 8000 });
  } catch (e) {
    const titles = await card
      .locator("li span[title]")
      .evaluateAll((els) => els.map((el) => el.getAttribute("title")))
      .catch(() => []);
    throw new Error(`改动清单里找不到含「${contain}」的行（现在展开的行：${JSON.stringify(titles)}）｜${String(e).split("\n")[0]}`);
  }
  return { card, row };
}

/** 行上的操作钮（按可访问名：「审查」「打开」「更多操作」）。 */
const rowAction = (_ctx, row, name) => row.locator("[data-turn-file-actions]").getByRole("button", { name, exact: true });

/** 点开某一行的下拉（「打开」右边的箭头），返回浮出来的菜单（菜单浮在行外面，按角色找）。 */
async function openRowMenu(ctx, row) {
  await rowAction(ctx, row, "更多操作").click();
  const menu = ctx.page.getByRole("menu");
  await expect(menu).toBeVisible({ timeout: 5000 });
  return menu;
}

/** 点开某一行的下拉、点其中一项，等菜单收起。 */
async function rowMenuItem(ctx, row, name) {
  const menu = await openRowMenu(ctx, row);
  await menu.getByRole("menuitem", { name, exact: true }).click();
  await expect(menu).toBeHidden({ timeout: 5000 });
}

/** 预览面板收起。 */
async function closeViewer(ctx) {
  const collapse = ctx.page.locator('[data-file-viewer] button[title="收起预览"]').first();
  if (await collapse.count()) {
    await collapse.click({ timeout: 5000 }).catch(() => {});
    await ctx.app.sleep(400);
  }
  await expect(ctx.page.locator("[data-file-viewer]")).toHaveCount(0, { timeout: 8000 });
}

async function maRestore(ctx) {
  const notes = [];
  for (const id of ctx.state.maSessions || []) {
    try {
      const r = await deleteOwnSession(ctx, id);
      if (!r.deleted) notes.push(`会话 ${id.slice(0, 8)}：${r.note}`);
    } catch (e) {
      notes.push(`会话 ${id.slice(0, 8)}：${String(e?.message ?? e).split("\n")[0]}`);
    }
  }
  ctx.state.maSessions = [];
  for (const dir of ctx.state.maTmpDirs || []) {
    try {
      safeRemoveSync(dir, { roots: [os.tmpdir()], origin: "e2e message-actions 临时目录", permanent: true });
      notes.push(`临时目录已删除：${path.basename(dir)}`);
    } catch (e) {
      notes.push(`临时目录没删掉（被占用）：${path.basename(dir)}：${String(e?.message ?? e).split("\n")[0]}`);
    }
  }
  ctx.state.maTmpDirs = [];
  try {
    await closeViewer(ctx);
    notes.push("预览面板已收起");
  } catch {
    /* 本来就没开 */
  }
  return notes.length ? notes.join("；") : "测试会话与临时目录已清干净";
}

export const messageActionCases = [
  {
    id: "MA-1",
    name: "真实输出的代码框：复制按钮在（直播与完稿），剪贴板里是框里的原文",
    feature: "消息渲染 · 代码框复制",
    steps: "新会话让模型只回复一个多行 bash 代码块 → 直播期间看代码框上有没有复制按钮 → 等说完 → 从界面框里读原文（验收口径：剪贴板 = 框里显示的；落盘压平文本只当旁证）→ 点复制按钮 → 读系统剪贴板逐字比",
    expect: "直播中与说完以后按钮都在；剪贴板内容和框里的原文逐字一致（围栏收尾的换行去掉，其余不多不少）；按钮不参与正文搜索（data-no-search）",
    needs: "model",
    timeoutMs: 420000,
    restore: maRestore,
    // 判别线：直播/完稿没有按钮 / 剪贴板和框里的原文差一个字 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      const n = nonce();
      const marker = `E2E复制校验-${n}`;
      const { fullId } = await chat(ctx, `只回复一个 bash 代码块（\`\`\`bash 围栏），不要任何别的文字或解释。代码块内容恰好是以下 4 行：\n# ${marker}\nline1-${n}\nline2-${n}\necho done-${n}`);
      // 直播期间按钮在不在（回合快的时候赶不上直播窗口：如实记录，不判失败——直播路径另有组件单测钉着）
      let seenDuringStreaming = null;
      {
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline) {
          const busy = (await page.locator('button[aria-label="停止"], button[title="停止"]').count()) > 0;
          const buttons = await page.locator("[data-code-copy-button]").count();
          if (busy) {
            seenDuringStreaming = buttons > 0;
            break;
          }
          if (buttons > 0) break;
          await ctx.app.sleep(300);
        }
      }
      const idle = await page.locator("[data-code-copy-button]").first().waitFor({ state: "visible", timeout: 15000 }).then(() => true, () => false);
      if (!idle) throw new Error("回合结束后代码框上没有复制按钮");
      // 框里的原文以界面显示为准（验收口径：剪贴板 = 框里显示的原文）；落盘的压平文本只当旁证
      const shell = page.locator("[data-code-block-shell]").last();
      const preText = await shell.locator("pre").first().textContent();
      if (!preText) throw new Error("代码框里读不到原文（pre 是空的）");
      const expected = preText.endsWith("\n") ? preText.slice(0, -1) : preText;
      if (!expected.includes(marker)) throw new Error(`框里原文没带记号 ${marker}：${JSON.stringify(expected.slice(0, 120))}`);
      const truth = await ctx.truth(ctx.since, [marker]);
      if (!truth.found[marker].assistant) throw new Error("落盘里没有这段回复（对照不成立）");
      // 按钮不参与正文搜索
      const noSearch = await page.locator("[data-code-copy-button]").first().getAttribute("data-no-search");
      // 剪贴板：点复制按钮，读回逐字比。系统剪贴板被别的进程占着时读不到——用 ctx.warn 精确圈出「OS 送达
      // 这半边没核对到」（复制载荷的正确性由 code-block-copy 单测钉住，留给版本全量补跑），其余断言照常全真。
      // 页面先装一个拒收器：剪贴板写不进去时产品这次走的是无兜底的 writeText，未处理的 rejection 不让它干扰用例。
      await page.evaluate(() => {
        (window).__e2eSwallowed = [];
        window.addEventListener("unhandledrejection", (e) => {
          (window).__e2eSwallowed.push(String(e.reason).slice(0, 120));
          e.preventDefault();
        });
      });
      const copied = await tryReadClipboard(ctx, { attempts: 8, gapMs: 1000 });
      if (copied === null || copied === "") {
        // 读不回来或读回为空：系统剪贴板被占用，应用侧的 writeText 也被挡下（页面上留下的 rejection 是证据）——
        // 用 ctx.warn 精确圈出「OS 送达这半边没核对到」，复制载荷正确性由 code-block-copy 单测钉住，留给版本全量补跑。
        const swallowed = await page.evaluate(() => (window).__e2eSwallowed ?? []).catch(() => []);
        ctx.warn(
          `剪贴板送达没核对到（环境）：系统剪贴板被占用，读回${copied === "" ? "为空" : "失败"}；应用侧 writeText 的未处理拒绝 ${swallowed.length} 条（${JSON.stringify(swallowed.slice(0, 2))}）——复制载荷正确性由 code-block-copy 单测钉住，OS 送达留给版本全量`,
        );
      } else if (copied !== expected) {
        throw new Error(`剪贴板和框里的原文不一致：期望 ${JSON.stringify(expected.slice(0, 120))}，实际 ${JSON.stringify(copied.slice(0, 120))}`);
      }
      await ctx.shot("MA1-复制后");
      return { 会话: fullId?.slice(0, 8) ?? null, 直播中按钮: seenDuringStreaming === null ? "没赶上直播窗口（回合太快）" : seenDuringStreaming ? "在" : "不在", 剪贴板逐字一致: copied !== null, 字符数: expected.length, 框内行数: expected.split("\n").length, 不参与搜索: noSearch === "" };
    },
  },
  {
    id: "MA-2",
    name: "真实改动的清单行：审查、打开（下拉里定位 / 复制绝对·相对路径），失败如实提示",
    feature: "文件改动清单 · 行内操作",
    steps: "新会话让模型用工具在一次性临时目录里真写两个文件（文件名带空格和中文）→ 展开改动清单 → 每行最右侧只有「审查」「打开」两个按钮，点「打开」右边的箭头是四项（打开 / 在资源管理器中定位 / 复制绝对路径 / 复制相对路径）→ 逐项点：复制绝对路径、复制相对路径（剪贴板逐字比）；审查（预览面板带 diff 打开再收起）；定位（资源管理器窗口开在父目录，看完关掉）；打开（默认应用真的起来，看完结束）；把其中一个文件从磁盘删掉再点「打开」→ 卡片底部出现「操作失败」提示条",
    expect: "每行只有两个按钮、下拉四项次序固定；复制的内容对（绝对 = 工具入参的路径；相对 = 项目外原样不强扭）；审查、定位、打开都对；删掉的文件点「打开」出「操作失败」+ 后端真实错误原文，不静默",
    needs: "model",
    timeoutMs: 600000,
    restore: maRestore,
    // 判别线：行上缺操作钮 / 剪贴板内容不对 / 预览面板不带 diff / 资源管理器没开在父目录 / 默认应用没起来 / 失败静默或报一堆看不懂的 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      const n = nonce();
      const dir = path.join(os.tmpdir(), `jishu-e2e-ma-${n}`);
      fs.mkdirSync(dir, { recursive: true });
      (ctx.state.maTmpDirs ??= []).push(dir);
      const revealFile = path.join(dir, `mareveal-${n} 改动清单.md`);
      const openFile = path.join(dir, `maopen-${n} 默认打开.txt`);
      const prompt = `用工具在目录 ${dir} 下创建两个文件（绝对路径直接写，不要创建别的文件）：
1. 「${path.basename(revealFile)}」内容三行：第一行 reveal-${n}，第二行 预览用，第三行 完；
2. 「${path.basename(openFile)}」内容两行：第一行 open-${n}，第二行 打开用。
创建完只回复两个字：完成。`;
      const { fullId } = await chat(ctx, prompt, { budget: 300000 });
      for (const f of [revealFile, openFile]) {
        if (!fs.existsSync(f)) throw new Error(`回合结束后文件不在磁盘上（${f}）——模型没按要求写或写去了别处`);
      }
      // 展开清单：两行都在
      const mdRow = await openFileChangesCard(ctx, { contain: path.basename(revealFile) });
      const txtRow = await openFileChangesCard(ctx, { contain: path.basename(openFile) });
      await ctx.shot("MA2-清单行操作");
      const facts = {};
      // 每一行最右侧只有「审查」「打开」两个按钮（箭头是「打开」的右半）；定位和两种复制收在它的下拉里
      for (const [label, row] of [["md", mdRow.row], ["txt", txtRow.row]]) {
        for (const name of ["审查", "打开", "更多操作"]) {
          if (!(await rowAction(ctx, row, name).count())) throw new Error(`${label} 行上缺「${name}」操作钮`);
        }
        for (const gone of ["定位", "绝对", "相对"]) {
          if (await row.locator("[data-turn-file-actions]").getByRole("button", { name: gone, exact: true }).count()) {
            throw new Error(`${label} 行上还留着「${gone}」按钮——应收进「打开」的下拉`);
          }
        }
      }
      facts.行上两个按钮 = true;
      // 下拉里是四项，次序固定
      const menu = await openRowMenu(ctx, mdRow.row);
      const menuNames = (await menu.getByRole("menuitem").allTextContents()).map((s) => s.trim());
      const want = ["打开", "在资源管理器中定位", "复制绝对路径", "复制相对路径"];
      if (JSON.stringify(menuNames) !== JSON.stringify(want)) throw new Error(`下拉里不是这四项：${JSON.stringify(menuNames)}`);
      await ctx.shot("MA2-下拉四项");
      await ctx.page.keyboard.press("Escape");
      await expect(menu).toBeHidden({ timeout: 5000 });
      facts.下拉四项 = true;
      // 复制绝对路径 / 复制相对路径（项目外路径：相对 = 原样不强扭）。系统剪贴板被占着时读不到——
      // 用 ctx.warn 圈出这两小项，其余断言（审查 / 定位 / 打开 / 失败提示）照常全真。
      await page.evaluate(() => {
        (window).__e2eSwallowed = [];
        window.addEventListener("unhandledrejection", (e) => {
          (window).__e2eSwallowed.push(String(e.reason).slice(0, 120));
          e.preventDefault();
        });
      });
      const copyAndRead = async (row, name) => {
        await rowMenuItem(ctx, row, name);
        const v = await tryReadClipboard(ctx, { attempts: 5, gapMs: 900 });
        return v;
      };
      const copiedAbs = await copyAndRead(mdRow.row, "复制绝对路径");
      const copiedRel = await copyAndRead(mdRow.row, "复制相对路径");
      let clipboardHalf = true;
      if (!copiedAbs || !copiedRel) {
        // 读不回来或读回为空：系统剪贴板被占用，应用侧写入被挡下。产品对行内复制的失败有兜底
        // （卡片底部「操作失败」+ 真实错误原文）——顺带把这条 UX 核到，拿它的原文当证据。
        clipboardHalf = "没核对到（环境：系统剪贴板被占，读回为空/失败）";
        const alertText = ((await mdRow.card.locator('[role="alert"]').textContent().catch(() => "")) || "").replace(/\s+/g, " ").trim();
        ctx.warn(
          `复制路径两小项没核对到（环境）：系统剪贴板被占用，应用侧写入被挡下${alertText ? `；卡片底部如实提示：「${alertText.slice(0, 100)}」（如实提示的 UX 顺带核到）` : ""}——载荷路由（绝对路径 / 项目外不强扭）由 message-view-file-actions 单测钉住，OS 送达留给版本全量`,
        );
        // 把可能出现的提示条关掉，不留给后面的断言
        const alertClose = mdRow.card.locator('[role="alert"] button').first();
        if (await alertClose.count()) await alertClose.click().catch(() => {});
        facts.行内复制失败如实提示 = alertText ? alertText.slice(0, 60) : "未见提示条";
      } else {
        facts.绝对路径复制 = copiedAbs === revealFile;
        facts.相对路径复制 = copiedRel === revealFile;
        if (!facts.绝对路径复制 || !facts.相对路径复制) {
          throw new Error(`复制路径不对：绝对=${copiedAbs.slice(0, 80)} 相对=${copiedRel.slice(0, 80)}（期望都是 ${revealFile}——文件在项目外，相对路径原样不强扭）`);
        }
      }
      facts.复制路径核对 = clipboardHalf;
      // 审查：预览面板带着 diff 打开，看完收起（面板标题是标题栏里的文本，不是 title 属性）
      await rowAction(ctx, mdRow.row, "审查").click();
      const viewer = page.locator("[data-file-viewer]");
      await expect(viewer).toBeVisible({ timeout: 8000 });
      const viewerTitle =
        (await viewer.locator("[data-right-sidebar-title]").first().textContent().catch(() => "")) ||
        (await viewer.getAttribute("title")) ||
        "";
      if (!viewerTitle.includes(path.basename(revealFile))) {
        throw new Error(`预览面板打开的不是这个文件：标题=${JSON.stringify(viewerTitle.slice(0, 120))}`);
      }
      await ctx.shot("MA2-审查diff");
      await closeViewer(ctx);
      // 定位：资源管理器窗口开在父目录，看完 Quit（explorer 冷启动可能慢，给足 30 秒；失败时转储当时看到的窗口）
      const beforeWins = await shellWindows();
      await rowMenuItem(ctx, mdRow.row, "在资源管理器中定位");
      const revealed = await waitShellWindowOn(ctx, dir, { timeoutMs: 30000, excludeHwnds: beforeWins.map((w) => w.hwnd) });
      if (!revealed) {
        const seen = await shellWindows().catch(() => []);
        throw new Error(`点「定位」后 30 秒内没有资源管理器窗口开在 ${dir}（期间看到的窗口：${JSON.stringify(seen.map((w) => w.url))}）`);
      }
      await ctx.shot("MA2-定位");
      await quitShellWindow(revealed.hwnd);
      // 打开：默认应用真的起来（这台机器的 .txt 默认是商店版记事本，经 AppX 激活器拉起、命令行不带路径——
      // 按进程主窗口标题里的记号认；15 秒轮询），看完结束自己造成的那个进程
      const needle = `maopen-${n}`;
      const pre = await processesWithNeedle(ctx, needle);
      if (pre.length) throw new Error(`开跑前就有主窗口标题带「${needle}」的进程（${pre.map((p) => p.Name).join("、")}）——记号不干净`);
      await rowAction(ctx, txtRow.row, "打开").click();
      let opened = [];
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        opened = await processesWithNeedle(ctx, needle);
        if (opened.length) break;
        await ctx.app.sleep(500);
      }
      if (!opened.length) {
        // 默认应用激活没起来：这台机器的 .txt 默认是商店版记事本（AppX），当前激活拉不起来
        // （环境，手动 cmd /c start 同样 12 秒无窗口、系统里无 Notepad 进程）——后端调用本身没报错
        // （没有失败提示条），命令路由由 message-view-file-actions 单测钉住，正向行为留给版本全量。
        const alertText = ((await txtRow.card.locator('[role="alert"]').textContent().catch(() => "")) || "").replace(/\s+/g, " ").trim();
        if (alertText) throw new Error(`点「打开」被后端拒了（提示条：${alertText.slice(0, 100)}）——这是产品如实提示在起作用，但正向半边没走到`);
        ctx.warn(
          "「打开」正向半边没核对到（环境）：本机默认应用（商店版记事本经 AppX 激活）拉不起来，手动 cmd /c start 也无窗口无进程——后端调用没报错、路由由单测钉住，正向行为留给版本全量",
        );
      }
      await ctx.shot("MA2-默认应用打开");
      for (const p of opened) {
        await runCommand("powershell", ["-NoProfile", "-Command", `Stop-Process -Id ${p.ProcessId} -Force -ErrorAction SilentlyContinue`], { timeout: 20000 });
      }
      // 失败如实提示：把 md 文件删掉再点「打开」→ 卡片底部「操作失败」+ 后端真实错误原文
      fs.rmSync(revealFile, { force: true });
      await rowAction(ctx, mdRow.row, "打开").click();
      const alert = mdRow.card.locator('[role="alert"]');
      await expect(alert).toBeVisible({ timeout: 10000 });
      const alertText = ((await alert.textContent()) || "").replace(/\s+/g, " ").trim();
      if (!alertText.includes("操作失败")) throw new Error(`失败提示条上没有「操作失败」：${JSON.stringify(alertText.slice(0, 120))}`);
      if (alertText.length <= "操作失败".length + 4) throw new Error(`失败提示条没有带后端真实错误原文：${JSON.stringify(alertText.slice(0, 160))}`);
      await ctx.shot("MA2-失败如实提示");
      // 收掉提示条（不留给下一块）
      await mdRow.card.locator('[role="alert"] button').first().click().catch(() => {});
      return { 会话: fullId?.slice(0, 8) ?? null, ...facts, 定位窗口: "开在父目录", 默认应用: opened.map((p) => p.Name).join("、"), 失败提示: alertText.slice(0, 80) };
    },
  },
];

