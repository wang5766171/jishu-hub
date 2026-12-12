/**
 * 跨端序列化字段命名检查：Rust 侧出现 `rename_all = "camelCase"` 即报（跨端新字段禁止 camelCase）。
 *
 * 防什么：后端 struct 的序列化字段名就是线上字段名，跨端字段一律 snake_case；camelCase 的
 * 序列化要么把旧字段的线上名改掉（破坏兼容），要么给新字段开了 camelCase 的头。存量里有的 camelCase
 * 是在镜像智能体自己的配置格式（外部格式本来就是 camelCase），要逐处定性——机器分不清，所以全量报、
 * 存量进基线，新增的先拦下来人工过一遍。
 *
 * 怎么判：`src-tauri/src` 下非测试 .rs 的**原始行**匹配 `rename_all = "camelCase"`。与其它检查不同，
 * 这条不去注释、不跳 cfg(test) 区——与它替换掉的评审扫描同一口径：注释里提一嘴也报，宁可多报给人看，
 * 这类写法在代码里只该越来越少。
 *
 * 哪些不查：测试文件本身（tests 目录与 *_tests.rs 文件名）不扫；只认 serde 的 rename_all 属性写法，
 * 手写的字段映射、别的序列化框架不在本条口径内。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { isRustTestFile, lineSig, walkFiles } from "../lib.mjs";

const CAMELCASE = /rename_all\s*=\s*"camelCase"/;

export function run(root) {
  const findings = [];
  for (const rel of walkFiles(root, "src-tauri/src", [".rs"])) {
    if (isRustTestFile(rel)) continue;
    const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
    lines.forEach((raw, i) => {
      if (!CAMELCASE.test(raw)) return;
      findings.push({ file: rel, line: i + 1, message: "camelCase 序列化——跨端新字段禁止 camelCase", sig: lineSig(rel, raw) });
    });
  }
  return findings;
}
