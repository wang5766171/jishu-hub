/**
 * 工具调用的状态（v0.10.1 评审 P1：状态点的归属）。
 *
 * 行 / 轮次语义的权威在视图模型层（DEVELOP_READ §8.4）。这一个类型原先只定义在页面目录的工具卡里
 * （components/observability/tool-call-card/types.ts），内核里要用它（轮组「已工作」那一行的状态点）就得反向
 * 去引页面层——四层单向依赖不许的方向（§8.1）。现在定义在这里，页面层从这儿取。
 */
export type ToolStatus = "pending" | "running" | "success" | "error" | "aborted";
