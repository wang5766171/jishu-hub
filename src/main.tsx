// 必须排第一个：模块按书写顺序求值，全局兜底错误处理器要先于其余全部代码装好（原因见该文件头）
import "@/lib/fatal-error-handlers";
import React from "react";
import ReactDOM from "react-dom/client";
import "./index.css";
import "@/i18n";

const params = new URLSearchParams(window.location.search);
const isFloating = params.has("floating");

// v0.10.3 需求18 修复轮 C（P-6）：`import App from "./app"` 原来是静态依赖——悬浮窗也要先背
// 主应用整张模块图（含 app.tsx 顶层对 chat-page / command-center-page / manage-page 三个顶级页
// 的启动预热）才能开始取自己的视图。dev 下模块图按需转换，悬浮窗冷首开就是几百个模块的往返，
// 几十秒里窗内标题、「恢复」钮一直出不来（集中测试 TF-1 / TF-2 的 8s / 6s 判定窗全耗在等图上）。
// 现在 ./app 只在非悬浮分支动态取：悬浮窗只加载 index.css + i18n + floating-session 自己那份图，
// 主窗口的加载顺序不变（处理器 → 样式与 i18n → app 图，预热仍在 app.tsx 顶层发）。
if (isFloating) {
  // Lazy load floating view to keep main bundle small
  import("./components/sessions/floating-session").then(({ FloatingSessionApp }) => {
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <FloatingSessionApp />
      </React.StrictMode>,
    );
  });
} else {
  void import("./app").then(({ default: App }) => {
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <App />
      </React.StrictMode>,
    );
  });
}
