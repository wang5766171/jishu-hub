/**
 * 跨端契约对照（v0.10.0 需求5 第 6 条 git 分支徽标；v0.10.1 需求2 加了工作树；与
 * features/memory/backend-contract.test.ts 同款做法）：
 * 后端 Rust struct 的序列化字段名 ↔ 前端 TS 类型必须一致；命令名必须在注册表里；
 * Rust 命令的参数名（snake → camel）↔ 前端调用时给的键名必须一致。
 *
 * 读 Rust 源码的纪律同前：先抹掉注释与字符串字面量，再按括号配平取结构；记号之间不假设空白与换行。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(__dirname, "..", "..", "..");
const rustRoot = join(repoRoot, "src-tauri", "src");
const gitBranchRs = readFileSync(join(rustRoot, "commands", "git_branch.rs"), "utf-8");
const gitWorktreeRs = readFileSync(join(rustRoot, "commands", "git_worktree.rs"), "utf-8");
const gitWorktreeDomainRs = readFileSync(join(rustRoot, "git_worktree.rs"), "utf-8");
const libRs = readFileSync(join(rustRoot, "lib.rs"), "utf-8");
const capabilityRs = readFileSync(join(rustRoot, "agent", "capability.rs"), "utf-8");
const jishuSelfRs = readFileSync(join(rustRoot, "agent", "jishu_self", "mod.rs"), "utf-8");
const typesTs = readFileSync(join(__dirname, "types.ts"), "utf-8");
const apiTs = readFileSync(join(__dirname, "api.ts"), "utf-8");

// ── 读 Rust 源码的小工具（纯函数） ──

/** 把注释、字符串 / 字符字面量抹成等长空白（保留换行）。 */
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
      const length = /^'(\\.|[^'\\])'/.exec(text.slice(i, i + 6))![0].length;
      blank(i, i + length);
      i += length;
    } else {
      i++;
    }
  }
  return out.join("");
}

/** 空白折叠成单个空格。 */
function squeeze(text: string): string {
  return text.replace(/\s+/g, " ");
}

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

function balancedBody(stripped: string, open: number, openCh: string, closeCh: string): string {
  const close = matchBracket(stripped, open, openCh, closeCh);
  if (close < 0) throw new Error(`下标 ${open} 的 ${openCh} 没有配对的 ${closeCh}`);
  return stripped.slice(open + 1, close);
}

/** struct 的花括号体。 */
function structBodyIn(strippedSource: string, struct: string): string {
  const match = new RegExp(`\\b(?:pub(?:\\([^)]*\\))?\\s+)?struct\\s+${struct}\\b`).exec(strippedSource);
  if (!match) throw new Error(`Rust 里找不到 struct ${struct}`);
  const open = strippedSource.indexOf("{", match.index + match[0].length);
  return balancedBody(strippedSource, open, "{", "}");
}

/** struct 的字段名（`pub name: Type` → name），按源码里的顺序。 */
function structFieldsIn(strippedSource: string, struct: string): string[] {
  return [...structBodyIn(strippedSource, struct).matchAll(/^\s*pub(?:\([^)]*\))?\s+(\w+)\s*:/gm)].map(
    (field) => field[1],
  );
}

/** 某个带函数体的 `fn name` 的签名（名字之后到 `{` 之前）。 */
function fnSignatureIn(strippedSource: string, fnName: string): string {
  const match = new RegExp(`\\bfn\\s+${fnName}\\b`).exec(strippedSource);
  if (!match) throw new Error(`Rust 里找不到 fn ${fnName}`);
  const open = strippedSource.indexOf("{", match.index + match[0].length);
  return strippedSource.slice(match.index + match[0].length, open);
}

/** `tauri::generate_handler![…]` 里登记的每一条路径。 */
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

/** TS 接口的字段名（按源码里的顺序）。接口可以继承别的接口（`extends X`）：字段 = 继承来的 + 自己写的。 */
function tsInterfaceFields(iface: string): string[] {
  const match = typesTs.match(new RegExp(`export interface ${iface}(?:\\s+extends\\s+(\\w+))? \\{([^}]*)\\}`));
  if (!match) throw new Error(`types.ts 里找不到 interface ${iface}`);
  const own = [...match[2].matchAll(/^\s*(\w+)(\?)?:/gm)].map((field) => field[1]);
  return match[1] ? [...tsInterfaceFields(match[1]), ...own] : own;
}

/** `#[serde(flatten)]` 的那个字段的类型：它自己不出现，换成它那个类型的字段。 */
function flattenTypeOf(strippedSource: string, struct: string): string {
  const flat = /#\[\s*serde\s*\(\s*flatten\s*\)\s*\]\s*pub\s+(\w+)\s*:\s*(\w+)/.exec(
    squeeze(structBodyIn(strippedSource, struct)),
  );
  if (!flat) throw new Error(`${struct} 里找不到 #[serde(flatten)] 字段`);
  return flat[2];
}

/** api.ts 里每个调用的命令名与参数键名。 */
function apiCalls(): Array<{ command: string; keys: string[] }> {
  return [...apiTs.matchAll(/invokeCommand<[^>]*>\(\s*"([a-z_]+)"\s*,\s*\{([^}]*)\}/g)].map((m) => ({
    command: m[1],
    keys: m[2]
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => part.split(":")[0].trim()),
  }));
}

const snakeToCamel = (name: string) => name.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());

describe("跨端契约：返回形状逐字段一致（Rust ↔ TS）", () => {
  const stripped = blankLiteralsAndComments(gitBranchRs);

  it("GitBranch / GitBranchInfo", () => {
    expect(structFieldsIn(stripped, "GitBranch").sort()).toEqual(tsInterfaceFields("GitBranch").sort());
    expect(structFieldsIn(stripped, "GitBranchInfo").sort()).toEqual(tsInterfaceFields("GitBranchInfo").sort());
  });

  it("GitPullResult = 摊平的 GitBranchInfo + summary", () => {
    const flattened = flattenTypeOf(stripped, "GitPullResult");
    expect(flattened).toBe("GitBranchInfo");
    const expected = [...structFieldsIn(stripped, "GitBranchInfo"), "summary"].sort();
    expect(tsInterfaceFields("GitPullResult").sort()).toEqual(expected);
  });

  // v0.10.1 需求2 / v0.10.2 需求16：工作树那几个形状。`GitWorktree` 定义在领域模块，
  // 两个命令文件都只是用它；`GitWorktreeTree` 是浮层里一行一棵的树。
  it("GitWorktree / GitWorktreeInfo / GitWorktreeTree / GitWorktreeKept 与 GitWorktreeRemoveResult（摊平的 GitWorktreeInfo）", () => {
    const domain = blankLiteralsAndComments(gitWorktreeDomainRs);
    const commands = blankLiteralsAndComments(gitWorktreeRs);
    expect(structFieldsIn(domain, "GitWorktree").sort()).toEqual(tsInterfaceFields("GitWorktree").sort());
    expect(structFieldsIn(commands, "GitWorktreeInfo").sort()).toEqual(tsInterfaceFields("GitWorktreeInfo").sort());
    expect(structFieldsIn(commands, "GitWorktreeTree").sort()).toEqual(tsInterfaceFields("GitWorktreeTree").sort());
    expect(structFieldsIn(commands, "GitWorktreeKept").sort()).toEqual(tsInterfaceFields("GitWorktreeKept").sort());
    expect(flattenTypeOf(commands, "GitWorktreeRemoveResult")).toBe("GitWorktreeInfo");
    const expected = [...structFieldsIn(commands, "GitWorktreeInfo"), "released", "kept"].sort();
    expect(tsInterfaceFields("GitWorktreeRemoveResult").sort()).toEqual(expected);
  });
});

describe("跨端契约：命令都注册了，参数名对得上", () => {
  const calls = apiCalls();

  it("api.ts 的九个命令都注册了：分支四个经 commands::git_branch，工作树五个经 commands::git_worktree", () => {
    const registered = new Set(handlerPaths(libRs));
    expect(calls.map((c) => c.command).sort()).toEqual([
      "git_branch_create",
      "git_branch_info",
      "git_branch_pull",
      "git_branch_switch",
      "git_worktree_enter",
      "git_worktree_info",
      "git_worktree_mode",
      "git_worktree_remove",
      "git_worktree_remove_tree",
    ]);
    const missing = calls.filter(
      (call) =>
        !registered.has(`commands::git_branch::${call.command}`) &&
        !registered.has(`commands::git_worktree::${call.command}`),
    );
    expect(missing.map((c) => c.command), "没有注册的命令").toEqual([]);
  });

  for (const call of calls) {
    it(`${call.command}：Rust 参数名（转 camel）= 前端的键名`, () => {
      // 工作树的三个命令在 commands/git_worktree.rs 里，其余在 commands/git_branch.rs
      const source = call.command.startsWith("git_worktree_") ? gitWorktreeRs : gitBranchRs;
      const signature = squeeze(fnSignatureIn(blankLiteralsAndComments(source), call.command));
      // `String` / `Option<String>` / `bool` 几种入参都算（工作树路径可选、模式开关是布尔）
      const rustParams = [...signature.matchAll(/(\w+)\s*:\s*(?:Option<)?(?:String|bool)\b/g)].map((m) => snakeToCamel(m[1]));
      expect(rustParams.length).toBeGreaterThan(0);
      expect([...rustParams].sort()).toEqual([...call.keys].sort());
    });
  }
});

// ── v0.10.1 需求2：能力位与角色（声明即出现、未声明即隐藏）──

describe("跨端契约：会话级工作树只属于声明了能力位的智能体", () => {
  it("WORKTREE_SESSION：能力位有定义；内置智能体声明了它，并给出角色访问器", () => {
    expect(blankLiteralsAndComments(capabilityRs)).toMatch(/const\s+WORKTREE_SESSION\s*=/);
    const stripped = squeeze(blankLiteralsAndComments(jishuSelfRs));
    // `capabilities()` 的函数体里列了这一位
    const capabilities = /fn\s+capabilities\s*\(\s*&\s*self\s*\)\s*->\s*AgentCapabilities\s*\{([^}]*)\}/.exec(stripped);
    expect(capabilities, "找到 capabilities()").not.toBeNull();
    expect(capabilities![1]).toMatch(/WORKTREE_SESSION/);
    // 角色访问器返回自己（别的智能体是 trait 上的默认 None）
    expect(stripped).toMatch(
      /fn\s+as_worktree_sessions\s*\(\s*&\s*self\s*\)\s*->\s*Option\s*<\s*&\s*dyn\s+WorktreeSessionAdapter\s*>\s*\{\s*Some\s*\(\s*self\s*\)\s*\}/,
    );
  });
});
