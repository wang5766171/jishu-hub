/**
 * 只读的「执行设置」胶囊（v0.10.2 需求15 批次01 第 9 条）：挂在主会话输入框那一排、「+」胶囊的后面，
 * 任务建好以后一直在（执行中、需要你处理、已完成都在）。点开是只读面板：执行者方式、默认执行者和模型、
 * 自动执行、项目范围、分派者和模型、审批方式——要改审批方式还在看板改；要改没开跑步骤的执行者或模型，
 * 在步骤上改。
 *
 * v0.10.2 需求15 批次02：面板加「开启时 / 现在」两份显示——「开始执行」那一刻的快照（`started`）
 * 和任务行上的现值比一比，哪一项后来改过就两个都写（「开启时 全托管 · 现在 人工审核」），其余只写一份；
 * 还没点过开始执行（快照为 null）只显示现在的那份。快照在面板打开时读一次
 * （`command_center_execution_settings`，见 contract.md 的「补充」）。
 *
 * 按钮上的字恒为「执行设置」，不带任何后缀或记号（发起页同一条规矩，v0.10.2 需求2 第 1 件）。
 * 长相和发起页那一枚是同一组类名（start-from-conversation.tsx 的 ExecutionSettingsChip）。
 */
import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Settings2 } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { COMPOSER_CHIP_HEIGHT_CLASS, COMPOSER_CHIP_ICON_ONLY_CLASS } from "@/components/sessions/composer-chip";
import { cn } from "@/lib/utils";
import { fetchCommandCenterExecutionSettings } from "../api";
import { useAgentLabel } from "../use-agent-label";
import { useModelLabel } from "../use-model-label";
import { useCommandCenter } from "../use-command-center";
import { TIER_LABEL_KEY } from "../labels";
import type { CommandCenterTask, ExecutionSettingsSnapshot } from "../types";

/** 只读面板里的一节：小标题 + 内容。 */
function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <p className="text-xs font-medium text-foreground">{title}</p>
      <div className="text-xs leading-relaxed text-muted-foreground">{children}</div>
    </div>
  );
}

export function TaskSettingsChip({ task }: { task: CommandCenterTask }) {
  const { t } = useTranslation();
  const agentLabelOf = useAgentLabel();
  const cc = useCommandCenter();
  const [open, setOpen] = useState(false);
  // 「开启时」的那一份：undefined = 还没读到（面板刚打开）；null = 没有快照（还没点过开始执行）。
  const [started, setStarted] = useState<ExecutionSettingsSnapshot | null | undefined>(undefined);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    // 读不到时只显示现在的那份，不为此拦住面板。
    fetchCommandCenterExecutionSettings(task.id)
      .then((result) => {
        if (!cancelled) setStarted(result.started);
      })
      .catch(() => {
        if (!cancelled) setStarted(null);
      });
    return () => {
      cancelled = true;
    };
  }, [open, task.id]);
  // 按钮上的字恒为「执行设置」；想看选了什么，点开面板。
  const label = t("commandCenter.start.executionSettings");
  const executorName = task.executor_agent_id
    ? (agentLabelOf(task.executor_agent_id) ?? t("commandCenter.unknown.agent"))
    : t("commandCenter.detail.executorUnspecified");
  // 旧任务没有定格的执行模型：写明跟随聊天页的激活模型。
  const executorModelLabel = useModelLabel(
    task.executor_agent_id,
    task.executor_provider,
    task.executor_model,
  );
  const executorModel = executorModelLabel ?? t("commandCenter.detail.executorModelFollowsGlobal");
  const dispatcherName = task.dispatcher_agent_id
    ? (agentLabelOf(task.dispatcher_agent_id) ?? t("commandCenter.unknown.agent"))
    : t("commandCenter.detail.executorUnspecified");
  const dispatcherModelLabel = useModelLabel(
    task.dispatcher_agent_id,
    task.dispatcher_provider,
    task.dispatcher_model,
  );
  const dispatcherModel = dispatcherModelLabel ?? t("commandCenter.detail.modelDefault");
  // 「开启时」那份里的执行者 / 分派者也要写名字和模型（快照还没有时按空算，不参与比较）。
  const startedExecutorName = started?.executor_agent_id
    ? (agentLabelOf(started.executor_agent_id) ?? t("commandCenter.unknown.agent"))
    : started
      ? t("commandCenter.detail.executorUnspecified")
      : null;
  const startedExecutorModelLabel = useModelLabel(
    started?.executor_agent_id ?? null,
    started?.executor_provider ?? null,
    started?.executor_model ?? null,
  );
  const startedDispatcherName = started?.dispatcher_agent_id
    ? (agentLabelOf(started.dispatcher_agent_id) ?? t("commandCenter.unknown.agent"))
    : started
      ? t("commandCenter.detail.executorUnspecified")
      : null;
  const startedDispatcherModelLabel = useModelLabel(
    started?.dispatcher_agent_id ?? null,
    started?.dispatcher_provider ?? null,
    started?.dispatcher_model ?? null,
  );
  // 一项的两个写法：改过（快照有、且和现在不一样）→「开启时 X · 现在 Y」；其余只写现在的那份。
  const line = (nowText: string, startedText: string | null) =>
    startedText !== null && startedText !== nowText
      ? t("commandCenter.taskSettings.startedNow", { from: startedText, to: nowText })
      : nowText;
  const scopeText = (paths: string[]) =>
    paths.length === 0
      ? t("commandCenter.detail.scopeUnlimited")
      : paths.map((path) => cc.projectLabel(path) ?? path).join("、");
  // 六项各自的两份写法（快照还没有时不比）：有一项不一样就算「后来改过」。
  const nowTexts = {
    mode: t(task.executor_mode === "per_step" ? "commandCenter.stepExecutors.modePerStep" : "commandCenter.stepExecutors.modeUnified"),
    executor: `${executorName} · ${executorModel}`,
    autoRun: t(task.auto_run ? "commandCenter.taskSettings.autoRunOn" : "commandCenter.taskSettings.autoRunOff"),
    scope: scopeText(task.project_scope),
    dispatcher: `${dispatcherName} · ${dispatcherModel}`,
    tier: t(TIER_LABEL_KEY[task.tier] ?? "commandCenter.unknown.status"),
  };
  const startedTexts =
    started === null || started === undefined
      ? null
      : {
          mode: t(started.executor_mode === "per_step" ? "commandCenter.stepExecutors.modePerStep" : "commandCenter.stepExecutors.modeUnified"),
          executor:
            startedExecutorName !== null
              ? `${startedExecutorName} · ${startedExecutorModelLabel ?? t("commandCenter.detail.executorModelFollowsGlobal")}`
              : "",
          autoRun: t(started.auto_run ? "commandCenter.taskSettings.autoRunOn" : "commandCenter.taskSettings.autoRunOff"),
          scope: scopeText(started.project_scope),
          dispatcher:
            startedDispatcherName !== null
              ? `${startedDispatcherName} · ${startedDispatcherModelLabel ?? t("commandCenter.detail.modelDefault")}`
              : "",
          tier: t(TIER_LABEL_KEY[started.tier] ?? "commandCenter.unknown.status"),
        };
  const anyChanged =
    startedTexts !== null &&
    (Object.keys(nowTexts) as Array<keyof typeof nowTexts>).some((key) => startedTexts[key] !== nowTexts[key]);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title={`${label}\n${t("commandCenter.taskSettings.hint")}`}
          aria-label={label}
          data-task-settings-chip=""
          className={cn(
            "flex items-center gap-1.5 rounded-md border border-l3 bg-background/80 px-2 text-xs text-muted-foreground transition-fast hover:bg-hover hover:text-foreground",
            COMPOSER_CHIP_HEIGHT_CLASS,
            COMPOSER_CHIP_ICON_ONLY_CLASS,
          )}
        >
          <Settings2 className="h-3.5 w-3.5 shrink-0 text-[var(--icon-config)]" />
          <span className="max-w-[11rem] truncate @max-[559px]:hidden" data-task-settings-label="">
            {label}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" className="w-80 p-3" data-task-settings-popover="">
        <div className="flex flex-col gap-3">
          <Section title={t("commandCenter.stepExecutors.mode")}>
            {line(
              t(task.executor_mode === "per_step" ? "commandCenter.stepExecutors.modePerStep" : "commandCenter.stepExecutors.modeUnified"),
              started
                ? t(started.executor_mode === "per_step" ? "commandCenter.stepExecutors.modePerStep" : "commandCenter.stepExecutors.modeUnified")
                : null,
            )}
          </Section>
          <Section title={t("commandCenter.taskSettings.defaultExecutor")}>
            {line(
              `${executorName} · ${executorModel}`,
              startedExecutorName !== null
                ? `${startedExecutorName} · ${startedExecutorModelLabel ?? t("commandCenter.detail.executorModelFollowsGlobal")}`
                : null,
            )}
          </Section>
          <Section title={t("commandCenter.taskSettings.autoRun")}>
            {line(
              t(task.auto_run ? "commandCenter.taskSettings.autoRunOn" : "commandCenter.taskSettings.autoRunOff"),
              started ? t(started.auto_run ? "commandCenter.taskSettings.autoRunOn" : "commandCenter.taskSettings.autoRunOff") : null,
            )}
          </Section>
          {/* Worktree 模式（v0.10.2 需求16）：建任务时定、之后不改，只有现在的一份。 */}
          <Section title={t("commandCenter.taskSettings.worktree")}>
            {task.worktree_mode
              ? t("commandCenter.taskSettings.worktreeOn", {
                  branch:
                    task.integration_branch ?? t("commandCenter.taskSettings.worktreeBranchPending"),
                })
              : t("commandCenter.taskSettings.worktreeOff")}
          </Section>
          <Section title={t("commandCenter.detail.projectScope")}>
            {line(
              scopeText(task.project_scope),
              started ? scopeText(started.project_scope) : null,
            )}
          </Section>
          <Section title={t("commandCenter.taskSettings.dispatcher")}>
            {line(
              `${dispatcherName} · ${dispatcherModel}`,
              startedDispatcherName !== null
                ? `${startedDispatcherName} · ${startedDispatcherModelLabel ?? t("commandCenter.detail.modelDefault")}`
                : null,
            )}
          </Section>
          <Section title={t("commandCenter.detail.tier")}>
            {line(
              t(TIER_LABEL_KEY[task.tier] ?? "commandCenter.unknown.status"),
              started ? t(TIER_LABEL_KEY[started.tier] ?? "commandCenter.unknown.status") : null,
            )}
          </Section>
          <p className="text-2xs leading-relaxed text-muted-foreground">{t("commandCenter.taskSettings.readOnly")}</p>
          {/* 有哪一项后来改过，面板底部写明两份的来历（全都没有时不出）。 */}
          {anyChanged && (
            <p className="text-2xs leading-relaxed text-muted-foreground" data-task-settings-started="">
              {t("commandCenter.taskSettings.startedNote")}
            </p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
