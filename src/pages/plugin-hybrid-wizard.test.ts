/**
 * @vitest-environment node —— esbuild 的 JS API 要求真实 TextEncoder
 * （encode 出的必须是本 realm 的 Uint8Array），jsdom 环境下报
 * "Invariant violation ... incorrectly false"；本用例只调 templateCode
 * 拼字符串 + esbuild 解析，不渲染组件，node 环境即可（被测模块顶层
 * 无 DOM 访问，window/document 都在 effect/render 内）。
 */
/**
 * 守卫：混合插件向导 templateCode 生成的代码必须是纯 JavaScript。
 *
 * 依据（装载链核实）：templateCode 的返回值就是最终落盘/注入的全文——
 * 保存经 hybrid_plugin_save 的 componentJs 参数、预览经 hybrid_preview_write
 * 的 source 参数，后端（src-tauri/src/commands/plugins.rs）都按原样字节
 * atomic_write 成 component.js；运行时由 hybrid-runtime.tsx 的
 * injectScriptElement 以经典 <script src=asset-url> 注入 WebView 执行。
 * 装载路径上没有任何 esbuild/sucrase/Babel 转译，TypeScript 专属写法
 * （类型断言 as / 类型标注 / 非空断言 ! 等）运行时直接语法错误。
 *
 * 解析工具：仓库现成 esbuild（vite 依赖）transformSync(code, { loader: "js" })。
 * 类型断言、类型标注、非空断言、interface / type / enum / satisfies / as const
 * 在 loader: "js" 下报错，不抛错即过。查不到的一种：泛型调用 f<T>(x)——它被
 * 当成比较运算解析，不报错（浏览器里也一样不报语法错误，只是结果不对）。
 * 生成代码无外壳再拼装（templateCode 返回值即最终脚本），可整体解析。
 *
 * 挂载说明：templateCode 只吃 (id, sourceType)，挂载（mount）不参与代码
 * 生成（只进 [render].mount 的 TOML），故 3 个内容源即全部生成形态、
 * 5 种挂载两两相同。
 *
 * 变异核对记录（scripts/mutation-check.mjs 需规格文件且被测文件在途改动，
 * 按手工等价流程）：把 (m && m.role) || "" 改回原断言
 * (m as { role?: string }).role ?? "" → messages / stream-state 两用例红
 *（esbuild 报 <stdin>:9:20: ERROR: Expected ")" but found "as"，turns
 * 保持绿）；按字节还原（sha256 前后一致）后复绿。
 */
import { describe, expect, it } from "vitest";
import { transformSync } from "esbuild";
import { templateCode } from "./plugin-hybrid-wizard";

const SOURCE_TYPES = ["messages", "turns", "stream-state"] as const;

describe("plugin-hybrid-wizard templateCode 生成代码是纯 JavaScript", () => {
  for (const sourceType of SOURCE_TYPES) {
    it(`${sourceType}: esbuild loader=js 解析不抛错`, () => {
      const code = templateCode("session.guard", sourceType);
      expect(() => transformSync(code, { loader: "js" })).not.toThrow();
    });
  }
});
