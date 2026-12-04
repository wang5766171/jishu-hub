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
 */
import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { AgentLogo } from "@/agents/AgentLogo";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import {
  COMMAND_CENTER_PLUGIN_ID,
  commandCenterConfigSchema,
} from "@/features/session-kernel/plugins/builtin/command-center-plugin";
import { usePluginConfig } from "@/features/session-kernel/plugins/config-plane";
import { useAgentLabel } from "../use-agent-label";
import { isUsableAgent, TIER_ORDER, UNUSABLE_OPTION_KEY } from "../labels";
import { readLastSelection, writeLastSelection } from "../last-selection";
import { useActionState } from "../use-action-state";
import { useAgentModels } from "../use-agent-models";
import { useCommandCenter } from "../use-command-center";
import type { CreateTaskInput, Tier } from "../types";
import type { CommandCenterAgent } from "../types";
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
  /** 创建成功后由页面收起表单。 */
  onCreated: () => void;
  onCancel: () => void;
}

export function CreateTaskForm({ onCreated, onCancel }: CreateTaskFormProps) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  // 下拉里写智能体的名字，不写内部标识（与聊天页智能体切换器同一来源）。
  const agentLabelOf = useAgentLabel();
  const action = useActionState();
  // 新建任务的默认值取插件中心「任务指挥台」卡的设置（v0.10.0 一页纸批注第 5 条）；保存后热生效。
  const { values: commandCenterConfig } = usePluginConfig(COMMAND_CENTER_PLUGIN_ID, commandCenterConfigSchema);

  const [goal, setGoal] = useState("");
  const [acceptance, setAcceptance] = useState("");
  const [scope, setScope] = useState<string[]>([]);
  const [scopeExpanded, setScopeExpanded] = useState(false);
  // 审批档与「自动执行」：人没动之前跟着设置走（null = 还没动），动过以人为准。
  const [tierPicked, setTier] = useState<Tier | null>(null);
  const tier = tierPicked ?? defaultTierOf(commandCenterConfig.defaultTier as string);
  const [dispatcherAgentId, setDispatcherAgentId] = useState<string | null>(null);
  const [executorAgentId, setExecutorAgentId] = useState<string | null>(null);
  const [autoRunPicked, setAutoRun] = useState<boolean | null>(null);
  const autoRun = autoRunPicked ?? commandCenterConfig.autoRunDefault === true;
  const [submitted, setSubmitted] = useState(false);
  // 上次建任务选的两组（打开表单时读一次；这次运行里建的才算）。
  const [last] = useState(() => readLastSelection());
  const dispatcherModels = useAgentModels(dispatcherAgentId, last?.dispatcher.modelValue ?? "");
  const executorModels = useAgentModels(executorAgentId, last?.executor.modelValue ?? "");
  const { reloadCandidates } = cc;

  // 候选项打开表单时重读一次（期间可能新加了项目 / 智能体）。
  useEffect(() => {
    void reloadCandidates();
  }, [reloadCandidates]);

  // 默认值（公司实测反馈轮第 3 条 + 一页纸批注第 6 条）：分派者、执行者都是 上次选的 → 内置智能体 →
  // 第一个可用的。不可用的智能体（只支持命令行方式 / 尚未安装）列在选择器里但禁用，名字后面写明原因（第 2 条）。
  const { agents } = cc;
  const usableAgents = agents.filter(isUsableAgent);
  useEffect(() => {
    if (usableAgents.length === 0) return;
    const usable = (id: string | null): id is string =>
      id !== null && usableAgents.some((agent) => agent.id === id);
    // 默认值是内置智能体：候选清单带了 builtin 标志，这里只认标志（任务页不写死智能体的 id）。
    const builtinAgentId = usableAgents.find((agent) => agent.builtin)?.id ?? null;
    const pick = (previous: string | null, remembered: string | null | undefined) =>
      usable(previous)
        ? previous
        : usable(remembered ?? null)
          ? (remembered ?? null)
          : (builtinAgentId ?? usableAgents[0]?.id ?? null);
    setDispatcherAgentId((prev) => pick(prev, last?.dispatcher.agentId));
    setExecutorAgentId((prev) => pick(prev, last?.executor.agentId));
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

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitted(true);
    // 空目标被页面内提示拦住，不发请求。
    if (goalInvalid || noUsableAgents || !dispatcherAgentId || !executorAgentId) return;
    const dispatcher = splitModelValue(dispatcherModels.value);
    const executor = splitModelValue(executorModels.value);
    const input: CreateTaskInput = {
      goal: goal.trim(),
      acceptance: acceptance.trim() || null,
      projectScope: scope,
      tier,
      dispatcherAgentId,
      dispatcherProvider: dispatcher.provider,
      dispatcherModel: dispatcher.model,
      executorAgentId,
      executorProvider: executor.provider,
      executorModel: executor.model,
      autoRun,
    };
    void action.run("create", async () => {
      await cc.createTask(input);
      // 建成功了才记：下次打开表单带出这一组。
      writeLastSelection({
        dispatcher: { agentId: dispatcherAgentId, modelValue: dispatcherModels.value },
        executor: { agentId: executorAgentId, modelValue: executorModels.value },
      });
      onCreated();
    });
  };

  return (
    <div className="@container h-full overflow-y-auto px-5 py-4">
      <form onSubmit={handleSubmit} noValidate className="mx-auto flex max-w-[96rem] flex-col gap-5">
        <h2 className="text-base font-semibold text-foreground">{t("commandCenter.create.title")}</h2>
        {action.error !== null && <InlineNotice tone="error">{action.error}</InlineNotice>}

        {/* 两栏：左栏填目标与验收标准、按钮紧跟在下面；右栏选范围 / 审批方式 / 分派者 / 执行者。容器不够宽时一栏：
            左右两栏这层「拆开」（display: contents），各块靠 order 排成原先的先后（按钮最后）。 */}
        <div className="grid grid-cols-1 gap-x-8 gap-y-5 @4xl:grid-cols-[minmax(0,1fr)_22rem]" data-create-layout="create-task">
        <div className="contents @4xl:order-none @4xl:flex @4xl:min-w-0 @4xl:flex-col @4xl:gap-5 @4xl:col-start-1">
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
              onChange={(e) => setAutoRun(e.target.checked)}
            />
            {t("commandCenter.create.autoRun")}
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
          {/* 候选清单没到之前不让提交：那时还判不了有没有可用的智能体。 */}
          <Button type="submit" size="sm" disabled={busy || !candidatesReady}>
            {busy ? t("commandCenter.create.creating") : t("commandCenter.create.start")}
          </Button>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onCancel}>
            {t("common.cancel")}
          </Button>
        </div>
        </div>

        <div className="contents @4xl:order-none @4xl:flex @4xl:min-w-0 @4xl:flex-col @4xl:gap-5 @4xl:col-start-2 @4xl:row-start-1">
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
                    "h-7 max-w-[9rem] truncate rounded-full border px-3 py-1 text-xs transition-fast",
                    on
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border text-foreground hover:bg-accent/50",
                  )}
                >
                  {project.display_name || project.name}
                </button>
              );
            })}
          </div>
          <p className="text-xs text-muted-foreground">
            {cc.projects.length === 0 ? t("commandCenter.create.scopeEmpty") : t("commandCenter.create.scopeHint")}
            {scopeFoldable && (
              <button
                type="button"
                data-create-scope-toggle=""
                aria-expanded={scopeExpanded}
                onClick={() => setScopeExpanded((prev) => !prev)}
                className="ml-2 text-primary underline-offset-2 hover:underline"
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
            窄屏一栏时排在审批方式后面（order-5 / order-6），两栏时归回各自位置。 */}
        <div className="order-5 @4xl:order-none">
          <RolePicker
            role="dispatcher"
            title={t("commandCenter.create.role.dispatcher")}
            hint={t("commandCenter.create.role.dispatcherHint")}
            agentCaption={t("commandCenter.create.picker.agent")}
            modelCaption={t("commandCenter.create.picker.model")}
            modelDefaultText={t("commandCenter.create.modelDefault")}
            agentId={dispatcherAgentId}
            agentOptions={agentOptions}
            agentsDisabled={agents.length === 0}
            onAgentChange={setDispatcherAgentId}
            models={dispatcherModels}
          />
        </div>

        <div className="order-6 @4xl:order-none">
          <RolePicker
            role="executor"
            title={t("commandCenter.create.role.executor")}
            hint={t("commandCenter.create.role.executorHint")}
            agentCaption={t("commandCenter.create.picker.agent")}
            modelCaption={t("commandCenter.create.picker.model")}
            modelDefaultText={t("commandCenter.create.modelDefault")}
            agentId={executorAgentId}
            agentOptions={agentOptions}
            agentsDisabled={agents.length === 0}
            onAgentChange={setExecutorAgentId}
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
