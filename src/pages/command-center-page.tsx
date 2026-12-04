/**
 * 任务指挥台页面（v0.10.0 需求2）：与项目、常规会话并列的顶级区域。
 *
 * v0.10.0 用户实测反馈轮（用户裁决「下方的会话列表位置展示任务列表」）：左栏就是会话
 * 左栏那副骨架，列表区放任务；右栏放当前这一项的内容。标题、新建、设置、「会话工作区」
 * 入口都在左栏，页面自己不再带页头。整页零弹窗。
 *
 * 「会话工作区」入口把人送回会话页。「进入会话」把项目路径与会话号交给 App：切项目、
 * 换到会话页、打开会话都由 App 经既有的那一条路径完成。
 */
import { useEffect, useState } from "react";
import {
  CommandCenterProvider,
  useCommandCenter,
} from "@/features/command-center/use-command-center";
import { leaveCenterView } from "@/features/command-center/command-center-view";
import { CommandCenterSidebar } from "@/features/command-center/components/task-sidebar";
import type { OpenSessionFn } from "@/features/command-center/components/step-actions";
import { CommandCenterMain } from "@/features/command-center/components/main";

export interface CommandCenterPageProps {
  /** 去「会话工作区」（左栏的「会话工作区」入口）。 */
  onBack: () => void;
  /** 进入某个步骤的会话：App 负责解析 / 添加项目、换到会话页、打开会话。 */
  onOpenSession: OpenSessionFn;
  /** 最近一次打开指挥台的请求（带 key：同一个任务连点两次也重新聚焦）；taskId 为空 = 保持当前选中。 */
  focusTask?: { taskId: string | null; key: number } | null;
}

export function CommandCenterPage({ onBack, onOpenSession, focusTask = null }: CommandCenterPageProps) {
  // 页面每次进入重新挂载：卸载 = 这次打开结束，页签和「进过哪个任务」清掉，下次进来从会话页签开始。
  useEffect(() => leaveCenterView, []);
  return (
    <CommandCenterProvider initialTaskId={focusTask?.taskId ?? null}>
      <CommandCenterView onBack={onBack} onOpenSession={onOpenSession} focusTask={focusTask} />
    </CommandCenterProvider>
  );
}

function CommandCenterView({
  onBack,
  onOpenSession,
  focusTask,
}: {
  onBack: () => void;
  onOpenSession: OpenSessionFn;
  focusTask?: { taskId: string | null; key: number } | null;
}) {
  const cc = useCommandCenter();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const { selectTask, startFromConversation } = cc;

  // 从别处带着任务 id 过来（侧边任务面板的「返回指挥台」）：选中那个任务。
  const focusTaskId = focusTask?.taskId ?? null;
  const focusKey = focusTask?.key ?? 0;
  useEffect(() => {
    if (focusTaskId !== null) selectTask(focusTaskId);
    // 只在导航请求变化时跑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusKey]);

  // 新建表单开没开记在数据层（cc.creating）：和「选中哪个任务」由同一个动作决定，
  // 点列表里任何一个任务（包括刚才那个）都会收起表单。
  // 左栏「新建任务」先给会话页签的发起框（v0.10.0 需求2 装包后第七轮反馈第 1 条：可以通过会话直接发起任务）；
  // 表单从发起框里的「填写表单新建」进。
  return (
    <div className="flex h-full min-h-0" data-page="command-center">
      <CommandCenterSidebar
        collapsed={sidebarCollapsed}
        onCollapsedChange={setSidebarCollapsed}
        onNewTask={startFromConversation}
        onOpenSessions={onBack}
      />
      <CommandCenterMain onOpenSession={onOpenSession} />
    </div>
  );
}
