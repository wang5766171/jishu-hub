/**
 * 跨端契约对照（v0.10.1 需求6 跨智能体会话共享）：后端 Rust 结构体的字段名 ↔ 前端 TS 接口字段名
 * 逐字段一致；命令名 ↔ `lib.rs` 注册 ↔ `api.ts` 调用 ↔ 入参名（Rust snake_case 形参 = 前端 camelCase 键）；
 * 错误前缀、事件名两边对得上；两份词典里 `sessionHandoff` 的键集相同。
 *
 * 写法同 `pages/cross-boundary-contract.test.ts`：读源码做断言，字段漂移在这里变成红灯。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(__dirname, "..", "..", "..");
const read = (...parts: string[]) => readFileSync(join(repoRoot, ...parts), "utf-8");

const modelRs = read("src-tauri", "src", "session_handoff", "model.rs");
const serviceRs = read("src-tauri", "src", "session_handoff", "service.rs");
const commandsRs = read("src-tauri", "src", "commands", "session_handoff.rs");
const libRs = read("src-tauri", "src", "lib.rs");
const promptsRs = read("src-tauri", "src", "agent", "internal_prompts.rs");
const typesTs = read("src", "features", "session-handoff", "types.ts");
const apiTs = read("src", "features", "session-handoff", "api.ts");
const zh = JSON.parse(read("src", "i18n", "zh.json")) as Record<string, unknown>;
const en = JSON.parse(read("src", "i18n", "en.json")) as Record<string, unknown>;

/** 从 `openIndex`（指向 `{`）起按花括号配平取出一段正文。 */
function balancedBody(source: string, openIndex: number): string {
  let depth = 0;
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex + 1, i);
    }
  }
  throw new Error("花括号不配平");
}

/** Rust 源文件里某个 struct 的正文（连属性）；`pub struct` 与 `pub(crate) struct` 都认。 */
function rustStructBody(rs: string, struct: string): string {
  const m = new RegExp(`pub(?:\\(crate\\))? struct ${struct} \\{`).exec(rs);
  if (!m || m.index === undefined) throw new Error(`struct ${struct} not found`);
  return balancedBody(rs, m.index + m[0].length - 1);
}

/** Rust struct 的字段名（`pub name: Type,`），跳过测试模块。 */
function rustStructFields(rs: string, struct: string, file: string): string[] {
  const body = rustStructBody(rs, struct);
  // `#[cfg(test)]` 标注的字段不出现在线上。
  const online = body.replace(/#\[cfg\(test\)\]\s*pub \w+:[^,]*,/g, "");
  const fields = [...online.matchAll(/^\s*pub (\w+):/gm)].map((x) => x[1]);
  if (!fields.length) throw new Error(`struct ${struct} 在 ${file} 里没有字段`);
  return fields;
}

/** TS 接口自己的字段名；认 `interface X {` 与 `interface X extends Y {`。 */
function tsInterfaceFields(ts: string, iface: string): string[] {
  const m = new RegExp(`(?:export )?interface ${iface}(?: extends \\w+)? \\{`).exec(ts);
  if (!m || m.index === undefined) throw new Error(`interface ${iface} not found`);
  const body = balancedBody(ts, m.index + m[0].length - 1)
    // 去掉块注释（注释里的「字段：」不算）。
    .replace(/\/\*[\s\S]*?\*\//g, "");
  return [...body.matchAll(/^\s*(\w+)(\?)?:/gm)].map((x) => x[1]);
}

const sortedFields = (xs: string[]) => [...xs].sort();
const toCamel = (name: string) => name.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());

describe("跨端契约：聚合会话返回值（Rust struct ↔ TS interface，snake_case 字段逐一对齐）", () => {
  it.each([
    ["HandoffSession", modelRs, "model.rs", "HandoffSession"],
    ["HandoffSegment", modelRs, "model.rs", "HandoffSegment"],
    ["SegmentMessages", serviceRs, "service.rs", "SegmentMessages"],
  ])("Rust %s ↔ TS %s 字段集合一致", (rustStruct, rs, file, iface) => {
    expect(sortedFields(tsInterfaceFields(typesTs, iface))).toEqual(sortedFields(rustStructFields(rs, rustStruct, file)));
  });

  it("来源的标签取值：conversation / step", () => {
    const enumAt = /pub enum HandoffOrigin \{/.exec(modelRs);
    expect(enumAt, "应有 enum HandoffOrigin").toBeTruthy();
    const body = balancedBody(modelRs, enumAt!.index + enumAt![0].length - 1);
    expect(body).toContain("Conversation");
    expect(body).toContain("Step");
    expect(modelRs).toMatch(/#\[serde\(tag = "kind", rename_all = "snake_case"\)\]\s*pub enum HandoffOrigin/);
    expect(typesTs).toContain('| { kind: "step"; task_id: string; step_id: string }');
    expect(typesTs).toContain('| { kind: "conversation" }');
  });
});

describe("跨端契约：命令（命令名 ↔ lib.rs 注册 ↔ api.ts 调用 ↔ 入参名）", () => {
  const rustCommands = [...commandsRs.matchAll(/#\[tauri::command\]\s*pub\(crate\) async fn (session_handoff_\w+)/g)].map((m) => m[1]);
  const apiCommands = [...new Set([...apiTs.matchAll(/"(session_handoff_\w+)"/g)].map((m) => m[1]))];

  it("Rust 命令清单（锚定，防止无意增删）", () => {
    expect([...rustCommands].sort((a, b) => a.localeCompare(b))).toEqual([
      "session_handoff_earlier_messages",
      "session_handoff_for_step",
      "session_handoff_get",
      "session_handoff_lookup",
      "session_handoff_redo_step",
      "session_handoff_switch",
    ]);
  });

  it("api.ts 调用的每个命令后端都有，且都注册进了 generate_handler!", () => {
    expect(sortedFields(apiCommands)).toEqual(sortedFields(rustCommands));
    for (const name of rustCommands) {
      expect(libRs, `${name} 应注册进 generate_handler!`).toContain(`commands::session_handoff::${name},`);
    }
  });

  /** 对象字面量的键（`{ agentId }` 简写也算）；字面量到第一个 `}` 为止。 */
  function literalKeys(body: string): string[] {
    return body
      .slice(0, body.indexOf("}"))
      .split(/\n|,/)
      .map((item) => item.trim())
      .filter((item) => item !== "")
      .map((item) => item.split(":")[0].trim())
      .filter((key) => /^[A-Za-z]+$/.test(key));
  }

  /** api.ts 里某个命令的入参键。 */
  function apiArgs(name: string): string[] {
    const at = apiTs.indexOf(`"${name}"`);
    if (at < 0) throw new Error(`api.ts 没有调用 ${name}`);
    const rest = apiTs.slice(at + name.length + 2);
    const open = rest.match(/^\s*,\s*(?:<[^>]*>)?\s*\{/);
    if (!open) throw new Error(`api.ts 里 ${name} 的入参不是对象字面量`);
    return literalKeys(rest.slice(open[0].length));
  }

  /** Rust 命令的业务形参名（去掉框架注入的 app），转成 camelCase。 */
  function rustArgs(name: string): string[] {
    const m = new RegExp(`fn ${name}\\(([\\s\\S]*?)\\)\\s*->`).exec(commandsRs);
    if (!m) throw new Error(`Rust 里找不到命令 ${name}`);
    return [...m[1].matchAll(/^\s*(\w+):/gm)]
      .map((x) => x[1])
      .filter((param) => param !== "app")
      .map(toCamel);
  }

  it.each(rustCommands)("%s：api.ts 的入参名 = Rust 形参名的 camelCase", (name) => {
    expect(sortedFields(apiArgs(name))).toEqual(sortedFields(rustArgs(name)));
  });
});

describe("跨端契约：错误前缀、事件名、注入标记", () => {
  it("Rust 的四个错误前缀常量与前端认的前缀逐个一致", () => {
    const rustPrefixes = [...modelRs.matchAll(/pub const (ERR_\w+): &str = "([A-Z_]+:)";/g)].map((m) => m[2]);
    expect(rustPrefixes.length).toBeGreaterThan(0);
    const m = apiTs.match(/export const HANDOFF_ERROR_PREFIXES = \[([\s\S]*?)\] as const;/);
    expect(m, "api.ts 应有 HANDOFF_ERROR_PREFIXES").toBeTruthy();
    const tsPrefixes = [...m![1].matchAll(/"([A-Z_]+:)"/g)].map((x) => x[1]);
    expect(sortedFields(tsPrefixes)).toEqual(sortedFields(rustPrefixes));
  });

  it("时间线上「换执行者重做」的事件种类只有一个出处（后端常量）", () => {
    expect(modelRs).toContain('pub const EVENT_STEP_REDO_SWITCHED: &str = "step_redo_switched";');
  });

  it("内部提示词的标记对成对，并且在回放剥离链里", () => {
    const open = /pub const HANDOFF_OPEN: &str = "([^"]+)"/.exec(promptsRs)?.[1];
    const close = /pub const HANDOFF_CLOSE: &str = "([^"]+)"/.exec(promptsRs)?.[1];
    expect(open).toBe("<JISHU-AGENT-HANDOFF>");
    // 闭合标记 = 起始标记把首个 `<` 换成 `</`。
    expect(close).toBe(open!.replace("<", "</"));
    const strip = /pub fn strip_internal_prompts\(text: &str\) -> String \{([\s\S]*?)\n\}/.exec(promptsRs);
    expect(strip, "应有 strip_internal_prompts").toBeTruthy();
    expect(strip![1]).toContain("strip_handoff_block(");
  });
});

describe("跨端契约：文案", () => {
  const flatKeys = (value: unknown, prefix = ""): string[] => {
    if (value === null || typeof value !== "object") return [prefix];
    return Object.entries(value as Record<string, unknown>).flatMap(([key, inner]) => flatKeys(inner, prefix ? `${prefix}.${key}` : key));
  };

  it("zh / en 的 sessionHandoff 键集相同", () => {
    expect(sortedFields(flatKeys(en.sessionHandoff))).toEqual(sortedFields(flatKeys(zh.sessionHandoff)));
    expect(flatKeys(zh.sessionHandoff).length).toBeGreaterThan(30);
  });
});
