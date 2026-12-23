/**
 * 直接调整方案的小表单（v0.10.2 需求15 批次01 第 2、4 条）：追加 / 插入 / 编辑共用一张。
 *
 * 不经过主智能体，点下去就完成（后端在一个事务里校验，出错时把那句给用户看的话写在本表单里）：
 * - 标题（必填）、本步内容（给执行者的话，多行、必填）；
 * - 项目（下拉用现成的项目清单，默认这个任务的主项目）；
 * - 执行者（默认任务的默认执行者；只对分步指定的任务开放——统一执行者的任务各步都用任务那一个）；
 * - 「接在哪一步后面」：默认「接在最后」（依赖当前所有「后面没有别的步骤依赖它」的步骤），可以展开
 *   改成只接在某一步后面（和别的步骤并行）。编辑时只在这一项动过才重写依赖，没动就不改。
 */
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useActionState } from "../use-action-state";
import { useAgentLabel } from "../use-agent-label";
import { useCommandCenter } from "../use-command-center";
import { isPerStep } from "../executor-mode";
import { UNUSABLE_OPTION_KEY } from "../labels";
import type { CommandCenterStep, CommandCenterTask } from "../types";
import { AgentLogo } from "@/agents/AgentLogo";
import { InlineNotice } from "./inline-notice";
import { PickerMenu } from "./picker-menu";
import { StepModelPicker } from "./step-executor";

/** 表单的用法：追加（接在最后或某一步后面）、在某一步后面插入、编辑一步。 */
export type StepEditorMode = "append" | "insert" | "edit";

export interface StepEditorProps {
  mode: StepEditorMode;
  task: CommandCenterTask;
  /** 任务的全部步骤（「接在哪一步后面」的候选、编辑时算它现在的位置）。 */
  steps: readonly CommandCenterStep[];
  /** 编辑的那一步（mode = edit 才给）。 */
  step?: CommandCenterStep;
  /** 插入的落点（mode = insert 才给）：新一步接在它后面。 */
  afterStepId?: string;
  /** 不带执行者 / 模型这两栏（v0.10.2 需求15 批次03 F2：方案卡上「…」的编辑只管标题、内容和项目——
   *  执行者、模型在卡上的两栏里改；交的时候也不发这两栏，不动它们）。 */
  omitExecutor?: boolean;
  onDone: () => void;
}

/** 一步在「接在某一步后面」下拉里的那一项：「步骤 N · 标题」。 */
function stepOptionLabel(t: (key: string, options?: Record<string, string>) => string, step: CommandCenterStep): string {
  return `${t("commandCenter.step.position", { n: String(step.position) })} · ${step.title}`;
}

/** 默认项目：任务限定了范围就用第一个；没限定的任务用最近一步的项目。 */
function defaultProjectPath(task: CommandCenterTask, steps: readonly CommandCenterStep[]): string {
  if (task.project_scope.length > 0) return task.project_scope[0];
  return steps.length > 0 ? steps[steps.length - 1].project_path : "";
}

/** 「接在最后」该依赖哪些步骤：当前所有「后面没有别的步骤依赖它」的步骤（不含自己）。 */
export function tailStepIds(steps: readonly CommandCenterStep[], selfId: string | null): string[] {
  return steps
    .filter((step) => step.id !== selfId && !steps.some((other) => other.id !== selfId && other.depends_on.includes(step.id)))
    .map((step) => step.id);
}

export function StepEditor({ mode, task, steps, step, afterStepId, omitExecutor = false, onDone }: StepEditorProps) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const action = useActionState();
  const agentLabelOf = useAgentLabel();
  const editing = mode === "edit" && step !== undefined ? step : null;
  // 「接在哪一步后面」：编辑时先照它现在的依赖画（只依赖一步 = 接在那一步后面，其余按「接在最后」）；
  // 这一项动过才重写依赖（没动就不改——「接在最后」是按当下的步骤算出来的，不点就不碰它）。
  const initialAfter = editing
    ? editing.depends_on.length === 1
      ? (editing.depends_on[0] ?? "")
      : ""
    : (afterStepId ?? "");
  const [title, setTitle] = useState(editing?.title ?? "");
  const [instruction, setInstruction] = useState(editing?.instruction ?? "");
  const [project, setProject] = useState(editing?.project_path ?? defaultProjectPath(task, steps));
  // 执行者：空串 = 任务的默认执行者（下拉里的「默认（X）」那一项）。模型（v0.10.2 需求15 第 8 条）：
  // 空串 = 跟任务（服务商/模型名）；只在执行者是内置智能体时可选。
  const [executorId, setExecutorId] = useState(editing?.agent_id?.trim() ?? "");
  const [modelValue, setModelValue] = useState(editing?.provider && editing?.model ? `${editing.provider}/${editing.model}` : "");
  // 会话一栏（v0.10.3 需求10）：空串 = 新会话；步骤 id = 沿用那一步。编辑时动过才重写（没动不改）。
  const [sessionFrom, setSessionFrom] = useState(editing?.session_from ?? "");
  const [sessionTouched, setSessionTouched] = useState(false);
  const [placementAfter, setPlacementAfter] = useState(initialAfter);
  const [placementTouched, setPlacementTouched] = useState(false);
  const perStep = isPerStep(task);
  const busy = action.pending !== null;
  // 候选步骤：接在哪一步后面，不能接在它自己后面。
  const placementSteps = useMemo(
    () => steps.filter((item) => item.id !== editing?.id).sort((a, b) => a.position - b.position),
    [steps, editing?.id],
  );
  // 会话候选：带会话号的步骤（编辑时不含它自己），按序号排。
  const sessionCandidates = useMemo(
    () => steps.filter((item) => item.session_id !== null && item.id !== editing?.id).sort((a, b) => a.position - b.position),
    [steps, editing?.id],
  );
  const sessionOptions = useMemo(
    () => [
      { value: "", label: t("commandCenter.stepAdjust.sessionNew"), title: t("commandCenter.stepAdjust.sessionNew") },
      ...sessionCandidates.map((item) => ({
        value: item.id,
        label: t("commandCenter.stepAdjust.sessionInherit", { n: item.position, title: item.title }),
        title: t("commandCenter.stepAdjust.sessionInherit", { n: item.position, title: item.title }),
      })),
    ],
    [sessionCandidates, t],
  );
  const changeSession = (value: string) => {
    setSessionFrom(value);
    setSessionTouched(true);
  };

  const projectOptions = useMemo(
    () =>
      cc.projects.map((item) => ({
        value: item.path,
        label: item.display_name || item.name,
        title: item.path,
      })),
    [cc.projects],
  );
  const defaultExecutorName = task.executor_agent_id
    ? (agentLabelOf(task.executor_agent_id) ?? t("commandCenter.unknown.agent"))
    : t("commandCenter.detail.executorUnspecified");
  const executorOptions = useMemo(
    () => [
      { value: "", label: t("commandCenter.stepExecutors.default", { name: defaultExecutorName }), title: defaultExecutorName },
      ...cc.agents.map((agent) => {
        const label = agent.usable !== false
          ? (agentLabelOf(agent.id) ?? t("commandCenter.unknown.agent"))
          : t(UNUSABLE_OPTION_KEY[agent.unusable_reason ?? "not_installed"], {
              name: agentLabelOf(agent.id) ?? t("commandCenter.unknown.agent"),
            });
        return { value: agent.id, label, disabled: agent.usable === false, title: label, icon: <AgentLogo agentId={agent.id} size={16} /> };
      }),
    ],
    [cc.agents, defaultExecutorName, agentLabelOf, t],
  );

  const changePlacement = (value: string) => {
    setPlacementAfter(value);
    setPlacementTouched(true);
  };

  const submit = () => {
    const trimmedTitle = title.trim();
    const trimmedInstruction = instruction.trim();
    void action.run("step-adjust", async () => {
      if (!trimmedTitle) throw new Error(t("commandCenter.stepAdjust.titleRequired"));
      if (!trimmedInstruction) throw new Error(t("commandCenter.stepAdjust.instructionRequired"));
      // 模型这一栏：空串 = 跟任务。
      const split = modelValue.split("/");
      const chosenModel =
        modelValue === "" ? { provider: null, model: null } : { provider: split[0] ?? null, model: split.slice(1).join("/") || null };
      const content = {
        title: trimmedTitle,
        instruction: trimmedInstruction,
        project,
        // 执行者与模型只对分步指定的任务开放；统一执行者的任务照任务规则，不发这两栏。
        // 方案卡上开的那份（omitExecutor）也不发：执行者、模型在卡上的两栏里改，编辑不动它们。
        ...(perStep && !omitExecutor ? { agentId: executorId || null, ...chosenModel } : {}),
        // 会话一栏：选了来源才带（追加 / 插入）；编辑动过才发（null = 改回新会话）。
        ...(mode === "edit" ? {} : sessionFrom !== "" ? { sessionFrom } : {}),
      };
      if (mode === "edit" && editing !== null) {
        // 依赖动过才重写：没动就不改（「接在最后」是按当下算出来的，人没选就不碰）。
        const dependsOn = placementTouched
          ? placementAfter
            ? [placementAfter]
            : tailStepIds(steps, editing.id)
          : undefined;
        await cc.updateStep(editing.id, {
          ...content,
          ...(dependsOn !== undefined ? { dependsOn } : {}),
          ...(sessionTouched ? { session: sessionFrom === "" ? null : sessionFrom } : {}),
        });
      } else if (mode === "insert" && placementAfter) {
        await cc.insertStep(task.id, placementAfter, content);
      } else if (mode === "append") {
        await cc.appendStep(task.id, content, placementAfter ? [placementAfter] : undefined);
      } else {
        // 插入的落点被改成了「接在最后」：那就是追加。
        await cc.appendStep(task.id, content);
      }
      onDone();
    });
  };

  return (
    <div
      className="flex flex-col gap-2 rounded-lg border border-primary/40 bg-card p-3 text-left"
      data-step-editor={mode}
      data-step-editor-step={editing?.id ?? undefined}
    >
      <div className="grid grid-cols-1 gap-2 @3xl:grid-cols-2">
        <label className="flex min-w-0 flex-col gap-1">
          <span className="text-xs font-medium text-foreground">{t("commandCenter.stepAdjust.titleLabel")}</span>
          <Input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("commandCenter.stepAdjust.titlePlaceholder")}
            className="h-(--control-h-md) text-sm"
            disabled={busy}
            data-step-editor-title=""
          />
        </label>
        <label className="flex min-w-0 flex-col gap-1">
          <span className="text-xs font-medium text-foreground">{t("commandCenter.step.project")}</span>
          <PickerMenu
            caption={t("commandCenter.step.project")}
            picker="step-project"
            value={project}
            options={projectOptions}
            onChange={setProject}
            disabled={busy}
            emptyText={t("commandCenter.step.noProject")}
            className="h-(--control-h-md)"
          />
        </label>
      </div>
      <label className="flex min-w-0 flex-col gap-1">
        <span className="text-xs font-medium text-foreground">{t("commandCenter.stepAdjust.instructionLabel")}</span>
        <textarea
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
          placeholder={t("commandCenter.stepAdjust.instructionPlaceholder")}
          aria-label={t("commandCenter.stepAdjust.instructionLabel")}
          rows={3}
          disabled={busy}
          data-step-editor-instruction=""
          className="min-h-20 w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs outline-none transition-[color,box-shadow] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50"
        />
      </label>
      {perStep && !omitExecutor && (
        <div className="flex max-w-full flex-wrap items-start gap-2">
          <div className="min-w-44 flex-1">
            <PickerMenu
              caption={t("commandCenter.detail.executor")}
              picker="step-editor-agent"
              value={executorId}
              options={executorOptions}
              onChange={(value) => {
                setExecutorId(value);
                // 换到别家执行者：它没有模型这一说，选过的清掉（回到「跟任务」）。
                const next = cc.agents.find((agent) => agent.id === value);
                if (next && next.builtin !== true) setModelValue("");
              }}
              disabled={busy}
              emptyText={t("commandCenter.detail.executor")}
              className="h-(--control-h-md)"
            />
          </div>
          {/* 执行者是内置智能体时可以再选模型（v0.10.2 需求15 第 8 条）：和确认面板、方案卡同一份。 */}
          <div className="min-w-44 flex-1">
            <StepModelPicker
              executorId={executorId || task.executor_agent_id}
              task={task}
              value={modelValue}
              picker="step-editor-model"
              onPick={(model) => setModelValue(model.provider && model.model ? `${model.provider}/${model.model}` : "")}
              disabled={busy}
              className="h-(--control-h-md)"
            />
          </div>
        </div>
      )}
      {/* 会话一栏（v0.10.3 需求10）：新会话，或沿用某一步的会话（接着那一步做）。 */}
      <div className="flex flex-col gap-1">
        <span className="text-xs font-medium text-foreground">{t("commandCenter.stepAdjust.session")}</span>
        <div className="min-w-48 flex-1">
          <PickerMenu
            caption={t("commandCenter.stepAdjust.session")}
            picker="step-editor-session"
            value={sessionFrom}
            options={sessionOptions}
            onChange={changeSession}
            disabled={busy}
            emptyText={t("commandCenter.stepAdjust.sessionNew")}
            className="h-(--control-h-md)"
            data-step-editor-session=""
          />
        </div>
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-xs font-medium text-foreground">{t("commandCenter.stepAdjust.placement")}</span>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <input
              type="radio"
              name={`step-placement-${editing?.id ?? mode}`}
              checked={placementAfter === ""}
              onChange={() => changePlacement("")}
              disabled={busy}
              data-step-editor-placement="tail"
            />
            {t("commandCenter.stepAdjust.placementTail")}
          </label>
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <input
              type="radio"
              name={`step-placement-${editing?.id ?? mode}`}
              checked={placementAfter !== ""}
              onChange={() => changePlacement(placementSteps[0]?.id ?? "")}
              disabled={busy || placementSteps.length === 0}
              data-step-editor-placement="after"
            />
            {t("commandCenter.stepAdjust.placementAfter")}
          </label>
          {placementAfter !== "" && (
            <div className="min-w-48 flex-1">
              <PickerMenu
                caption={t("commandCenter.stepAdjust.placement")}
                picker="step-placement"
                value={placementAfter}
                options={placementSteps.map((item) => ({
                  value: item.id,
                  label: stepOptionLabel(t, item),
                  title: stepOptionLabel(t, item),
                }))}
                onChange={changePlacement}
                disabled={busy}
                emptyText={t("commandCenter.detail.noSteps")}
                className="h-(--control-h-md)"
              />
            </div>
          )}
        </div>
      </div>
      {action.error !== null && <InlineNotice tone="error">{action.error}</InlineNotice>}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={busy} onClick={submit} data-step-editor-submit="">
          {t(mode === "edit" ? "commandCenter.stepAdjust.save" : mode === "insert" ? "commandCenter.stepAdjust.insert" : "commandCenter.stepAdjust.submitAppend")}
        </Button>
        <Button variant="outline" size="sm" disabled={busy} onClick={onDone}>
          {t("common.cancel")}
        </Button>
      </div>
    </div>
  );
}
