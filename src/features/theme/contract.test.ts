/**
 * 主题契约 v2 的守卫（v0.10.1 需求1 D-1；03-实施计划「切片 A」）。
 *
 * 守的是「契约是唯一事实源」这句话在磁盘上成立：
 * 1. 契约本身：按角色分组、变量不重复、原料层和字号永不进契约、旧画布那一组不回来。
 * 2. 向后兼容：v1 的公开变量都在 v2 里；随包的 v1 示范主题（午夜蓝）在 v2 的白名单下一个越权的都没有。
 * 3. 基座兜得住：契约里的每个变量在三个基座（浅色 / 彩色 / 暗色）里都有定义、都能解析到底——
 *    v1 主题「缺的键从基座继承」靠的就是这个。
 * 4. 预览用的浅色基座和真正的浅色取值逐个相同（样式表里那一份是给预览子树用的复写，会漂）。
 * 5. 向导字段表、装载白名单、派生器都从契约派生，没有哪一处又自己写一份。
 * 6. 名字都有翻译（这些键是拼出来 / 查表取的，i18n 覆盖守卫的静态扫描扫不到）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALL_THEME_TOKENS,
  CONTRAST_CHECK_LABEL_KEYS,
  LEGACY_THEME_TOKENS,
  THEME_CONTRACT_VERSION,
  THEME_GROUP_LABEL_KEYS,
  THEME_GROUP_NAMES,
  THEME_GROUPS,
  THEME_TOKEN_ALLOWLIST,
  THEME_TOKEN_LABEL_KEYS,
  buildThemeRule,
  contractVersionOf,
  isSafeThemeValue,
  outOfContractTokens,
  parseThemeVars,
  themeBlocksOf,
  themeGroupOf,
} from "./contract";
import { deriveTheme } from "./derive";
import { CONTRAST_CHECKS, parseColor } from "./contrast";

const repoRoot = join(__dirname, "../../..");
const read = (rel: string) => readFileSync(join(repoRoot, rel), "utf8");
const resources = join(repoRoot, "src-tauri/resources/composed-plugins");

/* ───── 样式表解析（和 src/theme-tokens.test.ts 同一种读法） ───── */
type TokenMap = Record<string, string>;
function topLevelBlocks(css: string): Array<{ prelude: string; body: string }> {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const blocks: Array<{ prelude: string; body: string }> = [];
  let depth = 0;
  let preludeStart = 0;
  let bodyStart = 0;
  let prelude = "";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "{") {
      if (depth === 0) {
        prelude = src.slice(preludeStart, i).trim();
        bodyStart = i + 1;
      }
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        blocks.push({ prelude, body: src.slice(bodyStart, i) });
        preludeStart = i + 1;
      }
    } else if (ch === ";" && depth === 0) {
      preludeStart = i + 1;
    }
  }
  return blocks;
}
function declarations(body: string): TokenMap {
  const out: TokenMap = {};
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}
function resolveToken(map: TokenMap, key: string, seen: Set<string> = new Set()): string {
  const value = map[key];
  if (value === undefined) throw new Error(`缺变量 ${key}`);
  if (seen.has(key)) throw new Error(`循环引用 ${key}`);
  const next = new Set(seen).add(key);
  return value.replace(/var\(\s*(--[\w-]+)\s*\)/g, (_m, name: string) => resolveToken(map, name, next));
}

const css = read("src/index.css");
const blocks = topLevelBlocks(css);
const light: TokenMap = {};
const colorful: TokenMap = {};
const dark: TokenMap = {};
let previewLight: TokenMap = {};
for (const { prelude, body } of blocks) {
  const decls = declarations(body);
  if (/^(:root|@theme\b)/.test(prelude)) Object.assign(light, decls);
  else if (prelude === '[data-theme="colorful"]') Object.assign(colorful, decls);
  else if (prelude === '[data-theme="dark"]') Object.assign(dark, decls);
  else if (prelude.startsWith(":where([data-jishu-theme-preview]")) previewLight = decls;
}
const bases: Record<string, TokenMap> = {
  light,
  colorful: { ...light, ...colorful },
  dark: { ...light, ...dark },
};

describe("主题契约 v2：契约本身", () => {
  it("契约版本是 2；按角色分成八组，每组都有变量", () => {
    expect(THEME_CONTRACT_VERSION).toBe(2);
    expect(THEME_GROUP_NAMES).toEqual(["surface", "text", "line", "interaction", "action", "state", "chat", "compose"]);
    for (const group of THEME_GROUP_NAMES) expect(THEME_GROUPS[group].length, group).toBeGreaterThan(0);
  });

  it("同一个变量只属于一组；白名单就是全部变量", () => {
    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const token of ALL_THEME_TOKENS) {
      if (seen.has(token)) duplicates.push(token);
      seen.add(token);
    }
    expect(duplicates).toEqual([]);
    expect([...THEME_TOKEN_ALLOWLIST].sort()).toEqual([...seen].sort());
    for (const token of ALL_THEME_TOKENS) expect(themeGroupOf(token), token).not.toBeNull();
    expect(themeGroupOf("--static-neutral-0")).toBeNull();
  });

  it("原料层和字号永不进契约；旧任务画布那一组不回来", () => {
    for (const token of ALL_THEME_TOKENS) {
      expect(token.startsWith("--static-") || token.startsWith("--st-"), token).toBe(false);
      expect(/font|canvas|task-/.test(token), token).toBe(false);
    }
  });

  it("强调色与状态色都是 fill / ink 双角色", () => {
    expect(THEME_GROUPS.action).toContain("--color-primary");
    expect(THEME_GROUPS.action).toContain("--color-primary-ink");
    expect(THEME_GROUPS.action).toContain("--color-primary-foreground");
    for (const role of ["ok", "warn", "err"]) {
      expect(THEME_GROUPS.state).toContain(`--state-${role}`);
      expect(THEME_GROUPS.state).toContain(`--state-${role}-ink`);
    }
  });
});

describe("主题契约 v2：向后兼容", () => {
  it("v1 的公开变量都在 v2 里", () => {
    for (const token of LEGACY_THEME_TOKENS) expect(THEME_TOKEN_ALLOWLIST.has(token), token).toBe(true);
  });

  it("随包的 v1 示范主题（午夜蓝）原样有效：读出 9 个变量，没有契约外的引用", () => {
    const sample = readFileSync(join(resources, "theme-midnight.css"), "utf8");
    const vars = parseThemeVars(sample);
    expect(Object.keys(vars).sort()).toEqual([...LEGACY_THEME_TOKENS].sort());
    expect(outOfContractTokens(sample)).toEqual([]);
    // v1 主题没写的键从基座继承：它一个都没定义的 ink / 状态色在暗色基座里都有
    for (const token of ALL_THEME_TOKENS) expect(bases.dark[token], token).toBeDefined();
  });
});

describe("主题契约 v2：基座兜得住", () => {
  it.each(["light", "colorful", "dark"])("%s：契约里的每个变量都有定义、都能解析到底", (base) => {
    for (const token of ALL_THEME_TOKENS) {
      expect(() => resolveToken(bases[base], token), token).not.toThrow();
    }
  });

  it("预览子树用的浅色基座和真正的浅色取值逐个相同", () => {
    expect(Object.keys(previewLight).length).toBeGreaterThan(ALL_THEME_TOKENS.length);
    for (const token of ALL_THEME_TOKENS) {
      expect(previewLight[token], `预览基座里缺 ${token}`).toBeDefined();
      expect(resolveToken({ ...light, ...previewLight }, token), token).toBe(resolveToken(light, token));
    }
    for (const name of ["--elevation-light", "--elevation-prominent", "--elevation-soft"]) {
      expect(resolveToken({ ...light, ...previewLight }, name), name).toBe(resolveToken(light, name));
    }
  });

  it("新增的契约变量不只在预览里读：真实界面也读它们（不然预览换了、真机不换）", () => {
    const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    // 链接 = 落在底色上的强调文字，走 ink
    expect(withoutComments).toMatch(/\.markdown-prose a \{\s*color: var\(--color-primary-ink\);/);
    // 输入区的面读 --composer-fill
    expect(withoutComments).toMatch(/\[data-composer-panel\] \{\s*background-color: var\(--composer-fill\);\s*\}/);
    expect(css).toMatch(/data-composer-panel/);
    expect(read("src/components/sessions/chat-input.tsx")).toContain('data-composer-panel=""');
    // 工具卡的成功 / 出错两档、工具卡里代码区的底读契约的状态色 / 代码块底。
    // 三档都查（v0.10.1 评审 ⑥：以前只查浅色和暗色，把彩色绕开了——彩色那一行写死成自己的淡蓝、
    // 不读 --code-bg，主题卡的预览读的是 --code-bg，和真机不一样）
    for (const base of ["light", "colorful", "dark"] as const) {
      expect(bases[base]["--tool-success"], base).toBe("var(--state-ok)");
      expect(bases[base]["--tool-error"], base).toBe("var(--state-err)");
      expect(bases[base]["--tool-card-code-bg"], base).toBe("var(--code-bg)");
      // 真机读 --tool-card-code-bg、预览读 --code-bg（theme-preview.tsx 里的代码块）：三档解析出来是同一个颜色
      expect(resolveToken(bases[base], "--tool-card-code-bg"), base).toBe(resolveToken(bases[base], "--code-bg"));
    }
    expect(read("src/features/theme/theme-preview.tsx")).toContain("bg-[var(--code-bg)]");
  });

  it("彩色配色下代码区的底还是原来那个淡蓝——改成读 --code-bg 以后色值不变", () => {
    expect(resolveToken(bases.colorful, "--code-bg")).toBe("hsl(210 35% 96%)");
    expect(resolveToken(bases.colorful, "--tool-card-code-bg")).toBe("hsl(210 35% 96%)");
    // 和另外两档一样，是浅底（预览在暗色应用里画彩色主题时，代码区不该跟着暗色走）
    expect(resolveToken(bases.dark, "--code-bg")).not.toBe(resolveToken(bases.colorful, "--code-bg"));
  });
});

/**
 * 遮罩的颜色（--scrim）与三档深浅。以前 8 处遮罩各写各的「黑 + 透明度」（bg-black/30 ~ /90）：
 * 不跟主题走，主题也改不了它。现在颜色进契约（surface 组），三档透明度由应用定、不进契约。
 * 这里守四件事：三个基座都兜得住（纯黑）；三档只引用 var(--scrim)、没有字面值；声明在 :root 上
 * （自定义属性在声明它的元素上取值，主题在根元素上覆盖 --scrim 才能带动三档）；三档不是契约变量。
 */
describe("主题契约 v2：遮罩的颜色与三档", () => {
  /** index.css 里浅色那张表（:root + @theme 并集，即三档遮罩所在的那张）。 */
  const tiers = (map: TokenMap) => ["--scrim-soft", "--scrim-standard", "--scrim-heavy"].map((key) => map[key]);

  it("三个基座里都是纯黑；派生器也产出纯黑（主题没写就从基座继承）", () => {
    for (const base of ["light", "colorful", "dark"] as const) {
      expect(resolveToken(bases[base], "--scrim"), base).toBe("hsl(0 0% 0%)");
    }
    expect(deriveTheme({ mode: "dark", accent: "#4a76e0", tint: 0.5 })["--scrim"]).toBe("#000000");
  });

  it("三档深浅不是契约变量（主题只定颜色，档位由应用定）", () => {
    for (const tier of ["--scrim-soft", "--scrim-standard", "--scrim-heavy"]) {
      expect(THEME_TOKEN_ALLOWLIST.has(tier), tier).toBe(false);
    }
  });

  it("三档声明在 :root 上、只引用 var(--scrim)：30% / 50% / 90%，没有颜色字面值", () => {
    // 只认 :root（浅色基座）那张表；colorful / dark 块不重声明——颜色没变，从浅色继承
    expect(tiers(light)).toEqual([
      "color-mix(in srgb, var(--scrim) 30%, transparent)",
      "color-mix(in srgb, var(--scrim) 50%, transparent)",
      "color-mix(in srgb, var(--scrim) 90%, transparent)",
    ]);
    expect(colorful["--scrim-soft"], "colorful 块不该重声明遮罩档位").toBeUndefined();
    expect(dark["--scrim-soft"], "dark 块不该重声明遮罩档位").toBeUndefined();
    expect(light["--scrim"]).toBe("var(--static-gray-0)");
  });

  it("根上换了 --scrim，三档的取值跟着变", () => {
    // 浏览器里自定义属性在「声明它的元素」上取值：--scrim-soft 声明在根元素上，根上（主题块）覆盖了
    // --scrim，三档就地重算。jsdom 的样式引擎既不解析 color-mix 也不做 var() 的计算值继承，真机行为
    // 在这里只能守到样式表文本这一层：把表里 --scrim 换成别的颜色再代换一遍，三档引用的应当已是新值。
    const overridden = { ...light, "--scrim": "#1d4ed8" };
    expect(resolveToken(overridden, "--scrim-soft")).toBe("color-mix(in srgb, #1d4ed8 30%, transparent)");
    expect(resolveToken(overridden, "--scrim-standard")).toBe("color-mix(in srgb, #1d4ed8 50%, transparent)");
    expect(resolveToken(overridden, "--scrim-heavy")).toBe("color-mix(in srgb, #1d4ed8 90%, transparent)");
    expect(resolveToken(overridden, "--scrim-soft")).not.toBe(resolveToken(light, "--scrim-soft"));
  });
});

describe("主题契约 v2：白名单、向导、派生器都从契约派生", () => {
  it("派生器产出的键都在契约里，而且是一整张表（契约里的变量都有）", () => {
    const vars = deriveTheme({ mode: "dark", accent: "#4a76e0", tint: 0.5 });
    for (const key of Object.keys(vars)) expect(THEME_TOKEN_ALLOWLIST.has(key), key).toBe(true);
    for (const token of ALL_THEME_TOKENS) expect(vars[token], token).toBeTruthy();
  });

  it("主题向导读契约，不再自己写一份字段表，也没有字号页签", () => {
    const wizard = read("src/pages/plugin-theme-wizard.tsx");
    expect(wizard).toContain("buildThemeRule");
    expect(wizard).toContain("deriveTheme");
    expect(wizard).not.toMatch(/COLOR_GROUPS|ALL_COLOR_FIELDS/);
    // 字号迁出主题（D-6）：向导里不再有字号
    expect(wizard).not.toMatch(/fontSize/);
    expect(wizard).toContain("contract = ");
    // 高级路径的字段表直接读契约
    const editor = read("src/features/theme/advanced-editor.tsx");
    expect(editor).toContain("THEME_GROUPS");
    expect(editor).toContain("THEME_TOKEN_LABEL_KEYS");
    expect(editor).not.toMatch(/"#[0-9a-fA-F]{3,8}"/);
  });

  it("装载器的白名单来自契约", () => {
    const loader = read("src/features/theme/plugin-theme.tsx");
    expect(loader).toMatch(/from "\.\/contract"|from "@\/features\/theme\/contract"/);
    expect(loader).not.toContain('"--color-background"');
  });
});

describe("主题契约 v2：样式表文本的读与写", () => {
  it("写出来的规则能原样读回来；取值按契约的顺序", () => {
    const vars = { "--color-background": "#0b1220", "--message-user-bg": "#1d4ed8" };
    const cssText = buildThemeRule("session.theme-x", vars);
    expect(cssText).toBe('[data-jishu-theme="session.theme-x"] {\n  --color-background: #0b1220;\n  --message-user-bg: #1d4ed8;\n}');
    expect(parseThemeVars(cssText)).toEqual(vars);
  });

  it("背景图那几行留在文本里，但不算主题定义的变量；追加的自定义规则也不算", () => {
    const cssText = [
      buildThemeRule("session.theme-x", { "--color-background": "transparent" }, [
        'background-image: linear-gradient(rgba(0,0,0,0.7), rgba(0,0,0,0.7)), url("http://asset.localhost/bg.jpg");',
      ]),
      '[data-jishu-theme="session.theme-x"] .bubble { border-radius: 16px; }',
    ].join("\n");
    expect(parseThemeVars(cssText)).toEqual({ "--color-background": "transparent" });
    expect(cssText).toContain("background-image: linear-gradient");
  });

  it("契约外的引用查得出来（定义的和引用的都算），契约内的静默", () => {
    expect(outOfContractTokens('[x]{--color-background:1;--message-user-bg:2;}')).toEqual([]);
    expect(outOfContractTokens('[x]{--color-random-x:1;--hack:2;}')).toEqual(["--color-random-x", "--hack"]);
    expect(outOfContractTokens('[x]{color:var(--tool-card-bg);}')).toEqual(["--tool-card-bg"]);
  });

  it("取得出主题块那一段的原样文本：背景图那几行、作者在块里自己定义的变量都在；追加在后面的规则不带（v0.10.1 评审 ⑫）", () => {
    const block = [
      '[data-jishu-theme="session.theme-x"] {',
      '  --color-background: transparent;',
      '  --my-accent: #123456;',
      '  background-image: linear-gradient(rgba(0,0,0,0.7), rgba(0,0,0,0.7)), url("http://asset.localhost/bg.jpg");',
      "}",
    ].join("\n");
    const css = [
      block,
      "",
      "/* 自定义 CSS */",
      "body { display: none; }",
      ".sidebar { background: red; }",
      '[data-jishu-theme="session.theme-x"] .bubble { border-radius: 16px; }',
      "@media (min-width: 0px) { main { color: blue; } }",
    ].join("\n");
    expect(themeBlocksOf(css)).toBe(block);
    // 块里的注释去掉，别的原样
    expect(themeBlocksOf('[data-jishu-theme="x"] {/* 说明 */\n  --a: 1;\n}')).toBe('[data-jishu-theme="x"] {\n  --a: 1;\n}');
  });

  it("只有选择器本身就是主题选择器的块才算；单引号也认；没有主题块返回空串", () => {
    expect(themeBlocksOf("[data-jishu-theme='x']{--a:1;}")).toBe("[data-jishu-theme='x']{--a:1;}");
    // 带后代的、别的选择器的都不算
    expect(themeBlocksOf('[data-jishu-theme="x"] .bubble{--a:1;}')).toBe("");
    expect(themeBlocksOf(":root{--a:1;}")).toBe("");
    expect(themeBlocksOf("")).toBe("");
    // 向导写出来的那一段原样取回（和保存下来的是同一段文本）
    const written = buildThemeRule("session.theme-x", { "--color-background": "transparent" }, ["background-size: cover;"]);
    expect(themeBlocksOf(written)).toBe(written);
    // 两段主题块按先后接起来
    expect(themeBlocksOf('[data-jishu-theme="x"]{--a:1;} body{color:red} [data-jishu-theme="x"]{--b:2;}')).toBe('[data-jishu-theme="x"]{--a:1;}\n[data-jishu-theme="x"]{--b:2;}');
  });

  it("高级路径手填的值：认得出的颜色放行，能把样式表带出去的写法拦下", () => {
    for (const ok of ["#fff", "#1d4ed8", "rgb(255 255 255 / 0.08)", "hsl(221 83% 53%)", "transparent", "rgb(10, 11, 13)"]) {
      expect(isSafeThemeValue(ok), ok).toBe(true);
    }
    for (const bad of ["", "   ", "red; } body { display:none", "url(http://x/y.png)", "a{b}", "<script>", "x".repeat(65)]) {
      expect(isSafeThemeValue(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("校验和门禁用的是同一个解析器：认得出的颜色才放行（v0.10.1 评审 P1）", () => {
    // 以前是一道字符白名单：banana、#12、var(--x) 全放行，而门禁对它们判不了
    for (const ok of ["navy", "tomato", "rebeccapurple", "rgb(100% 100% 100%)", "rgba(50% 0% 0% / 50%)", " #AABBCC "]) {
      expect(isSafeThemeValue(ok), ok).toBe(true);
      expect(parseColor(ok), ok).not.toBeNull();
    }
    for (const bad of ["banana", "#12", "#12345", "var(--color-primary)", "currentColor", "navy blue", "rgb(1 2)", "hsl(x y z)"]) {
      expect(isSafeThemeValue(bad), JSON.stringify(bad)).toBe(false);
      expect(parseColor(bad), bad).toBeNull();
    }
    // 不留第二套：任何值，「能不能写进去」和「解析器认不认」是同一件事
    for (const value of ["#fff", "#ffff", "#ffffffff", "red", "RED", "rgb(1 2 3)", "rgb(1,2,3,0.5)", "hsl(0 0% 0%)", "hsla(0,0%,0%,1)", "transparent", "#12", "#1234", "rgb(1)", "rgb(1 2 3 4 5)", "banana", "var(--x)", "1", "!", "#gggggg", "x".repeat(65)]) {
      expect(isSafeThemeValue(value), JSON.stringify(value)).toBe(value.trim().length <= 64 && parseColor(value) !== null);
    }
  });

  it("原料层永不进契约：变量名不行，高级路径手填的值里引用 --static-* 的也不行", () => {
    for (const value of ["var(--static-neutral-900)", "var(--static-state-warning-500)", "VAR(--static-accent-530)"]) {
      expect(isSafeThemeValue(value), value).toBe(false);
    }
  });

  it("清单里的契约版本：没写的是 v1，比本版本新的按本版本处理", () => {
    expect(contractVersionOf(undefined)).toBe(1);
    expect(contractVersionOf(2)).toBe(2);
    expect(contractVersionOf(7)).toBe(7);
    expect(contractVersionOf(0)).toBe(1);
    expect(contractVersionOf(Number.NaN)).toBe(1);
  });
});

describe("主题契约 v2：名字都有翻译", () => {
  // 这些键是查表取的，i18n 覆盖守卫的静态扫描扫不到，这里自己对了账
  const zh = JSON.parse(read("src/i18n/zh.json"));
  const en = JSON.parse(read("src/i18n/en.json"));
  const dig = (obj: unknown, key: string): unknown => key.split(".").reduce<unknown>((cur, part) => (cur as Record<string, unknown> | undefined)?.[part], obj);

  it("每一组、每个变量、每一对检查在 zh / en 里都有名字", () => {
    const keys = [
      ...Object.values(THEME_GROUP_LABEL_KEYS),
      ...Object.values(THEME_TOKEN_LABEL_KEYS),
      ...Object.values(CONTRAST_CHECK_LABEL_KEYS),
    ];
    for (const key of keys) {
      expect(typeof dig(zh, key), `zh 缺 ${key}`).toBe("string");
      expect(typeof dig(en, key), `en 缺 ${key}`).toBe("string");
    }
  });

  it("检查项和它们的名字一一对应", () => {
    expect(Object.keys(CONTRAST_CHECK_LABEL_KEYS).sort()).toEqual(CONTRAST_CHECKS.map((c) => c.id).sort());
  });
});

/**
 * 写给智能体看的主题指南（jishu-plugin-authoring 技能的模板 7）里有一张手抄的契约变量表。
 * 指南在仓库里、不经 TypeScript，契约改了它不会跟着红（v0.10.1 评审 ②）——这里读那份文件和 contract.ts 对账。
 */
describe("主题契约 v2：写给智能体看的主题指南和契约对得上", () => {
  const skill = read("src-tauri/resources/skills/jishu-plugin-authoring/SKILL.md");

  /** 指南的变量表：一行一组，两列（组名 / 变量）。 */
  function tableRows(): string[][] {
    const lines = skill.split(/\r?\n/);
    const head = lines.findIndex((line) => /^\|\s*组\s*\|\s*变量\s*\|$/.test(line));
    expect(head, "指南里找不到「组 / 变量」那张表").toBeGreaterThan(-1);
    const rows: string[][] = [];
    for (let i = head + 2; i < lines.length && lines[i].startsWith("|"); i++) {
      rows.push(lines[i].split("|").slice(1, -1).map((cell) => cell.trim()));
    }
    return rows;
  }

  /** 一格里写的变量：`a` / `b` 逐个列的、「`a` ~ `b`」连着一段的、以及「及各自的 `-ink`」这种给前面每个变量加后缀的。 */
  function variablesOf(cell: string): string[] {
    const out: string[] = [];
    for (const piece of cell.match(/`[^`]+`\s*~\s*`[^`]+`|`[^`]+`/g) ?? []) {
      const range = /^`([^`]+)`\s*~\s*`([^`]+)`$/.exec(piece);
      if (range) {
        const from = /^(.*?)(\d+)$/.exec(range[1]);
        const to = /^(.*?)(\d+)$/.exec(range[2]);
        // 解析不了就直接抛：这一格写得读不懂，等于指南和契约对不上
        if (!from || !to || from[1] !== to[1]) throw new Error(`连着写的一段两头要同前缀：${piece}`);
        for (let n = Number(from[2]); n <= Number(to[2]); n++) out.push(`${from[1]}${n}`);
        continue;
      }
      const token = piece.slice(1, -1);
      // 只有一个短横的是后缀简写：加到这一格前面列过的每个变量上
      if (token.startsWith("-") && !token.startsWith("--")) {
        const bases = out.filter((name) => name.startsWith("--"));
        out.push(...bases.map((base) => base + token));
        continue;
      }
      // 格里夹着的说明不算变量（「（无 `--color-` 前缀）」）：变量的名字以字母或数字收尾
      if (!/^--[\w-]*[a-z0-9]$/.test(token)) continue;
      out.push(token);
    }
    return out;
  }

  it("指南的变量表就是契约：八组、每组列的变量和 contract.ts 逐个相同（36 个）", () => {
    const rows = tableRows();
    expect(rows).toHaveLength(THEME_GROUP_NAMES.length);
    THEME_GROUP_NAMES.forEach((group, index) => {
      // 比的是同一组里有没有、多没多，先后不要求
      expect(variablesOf(rows[index][1]).sort(), group).toEqual([...THEME_GROUPS[group]].sort());
    });
    const all = rows.flatMap((row) => variablesOf(row[1]));
    expect(new Set(all).size).toBe(36);
    expect([...new Set(all)].sort()).toEqual([...ALL_THEME_TOKENS].sort());
  });

  it("指南里的示例样式表没有写契约外的变量；清单示例声明的契约版本就是当前版本", () => {
    // 模板 7 那一段里的 css 代码块
    const section = skill.slice(skill.indexOf("### 模板 7"), skill.indexOf("### 模板 8") === -1 ? undefined : skill.indexOf("### 模板 8"));
    const sampleCss = /```css\r?\n([\s\S]*?)```/.exec(section)?.[1] ?? "";
    expect(sampleCss).toContain('[data-jishu-theme="session.theme-forest"]');
    const defined = [...sampleCss.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]);
    expect(defined.length).toBeGreaterThan(0);
    expect(defined.filter((name) => !THEME_TOKEN_ALLOWLIST.has(name))).toEqual([]);
    // 示例写的是 v1 的那 9 个：照常有效
    expect([...new Set(defined)].sort()).toEqual([...LEGACY_THEME_TOKENS].sort());
    expect(section).toMatch(new RegExp(`^contract = ${THEME_CONTRACT_VERSION}`, "m"));
    // 指南自己指明以契约为准
    expect(section).toContain("src/features/theme/contract.ts");
  });
});
