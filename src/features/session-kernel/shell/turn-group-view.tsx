/**
 * 轮组三段式视图（v0.9.5 需求4 P2）——assistant 组的完成态形态：
 *   ①「已工作 N 项」折叠区（默认收起；含工具组/交互/思考/分隔）
 *   ② 正文
 *   ③ 文件改动概览（无改动不渲染）。
 *
 * 布局归宿主（内核）；分类卡/概览卡内容后续可被插件认领（renderers 通道）。
 */
import { memo, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, FileDiff, Hammer } from "lucide-react";
import i18n from "@/i18n";
import type { RenderItem } from "@/components/sessions/message-view";
import { fileChangesSummary, type FileChangeEntry } from "@/features/session-kernel/view-model/build-turn-segments";
import type { ToolStatus } from "@/features/session-kernel/view-model/tool-status";
import { cn } from "@/lib/utils";
import { devLog } from "@/lib/dev-log";
// 状态点住在内核里（./tool-status-dot）：以前从页面目录的工具卡里引，是内核反向去引页面层（v0.10.1 评审 P1）
import { ToolStatusDot, overallStatus } from "./tool-status-dot";

export interface TurnGroupViewProps {
  /** 重组后的三段。 */
  segments: {
    workItems: RenderItem[];
    workCount: number;
    textItems: RenderItem[];
    fileChanges: FileChangeEntry[];
  };
  /** 正文渲染器（复用调用方的块渲染逻辑——搜索高亮等上下文不丢）。 */
  renderTextItems: (items: RenderItem[]) => React.ReactNode;
  /** 工作项渲染器（展开时逐项渲染——复用既有 ToolGroup/块渲染）。 */
  renderWorkItems: (items: RenderItem[]) => React.ReactNode;
  /** v0.10.2 需求12：文件改动概览卡的渲染接管（不传 = 内置纯展示卡）。动作要
   *  开预览面板/走 IPC，属页面装配层的事——内核 shell 只提供布局与槽位（与
   *  文件头注明的「概览卡内容后续可被插件认领」同一方向），行上长什么样由调用方定。 */
  renderFileChanges?: (changes: FileChangeEntry[]) => React.ReactNode;
}

export const TurnGroupView = memo(function TurnGroupView({
  segments,
  renderTextItems,
  renderWorkItems,
  renderFileChanges,
}: TurnGroupViewProps) {
  const [workOpen, setWorkOpen] = useState(false);
  const hasWork = segments.workItems.length > 0;

  // v0.9.5 需求5 T3 排查：三段式分组去向（interaction 进 work 还是 text）。
  // 日志在提交之后写：渲染期间写日志会同步刷新日志面板，把正在进行的低优先级渲染
  // （如搜索词延迟生效）打断重来——v0.9.8 需求23 实测逐帧空转、搜索永远不生效。
  useEffect(() => {
    devLog("session", "ia-render:turngroup", {
      work: segments.workItems.map((i) => i.kind),
      text: segments.textItems.map((i) => i.kind),
    });
  }, [segments]);

  return (
    // v0.10.1 需求1 B2-4（紧凑工作台）：过程行和正文之间 12px；展开后过程行之间 4px（见下面那一行）
    <div className="space-y-(--space-3)">
      {hasWork && (
        <div
          className="overflow-hidden rounded-lg border border-l2 bg-[var(--tool-card-bg)]"
          data-turn-work
        >
          <button
            type="button"
            onClick={() => setWorkOpen(!workOpen)}
            aria-expanded={workOpen}
            data-turn-work-toggle=""
            className="flex min-h-(--row-h) w-full items-center gap-2 px-3 py-1 text-left text-2xs text-muted-foreground transition-fast hover:bg-hover"
          >
            {/* 表头 32px、说明字字号；状态色只上在这个点上——有失败的工具就是红的 */}
            <ToolStatusDot status={workStatus(segments.workItems)} />
            {/* 状态点是装饰、读屏不读它：单张工具卡右边有文字徽标，这一行没有——状态的文字给在这儿，只给读屏
                （v0.10.1 评审 P2-10） */}
            <span data-turn-work-status="" className="sr-only">
              {workStatusLabel(workStatus(segments.workItems))}
            </span>
            <Hammer className="h-3.5 w-3.5 shrink-0" />
            <span className="font-medium">{i18n.t("turnGroup.workedCount", { count: segments.workCount, defaultValue: "" })}</span>
            <span className="ml-auto shrink-0">
              {workOpen ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
            </span>
          </button>
          {workOpen && (
            <div className="space-y-1 border-t border-l1 p-2">
              {/* 用户裁决（实测 21:58）：展开直接平铺工具卡与思考（卡自带
                  分类标识——图标+中文名），不加中间分组层（层级简化对齐 zcode）。 */}
              {renderWorkItems(segments.workItems)}
            </div>
          )}
        </div>
      )}
      {renderTextItems(segments.textItems)}
      {segments.fileChanges.length > 0 &&
        (renderFileChanges ? renderFileChanges(segments.fileChanges) : <FileChangesCard changes={segments.fileChanges} />)}
    </div>
  );
});

/** 「已工作」那一行的状态点：把里面所有工具调用的状态合起来算；没有工具调用（只有思考 / 交互）算完成。 */
function workStatus(items: RenderItem[]): ToolStatus {
  return overallStatus(
    items.flatMap((item) => (item.kind === "tool-group" ? item.calls.map((call) => call.status) : [])),
  );
}

/** 那一行合起来的状态，给读屏的一句话（和状态点同一个状态）。 */
function workStatusLabel(status: ToolStatus): string {
  return i18n.t(`turnGroup.workStatus.${status}`, { defaultValue: "" });
}

// 三轮评审 P1-6：操作徽标走 i18n（按需解析，语言切换即生效）。
function opLabel(op: FileChangeEntry["op"]): string {
  const key = op === "edit" ? "opEdit" : op === "write" ? "opWrite" : "opDelete";
  return i18n.t(`turnGroup.${key}`, { defaultValue: op });
}

export interface FileChangesCardProps {
  changes: FileChangeEntry[];
  /** 每一行最右侧的操作区（审查 / 打开）。调用方注入——动作要开预览面板 / 走 IPC，
   *  内核 shell 不做（分层约束：内核不依赖页面装配层的能力）；不传 = 纯展示。 */
  renderRowActions?: (change: FileChangeEntry) => React.ReactNode;
  /** v0.10.2 需求12：卡片底部的附加区（如操作失败的提示条）。状态与展示都在
   *  调用方（提示条里是后端真实错误原文），这里只留位置。 */
  footer?: React.ReactNode;
}

export const FileChangesCard = memo(function FileChangesCard({ changes, renderRowActions, footer }: FileChangesCardProps) {
  const [open, setOpen] = useState(false);
  return (
    <div
      className="overflow-hidden rounded-lg border border-l2 bg-fill"
      data-turn-file-changes
    >
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex min-h-(--row-h) w-full items-center gap-2 px-3 py-1 text-left text-2xs text-muted-foreground transition-fast hover:bg-hover"
      >
        <FileDiff className="h-3.5 w-3.5 shrink-0" />
        <span className="font-medium">{i18n.t("turnGroup.fileChangesSummary", { summary: fileChangesSummary(changes), defaultValue: "" })}</span>
        <span className="ml-auto shrink-0">
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </span>
      </button>
      {open && (
        <ul className="space-y-0.5 border-t border-l1 px-3 py-2">
          {changes.map((c) => (
            <li key={`${c.op}:${c.path}`} className="flex items-center gap-2 text-2xs">
              <span
                className={cn(
                  "shrink-0 rounded px-1 py-0.5",
                  c.op === "edit" && "bg-fill text-(--state-warn-ink)",
                  c.op === "write" && "bg-fill text-(--state-ok-ink)",
                  c.op === "delete" && "bg-destructive/15 text-(--state-err-ink)",
                )}
              >
                {opLabel(c.op)}
              </span>
              {/* 路径占满剩下的宽度、放不下就截断：行数和操作区固定在行的最右侧——有没有行数、路径多长，它们的位置都一样。 */}
              <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground" title={c.path}>
                {c.path}
              </span>
              {(c.added || c.removed) > 0 && (
                <span className="shrink-0 font-mono">
                  <span className="text-[var(--diff-added-fg)]">+{c.added}</span>
                  <span className="mx-0.5 text-muted-foreground/50">/</span>
                  <span className="text-(--state-err-ink)">−{c.removed}</span>
                </span>
              )}
              {renderRowActions?.(c)}
            </li>
          ))}
        </ul>
      )}
      {footer}
    </div>
  );
});
