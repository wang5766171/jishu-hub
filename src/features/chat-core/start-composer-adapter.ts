/**
 * 常规新会话页的「发起」适配（v0.10.0 需求2 装包后第八轮反馈第 3 条，用户：「为何新做一个，直接用如图3所示的
 * 新会话页面不就行了吗，相当于图3页面进行适配，图3选择的智能体和模型就是分派智能体，将审批方式换到+号旁边
 * 这个完全访问，也就是任务会话这里不选工具权限了，这里选审批方式。+号的功能保留，发起任务也可以添加一些
 * 技能、扩展等」）。
 *
 * 指挥台的发起页就是常规会话页本身（新会话那一屏），只是「发给谁、带什么」换了一套。会话页不认识任务，
 * 这里只约定它把哪几处交出来；给值的是指挥台那一侧（`features/command-center/components/start-from-conversation.tsx`）。
 * 没有交出来的都照常规：输入框、「+」（附件 / 技能 / MCP / 扩展）、推荐条、草稿、回车发送。
 */
import type { ReactNode } from "react";
import type { ModelPickerOption } from "./use-model-picker";

/** 发送时交给外面的那句话的几个部分。 */
export interface StartComposerSubmitDetails {
  /** 附件说明块之前的那一段（点名的技能 `@[…]` 已摘掉）——任务目标用它。 */
  text: string;
  /** 这条消息点名的工具（技能 / MCP / 扩展……），随那句话一起发。 */
  toolIds: string[];
  /** 这一次发送的直播编号（`pending-` 开头，输入框在发送一开始就造好的那个）。发起照普通发送起直播，
   *  后台起主智能体那一轮要用它（v0.10.2 需求2 第 3 件），前端起的直播才接得上事件。 */
  liveId: string;
}

/** 「+」右边那个胶囊（常规是工具权限）。 */
export interface StartComposerChip {
  label: string;
  title: string;
  value: string;
  options: Array<{ value: string; label: string; description?: string }>;
  onChange: (value: string) => void;
  /** 胶囊里的图标；不给用常规那枚（钥匙）。 */
  icon?: ReactNode;
}

export interface StartComposerAdapter {
  /** 那一屏的标题（常规是「我们应该在 X 中构建什么?」）。 */
  heading: string;
  /** 输入框里的占位文字。 */
  placeholder: string;
  /** 发送：不建普通会话，把组装好的那句话交给外面。 */
  submit: (message: string, details: StartComposerSubmitDetails) => Promise<void>;
  /** 输入框下面那一行（常规是「项目路径 + 切换」和智能体切换器）。 */
  footer: ReactNode;
  chip: StartComposerChip;
  /**
   * 紧跟在那枚胶囊后面的又一颗（v0.10.1 需求4 批次08：指挥台发起页的「执行设置」）。不给就没有；
   * 长相由给的那一边自己定（和前一颗粒用同一组胶囊类名）。
   */
  afterChip?: ReactNode;
  /** 模型选择：常规会写回智能体的全局默认；这里选的只是这一次发起的参数，交给外面。 */
  model: {
    options: ModelPickerOption[];
    /** 「服务商/模型名」；没有候选时为空串。 */
    value: string;
    select: (value: string) => void;
    /** 一个候选都没有时模型那个位置写的话（常规那里是一颗「前往配置」钮，发起页没有可去的地方）。 */
    emptyText?: string;
  };
  /** 现在能不能发（比如建任务要的候选还没到齐）。缺省能发；不能发时可以照常打字，发送钮灰着、回车不发。 */
  ready?: boolean;
  /** 输入框下面要给人看的一句话（比如「还没有能用的智能体」）；没有就不画。 */
  notice?: ReactNode;
}
