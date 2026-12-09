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
import { Brain, FolderOpen, Pin } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { openManagePage } from "@/lib/app-nav";
import type { SessionKernelContext } from "@/features/session-kernel/plugins/types";
import { memoryCounts, memoryHeads, memoryPinList } from "./api";
import { useRecentMemoryWrites } from "./memory-writes";
import { requestMemoryScope } from "./memory-scope-request";
import { requestPinnedPageOpen, usePinVersion } from "./pin-events";
import type { MemoryCounts, MemoryHead, PinListView } from "./types";

/** 摘要里最多列几条。 */
export const DIALOG_MEMORY_HEADS_LIMIT = 5;

export function DialogMemoryPanelBody({ ctx }: { ctx: SessionKernelContext }) {
  const { t } = useTranslation();
  const sessionId = ctx.sessionId;
  const projectPath = ctx.sessionMeta?.projectPath ?? null;
  const pinVersion = usePinVersion(sessionId);
  const recent = useRecentMemoryWrites(sessionId);
  const [counts, setCounts] = useState<MemoryCounts | null>(null);
  const [heads, setHeads] = useState<MemoryHead[] | null>(null);
  const [pins, setPins] = useState<PinListView | null>(null);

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
      return;
    }
    memoryPinList(sessionId)
      .then((view) => {
        if (!cancelled) setPins(view);
      })
      .catch(() => {
        if (!cancelled) setPins(null);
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
          <p className="text-xs text-muted-foreground">{t("common.loading")}</p>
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
          <p className="text-xs text-muted-foreground">{t("common.loading")}</p>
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
    </div>
  );
}
