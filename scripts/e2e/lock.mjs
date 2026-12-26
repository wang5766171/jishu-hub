#!/usr/bin/env node
/**
 * lock.mjs —— 测试运行器的实例锁
 *
 * 同一个实例同一时间只允许一个测试运行器在驱动：两个运行器同时附着，就在同一个窗口里互相打断。
 * 锁按「实例」算：锁文件放在 <仓库>/scripts/e2e/results/ 下，按调试口命名（runner-<调试口>.lock），
 * 内容是拿锁进程的进程号、开始时间与本次运行的令牌。
 *
 * 规则：
 * - run.mjs（场景包模式）启动时先拿锁；拿不到就报「这个实例上已经有一个测试在跑（几点开始的）」，
 *   立刻退出（退出码 2）——不排队、不等待。
 * - 按测试计划跑（run.mjs --plan … --run）在整个计划开始时拿一把锁、传令牌给每个场景包子进程
 *   （环境变量 JISHU_E2E_LOCK_TOKEN）：子进程见到自己的令牌就继承持锁，组与组之间不松手。
 * - 持锁的进程不在了，锁作废（进程号已死就不算数）——下一个运行器直接接手。
 *
 * 自测（不连应用）：node scripts/e2e/lock.mjs --selftest
 * 退出码：自测全过 0，有失败 1。
 */
import fs from "node:fs";
import path from "node:path";
import { safeRemoveSync } from "../lib/safe-delete.mjs";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, "..", "..");

/** 调试口从 CDP 端点里取（环境变量 JISHU_CDP_URL 可覆盖，没设就是 9222）。 */
export function cdpPortOf(endpoint = process.env.JISHU_CDP_URL || "http://127.0.0.1:9222") {
  return Number((String(endpoint).match(/:(\d+)\/?$/) || [])[1] || 9222);
}

/** 锁文件路径：按调试口命名，放在 results/ 下（不入库）。 */
export function lockPathFor(cdpPort, root = ROOT) {
  return path.join(root, "scripts", "e2e", "results", `runner-${Number(cdpPort)}.lock`);
}

export function readLock(lockPath) {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (raw && Number.isInteger(raw.pid)) return raw;
  } catch {
    /* 读不出来（没有 / 半截 JSON）＝没有锁 */
  }
  return null;
}

/** 进程号还在不在（Windows：tasklist 按进程号筛；查不到＝不在了）。 */
export function pidAlive(pid) {
  return new Promise((resolve) => {
    execFile(
      "tasklist",
      ["/FI", `PID eq ${Number(pid)}`, "/NH", "/FO", "CSV"],
      { windowsHide: true, timeout: 15000 },
      (err, stdout) => {
        if (err) return resolve(false);
        resolve(String(stdout || "").includes(`"${Number(pid)}"`));
      },
    );
  });
}

/**
 * 拿锁。拿不到返回 { ok: false, holder }——holder 里带着是谁（进程号）、几点开始的；
 * 拿到返回 { ok: true, path, info, inherited, release }。
 * - 锁文件里记的进程号还活着、令牌又不是自己这次的 → 拒绝；
 * - 进程号已死（或文件读不出来）→ 锁作废，直接接手；
 * - 环境变量 JISHU_E2E_LOCK_TOKEN 与锁里的令牌一致 → 按计划跑的父进程已持锁，继承、不重写。
 */
export async function acquireInstanceLock({ cdpPort = cdpPortOf(), root = ROOT, token = "", label = "" } = {}) {
  const lockPath = lockPathFor(cdpPort, root);
  const mine = token || `runner-${process.pid}-${Date.now()}`;
  const existing = readLock(lockPath);
  const inheritedToken = String(process.env.JISHU_E2E_LOCK_TOKEN || "");
  if (existing && inheritedToken && existing.token === inheritedToken) {
    return {
      ok: true,
      path: lockPath,
      info: existing,
      inherited: true,
      release: async () => {}, // 锁是父进程（按计划跑）的，子进程不释放
    };
  }
  if (existing && (await pidAlive(existing.pid))) {
    return { ok: false, path: lockPath, holder: existing };
  }
  const info = { pid: process.pid, startedAt: new Date().toISOString(), token: mine, label: label || "" };
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(lockPath, JSON.stringify(info, null, 2));
  return {
    ok: true,
    path: lockPath,
    info,
    inherited: false,
    release: async () => {
      try {
        const cur = readLock(lockPath);
        if (cur && cur.token === mine) fs.rmSync(lockPath, { force: true });
      } catch {
        /* 释放失败不算失败：锁会随进程死亡作废 */
      }
    },
  };
}

/** 拒绝时要报的那句话（含是谁、几点开始的）。 */
export function lockHeldMessage(holder, lockPath) {
  const at = holder?.startedAt ? new Date(holder.startedAt).toLocaleString("zh-CN", { hour12: false }) : "未知时间";
  return `这个实例上已经有一个测试在跑（${at} 开始，进程号 ${holder?.pid ?? "?"}）：${lockPath}\n等它跑完再起；确认没有在跑的（锁是残的但进程号被别的程序占了）可以删掉锁文件后重试。`;
}

/** 自测：拿锁 → 再拿被拒 → 死进程号的锁作废可接手 → 令牌继承。不连应用。 */
export async function selftest() {
  const os = await import("node:os");
  const results = [];
  const check = (name, ok, detail = "") => {
    results.push({ name, ok });
    console.log(`${ok ? "✓" : "✗"} ${name}${detail ? `：${detail}` : ""}`);
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jishu-lock-selftest-"));
  try {
    // ① 空目录第一次拿锁：拿到
    const first = await acquireInstanceLock({ cdpPort: 9999, root });
    check("空目录第一次拿锁", first.ok === true && !first.inherited);
    // ② 别的令牌再拿：拒绝，报出是谁、几点开始的
    const second = await acquireInstanceLock({ cdpPort: 9999, root, token: "someone-else" });
    check(
      "第二个运行器被拒",
      second.ok === false && Number.isInteger(second.holder?.pid),
      second.ok === false ? `${second.holder?.startedAt} 进程号 ${second.holder?.pid}` : "居然拿到了",
    );
    // ③ 同令牌（模拟按计划跑的子进程）：继承、不重写
    process.env.JISHU_E2E_LOCK_TOKEN = first.info.token;
    const child = await acquireInstanceLock({ cdpPort: 9999, root, token: "child" });
    check("同令牌的子进程继承持锁", child.ok === true && child.inherited === true);
    delete process.env.JISHU_E2E_LOCK_TOKEN;
    // ④ 释放（令牌对得上才删）
    await first.release();
    check("释放后锁文件没了", !fs.existsSync(first.path));
    // ⑤ 死进程号的残锁：作废、直接接手
    const dead = { pid: 4194303, startedAt: new Date(Date.now() - 3600_000).toISOString(), token: "dead-run" };
    fs.mkdirSync(path.dirname(first.path), { recursive: true });
    fs.writeFileSync(first.path, JSON.stringify(dead, null, 2));
    const takeover = await acquireInstanceLock({ cdpPort: 9999, root, token: "next-runner" });
    check("死进程号的残锁作废、可接手", takeover.ok === true && takeover.info.pid === process.pid);
    await takeover.release();
    // ⑥ 半截 JSON 当没有锁
    fs.writeFileSync(first.path, "{oops");
    const broken = await acquireInstanceLock({ cdpPort: 9999, root, token: "after-broken" });
    check("读不出来的锁文件当没有锁", broken.ok === true);
    await broken.release();
  } finally {
    safeRemoveSync(root, { roots: [os.tmpdir()], origin: "e2e 锁自测临时目录", permanent: true });
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n自测：${results.length - failed}/${results.length} 过`);
  return failed ? 1 : 0;
}

const invokedAsScript = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (invokedAsScript) {
  const args = process.argv.slice(2);
  if (args.includes("--selftest")) {
    selftest().then((code) => process.exit(code), (e) => {
      console.error(e);
      process.exit(1);
    });
  } else {
    console.log("用法：node scripts/e2e/lock.mjs --selftest（运行器的实例锁自测；锁由 run.mjs / plan.mjs 在跑测试时自动拿）");
    process.exit(0);
  }
}
