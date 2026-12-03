// 必须排第一个：模块按书写顺序求值，全局兜底错误处理器要先于其余全部代码装好（原因见该文件头）
import "@/lib/fatal-error-handlers";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./app";
import "./index.css";
import "@/i18n";

const params = new URLSearchParams(window.location.search);
const isFloating = params.has("floating");

if (isFloating) {
  // Lazy load floating view to keep main bundle small
  import("./components/sessions/floating-session").then(({ FloatingSessionView }) => {
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <FloatingSessionView />
      </React.StrictMode>,
    );
  });
} else {
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
