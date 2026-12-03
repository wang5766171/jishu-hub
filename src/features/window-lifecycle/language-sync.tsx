/**
 * v0.10.0 需求7：把界面语言同步给后端——托盘菜单的文字跟着界面语言走。
 *
 * 界面语言只存在浏览器本地存储里（i18next 的检测器读 `jishu-hub-lang`），后端那份
 * （Hub 状态里的 language）此前没有任何地方写：托盘菜单建的时候读后端，英文界面下恒中文。
 * 界面语言确定下来和每次变化都同步一次——后端存下并顺手刷新托盘菜单（save_language）。
 */
import { useEffect } from "react";
import i18n from "@/i18n";
import { invokeCommand } from "@/hooks/use-invoke";

/** i18next 的语言标记（zh / en / zh-CN / en-US…）归成后端认的两个值。 */
export function backendLanguage(language: string | undefined): "zh" | "en" {
  return language?.toLowerCase().startsWith("en") ? "en" : "zh";
}

/** 订阅界面语言：立刻同步一次当前值，之后每次变化再同步。返回取消订阅函数。 */
export function startLanguageSync(onChange: (lang: "zh" | "en") => void, current?: string): () => void {
  onChange(backendLanguage(current));
  const handler = (lng: string) => onChange(backendLanguage(lng));
  i18n.on("languageChanged", handler);
  return () => {
    i18n.off("languageChanged", handler);
  };
}

/** 全局挂载（与关闭 / 退出的确认弹窗同一个位置）：不画任何东西。 */
export function LanguageSync() {
  useEffect(
    () =>
      startLanguageSync((lang) => {
        invokeCommand("save_language", { lang }).catch(() => {});
      }, i18n.language),
    [],
  );
  return null;
}
