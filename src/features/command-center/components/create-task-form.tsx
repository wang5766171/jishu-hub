/**
 * 新建任务表单（v0.10.0 需求2）：指挥台右栏里的页面内表单（不弹窗）。
 *
 * 排法（v0.10.0 用户实测反馈轮，用户：「两侧空白太多，内容都靠下滑」）：两栏——左栏填
 * 要做成什么与验收标准，右栏选项目范围 / 审批方式 / 分派模型 / 执行智能体。按容器宽度
 * 切换，不够宽时退回一栏，顺序与原先相同。
 *
 * - 要做成什么（必填）、验收标准（可不填）；
 * - 项目范围：多选，不选 = 不限（任务不挂在项目下，项目只出现在步骤上）；
 * - 审批方式：三档，默认全托管；
 * - 分派模型：智能体 + 模型。候选与聊天选模型同源（同一命令），**只读不写**——
 *   选的模型随任务下发给分派者，不回写聊天用的默认模型；智能体没有可选模型时
 *   用它的默认模型（下发 null）；
 * - 执行智能体：默认第一个可用的。
 */
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useAgent } from "@/agents";
import { devLog } from "@/lib/dev-log";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import type { ModelPickerOption } from "@/features/chat-core/use-model-picker";
import { fetchActiveModel, fetchModelOptions } from "../api";
import { useAgentLabel } from "../use-agent-label";
import { isUsableAgent, TIER_ORDER, UNUSABLE_REASON_KEY } from "../labels";
import { useActionState } from "../use-action-state";
import { useCommandCenter } from "../use-command-center";
import type { CreateTaskInput, Tier } from "../types";
import { InlineNotice } from "./inline-notice";
import { TierSelector } from "./tier-selector";

const TEXTAREA_CLASS =
  "min-h-20 w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 placeholder:text-muted-foreground disabled:pointer-events-none disabled:opacity-50 dark:bg-input/30";

const SELECT_CLASS =
  "h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 dark:bg-input/30";

/** 把「provider/model」拆开；没有斜杠时整段当模型名。 */
export function splitModelValue(value: string): { provider: string | null; model: string | null } {
  if (!value) return { provider: null, model: null };
  const slash = value.indexOf("/");
  if (slash === -1) return { provider: null, model: value };
  return { provider: value.slice(0, slash), model: value.slice(slash + 1) || null };
}

/** 某个智能体的模型候选 + 默认值（只读）。失败时按「没有可选模型」处理。 */
function useDispatcherModels(agentId: string | null): {
  options: ModelPickerOption[];
  loading: boolean;
  value: string;
  setValue: (value: string) => void;
} {
  const [options, setOptions] = useState<ModelPickerOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [value, setValue] = useState("");
  const runRef = useRef(0);

  useEffect(() => {
    const run = ++runRef.current;
    if (!agentId) {
      setOptions([]);
      setValue("");
      setLoading(false);
      return;
    }
    setLoading(true);
    void Promise.all([
      fetchModelOptions(agentId),
      // 读不到当前激活模型不影响选：回落到候选的第一项。
      fetchActiveModel(agentId).catch(() => null),
    ])
      .then(([list, active]) => {
        if (run !== runRef.current) return;
        setOptions(list);
        const activeValue = active ? `${active.provider}/${active.model}` : null;
        setValue((prev) => {
          if (list.length === 0) return "";
          // 上一个智能体选的模型在这边也有：保留用户的选择。
          if (prev && list.some((option) => option.value === prev)) return prev;
          return activeValue && list.some((option) => option.value === activeValue)
            ? activeValue
            : list[0].value;
        });
      })
      .catch((e: unknown) => {
        if (run !== runRef.current) return;
        devLog("ipc", "[command-center] model options failed", { error: String(e) });
        setOptions([]);
        setValue("");
      })
      .finally(() => {
        if (run === runRef.current) setLoading(false);
      });
  }, [agentId]);

  return { options, loading, value, setValue };
}

export interface CreateTaskFormProps {
  /** 创建成功后由页面收起表单。 */
  onCreated: () => void;
  onCancel: () => void;
}

export function CreateTaskForm({ onCreated, onCancel }: CreateTaskFormProps) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const { chatAgentId } = useAgent();
  // 下拉里写智能体的名字，不写内部标识（与聊天页智能体切换器同一来源）。
  const agentLabelOf = useAgentLabel();
  const action = useActionState();

  const [goal, setGoal] = useState("");
  const [acceptance, setAcceptance] = useState("");
  const [scope, setScope] = useState<string[]>([]);
  const [tier, setTier] = useState<Tier>(TIER_ORDER[0]);
  const [dispatcherAgentId, setDispatcherAgentId] = useState<string | null>(null);
  const [executorAgentId, setExecutorAgentId] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const models = useDispatcherModels(dispatcherAgentId);
  const { reloadCandidates } = cc;

  // 候选项打开表单时重读一次（期间可能新加了项目 / 智能体）。
  useEffect(() => {
    void reloadCandidates();
  }, [reloadCandidates]);

  // 默认值：分派智能体 = 当前聊天智能体（不可用或不在清单里则取第一个可用的）；执行智能体 = 第一个可用的。
  // 不可用的智能体（只支持命令行方式 / 尚未安装）列在下拉里但禁用，下面写明原因（评审 S6）。
  const { agents } = cc;
  const usableAgents = agents.filter(isUsableAgent);
  useEffect(() => {
    if (usableAgents.length === 0) return;
    const usable = (id: string | null): id is string =>
      id !== null && usableAgents.some((agent) => agent.id === id);
    setDispatcherAgentId((prev) =>
      usable(prev) ? prev : usable(chatAgentId) ? chatAgentId : (usableAgents[0]?.id ?? null),
    );
    setExecutorAgentId((prev) => (usable(prev) ? prev : (usableAgents[0]?.id ?? null)));
  }, [agents, chatAgentId]);
  const unusableAgents = agents.filter((agent) => !isUsableAgent(agent));
  const { candidatesReady } = cc;
  const agentName = (id: string) => agentLabelOf(id) ?? t("commandCenter.unknown.agent");

  const toggleScope = (path: string) =>
    setScope((prev) => (prev.includes(path) ? prev.filter((item) => item !== path) : [...prev, path]));

  const goalInvalid = goal.trim() === "";
  const noUsableAgents = usableAgents.length === 0;
  const busy = action.pending !== null;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitted(true);
    // 空目标被页面内提示拦住，不发请求。
    if (goalInvalid || noUsableAgents || !dispatcherAgentId || !executorAgentId) return;
    const { provider, model } = splitModelValue(models.value);
    const input: CreateTaskInput = {
      goal: goal.trim(),
      acceptance: acceptance.trim() || null,
      projectScope: scope,
      tier,
      dispatcherAgentId,
      dispatcherProvider: provider,
      dispatcherModel: model,
      executorAgentId,
    };
    void action.run("create", async () => {
      await cc.createTask(input);
      onCreated();
    });
  };

  return (
    <div className="@container h-full overflow-y-auto px-5 py-4">
      <form onSubmit={handleSubmit} noValidate className="mx-auto flex max-w-[96rem] flex-col gap-5">
        <h2 className="text-base font-semibold text-foreground">{t("commandCenter.create.title")}</h2>
        {action.error !== null && <InlineNotice tone="error">{action.error}</InlineNotice>}

        {/* 两栏：左栏填目标与验收标准、按钮紧跟在下面；右栏选范围 / 审批方式 / 模型 / 执行者。容器不够宽时一栏：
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
          <div role="group" aria-label={t("commandCenter.create.scope")} className="flex flex-wrap gap-1.5">
            {cc.projects.map((project) => {
              const on = scope.includes(project.path);
              return (
                <button
                  key={project.path}
                  type="button"
                  aria-pressed={on}
                  title={project.path}
                  onClick={() => toggleScope(project.path)}
                  className={cn(
                    "rounded-full border px-3 py-1 text-xs transition-fast",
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
          </p>
        </fieldset>

        <div className="flex flex-col gap-1.5 order-4 @4xl:order-none">
          <span id="command-center-create-tier-label" className="text-sm font-medium text-foreground">
            {t("commandCenter.create.tier")}
          </span>
          <TierSelector stacked value={tier} onChange={setTier} label={t("commandCenter.create.tier")} />
        </div>

        <div className="flex flex-col gap-1.5 order-5 @4xl:order-none">
          <span id="command-center-create-dispatcher-label" className="text-sm font-medium text-foreground">
            {t("commandCenter.create.dispatcherModel")}
          </span>
          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] gap-2 @4xl:grid-cols-1">
            <select
              aria-label={t("commandCenter.create.dispatcherAgent")}
              aria-describedby="command-center-create-dispatcher-label"
              value={dispatcherAgentId ?? ""}
              onChange={(e) => setDispatcherAgentId(e.target.value || null)}
              disabled={agents.length === 0}
              className={SELECT_CLASS}
            >
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id} disabled={!isUsableAgent(agent)}>
                  {isUsableAgent(agent)
                    ? agentName(agent.id)
                    : t("commandCenter.create.agentUnavailable", { name: agentName(agent.id) })}
                </option>
              ))}
            </select>
            <select
              aria-label={t("commandCenter.create.dispatcherModel")}
              value={models.value}
              onChange={(e) => models.setValue(e.target.value)}
              disabled={models.options.length === 0 || models.loading}
              className={SELECT_CLASS}
            >
              {models.options.length === 0 ? (
                <option value="">{t("commandCenter.create.modelDefault")}</option>
              ) : (
                models.options.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))
              )}
            </select>
          </div>
          {unusableAgents.map((agent) => (
            <InlineNotice key={`dispatcher-${agent.id}`} tone="info" className="px-1.5">
              {t(UNUSABLE_REASON_KEY[agent.unusable_reason ?? "not_installed"], { name: agentName(agent.id) })}
            </InlineNotice>
          ))}
        </div>

        <div className="flex flex-col gap-1.5 order-6 @4xl:order-none">
          <Label htmlFor="command-center-create-executor">{t("commandCenter.create.executor")}</Label>
          <select
            id="command-center-create-executor"
            value={executorAgentId ?? ""}
            onChange={(e) => setExecutorAgentId(e.target.value || null)}
            disabled={agents.length === 0}
            className={SELECT_CLASS}
          >
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id} disabled={!isUsableAgent(agent)}>
                {isUsableAgent(agent)
                  ? agentName(agent.id)
                  : t("commandCenter.create.agentUnavailable", { name: agentName(agent.id) })}
              </option>
            ))}
          </select>
          {unusableAgents.map((agent) => (
            <InlineNotice key={`executor-${agent.id}`} tone="info" className="px-1.5">
              {t(UNUSABLE_REASON_KEY[agent.unusable_reason ?? "not_installed"], { name: agentName(agent.id) })}
            </InlineNotice>
          ))}
          {/* 只在目标已填、候选清单也到了之后才判「没有可用的智能体」：空目标提交时只出目标那一个告警（评审 S3）。 */}
          {submitted && !goalInvalid && noUsableAgents && candidatesReady && (
            <InlineNotice tone="error" className="px-1.5 py-1">
              {t("commandCenter.create.executorRequired")}
            </InlineNotice>
          )}
        </div>
        </div>
        </div>
      </form>
    </div>
  );
}
