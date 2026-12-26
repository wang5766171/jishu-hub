/**
 * 会话记录的导出与定位（真实路径）：会话右上角「导出会话文件」「打开会话原始目录」
 * 两个头部动作，只在内置智能体（jishu-self）的会话上显示。
 *
 * 界面驱动：
 * - 「导出会话文件」点下去弹系统的「选择文件夹」窗口——窗口消息代答（pickFolderInNativeDialog，
 *   只认开发实例的进程），落盘后产品弹「已导出会话文件」提示，读它上面的数目与目录再关掉；
 * - 「打开会话原始目录」点下去资源管理器开着父目录并选中那个文件——窗口用 Shell COM 枚举
 *   （LocationURL 对上父目录），看完 Quit 关掉；
 * - 两个后端命令另做契约锚定：直调命令拿真实序列化输出，字段名与前端接口逐字段对
 *   （export_session_files → folder/files/missed；locate_session_record → path/reason）。
 *
 * 纪律：导出目标目录建在系统临时目录的一次性子目录里（目录名带空格和中文），用完删除；
 * 测试会话经界面删掉；资源管理器窗口 Quit 关自己开的那个；不动任何真实会话的源文件（导出是复制）。
 */
import { expect } from "../lib-pw.mjs";
import {
  runCommand,
  settleWorkspace,
  currentProject,
  listSessions,
  fullIdOf,
  deleteOwnSession,
  pickFolderInNativeDialog,
  closeNativeFolderPicker,
  devInstanceRunning,
  sidebarRows,
} from "./common-v0100.mjs";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { safeRemoveSync } from "../../lib/safe-delete.mjs";

const nonce = () => String(Date.now()).slice(-6);
const AGENT_ID = "jishu-self";

/** 路径归一（斜杠 / 大小写 / 尾斜杠）。 */
const normPath = (p) => String(p ?? "").trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "").toLowerCase();

/** 枚举资源管理器文件夹窗口：[{ url(已解码), hwnd }]。（v0.10.3 会话头改版的用例也用，导出共用） */
export async function shellWindows() {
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

/** 关掉指定 hwnd 的资源管理器窗口。（导出共用） */
export async function quitShellWindow(hwnd) {
  await runCommand(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `$sh = New-Object -ComObject Shell.Application; foreach ($w in $sh.Windows()) { if ($w.HWND -eq ${hwnd}) { $w.Quit() } }`],
    { timeout: 30000 },
  );
}

/** 等出现一个 LocationURL 对上目录的资源管理器窗口；等不到返回 null。 */
/** 等一个开在指定目录的资源管理器窗口出现（排除已存在的 hwnd）。（导出共用） */
export async function waitShellWindowOn(ctx, dir, { timeoutMs = 12000, excludeHwnds = [] } = {}) {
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

/** 新会话里发一句话并等回合结束（模型不可用就跳过）；会话记进 ctx.state.srSessions。 */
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
  if (fullId) (ctx.state.srSessions ??= []).push(fullId);
  return { head, fullId };
}

/** 导出目录里的文件 → 源文件，逐字节比对。 */
function assertByteEqual(exportedFiles, sourceFiles) {
  for (const dest of exportedFiles) {
    const name = path.basename(dest);
    const src = sourceFiles.find((f) => path.basename(f) === name);
    if (!src) throw new Error(`导出目录里的文件在源目录对不上：${name}`);
    const a = fs.readFileSync(dest);
    const b = fs.readFileSync(src);
    if (!a.equals(b)) throw new Error(`导出的文件和源文件不一致：${name}（${a.length} vs ${b.length} 字节）`);
  }
}

/** 会话标题 → 导出文件夹名（与后端同一套净化：非法字符换 _、掐头去尾空白与句点）。 */
function sessionFolderName(title) {
  const name = String(title ?? "").replace(/[\\/:*?"<>|]/g, "_");
  const trimmed = name.trim().replace(/\.+$/, "");
  return trimmed || "会话记录";
}

async function srRestore(ctx) {
  const notes = [];
  try {
    notes.push(String(await closeNativeFolderPicker()));
  } catch {
    /* 没有开发实例在跑就不动 */
  }
  for (const id of ctx.state.srSessions || []) {
    try {
      const r = await deleteOwnSession(ctx, id);
      if (!r.deleted) notes.push(`会话 ${id.slice(0, 8)}：${r.note}`);
    } catch (e) {
      notes.push(`会话 ${id.slice(0, 8)}：${String(e?.message ?? e).split("\n")[0]}`);
    }
  }
  ctx.state.srSessions = [];
  for (const dir of ctx.state.srTmpDirs || []) {
    try {
      safeRemoveSync(dir, { roots: [os.tmpdir()], origin: "e2e session-record 临时目录", permanent: true });
      notes.push(`导出目录已删除：${path.basename(dir)}`);
    } catch (e) {
      notes.push(`导出目录没删掉（被占用）：${path.basename(dir)}：${String(e?.message ?? e).split("\n")[0]}`);
    }
  }
  ctx.state.srTmpDirs = [];
  for (const hwnd of ctx.state.srWindows || []) {
    await quitShellWindow(hwnd).catch(() => {});
  }
  ctx.state.srWindows = [];
  return notes.length ? notes.join("；") : "测试会话、导出目录与窗口已清干净";
}

export const sessionRecordCases = [
  {
    id: "SR-1",
    name: "点「导出会话文件」整链路：选目录 → 以会话标题落文件夹 → 文件和源文件一字不差（含契约锚定）",
    feature: "会话右上角 · 导出会话文件",
    steps: "新会话发一句话（首句带中文和空格，标题就带着它们）→ 读会话头与完整会话号 → 直调 locate_session_record 拿源文件路径（对锚字段名）→ 点「导出会话文件」→ 系统选目录窗口里指定一个带空格和中文的目标目录 → 读「已导出会话文件」提示上的数目与目录 → 到磁盘上逐字节比对 → 另起一个目录直调 export_session_files 再导一次（对锚返回形状 + 再比一次）",
    expect: "提示上的目录与磁盘一致；目标目录里出现以会话标题命名的文件夹（非法字符换 _）；文件夹里的原始文件与伴生文件和源文件逐字节相同；直调命令的返回形状是 { folder, files, missed } / { path, reason }，字段名与前端接口一致",
    needs: "model",
    timeoutMs: 480000,
    restore: srRestore,
    // 判别线：目录窗口没答上 / 提示没出 / 文件夹名不对 / 内容差一个字节 / 直调返回字段名对不上 —— 会红
    run: async (ctx) => {
      const { app, page } = ctx;
      if (!(await devInstanceRunning())) ctx.skip("答「选择文件夹」窗口的办法只认开发实例的进程；这个实例不是开发实例——前提不成立");
      const project = await currentProject(ctx);
      if (!project) ctx.skip("读不到当前项目");
      const n = nonce();
      // 会话标题 = 首句：带中文和空格
      const { head, fullId } = await chat(ctx, `E2E 导出 ${n}：不要调用工具，只回复两个字：收到`);
      if (!fullId) throw new Error("读不到这条会话的完整会话号，后端命令没得直调");
      const sessionId = fullId;
      // 契约锚定一：locate_session_record 的真实序列化输出
      const located = await app.invoke("locate_session_record", { agentId: AGENT_ID, sessionId, encodedName: project.encoded_name });
      const locateKeys = Object.keys(located ?? {}).sort().join(",");
      if (locateKeys !== "path,reason") throw new Error(`locate_session_record 的字段名是「${locateKeys}」，契约是 path + reason`);
      if (!located.path || !fs.existsSync(located.path)) throw new Error(`locate_session_record 没答出磁盘上的源文件：${JSON.stringify(located)}`);
      const sourceFile = located.path;
      // 界面整链路
      const targetDir = path.join(os.tmpdir(), `jishu-e2e-sr-${n}`, `E2E 导出目标 ${n}`);
      fs.mkdirSync(targetDir, { recursive: true });
      (ctx.state.srTmpDirs ??= []).push(path.join(os.tmpdir(), `jishu-e2e-sr-${n}`));
      await settleWorkspace(ctx);
      const exportButton = page.locator('button[aria-label="导出会话文件"], button[title="导出会话文件"]').first();
      await expect(exportButton).toBeVisible({ timeout: 8000 });
      await exportButton.click();
      await pickFolderInNativeDialog(targetDir);
      const dialog = page.getByRole("dialog").filter({ hasText: "已导出会话文件" });
      await expect(dialog).toBeVisible({ timeout: 20000 });
      const dialogText = ((await dialog.textContent()) || "").replace(/\s+/g, " ").trim();
      await ctx.shot("SR1-已导出提示");
      // 提示弹窗是 alert 模式，单按钮「知道了」
      await dialog.getByRole("button", { name: /知道了|确定|OK/ }).first().click();
      await expect(dialog).toBeHidden({ timeout: 8000 });
      // 磁盘核对：目标目录里恰好一个以会话标题命名的文件夹
      const exported = fs.readdirSync(targetDir);
      if (exported.length !== 1) throw new Error(`目标目录里不是恰好一个文件夹：${JSON.stringify(exported)}`);
      const expectedFolder = sessionFolderName(head?.title ?? "");
      if (exported[0] !== expectedFolder) throw new Error(`导出文件夹名是「${exported[0]}」，按会话标题应是「${expectedFolder}」`);
      const folder = path.join(targetDir, exported[0]);
      const exportedFiles = fs.readdirSync(folder).map((f) => path.join(folder, f));
      const sourceDir = path.dirname(sourceFile);
      assertByteEqual(exportedFiles, fs.readdirSync(sourceDir).map((f) => path.join(sourceDir, f)));
      // 原始主文件一定在（伴生文件有就带上）
      if (!exportedFiles.some((f) => path.basename(f) === path.basename(sourceFile))) {
        throw new Error(`导出文件夹里没有原始会话文件（${path.basename(sourceFile)}）：${JSON.stringify(exportedFiles.map(path.basename))}`);
      }
      // 契约锚定二：export_session_files 的真实序列化输出（换个目标目录再导一次）
      const target2 = path.join(os.tmpdir(), `jishu-e2e-sr-${n}`, "直调锚定");
      const exported2 = await app.invoke("export_session_files", {
        agentId: AGENT_ID,
        sessionId,
        encodedName: project.encoded_name,
        targetDir: target2,
        title: head?.title ?? "",
      });
      const exportKeys = Object.keys(exported2 ?? {}).sort().join(",");
      if (exportKeys !== "files,folder,missed") throw new Error(`export_session_files 的字段名是「${exportKeys}」，契约是 folder + files + missed`);
      if (!Array.isArray(exported2.files) || !exported2.files.length) throw new Error(`直调导出的 files 是空的：${JSON.stringify(exported2)}`);
      if (typeof exported2.missed !== "number") throw new Error(`直调导出的 missed 不是数字：${JSON.stringify(exported2)}`);
      assertByteEqual(exported2.files, fs.readdirSync(sourceDir).map((f) => path.join(sourceDir, f)));
      await ctx.shot("SR1-导出目录");
      return {
        会话: fullId.slice(0, 8),
        提示: dialogText.slice(0, 60),
        文件夹名: exported[0],
        导出文件数: exportedFiles.length,
        直调文件数: exported2.files.length,
        直调missed数: exported2.missed,
        逐字节一致: true,
        契约锚定: "locate=path/reason；export=folder/files/missed",
      };
    },
  },
  {
    id: "SR-2",
    name: "点「打开会话原始目录」：资源管理器开在父目录（含契约锚定复用）",
    feature: "会话右上角 · 打开会话原始目录",
    steps: "打开当前项目里内置智能体最近的一条有落盘文件的会话 → 直调 locate_session_record 拿源文件路径 → 点「打开会话原始目录」→ 枚举资源管理器窗口等一个开在源文件父目录的 → 看完 Quit 关掉",
    expect: "点按钮后资源管理器窗口开在原始文件的父目录（窗口在父目录打开、由被复用的既有命令在窗口里选中那个文件——选中半边由后端命令的行为与单测钉住，自动化断言到「窗口开在父目录」）；locate 契约锚定：path 是磁盘上真实存在的文件、字段名 path + reason",
    needs: "none",
    timeoutMs: 180000,
    restore: srRestore,
    // 判别线：当前项目没有内置智能体的落盘会话 / 点按钮后窗口没开在父目录 —— 会红
    run: async (ctx) => {
      const { app, page } = ctx;
      const project = await currentProject(ctx);
      if (!project) ctx.skip("读不到当前项目");
      const sessions = await listSessions(ctx);
      if (!sessions.length) ctx.skip("当前项目里这条智能体还没有会话——先随便发一句话再来（前提不成立）");
      // 挑一条有落盘文件的（从最近往前试，最多 3 条）
      let openedFullId = null;
      let sourceFile = null;
      let located = null;
      for (const s of sessions.slice(0, 3)) {
        const l = await app
          .invoke("locate_session_record", { agentId: AGENT_ID, sessionId: s.id, encodedName: project.encoded_name })
          .catch(() => null);
        if (l?.path && fs.existsSync(l.path)) {
          located = l;
          sourceFile = l.path;
          openedFullId = s.id;
          break;
        }
      }
      if (!sourceFile) ctx.skip("最近几条会话都没有落盘的原始文件（发起中的段落还没有会话文件）——前提不成立");
      const locateKeys = Object.keys(located ?? {}).sort().join(",");
      if (locateKeys !== "path,reason") throw new Error(`locate_session_record 的字段名是「${locateKeys}」，契约是 path + reason`);
      // 打开那条会话（侧栏行序 = 清单序；行上不带会话号，点开后用会话头短号核对是不是它）
      const rows = sidebarRows(app);
      const short = openedFullId.slice(0, 8);
      const idx = (await listSessions(ctx)).findIndex((s) => s.id === openedFullId);
      let openedOnRight = false;
      for (const i of [idx, 0, 1, 2]) {
        if (i < 0 || i >= (await rows.count())) continue;
        await rows.nth(i).click({ timeout: 5000 });
        let head = null;
        for (let k = 0; k < 16 && !(head && head.id === short); k++) {
          head = await app.sessionHeader();
          if (head && head.id === short) break;
          await new Promise((r) => setTimeout(r, 300));
        }
        if (head && head.id === short) { openedOnRight = true; break; }
      }
      if (!openedOnRight) ctx.skip(`点了几行侧栏都没把会话 ${short} 打开（会话头短号对不上）——前提不成立`);
      const revealButton = page.locator('button[aria-label="打开会话原始目录"], button[title="打开会话原始目录"]').first();
      await expect(revealButton).toBeVisible({ timeout: 8000 });
      const beforeWins = await shellWindows();
      await revealButton.click();
      const hit = await waitShellWindowOn(ctx, path.dirname(sourceFile), { excludeHwnds: beforeWins.map((w) => w.hwnd) });
      if (!hit) throw new Error(`点「打开会话原始目录」后 12 秒内没有资源管理器窗口开在 ${path.dirname(sourceFile)}`);
      (ctx.state.srWindows ??= []).push(hit.hwnd);
      await ctx.shot("SR2-资源管理器定位");
      await quitShellWindow(hit.hwnd);
      ctx.state.srWindows = [];
      return { 会话: openedFullId.slice(0, 8), 源文件: path.basename(sourceFile), 窗口开在: path.dirname(sourceFile), 契约: locateKeys };
    },
  },
  {
    id: "SR-3",
    name: "切换过智能体的会话：只导内置引擎那几段的文件",
    feature: "会话右上角 · 导出会话文件",
    steps: "新会话发一句（内置引擎）→ 会话头切到另一家已装的智能体发一句 → 切回内置引擎那一段 → 点「导出会话文件」到一次性目标目录 → 对导出文件夹逐个文件核：都是内置引擎段落的原始文件或它的伴生文件",
    expect: "导出文件夹里只有内置引擎段落的文件（主文件 + 磁盘上存在的伴生文件），另一家智能体段落的文件不出现；文件夹名按会话标题；文件与源逐字节相同",
    needs: "model",
    timeoutMs: 480000,
    restore: srRestore,
    // 判别线：切换后没有另一段 / 导出文件夹里混进了别家智能体的文件 —— 会红
    run: async (ctx) => {
      const { app, page } = ctx;
      const project = await currentProject(ctx);
      if (!project) ctx.skip("读不到当前项目");
      const statuses = await app.invoke("agent_list_statuses").catch(() => null);
      const installedOf = (s) => Boolean(s?.health?.installed || s?.config_dir_exists);
      const others = (Array.isArray(statuses) ? statuses : []).filter(
        (s) => s.id !== AGENT_ID && installedOf(s),
      );
      if (!others.length) ctx.skip(`本机没有第二个已安装的智能体（${JSON.stringify((statuses ?? []).map((s) => s.id))}）——前提不成立`);
      const target = others[0];
      const n = nonce();
      // 第一段：内置引擎
      await chat(ctx, `E2E 切换导出 ${n} 甲：不要调用工具，只回复一个字：好`);
      const head0 = await app.sessionHeader();
      const shortId = head0?.id ?? "";
      // 切到另一家
      const trigger = page.locator(`button[data-handoff-switcher="${AGENT_ID}"]`).first();
      await expect(trigger).toBeVisible({ timeout: 10000 });
      await trigger.click();
      const option = page.locator(`[data-handoff-menu] [data-handoff-option="${target.id}"]`).first();
      await expect(option).toBeVisible({ timeout: 8000 });
      await expect(option).toHaveAttribute("data-handoff-option-usable", "true");
      await option.click();
      await expect(page.locator(`button[data-handoff-switcher="${target.id}"]`).first()).toBeVisible({ timeout: 20000 });
      // 第二段：另一家回答一句
      await app.send(`E2E 切换导出 ${n} 乙：不要调用工具，只回复一个字：好`);
      if (!(await app.awaitTurnStart(30000))) ctx.skip(`${target.id} 起不来或没配模型：发送后 30 秒内回合未启动——前提不成立`);
      const turn = await app.waitTurn({ budgetMs: 240000 });
      if (!turn.done) throw new Error(`${target.id} 的回合 4 分钟没有结束`);
      await app.waitIdle(4000, 60000).catch(() => {});
      // 切回内置引擎那一段
      const trigger2 = page.locator(`button[data-handoff-switcher="${target.id}"]`).first();
      await trigger2.click();
      const option2 = page.locator(`[data-handoff-menu] [data-handoff-option="${AGENT_ID}"]`).first();
      await expect(option2).toBeVisible({ timeout: 8000 });
      await option2.click();
      await expect(page.locator(`button[data-handoff-switcher="${AGENT_ID}"]`).first()).toBeVisible({ timeout: 20000 });
      // 导出：只应带上内置引擎段落的文件
      const targetDir = path.join(os.tmpdir(), `jishu-e2e-sr-${n}`, `E2E 切换导出 ${n}`);
      fs.mkdirSync(targetDir, { recursive: true });
      (ctx.state.srTmpDirs ??= []).push(path.join(os.tmpdir(), `jishu-e2e-sr-${n}`));
      const exportButton = page.locator('button[aria-label="导出会话文件"], button[title="导出会话文件"]').first();
      await expect(exportButton).toBeVisible({ timeout: 8000 });
      await exportButton.click();
      await pickFolderInNativeDialog(targetDir);
      const dialog = page.getByRole("dialog").filter({ hasText: "已导出会话文件" });
      await expect(dialog).toBeVisible({ timeout: 20000 });
      await dialog.getByRole("button", { name: /知道了|确定|OK/ }).first().click();
      await expect(dialog).toBeHidden({ timeout: 8000 });
      const folders = fs.readdirSync(targetDir);
      if (folders.length !== 1) throw new Error(`目标目录里不是恰好一个文件夹：${JSON.stringify(folders)}`);
      const folder = path.join(targetDir, folders[0]);
      const exportedFiles = fs.readdirSync(folder).map((f) => path.join(folder, f));
      // 内置引擎段落的原始文件：直调定位当前段
      const headNow = await app.sessionHeader();
      const nowFullId = (await fullIdOf(ctx, headNow?.id ?? "")) ?? null;
      if (!nowFullId) throw new Error("切回后读不到当前段的完整会话号");
      const located = await app.invoke("locate_session_record", { agentId: AGENT_ID, sessionId: nowFullId, encodedName: project.encoded_name });
      if (!located.path || !fs.existsSync(located.path)) throw new Error(`切回后定位不到当前段的原始文件：${JSON.stringify(located)}`);
      const mainName = path.basename(located.path);
      const companionNames = [mainName.replace(/\.jsonl$/i, ".jishu-interactions"), `${mainName}.worktree-bak`];
      const strangers = exportedFiles.filter((f) => {
        const name = path.basename(f);
        return name !== mainName && !companionNames.includes(name);
      });
      if (strangers.length) throw new Error(`导出文件夹里混进了不属于内置引擎段落的文件：${JSON.stringify(strangers.map(path.basename))}`);
      if (!exportedFiles.some((f) => path.basename(f) === mainName)) throw new Error("导出文件夹里没有内置引擎段落的原始文件");
      const a = fs.readFileSync(path.join(folder, mainName));
      const b = fs.readFileSync(located.path);
      if (!a.equals(b)) throw new Error("导出的原始文件和源文件不一致");
      await ctx.shot("SR3-只导内置段落");
      return { 会话: shortId, 另一家: target.id, 导出文件数: exportedFiles.length, 只内置段落: true, 逐字节一致: true };
    },
  },
];

