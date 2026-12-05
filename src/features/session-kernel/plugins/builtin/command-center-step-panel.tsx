/**
 * 侧边任务面板（v0.10.0 需求2）——任务会话右上角的任务面板，会话插件的内置条目。
 *
 * 任务的两种会话形态都有内容：步骤会话里是任务名、本步骤与全部步骤；主会话（分派者的会话）
 * 里是任务名与全部步骤（v0.10.0 需求2 装包后第九轮反馈）。普通会话里显示空态、不收起；
 * 从任务的会话切到普通会话时收起（面板外壳由宿主画，插件只能从里面收）。「进入任务看板」（右上角的图标钮）、
 * 点一步进它的会话都在内容件里；数据直接取指挥台的查询命令。
 *
 * 内容件与数据钩子在 features/command-center（共享组件层，同上下文水位环、
 * 产物中心的先例：内核这里只放描述符）。零内核改动：新增这一个内置条目即可。
 */
import { CommandCenterStepPanelBody } from "@/features/command-center/components/step-session-panel";
import { SESSION_PLUGIN_CONTRACT_VERSION } from "../types";
import type { SessionPluginDescriptor } from "../types";

export const COMMAND_CENTER_STEP_PANEL_PLUGIN_ID = "session.command-center-step";

export const commandCenterStepPanelPlugin: SessionPluginDescriptor = {
  id: COMMAND_CENTER_STEP_PANEL_PLUGIN_ID,
  displayNameKey: "commandCenter.stepSessionPanel.name",
  displayNameFallback: "任务步骤面板",
  descriptionKey: "commandCenter.stepSessionPanel.description",
  descriptionFallback: "任务面板：在任务的主会话里显示任务名与全部步骤，在步骤会话里另有本步骤；在任何会话里都能打开，直接切到各步骤的会话",
  contractVersion: SESSION_PLUGIN_CONTRACT_VERSION,
  source: "builtin",
  permissions: ["invoke:command-center.step-for-session", "invoke:command-center.lead-task-for-session"],
  icon: "git-branch",
  mounts: [
    {
      kind: "dock-panel",
      titleKey: "commandCenter.stepSessionPanel.title",
      titleFallback: "任务",
      Component: CommandCenterStepPanelBody,
      // 弹窗类面板一律悬浮（同搜索 / 用量 / 待办）。v0.10.0 用户实测反馈轮：原先声明成
      // 贴边停靠（right），贴边停靠会让会话区避让出面板的宽度，居中的消息列整体左移
      // （用户：「任务弹窗会导致会话消息整体左移，这不对，参考其他弹窗都没有这个问题」）。
      // 悬浮窗盖在会话区上面，不动消息。
      defaultSlot: "float",
    },
  ],
};
