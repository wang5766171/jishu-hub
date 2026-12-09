/**
 * 把一张主题的变量表从页面里「量」出来（v0.10.1 需求1 D-3 / D-5）。
 *
 * 对比度门禁和预览要的是同一份东西：契约变量在某个主题下解析出来的值。内置主题的映射、第三方主题
 * 「自己写的键 + 从基座继承的键」都只存在于样式表里，前端没有第二份——所以不在 JavaScript 里再抄一张表，
 * 而是临时挂一个和预览子树同种挂法的子树（data-jishu-theme-preview + data-theme + 主题样式表），
 * 读回计算样式里的自定义属性。挂上就摘，不留痕迹。
 *
 * 读不出来（不是浏览器、样式引擎不回自定义属性、主题还没装载）返回 null：调用方按「判不了」处理，
 * 不报假警。
 */
import { ALL_THEME_TOKENS, themeBlocksOf } from "./contract";
import { evaluateContrast, type ContrastResult, type ContrastReport } from "./contrast";

export interface ThemeProbe {
  /** 基座：light / colorful / dark。 */
  base: string;
  /** 主题插件 id（内置主题没有）。 */
  id?: string;
  /** 主题样式表（资产记号已展开）；还没读到 / 读不到是 null。量的时候只注入其中主题块那一段。 */
  css?: string | null;
}

/** 临时挂一个主题子树，读回契约变量在它上面解析出来的值；一个都读不到返回 null。 */
export function measureThemeVars(probe: ThemeProbe): Record<string, string> | null {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return null;
  const root = document.createElement("div");
  root.setAttribute("data-jishu-theme-preview", "");
  root.setAttribute("data-theme", probe.base);
  if (probe.id) root.setAttribute("data-jishu-theme", probe.id);
  root.style.display = "none";
  // 和预览一样只注入主题块（v0.10.1 评审 ⑫）：探针虽然挂上就摘，作者追加的全局规则也不该哪怕一瞬间生效
  const sheet = probe.css ? themeBlocksOf(probe.css) : "";
  if (sheet) {
    const style = document.createElement("style");
    style.textContent = sheet;
    root.appendChild(style);
  }
  document.body.appendChild(root);
  try {
    const computed = getComputedStyle(root);
    const out: Record<string, string> = {};
    for (const token of ALL_THEME_TOKENS) {
      const value = computed.getPropertyValue(token).trim();
      if (value) out[token] = value;
    }
    return Object.keys(out).length > 0 ? out : null;
  } finally {
    root.remove();
  }
}

const baseCache = new Map<string, Record<string, string> | null>();

/** 一个基座自己的变量表（样式表不变，量一次就够）。 */
export function baseThemeVars(base: string): Record<string, string> | null {
  if (!baseCache.has(base)) baseCache.set(base, measureThemeVars({ base }));
  return baseCache.get(base) ?? null;
}

/** 测试用：清掉基座的缓存。 */
export function clearBaseThemeCacheForTest(): void {
  baseCache.clear();
}

export interface ThemeContrastSummary {
  /** 这张表的全部检查结果。 */
  report: ContrastReport;
  /** 该由这个主题负责的不达标项。 */
  introduced: ContrastResult[];
}

/**
 * 哪些不达标项该由这个主题负责：基座自己就不达标、主题又没动过那一对的不算。
 * （比如基座的次要文字本来就差一点点，不能记在每个第三方主题头上；主题改了底色让那一对变了，就算它的。）
 */
export function introducedFailures(themeVars: Record<string, string>, baseVars: Record<string, string>): ContrastResult[] {
  const key = (failure: ContrastResult) => `${failure.check.id}@${failure.ratio === null ? "" : failure.ratio.toFixed(3)}`;
  const inherited = new Set(evaluateContrast(baseVars).failures.map(key));
  return evaluateContrast(themeVars, baseVars).failures.filter((failure) => !inherited.has(key(failure)));
}

/** 已安装的第三方主题：和基座比，哪些不达标是它带来的。读不出来返回空（不报假警）。 */
export function themeContrastSummary(probe: ThemeProbe & { id: string }): ThemeContrastSummary {
  const empty: ContrastResult[] = [];
  if (!probe.css) return { report: { results: [], failures: empty, unknowns: empty }, introduced: empty };
  const vars = measureThemeVars(probe);
  const base = baseThemeVars(probe.base);
  if (!vars || !base) return { report: { results: [], failures: empty, unknowns: empty }, introduced: empty };
  return { report: evaluateContrast(vars, base), introduced: introducedFailures(vars, base) };
}
