/**
 * 外站链接的全局单一拦截点（v0.10.1 反馈#11：不要应用内全屏打开网站）。
 *
 * 用户点消息 / 产物 / 文件预览 / 任何面板里的外站链接时，主 webview 会被
 * 整窗导航走（应用没有系统边框，回不去）。修法不在各个渲染点各拦各的——
 * 应用最外层挂一个捕获阶段的 document 级 click 监听：任何 `<a href>` 指向
 * 应用外的 http(s) 地址一律拦下默认跳转，交给右侧栏网页面板打开（v0.10.3 需求29
 * 批次03：承载是独立 WebviewWindow，不与主 webview 共 HWND / 浏览器进程；面板上
 * 保留「用默认浏览器打开」按钮兑底，走 lib/open-external；批次02 曾一度整体改走
 * 系统浏览器，用户裁定改回应用内显示）；应用内部的路由
 * （相对路径、# 锚点、asset: 等应用协议、应用自己的页面地址）照旧走。
 * 消息正文、产物预览、文件查看器、词典文案、插件给的 HTML 里的链接都算——
 * 拦截认 DOM 上的 `<a>`，不认「哪一层渲染的」。
 *
 * 主窗口层面没有系统级的导航闸（tauri.conf.json 里声明的窗口挂不上
 * on_navigation）——这一层是唯一的拦截点，见交接。
 */

/** 这个 href 是不是「应用外的 http(s) 地址」（按 baseHref 解析相对路径后判断）。 */
export function isExternalHttpUrl(rawHref: string, baseHref: string): boolean {
  const raw = rawHref.trim();
  if (!raw) return false;
  let url: URL;
  try {
    url = new URL(raw, baseHref);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  let base: URL;
  try {
    base = new URL(baseHref);
  } catch {
    return true;
  }
  // 应用自己的页面地址（同源）不拦；打包后应用源是 tauri 系协议，任何
  // http(s) 天然不同源，都算外站。
  return url.origin !== base.origin;
}

/**
 * 安装全局拦截：返回注销函数。`open` 收到解析后的绝对地址——接线方把它
 * 交给右侧栏网页面板（app.tsx 接 openWebPanel；批次02 曾交系统浏览器，批次03
 * 按用户裁决改回面板）。
 */
export function installExternalLinkGate(open: (url: string) => void): () => void {
  const onClick = (event: MouseEvent) => {
    // 别的处理器已经处理过（artifact 引用、右键菜单等）就不抢
    if (event.defaultPrevented) return;
    if (event.button !== 0) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest("a[href]");
    if (!anchor) return;
    const href = anchor.getAttribute("href") ?? "";
    if (!isExternalHttpUrl(href, window.location.href)) return;
    event.preventDefault();
    try {
      open(new URL(href, window.location.href).toString());
    } catch {
      open(href);
    }
  };
  // 捕获阶段：先于任何冒泡阶段的 React 处理器，主窗口的默认导航在源头被拦死。
  document.addEventListener("click", onClick, true);
  return () => document.removeEventListener("click", onClick, true);
}
