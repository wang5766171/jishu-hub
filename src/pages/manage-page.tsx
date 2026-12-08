import { useState, useEffect, useRef, useCallback } from "react";
import { cn } from "@/lib/utils";
import { Palette } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ProjectsPage } from "./projects-page";
import { ConfigPage } from "./config-page";
import { CommandsPage } from "./commands-page";
import { PluginsPage } from "./plugins-page";
// 需求14 M2（S3）：外观设置页（主题卡列表）。
import { AppearancePage } from "./appearance-page";
// v0.9.8 需求5（合并版）：装备推荐设置页。
import { RecommendPage } from "./recommend-page";
// v0.10.0 需求1：管理页「记忆与指令」分组下的两个子页（个性化指令 / 记忆与进化）。
import { MemoryInstructionPage } from "./memory-instruction-page";
import { MemoryEvolvePage } from "./memory-evolve-page";
import {
  FolderOpen,
  Rocket,
  ArrowLeft,
  Activity,
  Blocks,
  Globe,
  Box,
  ShieldCheck,
  LayoutTemplate,
  Settings2,
  DatabaseBackup,
  Sparkles,
  Brain,
  ScrollText,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTitlebarLeftColumn } from "@/components/titlebar/left-column";
// 批次5（v0.9.5 需求1 GUI 改造）：会话区 → 管理页导航事件。
import type { AgentConfigSection, ManageTab, Project, ProjectMeta } from "@/types";
import { consumePendingManageNav, onManageNav } from "@/lib/app-nav";
import { OnboardingWizard } from "@/pages/onboarding-wizard";

interface ManagePageProps {
  onBack: () => void;
  onEnterProject: (project: Project) => void;
  navigateToProjects?: number;
  /** v0.9.2 需求10：变化时切到「模型设置」子页（会话页「前往配置」入口）。 */
  navigateToAgentModels?: number;
  /** v0.9.7 需求3 C1：描述需求创建插件（跳会话页预填创作指令）。 */
  onLaunchDescribe?: (text: string) => void;
  projects: Project[] | null;
  projectMetas: Record<string, ProjectMeta> | null;
  refetchProjects: (silent?: boolean) => Promise<Project[]>;
  refetchProjectMetas: (silent?: boolean) => Promise<Record<string, ProjectMeta>>;
}

interface ManageMenuItem {
  id: ManageTab;
  icon: typeof FolderOpen;
  labelKey: string;
  fallback: string;
}

// v0.7.4 需求2 R4/R5：侧边栏分组菜单（参考用户截图）——工作区 / 智能体设置 /
// 系统。智能体设置分组下五个子页，每个子页独立页面（configTab 传入 ConfigPage）。
// R5：菜单名与导航键解耦（项目管理/快捷命令/环境检测），备份独立子页。
const menuGroups: { titleKey: string; titleFallback: string; items: ManageMenuItem[] }[] = [
  {
    titleKey: "manage.groupWorkspace",
    titleFallback: "工作区",
    items: [
      { id: "projects", icon: FolderOpen, labelKey: "manage.menuProjects", fallback: "项目管理" },
      { id: "plugins", icon: Blocks, labelKey: "manage.menuPlugins", fallback: "插件中心" },
      { id: "appearance", icon: Palette, labelKey: "manage.menuAppearance", fallback: "外观" },
      // v0.9.8 需求5（合并版）：装备推荐设置（六开关+重置记忆）。
      { id: "recommend", icon: Sparkles, labelKey: "manage.menuRecommend", fallback: "推荐" },
    ],
  },
  {
    titleKey: "manage.groupAgent",
    titleFallback: "智能体设置",
    items: [
      { id: "agent-models", icon: Box, labelKey: "manage.menuModels", fallback: "模型设置" },
      { id: "agent-behavior", icon: ShieldCheck, labelKey: "manage.menuBehavior", fallback: "行为与权限" },
      { id: "agent-advanced", icon: Settings2, labelKey: "manage.menuAdvanced", fallback: "高级设置" },
      { id: "agent-templates", icon: LayoutTemplate, labelKey: "manage.menuTemplates", fallback: "配置模版" },
      { id: "agent-backups", icon: DatabaseBackup, labelKey: "manage.menuBackups", fallback: "配置备份" },
    ],
  },
  // v0.10.0 需求1：第四组「记忆与指令」——插在「智能体设置」之后、「系统」之前
  //（04 §一，用户裁决）。两个子页各自是独立页面，页面内直接编辑。
  {
    titleKey: "manage.groupMemory",
    titleFallback: "记忆与指令",
    items: [
      { id: "memory-instruction", icon: ScrollText, labelKey: "manage.menuMemoryInstruction", fallback: "个性化指令" },
      { id: "memory-evolve", icon: Brain, labelKey: "manage.menuMemoryEvolve", fallback: "记忆与进化" },
    ],
  },
  {
    titleKey: "manage.groupSystem",
    titleFallback: "系统",
    items: [
      { id: "commands", icon: Rocket, labelKey: "manage.menuCommands", fallback: "快捷命令" },
      // 需求4 反馈裁决（2026-11-12）：环境检测页退役——入口改为「安装引导」
      //（重新打开引导页：引擎/环境就绪态查看 + 重装/补装 + 重走流程）。
      { id: "env", icon: Activity, labelKey: "manage.menuOnboarding", fallback: "安装引导" },
    ],
  },
];

/** 智能体设置子页 tab → ConfigPage 的 configTab。 */
const agentTabSection: Partial<Record<ManageTab, AgentConfigSection>> = {
  "agent-models": "models",
  "agent-behavior": "behavior",
  "agent-templates": "templates",
  "agent-backups": "backups",
  "agent-advanced": "advanced",
};

/** 反查：AgentConfigSection → 侧边栏 tab id（v0.7.6 需求2：配置页内部
 *  跳转子页，如模型页 env 块「前往高级设置修改」）。 */
const agentSectionTab: Partial<Record<AgentConfigSection, ManageTab>> = {
  models: "agent-models",
  behavior: "agent-behavior",
  templates: "agent-templates",
  backups: "agent-backups",
  advanced: "agent-advanced",
};

export function ManagePage({ onBack, onEnterProject, navigateToProjects, navigateToAgentModels, onLaunchDescribe, projects, projectMetas, refetchProjects, refetchProjectMetas }: ManagePageProps) {
  const { t, i18n } = useTranslation();
  const [activeTab, setActiveTab] = useState<ManageTab>("projects");
  const prevNavRef = useRef(0);
  // 窗框融合（v0.10.1 需求1 B2-2）：左边那一栏多宽，标题栏的左区就多宽、同底——和下面那个 w-52 是同一个宽度
  useTitlebarLeftColumn({ width: "13rem", surface: "panel", stage: "expanded" });

  // 批次5（v0.9.5 需求1 GUI 改造）：会话区入口导航事件（能力中心「管理
  // 插件…」/挂件右键「在插件中心设置」）→ 切到目标 tab。
  // 十九轮修复：chat→manage 条件挂载下事件先于本页挂载——挂载时补消费
  // 最近一次请求（否则 tab 落默认「项目管理」，能力中心跳转页面不对）。
  useEffect(() => {
    const pending = consumePendingManageNav();
    if (pending?.tab) setActiveTab(pending.tab as ManageTab);
    return onManageNav((detail) => {
      if (detail.tab) setActiveTab(detail.tab as ManageTab);
      // 第四轮评审 P2：在线消费后清掉留存请求——否则下次挂载
      // consumePendingManageNav() 吃到陈旧请求，用户正常进管理页会意外
      // 跳到旧 tab（直送成功 ≠ 该请求仍待投递）。
      consumePendingManageNav();
    });
  }, []);

  useEffect(() => {
    if (navigateToProjects && navigateToProjects !== prevNavRef.current) {
      prevNavRef.current = navigateToProjects;
      setActiveTab("projects");
    }
  }, [navigateToProjects]);

  // v0.9.2 需求10：会话页「前往配置」——切到模型设置子页（智能体定位
  // 由 App 层 setManageAgent 完成，ConfigPage 自动渲染对应 agent）。
  const prevAgentModelsNavRef = useRef(0);
  useEffect(() => {
    if (navigateToAgentModels && navigateToAgentModels !== prevAgentModelsNavRef.current) {
      prevAgentModelsNavRef.current = navigateToAgentModels;
      setActiveTab("agent-models");
    }
  }, [navigateToAgentModels]);

  const handleBack = () => {
    setActiveTab("projects");
    onBack();
  };

  /** v0.9.8 需求4：市场装后引导卡「需要配置」一键到配置位——与
   * navigateToAgentModels 键控导航同款落点（模型设置子页）。 */
  const handleNavigateMarketConfig = useCallback(() => {
    setActiveTab("agent-models");
  }, []);

  const tr = (key: string, fallback: string) => (t(key) === key ? fallback : t(key));
  const agentSection = agentTabSection[activeTab];

  /** 配置页内部跳转（v0.7.6 需求2）：切侧边栏 tab 到目标智能体设置子页。 */
  const handleNavigateAgentSection = (section: AgentConfigSection) => {
    const tab = agentSectionTab[section];
    if (tab) setActiveTab(tab);
  };

  return (
    <div className="flex h-full">
      {/* Left: grouped menu sidebar（v0.7.4 R4：加宽分组菜单）。宽度 w-52 = 13rem，和上面报给标题栏的是同一个数 */}
      <div
        className="flex w-52 shrink-0 flex-col border-r border-l1 py-4"
        style={{ background: "var(--color-layer-1)" }}
      >
        <div className="px-3">
          <Button
            variant="ghost"
            size="sm"
            onClick={handleBack}
            className="w-full justify-start gap-2 text-muted-foreground hover:text-foreground"
            title={t("sessions.title")}
          >
            <ArrowLeft className="h-4 w-4" />
            <span className="text-sm">{t("manage.back")}</span>
          </Button>
        </div>

        <nav className="mt-4 flex-1 space-y-5 overflow-y-auto px-3">
          {menuGroups.map((group) => (
            <div key={group.titleKey} className="space-y-1">
              <div className="px-2 pb-0.5 text-2xs font-medium tracking-wide text-muted-foreground/70">
                {tr(group.titleKey, group.titleFallback)}
              </div>
              {group.items.map(({ id, icon: Icon, labelKey, fallback }) => (
                <button
                  key={id}
                  onClick={() => setActiveTab(id)}
                  // 这一栏宽度固定，英文的菜单名放不下会带省略号——鼠标放上去看得到全称
                  title={tr(labelKey, fallback)}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm transition-fast",
                    activeTab === id
                      ? "bg-active text-foreground font-medium"
                      : "text-muted-foreground hover:bg-hover hover:text-foreground",
                  )}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span className="truncate">{tr(labelKey, fallback)}</span>
                </button>
              ))}
            </div>
          ))}
        </nav>

        <button
          onClick={() => {
            const newLang = i18n.language.startsWith('zh') ? 'en' : 'zh';
            i18n.changeLanguage(newLang);
          }}
          className="mx-3 flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm transition-fast text-muted-foreground hover:bg-hover hover:text-foreground"
          title={i18n.language.startsWith('zh') ? "Switch to English" : "切换到中文"}
        >
          <Globe className="h-4 w-4 shrink-0" />
          <span className="truncate">
            {i18n.language.startsWith('zh') ? "English" : "中文"}
          </span>
        </button>
      </div>

      {/* Right: Content */}
      <div className="flex-1 overflow-y-auto">
        {activeTab === "projects" && (
          <ProjectsPage
            projects={projects}
            projectMetas={projectMetas}
            refetchProjects={refetchProjects}
            refetchProjectMetas={refetchProjectMetas}
            onEnterProject={onEnterProject}
          />
        )}
        {agentSection !== undefined && (
          <ConfigPage
            configTab={agentSection}
            onNavigateSection={handleNavigateAgentSection}
          />
        )}
        {activeTab === "plugins" && (
          <PluginsPage
            onLaunchDescribe={onLaunchDescribe}
            onNavigateConfig={handleNavigateMarketConfig}
          />
        )}
        {activeTab === "appearance" && <AppearancePage />}
        {activeTab === "recommend" && <RecommendPage />}
        {/* v0.10.0 需求1：「记忆与指令」两个子页——独立页面（非 ConfigPage 子页）。 */}
        {activeTab === "memory-instruction" && <MemoryInstructionPage />}
        {activeTab === "memory-evolve" && <MemoryEvolvePage projects={projects} projectMetas={projectMetas} />}
        {activeTab === "commands" && <CommandsPage />}
        {activeTab === "env" && (
          // 需求4 反馈裁决（2026-11-12 二轮）：主动进入形态——左侧菜单保留，
          // 引导流程内嵌在管理页内容区；「开始使用」= 返回工作区。
          <div className="h-full overflow-y-auto px-4 py-2">
            <OnboardingWizard onComplete={onBack} />
          </div>
        )}
      </div>
    </div>
  );
}
