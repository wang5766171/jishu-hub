/**
 * 文件规模检查：超过 1000 行的源码文件，必须在登记表里有一行「拆 / 不拆 + 理由」。
 *
 * 防什么：行数是审视触发器——1000–2500 行必须有拆分方案或不拆的理由，>2500 行默认必须处置。
 * 不拦的话「先堆后拆」，拆永远排不上；这条让「超线却没人说过为什么」直接现形。
 *
 * 怎么判：`src` 下 .ts/.tsx（含测试——测试文件超线同样影响审视与维护）与 `src-tauri/src 下的 .rs，
 * 行数按 split(/\r?\n/).length 计。
 * - 超过 1000 行、登记表（`scripts/guard/file-size-registry.mjs`）里没有 → 报一条（line 记 0，签名只带文件）；
 * - 登记了却已经不到 1000 行（或文件不存在了）→ 也报一条，提醒把登记的那一行删掉——登记表只留还超线的。
 *
 * 哪些不查：node_modules / dist / target 等目录整棵跳过（walkFiles 的公共口径）；文档、配置、
 * 话术文件不算源码，不在扫描范围；指挥台拆分组另有更严的逐模块守卫（约束表 C-19 的 vitest 守卫）。
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { lineSig, walkFiles } from "../lib.mjs";
import { FILE_SIZE_REGISTRY } from "../file-size-registry.mjs";

const LIMIT = 1000;

export function run(root) {
  const findings = [];
  const files = [...walkFiles(root, "src", [".ts", ".tsx"]), ...walkFiles(root, "src-tauri/src", [".rs"])];
  const over = new Map(); // 文件 → 行数
  for (const rel of files) {
    const n = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/).length;
    if (n > LIMIT) over.set(rel, n);
  }
  const registered = new Map(FILE_SIZE_REGISTRY.map((row) => [row.file, row]));
  for (const [rel, n] of over) {
    if (registered.has(rel)) continue;
    findings.push({
      file: rel,
      line: 0,
      message: `${n} 行——1000–2500 须有拆分方案或不拆理由；>2500 默认必须处置（在 scripts/guard/file-size-registry.mjs 登记一行）`,
      sig: lineSig(rel, ""),
    });
  }
  for (const [rel] of registered) {
    if (over.has(rel)) continue;
    const gone = !existsSync(path.join(root, rel));
    findings.push({
      file: rel,
      line: 0,
      message: gone ? "登记表里还有它，文件已经不存在了——把登记的那一行删掉" : "登记表里还有它，文件已经不到 1000 行——把登记的那一行删掉",
      sig: `${lineSig(rel, "")}::stale`,
    });
  }
  return findings;
}
