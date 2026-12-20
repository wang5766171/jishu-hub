/**
 * 守卫扫描的公共部分：列源码文件、区分代码与注释、收集字符串字面量、找 Rust 的测试区。
 * `scripts/guard/checks/` 下的四个检查共用；口径与 `scripts/lib/doc-scan.mjs` 一致（git 视角的文件清单）。
 */
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { isRustLifetime } from "../lib/doc-scan.mjs";

/** 递归下钻时整棵跳过的目录名。 */
const SKIP_DIR_NAMES = new Set(["node_modules", ".git", "dist", "target", "__fixtures__", "__mocks__", "__tests__"]);

/**
 * 列出 `relDir`（仓库相对）下指定后缀的文件，返回仓库相对的正斜杠路径数组（已排序）。
 * 测试与夹具不在此排除——各检查按自己的规则用下面的谓词排除，规则写在检查自己的文件头。
 */
export function walkFiles(root, relDir, exts) {
  const out = [];
  const extSet = new Set(exts);
  const visit = (abs, rel) => {
    for (const entry of readdirSync(abs)) {
      const childAbs = path.join(abs, entry);
      const childRel = `${rel}/${entry}`;
      let stat;
      try {
        stat = statSync(childAbs);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry)) continue;
        visit(childAbs, childRel);
      } else if (extSet.has(path.extname(entry).toLowerCase())) {
        out.push(childRel);
      }
    }
  };
  visit(path.join(root, relDir), relDir);
  return out.sort();
}

/** 前端的测试基建：守卫测试、替身装配、夹具与替身模块都不在扫描范围。 */
export function isFrontTestFile(rel) {
  return /\.(test|spec)\.[tj]sx?$/.test(rel) || rel === "src/test-setup.ts";
}

/** Rust 侧整份都是测试的文件：tests 目录、以 tests / _tests 收尾的文件名。 */
export function isRustTestFile(rel) {
  return /(^|\/)(tests?|[\w-]+_tests?)\.rs$/.test(rel) || /(^|\/)tests\//.test(rel);
}

/**
 * 逐行跑一个字符状态机。`onChar(code, ch, state)` 里 state 携带当前上下文：
 * `context` 是 "code" | "line-comment" | "block-comment" | "string"，`quote` 是当前的引号字符。
 * 返回按行分组的输出数组（与输入行数一致）。
 */
function lexLines(lines, isRust, onChar) {
  const out = lines.map(() => []);
  let inBlock = false;
  let quote = null; // 跨行存续：模板字符串、Rust 的多行普通字符串不把后一半当代码
  let strBuf = "";
  let strLine = 0;
  let rawClose = null; // 跨行原始字符串的收口串（"# / ""#）：开口行没等到它，后续整行都是字符串内容
  const flushStr = (_li) => {
    if (strBuf) onChar(out, strLine - 1, "string", strBuf, quote);
    strBuf = "";
  };
  for (let li = 0; li < lines.length; li += 1) {
    const raw = lines[li];
    let i = 0;
    while (i < raw.length) {
      const ch = raw[i];
      if (rawClose) {
        const end = raw.indexOf(rawClose, i);
        if (end === -1) {
          onChar(out, li, "string", raw.slice(i), "r");
          i = raw.length;
        } else {
          onChar(out, li, "string", raw.slice(i, end), "r");
          i = end + rawClose.length;
          rawClose = null;
        }
        continue;
      }
      if (inBlock) {
        const end = raw.indexOf("*/", i);
        if (end === -1) {
          onChar(out, li, "block-comment", raw.slice(i), null);
          i = raw.length;
        } else {
          onChar(out, li, "block-comment", raw.slice(i, end + 2), null);
          i = end + 2;
          inBlock = false;
        }
        continue;
      }
      if (quote) {
        if (ch === "\\") {
          if (!strBuf) strLine = li + 1;
          strBuf += raw.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (ch === quote) {
          quote = null;
          flushStr(li);
          onChar(out, li, "string", ch, ch); // 收口的引号同样保留
          i += 1;
          continue;
        }
        if (!strBuf) strLine = li + 1;
        strBuf += ch;
        i += 1;
        continue;
      }
      if (ch === "/" && raw[i + 1] === "/") {
        flushStr(li);
        onChar(out, li, "line-comment", raw.slice(i + 1), null);
        break;
      }
      if (ch === "/" && raw[i + 1] === "*") {
        flushStr(li);
        inBlock = true;
        i += 2;
        continue;
      }
      // Rust 的原始字符串 r#"…"#、r##"…"##：开头和结尾的 # 个数要配对；开口行没等到收口就进 rawClose 态
      // 跨行续读（假引擎脚本一类的多行原始字符串）——否则字符串里的 JS 引号会把后面的词法状态带偏，
      // cfg(test) 区的括号配平也会被掩掉的收尾括号带乱
      if (isRust && ch === "r" && /^r#*"/.test(raw.slice(i))) {
        const m = /^r(#*)"/.exec(raw.slice(i));
        const hashes = m[1];
        const close = `"${hashes}`;
        const rest = raw.slice(i + m[0].length);
        const end = rest.indexOf(close);
        if (end === -1) {
          flushStr(li);
          onChar(out, li, "string", rest, "r");
          rawClose = close;
          break;
        }
        flushStr(li);
        onChar(out, li, "string", rest.slice(0, end), "r");
        i += m[0].length + end + close.length;
        continue;
      }
      if (ch === '"' || ch === "`" || (ch === "'" && !(isRust && isRustLifetime(raw, i)))) {
        flushStr(li);
        quote = ch;
        onChar(out, li, "string", ch, ch); // 引号本身也交给输出——去注释后的文本要保持可再匹配
        i += 1;
        continue;
      }
      onChar(out, li, "code", ch, null);
      i += 1;
    }
    flushStr(li); // 跨行的字符串到行尾先落一段，下一行接着记
  }
  return out;
}

/**
 * 去掉注释、保留代码与字符串内容的文本（按行）。扫描颜色、类名、console 这类「注释里提一嘴不算」的写法用。
 */
export function stripComments(lines, isRust) {
  const parts = lexLines(lines, isRust, (out, li, context, text) => {
    if (context !== "line-comment" && context !== "block-comment") out[li].push(text);
  });
  return parts.map((p) => p.join(""));
}

/**
 * 只留代码字符的文本（按行）：注释和字符串字面量的内容都去掉，引号本身也不留。
 * 扫「只有写在代码位置上才算数」的字样用——字符串里出现 `console.log` 是内容（演示代码、说明文字），
 * 不是调用；而当成回调传进去的 `console.error`（后面不跟括号）也是裸用。
 */
export function codeOnly(lines, isRust) {
  const parts = lexLines(lines, isRust, (out, li, context, text) => {
    if (context === "code") out[li].push(text);
  });
  return parts.map((p) => p.join(""));
}

/**
 * 收集字符串字面量的内容（不含引号本身），注释里的不算。返回 `{ line, text }` 数组，line 从 1 起。
 * 扫「只能出现在单源常量里的字面量」（注入标记、智能体 id）用。
 */
export function stringLiterals(lines, isRust) {
  const out = [];
  lexLines(lines, isRust, (_buckets, li, context, text) => {
    if (context === "string") out.push({ line: li + 1, text });
  });
  return out.filter((s) => s.text.length > 0 && !/^["'`\\]$/.test(s.text));
}

/**
 * Rust 文件里 `#[cfg(test)] mod … { … }` 覆盖的行区间（不含单独挂在 fn 上的 cfg(test)——那类只影响一小段，
 * 漏掉的是「把代码写进测试小函数」的罕见情形，宁可窄一点）。返回 `[[start, end]]`，start 从 1 起、含头含尾。
 */
export function rustTestRegions(lines) {
  // 括号配平只数真正的代码字符：字符串内容（含原始字符串里的 JSON）与注释都丢掉，免得配平被带偏
  const parts = lexLines(lines, true, (out, li, context, text) => {
    if (context === "code") out[li].push(text);
  });
  const masked = parts.map((p) => p.join(""));
  const regions = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!/#\s*\[cfg\(test\)\]/.test(lines[i])) continue;
    // 找到紧跟的 mod 声明行，从它的第一个 { 开始配平
    let j = i + 1;
    while (j < lines.length && !/\bmod\s+\w+/.test(masked[j])) j += 1;
    if (j >= lines.length) continue;
    let depth = 0;
    let opened = false;
    let end = null;
    for (let k = j; k < masked.length; k += 1) {
      for (const ch of masked[k]) {
        if (ch === "{") {
          depth += 1;
          opened = true;
        } else if (ch === "}") depth -= 1;
      }
      if (opened && depth <= 0) {
        end = k;
        break;
      }
    }
    if (end !== null) regions.push([i + 1, end + 1]);
    i = end ?? i;
  }
  return regions;
}

/**
 * 稳定签名：文件 + 归一化后的那一行文字（行号一变签名不变）。归一化 = 去首尾空白、压掉连续空白、截到 160 字符。
 */
export function lineSig(file, lineText) {
  const norm = lineText.trim().replace(/\s+/g, " ").slice(0, 160);
  return `${file}::${norm}`;
}
