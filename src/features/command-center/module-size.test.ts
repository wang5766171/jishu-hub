/**
 * 任务层与命令层的文件规模守卫（v0.10.1 需求4 L5，需求4 测试清单 B01-CU-6）。
 *
 * DEVELOP_READ §14.3：行数是审视触发器——1000 行以上必须给拆分方案或不拆理由。`command_center/mod.rs`（拆前 1426 行）
 * 和 `commands/command_center.rs`（拆前 1323 行）在需求4 L5 里拆成了子模块（只搬位置、不改逻辑）；这条守卫盯着拆出来的
 * 这一组不许再长回去：
 * - 每个文件都在 1000 行以内；
 * - 两个门面只留声明、再导出和它们自己的那几样（`command_center/mod.rs` 150 行以内，`commands/command_center.rs` 500 行以内），
 *   免得新代码又顺手堆回门面；
 * - 拆出去的子模块都在（少了一个 = 有人把它并了回去，门面的上限也就守不住了）。
 * 不在这一组里的老文件（service / engine / talk / prompts…）不归这条管。
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(__dirname, "..", "..", "..", "src-tauri", "src");

/** 文件的行数（换行按 LF / CRLF 都认，末尾那个空行不算）。 */
function lineCount(file: string): number {
  const lines = fs.readFileSync(file, "utf-8").split(/\r?\n/);
  return lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
}

/** 门面：行数上限比子模块紧——它只放声明与再导出。 */
const FACADES: Array<[string, number]> = [
  ["command_center/mod.rs", 150],
  ["commands/command_center.rs", 500],
];
/** 拆出去的子模块。 */
const SPLIT_OUT: Array<[string, string[]]> = [
  ["command_center", ["dispatch.rs", "lifecycle.rs", "projects.rs", "step_ops.rs"]],
  ["commands/command_center", ["batches.rs", "candidates.rs", "sessions.rs", "settings.rs", "steps.rs", "tasks.rs"]],
];

describe("文件规模：任务指挥台拆出来的那一组（需求4 L5）", () => {
  it.each(FACADES.map(([file, limit]) => [file, lineCount(path.join(SRC, file)), limit] as const))(
    "门面 %s 只留声明与再导出：现在 %i 行，不超过 %i 行",
    (file, lines, limit) => {
      expect(lines, `${file} 又长回去了：新代码请放进对应的子模块`).toBeLessThanOrEqual(limit);
    },
  );

  it.each(SPLIT_OUT.flatMap(([dir, names]) => names.map((name) => path.join(dir, name))))(
    "%s 不超过 1000 行",
    (file) => {
      expect(fs.existsSync(path.join(SRC, file)), `${file} 不在了：子模块被并回去了？`).toBe(true);
      expect(lineCount(path.join(SRC, file)), `${file} 超过 1000 行：按 DEVELOP_READ §14.3 给拆分方案或不拆理由`).toBeLessThanOrEqual(
        1000,
      );
    },
  );
});
