//! v0.10.0 需求2：任务指挥台——对外门面。
//!
//! 任务层不依赖任何界面框架类型。接入层（`commands/command_center.rs`）只需：
//! - 构造 [`CommandCenterService`]：给它档案库 [`Store`]、[`TurnLauncher`] 的
//!   实现、事件出口（闭包）、分派者的工作目录；然后 [`CommandCenterService::start`]；
//! - 在会话事件的必经之路上调用 [`CommandCenterService::on_events`]（事件门）；
//! - 把 Tauri 命令转成这里的方法。查询类是同步的（阻塞 IO 由命令层放进
//!   阻塞线程池）；动作类是异步的，内部的 IO 已经自己放进了阻塞线程池。
//!
//! 各文件：
//!
//! | 文件 | 放什么 |
//! | --- | --- |
//! | `model` | 数据类型与纯函数（serde，跨端 snake_case） |
//! | `store` | 全局任务档案库（SQLite）；表结构与版本迁移在 `schema` |
//! | `prompts` | 分派者 / 执行者提示词、JSON 提取、方案校验 |
//! | `launcher` | 与会话运行时的接缝：拉起回合的 trait、计时器、回合追踪与事件吸收、请分派者答一件事 |
//! | `identity` | 主会话消息的身份（v0.10.3 需求30）：origin / kind / 请求号 / 任务号；四个壳只读它 |
//! | `service` | 运行态、事件门、巡检循环、启动恢复；只读查询在 `queries`，恢复的落库在 `recover` |
//! | `settings` | 指挥台设置的来源：插件配置面（插件中心「任务指挥台」卡）→ [`model::CcSettings`] |
//! | `engine` | 调度、步骤执行、复核、恢复 |
//! | `caretaker` | 看护巡检（疑似卡住） |
//! | `completion` | 任务完成后的主会话汇报（v0.10.2 需求15 批次08）：保底摘要纯函数、触发判定、问主会话一回合 |
//! | `approval` | 三档审批路由 |
//! | `risk` | 执行者请求的风险分级（全托管下高风险操作转人工） |
//! | `confirm` | 方案确认门（方案先确认再执行） |
//! | `plan_build` | 方案落地的纯计算：方案变步骤行、改写方案怎么并、作废请求 |
//! | `plan_revisions` | 方案修订记录（v0.10.2 需求15）：每改一次方案记一行、点开始执行存设置快照、历次方案的读取 |
//! | `batches` | 任务批次（任务批次）：批次的数据类型、任务状态取哪些步骤来推、批次行读写、安排下一批的事务 |
//! | `batch` | 安排下一批在服务侧的流程：请分派者出方案、方案落地、走不通时收场 |
//! | `batch_prompts` | 批次之间共享上下文的两段提示词：给分派者的「前面的批次」、给执行者的「前情」 |
//! | `decision` | 执行者请求的裁决写法（`Decision`） |
//! | `admin` | 档案库整理与任务收尾：删除已结束的任务、找需要处理的任务、列表附带项目路径 |
//! | `task_state` | 任务行的生命周期写入（比较后再写的状态迁移、一步到位的取消、只动一列的更新） |
//! | `projects` | 方案里用到的目录怎么成为项目（校验方案时只在内存清单上认、落地之前才登记）；主智能体第一句话怎么取 |
//! | `lifecycle` | 请分派者做事的入口：建任务（表单 / 一句话发起）、打开主智能体的会话、重新分派 |
//! | `dispatch` | 请分派者出方案：重试循环、没拿到方案时怎么收场、方案落库（一个整体） |
//! | `step_ops` | 任务级操作与人的介入：取消、打断、推进、重试、跳过 |
//!
//! 本文件只留门面：类型再导出和子模块声明（v0.10.1 需求4 L5 起）。原先写在这里的两组成对的流程拆在
//! `lifecycle` / `dispatch`（**请分派者出方案**：建任务与重新分派的入口、重试循环、方案落库；安排下一批走
//! 同一个重试循环，专属的两头在 `batch.rs`）和 `step_ops`（**任务级操作 / 人的介入**：取消、打断、推进、
//! 重试、跳过；改审批档在 `queries`）。方案怎么变成步骤行在 `plan_build.rs`。
//!
//! 方案落地是「方案先确认再执行」（R1 甲，`confirm.rs`）的状态源头：任务没勾
//! 「自动执行」时，方案一落库任务就写成 `Confirming`，要等人点「开始执行」。
//!
//! 从异步结果写回任务行（方案、放弃、重新分派）一律「比较后再写」（D1）：等分派者
//! 回话的这几分钟里任务可能被取消 / 删除，落地那一刻以任务**此刻**的状态为准——
//! 只有还在分派中的任务才接方案；取消之后也不再为它去问分派者。

mod admin;
// v0.10.3 需求1：智能体任务数据集（台账两张表、分派 / 换人 / 标签三处记账；推荐计算）。
pub(crate) mod agent_dataset;
// v0.10.1 需求11：会话、任务的归档标记（档案库里的一张表、任务行上的一列）。
mod approval;
mod archive;
// v0.10.3 需求19：任务分组（分组表、任务行上的分组列；读写都收在这里）。
pub(crate) mod artifacts;
mod batch;
mod batch_prompts;
mod batches;
mod caretaker;
mod completion;
mod confirm;
mod decision;
mod task_groups;
// v0.10.1 需求4 L5：请分派者出方案的重试循环和方案落地（一个整体，不按行数切开）。
mod dispatch;
mod engine;
mod executor_mode;
// v0.10.1 需求6：某一步换执行者重做（在步骤会话上切段）；接入层要把几样东西交给引擎，对 crate 内开放。
mod handle;
pub(crate) mod handoff;
// v0.10.3 需求30：主会话消息的身份（origin / kind / 请求号 / 任务号）——事件门、回放投影、等待回音、
// 记忆取项目四个壳判断「这条消息 / 这一轮是谁的、是什么」的唯一入口（方案 B：身份随消息开头的结构化头
// 落盘，老文件只有 kind 也认）。
pub(crate) mod identity;
// v0.10.2 需求15 批次02：主会话的九个调度动作（看一步、接着做、放一放、调顺序、加改跳重跑）。
mod lead_actions;
// v0.10.2 需求15 批次02：【自你上次看过以后】（02 的 14.1）——给主会话的考卷与现状块带的那一段。
mod lead_view;
// v0.10.2 需求15 批次02：「看一步」的内容（02 的 14.2）。
pub mod launcher;
mod look;
// v0.10.1 需求4 L5：建任务、从会话发起、重新分派的入口。
mod lifecycle;
pub mod model;
// v0.10.3 需求2 前半：主智能体与执行者的往来记录（档案库 v13 的 `interactions` 表）——
// 主会话的往来卡片与看板往来读的同一份；类型对读会话的投影层（sessions.rs）开放。
pub(crate) mod interactions;
// v0.10.3 需求2 前半：读会话时把往来记录合成往来卡片（相邻同向同类合成一组）。
pub(crate) mod interaction_cards;
mod plan_build;
// v0.10.3 需求3 批次06：调整方案落地前的影响面回执与确认门（从 dispatch.rs 拆出，守它的千行上限）。
mod replan_gate;
mod replan_land;
// v0.10.2 需求15：方案修订记录（档案库 v10 的 `plan_revisions` 表）。
mod plan_revisions;
mod plan_turn;
// 「引擎请模型做事」话术的统一渲染（模板 + 裁剪片段 + 占位符只在这一处实现）；
// `session_handoff::prompt` 的裁剪片段也是同一份 `clip_section`，从这边引用。
pub(crate) mod prompt_render;
mod reply_parse;
// v0.10.1 需求4 L5：方案里用到的目录怎么成为项目；主智能体第一句话怎么取。
mod projects;
pub mod prompts;
mod queries;
mod recover;
pub mod risk;
// 项目扫描（内置智能体那一侧）要只读地读标记，命令层的启动要档案库的路径：对 crate 内开放。
pub(crate) mod schema;
mod service;
pub(crate) mod settings;
mod step_agent;
// v0.10.2 需求15（02 第 2 / 4 条）：人在界面上直接调整方案（追加 / 插入 / 编辑 / 挪动 / 删除、
// 暂缓 / 取消暂缓）。
mod step_edits;
// v0.10.2 需求16（02 第 2.2 节）：任务步骤的工作树——第一次派发前备树、任务收场 / 安排下一批时清树。
mod step_worktree;
// v0.10.1 需求4 L5：任务级操作与人的介入（取消、打断、推进、重试、跳过）。
mod step_ops;
pub mod store;
pub mod talk;
mod task_state;

#[cfg(test)]
mod tests;

pub use artifacts::StepToolCalls;
pub use launcher::{BoxFut, InteractionValue, SendRequest, SendResult, TurnLauncher};
pub use model::*;
pub use plan_revisions::{ExecutionSettingsView, PlanRevisionSummary, PlanSnapshotStep};
pub use service::{
    CommandCenterService, EngineTurnView, HubTurn, HubTurnEnd, HubTurnEndedEvent, LeadMessageKind,
    LeadTurnStarted, LEAD_TURN_LIMIT,
};
pub use store::Store;
// v0.10.2 需求15（02 第 2 条）：人在界面上直接调整——命令层转手参数要用的类型。
pub(crate) use step_edits::{MoveDirection, NewStepContent, StepEditPatch};

// v0.10.1 需求4 L5：下面几样原先写在本文件里，拆到 `projects` 之后对外的路径不变（接入层和用例按
// `crate::command_center::…` 引用）；`known_project` 给 `task_state` 用。两个登记目录的函数只有用例经这个路径调。
use projects::known_project;
#[cfg(test)]
pub(crate) use projects::{existing_dir, register_existing_dir};
pub(crate) use projects::{lead_first_message, PROJECT_REGISTERED_EVENT};
