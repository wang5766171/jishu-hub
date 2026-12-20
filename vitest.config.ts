import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "path";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      // pi 扩展契约测试（src/pi-extensions/）：pi workspace 包名在 hub 根不可
      // 解析——别名到 Type 构建器测试替身（schema 形态与契约断言无关）。
      "@earendil-works/pi-ai": path.resolve(
        __dirname,
        "./src/pi-extensions/__stubs__/pi-ai.ts",
      ),
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test-setup.ts"],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      // src-tauri 只排除构建产物——resources/extensions 下有 pi 扩展契约测试
      //（vitest 收集；tsc 不扫 src-tauri，pi workspace 包名经别名解析）。
      "**/src-tauri/target/**",
      "**/third_party/**",
      // git worktree 位于仓库目录树内（.claude/worktrees/<name>/），若不排除，
      // 主仓跑 vitest 会连 worktree 的用例一起收集 → 两份 React 实例混用，
      // 报出大量 "Cannot read properties of null (reading 'useContext')" 假失败。
      "**/.claude/worktrees/**",
      // 机枢自己的任务工作树也在仓库目录树内（.jishu-hub/worktrees/<任务号>-<步骤>/，需求16/17 的
      // 开发实例目录分家后就在这里）：同一个坑——带 node_modules 的副本会被连用例一起收集，
      // 全量数字变成主仓的数倍、双 React 实例报假失败（v0.10.2 收尾集成步实测：20 个守卫目标收出 160 个文件）。
      "**/.jishu-hub/worktrees/**",
      // develop 是指向需求与流程文档（Obsidian 库，不进 git）的目录联接，不是代码：
      // 存放在那里的参考用 *.test.tsx 会被收集并在联接路径下解析失败
      //（12-03 收口批：两份「撤回的代码」让全量 vitest 假失败 2 个文件；
      // 12-11 目录改名成 develop 之后排除规则跟着改名，否则备份里的 24 份用例会全红）。
      // 仓库里的 docs/ 是知识库，只有 Markdown，不需要排除。
      "**/develop/**",
    ],
  },
});
