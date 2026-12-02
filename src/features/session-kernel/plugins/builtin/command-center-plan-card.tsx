/**
 * 方案卡片（v0.10.0 装包后第四轮反馈）——会话里的代码块渲染件，会话插件的内置条目。
 *
 * 接管代码块语言 `jishu-plan`：这种代码块只出现在主智能体（分派者）的会话里，由读会话的数据层生成
 * （引擎把落了地的每一版方案换成一条这种代码块）。内容件在 features/command-center（同步骤面板的
 * 先例：内核这里只放描述符，任务不进内核）。
 */
import { CommandCenterPlanCard } from "@/features/command-center/components/plan-card";
import { SESSION_PLUGIN_CONTRACT_VERSION } from "../types";
import type { SessionPluginDescriptor } from "../types";

export const COMMAND_CENTER_PLAN_CARD_PLUGIN_ID = "session.command-center-plan-card";

/** 方案卡片占的代码块语言（和 `rust:command_center/talk.rs` 的 `PLAN_CARD_LANGUAGE` 一致）。 */
export const PLAN_CARD_LANGUAGE = "jishu-plan";

export const commandCenterPlanCardPlugin: SessionPluginDescriptor = {
  id: COMMAND_CENTER_PLAN_CARD_PLUGIN_ID,
  displayNameKey: "commandCenter.planCard.name",
  displayNameFallback: "方案卡片",
  descriptionKey: "commandCenter.planCard.description",
  descriptionFallback: "方案卡片：主智能体出的每一版方案在会话里画成卡片，待确认时可以在卡片上直接开始执行",
  contractVersion: SESSION_PLUGIN_CONTRACT_VERSION,
  source: "builtin",
  permissions: [],
  mounts: [
    {
      kind: "block-renderer",
      matching: "code",
      languages: [PLAN_CARD_LANGUAGE],
      // 只认这一种语言；内容认不出来时内容件自己不画。
      detect: () => true,
      Component: CommandCenterPlanCard,
    },
  ],
};
