/**
 * 主智能体的决定（v0.10.0 公司实测反馈轮装包后第二轮）——会话里的代码块渲染件，会话插件的内置条目。
 *
 * 接管代码块语言 `jishu-action`：只出现在主智能体（分派者）的会话里，是它给引擎的指示（第几步
 * 怎么做 / 调整方案 / 安排下一批 / 在会话里发起的任务定验收标准）。内容件在 features/command-center
 * （同方案卡片：内核这里只放描述符，任务不进内核）。
 *
 * 收口批评审 R-B P1-3：这个渲染件此前写死在内核的 MarkdownPreWithRenderers 里——内核按语言名认
 * 任务专用的代码块，等于内核含任务分支。挪到这里后内核只走块渲染器咨询点；插件中心关掉它，这种
 * 代码块就按普通代码块显示。
 */
import { LeadActionNote } from "@/features/command-center/components/lead-action-note";
import { SESSION_PLUGIN_CONTRACT_VERSION } from "../types";
import type { SessionPluginDescriptor } from "../types";

export const COMMAND_CENTER_ACTION_NOTE_PLUGIN_ID = "session.command-center-action-note";

/** 和 `rust:command_center/talk.rs` 的 `ACTION_BLOCK_LANGUAGE` 一致。 */
export const ACTION_NOTE_LANGUAGE = "jishu-action";

export const commandCenterActionNotePlugin: SessionPluginDescriptor = {
  id: COMMAND_CENTER_ACTION_NOTE_PLUGIN_ID,
  displayNameKey: "commandCenter.actionNote.name",
  displayNameFallback: "主智能体的决定",
  descriptionKey: "commandCenter.actionNote.description",
  descriptionFallback: "主智能体的决定：主智能体给引擎的指示（第几步怎么做、调整方案、安排下一批、定验收标准）在会话里写成一句话",
  contractVersion: SESSION_PLUGIN_CONTRACT_VERSION,
  source: "builtin",
  permissions: [],
  mounts: [
    {
      kind: "block-renderer",
      matching: "code",
      languages: [ACTION_NOTE_LANGUAGE],
      // 只认这一种语言；内容认不出来时内容件写成「附带了一个决定」。
      detect: () => true,
      Component: LeadActionNote,
    },
  ],
};
