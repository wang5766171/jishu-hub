/**
 * 会话侧栏里的「任务指挥台」入口（v0.10.0 评审 S1）。
 *
 * 标题栏的入口带「任务」两个字；侧栏「新对话」下面给一个带字的入口，右侧带
 * 「需要你处理」的任务数。
 * 点击与标题栏入口走同一条路：落到第一个需要你处理的任务，没有就不带任务打开。
 *
 * 外观取共用件 SidebarEntryButton（v0.10.0 用户实测反馈轮）：字号与「新对话」一致。
 */
import { useTranslation } from "react-i18next";
import { ClipboardList } from "lucide-react";
import { SidebarEntryButton } from "@/components/sidebar/workspace-sidebar";
import { useCommandCenterAttentionCount } from "../use-command-center";

export function CommandCenterSidebarEntry({ onOpen }: { onOpen?: () => void }) {
  const { t } = useTranslation();
  const count = useCommandCenterAttentionCount();
  return (
    <SidebarEntryButton
      entry="command-center"
      onClick={onOpen}
      title={t("commandCenter.title")}
      icon={<ClipboardList className="h-3.5 w-3.5 shrink-0 text-[var(--icon-action)]" aria-hidden="true" />}
      label={t("commandCenter.title")}
      badgeCount={count}
    />
  );
}
