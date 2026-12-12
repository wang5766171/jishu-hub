#!/usr/bin/env node
/**
 * review-precheck.mjs —— 评审前的机械预检（P0 快筛）：先跑工具预检，再跑架构红线的机械扫描。
 * 给代码评审开场（P0 快筛）和修复轮收尾自查用；「有输出 ≠ 违规」，命中逐条人工定性后再定 P 级。
 *
 * 工具预检（对着 package.json 的 scripts 核过的现行命令）：
 *   - 类型检查：node ./node_modules/typescript/bin/tsc -b（与 `npm run typecheck` 同一条命令；
 *     必须 -b——根 tsconfig 是 solution 引用式，裸 --noEmit 假绿）。
 *   - cargo check --manifest-path src-tauri/Cargo.toml：只在 --cargo 时跑。默认不跑，原因：冷构建常超十分钟，
 *     预检等不起；全量 cargo test 属于提交前验证门，不属于本脚本。
 *   全量前端测试与 Rust 测试（vitest run / cargo test）是提交前验证门与评审工具预检的事，本脚本不跑。
 *   文档类检查不在这里重复：文档引用与作废说法由 scripts/check-doc-refs.mjs、scripts/check-stale-doc-phrases.mjs
 *   管（推 master 时 pre-push 自动跑）；打包产物由 scripts/e2e/check-not-bundled.mjs 管（构建时跑）。
 *
 * 机械扫描（每条防什么；每条对应的规则出处登记在守卫入口的约束登记表里）：
 *   1 agent-id-branch    共享层出现具体 agent id 的分支判定——差异必须经能力位 / surface / trait 表达，
 *                        按 id 分支就是破坏了「差异表达的唯一通道」。
 *   2 platform-branch    操作系统条件编译、写死 shell 名落在平台适配层（os_adapter）之外——
 *                        业务层碎片化后跨平台行为不可控。
 *   3 marker-single-source 注入标记字面量散布到单源模块之外、或旧格式（小写 / JISHU-PROMT）剥离兜底回潮
 *                        ——标记单源；旧格式已裁决移除，不得加回。
 *   4 prompt-inline      内部提示词正文回迁代码内联——话术文件化：正文只存 src-tauri/resources/prompts/。
 *                        目录在位必查；「新增大段中文话术」按 diff 查，需 --range。
 *   5 cross-boundary-case 跨端序列化新字段用 camelCase——新字段禁止 camelCase（后端字段名就是线上字段名）。
 *                        按 diff 查新增行，需 --range；不带 --range 时报告全库存量供人工对照。
 *   6 localstorage-record 记录 / 统计 / 审计类数据落浏览器本地存储——优先 SQLite，本地存储仅作显示层缓存。
 *                        显示层缓存合法——命中逐条定性。
 *   7 file-size          超过文件规模阈值——1000–2500 必须给拆分方案或不拆理由，>2500 默认必须处置。
 *   8 debug-leftover     调试残留：裸 console.log、未跟踪的临时文件。
 *   9 cjk-literal        组件里的硬编码中文字面量——文案必须走界面文案库（键扫描抓不到「根本没用键」的盲区）。
 *
 * 新增 / 存量定性：带 --range <git 范围>（如 master..feature/vX.Y.Z）时，脚本解析该范围的 diff，
 * 命中落在触碰行上的算「本版触碰」（评审定级 P0/P1/P2），落在触碰行之外的算「存量老账」——
 * 按评审口径「存量未触碰不阻断本版」，老账只汇总、不进退出码。不带 --range 时所有命中都算需定性，退出码 1。
 *
 * 注释剥离与 scripts/check-doc-refs.mjs 同一口径（doc-scan.mjs 的字符串感知状态机，这里取注释之外的代码）。
 * Rust 的 #[cfg(test)] 测试模块整段跳过（守卫用例合法列举坏写法）。
 *
 * 用法（仓库根目录）：
 *   node scripts/review-precheck.mjs [--no-typecheck] [--cargo] [--range <git 范围>]
 * 退出码：0 = 工具预检全过、无（阻断性）命中；1 = 工具预检失败或有命中；2 = 脚本自己出错。
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isRustLifetime, sectionRefProblem } from "./lib/doc-scan.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TAG = "[review-precheck]";
const NODE = process.execPath;

const argv = process.argv.slice(2);
const runTypecheck = !argv.includes("--no-typecheck");
const runCargo = argv.includes("--cargo");
const range = argv.includes("--range") ? argv[argv.indexOf("--range") + 1] : null;

/** 跑一条命令，返回 { status, text }。 */
function sh(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  return { status: r.status, text: `${r.stdout ?? ""}\n${r.stderr ?? ""}` };
}
const git = (args) => sh("git", args).text;

/** 递归列出目录下指定后缀的文件（仓库相对、正斜杠；跳过 node_modules / dist / target）。 */
function walk(dir, exts, out = []) {
  const abs = path.join(ROOT, dir);
  if (!existsSync(abs)) return out;
  for (const e of readdirSync(abs, { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) {
      if (["node_modules", "dist", "target", "__pycache__"].includes(e.name)) continue;
      walk(rel, exts, out);
    } else if (exts.has(path.extname(e.name).toLowerCase())) out.push(rel);
  }
  return out;
}

/** 测试文件：守卫用例合法列举坏写法，产品扫描不查。 */
const isTestFile = (f) => {
  const p = f.replace(/\\/g, "/");
  return /(^|\/)(tests?|__tests__)\/|\.test\.[tj]sx?$|\.spec\.[tj]sx?$|(^|\/)tests?\.rs$|_tests\.rs$/.test(p) || /(^|\/)test\//.test(p);
};

/** 每行的纯代码部分（去掉注释，字符串字面量算代码——硬编码文案就在字符串里）。
 *  状态机与 scripts/lib/doc-scan.mjs 的 extractComments 同一口径（字符串感知、Rust 生命周期豁免），
 *  那边取注释、这边取注释之外的代码；要改就两处一起改。 */
function codeParts(lines) {
  const out = [];
  let inBlock = false;
  for (const raw of lines) {
    let code = "";
    let i = 0;
    let quote = null;
    while (i < raw.length) {
      if (inBlock) {
        const end = raw.indexOf("*/", i);
        if (end === -1) i = raw.length;
        else {
          i = end + 2;
          inBlock = false;
        }
        continue;
      }
      const ch = raw[i];
      if (quote) {
        if (ch === "\\") {
          code += raw.slice(i, i + 2);
          i += 2;
          continue;
        }
        code += ch;
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === "/" && raw[i + 1] === "/") break;
      if (ch === "/" && raw[i + 1] === "*") {
        inBlock = true;
        i += 2;
        continue;
      }
      if (ch === '"' || ch === "`" || (ch === "'" && !isRustLifetime(raw, i))) quote = ch;
      code += ch;
      i += 1;
    }
    out.push(code);
  }
  return out;
}

/** Rust 文件里 #[cfg(test)] mod 的行区间（守卫测试模块整段跳过）。按花括号配对，字符串里的花括号可能算错——宁可少跳。 */
function rustTestLines(lines) {
  const skip = Array.from({ length: lines.length }, () => false);
  let depth = 0;
  let armed = false;
  for (let i = 0; i < lines.length; i++) {
    if (depth > 0) {
      skip[i] = true;
      for (const ch of lines[i]) {
        if (ch === "{") depth += 1;
        else if (ch === "}") depth -= 1;
      }
      continue;
    }
    if (/^\s*#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/.test(lines[i])) {
      armed = true;
      continue;
    }
    if (armed && /^\s*(pub\s+)?mod\s+\w+/.test(lines[i])) {
      armed = false;
      for (const ch of lines[i]) {
        if (ch === "{") depth += 1;
        else if (ch === "}") depth -= 1;
      }
      if (depth > 0) skip[i] = true;
    } else if (armed && !lines[i].trim()) {
      continue; // 属性与 mod 之间的空行
    } else {
      armed = false;
    }
  }
  return skip;
}

/** --range 给出时：每个文件里「本版触碰（新增/改写）」的行号集合，以及范围里新增的文件。 */
function rangeInfo(rng) {
  const touched = new Map();
  const added = new Set();
  const diff = git(["diff", "--unified=0", rng, "--", "src", "src-tauri/src"]);
  let cur = null;
  let newLine = 0;
  for (const line of diff.split("\n")) {
    const f = /^\+\+\+ b\/(.+)$/.exec(line);
    if (f) {
      cur = f[1];
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && cur) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (cur && line.startsWith("+") && !line.startsWith("+++")) {
      if (!touched.has(cur)) touched.set(cur, new Set());
      touched.get(cur).add(newLine);
      newLine += 1;
    }
  }
  for (const line of git(["diff", "--name-only", "--diff-filter=A", rng, "--", "src", "src-tauri/src"]).split("\n")) {
    if (line.trim()) added.add(line.trim());
  }
  return { touched, added };
}

// ── 各扫描的实现 ──────────────────────────────────────────────────────────────

/** 通用逐行扫描：返回命中 [{ file, line, note }]。 */
function scanLines(files, test, { skipRustTests = true, detailCap = 15 } = {}) {
  const hits = [];
  for (const file of files) {
    const lines = readFileSync(path.join(ROOT, file), "utf8").split(/\r?\n/);
    const codes = codeParts(lines);
    const rustSkip = skipRustTests && file.endsWith(".rs") ? rustTestLines(lines) : null;
    lines.forEach((_, i) => {
      if (rustSkip?.[i]) return;
      const m = test(codes[i], file, i + 1);
      if (m) hits.push({ file, line: i + 1, note: m });
    });
  }
  return { hits, detailCap };
}

const FE = new Set([".ts", ".tsx"]);
const rsFiles = () => walk("src-tauri/src", new Set([".rs"])).filter((f) => !isTestFile(f));
const feFiles = (dirs) => walk(dirs, FE).filter((f) => !isTestFile(f));

const SCAN_CJK = /[\u4e00-\u9fff]/;
const scans = [
  {
    name: "1 agent-id-branch",
    rule: "DEVELOP_READ.MD「§5.2 差异表达的唯一通道」",
    hint: "共享层不得按具体 agent id 分支——改问能力位 / surface / trait 方法；命中先分本版新增与存量",
    run() {
      const fe = scanLines(feFiles("src"), (code) => (/(agentId|activeId)\s*(===|!==)\s*"/.test(code) ? "前端共享层 agentId/activeId 相等判定" : null));
      const rs = scanLines(rsFiles(), (code) => (/agent_id\s*(==|!=)\s*"/.test(code) ? "后端共享层 agent_id 相等判定" : null));
      return [...fe.hits, ...rs.hits];
    },
  },
  {
    name: "2 platform-branch",
    rule: "DEVELOP_READ.MD「§14.1 Rust」（平台分支收口在平台适配层）",
    hint: "操作系统条件编译与写死 shell 名只准落在 src-tauri/src/os_adapter/，业务层改调它的统一接口",
    run() {
      const outside = (file) => !file.startsWith("src-tauri/src/os_adapter/");
      const hits = scanLines(rsFiles(), (code, file) => {
        if (!outside(file)) return null;
        if (/cfg\(target_os/.test(code)) return "os_adapter 之外的操作系统条件编译";
        if (/powershell|\/bin\/(?:ba|z)?sh|cmd\.exe/.test(code)) return "os_adapter 之外写死 shell 名";
        return null;
      }).hits;
      return hits;
    },
  },
  {
    name: "3 marker-single-source",
    rule: "DEVELOP_READ.MD「§7.5 注入与标记的硬边界」（标记单源；旧格式剥离兜底已移除）",
    hint: "注入标记字面量只准在单源模块 src-tauri/src/agent/internal_prompts.rs；其余命中查是不是复制正则/旁路；旧格式（小写、JISHU-PROMT）= 剥离兜底回潮",
    run() {
      const LITERALS = /JISHU-TOOL-PLUGINS|JISHU-MCP-HINT|JISHU-IMAGE-DISPATCH|JISHU-EXEC-CONTRACT/;
      const LEGACY = /jishu-tool-plugins|jishu-mcp-hint|jishu-image-dispatch|JISHU-PROMT/;
      const SINGLE_SOURCE = "src-tauri/src/agent/internal_prompts.rs";
      return scanLines([...feFiles("src"), ...rsFiles()], (code, file) => {
        if (LEGACY.test(code)) return "旧格式标记字面量——剥离兜底已裁决移除，重新引入须先过用户裁决";
        if (file !== SINGLE_SOURCE && LITERALS.test(code)) return "注入标记字面量出现在单源模块之外";
        return null;
      }).hits;
    },
  },
  {
    name: "4 prompt-inline",
    rule: "DEVELOP_READ.MD「§7.5 注入与标记的硬边界」（话术文件化）",
    hint: "话术正文移到 src-tauri/resources/prompts/（一文件一话术），改 internal_prompts.rs 版本并在 src-tauri/resources/prompts/CHANGELOG.md 记一行",
    run(ctx) {
      const hits = [];
      const dir = "src-tauri/resources/prompts";
      if (!existsSync(path.join(ROOT, dir)) || !readdirSync(path.join(ROOT, dir)).some((n) => n.endsWith(".md"))) {
        hits.push({ file: dir + "/", line: 0, note: "话术目录缺失或为空——话术正文只准存这里" });
      }
      // 「新增大段中文话术」按 diff 查：需要 --range。
      if (ctx.range) {
        for (const [file, linesSet] of ctx.rangeInfo.touched) {
          if (!file.endsWith(".rs") || !file.startsWith("src-tauri/src/") || isTestFile(file)) continue;
          const lines = readFileSync(path.join(ROOT, file), "utf8").split(/\r?\n/);
          const codes = codeParts(lines);
          for (const ln of linesSet) {
            const code = codes[ln - 1] ?? "";
            for (const m of code.matchAll(/"([^"]*)"/g)) {
              const cjk = (m[1].match(new RegExp(SCAN_CJK, "g")) ?? []).length;
              if (cjk >= 12) hits.push({ file, line: ln, note: "新增长中文串疑似话术内联（人工确认：界面报错文案可留，内部提示词正文必须文件化）" });
            }
          }
        }
      }
      return hits;
    },
  },
  {
    name: "5 cross-boundary-case",
    rule: "DEVELOP_READ.MD「§4 微内核核心机制」（跨端序列化字段 snake_case）",
    hint: "新字段的 serde 改用 snake_case（默认或 rename_all = \"snake_case\"）；存量命中对照评审范围人工定性",
    run(ctx) {
      const hits = [];
      if (ctx.range) {
        for (const [file, linesSet] of ctx.rangeInfo.touched) {
          if (!file.endsWith(".rs")) continue;
          const lines = readFileSync(path.join(ROOT, file), "utf8").split(/\r?\n/);
          for (const ln of linesSet) {
            if (/rename_all\s*=\s*"camelCase"/.test(lines[ln - 1] ?? "")) hits.push({ file, line: ln, note: "本版触碰行出现 camelCase 序列化——新字段禁止 camelCase" });
          }
        }
      } else {
        for (const file of rsFiles()) {
          const lines = readFileSync(path.join(ROOT, file), "utf8").split(/\r?\n/);
          lines.forEach((raw, i) => {
            if (/rename_all\s*=\s*"camelCase"/.test(raw)) hits.push({ file, line: i + 1, note: "存量 camelCase 序列化——用 --range 区分本版新增与存量" });
          });
        }
      }
      return hits;
    },
  },
  {
    name: "6 localstorage-record",
    rule: "DEVELOP_READ.MD「§13 数据持久化」（记录类数据优先 SQLite；本地存储仅作显示层缓存）",
    hint: "记录/统计/审计类数据改落 SQLite；纯显示层缓存（布局、字号、展开态等）合法——逐条定性",
    run() {
      return scanLines(feFiles("src"), (code) => (/localStorage\s*\./.test(code) || /\blocalStorage\[/.test(code) ? "localStorage 使用点（确认是显示层缓存还是记录类数据）" : null), { detailCap: 20 }).hits;
    },
  },
  {
    name: "7 file-size",
    rule: "DEVELOP_READ.MD「§14.3 文件规模」",
    hint: "1000–2500 行给拆分方案或不拆理由；>2500 默认必须处置；拆分过三问（职责/边界/收益）",
    run(ctx) {
      const files = [...walk("src", FE), ...walk("src-tauri/src", new Set([".rs"]))];
      const hits = [];
      for (const file of files) {
        const n = readFileSync(path.join(ROOT, file), "utf8").split(/\r?\n/).length;
        if (n <= 1000) continue;
        const grade = n > 2500 ? ">2500 默认必须处置" : "1000–2500 须给拆分方案或不拆理由";
        if (ctx.range) {
          if (ctx.rangeInfo.added.has(file)) hits.push({ file, line: 0, note: `本版新增 ${n} 行——${grade}` });
          else if (ctx.rangeInfo.touched.has(file)) hits.push({ file, line: 0, note: `存量增长到 ${n} 行——看增量是否恶化`, stock: true });
          else hits.push({ file, line: 0, note: `存量 ${n} 行`, stock: true });
        } else {
          hits.push({ file, line: 0, note: `${n} 行（存量）——${grade}` });
        }
      }
      hits.sort((a, b) => (a.file < b.file ? -1 : 1));
      return hits;
    },
  },
  {
    name: "8 debug-leftover",
    rule: "DEVELOP_READ.MD「§14.2 TypeScript / React」（日志走总线，不裸用 console）",
    hint: "调试输出改走日志总线（前端 devLog / 后端 log::）; 临时脚本删除或挪进 docs/；命中人工排除字符串里的 console 字样",
    run() {
      const hits = scanLines(feFiles("src"), (code) => (/console\.log\(/.test(code) ? "裸 console.log" : null), { detailCap: 15 }).hits;
      for (const line of git(["status", "--porcelain"]).split("\n")) {
        const m = /^\?\?\s+(.+)$/.exec(line.trim());
        if (!m) continue;
        const p = m[1].replace(/^"|"$/g, "").replace(/\\/g, "/");
        if (!p.startsWith("docs/")) hits.push({ file: p, line: 0, note: "未跟踪文件——确认不是遗留的临时脚本" });
      }
      return hits;
    },
  },
  {
    name: "9 cjk-literal",
    rule: "DEVELOP_READ.MD「§14.2 TypeScript / React」（i18n：组件里禁止中文字面量）",
    hint: "用户可见文案改走 i18n（zh/en 同补）；注释、devLog、测试、纯数据合法——人工排除",
    run() {
      return scanLines([...feFiles("src/pages"), ...feFiles("src/components")], (code) => {
        if (!SCAN_CJK.test(code)) return null;
        if (/labelKey:|titleFallback:|t\("|i18n/.test(code)) return null;
        return "硬编码中文字面量（确认是用户可见文案还是注释/日志/数据）";
      }, { detailCap: 30 }).hits;
    },
  },
];

// ── 主流程 ───────────────────────────────────────────────────────────────────

function main() {
  const ctx = { range, rangeInfo: range ? rangeInfo(range) : null };
  let failed = false;

  // 每条扫描标出的「现行规则在哪」要和文档现文对得上：文档改了章节、脚本没跟，提示就会把人指到错的地方
  for (const s of scans) {
    const problem = sectionRefProblem(ROOT, s.rule);
    if (problem) {
      failed = true;
      console.log(`${TAG} ${s.name} 标的规则出处对不上：${problem}（脚本里写的是 ${s.rule}）`);
    }
  }

  // 工具预检
  if (runTypecheck) {
    const t = sh(NODE, ["./node_modules/typescript/bin/tsc", "-b"]);
    const clean = t.status === 0;
    if (!clean) failed = true;
    console.log(`[工具预检] 类型检查 tsc -b → ${clean ? "过" : `失败（退出码 ${t.status}）`}`);
    if (!clean) console.log(t.text.split("\n").filter((l) => l.includes("error TS")).slice(0, 20).join("\n"));
  } else {
    console.log("[工具预检] 类型检查 tsc -b → 跳过（--no-typecheck）");
  }
  if (runCargo) {
    const t = sh("cargo", ["check", "--manifest-path", "src-tauri/Cargo.toml"]);
    const clean = t.status === 0;
    if (!clean) failed = true;
    console.log(`[工具预检] cargo check → ${clean ? "过" : `失败（退出码 ${t.status}）`}`);
    if (!clean) console.log(t.text.split("\n").filter((l) => l.includes("error")).slice(0, 20).join("\n"));
  } else {
    console.log("[工具预检] cargo check → 跳过（默认不跑，冷构建常超十分钟；要跑加 --cargo）");
  }
  if (range && ctx.rangeInfo.touched.size === 0 && ctx.rangeInfo.added.size === 0) {
    console.log(`${TAG} 警告：--range ${range} 的 diff 里没有 src / src-tauri/src 的改动——范围写对了吗？`);
  }

  // 机械扫描
  let blocked = 0;
  let ledger = 0;
  for (const s of scans) {
    const all = s.run(ctx) ?? [];
    const hits = all.filter((h) => !h.stock);
    const stock = all.filter((h) => h.stock);
    if (!hits.length && !stock.length) {
      console.log(`[扫描] ${s.name} → 干净`);
      continue;
    }
    const show = (list, cap) => {
      for (const h of list.slice(0, cap)) {
        console.log(`    ${h.file}${h.line ? `:${h.line}` : ""} —— ${h.note}`);
      }
      if (list.length > cap) console.log(`    ……另有 ${list.length - cap} 处`);
    };
    if (hits.length) {
      blocked += hits.length;
      console.log(`[扫描] ${s.name} → 命中 ${hits.length} 处（依据：${s.rule}）`);
      show(hits, 15);
    }
    if (stock.length) {
      ledger += stock.length;
      console.log(`[扫描] ${s.name} → 存量（评审范围外/未触碰行，不阻断）${stock.length} 处`);
      show(stock, 8);
    }
  }

  const parts = [`机械扫描：阻断性命中 ${blocked} 处，存量 ${ledger} 处`];
  if (range) parts.push(`范围 ${range} 触碰文件 ${ctx.rangeInfo.touched.size} 个，新增文件 ${ctx.rangeInfo.added.size} 个`);
  console.log(`${TAG} ${parts.join("；")}。有命中 ≠ 违规：逐条人工定性后再定 P 级。`);
  return failed || blocked > 0 ? 1 : 0;
}

try {
  process.exit(main());
} catch (e) {
  console.error(`${TAG} 脚本出错：${e?.stack || e}`);
  process.exit(2);
}
