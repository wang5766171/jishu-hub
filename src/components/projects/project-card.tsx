import { Card, CardContent } from "@/components/ui/card";
import { FolderOpen, FileText, MessageSquare, MoreVertical, Pencil as PencilIcon, MessageSquareText, CircleSlash, Brain, Clock } from "lucide-react";
import { cn } from "@/lib/utils";
import { projectDisplayName } from "@/lib/project-display-name";
import { useTranslation } from "react-i18next";
import { useEffect, useId, useState, useRef, type KeyboardEvent } from "react";
import { useDismiss } from "@/hooks/use-dismiss";
import { requestProjectSection } from "@/features/memory/project-section-nav";
import type { Project, ProjectMeta } from "@/types";

interface ProjectCardProps {
  project: Project;
  selected: boolean;
  onClick: () => void;
  meta?: ProjectMeta;
  managementMode?: boolean;
  checked?: boolean;
  onCheck?: () => void;
  mergedCount?: number;
  onTagClick?: (tag: string) => void;
  onEnterChat?: () => void;
  agentNames?: Record<string, string>;
}

export function ProjectCard({
  project,
  selected,
  onClick,
  meta,
  managementMode,
  checked,
  onCheck,
  mergedCount,
  onTagClick,
  onEnterChat,
  agentNames = {},
}: ProjectCardProps) {
  const { t } = useTranslation();
  const displayName = projectDisplayName(project, meta, t);
  const [menuOpen, setMenuOpen] = useState(false);
  const [agentsExpanded, setAgentsExpanded] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // 展开的那一块的 id：触发钮用 aria-controls 指过去
  const menuId = useId();

  // 点外面关、按 Esc 关（v0.10.1 需求1 A2-2）
  useDismiss(menuRef, menuOpen, () => setMenuOpen(false));

  /** 用键盘打开菜单（在「更多操作」上按 ↓）：菜单画出来以后焦点放进第一项。 */
  const focusMenuOnOpen = useRef(false);
  useEffect(() => {
    if (!menuOpen || !focusMenuOnOpen.current) return;
    focusMenuOnOpen.current = false;
    menuRef.current?.querySelector<HTMLButtonElement>("[data-project-menu-item]")?.focus();
  }, [menuOpen]);

  /**
   * 菜单这一块（触发钮 + 菜单）上的按键：
   * - ↑ / ↓：没开时 ↓ 开菜单并停到第一项；开着时在三项之间走（焦点在触发钮上就进菜单，在菜单项上就
   *   挪到下一项 / 上一项，到头绕回另一头）。回车照常是点它。
   * - Esc：收起，并把焦点还给「更多操作」（v0.10.1 评审 ⑲：以前菜单一卸载，焦点掉到页面上）。
   *   这里的 preventDefault 是给 useDismiss 看的——这次 Esc 这里处理了，它不再关一遍。
   * - Tab：焦点要离开这一块时（最后一项往前、触发钮往回）菜单跟着收起，不留一个没人管的菜单在页面上。
   *
   * 菜单项还是普通的按钮（不改成 menuitem 角色）：界面自动化和既有用例都是按「按钮 + 名字」找它们的（E208）。
   */
  const handleMenuKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && menuOpen) {
      event.preventDefault();
      setMenuOpen(false);
      triggerRef.current?.focus();
      return;
    }
    if (event.key === "Tab" && menuOpen) {
      const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-project-menu-item]")];
      const focused = document.activeElement;
      // 先把焦点挪回触发钮再收起：最后一项一卸载，浏览器不知道下一站该是谁；从触发钮接着 Tab，落的还是原来那一站
      if (!event.shiftKey && focused === items[items.length - 1]) triggerRef.current?.focus();
      else if (!(event.shiftKey && focused === triggerRef.current)) return;
      setMenuOpen(false);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    if (!menuOpen) {
      focusMenuOnOpen.current = true;
      setMenuOpen(true);
      return;
    }
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-project-menu-item]")];
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      at < 0
        ? event.key === "ArrowDown"
          ? 0
          : items.length - 1
        : (at + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
    items[next]?.focus();
  };

  const handleCardClick = () => {
    if (managementMode) return;
    onEnterChat?.();
  };

  const projectAgents = (project.agent_ids ?? []).map((id) => ({
    id,
    label: agentNames[id] || id,
  }));
  const visibleAgents = agentsExpanded ? projectAgents : projectAgents.slice(0, 2);

  return (
    <Card
      className={cn(
        // 卡片 14px 圆角、不铺投影（v0.10.1 需求1 E-3：圆角和光效走令牌，和别的卡片一个档次）
        "relative rounded-lg shadow-none transition-colors hover:border-primary/50",
        !managementMode && "cursor-pointer",
        selected && "border-primary ring-1 ring-primary/20"
      )}
      onClick={handleCardClick}
    >
      {managementMode && (
        <div
          className="absolute top-2 left-2 z-10"
          onClick={(e) => {
            e.stopPropagation();
            onCheck?.();
          }}
        >
          <input
            type="checkbox"
            checked={checked}
            className="h-4 w-4"
          />
        </div>
      )}
      {mergedCount != null && mergedCount > 0 && (
        <div className="absolute top-2 right-2 z-10">
          <span className="inline-flex items-center px-1.5 py-0.5 text-2xs bg-primary/10 text-primary-ink rounded">
            {t("projects.mergedCount", { count: mergedCount })}
          </span>
        </div>
      )}
      <CardContent className="p-4">
        <div className="flex items-start justify-between">
          <div className="flex items-center gap-2 min-w-0">
            <FolderOpen className="h-4 w-4 text-muted-foreground shrink-0" />
            <h3 className="font-medium truncate">{displayName}</h3>
          </div>
          {!mergedCount && project.has_claude_md && (
            <FileText className="h-4 w-4 shrink-0 text-[var(--icon-success)]" aria-label={t("projects.claudeMd")} />
          )}
        </div>
        {meta?.custom_name && (
          <p className="mt-0.5 truncate text-xs text-muted-foreground">
            {project.name}
          </p>
        )}

        {/* v0.10.1 需求1 E-3：卡片的主信息——会话数、最后活跃，紧跟在名称下面（原来是小字挤在卡片底部） */}
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm" data-project-stats="">
          <span className="flex items-center gap-1.5 font-medium text-foreground">
            <MessageSquare className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            {t("projects.sessionCount", { count: project.session_count })}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
            <Clock className="h-3.5 w-3.5 shrink-0" />
            {t("projects.lastActive")}
            <span className="truncate text-foreground tabular-nums" title={project.last_active ?? undefined}>
              {project.last_active ?? t("projects.neverActive")}
            </span>
          </span>
        </div>

        {projectAgents.length > 0 ? (
          <div className="mt-2 flex flex-wrap items-center gap-1">
            {visibleAgents.map((agent) => (
              <span
                key={agent.id}
                className="inline-flex max-w-[8rem] items-center rounded-full border border-l2 bg-muted/60 px-1.5 py-0.5 text-2xs text-muted-foreground"
                title={agent.label}
              >
                <span className="truncate">{agent.label}</span>
              </span>
            ))}
            {projectAgents.length > 2 && (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  setAgentsExpanded((expanded) => !expanded);
                }}
                className="inline-flex items-center rounded-full border border-l2 px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
                title={t("projects.viewAllAgents")}
              >
                {agentsExpanded ? t("projects.collapseAgents") : `+${projectAgents.length - 2}`}
              </button>
            )}
          </div>
        ) : (
          <div className="mt-2 flex flex-wrap items-center gap-1">
            <span
              className="inline-flex items-center gap-1 rounded-full border border-dashed border-l2 bg-muted/30 px-1.5 py-0.5 text-2xs italic text-muted-foreground/80"
              title={t("projects.untrackedHint")}
            >
              <CircleSlash className="h-2.5 w-2.5" />
              {t("projects.untracked")}
            </span>
          </div>
        )}
        <p className="mt-1 truncate text-xs text-muted-foreground" title={project.path}>
          {project.path}
        </p>
        {meta?.tags && meta.tags.length > 0 && (
          <div className="flex gap-1 mt-1 flex-wrap">
            {meta.tags.slice(0, 2).map(tag => (
              <span
                key={tag}
                className="inline-flex items-center px-1.5 py-0.5 text-2xs bg-secondary text-secondary-foreground rounded cursor-pointer hover:bg-primary/20 hover:text-primary-ink transition-colors"
                onClick={(e) => { e.stopPropagation(); onTagClick?.(tag); }}
              >
                {tag}
              </span>
            ))}
            {meta.tags.length > 2 && (
              <span className="inline-flex items-center px-1.5 py-0.5 text-2xs bg-muted text-muted-foreground rounded">
                +{meta.tags.length - 2}
              </span>
            )}
          </div>
        )}
        {/* v0.10.1 需求1 E-3：卡片的操作都在这个菜单里（编辑 / 项目记忆 / 进入会话）；管理模式下不出菜单 */}
        <div className="mt-2 flex items-center justify-end">
          {!managementMode && (
            <div className="relative" ref={menuRef} onKeyDown={handleMenuKeys}>
              {/* 不声明 aria-haspopup="menu"（v0.10.1 评审 ⑲）：菜单项是普通按钮、不是 ARIA 菜单（E208），
                  声明了 menu 读屏却走到一串按钮，两头对不上。按实际的样子说：这是一个能展开的东西，
                  展开后是以「更多操作」为名的一组按钮 */}
              <button
                ref={triggerRef}
                type="button"
                className="h-6 w-6 flex items-center justify-center rounded hover:bg-hover transition-fast"
                aria-label={t("projects.moreActions")}
                title={t("projects.moreActions")}
                aria-expanded={menuOpen}
                aria-controls={menuOpen ? menuId : undefined}
                onClick={(e) => { e.stopPropagation(); setMenuOpen(!menuOpen); }}
              >
                <MoreVertical className="h-3.5 w-3.5" />
              </button>
              {menuOpen && (
                // 菜单项是普通的按钮：界面自动化和既有用例都按「按钮 + 名字」找它们，不换成 menuitem 角色
                <div
                  id={menuId}
                  role="group"
                  aria-label={t("projects.moreActions")}
                  data-project-menu=""
                  className="absolute bottom-full right-0 z-20 mb-1 w-40 overflow-hidden rounded-md border border-l2 bg-[image:var(--surface-panel)] p-1 shadow-prominent"
                >
                  <button
                    type="button"
                    data-project-menu-item=""
                    className="flex min-h-(--row-h) w-full items-center gap-2 rounded-sm px-2.5 text-left text-xs text-foreground transition-fast hover:bg-hover"
                    onClick={(e) => { e.stopPropagation(); setMenuOpen(false); onClick(); }}
                  >
                    <PencilIcon className="h-3 w-3" />
                    {t("common.edit")}
                  </button>
                  {/* v0.10.0 需求1：项目记忆入口——打开项目详情并直接落到记忆页签
                      （请求经 project-section-nav 带给详情面板）。 */}
                  <button
                    type="button"
                    data-project-menu-item=""
                    className="flex min-h-(--row-h) w-full items-center gap-2 rounded-sm px-2.5 text-left text-xs text-foreground transition-fast hover:bg-hover"
                    onClick={(e) => { e.stopPropagation(); setMenuOpen(false); requestProjectSection(project.encoded_name, "memory"); onClick(); }}
                  >
                    <Brain className="h-3 w-3" />
                    {t("memory.projectTitle")}
                  </button>
                  <button
                    type="button"
                    data-project-menu-item=""
                    className="flex min-h-(--row-h) w-full items-center gap-2 rounded-sm px-2.5 text-left text-xs text-foreground transition-fast hover:bg-hover"
                    onClick={(e) => { e.stopPropagation(); setMenuOpen(false); onEnterChat?.(); }}
                  >
                    <MessageSquareText className="h-3 w-3" />
                    {t("projects.enterChat")}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
