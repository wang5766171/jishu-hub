/**
 * 积木：切换项目标签「先列表、后正文」与读取提速（R5-01 ~ R5-06，先写未跑）。
 *
 * - R5-04 量数（可重复执行的量数脚本本体）：逐个切到其它已固定的项目标签，量
 *   「点标签 → 列表换 / 正文出」的耗时、窗口里前端发起的 list_sessions 次数、
 *   后端应用日志里的读文件数 / 解析数 / 缓存命中数，全部进结果（改前基线在已装的、
 *   不含这些改动的那份包上量——集中测试时量，改后再量一轮，两份对账）。
 * - R5-01 大项目切标签：列表到了就换——侧栏可见行的会话号集合换成目标项目的（#1·核心）。
 * - R5-02 正文在列表换完之后才出现（contentAt ≥ listSwapAt）（#2·核心）。
 * - R5-03 一次切换只读一遍：窗口里前端 list_sessions 恰好 1 次；新构建的后端日志同参数
 *   恰好 1 行（旧包没有这行，前端次数照判）（#3·核心）。
 * - R5-05 切换过程中主线程不卡死：等待窗里 evaluate 往返延迟有上界、标签能点（#5）。
 * - R5-06 落点不变：离开时正看的会话，切回来还是它（#6）。
 *
 * 前提：工作区里至少固定了两个项目标签；量数对账要用「会话最多的那个项目」，它没固定
 * 成标签时如实跳过并写明造数办法（把它固定成标签再来）。都不需要模型，只读本地会话文件；
 * 不改任何设置，量完切回原来的项目。
 *
 * 观察方式：
 * - 注入探针包住 window.__TAURI_INTERNALS__.invoke，记录窗口内每个命令的名字、参数、耗时
 *  （新旧构建都有这个入口，基线包上照用）；
 * - 列表换 = 侧栏可见行（.chat-sidebar [data-session-id]）的会话号集合变化；正文出 =
 *   会话头短 id 变成新的且消息区（[data-turn-scope="main"]）有了内容；
 * - 后端读了几个文件 / 解析几次 = 应用日志（<本地应用数据>/com.jishu-hub.app/logs/ 最新
 *   的 .log 尾部）里 [pi-session] 行——**基线那份包（不含这些改动）没有这些行**，该项如实
 *   记 null（基线的对应口径：每个文件全文解析一遍，见需求级 01）。
 */
import { Skip } from "../kit.mjs";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const POLL_MS = 25;

/** 注入 invoke 探针（幂等）：记录此后每个命令的名字 / 参数 / 开始时刻 / 耗时。 */
async function armProbe(ctx) {
  await ctx.page.evaluate(() => {
    const internals = window.__TAURI_INTERNALS__;
    if (!internals || internals.__r5probe) return;
    const orig = internals.invoke.bind(internals);
    internals.__r5probe = true;
    window.__r5calls = [];
    internals.invoke = (cmd, args, ...rest) => {
      const t0 = performance.now();
      const rec = {
        cmd,
        args: args && typeof args === "object" ? { ...args } : args,
        t0,
        ms: null,
        ok: null,
      };
      window.__r5calls.push(rec);
      const p = orig(cmd, args, ...rest);
      p.then(
        () => {
          rec.ok = true;
          rec.ms = performance.now() - t0;
        },
        (e) => {
          rec.ok = false;
          rec.ms = performance.now() - t0;
          rec.err = String(e).slice(0, 120);
        },
      );
      return p;
    };
  });
}

const clearProbe = (ctx) =>
  ctx.page.evaluate(() => {
    if (window.__r5calls) window.__r5calls.length = 0;
  });

/** 侧栏可见行的会话号集合（keepStale 下旧项目的行在新列表到达前还挂着——集合变化即「列表换了」）。 */
const visibleRowIds = (ctx) =>
  ctx.page.evaluate(() =>
    [...document.querySelectorAll(".chat-sidebar [data-session-id]")]
      .filter((el) => el.getClientRects().length > 0)
      .map((el) => el.getAttribute("data-session-id")),
  );

/** 会话头短 id（没停在会话上时 null）。 */
const headerId = (ctx) =>
  ctx.page.evaluate(() => {
    const el = [...document.querySelectorAll("span.font-mono")].find((e) => {
      const r = e.getBoundingClientRect();
      return r.top >= 0 && r.top < 90 && r.left > 230;
    });
    return el ? (el.textContent || "").trim() : null;
  });

/** 消息区有没有内容（选中了真实会话并画出来了）。 */
const messageAreaHasContent = (ctx) =>
  ctx.page.evaluate(() => {
    const scope = document.querySelector('[data-turn-scope="main"]');
    return Boolean(scope && scope.getClientRects().length > 0 && scope.children.length > 0);
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 量一次「点标签 → 列表换 → 正文出」。返回：
 * { project, listSwapMs, contentMs, listInvokes, msgInvokes, listInvokeMs, rowIdsAfter, headerAfter }
 * listSwapMs / contentMs 为 null 表示 5 秒窗内没观察到（如实带出，不当成功）。
 */
async function measureSwitch(ctx, tabName, { responsiveProbe = false } = {}) {
  const rowsBefore = await visibleRowIds(ctx);
  const headerBefore = await headerId(ctx);
  await clearProbe(ctx);
  const windowStart = Date.now();

  const tab = ctx.page
    .locator("div[draggable][title]")
    .filter({ has: ctx.page.locator("span.truncate", { hasText: new RegExp("^" + tabName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$") }) });
  await armProbe(ctx);
  const t0 = Date.now();
  await tab.click();

  // 主线程响应探针：整个等待窗里定期量 evaluate 往返延迟（卡死会到秒级）
  const evalLatencies = [];
  let stopProbing = false;
  const prober = (async () => {
    while (!stopProbing) {
      const p0 = Date.now();
      await ctx.page.evaluate(() => 1 + 1).catch(() => null);
      evalLatencies.push(Date.now() - p0);
      await sleep(60);
    }
  })();
  if (!responsiveProbe) stopProbing = true; // 不探的话这个循环一进就退

  // 等列表换 / 正文出，各自记时刻
  const deadline = Date.now() + 15000;
  let listSwapMs = null;
  let contentMs = null;
  let rowsAfter = rowsBefore;
  while (Date.now() < deadline) {
    const ids = await visibleRowIds(ctx);
    if (listSwapMs === null && ids.join("\u0000") !== rowsBefore.join("\u0000")) {
      listSwapMs = Date.now() - t0;
      rowsAfter = ids;
    }
    const hid = await headerId(ctx);
    const hasContent = await messageAreaHasContent(ctx);
    if (contentMs === null && hid && hid !== headerBefore && hasContent) {
      contentMs = Date.now() - t0;
    }
    if (listSwapMs !== null && contentMs !== null) break;
    await sleep(POLL_MS);
  }
  stopProbing = true;
  await prober.catch(() => {});

  const calls = await ctx.page.evaluate(() => window.__r5calls || []);
  const listCalls = calls.filter((c) => c.cmd === "list_sessions");
  const msgCalls = calls.filter((c) => c.cmd === "get_session_messages");
  const listInvokeMs = listCalls.map((c) => Math.round(c.ms || 0));
  return {
    project: tabName,
    windowStart,
    listSwapMs,
    contentMs,
    listInvokes: listCalls.length,
    msgInvokes: msgCalls.length,
    listInvokeMs,
    evalLatencyMax: evalLatencies.length ? Math.max(...evalLatencies) : null,
    rowsBeforeCount: rowsBefore.length,
    rowsAfterCount: rowsAfter.length,
    rowIdsAfter: [...new Set(rowsAfter)].slice(0, 8),
    headerAfter: await headerId(ctx),
  };
}

/** 应用日志里窗口内的 [pi-session] 行（旧包没有这些行 → 空数组，如实带出）。
 *  日志时间戳的真实格式是两个独立的括号 [YYYY-MM-DD][HH:MM:SS]——拼起来再解析；
 *  解不出时间戳的行不算进窗口（历史尾巴不能混进来）。 */
function backendLogLines(windowStart) {
  const dir = join(process.env.LOCALAPPDATA || "", "com.jishu-hub.app", "logs");
  let files = [];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".log"))
      .map((f) => ({ f, m: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m)
      .slice(0, 2)
      .map((x) => join(dir, x.f));
  } catch {
    return { lines: [], note: "读不到日志目录（" + dir + "）" };
  }
  const hits = [];
  for (const file of files) {
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const tail = text.length > 400_000 ? text.slice(-400_000) : text;
    for (const line of tail.split(/\r?\n/)) {
      if (!line.includes("[pi-session]")) continue;
      const m = line.match(/\[([0-9]{4}-[0-9]{2}-[0-9]{2})\]\[([0-9]{2}:[0-9]{2}:[0-9]{2})\]/);
      let ts = null;
      if (m) {
        const parsed = Date.parse(m[1] + "T" + m[2]);
        if (!Number.isNaN(parsed)) ts = parsed;
      }
      if (ts === null) continue;
      if (ts >= windowStart - 1500) hits.push(line.trim().slice(0, 200));
    }
  }
  return { lines: hits, note: hits.length ? "" : "窗口内没有 [pi-session] 行（旧包没有这类日志；该项基线记不可得）" };
}

/** 切回出发前的项目（量完还原）。 */
async function switchBack(ctx, original) {
  const tab = ctx.page
    .locator("div[draggable][title]")
    .filter({ has: ctx.page.locator("span.truncate", { hasText: new RegExp("^" + original.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$") }) });
  await tab.click();
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if ((await ctx.app.currentProjectName()) === original) return;
    await sleep(150);
  }
  throw new Error(`量完切不回原项目「${original}」`);
}

async function pinnedTargets(ctx) {
  await ctx.app.ensureWorkspace();
  const current = await ctx.app.currentProjectName();
  const pinned = (await ctx.app.pinnedProjectLabels()).filter((l) => l !== current);
  if (!pinned.length) {
    throw new Skip("标题栏没有其它已固定的项目标签——把要量 / 要验的项目固定成标签再来（量数对账用会话最多的那个）");
  }
  return { current, pinned };
}

export const tabSwitchListFirstCases = [
  {
    id: "R5-04",
    name: "量数：点标签到列表换 / 正文出的耗时与后端读取计数（改前基线 / 改后各跑一轮对账）",
    feature: "切换项目标签·量数（需求5 checklist 1）",
    steps: "逐个切到其它已固定的项目标签再切回；每轮注入 invoke 探针，量「点标签 → 侧栏可见行集合变化（列表换）→ 会话头换且消息区有内容（正文出）」的耗时、窗口内 list_sessions / get_session_messages 次数，并抓应用日志里窗口内的 [pi-session] 行",
    expect: "每轮量出 listSwapMs / contentMs / 前端读取次数 / 后端日志行（旧包没有日志行时该项如实记 null）；结果进 result.json 供改前改后对账",
    needs: "none",
    // 判别线：这不是「过 / 不过」的断言用例——量不出时刻（15s 窗内列表 / 正文没出现）才红
    run: async (ctx) => {
      const { current, pinned } = await pinnedTargets(ctx);
      const rounds = [];
      try {
        for (const tabName of pinned) {
          const m = await measureSwitch(ctx, tabName, { responsiveProbe: true });
          const log = backendLogLines(m.windowStart);
          rounds.push({ ...m, backendLog: log.lines, backendLogNote: log.note });
          await switchBack(ctx, current);
          await sleep(600);
        }
      } finally {
        await switchBack(ctx, current).catch(() => {});
      }
      const unmeasured = rounds.filter((r) => r.listSwapMs === null || r.contentMs === null);
      if (unmeasured.length === rounds.length) {
        throw new Error("每一轮都没量到「列表换」或「正文出」（15s 窗内）——先核对项目标签与侧栏是否正常");
      }
      await ctx.shot("R5-04-量数完成");
      return { 原项目: current, 轮次: rounds };
    },
  },
  {
    id: "R5-01",
    name: "大项目切标签：列表到了就换，侧栏不再挂着上一个项目的会话",
    feature: "切换项目标签·先列表后正文（验收 #1·核心）",
    steps: "切到另一个固定标签，等列表换（可见行集合变化）→ 直调一次 list_sessions 拿目标项目清单 → 核对换上的可见行都在目标清单里、且不在切换前的清单里（行集确实换了）",
    expect: "列表一到就换成目标项目的会话；换上的行属于目标项目（切换前清单里的行不在换上的集合里）",
    needs: "none",
    // 判别线：列表不换 / 换上的行不属于目标项目 —— 会红
    run: async (ctx) => {
      const { current, pinned } = await pinnedTargets(ctx);
      const target = pinned[0];
      try {
        const rowsBefore = await visibleRowIds(ctx);
        const m = await measureSwitch(ctx, target);
        if (m.listSwapMs === null) throw new Error("15s 内侧栏可见行集合没有变化——列表没有换成目标项目的");
        // 直调清单当基准：agentId 从当前智能体拿；encodedName 优先用窗口里录到的那一次，
        // 窗口里没有（切换命中缓存、没发新读）时从 scan_projects 拿当前（目标）项目的 encoded_name
        const calls = await ctx.page.evaluate(() => window.__r5calls || []);
        const last = [...calls].reverse().find((c) => c.cmd === "list_sessions" && c.args && c.args.encodedName);
        const agentId = await ctx.app.chatAgentId();
        let encodedName = last ? last.args.encodedName : null;
        if (!encodedName) {
          const projects = await ctx.app.invoke("scan_projects").catch(() => []);
          const cur = await ctx.app.currentProjectName();
          const rec = (projects || []).find((p) => p.name === cur || (p.is_default_workspace && /默认空间|Default/.test(cur)));
          encodedName = rec?.encoded_name ?? null;
        }
        if (!agentId || !encodedName) throw new Error(`凑不出直调入参（agentId=${agentId}，encodedName=${encodedName}）`);
        const direct = await ctx.page.evaluate(
          ([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a),
          ["list_sessions", { agentId, encodedName }],
        );
        const targetIds = new Set(direct.map((s) => s.id));
        const beforeSet = new Set(rowsBefore);
        const idsAfter = await visibleRowIds(ctx);
        const notInTarget = idsAfter.filter((id) => !targetIds.has(id));
        if (notInTarget.length) {
          throw new Error(`列表换上后仍有 ${notInTarget.length} 行不属于目标项目（如 ${notInTarget[0]}）——旧清单没换干净`);
        }
        const carriedOver = idsAfter.filter((id) => beforeSet.has(id));
        await ctx.shot("R5-01-列表已换");
        return {
          目标项目: target,
          listSwapMs: m.listSwapMs,
          换上行数: idsAfter.length,
          与切换前重合的行: carriedOver.length,
          切换前行数: rowsBefore.length,
          直调清单行数: targetIds.size,
        };
      } finally {
        await switchBack(ctx, current).catch(() => {});
      }
    },
  },
  {
    id: "R5-02",
    name: "正文在列表换完之后才出现（先列表、后正文）",
    feature: "切换项目标签·先列表后正文（验收 #2·核心）",
    steps: "切到另一个固定标签，量「列表换」与「正文出」两个时刻，核 contentMs ≥ listSwapMs",
    expect: "正文出现的时刻不早于列表换上的时刻（正文等清单确认了再打开）",
    needs: "none",
    // 判别线：正文先于列表出现（旧实现的毛病）→ 会红
    run: async (ctx) => {
      const { current, pinned } = await pinnedTargets(ctx);
      const target = pinned[0];
      try {
        const m = await measureSwitch(ctx, target);
        if (m.listSwapMs === null) throw new Error("15s 内列表没有换（没法核先后顺序）");
        if (m.contentMs === null) throw new Error("15s 内正文没有出现（没法核先后顺序——目标项目里是不是没停在一条有正文的会话上？）");
        await ctx.shot("R5-02-先后顺序");
        if (m.contentMs < m.listSwapMs) {
          throw new Error(`正文（${m.contentMs}ms）早于列表（${m.listSwapMs}ms）出现——正文没等清单确认（需求5 ②）`);
        }
        return { 目标项目: target, listSwapMs: m.listSwapMs, contentMs: m.contentMs, 顺序: "先列表后正文" };
      } finally {
        await switchBack(ctx, current).catch(() => {});
      }
    },
  },
  {
    id: "R5-03",
    name: "一次切换只读一遍列表",
    feature: "切换项目标签·去重复读（验收 #3·核心）",
    steps: "清零探针 → 切到另一个固定标签 → 等正文出（读取落定）→ 数窗口内前端发起的 list_sessions 次数（新读恰好 1 次；目标清单已在本页缓存里时是 0 次不新读）；新构建再抓应用日志里同参数的 [pi-session] list_sessions 行数",
    expect: "前端 list_sessions 不多于一遍（1 = 新读一遍；0 = 切换命中缓存、没有新读——两者都满足「不重复读」）；多于 1 次才红。新构建的后端日志同参数恰好 1 行（新读那一次）",
    needs: "none",
    // 判别线：窗口里前端读了 2 遍（旧实现的毛病）→ 会红
    run: async (ctx) => {
      const { current, pinned } = await pinnedTargets(ctx);
      const target = pinned[0];
      try {
        const m = await measureSwitch(ctx, target);
        if (m.contentMs === null) throw new Error("15s 内正文没有出现（读取没落定，数次数没意义——目标项目里是不是没停在一条有正文的会话上？）");
        const log = backendLogLines(m.windowStart);
        const logListLines = log.lines.filter((l) => l.includes("list_sessions"));
        await ctx.shot("R5-03-读取计数");
        if (m.listInvokes > 1) {
          throw new Error(`一次切换前端发了 ${m.listInvokes} 次 list_sessions（应不多于 1 次——需求5 ③去重复读）`);
        }
        if (logListLines.length > 1) {
          throw new Error(`后端日志里同窗口有 ${logListLines.length} 行 list_sessions（应不超过 1 行）：${logListLines.join(" | ")}`);
        }
        return {
          目标项目: target,
          前端读取次数: m.listInvokes,
          读取口径: m.listInvokes === 1 ? "新读一遍" : "切换命中页内缓存、没有新读（不重复读同待）",
          后端日志行数: logListLines.length,
          后端日志: logListLines[0] || log.note,
        };
      } finally {
        await switchBack(ctx, current).catch(() => {});
      }
    },
  },
  {
    id: "R5-05",
    name: "切换过程中界面不卡死（标签能点、主线程有响应）",
    feature: "切换项目标签·不卡主线程（验收 #5）",
    steps: "切到另一个固定标签，在整个等待窗里每 60ms 量一次 evaluate 往返延迟，并核项目标签仍可点（切回原标签的点击能在 10s 内生效）",
    expect: "等待窗里 evaluate 延迟有上界（< 1000ms；主线程被全文解析占死时会到秒级）",
    needs: "none",
    // 判别线：等待窗里 evaluate 延迟 ≥ 1s（主线程被占死）→ 会红
    run: async (ctx) => {
      const { current, pinned } = await pinnedTargets(ctx);
      const target = pinned[0];
      try {
        const m = await measureSwitch(ctx, target, { responsiveProbe: true });
        const maxLatency = m.evalLatencyMax;
        await ctx.shot("R5-05-响应延迟");
        if (maxLatency === null) throw new Error("等待窗里没有量到任何 evaluate 往返（探针没跑起来）");
        if (maxLatency >= 1000) {
          throw new Error(`切换过程中主线程卡了：evaluate 往返最大 ${maxLatency}ms（阈值 1000ms）——列表读取不该占死界面`);
        }
        return { 目标项目: target, contentMs: m.contentMs, evaluate最大延迟ms: maxLatency };
      } finally {
        await switchBack(ctx, current).catch(() => {});
      }
    },
  },
  {
    id: "R5-06",
    name: "切换后落点不变（回到离开时正看的那个会话）",
    feature: "切换项目标签·落点（验收 #6）",
    steps: "在当前项目里打开一个会话记下会话头短 id → 切到另一个固定标签 → 切回 → 等正文出 → 核会话头短 id 还是离开时的那一个",
    expect: "切回后落在离开时正看的会话（落点逻辑不变，只是正文等了清单）",
    needs: "none",
    // 判别线：切回后停在别的会话 → 会红
    run: async (ctx) => {
      const { app } = ctx;
      const { current, pinned } = await pinnedTargets(ctx);
      const target = pinned[0];
      try {
        // 在当前项目里确定一个明确的落点：打开侧栏第一行（按关键词挑候选里文字最短的那行——
        // 标题前缀重复的会话行不止一行时按 title 精确匹配会炸，不是本用例要验的东西）
        const titles = await app.listSessionTitles(5);
        if (!titles.length) throw new Skip("当前项目侧栏没有会话行——先建一个会话再来");
        const head = await app.openSession({ keyword: titles[0].slice(0, 12) });
        const beforeId = head.id;
        await measureSwitch(ctx, target);
        await switchBack(ctx, current);
        // 等落定的会话头出现（正文出了才算落点落定）
        const deadline = Date.now() + 15000;
        let afterId = null;
        while (Date.now() < deadline) {
          const h = await headerId(ctx);
          if (h && h === beforeId && (await messageAreaHasContent(ctx))) {
            afterId = h;
            break;
          }
          await sleep(POLL_MS);
        }
        await ctx.shot("R5-06-落点");
        if (afterId !== beforeId) {
          throw new Error(`切回后落点变了：离开时是 ${beforeId}，回来是 ${afterId}（验收 #6 落点不变）`);
        }
        return { 离开时: beforeId, 回来: afterId, 落点: "一致" };
      } finally {
        await switchBack(ctx, current).catch(() => {});
      }
    },
  },
];
