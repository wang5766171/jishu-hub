/**
 * 守卫（plugin-create-dialog-i18n）：新建/编辑插件对话框的文案键不许开空头支票。
 *
 * 防两件事（v0.10.1 修"键有引用、库里没词条"的回归）：
 * 1. `tr("…", "")` 空兜底——键一旦从文案库丢掉（或压根没进过库），界面就静默变成
 *    空白（hToolDesc 等 14 个键从 2026-08-29 起就是这么空着的）。兜底必须是中文原文，
 *    键再丢至少还显示中文。
 * 2. `plugins.*` 键必须在 zh.json / en.json 两份文案库里都有——只兜底不进库，
 *    英文界面永远显示中文兜底，这里直接红。
 *
 * 写法与 no-task-invoke-names.test.ts 同款：读源码做断言，违规即测试红。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const DIALOG = join(__dirname, "plugin-create-dialog.tsx");

/** `tr("plugins.xxx", "兜底")`（兜底可含转义引号；参数间允许换行——文里有多行调用）。 */
const TR_CALL = /\btr\(\s*"(plugins\.[A-Za-z0-9_]+)"\s*,\s*"((?:[^"\\]|\\.)*)"\s*[,)]/g;

describe("plugin-create-dialog.tsx 的文案键守卫", () => {
  const source = readFileSync(DIALOG, "utf-8");
  const calls = [...source.matchAll(TR_CALL)].map(([, key, fallback]) => ({ key, fallback }));

  it("文件里确实有 plugins.* 的 tr 调用（守卫不空转）", () => {
    expect(calls.length).toBeGreaterThan(50);
  });

  it("没有任何 tr(\"…\", \"\") 空兜底", () => {
    const empty = calls.filter((c) => c.fallback === "");
    expect(
      empty.map((c) => c.key),
      `这些键的兜底是空串（键丢失时界面将一片空白）: ${empty.map((c) => c.key).join(", ")}`,
    ).toEqual([]);
  });

  it("用到的每个 plugins.* 键在 zh.json 与 en.json 里都有词条", () => {
    const zh = require(join(__dirname, "..", "i18n", "zh.json")) as Record<string, Record<string, string>>;
    const en = require(join(__dirname, "..", "i18n", "en.json")) as Record<string, Record<string, string>>;
    const missing: string[] = [];
    for (const { key } of calls) {
      const leaf = key.replace(/^plugins\./, "");
      if (zh.plugins?.[leaf] === undefined) missing.push(`${key} @ zh.json`);
      if (en.plugins?.[leaf] === undefined) missing.push(`${key} @ en.json`);
    }
    expect(missing, `这些键在文案库里没有词条: ${missing.join(", ")}`).toEqual([]);
  });

  it("守卫自检：空兜底与多行调用都能被识别", () => {
    const match = (s: string) => [...s.matchAll(new RegExp(TR_CALL.source, "g"))].map((m) => ({ key: m[1], fallback: m[2] }));
    // 空兜底：匹配到、且 fallback 为空串（第一条 it 靠这个红）。
    expect(match('x = tr("plugins.hToolDesc", "")')).toEqual([{ key: "plugins.hToolDesc", fallback: "" }]);
    // 多行调用（hAcpPluginDir 的写法）与转义引号（hMcpJson 的写法）不漏。
    expect(match('tr(\n      "plugins.hAcpPluginDir",\n      "桥接形态"\n    )')).toEqual([
      { key: "plugins.hAcpPluginDir", fallback: "桥接形态" },
    ]);
    expect(match('tr("plugins.hMcpJson", "格式：{\\"a\\": 1}")')).toEqual([
      { key: "plugins.hMcpJson", fallback: '格式：{\\"a\\": 1}' },
    ]);
    // 非 plugins.* 键不归这条管。
    expect(match('tr("common.ok", "好")')).toEqual([]);
  });
});
