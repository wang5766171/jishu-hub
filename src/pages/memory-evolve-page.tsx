// v0.10.0 需求1：记忆与进化页（管理页「记忆与指令」分组 · 子页 2，04 §三）。
// 全局记忆的主页面：主从布局（列表 + 编辑区）在 MemoryManager 里（项目页共用），
// 这一层只负责全局页独有的三样——添加之外的动作（导入 / 导出）、导入面板、页底
// 的机制设置。全部页面内形态，零弹窗。
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { devLog } from "@/lib/dev-log";
import {
  errorText, memoryExport, memoryImportApply, memoryImportPreview, pickExportPath, pickImportPath,
} from "@/features/memory/api";
import { clearInstructionDraft, clearLayerDrafts } from "@/features/memory/drafts";
import { MechanismSettings } from "@/features/memory/mechanism-settings";
import { MemoryManager } from "@/features/memory/memory-manager";
import { ImportPanel, MemoryTransferButtons } from "@/features/memory/memory-transfer";
import { InlineNotice, type NoticeTone } from "@/features/memory/notice";
import type { ImportMode, ImportPreview, ImportResult, MemorySettingsView } from "@/features/memory/types";

interface ImportSession {
  path: string;
  preview: ImportPreview;
}

interface Notice {
  tone: NoticeTone;
  text: string;
}

export function MemoryEvolvePage() {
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
