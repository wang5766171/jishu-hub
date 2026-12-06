/**
 * 任务指挥台的左栏（v0.10.0 用户实测反馈轮；用户裁决「下方的会话列表位置展示任务列表」）。
 *
 * 与会话左栏是同一副骨架（components/sidebar）：名称行、动作行、入口行、搜索行、
 * 列表区、收起态的位置和样子都不变，只是放进去的内容换成任务这一套——
 * - 名称行：「任务指挥台」+ 徽标「全部空间」。这一行回答「下面这份列表属于谁」：
 *   会话模式写的是空间名；任务不属于任何空间，所以这里不写空间名，用徽标说明范围。
 * - 动作行：新建任务、刷新、指挥台设置、收起（与会话模式的新对话 / 刷新 / 收起同位）。指挥台设置
 *   在插件中心「任务指挥台」卡上（一页纸批注第 5 条），这里的齿轮点了直达那张卡的设置。
 * - 入口行：「会话工作区」——与会话模式的「任务指挥台」入口互为对称，点了回会话。
 * - 搜索行：按标题、目标、涉及空间过滤任务列表。
 * - 列表区：任务列表（TaskList）。
 */
import { useTranslation } from "react-i18next";
import { useState } from "react";
import {
  ClipboardList,
  MessagesSquare,
  PanelLeftClose,
  Plus,
  RotateCw,
  Settings,
} from "lucide-react";
import {
  SidebarActionsRow,
  SidebarCollapsedRail,
  SidebarEntriesBlock,
  SidebarEntryButton,
  SidebarHeaderBlock,
  SidebarIconButton,
  SidebarPrimaryAction,
  SidebarRailActionButton,
  SidebarSearchBox,
  SidebarTitleRow,
  WorkspaceSidebarRoot,
} from "@/components/sidebar/workspace-sidebar";
import { cn } from "@/lib/utils";
import { useCommandCenter } from "../use-command-center";
import { openCommandCenterSettings } from "../open-settings";
import { TaskList } from "./task-list";

export function CommandCenterSidebar({
  collapsed,
  onCollapsedChange,
  onNewTask,
  onOpenSessions,
}: {
  collapsed: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
  /** 「新建任务」：什么都不选、去发起页（会话页签的常规新会话页，说一句话就能发起）。 */
  onNewTask: () => void;
  /** 去「会话工作区」：左栏换回会话列表、右栏换回会话内容。 */
  onOpenSessions: () => void;
}) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const [query, setQuery] = useState("");
  const iconAction = "h-3.5 w-3.5 shrink-0 text-[var(--icon-action)]";
  return (
    <WorkspaceSidebarRoot collapsed={collapsed} mode="tasks">
      <SidebarHeaderBlock hidden={collapsed}>
        {/* 名称行：任务不属于任何空间——不写空间名，用徽标说明这份列表的范围。
            这里用短名（英文 Tasks）：名称行还要放徽标，全名在英文下放不下会被截断。 */}
        <SidebarTitleRow
          icon={<ClipboardList className="h-5 w-5 shrink-0 ml-1 text-[var(--icon-action)]" />}
          label={t("commandCenter.sidebarTitle")}
          labelTitle={t("commandCenter.scopeHint")}
          badge={t("commandCenter.scopeAll")}
          badgeTitle={t("commandCenter.scopeHint")}
        />
        <SidebarActionsRow>
          <SidebarPrimaryAction
            dataAttr="new-task"
            icon={<Plus className={iconAction} />}
            label={t("commandCenter.newTask")}
            onClick={onNewTask}
          />
          <SidebarIconButton
            dataAttr="refresh"
            title={t("commandCenter.list.refresh")}
            onClick={() => void cc.refresh()}
          >
            <RotateCw className="h-3.5 w-3.5" />
          </SidebarIconButton>
          <SidebarIconButton
            dataAttr="settings"
            title={t("commandCenter.settings.title")}
            onClick={openCommandCenterSettings}
          >
            <Settings className="h-3.5 w-3.5" />
          </SidebarIconButton>
          <SidebarIconButton title={t("nav.collapseSidebar")} onClick={() => onCollapsedChange(true)}>
            <PanelLeftClose className="h-3.5 w-3.5" />
          </SidebarIconButton>
        </SidebarActionsRow>
        <SidebarEntriesBlock>
          <div className="mt-1 pb-0.5">
            <SidebarEntryButton
              entry="sessions"
              icon={<MessagesSquare className={iconAction} aria-hidden="true" />}
              label={t("commandCenter.sessionWorkspace")}
              title={t("commandCenter.sessionWorkspace")}
              onClick={onOpenSessions}
            />
          </div>
        </SidebarEntriesBlock>
        <SidebarSearchBox
          value={query}
          onChange={setQuery}
          placeholder={t("commandCenter.list.searchPlaceholder")}
        />
      </SidebarHeaderBlock>

      <SidebarCollapsedRail
        hidden={!collapsed}
        icon={<ClipboardList className="h-4 w-4 text-[var(--icon-action)]" />}
        iconTitle={t("commandCenter.title")}
        onExpand={() => onCollapsedChange(false)}
        action={
          <SidebarRailActionButton dataAttr="new-task" title={t("commandCenter.newTask")} onClick={onNewTask}>
            <Plus className="h-4 w-4 text-[var(--icon-action)]" />
          </SidebarRailActionButton>
        }
      />

      {/* 列表区：会话列表的位置，放任务列表。 */}
      <div className={cn("flex-1 min-h-0 overflow-y-auto", collapsed && "hidden")} data-sidebar-list>
        <TaskList query={query} />
      </div>

      {/* Collapsed: empty body */}
      <div className={cn("flex-1", !collapsed && "hidden")} />
    </WorkspaceSidebarRoot>
  );
}
