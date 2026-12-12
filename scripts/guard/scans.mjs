/**
 * 守卫扫描的调度公共部分：读基线、列检查、跑检查、按基线分新违规与存量。
 * 两个入口共用（跑同一批检查模块、读同一份基线，报告口径才不会各说各话）：
 * - `scripts/guard/run.mjs`（`npm run guard`，统一入口，拦新违规）；
 * - `scripts/review-precheck.mjs`（评审预检，只做报告，按改动范围分新违规 / 本版触碰 / 存量）。
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const BASELINE_REL = path.join("scripts", "guard", "baseline.json");

/** 读基线；没有文件或读不出来就当空基线（所有违规都是新违规）。 */
export function readBaseline(root) {
  try {
    return JSON.parse(readFileSync(path.join(root, BASELINE_REL), "utf8"));
  } catch {
    return { version: 1, scans: {}, migrations: {} };
  }
}

/** 列出 checksDir 下的检查模块：`[{ id, mod }]`，按文件名排序；mod 是 import() 的 promise。 */
export function listChecks(checksDir) {
  return readdirSync(checksDir)
    .filter((n) => n.endsWith(".mjs"))
    .sort()
    .map((name) => ({
      id: name.replace(/\.mjs$/, ""),
      mod: import(pathToFileURL(path.join(checksDir, name)).href),
    }));
}

/** 跑一个扫描检查，返回违规数组 `{ file, line, message, sig }`；模块没导出 run(root) 就抛错。 */
export async function runCheck(check, root) {
  const mod = await check.mod;
  if (typeof mod.run !== "function") throw new Error(`检查模块 ${check.id} 没有导出 run(root)`);
  return mod.run(root);
}

/** 按基线分两类：签名不在基线里的是新违规（newOnes），其余是存量（stock）。 */
export function classify(violations, baselineSigs) {
  const old = new Set(baselineSigs ?? []);
  const newOnes = violations.filter((v) => !old.has(v.sig));
  return { newOnes, stock: violations.filter((v) => old.has(v.sig)) };
}
