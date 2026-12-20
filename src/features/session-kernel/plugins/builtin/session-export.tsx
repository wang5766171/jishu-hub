import { FileDown, FolderDown, FolderSearch } from "lucide-react";
import i18next from "i18next";
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { SESSION_PLUGIN_CONTRACT_VERSION } from "../types";
import { devLog } from "@/lib/dev-log";
import type { SessionPluginDescriptor, SessionKernelContext } from "../types";
import { composeSessionMarkdown } from "../../capabilities/sources/export-engine";

/**
 * 会话导出插件（v0.9.2 需求1 M4，用户圈定首期 #18）——header-action 挂载点
 * 首个使用者。当前会话导出为 Markdown 文件，保存对话框选路径，后端命令落盘。
 *
 * v0.9.3 需求6：导出增强——① 工具调用摘要行（工具名 + 关键参数摘要，错误
 * 结果附输出片段）；② 图片引用（会话内嵌图片标记转 markdown 图片引用，
 * 路径为本地绝对路径，源文件保留时查看器可直接显示）。
 *
 * v0.10.2 需求13（确认42：与「导出会话」并列的按钮）：名下再挂两个头部动作，
 * 在有原始记录文件的会话上显示（评审修复 D26：按智能体能力位 SESSION_RECORD_FILE
 * 下发的 ctx.sessionMeta.hasSessionRecordFile 判定，不再按 agentId 写死；确认43，
 * 后端命令内还有同一道闸）：
 * ①「导出会话文件」——选目录 → 以会话标题建文件夹 → 后端复制原始会话文件
 *   和两个伴生文件（确认41/44）；
 * ②「打开会话原始目录」——后端答出原始文件路径 → 复用现成的
 *   reveal_in_file_manager 在资源管理器里选中那个文件。
 */

const t = (key: string, fallback: string, vars?: Record<string, unknown>) =>
  i18next.t(key, { defaultValue: fallback, ...vars });

/** 后端 export_session_files 的返回形状。 */
interface ExportSessionFilesResult {
  folder: string;
  files: string[];
  missed: number;
}

/** 后端 locate_session_record 的返回形状。 */
interface SessionRecordLocationResult {
  path: string | null;
  reason: string | null;
}

/** 用户可见的失败/结果反馈：宿主给了提示对话框就弹（v0.9.3 教训：静默吞错
 *  = 「点了没反应」），没给就退到 devLog。 */
function alertUser(ctx: SessionKernelContext, title: string, description: string): void {
  if (ctx.alertDialog) {
    ctx.alertDialog({ title, description });
    return;
  }
  devLog("plugin", `[session.export] ${title}: ${description}`);
}

async function exportSession(ctx: SessionKernelContext): Promise<void> {
  if (!ctx.messages || ctx.messages.length === 0) return;
  const suggested = `${(ctx.sessionTitle ?? "session").replace(/[\\/:*?"<>|]/g, "_")}.md`;
  const path = await save({
    defaultPath: suggested,
    filters: [{ name: "Markdown", extensions: ["md"] }],
  });
  if (!path) return;
  await invoke("export_text_file", { path, content: composeSessionMarkdown({ title: ctx.sessionTitle ?? null, sessionId: ctx.sessionId ?? null, messages: ctx.messages, t }) });
}

/** 「导出会话文件」（需求13 ①）：选目录 → 后端以会话标题建文件夹、复制原始
 *  会话文件和两个伴生文件（保持原名）。用户取消选目录 = 什么都不做。 */
async function exportSessionRecord(ctx: SessionKernelContext): Promise<void> {
  const sessionId = ctx.sessionId;
  if (!sessionId) return;
  const targetDir = await open({
    directory: true,
    multiple: false,
    title: t("sessionPlugins.export.pickDirectory", "选择导出目录"),
  });
  if (!targetDir) return;
  const result = await invoke<ExportSessionFilesResult>("export_session_files", {
    agentId: ctx.sessionMeta.agentId,
    sessionId,
    encodedName: ctx.sessionMeta.projectEncodedName,
    targetDir: String(targetDir),
    title: ctx.sessionTitle ?? "",
  });
  if (result.files.length === 0) {
    alertUser(
      ctx,
      t("sessionPlugins.export.exportFileAction", "导出会话文件"),
      t(
        "sessionPlugins.export.nothingToExport",
        "没有找到可导出的原始会话文件（发起中的段落还没有会话文件）。",
      ),
    );
    return;
  }
  ctx.devLog("[session.export] 已导出会话文件", {
    sessionId,
    folder: result.folder,
    count: result.files.length,
    missed: result.missed,
  });
  const missedNote =
    result.missed > 0
      ? t("sessionPlugins.export.exportMissedNote", "另有 {{count}} 个段落还没有会话文件，没有带上。", { count: result.missed })
      : "";
  alertUser(
    ctx,
    t("sessionPlugins.export.exportedTitle", "已导出会话文件"),
    t("sessionPlugins.export.exportedDesc", "已把 {{count}} 个文件复制到：\n{{folder}}", {
      count: result.files.length,
      folder: result.folder,
    }) + missedNote,
  );
}

/** 「打开会话原始目录」（需求13 ②）：后端答出当前段的原始文件路径 → 复用
 *  现成的 reveal_in_file_manager 在资源管理器里选中那个文件。 */
async function revealSessionRecord(ctx: SessionKernelContext): Promise<void> {
  const sessionId = ctx.sessionId;
  if (!sessionId) return;
  const result = await invoke<SessionRecordLocationResult>("locate_session_record", {
    agentId: ctx.sessionMeta.agentId,
    sessionId,
    encodedName: ctx.sessionMeta.projectEncodedName,
  });
  if (!result.path) {
    alertUser(
      ctx,
      t("sessionPlugins.export.openRecordFolderAction", "打开会话原始目录"),
      result.reason ??
        t("sessionPlugins.export.recordNotFound", "没有找到这个会话的原始会话文件。"),
    );
    return;
  }
  ctx.devLog("[session.export] 在资源管理器定位会话原始文件", { sessionId, path: result.path });
  await invoke("reveal_in_file_manager", { path: result.path });
}

export const sessionExportPlugin: SessionPluginDescriptor = {
  id: "session.export",
  displayNameKey: "sessionPlugins.export.name",
  displayNameFallback: "会话导出",
  descriptionKey: "sessionPlugins.export.description",
  descriptionFallback: "当前会话一键导出为 Markdown 文件",
  contractVersion: SESSION_PLUGIN_CONTRACT_VERSION,
  source: "builtin",
  permissions: ["read:messages", "write:file-dialog"],
  mounts: [
    {
      kind: "header-action",
      labelKey: "sessionPlugins.export.action",
      labelFallback: "导出会话",
      icon: FileDown,
      onClick: (ctx) => {
        void exportSession(ctx).catch((error) => devLog("ipc", "export session failed:", error));
      },
    },
    {
      kind: "header-action",
      labelKey: "sessionPlugins.export.exportFileAction",
      labelFallback: "导出会话文件",
      icon: FolderDown,
      // 评审修复 D26：显隐问能力位（宿主按智能体能力位 SESSION_RECORD_FILE 下发），
      // 不按 agentId 判断；旧宿主没下发这个可选段时按 false 隐藏。
      visible: (ctx) => ctx.sessionMeta.hasSessionRecordFile === true,
      onClick: (ctx) => {
        void exportSessionRecord(ctx).catch((error) => {
          devLog("ipc", "export session record failed:", error);
          alertUser(
            ctx,
            t("sessionPlugins.export.exportFileAction", "导出会话文件"),
            t("sessionPlugins.export.exportFailed", "导出会话文件失败：{{error}}", {
              error: String(error),
            }),
          );
        });
      },
    },
    {
      kind: "header-action",
      labelKey: "sessionPlugins.export.openRecordFolderAction",
      labelFallback: "打开会话原始目录",
      icon: FolderSearch,
      // 评审修复 D26：同上，问能力位不问身份。
      visible: (ctx) => ctx.sessionMeta.hasSessionRecordFile === true,
      onClick: (ctx) => {
        void revealSessionRecord(ctx).catch((error) => {
          devLog("ipc", "reveal session record failed:", error);
          alertUser(
            ctx,
            t("sessionPlugins.export.openRecordFolderAction", "打开会话原始目录"),
            t("sessionPlugins.export.openRecordFolderFailed", "打开会话原始目录失败：{{error}}", {
              error: String(error),
            }),
          );
        });
      },
    },
  ],
};

export { projectTextBlockForExport, toolSummaryLine, toolResultErrorLine } from "../../capabilities/sources/export-engine";
