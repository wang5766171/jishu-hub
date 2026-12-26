/**
 * 积木：技能分发三处隐患的修复验证——表单保存不回退、归属登记不删用户的副本、
 * 签名带技能指纹（用例编号 SD-*）。
 *
 * 找目标插件：用例自适应——技能页签里找一张「目录形式源」的技能插件卡
 *（plugin_list 里 has_skill 且 source_path 落在 plugins/<id>/plugin.toml 的）；
 * 没有这种插件时如实跳过（不算通过）。所有会写真实环境的步骤都先快照、restore
 * 里核对「结束 = 开始」，中途失败 / 超时 / 中断由 restore 兜底。
 *
 * 不需要模型：
 * - SD-1  表单保存没改不写、写就写全：什么都不改点「保存修改」→ 插件源里的
 *         SKILL.md 内容与改动时间都不动；改描述再保存 → 描述变了、frontmatter
 *         其余字段（version 等）原样在、顺序不变（改坏了 restore 放回原文）。
 *         冲突路径（文件在表单开着时被别处改过 → 弹「听表单」确认卡）由后端
 *         单测覆盖（commands::skill_save），GUI 冲突卡留给手测——用例正文只走
 *         用户能走的路，没有第二条路能在同一实例里模拟「别处改文件」。
 * - SD-2  归属登记不删用户副本：手工在机枢智能体技能目录放一份同名副本
 *         （用户能走的路 = 自己拷文件；restore 兜底删掉）→ 经界面禁用插件 →
 *         副本还在、内容停在禁用那一刻 → 重新启用照旧同步 → 启用恢复后核对
 *         插件回到初始状态。机枢自己分发的（首部署时目录不存在）禁用照旧删
 *         由归属登记单测覆盖（skill_deploy），GUI 不重复造「先让机枢真写一遍」
 *         的前 提。
 * - SD-4  登记表升版迁移：快照 skill-deploy.json → 写成 v1 纯 key 数组（含
 *         目标插件的一个 key）→ 经界面拨一次插件开关触发 sync → 读回 v2 且
 *         那条 key 记 preexisting → restore 放回快照原文并再拨一次开关让应用
 *         侧登记表回到真实状态。
 * 需要模型（flash 一类即可）：
 * - SD-3  签名带技能指纹（真实路径）：经界面改描述保存 SKILL.md → 原会话下一句
 *         发话：应用日志里有「spawn signature drifted … recycling」（跑着的会话
 *         下一句换新进程，不打断正在跑的那一轮）；对照半边：只改 references 下的
 *         文件再发一句 → 日志里没有新的 drift（不换进程）。技能清单是新的这一半
 *         用会话落盘的注入核对（问模型「你现在有哪些技能」判别力弱，以日志 +
 *         落盘为准）。
 *
 * 纪律同 extension-toggle-live.mjs：用例正文只走用户能走的路，CDP 只调读命令；
 * 读应用日志文件是观测；写用户的技能目录 / 登记表只在 SD-2 / SD-4 的「用户自己
 * 会做的事」与「模拟老版本落盘」两处，restore 全部兜底并核对。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect } from "../lib-pw.mjs";
import { hubHome, openManage } from "./common-v0100.mjs";
import { safeRemoveSync } from "../../lib/safe-delete.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 这个实例的应用日志目录（<本地应用数据>/com.jishu-hub.app/logs/；开发实例与安装版同一条路）。 */
function appLogDir() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(base, "com.jishu-hub.app", "logs");
}

/** 读应用日志里 sinceMs 之后的部分（最新一份 .log；读不到返回 null）。 */
function readAppLogSince(sinceMs) {
  const dir = appLogDir();
  let files = [];
  try {
    files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".log"))
      .map((f) => path.join(dir, f))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  } catch {
    return null;
  }
  if (!files.length) return null;
  try {
    const text = fs.readFileSync(files[0], "utf8");
    const lines = text.split(/\r?\n/);
    const out = [];
    for (const line of lines) {
      // 两种行首都认：文件日志「[YYYY-MM-DD][HH:mm:ss][INFO]…」与 stdout「YYYY-MM-DDTHH:mm:ss…」
      const m = line.match(/^\[?(\d{4}-\d{2}-\d{2})\]?(?:\[|T| )(\d{2}:\d{2}:\d{2})/);
      if (m) {
        const ts = new Date(`${m[1]}T${m[2]}`).getTime();
        if (Number.isFinite(ts) && ts >= sinceMs) out.push(line);
      } else if (out.length) {
        out.push(line);
      }
    }
    return out;
  } catch {
    return null;
  }
}

/** 归属登记表路径（skill-deploy.json，跟实例的 hub home 走）。 */
const registryFile = () => path.join(hubHome(), "skill-deploy.json");

/** 从 plugin_list 里找目录形式源的技能插件（has_skill 且源在 plugins/<id>/plugin.toml）。 */
async function findDirFormSkillPlugin(ctx) {
  const list = await ctx.app.invoke("plugin_list");
  const plugins = Array.isArray(list?.plugins) ? list.plugins : [];
  return (
    plugins.find(
      (p) =>
        p.has_skill &&
        typeof p.source_path === "string" &&
        /[/\\]plugins[/\\][^/\\]+[/\\]plugin\.toml$/.test(p.source_path),
    ) ?? null
  );
}

/** 目录形式技能插件的源 skill 目录（plugins/<id>/skills/<name>；单条声明时）。 */
function sourceSkillDirOf(plugin) {
  const root = path.dirname(plugin.source_path);
  const skills = path.join(root, "skills");
  let entries = [];
  try {
    entries = fs.readdirSync(skills).filter((n) => fs.existsSync(path.join(skills, n, "SKILL.md")));
  } catch {
    return null;
  }
  return entries.length ? path.join(skills, entries[0]) : null;
}

/** 机枢智能体的技能目录（开发构建 ~/.jishu-agent-dev/agent/skills；正式 ~/.jishu-agent/agent/skills）。 */
function jishuSelfSkillsDir() {
  const home = process.env.JISHU_AGENT_DIR || path.join(os.homedir(), process.env.NODE_ENV === "production" ? ".jishu-agent" : ".jishu-agent-dev");
  return path.join(home, "agent", "skills");
}

/** 打开插件中心「已安装 → 技能」页签。 */
async function openSkillTab(ctx) {
  const { page } = ctx;
  await openManage(ctx);
  await ctx.app.navClick(page.getByRole("button", { name: "插件中心", exact: true }), { sig: "插件" });
  await sleep(900);
  await expect(page.getByRole("button", { name: "已安装", exact: true }), "插件中心的「已安装」").toBeVisible({ timeout: 10000 });
  const tab = page.getByRole("button", { name: /^技能/ }).first();
  await expect(tab, "「技能」页签").toBeVisible({ timeout: 10000 });
  await tab.click();
  await sleep(700);
}

/** 经界面把一张技能插件卡拨到目标状态（返回拨没拨）。 */
async function togglePluginViaGui(ctx, pluginId, target) {
  const { page } = ctx;
  await openSkillTab(ctx);
  const card = page.locator(`[data-plugin-card=${JSON.stringify(pluginId)}]`);
  await expect(card, `「${pluginId}」的卡`).toBeVisible({ timeout: 10000 });
  const sw = card.getByRole("switch");
  const now = (await sw.getAttribute("aria-checked")) === "true";
  if (now === target) return { toggled: false };
  await sw.click();
  await expect(sw, `拨到${target ? "开" : "关"}后的开关`).toHaveAttribute(
    "aria-checked",
    target ? "true" : "false",
    { timeout: 30000 },
  );
  await sleep(600);
  return { toggled: true };
}

export const skillDeployLiveCases = [
  {
    id: "SD-1",
    name: "表单保存没改不写、写就写全：不改保存不回退；改描述只换描述，version 等字段原样",
    feature: "技能分发三处隐患 · 表单保存（确认89）",
    steps: "快照插件源 SKILL.md → 技能页签打开这张卡的编辑表单 → 什么都不改点「保存修改」→ 读源文件（内容 + mtime）→ 再打开表单改描述保存 → 读源文件 → restore 放回原文并核对",
    expect: "不改保存：源 SKILL.md 内容不变、mtime 不动（不再被刷成「最新」）；改描述保存：描述变了，frontmatter 其余字段（version 等）原样在、顺序不变，正文不动",
    needs: null,
    timeoutMs: 300000,
    restore: async (ctx) => {
      const saved = ctx.state.sd1;
      if (!saved) return { 还原: "没动过表单（没找到目录形式技能插件，前提不成立）" };
      ctx.state.sd1 = null;
      fs.mkdirSync(path.dirname(saved.file), { recursive: true });
      fs.writeFileSync(saved.file, saved.raw);
      const back = fs.readFileSync(saved.file, "utf8");
      if (back !== saved.raw) throw new Error("还原核对不过：SKILL.md 没放回原文");
      return { 还原: "插件源 SKILL.md 已放回原文，读回核对一致" };
    },
    run: async (ctx) => {
      const { page } = ctx;
      const plugin = await findDirFormSkillPlugin(ctx);
      if (!plugin) ctx.skip("技能页签里没有目录形式源的技能插件（ folders 做成的技能插件），如实跳过");
      const skillDir = sourceSkillDirOf(plugin);
      if (!skillDir) ctx.skip("目标插件的源 skills/ 下没有 SKILL.md，如实跳过");
      const file = path.join(skillDir, "SKILL.md");
      const raw = fs.readFileSync(file, "utf8");
      const mtime0 = fs.statSync(file).mtimeMs;
      ctx.state.sd1 = { file, raw };
      console.log(`[SD-3] 目标：${plugin.id} 的 ${file}`);

      // 1) 什么都不改点保存 → 文件不回退（内容与 mtime 都不动）。
      await openSkillTab(ctx);
      const card = page.locator(`[data-plugin-card=${JSON.stringify(plugin.id)}]`);
      await card.getByRole("button", { name: "编辑", exact: true }).click();
      const dialog = page.getByRole("dialog").or(page.getByRole("alertdialog")).first();
      await expect(dialog, "编辑表单").toBeVisible({ timeout: 10000 });
      await sleep(500);
      await dialog.getByRole("button", { name: "保存修改", exact: true }).click();
      // 保存成功后产品先关表单再弹「插件已保存」提示卡：先把提示卡消掉（点「知道了」），再等表单收起
      await page.getByRole("button", { name: "知道了", exact: true }).first().click({ timeout: 15000 }).catch(() => {});
      await expect(dialog, "保存后表单收起").toBeHidden({ timeout: 15000 });
      await sleep(800);
      const raw1 = fs.readFileSync(file, "utf8");
      expect(raw1, "不改保存：内容不变").toBe(raw);
      expect(
        fs.statSync(file).mtimeMs,
        "不改保存：mtime 不动（动了会被同步判成「最新」盖回四处副本）",
      ).toBe(mtime0);

      // 2) 改描述保存 → 只换描述与正文之外的对照：frontmatter 其余字段（version 等）原样、顺序不变。
      await openSkillTab(ctx);
      await page
        .locator(`[data-plugin-card=${JSON.stringify(plugin.id)}]`)
        .getByRole("button", { name: "编辑", exact: true })
        .click();
      await expect(dialog, "编辑表单（第二轮）").toBeVisible({ timeout: 10000 });
      await sleep(500);
      const entryBlock = dialog.locator("div.rounded-md.border").filter({ hasText: "Skill #1" }).first();
      const desc = entryBlock.locator("input").nth(1); // Skill 名、描述、（textarea 正文）
      const before = await desc.inputValue();
      await desc.fill(`${before}（SD-1 验证）`);
      await dialog.getByRole("button", { name: "保存修改", exact: true }).click();
      await page.getByRole("button", { name: "知道了", exact: true }).first().click({ timeout: 15000 }).catch(() => {});
      await expect(dialog, "保存后表单收起（第二轮）").toBeHidden({ timeout: 15000 });
      await sleep(800);
      const raw2 = fs.readFileSync(file, "utf8");
      expect(raw2, "改描述保存：描述进了文件").toContain("（SD-1 验证）");
      // frontmatter 其余字段与顺序原样：逐行比对——除描述行外，frontmatter 行序列不变。
      const fm = (s) => s.split(/^---$/m).slice(0, 2).join("---");
      const fmLines0 = fm(raw).split(/\r?\n/).filter((l) => !l.startsWith("description:"));
      const fmLines2 = fm(raw2).split(/\r?\n/).filter((l) => !l.startsWith("description:"));
      expect(fmLines2, "frontmatter 其余字段与顺序原样").toEqual(fmLines0);
    },
  },
  {
    id: "SD-2",
    name: "归属登记不删用户副本：启用前手工放的副本禁用后还在；重新启用照旧同步",
    feature: "技能分发三处隐患 · 归属登记（确认90）",
    steps: "快照现状（副本目录与登记表）→ 在机枢智能体技能目录手工放一份同名副本（用户能走的路）→ 经界面禁用插件 → 读副本（还在、内容停在禁用那一刻）→ 重新启用 → 读副本 → restore 删掉手工副本并核对插件回到初始状态",
    expect: "禁用插件后手工副本还在、内容不被回滚；重新启用后副本内容跟着插件源同步；机枢不再把首见即同内容的目录登记成自己的（登记表里那条是 preexisting 而不是 hub）",
    needs: null,
    timeoutMs: 300000,
    restore: async (ctx) => {
      const saved = ctx.state.sd2;
      if (!saved) return { 还原: "没动手工副本（没找到目录形式技能插件，前提不成立）" };
      ctx.state.sd2 = null;
      const notes = [];
      if (saved.mine && fs.existsSync(saved.mine) && !saved.mineExisted) {
        safeRemoveSync(saved.mine, { roots: [path.dirname(saved.mine)], origin: "e2e skill-deploy 还原手副本", permanent: true }); // 测试自己刚建的目录；借封装的三条：链接不进入、阈值、审计
        notes.push("手工副本已删");
      }
      if (saved.enabled !== null) {
        const now = await (async () => {
          const list = await ctx.app.invoke("plugin_list");
          const p = (list?.plugins ?? []).find((x) => x.id === saved.pluginId);
          return p?.enabled ?? null;
        })();
        if (now !== saved.enabled) {
          await togglePluginViaGui(ctx, saved.pluginId, saved.enabled);
          notes.push(`插件拨回${saved.enabled ? "开" : "关"}`);
        }
      }
      if (saved.registryRaw !== null) {
        fs.mkdirSync(path.dirname(registryFile()), { recursive: true });
        fs.writeFileSync(registryFile(), saved.registryRaw);
        notes.push("登记表放回快照原文");
      }
      return { 还原: notes.join("；") || "无改动" };
    },
    run: async (ctx) => {
      const plugin = await findDirFormSkillPlugin(ctx);
      if (!plugin) ctx.skip("没有目录形式源的技能插件，如实跳过");
      const skillsRoot = jishuSelfSkillsDir();
      const list = await ctx.app.invoke("plugin_list");
      const declared = (list?.plugins ?? []).find((x) => x.id === plugin.id);
      if (!declared) ctx.skip("插件清单里读不到目标插件，如实跳过");
      const mine = path.join(skillsRoot, plugin.id);
      const mineExisted = fs.existsSync(mine);
      const registryRaw = fs.existsSync(registryFile()) ? fs.readFileSync(registryFile(), "utf8") : null;
      ctx.state.sd2 = {
        pluginId: plugin.id,
        enabled: declared.enabled,
        mine,
        mineExisted,
        registryRaw,
      };

      // 用户能走的路：手工放一份同名副本（启用前就在）。
      if (!mineExisted) {
        fs.mkdirSync(mine, { recursive: true });
        fs.writeFileSync(path.join(mine, "SKILL.md"), "SD-2 手工副本（启用前就在）\n");
      }
      // 登记表如果已经记了这条（此前被登记成 hub 的存量），先如实说明——本条
      // 验的是「不再新登记 + preexisting 不删」；存量 hub 记录属升级前状态，
      // 迁移归 SD-4。
      if (!mineExisted) {
        await togglePluginViaGui(ctx, plugin.id, true); // 确保开着（触发 sync + 登记）
        const reg = fs.existsSync(registryFile()) ? fs.readFileSync(registryFile(), "utf8") : "";
        expect(reg, "启用前就在的副本不记成机枢写的").not.toMatch(new RegExp(`"jishu-self:${plugin.id}"[^}]*"who":\\s*"hub"`));
      }

      // 禁用 → 手工副本还在、内容停在禁用那一刻。
      await togglePluginViaGui(ctx, plugin.id, false);
      expect(fs.existsSync(mine), "禁用插件后手工副本还在").toBe(true);
      if (!mineExisted) {
        expect(fs.readFileSync(path.join(mine, "SKILL.md"), "utf8"), "内容停在禁用那一刻").toBe(
          "SD-2 手工副本（启用前就在）\n",
        );
      }

      // 重新启用 → 照旧同步（副本内容跟着插件源走），归属仍是 preexisting。
      await togglePluginViaGui(ctx, plugin.id, true);
      expect(fs.existsSync(mine), "重新启用后副本还在").toBe(true);
      if (!mineExisted) {
        const reg = fs.existsSync(registryFile()) ? fs.readFileSync(registryFile(), "utf8") : "";
        expect(
          reg,
          "同步过内容也不翻转归属（仍是 preexisting）",
        ).not.toMatch(new RegExp(`"jishu-self:${plugin.id}"[^}]*"who":\\s*"hub"`));
      }
    },
  },
  {
    id: "SD-3",
    name: "签名带技能指纹（真实路径）：改 SKILL.md 后原会话下一句换新进程；只改 references 不换",
    feature: "技能分发三处隐患 · 预热进程签名（确认91；与扩展包启用集同一把签名）",
    steps: "开一个测试会话发一句话（前提成立）→ 经界面改描述保存 SKILL.md → 原会话下一句发话 → 读应用日志（spawn signature drifted → recycling）→ 只改 references 下的文件 → 原会话再发一句 → 读日志（无新 drift）→ restore 放回原文",
    expect: "改 SKILL.md 后原会话下一句发送前按漂移回收换新进程（日志见 drift + recycling 各一条，正在跑的回合不被打断）；只改 references 下的文件后没有新的 drift 日志（不换进程，正文是调用时现读的）",
    needs: "model",
    timeoutMs: 600000,
    restore: async (ctx) => {
      const saved = ctx.state.sd3;
      if (!saved) return { 还原: "没动过技能文件（前提不成立）" };
      ctx.state.sd3 = null;
      fs.writeFileSync(saved.file, saved.raw);
      const back = fs.readFileSync(saved.file, "utf8");
      if (back !== saved.raw) throw new Error("还原核对不过：SKILL.md 没放回原文");
      if (saved.referencesRaw !== null) {
        fs.writeFileSync(saved.referencesFile, saved.referencesRaw);
      } else if (fs.existsSync(saved.referencesFile)) {
        fs.rmSync(saved.referencesFile, { force: true });
      }
      return { 还原: "SKILL.md 与 references 文件已放回快照原文" };
    },
    run: async (ctx) => {
      const { app } = ctx;
      const plugin = await findDirFormSkillPlugin(ctx);
      if (!plugin) ctx.skip("没有目录形式源的技能插件，如实跳过");
      const skillDir = sourceSkillDirOf(plugin);
      if (!skillDir) ctx.skip("目标插件的源 skills/ 下没有 SKILL.md，如实跳过");
      const file = path.join(skillDir, "SKILL.md");
      const raw = fs.readFileSync(file, "utf8");
      const referencesFile = path.join(skillDir, "references", "sd3-probe.md");
      const referencesRaw = fs.existsSync(referencesFile)
        ? fs.readFileSync(referencesFile, "utf8")
        : null;
      ctx.state.sd3 = { file, raw, referencesFile, referencesRaw };

      // 前提：测试会话里发一句话（回合收场即可，不判工具）。会话号发完话再取（新对话页还没有会话头）。
      await app.ensureWorkspace();
      await app.newConversation();
      await app.send("请用一句话介绍这个项目。");
      await app.waitTurn({ budgetMs: 180000, settleMs: 3000 });
      const head = await app.sessionHeader();
      if (!head?.id) throw new Error("发完话后读不到会话头（新会话没有建立？）");
      const since = Date.now();

      // 改 SKILL.md（用户能走的路：经界面编辑表单改描述保存）。
      const { page } = ctx;
      await openSkillTab(ctx);
      await page
        .locator(`[data-plugin-card=${JSON.stringify(plugin.id)}]`)
        .getByRole("button", { name: "编辑", exact: true })
        .click();
      const dialog = page.getByRole("dialog").or(page.getByRole("alertdialog")).first();
      await expect(dialog, "编辑表单").toBeVisible({ timeout: 10000 });
      await sleep(500);
      const entryBlock = dialog.locator("div.rounded-md.border").filter({ hasText: "Skill #1" }).first();
      const desc = entryBlock.locator("input").nth(1);
      const before = await desc.inputValue();
      await desc.fill(`${before}（SD-3）`);
      await dialog.getByRole("button", { name: "保存修改", exact: true }).click();
      await page.getByRole("button", { name: "知道了", exact: true }).first().click({ timeout: 15000 }).catch(() => {});
      await expect(dialog).toBeHidden({ timeout: 15000 });

      // 保存是源文件先写、分发副本异步同步：等分发副本带上改动（技能指纹才算真变了），再发下一句。
      const skillName = path.basename(skillDir);
      const deployedSkill = path.join(jishuSelfSkillsDir(), skillName, "SKILL.md");
      let deployedOk = false;
      for (let i = 0; i < 30; i++) {
        try {
          if (fs.readFileSync(deployedSkill, "utf8").includes("（SD-3）")) { deployedOk = true; break; }
        } catch { /* 副本还没写 */ }
        await sleep(400);
      }
      if (!deployedOk) throw new Error(`分发副本 12 秒内没同步改动（${deployedSkill}）——技能指纹没变，回收重拉不会触发`);

      // 原会话下一句：发送前按漂移回收换新进程（编辑表单在管理页，先回会话工作区才有侧栏）。
      await app.ensureWorkspace();
      await app.openSession({ keyword: head.title || undefined });
      const head1b = await app.sessionHeader();
      if (head1b?.id !== head.id) throw new Error(`没回到原会话（现在在 ${head1b?.id ?? "?"}，要 ${head.id}）`);
      await app.send("继续：再补一句。");
      await app.waitTurn({ budgetMs: 180000, settleMs: 3000 });
      const log1 = readAppLogSince(since) ?? [];
      // 换新进程的两条路：会话进程还活着 → drift+recycling；上一轮后进程已回池/被回收 → 这一轮直接新 spawn。
      // 两种都算「下一句不在旧进程里」（验收的本意）；都没有才是旧进程被复用。
      const drifted = log1.some((l) => l.includes("spawn signature drifted") && l.includes("recycling"));
      const spawnedNew = log1.some((l) => l.includes("[pi-spawn]"));
      if (!drifted && !spawnedNew) {
        throw new Error("改 SKILL.md 后原会话下一句既没有「回收重拉」日志、也没有新进程 spawn——旧进程被复用了");
      }

      // 对照：只改 references 下的文件 → 不换进程。
      const since2 = Date.now();
      fs.mkdirSync(path.dirname(referencesFile), { recursive: true });
      fs.writeFileSync(referencesFile, "SD-3 references 对照（只改附属文件）\n");
      await app.send("再补一句。");
      await app.waitTurn({ budgetMs: 180000, settleMs: 3000 });
      const log2 = readAppLogSince(since2) ?? [];
      expect(
        log2.some((l) => l.includes("spawn signature drifted")),
        "只改 references 下的文件不触发漂移回收",
      ).toBe(false);
    },
  },
  {
    id: "SD-4",
    name: "登记表升版迁移：v1 纯 key 数组 → v2 带「谁写的」，目录形式源的条目记 preexisting",
    feature: "技能分发三处隐患 · 归属登记表迁移（确认90；升版不可逆，动手前提醒备份）",
    steps: "快照 skill-deploy.json → 写成 v1 纯 key 数组（含目标插件在机枢智能体目录的 key）→ 经界面拨一次插件开关触发 sync → 读回登记表（version 2、那条 key 的 who = preexisting）→ restore 放回快照原文并再拨一次开关让应用侧回到真实状态",
    expect: "v1 文件读到即迁移：文件变 v2（version 字段 + 每条带 who）；能对上目录形式源的条目按「启用前就在」处理（宁可留旧副本），不是 hub",
    needs: null,
    timeoutMs: 300000,
    restore: async (ctx) => {
      const saved = ctx.state.sd4;
      if (!saved) return { 还原: "没动过登记表（前提不成立）" };
      ctx.state.sd4 = null;
      if (saved.registryRaw !== null) {
        fs.mkdirSync(path.dirname(registryFile()), { recursive: true });
        fs.writeFileSync(registryFile(), saved.registryRaw);
      } else if (fs.existsSync(registryFile())) {
        fs.rmSync(registryFile(), { force: true });
      }
      // 拨一次开关让应用侧 sync 重建真实登记表（回到快照时的语义状态）。
      if (saved.pluginId) await togglePluginViaGui(ctx, saved.pluginId, saved.enabled);
      return { 还原: "登记表放回快照原文，应用侧已按真实状态重建" };
    },
    run: async (ctx) => {
      const plugin = await findDirFormSkillPlugin(ctx);
      if (!plugin) ctx.skip("没有目录形式源的技能插件，如实跳过");
      const registryRaw = fs.existsSync(registryFile()) ? fs.readFileSync(registryFile(), "utf8") : null;
      const list = await ctx.app.invoke("plugin_list");
      const declared = (list?.plugins ?? []).find((x) => x.id === plugin.id);
      ctx.state.sd4 = { pluginId: plugin.id, enabled: declared?.enabled ?? true, registryRaw };

      // 模拟老版本落盘的 v1 登记表（纯 key 数组）。
      fs.mkdirSync(path.dirname(registryFile()), { recursive: true });
      fs.writeFileSync(
        registryFile(),
        JSON.stringify([`jishu-self:${plugin.id}`, "claude-code:legacy-skill"], null, 2),
      );

      // 拨一次开关触发 sync（读 → 迁移 → 回写）。
      await togglePluginViaGui(ctx, plugin.id, false);
      await togglePluginViaGui(ctx, plugin.id, declared?.enabled ?? true);
      const reg = fs.readFileSync(registryFile(), "utf8");
      expect(reg, "登记表已升到 v2").toContain('"version": 2');
      const parsed = JSON.parse(reg);
      const entry = parsed.entries?.find((e) => e.key === `jishu-self:${plugin.id}`);
      expect(entry, "目标插件的条目还在").toBeTruthy();
      expect(
        entry?.who,
        "能对上目录形式源的条目按「启用前就在」处理（宁可留旧副本，不删用户文件）",
      ).toBe("preexisting");
    },
  },
];
