/**
 * 跨端契约对照（v0.10.0 需求1，与 pages/cross-boundary-contract.test.ts 同款做法）：
 * 后端 Rust struct 的序列化字段名 ↔ 前端 TS 类型必须一致，命令名必须在注册表里，
 * 合并导入的「保留现有」键必须是文件名。
 *
 * 来源教训（需求内实测）：开发约定里写的是 `MemoryHead` 扁平（条目字段 + scope）、
 * 导入预览行带 scope、指令文件清单字段叫 path——后端落地后分别是嵌套 { scope, entry }、
 * 不带 scope、叫 file。tsc 管不到跨端、组件测试的替身又自洽，三道验证都漏；
 * 这里从 Rust 源码提取字段名对锚，漂移变成红灯。
 *
 * 读 Rust 源码的三条纪律（rustfmt 会重排换行与空白，断言不能押在「一行长什么样」上——
 * 首版就栽在一条单行正则上）：
 * 1. 先把注释、字符串 / 字符字面量抹成等长空白，再按括号配平取结构（struct / fn 体）；
 * 2. 在结构体内按**记号**匹配：记号之间一律 `\s*`，不假设 rustfmt 把 `|keep|` 排成
 *    `| keep |` 还是把链式调用折成三行；
 * 3. 变量名从源码里认（循环绑定的文件名、函数的参数名），不写死——改名不是契约变化。
 * 每条纪律都带守卫自检：把 rustfmt 的几种排法、改名、以及真正违反契约的写法各喂一遍。
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { keepExistingKey } from "./api";

const repoRoot = join(__dirname, "..", "..", "..");
const rustRoot = join(repoRoot, "src-tauri", "src");
const typesTs = readFileSync(join(__dirname, "types.ts"), "utf-8");
const apiTs = readFileSync(join(__dirname, "api.ts"), "utf-8");

function rustFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "target" || name === "graphify-out") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...rustFiles(full));
    else if (name.endsWith(".rs")) out.push(full);
  }
  return out;
}

const RUST_SOURCES = rustFiles(rustRoot).map((file) => ({ file, text: readFileSync(file, "utf-8") }));

// ── 读 Rust 源码的小工具（纯函数；自检用例也直接喂它们） ──

/**
 * 把注释、字符串 / 字符字面量抹成等长空白（保留换行）：括号配平不算它们，
 * 格式串里的 `{}`、文档注释里的 `pub xxx:` 都不会混进来；下标保持不变。
 */
function blankLiteralsAndComments(text: string): string {
  const out = text.split("");
  const blank = (from: number, to: number) => {
    for (let i = from; i < to && i < out.length; i++) {
      if (out[i] !== "\n") out[i] = " ";
    }
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      const stop = end < 0 ? text.length : end;
      blank(i, stop);
      i = stop;
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? text.length : end + 2;
      blank(i, stop);
      i = stop;
    } else if (/^r#*"/.test(text.slice(i, i + 9))) {
      // 原始字符串 r"…" / r#"…"#（到配对的收尾引号为止，转义不算）
      const hashes = /^r(#*)"/.exec(text.slice(i, i + 9))![1];
      const end = text.indexOf(`"${hashes}`, i + hashes.length + 2);
      const stop = end < 0 ? text.length : end + hashes.length + 1;
      blank(i, stop);
      i = stop;
    } else if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') {
        if (text[j] === "\\") j++;
        j++;
      }
      const stop = Math.min(j + 1, text.length);
      blank(i, stop);
      i = stop;
    } else if (/^'(\\.|[^'\\])'/.test(text.slice(i, i + 6))) {
      // 字符字面量；生命周期（'a）后面没有紧挨着的收尾引号，不会命中
      const length = /^'(\\.|[^'\\])'/.exec(text.slice(i, i + 6))![0].length;
      blank(i, i + length);
      i += length;
    } else {
      i++;
    }
  }
  return out.join("");
}

/** 空白折叠成单个空格（rustfmt 只改空白与换行，不改记号）。 */
function squeeze(text: string): string {
  return text.replace(/\s+/g, " ");
}

/** 从 open（一个开括号）起做括号配平，返回配对闭括号的下标；找不到返回 -1。 */
function matchBracket(stripped: string, open: number, openCh: string, closeCh: string): number {
  let depth = 0;
  for (let i = open; i < stripped.length; i++) {
    if (stripped[i] === openCh) depth++;
    else if (stripped[i] === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 括号内的正文（不含两端括号）。 */
function balancedBody(stripped: string, open: number, openCh: string, closeCh: string): string {
  const close = matchBracket(stripped, open, openCh, closeCh);
  if (close < 0) throw new Error(`下标 ${open} 的 ${openCh} 没有配对的 ${closeCh}`);
  return stripped.slice(open + 1, close);
}

/**
 * struct 的字段名（`pub name: Type` / `pub(crate) name: Type` → name）。
 * 名字到 `{` 之间允许泛型与 where 子句（rustfmt 会把它们折成几行）；没有花括号体的
 * （单元 / 元组结构体）不算，换下一个定义。
 */
function structFieldsIn(strippedSource: string, struct: string): string[] | null {
  const match = new RegExp(`\\b(?:pub(?:\\([^)]*\\))?\\s+)?struct\\s+${struct}\\b`).exec(strippedSource);
  if (!match) return null;
  const open = strippedSource.indexOf("{", match.index + match[0].length);
  const semi = strippedSource.indexOf(";", match.index + match[0].length);
  if (open < 0 || (semi >= 0 && semi < open)) return null;
  const body = balancedBody(strippedSource, open, "{", "}");
  return [...body.matchAll(/^\s*pub(?:\([^)]*\))?\s+(\w+)\s*:/gm)].map((field) => field[1]);
}

/**
 * 某个函数的签名（`fn name` 之后到函数体 `{` 之前）与函数体。
 * 只有声明没有函数体的（trait 方法）不算。
 */
function fnIn(strippedSource: string, fnName: string): { signature: string; body: string } | null {
  const match = new RegExp(`\\bfn\\s+${fnName}\\b`).exec(strippedSource);
  if (!match) return null;
  const open = strippedSource.indexOf("{", match.index + match[0].length);
  const semi = strippedSource.indexOf(";", match.index + match[0].length);
  if (open < 0 || (semi >= 0 && semi < open)) return null;
  return {
    signature: strippedSource.slice(match.index + match[0].length, open),
    body: balancedBody(strippedSource, open, "{", "}"),
  };
}

/** `tauri::generate_handler![…]` 里登记的每一条路径（横排 / 竖排、带不带尾逗号都认）。 */
function handlerPaths(libText: string): string[] {
  const stripped = blankLiteralsAndComments(libText);
  const at = stripped.indexOf("generate_handler!");
  if (at < 0) throw new Error("找不到 generate_handler!");
  const open = stripped.indexOf("[", at);
  return balancedBody(stripped, open, "[", "]")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

interface MergeKeepRule {
  ok: boolean;
  /** 出错原因（ok = false 时）。 */
  reason?: string;
  /** 「保留现有」的键最终拿来和哪个标识符比对（应当是循环里绑定的那个文件名）。 */
  comparedTo?: string;
  loopName?: string;
}

/**
 * `import_merge` 是否按**文件名**比对「保留现有」清单：
 * 逐个主题文件 `for (文件名, …) in &包.topics`，「冲突」= 本机已有同名文件；
 * 已冲突、且清单里有与**那个文件名**同名（去首尾空白后相等）的键 → 计入跳过并继续。
 * 标识符全部从源码里认（参数名、循环绑定名、局部变量名），不写死。
 */
function mergeKeepRule(sourceText: string): MergeKeepRule {
  const stripped = blankLiteralsAndComments(sourceText);
  const fn = fnIn(stripped, "import_merge");
  if (!fn) return { ok: false, reason: "找不到带函数体的 fn import_merge" };
  const signature = squeeze(fn.signature);
  const bundleParam = /(\w+)\s*:\s*ArchiveBundle\b/.exec(signature)?.[1];
  const keepParam = /(\w+)\s*:\s*&\s*\[\s*String\s*\]/.exec(signature)?.[1];
  if (!bundleParam) return { ok: false, reason: "import_merge 没有 ArchiveBundle 参数（导入包）" };
  if (!keepParam) return { ok: false, reason: "import_merge 没有 &[String] 参数（保留现有的清单）" };

  const code = squeeze(fn.body);
  const loop = new RegExp(`for\\s*\\(\\s*(\\w+)\\s*,\\s*[^)]*\\)\\s*in\\s*&\\s*${bundleParam}\\s*\\.\\s*topics\\s*\\{`).exec(code);
  if (!loop) return { ok: false, reason: "没有逐个主题文件的循环：for (文件名, …) in &包.topics {" };
  const loopName = loop[1];

  const exists = /let\s+(\w+)\s*=\s*topic_path\s*\([\s\S]*?\)\s*\.\s*is_file\s*\(\s*\)\s*;/.exec(code);
  if (!exists) return { ok: false, reason: "找不到「本机已有同名文件」的判定（topic_path(…).is_file()）" };

  // 第二个参数先放宽成任意片段：是裸标识符才可能是「循环里的文件名」，否则（比如
  // format!(…) 拼出来的复合键）直接判违约并把它指出来。片段的结束由后面的
  // `) ) { skipped += 1; continue; }` 锚定，不会截早。
  const rule = new RegExp(
    `if\\s+${exists[1]}\\s*&&\\s*${keepParam}\\s*\\.\\s*iter\\s*\\(\\s*\\)\\s*\\.\\s*any\\s*\\(\\s*\\|\\s*(\\w+)\\s*\\|\\s*same_name\\s*\\(\\s*\\1\\s*\\.\\s*trim\\s*\\(\\s*\\)\\s*,\\s*(.+?)\\s*,?\\s*\\)\\s*,?\\s*\\)\\s*\\{\\s*skipped\\s*\\+=\\s*1\\s*;\\s*continue\\s*;\\s*\\}`,
  ).exec(code);
  if (!rule) {
    return { ok: false, reason: "找不到「已存在 且 清单里有同名键 → skipped += 1; continue;」这条规则", loopName };
  }
  const compared = rule[2];
  if (!/^\w+$/.test(compared)) {
    return {
      ok: false,
      reason: `清单里的键拿来和一个表达式（${compared}）比对，而不是循环里那个文件名「${loopName}」（层/文件之类的复合键会让「保留现有」失效）`,
      comparedTo: compared,
      loopName,
    };
  }
  if (compared !== loopName) {
    return {
      ok: false,
      reason: `清单里的键拿来和「${compared}」比对，而不是循环里那个文件名「${loopName}」（层/文件之类的复合键会让「保留现有」失效）`,
      comparedTo: compared,
      loopName,
    };
  }
  return { ok: true, comparedTo: compared, loopName };
}

const strippedCache = new Map<string, string>();
function strippedOf(source: { text: string }): string {
  let stripped = strippedCache.get(source.text);
  if (stripped === undefined) {
    stripped = blankLiteralsAndComments(source.text);
    strippedCache.set(source.text, stripped);
  }
  return stripped;
}

/** 找到定义了某个 struct 的源码，返回它的字段名。 */
function rustStructFields(struct: string): string[] {
  for (const source of RUST_SOURCES) {
    const fields = structFieldsIn(strippedOf(source), struct);
    if (fields) return [...fields].sort();
  }
  throw new Error(`Rust 里找不到带花括号体的 struct ${struct}`);
}

/** TS 接口的必填 / 可选字段名。 */
function tsInterfaceFields(iface: string): { required: string[]; optional: string[] } {
  const match = typesTs.match(new RegExp(`(?:export )?interface ${iface} \\{([^}]*)\\}`));
  if (!match) throw new Error(`types.ts 里找不到 interface ${iface}`);
  const required: string[] = [];
  const optional: string[] = [];
  for (const field of match[1].matchAll(/^\s*(\w+)(\?)?:/gm)) {
    (field[2] ? optional : required).push(field[1]);
  }
  return { required: required.sort(), optional: optional.sort() };
}

describe("跨端契约：返回形状逐字段一致（Rust ↔ TS）", () => {
  const pairs: [string, string][] = [
    ["MemoryEntry", "MemoryEntry"],
    ["MemoryMeta", "MemoryMeta"],
    ["MemoryFile", "MemoryFile"],
    ["MemoryHit", "MemoryHit"],
    ["CheckReport", "MemoryCheckReport"],
    ["MemorySettings", "MemorySettings"],
    ["InjectLogEntry", "InjectLogEntry"],
    ["InstructionView", "InstructionView"],
    ["InstructionVersion", "InstructionVersion"],
    ["PinnedItem", "PinnedItem"],
    ["PinListView", "PinListView"],
    ["PinAddResult", "PinAddResult"],
    ["PinToProjectResult", "PinToProjectResult"],
    ["MemoryCounts", "MemoryCounts"],
    ["MemoryHead", "MemoryHead"],
    ["ImportPreview", "ImportPreview"],
    ["ImportPreviewFile", "ImportPreviewRow"],
    ["ImportResult", "ImportResult"],
    ["InstructionFile", "ProjectInstructionFile"],
  ];

  for (const [rust, ts] of pairs) {
    it(`${rust} ↔ ${ts}`, () => {
      const rustFields = rustStructFields(rust);
      const { required, optional } = tsInterfaceFields(ts);
      const tsFields = [...required, ...optional];
      const missingInTs = rustFields.filter((field) => !tsFields.includes(field));
      const missingInRust = required.filter((field) => !rustFields.includes(field));
      expect(missingInTs, `${ts} 缺字段`).toEqual([]);
      // TS 的必填字段后端必须真的给；可选字段是兼容早期约定留下的（如 path / scope / conflicts）。
      expect(missingInRust, `${ts} 把后端没有的字段写成了必填`).toEqual([]);
    });
  }

  it("嵌套的会话头摘要：后端给 { scope, entry }，前端类型也是嵌套的", () => {
    expect(rustStructFields("MemoryHead")).toEqual(["entry", "scope"]);
    expect(tsInterfaceFields("MemoryHead").required).toEqual(["entry", "scope"]);
  });
});

describe("跨端契约：前端调用的命令都在注册表里", () => {
  it("api.ts 里每个命令名都经 memory_files / projects 模块注册", () => {
    const registered = new Set(handlerPaths(readFileSync(join(rustRoot, "lib.rs"), "utf-8")));
    expect(registered.size).toBeGreaterThan(100);
    const commands = [...new Set([...apiTs.matchAll(/invokeCommand<[^>]*>\(\s*"([a-z_]+)"/g)].map((m) => m[1]))];
    expect(commands.length).toBeGreaterThan(20);
    const missing = commands.filter(
      (command) => !registered.has(`commands::memory_files::${command}`) && !registered.has(`commands::projects::${command}`),
    );
    expect(missing, "没有注册的命令").toEqual([]);
  });
});

describe("跨端契约：合并导入的「保留现有」键是文件名", () => {
  it("后端按文件名比对 keep_existing（前端发的也是裸文件名）", () => {
    const merge = RUST_SOURCES.find((source) => fnIn(strippedOf(source), "import_merge") !== null);
    expect(merge, "找不到 import_merge").toBeTruthy();
    const rule = mergeKeepRule(merge!.text);
    expect(rule.ok, rule.reason).toBe(true);
    // 前端：全局层的条目发裸文件名；带了非全局层的条目才带层前缀
    expect(keepExistingKey({ file: "用户画像.md" })).toBe("用户画像.md");
    expect(keepExistingKey({ file: "用户画像.md", scope: "global" })).toBe("用户画像.md");
    expect(keepExistingKey({ file: "部署.md", scope: "project" })).toBe("project/部署.md");
  });
});

describe("守卫自检：读源码的工具对 rustfmt 的排法与改名不敏感，对违约敏感", () => {
  const SIGNATURE = "fn import_merge(bundle: ArchiveBundle, keep_existing: &[String]) -> Result<ImportResult, String> {";
  const HEAD = (bundle: string, keep: string) =>
    `fn import_merge(${bundle}: ArchiveBundle, ${keep}: &[String]) -> Result<ImportResult, String> {`;

  it("rustfmt 把条件折成三行：照常识别，比对的是循环里的文件名", () => {
    const rule = mergeKeepRule(`${SIGNATURE}
      for (name, bytes) in &bundle.topics {
        let on_disk = on_disk_name(&root, name).unwrap_or_else(|| name.clone());
        let exists = topic_path(&root, &on_disk).is_file();
        if exists
            && keep_existing
                .iter()
                .any(|keep| same_name(keep.trim(), name))
        {
          skipped += 1;
          continue;
        }
        work(bytes)?;
      }
      Ok(ImportResult { imported, skipped })
    }`);
    expect(rule).toEqual({ ok: true, comparedTo: "name", loopName: "name" });
  });

  it("闭包参数带空格、尾逗号、链式调用竖排：照常识别", () => {
    const rule = mergeKeepRule(`#[allow(clippy::too_many_lines)]
    pub(super) fn import_merge(
        bundle: ArchiveBundle,
        keep_existing: &[String],
    ) -> Result<ImportResult, String> {
        for (name, _bytes) in &bundle.topics {
            let exists = topic_path(
                &root,
                &on_disk,
            )
                .is_file();
            if exists
                && keep_existing
                    .iter()
                    .any(
                        | keep | same_name(keep.trim(), name),
                    )
            {
                skipped += 1;
                continue;
            }
        }
        Ok(())
    }`);
    expect(rule.ok, rule.reason).toBe(true);
  });

  it("改名不是契约变化：参数 / 循环绑定 / 局部变量全部换名，照常识别", () => {
    const rule = mergeKeepRule(`${HEAD("pack", "keep_list")}
      for (topic_name, entry) in &pack.topics {
        let already_there = topic_path(&root, topic_name).is_file();
        if already_there && keep_list.iter().any(|k| same_name(k.trim(), topic_name)) {
          skipped += 1;
          continue;
        }
      }
      Ok(())
    }`);
    expect(rule).toEqual({ ok: true, comparedTo: "topic_name", loopName: "topic_name" });
  });

  it("改成「层/文件」复合键：判定违约，并指出比对的对象", () => {
    const rule = mergeKeepRule(`${SIGNATURE}
      for (name, bytes) in &bundle.topics {
        let exists = topic_path(&root, name).is_file();
        if exists && keep_existing.iter().any(|keep| same_name(keep.trim(), &format!("{}/{}", scope, name))) {
          skipped += 1;
          continue;
        }
      }
      Ok(())
    }`);
    expect(rule.ok).toBe(false);
    // 用来比对的是一整段表达式（格式串抹空后剩下 `&format!( , scope, name`），不是循环里的文件名
    expect(rule.reason).toContain("而不是循环里那个文件名「name」");
    expect(rule.comparedTo).toContain("format!");
  });

  it("清单里的键不再拿来和文件名比（比的是概览行）：判定违约", () => {
    const rule = mergeKeepRule(`${SIGNATURE}
      for (name, bytes) in &bundle.topics {
        let exists = topic_path(&root, name).is_file();
        let row_file = rows.first().map(|r| r.file.clone());
        if exists && keep_existing.iter().any(|keep| same_name(keep.trim(), row_file.unwrap())) {
          skipped += 1;
          continue;
        }
      }
      Ok(())
    }`);
    expect(rule.ok).toBe(false);
  });

  it("命中「保留现有」却不再跳过（仍会覆盖）：判定违约", () => {
    const rule = mergeKeepRule(`${SIGNATURE}
      for (name, bytes) in &bundle.topics {
        let exists = topic_path(&root, name).is_file();
        if exists && keep_existing.iter().any(|keep| same_name(keep.trim(), name)) {
          imported += 1;
          continue;
        }
      }
      Ok(())
    }`);
    expect(rule.ok).toBe(false);
    expect(rule.reason).toContain("skipped += 1; continue;");
  });

  it("只有声明没有函数体：不算找到", () => {
    expect(mergeKeepRule("trait Importer { fn import_merge(bundle: ArchiveBundle, keep_existing: &[String]) -> Result<ImportResult, String>; }").ok).toBe(false);
  });

  it("struct 字段：pub(crate)、where 子句折行、文档注释里的假字段、带花括号的类型都不干扰", () => {
    const source = `use serde::Serialize;
    /// 文档：pub not_a_field: String，
    #[derive(Serialize)]
    pub struct Wide<T>
    where
        T: Clone,
    {
        /// pub also_not_a_field: u8,
        pub id: String,
        pub(crate) label: String,
        pub(crate) path: Option<std::collections::HashMap<String, Vec<u8>>>,
        // pub commented_out: bool,
        note: String, // 不是 pub，不算（序列化只看 pub 字段的约定见各 struct）
        pub exists: bool,
    }
    pub struct Unit;
    pub struct Tuple(pub u8);
    `;
    expect(structFieldsIn(blankLiteralsAndComments(source), "Wide")).toEqual(["id", "label", "path", "exists"]);
    expect(structFieldsIn(blankLiteralsAndComments(source), "Unit")).toBeNull();
    expect(structFieldsIn(blankLiteralsAndComments(source), "Tuple")).toBeNull();
    expect(structFieldsIn(blankLiteralsAndComments(source), "Missing")).toBeNull();
  });

  it("注册表：横排（末项无尾逗号）与竖排（带注释、带尾逗号）解析出同一批路径", () => {
    const horizontal = `x.invoke_handler(tauri::generate_handler![commands::a::one, commands::b::two, commands::memory_files::memory_list]);`;
    const vertical = `x.invoke_handler(tauri::generate_handler![
        // 注释里有 commands::fake::nope,
        commands::a::one,
        commands::b::two,
        commands::memory_files::memory_list,
    ]);`;
    expect(handlerPaths(horizontal)).toEqual(["commands::a::one", "commands::b::two", "commands::memory_files::memory_list"]);
    expect(handlerPaths(vertical)).toEqual(handlerPaths(horizontal));
  });
});
