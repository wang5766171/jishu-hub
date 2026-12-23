/**
 * 往来卡片（v0.10.3 需求2 前半）——会话插件的内置条目。
 *
 * 接管代码块语言 `jishu-interaction`：只出现在主智能体（分派者）的会话里，是引擎读会话时合成的
 * 往来卡片（主智能体和执行者的每一次往来，按方向 / 类型归卡、相邻同向同类一组、默认折叠；
 * `rust:command_center/interaction_cards.rs`）。内容件在 features/command-center（同方案卡片：
 * 内核这里只放描述符，任务不进内核）。插件中心关掉它，这种代码块就按普通代码块显示。
 */
import { InteractionCard, isInteractionCardCode } from "@/features/command-center/components/interaction-card";
import { SESSION_PLUGIN_CONTRACT_VERSION } from "../types";
import type { SessionPluginDescriptor } from "../types";
export const COMMAND_CENTER_INTERACTION_PLUGIN_ID = "session.command-center-interaction";

/** 和 `rust:command_center/interaction_cards.rs` 的 `INTERACTION_CARD_LANGUAGE` 一致。 */
export const INTERACTION_CARD_LANGUAGE = "jishu-interaction";

export const commandCenterInteractionCardPlugin: SessionPluginDescriptor = {
  id: COMMAND_CENTER_INTERACTION_PLUGIN_ID,
  displayNameKey: "commandCenter.interactionCard.name",
  displayNameFallback: "往来卡片",
  descriptionKey: "commandCenter.interactionCard.description",
  descriptionFallback:
    "往来卡片：主智能体和执行者的每一次往来（派活、反馈、裁决、调度动作…）按方向和类型归成卡片，默认折叠、点开看内容",
  contractVersion: SESSION_PLUGIN_CONTRACT_VERSION,
  source: "builtin",
  permissions: [],
  mounts: [
    {
      kind: "block-renderer",
      matching: "code",
      languages: [INTERACTION_CARD_LANGUAGE],
      // 只认这一种语言；内容认不出是卡片的（理论上来路就是引擎合成的）不接管，照普通代码块显示。
      detect: (_language: string, code: string) => isInteractionCardCode(code),
      Component: InteractionCard,
    },
  ],
};
