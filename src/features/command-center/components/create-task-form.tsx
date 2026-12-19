/**
 * 新建任务表单（v0.10.0 需求2）：指挥台右栏里的页面内表单（不弹窗）。
 *
 * 排法（v0.10.0 用户实测反馈轮，用户：「两侧空白太多，内容都靠下滑」）：两栏——左栏填
 * 要做成什么与验收标准，右栏选项目范围 / 审批方式 / 分派者 / 执行者。按容器宽度
 * 切换，不够宽时退回一栏，顺序与原先相同。
 *
 * - 要做成什么（必填）、验收标准（可不填）、方案出来后直接开始执行（第 1 条；默认勾不勾取插件中心
 *   「任务指挥台」卡的设置，v0.10.0 一页纸批注第 5 条「是否默认直接执行（默认是否勾选）」）；
 * - 项目范围：多选，不选 = 不限（任务不挂在项目下，项目只出现在步骤上）；
 * - 审批方式：三档，默认选哪一档同样取「任务指挥台」卡的设置（agent 补充的配置项）；
 * - 分派者、执行者各一组「智能体 + 模型」（公司实测反馈轮第 3 条，用户：「现在的智能体选择和模型
 *   选择的样式就是一个素的下拉框，需要增加样式，增加区分」）。默认值——分派者、执行者都是：上次选的 →
 *   内置智能体（Jishu Agent）→ 第一个可用的（一页纸批注第 6 条，用户：「都默认为内置的jishu agent
 *   智能体」；「上次选的」是公司实测反馈轮第 3 条用户的原话「下次新建任务默认带出上次选的智能体和模型」）；
 *   模型：上次选的 → 这个智能体此刻的激活模型。
 *   点「开始任务」时两个模型定格记在任务上（第 4 条），之后聊天页换模型不影响这个任务；选择
 *   记在本机，下次打开表单带出来，仍可改。候选与聊天选模型同源（同一命令），**只读不写**；
 *   智能体没有可选模型时用它的默认模型（下发 null）。
 *
 * 草稿（v0.10.0 需求2 装包后第八轮反馈第 4 条）：没选任务时「看板」页签是这张表单、「会话」页签是常规新会话页，
 * 切页签表单会被卸载——填到一半的内容记在模块级的草稿里（`create-task-draft.ts`），切回来还在；建成功（这里或
 * 发起页）、点「取消」才清。草稿只记人动过的：按规则带出来的默认值（分派者 / 执行者 / 模型）不记，下次打开照规则重新带。
 */
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { AgentLogo } from "@/agents/AgentLogo";
import { Button } from "@/components/ui/button";
import { ErrorNotice } from "@/components/ui/error-notice";
import { Label } from "@/components/ui/label";
import { useDismiss } from "@/hooks/use-dismiss";
import { cn } from "@/lib/utils";
import {
  COMMAND_CENTER_PLUGIN_ID,
  commandCenterConfigSchema,
} from "@/features/session-kernel/plugins/builtin/command-center-plugin";
import { usePluginConfig } from "@/features/session-kernel/plugins/config-plane";
import { useAgentLabel } from "../use-agent-label";
import { clearCreateTaskDraft, readCreateTaskDraft, writeCreateTaskDraft } from "../create-task-draft";
import { isUsableAgent, pickDefaultAgent, TIER_ORDER, UNUSABLE_OPTION_KEY } from "../labels";
import { readLastSelection, writeLastSelection } from "../last-selection";
import { useActionState } from "../use-action-state";
import { useAgentModels } from "../use-agent-models";
import { useCommandCenter } from "../use-command-center";
import type { CreateTaskInput, ExecutorMode, Tier } from "../types";
import type { CommandCenterAgent } from "../types";
import { ExecutorModeSelector } from "./executor-mode-selector";
import { InlineNotice } from "./inline-notice";
import type { PickerOption } from "./picker-menu";
import { RolePicker } from "./role-picker";
import { TierSelector } from "./tier-selector";

const TEXTAREA_CLASS =
  "min-h-20 w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 placeholder:text-muted-foreground disabled:pointer-events-none disabled:opacity-50 dark:bg-input/30";

/** 项目范围收着时最多画几个。右栏 22rem 宽、胶囊最宽 9rem：6 个最多占三行（三行 = 96 像素，正是收着时的高度上限）。 */
const SCOPE_COLLAPSED_COUNT = 6;

/** 把「provider/model」拆开；没有斜杠时整段当模型名。 */
export function splitModelValue(value: string): { provider: string | null; model: string | null } {
  if (!value) return { provider: null, model: null };
  const slash = value.indexOf("/");
  if (slash === -1) return { provider: null, model: value };
  return { provider: value.slice(0, slash), model: value.slice(slash + 1) || null };
}

/** 插件中心「任务指挥台」卡里配的默认审批档；不认识的值（旧配置、手改坏了）回落到第一档。 */
export function defaultTierOf(configured: string | undefined): Tier {
  return (TIER_ORDER as readonly string[]).includes(configured ?? "")
    ? (configured as Tier)
    : TIER_ORDER[0];
}

export interface CreateTaskFormProps {
  /** 「取消」：收起表单（建成功不用通知——那以后选中的就是新任务，表单自然收起）。 */
  onCancel: () => void;
}

export function CreateTaskForm({ onCancel }: CreateTaskFormProps) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  // 按 Esc = 点「取消」（v0.10.1 需求1 A2-2：浮层和表单一律 Esc 可关）。这张表单渲染着就是开着的，
  // 所以 open 恒为 true。不要「点外面关」：填了一半的表单，点到外面就没了太伤人。
  // 表单里的下拉（Radix）自己处理 Esc 时会 preventDefault，钩子见状让路——开着下拉按 Esc 只关下拉。
  const rootRef = useRef<HTMLDivElement>(null);
  useDismiss(rootRef, true, onCancel, { outside: false });
  // 下拉里写智能体的名字，不写内部标识（与聊天页智能体切换器同一来源）。
  const agentLabelOf = useAgentLabel();
  const action = useActionState();
  // 新建任务的默认值取插件中心「任务指挥台」卡的设置（v0.10.0 一页纸批注第 5 条）；保存后热生效。
  const { values: commandCenterConfig } = usePluginConfig(COMMAND_CENTER_PLUGIN_ID, commandCenterConfigSchema);

  // 切页签回来时带出切走之前的草稿（第一次打开是 null → 全部从默认值起）。
  const [saved] = useState(() => readCreateTaskDraft());
  const [goal, setGoal] = useState(saved?.goal ?? "");
  const [acceptance, setAcceptance] = useState(saved?.acceptance ?? "");
  const [scope, setScope] = useState<string[]>(saved?.scope ?? []);
  const [scopeExpanded, setScopeExpanded] = useState(saved?.scopeExpanded ?? false);
  // 审批档与「自动执行」：人没动之前跟着设置走（null = 还没动），动过以人为准。
  const [tierPicked, setTier] = useState<Tier | null>(saved?.tier ?? null);
  const tier = tierPicked ?? defaultTierOf(commandCenterConfig.defaultTier as string);
  const [dispatcherAgentId, setDispatcherAgentId] = useState<string | null>(saved?.dispatcherAgentId ?? null);
  const [executorAgentId, setExecutorAgentId] = useState<string | null>(saved?.executorAgentId ?? null);
  // 分派者 / 执行者是不是人亲手选的（草稿里只记人选过的，见下面写草稿的地方）；从草稿带回来的就是。
  const [dispatcherAgentPicked, setDispatcherAgentPicked] = useState(saved?.dispatcherAgentId != null);
  const [executorAgentPicked, setExecutorAgentPicked] = useState(saved?.executorAgentId != null);
  const [autoRunPicked, setAutoRun] = useState<boolean | null>(saved?.autoRun ?? null);
  // Worktree 模式（v0.10.2 需求16）：人没动之前不勾，动过以人为准。
  const [worktreePicked, setWorktreePicked] = useState<boolean | null>(saved?.worktree ?? null);
  const worktreeMode = worktreePicked ?? false;
  // 执行者方式（v0.10.1 需求4）：人没动之前是「统一执行者」（和以前一样），动过以人为准。
  const [executorModePicked, setExecutorMode] = useState<ExecutorMode | null>(saved?.executorMode ?? null);
  const executorMode: ExecutorMode = executorModePicked ?? "unified";
  const perStep = executorMode === "per_step";
  // 分步指定的任务要先为每一步选执行者，「方案出来后直接开始执行」对它不成立（决策清单 D2）：
  // 勾选框禁用、按没勾下发；切回统一执行者时恢复人原来勾的样子。
  const autoRun = !perStep && (autoRunPicked ?? commandCenterConfig.autoRunDefault === true);
  const [submitted, setSubmitted] = useState(false);
  // 上次建任务选的两组（打开表单时读一次；这次运行里建的才算）。
  const [last] = useState(() => readLastSelection());
  const dispatcherModels = useAgentModels(dispatcherAgentId, last?.dispatcher.modelValue ?? "");
  const executorModels = useAgentModels(executorAgentId, last?.executor.modelValue ?? "");
  const { reloadCandidates } = cc;
  // 切页签回来：把切走之前选的模型也带回来（记成「人亲手选过的」；候选到了这个钩子自己核对还在不在）。
  const restoredRef = useRef(false);
  const { setValue: pickDispatcherModel } = dispatcherModels;
  const { setValue: pickExecutorModel } = executorModels;
  useEffect(() => {
    if (restoredRef.current || !saved) return;
    restoredRef.current = true;
    if (saved.dispatcherModelValue) pickDispatcherModel(saved.dispatcherModelValue);
    if (saved.executorModelValue) pickExecutorModel(saved.executorModelValue);
  }, [saved, pickDispatcherModel, pickExecutorModel]);

  // 候选项打开表单时重读一次（期间可能新加了项目 / 智能体）。
  useEffect(() => {
    void reloadCandidates();
  }, [reloadCandidates]);

  // 草稿：每次改动都记下来（切页签表单会卸载，见文件头）。候选还在读的时候模型那两项是空的——
  // 这时留着切走之前记的，不拿空值盖掉。
  const dispatcherModelValue = dispatcherModels.loading ? (saved?.dispatcherModelValue ?? "") : dispatcherModels.value;
  const executorModelValue = executorModels.loading ? (saved?.executorModelValue ?? "") : executorModels.value;
  // 分派者 / 执行者 / 模型只记人亲手选的：按规则带出来的默认值不记——记了的话，下次打开表单一看「已经有选的了」，
  // 就不再跟「上次选的」（只是进过一次看板，表单就被定住了；评审 B P1-2）。
  useEffect(() => {
    writeCreateTaskDraft({
      goal,
      acceptance,
      scope,
      scopeExpanded,
      tier: tierPicked,
      dispatcherAgentId: dispatcherAgentPicked ? dispatcherAgentId : null,
      executorAgentId: executorAgentPicked ? executorAgentId : null,
      autoRun: autoRunPicked,
      worktree: worktreePicked,
      executorMode: executorModePicked,
      dispatcherModelValue: dispatcherModels.chosen === null ? "" : dispatcherModelValue,
      executorModelValue: executorModels.chosen === null ? "" : executorModelValue,
    });
  }, [
    goal,
    acceptance,
    scope,
    scopeExpanded,
    tierPicked,
    dispatcherAgentPicked,
    executorAgentPicked,
    dispatcherAgentId,
    executorAgentId,
    autoRunPicked,
    worktreePicked,
    executorModePicked,
    dispatcherModels.chosen,
    executorModels.chosen,
    dispatcherModelValue,
    executorModelValue,
  ]);

  // 默认值（公司实测反馈轮第 3 条 + 一页纸批注第 6 条）：分派者、执行者都是 上次选的 → 内置智能体 →
  // 第一个可用的。不可用的智能体（只支持命令行方式 / 尚未安装）列在选择器里但禁用，名字后面写明原因（第 2 条）。
  // 规则在 `pickDefaultAgent`（在会话里直接发起任务用的也是它）。
  const { agents } = cc;
  const usableAgents = agents.filter(isUsableAgent);
  useEffect(() => {
    if (usableAgents.length === 0) return;
    setDispatcherAgentId((prev) => pickDefaultAgent(prev, last?.dispatcher.agentId, usableAgents));
    setExecutorAgentId((prev) => pickDefaultAgent(prev, last?.executor.agentId, usableAgents));
  }, [agents, last]);
  const { candidatesReady } = cc;
  const agentName = (id: string) => agentLabelOf(id) ?? t("commandCenter.unknown.agent");
  const agentOptionLabel = (agent: CommandCenterAgent) =>
    isUsableAgent(agent)
      ? agentName(agent.id)
      : t(UNUSABLE_OPTION_KEY[agent.unusable_reason ?? "not_installed"], { name: agentName(agent.id) });
  const agentOptions: PickerOption[] = agents.map((agent) => ({
    value: agent.id,
    label: agentOptionLabel(agent),
    disabled: !isUsableAgent(agent),
    // 悬停提示用显示名——不把智能体的内部代号露给人（收口批评审 P1）
    title: agentOptionLabel(agent),
    // 智能体头像和会话区选智能体用的是同一个件（用户：「选择智能体参考会话区选择智能体，增加智能体图标显示」）。
    icon: <AgentLogo agentId={agent.id} size={16} />,
  }));

  const toggleScope = (path: string) =>
    setScope((prev) => (prev.includes(path) ? prev.filter((item) => item !== path) : [...prev, path]));

  // 项目范围（用户 2026-12-03：「当项目太多的时候把页面撑的太大了，限制窗口高度，多余的项目默认隐藏，可以点击展开按钮展开」）：
  // 超过 SCOPE_COLLAPSED_COUNT 个时收着——只画前几个、限高不出滚动条；点「展开全部」后全部画出、限高可滚。
  // 已选的排最前（各自顺序不变）：收着时也看得到自己选了什么。
  const scopeFoldable = cc.projects.length > SCOPE_COLLAPSED_COUNT;
  const scopeProjects = [
    ...cc.projects.filter((project) => scope.includes(project.path)),
    ...cc.projects.filter((project) => !scope.includes(project.path)),
  ];
  const scopeShown = scopeFoldable && !scopeExpanded ? scopeProjects.slice(0, SCOPE_COLLAPSED_COUNT) : scopeProjects;

  const goalInvalid = goal.trim() === "";
  const noUsableAgents = usableAgents.length === 0;
  const busy = action.pending !== null;
  // 两组模型候选还在读：这时提交，模型两项会按「空」下发（用智能体自己的默认模型），和读完之后显示的不一样。
  const modelsLoading = dispatcherModels.loading || executorModels.loading;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitted(true);
    // 空目标被页面内提示拦住，不发请求。
    if (goalInvalid || noUsableAgents || !dispatcherAgentId || !executorAgentId || modelsLoading) return;
    const dispatcher = splitModelValue(dispatcherModels.value);
    const executor = splitModelValue(executorModels.value);
    const goalValue = goal.trim();
    const acceptanceValue = acceptance.trim();
    const input: CreateTaskInput = {
      goal: goalValue,
      acceptance: acceptanceValue || null,
      projectScope: scope,
      tier,
      dispatcherAgentId,
      dispatcherProvider: dispatcher.provider,
      dispatcherModel: dispatcher.model,
      executorAgentId,
      executorProvider: executor.provider,
      executorModel: executor.model,
      autoRun,
      executorMode,
      worktreeMode,
    };
    // 看板发起在后台和「在会话里发起」走同一条路（v0.10.1「出方案改成一段」，用户 2026-12-11 裁决）：
    // 按界面语言把表单整理成一段话随建任务请求传过去，主智能体在那一轮里把方案交上来。验收标准
    // 空着就明说「不填，由你来定」，不空着照抄。
    const firstMessage =
      acceptanceValue === ""
        ? t("commandCenter.create.firstMessageNoAcceptance", { goal: goalValue })
        : t("commandCenter.create.firstMessage", { goal: goalValue, acceptance: acceptanceValue });
    void action.run("create", async () => {
      await cc.createTask(input, firstMessage);
      // 建成功了才记：下次打开表单带出这一组。这次的草稿不要了。
      writeLastSelection({
        dispatcher: { agentId: dispatcherAgentId, modelValue: dispatcherModels.value },
        executor: { agentId: executorAgentId, modelValue: executorModels.value },
      });
      clearCreateTaskDraft();
    });
  };

  return (
    <div ref={rootRef} className="@container h-full overflow-y-auto px-5 py-4">
      <form onSubmit={handleSubmit} noValidate className="mx-auto flex max-w-[96rem] flex-col gap-4">
        <h2 className="text-base font-semibold text-foreground">{t("commandCenter.create.title")}</h2>
        {action.error !== null && (
          /* v0.10.1 需求1 A3-1：点了「开始任务」但没建成，用「错误三段式」——出了什么事 / 后端说的原因 / 怎么办。
             字段没填那类一句话说完的提示照旧在字段旁边一行红字。原话和给人看的那句不一样时（洗掉了给程序认的
             前缀），原话收在技术信息里。 */
          <ErrorNotice
            what={t("commandCenter.create.failed")}
            why={action.error}
            how={t("commandCenter.create.failedHow")}
            details={action.rawError !== null && action.rawError !== action.error ? action.rawError : null}
          />
        )}

        {/* 两栏：左栏填目标与验收标准、按钮紧跟在下面；右栏选范围 / 审批方式 / 分派者 / 执行者。容器不够宽时一栏：
            左右两栏这层「拆开」（display: contents），各块靠 order 排成原先的先后（按钮最后）。 */}
        <div className="grid grid-cols-1 gap-x-8 gap-y-5 @4xl:grid-cols-[minmax(0,1fr)_22rem]" data-create-layout="create-task">
        <div className="contents @4xl:order-none @4xl:flex @4xl:min-w-0 @4xl:flex-col @4xl:gap-4 @4xl:col-start-1">
        <div className="flex flex-col gap-1.5 order-1 @4xl:order-none">
          <Label htmlFor="command-center-create-goal">{t("commandCenter.create.goal")}</Label>
          <textarea
            id="command-center-create-goal"
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            placeholder={t("commandCenter.create.goalPlaceholder")}
            aria-invalid={submitted && goalInvalid ? "true" : undefined}
            className={cn(TEXTAREA_CLASS, "@4xl:min-h-36")}
          />
          {submitted && goalInvalid && (
            <InlineNotice tone="error" className="px-1.5 py-1">
              {t("commandCenter.create.goalRequired")}
            </InlineNotice>
          )}
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              data-create-auto-run={autoRun ? "true" : "false"}
              checked={autoRun}
              disabled={perStep}
              onChange={(e) => setAutoRun(e.target.checked)}
            />
            {t("commandCenter.create.autoRun")}
          </label>
          {perStep && (
            <p className="text-xs text-muted-foreground" data-create-auto-run-off="">
              {t("commandCenter.stepExecutors.autoRunOffForPerStep")}
            </p>
          )}
          {/* Worktree 模式（v0.10.2 需求16）：每一步在自己的工作树里执行，互不踩脚。 */}
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              data-create-worktree={worktreeMode ? "true" : "false"}
              checked={worktreeMode}
              onChange={(e) => setWorktreePicked(e.target.checked)}
            />
            {t("commandCenter.create.worktreeMode")}
          </label>
        </div>

        <div className="flex flex-col gap-1.5 order-2 @4xl:order-none">
          <Label htmlFor="command-center-create-acceptance">{t("commandCenter.create.acceptance")}</Label>
          <textarea
            id="command-center-create-acceptance"
            value={acceptance}
            onChange={(e) => setAcceptance(e.target.value)}
            placeholder={t("commandCenter.create.acceptancePlaceholder")}
            className={cn(TEXTAREA_CLASS, "@4xl:min-h-28")}
          />
        </div>

        {/* 按钮紧跟目标与验收标准（v0.10.0 用户实测反馈：「开始和取消按钮悬浮在左下角了，离着输入区域太远了」）；窄屏时排到最后。 */}
        <div className="flex items-center gap-2 order-7 @4xl:order-none">
          {/* 候选清单没到、或两组模型候选还在读（那两栏暂时写着「智能体默认模型」）时不让提交：这时还判不了有没有可用的智能体，
              模型两项也是空的——和发起页同一条规矩（候选到齐才能发）。 */}
          <Button type="submit" size="sm" disabled={busy || !candidatesReady || modelsLoading}>
            {busy ? t("commandCenter.create.creating") : t("commandCenter.create.start")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => {
              // 取消 = 这份不要了（切页签离开才留着）。
              clearCreateTaskDraft();
              onCancel();
            }}
          >
            {t("common.cancel")}
          </Button>
        </div>
        </div>

        <div className="contents @4xl:order-none @4xl:flex @4xl:min-w-0 @4xl:flex-col @4xl:gap-4 @4xl:col-start-2 @4xl:row-start-1">
        <fieldset className="flex flex-col gap-1.5 order-3 @4xl:order-none">
          <legend className="mb-1.5 text-sm font-medium text-foreground">{t("commandCenter.create.scope")}</legend>
          <div
            role="group"
            aria-label={t("commandCenter.create.scope")}
            data-create-scope={scopeFoldable ? (scopeExpanded ? "expanded" : "collapsed") : "all"}
            className={cn(
              "flex flex-wrap gap-1.5",
              scopeFoldable && (scopeExpanded ? "max-h-56 overflow-y-auto" : "max-h-24 overflow-hidden"),
            )}
          >
            {scopeShown.map((project) => {
              const on = scope.includes(project.path);
              return (
                <button
                  key={project.path}
                  type="button"
                  aria-pressed={on}
                  title={project.path}
                  onClick={() => toggleScope(project.path)}
                  className={cn(
                    "h-(--control-h-sm) max-w-[9rem] truncate rounded-full border px-3 text-xs transition-fast",
                    on
                      ? "border-l4 bg-active font-medium text-foreground"
                      : "border-l2 text-foreground hover:bg-hover",
                  )}
                >
                  {project.display_name || project.name}
                </button>
              );
            })}
          </div>
          <p className="text-xs text-muted-foreground">
            {/* 候选还在读：写「读取中…」。读到之前项目清单是空的，按「空」画就成了「没有可选的项目」——人一看以为不能选项目。 */}
            {!candidatesReady
              ? t("commandCenter.loading")
              : cc.projects.length === 0
                ? t("commandCenter.create.scopeEmpty")
                : t("commandCenter.create.scopeHint")}
            {scopeFoldable && (
              <button
                type="button"
                data-create-scope-toggle=""
                aria-expanded={scopeExpanded}
                onClick={() => setScopeExpanded((prev) => !prev)}
                className="ml-2 text-primary-ink underline-offset-2 hover:underline"
              >
                {scopeExpanded
                  ? t("commandCenter.create.scopeCollapse")
                  : t("commandCenter.create.scopeExpand", { count: cc.projects.length })}
              </button>
            )}
          </p>
        </fieldset>

        <div className="flex flex-col gap-1.5 order-4 @4xl:order-none">
          <span id="command-center-create-tier-label" className="text-sm font-medium text-foreground">
            {t("commandCenter.create.tier")}
          </span>
          <TierSelector stacked value={tier} onChange={setTier} label={t("commandCenter.create.tier")} />
        </div>

        {/* 分派者、执行者各一张卡（公司实测反馈轮第 3 条）：角色名 + 一句说明 + 「智能体」「模型」两个选择器。
            窄屏一栏时排在审批方式后面（order-5 / order-6），两栏时归回各自位置。
            执行者方式（v0.10.1 需求4）在执行者那张卡的上面：选「分步指定」时，下面选的执行者是每一步的默认值，
            方案出来后逐步切换；「方案出来后直接开始执行」这时勾不了。 */}
        <div className="order-5 @4xl:order-none">
          <RolePicker
            role="dispatcher"
            title={t("commandCenter.create.role.dispatcher")}
            hint={t("commandCenter.create.role.dispatcherHint")}
            agentCaption={t("commandCenter.create.picker.agent")}
            modelCaption={t("commandCenter.create.picker.model")}
            modelDefaultText={t("commandCenter.create.modelDefault")}
            loading={!candidatesReady}
            loadingText={t("commandCenter.loading")}
            agentId={dispatcherAgentId}
            agentOptions={agentOptions}
            agentsDisabled={agents.length === 0}
            onAgentChange={(id) => {
              setDispatcherAgentPicked(true);
              setDispatcherAgentId(id);
            }}
            models={dispatcherModels}
          />
        </div>

        <div className="order-6 flex flex-col gap-4 @4xl:order-none">
          <fieldset className="flex flex-col gap-1.5" data-create-executor-mode-field="">
            <legend className="mb-1.5 text-sm font-medium text-foreground">{t("commandCenter.stepExecutors.mode")}</legend>
            <ExecutorModeSelector
              value={executorMode}
              onChange={setExecutorMode}
              label={t("commandCenter.stepExecutors.mode")}
            />
          </fieldset>
          <RolePicker
            role="executor"
            title={t("commandCenter.create.role.executor")}
            hint={perStep ? t("commandCenter.stepExecutors.executorAsDefaultHint") : t("commandCenter.create.role.executorHint")}
            agentCaption={t("commandCenter.create.picker.agent")}
            modelCaption={t("commandCenter.create.picker.model")}
            modelDefaultText={t("commandCenter.create.modelDefault")}
            loading={!candidatesReady}
            loadingText={t("commandCenter.loading")}
            agentId={executorAgentId}
            agentOptions={agentOptions}
            agentsDisabled={agents.length === 0}
            onAgentChange={(id) => {
              setExecutorAgentPicked(true);
              setExecutorAgentId(id);
            }}
            models={executorModels}
          />
        </div>

        <p className="order-6 @4xl:order-none text-xs text-muted-foreground" data-create-model-hint>
          {t("commandCenter.create.modelFrozenHint")}
        </p>
        {/* 只在目标已填、候选清单也到了之后才判「没有可用的智能体」：空目标提交时只出目标那一个告警（评审 S3）。 */}
        {submitted && !goalInvalid && noUsableAgents && candidatesReady && (
          <div className="order-6 @4xl:order-none">
            <InlineNotice tone="error" className="px-1.5 py-1">
              {t("commandCenter.create.executorRequired")}
            </InlineNotice>
          </div>
        )}
        </div>
        </div>
      </form>
    </div>
  );
}
