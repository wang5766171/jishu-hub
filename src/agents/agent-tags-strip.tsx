/**
 * 智能体管理页的标签区（v0.10.3 需求1，确认14）：当前智能体身上有哪些「角色」标签，
 * 能加、能改、能删。标签是主智能体遵从用户要求后贴的那种（「代码审核」这类，名字由它起、
 * 意思一样的沿用已有的）；在这里加 / 改 / 删的每一次都进智能体任务数据集的台账，推荐按
 * 「现在还挂着标签」算——删掉的标签下一次出方案就不再按那个角色推。
 *
 * 所有适配器形态（structured / model_store / raw / unsupported）的配置页共用这一块，
 * 挂在 ConfigPage 的切换器下面。
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Plus, X, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  addCommandCenterAgentTag,
  deleteCommandCenterAgentTag,
  listCommandCenterAgentTags,
  renameCommandCenterAgentTag,
  type CommandCenterAgentTag,
} from "@/features/command-center/api";

export function AgentTagsStrip({ agentId }: { agentId: string | null }) {
  const { t } = useTranslation();
  const [tags, setTags] = useState<CommandCenterAgentTag[] | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  /** 上一次加 / 改 / 删没成功的原因（给人看的一句；下一次动作开始就清）。 */
  const [actionError, setActionError] = useState<string | null>(null);

  const reload = useCallback(async (wanted: string | null) => {
    if (wanted === null) {
      setTags(null);
      return;
    }
    try {
      const all = await listCommandCenterAgentTags();
      setTags(all.filter((tag) => tag.agent_id === wanted));
    } catch {
      // 指挥台没启动（档案库打不开）：标签区显示不可用，不打断管理页。
      setTags(null);
    }
  }, []);

  useEffect(() => {
    void reload(agentId);
    setDraft("");
    setEditing(null);
    setActionError(null);
  }, [agentId, reload]);

  if (agentId === null) return null;
  const mine = tags ?? [];

  // 加 / 改 / 删任一失败都要让人看见：静默吞掉 = 「点了没反应」（v0.10.2 需求13 定的规矩）。
  // 失败原因贴在标签区下面一行，下一次动作开始就清。
  const run = async (job: () => Promise<unknown>) => {
    setBusy(true);
    setActionError(null);
    try {
      await job();
      await reload(agentId);
    } catch (error) {
      setActionError(String(error).slice(0, 200));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-1.5 border-b border-l1 px-5 py-3" data-agent-tags={agentId}>
      <p className="text-xs font-medium text-foreground">{t("manage.agentTags.title")}</p>
      <p className="text-2xs leading-snug text-muted-foreground">{t("manage.agentTags.hint")}</p>
      <div className="flex flex-wrap items-center gap-1.5">
        {tags === null ? (
          <span className="text-2xs text-muted-foreground">{t("manage.agentTags.unavailable")}</span>
        ) : (
          mine.map((tag) => (
            <span
              key={tag.tag}
              className="flex items-center gap-1 rounded-md border border-l2 bg-fill px-1.5 py-0.5 text-2xs text-foreground"
              data-agent-tag={tag.tag}
            >
              {editing === tag.tag ? (
                <>
                  <input
                    value={editDraft}
                    autoFocus
                    onChange={(e) => setEditDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && editDraft.trim() !== "" && editDraft.trim() !== tag.tag) {
                        void run(async () => {
                          await renameCommandCenterAgentTag(agentId, tag.tag, editDraft.trim());
                          setEditing(null);
                        });
                      }
                      if (e.key === "Escape") setEditing(null);
                    }}
                    aria-label={t("manage.agentTags.renameInput")}
                    data-agent-tag-rename-input=""
                    className="w-24 rounded border border-l3 bg-background px-1 text-2xs outline-none focus:border-ring"
                  />
                  <button
                    type="button"
                    disabled={busy || editDraft.trim() === "" || editDraft.trim() === tag.tag}
                    title={t("manage.agentTags.rename")}
                    aria-label={t("manage.agentTags.rename")}
                    data-agent-tag-rename-confirm=""
                    className="text-muted-foreground hover:text-foreground disabled:opacity-40"
                    onClick={() =>
                      void run(async () => {
                        await renameCommandCenterAgentTag(agentId, tag.tag, editDraft.trim());
                        setEditing(null);
                      })
                    }
                  >
                    <Pencil className="h-3 w-3" aria-hidden />
                  </button>
                  <button
                    type="button"
                    title={t("manage.agentTags.cancel")}
                    aria-label={t("manage.agentTags.cancel")}
                    data-agent-tag-rename-cancel=""
                    className="text-muted-foreground hover:text-foreground"
                    onClick={() => setEditing(null)}
                  >
                    <X className="h-3 w-3" aria-hidden />
                  </button>
                </>
              ) : (
                <>
                  {tag.tag}
                  <button
                    type="button"
                    disabled={busy}
                    title={t("manage.agentTags.rename")}
                    aria-label={t("manage.agentTags.renameAria", { tag: tag.tag })}
                    data-agent-tag-edit={tag.tag}
                    className="text-muted-foreground hover:text-foreground disabled:opacity-40"
                    onClick={() => {
                      setEditing(tag.tag);
                      setEditDraft(tag.tag);
                    }}
                  >
                    <Pencil className="h-3 w-3" aria-hidden />
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    title={t("manage.agentTags.delete")}
                    aria-label={t("manage.agentTags.deleteAria", { tag: tag.tag })}
                    data-agent-tag-delete={tag.tag}
                    className="text-muted-foreground hover:text-foreground disabled:opacity-40"
                    onClick={() => void run(() => deleteCommandCenterAgentTag(agentId, tag.tag))}
                  >
                    <X className="h-3 w-3" aria-hidden />
                  </button>
                </>
              )}
            </span>
          ))
        )}
        {tags !== null && mine.length === 0 && (
          <span className="text-2xs text-muted-foreground" data-agent-tags-empty="">
            {t("manage.agentTags.empty")}
          </span>
        )}
      </div>
      <div className="flex items-center gap-1.5">
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && draft.trim() !== "") {
              void run(async () => {
                await addCommandCenterAgentTag(agentId, draft.trim());
                setDraft("");
              });
            }
          }}
          placeholder={t("manage.agentTags.addPlaceholder")}
          aria-label={t("manage.agentTags.addAria")}
          data-agent-tag-add-input=""
          disabled={tags === null || busy}
          className="h-6 w-40 text-2xs"
        />
        <Button
          variant="outline"
          size="icon-xs"
          disabled={tags === null || busy || draft.trim() === ""}
          title={t("manage.agentTags.add")}
          aria-label={t("manage.agentTags.add")}
          data-agent-tag-add=""
          onClick={() =>
            void run(async () => {
              await addCommandCenterAgentTag(agentId, draft.trim());
              setDraft("");
            })
          }
        >
          <Plus className="h-3 w-3" aria-hidden />
        </Button>
      </div>
      {actionError !== null && (
        <p className="text-2xs text-(--state-warn-ink)" data-agent-tags-error="" role="alert">
          {t("manage.agentTags.actionFailed", { message: actionError })}
        </p>
      )}
    </div>
  );
}
