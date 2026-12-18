/**
 * Shared message staging area — used by regular chat and task planning.
 *
 * When the agent is running, the user can type content that goes into the
 * staging area (not sent immediately). Staged messages can be:
 * - Edited (inline)
 * - Deleted
 * - Sent as "guide/steer" (for Jishu Agent: Pi steer; for others: stop+send)
 *
 * Reference: Codex Desktop's input behavior during agent output.
 */
import { useRef, useState } from "react";
import { Edit3, GripVertical, Send, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { InlineImages } from "@/components/sessions/inline-image";
import { FoldableUserContent } from "@/components/sessions/user-bubble-fold";

const STEER_NL = String.fromCharCode(10);
import { UserTextWithPills } from "./embedded-tools";
import type { SessionSendContext } from "@/features/session-kernel/kernel/steer-coordinator";

export interface StagedMessage {
  id: string;
  content: string;
  /** v0.9.4 需求8 补充：暂存即上传的附件标记行（批次/路径引用）——引导
   * 发送时附加到消息（与普通发送的图片标记块同形状），带图 steer 不丢附件。 */
  fileLines?: string[];
  /** v0.9.4 需求8 补充：附件原始引用（上传完成前暂持；上传后以 fileLines
   * 为准）。unknown[] + 调用方收敛类型，避免与 chat-input 的循环依赖。 */
  files?: unknown[];
  /** v0.9.8 需求3：入队时捕获的会话发送上下文——Route 2 自动发送按此投递
   * （跟会话走，与界面停留项目无关）。 */
  context: SessionSendContext;
  /** v0.9.8 评审修复轮 R2（裁决 4）：`compaction` = 一条排队的上下文压缩。
   *  回合进行中发起的压缩与普通消息等价处理——进待发送区、排在它前面的
   *  消息之后；轮到它且引擎空闲时执行压缩。内容就是命令原文，可拖动、
   *  编辑、删除。 */
  kind?: "compaction";
}

interface MessageStagingProps {
  messages: StagedMessage[];
  onEdit: (id: string, content: string) => void;
  onDelete: (id: string) => void;
  onSend: (id: string, content: string) => void;
  /** 需求11-3：拖拽调序（fromId 移到 toId 位置）。 */
  onReorder?: (fromId: string, toId: string) => void;
  sendLabel?: string;
  /** When set, a guide send is in flight — disable every send buttons so a
   *  rapid double-click (or stacking across messages) can't fire the send
   *  twice. Correctness is also enforced in the parent via a claimed-id set;
   *  this is the UX layer. */
  sendLoadingId?: string | null;
  /** 工具插件 id→显示名映射（pill 中文名渲染，评审 P2-6——修前传空映射
   *  回退显示英文 id，与其它三个展示面不一致）。 */
  toolNames?: Record<string, string>;
  /**
   * v0.10.2 需求15 批次02（E48）：给了它，这些条目在等主智能体出完方案（不是等这一轮回合）——
   * 「发送 / 引导」按钮收起（这时候引导会搅了正在出的方案），条目标上这句。那一轮结束由
   * Route 2 自动送出；不给（undefined）照旧。
   */
  heldNote?: string;
}

export function MessageStaging({
  messages,
  onEdit,
  onDelete,
  onSend,
  onReorder,
  sendLabel,
  sendLoadingId,
  toolNames,
  heldNote,
}: MessageStagingProps) {
  const { t } = useTranslation();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  // 需求11-3：拖拽调序——HTML5 原生（手柄发起，条目为落点）。
  const dragIdRef = useRef<string | null>(null);

  if (messages.length === 0) return null;

  const startEdit = (msg: StagedMessage) => {
    setEditingId(msg.id);
    setEditText(msg.content);
  };

  const confirmEdit = () => {
    if (editingId && editText.trim()) {
      onEdit(editingId, editText.trim());
    }
    setEditingId(null);
    setEditText("");
  };

  return (
    <div className="space-y-2">
      {messages.map((msg) => (
        <div
          key={msg.id}
          data-staged-message=""
          onDragOver={(e) => { if (onReorder && dragIdRef.current && dragIdRef.current !== msg.id) e.preventDefault(); }}
          onDrop={(e) => {
            if (onReorder && dragIdRef.current && dragIdRef.current !== msg.id) {
              e.preventDefault();
              onReorder(dragIdRef.current, msg.id);
            }
            dragIdRef.current = null;
          }}
          className="flex items-start gap-2 rounded-lg border border-l2 bg-fill px-3 py-2"
        >
          {editingId === msg.id ? (
            <div className="min-w-0 flex-1 space-y-2">
              <textarea
                value={editText}
                onChange={(e) => setEditText(e.target.value)}
                rows={2}
                autoFocus
                className="w-full resize-none rounded-md border border-input bg-background px-2 py-1 text-xs outline-none focus:ring-1 focus:ring-primary"
              />
              <div className="flex justify-end gap-1.5">
                {/* 次级按钮（取消）和主按钮（确认）用同一套组件：v0.10.1 需求1 A2-3 */}
                <Button type="button" variant="outline" size="xs" onClick={() => setEditingId(null)}>
                  {t("common.cancel")}
                </Button>
                <Button type="button" size="xs" onClick={confirmEdit} disabled={!editText.trim()}>
                  {t("common.confirm")}
                </Button>
              </div>
            </div>
          ) : (
            <>
              {onReorder && (
                <span
                  draggable
                  onDragStart={() => { dragIdRef.current = msg.id; }}
                  onDragEnd={() => { dragIdRef.current = null; }}
                  className="mt-0.5 shrink-0 cursor-grab text-muted-foreground/50 hover:text-muted-foreground"
                  title={t("sessions.stagingDrag", "拖动调整顺序")}
                >
                  <GripVertical className="h-3.5 w-3.5" />
                </span>
              )}
              <div className="min-w-0 flex-1 space-y-1.5">
                {/* v0.9.4 需求8 补充（用户截图：暂存卡片无图片）：附件缩略预览
                    ——fileLines（入列时已上传）组装为标记块喂 InlineImages，
                    图片显示缩略、非图片文件显示徽标。 */}
                {msg.fileLines && msg.fileLines.length > 0 && (
                  <InlineImages
                    text={STEER_NL + "[用户在本次对话中上传了以下文件，请使用 Read 工具查看对应的文件路径：]" + STEER_NL + msg.fileLines.join(STEER_NL) + STEER_NL}
                  />
                )}
                {/* v0.10.1 反馈#9：待发送区里的消息超长时最多显示 3 行（第 3 行裁一半），末尾「查看完整消息」
                    开浮层看全——和点「引导」之后的占位是同一个组件、同一个浮层。只影响显示，不改内容。 */}
                <FoldableUserContent lines={3} contentClassName="text-xs leading-5 text-foreground">
                  {/* v0.9.0 需求3：暂存预览为 compose 前原文（@[token] 字面显示），
                      tool_ids 快照在引导发送时才产生（见 chat-input composeOutgoing）。 */}
                  <UserTextWithPills text={msg.content} toolIds={[]} toolNames={toolNames ?? {}} />
                </FoldableUserContent>
                {/* v0.10.2 需求15 批次02（E48）：等主智能体出完方案的条目——标一句，不出去由按钮出去。 */}
                {heldNote !== undefined && <p className="text-2xs text-muted-foreground">{heldNote}</p>}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => startEdit(msg)}
                  title={t("common.edit")}
                  className="rounded p-1 text-muted-foreground hover:bg-hover hover:text-foreground"
                >
                  <Edit3 className="size-3" />
                </button>
                <button
                  type="button"
                  onClick={() => onDelete(msg.id)}
                  title={t("common.delete")}
                  className="rounded p-1 text-muted-foreground hover:bg-hover hover:text-(--state-err-ink)"
                >
                  <Trash2 className="size-3" />
                </button>
                {/* 排队的压缩条目没有「发送 / 引导」：它只按顺序轮到时执行（用户裁决 4
                    「不立即执行」）。输出过程中手动触发会中止正在跑的输出、把排在后面的
                    消息发进正在压缩的引擎。条目仍可编辑、删除、拖动。
                    v0.10.2 需求15 批次02：等主智能体出完方案的条目同样没有——这时候引导
                    会搅了正在出的方案，那一轮结束 Route 2 自动送出。 */}
                {msg.kind !== "compaction" && heldNote === undefined && (
                  <button
                    type="button"
                    onClick={() => onSend(msg.id, msg.content)}
                    disabled={Boolean(sendLoadingId)}
                    className={cn(
                      "flex items-center gap-1 rounded bg-primary px-2 py-0.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-40",
                    )}
                    title={sendLabel ?? t("sessions.interactionSubmit")}
                  >
                    <Send className="size-3" />
                    {sendLabel ?? t("sessions.steerSend")}
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      ))}
    </div>
  );
}
