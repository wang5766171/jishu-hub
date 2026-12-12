/**
 * 组件里的中文字面量检查：src/pages、src/components 的非测试源码里，一行代码（注释不算）出现
 * 汉字、且不在豁免范围里就报（用户可见文案一律走 i18n 文案库）。
 *
 * 防什么：写死在组件里的中文出不了英文界面；键覆盖守卫（i18n-coverage）只核对「用过的键」，
 * 抓不到「根本没用键」的盲区，这条把盲区补上。机器分不清文案、日志、数据——命中要人工定性，
 * 存量在基线。
 *
 * 怎么判（逐字符扫，状态跨行保留；不用一条大正则——正则认不全转义、跨行调用、模板串插值与
 * 「字符串里的 tr( 不是调用」）：
 * - 字符串：`"` / `'` / 反引号起头，认转义；单双引号到行尾结束，反引号（模板串）跨行；
 *   模板串里的 `${ … }` 是代码，回到代码规则往下扫（里面的 `t(…)` 照常豁免，收口后回到模板串文字）；
 * - 调用括号：只在代码位置（不在字符串里）时，词边界后的函数名紧跟可选空白和 `(` 才算进入调用；
 *   进了调用之后，不在字符串里时 `(` 深度加一、`)` 深度减一，减到 0 调用结束。
 * 豁免：
 * - `tr(…)`、`devLog(…)` 调用括号里的全部汉字（tr 的默认文案、devLog 的日志内容）；
 * - `t(…)` 调用括号里、第一个参数之外的汉字——第一个参数是键，键里不该有汉字；后面的中文默认值是
 *   合法写法（键在两份文案库里都有，由键覆盖守卫核对）；
 * - `titleFallback` / `labelKey` / `fallback` / `…Fallback` 这些属性后面（`:` 或 `=`，同一行）那个字符串的值
 *   （读屏名兜底、数据条目里「键 + 兜底」的兜底；键和兜底配不配对由评审看）。
 * - 匹配用户描述用的「词 + 权重」词表：整行代码只有 `["词", 数字]` 这种元组（词表的每一行）——是匹配用的数据，
 *   不是界面文案，不报。
 * 其余汉字——JSX 文本、属性值、写死在字符串里的文案、`t("键")` 同一行里另外写死的中文、模板串里
 * 写死的中文——都算违规，一行报一条。
 *
 * 哪些不查：注释（先去注释再扫，注释里写汉字是合法的）；测试文件；`src/pages`、`src/components`
 * 之外的前端目录（hook、工具、i18n 资源里的中文不归这条管，只扫这两个用户可见文案集中的目录）。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { isFrontTestFile, lineSig, stripComments, walkFiles } from "../lib.mjs";

const CJK = /[\u4e00-\u9fff]/;
const WORD = /[A-Za-z0-9_$]/;
/** 括号里的内容整体豁免的函数：tr 的第二个参数是默认文案，devLog 的说明是日志。 */
const FULL_CALLS = new Set(["tr", "devLog"]);
/** `t(…)`：第一个参数（键）不豁免，其余参数（中文默认值、插值选项）豁免。 */
const KEYED_CALL = "t";
/** 后面那个字符串的值豁免的属性名：读屏名兜底、已登记的键名、数据条目的兜底。JSX 的 `=` 与对象字面量的 `:` 都认。 */
const EXEMPT_KEY = /^(?:titleFallback|labelKey|fallback|[a-z][A-Za-z0-9]*Fallback)$/;
/** 「词 + 权重」词表的一行：整行只有 ["词", 数字] 元组和它们之间的逗号；前面可以带属性名（keywords:），外层可以再套一对方括号。 */
const WORD_WEIGHT_ROW = /^\s*(?:[A-Za-z_$][\w$]*\s*:\s*)?\[?\s*(?:\[\s*"[^"]*"\s*,\s*\d+\s*\]\s*,?\s*)+\]?\s*,?\s*$/;

/**
 * 跨行保留的状态。
 * stack  上下文栈，自下而上：{ q, exempt } 是字符串（q 是引号；exempt = 这段字符串里的汉字豁不豁免），
 *        { brace } 是模板串插值 `${ … }` 里的代码（brace = 花括号深度，收口后弹回它下面那层模板串文字）
 * depth      调用括号的深度（0 = 不在调用里）
 * wholeCall  当前调用括号里的内容整体豁免（tr / devLog）
 * firstArg   当前调用还在第一个参数里（t 的键）
 * keyValue   紧跟的下一个字符串是兜底属性的值
 */
function newCarry() {
  return { stack: [], depth: 0, wholeCall: false, firstArg: false, keyValue: false };
}

/**
 * 扫一行代码，返回有没有要报的汉字；carry 原地更新，跨行状态带到下一行。
 * keyValue（兜底属性的键值豁免）只在当行有效——跨行挂着会豁免到不相干的字符串。
 */
function scanLine(text, carry) {
  let bad = false;
  const pushString = (q) => {
    carry.stack.push({ q, exempt: carry.keyValue || (carry.depth > 0 && (carry.wholeCall || !carry.firstArg)) });
    carry.keyValue = false;
  };
  const top = () => carry.stack[carry.stack.length - 1];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const frame = top();
    if (frame && frame.q) {
      // 在字符串 / 模板串文字里
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (frame.q === "`" && ch === "$" && text[i + 1] === "{") {
        carry.stack.push({ brace: 1 }); // 进插值里的代码
        i += 2;
        continue;
      }
      if (ch === frame.q) {
        carry.stack.pop();
        i += 1;
        continue;
      }
      if (CJK.test(ch) && !frame.exempt) bad = true;
      i += 1;
      continue;
    }
    if (frame && ch === "{" ) {
      frame.brace += 1;
      i += 1;
      continue;
    }
    if (frame && ch === "}") {
      frame.brace -= 1;
      if (frame.brace === 0) carry.stack.pop(); // 插值收口，回到模板串文字
      i += 1;
      continue;
    }
    if (WORD.test(ch)) {
      if (i > 0 && WORD.test(text[i - 1])) {
        i += 1; // 词中段：词起点已经整词消费过
        continue;
      }
      let j = i;
      while (j < text.length && WORD.test(text[j])) j += 1;
      const word = text.slice(i, j);
      let k = j;
      while (k < text.length && /\s/.test(text[k])) k += 1;
      if (carry.depth === 0 && (FULL_CALLS.has(word) || word === KEYED_CALL) && text[k] === "(") {
        carry.depth = 1;
        carry.wholeCall = FULL_CALLS.has(word);
        carry.firstArg = word === KEYED_CALL;
        i = k + 1;
        continue;
      }
      if (EXEMPT_KEY.test(word) && (text[k] === ":" || text[k] === "=")) {
        carry.keyValue = true;
        i = k + 1;
        continue;
      }
      i = j;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      pushString(ch);
      i += 1;
      continue;
    }
    if (carry.depth > 0) {
      if (ch === "(") carry.depth += 1;
      else if (ch === ")") {
        carry.depth -= 1;
        if (carry.depth === 0) {
          carry.wholeCall = false;
          carry.firstArg = false;
        }
      } else if (ch === "," && carry.depth === 1) carry.firstArg = false; // 第一个参数结束
      i += 1;
      continue;
    }
    if (CJK.test(ch)) bad = true;
    i += 1;
  }
  // 单双引号到行尾结束；反引号（模板串）、插值与调用括号深度跨行保留
  while (carry.stack.length) {
    const frame = top();
    if (frame.q && frame.q !== "`") carry.stack.pop();
    else break;
  }
  carry.keyValue = false;
  return bad;
}

export function run(root) {
  const findings = [];
  for (const dir of ["src/pages", "src/components"]) {
    for (const rel of walkFiles(root, dir, [".ts", ".tsx"])) {
      if (isFrontTestFile(rel)) continue;
      const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
      const code = stripComments(lines, false);
      const carry = newCarry();
      code.forEach((text, i) => {
        if (WORD_WEIGHT_ROW.test(text)) {
          // 词表行不扫；但它可能开着字符串 / 括号的状态，仍要让状态机走一遍再丢掉结论
          scanLine(text, carry);
          return;
        }
        if (!scanLine(text, carry)) return;
        findings.push({
          file: rel,
          line: i + 1,
          message: "硬编码中文字面量（用户可见文案走文案库 t / tr；日志走 devLog）",
          sig: lineSig(rel, lines[i]),
        });
      });
    }
  }
  return findings;
}
