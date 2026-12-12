/**
 * 守卫：界面上的提示文字不许写死（v0.10.1 需求1 A2-3；走查 UI-P1-4）。
 *
 * 管的范围：JSX 上的 `title` 和 `aria-label`——鼠标悬浮提示、读屏名字。值必须是走翻译的
 * （`t(...)`），不能是写死的字符串。写死的只有一种语言：标题栏窗口键在中文界面里是英文、
 * 「置顶窗口」在英文界面里是中文，就是这么来的。
 *
 * 怎么判：解析成语法树，找名为 title / aria-label 的 JSX 属性。
 * - 值是字符串字面量（`title="Minimize"`）→ 违规；
 * - 值是表达式（`title={pinned ? "取消置顶" : "置顶窗口"}`）→ 里面除了 `t(...)` 的参数以外还有
 *   字符串字面量就违规。只按正则找 `title="…"` 抓不到这一种，而走查点名的置顶钮正是这一种。
 * 确实不用翻译的（与语言无关的符号、只能是一个固定标识的）在 ALLOW 里按「文件 + 那个字面量」登记，
 * 登记了却不再命中的会报错。
 *
 * 这一条只管 title / aria-label 这一类。界面上写死的普通文字（按钮上的字、标题）是另一类，
 * 规模大得多，归 B / E 部分「英文态零中文」那一步。
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

const srcRoot = join(__dirname);

/**
 * 确实不用翻译的：键是相对 `src/` 的路径，值是登记的字面量（须原样出现）。
 * 管理页左栏的语言切换钮曾经在这里登记（它的提示故意显示成「要切换过去的
 * 那种语言」：中文界面里写 Switch to English，英文界面里写「切换到中文」，
 * 翻了反而让人看不懂）；现在那两个 title 已走 i18n（manage.switchLangTitle /
 * manage.switchLangTitle2，zh/en 两份文案库里的值刻意保持一样），渲染出来的
 * title 不变——e2e 探针按 title 找语言切换钮仍然找得到。目前无登记。
 */
const ALLOW: Record<string, string[]> = {};

const LABEL_ATTRS = new Set(["title", "aria-label"]);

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

/** 点分式的翻译键（`a.b`、`a.b.c`；模板字符串只看开头那一段，键是拼出来的也算）。 */
const looksLikeKey = (text: string): boolean => /^(?:[A-Za-z][\w-]*\.)+[A-Za-z][\w-]*$/.test(text) || /^[A-Za-z][\w-]*\./.test(text);

/**
 * 这个调用是不是「取翻译」，看第一个参数：
 * - 是点分式的键（字面量或拼出来的模板）；或
 * - 是一个在几个键里选一个的表达式（`t(pinned ? "a.unpin" : "a.pin")`）——里面的字符串字面量全是键。
 * 不看函数名——有的组件里把 t 改了名（tr），按名字认会把它的键和兜底文案一起当成写死的。
 * 条件里混了一个不是键的字面量（`t(pinned ? "a.unpin" : "关闭")`）不算：那是写了一半。
 */
function isTranslationCall(node: ts.Node): boolean {
  if (!ts.isCallExpression(node) || node.arguments.length === 0) return false;
  const first = node.arguments[0];
  if (ts.isStringLiteral(first)) return looksLikeKey(first.text);
  if (ts.isNoSubstitutionTemplateLiteral(first)) return looksLikeKey(first.text);
  if (ts.isTemplateExpression(first)) return looksLikeKey(first.head.text);
  // 表达式：收集里面的字符串字面量，全都是键才算
  const literals: string[] = [];
  const collect = (child: ts.Node): void => {
    if (ts.isStringLiteral(child)) literals.push(child.text);
    ts.forEachChild(child, collect);
  };
  collect(first);
  return literals.length > 0 && literals.every(looksLikeKey);
}

/** 一段文字里有没有「可翻译的内容」：汉字，或连续两个以上的拉丁字母。空串、标点、单个字母的拼接片段都不算。 */
const hasWords = (text: string): boolean => /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(text) || /[A-Za-z]{2,}/.test(text);

/** 真正的「比较」运算：两边是拿来比的，不显示给人看。`??`、`&&`、`||` 不算——它们的结果就是显示出来的值。 */
const COMPARISON_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.InstanceOfKeyword,
  ts.SyntaxKind.InKeyword,
]);

/**
 * 这个字面量是不是「做判断用的」：比较的两边（`state === "failed"`）、三元表达式里的条件。
 * 它们不显示给人看，不算写死的提示文字。
 * 注意只认比较：`alt ?? "image preview"` 里的字面量是兜底后会显示出来的，算写死
 * （第一版把除加号外的所有二元运算都当成判断，`??` 被放过，守卫对那一处是沉默的）。
 */
function isTestValue(node: ts.Node): boolean {
  for (let cur = node, parent = cur.parent; parent && !ts.isJsxExpression(parent); cur = parent, parent = parent.parent) {
    if (ts.isBinaryExpression(parent) && COMPARISON_OPERATORS.has(parent.operatorToken.kind)) return true;
    if (ts.isConditionalExpression(parent) && isInside(parent.condition, cur)) return true;
  }
  return false;
}
function isInside(ancestor: ts.Node, node: ts.Node): boolean {
  for (let cur: ts.Node | undefined = node; cur; cur = cur.parent) if (cur === ancestor) return true;
  return false;
}

/** 一段源码里写死的提示文字：位置 + 字面量。 */
export function findHardcodedLabels(text: string, relPath: string): Array<{ where: string; literal: string }> {
  const file = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: Array<{ where: string; literal: string }> = [];
  const lineOf = (node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  const report = (node: ts.Node, literal: string) => out.push({ where: `${relPath.split(sep).join("/")}:${lineOf(node)}`, literal });

  const scan = (child: ts.Node): void => {
    // 翻译调用里的全部参数（键、兜底、选项）都不算写死
    if (isTranslationCall(child)) return;
    // 点分式的键永远不是显示给人看的文字，哪怕它所在的调用没被认成翻译调用
    //（`t(pinned ? "a.unpin" : "关闭")`：报的是「关闭」这一个）。
    // 边界：写在花括号表达式里、恰好长得像键的提示文字会被跳过（`title={x ?? "node.js"}`）；
    // 直接写在属性里的不受影响（`title="node.js"` 照报）。
    if (ts.isStringLiteral(child) && looksLikeKey(child.text)) return;
    let literal: string | null = null;
    if (ts.isStringLiteral(child)) literal = child.text;
    else if (ts.isNoSubstitutionTemplateLiteral(child)) literal = child.text;
    else if ((ts.isTemplateHead(child) || ts.isTemplateMiddle(child) || ts.isTemplateTail(child))) literal = child.text;
    if (literal !== null && hasWords(literal) && !isTestValue(child)) report(child, literal);
    ts.forEachChild(child, scan);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isJsxAttribute(node) && LABEL_ATTRS.has(node.name.getText(file)) && node.initializer) {
      const init = node.initializer;
      if (ts.isStringLiteral(init) && hasWords(init.text)) {
        report(init, init.text);
      } else if (ts.isJsxExpression(init) && init.expression) {
        scan(init.expression);
      }
    }
    // 统一弹窗的读屏名字是经 `label` 参数传进去的（组件内部写成 aria-label）：直接写死字符串同样算违规
    const opening = ts.isJsxOpeningElement(node) ? node : ts.isJsxSelfClosingElement(node) ? node : null;
    if (opening && opening.tagName.getText(file) === "UniModal") {
      for (const attr of opening.attributes.properties) {
        if (!ts.isJsxAttribute(attr) || attr.name.getText(file) !== "label" || !attr.initializer) continue;
        if (ts.isStringLiteral(attr.initializer) && hasWords(attr.initializer.text)) report(attr.initializer, attr.initializer.text);
        else if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) scan(attr.initializer.expression);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

describe("界面提示文字不许写死：title / aria-label 必须走翻译（v0.10.1 需求1 A2-3）", () => {
  const rel = (full: string) => relative(srcRoot, full).split(sep).join("/");
  const hits: Array<{ file: string; where: string; literal: string }> = [];
  for (const full of sourceFiles(srcRoot)) {
    for (const hit of findHardcodedLabels(readFileSync(full, "utf8"), rel(full))) hits.push({ file: rel(full), ...hit });
  }
  const offenders = hits.filter((h) => !(ALLOW[h.file] ?? []).includes(h.literal));
  const allowStale: string[] = [];
  for (const [file, literals] of Object.entries(ALLOW)) {
    for (const literal of literals) {
      if (!hits.some((h) => h.file === file && h.literal === literal)) allowStale.push(`${file}：「${literal}」`);
    }
  }

  it("src/ 下的 .tsx 确实被扫到了", () => {
    expect(sourceFiles(srcRoot).length).toBeGreaterThan(200);
  });

  it("没有登记之外的写死提示文字", () => {
    expect(allowStale, "ALLOW 里登记了但现在已不命中的条目").toEqual([]);
    expect(offenders.map((h) => `${h.where}  「${h.literal}」`)).toEqual([]);
  });

  it("守卫自检：每种写法都认得，不是空转", () => {
    // [代码, 应报出几处]
    const bad: Array<[string, number]> = [
      ['<button title="Minimize" />', 1],
      ['<button aria-label="Close" />', 1],
      ['<button title={pinned ? "取消置顶" : "置顶窗口"} />', 2],
      ['<button title={maximized ? "Restore" : "Maximize"} />', 2],
      ['<button aria-label={`第 ${n} 个`} />', 2],
      // 「DEV」按规则（连续两个以上拉丁字母）也算有文字，所以两处都报
      ['<button title="DEV 开发模式窗口" aria-label="DEV" />', 2],
      // 一半翻译、一半写死
      ['<button title={open ? t("a.b") : "关闭"} />', 1],
      ['<button title={t("a.b") + "（不可用）"} />', 1],
      // 兜底后会显示出来的值：算写死（第一版把 ?? 当成判断值放过了）
      ['<button aria-label={alt ?? "image preview"} />', 1],
      ['<button title={name || "未命名"} />', 1],
      ['<button title={x && "固定文字"} />', 1],
      // 在几个键里选一个、但混进了一个不是键的字面量：写了一半
      ['<button title={t(pinned ? "a.unpin" : "关闭")} />', 1],
      ['<button title={t(pinned ? "a.unpin" : "a.pin") + "（已开启）"} />', 1],
      // 统一弹窗的读屏名字（经 label 参数传进去）
      ['<UniModal open onClose={close} label="新建组合插件"><div /></UniModal>', 1],
      ['<UniModal open onClose={close} label={kind === "x" ? "a.b" : "自定义主题"}><div /></UniModal>', 1],
    ];
    for (const [code, want] of bad) expect(findHardcodedLabels(code, "x.tsx"), code).toHaveLength(want);
    const good = [
      // 在几个键里选一个：键不是写死的文字
      '<button title={t(pinned ? "a.unpin" : "a.pin")} />',
      '<button aria-label={t(maximized ? "a.restore" : "a.maximize")} />',
      '<button title={t(kind === "x" ? "a.k1" : "a.k2")} />',
      '<button title={t("window.minimize")} />',
      '<button title={t("window.minimize", "最小化")} />',
      '<button title={pinned ? t("window.unpin") : t("window.pin")} />',
      '<button aria-label={t("common.close")} title={label} />',
      '<button title={t("x", { name })} />',
      '<div data-x="不是提示文字" title={undefined} />',
      '<button onClick={() => t("x")} />',
      '<button title={`${count}`} />',
      // 改了名的翻译函数：按「第一个参数是点分式的键」认
      '<button aria-label={tr("plugins.viewDetails", "详情")} />',
      // 比较用的常量、条件里的字面量不显示给人看
      '<button title={state === "failed" ? t("a.failed", "有失败结果未读") : t("a.done", "有完成结果未读")} />',
      // 拼出来的键
      '<button title={t(`sessionPlugins.${id}.name`, "名字")} />',
      // 没有可翻译文字的片段
      '<button title={`${n}/5`} />',
      '<button title={t("a.installed", "已安装") + " v" + version} />',
      '<button title={name + " · " + role} />',
      '<UniModal open onClose={close} label={t("plugins.wiz.composedDialogTitle")}><div /></UniModal>',
      // 别的组件上的 label 参数不归这一条管（表单控件的 label 另有一套）
      '<Field label="名称" />',
    ];
    for (const code of good) expect(findHardcodedLabels(code, "x.tsx"), code).toHaveLength(0);
  });
});
