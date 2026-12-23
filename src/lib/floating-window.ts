import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { devLog } from "@/lib/dev-log";

const floatingWindows = new Map<string, WebviewWindow>();
const FLOAT_WIDTH = 320;
const FLOAT_HEIGHT = 120;
const FLOAT_GAP = 8;

/**
 * 主窗口此刻的主题底色（v0.10.3 需求21）：悬浮窗创建参数 backgroundColor 用——窗口开出来的第一瞬
 * 到 HTML 渲染前的那段原生底色不再露白（transparent:false 时 Windows 默认白）。色值不写死：用探针
 * 元素让浏览器解析当前主题的 --color-background（内置档或主题插件样式表注入后的值都成立），
 * 读计算后的 rgb。解析不出（老样式表异常等）返回 undefined，创建参数就不传——行为退回原样。
 */
function currentBackgroundRgb(): [number, number, number] | undefined {
  try {
    const probe = document.createElement("div");
    probe.style.display = "none";
    probe.style.backgroundColor = "var(--color-background)";
    document.body.appendChild(probe);
    const computed = getComputedStyle(probe).backgroundColor;
    probe.remove();
    const m = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(computed);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
  } catch {
    return undefined;
  }
}

export async function openFloatingSession(
  sessionId: string,
  sessionName: string,
  agentId: string,
  projectEncoded: string,
  agentName?: string,
  /** 悬浮的是哪个任务的主会话（v0.10.3 需求18，任务列表右键开出窗时带）——「恢复」回指挥台全靠它。 */
  taskId?: string,
) {
  // If already open, focus it
  const existing = floatingWindows.get(sessionId);
  if (existing) {
    try {
      await existing.setFocus();
      return;
    } catch {
      floatingWindows.delete(sessionId);
    }
  }

  // Calculate position: outside main window's left edge, stacked vertically
  let x = 20, y = 20;
  try {
    const mainWin = getCurrentWindow();
    const pos = await mainWin.outerPosition();
    const size = await mainWin.outerSize();
    const isFullscreen = await mainWin.isFullscreen();
    const isMaximized = await mainWin.isMaximized();

    if (isFullscreen || isMaximized) {
      // Fallback: top-left corner of screen
      x = 20;
      y = 20;
    } else {
      // Place to the left of the main window, aligned to top
      x = pos.x - FLOAT_WIDTH - FLOAT_GAP;
      y = pos.y;
      // If no room on the left, place to the right
      if (x < 0) {
        x = pos.x + size.width + FLOAT_GAP;
      }
    }
  } catch {
    // fallback
  }

  // Stack multiple floating windows vertically
  const existingCount = floatingWindows.size;
  y += existingCount * (FLOAT_HEIGHT + FLOAT_GAP);

  // 窗口原生底色跟主题（圆角外不露白的第一层）：取主窗口此刻主题底色传给创建参数；
  // HTML 渲染后由 body 背景（var(--color-background)）接管，两层颜色同源。
  const bg = currentBackgroundRgb();
  if (bg) devLog("panel", `[floating-window] 开窗底色按主题设为 rgb(${bg.join(",")})`);
  else devLog("panel", "[floating-window] 主题底色解析不出，开窗底色退回默认（HTML 层仍跟主题）");

  const label = `floating-${sessionId.slice(0, 8)}`;
  const url =
    `index.html?floating=${sessionId}&name=${encodeURIComponent(sessionName)}&agent=${encodeURIComponent(agentId)}` +
    `&project=${encodeURIComponent(projectEncoded)}&agentName=${encodeURIComponent(agentName ?? agentId)}` +
    (taskId ? `&task=${encodeURIComponent(taskId)}` : "");

  const win = new WebviewWindow(label, {
    url,
    // 需求2（v0.9.4）：dev 下悬浮窗标题同样加后缀，任务栏/Alt-Tab 可辨。
    title: import.meta.env.DEV ? `${sessionName} · DEV` : sessionName,
    width: FLOAT_WIDTH,
    height: FLOAT_HEIGHT,
    minWidth: 240,
    minHeight: 80,
    resizable: true,
    decorations: false,
    alwaysOnTop: true,
    center: false,
    x,
    y,
    transparent: false,
    // v0.10.3 需求21：开窗那一瞬的原生底色跟主题（HTML 渲染前不露白；真机核对留给集中测试）。
    ...(bg ? { backgroundColor: bg as [number, number, number] } : {}),
  });

  win.once("tauri://error", () => {
    floatingWindows.delete(sessionId);
  });

  win.once("tauri://destroyed", () => {
    floatingWindows.delete(sessionId);
  });

  floatingWindows.set(sessionId, win);
}

export function closeFloatingSession(sessionId: string) {
  const win = floatingWindows.get(sessionId);
  if (win) {
    win.close().catch((e) => { devLog("ipc", "IPC failed:", e); });
    floatingWindows.delete(sessionId);
  }
}

export function isFloatingOpen(sessionId: string): boolean {
  return floatingWindows.has(sessionId);
}
