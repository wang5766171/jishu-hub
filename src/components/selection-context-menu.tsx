/**
 * 选中文本右键菜单（v0.9.5 需求1（原需求26）5d）：消息区选中文本 →
 * 右键 → 自绘菜单「发送到插件 X」（导出/通知/插入输入框等动作）。
 *
 * 仅在有选区且位于消息流容器时拦截原生菜单（preventDefault），菜单保留
 * 「复制」项补偿原生能力损失；无选区/非消息区不干预（原生菜单照常）。
 * 动作执行：选中文字经 payload.text 传入（desktop-notify 用作内容、
 * insert-composer 插入输入框、clipboard 复制）。
 *
 * v0.10.0 需求1 §3.5 形态一（右键钉入，M-n）：菜单项仍克制在两项以内——
 * - 选中了文字：多一项「钉入对话记忆」（钉选中的部分）；
 * - 没选中文字、在消息行上右键：改出「钉入整条消息」+「复制」两项。
 * 钉入的结果是一枚 2 秒自动消失的轻提示（PinNoticeHost 常驻在本组件里），
 * 没有任何弹窗。
 *
 * v0.10.0 收口批 C3：菜单什么时候关——只认用户想让页面滚动的**输入**（滚轮、触摸滑动、
 * 翻页 / 方向键、滚动条拖动、菜单外按下）和 Esc；不再监听 scroll 事件本身。scroll 事件
 * 不区分来源：会话刚打开时的定位滚动是程序发的，以前它会把刚弹出的菜单关掉
 *（打开会话后一两秒内右键，菜单自己闪没）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import i18n from "@/i18n";
import { invokeCommand } from "@/hooks/use-invoke";
import { findMessageRow, MessageMenuItems, PinSelectionItem, type MessageRowRef } from "@/features/memory/pin-menu";
import { getPinContext } from "@/features/memory/pin-context";
import { PinNoticeHost } from "@/features/memory/pin-notice";

interface PluginActionEntry {
  pluginId: string;
  pluginName: string;
  actionType: string;
  label: string;
}

interface MenuState {
  x: number;
  y: number;
  text: string;
  /** 右键目标所在的消息行（有选区时也可能带——选区落在某一行里）。 */
  row: MessageRowRef | null;
}

/** 适配选中文本语义的动作类型（通知/剪贴板/插入输入框）。
 * 三轮评审开闭原则修复：新增动作类型想接入右键菜单时，在动作声明上加
 * `text_selection = true` 标记即可（清单自描述，宿主零改动）——白名单仅
 * 作为无标记历史清单的兼容回退，新动作禁止再加自名单。 */
const TEXT_SELECTION_FALLBACK_TYPES = new Set(["desktop-notify", "clipboard", "insert-composer"]);

/** 动作是否适配选中文本：显式声明优先，无声明回退白名单（历史兼容）。 */
function supportsTextSelection(action: Record<string, unknown>): boolean {
  if (action.text_selection === true) return true;
  if (action.text_selection === false) return false;
  return TEXT_SELECTION_FALLBACK_TYPES.has(String(action.type ?? ""));
}

/** 消息流容器选择器（chat 滚动区——选区限定在消息内才拦截）。 */
const MESSAGE_CONTAINER = "[data-message-stream]";

/** 这些元素上的右键保留原生菜单（链接菜单、输入框菜单比「钉入整条消息」更常用）。 */
const NATIVE_MENU_TARGETS = "a[href], input, textarea, [contenteditable='true']";

/** 按下去会让页面滚动的键（方向键、翻页、行首尾、空格）。 */
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

export function SelectionContextMenu() {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [entries, setEntries] = useState<PluginActionEntry[]>([]);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onContextMenu = (e: MouseEvent): void => {
      const selection = window.getSelection();
      const text = selection?.toString().trim() ?? "";
      const target = e.target as HTMLElement | null;
      // 消息行（带行首消息下标的元素）。主会话页是平铺渲染、没有
      // [data-message-stream] 包装，所以「在消息里」同时按行判定。
      const row = findMessageRow(target);
      const inStream = Boolean(target?.closest(MESSAGE_CONTAINER)) || row !== null;
      // 有选区：选区在消息里才拦；没有选区：只有在消息行上（且不在链接 / 输入框上）才拦。
      const intercept = text ? inStream : row !== null && !target?.closest(NATIVE_MENU_TARGETS);
      if (!intercept) {
        setMenu(null);
        return;
      }
      e.preventDefault();
      setMenu({ x: e.clientX, y: e.clientY, text, row });
      if (!text) {
        // 整条消息菜单只有「钉入整条消息」+「复制」，不带插件动作。
        setEntries([]);
        return;
      }
      // 启用插件的动作清单（组合式清单——经后端权威数据）。
      void (async () => {
        try {
          const items = (await invokeCommand<Array<{
            id: string;
            manifest: {
              plugin?: { name?: string };
              action?: Array<Record<string, unknown>>;
            };
          }>>("composed_plugin_manifests")) ?? [];
          const out: PluginActionEntry[] = [];
          for (const item of items) {
            for (const action of item.manifest.action ?? []) {
              const type = String(action.type ?? "");
              if (!supportsTextSelection(action)) {
                continue;
              }
              out.push({
                pluginId: item.id,
                pluginName: item.manifest.plugin?.name ?? item.id,
                actionType: type,
                label: String(action.label ?? type),
              });
            }
          }
          setEntries(out);
        } catch {
          setEntries([]);
        }
      })();
    };
    const onClickAway = (): void => setMenu(null);
    // 收口批 C3：菜单自己身上的按下与滑动不算「用户想滚动」（点菜单项、滚轮刚好停在菜单上）。
    const insideMenu = (target: EventTarget | null): boolean =>
      target instanceof Node && menuRef.current !== null && menuRef.current.contains(target);
    const onPointerDown = (e: PointerEvent): void => {
      // 左键：拖滚动条、在别处开始新的框选、点任何地方——都收起菜单；右键是弹菜单本身。
      if (e.button === 0 && !insideMenu(e.target)) setMenu(null);
    };
    const onWheel = (e: WheelEvent): void => {
      if (!insideMenu(e.target)) setMenu(null);
    };
    const onTouchMove = (e: TouchEvent): void => {
      if (!insideMenu(e.target)) setMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape" || SCROLL_KEYS.has(e.key)) setMenu(null);
    };
    window.addEventListener("contextmenu", onContextMenu);
    window.addEventListener("click", onClickAway);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("wheel", onWheel, { capture: true, passive: true });
    window.addEventListener("touchmove", onTouchMove, { capture: true, passive: true });
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("contextmenu", onContextMenu);
      window.removeEventListener("click", onClickAway);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("wheel", onWheel, true);
      window.removeEventListener("touchmove", onTouchMove, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  const runAction = useCallback(
    async (entry: PluginActionEntry, text: string) => {
      setMenu(null);
      const { actionRegistry } = await import("@/features/session-kernel/capabilities/actions");
      const handler = actionRegistry.get(entry.actionType);
      if (!handler) return;
      await handler.run(
        { title: i18n.t("contextMenu.fromSelection", { plugin: entry.pluginName, defaultValue: "" }), body: text.slice(0, 200), text },
        { kind: "aggregate", data: [] } as never,
        { sessionId: null, pluginId: entry.pluginId },
      );
    },
    [],
  );

  const wholeMessage = menu !== null && !menu.text && menu.row !== null;
  const style = menu
    ? {
        left: Math.min(menu.x, window.innerWidth - 220),
        top: Math.min(menu.y, window.innerHeight - 40 - (wholeMessage ? 2 : entries.length) * 30),
      }
    : undefined;

  return createPortal(
    <>
      {/* 钉入后的轻提示宿主：常驻（菜单关着也要能显示）。 */}
      <PinNoticeHost />
      {menu && style ? (
        <div
          ref={menuRef}
          data-selection-menu=""
          className="fixed z-[90] min-w-44 rounded-md border border-border bg-background py-1 shadow-lg"
          style={style}
        >
          {wholeMessage && menu.row ? (
            <MessageMenuItems
              row={menu.row}
              text={getPinContext().resolveRowText?.(menu.row.messageIndex) ?? null}
              onDone={() => setMenu(null)}
            />
          ) : (
            <>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(menu.text);
                  setMenu(null);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs hover:bg-accent"
              >
                {i18n.t("contextMenu.copyWithPreview", { text: menu.text.length > 12 ? menu.text.slice(0, 12) + "…" : menu.text, defaultValue: "" })}
              </button>
              {/* 没有打开会话（如只开着起始页）时钉入无处可落，不给这一项。 */}
              {getPinContext().sessionId ? <PinSelectionItem text={menu.text} onDone={() => setMenu(null)} /> : null}
              {entries.map((entry) => (
                <button
                  key={`${entry.pluginId}:${entry.actionType}`}
                  type="button"
                  onClick={() => void runAction(entry, menu.text)}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs hover:bg-accent"
                >
                  <span className="text-muted-foreground">{i18n.t("contextMenu.sendToPlugin", { defaultValue: "" })}</span>
                  <span className="font-medium">{entry.pluginName}</span>
                  <span className="text-muted-foreground/70">（{entry.label}）</span>
                </button>
              ))}
            </>
          )}
        </div>
      ) : null}
    </>,
    document.body,
  );
}
