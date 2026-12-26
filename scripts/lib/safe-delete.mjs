#!/usr/bin/env node
/**
 * 删除安全基线（v0.10.3 需求32）—— scripts 侧的封装：和 Rust `src-tauri/src/safe_delete.rs` 同一套规矩。
 *
 * 用户原话（2026-12-26）：「两个根子要修，这没问题，但是你的结论不对，你不应该基于我现在目录情况去设计逻辑，
 * 你应该设计成通用的安全基线：1、比如删除阈值（删除文件到多少量级：数量、大小）拦截 2、比如删除权限范围，
 * 只能删除自己项目目录的内容，不能删除 链接 / junction 的内容 3、比如删除默认删除到回收站」。
 *
 * 四条：
 * - 范围：每个路径 realpath 之后必须落在调用方**显式声明**的允许根（`roots`，绝对路径）里；根之外、`..`、相对路径、
 *   UNC、路径本身 / 根本身是链接 → 拒绝。遍历用 lstat：链接（符号链接 / 目录联接）只删链接本身、绝不进入目标。
 *   不给根的调用直接抛。
 * - 阈值：删前干算文件数 / 字节数 / 深度，超过阈值（默认 5000 个文件 / 512 MiB / 深 64，可用 `limits` 显式放宽并在审计里
 *   记）→ 不删、回 `needs_review`（脚本没有用户可问，等人工处理）。
 * - 去向：默认回收站（Windows：PowerShell 调 Microsoft.VisualBasic 的 FileSystem.DeleteDirectory/DeleteFile，
 *   SendToRecycleBin）；不可用 / 失败 → 移到 hub 数据目录的 `trash/<日期>/`（保留 14 天，`cleanupExpiredTrash` 清）；
 *   永久删除只给 `permanent: true` 的显式 opt-in（hub 自己可再生的暂存 / 产物），照样过阈值检查。
 * - 审计：每次一行（stdout 一行 JSON：路径 / 条目 / 字节 / 去向 / 发起方 / 耗时 / 结果）。
 *
 * 用法（模块）：
 *   import { safeDelete, safeDeleteSync, planDelete, cleanupExpiredTrash } from "../lib/safe-delete.mjs";
 *   const out = await safeDelete(dir, { roots: [os.tmpdir()], origin: "e2e 清池" });        // → { result, went_to, ... }
 *   const out = safeDeleteSync(stage, { roots: [os.tmpdir()], origin: "pack-pi 暂存", permanent: true });
 * 用法（命令行）：
 *   node scripts/lib/safe-delete.mjs --root <绝对路径> [--root …] --origin "<谁删的>" [--permanent] [--limits files=20000,bytes=536870912,depth=64] <路径>…
 * 退出码：0 = 全部处理完（删了 / 本来就不在）；2 = 有超阈值没删的；3 = 有被拒绝的。
 *
 * 读源码守卫（scripts/guard/checks/unsafe-delete.mjs）钉住：scripts 里除了这个文件没人直接 rmSync recursive /
 * rm -rf / Remove-Item -Recurse / rimraf / rmdir /s。
 */
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** 阈值默认值（与 Rust 侧同一组数；代定见决策清单 E(需求32)-1）。 */
export const DEFAULT_LIMITS = Object.freeze({ files: 5000, bytes: 512 * 1024 * 1024, depth: 64 });
/** 干算最多数到这么多条就停（数字按「≥」报）。 */
const MEASURE_CAP = 200_000;
const IS_WINDOWS = process.platform === "win32";

export class DeleteRejected extends Error {
  constructor(reason, detail) {
    super(`${reason}：${detail}`);
    this.name = "DeleteRejected";
    this.reason = reason;
    this.detail = detail;
  }
}

/** hub 数据目录：脚本跑在开发机上时和后端同一口径（JISHU_HUB_HOME 优先，否则 ~/.jishu-hub）。 */
export function hubHome() {
  const env = (process.env.JISHU_HUB_HOME ?? "").trim();
  return env.length > 0 ? env : path.join(os.homedir(), ".jishu-hub");
}

export function hubTrashRoot() {
  return path.join(hubHome(), "trash");
}

function nowMs() {
  return Date.now();
}

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function formatBytes(bytes) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = Number(bytes) || 0;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u += 1;
  }
  return u === 0 ? `${bytes} B` : `${v.toFixed(1)} ${units[u]}`;
}

function isUnc(p) {
  return /^[\\/]{2}[^\\/]+[\\/]/.test(p);
}

function hasParentDir(p) {
  return p.split(/[\\/]/).includes("..");
}

function samePath(a, b) {
  const norm = (x) => path.resolve(x).replace(/[\\/]+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

/** 范围检查：返回解析后的真实路径；不在了 → null；越界 → 抛 DeleteRejected。 */
function checkScope(target, roots) {
  if (!Array.isArray(roots) || roots.length === 0) {
    throw new DeleteRejected("no_roots", `${target} —— 没给允许根，脚本删东西必须声明只能删哪里的`);
  }
  for (const root of roots) {
    if (!path.isAbsolute(root)) throw new DeleteRejected("root_not_absolute", `根 ${root} 不是绝对路径`);
    if (hasParentDir(root)) throw new DeleteRejected("parent_dir", `根 ${root} 带 ..`);
    if (isUnc(root)) throw new DeleteRejected("unc", `根 ${root} 是 UNC 路径`);
    let st;
    try {
      st = fs.lstatSync(root);
    } catch (e) {
      if (e.code === "ENOENT") throw new DeleteRejected("root_missing", `根 ${root} 不存在`);
      throw new DeleteRejected("unreadable", `根 ${root} 读不出来：${e.message}`);
    }
    if (st.isSymbolicLink()) throw new DeleteRejected("root_is_link", `根 ${root} 本身是链接`);
    const real = fs.realpathSync(root);
    if (path.parse(real).root === real) throw new DeleteRejected("root_too_broad", `根 ${root} 是整个盘`);
    if (samePath(real, os.homedir())) throw new DeleteRejected("root_too_broad", `根 ${root} 是用户主目录——要指名到子目录`);
  }
  if (!path.isAbsolute(target)) throw new DeleteRejected("relative", `${target} 是相对路径`);
  if (hasParentDir(target)) throw new DeleteRejected("parent_dir", `${target} 带 ..`);
  if (isUnc(target)) throw new DeleteRejected("unc", `${target} 是 UNC 路径`);
  let st;
  try {
    st = fs.lstatSync(target);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw new DeleteRejected("unreadable", `${target} 读不出来：${e.message}`);
  }
  if (st.isSymbolicLink()) throw new DeleteRejected("is_link", `${target} 本身是链接——不删链接指向的东西`);
  const real = fs.realpathSync(target);
  const realRoots = roots.map((r) => fs.realpathSync(r));
  if (!realRoots.some((r) => samePath(real, r) || real.startsWith(r.endsWith(path.sep) ? r : r + path.sep))) {
    throw new DeleteRejected(
      "outside_roots",
      `${target} 的真实位置 ${real} 不在允许的根里（${roots.join("、")}）`,
    );
  }
  return real;
}

/** 干算：文件数 / 字节数 / 深度 / 链接数。链接只计数不进入。 */
export function planDelete(target, limits = DEFAULT_LIMITS) {
  const plan = { path: target, files: 0, bytes: 0, dirs: 0, links: 0, depth: 0, unreadable: 0, truncated: false };
  const top = fs.lstatSync(target);
  if (top.isSymbolicLink()) {
    plan.links = 1;
    return plan;
  }
  if (!top.isDirectory()) {
    plan.files = 1;
    plan.bytes = top.size;
    return plan;
  }
  plan.dirs = 1;
  const stack = [[target, 0]];
  let counted = 0;
  while (stack.length > 0) {
    const [dir, depth] = stack.pop();
    plan.depth = Math.max(plan.depth, depth);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      plan.unreadable += 1;
      continue;
    }
    for (const entry of entries) {
      counted += 1;
      if (counted > MEASURE_CAP) {
        plan.truncated = true;
        return plan;
      }
      const p = path.join(dir, entry.name);
      let st;
      try {
        st = fs.lstatSync(p);
      } catch {
        plan.unreadable += 1;
        continue;
      }
      if (st.isSymbolicLink()) plan.links += 1;
      else if (st.isDirectory()) {
        plan.dirs += 1;
        if (depth + 1 <= limits.depth) stack.push([p, depth + 1]);
        else plan.depth = Math.max(plan.depth, depth + 1);
      } else {
        plan.files += 1;
        plan.bytes += st.size;
      }
    }
  }
  return plan;
}

export function exceededBy(plan, limits = DEFAULT_LIMITS) {
  const over = [];
  if (plan.files > limits.files) over.push(`文件 ${plan.files} > ${limits.files}`);
  if (plan.bytes > limits.bytes) over.push(`大小 ${formatBytes(plan.bytes)} > ${formatBytes(limits.bytes)}`);
  if (plan.depth > limits.depth) over.push(`深度 ${plan.depth} > ${limits.depth}`);
  return over.length === 0 ? null : over.join("、");
}

/** 把树里的链接摘掉（只删链接本身）。返回摘了几个。 */
function stripLinks(real) {
  let removed = 0;
  if (!fs.lstatSync(real).isDirectory()) return 0;
  const stack = [real];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) {
        removeLink(p);
        removed += 1;
      } else if (st.isDirectory()) {
        stack.push(p);
      }
    }
  }
  return removed;
}

function removeLink(p) {
  try {
    fs.rmdirSync(p); // 目录联接 / 目录符号链接：RemoveDirectory 只摘链接
  } catch {
    fs.unlinkSync(p);
  }
}

/**
 * 只删链接本身（符号链接 / 目录联接）——给「把链接换成实体拷贝」这类明知自己在干嘛的脚本用（pack-pi 解引用）。
 * 不是链接 → 抛；这是删链接的唯一合法入口，别再写 rmSync(recursive) 去删链接。
 */
export function removeLinkEntry(p) {
  const st = fs.lstatSync(p);
  if (!st.isSymbolicLink()) throw new Error(p + " 不是链接——removeLinkEntry 只删链接本身");
  removeLink(p);
}



/** 永久删（链接不进入）：先摘链接，再 rmSync recursive（Node 的 rm 对链接也是只删链接本身）。 */
function removePermanently(real) {
  stripLinks(real);
  fs.rmSync(real, { recursive: true, force: true });
}

function isCrossDevice(e) {
  return e && (e.code === "EXDEV" || e.code === "EPERM" || e.errno === -17 || e.errno === 17);
}

/** 移进 hub 回收目录（同卷 rename，跨卷复制后删原件）。返回落点。 */
function moveToTrash(real, original) {
  const dir = path.join(hubTrashRoot(), today());
  fs.mkdirSync(dir, { recursive: true });
  const name = path.basename(real) || "item";
  let dest = path.join(dir, name);
  for (let n = 1; fs.existsSync(dest); n += 1) dest = path.join(dir, `${name}--${n}`);
  try {
    fs.renameSync(real, dest);
  } catch (e) {
    if (!isCrossDevice(e)) throw e;
    copyTree(real, dest);
    removePermanently(real);
  }
  try {
    fs.appendFileSync(
      path.join(dir, "manifest.jsonl"),
      JSON.stringify({ at: nowMs(), from: original, to: dest, origin: "script" }) + "\n",
    );
  } catch {
    /* 清单写不进去不影响删除本身 */
  }
  return dest;
}

function copyTree(from, to) {
  const st = fs.lstatSync(from);
  if (st.isSymbolicLink()) return; // 链接不进回收目录
  if (!st.isDirectory()) {
    fs.copyFileSync(from, to);
    return;
  }
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) copyTree(path.join(from, entry.name), path.join(to, entry.name));
}

/** 回收站（Windows）：PowerShell + Microsoft.VisualBasic。其它平台 / 没装 PowerShell → 回 null 让调用方走 trash。 */
const RECYCLE_PS = `
Add-Type -AssemblyName Microsoft.VisualBasic
$p = $args[0]
if (Test-Path -LiteralPath $p -PathType Container) {
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin', 'ThrowException')
} elseif (Test-Path -LiteralPath $p) {
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin', 'ThrowException')
}
`;
function recycleBinAvailable() {
  return IS_WINDOWS && !((process.env.JISHU_SAFE_DELETE_NO_RECYCLE ?? "").trim().length > 0);
}
function psArgs() {
  return ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", RECYCLE_PS];
}
async function recycleAsync(real) {
  const bin = process.env.JISHU_SAFE_DELETE_POWERSHELL || "powershell.exe";
  await execFileAsync(bin, [...psArgs(), real], { windowsHide: true });
  if (fs.existsSync(real)) throw new Error("回收站没收下（路径还在）");
}
function recycleSync(real) {
  const bin = process.env.JISHU_SAFE_DELETE_POWERSHELL || "powershell.exe";
  execFileSync(bin, [...psArgs(), real], { windowsHide: true, stdio: "ignore" });
  if (fs.existsSync(real)) throw new Error("回收站没收下（路径还在）");
}

/** 读 hub 设置里的阈值（state.json → safe_delete）；读不到用默认值。 */
function limitsFromSettings() {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(hubHome(), "state.json"), "utf8"));
    const s = state.safe_delete ?? {};
    return {
      files: s.max_files ?? DEFAULT_LIMITS.files,
      bytes: s.max_bytes ?? DEFAULT_LIMITS.bytes,
      depth: s.max_depth ?? DEFAULT_LIMITS.depth,
    };
  } catch {
    return { ...DEFAULT_LIMITS };
  }
}

function normalizeLimits(limits) {
  const base = limits ?? limitsFromSettings();
  return { ...DEFAULT_LIMITS, ...Object.fromEntries(Object.entries(base).filter(([, v]) => v != null)) };
}

/**
 * 删一个路径（同步版）：范围 → 干算 / 阈值 → 去向 → 审计一行。
 * @param {string} target
 * @param {{ roots: string[], origin?: string, permanent?: boolean, limits?: Partial<typeof DEFAULT_LIMITS>, confirmed?: boolean, quiet?: boolean }} opts
 * @returns {{ result: "deleted"|"not_found"|"needs_review"|"rejected", went_to?: "recycle_bin"|"trash"|"permanent", path: string, plan?: object, trash_path?: string, reason?: string, detail?: string, elapsed_ms: number }}
 */
export function safeDeleteSync(target, opts) {
  const started = Date.now();
  const roots = opts?.roots;
  const origin = opts?.origin ?? "脚本";
  const limits = normalizeLimits(opts?.limits);
  const out = { path: target, origin };
  try {
    const real = checkScope(target, roots);
    if (real === null) {
      Object.assign(out, { result: "not_found" });
    } else {
      const plan = planDelete(real, limits);
      out.plan = plan;
      const over = exceededBy(plan, limits);
      if (over && !opts?.confirmed) {
        Object.assign(out, { result: "needs_review", reason: "over_threshold", detail: `${over}；没有自动删（脚本没有用户可问）——确认没问题就带 confirmed 再删，或调 limits` });
      } else {
        let wentTo;
        let trashPath;
        if (opts?.permanent) {
          removePermanently(real);
          wentTo = "permanent";
        } else {
          stripLinks(real);
          let recycled = false;
          if (recycleBinAvailable()) {
            try {
              recycleSync(real);
              recycled = true;
            } catch (e) {
              process.stderr.write(`[safe-delete] 回收站收不了 ${real}（${e.message}），改走 hub 回收目录\n`);
            }
          }
          if (recycled) {
            wentTo = "recycle_bin";
          } else {
            trashPath = moveToTrash(real, target);
            wentTo = "trash";
          }
        }
        Object.assign(out, { result: "deleted", went_to: wentTo, trash_path: trashPath });
      }
    }
  } catch (e) {
    if (e instanceof DeleteRejected) Object.assign(out, { result: "rejected", reason: e.reason, detail: e.detail });
    else Object.assign(out, { result: "rejected", reason: "io_error", detail: e.message });
  }
  out.elapsed_ms = Date.now() - started;
  if (!opts?.quiet) process.stdout.write(`${JSON.stringify({ tag: "[safe-delete]", at: nowMs(), ...out })}\n`);
  return out;
}

/** 异步版：回收站那一步起 PowerShell 不阻塞事件循环；其余同 safeDeleteSync。 */
export async function safeDelete(target, opts) {
  const started = Date.now();
  const roots = opts?.roots;
  const origin = opts?.origin ?? "脚本";
  const limits = normalizeLimits(opts?.limits);
  const out = { path: target, origin };
  try {
    const real = checkScope(target, roots);
    if (real === null) {
      Object.assign(out, { result: "not_found" });
    } else {
      const plan = planDelete(real, limits);
      out.plan = plan;
      const over = exceededBy(plan, limits);
      if (over && !opts?.confirmed) {
        Object.assign(out, { result: "needs_review", reason: "over_threshold", detail: `${over}；没有自动删（脚本没有用户可问）——确认没问题就带 confirmed 再删，或调 limits` });
      } else {
        let wentTo;
        let trashPath;
        if (opts?.permanent) {
          removePermanently(real);
          wentTo = "permanent";
        } else {
          stripLinks(real);
          let recycled = false;
          if (recycleBinAvailable()) {
            try {
              await recycleAsync(real);
              recycled = true;
            } catch (e) {
              process.stderr.write(`[safe-delete] 回收站收不了 ${real}（${e.message}），改走 hub 回收目录\n`);
            }
          }
          if (recycled) {
            wentTo = "recycle_bin";
          } else {
            trashPath = moveToTrash(real, target);
            wentTo = "trash";
          }
        }
        Object.assign(out, { result: "deleted", went_to: wentTo, trash_path: trashPath });
      }
    }
  } catch (e) {
    if (e instanceof DeleteRejected) Object.assign(out, { result: "rejected", reason: e.reason, detail: e.detail });
    else Object.assign(out, { result: "rejected", reason: "io_error", detail: e.message });
  }
  out.elapsed_ms = Date.now() - started;
  if (!opts?.quiet) process.stdout.write(`${JSON.stringify({ tag: "[safe-delete]", at: nowMs(), ...out })}\n`);
  return out;
}

/**
 * 「我自己根下的一个子目录（或文件），删掉」——删不成（超阈值 / 越界）直接抛，脚本别带着半截状态往下走。
 * `permanent: true` 只给 hub 自己可再生的暂存 / 产物用（显式 opt-in，照样过阈值）。
 * @returns {"deleted"|"not_found"}
 */
export function safeRemoveSync(target, opts) {
  const out = safeDeleteSync(target, { ...opts, quiet: true });
  report(out);
  if (out.result === "rejected" || out.result === "needs_review") {
    throw new Error(`[safe-delete] 没删掉 ${target}：${out.detail}`);
  }
  return out.result;
}
export async function safeRemove(target, opts) {
  const out = await safeDelete(target, { ...opts, quiet: true });
  report(out);
  if (out.result === "rejected" || out.result === "needs_review") {
    throw new Error(`[safe-delete] 没删掉 ${target}：${out.detail}`);
  }
  return out.result;
}
function report(out) {
  process.stdout.write(`${JSON.stringify({ tag: "[safe-delete]", at: nowMs(), ...out })}\n`);
}

/**
 * 清掉过期的 hub 回收目录（`trash/<YYYY-MM-DD>/`，早于 keepDays 天的整个移除；trash 是我们自己的地盘，这里是永久删）。
 * @returns {number} 移掉的目录数
 */
export function cleanupExpiredTrash({ keepDays = 14, now = new Date() } = {}) {
  const root = hubTrashRoot();
  let removed = 0;
  let days = [];
  try {
    days = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return 0;
  }
  const todayMs = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  for (const day of days) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day.name)) continue;
    const ageDays = Math.round((todayMs - Date.parse(`${day.name}T00:00:00Z`)) / 86_400_000);
    if (ageDays < 0 || ageDays <= keepDays) continue;
    const full = path.join(root, day.name);
    removePermanently(full);
    removed += 1;
  }
  if (removed > 0) process.stdout.write(`[safe-delete] 清掉 ${removed} 个过期回收目录（保留 ${keepDays} 天）\n`);
  return removed;
}

// ─── 命令行 ───────────────────────────────────────────────────────────────────
function parseCli(argv) {
  const roots = [];
  let origin = "脚本（命令行）";
  let permanent = false;
  let confirmed = false;
  let limits;
  const paths = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--root") roots.push(path.resolve(argv[++i]));
    else if (a === "--origin") origin = argv[++i];
    else if (a === "--permanent") permanent = true;
    else if (a === "--yes") confirmed = true;
    else if (a === "--limits") {
      limits = {};
      for (const kv of argv[++i].split(",")) {
        const [k, v] = kv.split("=");
        if (k in DEFAULT_LIMITS) limits[k] = Number(v);
      }
    } else paths.push(path.resolve(a));
  }
  return { roots, origin, permanent, confirmed, limits, paths };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cli = parseCli(process.argv.slice(2));
  if (cli.paths.length === 0 || cli.roots.length === 0) {
    process.stderr.write("用法：node scripts/lib/safe-delete.mjs --root <绝对路径> [--root …] --origin <谁删的> [--permanent] [--yes] [--limits files=…,bytes=…,depth=…] <路径>…\n");
    process.exit(1);
  }
  let code = 0;
  for (const p of cli.paths) {
    const out = safeDeleteSync(p, cli);
    if (out.result === "needs_review") code = Math.max(code, 2);
    if (out.result === "rejected") code = Math.max(code, 3);
  }
  process.exit(code);
}
