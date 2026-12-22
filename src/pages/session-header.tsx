/**
 * 会话头（v0.10.1 需求1 定样；v0.10.3 需求6 改版）。
 *
 * 样子：标题区（标题 + 会话号 + 「…」）｜身份区（智能体 + 模型，只读）｜分界线｜右上角三个钮
 * （文件夹〔新加，打开项目目录〕、打开终端、重命名）。以前排在按钮行末尾的插件动作改收进「…」菜单
 * 第二组（挂载点契约不动，见 session-plugin-actions 的 useSessionPluginMenuItems）；刷新、悬浮窗口
 * 同收进菜单第一组。交互参考 ZCode：点「…」展开、点外面或 Esc 收起（useDismiss）；分两组中间一条
 * 分隔线；不能点的灰掉并在旁边写原因；插件动作变多菜单跟着变长，不另起二级菜单。
 *
 * 短号（D1 甲并入，v0.10.3）：显示的永远是会话号的前缀；同一项目里前 8 位撞了就自动多显示几位、
 * 到能分清为止，不重复时仍是 8 位——短号口径不变，测试积木照旧。落在标题区（会话号那一处）。
 *
 * 悬浮窗口的小会话头不在这里：悬浮窗（floating-session.tsx）的标题栏现在就没有这排会话按钮，
 * 本批不往里加（确认32 后半的开发时定结论，写在该需求的 02）。
 */
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { FolderOpen, MoreHorizontal, Pencil, PictureInPicture2, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useDismiss } from "@/hooks/use-dismiss";
import { useInstallSpotlight } from "@/features/session-kernel/shell/install-spotlight";
import { listSessionPlugins } from "@/features/session-kernel/plugins/registry";
import { cn } from "@/lib/utils";
import { TerminalIcon } from "./chat-page-utils";

/** 「…」菜单项的形状（第一组固定动作 + 第二组插件动作共用）。 */
export interface SessionMenuItem {
  key: string;
  label: string;
  icon?: ComponentType<{ className?: string }>;
  /** 执行（插件动作由数据源 hook 负责「执行前确认」）。 */
  run(): void;
}

/**
 * 会话头短号的显示位数（D1 甲，v0.10.3 需求6）：同项目里别的会话号与它前 8 位
 * 相同时自动加长到能分清；不重复时仍是 8 位。纯函数：登录表（会话号清单）不给
 * 时按 8 位。不改短号口径——显示的永远是前缀，只是位数可能多于 8。
 */
export function sessionShortIdLength(selectedId: string, allIds?: readonly string[] | null): number {
  const id = typeof selectedId === "string" ? selectedId : "";
  const MIN = 8;
  if (!id || id.length <= MIN) return id.length;
  const others = (allIds ?? []).filter((other) => other !== id);
  let len = MIN;
  while (len < id.length && others.some((other) => other.startsWith(id.slice(0, len)))) len += 1;
  return len;
}

/**
 * 「打开项目目录」文件夹钮（v0.10.3 需求6 新加）：用系统的文件管理器打开会话
 * 实际所在（或当前项目）的目录。对不在项目目录里的会话按它实际所在的目录打开
 * （确认32）；拿不到目录时灰掉并写原因。打开动作由外面接（失败弹窗在调用侧）。
 */
export function SessionFolderButton({
  dir,
  onOpen,
}: {
  /** 要打开的目录；null = 没有可打开的目录（灰掉）。 */
  dir: string | null;
  onOpen: (dir: string) => void;
}) {
  const { t } = useTranslation();
  const label = t("sessions.openProjectDir", "打开项目目录");
  const hint = dir ? label : t("sessions.openProjectDirUnavailable", "没有可打开的目录");
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      onClick={() => {
        if (dir) onOpen(dir);
      }}
      disabled={!dir}
      title={hint}
      aria-label={hint}
      data-open-project-dir=""
    >
      <FolderOpen className="h-3.5 w-3.5" />
    </Button>
  );
}

/** 「…」菜单的面板与行（两组 + 分隔线 + 灰态写原因），供 SessionHeaderBar 内部用。 */
function SessionOverflowMenu({
  open,
  refreshLabel,
  refreshDisabled,
  refreshDisabledReason,
  refreshSpinning,
  onRefresh,
  floatLabel,
  onFloat,
  pluginItems,
  onClose,
}: {
  open: boolean;
  refreshLabel: string;
  refreshDisabled: boolean;
  refreshDisabledReason: string | null;
  refreshSpinning: boolean;
  onRefresh: () => void;
  floatLabel: string;
  onFloat: () => void;
  pluginItems: SessionMenuItem[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  if (!open) return null;
  const itemClass =
    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-2xs text-muted-foreground hover:bg-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-40";
  return (
    <div
      role="menu"
      aria-label={t("sessions.moreActions", "更多操作")}
      className="absolute left-0 top-full z-30 mt-1 w-56 rounded-lg border border-l3 bg-popover/95 p-1 shadow-prominent backdrop-menu"
      data-session-overflow-menu=""
    >
      {/* 第一组：会话自己的操作 */}
      <button
        type="button"
        role="menuitem"
        disabled={refreshDisabled}
        aria-disabled={refreshDisabled || undefined}
        title={refreshDisabledReason ?? refreshLabel}
        onClick={() => {
          onClose();
          onRefresh();
        }}
        className={itemClass}
      >
        <RotateCw className={cn("h-3.5 w-3.5 shrink-0", refreshSpinning && "animate-spin")} />
        <span className="truncate">{refreshLabel}</span>
        {/* 不能点的灰掉并在旁边写原因（确认31）——和原来按钮上的提示一致 */}
        {refreshDisabled && refreshDisabledReason ? (
          <span className="ml-auto shrink-0 pl-2 text-2xs text-muted-foreground/60">{refreshDisabledReason}</span>
        ) : null}
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          onFloat();
        }}
        className={itemClass}
      >
        <PictureInPicture2 className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">{floatLabel}</span>
      </button>
      {/* 第二组：插件动作——没有可见动作时整组不画（分隔线也不画） */}
      {pluginItems.length > 0 ? (
        <>
          <hr aria-hidden="true" className="my-1 h-px border-0 bg-l2" data-session-overflow-separator="" />
          {pluginItems.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.key}
                type="button"
                role="menuitem"
                onClick={() => {
                  onClose();
                  item.run();
                }}
                className={itemClass}
              >
                {Icon ? <Icon className="h-3.5 w-3.5 shrink-0" /> : null}
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </>
      ) : null}
    </div>
  );
}

/**
 * 会话头整行（有真实会话的那一支）。发起中（launchPending）、新对话占位、空态屏
 * 的三支轻头部留在会话页里（各自只加文件夹钮，见 chat-page）。
 */
export function SessionHeaderBar({
  title,
  sessionId,
  sessionIds,
  titleTrailing,
  identity,
  streaming,
  refreshing,
  terminalBusy = false,
  projectDir,
  onRefresh,
  onFloat,
  onOpenTerminal,
  onRename,
  onOpenProjectDir,
  pluginItems = [],
  pluginConfirmNode,
}: {
  /** 会话标题（聚合会话给 handoff.title）。 */
  title: string;
  /** 当前会话号：短号与悬浮全称的依据。 */
  sessionId: string;
  /** 当前项目全部会话号（含自己）：短号重复时加长的依据；不给按 8 位。 */
  sessionIds?: readonly string[];
  /** 标题区尾部（等待回答的胶囊等）。 */
  titleTrailing?: ReactNode;
  /** 身份区（智能体切换 + 正在回答的模型，只读）；给了才画分界线。 */
  identity?: ReactNode;
  /** 本轮输出中：刷新灰掉并在菜单里写原因（确认31）。 */
  streaming: boolean;
  /** 刷新进行中：菜单项禁用、图标转。 */
  refreshing: boolean;
  /** 打开终端进行中：终端钮禁用（与改前一致）。 */
  terminalBusy?: boolean;
  /** 会话实际所在目录；null = 文件夹钮灰掉。 */
  projectDir: string | null;
  onRefresh: () => void;
  onFloat: () => void;
  onOpenTerminal: () => void;
  onRename: () => void;
  onOpenProjectDir: (dir: string) => void;
  /** 「…」菜单第二组：插件动作（useSessionPluginMenuItems 的 items）。 */
  pluginItems?: SessionMenuItem[];
  /** 插件动作的确认框节点（useSessionPluginMenuItems 的 confirmNode）。 */
  pluginConfirmNode?: ReactNode;
}) {
  const { t } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuAnchorRef = useRef<HTMLSpanElement | null>(null);
  // 自绘浮层的关闭一律走 useDismiss（点外面 + Esc；overlay-dismiss 守卫盯着不许手写）。
  useDismiss(menuAnchorRef, menuOpen, () => setMenuOpen(false));

  // 能力中心「常驻挂件 · 点击定位」：装好的插件含头部动作时，「…」触发钮脉冲一次
  // （v0.9.5 需求1 5a 的定位语义；动作搬进菜单后定位的是菜单入口）。
  // 计时收在 effect 外面进（setState 同步进 effect 体是禁区），起点用一个微任务——
  // 视觉上差不出一帧；到点归位照旧。
  const spotlight = useInstallSpotlight();
  const [pulsing, setPulsing] = useState(false);
  useEffect(() => {
    if (!spotlight) return;
    const target = listSessionPlugins().find(
      (p) => p.id === spotlight.pluginId && p.mounts.some((m) => m.kind === "header-action"),
    );
    if (!target) return;
    let cleared = false;
    const started = requestAnimationFrame(() => {
      if (!cleared) setPulsing(true);
    });
    const timer = window.setTimeout(() => {
      cleared = true;
      setPulsing(false);
    }, 3000);
    return () => {
      cleared = true;
      cancelAnimationFrame(started);
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spotlight?.seq]);

  const refreshLabel = t("sessions.refreshSession", "刷新会话");
  const refreshDisabled = streaming || refreshing;
  const refreshDisabledReason = streaming ? t("sessions.refreshDisabledWhileStreaming") : null;
  const shortLen = sessionShortIdLength(sessionId, sessionIds);
  const moreLabel = t("sessions.moreActions", "更多操作");

  return (
    <div
      className="flex items-center justify-between px-5 h-[44px] border-b border-l1"
      style={{ background: "var(--color-layer-1)" }}
      data-session-header=""
    >
      <div className="flex items-center gap-2 min-w-0">
        <span className="font-medium text-sm truncate" data-session-title="">{title}</span>
        {/* 短号：同项目里重复时自动多显示几位（D1 甲）；悬浮全称是完整会话号，重复时靠它对 */}
        <span
          className="text-2xs text-muted-foreground/50 font-mono shrink-0"
          data-session-short-id=""
          title={sessionId}
        >
          {sessionId.slice(0, shortLen)}
        </span>
        {titleTrailing}
        {/* 「…」跟着会话名称：紧挨在标题（和会话号）右边 */}
        <span ref={menuAnchorRef} className="relative inline-flex shrink-0" data-session-overflow="">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}
            title={moreLabel}
            aria-label={moreLabel}
            className={cn(menuOpen && "bg-active text-foreground", pulsing && "animate-pulse rounded-md ring-2 ring-primary/60")}
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </Button>
          <SessionOverflowMenu
            open={menuOpen}
            refreshLabel={refreshLabel}
            refreshDisabled={refreshDisabled}
            refreshDisabledReason={refreshDisabledReason}
            refreshSpinning={refreshing}
            onRefresh={onRefresh}
            floatLabel={t("sessions.float", "悬浮窗口")}
            onFloat={onFloat}
            pluginItems={pluginItems}
            onClose={() => setMenuOpen(false)}
          />
        </span>
      </div>
      <div className="flex items-center gap-1">
        {identity}
        {/* 分界线：左边是「谁在回答」（智能体 + 模型，只读），右边是操作钮（v0.10.1 需求1）。 */}
        {identity ? <span className="mx-1.5 h-4 w-px shrink-0 bg-l2" aria-hidden="true" data-session-head-divider="" /> : null}
        <SessionFolderButton dir={projectDir} onOpen={onOpenProjectDir} />
        <Button variant="ghost" size="icon-xs" onClick={onOpenTerminal} disabled={terminalBusy} title={t("sessions.openTerminal")}>
          <TerminalIcon className="h-3.5 w-3.5" />
        </Button>
        <Button variant="ghost" size="icon-xs" onClick={onRename} title={t("sessions.rename")}>
          <Pencil className="h-3 w-3" />
        </Button>
      </div>
      {/* useConfirmDialog 契约：确认框节点须渲染，菜单关了也要在（菜单项先关菜单再弹确认）。 */}
      {pluginConfirmNode}
    </div>
  );
}
