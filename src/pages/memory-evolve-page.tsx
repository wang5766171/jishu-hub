// 记忆与进化页（管理页「记忆与指令」分组 · 子页 2）。
// 全局记忆的主页面：主从布局（列表 + 编辑区）在 MemoryManager 里（项目页共用），
// 这一层只负责全局页独有的三样——添加之外的动作（导入 / 导出）、导入面板、页底
// 的机制设置。全部页面内形态，零弹窗。
//
// v0.10.0 公司实测反馈轮第 2 条：页顶加「全局记忆 / 项目记忆」切换——项目记忆原来只能从
// 项目卡片的菜单进，不够显性；项目那半（ProjectMemorySection）先列有记忆的项目、点开看条目。
// 会话头悬浮窗的「进入记忆菜单」请求落到某个项目（memory-scope-request），进来时取走。
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { devLog } from "@/lib/dev-log";
import {
  errorText, memoryExport, memoryImportApply, memoryImportPreview, pickExportPath, pickImportPath,
} from "@/features/memory/api";
import { clearInstructionDraft, clearLayerDrafts } from "@/features/memory/drafts";
import { MechanismSettings } from "@/features/memory/mechanism-settings";
import { MemoryManager } from "@/features/memory/memory-manager";
import { clearMemoryScope, useMemoryScopeRequest } from "@/features/memory/memory-scope-request";
import { ProjectMemorySection } from "@/features/memory/project-memory-section";
import { ImportPanel, MemoryTransferButtons } from "@/features/memory/memory-transfer";
import { InlineNotice, type NoticeTone } from "@/features/memory/notice";
import type { ImportMode, ImportPreview, ImportResult, MemorySettingsView } from "@/features/memory/types";
import type { Project, ProjectMeta } from "@/types";

interface ImportSession {
  path: string;
  preview: ImportPreview;
}

interface Notice {
  tone: NoticeTone;
  text: string;
}

type MemoryTab = "global" | "project";

export interface MemoryEvolvePageProps {
  /** 管理页手里的项目清单与元信息（项目记忆分区用；不传 = 清单为空）。 */
  projects?: Project[] | null;
  projectMetas?: Record<string, ProjectMeta> | null;
  /** 让应用层重读项目清单（项目记忆的选项目视图进来时调一次；不传 = 不重读）。 */
  refetchProjects?: (silent?: boolean) => Promise<Project[]>;
}

export function MemoryEvolvePage({ projects = null, projectMetas = null, refetchProjects }: MemoryEvolvePageProps = {}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<MemoryTab>("global");
  const [requestedPath, setRequestedPath] = useState<string | null>(null);
  // 「进入记忆菜单、落到某个项目」的请求：进来取走（一次性，生效即清）。
  const request = useMemoryScopeRequest();
  useEffect(() => {
    if (!request) return;
    if (request.projectPath) {
      setRequestedPath(request.projectPath);
      setTab("project");
    } else {
      setRequestedPath(null);
      setTab("global");
    }
    clearMemoryScope();
  }, [request]);

  return (
    // p-6：和管理页其它子页同一档页边距（内容区自己不给内边距）；这一页的两个页签共用这个根容器
    <div className="flex h-full min-h-0 max-w-(--settings-content-max-w) flex-col gap-4 p-6" data-memory-evolve-page>
      <div
        className="inline-flex w-fit rounded-lg border border-l2 bg-fill p-0.5"
        role="tablist"
        aria-label={t("memory.evolveTabs")}
        data-memory-evolve-tabs
      >
        {(["global", "project"] as const).map((candidate) => (
          <button
            key={candidate}
            type="button"
            role="tab"
            aria-selected={tab === candidate}
            onClick={() => setTab(candidate)}
            className={
              "flex min-h-(--control-h-sm) items-center rounded-md px-3 text-xs transition-fast " +
              (tab === candidate ? "bg-active text-foreground" : "text-muted-foreground hover:text-foreground")
            }
          >
            {t(candidate === "global" ? "memory.tabGlobal" : "memory.tabProject")}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1">
        {tab === "global" ? (
          <GlobalMemoryPage />
        ) : (
          <ProjectMemorySection projects={projects} projectMetas={projectMetas} initialPath={requestedPath} refetchProjects={refetchProjects} />
        )}
      </div>
    </div>
  );
}

function GlobalMemoryPage() {
  const { t } = useTranslation();
  const [settingsView, setSettingsView] = useState<MemorySettingsView | null>(null);
  const [importSession, setImportSession] = useState<ImportSession | null>(null);
  const [transferBusy, setTransferBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  // 导入完成后加一：列表重新对账、机制设置重新读取。
  const [importGeneration, setImportGeneration] = useState(0);

  const report = useCallback((err: unknown, context: string) => {
    devLog("ipc", "memory transfer failed", { context, error: errorText(err).slice(0, 200) });
    setNotice({ tone: "error", text: errorText(err) });
  }, []);

  const handleExport = async () => {
    if (transferBusy) return;
    setTransferBusy(true);
    setNotice(null);
    try {
      const path = await pickExportPath(t("memory.exportDefaultName"));
      // 用户在对话框里取消：什么都不做。
      if (!path) return;
      await memoryExport(path);
      setNotice({ tone: "success", text: t("memory.exported") });
    } catch (err) {
      report(err, "export");
    } finally {
      setTransferBusy(false);
    }
  };

  const handleImportPick = async () => {
    if (transferBusy) return;
    setTransferBusy(true);
    setNotice(null);
    try {
      const path = await pickImportPath();
      if (!path) return;
      const preview = await memoryImportPreview(path);
      setImportSession({ path, preview });
    } catch (err) {
      report(err, "import_preview");
    } finally {
      setTransferBusy(false);
    }
  };

  const handleImportApply = useCallback(async (mode: ImportMode, keepExisting: string[]): Promise<ImportResult> => {
    if (!importSession) throw new Error(t("memory.importNoFiles"));
    const result = await memoryImportApply(importSession.path, mode, keepExisting);
    // 导入替换了磁盘上的内容：之前没保存的草稿再保存会把导入的内容盖回去，清掉。
    clearLayerDrafts({ scope: "global" });
    clearInstructionDraft();
    return result;
  }, [importSession, t]);

  const handleImportDone = useCallback((result: ImportResult) => {
    setImportSession(null);
    setImportGeneration((n) => n + 1);
    setNotice({ tone: "success", text: t("memory.importDone", { imported: result.imported, skipped: result.skipped }) });
  }, [t]);

  return (
    <MemoryManager
      scope="global"
      title={t("memory.evolveTitle")}
      injectLog={settingsView?.inject_log ?? []}
      reloadKey={importGeneration}
      actions={(
        <MemoryTransferButtons
          onImport={() => void handleImportPick()}
          onExport={() => void handleExport()}
          busy={transferBusy}
        />
      )}
      sidePanel={importSession ? (
        <ImportPanel
          path={importSession.path}
          preview={importSession.preview}
          onCancel={() => setImportSession(null)}
          onApply={handleImportApply}
          onDone={handleImportDone}
        />
      ) : undefined}
      banner={notice ? (
        <InlineNotice tone={notice.tone} className="mb-3" onDismiss={() => setNotice(null)} data-testid="memory-transfer-notice">
          {notice.text}
        </InlineNotice>
      ) : undefined}
      footer={<MechanismSettings refreshKey={importGeneration} onViewChange={setSettingsView} />}
    />
  );
}
