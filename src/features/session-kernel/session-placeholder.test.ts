/**
 * 选中态里的占位值的单一判定——v0.9.8 评审修复轮 R2，对应
 * docs/v0.9.8/评审修复轮-R2/tests/O-用例清单.md O8-U1/U2。
 *
 * 背景：占位值的字面量原先散落在多处，其中一处在内核侧的未读模块里。
 * 现在只在这个模块里定义，别处一律经它判断——守卫用例盯着不再有新的字面量冒出来。
 * v0.10.0 清除任务实现：「节点待定」占位（任务工作台选中节点、节点会话尚未建立）
 * 随任务实现一并移除——它不再是「不是会话」的值，守卫改为全仓不得再出现这个字面量。
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { isNoSessionSelected } from "./session-placeholder";

const srcRoot = join(__dirname, "..", "..");

/** src 下的非测试源码（测试替身、类型声明不算）。 */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "__stubs__" || entry === "__mocks__") continue;
      out.push(...sourceFiles(full));
      continue;
    }
    if (!/\.tsx?$/.test(entry) || /\.test\.tsx?$/.test(entry) || /\.d\.ts$/.test(entry)) continue;
    out.push(full);
  }
  return out;
}

describe("选中态里的占位值（v0.9.8 评审修复轮 R2）", () => {
  it("没有真实会话被打开的选中态：空、新对话；真实会话 id 不算——O8-U1", () => {
    for (const value of [null, undefined, "", "new"]) {
      expect(isNoSessionSelected(value), String(value)).toBe(true);
    }
    // "pending-node" 曾是任务工作台的「节点待定」占位，已随任务实现移除——现在按普通会话 id 对待
    for (const value of ["s1", "pending-1700000000000", "new-session", "pending-node"]) {
      expect(isNoSessionSelected(value), value).toBe(false);
    }
  });

  it("全仓源码里不再有「节点待定」占位的字面量——O8-U2", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(srcRoot)) {
      if (readFileSync(file, "utf-8").includes('"pending-node"')) offenders.push(relative(srcRoot, file).split(sep).join("/"));
    }
    expect(offenders).toEqual([]);
  });
});
