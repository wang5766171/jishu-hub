/**
 * 产物中心插件（v0.9.2 测试期；前身为 HTML 页面预览，用户裁决泛化为
 * 「可预览所有类型产物，逻辑交互与 HTML 版一致」）。
 *
 * 双挂载声明（严格插件机制，无内核/页面特判）：
 * - event-hook：常驻消费内核信号 file-preview-request（agent 的 preview_html
 *   等工具经内核事件管线转发）→ 记录当前文件 + ctx.openPanel 展开自己；
 * - sidebar-panel：挤压式侧栏 UI——上方产物标签栏（最左「会话产出」hover
 *   竖向列表）+ 类型分流渲染区。
 *
 * 产物识别：当前会话 ctx.messages 的 tool_use 路径参数（write/edit 类产物工具；
 * read/grep 类浏览工具按工具名排除），相对路径以项目根解析。
 *
 * 渲染分流：html→iframe 沙箱；图片→read_image_as_data_url；markdown→
 * ReactMarkdown；其余文本→等宽换行视图；读失败（二进制等）→友好占位
 * （保留打开文件夹/系统打开入口）。
 *
 * 任务看板也用这一个面板（v0.10.0，用户：「应该将会话的产物中心引进来进行使用，不要单独实现」）：
 * 看板上没有会话，指挥台把任务的产物经 `ctx.artifactFiles` 交进来（声明了 `taskBoard`），
 * 面板本体 `ArtifactsPanel` 只有这一份。
 *
 * 插件只经受控上下文取数、发命令，不引用内核的布局：「这个面板是不是自己弹开的」
 * 由侧栏的挂载宿主当入参给（`requested`）。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { AlertTriangle, File, FolderOpen, List, MoreHorizontal, RotateCw, SquareArrowOutUpRight, X } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";
import { useDismiss } from "@/hooks/use-dismiss";
import { useReturnFocus } from "../../capabilities/renderers/use-return-focus";
import { buildPathLedger, resolveLedgerPath } from "./artifacts-ledger";
import { cn } from "@/lib/utils";
import { SkeletonBar, SkeletonRows } from "./reading-skeleton";
import { SESSION_PLUGIN_CONTRACT_VERSION } from "../types";
import type { SessionPluginDescriptor, SidebarPanelProps } from "../types";

// ── 插件私有状态（当前预览文件；event-hook 写入，面板读取）──

interface PreviewState {
  /** 归属会话（null = 无会话上下文/已清空）。v0.9.3 测试期修复：预览状态
   *  按会话作用域——A 会话的 preview_html 不再泄漏到新建/切换的会话
   *  （用户实测：新会话里侧栏自动带着 A 的 HTML 标签与预览）。 */
  sessionKey: string | null;
  file: string | null;
  /** 自增：同一文件再次请求也驱动重载。 */
  version: number;
}

let previewState: PreviewState = { sessionKey: null, file: null, version: 0 };
const previewListeners = new Set<() => void>();

function setPreviewFile(file: string, sessionKey: string | null): void {
  previewState = { sessionKey, file, version: previewState.version + 1 };
  for (const fn of previewListeners) fn();
}

/** 清除当前预览（无选择态；关闭最后一个标签时使用）。 */
function clearPreviewFile(): void {
  previewState = { sessionKey: null, file: null, version: previewState.version + 1 };
  for (const fn of previewListeners) fn();
}

/**
 * 宿主指定先看哪个文件（任务看板点产物列表里的一个文件时用）：和会话里点标签是同一个动作。
 * `ownerKey` = 这批产物归谁（看板上「哪个任务」），要和交给面板的 `artifactFiles.owner` 一致。
 */
export function previewArtifact(ownerKey: string, file: string): void {
  setPreviewFile(file, ownerKey);
}

/** 状态对指定会话可见的预览文件（会话不匹配 = 该会话无预览）。 */
function previewFileOf(state: PreviewState, sessionKey: string | null): string | null {
  return state.sessionKey !== null && state.sessionKey === sessionKey ? state.file : null;
}

function getPreviewSnapshot(): PreviewState {
  return previewState;
}

function subscribePreview(cb: () => void): () => void {
  previewListeners.add(cb);
  return () => previewListeners.delete(cb);
}

// ── 产物提取（C5-slice1 下沉 capabilities/sources/artifact-index：
//    纯算子与聚合器 artifact-paths 注册在基座层，本插件按消费方引用）──

import { extractSessionArtifacts } from "../../capabilities/sources/artifact-index";

export { extractSessionArtifacts, extractArtifactPathsFromRawMessages } from "../../capabilities/sources/artifact-index";
import { ArtifactPreviewBody, artifactKind, type LoadedArtifact } from "./artifact-preview";

// ── 类型分流 / 渲染：`artifact-preview.tsx` ──

// ── 侧栏面板组件 ──

interface TextFilePreview {
  content: string;
  truncated: boolean;
  size: number;
}

/** 面板里列的一个文件（`source`：来源标注，列表里跟在文件名后面）。 */
export interface ArtifactCandidate {
  file: string;
  source: string | null;
}

/**
 * 会话页的挂载：产物从当前会话的消息里认（写文件类工具调用 + 路径台账）。任务看板上宿主经
 * `ctx.artifactFiles` 把任务的产物交进来（`right-sidebar.tsx`），这时不再看会话消息——面板是同一个。
 *
 * `requested`（这个面板是不是插件自己弹开的）由侧栏的挂载宿主当入参给（v0.10.1 评审 P1）：面板不自己去读
 * 壳层的布局状态。任务看板上宿主不给，按人点开的算。
 */
export function ArtifactsSidebar({ ctx, requested }: SidebarPanelProps) {
  const { t } = useTranslation();
  const sessionId = ctx.sessionId;
  const projectPath = ctx.sessionMeta?.projectPath ?? null;
  const mainFiles = useMemo(
    () => extractSessionArtifacts(ctx.messages, projectPath),
    [ctx.messages, projectPath],
  );
  // 修复20：路径台账（agent 操作推导的迁移/落位记录）。带上项目根：台账和上面的产物清单用同一个位置口径
  //（需求9：不带的话，相对路径写的文件会被台账「改写」回相对位置，预览找不到文件）。
  const pathLedger = useMemo(
    () => buildPathLedger(ctx.messages.map((m) => ({ blocks: m.blocks })), projectPath),
    [ctx.messages, projectPath],
  );
  const host = ctx.artifactFiles ?? null;

  /** 旧产物记录 → 最终落位（无换算命中时回原路径，由动作层报错）。宿主给的已经是最终位置，不换算。 */
  const resolvePath = useCallback(
    (file: string) => (host !== null ? file : resolveLedgerPath(file, pathLedger) ?? file),
    [host, pathLedger],
  );

  // 候选：显示层同样走台账换算——列表/标签/路径栏直接呈现最终落位
  //（打开已验证可用后用户要求显示一致）；去重键用换算后的小写路径。
  const candidates = useMemo<ArtifactCandidate[]>(() => {
    const byFile = new Map<string, ArtifactCandidate>();
    if (host !== null) {
      for (const file of host.files) {
        const key = file.toLowerCase();
        if (!byFile.has(key)) byFile.set(key, { file, source: null });
      }
      return [...byFile.values()];
    }
    for (const file of mainFiles) {
      const resolved = resolveLedgerPath(file, pathLedger) ?? file;
      byFile.set(resolved.toLowerCase(), { file: resolved, source: null });
    }
    return [...byFile.values()];
  }, [host, mainFiles, pathLedger]);

  // 清单上的两句文案：宿主代给文件时由宿主说这批产物是谁的（内核不知道，也不写死「任务」）；宿主没给、
  // 或者是会话页自己，用产物中心的说法。
  const labels = host?.labels;
  // 产物是从会话消息里认出来的：消息还在从磁盘读、或者读失败的时候，「有没有产物」还不知道，面板不下
  //「一个文件都没有」的结论（D9 丙的通例，v0.10.1 评审 P2-2）。宿主代给文件时不看它；宿主没给读取状态的按读到了算。
  const messagesStatus = host === null ? ctx.messagesStatus ?? "ready" : "ready";
  // 读失败时的重试入口（retry）：宿主给了重读的命令才有
  const sourceState: ArtifactSourceState | undefined =
    messagesStatus === "loading"
      ? // 需求27 批次03：读取期清单位画骨架（渲染处在下面），这里只带状态标记（自动关闭时序靠它），不再带「正在读取」文案
        { status: "loading" }
      : messagesStatus === "error"
        ? {
            status: "error",
            text: t("sessionPlugins.artifacts.messagesLoadFailed", "会话消息读取失败"),
            retry: ctx.reloadMessages,
          }
        : undefined;
  return (
    <ArtifactsPanel
      candidates={candidates}
      ownerKey={host !== null ? host.owner : sessionId}
      autoOpened={requested === true}
      resolvePath={resolvePath}
      closePanel={ctx.closePanel}
      sourceState={sourceState}
      listLabel={t(labels?.listKey ?? "sessionPlugins.artifacts.sessionFiles", labels?.listFallback ?? "会话产出")}
      emptyText={t(labels?.emptyKey ?? "sessionPlugins.artifacts.noFiles", labels?.emptyFallback ?? "尚未检测到本会话的产物文件")}
    />
  );
}

/** 清单的来源（会话消息）还没读到 / 读不到时面板里的说法：给了它，面板就不下「一个文件都没有」的结论。 */
interface ArtifactSourceState {
  status: "loading" | "error";
  /** 读取期不再带文案（需求27 批次03：清单位画骨架）；错误态必带说明。 */
  text?: string;
  /** 读失败时的重试入口；宿主没给就没有。 */
  retry?: () => void;
}

interface ArtifactsPanelProps {
  /** 这个面板该列的文件（最终位置、已去重；顺序 = 产出先后）。 */
  candidates: ArtifactCandidate[];
  /** 这批产物归谁（会话号，或看板上「哪个任务」）：预览与标签按归属分开记，换归属就归位。 */
  ownerKey: string | null;
  /** 这个面板是插件自己弹开的（不是人点开的）：只有这种才在换到没有产物的归属时自己收起。 */
  autoOpened: boolean;
  /** 读文件 / 打开文件之前把记录里的位置换成最终落位。 */
  resolvePath: (file: string) => string;
  /** 关掉自己所在的面板（关掉最后一个标签时）。 */
  closePanel: () => void;
  /** 清单的来源还没读到 / 读不到：给了就不下「一个文件都没有」的结论，也不据此自己收起。 */
  sourceState?: ArtifactSourceState;
  /** 「…」列表的标题与会话页的叫法（会话产出 / 任务产出）。 */
  listLabel: string;
  /** 一个文件都没有时写的话。 */
  emptyText: string;
}

/**
 * 产物中心面板的本体：会话页与任务看板打开的是同一个面板（用户 2026-12-04：「任务指挥台看板中打开产物，
 * 现在看侧边栏是一个新的样式，应该将会话的产物中心引进来进行使用，不要单独实现」）——
 * 标签栏、预览、刷新、打开文件夹 / 系统打开都只有这一份。
 */
export function ArtifactsPanel({
  candidates, ownerKey, autoOpened, resolvePath, closePanel, sourceState, listLabel, emptyText,
}: ArtifactsPanelProps) {
  const { t } = useTranslation();
  const preview = useSyncExternalStore(subscribePreview, getPreviewSnapshot);

  // v0.9.3 测试期修复：预览/标签按会话作用域。current 只取「归属当前会话」
  // 的预览（切回原会话时其预览自然恢复）。
  const current = previewFileOf(preview, ownerKey);

  // 「会话产出」竖向列表（标签栏最左按钮 hover/点击展开）。
  const [listHovered, setListHovered] = useState(false);
  // 需求9：清单浮层最多能有多高——从它弹出来的位置到面板下沿，留一点缝。两边都按实际量的算
  //（不把标题栏高度写死），窗口大小变了重量一次；产物再多也是在浮层里滚，不会伸出面板够不着。
  const panelRef = useRef<HTMLDivElement>(null);
  const listAnchorRef = useRef<HTMLDivElement>(null);
  const listPopoverRef = useRef<HTMLDivElement>(null);
  const listButtonRef = useRef<HTMLButtonElement>(null);
  const [listMaxHeight, setListMaxHeight] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (!listHovered) return;
    const measure = () => {
      const panel = panelRef.current?.getBoundingClientRect();
      const anchor = listAnchorRef.current?.getBoundingClientRect();
      if (!panel || !anchor) return;
      setListMaxHeight(Math.max(Math.floor(panel.bottom - anchor.bottom - 8), 120));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [listHovered]);
  // 清单浮层：点外面关、按 Esc 关（v0.10.1 评审 P1：验收口径「所有浮层 Esc 可关」）。它是悬停打开的——
  // 开没开只记在 listHovered 这一份状态里，Esc 关了以后鼠标还停在上面也不会自己再弹开，再移入才会。
  // ref 落在包着按钮和浮层的那一层上：点按钮不算「点外面」。
  useDismiss(listAnchorRef, listHovered, () => setListHovered(false));
  // 焦点在清单里时关掉，焦点还回「会话产出」钮（不掉到页面根上）
  useReturnFocus(listPopoverRef, listHovered, listButtonRef);
  // 「...」更多菜单。
  const [menuOpen, setMenuOpen] = useState(false);
  const menuAnchorRef = useRef<HTMLDivElement>(null);
  const menuPopoverRef = useRef<HTMLDivElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  // 「点外面关」和「Esc 关」都走 useDismiss（以前是盖一层透明遮罩接点按：只有点外面才收，Esc 没反应）。
  useDismiss(menuAnchorRef, menuOpen, () => setMenuOpen(false));
  useReturnFocus(menuPopoverRef, menuOpen, moreButtonRef);
  const [actionError, setActionError] = useState<string | null>(null);
  // 已打开的标签（浏览器页签模型）：点选/事件预览自动开签；可单独关闭，
  // 关闭最后一个 = 收起整个侧栏（ctx.closePanel）。
  const [openTabs, setOpenTabs] = useState<string[]>(() => (current ? [current] : []));

  // v0.9.3 测试期修复（跨会话泄漏 + 空会话可开面板）：换了归属（切会话 / 看板上换任务）→ 标签栏
  // 归位这一批产物；**插件自己弹开的**侧栏（A 会话 preview_html 自动展开的）不跟进新归属——这一批没有任何
  // 产物与预览时收起。人自己点开的不收（v0.10.1 需求1 B1-4）：看板上切到没产物的任务、会话页切到别的会话，
  // 产物中心留着给一句空态，要关人自己关。**首挂载跳过**（ref 初值 = 当前归属）：空会话
  // 里用户主动点开产物中心是正常操作，不能挂载即收起——否则面板表现为
  // 「点了没反应」（开着瞬间被关）。
  /** 换归属以后该不该自己收：自己弹开的、这一批既没有预览也没有产物才收。清单的来源还没读到 / 读不到就先不定
   *  （那一刻「有没有产物」还不知道，不能拿它下结论）。 */
  const decideAutoClose = useCallback(() => {
    if (autoOpened && !current && candidates.length === 0 && sourceState === undefined) closePanel();
  }, [autoOpened, current, candidates.length, sourceState, closePanel]);
  const prevOwnerRef = useRef<string | null>(ownerKey);
  /** 换归属那一刻来源还没读到：把「该不该收」记下来，读到了再定。 */
  const autoClosePendingRef = useRef(false);
  useEffect(() => {
    const switched = prevOwnerRef.current !== ownerKey;
    prevOwnerRef.current = ownerKey;
    if (!switched) return;
    setOpenTabs(current ? [current] : []);
    autoClosePendingRef.current = sourceState !== undefined;
    if (!autoClosePendingRef.current) decideAutoClose();
    // 只在换归属的那一刻判（拿的是新归属这一份快照）；来源读到以后的那一次由下面一条接
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerKey]);
  useEffect(() => {
    if (!autoClosePendingRef.current || sourceState !== undefined) return;
    autoClosePendingRef.current = false;
    decideAutoClose();
  }, [sourceState, decideAutoClose]);

  // 当前预览变化 → 确保标签存在。
  useEffect(() => {
    if (current) {
      setOpenTabs((tabs) => (tabs.includes(current) ? tabs : [...tabs, current]));
    }
  }, [current]);
  // 无任何预览且无标签 → 默认打开最新产物。
  useEffect(() => {
    if (!current && openTabs.length === 0 && candidates.length > 0) {
      setPreviewFile(candidates[candidates.length - 1].file, ownerKey);
    }
  }, [current, openTabs.length, candidates, ownerKey]);

  const closeTab = useCallback(
    (file: string) => {
      const remaining = openTabs.filter((f) => f !== file);
      setOpenTabs(remaining);
      if (file === current) {
        if (remaining.length > 0) setPreviewFile(remaining[remaining.length - 1], ownerKey);
        else {
          clearPreviewFile();
          closePanel();
        }
      }
    },
    [openTabs, current, closePanel, ownerKey],
  );

  // 内容加载：按类型分流（图片 data URL / 文本 read_text_file）。
  const [loaded, setLoaded] = useState<LoadedArtifact | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  // 刷新动效：最少转 600ms（读文件太快时肉眼不可见）。
  const [spinning, setSpinning] = useState(false);

  const refresh = useCallback(() => {
    setSpinning(true);
    setRefreshNonce((n) => n + 1);
    window.setTimeout(() => setSpinning(false), 600);
  }, []);

  // v0.9.3 测试期（前端项目预览）：URL 模式——dev server 地址（经 preview_html
  // 的 url 参数），iframe 直连（外链 CSS/JS、HMR 由 dev server 提供），
  // 不走本地文件加载链路。
  const isUrlPreview = current?.startsWith("http://") === true || current?.startsWith("https://") === true;
  const kind = current && !isUrlPreview ? artifactKind(current) : null;
  useEffect(() => {
    if (!current || !kind) {
      setLoaded(null);
      setError(null);
      return;
    }
    // 修复20：读取路径先经台账换算（agent 迁移后的最终落位）。
    const target = resolvePath(current);
    let cancelled = false;
    setLoading(true);
    setError(null);
    if (kind === "image") {
      invokeCommand<string>("read_image_as_data_url", { path: target })
        .then((dataUrl) => {
          if (!cancelled) setLoaded({ kind, content: null, dataUrl, truncated: false });
        })
        .catch((e) => {
          if (!cancelled) {
            setLoaded(null);
            setError(String(e));
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    } else {
      invoke<TextFilePreview>("read_text_file", { path: target })
        .then((result) => {
          if (!cancelled) {
            setLoaded({ kind, content: result.content, dataUrl: null, truncated: result.truncated });
            setError(
              result.truncated
                ? t("sessionPlugins.artifacts.truncated", "文件超过 512KB，预览已截断")
                : null,
            );
          }
        })
        .catch((e) => {
          if (!cancelled) {
            setLoaded(null);
            setError(String(e));
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [current, kind, preview.version, refreshNonce, t]);

  const openInFolder = useCallback(() => {
    setMenuOpen(false);
    if (!current) return;
    // v0.9.3 测试期：打开失败必须可见——此前 catch(console.warn) 静默吞错，
    // 公司环境点击「打开文件夹没反应」即此（真实失败原因被吞）。
    // 修复20：先经路径台账换算（agent 迁移后的最终落位）再打开。
    invokeCommand("reveal_in_file_manager", { path: resolvePath(current) }).catch((e) => {
      const msg = String(e);
      devLog("ipc", "reveal_in_file_manager failed:", msg);
      setActionError(msg.length > 160 ? `${msg.slice(0, 160)}…` : msg);
    });
  }, [current]);

  const openInSystem = useCallback(() => {
    setMenuOpen(false);
    if (!current) return;
    invokeCommand("open_with_default_app", { path: resolvePath(current) }).catch((e) => {
      const msg = String(e);
      devLog("ipc", "open_with_default_app failed:", msg);
      setActionError(msg.length > 160 ? `${msg.slice(0, 160)}…` : msg);
    });
  }, [current]);

  // 动作错误 5s 自动消散（不打断工作流）。
  useEffect(() => {
    if (!actionError) return;
    const timer = setTimeout(() => setActionError(null), 5000);
    return () => clearTimeout(timer);
  }, [actionError]);

  return (
    <div ref={panelRef} className="flex h-full min-h-0 flex-col">
      {/* 产物标签栏：最左「会话产出」按钮 hover 弹竖向列表（产物多/标签溢出
          时的完整入口），其右为文件标签（浏览器页签样式，横向滚动，点击
          切换、可关闭）。 */}
      <div className="flex min-h-(--row-h) shrink-0 items-stretch gap-0.5 border-b border-l1 px-1 pt-1">
        <div ref={listAnchorRef} className="group relative flex items-stretch">
          <button
            ref={listButtonRef}
            type="button"
            title={listLabel}
            aria-haspopup="menu"
            aria-expanded={listHovered}
            className={cn(
              "flex w-8 shrink-0 items-center justify-center rounded-t-md border-x border-t transition-colors",
              listHovered
                ? "border-l2 bg-active text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
            onMouseEnter={() => setListHovered(true)}
            onMouseLeave={() => setListHovered(false)}
            onClick={() => setListHovered((v) => !v)}
          >
            <List className="h-3.5 w-3.5" />
          </button>
          {listHovered && (
            <div
              ref={listPopoverRef}
              data-artifact-list
              className="absolute left-0 top-full z-20 flex w-60 flex-col rounded-lg border border-l3 bg-popover/95 p-1 shadow-prominent backdrop-menu"
              style={listMaxHeight === undefined ? undefined : { maxHeight: listMaxHeight }}
              onMouseEnter={() => setListHovered(true)}
              onMouseLeave={() => setListHovered(false)}
            >
              <div className="shrink-0 px-2 py-1 text-2xs font-medium text-muted-foreground">
                {listLabel}
              </div>
              {candidates.length === 0 ? (
                <div className="px-2 py-1.5 text-2xs leading-relaxed text-muted-foreground/60">
                  {sourceState?.status === "loading" ? (
                    /* 需求27 批次03：会话消息读取期清单位画行骨架，不再写「正在读取…」文字；
                        空态 / 错误态文案照旧（sourceState 的错误重试与自动关闭时序不动） */
                    <div className="py-1" data-artifact-list-loading="">
                      <SkeletonRows rows={3} />
                    </div>
                  ) : (
                    sourceState?.text ?? emptyText
                  )}
                </div>
              ) : (
                <div data-artifact-list-scroll className="mt-1 min-h-0 overflow-y-auto overscroll-contain">
                  {candidates.map(({ file, source }) => {
                    const name = file.split("/").pop() || (file.startsWith("http") ? file.replace(/^https?:\/\//, "").split("/")[0] : file);
                    const active = file === current;
                    return (
                      <button
                        key={file}
                        type="button"
                        title={file}
                        onClick={() => {
                          setPreviewFile(file, ownerKey);
                          setListHovered(false);
                        }}
                        className={cn(
                          "flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-2xs transition-colors",
                          active
                            ? "bg-active font-medium text-foreground"
                            : "text-muted-foreground hover:bg-hover hover:text-foreground",
                        )}
                      >
                        <File className="h-3 w-3 shrink-0 opacity-60" />
                        <span className="min-w-0 flex-1 truncate">
                          {name}
                          {source ? (
                            <span className="ml-1 text-2xs font-normal text-muted-foreground/60">
                              {source}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
        {/* 文件标签（横向滚动；产物少时即全部，多时配合左端列表） */}
        <div data-artifact-tabs className="flex min-w-0 flex-1 items-stretch gap-0.5 overflow-x-auto">
          {openTabs.length === 0 ? (
            <EmptyLine sourceState={sourceState} emptyText={emptyText} closePanel={closePanel} />
          ) : (
            openTabs.map((file) => {
              const name = file.split("/").pop() || (file.startsWith("http") ? file.replace(/^https?:\/\//, "").split("/")[0] : file);
              const active = file === current;
              return (
                <div
                  key={file}
                  className={cn(
                    "group/tab flex max-w-44 shrink-0 items-stretch rounded-t-md border-x border-t transition-colors",
                    active
                      ? "border-l2 bg-active font-medium text-foreground"
                      : "border-transparent text-muted-foreground/80 hover:bg-hover hover:text-foreground",
                  )}
                >
                  <button
                    type="button"
                    title={file}
                    onClick={() => setPreviewFile(file, ownerKey)}
                    className="flex min-w-0 items-center gap-1.5 py-1 pl-2.5 pr-1 text-2xs"
                  >
                    <File className="h-3 w-3 shrink-0 opacity-60" />
                    <span className="min-w-0 truncate">{name}</span>
                  </button>
                  <button
                    type="button"
                    title={t("sessionPlugins.artifacts.closeTab", "关闭标签")}
                    onClick={() => closeTab(file)}
                    className="flex w-5 items-center justify-center rounded text-muted-foreground/50 opacity-0 transition-opacity hover:bg-hover hover:text-foreground group-hover/tab:opacity-100"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
      {/* 渲染区：按类型分流 */}
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center gap-1.5 border-b border-l1 px-2.5 py-1.5">
          <span className="min-w-0 flex-1 truncate text-2xs text-muted-foreground" title={current ?? undefined}>
            {current ?? t("sessionPlugins.artifacts.empty", "暂无预览")}
          </span>
          <button
            type="button"
            title={t("sessionPlugins.artifacts.refresh", "刷新（智能体覆写文件后重读）")}
            disabled={!current}
            onClick={refresh}
            className="shrink-0 rounded p-1 text-muted-foreground hover:bg-hover hover:text-foreground disabled:opacity-40"
          >
            <RotateCw className={cn("h-3.5 w-3.5", (spinning || loading) && "animate-spin")} />
          </button>
          {/* 「...」更多菜单：打开文件夹 / 系统默认应用打开 */}
          <div ref={menuAnchorRef} className="relative shrink-0">
            <button
              ref={moreButtonRef}
              type="button"
              title={t("sessionPlugins.artifacts.more", "更多")}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              disabled={!current}
              onClick={() => setMenuOpen((v) => !v)}
              className={cn(
                "rounded p-1 text-muted-foreground hover:bg-hover hover:text-foreground disabled:opacity-40",
                menuOpen && "bg-active text-foreground",
              )}
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </button>
            {menuOpen && (
              <div
                ref={menuPopoverRef}
                data-artifact-menu=""
                className="absolute right-0 top-full z-30 mt-1 w-44 rounded-lg border border-l3 bg-popover/95 p-1 shadow-prominent backdrop-menu"
              >
                  <button
                    type="button"
                    onClick={openInFolder}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-2xs text-muted-foreground hover:bg-hover hover:text-foreground"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    {t("sessionPlugins.artifacts.revealFolder", "打开文件夹")}
                  </button>
                  <button
                    type="button"
                    onClick={openInSystem}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-2xs text-muted-foreground hover:bg-hover hover:text-foreground"
                  >
                    <SquareArrowOutUpRight className="h-3.5 w-3.5" />
                    {t("sessionPlugins.artifacts.openInSystem", "使用系统默认应用打开")}
                  </button>
              </div>
            )}
          </div>
        </div>
        {/* 打开文件夹/系统打开失败 → 全局弹窗（v0.9.3 测试期：此前静默吞错，
            公司环境「点击没反应」无从排查；弹窗直接呈现后端真实错误，Portal
            挂 body 规避侧栏 containment 裁剪）。 */}
        {actionError
          ? createPortal(
              <div
                className="fixed inset-x-0 top-4 z-[70] flex justify-center px-4"
                onClick={() => setActionError(null)}
              >
                <div
                  role="alert"
                  className="pointer-events-auto flex max-w-xl items-start gap-2 rounded-lg border border-destructive/50 bg-popover/95 px-3 py-2 shadow-prominent backdrop-menu"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-(--state-err-ink)" />
                  <div className="min-w-0 text-xs">
                    <div className="font-medium text-(--state-err-ink)">
                      {t("sessionPlugins.artifacts.openFailed", "打开失败")}
                    </div>
                    <div className="break-all text-muted-foreground">{actionError}</div>
                  </div>
                  <button
                    type="button"
                    title={t("sessionPlugins.artifacts.closeTab", "关闭")}
                    onClick={() => setActionError(null)}
                    className="ml-1 shrink-0 rounded p-0.5 text-muted-foreground hover:bg-hover hover:text-foreground"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>,
              document.body,
            )
          : null}
        <ArtifactPreviewBody
          file={current}
          reloadKey={`${current}-${preview.version}-${refreshNonce}`}
          isUrl={isUrlPreview}
          loaded={loaded}
          loading={loading}
          error={error}
        />
      </div>
    </div>
  );
}

/**
 * 标签条上一件都没有时的那一行。清单的来源还没读到 / 读不到时说它自己的那一句（没读到就是不知道），
 * 读到了确实没有才是空态；「关闭」钮三种情况都在——v0.10.1 需求1 B1-4：人点开的产物中心换到没有产物的归属时
 * 不再自己收，这里得有个出口（空态下没有文件标签可关，原先只能收起成胶囊）。
 */
function EmptyLine({
  sourceState,
  emptyText,
  closePanel,
}: {
  sourceState?: ArtifactSourceState;
  emptyText: string;
  closePanel: () => void;
}) {
  const { t } = useTranslation();
  return (
    <span data-artifact-empty className="flex items-center gap-1.5 px-2 text-2xs text-muted-foreground/50">
      {sourceState?.status === "loading" ? (
        /* 需求27 批次03：读取期画小骨架条，不再写「正在读取会话消息…」文字（错误态文案 + 重试照旧） */
        <span data-artifact-list-loading="" className="inline-flex items-center">
          <SkeletonBar className="h-3 w-32 rounded-md" />
        </span>
      ) : (
        sourceState?.text ?? emptyText
      )}
      {sourceState?.retry && (
        <button
          type="button"
          data-artifact-reload=""
          onClick={sourceState.retry}
          title={t("common.retry", "重试")}
          className="rounded px-1.5 py-0.5 text-2xs text-muted-foreground transition-fast hover:bg-hover hover:text-foreground"
        >
          {t("common.retry", "重试")}
        </button>
      )}
      <button
        type="button"
        data-artifact-close=""
        onClick={closePanel}
        title={t("sessionPlugins.artifacts.closePanel", "关闭产物中心")}
        aria-label={t("sessionPlugins.artifacts.closePanel", "关闭产物中心")}
        className="rounded px-1.5 py-0.5 text-2xs text-muted-foreground transition-fast hover:bg-hover hover:text-foreground"
      >
        {t("sessionPlugins.artifacts.closePanel", "关闭产物中心")}
      </button>
    </span>
  );
}

export const ARTIFACTS_PLUGIN_ID = "session.artifacts";

export const artifactsPlugin: SessionPluginDescriptor = {
  id: ARTIFACTS_PLUGIN_ID,
  displayNameKey: "sessionPlugins.artifacts.name",
  displayNameFallback: "产物中心",
  descriptionKey: "sessionPlugins.artifacts.description",
  descriptionFallback:
    "侧边栏预览会话产物（HTML/图片/Markdown/文本）：智能体调 preview_html 自动预览，或手动点选会话产出",
  contractVersion: SESSION_PLUGIN_CONTRACT_VERSION,
  source: "builtin",
  permissions: ["read:messages", "panel:open"],
  // 任务看板上也能开（用户 2026-12-04：「应该将会话的产物中心引进来进行使用，不要单独实现」）：
  // 看板上没有会话，产物由指挥台经 ctx.artifactFiles 交进来（`command-center/components/right-sidebar.tsx`）。
  taskBoard: true,
  mounts: [
    {
      // 常驻事件消费：agent 工具的预览请求 → 记录文件（归属信号来源会话，
      // v0.9.3 测试期修复跨会话泄漏）+ 展开自己。
      kind: "event-hook",
      onSignal: (signal, ctx) => {
        if (signal.type !== "file-preview-request") return;
        setPreviewFile(signal.file, signal.sessionId ?? ctx.sessionId);
        ctx.openPanel("session.artifacts");
      },
    },
    {
      kind: "sidebar-panel",
      titleKey: "sessionPlugins.artifacts.panelTitle",
      titleFallback: "产物中心",
      Component: ArtifactsSidebar,
    },
  ],
};
