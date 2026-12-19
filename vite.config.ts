import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { fileURLToPath } from "url";

const host = process.env.TAURI_DEV_HOST;
// 前端端口可配（需求17 第二件）：环境变量 JISHU_DEV_PORT，缺省 1420（不带参数时行为和原来一样）。
// 一台机器起多个开发实例（每个工作树一个）时各用各的端口；热更新口跟着前端口 +1（只在设了 TAURI_DEV_HOST 时用到）。
const devPort = Number(process.env.JISHU_DEV_PORT || 1420);
const hmrPort = devPort + 1;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(async () => ({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  clearScreen: false,
  server: {
    port: devPort,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: hmrPort,
        }
      : undefined,
    watch: {
      // scripts/e2e/results 是自动化测试的输出目录（在仓库里、git 忽略）：结构快照往里写 .html，
      // 开发服务器一看到就整页重载——正在跑的用例会被掐断。测试产物不是源码，不监听。
      // docs 是知识库（只有 Markdown，不进前端构建），同理不监听。
      ignored: ["**/src-tauri/**", "**/third_party/**", "**/scripts/e2e/results/**", "**/docs/**"],
    },
  },
  optimizeDeps: {
    entries: ["index.html"],
    exclude: ["third_party", "src-tauri"],
  },
  build: {
    // M7 P2-6: split the heaviest vendor stacks out of the route chunks so the
    // ~774KB chat-page (markdown render stack) and ~488KB index (xyflow) shrink.
    // Conservative: only independent libs are grouped; react stays in the default
    // chunk to avoid jsx-runtime load-order issues.
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (id.includes("node_modules")) {
            if (
              id.includes("react-markdown") ||
              id.includes("remark-gfm") ||
              id.includes("rehype") ||
              id.includes("highlight.js") ||
              id.includes("lowlight") ||
              id.includes("micromark") ||
              id.includes("mdast") ||
              id.includes("unified") ||
              id.includes("hast-") ||
              id.includes("nlcst") ||
              id.includes("parse-") ||
              id.includes("property-information")
            ) {
              return "markdown";
            }
            if (id.includes("@xyflow")) {
              return "xyflow";
            }
          }
          return undefined;
        },
      },
    },
  },
}));
