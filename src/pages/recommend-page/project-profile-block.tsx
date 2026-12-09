// v0.10.1 需求5 P3：管理 → 插件推荐 →「项目画像」——选一个项目，看它的标签
//（来源用小字标出），可增可删。
//
// 标签是新对话自动推荐的唯一依据之一（另一个是输入）：文件识别的标签每次读取
// 自动重算；智能体打的标签只增不减；这里删掉的进「已移除」，不再当作依据，
// 文件识别和智能体都加不回来——只有用户在这里再加回来才解除。
// 会话输入框点了「适合这个项目：…」跳到这里并选中那个项目（features/equipment/profile-nav）。

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { userFacingError } from "@/lib/user-facing-error";
import {
  addProjectTag,
  fetchProjectProfile,
  fetchProjectProfiles,
  removeProjectTag,
  type ProjectProfile,
} from "@/features/equipment/api";
import {
  peekProjectProfileFocus,
  subscribeProjectProfileFocus,
  takeProjectProfileFocus,
} from "@/features/equipment/profile-nav";
import type { Project } from "@/types";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** 来源 → i18n 键（后端的来源代码：file / agent / manual）。 */
const SOURCE_KEY: Record<string, { key: string; fallback: string }> = {
  file: { key: "equip.tagSourceFile", fallback: "文件识别" },
  agent: { key: "equip.tagSourceAgent", fallback: "智能体" },
  manual: { key: "equip.tagSourceManual", fallback: "手工" },
};

export function sourceLabel(source: string, t: (key: string, fallback: string) => string): string {
  const entry = SOURCE_KEY[source];
  return entry ? t(entry.key, entry.fallback) : source;
}

export function ProjectProfileBlock({ projects }: { projects?: Project[] }) {
  const { t } = useTranslation();
  // 选中的项目路径。初值取「跳过来时要选中的那个项目」，没有就取清单里第一个。
  const [selectedPath, setSelectedPath] = useState<string | null>(() => takeProjectProfileFocus());
  // 页面已经开着时又有人点了「适合这个项目：…」（比如分栏里两边同时在）：跟着切。
  const pendingFocus = useSyncExternalStore(subscribeProjectProfileFocus, peekProjectProfileFocus, peekProjectProfileFocus);
  useEffect(() => {
    if (!pendingFocus) return;
    takeProjectProfileFocus();
    setSelectedPath(pendingFocus);
  }, [pendingFocus]);
  const [known, setKnown] = useState<Array<{ path: string; label: string }>>([]);
  const [profile, setProfile] = useState<ProjectProfile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newTag, setNewTag] = useState("");
  const [busy, setBusy] = useState(false);

  // 可选的项目：有过画像的 ∪ 当前项目清单里的（按路径去重）。
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      // 读不到清单（命令报错、形状不对）就当没有：选项目那一栏照常能手动选，不炸这一页。
      try {
        const rows = await fetchProjectProfiles();
        if (cancelled) return;
        const byPath = new Map<string, string>();
        for (const row of Array.isArray(rows) ? rows : []) byPath.set(row.project_path, row.display_path);
        for (const project of projects ?? []) if (project.path && !byPath.has(project.path)) byPath.set(project.path, project.path);
        const list = [...byPath].map(([path, label]) => ({ path, label }));
        setKnown(list);
        setSelectedPath((prev) => prev ?? list[0]?.path ?? null);
      } catch {
        // 旁路数据：读不到就空着。
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projects]);

  const load = async (path: string) => {
    setError(null);
    const next = await fetchProjectProfile(path);
    setProfile(next);
    if (!next) setError(t("equip.profileLoadFailed", "读不到这个项目的标签"));
  };

  useEffect(() => {
    if (!selectedPath) {
      setProfile(null);
      return;
    }
    void load(selectedPath);
    // 换项目时重读。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPath]);

  const options = useMemo(() => {
    if (!selectedPath) return known;
    if (known.some((k) => k.path === selectedPath)) return known;
    return [{ path: selectedPath, label: profile?.display_path ?? selectedPath }, ...known];
  }, [known, selectedPath, profile?.display_path]);

  const run = async (action: () => Promise<ProjectProfile>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setProfile(await action());
    } catch (e) {
      setError(userFacingError(e));
    } finally {
      setBusy(false);
    }
  };

  const addTag = (tag: string) => {
    const trimmed = tag.trim();
    if (!trimmed || !selectedPath) return;
    setNewTag("");
    void run(() => addProjectTag(selectedPath, trimmed));
  };

  return (
    <section className="space-y-2 rounded-lg border border-l2 p-3" data-project-profile="">
      <div>
        <h4 className="text-xs font-medium text-foreground">{t("equip.profileTitle", "项目画像")}</h4>
        <p className="mt-0.5 text-2xs leading-snug text-muted-foreground">
          {t("equip.profileDesc", "新对话的推荐按这里的标签匹配。文件认出的技术栈每次打开项目自动更新，智能体在会话里补上项目是做什么的")}
        </p>
      </div>
      {options.length === 0 ? (
        <p className="text-2xs text-muted-foreground" data-project-profile-empty="">
          {t("equip.profileEmpty", "还没有项目的标签——打开一个项目的新对话后，这里会出现它")}
        </p>
      ) : (
        <>
          <select
            value={selectedPath ?? ""}
            onChange={(e) => setSelectedPath(e.target.value || null)}
            aria-label={t("equip.profileProjectPicker", "选择项目")}
            data-project-profile-picker=""
            className="h-7 w-full rounded-md border border-l2 bg-background px-1.5 text-xs outline-none focus:border-primary/50"
          >
            {options.map((option) => (
              <option key={option.path} value={option.path}>
                {option.label}
              </option>
            ))}
          </select>
          {profile && (
            <>
              {profile.tags.length === 0 ? (
                <p className="text-2xs text-muted-foreground" data-project-profile-notags="">
                  {t("equip.profileNoTags", "这个项目还没有标签")}
                </p>
              ) : (
                <div className="flex flex-wrap items-center gap-1.5">
                  {profile.tags.map((tag) => (
                    <span
                      key={`${tag.source}:${tag.tag}`}
                      data-profile-tag={tag.tag}
                      data-profile-source={tag.source}
                      className="inline-flex items-center gap-1 rounded-full border border-l2 bg-background px-2 py-0.5 text-xs text-foreground/85"
                    >
                      {tag.tag}
                      <span className="text-2xs text-muted-foreground/70">{sourceLabel(tag.source, t)}</span>
                      <button
                        type="button"
                        aria-label={t("equip.profileRemoveTag", "移除标签 {{tag}}", { tag: tag.tag })}
                        title={t("equip.profileRemoveTag", "移除标签 {{tag}}", { tag: tag.tag })}
                        disabled={busy}
                        onClick={() => void run(() => removeProjectTag(selectedPath!, tag.tag))}
                        className="rounded-full p-0.5 text-muted-foreground/70 transition-fast hover:bg-hover hover:text-foreground disabled:opacity-50"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
              {/* 已移除的标签：不再当作依据；能在这里加回来。 */}
              {profile.removed.length > 0 && (
                <div className="text-2xs text-muted-foreground" data-profile-removed="">
                  {t("equip.profileRemovedLabel", "已移除（不再当依据）：")}
                  {profile.removed.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      disabled={busy}
                      onClick={() => void run(() => addProjectTag(selectedPath!, tag))}
                      className={cn("ml-1 rounded-full border border-dashed border-l2 px-1.5 py-px line-through transition-fast hover:text-foreground disabled:opacity-50")}
                    >
                      {tag}
                    </button>
                  ))}
                </div>
              )}
              <div className="flex items-center gap-1.5">
                <input
                  value={newTag}
                  onChange={(e) => setNewTag(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addTag(newTag);
                    }
                  }}
                  placeholder={t("equip.profileAddPlaceholder", "加一个标签，比如：视频剪辑")}
                  aria-label={t("equip.profileAddTag", "加标签")}
                  data-project-profile-input=""
                  className="h-7 min-w-0 flex-1 rounded-md border border-l2 bg-background px-2 text-xs outline-none focus:border-primary/50"
                />
                <Button variant="outline" size="sm" className="h-7 shrink-0 px-2 text-2xs" disabled={busy || !newTag.trim()} onClick={() => addTag(newTag)}>
                  {t("equip.profileAddButton", "添加")}
                </Button>
              </div>
            </>
          )}
          {error && (
            <p role="alert" className="break-all text-2xs text-(--state-err-ink)">
              {error}
            </p>
          )}
        </>
      )}
    </section>
  );
}
