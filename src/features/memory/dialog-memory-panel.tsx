/**
 * 「对话记忆」悬浮窗的内容件（v0.10.0 公司实测反馈轮第 3 条，用户：「右上角支持快速查看会话记忆，
 * 进入记忆菜单，现在是顶部按钮，不明显。改成扩展卡组件，记忆被写入自动打开组件」；裁决「甲」=
 * 右上角的悬浮窗）。
 *
 * 两块：记忆库摘要（全局 + 当前项目的条数与前几条，「进入记忆菜单」直接落到当前项目）与本会话
 * 钉住的内容（「管理钉住内容」进原来的钉住页面编辑 / 转为项目记忆）。这次新写入的记忆与新钉入
 * 的那一条标出来（`memory-writes.ts` 登记）。只读后端给的数字，不在前端推断。
 */
import { useEffect, useState } from "react";
import { Brain, ChevronRight, FolderOpen, History, Pin } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { devLog } from "@/lib/dev-log";
import { openManagePage } from "@/lib/app-nav";
import type { SessionKernelContext } from "@/features/session-kernel/plugins/types";
import { memoryCounts, memoryHeads, memoryInjectTraceGet, memoryPinList } from "./api";
import { formatDateTime, timingLabelKey } from "./format";
import { useRecentMemoryWrites } from "./memory-writes";
import { requestMemoryScope } from "./memory-scope-request";
import { requestPinnedPageOpen, usePinVersion } from "./pin-events";
import type { InjectLogEntry, MemoryCounts, MemoryHead, PinListView } from "./types";
import { SkeletonLines } from "@/components/ui/skeleton-blocks";

/** 摘要里最多列几条。 */
export const DIALOG_MEMORY_HEADS_LIMIT = 5;

/** 内置智能体的 agent_id（与它不同的会话，第一笔注入带「只有第一条消息带」标注）。 */
export const BUILTIN_AGENT_ID = "jishu-self";

export function DialogMemoryPanelBody({ ctx }: { ctx: SessionKernelContext }) {
  const { t } = useTranslation();
  const sessionId = ctx.sessionId;
  const projectPath = ctx.sessionMeta?.projectPath ?? null;
  const pinVersion = usePinVersion(sessionId);
  const recent = useRecentMemoryWrites(sessionId);
  const [counts, setCounts] = useState<MemoryCounts | null>(null);
  const [heads, setHeads] = useState<MemoryHead[] | null>(null);
  const [pins, setPins] = useState<PinListView | null>(null);
  const [trace, setTrace] = useState<InjectLogEntry[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    setCounts(null);
    setHeads(null);
    memoryCounts(projectPath)
      .then((next) => {
        if (!cancelled) setCounts(next);
      })
      .catch(() => {
        if (!cancelled) setCounts(null);
      });
    memoryHeads(projectPath, DIALOG_MEMORY_HEADS_LIMIT)
      .then((next) => {
        if (!cancelled) setHeads(next);
      })
      .catch(() => {
        if (!cancelled) setHeads([]);
      });
    return () => {
      cancelled = true;
    };
  }, [projectPath, pinVersion]);

  useEffect(() => {
    let cancelled = false;
    if (!sessionId) {
      setPins(null);
      setTrace(null);
      return;
    }
    memoryPinList(sessionId)
      .then((view) => {
        if (!cancelled) setPins(view);
      })
      .catch(() => {
        if (!cancelled) setPins(null);
      });
    // v0.10.3 需求12：本会话的注入追踪（按会话存的那一串，新在前）。打开面板、
    // 换会话、钉住变动时重读；注入记录在后端发送时落库，下次打开面板能看到新笔。
    memoryInjectTraceGet(sessionId)
      .then((rows) => {
        if (!cancelled) {
          // 状态变化 + 关键数据：追踪读到几笔（不记正文）。
          devLog("ipc", "[session.dialog-memory] 记忆追踪已加载", { sessionId, count: rows.length });
          setTrace(rows);
        }
      })
      .catch((err: unknown) => {
        devLog("ipc", "[session.dialog-memory] 记忆追踪读取失败", { sessionId, error: String(err).slice(0, 200) });
        if (!cancelled) setTrace([]);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, pinVersion]);

  // 文件名比对方不带 .md（命令行 --file 常不带后缀，库里的条目名可能带）。
  const baseName = (name: string) => name.toLowerCase().replace(/\.md$/i, "");
  const writtenFiles = [...new Set(recent.writes.map((write) => write.file).filter((file): file is string => file !== null))];
  const justWritten = new Set(writtenFiles.map(baseName));
  const total = counts ? counts.global + counts.project : null;
  const items = pins?.items ?? [];
  const openMenu = () => {
    requestMemoryScope(projectPath);
    openManagePage("memory-evolve");
    ctx.closePanel();
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3 text-sm" data-dialog-memory={sessionId ?? "none"}>
      <section className="flex flex-col gap-1.5" data-memory-library>
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-xs font-medium">
            <Brain className="h-3.5 w-3.5" aria-hidden />
            {t("memory.dialogPanelLibrary")}
          </span>
          {counts && (
            <span className="text-2xs text-muted-foreground" data-memory-library-counts>
              {t("memory.dialogPanelCounts", { global: counts.global, project: counts.project })}
            </span>
          )}
        </div>
        {recent.writes.length > 0 && (
          <p className="rounded-md bg-fill px-2 py-1 text-2xs leading-relaxed text-foreground" data-memory-just-written-list>
            {writtenFiles.length > 0
              ? t("memory.dialogPanelJustWrittenList", { n: recent.writes.length, files: writtenFiles.join("、") })
              : t("memory.dialogPanelJustWrittenListNoName", { n: recent.writes.length })}
          </p>
        )}
        {heads === null || total === null ? (
          <div data-memory-loading="" aria-busy="true">
            <SkeletonLines lines={3} widths={["w-3/4", "w-full", "w-2/3"]} />
          </div>
        ) : heads.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("memory.badgeEmpty")}</p>
        ) : (
          <ul className="flex flex-col gap-1">
            {heads.map((head) => (
              <li
                key={`${head.scope}:${head.entry.file}`}
                className="rounded-md bg-fill px-2 py-1.5"
                data-memory-head={head.entry.file}
                // 文件名和摘要都会截断：悬浮提示给完整的两行（v0.10.1 需求1 B3-1，截断处补全称）
                title={`${head.entry.file}\n${head.entry.summary ?? ""}`}
              >
                <div className="flex items-center gap-1.5 text-xs">
                  <span className="shrink-0 text-2xs text-muted-foreground">
                    {head.scope === "project" ? t("memory.scopeProject") : t("memory.scopeGlobal")}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-medium">{head.entry.file}</span>
                  {justWritten.has(baseName(head.entry.file)) && (
                    <span className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-2xs text-primary-ink" data-memory-just-written>
                      {t("memory.dialogPanelJustWritten")}
                    </span>
                  )}
                </div>
                {head.entry.summary ? <p className="truncate text-2xs text-muted-foreground">{head.entry.summary}</p> : null}
              </li>
            ))}
          </ul>
        )}
        <Button variant="ghost" size="sm" className="justify-start" onClick={openMenu} data-memory-open-menu>
          {t("memory.dialogPanelOpenMenu")}
        </Button>
      </section>

      <section className="flex flex-col gap-1.5 border-t border-l1 pt-2" data-memory-pins>
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-xs font-medium">
            <Pin className="h-3.5 w-3.5" aria-hidden />
            {t("memory.dialogPanelPins")}
            {pins ? <span className="text-2xs font-normal text-muted-foreground">{t("memory.dialogPanelPinCount", { count: items.length })}</span> : null}
          </span>
          <Button variant="ghost" size="sm" onClick={requestPinnedPageOpen} data-memory-open-pinned>
            <FolderOpen className="mr-1 h-3 w-3" aria-hidden />
            {t("memory.dialogPanelManagePins")}
          </Button>
        </div>
        {!sessionId ? (
          <p className="text-xs text-muted-foreground">{t("memory.dialogPanelNoSession")}</p>
        ) : pins === null ? (
          <div data-memory-loading="" aria-busy="true">
            <SkeletonLines lines={3} widths={["w-3/4", "w-full", "w-2/3"]} />
          </div>
        ) : items.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("memory.dialogPanelPinsEmpty")}</p>
        ) : (
          <ul className="flex flex-col gap-1">
            {items.map((item) => (
              <li
                key={item.id}
                className="rounded-md bg-fill px-2 py-1.5"
                data-memory-pin={item.id}
                // 摘要截断、正文只露两行：悬浮提示给完整的（v0.10.1 需求1 B3-1，截断处补全称）
                title={item.summary ? `${item.summary}\n${item.content}` : item.content}
              >
                <div className="flex items-center gap-1.5 text-xs">
                  <span className="min-w-0 flex-1 truncate font-medium">{item.summary || t("memory.dialogPanelNoSummary")}</span>
                  {recent.addedPinId === item.id && (
                    <span className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-2xs text-primary-ink" data-memory-just-pinned>
                      {t("memory.dialogPanelJustPinned")}
                    </span>
                  )}
                </div>
                <p className="line-clamp-2 text-2xs leading-relaxed text-muted-foreground">{item.content}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="flex flex-col gap-1.5 border-t border-l1 pt-2" data-memory-trace="" data-testid="memory-inject-trace">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-xs font-medium">
            <History className="h-3.5 w-3.5" aria-hidden />
            {t("memory.dialogPanelTrace")}
          </span>
        </div>
        {!sessionId ? (
          <p className="text-xs text-muted-foreground">{t("memory.dialogPanelTraceEmpty")}</p>
        ) : trace === null ? (
          <div data-memory-loading="" aria-busy="true">
            <SkeletonLines lines={3} widths={["w-3/4", "w-full", "w-2/3"]} />
          </div>
        ) : trace.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("memory.dialogPanelTraceEmpty")}</p>
        ) : (
          /* 高度封顶、内部滚动：悬浮与停靠两种形态都看得全、滚得到底
             （验收只验两种形态都能滚，具体数字集中测试对着界面定）。*/
          <ul className="flex max-h-56 flex-col gap-1 overflow-y-auto">
            {trace.map((record, index) => (
              <TraceRow
                key={`${record.at}:${index}`}
                record={record}
                isOldest={index === trace.length - 1}
              />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

/** 一笔注入追踪：时间 · 时机 · 带几条；点开看条目、钉住几条、这一块多少字。
 *  第三方智能体（非内置）的会话，最老那笔（第一笔注入）带标注。主会话那一笔带记忆项目（记忆取自任务涉及的
 *  项目、不是会话目录）时，展开多一行「记忆取自 A、B」；批次03 的笔还带带法（全集合 / 只补新加入的项目）。
 *  批次02 的老记录只有单个 `memory_project_path`，照样显示。 */
function TraceRow({ record, isOldest }: { record: InjectLogEntry; isOldest: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const thirdParty = isOldest && record.agent_id !== BUILTIN_AGENT_ID && record.agent_id !== "";
  // 这一笔带了的全部项目（批次03）：没有就退到批次02 的单个字段。
  const memoryProjects = (record.memory_projects ?? [])
    .map((path) => path.trim())
    .filter(Boolean);
  if (memoryProjects.length === 0 && record.memory_project_path?.trim()) {
    memoryProjects.push(record.memory_project_path.trim());
  }
  const memoryMode = record.memory_mode?.trim() || null;
  // 显示项目目录名（与记忆引导块里的项目名同一口径），全路径放 title（几个项目换行列）。
  const dirName = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
  const memoryProjectNames = memoryProjects.map(dirName).join("、");
  return (
    <li className="rounded-md bg-fill px-2 py-1.5" data-memory-trace-row={record.at}>
      <button
        type="button"
        className="flex w-full items-center gap-1.5 text-left text-xs"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        data-testid="memory-trace-toggle"
      >
        <ChevronRight className={cn("h-3 w-3 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} aria-hidden />
        <span className="shrink-0">{formatDateTime(record.at)}</span>
        <span aria-hidden className="shrink-0 text-muted-foreground">·</span>
        <span className="shrink-0">{t(timingLabelKey(record.timing))}</span>
        <span aria-hidden className="shrink-0 text-muted-foreground">·</span>
        <span className="min-w-0 truncate text-2xs text-muted-foreground">{t("memory.dialogPanelTraceEntries", { count: record.entries.length })}</span>
      </button>
      {thirdParty && (
        <p className="mt-1 text-2xs text-muted-foreground" data-testid="memory-trace-third-party">
          {t("memory.dialogPanelTraceOnlyFirst")}
        </p>
      )}
      {open && (
        <div className="mt-1 border-t border-l1 pt-1" data-memory-trace-detail>
          {memoryProjects.length > 0 && (
            <p
              className="mb-1 text-2xs text-muted-foreground"
              data-testid="memory-trace-memory-project"
              title={memoryProjects.join("\n")}
            >
              {t("memory.dialogPanelTraceMemoryProject", { project: memoryProjectNames })}
              {memoryMode && (
                <span data-testid="memory-trace-memory-mode" data-memory-mode={memoryMode}>
                  {" · "}
                  {t(memoryMode === "incremental" ? "memory.dialogPanelTraceMemoryModeIncremental" : "memory.dialogPanelTraceMemoryModeFull")}
                </span>
              )}
            </p>
          )}
          {record.entries.length > 0 ? (
            <ul className="list-disc pl-4 text-2xs leading-relaxed text-muted-foreground">
              {record.entries.map((line, index) => (
                <li key={`${index}:${line}`} className="break-words">{line}</li>
              ))}
            </ul>
          ) : (
            <p className="text-2xs text-muted-foreground">{t("memory.injectNoEntries")}</p>
          )}
          <p className="mt-1 text-2xs text-muted-foreground">
            {t("memory.blockChars", { count: record.block_chars })}
            {record.instructions_chars > 0 ? <>{" · "}{t("memory.instructionsChars", { count: record.instructions_chars })}</> : null}
            {" · "}
            {t("memory.pinnedCount", { count: record.pinned_count })}
          </p>
        </div>
      )}
    </li>
  );
}
