/**
 * 「对话记忆」（v0.10.0 公司实测反馈轮第 3 条）——会话插件的内置条目：右上角悬浮窗
 * （与步骤会话「任务」窗同款）。原来会话头的两个小图标（记忆条数 / 钉住条数）由它取代。
 * 记忆被写入时自动弹开：识别在会话页的钩子里（`features/memory/use-dialog-memory-writes.ts`），
 * 经面板激活性请求打开这里。
 *
 * v0.10.0 装包后第三轮反馈（用户：「导出会话按钮旁边还有一个记忆按钮，这个记忆按钮去掉即可，
 * 记忆已经集成到悬浮插件里了」）：会话头的入口按钮去掉，入口归能力中心。
 *
 * 内容件在 features/memory（同任务面板的先例：内核这里只放描述符）。零内核改动。
 */
import { DialogMemoryPanelBody } from "@/features/memory/dialog-memory-panel";
import { SESSION_PLUGIN_CONTRACT_VERSION } from "../types";
import type { SessionPluginDescriptor } from "../types";

export const DIALOG_MEMORY_PLUGIN_ID = "session.dialog-memory";

export const dialogMemoryPlugin: SessionPluginDescriptor = {
  id: DIALOG_MEMORY_PLUGIN_ID,
  displayNameKey: "memory.dialogPanelName",
  displayNameFallback: "对话记忆",
  descriptionKey: "memory.dialogPanelDescription",
  descriptionFallback: "对话记忆：右上角的悬浮窗——记忆库摘要、本会话钉住的内容、进入记忆菜单；从能力中心打开，记忆被写入时自动弹开",
  contractVersion: SESSION_PLUGIN_CONTRACT_VERSION,
  source: "builtin",
  permissions: [],
  icon: "brain",
  mounts: [
    {
      kind: "dock-panel",
      titleKey: "memory.dialogPanelTitle",
      titleFallback: "对话记忆",
      Component: DialogMemoryPanelBody,
      // 悬浮窗盖在会话区上面，不动消息（与任务面板同一个理由）。
      defaultSlot: "float",
    },
  ],
};
