// 渲染性能基准（动画运行时的帧稳定性度量）。
//
// 附着在带调试口的应用上（start.mjs 起的，或开发实例），在真实应用里量四个场景的帧间隔：
//   ① 稳态：开着一个会话什么都不做          ② 氛围光开：拨开外观页的「氛围光」之后，再量稳态和滚动
//   ③ 来回切主题：外观页上 浅色 ↔ 暗色 来回拨  ④ 消息区滚动：滚轮上下
// 判定线：和稳态比，中位帧差 < 0.3 毫秒；帧间隔超过 25 毫秒的帧 = 0。
// 加 --trace：再录一段「打开会话 + 滚动 + 切主题」的 Chrome trace，数主线程上超过 50 毫秒的长任务，
//   并把每段长任务拆开看时间花在脚本、排版还是别的地方。加 --trace-only 就只录这一段。
//
// 量的是主区最重的那个真实会话（逐个点开比主区元素数；带未读点的会话不点）。
// 会动到的设置：氛围光开关、配色（浅色 / 暗色 / 当前那张）、当前停在哪个会话、哪个智能体——收尾把前三样放回。
// --restore-agent：收尾切回哪个智能体（不给 = 切回脚本启动时那个；上一趟没跑完留下别的智能体时用）。
//
// 用法：node scripts/e2e/perf-bench.mjs [--out <目录>] [--project <项目路径片段>] [--agent <智能体id>] [--trace]
//   调试口默认 http://127.0.0.1:9222，换端口用环境变量 JISHU_CDP_URL。
import fs from "node:fs";
import path from "node:path";
import { open, DEFAULT_VIEWPORT } from "./lib-pw.mjs";

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const outDir = option("--out") || path.join("test-log", "perf-bench");
const projectHint = option("--project");
const agentId = option("--agent");
/** 收尾切回哪个智能体：不给 = 切回脚本启动时那个；上一趟没跑完、停在别的智能体上时用它点名。 */
const restoreAgent = option("--restore-agent");
const wantTrace = args.includes("--trace");
/** 只录长任务、跳过四个场景。 */
const traceOnly = args.includes("--trace-only");
const SCAN_LIMIT = 40;
/** 滚动类场景关 / 开各量几遍。 */
const ROUNDS = 3;
/** 判定线：中位帧差（毫秒）、掉帧线（毫秒）、长任务线（毫秒）。 */
const MEDIAN_TOLERANCE_MS = 0.3;
const DROPPED_FRAME_MS = 25;
const LONG_TASK_MS = 50;
fs.mkdirSync(outDir, { recursive: true });

const app = await open({ viewport: DEFAULT_VIEWPORT });
const { page, cdp, close, sleep } = app;

const onManage = () => page.locator("nav[data-settings-nav]").first().isVisible().catch(() => false);
const toWorkspace = async () => {
  if (await onManage()) await page.locator("[data-manage-back]").click();
  await page.locator("textarea").first().waitFor({ state: "visible", timeout: 20000 });
  await sleep(700);
};
const enterManage = async () => {
  await toWorkspace();
  await page.locator("[data-titlebar-left-full]").getByRole("button", { name: /^(设置|Settings)$/ }).click();
  await page.locator("nav[data-settings-nav]").first().waitFor({ state: "visible", timeout: 20000 });
  await sleep(900);
};
const manageTab = async (name) => {
  if (!(await onManage())) await enterManage();
  await page.locator("nav[data-settings-nav] button").filter({ hasText: name }).first().click();
  await sleep(1500);
};
const themeNow = () => page.evaluate(() => document.documentElement.getAttribute("data-theme") + " / " + (document.documentElement.getAttribute("data-jishu-theme") || "-"));
const activeCardName = () =>
  page.evaluate(() => {
    const card = [...document.querySelectorAll("button, div")].find(
      (el) => el.className.toString().split(/\s+/).includes("border-primary") && el.querySelector("span.text-sm.font-medium"),
    );
    return card ? (card.querySelector("span.text-sm.font-medium").textContent || "").trim() : null;
  });
const sidebarRows = () => page.locator(".chat-sidebar button.flex-col.items-start");
/** 主区此刻的规模。 */
const mainSize = () =>
  page.evaluate(() => {
    const scope = document.querySelector('[data-turn-scope="main"]');
    return scope ? { turns: scope.querySelectorAll("[data-turn-index]").length, rows: scope.querySelectorAll("[data-message-index]").length, elements: scope.querySelectorAll("*").length } : null;
  });
const openRow = async (index, expectElements) => {
  await toWorkspace();
  await sidebarRows().nth(index).click();
  let size = null;
  for (let k = 0; k < 12; k++) {
    await sleep(400);
    size = await mainSize();
    if (size && size.elements >= expectElements) break;
  }
  await sleep(1200);
  return size;
};
/** 逐个点开找主区最重的会话；带未读点的（点开等于已读）不点。 */
const findHeaviest = async () => {
  const count = Math.min(await sidebarRows().count(), SCAN_LIMIT);
  let best = null;
  for (let i = 0; i < count; i++) {
    const row = sidebarRows().nth(i);
    if (!(await row.isVisible().catch(() => false))) continue;
    if (await row.locator('[data-row-light="unread-done"], [data-row-light="unread-failed"]').count()) continue;
    await row.click({ timeout: 8000 }).catch(() => {});
    let size = null;
    let last = -1;
    for (let k = 0; k < 8; k++) {
      await sleep(350);
      size = await mainSize();
      const rowsNow = size ? size.rows : -1;
      if (rowsNow > 0 && rowsNow === last) break;
      last = rowsNow;
    }
    if (size && (!best || size.elements > best.size.elements)) best = { index: i, size };
  }
  return best;
};
/** 标题栏「+」清单里的项目；按路径片段切过去（斜杠按正斜杠比）。 */
const switchProject = async () => {
  if (!projectHint) return false;
  await page.locator("[data-tab-new]").click();
  await page.locator("[data-tab-new-menu]").waitFor({ state: "visible", timeout: 8000 });
  const item = await page
    .locator("[data-tab-new-project]")
    .evaluateAll(
      (nodes, hint) =>
        nodes
          .map((n) => ({ enc: n.getAttribute("data-tab-new-project"), path: (n.getAttribute("title") || "").split("\\").join("/") }))
          .find((entry) => entry.path.includes(hint)),
      projectHint,
    );
  await page.keyboard.press("Escape").catch(() => {});
  await sleep(400);
  if (!item) return false;
  await page.locator("[data-tab-new]").click();
  await page.locator("[data-tab-new-menu]").waitFor({ state: "visible", timeout: 8000 });
  await page.locator(`[data-tab-new-project="${item.enc}"]`).click();
  await page.locator("[data-tab-new-menu]").waitFor({ state: "detached", timeout: 8000 }).catch(() => {});
  await page.waitForSelector(".chat-sidebar", { timeout: 20000 });
  await sleep(1500);
  return true;
};
const switchAgent = async (id) => {
  await page.locator("[data-agent-switcher]").first().click();
  await page.locator(`[data-agent-switcher-option="${id}"]`).waitFor({ state: "visible", timeout: 8000 });
  await page.locator(`[data-agent-switcher-option="${id}"]`).click();
  await sleep(2500);
};
const ambientOn = () =>
  page.evaluate(() => {
    const control = document.querySelector("[data-ambient-light-switch]");
    return control ? control.getAttribute("aria-checked") === "true" : null;
  });
const setAmbient = async (on) => {
  await manageTab("外观");
  if ((await ambientOn()) !== on) {
    await page.locator("[data-ambient-light-switch]").click();
    await sleep(600);
  }
};
const pickTheme = async (name) => {
  await manageTab("外观");
  await page.getByRole("button", { name: new RegExp(name) }).first().click();
  await sleep(1200);
};

// ── 帧间隔：页面里每帧记一笔，这里算中位 / p95 / 最长 / 超线的帧数 ──
const startFrames = () =>
  page.evaluate((dropMs) => {
    window.__benchFrames = [];
    let last = performance.now();
    const tick = (now) => {
      window.__benchFrames.push({ t: now, d: now - last });
      last = now;
      window.__benchRaf = requestAnimationFrame(tick);
    };
    window.__benchDrop = dropMs;
    window.__benchRaf = requestAnimationFrame(tick);
  }, DROPPED_FRAME_MS);
const stopFrames = () =>
  page.evaluate((dropMs) => {
    cancelAnimationFrame(window.__benchRaf);
    const all = window.__benchFrames.slice(2).map((f) => +f.d.toFixed(2));
    const sorted = [...all].sort((a, b) => a - b);
    return {
      frames: all.length,
      median: sorted[sorted.length >> 1] ?? 0,
      p95: sorted[Math.floor(sorted.length * 0.95)] ?? 0,
      max: sorted[sorted.length - 1] ?? 0,
      over25: all.filter((d) => d > dropMs).length,
    };
  }, DROPPED_FRAME_MS);
/** 采样期间做一件事。 */
const measure = async (label, action) => {
  await startFrames();
  const started = Date.now();
  if (action) await action();
  else await sleep(3000);
  const result = await stopFrames();
  console.log(`  ${label.padEnd(14, "　")} 中位 ${result.median.toFixed(1)}  p95 ${result.p95.toFixed(1)}  最长 ${result.max.toFixed(1)}  超 ${DROPPED_FRAME_MS}ms ${result.over25} 帧（${result.frames} 帧，${((Date.now() - started) / 1000).toFixed(1)} 秒）`);
  return result;
};
const scrollWheel = async () => {
  const spot = await page.evaluate(() => {
    const panel = document.querySelector("[data-composer-panel]");
    const r = (panel || document.querySelector("textarea")).getBoundingClientRect();
    return { x: Math.round(r.right - 20), y: Math.round(r.top - 160) };
  });
  await page.mouse.move(spot.x, spot.y);
  await sleep(300);
  for (let i = 0; i < 25; i++) await page.mouse.wheel(0, -120);
  await sleep(400);
  for (let i = 0; i < 25; i++) await page.mouse.wheel(0, 120);
  await sleep(600);
};
const verdict = (name, result, baseline) => {
  const reasons = [];
  if (result.over25 > 0) reasons.push(`有 ${result.over25} 帧超过 ${DROPPED_FRAME_MS}ms`);
  if (result.median - baseline.median >= MEDIAN_TOLERANCE_MS) reasons.push(`中位比稳态多 ${(result.median - baseline.median).toFixed(1)}ms`);
  return reasons.length ? { name, ok: false, why: reasons.join("；") } : { name, ok: true, why: "" };
};
/** 几遍合成一份：中位取各遍中位的中位，p95 取最大的，超线帧数相加。 */
const summarize = (list) => {
  const medians = list.map((item) => item.median).sort((a, b) => a - b);
  return {
    rounds: list.length,
    median: medians[medians.length >> 1] ?? 0,
    p95: Math.max(...list.map((item) => item.p95)),
    max: Math.max(...list.map((item) => item.max)),
    over25: list.reduce((sum, item) => sum + item.over25, 0),
    frames: list.reduce((sum, item) => sum + item.frames, 0),
    each: list,
  };
};

// ── Chrome trace：数渲染进程主线程上超过 50 毫秒的长任务 ──
/** 和 trace 同一个时钟（系统启动以来的单调时间，微秒）：各阶段的分界点记在 trace 的时间轴上。 */
const monotonicUs = async () => {
  const { metrics } = await cdp.send("Performance.getMetrics");
  return Math.round(metrics.find((m) => m.name === "Timestamp").value * 1e6);
};
const recordTrace = async (action) => {
  const phases = [];
  const events = [];
  const collect = (event) => {
    if (event.value) for (const item of event.value) events.push(item);
  };
  cdp.on("Tracing.dataCollected", collect);
  const done = new Promise((resolve) => cdp.once("Tracing.tracingComplete", (event) => resolve(event)));
  await cdp.send("Performance.enable");
  await cdp.send("Tracing.start", { categories: "devtools.timeline,v8.execute,disabled-by-default-devtools.timeline", transferMode: "ReportEvents" });
  let finished;
  try {
    const mark = async (name) => phases.push({ name, at: await monotonicUs() });
    await mark("打开会话");
    await action(mark);
  } finally {
    await cdp.send("Tracing.end");
    finished = await done;
    cdp.off("Tracing.dataCollected", collect);
  }
  const mainThreads = new Set(
    events.filter((e) => e.ph === "M" && e.name === "thread_name" && e.args?.name === "CrRendererMain").map((e) => `${e.pid}:${e.tid}`),
  );
  const isMain = (e) => mainThreads.has(`${e.pid}:${e.tid}`);
  /** 一段长任务里，时间花在了哪：只数直接落在这段任务里的那一层事件（再往下的嵌套不重复数），按名字合计。 */
  const breakdownOf = (task) => {
    const inside = events
      .filter((e) => e.ph === "X" && e.name !== "RunTask" && isMain(e) && e.ts >= task.ts && e.ts + e.dur <= task.ts + task.dur)
      .sort((a, b) => a.ts - b.ts || b.dur - a.dur);
    const top = inside.filter((e, index) => !inside.slice(0, index).some((outer) => outer !== e && outer.ts <= e.ts && outer.ts + outer.dur >= e.ts + e.dur));
    const byName = {};
    for (const e of top) {
      const label = e.name === "FunctionCall" ? `脚本 ${e.args?.data?.functionName || "(匿名)"}@${(e.args?.data?.url || "").split("/").slice(-1)[0].slice(0, 40)}` : e.name;
      byName[label] = (byName[label] ?? 0) + e.dur / 1000;
    }
    return Object.entries(byName)
      .map(([name, ms]) => ({ name, ms: Math.round(ms) }))
      .sort((a, b) => b.ms - a.ms);
  };
  const longTasks = events
    .filter((e) => e.ph === "X" && e.name === "RunTask" && isMain(e) && e.dur > LONG_TASK_MS * 1000)
    .map((e) => {
      const phase = [...phases].reverse().find((p) => p.at <= e.ts)?.name ?? "（录制开始前）";
      return { ms: Math.round(e.dur / 1000), phase, spent: breakdownOf(e).slice(0, 5) };
    })
    .sort((a, b) => b.ms - a.ms);
  return { longTasks, phases, traceEvents: events.length, stream: finished?.stream ?? null };
};

const report = { startedAt: new Date().toISOString(), scenarios: {}, verdicts: [], issues: [] };
let startCard = null;
let startTheme = null;
let startAgent = null;
try {
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".chat-sidebar", { timeout: 40000 });
  await sleep(2500);
  await toWorkspace();
  startAgent = await page.locator("[data-agent-switcher]").first().getAttribute("data-agent-switcher").catch(() => null);
  // 先到外观页记下当前选的是哪张卡（收尾按名字切回），再回工作区
  await manageTab("外观");
  startTheme = await themeNow();
  startCard = await activeCardName();
  await toWorkspace();
  if (agentId && agentId !== startAgent) await switchAgent(agentId);
  await switchProject(projectHint);
  // 刚切过来会话清单还在读（侧栏先是 0 条）：等它出来、连续两次数一样再扫，最多 20 秒
  let lastCount = -1;
  let stable = 0;
  for (let k = 0; k < 40 && stable < 2; k++) {
    await sleep(500);
    const countNow = await sidebarRows().count();
    stable = countNow > 0 && countNow === lastCount ? stable + 1 : 0;
    lastCount = countNow;
  }
  const rowsVisible = lastCount;
  console.log(`智能体 ${startAgent} → ${await page.locator("[data-agent-switcher]").first().getAttribute("data-agent-switcher").catch(() => null)}｜侧栏会话行 ${rowsVisible} 条`);

  const heaviest = await findHeaviest();
  if (!heaviest) {
    const res = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(outDir, "没找到会话.png"), Buffer.from(res.data, "base64"));
    throw new Error(`侧栏里没有可点的会话（会话行 ${rowsVisible} 条）`);
  }
  const size = await openRow(heaviest.index, heaviest.size.elements);
  report.session = { sidebarIndex: heaviest.index, ...size };
  console.log(`会话：轮次行 ${size.turns}｜消息行 ${size.rows}｜主区元素 ${size.elements}`);

  // 四个场景。滚动类关 / 开氛围光来回各量几遍，看的是不是稳定。
  // 「第一次滚动」只报告、不判定：刚打开会话时附近几行才第一次排版，那几帧本来就长，和光效有没有开无关；
  // 判定用的滚动是先滚一遍热身之后再量的。（--trace-only：跳过这一段，只录长任务。）
  const idleScenario = { median: 0, over25: 0 };
  if (!traceOnly) {
  console.log(`四个场景（滚动类：关 / 开氛围光来回各 ${ROUNDS} 遍）：`);
  const rounds = { off: [], on: [] };
  await setAmbient(false);
  await openRow(heaviest.index, 0);
  const idle = await measure("稳态");
  report.scenarios.idle = idle;
  for (let round = 1; round <= ROUNDS; round++) {
    if (round > 1) {
      await setAmbient(false);
      await openRow(heaviest.index, 0);
    }
    if (round === 1) report.firstScrollOff = await measure("关·第一次滚动", scrollWheel);
    else await scrollWheel();
    rounds.off.push(await measure(`关·滚动 第${round}遍`, scrollWheel));
    await setAmbient(true);
    await openRow(heaviest.index, 0);
    if (round === 1) {
      report.scenarios.ambientIdle = await measure("氛围光开·稳态");
      report.firstScrollOn = await measure("开·第一次滚动", scrollWheel);
    } else {
      await scrollWheel();
    }
    rounds.on.push(await measure(`开·滚动 第${round}遍`, scrollWheel));
  }
  report.scenarios.scroll = summarize(rounds.off);
  report.scenarios.ambientScroll = summarize(rounds.on);
  // 来回切主题（在外观页上拨）
  await manageTab("外观");
  report.scenarios.themeSwitch = await measure("来回切主题", async () => {
    for (const name of ["浅色", "暗色", "浅色", "暗色"]) {
      await page.getByRole("button", { name: new RegExp(name) }).first().click();
      await sleep(700);
    }
  });

  for (const [name, key] of [
    ["消息区滚动", "scroll"],
    ["氛围光开·稳态", "ambientIdle"],
    ["氛围光开·滚动", "ambientScroll"],
    ["来回切主题", "themeSwitch"],
  ]) report.verdicts.push(verdict(name, report.scenarios[key], idle));
  console.log(`第一次滚动（只报告）：关着 ${report.firstScrollOff.over25} 帧超线（最长 ${report.firstScrollOff.max.toFixed(1)}）｜开着 ${report.firstScrollOn.over25} 帧（最长 ${report.firstScrollOn.max.toFixed(1)}）`);
  } else {
    await setAmbient(false);
    await openRow(heaviest.index, 0);
  }

  if (wantTrace) {
    console.log(`trace（打开会话 + 滚动 + 切主题，数主线程上超过 ${LONG_TASK_MS}ms 的长任务）：`);
    await toWorkspace();
    const trace = await recordTrace(async (mark) => {
      // 从别的会话点回最重的那个 = 打开
      const other = heaviest.index === 0 ? 1 : 0;
      if ((await sidebarRows().count()) > other) {
        await sidebarRows().nth(other).click().catch(() => {});
        await sleep(1500);
      }
      await openRow(heaviest.index, 0);
      await sleep(2500);
      await mark("滚动");
      await scrollWheel();
      await mark("切主题");
      await manageTab("外观");
      await page.getByRole("button", { name: new RegExp("浅色") }).first().click();
      await sleep(1500);
      await page.getByRole("button", { name: new RegExp("暗色") }).first().click();
      await sleep(1500);
      await mark("结束");
    });
    report.trace = { longTasks: trace.longTasks.length, longestMs: trace.longTasks[0]?.ms ?? 0, byPhase: trace.longTasks, phases: trace.phases };
    const byPhase = {};
    for (const task of trace.longTasks) byPhase[task.phase] = (byPhase[task.phase] ?? 0) + 1;
    console.log(`  长任务 ${trace.longTasks.length} 个（最长 ${report.trace.longestMs}ms）${Object.keys(byPhase).length ? "：" + Object.entries(byPhase).map(([p, n]) => `${p} ${n} 个` ).join("、") : ""}`);
    // 每段长任务里时间花在了哪（最长的几段）
    for (const task of trace.longTasks.slice(0, 6)) {
      console.log(`    ${task.phase} ${task.ms}ms：${task.spent.map((s) => `${s.name} ${s.ms}`).join("｜")}`);
    }
    report.verdicts.push({ name: "长任务", ok: trace.longTasks.length === 0, why: trace.longTasks.length ? `${trace.longTasks.length} 个超过 ${LONG_TASK_MS}ms` : "" });
  }
} catch (e) {
  report.issues.push(String(e?.stack || e).slice(0, 900));
} finally {
  // 放回：氛围光关（没设置过就是关）、配色切回原来那张、智能体切回
  try {
    await setAmbient(false);
  } catch (e) {
    report.issues.push("氛围光拨回关失败：" + String(e?.message || e).slice(0, 200));
  }
  try {
    if (startCard) await pickTheme(startCard);
    report.restoredTheme = await themeNow();
    report.restored = report.restoredTheme === startTheme;
  } catch (e) {
    report.issues.push("切回原来的配色失败：" + String(e?.message || e).slice(0, 200));
  }
  try {
    // 先回工作区：智能体切换器只在工作区页面上
    await toWorkspace();
    const agentTarget = restoreAgent || startAgent;
    const agentNow = await page.locator("[data-agent-switcher]").first().getAttribute("data-agent-switcher").catch(() => null);
    if (agentTarget && agentNow !== agentTarget) await switchAgent(agentTarget);
    report.restoredAgent = await page.locator("[data-agent-switcher]").first().getAttribute("data-agent-switcher").catch(() => null);
  } catch (e) {
    report.issues.push("收尾回工作区 / 切回智能体失败：" + String(e?.message || e).slice(0, 200));
  }
  report.errors = app.errors.slice(0, 20);
  report.ok = report.issues.length === 0 && report.verdicts.every((v) => v.ok);
  fs.writeFileSync(path.join(outDir, "perf-bench.json"), JSON.stringify(report, null, 1), "utf8");
  console.log("判定：" + report.verdicts.map((v) => `${v.name} ${v.ok ? "过" : "不过（" + v.why + "）"}`).join("｜"));
  console.log(JSON.stringify({ issues: report.issues, errors: report.errors.length, restored: report.restored, ok: report.ok, out: path.join(outDir, "perf-bench.json") }, null, 2));
  await close();
  process.exit(report.ok ? 0 : 1);
}
