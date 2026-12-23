/**
 * 项目指令（M-r）：项目里的 CLAUDE.md / AGENTS.md 这类由各智能体自己读取的指令
 * 文件的查看与编辑入口。它们不走记忆注入链——hub 只做可视化：文件有哪些、在哪，
 * 由后端按智能体给清单（页面不按智能体 id 分支）。
 *
 * 形态：按文件一排标签页，标签上带「已存在 / 未创建」；选中后页面内文本域直接
 * 编辑，保存即写盘；文件不存在时保存即创建。零弹窗，未保存的修改留在内存草稿里。
 */
import { useCallback, useEffect, useId, useState } from "react";
import { FileText } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { SectionHeaderRow } from "@/components/ui/section-header-row";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { devLog } from "@/lib/dev-log";
import { errorText, projectInstructionList, projectInstructionRead, projectInstructionWrite } from "./api";
import { getTextDraft, setTextDraft, textDraftKey } from "./drafts";
import { InlineNotice, type NoticeTone } from "./notice";
import { useCtrlSave } from "./use-ctrl-save";
import { instructionFilePath, type ProjectInstructionFile } from "./types";

interface ProjectInstructionsPanelProps {
  /** 当前选中的智能体（决定有哪些指令文件）。空串 = 还没选。 */
  agentId: string;
  projectPath: string;
}

type Status = "loading" | "ready" | "error";

interface Notice {
  tone: NoticeTone;
  text: string;
}

/** 编辑区的行数随正文增长，超过上限后在框内滚动。 */
function editorRows(text: string): number {
  return Math.min(24, Math.max(8, text.split("\n").length + 1));
}

export function ProjectInstructionsPanel({ agentId, projectPath }: ProjectInstructionsPanelProps) {
  const { t } = useTranslation();
  const [files, setFiles] = useState<ProjectInstructionFile[] | null>(null);
  const [status, setStatus] = useState<Status>("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedLabel, setSelectedLabel] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState<Notice | null>(null);

  const loadList = useCallback(async () => {
    setStatus("loading");
    try {
      const list = await projectInstructionList(agentId, projectPath);
      setFiles(list);
      setStatus("ready");
      setLoadError(null);
      setSelectedLabel((previous) => (previous && list.some((file) => file.label === previous) ? previous : list[0]?.label ?? null));
    } catch (err) {
      devLog("ipc", "project instruction list failed", { error: errorText(err).slice(0, 200) });
      setLoadError(errorText(err));
      setStatus("error");
    }
  }, [agentId, projectPath]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  if (!agentId) {
    return (
      <p className="rounded-lg border border-dashed border-l2 px-4 py-6 text-center text-xs text-muted-foreground">
        {t("memory.projectInstructionsNoAgent")}
      </p>
    );
  }

  if (status === "loading" && files === null) {
    return (
      <div className="space-y-2">
        <Skeleton className="h-6 w-40" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }

  if (status === "error" && files === null) {
    return (
      <InlineNotice tone="error" onDismiss={() => void loadList()}>
        {t("memory.loadFailed", { reason: loadError ?? "" })}
      </InlineNotice>
    );
  }

  const selected = files?.find((file) => file.label === selectedLabel) ?? null;

  return (
    <div className="space-y-3" data-project-instructions="">
      {/* v0.10.3 需求17：区块标题行共用件（这里没有主操作，行尾不放东西） */}
      <SectionHeaderRow
        heading={
          <>
            <h3 className="text-sm font-medium">{t("memory.projectInstructionsTitle")}</h3>
            <p className="text-xs text-muted-foreground">{t("memory.projectInstructionsHint")}</p>
          </>
        }
      />

      {files && files.length === 0 ? (
        <p className="rounded-lg border border-dashed border-l2 px-4 py-6 text-center text-xs text-muted-foreground">
          {t("memory.projectInstructionsEmpty")}
        </p>
      ) : (
        <>
          <div role="tablist" aria-label={t("memory.projectInstructionsTitle")} className="flex flex-wrap gap-1">
            {(files ?? []).map((file) => (
              <button
                key={file.label}
                type="button"
                role="tab"
                aria-selected={file.label === selectedLabel}
                aria-label={file.label}
                title={instructionFilePath(file)}
                onClick={() => setSelectedLabel(file.label)}
                className={cn(
                  "flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs transition-fast",
                  file.label === selectedLabel ? "bg-active text-foreground" : "text-muted-foreground hover:bg-hover hover:text-foreground",
                )}
              >
                <FileText className="h-3 w-3" />
                {file.label}
                <Badge variant="outline" className="h-4 px-1.5 text-2xs">
                  {file.exists ? t("memory.instructionFileExists") : t("memory.instructionFileMissing")}
                </Badge>
              </button>
            ))}
          </div>
          {notice ? (
            <InlineNotice tone={notice.tone} onDismiss={() => setNotice(null)}>{notice.text}</InlineNotice>
          ) : null}
          {status === "error" ? (
            <InlineNotice tone="error" onDismiss={() => void loadList()}>
              {t("memory.loadFailed", { reason: loadError ?? "" })}
            </InlineNotice>
          ) : null}
          {selected ? (
            <ProjectInstructionEditor
              key={`${selected.label}:${revision}`}
              agentId={agentId}
              projectPath={projectPath}
              file={selected}
              onSaved={async () => {
                await loadList();
                setRevision((n) => n + 1);
                setNotice({ tone: "success", text: t("memory.saved") });
              }}
            />
          ) : null}
        </>
      )}
    </div>
  );
}

interface ProjectInstructionEditorProps {
  agentId: string;
  projectPath: string;
  file: ProjectInstructionFile;
  /** 保存成功：外层刷新清单（不存在的文件保存后变成「已存在」）。 */
  onSaved: () => Promise<void>;
}

function ProjectInstructionEditor({ agentId, projectPath, file, onSaved }: ProjectInstructionEditorProps) {
  const { t } = useTranslation();
  const draftKey = textDraftKey(agentId, projectPath, file.label);
  const contentId = useId();
  // 磁盘上的正文；null = 还在读。
  const [disk, setDisk] = useState<string | null>(null);
  const [draft, setDraft] = useState(() => getTextDraft(draftKey) ?? "");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    projectInstructionRead(agentId, projectPath, file.label)
      .then((content) => {
        if (cancelled) return;
        setDisk(content);
        // 没有暂存草稿时从磁盘现状起步；有草稿（上次没保存就切走了）则保留。
        if (getTextDraft(draftKey) === null) setDraft(content);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        devLog("ipc", "project instruction read failed", { label: file.label, error: errorText(err).slice(0, 200) });
        setLoadError(errorText(err));
        setDisk("");
      });
    return () => {
      cancelled = true;
    };
  }, [agentId, projectPath, file.label, draftKey]);

  const ready = disk !== null;
  const dirty = ready && draft !== (disk ?? "");

  const edit = (next: string) => {
    setDraft(next);
    setTextDraft(draftKey, next === (disk ?? "") ? null : next);
    setError(null);
  };

  const handleSave = async () => {
    if (!ready || saving || !dirty) return;
    setSaving(true);
    try {
      await projectInstructionWrite(agentId, projectPath, file.label, draft);
      setDisk(draft);
      setTextDraft(draftKey, null);
      setError(null);
      await onSaved();
    } catch (err) {
      devLog("ipc", "project instruction write failed", { label: file.label, error: errorText(err).slice(0, 200) });
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const onKeyDown = useCtrlSave(() => { void handleSave(); });

  return (
    <div className="space-y-2" onKeyDown={onKeyDown}>
      {dirty ? (
        <InlineNotice tone="info" data-testid="project-instruction-unsaved">
          {t("memory.unsavedTitle")}
          <span className="text-muted-foreground"> · {t("memory.unsavedHint")}</span>
        </InlineNotice>
      ) : null}
      {loadError ? <InlineNotice tone="error">{loadError}</InlineNotice> : null}
      {error ? <InlineNotice tone="error" onDismiss={() => setError(null)}>{error}</InlineNotice> : null}
      <div>
        <Label htmlFor={contentId} className="text-xs text-muted-foreground">
          {file.label}
          <span className="font-normal"> · {instructionFilePath(file)}</span>
        </Label>
        {ready ? (
          <textarea
            id={contentId}
            value={draft}
            onChange={(e) => edit(e.target.value)}
            onKeyDown={onKeyDown}
            spellCheck={false}
            placeholder={file.exists ? undefined : t("memory.instructionFilePlaceholder")}
            rows={editorRows(draft)}
            className="mt-1 w-full resize-y rounded-md border border-input bg-transparent p-3 font-mono text-xs leading-relaxed outline-none transition-[color,box-shadow] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
          />
        ) : (
          <Skeleton className="mt-1 h-40 w-full" />
        )}
      </div>
      <div className="flex items-center gap-2">
        {dirty && !file.exists ? (
          <span className="text-2xs text-muted-foreground" data-testid="project-instruction-create-hint">{t("memory.saveCreatesHint")}</span>
        ) : null}
        {dirty ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={saving}
            onClick={() => {
              setDraft(disk ?? "");
              setTextDraft(draftKey, null);
              setError(null);
            }}
          >
            {t("memory.discard")}
          </Button>
        ) : null}
        <div className="flex-1" />
        <Button size="sm" variant={dirty ? "default" : "outline"} onClick={() => void handleSave()} disabled={!dirty || saving}>
          {saving ? t("common.saving") : t("memory.save")}
        </Button>
      </div>
    </div>
  );
}
