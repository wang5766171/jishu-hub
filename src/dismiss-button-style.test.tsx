/**
 * 守卫：「取消 / 关闭」是同一种次级按钮（v0.10.1 需求1 A2-3；走查「同物异形」表）。
 *
 * 走查看到的三种样子：新建任务表单的「取消」是幽灵按钮（没边框，看着像纯文字）、弹窗底栏的「取消」是描边按钮、
 * 钉住页的「返回」是手写的带箭头文字。按代码数下来全应用「取消 / 关闭」文字按钮 27 处，17 处是描边，
 * 其余 6 处幽灵、4 处手写；带「返回」的另有 3 处（2 处手写、1 处是导航菜单里的一行）。
 * 统一成描边（`<Button variant="outline">`）：它本来就是最多的那种，也是这套组件库里「次要动作」的惯例
 * （幽灵留给工具栏和菜单项）。大小跟着同一行的主按钮走，不在这里管。
 *
 * 怎么判：解析成语法树，把每个按钮显示出来的文字拼出来（字面量、`t("键")` 按中文语言包解析），
 * 文字正好是「取消」「关闭」的，或者带「返回」的，必须是 `<Button variant="outline">`。
 * 只看 `<button>` 和 `<Button>` 两种标签：别的组件里包着的按钮，等它渲染出来才会被这里看到。
 * 例外在 ALLOW 里按「文件 + 文字」登记并写明理由；登记了却不再命中的会报错。
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import zhDict from "@/i18n/zh.json";

const srcRoot = join(__dirname);

/** 不是「取消 / 关闭」的例外：键是相对 `src/` 的路径，值是文字（须原样出现）和理由。 */
const ALLOW: Record<string, Array<{ label: string; reason: string }>> = {
  // 管理页这一枚按来处有两个样子（「返回工作区」「返回任务指挥台」）；扫描认有条件表达式时登记第一种
  "pages/manage-page.tsx": [
    {
      label: "返回任务指挥台",
      reason: "管理页左栏的第一行，是导航菜单里的一项：和下面的菜单项同宽、同样悬浮才有底色。它不收起任何东西，是换一页",
    },
  ],
};

const CANCEL_CLOSE = /^(取消|关闭|Cancel|Close)$/;
const BACK = /返回/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (["__stubs__", "__mocks__", "__fixtures__", "node_modules"].includes(entry)) continue;
      out.push(...sourceFiles(full));
      continue;
    }
    if (!/\.tsx$/.test(entry) || /\.test\.tsx$/.test(entry) || /\.d\.ts$/.test(entry)) continue;
    out.push(full);
  }
  return out;
}

const dictionary = zhDict as unknown as Record<string, Record<string, string>>;
function lookup(key: string): string | undefined {
  const [head, ...rest] = key.split(".");
  let cur: unknown = dictionary[head];
  for (const part of rest) cur = cur == null ? undefined : (cur as Record<string, unknown>)[part];
  return typeof cur === "string" ? cur : undefined;
}

/** 翻译调用的中文：第一个参数是点分式的键才算。改了名的翻译函数（tr）也认。 */
function translatedText(call: ts.CallExpression): string | null {
  const first = call.arguments[0];
  if (!first || !ts.isStringLiteral(first)) return null;
  const value = lookup(first.text);
  return value === undefined ? null : value;
}

const UNKNOWN = Symbol("unknown");
type Text = string | typeof UNKNOWN;

/**
 * 一段 JSX 子节点可能显示出来的几种文字（有条件表达式时每种一个）。拼不出来的那种用 UNKNOWN 表示。
 * 图标组件不算文字。
 */
function visibleTexts(children: readonly ts.JsxChild[]): Text[] {
  const combine = (lists: Text[][]): Text[] => {
    let acc: Text[] = [""];
    for (const list of lists) {
      // 图标这类不出文字的子节点给的是空表：等于「这段不加字」，不能把前面拼好的清掉
      const options = list.length > 0 ? list : ([""] as Text[]);
      const next: Text[] = [];
      for (const left of acc) for (const right of options) next.push(left === UNKNOWN || right === UNKNOWN ? UNKNOWN : left + right);
      acc = next;
    }
    return acc;
  };
  const lists: Text[][] = [];
  for (const child of children) {
    if (ts.isJsxText(child)) lists.push([child.text.replace(/\s+/g, " ")]);
    else if (ts.isJsxExpression(child) && child.expression) lists.push(exprTexts(child.expression));
    else if (ts.isJsxElement(child)) lists.push(elementTexts(child.openingElement, child.children));
    else if (ts.isJsxSelfClosingElement(child)) lists.push(elementTexts(child, []));
  }
  return combine(lists);
}

function elementTexts(opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement, children: readonly ts.JsxChild[]): Text[] {
  const name = opening.tagName.getText();
  // 只进排版标签里找文字；别的组件（图标、徽标……）不算文字
  if (!/^(span|strong|em|b|small|div)$/.test(name)) return [];
  return visibleTexts(children);
}

function exprTexts(expr: ts.Expression): Text[] {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return [expr.text];
  if (ts.isParenthesizedExpression(expr)) return exprTexts(expr.expression);
  if (ts.isCallExpression(expr)) {
    const text = translatedText(expr);
    return text === null ? [UNKNOWN] : [text];
  }
  if (ts.isConditionalExpression(expr)) return [...exprTexts(expr.whenTrue), ...exprTexts(expr.whenFalse)];
  if (ts.isBinaryExpression(expr) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(expr.operatorToken.kind)) {
    return exprTexts(expr.right);
  }
  return [UNKNOWN];
}

/** 这个按钮属不属于「取消 / 关闭 / 返回」这一类；属于的话它显示的文字是什么。 */
function dismissLabel(element: ts.JsxElement): string | null {
  const variants = visibleTexts(element.children).map((text) => (text === UNKNOWN ? "" : text.trim()));
  if (variants.length === 0 || variants.some((text) => text === "")) return null;
  const isDismiss = (text: string) => CANCEL_CLOSE.test(text) || BACK.test(text);
  return variants.every(isDismiss) ? variants[0] : null;
}

/** 一段源码里不是描边按钮的「取消 / 关闭 / 返回」：位置 + 显示的文字。 */
export function findUnstyledDismissButtons(text: string, relPath: string): Array<{ where: string; label: string }> {
  const file = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: Array<{ where: string; label: string }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxElement(node)) {
      const tag = node.openingElement.tagName.getText();
      if (tag === "button" || tag === "Button") {
        const label = dismissLabel(node);
        if (label !== null) {
          const variant = node.openingElement.attributes.properties.find(
            (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === "variant",
          );
          const variantText = variant?.initializer && ts.isStringLiteral(variant.initializer) ? variant.initializer.text : null;
          if (tag !== "Button" || variantText !== "outline") {
            const line = file.getLineAndCharacterOfPosition(node.openingElement.getStart(file)).line + 1;
            out.push({ where: `${relPath.split(sep).join("/")}:${line}`, label });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

describe("「取消 / 关闭」是同一种次级按钮：必须是描边的 Button（v0.10.1 需求1 A2-3）", () => {
  const rel = (full: string) => relative(srcRoot, full).split(sep).join("/");
  const hits: Array<{ file: string; where: string; label: string }> = [];
  for (const full of sourceFiles(srcRoot)) {
    for (const hit of findUnstyledDismissButtons(readFileSync(full, "utf8"), rel(full))) hits.push({ file: rel(full), ...hit });
  }
  const allowed = (hit: { file: string; label: string }) => (ALLOW[hit.file] ?? []).some((entry) => entry.label === hit.label);
  const offenders = hits.filter((hit) => !allowed(hit));
  const stale: string[] = [];
  for (const [file, entries] of Object.entries(ALLOW)) {
    for (const entry of entries) {
      if (!hits.some((hit) => hit.file === file && hit.label === entry.label)) stale.push(`${file}：「${entry.label}」`);
      if (entry.reason.trim().length < 10) stale.push(`${file}：「${entry.label}」理由太短`);
    }
  }

  it("src/ 下的 .tsx 确实被扫到了", () => {
    expect(sourceFiles(srcRoot).length).toBeGreaterThan(200);
  });

  it("登记之外，没有不是描边按钮的「取消 / 关闭 / 返回」", () => {
    expect(stale, "ALLOW 里登记了但现在已不命中的条目、或理由没写").toEqual([]);
    expect(offenders.map((h) => `${h.where}  「${h.label}」`)).toEqual([]);
  });

  it("守卫自检：每种写法都认得，不是空转", () => {
    const count = (code: string) => findUnstyledDismissButtons(code, "x.tsx").length;
    const bad: Array<[string, number]> = [
      ['<Button variant="ghost">{t("common.cancel")}</Button>', 1],
      ['<Button variant="secondary">{t("common.cancel")}</Button>', 1],
      ['<Button variant="link">{t("common.cancel")}</Button>', 1],
      ['<Button variant={kind}>{t("common.cancel")}</Button>', 1],
      ['<Button>{t("common.close")}</Button>', 1],
      ['<Button size="sm">{t("common.cancel", "取消")}</Button>', 1],
      ['<button type="button">{t("common.cancel")}</button>', 1],
      ['<button>取消</button>', 1],
      ['<button title={t("memory.backToSession")}>{t("memory.backToSession")}</button>', 1],
      ['<Button variant="ghost"><ArrowLeft />{t("manage.back")}</Button>', 1],
      ['<Button variant="ghost" size="sm"><ArrowLeft className="h-4 w-4" /><span>{t("manage.back")}</span></Button>', 1],
      ['<DialogPrimitive.Close asChild><Button variant="ghost">{t("common.cancel")}</Button></DialogPrimitive.Close>', 1],
    ];
    for (const [code, want] of bad) expect(count(code), code).toBe(want);
    const good = [
      '<Button variant="outline">{t("common.cancel")}</Button>',
      '<Button variant="outline" size="sm">{t("common.cancel", "取消")}</Button>',
      '<Button variant="outline" size="xs">{t("common.close")}</Button>',
      '<Button type="button" variant="outline" size="sm" onClick={onBack}><ArrowLeft />{t("memory.backToSession")}</Button>',
      '<DialogPrimitive.Close asChild><Button variant="outline">{t("common.cancel")}</Button></DialogPrimitive.Close>',
      '<Button variant="outline"><span>{t("common.cancel")}</span></Button>',
      // 不是按钮的容器
      '<div>{t("common.cancel")}</div>',
      '<DialogPrimitive.Close><span className="sr-only">Close</span></DialogPrimitive.Close>',
      '<TwoStepButton label={t("common.cancel")} />',
      // 文字拼不出来
      '<Button variant="outline">{label}</Button>',
      '<Button size="sm">{t(key)}</Button>',
      // 不只是「取消」：忙碌时会变成别的字
      '<Button variant="ghost">{busy ? t("commandCenter.create.creating") : t("common.cancel")}</Button>',
      // 比它多的字不算这一类（「取消置顶」是一个动作）
      '<Button variant="ghost">{t("titlebar.unpinWindow")}</Button>',
      '<button>取消并删除</button>',
    ];
    for (const code of good) expect(count(code), code).toBe(0);
  });
});
