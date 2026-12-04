import { SESSION_PLUGIN_CONTRACT_VERSION } from "../types";
import type { SessionPluginDescriptor } from "../types";
import type { PluginConfigField } from "../config-plane";

/**
 * 任务指挥台（v0.10.0 一页纸批注第 5 条）——**无挂载的管理面会话插件**。
 *
 * 指挥台本体是独立顶级区域（实现不在这里：引擎在 Rust `command_center/`，界面在
 * `features/command-center/`）。本描述符只承担一件事：让指挥台的设置出现在插件中心
 * 「核心引擎」里——用户原话：「任务指挥台这些可配置项都放到插件中心（需要增加一个
 * 核心引擎的内置插件）」「可设置项包括：卡主时间、自动处理次数、是否默认直接执行
 * （默认是否勾选）等，你看看还有哪些配置项补充进去」。
 *
 * 设置的权威来源就是这张卡的配置（`~/.jishu-hub/plugins-config.json` 的
 * `session.command-center` 一组）：引擎每次巡检现读（Rust `command_center/settings.rs`），
 * 新建任务表单从这里取默认值。**只有这一处**，别处不另存。
 *
 * 纪律：
 * - 这张卡没有开关（指挥台不能关）：后端把它列进不可禁用的核心件，插件页对 core 件不画开关；
 * - 下面的键与 Rust `settings.rs` 的 `ALL_KEYS` 逐字对应，那边有守卫测试；
 * - 文案走 i18n（`labelKey` 一族）：英文界面里这张卡也是英文。
 */
export const COMMAND_CENTER_PLUGIN_ID = "session.command-center";

const CONFIG_KEY = "sessionPlugins.command-center.config";

/** 审批方式三档的选项值：与 Rust `Tier` 的落库名一致（full_auto / smart_review / manual_review）。 */
export const DEFAULT_TIER_OPTIONS: Array<{ value: string; label: string; labelKey: string }> = [
  { value: "full_auto", label: "全托管", labelKey: "commandCenter.tier.fullAuto" },
  { value: "smart_review", label: "智能审核", labelKey: "commandCenter.tier.smartReview" },
  { value: "manual_review", label: "人工审核", labelKey: "commandCenter.tier.manualReview" },
];

/** 「任务指挥台」卡的设置项。引擎与新建任务表单都按这份的默认值走。 */
export const commandCenterConfigSchema: PluginConfigField[] = [
  {
    // 分组的 key 只是表单分组用（section.*），不是设置项。
    type: "section",
    key: "section.scheduling",
    label: "调度与看护",
    labelKey: `${CONFIG_KEY}.scheduling`,
    fields: [
      {
        key: "stuckThresholdMinutes",
        type: "number",
        label: "多久没有新进展算「疑似卡住」",
        labelKey: `${CONFIG_KEY}.stuckMinutes`,
        description: "步骤这么久没有新进展就标出来，交给分派者判断怎么办",
        descriptionKey: `${CONFIG_KEY}.stuckMinutesDesc`,
        default: 10,
        min: 1,
        max: 60,
        step: 1,
        unit: "分钟",
        unitKey: `${CONFIG_KEY}.unitMinutes`,
      },
      {
        key: "maxAutoHandles",
        type: "number",
        label: "自动处置次数",
        labelKey: `${CONFIG_KEY}.maxAutoHandles`,
        description: "一个步骤出状况后，最多让分派者自动处置几次；用完留给你。0 = 不自动处置",
        descriptionKey: `${CONFIG_KEY}.maxAutoHandlesDesc`,
        default: 10,
        min: 0,
        max: 100,
        step: 1,
        unit: "次",
        unitKey: `${CONFIG_KEY}.unitTimes`,
      },
      {
        key: "maxParallelSteps",
        type: "number",
        label: "同时执行的步骤数",
        labelKey: `${CONFIG_KEY}.maxParallel`,
        description: "每个任务最多几步同时跑",
        descriptionKey: `${CONFIG_KEY}.maxParallelDesc`,
        default: 3,
        min: 1,
        max: 8,
        step: 1,
        unit: "个",
        unitKey: `${CONFIG_KEY}.unitSteps`,
      },
    ],
  },
  {
    type: "section",
    key: "section.newTask",
    label: "新建任务的默认值",
    labelKey: `${CONFIG_KEY}.newTask`,
    fields: [
      {
        key: "autoRunDefault",
        type: "switch",
        label: "「自动执行」默认勾选",
        labelKey: `${CONFIG_KEY}.autoRunDefault`,
        description: "新建任务时，「方案出来直接开始执行」默认勾不勾；每个任务仍能单独改",
        descriptionKey: `${CONFIG_KEY}.autoRunDefaultDesc`,
        default: false,
      },
      {
        key: "defaultTier",
        type: "select",
        label: "默认审批方式",
        labelKey: `${CONFIG_KEY}.defaultTier`,
        description: "新建任务时默认选哪一档；每个任务仍能单独改",
        descriptionKey: `${CONFIG_KEY}.defaultTierDesc`,
        default: "full_auto",
        options: DEFAULT_TIER_OPTIONS,
      },
    ],
  },
  {
    key: "autoRetryAfterRestart",
    type: "switch",
    label: "重启后自动重试被打断的步骤",
    labelKey: `${CONFIG_KEY}.autoRetry`,
    description: "应用重启时还在执行的步骤，重新打开后自动再执行一遍：接着原来的会话，先确认已经做到哪了",
    descriptionKey: `${CONFIG_KEY}.autoRetryDesc`,
    default: true,
  },
  {
    key: "dispatchTimeoutSecs",
    type: "number",
    label: "等分派者回应的时间",
    labelKey: `${CONFIG_KEY}.dispatchTimeout`,
    description: "请分派者出方案、复核或处置时，最多等它多久",
    descriptionKey: `${CONFIG_KEY}.dispatchTimeoutDesc`,
    default: 600,
    min: 60,
    max: 1800,
    step: 30,
    unit: "秒",
    unitKey: `${CONFIG_KEY}.unitSeconds`,
  },
];

export const commandCenterPlugin: SessionPluginDescriptor = {
  id: COMMAND_CENTER_PLUGIN_ID,
  displayNameKey: "sessionPlugins.command-center.name",
  displayNameFallback: "任务指挥台",
  descriptionKey: "sessionPlugins.command-center.description",
  descriptionFallback:
    "把目标拆成步骤、分派给智能体执行并看护到底；这里是指挥台的设置（卡住时间、自动处置次数、新建任务的默认值等）",
  contractVersion: SESSION_PLUGIN_CONTRACT_VERSION,
  source: "builtin",
  permissions: [],
  // 管理面插件：没有会话挂载点（指挥台界面与引擎都不经会话内核）。
  mounts: [],
  configSchema: commandCenterConfigSchema,
};
