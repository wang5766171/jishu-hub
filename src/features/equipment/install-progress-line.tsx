// 需求14：安装进度行（各安装入口共用的小组件）。
// 「安装中 · Ns · 当前：下载」；等得久了（超过 30 秒）追加一句说明，让人
// 知道不是卡死了（需求陈述 3 / 确认45）。数据来自 install-progress 的模块
// 级 store（挂在「这一次安装」上）——离开页面再回来照样显示（验收 4）。
// 没有在途安装时渲染 null（调用方不需要自己判 active）。
import { useTranslation } from "react-i18next";
import { stageLabelOf, useInstallProgress } from "./install-progress";

/** 久等说明的门槛（秒）——需求陈述「比如超过半分钟」。 */
const SLOW_AFTER_SECONDS = 30;

export function InstallProgressLine({
  ref: installRef,
  className,
}: {
  ref: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const { active, stage, seconds } = useInstallProgress(installRef);
  if (!active) return null;
  const tr = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  return (
    <span
      data-install-progress=""
      className={className ?? "mt-1 block text-2xs leading-snug text-muted-foreground"}
    >
      {tr("equip.installing", "安装中")} · {seconds}s
      {stage && ` · ${tr("equip.installStageCurrent", "当前：{{stage}}").replace("{{stage}}", stageLabelOf(stage, tr))}`}
      {seconds >= SLOW_AFTER_SECONDS && (
        <span className="block">{tr("equip.installSlowNote", "仍在安装——网络慢或包大时可能要几分钟，不是卡死")}</span>
      )}
    </span>
  );
}
