//! v0.10.0 需求2：任务指挥台——数据类型。
//!
//! 三个角色各司其职：分派者只分派不执行，执行者在
//! 常规会话里完成一步，看护只呈报不处置。本文件只有类型与纯函数，不做 IO，
//! 不依赖任何界面框架类型。
//!
//! 标识约定（落库与跨端传输统一用这些字符串）：
//! - 审批档 `Tier`：`full_auto` 全托管 / `smart_review` 智能审核 /
//!   `manual_review` 人工审核。
//! - 任务状态 / 步骤状态 / 注意类型 / 回合结束原因：见各枚举的 serde 名称
//!   （snake_case）。
//! - 请求记录 `RequestRecord.state`：`held` 已接管 / `auto` 全托管自动答复 /
//!   `decided` 分派者已裁决 / `escalated` 已转述给用户 / `answered` 用户已
//!   答复 / `resolved` 已答复执行者 / `failed` 处理失败。
//!
//! 时间一律是 unix 毫秒（i64）。

use serde::{Deserialize, Serialize};

// 执行者方式定义在 `executor_mode.rs`（这个文件不越过千行）；从这里再导出，`model::*` 一处取全。
pub use super::executor_mode::ExecutorMode;

/// 给「有固定几个取值」的枚举统一生成三样东西：落库名（`as_str`）、从落库名
/// 解析（`parse`）、界面上显示的中文名（`label`）。每个枚举自己列一张表，
/// 三者永远对得上。
macro_rules! string_forms {
    ($forms:ident) => {
        /// 落库与跨端传输用的名字。
        pub fn as_str(&self) -> &'static str {
            Self::$forms
                .iter()
                .find(|f| f.1 == *self)
                .map(|f| f.0)
                .unwrap_or("")
        }

        /// 从落库名解析；不认识返回 `None`。
        pub fn parse(s: &str) -> Option<Self> {
            Self::$forms.iter().find(|f| f.0 == s).map(|f| f.1)
        }

        /// 界面上显示的中文名。
        ///
        /// 四个枚举的表都带这一列、一起生成（表完整，三者才永远对得上）；不是每个
        /// 枚举的中文名引擎都用到——界面自己的文案走 i18n，时间线只用到其中几个。
        #[allow(dead_code)]
        pub fn label(&self) -> &'static str {
            Self::$forms
                .iter()
                .find(|f| f.1 == *self)
                .map(|f| f.2)
                .unwrap_or("")
        }
    };
}

/// 审批档（按任务选定；任务详情可随时改，对其后到达的执行者请求生效）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Tier {
    /// 全托管：执行者的请求不进人眼，系统直接放行 / 按推荐选项答复。
    #[default]
    FullAuto,
    /// 智能审核：执行者可以询问，由分派者裁决。
    SmartReview,
    /// 人工审核：分派者先转述给用户，用户答复后由分派者转达执行者。
    ManualReview,
}

impl Tier {
    /// (落库名, 取值, 中文名)
    const FORMS: [(&'static str, Tier, &'static str); 3] = [
        ("full_auto", Tier::FullAuto, "全托管"),
        ("smart_review", Tier::SmartReview, "智能审核"),
        ("manual_review", Tier::ManualReview, "人工审核"),
    ];

    string_forms!(FORMS);
}

/// 任务状态。`Dispatching` 只在分派者工作期间由引擎显式写入；其余状态一律
/// 由 [`derive_task_status`] 从步骤推得（见 [`crate::command_center::store`]）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    /// 还没有方案。
    Pending,
    /// 分派者正在拆步 / 改写方案。
    Dispatching,
    /// 方案已出，等人点「开始执行」（R1）：步骤停在排队中，巡检不推进它们。
    Confirming,
    /// 有步骤在执行或等待执行。
    Active,
    /// 有需要人决定的事。
    Attention,
    /// 所有步骤都已完成（或完成 + 跳过）。
    Done,
    Cancelled,
}

impl TaskStatus {
    /// (落库名, 取值, 中文名)
    const FORMS: [(&'static str, TaskStatus, &'static str); 7] = [
        ("pending", TaskStatus::Pending, "待分派"),
        ("dispatching", TaskStatus::Dispatching, "分派中"),
        ("confirming", TaskStatus::Confirming, "方案待确认"),
        ("active", TaskStatus::Active, "进行中"),
        ("attention", TaskStatus::Attention, "需要处理"),
        ("done", TaskStatus::Done, "已完成"),
        ("cancelled", TaskStatus::Cancelled, "已取消"),
    ];

    string_forms!(FORMS);
}

/// 步骤状态。终态：Completed / Failed / Interrupted / Blocked / Skipped /
/// Cancelled（其中 Failed / Interrupted / Blocked 可由人「重试」「推进」重新激活）。
/// Paused（v0.10.2 需求15 批次02「已暂缓」）不是终态：取消暂缓后回到排队中。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StepStatus {
    /// 已入方案，等依赖完成。
    Queued,
    /// 依赖已满足，等并行名额。
    Ready,
    Running,
    Completed,
    /// 出错或返工超限，等人处理。
    Failed,
    /// 回合被打断（人打断 / 被中止 / 应用重启），已有产出保留。
    Interrupted,
    /// 执行者遇到需要人决定的问题。
    Blocked,
    Skipped,
    Cancelled,
    /// 已暂缓（v0.10.2 需求15 批次02）：轮到它也不开跑，依赖它的步骤照常等。
    /// 这一步（批次01 的地基）只加枚举与中文名；巡检、批次完成怎么对待它在批次02 落地。
    Paused,
}

impl StepStatus {
    /// (落库名, 取值, 中文名)
    const FORMS: [(&'static str, StepStatus, &'static str); 10] = [
        ("queued", StepStatus::Queued, "排队中"),
        ("ready", StepStatus::Ready, "就绪"),
        ("running", StepStatus::Running, "执行中"),
        ("completed", StepStatus::Completed, "已完成"),
        ("failed", StepStatus::Failed, "失败"),
        ("interrupted", StepStatus::Interrupted, "停住"),
        ("blocked", StepStatus::Blocked, "受阻"),
        ("skipped", StepStatus::Skipped, "已跳过"),
        ("cancelled", StepStatus::Cancelled, "已取消"),
        ("paused", StepStatus::Paused, "已暂缓"),
    ];

    /// 不会再自行变化的状态（除非人介入）。
    pub fn is_terminal(&self) -> bool {
        matches!(
            self,
            StepStatus::Completed
                | StepStatus::Failed
                | StepStatus::Interrupted
                | StepStatus::Blocked
                | StepStatus::Skipped
                | StepStatus::Cancelled
        )
    }

    /// 终态且没有完成：依赖它的步骤无法再开始，除非它被重新执行。
    pub fn is_dead_end(&self) -> bool {
        matches!(
            self,
            StepStatus::Failed
                | StepStatus::Skipped
                | StepStatus::Cancelled
                | StepStatus::Interrupted
        )
    }

    string_forms!(FORMS);
}

/// 步骤上「需要人留意」的标记。`None` 表示没有。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Attention {
    #[default]
    None,
    /// 看护：长时间没有新进展（只是疑似，不处置）。
    Stuck,
    /// 执行者遇到需要人决定的问题，或依赖的步骤没有完成。
    Blocked,
    /// 出错 / 返工超限。
    Failed,
    /// 需要用户亲自答复（人工审核的询问已转述，或分派者处理不了）。
    ManualReview,
}

impl Attention {
    /// (落库名, 取值, 中文名)
    const FORMS: [(&'static str, Attention, &'static str); 5] = [
        ("none", Attention::None, ""),
        ("stuck", Attention::Stuck, "疑似卡住"),
        ("blocked", Attention::Blocked, "受阻"),
        ("failed", Attention::Failed, "失败"),
        ("manual_review", Attention::ManualReview, "需你答复"),
    ];

    string_forms!(FORMS);
}

/// 一轮对话怎么结束的。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnEnd {
    Complete,
    Aborted,
    Error,
    /// 输出长度到顶，回合被截断。
    MaxTokens,
    /// 这条消息被智能体的扩展命令直接处理了，没有起回合。
    Handled,
}

impl TurnEnd {
    pub fn label(&self) -> &'static str {
        match self {
            TurnEnd::Complete => "正常结束",
            TurnEnd::Aborted => "被中止",
            TurnEnd::Error => "出错",
            TurnEnd::MaxTokens => "输出被截断",
            TurnEnd::Handled => "被扩展命令直接处理",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Task {
    pub id: String,
    pub title: String,
    pub goal: String,
    pub acceptance: Option<String>,
    /// 用户限定的项目范围（路径）；空 = 不限。
    pub project_scope: Vec<String>,
    /// 审批档。建成之后只由 `set_task_tier` 改，整行覆盖（`update_task_row`）不碰它——这里的值
    /// 可能比档案里的旧。
    pub tier: Tier,
    pub status: TaskStatus,
    pub dispatcher_agent_id: String,
    pub dispatcher_provider: Option<String>,
    pub dispatcher_model: Option<String>,
    /// 分派者会话的真实会话号（追踪到之后才有）。只由 `set_task_dispatcher_session` 写，
    /// 整行覆盖（`update_task_row`）不碰它——这里的值可能比档案里的旧。
    pub dispatcher_session_id: Option<String>,
    /// 默认执行智能体（方案未指定时用它）。
    pub executor_agent_id: Option<String>,
    /// 定格的执行模型（v0.10.0 公司实测反馈轮第 3 / 4 条）：建任务那一刻记下的执行者用的模型，
    /// 之后全局激活模型怎么变，这个任务都不受影响。空 = 旧任务，照旧跟随全局激活模型。
    pub executor_provider: Option<String>,
    pub executor_model: Option<String>,
    /// 执行者方式（v0.10.1 需求4「按步骤指定执行智能体」）：统一 / 分步指定。建任务时定下，
    /// 之后不改（要换方式就新建任务）。规则见 `executor_mode.rs`；旧档案没有这一列 = 统一。
    #[serde(default)]
    pub executor_mode: ExecutorMode,
    pub plan_summary: Option<String>,
    /// 方案出来直接开始执行、不等人确认（v0.10.0 公司实测反馈轮第 1 条，用户原话「应该是在
    /// 任务输入框下面增加个自动执行的选项，勾选后就直接开始执行不再确认」）。按任务记：这个
    /// 任务之后的重新分派、安排下一批出的方案也直接开始。分步指定的任务不认这一项（一律先过
    /// 确认，`executor_mode::runs_automatically`）。
    pub auto_run: bool,
    /// 方案有没有被人确认过（v0.10.1 需求4 评审修复后的真机回归）。巡检按它按住没人确认的方案——一步都
    /// 不推进，不管任务此刻是什么状态：停在「方案待确认」的是没确认；方案没确认过、正在调整方案的那几分钟
    /// （任务状态是「分派中」）也是没确认。只由两个写点改：方案落地（落地后要等人确认 = 没确认，
    /// `store::write_plan_rows`）和人点「开始执行」（`confirm::confirm_plan`）；整行覆盖
    /// （`update_task_row`）不碰它。勾了自动执行的任务方案一落地就开跑，落地时记的就是「已确认」。
    /// 没有方案的任务这一列没有意义。只给引擎自己看，不发给界面。
    #[serde(skip)]
    pub plan_confirmed: bool,
    /// 当前是第几版方案（v0.10.2 需求15，02 第 7 条）；还没有方案时 0。和「方案确认过没有」一样
    /// 只由定向写点改（方案落地时随修订行一起写，`plan_revisions.rs`），整行覆盖
    /// （`update_task_row`）不碰它——这里的值可能比档案里的旧。
    #[serde(default)]
    pub plan_revision: u32,
    /// 上一次「调整方案没成功」（v0.10.2 需求15 批次02，02 的 17.3）：查询时从时间线算出来
    /// （最后一条 `plan_issue` 之后没有 `plan_adopted` 才算还挂着），档案的任务行里没有这一列。
    #[serde(default)]
    pub last_plan_issue: Option<PlanIssue>,
    /// 任务开了 Worktree 模式（v0.10.2 需求16，02 第 2 节，D7 甲）：主智能体出方案时给每一步标
    /// 工作树，步骤的执行者从派发到收尾都在自己的树里。建任务时定下，之后不改；整行覆盖
    /// （`update_task_row`）不写它——同审批档那几列的规矩。
    #[serde(default)]
    pub worktree_mode: bool,
    /// 集成分支（E19）：步骤的树从它拉、做完合回它。建任务时记主检出所在的分支；读不到为空，
    /// 第一次准备树时按项目当前分支兜底并写回（[`Store::set_task_integration_branch`]）。
    /// 同上，整行覆盖不写它。
    #[serde(default)]
    pub integration_branch: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub finished_at: Option<i64>,
}

/// 上一次「调整方案没成功」还挂着时带给界面的一句话（02 的 17.3：主会话里的小条、方案卡上同一句）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanIssue {
    pub text: String,
    pub at: i64,
}

/// 一个模型：服务商 + 模型名（任务上定格的执行模型、步骤实际用的模型都是这个形状）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelRef {
    pub provider: String,
    pub model: String,
}

/// 「服务商 + 模型名」成对、且都不是空白才有；否则 `None`。
fn model_pair(provider: &Option<String>, model: &Option<String>) -> Option<ModelRef> {
    let clean = |value: &Option<String>| {
        value
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    let provider = clean(provider)?;
    let model = clean(model)?;
    Some(ModelRef { provider, model })
}

impl Task {
    /// 定格的执行模型；空 = 跟随全局激活模型（旧任务，或建任务时没给全）。
    pub fn executor_model_ref(&self) -> Option<ModelRef> {
        model_pair(&self.executor_provider, &self.executor_model)
    }
}

/// 步骤最近的一条进展（R3：判断「疑似卡住」时给人看的依据）。只活在内存里，
/// 不落库。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProgressSnippet {
    pub at: i64,
    /// [`ProgressSnippet::TOOL_START`] / [`ProgressSnippet::TOOL_END`] /
    /// [`ProgressSnippet::TEXT`]。
    pub kind: String,
    /// 工具名，或正文最后一段（≤120 字，空白已折叠）。
    pub text: String,
}

impl ProgressSnippet {
    pub const TOOL_START: &'static str = "tool_start";
    pub const TOOL_END: &'static str = "tool_end";
    pub const TEXT: &'static str = "text";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Step {
    pub id: String,
    pub task_id: String,
    /// 从 1 开始的显示序号。
    pub position: u32,
    pub title: String,
    pub instruction: String,
    pub project_path: String,
    /// 依赖的步骤 id（必须全部完成本步骤才会开始）。
    pub depends_on: Vec<String>,
    /// 为空 = 用任务的默认执行智能体。
    pub agent_id: Option<String>,
    pub status: StepStatus,
    /// 本次执行里已经发起过几轮（含自动重试）。
    pub attempt: u32,
    pub rework_rounds: u32,
    /// 执行者会话的真实会话号。
    pub session_id: Option<String>,
    pub result_summary: Option<String>,
    pub error: Option<String>,
    pub attention: Attention,
    pub suspected_stuck: bool,
    pub stuck_since: Option<i64>,
    /// 领取执行权时写入的随机串；写步骤状态时带着它，防止过期的后台任务
    /// 覆盖新一轮的状态。
    pub lease_token: Option<String>,
    pub lease_at: Option<i64>,
    pub last_progress_at: Option<i64>,
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    /// 最近进展（R3）：回合进行中时最多 3 条，旧的在前。只活在内存里——回合
    /// 不在进行、或应用重启之后，为空。
    #[serde(default)]
    pub recent_progress: Vec<ProgressSnippet>,
    /// 属于第几批（v0.10.0 任务批次（原「需求3」））。一个任务可以分多个批次安排；存量任务是第 1 批。
    /// 步骤属于哪个批次一经写入不再变。
    #[serde(default = "default_batch_no")]
    pub batch_no: u32,
    /// 这一步实际用的模型（v0.10.0 公司实测反馈轮第 7 条；查询时算出来、不落库）：会话里
    /// 锁定的模型优先（人在这个会话里手动切过就是它），否则是任务上定格的；都没有 → 空。
    #[serde(default)]
    pub executor_model: Option<ModelRef>,
    /// 这一步指定的服务商 / 模型（v0.10.2 需求15 第 8 条，档案库 v10 起落库）：空 = 照任务规则
    /// （没换执行者的用任务上定格的，换了的用它自己的激活模型）。与 `executor_model`
    /// （查询时算出来的「实际用的」）不是一回事。
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    /// 当前没解决的「停下的说明」（v0.10.2 需求15 批次02，02 的 17.1）：查询时从 `step_stops`
    /// 读出来补上的，档案的步骤行里没有这一列。
    #[serde(default)]
    pub stop_note: Option<StopNote>,
    /// 这一步的工作树路径（v0.10.2 需求16）：第一次派发前准备好树时写，之后不变——重派、恢复、
    /// 重试复用同一棵。
    #[serde(default)]
    pub worktree_path: Option<String>,
    /// 工作树的分支名。方案落地时定下（也是「这一步要一棵树」的标记，E19：目录和分支同名）；准备树时
    /// 按它建。没开 Worktree 模式的任务、方案里标了不用的步骤都是 `None`。
    #[serde(default)]
    pub worktree_branch: Option<String>,
    /// 树从哪个提交拉的（准备树时写；重派时靠它知道基点没变）。
    #[serde(default)]
    pub base_commit: Option<String>,
    /// 共用树时记组名（方案里 `share:<名字>` 的 `<名字>`）；独占的为空。
    #[serde(default)]
    pub worktree_group: Option<String>,
    /// 这一步的租约归属哪个机枢实例（v0.10.2 需求16 的「一个步骤一个执行者」）：领租约时写、收场时清。
    /// 另一个**活**实例派发的步骤，本实例不重排、不巡检、不派第二个执行者。
    #[serde(default)]
    pub lease_owner: Option<String>,
    /// 沿用了谁的会话（v0.10.3 需求10）：被沿用那一步的步骤 id；`None` = 自己的新会话。落地（或人直接
    /// 调整、克隆）时把被沿用那步的会话号抄到 `session_id` 上（同一条会话往下记，不分叉）；来源留着，
    /// 界面的「沿用第 N 步的会话」、执行者第一轮的「这个会话之前做的是第 N 步」附注、被沿用的树不清都按它认。
    #[serde(default)]
    pub session_from: Option<String>,
    /// 这一步担的角色（v0.10.3 需求1，档案库 v15 起落库）：主智能体在方案里写 `role` 字段带进来的
    /// （「代码审核」这类角色名，空 = 没写）。方案面板换人时数据集那一笔按它记角色，不再猜。
    #[serde(default)]
    pub role_tag: Option<String>,
}

fn default_batch_no() -> u32 {
    1
}

/// 方案里每一步对工作树的标注（v0.10.2 需求16，D7 甲）：主智能体在方案里标，引擎照办。
/// 取值见 `reply_parse` 的解析（`worktree` 字段）；没写的按独占。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorktreeUse {
    /// 独占一棵（`"own"`，缺省也是它）。
    Own,
    /// 和同名的步骤共用一棵（`"share:<名字>"`）。
    Share(String),
    /// 不用工作树（`""`），在项目目录里做。
    None,
}

impl Step {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        id: String,
        task_id: &str,
        position: u32,
        title: String,
        instruction: String,
        project_path: String,
        depends_on: Vec<String>,
        agent_id: Option<String>,
        now: i64,
    ) -> Step {
        Step {
            id,
            task_id: task_id.to_string(),
            position,
            title,
            instruction,
            project_path,
            depends_on,
            agent_id,
            status: StepStatus::Queued,
            attempt: 0,
            rework_rounds: 0,
            session_id: None,
            result_summary: None,
            error: None,
            attention: Attention::None,
            suspected_stuck: false,
            stuck_since: None,
            lease_token: None,
            lease_at: None,
            last_progress_at: None,
            started_at: None,
            finished_at: None,
            created_at: now,
            updated_at: now,
            recent_progress: Vec::new(),
            batch_no: default_batch_no(),
            executor_model: None,
            provider: None,
            model: None,
            stop_note: None,
            worktree_path: None,
            worktree_branch: None,
            base_commit: None,
            worktree_group: None,
            lease_owner: None,
            session_from: None,
            role_tag: None,
        }
    }

    /// 人看的步骤称呼：「步骤 2「写测试」」。
    pub fn label(&self) -> String {
        format!("步骤 {}「{}」", self.position, self.title)
    }

    /// 这一步自己记的模型（v0.10.2 需求15 第 8 条）：空 = 照任务规则（[`Task::executor_model_ref`]，
    /// 换了执行者的用它自己的激活模型）；「服务商 + 模型」成对、都不是空白才算记了。
    /// 发起回合时它优先（[`super::executor_mode::launch_model`]），详情里也排在任务定格的之前。
    pub fn own_model_ref(&self) -> Option<ModelRef> {
        model_pair(&self.provider, &self.model)
    }
}

/// 「停下的说明」的原因类别（v0.10.2 需求15 批次02，02 的 17.1）：每次步骤停下来等人写一行
/// `step_stops`，类别照 RB 的 26 条路径归并。取值与前端约定（`contract.md` 第 1 节）一致。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StopKind {
    /// 你在指挥台点了打断。
    UserInterrupt,
    /// 你在指挥台点了跳过。
    UserSkip,
    /// 你在步骤的会话里点了停止。
    UserStop,
    /// 被系统中止（重派撞车、运行时自愈）。
    SystemAbort,
    /// 应用重启时被打断、没有自动重试。
    Restart,
    /// 执行中出错。
    TurnError,
    /// 连续没跑起来。
    NotStarted,
    /// 依赖的步骤没完成。
    DepsBlocked,
    /// 执行者说受阻 / 复核判受阻 / 复核无结论。
    ExecutorBlocked,
    /// 返工超限。
    ReviewReworkExhausted,
    /// 等你答复（执行者的询问转给了你）。
    AwaitingAnswer,
    /// 疑似卡住。
    Stuck,
    /// 主会话请你定（处置里选了上报）。
    LeadEscalated,
    /// 自动处置次数用尽 / 处置没能给出意见。
    AutoGaveUp,
    /// 已暂缓。
    Paused,
}

impl StopKind {
    /// (落库名, 取值, 中文名)
    const FORMS: [(&'static str, StopKind, &'static str); 15] = [
        ("user_interrupt", StopKind::UserInterrupt, "你打断的"),
        ("user_skip", StopKind::UserSkip, "你跳过的"),
        ("user_stop", StopKind::UserStop, "你在会话里停的"),
        ("system_abort", StopKind::SystemAbort, "被系统中止"),
        ("restart", StopKind::Restart, "重启打断"),
        ("turn_error", StopKind::TurnError, "执行中出错"),
        ("not_started", StopKind::NotStarted, "连续没跑起来"),
        ("deps_blocked", StopKind::DepsBlocked, "依赖没完成"),
        ("executor_blocked", StopKind::ExecutorBlocked, "受阻"),
        (
            "review_rework_exhausted",
            StopKind::ReviewReworkExhausted,
            "返工超限",
        ),
        ("awaiting_answer", StopKind::AwaitingAnswer, "等你答复"),
        ("stuck", StopKind::Stuck, "疑似卡住"),
        ("lead_escalated", StopKind::LeadEscalated, "主会话请你定"),
        ("auto_gave_up", StopKind::AutoGaveUp, "自动处置用尽"),
        ("paused", StopKind::Paused, "已暂缓"),
    ];

    string_forms!(FORMS);
}

/// 这一行说明是谁停的。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StopBy {
    /// 用户。
    User,
    /// 主会话（分派者）。
    Lead,
    /// 系统（引擎 / 运行时）。
    System,
}

impl StopBy {
    /// (落库名, 取值, 中文名)
    const FORMS: [(&'static str, StopBy, &'static str); 3] = [
        ("user", StopBy::User, "你"),
        ("lead", StopBy::Lead, "主会话"),
        ("system", StopBy::System, "系统"),
    ];

    string_forms!(FORMS);
}

/// 当前没解决的「停下的说明」（任务详情里每步带一份；历史行都在 `step_stops` 表里）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StopNote {
    pub kind: StopKind,
    /// 一句给用户看的话，中文，不写内部术语。
    pub text: String,
    /// 建议；没有就是 `None`（前端显示默认按钮）。
    pub suggestion: Option<String>,
    pub by: StopBy,
    pub at: i64,
}

/// 写「停下的说明」前的描述（同一步骤旧行什么时候被标掉、这一行什么时候算解决，
/// 都由档案库定）。
#[derive(Debug, Clone)]
pub struct NewStop {
    pub task_id: String,
    pub step_id: String,
    pub kind: StopKind,
    pub text: String,
    pub suggestion: Option<String>,
    pub by: StopBy,
    pub at: i64,
}

/// 时间线上的一条记录。`text` 直接显示给用户（说人话，不出现内部代号）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TaskEvent {
    pub seq: i64,
    pub task_id: String,
    pub step_id: Option<String>,
    pub at: i64,
    /// 机器可读的种类（如 `step_started` / `request_escalated`），前端可忽略。
    pub kind: String,
    pub text: String,
    pub data: Option<serde_json::Value>,
}

/// 写事件前的事件描述（序号由档案库分配）。
#[derive(Debug, Clone)]
pub struct NewEvent {
    pub task_id: String,
    pub step_id: Option<String>,
    pub at: i64,
    pub kind: String,
    pub text: String,
    pub data: Option<serde_json::Value>,
}

impl NewEvent {
    pub fn new(
        task_id: &str,
        step_id: Option<&str>,
        kind: &str,
        text: String,
        data: Option<serde_json::Value>,
        at: i64,
    ) -> NewEvent {
        NewEvent {
            task_id: task_id.to_string(),
            step_id: step_id.map(str::to_string),
            at,
            kind: kind.to_string(),
            text,
            data,
        }
    }
}

pub const REQUEST_KIND_APPROVAL: &str = "approval";
pub const REQUEST_KIND_INTERACTION: &str = "interaction";

/// 请求记录的状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestState {
    /// 已接管，还没处理。
    Held,
    /// 全托管：已定下自动答复，正在送达执行者。
    Auto,
    /// 智能审核：分派者已裁决，正在送达执行者。
    Decided,
    /// 人工审核：已转述给用户，等用户答复。
    Escalated,
    /// 人工审核：用户已答复，正在转达执行者。
    Answered,
    /// 已答复执行者（终态）。
    Resolved,
    /// 处理失败（终态；人工审核下用户仍可直接答复）。
    Failed,
}

impl RequestState {
    pub fn as_str(&self) -> &'static str {
        match self {
            RequestState::Held => "held",
            RequestState::Auto => "auto",
            RequestState::Decided => "decided",
            RequestState::Escalated => "escalated",
            RequestState::Answered => "answered",
            RequestState::Resolved => "resolved",
            RequestState::Failed => "failed",
        }
    }

    pub fn parse(s: &str) -> Option<RequestState> {
        match s {
            "held" => Some(RequestState::Held),
            "auto" => Some(RequestState::Auto),
            "decided" => Some(RequestState::Decided),
            "escalated" => Some(RequestState::Escalated),
            "answered" => Some(RequestState::Answered),
            "resolved" => Some(RequestState::Resolved),
            "failed" => Some(RequestState::Failed),
            _ => None,
        }
    }

    /// 还没到终态。
    pub fn is_open(&self) -> bool {
        !matches!(self, RequestState::Resolved | RequestState::Failed)
    }
}

/// 命令层错误的前缀（v0.10.0 评审修复轮约定）：前端按前缀分支，后面跟一句人话。
/// - 开始执行时任务不在「方案待确认」；
pub const ERR_TASK_NOT_CONFIRMABLE: &str = "TASK_NOT_CONFIRMABLE:";
/// - 删除时任务还没结束；
pub const ERR_TASK_NOT_FINISHED: &str = "TASK_NOT_FINISHED:";
/// - 对已完成的任务重新分派 / 取消。
pub const ERR_TASK_DONE: &str = "TASK_DONE:";
/// - 任务还没走完（不是已完成 / 需要处理 / 已取消）就安排下一批（v0.10.0 任务批次（原「需求3」））。
pub const ERR_TASK_NOT_SETTLED: &str = "TASK_NOT_SETTLED:";

/// 请求的风险分级取值（见 [`RequestRecord::risk`]）。
pub const RISK_NORMAL: &str = "normal";
pub const RISK_HIGH: &str = "high";
/// 请求因为高风险被转给用户时，[`RequestRecord::escalated_reason`] 的取值。
pub const ESCALATED_HIGH_RISK: &str = "high_risk";

fn default_risk() -> String {
    RISK_NORMAL.to_string()
}

/// 被接管的执行者请求（工具审批 / 向用户提问）及其处理过程。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RequestRecord {
    pub id: String,
    pub task_id: String,
    pub step_id: Option<String>,
    /// 请求到达时会话所用的键（临时键或真实会话号）；答复时原样交回运行时。
    pub session_key: String,
    /// `approval` 或 `interaction`。
    pub kind: String,
    /// 运行时的请求号。
    pub request_key: String,
    /// 给界面渲染用的规范请求内容：工具审批 `{tool, summary, approval_kind}`，
    /// 向用户提问 `{prompt, options, allow_multiple, allow_custom_text}`。
    pub payload: serde_json::Value,
    /// 见 [`RequestState`]。
    pub state: String,
    /// 请求到达时任务的审批档（之后改档不影响已到达的请求）。
    pub tier: Tier,
    /// 人工审核：分派者转述给用户的问题。
    pub dispatcher_summary: Option<String>,
    /// 将要（或已经）答复执行者的内容，统一写成
    /// `approve` / `deny` / `option:<id>` / `text:<内容>`；人工审核下是分派者的建议。
    pub dispatcher_suggestion: Option<String>,
    /// 风险分级（R5）：`normal` / `high`。提问请求一律 `normal`。
    #[serde(default = "default_risk")]
    pub risk: String,
    /// 因为高风险被转给用户确认时为 `Some("high_risk")`（全托管下）；否则 `None`。
    #[serde(default)]
    pub escalated_reason: Option<String>,
    /// 人工审核：分派者给出这条建议的理由（R2）。
    #[serde(default)]
    pub dispatcher_reason: Option<String>,
    /// 给人看的最终答复。
    pub final_answer: Option<String>,
    pub created_at: i64,
    pub resolved_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TaskDetail {
    pub task: Task,
    pub steps: Vec<Step>,
    /// 时间线，旧的在前、新的在后。
    pub events: Vec<TaskEvent>,
    /// 界面要显示的请求：还没到终态的，加上处理失败的（失败的仍可直接答复）。
    pub open_requests: Vec<RequestRecord>,
    /// 这个任务的批次，按批次号升序（v0.10.0 任务批次（原「需求3」）；类型在 `batches.rs`）。
    pub batches: Vec<super::batches::Batch>,
    /// 往来卡片（v0.10.3 需求2 后半，看板上的往来）：与会话里同一份数据合成的卡片 JSON，
    /// 按落库先后。任务动态按时间合并它们；步骤卡取「最近一条往来」也读这里。
    #[serde(default)]
    pub interaction_cards: Vec<serde_json::Value>,
}

/// 步骤的简要状态（侧边任务面板用）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StepBrief {
    pub id: String,
    /// 任务里的显示序号（批次之后序号跨批次连续，不能按行号数）。
    pub position: u32,
    /// 属于第几批。
    pub batch_no: u32,
    pub title: String,
    pub status: StepStatus,
    pub attention: Attention,
    pub project_path: String,
    /// 这个步骤的执行者会话号（还没解析出来时为空）：侧边面板据此打开别的步骤。
    pub session_id: Option<String>,
    /// 这一步由哪家智能体执行（旧步骤没记 → 空）：侧边面板打开它的会话时要带上，不带会按会话区
    /// 当前的那家去读（v0.10.0 终审 Z-P1-4）。
    pub agent_id: Option<String>,
    pub suspected_stuck: bool,
}

/// 某个会话所属步骤的全貌（会话页侧边任务面板用）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StepInfo {
    pub task_id: String,
    pub task_title: String,
    pub step_id: String,
    pub step_title: String,
    pub step_status: StepStatus,
    pub attention: Attention,
    pub project_path: String,
    pub session_id: Option<String>,
    /// 任务定格的执行智能体：步骤自己没记执行者时用它打开会话（和看板「进入会话」同一条规则）。
    pub executor_agent_id: Option<String>,
    /// 任务的执行者方式（v0.10.1 需求4）：统一执行者的任务，面板上不显示每一步的执行者。
    pub executor_mode: ExecutorMode,
    pub steps: Vec<StepBrief>,
}

/// 主智能体（分派者）的会话属于哪个任务（会话页侧边任务面板用；v0.10.0 需求2 装包后第九轮反馈）。
/// 主会话不是某一步：没有「本步骤」，只有任务和它的全部步骤。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LeadInfo {
    pub task_id: String,
    pub task_title: String,
    /// 任务定格的执行智能体：步骤自己没记执行者时用它打开会话（和看板「进入会话」同一条规则）。
    pub executor_agent_id: Option<String>,
    /// 任务的执行者方式（v0.10.1 需求4）：统一执行者的任务，面板上不显示每一步的执行者。
    pub executor_mode: ExecutorMode,
    pub steps: Vec<StepBrief>,
}

/// 指挥台设置。
///
/// 权威来源只有一处：插件配置面——插件中心「核心引擎」里的「任务指挥台」卡（v0.10.0
/// 一页纸批注第 5 条，用户：「任务指挥台这些可配置项都放到插件中心（需要增加一个核心
/// 引擎的内置插件）」），值落在 `~/.jishu-hub/plugins-config.json`。这里是它读出来之后
/// 的形状：怎么读、缺了越界了怎么回落，见 [`super::settings`]。
///
/// 这里**没有**「单轮执行时间上限」这一项，是有意的：引擎从不自行中止正在
/// 执行的回合——打断与推进由人决定，卡住永远只是「疑似」，由看护标记并呈报。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CcSettings {
    /// 多少秒没有新进展标「疑似卡住」（默认 600，60..=3600）。
    pub stuck_threshold_secs: u64,
    /// 每个任务同时执行的步骤上限（默认 3，1..=8）。
    pub max_parallel_steps: u32,
    /// 等分派者回应的上限秒数（默认 600，60..=1800）。
    pub dispatch_timeout_secs: u64,
    /// 一个步骤最多自动处置几次（含「继续等」；默认 10，0..=100）。0 = 不自动处置，
    /// 出状况直接留给人。用户 2026-12-04：「自动处置次数默认值调整到10，这个值也可以
    /// 通过配置更改」。
    pub max_auto_handles: u32,
    /// 新建任务时「自动执行」默认勾不勾（默认不勾）。按任务记的 `tasks.auto_run` 不变，
    /// 这一项只是表单打开时的初始值；界面没带 `auto_run` 时后端也拿它兜底。
    pub auto_run_default: bool,
    /// 新建任务时审批档位的初始值（默认全托管）。新建任务的请求里档位是必填项，
    /// 后端不消费这一项；读配置时照常校验（坏值会被点名），卡上的值由新建任务表单直接读。
    pub default_tier: Tier,
    // 「方案先确认再执行」不再是一个全局设置（v0.10.0 公司实测反馈轮第 1 条：用户原话
    // 「不能在开始前确认，而且也不能直接影响所有任务」）——改按任务记在 `tasks.auto_run`。
    // 卡上没有这一项；配置里就算写了这一项也不读（不认识的键不理）。
}

fn default_stuck_threshold() -> u64 {
    600
}
fn default_max_parallel() -> u32 {
    3
}
fn default_dispatch_timeout() -> u64 {
    600
}
fn default_max_auto_handles() -> u32 {
    10
}
fn default_tier() -> Tier {
    Tier::FullAuto
}
impl Default for CcSettings {
    fn default() -> CcSettings {
        CcSettings {
            stuck_threshold_secs: default_stuck_threshold(),
            max_parallel_steps: default_max_parallel(),
            dispatch_timeout_secs: default_dispatch_timeout(),
            max_auto_handles: default_max_auto_handles(),
            auto_run_default: false,
            default_tier: default_tier(),
        }
    }
}

/// 各项的取值范围：`settings.rs` 读配置时按它判断，不在范围里的值按没设置处理（回落默认值）。
impl CcSettings {
    pub const PARALLEL_RANGE: (u32, u32) = (1, 8);
    pub const DISPATCH_RANGE: (u64, u64) = (60, 1800);
    pub const AUTO_HANDLES_RANGE: (u32, u32) = (0, 100);

    /// 卡住时间的范围（秒）：只给测试里直接塞设置的那条路校验用；正式路径读配置时越界即回落默认值，不走这里。
    #[cfg(test)]
    pub const STUCK_RANGE: (u64, u64) = (60, 3600);

    /// 逐项校验取值范围；越界时用人话说明是哪一项。只有测试用（用例往引擎里直接塞设置的那条路）。
    #[cfg(test)]
    pub fn validate(&self) -> Result<(), String> {
        let (lo, hi) = Self::STUCK_RANGE;
        if self.stuck_threshold_secs < lo || self.stuck_threshold_secs > hi {
            return Err(format!("「疑似卡住」的判定时间需在 {lo} 到 {hi} 秒之间"));
        }
        let (lo, hi) = Self::PARALLEL_RANGE;
        if self.max_parallel_steps < lo || self.max_parallel_steps > hi {
            return Err(format!("同时执行的步骤数需在 {lo} 到 {hi} 之间"));
        }
        let (lo, hi) = Self::DISPATCH_RANGE;
        if self.dispatch_timeout_secs < lo || self.dispatch_timeout_secs > hi {
            return Err(format!("等待分派者的时间需在 {lo} 到 {hi} 秒之间"));
        }
        let (lo, hi) = Self::AUTO_HANDLES_RANGE;
        if self.max_auto_handles < lo || self.max_auto_handles > hi {
            return Err(format!("自动处置次数需在 {lo} 到 {hi} 之间"));
        }
        Ok(())
    }
}

/// 可用项目（由命令层在调用前解析好）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnownProject {
    pub path: String,
    pub name: String,
}

/// 新建任务的请求。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CreateTaskRequest {
    pub goal: String,
    pub acceptance: Option<String>,
    /// 用户限定的项目范围（路径），空 = 不限。
    pub project_scope: Vec<String>,
    pub tier: Tier,
    pub dispatcher_agent_id: String,
    pub dispatcher_provider: Option<String>,
    pub dispatcher_model: Option<String>,
    /// 默认执行智能体。
    pub executor_agent_id: Option<String>,
    /// 定格的执行模型（v0.10.0 公司实测反馈轮第 3 / 4 条）。空 = 跟随全局激活模型。
    pub executor_provider: Option<String>,
    pub executor_model: Option<String>,
    /// 执行者方式（v0.10.1 需求4）：统一（默认）/ 分步指定。不给 = 统一。
    #[serde(default)]
    pub executor_mode: ExecutorMode,
    /// 方案出来直接开始执行、不等人确认。分步指定的任务不能勾（建任务时拦下）。
    pub auto_run: bool,
    /// 任务开 Worktree 模式（v0.10.2 需求16，02 第 2.1 节，E21）：步骤的执行者从派发到收尾都在
    /// 各自的工作树里。任务级，建任务时定，之后不改；不给 = 关。
    #[serde(default)]
    pub worktree_mode: bool,
    pub known_projects: Vec<KnownProject>,
    /// 当前可用、可以干活的智能体 id。
    pub known_agents: Vec<String>,
}

/// 任务创建时解析好的项目与智能体清单（随任务存档，重新分派时校验用）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TaskContext {
    pub known_projects: Vec<KnownProject>,
    pub known_agents: Vec<String>,
}

impl CreateTaskRequest {
    /// 建任务前的校验。错误消息直接给用户看。
    pub fn validate(&self) -> Result<(), String> {
        if self.goal.trim().is_empty() {
            return Err("任务目标不能为空".to_string());
        }
        if self.dispatcher_agent_id.trim().is_empty() {
            return Err("请选择分派者使用的智能体".to_string());
        }
        if self.executor_agent_id.as_deref().is_none_or(str::is_empty) {
            return Err("请选择执行智能体".to_string());
        }
        // v0.10.1 需求4（决策清单 D2）：分步指定的任务要在方案确认时逐步选执行者，不能直接开始执行。
        if self.executor_mode == ExecutorMode::PerStep && self.auto_run {
            return Err(
                "按步骤指定执行者的任务，方案出来后要先为每一步选执行者，不能直接开始执行"
                    .to_string(),
            );
        }
        if !self.project_scope.is_empty() {
            let scope: Vec<String> = self
                .project_scope
                .iter()
                .map(|p| normalize_path(p))
                .collect();
            let in_scope = self
                .known_projects
                .iter()
                .any(|p| scope.contains(&normalize_path(&p.path)));
            if !in_scope {
                return Err("所选的项目范围里没有可用的项目".to_string());
            }
        }
        Ok(())
    }

    /// 用户看得到的任务标题：目标的第一行，过长截断。
    pub fn draft_title(&self) -> String {
        initial_task_title(&self.goal)
    }
}

/// 任务名字的初始值（v0.10.3 需求20 提出来的共用）：建任务时从目标的第一行截 40 个字；
/// 首版方案落地判断「人改过名没有」也用它重算——名字的写点只有建任务、改名命令和方案
/// 落地的条件写，改过的名字必然不再等于这个初始值。
pub fn initial_task_title(goal: &str) -> String {
    let first = goal.lines().next().unwrap_or_default().trim();
    truncate_chars(first, 40)
}

/// 路径比较用的归一化：统一斜杠、去掉末尾斜杠；Windows 下不分大小写。
pub fn normalize_path(path: &str) -> String {
    let joined = path.trim().replace('\\', "/");
    let trimmed = joined.trim_end_matches('/');
    if cfg!(windows) {
        trimmed.to_lowercase()
    } else {
        trimmed.to_string()
    }
}

/// 按字符截断（不会切坏多字节字符），超长时以省略号结尾。
pub fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut out = String::with_capacity(text.len().min(max_chars * 4));
    for (i, ch) in text.chars().enumerate() {
        if i >= max_chars {
            out.pop();
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

/// 用户在处理面板里对「执行者询问」的答复。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnswerValue {
    Approve,
    Deny,
    Option(String),
    Text(String),
}

/// 一个裁决的写法（`approve` / `deny` / `option:<id>` / `text:<内容>`）。类型本身在
/// `decision.rs`（v0.10.0 任务批次（原「需求3」） 实施时为了让本文件不越过千行原样搬出）；在这里重新
/// 导出，`model::*` 与 `model::Decision` 两条路径照旧可用。
pub use super::decision::Decision;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct TaskSummaryCounters {
    pub total_steps: u32,
    pub completed_steps: u32,
    pub running_steps: u32,
    pub attention_steps: u32,
}

/// 任务列表里的一行：任务字段与汇总计数摊平在同一层（序列化后是 [`Task`] 的
/// 全部字段加 [`TaskSummaryCounters`] 的四个计数）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskListItem {
    #[serde(flatten)]
    pub task: Task,
    #[serde(flatten)]
    pub counters: TaskSummaryCounters,
    /// 这个任务涉及的项目路径（R4-bis）：步骤用到的项目去重，按步骤顺序；
    /// 方案出来之前为空。
    #[serde(default)]
    pub project_paths: Vec<String>,
    /// 这个任务安排了几个批次（v0.10.0 任务批次（原「需求3」））；还没有批次记录时为 0。
    #[serde(default)]
    pub batch_count: u32,
    /// 归档了没有（v0.10.1 需求11）。只是清单上的一个标记，不在 [`Task`] 里：它由定向写点改
    /// （`archive.rs`），整行覆盖不照着手里的旧任务写它。
    #[serde(default)]
    pub archived: bool,
    /// 这个任务在哪个自己建的分组里（v0.10.3 需求19）；`None` = 没进分组。和归档标记同一套
    /// 存法：不在 [`Task`] 里，由定向写点改（`task_groups.rs`），整行覆盖不碰它——清空的
    /// 时机只有一个（它所在的分组被删了，`Store::delete_task_group`）。
    #[serde(default)]
    pub group_id: Option<String>,
}

impl TaskListItem {
    pub fn new(
        task: Task,
        counters: TaskSummaryCounters,
        project_paths: Vec<String>,
        batch_count: u32,
    ) -> TaskListItem {
        TaskListItem {
            task,
            counters,
            project_paths,
            batch_count,
            archived: false,
            group_id: None,
        }
    }

    /// 清单上这一行的归档标记（读清单时从任务行的 `archived` 列补上，见 `admin.rs`）。
    pub fn archived(mut self, archived: bool) -> TaskListItem {
        self.archived = archived;
        self
    }

    /// 清单上这一行的分组号（读清单时从任务行的 `group_id` 列补上，见 `admin.rs`）。
    pub fn in_group(mut self, group_id: Option<String>) -> TaskListItem {
        self.group_id = group_id;
        self
    }
}

/// 一个自己建的任务分组（v0.10.3 需求19）：名字与建的先后。存档案库的 `task_groups` 表里，
/// 跟着档案备份、导出、恢复都在；读写见 `task_groups.rs`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskGroupInfo {
    pub id: String,
    pub name: String,
    /// 建的时间（毫秒）：分组的先后按它排，同毫秒按落库先后（见 [`Store::list_task_groups`]）。
    pub created_at: i64,
}

/// 分派者对话里的一轮（只读时间线）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DispatcherTurn {
    pub at: i64,
    /// 见 [`DispatcherTurn::DISPATCH`] 等常量。
    pub kind: String,
    pub step_id: Option<String>,
    pub prompt: String,
    pub output: Option<String>,
    pub ok: bool,
}

impl DispatcherTurn {
    /// 拆步（新任务）。
    pub const DISPATCH: &'static str = "dispatch";
    /// 改写方案（用户要求重新分派）。
    pub const REPLAN: &'static str = "replan";
    /// 复核一个步骤的执行结果。
    pub const REVIEW: &'static str = "review";
    /// 智能审核：裁决执行者的请求。
    pub const DECIDE: &'static str = "decide";
    /// 人工审核：把执行者的请求带给用户（主智能体出提问卡） / 把用户的答复转达执行者。
    pub const RELAY: &'static str = "relay";
    /// 全托管高风险：把高风险操作带给用户确认（主智能体出提问卡；v0.10.3 需求2 后半）。
    pub const ASK: &'static str = "ask";
    /// 安排下一批（v0.10.0 任务批次（原「需求3」））：请分派者按人对这一批的要求出方案。
    pub const BATCH: &'static str = "batch";
    /// 处置（v0.10.0 公司实测反馈轮第 9 条后半、第 14 条）：步骤受阻 / 失败 / 疑似卡住时请分派者判断怎么办。
    pub const HANDLE: &'static str = "handle";
    /// 调整方案落地前的影响面确认（v0.10.3 需求3 批次06）：会停掉在跑步骤的调整，落地前先请分派者答 land / drop。
    pub const REPLAN_CONFIRM: &'static str = "replan_confirm";
}

/// 主会话（分派者的会话）此刻忙不忙（v0.10.2 需求15 批次02，02 的 17.4 / E48）：引擎问着的
/// 那一轮活着时，人在主会话里说的话会排队——前端用这个只读状态显示「正在出方案 / 调整方案，
/// 你的话已排队」（`commands::command_center` 的 `command_center_lead_busy`）。
/// 字段名按前后端约定是 snake_case（评审修复 D25：跨端字段一律 snake_case，禁止 camelCase）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
pub struct LeadBusy {
    /// 引擎问着的那一轮还活着（这时人在主会话里发话 / 引导会排队）。
    pub busy: bool,
    /// 那一轮是什么（`DispatcherTurn` 的 kind：dispatch / replan / replan_confirm / review / decide / relay / ask / batch / handle）。
    pub kind: Option<String>,
    /// 引擎已经等到超时、不再等了（那一轮还在跑）。
    pub timed_out: bool,
    /// 排队等送的话的句数。
    pub queued_messages: usize,
}

/// 这条会话是不是任务会话（v0.10.2 需求15 批次04，D19「任务模式下不提供只读模式」）：主会话与
/// 步骤会话的访问权限按钮问它（`commands::command_center` 的 `command_center_task_context`）——
/// 任务模式下选不到只读、只读档下按钮显示的是完全访问。判定口径与发送入口 / 审批链同一个
/// （`CommandCenterService::is_task_session`）。字段名按前后端约定是 snake_case（评审修复 D25）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
pub struct TaskContextInfo {
    /// 这条会话是不是任务会话（主智能体工作目录里的会话，或某一步骤的会话）。
    pub is_task_session: bool,
}

/// 事件门交给引擎的事件（由运行时的归一化事件换算而来）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum TapEvent {
    SessionResolved {
        native_id: String,
    },
    Text {
        delta: String,
    },
    Message {
        role: String,
        text: String,
    },
    ToolStart {
        name: String,
    },
    ToolEnd {
        name: String,
    },
    /// 长时工具的中间进度（如命令的流式输出）：算进展，不算回合结束。
    ToolProgress {
        name: String,
    },
    Thinking,
    /// 一条用户消息进了会话历史（v0.10.0 流式消息消失修复，原「需求4」）。引擎只把它当作「这一轮已经有动静」
    /// 的证据；它不是执行者的进展，不刷新最近进展时刻。
    UserMessage,
    TurnComplete {
        end: TurnEnd,
    },
    Error {
        message: String,
        recoverable: bool,
    },
    ApprovalRequest {
        request_key: String,
        approval_kind: String,
        #[serde(default)]
        tool: Option<String>,
        #[serde(default)]
        summary: Option<String>,
        #[serde(default)]
        payload: serde_json::Value,
    },
    InteractionRequest {
        request_key: String,
        prompt: String,
        #[serde(default)]
        options: Vec<TapOption>,
        #[serde(default)]
        allow_multiple: bool,
        #[serde(default)]
        allow_custom_text: bool,
        #[serde(default)]
        payload: serde_json::Value,
    },
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TapOption {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub description: Option<String>,
}

/// 由步骤推得任务状态。
///
/// `Dispatching`（分派者在工作）与 `Confirming`（方案待人确认，R1）不在这里
/// 推：它们由引擎在状态源头显式写入，档案库写步骤时也不重算这两种任务。确认
/// 方案（`start_task`）之后才回到这里：排队中的步骤 → `Active`。
///
/// 优先级从高到低：
/// 1. 已取消 → `Cancelled`；
/// 2. 还没有方案 → `Pending`；
/// 3. 全部完成 → `Done`（即使某步残留着过期的注意标记）；
/// 4. 任一步骤带着注意标记 → `Attention`——即使所有步骤都已到终态（最后一步
///    失败也必须出现在处理面板里）；
/// 5. 有步骤在执行 / 就绪，或有排队步骤的依赖都还有希望完成 → `Active`；
/// 6. 剩下的只有「完成 + 跳过」→ `Done`；
/// 7. 其余（例如最后一步被人打断、没人能再推进）→ `Attention`。
pub fn derive_task_status(steps: &[Step], plan_present: bool, cancelled: bool) -> TaskStatus {
    if cancelled {
        return TaskStatus::Cancelled;
    }
    if !plan_present || steps.is_empty() {
        return TaskStatus::Pending;
    }
    if steps.iter().all(|s| s.status == StepStatus::Completed) {
        return TaskStatus::Done;
    }
    if steps.iter().any(|s| s.attention != Attention::None) {
        return TaskStatus::Attention;
    }
    let by_id: std::collections::HashMap<&str, &Step> =
        steps.iter().map(|s| (s.id.as_str(), s)).collect();
    let live = |s: &Step| -> bool {
        match s.status {
            StepStatus::Running | StepStatus::Ready => true,
            StepStatus::Queued => s.depends_on.iter().all(|dep| {
                by_id
                    .get(dep.as_str())
                    .is_none_or(|d| !d.status.is_dead_end())
            }),
            _ => false,
        }
    };
    if steps.iter().any(|s| live(s)) {
        return TaskStatus::Active;
    }
    if steps
        .iter()
        .all(|s| matches!(s.status, StepStatus::Completed | StepStatus::Skipped))
    {
        return TaskStatus::Done;
    }
    TaskStatus::Attention
}
