/**
 * 守卫：图标按钮必带名字（v0.10.1 需求1 A2-2；走查 UI-P1-6「没有名字的图标按钮」）。
 *
 * 只画图标、不带文字的按钮，必须写 `title` / `aria-label` / `aria-labelledby` 之一——鼠标悬浮有提示、
 * 读屏读得出来。守不住就会回潮：v0.10.0 里三处侧栏折叠钮、搜索框清除钮都是这样丢的。
 *
 * 怎么判：把 `src/` 下非测试的 .tsx 逐个解析成语法树，找 `<button>` / `<Button>`（shadcn 那个），
 * 三样都没有才算违规——
 * - 没有命名属性（`title` / `aria-label` / `aria-labelledby`，写了空串或 undefined 也算没有）；
 * - 没有当文字用的子节点（直接的文字，或 `{label}` 这类表达式；`<Icon />` 不算文字）；
 * - 没有属性展开（`{...props}`：名字可能是外面传进来的，判不了——这种写法要在 SPREAD_OK 里登记）。
 * 确实不需要名字的（纯装饰、另有可见文字在别处）在 ALLOW 里按「文件 + 行号上的那一段代码」登记，
 * 登记了却不再命中的会报错，免得登记表变成陈年旧账。
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

const srcRoot = join(__dirname);

/** 判不了的写法：名字经属性展开传进来。值是登记的理由。 */
const SPREAD_OK: Record<string, string> = {};

/** 确实不需要名字的按钮：键是「相对路径」，值是登记的那一段代码（须在该文件里原样出现）。 */
const ALLOW: Record<string, string[]> = {};

const NAME_ATTRS = ["title", "aria-label", "aria-labelledby"];
/**
 * 要查的写法：裸的 `<button>`、shadcn 的 `<Button>`，以及自己包一层、只会画图标的组件
 * （`SidebarIconButton`——走查点名的两处折叠钮就是它，只查裸按钮会漏掉）。
 */
const BUTTON_TAGS = new Set(["button", "Button", "SidebarIconButton"]);
/**
 * 不在这条守卫范围里的：开关、复选、单选、页签、选项这类控件按钮，名字该由旁边的文字经
 * `aria-labelledby` 提供，是另一类问题（单独记在测试清单 B01-CU-3 的备注里）。
 */
const CONTROL_ROLES = new Set(["switch", "checkbox", "radio", "tab", "option", "menuitem", "menuitemcheckbox", "menuitemradio", "combobox"]);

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

const isBlank = (node: ts.Node | undefined): boolean => {
  if (!node) return true;
  if (ts.isStringLiteral(node)) return node.text.trim() === "";
  if (ts.isIdentifier(node)) return node.text === "undefined";
  return false;
};

/** 名字里带 icon 的变量，按图标算（`{icon}` / `{leadingIcon}`），不算文字。 */
const looksLikeIcon = (name: string): boolean => /icon/i.test(name);

/**
 * 按钮里的一段子内容渲染出来是不是文字。拿不准的（变量、函数调用）按「是」算——这条守卫抓的是
 * 「里面只有一个图标组件」这种一眼能看出来的写法，不追求把每种可能都判死。
 */
function rendersText(expr: ts.Expression | undefined): boolean {
  if (!expr || isBlank(expr)) return false;
  if (ts.isJsxElement(expr) || ts.isJsxSelfClosingElement(expr) || ts.isJsxFragment(expr)) return false;
  if (ts.isIdentifier(expr)) return !(expr.text === "null" || looksLikeIcon(expr.text));
  if (ts.isConditionalExpression(expr)) return rendersText(expr.whenTrue) || rendersText(expr.whenFalse);
  if (ts.isBinaryExpression(expr)) {
    const kind = expr.operatorToken.kind;
    if (kind === ts.SyntaxKind.AmpersandAmpersandToken || kind === ts.SyntaxKind.BarBarToken || kind === ts.SyntaxKind.QuestionQuestionToken) {
      return rendersText(expr.left) || rendersText(expr.right);
    }
    return true;
  }
  if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return false;
  if (ts.isCallExpression(expr)) {
    // `.map(...)` 这类返回的是一组元素，不是文字
    const callee = expr.expression;
    if (ts.isPropertyAccessExpression(callee) && /^(map|flatMap|filter|reduce|slice|concat|toReversed|toSorted)$/.test(callee.name.text)) return false;
    return true;
  }
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr) || ts.isSatisfiesExpression(expr)) {
    return rendersText(expr.expression);
  }
  if (ts.isArrayLiteralExpression(expr)) return expr.elements.some((el) => ts.isExpression(el) && rendersText(el));
  if (ts.isObjectLiteralExpression(expr) || ts.isNewExpression(expr)) return false;
  return true;
}

/** 一段源码，返回其中的图标按钮违规：位置 + 那一行代码。 */
export function findUnnamedButtons(text: string, relPath: string): Array<{ where: string; line: number; code: string }> {
  const file = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: Array<{ where: string; line: number; code: string }> = [];
  const lineOf = (node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  const visit = (node: ts.Node): void => {
    const opening = ts.isJsxOpeningElement(node) ? node : ts.isJsxSelfClosingElement(node) ? node : null;
    if (opening && BUTTON_TAGS.has(opening.tagName.getText(file))) {
      let named = false;
      let spread = false;
      let controlRole = false;
      for (const attr of opening.attributes.properties) {
        if (ts.isJsxSpreadAttribute(attr)) {
          spread = true;
          continue;
        }
        const name = attr.name.getText(file);
        if (name === "role" && attr.initializer && ts.isStringLiteral(attr.initializer) && CONTROL_ROLES.has(attr.initializer.text)) {
          controlRole = true;
          continue;
        }
        if (!NAME_ATTRS.includes(name)) continue;
        const init = attr.initializer;
        // 写了 title={cond ? "x" : undefined} 这种：按「有」算——至少有一种情况会有名字
        named = !(init && ts.isJsxExpression(init) && isBlank(init.expression)) && !(init && ts.isStringLiteral(init) && init.text.trim() === "");
      }
      // 按钮里任何一层里有文字就算有名字（读屏取的就是按钮里的全部文字）
      let hasText = false;
      if (ts.isJsxElement(opening.parent)) {
        const scan = (child: ts.Node): void => {
          if (ts.isJsxText(child) && child.text.trim() !== "") hasText = true;
          else if (ts.isJsxExpression(child) && ts.isJsxElement(child.parent) && rendersText(child.expression)) hasText = true;
          if (!hasText) ts.forEachChild(child, scan);
        };
        scan(opening.parent);
      }
      if (!named && !hasText && !controlRole) {
        out.push({
          where: `${relPath.split(sep).join("/")}:${lineOf(opening)}`,
          line: lineOf(opening),
          code: spread ? "__spread__" : text.split(/\r?\n/)[lineOf(opening) - 1].trim(),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

/**
 * 开关也要有名字（v0.10.1 需求1 A2-3）：读屏软件对一颗没有名字的开关只会读「开关，已打开」，
 * 不知道它管的是哪一项。要查的写法：手写的开关按钮（`<button role="switch">`）和共用的开关组件
 * （`<Switch>`，里面就是一颗 role="switch" 的按钮）。名字可以是 `aria-label` / `aria-labelledby`
 * （写了空串或 undefined 也算没有），或者按钮里自己的文字。别的控件（复选、单选、页签、选项）不在这条里。
 */
export function findUnnamedSwitches(text: string, relPath: string): Array<{ where: string; line: number; code: string }> {
  const file = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: Array<{ where: string; line: number; code: string }> = [];
  const lineOf = (node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  const visit = (node: ts.Node): void => {
    const opening = ts.isJsxOpeningElement(node) ? node : ts.isJsxSelfClosingElement(node) ? node : null;
    if (opening) {
      const tag = opening.tagName.getText(file);
      let isSwitch = tag === "Switch";
      let named = false;
      let spread = false;
      for (const attr of opening.attributes.properties) {
        if (ts.isJsxSpreadAttribute(attr)) {
          spread = true;
          continue;
        }
        const name = attr.name.getText(file);
        if (name === "role" && tag === "button" && attr.initializer && ts.isStringLiteral(attr.initializer) && attr.initializer.text === "switch") {
          isSwitch = true;
          continue;
        }
        if (!["aria-label", "aria-labelledby"].includes(name)) continue;
        const init = attr.initializer;
        named = !(init && ts.isJsxExpression(init) && isBlank(init.expression)) && !(init && ts.isStringLiteral(init) && init.text.trim() === "");
      }
      if (isSwitch && !named && !spread) {
        let hasText = false;
        if (ts.isJsxElement(opening.parent)) {
          const scan = (child: ts.Node): void => {
            if (ts.isJsxText(child) && child.text.trim() !== "") hasText = true;
            else if (ts.isJsxExpression(child) && ts.isJsxElement(child.parent) && rendersText(child.expression)) hasText = true;
            if (!hasText) ts.forEachChild(child, scan);
          };
          scan(opening.parent);
        }
        if (!hasText) {
          const line = lineOf(opening);
          out.push({ where: `${relPath.split(sep).join("/")}:${line}`, line, code: text.split(/\r?\n/)[line - 1].trim() });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

describe("图标按钮必带名字（v0.10.1 需求1 A2-2）", () => {
  const rel = (full: string) => relative(srcRoot, full).split(sep).join("/");
  const files = sourceFiles(srcRoot);
  const hits: Array<{ file: string; where: string; line: number; code: string }> = [];
  for (const full of files) {
    for (const hit of findUnnamedButtons(readFileSync(full, "utf8"), rel(full))) {
      hits.push({ file: rel(full), ...hit });
    }
  }
  // 属性展开的：登记过才算过
  const spreadUnregistered = hits.filter((h) => h.code === "__spread__" && !(h.file in SPREAD_OK));
  const rest = hits.filter((h) => h.code !== "__spread__");
  // 登记表里每一条都要对应一个真实存在的违规；每个违规也要有登记
  const allowed = new Set<string>();
  const allowStale: string[] = [];
  for (const [file, codes] of Object.entries(ALLOW)) {
    for (const code of codes) {
      const hit = rest.find((h) => h.file === file && h.code === code);
      if (hit) allowed.add(`${hit.file}:${hit.line}`);
      else allowStale.push(`${file}：${code.slice(0, 70)}`);
    }
  }
  const offenders = rest.filter((h) => !allowed.has(`${h.file}:${h.line}`));

  it("src/ 下的 .tsx 确实被扫到了", () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it("没有名字的图标按钮：0 处（登记过的除外）", () => {
    expect(allowStale, "ALLOW 里登记了但现在已不命中的条目").toEqual([]);
    expect(spreadUnregistered.map((h) => `${h.file}:${h.line}`), "属性展开写法没在 SPREAD_OK 里登记").toEqual([]);
    expect(offenders.map((h) => `${h.file}:${h.line}  ${h.code.slice(0, 90)}`)).toEqual([]);
  });

  it("守卫自检：每种写法都认得，不是空转", () => {
    const bad = [
      '<button onClick={go}><X className="h-3 w-3" /></button>',
      '<button type="button" onClick={go}>\n  <Icon />\n</button>',
      '<Button variant="ghost" size="icon" onClick={go}>{icon}</Button>',
      '<button title="" onClick={go}><X /></button>',
      '<button aria-label={undefined} onClick={go}><X /></button>',
    ];
    for (const code of bad) expect(findUnnamedButtons(code, "x.tsx"), code).toHaveLength(1);
    const good = [
      '<button title="关闭" onClick={go}><X /></button>',
      '<button aria-label="关闭" onClick={go}><X /></button>',
      '<button aria-labelledby="x" onClick={go}><X /></button>',
      '<button onClick={go}>关闭</button>',
      '<button onClick={go}>\n  {label}\n</button>',
      '<Button onClick={go}><Plus /> 新建</Button>',
      '<button title={open ? "收起" : "展开"} onClick={go}><Icon /></button>',
      // 至少有一种情况会有名字：按「有」算
      '<button title={open ? "收起" : undefined} onClick={go}>\n  <Icon />\n</button>',
      // 文字藏在里面几层也算
      '<button onClick={go}>\n  <div>\n    <span>{meta.label}</span>\n    <Check />\n  </div>\n</button>',
      '<div title="不是按钮"><X /></div>',
      '<IconButton title="关闭" />',
    ];
    for (const code of good) expect(findUnnamedButtons(code, "x.tsx"), code).toHaveLength(0);
    // 图标在条件两边的，也算图标按钮；属性展开的单独标出来、要登记
    expect(findUnnamedButtons('<button onClick={go}>{open ? <ChevronUp /> : <ChevronDown />}</button>', "x.tsx")).toHaveLength(1);
    expect(findUnnamedButtons('<button {...props} className="x"><Icon /></button>', "x.tsx").map((h) => h.code)).toEqual(["__spread__"]);
    // 包了一层的图标钮组件同样要查（走查点名的两处折叠钮就是漏在这里）；开关类控件不在这条守卫里
    expect(findUnnamedButtons('<SidebarIconButton onClick={collapse}>\n  <PanelLeftClose className="h-4 w-4" />\n</SidebarIconButton>', "x.tsx")).toHaveLength(1);
    expect(findUnnamedButtons('<SidebarIconButton title="收起侧栏" onClick={collapse}>\n  <PanelLeftClose className="h-4 w-4" />\n</SidebarIconButton>', "x.tsx")).toHaveLength(0);
    expect(findUnnamedButtons('<button type="button" role="switch" aria-checked={on} onClick={toggle} className="h-5 w-9" />', "x.tsx")).toHaveLength(0);
  });
});

describe("开关有读屏名字（v0.10.1 需求1 A2-3）", () => {
  const rel = (full: string) => relative(srcRoot, full).split(sep).join("/");
  const files = sourceFiles(srcRoot);
  const hits: Array<{ file: string; where: string; line: number; code: string }> = [];
  for (const full of files) {
    for (const hit of findUnnamedSwitches(readFileSync(full, "utf8"), rel(full))) {
      hits.push({ file: rel(full), ...hit });
    }
  }
  const offenders = hits.filter((h) => h.code !== "__spread__");

  it("src/ 下的 .tsx 确实被扫到了", () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it("没有名字的开关：0 处", () => {
    expect(offenders.map((h) => `${h.where}  ${h.code.slice(0, 90)}`)).toEqual([]);
  });

  it("守卫自检：每种写法都认得，不是空转", () => {
    const bad = [
      '<button type="button" role="switch" aria-checked={on} onClick={toggle} className="h-5 w-9"><span /></button>',
      '<button type="button" role="switch" aria-checked={on} aria-label="" onClick={toggle} />',
      '<button type="button" role="switch" aria-checked={on} aria-label={undefined} onClick={toggle} />',
      '<Switch checked={on} onCheckedChange={set} />',
      '<Switch checked={on} onCheckedChange={set}>\n  <span className="thumb" />\n</Switch>',
    ];
    for (const code of bad) expect(findUnnamedSwitches(code, "x.tsx"), code).toHaveLength(1);
    const good = [
      '<button type="button" role="switch" aria-checked={on} aria-label="启用" onClick={toggle} />',
      '<button type="button" role="switch" aria-checked={on} aria-labelledby="row-name" onClick={toggle} />',
      '<button type="button" role="switch" aria-checked={on} aria-label={on ? "已开" : "已关"} onClick={toggle} />',
      '<Switch checked={on} onCheckedChange={set} aria-label="启用" />',
      '<Switch checked={on} onCheckedChange={set} aria-labelledby="x" />',
      '<Switch checked={on} onCheckedChange={set}>\n  {label}\n</Switch>',
      // 别的控件不在这条里；不是开关的按钮归图标按钮那一条
      '<button type="button" role="checkbox" aria-checked={on} onClick={toggle} />',
      '<div role="switch" aria-checked={on} onClick={toggle} />',
    ];
    for (const code of good) expect(findUnnamedSwitches(code, "x.tsx"), code).toHaveLength(0);
  });
});
