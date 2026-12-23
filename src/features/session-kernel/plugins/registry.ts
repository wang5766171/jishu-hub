import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { invokeCommand } from "@/hooks/use-invoke";
import { sessionExportPlugin } from "./builtin/session-export";
import { usagePanelPlugin } from "./builtin/usage-panel";
import { messageSearchPlugin } from "./builtin/message-search";
import "@/features/session-kernel/capabilities/renderers/components/MermaidRenderer";
// 需求14 M5 批1：html/interaction 组合化——渲染键注册（组件本体）+ 内置
// 组合清单（描述符/挂载声明，resources/composed-plugins/*.toml）。
import "@/features/session-kernel/capabilities/renderers/components/HtmlRenderer";
import "@/features/session-kernel/capabilities/renderers/components/InteractionRenderer";
import "@/features/session-kernel/capabilities/renderers/components/primitives";
import "@/features/session-kernel/capabilities/sources/aggregate-source";
import "@/features/session-kernel/capabilities/sources/artifact-index";
import "@/features/session-kernel/capabilities/actions";
import { composedPlugins, composedVersion, subscribeComposed } from "@/features/session-kernel/capabilities/composition/loader";
import { artifactsPlugin } from "./builtin/artifacts";
import { streamStatusPlugin } from "./builtin/stream-status";
// v0.10.1 需求1 C-3：回合花销排在水位环前面——同一行里它落在环的左边，
//「水位环 | 模型 | 思考档」这个用户定过的次序不变。
import { turnCostPlugin } from "./builtin/turn-cost";
import { contextRingPlugin } from "./builtin/context-ring";
import { todoBoardPlugin } from "./builtin/todo-board";
import { agentPreconnectPlugin } from "./builtin/agent-preconnect";
import { commandCenterPlugin } from "./builtin/command-center-plugin";
import { commandCenterStepPanelPlugin } from "./builtin/command-center-step-panel";
import { commandCenterPlanCardPlugin } from "./builtin/command-center-plan-card";
import { commandCenterActionNotePlugin } from "./builtin/command-center-action-note";
import { commandCenterInteractionCardPlugin } from "./builtin/command-center-interaction-card";
import { devLogCenterPlugin, DEV_LOG_CENTER_PLUGIN_ID } from "./builtin/dev-log-center";
import { dialogMemoryPlugin } from "./builtin/dialog-memory";
import type { SessionPluginDescriptor } from "./types";
import { devLogAvailable, devLogFlagVersion, subscribeDevLogFlag } from "@/lib/dev-log";

/**
 * 前端会话插件注册表（v0.9.2 需求1 P3）——镜像后端微内核形态：
 * 「id → 实现」映射 + 启用过滤。新增内置插件 = 新增一个描述符（零内核/
 * 宿主改动），这是 Stage 0 的开闭原则机械检验标准。
 *
 * 注册纪律：后端 `builtin_session_plugin_specs()` 与此处按 id 对齐；前端
 * 实现未落地不登记后端描述符（插件页不出现无实现的开关）。
 */
const BUILTIN_SESSION_PLUGINS: SessionPluginDescriptor[] = [
  // 注：HTML 实时渲染（html-render，聊天流内 ```html 代码块渲染卡）与产物
  // 中心（artifacts，产出文件侧栏预览）是两个能力，均保留——前者处理代码
  // 块、后者处理落盘文件（v0.9.3 测试期用户确认，非 html-preview 残留）。
  sessionExportPlugin,
  usagePanelPlugin,
  messageSearchPlugin,
  artifactsPlugin,
  streamStatusPlugin,
  turnCostPlugin,
  contextRingPlugin,
  // v0.9.5 需求12：待办看板（右上角悬浮列表，rpiv-todo 快照可视化）——
  // 注意它**不进后端 builtin_session_plugin_specs**（无独立管理条目）：
  // 用户层面与 rpiv-todo 是一个「待办」插件（见 SESSION_PLUGIN_PROXY）。
  todoBoardPlugin,
  // v0.9.7 需求12：Agent 预连接池——引擎级插件（实现于 Rust preconnect.rs，
  // mounts 为空），此处描述符承担插件中心开关/配置面（maxPool 池深）。
  agentPreconnectPlugin,
  // v0.10.0 一页纸批注第 5 条：任务指挥台的设置卡——无挂载、不可关（后端列在核心件里），
  // 只承担插件中心的配置面；指挥台引擎与新建任务表单读的就是这张卡的配置。
  commandCenterPlugin,
  // v0.10.0 需求2：步骤会话右缘的任务面板——仅当该会话属于某个任务步骤时才有
  // 内容（普通会话里内容件返回空并把面板收起）；经停靠面板挂载点进入，内核零改动。
  commandCenterStepPanelPlugin,
  // v0.10.0 装包后第四轮反馈：主智能体会话里的方案卡片（代码块语言 jishu-plan 的渲染件）——
  // 引擎把落了地的每一版方案换成这种代码块，这里把它画成卡片，待确认时能在卡片上开始执行。
  commandCenterPlanCardPlugin,
  // 公司实测反馈轮装包后第二轮：主智能体给引擎的动作块（代码块语言 jishu-action）在会话里写成一行
  // 「它的决定」。收口批评审 R-B P1-3：原先写死在内核的 MarkdownPreWithRenderers 里，挪成插件条目。
  commandCenterActionNotePlugin,
  // v0.10.3 需求2 前半：往来卡片（代码块语言 jishu-interaction 的渲染件）——引擎读会话时把往来
  // 记录按「相邻同向同类」合成一组（rust:command_center/interaction_cards.rs），这里画成卡片：
  // 默认折叠、右上角展开 / 收起、展开后限高滚动。
  commandCenterInteractionCardPlugin,
  // v0.10.0 公司实测反馈轮第 3 条（需求1）：右上角悬浮窗（记忆库摘要 / 本会话钉住的内容 / 进入
  // 记忆菜单）；记忆被写入时自动弹开。会话头的入口按钮已按装包后第三轮反馈去掉，入口归能力中心。
  dialogMemoryPlugin,
  // v0.10.0 装包后第三轮反馈：日志中心做成插件——公共右侧栏里的面板，会话页与任务看板都能开。
  // 管理条目是插件页的「开发日志中心」卡，不走后端启停清单（见 SESSION_PLUGIN_NO_BACKEND_ENTRY）；
  // 启停看 devLogAvailable()（dev 构建恒开，或强制开启）。
  devLogCenterPlugin,
];

/** 不在后端启停清单里的会话插件 id：它们的开关由别处管（待办看板代理到工具条目；
 *  日志中心是设置里的强制开关，管理卡是插件页的虚拟卡）。启用判定不经后端清单。 */
const SESSION_PLUGIN_NO_BACKEND_ENTRY: ReadonlySet<string> = new Set([DEV_LOG_CENTER_PLUGIN_ID]);

/** v0.9.5 需求12：会话插件启用态代理映射——插件 id → 代理条目 id（插件
 * 中心同一条目控制工具与挂件；用户裁决：用户层面一个「待办」插件）。
 * 代理目标不限于 kind=session（pi-todo 是 kind=tool 闸门）——refresh 侧
 * 收集全量 enabled id，交集时按本表换算。 */
const SESSION_PLUGIN_PROXY: Record<string, string> = {
  "session.todo-board": "pi-todo",
};

export function listSessionPlugins(): SessionPluginDescriptor[] {
  // v0.9.3 需求13：builtin 存量 + 组合式（manifest 装配）合并输出。
  return [...BUILTIN_SESSION_PLUGINS, ...composedPlugins()];
}

export function findSessionPlugin(id: string): SessionPluginDescriptor | undefined {
  return BUILTIN_SESSION_PLUGINS.find((plugin) => plugin.id === id);
}

interface PluginListEntry {
  id: string;
  kind: string;
  enabled: boolean;
}

/**
 * 已启用的会话插件 id 集合（含 registry 内置实现交集）。
 * 数据源：后端统一插件清单（plugins.json 启停权威）；`plugins-changed`
 * 广播（插件页开关 → 后端热重建）即时刷新，无需重启。
 */
export function useEnabledSessionPlugins(): Set<string> {
  const [backendEnabled, setBackendEnabled] = useState<Set<string> | null>(null);
  // v0.9.3 需求13：组合清单异步装载完成 → 版本快照变化 → 交集重算（否则
  // 组合插件在首查后被剔除出启用集，且 provider 不重算——渲染失效根因②）。
  const composedRev = useSyncExternalStore(subscribeComposed, composedVersion, () => 0);
  // 日志中心的开关（dev 恒开 / 强制开启）翻动时重算——它决定「日志中心」算不算已启用。
  const devLogFlagRev = useSyncExternalStore(subscribeDevLogFlag, devLogFlagVersion, () => 0);

  const refresh = useCallback(async () => {
    try {
      const result = await invokeCommand<{ plugins: PluginListEntry[] }>("plugin_list");
      setBackendEnabled(
        new Set(
          (result.plugins ?? [])
            .filter((p) => p.enabled)  // 需求12：全量收集（代理映射目标含 kind=tool 条目如 pi-todo）
            .map((p) => p.id),
        ),
      );
    } catch {
      // 查询失败保持当前值（默认全启用兜底）
    }
  }, []);

  useEffect(() => {
    void refresh();
    // 没有事件总线的地方（非 Tauri 环境 / 单测）listen 会拒绝：当成「收不到广播」处理，
    // 不留一个没人接的拒绝（指挥台的右侧栏也读这个集合，会把这条带进它的用例里）。
    const unlisten = listen("plugins-changed", () => void refresh()).catch(() => () => {});
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [refresh]);

  return useMemo(
    () => enabledSessionPluginIds(backendEnabled, devLogAvailable()),
    // composedRev / devLogFlagRev 进依赖：装载完成 / 开关翻动后重算。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [backendEnabled, composedRev, devLogFlagRev],
  );
}

/**
 * 已启用的会话插件 id 集合（纯计算，`useEnabledSessionPlugins` 的芯）：
 * - 后端清单还没回来（null）→ 全启用（首屏不闪烁，权威值到了再校正）；
 * - 回来了 → 取交集；代理映射换算后查集（session.todo-board ← pi-todo 启用态）；
 *   没有后端管理条目的（日志中心）不经清单；
 * - 日志中心只在 dev 构建或强制开启时算启用。
 */
export function enabledSessionPluginIds(backendEnabled: Set<string> | null, devLogOn: boolean): Set<string> {
  const ids = listSessionPlugins().map((p) => p.id);
  const base =
    backendEnabled === null
      ? ids
      : ids.filter((id) => SESSION_PLUGIN_NO_BACKEND_ENTRY.has(id) || backendEnabled.has(SESSION_PLUGIN_PROXY[id] ?? id));
  const result = new Set(base);
  if (!devLogOn) result.delete(DEV_LOG_CENTER_PLUGIN_ID);
  return result;
}
