/**
 * 混合插件实时预览面板（v0.9.5 需求1（原需求26）2b）。
 *
 * 向导编辑器源码 →（防抖 600ms）hybrid_preview_write 写入
 * `plugins/.preview/component.js`，hybrid_preview_dir 返回的就是该预览目录
 * 本身（component.js 直接在它下面；asset 协议允许范围
 * `$HOME/.jishu-hub/plugins/**`，见 src-tauri/tauri.conf.json 的
 * security.assetProtocol.scope）→ loadHybridComponent 完整装载链（指纹热更/
 * script 注入/JishuPlugin.register 匹配/2s 超时）→ HybridErrorBoundary 包裹
 * 渲染（非沙箱——评审 P1-6：iframe 沙箱与 CSP/assetProtocol 冲突，复用
 * hybrid-runtime 的可注入缝）。
 *
 * 预览 payload：模拟数据（按源类型给最小可用形状——消息流/轮次/块）。
 * 失败形态：装载错误（语法/未注册/超时）或渲染崩溃（ErrorBoundary）都
 * 显示具体错误信息（复用 hybrid-runtime 错误态文案语义）。
 */
import { createElement, useEffect, useState } from "react";
import i18n from "@/i18n";
import type { ComponentType } from "react";
import { invokeCommand } from "@/hooks/use-invoke";
import {
  loadHybridComponent,
  HybridErrorBoundary,
} from "@/features/session-kernel/capabilities/composition/hybrid-runtime";
import type { SourcePayload } from "@/features/session-kernel/capabilities/types";
import { SkeletonLines } from "@/components/ui/skeleton-blocks";

export interface HybridPreviewPanelProps {
  /** 编辑器当前源码。 */
  source: string;
  /** 清单 plugin.id（register 匹配 + 装载链 pending 键）。 */
  pluginId: string;
  /** 模拟源类型（决定 payload 形状）。 */
  sourceType?: "messages" | "turns" | "code-block";
  /** 预览区高度。 */
  height?: string;
}

/** 模拟 payload（按源类型最小形状）。示例文案会渲染给用户看，走文案库键 + 中文兜底。 */
function demoPayloadOf(sourceType: NonNullable<HybridPreviewPanelProps["sourceType"]>): SourcePayload {
  switch (sourceType) {
    case "turns":
      return {
        kind: "turns",
        turns: [
          { role: "user", text: i18n.t("hybridPreview.demoTurnUser", { defaultValue: "示例问题" }), cost: 0.01 } as never,
          { role: "assistant", text: i18n.t("hybridPreview.demoTurnAssistant", { defaultValue: "示例回答……" }), cost: 0.03 } as never,
        ],
        activeIndex: 1,
        jump: () => undefined,
      };
    case "code-block":
      return { kind: "code-block", language: "js", code: "console.log('demo');" };
    case "messages":
    default:
      return {
        kind: "aggregate",
        data: [
          { role: "user", content: i18n.t("hybridPreview.demoMsgUser", { defaultValue: "你好" }) },
          { role: "assistant", content: i18n.t("hybridPreview.demoMsgAssistant", { defaultValue: "你好！这是预览数据。" }) },
          { role: "user", content: i18n.t("hybridPreview.demoMsgUser2", { defaultValue: "再来一条" }) },
        ] as never,
      };
  }
}

export function HybridPreviewPanel({
  source,
  pluginId,
  sourceType = "messages",
  height = "240px",
}: HybridPreviewPanelProps) {
  const [component, setComponent] = useState<ComponentType<Record<string, unknown>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    // 防抖：编辑器停顿 600ms 后再写盘装载（每次击键都注入会抖）。
    // 三轮评审 C25：cancelled 提升到 effect 顶层——修前写在 setTimeout 回调
    // 内部且 return 的 cleanup 无人接收（回调返回值被丢弃），异步装载在途时
    // 组件卸载/源码更换后 cancelled 恒 false，旧慢结果会反过来覆盖新结果。
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        setLoading(true);
        setError(null);
        try {
          const fingerprint = await invokeCommand<string>("hybrid_preview_write", { source });
          if (cancelled) return;
          // dir 即预览目录本身（…/plugins/.preview，component.js 直接在其
          // 下），原样透传给装载链——多拼一层子目录，文件就不存在了（404）。
          const dir = await invokeCommand<string>("hybrid_preview_dir");
          const loaded = await loadHybridComponent(pluginId, dir, "component.js", fingerprint);
          if (cancelled) return;
          if (loaded instanceof Error) {
            setComponent(null);
            setError(loaded.message);
          } else {
            setComponent(() => loaded as ComponentType<Record<string, unknown>>);
          }
        } catch (err) {
          if (!cancelled) {
            setComponent(null);
            setError(String(err));
          }
        } finally {
          if (!cancelled) setLoading(false);
        }
      })();
    }, 600);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [source, pluginId]);

  const payload = demoPayloadOf(sourceType);

  return (
    <div
      className="relative overflow-auto rounded-md border border-border bg-muted/10 p-3"
      style={{ height }}
    >
      {loading && (
        /* 需求27 批次03：装载期覆盖层画骨架行，不再画转圈与「预览装载中」文字 */
        <div className="absolute inset-0 z-10 bg-background/40 p-3" data-preview-loading="">
          <SkeletonLines lines={4} widths={["w-2/3", "w-full", "w-full", "w-1/2"]} gapClass="gap-2.5" />
        </div>
      )}
      {error && (
        <div className="space-y-1 p-2 font-mono text-2xs leading-relaxed text-(--state-err-ink)">
          <div className="font-semibold">{i18n.t("hybridPreview.failed", { defaultValue: "" })}</div>
          <div className="whitespace-pre-wrap">{error}</div>
        </div>
      )}
      {!error && component && (
        <HybridErrorBoundary pluginId={pluginId}>
          <PreviewHost component={component} payload={payload} />
        </HybridErrorBoundary>
      )}
      {!error && !component && !loading && (
        <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
          {i18n.t("hybridPreview.empty", { defaultValue: "" })}
        </div>
      )}
    </div>
  );
}

/** JSX 宿主渲染（class/function 组件统一 createElement）。 */
function PreviewHost({
  component,
  payload,
}: {
  component: ComponentType<Record<string, unknown>>;
  payload: SourcePayload;
}) {
  return createElement(component, { payload, options: {}, actions: [] } as Record<string, unknown>);
}
