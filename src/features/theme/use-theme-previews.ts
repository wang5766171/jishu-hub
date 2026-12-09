/**
 * 外观页要用的两样东西（v0.10.1 需求1 D-3 / D-5）：
 * - 已安装主题的样式表：预览卡和真机注入的是同一份文本（装载器读它的同一个函数）；
 * - 每个已安装主题「自己带来的」不达标项：卡片角落的警示点读它，只提示、不阻塞。
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { subscribeComposed, composedVersion } from "@/features/session-kernel/capabilities/composition/loader";
import { listSessionPlugins } from "@/features/session-kernel/plugins/registry";
import { devLog } from "@/lib/dev-log";
import type { ContrastResult } from "./contrast";
import { readThemeCss, type ThemeCssDecl } from "./plugin-theme";
import { themeContrastSummary } from "./measure";

/** 已安装主题的样式表：id → 展开过资产记号的文本；还没读到、读不到的是 null。 */
export type ThemeCssMap = Record<string, string | null>;

/**
 * 读出全部主题插件的样式表。组合清单每变一次（装了 / 删了 / 改了）重读一遍；
 * 读回来之前先用上一次读到的出图（切页面不闪成色卡）。读不到的记 null：预览卡退回色卡，对比度按「判不了」处理。
 */
export function usePluginThemeCss(): ThemeCssMap {
  const version = useSyncExternalStore(subscribeComposed, composedVersion, () => 0);
  const cache = useRef(new Map<string, string>());
  const [map, setMap] = useState<ThemeCssMap>({});
  useEffect(() => {
    let alive = true;
    const plugins = listSessionPlugins().filter((p) => p.theme);
    const fromCache = Object.fromEntries(plugins.map((p) => [p.id, cache.current.get(p.id) ?? null]));
    if (Object.keys(fromCache).some((id) => fromCache[id])) setMap(fromCache);
    void Promise.all(
      plugins.map(async (plugin) => {
        try {
          const css = await readThemeCss(plugin.id, plugin.theme as ThemeCssDecl);
          cache.current.set(plugin.id, css);
          return [plugin.id, css] as const;
        } catch (e) {
          devLog("capability", `theme css preview failed: ${plugin.id}`, { error: String(e).slice(0, 120) });
          return [plugin.id, null] as const;
        }
      }),
    ).then((entries) => {
      if (alive) setMap(Object.fromEntries(entries));
    });
    return () => {
      alive = false;
    };
  }, [version]);
  return map;
}

/** 一个已安装主题「自己带来的」不达标项。样式表还没读到时是空（不报假警）。 */
export function useThemeContrast(id: string, base: string, css: string | null): ContrastResult[] {
  const [introduced, setIntroduced] = useState<ContrastResult[]>([]);
  useEffect(() => {
    setIntroduced(css ? themeContrastSummary({ id, base, css }).introduced : []);
  }, [id, base, css]);
  return introduced;
}
