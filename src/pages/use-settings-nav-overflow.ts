/**
 * 设置页左栏的溢出测量（v0.10.3 需求14）：左栏收紧间距后 1440×900 放得下，更矮的窗口
 * 仍放不下——导航能滚，但滚动条不显眼，看着像到「安装引导」就到底了。这里量出
 * 「还有藏着的吗（canScroll）/ 滚到底了吗（atBottom）」，调用方据此在导航底部盖一层渐隐
 * （data-settings-nav-fade）——让人知道下面还有；滚动条 thumb 的常显提亮在样式表里认
 * data-settings-nav。
 *
 * 测量时机：挂载、导航滚动、窗口 resize、内容或容器尺寸变化（ResizeObserver——窗口、
 * 密度、字号一动，行高跟着变，放不放得下可能翻转）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { devLog } from "@/lib/dev-log";

export interface SettingsNavOverflow {
  /** 内容比可视区高、还有藏着的（滚动提示该出）。 */
  canScroll: boolean;
  /** 已经滚到底（到了底提示就收掉）。 */
  atBottom: boolean;
}

export function useSettingsNavOverflow() {
  const navRef = useRef<HTMLElement | null>(null);
  const [overflow, setOverflow] = useState<SettingsNavOverflow>({ canScroll: false, atBottom: true });

  const measure = useCallback(() => {
    const nav = navRef.current;
    if (!nav) return;
    const canScroll = nav.scrollHeight - nav.clientHeight > 1;
    const atBottom = nav.scrollHeight - nav.scrollTop - nav.clientHeight <= 1;
    setOverflow((prev) => {
      // 只在状态翻转时记一笔（分支决策：渐隐为什么出 / 为什么收），不逐滚动帧刷屏
      if (prev.canScroll !== canScroll || prev.atBottom !== atBottom) {
        devLog("panel", "设置左栏滚动提示状态变化", {
          canScroll,
          atBottom,
          scrollHeight: nav.scrollHeight,
          clientHeight: nav.clientHeight,
          scrollTop: nav.scrollTop,
        });
      }
      return prev.canScroll === canScroll && prev.atBottom === atBottom ? prev : { canScroll, atBottom };
    });
  }, []);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    measure();
    nav.addEventListener("scroll", measure);
    window.addEventListener("resize", measure);
    const ro = new ResizeObserver(() => measure());
    ro.observe(nav);
    for (const child of Array.from(nav.children)) ro.observe(child);
    return () => {
      nav.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
      ro.disconnect();
    };
  }, [measure]);

  return { navRef, overflow };
}
