import { useState, useEffect, useRef, useCallback } from "react";
import { cn } from "@/lib/utils";
import { useTranslation } from "react-i18next";
import { Globe, ArrowLeft } from "lucide-react";
// v0.10.3 需求14：左栏溢出测量——渐隐提示的状态（canScroll / atBottom）与重测时机在这里
import { ProjectsPage } from "./projects-page";
import { ConfigPage } from "./config-page";
import { CommandsPage } from "./commands-page";
import { PluginsPage } from "./plugins-page";
// 需求14 M2（S3）：外观设置页（主题卡列表）。
import { AppearancePage } from "./appearance-page";
// v0.9.8 需求5（合并版）：装备推荐设置页。
import { RecommendPage } from "./recommend-page";
// v0.10.0 需求1：管理页的两个子页（个性化指令 / 记忆与进化）。
import { MemoryInstructionPage } from "./memory-instruction-page";
import { MemoryEvolvePage } from "./memory-evolve-page";
// v0.10.1 需求1 E-1 / E-4：「窗口」页（「关闭窗口时」提出来和外观平级）、快捷键清单页。
import { WindowPage } from "./window-page";
import { ShortcutsPage } from "./shortcuts-page";
// v0.10.1 需求1 E-1 / D-6：「排版」页——字号从主题向导迁出来单独一页（页面内容归自定义外观那一部分）。
import { TypographyPage } from "./typography-page";
import { Button } from "@/components/ui/button";
import { useTitlebarLeftColumn } from "@/components/titlebar/left-column";
// 批次5（v0.9.5 需求1 GUI 改造）：会话区 → 管理页导航事件。
import type { AgentConfigSection, ManageTab, Project, ProjectMeta } from "@/types";
import { consumePendingManageNav, onManageNav } from "@/lib/app-nav";
import { OnboardingWizard } from "@/pages/onboarding-wizard";
// v0.10.1 需求1 E-1：左栏分几组、哪些页归哪一组、先后如何，只在 settings-tabs.ts 里定；
// 页签的 id 没改，所以别处跳进来的深链照旧落得对。
import { AGENT_SECTION_TAB, AGENT_TAB_SECTION, SETTINGS_GROUPS, isManageTab } from "./settings-tabs";
import { useSettingsNavOverflow } from "./use-settings-nav-overflow";

interface ManagePageProps {
  onBack: () => void;
  /** 「返回」回哪去：从哪个顶级区域进来的（会话工作区 / 任务指挥台）。按钮上照它写「返回工作区」还是「返回任务指挥台」。 */
  backTo?: "chat" | "command";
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

export function ManagePage({ onBack, backTo = "chat", onEnterProject, navigateToProjects, navigateToAgentModels, onLaunchDescribe, projects, projectMetas, refetchProjects, refetchProjectMetas }: ManagePageProps) {
  const { t, i18n } = useTranslation();
  const [activeTab, setActiveTab] = useState<ManageTab>("projects");
  const prevNavRef = useRef(0);
  // 窗框融合（v0.10.1 需求1 B2-2）：左边那一栏多宽，标题栏的左区就多宽、同底——和下面那个 w-52 是同一个宽度
  useTitlebarLeftColumn({ width: "13rem", surface: "panel", stage: "expanded" });

  /** 切到某个页签；认不出来的 id（旧的、拼错的）不切，留在当前页——不然内容区是一片空白。 */
  const goToTab = useCallback((tab: string | undefined | null) => {
    if (tab && isManageTab(tab)) setActiveTab(tab);
  }, []);

  // 批次5（v0.9.5 需求1 GUI 改造）：会话区入口导航事件（能力中心「管理
  // 插件…」/挂件右键「在插件中心设置」）→ 切到目标 tab。
  // 十九轮修复：chat→manage 条件挂载下事件先于本页挂载——挂载时补消费
  // 最近一次请求（否则 tab 落默认「项目管理」，能力中心跳转页面不对）。
  useEffect(() => {
    goToTab(consumePendingManageNav()?.tab);
    return onManageNav((detail) => {
      goToTab(detail.tab);
      // 第四轮评审 P2：在线消费后清掉留存请求——否则下次挂载
      // consumePendingManageNav() 吃到陈旧请求，用户正常进管理页会意外
      // 跳到旧 tab（直送成功 ≠ 该请求仍待投递）。
      consumePendingManageNav();
    });
  }, [goToTab]);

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
  const agentSection = AGENT_TAB_SECTION[activeTab];
  // v0.10.3 需求14：左栏放不下时的滚动提示——还有藏着的且没到底就在导航底部盖一层渐隐
  // （data-settings-nav-fade）；测量、重测与 devLog 都在 use-settings-nav-overflow.ts 里
  const { navRef, overflow: navOverflow } = useSettingsNavOverflow();

  /** 配置页内部跳转（v0.7.6 需求2）：切左栏的页签到目标智能体设置子页。 */
  const handleNavigateAgentSection = (section: AgentConfigSection) => {
    const tab = AGENT_SECTION_TAB[section];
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
          {/* 在哪来回哪去：从任务指挥台进来的写「返回任务指挥台」，从会话工作区进来的写「返回工作区」
              （v0.10.1 需求1，用户 2026-12-15 晚：以前写死回会话工作区）。 */}
          <Button
            variant="ghost"
            size="sm"
            onClick={handleBack}
            className="w-full justify-start gap-2 text-muted-foreground hover:text-foreground"
            title={backTo === "command" ? t("manage.backToCommand") : t("manage.back")}
            data-manage-back=""
            data-back-target={backTo}
          >
            <ArrowLeft className="h-4 w-4" />
            <span className="text-sm">{backTo === "command" ? t("manage.backToCommand") : t("manage.back")}</span>
          </Button>
        </div>

        {/* v0.10.1 需求1 E-1：一级分组 + 组内页签。分组和页签都在 settings-tabs.ts 里。
            v0.10.3 需求14：行高收到 --row-h（32px，随密度缩放，和返回钮同高）、组间距收到 16px、
            顶距收到 12px——1440×900 下 5 组 16 项不用滚动全看得见；data-settings-nav 是这一栏的
            测试锚点（e2e 与滚动提示样式都认它，不再拴在间距类名上）。
            外面这层 relative 是渐隐层的定位宿主：还有藏着的且没到底时，盖在导航底部 24px 上
            （渐到左栏底色）；到滚到底就收掉。min-h-0 让它随窗口矮下去、导航在里面滚。 */}
        <div className="relative mt-3 min-h-0 flex-1">
          <nav
            ref={navRef}
            className="h-full space-y-4 overflow-y-auto px-3"
            data-settings-nav=""
            data-nav-scrollable={navOverflow.canScroll || undefined}
            data-nav-at-bottom={navOverflow.atBottom || undefined}
            aria-label={t("manage.navLabel")}
          >
          {SETTINGS_GROUPS.map((group) => (
            <div key={group.id} className="space-y-1" data-settings-group={group.id}>
              <div className="px-2 pb-0.5 text-2xs font-medium tracking-wide text-muted-foreground/70">
                {tr(group.titleKey, group.titleFallback)}
              </div>
              {group.tabs.map(({ id, icon: Icon, labelKey, fallback }) => (
                <button
                  key={id}
                  data-settings-tab={id}
                  onClick={() => setActiveTab(id)}
                  // 读屏读得出现在停在哪一页
                  aria-current={activeTab === id ? "page" : undefined}
                  // 这一栏宽度固定，英文的菜单名放不下会带省略号——鼠标放上去看得到全称
                  title={tr(labelKey, fallback)}
                  className={cn(
                    // v0.10.3 需求14：行高走 --row-h（列表行高令牌，随密度缩放）——原 py-2 一行 36px，
                    // 16 行在 900 高的窗口里放不下；32px 一行与返回钮（--control-h-md）同高。
                    "flex h-(--row-h) w-full shrink-0 items-center gap-2.5 rounded-md px-2.5 text-left text-sm transition-fast",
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

          {/* 需求14：还有藏着的且没滚到底才画——aria-hidden，不接指针事件，不挡点击 */}
          {navOverflow.canScroll && !navOverflow.atBottom && (
            <div
              aria-hidden
              data-settings-nav-fade=""
              className="pointer-events-none absolute inset-x-0 bottom-0 h-6"
            />
          )}
        </div>

        <button
          onClick={() => {
            const newLang = i18n.language.startsWith('zh') ? 'en' : 'zh';
            i18n.changeLanguage(newLang);
          }}
          // v0.10.3 需求14：与上面的页签行同高（--row-h），底部的语言钮不再比菜单行高一头
          className="mx-3 flex h-(--row-h) shrink-0 items-center gap-2.5 rounded-md px-2.5 text-sm transition-fast text-muted-foreground hover:bg-hover hover:text-foreground"
          // 语言切换钮的提示故意显示「要切换过去的那种语言」（zh 态显示英文、
          // en 态显示中文，翻了反而看不懂）；e2e 探针按渲染出来的 title 找它——
          // 两态各一键，zh/en 两份文案库里的值保持一样，渲染结果不变。
          title={i18n.language.startsWith('zh') ? t("manage.switchLangTitle", "Switch to English") : t("manage.switchLangTitle2", "切换到中文")}
        >
          <Globe className="h-4 w-4 shrink-0" />
          <span className="truncate">
            {i18n.language.startsWith('zh') ? t("manage.langName", "English") : t("manage.langName2", "中文")}
          </span>
        </button>
      </div>

      {/* Right: Content。v0.10.1 需求1 E-4：这一块是「跳到主内容」在这页的落点（脚本可以聚焦它，Tab 不在它上面停） */}
      <div className="flex-1 overflow-y-auto" data-main-region="" tabIndex={-1}>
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
        {/* v0.10.1 需求1 E-1 / D-6：「排版」——和外观同在「外观与排版」组 */}
        {activeTab === "typography" && <TypographyPage />}
        {/* v0.10.1 需求5：项目画像那一块选项目时用得上项目清单。 */}
        {activeTab === "recommend" && <RecommendPage projects={projects ?? undefined} />}
        {/* v0.10.0 需求1：两个子页——独立页面（非 ConfigPage 子页）。 */}
        {activeTab === "memory-instruction" && <MemoryInstructionPage />}
        {activeTab === "memory-evolve" && <MemoryEvolvePage projects={projects} projectMetas={projectMetas} refetchProjects={refetchProjects} />}
        {activeTab === "commands" && <CommandsPage />}
        {/* v0.10.1 需求1 E-1：「关闭窗口时」单独一页 */}
        {activeTab === "window" && <WindowPage />}
        {/* v0.10.1 需求1 E-4：快捷键清单 */}
        {activeTab === "shortcuts" && <ShortcutsPage />}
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
