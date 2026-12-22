/**
 * 需求14 M2（S3 外观能力点）：主题插件装载器——应用级消费（非会话挂载臂）。
 *
 * 装载链（R3-b 裁决）：组合引擎把 [theme] 声明透传到描述符（app-theme
 * 挂载无 mounts）→ 本装载器按用户选的主题（state.theme = 插件 id）找到启用中的
 * 主题插件 → 经 plugin_read_file 后端读 css（CSP style-src 无 asset 源，`<link>`
 * 会被拦；内联 `<style>` 走 'unsafe-inline' 且天然保证级联顺序在打包 CSS 之后）
 * → 注入 + 设 data-jishu-theme 选择器属性与 data-theme 基座属性（dark:/colorful:
 * variant 工具类依赖基座）。
 *
 * 三态（需求1 D-4）：装载器不改用户的选择，只「回报判定」——
 * 用户选的（preference，持久化）和实际生效的（resolved，可派生）是两件事。主题插件缺失 /
 * 禁用 / 装载失败时，本装载器清掉它的痕迹并向 ThemeProvider 回报「回落到某一档内置主题」；
 * 用户的选择原样留着，所以外观页能写出「已禁用，当前回落到暗色」并给一键启用。
 * 以前这里是一边把状态改成 dark（setThemeTransient）一边靠激活成功后幂等回写来自愈——
 * 那是在用副作用补状态模型的洞，两样都删了。
 *
 * 什么时候不判定：组合清单还没装载完成时不把「暂时找不到」当「真找不到」（启动竞态：
 * cache 初始为空，装载完成 version++ 会重跑本 effect）。
 *
 * 契约（v0.10.1 需求1 D-1）：样式表里引用了契约外的变量、或按更新的契约版本写的，只在日志里
 * 记一句（dev 构建的日志中心可见），不阻塞。v1 主题（没写 contract 的）照常生效。
 */
import { useEffect, useSyncExternalStore } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { DEFAULT_THEME, isBuiltinTheme, useTheme, writeBaseThemeSnapshot, type BuiltinTheme, type Theme, type ThemeFallbackReason, type ThemeResolution } from "@/hooks/use-theme";
import { invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";
import { listSessionPlugins } from "@/features/session-kernel/plugins/registry";
import {
  composedReady,
  composedVersion,
  subscribeComposed,
} from "@/features/session-kernel/capabilities/composition/loader";
import { THEME_CONTRACT_VERSION, contractVersionOf, outOfContractTokens } from "./contract";

const STYLE_MARK = "data-jishu-plugin-theme";

/** 描述符上的主题声明（css 字段：`@file:theme.css`）。 */
export interface ThemeCssDecl {
  css: string;
}

/**
 * 读一份主题样式表，展开资产记号。激活、外观页的预览卡、对比度检查读的都是这一份——
 * 同一个后端命令、同一套展开规则，所以预览和真机不可能不一致。
 * dir 用反斜杠归一（asset scope 正斜杠匹配，同 hybrid-runtime buildAssetUrl 纪律）。
 * toUrl 可注入（vitest 替身）。
 */
export async function readThemeCss(
  id: string,
  decl: ThemeCssDecl,
  toUrl?: (path: string) => string,
): Promise<string> {
  const rel = decl.css.replace(/^@file:/, "");
  const r = await invokeCommand<{ path: string; content: string }>(
    "plugin_read_file",
    { pluginId: id, file: rel },
  );
  // 资产记号展开（dir = css 文件所在目录；只认 _files 浅层资产——与主题插件
  // 「资产平铺」纪律一致，越界形态经此处也仅能命中目录内文件）。
  const dir = r.path.replace(/[\\/][^\\/]+$/, "");
  return expandThemeAssetUrls(r.content, dir, toUrl ?? ((path) => convertFileSrc(path)));
}

/** 背景图等 css 资产记号展开：内联注入后相对 url() 会按页面基址解析（R3-b
 *  的连带坑）——约定 theme.css 内以 `url(@file:bg.jpg)` 引用插件目录资产
 *  （与清单 @file: 记号同构），注入前展开为 asset 协议绝对 URL（img-src
 *  CSP 已含 asset:）。dir 用反斜杠归一（asset scope 正斜杠匹配，同
 *  hybrid-runtime buildAssetUrl 纪律）。toUrl 可注入（vitest 替身）。 */
export function expandThemeAssetUrls(
  content: string,
  dir: string,
  toUrl: (path: string) => string = convertFileSrc,
): string {
  return content.replace(/url\(\s*@file:([^)]+?)\s*\)/g, (_m, rel: string) => {
    const normalized = `${dir.replace(/\\/g, "/")}/${String(rel).trim()}`;
    return `url("${toUrl(normalized)}")`;
  });
}

/** 契约提醒：只记日志，不阻塞（非契约样式不保证跨版本；对用户无感）。 */
function noteContract(id: string, rawCss: string, declared: number | undefined): void {
  const stray = outOfContractTokens(rawCss);
  if (stray.length > 0) {
    devLog("capability", `[plugin-theme] ${id}: theme.css 引用了契约外变量（不保证跨版本生效）：${stray.join(", ")}`);
  }
  const version = contractVersionOf(declared);
  if (version > THEME_CONTRACT_VERSION) {
    devLog("capability", `[plugin-theme] ${id}: 按契约 v${version} 写的，本版本只认到 v${THEME_CONTRACT_VERSION}`);
  }
}

function cleanupPluginTheme(): void {
  document.querySelectorAll(`style[${STYLE_MARK}]`).forEach((el) => el.remove());
  document.documentElement.removeAttribute("data-jishu-theme");
}

/** 主题插件没生效时回落到哪一档：它自己声明的基座（深色主题回落到暗色，看着最接近）；
 *  声明认不出时用默认那一档。 */
export function fallbackThemeOf(declaredBase: string | undefined): BuiltinTheme {
  return isBuiltinTheme(String(declaredBase ?? "")) ? (String(declaredBase) as BuiltinTheme) : DEFAULT_THEME;
}

/** 回落：清痕迹 + 回报。持久化的选择不动。 */
function fallBack(report: (r: ThemeResolution) => void, id: Theme, reason: ThemeFallbackReason, to: BuiltinTheme, detail: Record<string, unknown>): void {
  devLog("capability", `theme fallback: ${id} → ${to} (${reason}; the saved choice is kept)`, { requested: id, reason, ...detail });
  cleanupPluginTheme();
  report({ state: "fallback", reason, to });
}

/** App 根部调用一次（ThemeProvider 内）；订阅组合清单版本实现 css 热更。 */
export function usePluginTheme(): void {
  const { preference, reportResolution } = useTheme();
  const version = useSyncExternalStore(subscribeComposed, composedVersion, () => 0);

  useEffect(() => {
    let cancelled = false;
    const report = (resolution: ThemeResolution) => reportResolution(preference, resolution);
    if (isBuiltinTheme(preference)) {
      // 内置档：清插件痕迹（基座 data-theme 由 use-theme.applyTheme 设置）
      cleanupPluginTheme();
      return;
    }
    // v0.9.6 需求7 F1：组合清单未装载完成不判定——避免启动竞态把「暂时找不
    // 到」当「真找不到」（cache 初始为空，装载完成 version++ 会重跑本 effect）。
    if (!composedReady()) {
      devLog("capability", "theme activation deferred: composed manifests not ready", { requested: preference });
      return;
    }
    const descriptor = listSessionPlugins().find((p) => p.id === preference && p.theme);
    if (!descriptor?.theme) {
      fallBack(report, preference, "missing", DEFAULT_THEME, {});
      return;
    }
    const decl = descriptor.theme;
    const to = fallbackThemeOf(decl.base);
    void (async () => {
      try {
        // 启用态检查（loader 对纯清单组合件不做启用过滤——此处显式查）。
        const list = await invokeCommand<{
          plugins: Array<{ id: string; enabled: boolean }>;
        }>("plugin_list");
        if (cancelled) return;
        const enabled = (list.plugins ?? []).some((p) => p.id === preference && p.enabled);
        if (!enabled) {
          fallBack(report, preference, "disabled", to, {});
          return;
        }
        const css = await readThemeCss(preference, decl);
        if (cancelled) return;
        cleanupPluginTheme();
        const style = document.createElement("style");
        style.setAttribute(STYLE_MARK, preference);
        style.textContent = css;
        document.head.appendChild(style);
        document.documentElement.setAttribute("data-jishu-theme", preference);
        document.documentElement.setAttribute("data-theme", decl.base);
        // 基座档快照跟着基座属性走（悬浮窗 index.html 内联脚本读它打底，不闪浅色）。
        // 快照只认内置三档（decl.base 是声明原文，认不出按默认档——与回落同口径）。
        // 回落时不用另写：resolved 变成回落档（内置），use-theme.applyTheme 会写。
        writeBaseThemeSnapshot(fallbackThemeOf(decl.base));
        noteContract(preference, css, decl.contract);
        devLog("capability", `theme activated: ${preference} (base=${decl.base}, css=${css.length}B)`, { themeId: preference, base: decl.base });
        report({ state: "ready" });
      } catch (e) {
        if (!cancelled) {
          fallBack(report, preference, "load-failed", to, { error: String(e).slice(0, 120) });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [preference, reportResolution, version]);
}
