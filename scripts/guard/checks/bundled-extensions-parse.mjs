/**
 * 随包扩展文件可解析检查：`src-tauri/resources/extensions` 下的每个 `.ts`（测试文件不算）都要能完整解析。
 * 防什么：这些文件不在 `tsc -b` 的范围里（tsc 不扫 src-tauri），也不被别的单测引用，却会在应用启动时
 * 被部署进智能体目录、由每一个引擎进程加载。一个语法错就让所有引擎起不来——应用能开、界面能用，
 * 但任何会话都发不出去（多出一个右括号就这么发生过一次，到包上冒烟才被拦住）。
 *
 * 怎么判：用 TypeScript 自带的解析器逐个文件解析（只解析、不做类型检查、不解析模块引用），
 * 解析诊断里的每一个都算一条违规：文件、行、列、原话。
 * 一个文件都没查到也报错（目录挪了名要跟着改这里）。
 *
 * 入口：`npm run guard`（扫描检查，名字 bundled-extensions-parse）；打包时由
 * `scripts/check-bundled-extensions.mjs` 再跑一遍，命中即中止打包。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { lineSig } from "../lib.mjs";

const DIR = path.join("src-tauri", "resources", "extensions");

function listExtensionFiles(root, dir, out) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      listExtensionFiles(root, full, out);
    } else if (name.endsWith(".ts") && !/\.(test|spec)\.ts$/.test(name) && !name.endsWith(".d.ts")) {
      out.push(path.relative(root, full).split(path.sep).join("/"));
    }
  }
  return out;
}

export function run(root) {
  const findings = [];
  const files = listExtensionFiles(root, path.join(root, DIR), []);
  if (files.length === 0) {
    throw new Error(`${DIR} 下没有找到任何 .ts 文件（目录挪了名要跟着改这个检查）`);
  }
  for (const rel of files) {
    const text = readFileSync(path.join(root, rel), "utf8");
    const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const lines = text.split(/\r?\n/);
    for (const d of source.parseDiagnostics) {
      const pos = source.getLineAndCharacterOfPosition(d.start ?? 0);
      const line = (lines[pos.line] ?? "").trim();
      findings.push({
        file: rel,
        line: pos.line + 1,
        message: `随包扩展解析不了（第 ${pos.line + 1} 行第 ${pos.character + 1} 列）：${ts.flattenDiagnosticMessageText(d.messageText, " ")}`,
        sig: `${lineSig(rel, line)}#${pos.character + 1}`,
      });
    }
  }
  return findings;
}
