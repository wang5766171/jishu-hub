/**
 * 随包扩展可解析：src-tauri/resources/extensions 下的每个 .ts 都要能完整解析。
 * 判据：扫描检查 bundled-extensions-parse 没有违规。tsc 不扫这个目录，别的用例也不引用其中大多数文件，
 * 而应用启动时它们会被部署进智能体目录、由每个引擎进程加载——解析不了就是所有引擎都起不来。
 */
import { describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../../../scripts/guard/checks/bundled-extensions-parse.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

describe("随包扩展可解析", () => {
  it("bundled-extensions-parse：src-tauri/resources/extensions 下的 .ts 都能解析", () => {
    const findings = run(root);
    expect(findings.map((f) => `${f.file}:${f.line} ${f.message}`)).toEqual([]);
  });
});
