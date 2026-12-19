import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { fileURLToPath } from "url";

const host = process.env.TAURI_DEV_HOST;
// 前端端口可配：环境变量 JISHU_DEV_PORT，缺省 1420（不带参数时行为和原来一样）。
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
      // 不是前端源码的东西一概不监听——开发服务器一看到文件变化就整页重载，正在跑的用例会被掐断：
      // scripts（自动化测试的脚本、它写出的测试产物和开发实例的浏览器配置目录——里面的文件被开着，
      // 监听它启动时会直接报错退出）、docs 和各处 Markdown、测试文件、Rust 和引擎。
      // 写法带前导 `**/`：监听器是拿绝对路径去匹配的，不带的话匹配不上。
      ignored: [
        "**/src-tauri/**",
        "**/third_party/**",
        "**/scripts/**",
        "**/docs/**",
        "**/*.md",
        "**/*.{test,spec}.{ts,tsx,js,jsx,mjs}",
      ],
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
