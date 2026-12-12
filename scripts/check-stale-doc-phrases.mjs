#!/usr/bin/env node
/**
 * 作废说法检查：规则改了以后，旧说法还留在别的文档或代码注释里时报出来，并指出现在的规则在哪。
 *
 * 登记表在 `scripts/stale-doc-phrases.mjs`，人工维护：每改一条规则，就把它的旧说法登记进去。
 * 这里查的是「登记表里的旧写法现在还出现在哪里」，所以：
 *   - 文档（Markdown）整行都查，围栏代码块里也查（删掉的命令常留在命令示例里）；
 *   - 代码文件只查注释（字符串里的旧名字是数据：守卫用例的禁用清单、测试夹具）；
 *   - 数据文件（json / toml / yaml）不查；
 *   - 历史记录保留当时的写法，不查（清单在下面的 HISTORY）；
 *   - 同一行里紧跟在旧说法后面写了「已删除 / 已退役 / 已改名」这类说明的，不算——写的人知道它没了；
 *   - 登记项自己可以用 `scope` / `files` / `allow` 限定查哪儿。
 *
 * 扫哪些文件：和 `scripts/check-doc-refs.mjs` 同一口径（见 `scripts/lib/doc-scan.mjs`）。
 *
 * 用法：node scripts/check-stale-doc-phrases.mjs [--tracked] [--ids 编号,编号]
 * 退出码：0 没有问题；1 有问题（逐条打印 `文件:行 → 旧说法 → [编号] 现行规则`）；2 脚本自己出错。
 * 推 master 的时候 pre-push 会跑它（`scripts/pre-push.mjs`）。
 */
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FIXTURE_DIRS, extractComments, listFiles } from "./lib/doc-scan.mjs";
import { STALE_PHRASES } from "./stale-doc-phrases.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TAG = "[check-stale-doc-phrases]";
const TRACKED_ONLY = process.argv.includes("--tracked");
const idsArg = (() => {
  const i = process.argv.indexOf("--ids");
  return i === -1 ? null : new Set(process.argv[i + 1].split(","));
})();

/** 历史记录：保留当时的写法，不查。 */
const HISTORY = [
  "PI_CHANGE.MD",
  "src-tauri/resources/prompts/CHANGELOG.md",
  "scripts/recover-v081/",
  "ROADMAP.md",
  "docs/knowledge/07-架构决策记录/",
];
/** 登记表和这个脚本自己不查：里面的旧写法就是登记项。 */
const SELF = ["scripts/stale-doc-phrases.mjs", "scripts/check-stale-doc-phrases.mjs"];
/** 数据文件不查。 */
const DATA_EXT = new Set([".json", ".toml", ".yml", ".yaml"]);
/** 「这个东西已经没了」的说明：紧跟在旧说法后面。 */
const GONE_NOTE = /已(经)?[^，。;；\n]{0,16}(删除|删掉|移除|清除|不存在|改名|退役|拆掉|作废|去掉)/;

function main() {
  const { files } = listFiles(ROOT, { trackedOnly: TRACKED_ONLY, skipFiles: SELF });
  const entries = STALE_PHRASES.filter((e) => !idsArg || idsArg.has(e.id));
  const known = new Set(STALE_PHRASES.map((e) => e.id));
  if (idsArg) for (const id of idsArg) if (!known.has(id)) throw new Error(`--ids 里有登记表没有的编号：${id}`);

  const findings = [];
  const cache = new Map();
  const globCache = new Map();
  const matches = (file, globs) => {
    const key = globs.join("|");
    if (!globCache.has(key)) globCache.set(key, new Set(globs.flatMap((g) => globSync(g, { cwd: ROOT }).map((f) => f.replace(/\\/g, "/")))));
    return globCache.get(key).has(file);
  };

  for (const file of files) {
    if (HISTORY.some((h) => file === h || file.startsWith(h))) continue;
    if (FIXTURE_DIRS.some((d) => file.includes(d))) continue;
    const ext = path.extname(file).toLowerCase();
    if (DATA_EXT.has(ext)) continue;
    const isMd = ext === ".md" || ext === ".mdx";
    const lines = readFileSync(path.join(ROOT, file), "utf8").split(/\r?\n/);
    if (!cache.has(file)) cache.set(file, isMd ? lines : extractComments(lines));
    const texts = cache.get(file);
    lines.forEach((raw, i) => {
      const text = texts[i];
      if (!text) return;
      for (const e of entries) {
        if (e.scope === "docs" && !isMd) continue;
        if (e.scope === "code" && isMd) continue;
        if (e.files && !matches(file, e.files)) continue;
        if (e.allow && matches(file, e.allow)) continue;
        // 登记项的正则不带 g，手工往后挪，避免同一个命中反复报
        let pos = 0;
        for (;;) {
          const m = e.pattern.exec(text.slice(pos));
          if (!m) break;
          const start = pos + m.index;
          pos = start + Math.max(m[0].length, 1);
          const after = text.slice(start + m[0].length, start + m[0].length + 24);
          if (GONE_NOTE.test(after)) continue;
          findings.push({ file, line: i + 1, id: e.id, hit: m[0], rule: e.rule, text: raw.trim().slice(0, 160) });
        }
      }
    });
  }

  for (const f of findings) console.log(`${f.file}:${f.line} → ${f.hit} → [${f.id}] ${f.rule}\n    ${f.text}`);
  const byId = new Map();
  for (const f of findings) byId.set(f.id, (byId.get(f.id) ?? 0) + 1);
  console.log(
    `${TAG} 扫了 ${files.length} 个文件${TRACKED_ONLY ? "（只算 git 管的）" : ""}，登记了 ${entries.length} 条旧说法，命中 ${findings.length} 处` +
      (byId.size ? `：${[...byId].map(([id, n]) => `${id} ${n}`).join("，")}` : ""),
  );
  return findings.length ? 1 : 0;
}

try {
  process.exit(main());
} catch (e) {
  console.error(`${TAG} 脚本出错：${e?.stack || e}`);
  process.exit(2);
}
