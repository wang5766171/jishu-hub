/**
 * jishu-lead-action 契约测试（v0.10.3 需求3 批次04 反馈）：
 *
 * 防什么：`jishu_action` 的参数表是主智能体的能力清单——话术（`resources/prompts/task-talk-*.md`）
 * 教它写的字段、引擎（`command_center` 的解析与校验）收得下的字段，参数表没声明它就不会交。
 * 批次04 的反馈就是这么来的：话术教过 add_step 写 `"session": 3` 沿用会话、引擎五条件校验都
 * 在，参数表没有 session——话术承诺的能力被工具层吞了，该接原会话的活全被派成新会话。
 * 同族缺口当时一并清了：方案 steps[] 的 session / provider / model / role / agent_source、
 * tag 动作的参数（都教过、都收得下、都没暴露）。
 *
 * 怎么判：用 TypeScript 解析器把注册工具的参数对象抽出来（含条件 spread 与 steps[] 项内层），
 * 拿声明过的字段集；话术那边抽每个动作示例行的 JSON 键与括注里 `"key":` 形式的引用、
 * plan-format 样例的 steps[0] 键、split-rules 规则里的引号键——逐一断言「话术教的 ⊆ 参数表
 * 声明的」。以后话术再教新字段而工具面没跟上，这里直接红。
 *
 * tsc 不扫这个目录（同 bundled-extensions.parse.test.ts 的处境）；用 vitest 收集。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionText = readFileSync(path.join(here, "jishu-lead-action.ts"), "utf8");
const source = ts.createSourceFile(
  "jishu-lead-action.ts",
  extensionText,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TS,
);

// ── 从 AST 抽参数表 ──────────────────────────────────────────────────────

function propertyNamesOf(literal: ts.ObjectLiteralExpression): string[] {
  const names: string[] = [];
  for (const member of literal.properties) {
    if (ts.isPropertyAssignment(member)) {
      names.push(member.name.getText(source).replace(/^["']|["']$/g, ""));
    } else if (ts.isSpreadAssignment(member)) {
      // 条件 spread（`...(cond ? { a, b } : {})`）：抽真分支对象里的字段。
      let inner: ts.Expression = member.expression;
      if (ts.isParenthesizedExpression(inner)) inner = inner.expression;
      if (ts.isConditionalExpression(inner)) {
        for (const branch of [inner.whenTrue, inner.whenFalse]) {
          if (ts.isObjectLiteralExpression(branch)) names.push(...propertyNamesOf(branch));
        }
      }
    }
  }
  return names;
}

function findRegisterToolArgument(): ts.ObjectLiteralExpression | undefined {
  let found: ts.ObjectLiteralExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "registerTool" &&
      node.arguments.length > 0 &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      found = node.arguments[0];
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function firstObjectArgumentOf(call: ts.Expression): ts.ObjectLiteralExpression | undefined {
  if (!ts.isCallExpression(call)) return undefined;
  const arg = call.arguments[0];
  return arg && ts.isObjectLiteralExpression(arg) ? arg : undefined;
}

const toolObject = findRegisterToolArgument();
if (!toolObject) {
  throw new Error("registerTool({…}) 没找到——扩展的结构变了，守卫要跟着改");
}

const parametersProperty = toolObject.properties
  .filter(ts.isPropertyAssignment)
  .find((member) => member.name.getText(source) === "parameters");
if (!parametersProperty) {
  throw new Error("parameters 没找到——扩展的结构变了，守卫要跟着改");
}

const parametersObject = firstObjectArgumentOf(parametersProperty.initializer);
if (!parametersObject) {
  throw new Error("parameters 的 Type.Object({…}) 没找到——扩展的结构变了，守卫要跟着改");
}

/** throw 兜底后的非空别名（TS 的收窄不进下面的闭包，用它拿确定的类型）。 */
const paramsRoot: ts.ObjectLiteralExpression = parametersObject;

/** 顶层参数（含 scheduling / tag 两个条件 spread 里的）。 */
const topLevelParams = new Set(propertyNamesOf(paramsRoot));

/** steps[] 项的字段（Type.Array(Type.Object({…})) 内层；中间可能隔着 Type.Optional 这类包装调用）。 */
function stepsItemParams(): string[] {
  const steps = paramsRoot
    .properties.filter(ts.isPropertyAssignment)
    .find((member) => member.name.getText(source) === "steps");
  if (!steps) return [];
  let inner = steps.initializer;
  // 一层层剥 Type.Optional / Type.Array 这类包装调用，直到参数位上是一个对象字面量。
  for (;;) {
    if (ts.isObjectLiteralExpression(inner)) return propertyNamesOf(inner);
    if (ts.isCallExpression(inner) && inner.arguments.length > 0) {
      inner = inner.arguments[0];
      continue;
    }
    return [];
  }
}
const stepsParams = new Set(stepsItemParams());

/** 顶层某参数的 Type 构建器名（`session: Type.Optional(Type.String(…))` → "String"）。
 * 参数可能在条件 spread 里（scheduling / tag 分支），所以也要下钻那些分支找。 */
function builderOfTopLevel(name: string): string | undefined {
  const literals: ts.ObjectLiteralExpression[] = [paramsRoot];
  for (const member of paramsRoot.properties) {
    if (!ts.isSpreadAssignment(member)) continue;
    let inner: ts.Expression = member.expression;
    if (ts.isParenthesizedExpression(inner)) inner = inner.expression;
    if (ts.isConditionalExpression(inner)) {
      for (const branch of [inner.whenTrue, inner.whenFalse]) {
        if (ts.isObjectLiteralExpression(branch)) literals.push(branch);
      }
    }
  }
  for (const literal of literals) {
    const member = literal.properties
      .filter(ts.isPropertyAssignment)
      .find((candidate) => candidate.name.getText(source) === name);
    if (!member) continue;
    let call = member.initializer;
    if (ts.isCallExpression(call) && call.arguments.length > 0) call = call.arguments[0];
    if (ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression)) {
      return call.expression.name.text;
    }
  }
  return undefined;
}

// ── 话术侧抽「教的字段」───────────────────────────────────────────────

const promptsDir = path.resolve(here, "..", "prompts");
const promptText = (name: string): string =>
  readFileSync(path.join(promptsDir, name), "utf8");

/** 一行里 `"key":` 形式引用到的字段（JSON 示例与括注一起算）。 */
function referencedKeys(line: string): string[] {
  return [...line.matchAll(/"(\w+)"\s*:/g)].map((match) => match[1]);
}

/** how-to-answer 里每个动作示例行：`{"type": "…", …}` 开头，键 + 括注引用归到那个动作名下。 */
function actionKeysFromHowToAnswer(): Map<string, Set<string>> {
  const byAction = new Map<string, Set<string>>();
  for (const line of promptText("task-talk-how-to-answer.md").split(/\r?\n/)) {
    if (!line.includes('{"type"')) continue;
    const kind = /"type"\s*:\s*"(\w+)"/.exec(line)?.[1];
    if (!kind) continue;
    const keys = byAction.get(kind) ?? new Set<string>();
    for (const key of referencedKeys(line)) keys.add(key);
    byAction.set(kind, keys);
  }
  return byAction;
}

// ── 用例 ────────────────────────────────────────────────────────────────

describe("jishu_action 工具面与话术 / 引擎一致（批次04 反馈）", () => {
  it("add_step 参数区声明 session 且是字符串（沿用会话的入口）", () => {
    expect(topLevelParams.has("session"), "参数表要有 session（R3D-1）").toBe(true);
    expect(builderOfTopLevel("session"), "session 要声明成字符串（序号 / id，数字由引擎宽收）").toBe("String");
    expect(extensionText).toContain("LEAD_TAG_ENV");
  });

  it("steps[] 项声明方案步骤的全部生效字段（session / provider / model / role / agent_source）", () => {
    for (const field of ["session", "provider", "model", "role", "agent_source"]) {
      expect(stepsParams.has(field), `steps[] 项要有 ${field}（R3D-2）`).toBe(true);
    }
    // 既有字段不丢。
    for (const field of ["id", "title", "instruction", "project", "depends_on", "agent", "worktree"]) {
      expect(stepsParams.has(field), `steps[] 项的既有字段 ${field} 不能丢`).toBe(true);
    }
  });

  it("tag 动作的参数在工具面（带 JISHU_LEAD_TAG 开关门）", () => {
    expect(topLevelParams.has("tag"), "参数表要有 tag（R3D-3）").toBe(true);
    expect(extensionText, "扩展源要引用 JISHU_LEAD_TAG 开关").toContain("JISHU_LEAD_TAG");
    // type 的枚举描述要列上 tag（scheduling 版），agent 的描述要覆盖 tag 用法。
    expect(extensionText).toContain("/ tag");
    expect(extensionText).toContain("tag：要贴标签的智能体 id");
  });

  it("话术教的动作字段 ⊆ 参数表声明（how-to-answer 示例行 + 括注引用）", () => {
    const byAction = actionKeysFromHowToAnswer();
    expect(byAction.size, "how-to-answer 的动作示例行一个没抽到——话术或守卫变了").toBeGreaterThan(4);
    for (const [kind, keys] of byAction) {
      for (const key of keys) {
        expect(
          topLevelParams.has(key),
          `话术教 ${kind} 写 "${key}"，参数表没有它（R3D-4）——就是批次04 用户报的那类缺口`,
        ).toBe(true);
      }
    }
    // add_step 的括注明确教过沿用会话——这一条单独钉住（批次04 的主修）。
    expect(byAction.get("add_step")?.has("session"), "how-to-answer 的 add_step 行要抽到 session").toBe(true);
  });

  it("话术教的方案步骤字段 ⊆ steps[] 项字段（plan-format 样例 + split-rules 规则）", () => {
    const referenced = new Set<string>();
    // plan-format 的样例行：{"title": …, "steps": [{…}]}——steps[0] 的键都要在 steps[] 项里。
    for (const line of promptText("task-plan-format.md").split(/\r?\n/)) {
      if (!line.includes('"steps"')) continue;
      // 行首可能带 {{#worktree}} 这类模板标记，先剥掉再抽 JSON。
      const json = /\{.*\}/.exec(line.replace(/\{\{[^}]*\}\}/g, ""))?.[0];
      expect(json, `plan-format 样例行抽不出 JSON：${line}`).toBeTruthy();
      const parsed = JSON.parse(json!) as { steps?: Array<Record<string, unknown>> };
      for (const key of Object.keys(parsed.steps?.[0] ?? {})) referenced.add(key);
    }
    // split-rules 规则里的 `"key":` 引用（session / provider / model 的写法规则）。
    for (const line of promptText("task-split-rules.md").split(/\r?\n/)) {
      for (const key of referencedKeys(line)) referenced.add(key);
    }
    expect(referenced.has("session"), "split-rules / plan-format 要教过 session").toBe(true);
    for (const key of referenced) {
      expect(
        stepsParams.has(key),
        `话术教方案步骤写 "${key}"，steps[] 参数没有它（R3D-4）`,
      ).toBe(true);
    }
  });

  it("executors 话术教了 tag 动作 → 参数表必须有 tag（一致性）", () => {
    const executors = promptText("task-talk-executors.md");
    expect(executors).toContain('type 为 "tag"');
    expect(topLevelParams.has("tag"), "话术教了 tag 动作，参数表没有它").toBe(true);
  });
});
