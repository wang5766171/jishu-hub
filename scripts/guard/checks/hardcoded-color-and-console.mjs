/**
 * 硬编码颜色与裸 console 检查：界面颜色只走主题令牌，不写死色值；组件里不裸用 console。
 *
 * 防什么：写死的色值不随主题切换（浅色主题是黑白灰阶，写死的彩色一进来就破）；裸 console 的输出
 * 不进日志中心、不收环境开关，生产上既看不见也关不掉。
 *
 * 怎么判（`src/` 下的非测试源码，注释里的字样不算）：
 * - 十六进制色值：`#rgb` / `#rgba` / `#rrggbb` / `#rrggbbaa`；
 * - `rgb(…)` / `rgba(…)` 且参数以数字开头（`rgb(var(--token))` 是走令牌的合法写法，不查）；
 * - Tailwind 调色板类：`bg-red-500`、`text-sky-600` 这类「工具类前缀 + 调色板色名（带深浅号，black/white 免号）」；
 * - 裸 `console.log / debug / info / warn / error`：只看代码位置上的——字符串里的字样是内容（演示代码、
 *   说明文字）不算；后面跟不跟括号都算（`.catch(console.error)` 这种当成回调传进去的也是裸用）。
 *
 * 哪些写了也不报：
 * - 遮罩：铺满一层（同一行带 `inset-0`）再压暗的那块半透明黑 `bg-black/N`。压暗用的中性黑不随配色走，
 *   并进任何现有的底色令牌都会在某种配色下失效（浅色下发白、背景图配色下变透明）；统一弹窗的守卫
 *   （src/modal-surface.test.ts）也靠「inset-0 + bg-black/N」这个写法认遮罩——它是遮罩的规范写法；
 * - 图片查看器（`src/components/sessions/image-viewer.tsx`）里的黑底与底上的浅色控件：看图要暗底，
 *   这一层固定不随配色走。
 *
 * 哪些不查：
 * - `src/index.css`——令牌定义文件，原料层（--static-*）是全仓唯一允许出现颜色字面值的地方；
 * - `src/features/theme/derive.ts`——主题基座取值与派生，属于令牌体系本身；
 * - `src/features/session-kernel/capabilities/renderers/components/mermaid-export.ts`——导出产物的
 *   固定色（白底、深字）：导出的图片 / SVG 不随界面主题，这里的颜色字面值是产物的一部分；
 * - `src/features/theme/wizard-presets.ts`——主题向导的预设种子与背景图压暗罩：主题定义数据，
 *   属于令牌体系本身（和 derive.ts 同理）；
 * - `src/lib/dev-log.ts`——日志总线封装，全仓唯一允许裸用 console 的地方（内部落盘/兜底）；
 * - 测试文件、替身装配（test-setup）、夹具与替身目录；只查 .ts / .tsx / .css。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { codeOnly, isFrontTestFile, lineSig, stripComments, walkFiles } from "../lib.mjs";

/** 令牌定义与日志封装：颜色字面值 / console 在这里是职责本身。 */
const EXEMPT = new Set(["src/index.css", "src/features/theme/derive.ts", "src/lib/dev-log.ts"]);
/** 导出产物的固定色（白底、深字）：导出的图片 / SVG 不随界面主题，这里的颜色字面值是产物的一部分。 */
const EXPORT_ARTIFACT_FILES = new Set(["src/features/session-kernel/capabilities/renderers/components/mermaid-export.ts"]);
/** 主题向导的预设种子与背景图压暗罩：主题定义数据，属于令牌体系本身（和 derive.ts 同理）。 */
const THEME_DEFINITION_FILES = new Set(["src/features/theme/wizard-presets.ts"]);
/** 固定的暗底（看图要暗，不随配色走）：里面的黑底与底上的浅色控件不报。 */
const DARK_ROOM_FILES = new Set(["src/components/sessions/image-viewer.tsx"]);

const HEX = /(?<![\w#])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![\w])/g;
const RGB = /\brgba?\(\s*\d/g;
const PALETTE =
  /\b(?:bg|text|border|ring|fill|stroke|from|to|via|decoration|divide|outline|shadow|accent|caret|placeholder)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone|black|white)(?:-\d{2,3})?(?![\w-])/g;
const CONSOLE = /\bconsole\.(log|debug|info|warn|error)\b/g;
/** 遮罩：铺满一层（同一行带 inset-0）再压暗的半透明黑。 */
const MASK_SURFACE = /\binset-0\b/;
const SCRIM = /^(?:[\w-]+:)*bg-black(?:\/\d{1,3})?$/;
/** 暗底文件里的黑白两族。 */
const MONO = /^(?:[\w-]+:)*(?:bg|text|border|ring)-(?:black|white)(?:-\d{2,3})?(?:\/\d{1,3})?$/;

/** 页内锚点 `href="#"` 是链接写法不是颜色。 */
function isAnchorHref(text, index) {
  return /href\s*=\s*["']$/.test(text.slice(Math.max(0, index - 12), index));
}

export function run(root) {
  const findings = [];
  for (const rel of walkFiles(root, "src", [".ts", ".tsx", ".css"])) {
    if (EXEMPT.has(rel) || EXPORT_ARTIFACT_FILES.has(rel) || THEME_DEFINITION_FILES.has(rel) || isFrontTestFile(rel)) continue;
    const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
    const code = stripComments(lines, false);
    const bare = codeOnly(lines, false);
    code.forEach((text, i) => {
      const line = i + 1;
      for (const m of text.matchAll(HEX)) {
        if (isAnchorHref(text, m.index)) continue;
        findings.push({ file: rel, line, message: `写死的色值「${m[0]}」——颜色走主题令牌`, sig: lineSig(rel, lines[i]) });
        break; // 一行报一条，签名按行
      }
      for (const m of text.matchAll(RGB)) {
        findings.push({ file: rel, line, message: `写死的 rgb/rgba 颜色——颜色走主题令牌`, sig: lineSig(rel, lines[i]) });
        break;
      }
      for (const m of text.matchAll(PALETTE)) {
        if (SCRIM.test(m[0]) && MASK_SURFACE.test(text)) continue;
        if (DARK_ROOM_FILES.has(rel) && MONO.test(m[0])) continue;
        findings.push({ file: rel, line, message: `Tailwind 调色板类「${m[0]}」——颜色走主题令牌`, sig: lineSig(rel, lines[i]) });
        break;
      }
      for (const m of bare[i].matchAll(CONSOLE)) {
        // 签名加一段：同一行可能既报颜色又报 console，两类各记各的存量
        findings.push({ file: rel, line, message: `裸 console.${m[1]}——日志走日志总线封装`, sig: `${lineSig(rel, lines[i])}::console` });
        break;
      }
    });
  }
  return findings;
}
