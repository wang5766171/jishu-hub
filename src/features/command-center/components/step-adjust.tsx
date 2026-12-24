/**
 * 直接调整方案的入口（v0.10.2 需求15 批次01 第 2、4、5 条）：步骤的「…」菜单和「追加步骤」。
 *
 * 「…」在步骤卡（看板）和方案卡（会话）两处出现，菜单同一份：编辑 / 上移 / 下移 / 在后面插入 /
 * 删除（两步确认，照打断 / 跳过用的那套）／ 暂缓 / 取消暂缓。原来那项「换执行者」并进了「编辑」。
 * 入口按任务与步骤两道门守着（`executor-mode.ts` 的 directAdjustBlocked / canAdjustStep），不可用时
 * 置灰并写明原因。「追加步骤」在方案卡底部和看板步骤区底部各一枚，点开是同一张 `step-editor` 表单；加号由 Plus 图标承担，文案不带字面「＋」（v0.10.3 需求3 批次03）。
 */
import { useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowDown,
  ArrowUp,
  Copy,
  ListPlus,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Plus,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { useActionState } from "../use-action-state";
import { useCommandCenter } from "../use-command-center";
import {
  canAdjustStep,
  canReleaseStep,
  directAdjustBlocked,
  directAdjustBlockedKey,
} from "../executor-mode";
import type { CommandCenterStep, CommandCenterTask } from "../types";
import { InlineNotice } from "./inline-notice";
import { StepEditor } from "./step-editor";

/** 菜单里的一项。`confirm` 的那一项点一次只进入待确认，再点一次才执行（约 4 秒自动退回）。
 *  `icon` 照需求16 的图标规矩：lucide-react、`h-3.5 w-3.5 mr-2`（删除类危险动作另带危险色）。 */
interface MenuItem {
  key: string;
  label: string;
  title?: string;
  disabled?: boolean;
  confirm?: boolean;
  onSelect?: () => void;
  icon?: ReactNode;
}

/** 待确认多久自动解除（和打断 / 跳过的两段式按钮同一个节奏）。 */
const ARMED_MS = 4000;

/**
 * 步骤的「…」菜单。触发件带着 `data-step-more`；菜单项 `role="menuitem"`、`data-step-more-item`。
 * 动作出错时的那句话写在本菜单下面（原地的提示，不打断别处）。
 */
export function StepMoreMenu({ items }: { items: MenuItem[] }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [armedKey, setArmedKey] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const disarm = () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
    setArmedKey(null);
  };

  const handleSelect = (item: MenuItem) => {
    if (item.disabled) return;
    if (!item.confirm) {
      setOpen(false);
      disarm();
      item.onSelect?.();
      return;
    }
    if (armedKey === item.key) {
      disarm();
      setOpen(false);
      item.onSelect?.();
      return;
    }
    setArmedKey(item.key);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setArmedKey(null);
    }, ARMED_MS);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) disarm();
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="shrink-0 text-muted-foreground hover:text-foreground"
          title={t("commandCenter.stepExecutors.more")}
          aria-label={t("commandCenter.stepExecutors.more")}
          data-step-more=""
          aria-haspopup="menu"
          aria-expanded={open}
        >
          <MoreHorizontal className="size-4" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-48 p-1.5">
        <div role="menu" aria-label={t("commandCenter.stepExecutors.more")}>
          {items.map((item) => {
            const armed = item.confirm && armedKey === item.key;
            return (
              <button
                key={item.key}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                data-step-more-item={item.key}
                title={item.title ?? undefined}
                onClick={() => handleSelect(item)}
                className={cn(
                  "flex min-h-(--row-h) w-full items-center rounded-md px-2.5 text-left text-xs transition-fast hover:bg-hover",
                  item.disabled ? "cursor-not-allowed text-muted-foreground/60 hover:bg-transparent" : "text-foreground",
                  armed && "font-medium text-(--state-err-ink)",
                )}
              >
                {item.icon !== undefined && (
                  <span className="mr-0 flex shrink-0 items-center [&>svg]:h-3.5 [&>svg]:w-3.5 [&>svg]:mr-2">
                    {item.icon}
                  </span>
                )}
                {armed ? t("commandCenter.confirmAgain") : item.label}
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * 一步的「…」菜单（编辑 / 上移 / 下移 / 在后面插入 / 删除 / 暂缓 / 取消暂缓）。
 * `onEdit` / `onInsertAfter` 由调用方给（表单画在菜单外面、跟这一步走）；挪动、删除、暂缓和它的
 * 取消在这里直接做。步骤不在可调的状态（执行中、已结束…）时整个菜单不出现。
 */
export function StepAdjustMenu({
  step,
  task,
  steps,
  onEdit,
  onInsertAfter,
}: {
  step: CommandCenterStep;
  task: CommandCenterTask;
  /** 任务的全部步骤（上移 / 下移能不能点按当前次序算）。 */
  steps: readonly CommandCenterStep[];
  onEdit: () => void;
  onInsertAfter: () => void;
}) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const action = useActionState();
  // 「从这一步克隆出一步」（v0.10.3 需求10，确认49）：带着会话的步骤都有这一项（克隆的意义在
  // 带着会话往下做）；还在跑 / 还没开跑过的灰掉并写明原因。
  const clonable = step.session_id !== null;
  if (!canAdjustStep(step) && !clonable) return null;
  const blocked = directAdjustBlocked(task);
  const blockedReason = blocked ? t(directAdjustBlockedKey(task)) : undefined;
  const ordered = [...steps].sort((a, b) => a.position - b.position);
  const index = ordered.findIndex((item) => item.id === step.id);
  const canMoveUp = index > 0;
  const canMoveDown = index >= 0 && index < ordered.length - 1;
  const adjustable = canAdjustStep(step);
  // 克隆灰态的次序：任务被挡（分派中 / 待确认 / 已结束）> 还没停 > 还没开跑过（没有会话可带）。
  const cloneDisabled =
    blocked || step.status === "running" || step.session_id === null;
  const cloneTitle = blocked
    ? blockedReason
    : step.status === "running"
      ? t("commandCenter.stepAdjust.cloneRunning")
      : step.session_id === null
        ? t("commandCenter.stepAdjust.cloneNoSession")
        : t("commandCenter.stepAdjust.cloneHint");
  // 暂缓对排队中 / 就绪；取消暂缓对已暂缓（canAdjustStep 保证必居其一）。
  const holdOrRelease: MenuItem = canReleaseStep(step)
    ? {
        key: "release",
        label: t("commandCenter.stepAdjust.release"),
        icon: <Play aria-hidden />,
        onSelect: () => void action.run("release-step", () => cc.releaseStep(step.id)),
      }
    : {
        key: "hold",
        label: t("commandCenter.stepAdjust.hold"),
        icon: <Pause aria-hidden />,
        onSelect: () => void action.run("hold-step", () => cc.holdStep(step.id)),
      };
  const items: MenuItem[] = [
    ...(adjustable
      ? [
          {
            key: "edit",
            label: t("commandCenter.stepAdjust.edit"),
            disabled: blocked,
            title: blockedReason,
            onSelect: onEdit,
            icon: <Pencil aria-hidden />,
          },
          {
            key: "move-up",
            label: t("commandCenter.stepAdjust.moveUp"),
            disabled: blocked || !canMoveUp,
            title: blocked ? blockedReason : !canMoveUp ? t("commandCenter.stepAdjust.moveFirst") : undefined,
            onSelect: () => void action.run("move-step", () => cc.moveStep(step.id, "up")),
            icon: <ArrowUp aria-hidden />,
          },
          {
            key: "move-down",
            label: t("commandCenter.stepAdjust.moveDown"),
            disabled: blocked || !canMoveDown,
            title: blocked ? blockedReason : !canMoveDown ? t("commandCenter.stepAdjust.moveLast") : undefined,
            onSelect: () => void action.run("move-step", () => cc.moveStep(step.id, "down")),
            icon: <ArrowDown aria-hidden />,
          },
          {
            key: "insert-after",
            label: t("commandCenter.stepAdjust.insertAfter"),
            disabled: blocked,
            title: blockedReason,
            onSelect: onInsertAfter,
            icon: <ListPlus aria-hidden />,
          },
        ]
      : []),
    {
      key: "clone",
      label: t("commandCenter.stepAdjust.clone"),
      disabled: cloneDisabled,
      title: cloneTitle,
      onSelect: () => void action.run("clone-step", () => cc.cloneStep(step.id)),
      icon: <Copy aria-hidden />,
    },
    ...(adjustable
      ? [
          holdOrRelease,
          {
            key: "remove",
            label: t("commandCenter.stepAdjust.remove"),
            confirm: true,
            disabled: blocked,
            title: blockedReason ?? t("commandCenter.stepAdjust.removeHint"),
            onSelect: () => void action.run("remove-step", () => cc.removeStep(step.id)),
            icon: <Trash2 aria-hidden className="text-(--state-err-ink)" />,
          },
        ]
      : []),
  ];
  return (
    <div className="flex min-w-0 flex-col gap-1" data-step-adjust={step.id}>
      <StepMoreMenu items={items} />
      {action.error !== null && <InlineNotice tone="error">{action.error}</InlineNotice>}
    </div>
  );
}

/**
 * 「追加步骤」（方案卡底部、看板步骤区底部各一枚；加号由图标承担，文案不带字面「＋」）：点开是追加的表单（`step-editor`）。
 * 任务在分派中 / 方案待确认 / 已结束时置灰并写明原因；还没有方案（没有步骤）时不出现。
 */
export function AppendStepControl({
  task,
  steps,
  className,
}: {
  task: CommandCenterTask;
  steps: readonly CommandCenterStep[];
  className?: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  if (steps.length === 0) return null;
  const blocked = directAdjustBlocked(task);
  const reason = blocked ? t(directAdjustBlockedKey(task)) : null;
  return (
    <div className={cn("flex flex-col gap-2", className)}>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={blocked}
          title={reason ?? t("commandCenter.stepAdjust.appendHint")}
          aria-disabled={blocked || undefined}
          data-step-append=""
          onClick={() => setOpen((value) => !value)}
        >
          <Plus className="h-3.5 w-3.5" aria-hidden />
          {t("commandCenter.stepAdjust.append")}
        </Button>
        {reason !== null && <span className="text-xs text-muted-foreground" data-step-append-blocked="">{reason}</span>}
      </div>
      {open && !blocked && (
        <StepEditor mode="append" task={task} steps={steps} onDone={() => setOpen(false)} />
      )}
    </div>
  );
}
