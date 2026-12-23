/**
 * 在会话里直接发起任务（v0.10.0 需求2 装包后第七轮反馈第 1 条，用户原话：「进入任务控制台，默认改为进入会话tab，
 * 可以通过会话直接发起任务」；裁决：「是取默认值，只是现在任务发起有做什么和验收标准……」）。
 *
 * 第八轮反馈第 3 条（用户：「如图2，新任务，会话界面，为何新做一个，直接用如图3所示的新会话页面不就行了吗，相当于
 * 图3页面进行适配，图3选择的智能体和模型就是分派智能体，将审批方式换到+号旁边这个完全访问，也就是任务会话这里
 * 不选工具权限了，这里选审批方式。+号的功能保留，发起任务也可以添加一些技能、扩展等」）：这一页**就是常规
 * 新会话页**——再挂一个常规会话页（和分派者会话页签同一个件），把「新会话」那一屏的几处交给发起适配
 * （`startAdapter`，见 features/chat-core/start-composer-adapter.ts）：
 * - 智能体、模型 = 分派者与分派模型（底行的智能体切换器、右下的模型菜单；选的只属于这一次发起，不写聊天用的全局默认）；
 * - 「+」右边的胶囊 = 审批方式（这里不选工具权限）；
 * - 底行的「项目」= 项目范围（可多选，和看板表单一样；不选 = 不限）；
 * - 发送 = 按其余默认值建任务，那句话（连同附件、点名的技能）原样发给主智能体，接着落到新任务的会话上。
 *   发起那一次和普通发送同一条路（v0.10.2 需求2 第 3 件）：直播由会话页的处理函数起、画面由直播渲染画，
 *   建任务是后台多出来的一段，前端不为它另画界面。
 * 「+」（附件 / 技能 / MCP / 扩展）、推荐条、草稿、回车发送都是常规会话页自己的，这里不另画。
 *
 * v0.10.1 需求4 批次08（用户 2026-12-15 晚：「会话模式对齐看板模式的能力，看板可以选择的内容，会话模式均可选择」）：
 * 审批方式右边多一枚「执行设置」，里面是执行者方式、执行者、「方案出来后直接开始执行」——控件和话术沿用看板的
 * 新建任务表单。选了分步指定，方案出来后会话里的方案卡每一步后面都有执行者选择。
 *
 * 数据层面的区分同分派者会话页（lead-conversation.tsx）：会话跑在 hub 自己的目录下，任务还没建时目录问后端要。
 */
import { useCallback, useContext, useEffect, useMemo, useState, type ContextType, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeftRight, Check, FolderOpen, Search, Settings2, ShieldCheck } from "lucide-react";
import { ChatPage } from "@/pages/chat-page";
import { AgentContext } from "@/agents/AgentContext";
import { AgentLogo } from "@/agents/AgentLogo";
import { AgentSwitcher } from "@/agents/AgentSwitcher";
import { CapabilitySet } from "@/agents/types";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { COMPOSER_CHIP_HEIGHT_CLASS, COMPOSER_CHIP_ICON_ONLY_CLASS } from "@/components/sessions/composer-chip";
import {
  COMPOSER_FOOTER_TRIGGER_CLASS,
  ComposerContextFooter,
  ComposerFooterItem,
} from "@/components/sessions/composer-context-footer";
import { userFacingError } from "@/lib/user-facing-error";
import { cn } from "@/lib/utils";
import type { Project } from "@/types";
import type { StartComposerAdapter, StartComposerSubmitDetails } from "@/features/chat-core/start-composer-adapter";
import { markThinkingLevelHandedToLaunch } from "@/features/chat-core/use-thinking-level";
import { clearCreateTaskDraft } from "../create-task-draft";
import { getLeadWorkspace } from "../api";
import { LeadActionStreamShield } from "../lead-action-stream";
import { isUsableAgent, TIER_DESC_KEY, TIER_LABEL_KEY, TIER_ORDER, UNUSABLE_OPTION_KEY } from "../labels";
import { filterScopeProjects, realScopeProjects, scopeDisplayName } from "../scope-filter";
import type { CommandCenterAgent, LeadWorkspace, Tier } from "../types";
import { useAgentLabel } from "../use-agent-label";
import { useCommandCenter } from "../use-command-center";
import { useTaskStartPicks } from "../use-task-start-picks";
import { beginLaunch, bindLaunchTask, clearLaunch, launchTitleOf, useLaunching } from "../lead-first-message";
import { ExecutorModeSelector } from "./executor-mode-selector";
import { InlineNotice } from "./inline-notice";
import type { PickerOption } from "./picker-menu";
import { RolePicker } from "./role-picker";

// 给常规会话页的几个回调必须是稳定的：页面里有按它们做依赖的 effect（换项目 / 换智能体时清选中态），
// 每次渲染给个新的箭头函数，那条 effect 就每次渲染都跑。发起页没有别的会话可去，都是空操作。
const NO_REFRESH = async () => 0;
const NO_NAMES = async () => ({}) as Record<string, string>;
const NO_SWITCH = () => {};

type Picks = ReturnType<typeof useTaskStartPicks>;

/**
 * 底行的「项目范围」（v0.10.1 需求4 批次08 起可多选，和看板表单一样）：不限，或者勾几个。
 * 点开是一个带搜索的清单（项目多的机器上 324 个，不搜不好找）；选中的排最前。
 * 样子和常规那一行的项目一致（图标 + 当前值 + 小圆钮）。
 */
function ScopePicker({ value, onChange }: { value: string[]; onChange: (paths: string[]) => void }) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const caption = t("commandCenter.create.scope");
  const anyLabel = t("commandCenter.start.scopeAny");
  const summary = value.length === 0 ? anyLabel : t("commandCenter.start.scopeCount", { count: value.length });
  const names = value
    .map((path) => cc.projects.find((project) => project.path === path))
    .filter((project): project is NonNullable<typeof project> => project !== undefined);
  // 候选先滤掉测试留下的（v0.10.3 需求4，认法在后端、候选上标 test_leftover）：出方案材料与
  // 范围搜索同一套口径；看板表单的胶囊不过滤（场景包按一次性项目名点胶囊建任务，范围是用户划的线）。
  const realProjects = realScopeProjects(cc.projects);
  // 选中的排最前；搜索怎么算对得上、怎么排名次在 filterScopeProjects
  const projects = filterScopeProjects(
    [
      ...realProjects.filter((project) => value.includes(project.path)),
      ...realProjects.filter((project) => !value.includes(project.path)),
    ],
    query,
  );
  const toggle = (path: string) => {
    onChange(value.includes(path) ? value.filter((item) => item !== path) : [...value, path]);
  };
  return (
    <ComposerFooterItem
      item="scope"
      mono={false}
      icon={<FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--icon-folder)]" />}
      label={t("commandCenter.start.scopeLine", { summary })}
      labelTitle={names.length > 0 ? names.map(scopeDisplayName).join("\n") : t("commandCenter.create.scopeHint")}
      trigger={
        <Popover
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (!next) setQuery("");
          }}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={caption}
              title={caption}
              data-picker="scope"
              data-value={value.join("|")}
              className={COMPOSER_FOOTER_TRIGGER_CLASS}
            >
              <ArrowLeftRight className="h-3.5 w-3.5" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" side="top" className="w-72 p-1.5" data-scope-popover="">
            <div className="relative mb-1">
              <Search className="absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("commandCenter.start.scopeSearch")}
                aria-label={t("commandCenter.start.scopeSearch")}
                data-scope-search=""
                className="h-(--row-h) w-full rounded-md border border-l3 bg-transparent pl-7 pr-2 text-xs text-foreground outline-none placeholder:text-muted-foreground focus:border-ring"
              />
            </div>
            <div role="listbox" aria-label={caption} aria-multiselectable="true" className="max-h-64 overflow-y-auto">
              <button
                type="button"
                role="option"
                aria-selected={value.length === 0}
                data-option=""
                title={t("commandCenter.create.scopeHint")}
                onClick={() => {
                  onChange([]);
                  setOpen(false);
                }}
                className={`flex min-h-(--row-h) w-full items-center gap-2 rounded-md px-2.5 text-left text-xs transition-fast hover:bg-hover ${
                  value.length === 0 ? "font-medium text-foreground" : "text-muted-foreground"
                }`}
              >
                <span className="flex h-3 w-3 shrink-0 items-center justify-center">
                  {value.length === 0 ? <Check className="h-3 w-3" /> : <span className="h-1.5 w-1.5 rounded-full bg-transparent" />}
                </span>
                <span className="min-w-0 flex-1 truncate">{anyLabel}</span>
              </button>
              {projects.map((project) => {
                const on = value.includes(project.path);
                return (
                  <button
                    key={project.path}
                    type="button"
                    role="option"
                    aria-selected={on}
                    aria-pressed={on}
                    data-option={project.path}
                    title={project.path}
                    onClick={() => toggle(project.path)}
                    className={`flex min-h-(--row-h) w-full items-center gap-2 rounded-md px-2.5 text-left text-xs transition-fast hover:bg-hover ${
                      on ? "font-medium text-foreground" : "text-muted-foreground"
                    }`}
                  >
                    <span className="flex h-3 w-3 shrink-0 items-center justify-center">
                      {on ? <Check className="h-3 w-3" /> : <span className="h-1.5 w-1.5 rounded-full bg-transparent" />}
                    </span>
                <span className="min-w-0 flex-1 truncate">{scopeDisplayName(project)}</span>
              </button>
            );
          })}
              {projects.length === 0 && (
                <div className="px-2.5 py-2 text-2xs text-muted-foreground">{t("commandCenter.start.scopeNoMatch")}</div>
              )}
            </div>
          </PopoverContent>
        </Popover>
      }
    />
  );
}

/** 「执行设置」弹层里的一节：小标题 + 内容。 */
function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-xs font-medium text-foreground">{title}</p>
      {children}
    </div>
  );
}

/**
 * 「执行设置」胶囊（审批方式右边，v0.10.1 需求4 批次08）：执行者方式、执行者、「方案出来后直接开始执行」都收在这里。
 * 按钮恒显示「执行设置」，不带任何后缀或记号（v0.10.2 需求2 第 1 件，用户 2026-12-16 晚定：「执行设置不要有其他字，
 * 恒显示执行设置」；需求1 第 3 条的例外——勾上带记号、关掉不带——跟着一起消失）。想看选了什么，点开弹层。
 * 长相和左边那枚审批方式胶囊是同一组类名；里面的控件沿用看板的新建任务表单。
 */
export function ExecutionSettingsChip({ picks }: { picks: Picks }) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const agentLabelOf = useAgentLabel();
  const [open, setOpen] = useState(false);
  const perStep = picks.executorMode === "per_step";
  const label = t("commandCenter.start.executionSettings");
  const agentName = (id: string) => agentLabelOf(id) ?? t("commandCenter.unknown.agent");
  const agentOptionLabel = (agent: CommandCenterAgent) =>
    isUsableAgent(agent)
      ? agentName(agent.id)
      : t(UNUSABLE_OPTION_KEY[agent.unusable_reason ?? "not_installed"], { name: agentName(agent.id) });
  const agentOptions: PickerOption[] = cc.agents.map((agent) => ({
    value: agent.id,
    label: agentOptionLabel(agent),
    disabled: !isUsableAgent(agent),
    title: agentOptionLabel(agent),
    icon: <AgentLogo agentId={agent.id} size={16} />,
  }));
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title={`${label}\n${t("commandCenter.start.executionSettingsHint")}`}
          aria-label={label}
          data-execution-settings-chip=""
          data-executor-mode={picks.executorMode}
          data-auto-run={picks.autoRun ? "true" : "false"}
          className={cn(
            "flex items-center gap-1.5 rounded-md border border-l3 bg-background/80 px-2 text-xs text-muted-foreground transition-fast hover:bg-hover hover:text-foreground",
            COMPOSER_CHIP_HEIGHT_CLASS,
            COMPOSER_CHIP_ICON_ONLY_CLASS,
          )}
        >
          <Settings2 className="h-3.5 w-3.5 shrink-0 text-[var(--icon-config)]" />
          <span className="max-w-[11rem] truncate @max-[559px]:hidden" data-execution-settings-label="">
            {label}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" className="w-80 p-3" data-execution-settings-popover="">
        <div className="flex flex-col gap-3">
          <Section title={t("commandCenter.stepExecutors.mode")}>
            <ExecutorModeSelector value={picks.executorMode} onChange={picks.setExecutorMode} label={t("commandCenter.stepExecutors.mode")} />
          </Section>
          <RolePicker
            role="executor"
            title={t("commandCenter.create.role.executor")}
            hint={perStep ? t("commandCenter.stepExecutors.executorAsDefaultHint") : t("commandCenter.create.role.executorHint")}
            agentCaption={t("commandCenter.create.picker.agent")}
            modelCaption={t("commandCenter.create.picker.model")}
            modelDefaultText={t("commandCenter.create.modelDefault")}
            loadingText={t("commandCenter.loading")}
            agentId={picks.executorAgentId}
            agentOptions={agentOptions}
            agentsDisabled={false}
            onAgentChange={picks.setExecutorAgentId}
            models={picks.executorModels}
          />
          <div className="flex flex-col gap-1">
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                data-start-auto-run={picks.autoRun ? "true" : "false"}
                checked={picks.autoRun}
                disabled={perStep}
                onChange={(event) => picks.setAutoRun(event.target.checked)}
              />
              {t("commandCenter.create.autoRun")}
            </label>
            {perStep && (
              <p className="text-xs text-muted-foreground" data-start-auto-run-off="">
                {t("commandCenter.stepExecutors.autoRunOffForPerStep")}
              </p>
            )}
            {/* Worktree 模式（v0.10.2 需求16）：每一步在自己的工作树里执行，互不踩脚。 */}
            <label className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                data-start-worktree={picks.worktreeMode ? "true" : "false"}
                checked={picks.worktreeMode}
                onChange={(event) => picks.setWorktreeMode(event.target.checked)}
              />
              {t("commandCenter.create.worktreeMode")}
            </label>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function StartFromConversation() {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const agentsApi = useContext(AgentContext);
  const picks = useTaskStartPicks();
  const {
    ready,
    noUsableAgent,
    dispatcherAgentId,
    setDispatcherAgentId,
    dispatcherModels,
    tier,
    setTier,
    scope,
    setScope,
    input,
    remember,
  } = picks;
  const { reloadCandidates } = cc;

  // 候选项（项目 / 智能体）进来时重读一次（期间可能新加了），和新建任务表单一样。
  useEffect(() => {
    void reloadCandidates();
  }, [reloadCandidates]);

  // 分派者的会话跑在 hub 自己的目录下：常规会话页要有目录才画，任务还没建时问后端要。
  const [workspace, setWorkspace] = useState<LeadWorkspace | null>(null);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    getLeadWorkspace().then(
      (next) => {
        if (!cancelled) setWorkspace(next);
      },
      (e: unknown) => {
        if (!cancelled) setWorkspaceError(userFacingError(e));
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const { startTaskFromConversation } = cc;
  // 正在建：这段时间外面不能发（按一下回车建到一半、再按一下会建出第二个任务——首轮评审 B P1-1）。
  const [starting, setStarting] = useState(false);
  // 发出去的那句话和它属于哪个任务（记在发起记录里，不在这一页的状态里）。按下回车这一页当场换成会话页的
  // 样子（下面 ChatPage 的 `launchPending`）：和普通发送一样，那句话在直播里、输入框在底下——2026-12-14 公司
  // 体验反馈第 6 条，用户：「就应该和普通会话一样，一发送直接就进入第三张图的效果」。任务建出来、详情到了，
  // 这一页才换成任务的会话栏（见 command-center-main），那边接着画同一条直播。建失败时撤掉，那句话回输入框。
  const launching = useLaunching();
  const submit = useCallback(
    async (message: string, details: StartComposerSubmitDetails) => {
      // 候选还没到齐就按了发送（正常走不到：外面已经把发送钮灰着）：报错，不闷着头返回——输入框会把「没报错」
      // 当成发成功了，把那句话清掉。
      if (input === null) throw new Error(t("commandCenter.start.notReady"));
      // 任务目标 = 人打的那一句（附件说明、点名的技能标记不进去）。只点了技能、一个字没写：不成任务——
      // 目标不能是「@[某某技能]」。报错后那句话留在输入框里，人接着写。
      const goal = details.text.trim();
      if (!goal) throw new Error(t("commandCenter.start.needGoal"));
      setStarting(true);
      // 直播编号（输入框发送一开始造好的那个）随发起记录一起记下，并交给后台——主智能体那一轮用它，
      // 前端按普通发送起的那条直播才接得上事件（v0.10.2 需求2 第 3 件）。
      beginLaunch(message.trim() || goal, goal, details.liveId);
      try {
        const task = await startTaskFromConversation({ ...input, goal, acceptance: null }, message, details.liveId);
        // 建成了：这页上选的思考档位已随这次发起交给后端（起会话时取走），这页马上要卸载——
        // 卸载时不再把它当「还没生效的选择」撤掉（见 use-thinking-level 的交接说明）。
        markThinkingLevelHandedToLaunch(input.dispatcherAgentId);
        bindLaunchTask(task.id);
        // 建成功了才记：下次打开表单 / 发起页带出这一组；看板上打到一半的表单草稿也不要了。
        remember();
        clearCreateTaskDraft();
      } catch (err) {
        clearLaunch();
        throw err;
      } finally {
        setStarting(false);
      }
    },
    [input, startTaskFromConversation, remember, t],
  );

  // 钩子都在前面、早退之前（条件渲染里 hook 数量变了 React 会报错）。
  const projectName = t("commandCenter.lead.projectName");
  // 给常规会话页的「项目」引用必须稳定：页面里有按它做依赖的效果（换了就重跑）。
  const project = useMemo<Project | null>(
    () =>
      workspace
        ? {
            name: projectName,
            path: workspace.project_path,
            encoded_name: workspace.project_encoded,
            session_count: 0,
            last_active: null,
            has_claude_md: false,
            agent_ids: [],
            initialized: true,
          }
        : null,
    [projectName, workspace],
  );
  // 这页只认能用于任务的智能体（没装的、只支持命令行的不列——和新建任务表单一样）；选的那个就是会话页的「当前智能体」。
  const usableIds = useMemo(() => new Set(cc.agents.filter(isUsableAgent).map((agent) => agent.id)), [cc.agents]);
  const scoped = useMemo<ContextType<typeof AgentContext>>(() => {
    const agents = (agentsApi?.agents ?? []).filter((candidate) => usableIds.has(candidate.id));
    const agent = agents.find((candidate) => candidate.id === dispatcherAgentId) ?? null;
    return {
      ...agentsApi,
      agents,
      chatAgentId: dispatcherAgentId,
      chatAgent: agent,
      chatCapabilities: agent ? new CapabilitySet(agent.capabilities) : null,
      setChatAgent: setDispatcherAgentId,
    };
  }, [agentsApi, usableIds, dispatcherAgentId, setDispatcherAgentId]);

  const notice = noUsableAgent ? (
    <InlineNotice tone="info">{t("commandCenter.start.noAgent")}</InlineNotice>
  ) : undefined;

  if (workspace === null) {
    // 目录还没读到（或者读不到）：不挂会话页——会话页要有当前项目才画。
    // 读到之前画占位、说一声在读（D10 乙）：真机上这一段量到过零点几秒到十几秒，空着像点了没反应。
    const loading = workspaceError === null;
    return (
      <div
        className="flex flex-1 flex-col items-center justify-center gap-3 p-6"
        data-command-center-start=""
        data-start-loading={loading ? "true" : undefined}
        aria-busy={loading ? true : undefined}
      >
        {workspaceError !== null && <InlineNotice tone="error">{workspaceError}</InlineNotice>}
        {loading && (
          <>
            {/* 轮廓照读到之后那一屏：上面一行标题，下面一块输入框 */}
            <div aria-hidden="true" className="flex w-full max-w-3xl flex-col items-center gap-4">
              <Skeleton className="h-6 w-48" />
              <Skeleton className="h-28 w-full rounded-xl" />
            </div>
            {/* output 自带「状态」的读屏角色：读到目录之前读屏软件也听得到这一句 */}
            <output className="text-2xs text-muted-foreground">{t("commandCenter.loading")}</output>
          </>
        )}
      </div>
    );
  }
  // workspace 读到了，project 一定有值（上面那一份只在 workspace 是 null 的时候才是 null）：这一句只是把类型收窄
  if (!project) return null;

  // 标题栏的任务名：任务已经建出来了用任务自己的（清单里按号找）；还没建出来按后端起名的同一条规则先算一个。
  const pendingTitle = launching
    ? launching.taskId !== null
      ? (cc.tasks.find((task) => task.id === launching.taskId)?.title ?? launchTitleOf(launching.goal))
      : launchTitleOf(launching.goal)
    : "";

  const startAdapter: StartComposerAdapter = {
    heading: t("commandCenter.start.title"),
    placeholder: t("commandCenter.start.placeholder"),
    submit,
    // 候选到齐了、上一句不在建、也没有一句正发出去等会话：能发（发起中那一段再按回车会建出第二个任务）。
    ready: ready && !starting && launching === null,
    notice,
    footer: (
      <ComposerContextFooter>
        <ScopePicker value={scope} onChange={setScope} />
        {/* 这一行不换行：分派者的名字太长时在这里省略 */}
        <div className="min-w-0 max-w-[55%]">
          <AgentSwitcher value={dispatcherAgentId} onChange={setDispatcherAgentId} dropUp>
            {scoped.chatAgent && <span className="truncate">{scoped.chatAgent.display_name}</span>}
          </AgentSwitcher>
        </div>
      </ComposerContextFooter>
    ),
    chip: {
      label: t(TIER_LABEL_KEY[tier]),
      title: t("commandCenter.create.tier"),
      value: tier,
      options: TIER_ORDER.map((value) => ({
        value,
        label: t(TIER_LABEL_KEY[value]),
        description: t(TIER_DESC_KEY[value]),
      })),
      onChange: (value) => setTier(value as Tier),
      icon: <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[var(--icon-config)]" />,
    },
    // 审批方式右边那枚「执行设置」
    afterChip: <ExecutionSettingsChip picks={picks} />,
    model: {
      options: dispatcherModels.options,
      value: dispatcherModels.value,
      select: dispatcherModels.setValue,
      emptyText: t("commandCenter.create.modelDefault"),
    },
  };

  return (
    <LeadActionStreamShield>
      <AgentContext.Provider value={scoped}>
        <div className="min-h-0 flex-1" data-command-center-start="">
          <ChatPage
            currentProject={project}
            hideSidebar
            navigateToSession={null}
            onRefresh={NO_REFRESH}
            sessionNames={null}
            refetchNames={NO_NAMES}
            onSwitchProject={NO_SWITCH}
            startAdapter={startAdapter}
            // 按下发送就换成会话页的样子：标题栏先写任务名（任务还没建出来时按后端起名的同一条规则先算一个），
            // 那句话在直播里（页面自己的直播渲染画，不另画一份）、输入框在底下（会话建出来之前发不了）。
            launchPending={launching ? { title: pendingTitle } : undefined}
          />
        </div>
      </AgentContext.Provider>
    </LeadActionStreamShield>
  );
}
