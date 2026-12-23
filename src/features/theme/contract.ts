/**
 * 主题契约 v2（需求1 D-1）——「主题能改什么」的唯一事实源。
 *
 * 在这之前「主题能改什么」有四处各写一份、彼此对不上：白名单 10 个变量、主题向导 12 个、
 * 样式表里组件真正消费的 90 多个、官方示范主题 9 个。现在白名单、向导字段表、装载校验、
 * 对比度门禁、预览都从这一个文件派生；派生器（derive.ts）只能产出这里列出的变量。
 *
 * 三条纪律：
 * - 按角色分组，不按变量名罗列。改一个角色整组一起改。
 * - 原料层（样式表里 static 那一族变量）永不进契约：主题只改「原料 → 语义」的映射，不碰原料。
 * - 字号不在契约里——它是全局外观偏好，不随主题走（use-font-size.ts）。
 *
 * 契约带版本号，写进插件清单的 `[theme] contract = 2`。没写的是 v1（现有主题都是）：
 * 照常生效，它没写的键从基座（light / colorful / dark 的映射表）继承，不迁移。
 * 守卫在 contract.test.ts。
 */
import { parseColor } from "./contrast";

/** 当前契约版本。向导写出的主题带这个数；装载器只认到这个数。 */
export const THEME_CONTRACT_VERSION = 2;

/**
 * 按角色分组的全部契约变量。
 * surface 底色与层级 / text 文字 / line 描边 / interaction 交互态 / action 强调色 /
 * state 状态色 / chat 消息 / compose 输入区与代码块。
 *
 * 与最初设计的两处出入（来龙去脉见 contract.test.ts 文件头）：
 * - line 多了 `--color-border`、`--color-input`：全应用的整圈描边和输入框描边读的是这两个，
 *   不进契约的话主题改不了绝大多数边线，旧向导里的「边框色」也没了着落；
 * - interaction 多了 `--control-fill`、`--control-fill-hover`（决策清单 E54：填充纳入契约）。
 * - surface 多了 `--scrim`（弹窗遮罩的颜色）：主题没写就从基座继承（三个基座都是纯黑），向后兼容，
 *   契约版本不因它 bump——和 `--color-border` 并进 v2 是同一种情况。
 */
export const THEME_GROUPS = {
  surface: [
    "--color-background",
    "--color-layer-0",
    "--color-layer-1",
    "--color-layer-2",
    "--color-layer-3",
    "--color-layer-4",
    /* 遮罩的颜色：三个基座都是纯黑。深浅档位（soft / standard / heavy）不是契约变量——
       主题只定颜色，档位由应用按透明度调（index.css「遮罩三档」那组）。 */
    "--scrim",
  ],
  text: ["--color-foreground", "--color-muted-foreground", "--color-caption"],
  line: [
    "--border-l1",
    "--border-l2",
    "--border-l3",
    "--border-l4",
    "--color-border",
    "--color-input",
  ],
  interaction: [
    "--interactive-bg-hover",
    "--interactive-bg-active",
    "--control-fill",
    "--control-fill-hover",
  ],
  /** fill / ink 双角色：fill 当实心按钮、发送键的底，ink 当直接落在底色上的强调文字。 */
  action: ["--color-primary", "--color-primary-ink", "--color-primary-foreground", "--color-ring"],
  /** 状态色同样是 fill / ink 双角色；色相固定，只随明暗调明度。 */
  state: [
    "--state-ok",
    "--state-ok-ink",
    "--state-warn",
    "--state-warn-ink",
    "--state-err",
    "--state-err-ink",
  ],
  chat: [
    "--message-user-bg",
    "--message-user-fg",
    "--message-assistant-bg",
    "--message-thinking-bg",
  ],
  compose: ["--composer-fill", "--code-bg"],
} as const;

export type ThemeGroupName = keyof typeof THEME_GROUPS;
export type ThemeToken = (typeof THEME_GROUPS)[ThemeGroupName][number];

/** 组名（按书写顺序）。 */
export const THEME_GROUP_NAMES = Object.keys(THEME_GROUPS) as ThemeGroupName[];

/** 全部契约变量（按组、按书写顺序）。 */
export const ALL_THEME_TOKENS: readonly ThemeToken[] = THEME_GROUP_NAMES.flatMap(
  (group) => [...THEME_GROUPS[group]] as ThemeToken[],
);

/** 契约白名单：主题样式表里引用的变量只有落在这里才算「契约内」。 */
export const THEME_TOKEN_ALLOWLIST: ReadonlySet<string> = new Set(ALL_THEME_TOKENS);

/** 某个变量属于哪一组；不在契约里返回 null。 */
export function themeGroupOf(token: string): ThemeGroupName | null {
  return THEME_GROUP_NAMES.find((group) => (THEME_GROUPS[group] as readonly string[]).includes(token)) ?? null;
}

/**
 * v1 契约的公开变量。只是留个对照：v1 主题只覆盖这几个，
 * 它们都还在 v2 里——所以 v2 向后兼容、存量主题不用迁移。
 */
export const LEGACY_THEME_TOKENS: readonly string[] = [
  "--color-background",
  "--color-layer-0",
  "--color-layer-1",
  "--color-layer-2",
  "--color-layer-3",
  "--color-layer-4",
  "--message-user-bg",
  "--message-assistant-bg",
  "--message-thinking-bg",
];

/** 组的标题（向导高级路径按组排）。翻译键在 zh / en 两边都有，由 contract.test.ts 对账。 */
export const THEME_GROUP_LABEL_KEYS: Record<ThemeGroupName, string> = {
  surface: "theme.wiz.group.surface",
  text: "theme.wiz.group.text",
  line: "theme.wiz.group.line",
  interaction: "theme.wiz.group.interaction",
  action: "theme.wiz.group.action",
  state: "theme.wiz.group.state",
  chat: "theme.wiz.group.chat",
  compose: "theme.wiz.group.compose",
};

/** 每个变量的名字（向导里那一行的标签）。 */
export const THEME_TOKEN_LABEL_KEYS: Record<ThemeToken, string> = {
  "--color-background": "theme.wiz.token.color-background",
  "--color-layer-0": "theme.wiz.token.color-layer-0",
  "--color-layer-1": "theme.wiz.token.color-layer-1",
  "--color-layer-2": "theme.wiz.token.color-layer-2",
  "--color-layer-3": "theme.wiz.token.color-layer-3",
  "--color-layer-4": "theme.wiz.token.color-layer-4",
  "--scrim": "theme.wiz.token.scrim",
  "--color-foreground": "theme.wiz.token.color-foreground",
  "--color-muted-foreground": "theme.wiz.token.color-muted-foreground",
  "--color-caption": "theme.wiz.token.color-caption",
  "--border-l1": "theme.wiz.token.border-l1",
  "--border-l2": "theme.wiz.token.border-l2",
  "--border-l3": "theme.wiz.token.border-l3",
  "--border-l4": "theme.wiz.token.border-l4",
  "--color-border": "theme.wiz.token.color-border",
  "--color-input": "theme.wiz.token.color-input",
  "--interactive-bg-hover": "theme.wiz.token.interactive-bg-hover",
  "--interactive-bg-active": "theme.wiz.token.interactive-bg-active",
  "--control-fill": "theme.wiz.token.control-fill",
  "--control-fill-hover": "theme.wiz.token.control-fill-hover",
  "--color-primary": "theme.wiz.token.color-primary",
  "--color-primary-ink": "theme.wiz.token.color-primary-ink",
  "--color-primary-foreground": "theme.wiz.token.color-primary-foreground",
  "--color-ring": "theme.wiz.token.color-ring",
  "--state-ok": "theme.wiz.token.state-ok",
  "--state-ok-ink": "theme.wiz.token.state-ok-ink",
  "--state-warn": "theme.wiz.token.state-warn",
  "--state-warn-ink": "theme.wiz.token.state-warn-ink",
  "--state-err": "theme.wiz.token.state-err",
  "--state-err-ink": "theme.wiz.token.state-err-ink",
  "--message-user-bg": "theme.wiz.token.message-user-bg",
  "--message-user-fg": "theme.wiz.token.message-user-fg",
  "--message-assistant-bg": "theme.wiz.token.message-assistant-bg",
  "--message-thinking-bg": "theme.wiz.token.message-thinking-bg",
  "--composer-fill": "theme.wiz.token.composer-fill",
  "--code-bg": "theme.wiz.token.code-bg",
};

/** 对比度门禁里每一对的名字（contrast.ts 的检查项按这个取标题）。 */
export const CONTRAST_CHECK_LABEL_KEYS: Record<string, string> = {
  body: "theme.contrast.body",
  muted: "theme.contrast.muted",
  caption: "theme.contrast.caption",
  ink: "theme.contrast.ink",
  bubble: "theme.contrast.bubble",
  onPrimary: "theme.contrast.onPrimary",
  okInk: "theme.contrast.okInk",
  warnInk: "theme.contrast.warnInk",
  errInk: "theme.contrast.errInk",
  onOk: "theme.contrast.onOk",
  onWarn: "theme.contrast.onWarn",
  onErr: "theme.contrast.onErr",
};

/* ───── 样式表文本的读与写 ─────
   主题样式表的形状固定：一个 `[data-jishu-theme="<插件 id>"] { --变量: 值; … }` 块，
   后面可以跟作者自己追加的规则。激活时注入的是整份文本（plugin-theme.tsx）；
   预览和量取只注入其中主题块那一段（theme-preview.tsx、measure.ts，取法在 themeBlocksOf）——所以读写都从这里走。 */

const BLOCK_COMMENT = /\/\*[\s\S]*?\*\//g;
const THEME_SELECTOR = /\[data-jishu-theme=["']([^"']*)["']\]/;
const DECLARATION = /(--[\w-]+)\s*:\s*([^;{}]+);/g;

/** 顶层块：{ 选择器, 花括号里的内容 }。嵌套块不单独取；注释先去掉。 */
/** 顶层块：{ 选择器, 花括号里的内容, 这一块原样的整段文本 }。嵌套块不单独取；注释先去掉。
 *  主题编辑（v0.10.3 需求11）回填时也用它定位主题块、把块后面的「自定义 CSS」切出来——导出，不留第二套扫描器。 */
export function topLevelBlocks(css: string): Array<{ selector: string; body: string; text: string }> {
  const src = css.replace(BLOCK_COMMENT, "");
  const blocks: Array<{ selector: string; body: string; text: string }> = [];
  let depth = 0;
  let selectorStart = 0;
  let bodyStart = 0;
  let selector = "";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "{") {
      if (depth === 0) {
        selector = src.slice(selectorStart, i).trim();
        bodyStart = i + 1;
      }
      depth++;
    } else if (ch === "}") {
      depth = Math.max(0, depth - 1);
      if (depth === 0) {
        blocks.push({ selector, body: src.slice(bodyStart, i), text: src.slice(selectorStart, i + 1).trim() });
        selectorStart = i + 1;
      }
    } else if (ch === ";" && depth === 0) {
      selectorStart = i + 1;
    }
  }
  return blocks;
}

/** 主题块的选择器只有这一种：`[data-jishu-theme="<id>"]`（引号单双都行，写法和 THEME_SELECTOR 一样严）。
 *  带后代的（`[data-jishu-theme="x"] .bubble`）是作者追加的规则。主题编辑（v0.10.3 需求11）回填时也用它定位主题块。 */
export const THEME_BLOCK_SELECTOR = /^\[data-jishu-theme=(["'])([^"']*)\1\]$/;

/**
 * 样式表里「主题块」那几段的原样文本（选择器 + 花括号里的全部内容：契约变量、背景图那几行、作者在块里
 * 自己定义的别的变量都在）；追加在后面的规则不带。
 *
 * 预览和量取只注入这一部分（v0.10.1 评审 ⑫）：以前注入的是整份样式表——作者在「自定义 CSS」里要是写了
 * 不带主题限定的全局规则（`body { … }`），打开外观页时没选中的主题的规则也会跟着生效。
 * 真机激活照旧注入整份（plugin-theme.tsx）：那时这些规则本来就该起作用。
 */
export function themeBlocksOf(css: string): string {
  return topLevelBlocks(css)
    .filter(({ selector }) => THEME_BLOCK_SELECTOR.test(selector))
    .map(({ text }) => text)
    .join("\n");
}

/** 主题样式表里定义的「变量 → 值」。只认带主题选择器的块（后面追加的自定义规则里写的不算主题的定义）。 */
export function parseThemeVars(css: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { selector, body } of topLevelBlocks(css)) {
    if (!THEME_SELECTOR.test(selector)) continue;
    for (const m of body.matchAll(DECLARATION)) out[m[1]] = m[2].trim();
  }
  return out;
}

/** 主题样式表里出现过的全部自定义属性名（定义的和引用的都算）。 */
export function cssVarNames(css: string): string[] {
  const names = new Set<string>();
  for (const m of css.replace(BLOCK_COMMENT, "").matchAll(/--([a-z0-9-]+)/gi)) names.add(`--${m[1].toLowerCase()}`);
  return [...names];
}

/** 样式表里引用了、却不在契约里的变量。装载时只提醒、不阻塞（非契约样式不保证跨版本生效）。 */
export function outOfContractTokens(css: string): string[] {
  return cssVarNames(css).filter((name) => !THEME_TOKEN_ALLOWLIST.has(name));
}

/** 写出主题选择器那一段：注入与保存用的是同一段文本。 */
export function buildThemeRule(id: string, vars: Record<string, string>, extraLines: readonly string[] = []): string {
  const lines = Object.entries(vars).map(([name, value]) => `  ${name}: ${value};`);
  return [`[data-jishu-theme="${id}"] {`, ...lines, ...extraLines.map((line) => `  ${line}`), "}"].join("\n");
}

/**
 * 高级路径里手填的一个值能不能写进主题样式表：**认得出的颜色才行**。判断用的就是对比度门禁那一个解析器
 * （contrast.ts 的 parseColor）——不留第二套。以前这里是一道字符白名单，banana、#12、navy、var(--x) 全放行，
 * 而门禁对它们判不了：向导一边写着「每一对都够看」，一边把浏览器认不出的值存了进去（v0.10.1 评审 P1）。
 *
 * 认得的：十六进制、rgb() / hsl()（含百分比）、CSS 命名色、transparent。
 * 不认的都写不进去，其中两类值得点名：
 * - 引用别的变量（`var(--color-primary)`）——高级路径写的是一张完整的表，没有要引用的东西；
 * - 引用原料层（static 那一族变量）——原料层永不进契约，变量名和值两头都不行。
 * 能把一段样式表带出去的写法（花括号、分号、url()）解析器本来就认不出。
 */
export function isSafeThemeValue(value: string): boolean {
  const v = value.trim();
  return v.length <= 64 && parseColor(v) !== null;
}

/** 插件清单里的契约版本：没写的是 v1；写得比本版本新的按本版本处理（只提醒）。 */
export function contractVersionOf(declared: number | undefined): number {
  if (declared === undefined || !Number.isFinite(declared) || declared < 1) return 1;
  return Math.floor(declared);
}
