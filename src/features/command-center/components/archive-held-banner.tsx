/**
 * 指挥台顶部的「档案被占用」提示（v0.10.2 需求16 第一步 1.8）：另一个机枢进程正用着同一份任务档案时，
 * 本实例不恢复、不巡检——这里只读不推进，等那边退出（或心跳过期）自动接管。占用状态后端在保活循环里
 * 更新，这里隔几秒问一次；占用解除提示自己消失。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { commandCenterArchiveHeld } from "../api";
import { InlineNotice } from "./inline-notice";

const POLL_MS = 5_000;

export function ArchiveHeldBanner() {
  const { t } = useTranslation();
  const [held, setHeld] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    const ask = () => {
      commandCenterArchiveHeld()
        .then((who) => {
          if (!cancelled) setHeld(who);
        })
        .catch(() => {
          // 问不到（档案打不开之类）：不挂提示，别把「读不到」画成「被占用」。
          if (!cancelled) setHeld(null);
        });
    };
    ask();
    const timer = window.setInterval(ask, POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);
  if (held === null) return null;
  return (
    <div className="px-5 pt-3" data-archive-held="">
      <InlineNotice tone="info">{t("commandCenter.archiveHeld")}</InlineNotice>
    </div>
  );
}
