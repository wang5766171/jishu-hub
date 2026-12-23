/**
 * 任务指挥台页面（v0.10.0 需求2）：与项目、常规会话并列的顶级区域。
 *
 * v0.10.0 用户实测反馈轮（用户裁决「下方的会话列表位置展示任务列表」）：左栏就是会话
 * 左栏那副骨架，列表区放任务；右栏放当前这一项的内容。标题、新建、设置、「会话工作区」
 * 入口都在左栏，页面自己不再带页头。表单、提示都在页面内；发起页那句话发不出去时，原因由会话页
 * 自己的弹窗提示（和常规会话页一样）。
 *
 * 「会话工作区」入口把人送回会话页。「进入会话」把项目路径与会话号交给 App：切项目、
 * 换到会话页、打开会话都由 App 经既有的那一条路径完成。
 */
import { useEffect, useState } from "react";
import {
  CommandCenterProvider,
  useCommandCenter,
} from "@/features/command-center/use-command-center";
import { leaveCenterView, setViewMode } from "@/features/command-center/command-center-view";
import { CommandCenterSidebar } from "@/features/command-center/components/task-sidebar";
import type { OpenSessionFn } from "@/features/command-center/components/step-actions";
import { CommandCenterMain } from "@/features/command-center/components/main";
import type { CommandCenterFocus } from "@/lib/command-center-nav";

export interface CommandCenterPageProps {
  /** 去「会话工作区」（左栏的「会话工作区」入口）。 */
  onBack: () => void;
  /** 进入某个步骤的会话：App 负责解析 / 添加项目、换到会话页、打开会话。 */
  onOpenSession: OpenSessionFn;
  /** 最近一次打开指挥台的请求（带 key：同一个任务连点两次也重新聚焦）；taskId 为空 = 保持当前选中；
   *  newTask = 落在新建任务页（上次是从那儿离开的）。 */
  focusTask?: CommandCenterFocus | null;
}

export function CommandCenterPage({ onBack, onOpenSession, focusTask = null }: CommandCenterPageProps) {
  // 页面每次进入重新挂载：卸载 = 这次打开结束，页签和「进过哪个任务」清掉，下次进来从会话页签开始。
  useEffect(() => leaveCenterView, []);
  return (
    <CommandCenterProvider initialTaskId={focusTask?.taskId ?? null} initialNewTask={focusTask?.newTask === true}>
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
  focusTask?: CommandCenterFocus | null;
}) {
  const cc = useCommandCenter();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const { selectTask, startFromConversation } = cc;

  // 从别处带着任务 id 过来（任务面板的「进入任务看板」）：选中那个任务。请求里说了停在哪个页签就停在
  // 哪个（面板那个入口落看板）；没说的（左栏入口、空态「打开指挥台」）仍是默认的会话页签。
  // 带着「落在新建任务页」过来（上次从那儿离开的）：什么都不选，清单到了也不把最近的任务选回来。
  const focusTaskId = focusTask?.taskId ?? null;
  const focusKey = focusTask?.key ?? 0;
  const focusView = focusTask?.view ?? null;
  const focusNewTask = focusTask?.newTask === true;
  useEffect(() => {
    if (focusTaskId !== null) selectTask(focusTaskId);
    if (focusView === "board") setViewMode("board");
    // v0.10.3 需求18：带着「会话」页签的请求（悬浮窗「恢复」；页面开着、正停在看板时也会来）——拉回会话页。
    // 不带页签的请求仍不动页签：刚进来本来就是默认的会话页。
    else if (focusView === "chat") setViewMode("chat");
    if (focusNewTask) startFromConversation();
    // 只在导航请求变化时跑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusKey]);

  // 新建任务表单开没开不另记：「正在看什么」只有「选中哪个任务」一处决定——没选任务 = 正在新建
  // （两个页签各是新建的一副样子），点列表里任何一个任务都离开新建、落到那个任务。
  // 左栏「新建任务」页签不动：停在「会话」页签就是常规新会话页（直接说一句话发起任务），停在「看板」
  // 页签就是新建任务表单。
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
