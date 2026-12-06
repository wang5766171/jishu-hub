/**
 * 守卫：按钮的焦点框只在键盘操作时出现（v0.10.1 需求1 A1-4 留给 A2-3 的半句「focus-visible 键盘模态才出现」）。
 *
 * 鼠标点过的按钮也会获得焦点。类名里写 `focus:ring-2` 这种，每点一下就留一圈框，直到点别处才消失；
 * 写 `focus-visible:` 就只在用键盘走到它时出现。
 * 输入框（input / textarea / select）不受限：点进去本来就该看得出它在焦点上，两种写法在输入框上效果相同。
 *
 * 怎么判：语法树里找 `button` / `a` / `role="button"` 的元素（含 shadcn 的 `Button` 和自己包一层的图标钮），
 * 类名的字符串里出现看得见的 `focus:` 样式就违规——环、边框、底色、文字色、阴影、透明度。
 * `focus:outline-none` / `focus:outline-hidden` 只是去掉浏览器默认的虚线框，不算。
 * 看不到的：类名整个经由变量传进来的按钮（`className={cls}`）。
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

const srcRoot = join(__dirname);

/** 要查的元素：会点的那些。 */
const BUTTON_TAGS = new Set(["button", "Button", "a", "SidebarIconButton"]);

/** 类名里看得见的 `focus:` 样式：`focus:` 后面不是 outline-none / outline-hidden。 */
const VISIBLE_FOCUS = /(?<![\w-])focus:(?!outline-(?:none|hidden)(?![\w-]))[a-z]/;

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

/** 一段源码，返回其中「点了会留焦点框」的按钮：位置 + 看得见的那个 focus 样式。 */
export function findFocusRingsOnClick(text: string, relPath: string): Array<{ where: string; utility: string }> {
  const file = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: Array<{ where: string; utility: string }> = [];
  const lineOf = (node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  const visit = (node: ts.Node): void => {
    const opening = ts.isJsxOpeningElement(node) ? node : ts.isJsxSelfClosingElement(node) ? node : null;
    if (opening) {
      const tag = opening.tagName.getText(file);
      const attrs = opening.attributes.properties.filter(ts.isJsxAttribute);
      const roleButton = attrs.some((attr) => attr.name.getText(file) === "role" && attr.initializer && ts.isStringLiteral(attr.initializer) && attr.initializer.text === "button");
      if (BUTTON_TAGS.has(tag) || roleButton) {
        const className = attrs.find((attr) => attr.name.getText(file) === "className");
        // 类名里的每一段字符串都看：字面量、模板字符串、cn("…") 的参数、三元两边的字面量
        const scan = (child: ts.Node): void => {
          let literal: string | null = null;
          if (ts.isStringLiteral(child)) literal = child.text;
          else if (ts.isNoSubstitutionTemplateLiteral(child)) literal = child.text;
          else if (ts.isTemplateHead(child) || ts.isTemplateMiddle(child) || ts.isTemplateTail(child)) literal = child.text;
          if (literal !== null) {
            const utility = VISIBLE_FOCUS.exec(literal);
            if (utility) out.push({ where: `${relPath.split(sep).join("/")}:${lineOf(child)}`, utility: literal.slice(Math.max(0, utility.index - 2), utility.index + 40) });
            return;
          }
          ts.forEachChild(child, scan);
        };
        if (className?.initializer) scan(className.initializer);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

describe("按钮的焦点框只在键盘操作时出现（v0.10.1 需求1 A2-3）", () => {
  const rel = (full: string) => relative(srcRoot, full).split(sep).join("/");
  const files = sourceFiles(srcRoot);
  const hits: Array<{ file: string; where: string; utility: string }> = [];
  for (const full of files) {
    for (const hit of findFocusRingsOnClick(readFileSync(full, "utf8"), rel(full))) hits.push({ file: rel(full), ...hit });
  }

  it("src/ 下的 .tsx 确实被扫到了", () => {
    expect(files.length).toBeGreaterThan(200);
  });

  it("按钮的类名里没有看得见的 focus: 样式（要写 focus-visible:）", () => {
    expect(hits.map((h) => `${h.where}  ${h.utility}`)).toEqual([]);
  });

  it("守卫自检：每种写法都认得，不是空转", () => {
    const bad = [
      '<button className="rounded focus:ring-2" onClick={go}>保存</button>',
      '<Button variant="outline" className="focus:border-primary" onClick={go}>保存</Button>',
      '<a href="/x" className="focus:bg-active">首页</a>',
      '<div role="button" tabIndex={0} className="focus:text-foreground">卡片</div>',
      '<button className={cn("rounded", active && "focus:ring-1")} onClick={go}>保存</button>',
      '<button className={`rounded ${active ? "focus:ring-2" : ""}`} onClick={go}>保存</button>',
      '<button className="rounded focus-within:ring-2 focus:shadow-md" onClick={go}>保存</button>',
    ];
    for (const code of bad) expect(findFocusRingsOnClick(code, "x.tsx"), code).toHaveLength(1);
    const good = [
      '<button className="rounded focus-visible:ring-2" onClick={go}>保存</button>',
      '<button className="rounded focus:outline-none" onClick={go}>保存</button>',
      '<button className="rounded focus:outline-hidden focus-visible:ring-2" onClick={go}>保存</button>',
      '<button className="rounded focus-within:ring-2" onClick={go}>保存</button>',
      // 输入框不受限
      '<input className="rounded focus:border-primary" />',
      '<textarea className="rounded focus:ring-1" />',
      '<select className="rounded focus:border-primary" />',
      '<div className="rounded focus:ring-2" />',
    ];
    for (const code of good) expect(findFocusRingsOnClick(code, "x.tsx"), code).toHaveLength(0);
  });
});
