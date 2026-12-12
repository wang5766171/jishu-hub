/**
 * 守卫：混合插件实时预览装载链——地址契约与三态渲染。
 *
 * 背景（真机实测）：后端 hybrid_preview_dir 返回的就是预览目录本身
 * （…/plugins/.preview，component.js 直接在它下面）；前端曾在 dir 后再拼
 * 一层 `/.preview`，asset URL 变成 `.preview/.preview/component.js` → 404
 * → 预览一直「预览失败」（从预览功能上线那一笔起就是这样）。
 * 用例 1 把「dir 原样透传」钉进契约，拼接层回归即红。
 *
 * 替身边界：invokeCommand 整模块替换（面板只用 invokeCommand 这一个
 * 导出）；hybrid-runtime 只替换 loadHybridComponent（importOriginal 展开
 * 其余导出保持原实现——HybridErrorBoundary 走真身）。600ms 防抖用假
 * 定时器推进，异步链在 act 内放行。
 */
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HybridPreviewPanel } from "./hybrid-preview-panel";

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));

const loadHybridComponent = vi.hoisted(() => vi.fn());
vi.mock("@/features/session-kernel/capabilities/composition/hybrid-runtime", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/session-kernel/capabilities/composition/hybrid-runtime")>();
  return { ...actual, loadHybridComponent };
});

const PREVIEW_DIR = "C:/hub/plugins/.preview";
const FINGERPRINT = "fp-guard-1";
const SOURCE = "JishuPlugin.register(...)";

/** 写盘 → 取目录这条后端链的替身（顺序即面板依赖的调用序）。 */
function mockBackendChain() {
  invokeCommand.mockImplementation((command: string) => {
    if (command === "hybrid_preview_write") return Promise.resolve(FINGERPRINT);
    if (command === "hybrid_preview_dir") return Promise.resolve(PREVIEW_DIR);
    return Promise.reject(new Error(`unexpected command: ${command}`));
  });
}

/** 推进 600ms 防抖并放行整条异步装载链（写盘 → 取目录 → 装载 → setState）。 */
async function flushDebounce() {
  await act(async () => {
    await vi.runAllTimersAsync();
  });
}

describe("HybridPreviewPanel 预览装载链", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    invokeCommand.mockReset();
    loadHybridComponent.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("地址原样透传：loadHybridComponent 收到的 dir 与 hybrid_preview_dir 返回的一字不差", async () => {
    mockBackendChain();
    loadHybridComponent.mockResolvedValue(() => null);

    render(<HybridPreviewPanel source={SOURCE} pluginId="session.guard" />);
    await flushDebounce();

    expect(invokeCommand).toHaveBeenNthCalledWith(1, "hybrid_preview_write", { source: SOURCE });
    expect(invokeCommand).toHaveBeenNthCalledWith(2, "hybrid_preview_dir");
    expect(loadHybridComponent).toHaveBeenCalledTimes(1);
    // 契约核心：dir 就是后端返回的那个串，不再拼任何后缀层。
    expect(loadHybridComponent.mock.calls[0]).toEqual([
      "session.guard",
      PREVIEW_DIR,
      "component.js",
      FINGERPRINT,
    ]);
  });

  it("装载失败：页面出现「预览失败」和具体错误信息", async () => {
    mockBackendChain();
    loadHybridComponent.mockResolvedValue(new Error("boom"));

    render(<HybridPreviewPanel source={SOURCE} pluginId="session.guard" />);
    await flushDebounce();

    expect(screen.getByText("预览失败")).toBeInTheDocument();
    expect(screen.getByText("boom")).toBeInTheDocument();
  });

  it("装载成功：组件上屏，消息流模拟数据 3 条可见", async () => {
    mockBackendChain();
    // 消息流 demoPayloadOf 给 3 条模拟数据；替身组件把条数画出来。
    loadHybridComponent.mockResolvedValue(({ payload }: { payload: { data: unknown[] } }) => (
      <div>共 {payload.data.length} 条</div>
    ));

    render(<HybridPreviewPanel source={SOURCE} pluginId="session.guard" />);
    await flushDebounce();

    expect(screen.getByText(/共 3 条/)).toBeInTheDocument();
    expect(screen.queryByText("预览失败")).not.toBeInTheDocument();
  });
});
