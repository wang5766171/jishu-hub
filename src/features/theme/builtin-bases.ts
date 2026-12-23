/**
 * 内置三档基座的变量读取（v0.10.3 需求11「复制一份」）。
 *
 * 事实源只有一个：src/index.css 的三档映射表（:root 的浅色取值 + 带data-jishu-theme-preview 的浅色
 * 基座那条 + colorful / dark 的映射块）。这里不抄第二份常量表：运行时挂一个临时探针
 * （data-jishu-theme-preview + data-theme，与主题卡预览子树同一套机制），在它身上 getComputedStyle
 * 逐个读契约变量，再把 var() 引用链递归解析到落地色值——解析不出的（查不到 / 环 / 非单引用写法）
 * 如实跳过，调用方用派生值兜底，不编造值。
 */
import { ALL_THEME_TOKENS, type ThemeToken } from "./contract";
import { devLog } from "@/lib/dev-log";

export type BuiltinBase = "light" | "colorful" | "dark";

/** 单一 var() 引用：`var(--x)`。带 calc() / 多重引用 / 空白尾巴的都不认（解析不了就跳过）。 */
const SINGLE_VAR = /^var\((--[a-z0-9-]+)\)$/i;

/**
 * 读一档内置基座的契约变量。lookup 可注入（单测替身）；缺省实现挂临时探针读真实样式表。
 * 返回值只含解析落地的变量。
 */
export function builtinBaseVars(
  base: BuiltinBase,
  lookup: (name: string) => string = probeLookup(base),
): Partial<Record<ThemeToken, string>> {
  const seen = new Set<string>();
  const resolve = (name: string, depth: number): string | null => {
    if (seen.has(name) || depth > 8) return null;
    seen.add(name);
    const raw = lookup(name).trim();
    const ref = SINGLE_VAR.exec(raw);
    if (ref) {
      seen.delete(name);
      return resolve(ref[1], depth + 1);
    }
    // var( 开头但不是单一 --x 引用（calc / 多重引用）解析不了：如实跳过，不把中间形态当落地值
    if (raw.startsWith("var(")) return null;
    seen.delete(name);
    return raw || null;
  };
  const out: Partial<Record<ThemeToken, string>> = {};
  let resolvedCount = 0;
  for (const token of ALL_THEME_TOKENS) {
    const value = resolve(token, 0);
    if (value !== null) {
      out[token] = value;
      resolvedCount += 1;
    }
  }
  devLog("capability", `[theme-edit] 内置基座读取: ${base}`, { resolved: resolvedCount, total: ALL_THEME_TOKENS.length });
  return out;
}

/** 缺省查找：挂一个临时探针元素（预览子树同款属性），在它身上读计算值；读完即摘（一次挂载读全部变量）。 */
function probeLookup(base: BuiltinBase): (name: string) => string {
  const probe = document.createElement("div");
  probe.setAttribute("data-jishu-theme-preview", "");
  probe.setAttribute("data-theme", base);
  probe.style.display = "none";
  document.documentElement.appendChild(probe);
  try {
    const cs = getComputedStyle(probe);
    return (name) => {
      try {
        return cs.getPropertyValue(name);
      } catch {
        return "";
      }
    };
  } catch {
    return () => "";
  } finally {
    probe.remove();
  }
}
