//! 指挥台引擎的单元测试与场景测试。
//!
//! - `support`：假的运行时、手拨的时钟、装配与等待函数。
//! - 纯函数：`model`（类型与状态推导）、`prompts`（提示词里的解析与校验）、
//!   `plan`（巡检的纯计算 + 看护）、`store`（档案库）、`risk`（请求的风险分级）。
//! - 场景（驱动整个引擎）：`dispatch`（出方案与租约）、`execution`（执行、复核、
//!   恢复、人的介入）、`approval`（三档审批）、`lifecycle`（取消、启动恢复、
//!   查询、设置、重新分派）、`review_round`（v0.10.0 评审修复轮）、`batches`
//!   （v0.10.0 任务批次（原「需求3」）：迁移、安排下一批、封存、上下文共享）、`executor_model`
//!   （v0.10.0 公司实测反馈轮第 3 / 4 / 7 条：执行模型定格在任务上）。

mod approval;
// v0.10.2 需求15 批次02：分清是谁中止的（人停的 / 系统停的 / 旧一轮的幽灵收场）。
mod abort_source;
// v0.10.2 需求15 批次08：任务完成后的主会话汇报（02 的 25 节）。
mod completion;
// v0.10.1 需求11：归档标记、进入「需要你处理」时自动去掉归档（D35 甲）、档案库升到 v9。
mod archive;
mod auto_handle;
mod batches;
mod dispatch;
mod execution;
mod executor_model;
mod guards;
mod guards_store;
// v0.10.1 需求6（三段）：任务里换人重做——在步骤会话上切段（`handoff.rs`）。
mod handoff;
// v0.10.2 需求15 批次12：「这一步的会话里还有没有一轮在跑」以运行时为准——出错 / 重发的收场不作数、
// 推进插话不另起一轮、发新话前先问、取消 / 跳过把不追踪的会话也停掉。
mod live_turn;
// v0.10.2 需求15 批次02：主会话的九个调度动作（look / continue / hold / release / skip / retry /
// move / add_step / edit_step）。
mod lead_actions;
mod lifecycle;
mod model;
// v0.10.1 需求4：按步骤指定执行智能体、出方案那一轮被人停止 / 超时之后的去向。
mod artifacts;
mod per_step;
mod plan;
// v0.10.2 需求15：方案修订记录（档案库 v10 的 `plan_revisions` 表）。
mod plan_revisions;
// v0.10.2 需求15 批次02：调整方案没成功要让人看见（plan_issue 事件 + last_plan_issue）。
mod plan_issue;
mod prompts;
// v0.10.2 需求15（02 第 2 / 4 条）：人在界面上直接调整方案（追加 / 插入 / 编辑 / 挪动 / 删除）。
mod step_edits;
// 读一致性：任务详情不能读到「方案落地」撕开的两半（并发复现用例）。
mod queries;
// v0.10.3 需求20：任务改名——只写名字一列的命令、整行覆盖不冲回新名、方案落地不盖改过的名。
mod rename;
mod review_round;
mod risk;
mod store;
// v0.10.2 需求15 批次02：「停下的说明」（step_stops）——每种停下来等人的路径一行。
mod stops;
mod support;
mod talk;
// 「引擎请模型做事」的话术搬进模板前后的逐字节对照（夹具在 fixtures/task-prompts/）。
mod task_prompts;
// v0.10.2 需求15 批次02：【自你上次看过以后】的那一段（02 的 14.1）。
mod lead_view;
// v0.10.2 需求15 批次04（D19）：任务会话判定——主智能体工作目录 / 步骤的会话。
mod task_session;
// v0.10.3 需求12 批次02 反馈：主会话注入记忆该看哪个项目（按会话号认任务；范围首个 → 已知项目首个非默认空间）。
mod lead_memory;
// v0.10.2 需求15 批次02：引擎问着的那一轮活着时，人在主会话里的话排队（02 的 17.4 / E48）。
mod steer_queue;
// v0.10.2 需求16：Worktree 模式——方案字段、备树、共用组、重试复用、清树、一个步骤一个执行者。
mod worktree;
// v0.10.3 需求19：任务分组——分组表与任务上的分组列、上限、删除不删任务、档案库升到 v12。
mod task_groups;
// v0.10.3 需求2 并入第 6 件：「请主会话」通道的全局同时在跑上限（排队 / 依次发起）。
mod lead_gate;
// v0.10.3 需求2 前半：往来记录的落库与结果补写（档案库 v13 的 `interactions` 表）。
mod interactions;
// v0.10.3 需求2 前半：读会话时的往来卡片投影（相邻同向同类合成一组）。
mod interaction_cards;
// v0.10.3 需求2 批次06：主会话出的提问卡要真的过事件门到达界面（走查修复轮新发现-1）；用例走真实的门。
mod lead_ask_gate;
// v0.10.3 需求30：主会话消息身份元数据化——四个壳只读身份；老会话夹具逐字节对照、读源码守卫。
mod lead_identity;
// v0.10.3 走查修复轮 B3 / B6：智能体任务数据集——标签改名撞名的人话、台账按任务范围读与限量。
mod agent_dataset;
