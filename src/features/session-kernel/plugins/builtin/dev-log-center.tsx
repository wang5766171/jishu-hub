/**
 * 「日志中心」（v0.10.0 装包后第三轮反馈，用户：「产物的看板也支持接入插件入口，会话已经有插件了，
 * 看板也可以有插件，比如首当其冲的将日志中心加过来」）——会话插件的内置条目：公共右侧栏里的
 * 面板（与产物中心同形态），会话页与任务看板的能力中心里都有。声明了 `taskBoard`，所以看板的
 * 能力中心会列它。
 *
 * 原先（v0.9.4 需求12）日志中心不是插件：面板层里写死一个悬浮入口按钮 + 铺满的浮层。现在入口
 * 归能力中心、外壳归公共右侧栏，本插件只放描述符；内容件在 components/dev。
 *
 * 开关不变（架构文档 §11）：dev 构建恒开，或设置里强制开启——由注册表的「已启用」集合按
 * `devLogAvailable()` 过滤。管理条目仍是插件页的「开发日志中心」卡（不走后端启停清单）。
 */
import { DevLogPanel } from "@/components/dev/dev-log-center";
import { SESSION_PLUGIN_CONTRACT_VERSION } from "../types";
import type { SessionPluginDescriptor } from "../types";

export const DEV_LOG_CENTER_PLUGIN_ID = "session.dev-log";

export const devLogCenterPlugin: SessionPluginDescriptor = {
  id: DEV_LOG_CENTER_PLUGIN_ID,
  displayNameKey: "plugins.devLogName",
  displayNameFallback: "开发日志中心",
  descriptionKey: "plugins.devLogDesc",
  descriptionFallback:
    "会话区与任务看板的能力中心里的日志中心（含生产构建），全流程会话流转 / 时序日志可复制导出，便于问题排查。默认关闭。",
  contractVersion: SESSION_PLUGIN_CONTRACT_VERSION,
  source: "builtin",
  permissions: [],
  icon: "bug",
  taskBoard: true,
  mounts: [
    {
      kind: "sidebar-panel",
      titleKey: "devLog.title",
      titleFallback: "开发日志中心",
      Component: DevLogPanel,
    },
  ],
};
