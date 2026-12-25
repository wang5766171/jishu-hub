import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useInvoke, invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";
import {
  ConfigModelsZone,
  ConfigBehaviorZone,
  ConfigAdvancedZone,
} from "@/components/config/config-sections";
import { TemplateManager } from "@/components/config/template-manager";
import { BackupManager } from "@/components/config/backup-manager";
import {
  ConfigPageShell,
  AgentStatusBadge,
  CONFIG_SECTION_META,
} from "@/components/config/config-page-shell";
import { Button } from "@/components/ui/button";
import { Download, Save, Upload } from "lucide-react";
import type { ClaudeConfig } from "@/types";
import type { AdapterConfigPageProps } from "./index";
import { Skeleton } from "@/components/ui/skeleton";

/**
 * Config page for agents with structured (typed) configuration.
 * Used by: claude-code, codex, opencode.
 *
 * v0.7.4 需求2 R4/R5：侧边栏子页导航——模型设置 / 行为与权限 / 配置模版 /
 * 备份 / 高级设置五个独立页面。配置草稿提升到本组件持有，子页切换不丢未保存
 * 修改；保存/测试按钮常驻页头动作区。保存链路不变（save_config）。
 */
export function StructuredConfigPage({
  configSurface,
  activeAgent,
  agentRefreshKey,
  configTab = "models",
  switcherSlot,
}: AdapterConfigPageProps) {
  const { t } = useTranslation();
  const surface = configSurface.kind === "structured" ? configSurface : undefined;
  // v0.7.0 需求一：管理作用域 agent_id（load_config / export/import / save_config 必填）。
  const agentId = activeAgent?.id ?? "";

  const { data: config, loading, refetch } = useInvoke<ClaudeConfig>(
    agentId ? "load_config" : "",
    agentId ? { agentId } : undefined,
    agentRefreshKey,
  );

  // 草稿提升：子页切换时 ConfigXxxZone 卸载重挂，draft 留在本组件。
  // load_config 重取（保存/应用模板/导入后）时同步重置。
  const [draft, setDraft] = useState<ClaudeConfig | null>(null);
  useEffect(() => {
    setDraft(config ?? null);
  }, [config]);

  const update = useCallback((partial: Partial<ClaudeConfig>) => {
    setDraft((prev) => (prev ? { ...prev, ...partial } : prev));
  }, []);

  // v0.9.2 需求14（用户裁决：激活即生效）：激活类操作（选模型/启用渠道/
  // 切直连）**立即落盘**——原只写草稿，切页（配置页卸载）后草稿丢弃、
  // 激活回退。字段编辑仍走草稿+页头保存（需求11「保存即启用」语义）。
  // 落盘对象 = 当前草稿整体（顺带持久化未保存的字段改动，不丢数据）。
  const draftRef = useRef<ClaudeConfig | null>(null);
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  const commit = useCallback(
    (partial: Partial<ClaudeConfig>) => {
      const base = draftRef.current;
      if (!base) return;
      const next = { ...base, ...partial };
      setDraft(next);
      void invokeCommand("save_config", { agentId, config: next })
        .then(() => refetch())
        .catch((err) => devLog("ipc", "Failed to save config:", err));
    },
    [agentId, refetch],
  );

  const [saving, setSaving] = useState(false);
  const hasChanges =
    !!draft && !!config && JSON.stringify(draft) !== JSON.stringify(config);

  const handleSave = async () => {
    if (!draft) return;
    setSaving(true);
    try {
      await invokeCommand("save_config", { agentId, config: draft });
      refetch();
    } catch (err) {
      devLog("ipc", "Failed to save config:", err);
    } finally {
      setSaving(false);
    }
  };

  // v0.9.2 需求12-4：页头「测试连接」连同草稿级测试逻辑整体移除（用户
  // 裁决，与其他 agent 统一）——联调测试走渠道面板模型行 Zap 按钮。

  const handleExport = async () => {
    try {
      await invokeCommand("export_config_dialog", { agentId });
    } catch (err) {
      if (!String(err).includes("USER_CANCELLED")) {
        devLog("ipc", "Export failed:", err);
      }
    }
  };

  const handleImport = async () => {
    try {
      await invokeCommand("import_config_dialog", { agentId });
      refetch();
    } catch (err) {
      if (!String(err).includes("USER_CANCELLED")) {
        devLog("ipc", "Import failed:", err);
      }
    }
  };

  if (loading) {
    // 需求27 批次03：配置读取期画页面骨架（页头条 + 分区块），不再写「加载中」文字
    return (
      <ConfigPageShell switcherSlot={switcherSlot}>
        <div className="flex flex-col gap-4 py-4" data-config-page-loading="">
          <Skeleton className="h-5 w-48 rounded-md" />
          <Skeleton className="h-24 w-full rounded-lg" />
          <Skeleton className="h-24 w-full rounded-lg" />
          <Skeleton className="h-16 w-full rounded-lg" />
        </div>
      </ConfigPageShell>
    );
  }

  if (!config) {
    return (
      <ConfigPageShell switcherSlot={switcherSlot}>
        <div className="text-muted-foreground">{t("config.loadFailed")}</div>
      </ConfigPageShell>
    );
  }

  const meta = CONFIG_SECTION_META[configTab];

  return (
    <ConfigPageShell
      switcherSlot={switcherSlot}
      statusSlot={
        activeAgent ? (
          <AgentStatusBadge
            installed={activeAgent.health.installed}
            version={activeAgent.health.version}
          />
        ) : undefined
      }
      actionsSlot={
        <div className="flex items-center gap-2">
          {/* v0.9.2 需求12-4（用户裁决）：claude 页头「测试连接」去除——
              联调测试统一走渠道面板模型行的 Zap 按钮，与其他 agent 一致。 */}
          <Button onClick={handleSave} disabled={!hasChanges || saving} size="sm">
            <Save className="h-4 w-4" />
            {saving ? t("common.saving") : t("common.save")}
          </Button>
        </div>
      }
      title={t(meta.titleKey)}
      description={t(meta.descKey)}
    >
      {configTab === "models" && (
        <>
          {draft && (
            <ConfigModelsZone
              config={draft}
              onChange={update}
              onCommit={commit}
              surface={surface}
              agentId={agentId || undefined}
            />
          )}
        </>
      )}

      {configTab === "behavior" &&
        (draft ? <ConfigBehaviorZone config={draft} onChange={update} /> : null)}

      {configTab === "templates" && <TemplateManager onApplied={refetch} />}

      {/* R5/R6：备份独立子页；导入导出并入本页 */}
      {configTab === "backups" && (
        <div className="space-y-4">
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={handleExport}>
              <Download className="mr-2 h-3.5 w-3.5" />
              {t("config.export")}
            </Button>
            <Button variant="outline" size="sm" onClick={handleImport}>
              <Upload className="mr-2 h-3.5 w-3.5" />
              {t("config.import")}
            </Button>
          </div>
          <BackupManager onRestored={refetch} />
        </div>
      )}

      {configTab === "advanced" && (
        <>
          {draft && (
            <ConfigAdvancedZone config={draft} onChange={update} surface={surface} />
          )}
        </>
      )}
    </ConfigPageShell>
  );
}
