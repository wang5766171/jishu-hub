use serde::{Deserialize, Serialize};

bitflags::bitflags! {
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    pub struct AgentCapabilities: u64 {
        const RESUME_BY_ID         = 1 << 0;
        const RESUME_LATEST        = 1 << 1;
        const RESUME_PICKER        = 1 << 2;
        const SESSION_FORK         = 1 << 3;
        const SESSION_LIST         = 1 << 4;
        const SESSION_DELETE       = 1 << 5;
        const SESSION_EXPORT       = 1 << 6;
        const SESSION_IMPORT       = 1 << 7;

        const IMAGE_INPUT          = 1 << 10;
        const FILE_INPUT           = 1 << 11;
        const STDIN_PROMPT         = 1 << 12;

        const STREAM_TEXT_DELTA    = 1 << 20;
        const STREAM_TOOL_CALLS    = 1 << 21;
        const STREAM_THINKING      = 1 << 22;
        const PARTIAL_MESSAGE      = 1 << 23;

        const ABORT                = 1 << 30;
        const APPROVAL_REQUEST     = 1 << 31;
        /// Transport can intercept individual tool calls BEFORE execution and
        /// pause for a policy decision (P0-1 permission proxy). Adapters
        /// declare this only once their transport actually implements pre-execution
        /// interception + same-native-request resume.
        const PRE_EXECUTION_INTERCEPTION = 1 << 32;
        /// Manual + automatic context compaction (v0.7.4 需求1 A3). Only
        /// transports with a native compact mechanism (Pi RPC) declare this.
        const CONTEXT_COMPACT = 1 << 33;
        // 1 << 34 与下方的 1 << 52 / 1 << 53：原任务模式 / 任务规划 / 任务监督
        // 三个能力位，随现有任务实现清除（v0.10.0）。编号留空不复用——历史
        // 持久化数据里可能带旧位，复用会让旧位被读成新含义。
        /// New-session first connect may adopt a pre-warmed RPC process from
        /// the preconnect pool（评审 P2-⑤ 用户裁决：能力化替代 agent id 分支——
        /// preconnect 池经 registry 查此位决定接管/补池对象，不再硬编码
        /// agent id）。仅限 RPC transport 可池化暖启的 agent 声明。
        const PRECONNECTABLE = 1 << 35;
        /// 用户消息由通道自己落盘，并把「已落盘」回报给 hub（pi 通道的
        /// `message_end(role=user)`）——hub 侧的发送防丢账因此**可对账**：
        /// 入口记账、落盘回执销账。取代 send_message
        /// 里按智能体名字判断「是否记账」的硬分支。无落盘
        /// 回执的通道（ACP）不声明——记账会永假「未送达」。
        const PERSISTED_RECEIPT = 1 << 36;
        /// 这家智能体的运行时在主智能体（分派者）的工作目录里带 `jishu_action` 工具（随包扩展
        /// `hub-ext.lead-action` 只在 pi 运行时里注册）。任务指挥台据此决定跟主智能体说「调工具交动作」
        /// 还是「在回复末尾写动作块」——问能力位，不按智能体身份判断。仅 pi 通道声明。
        const LEAD_ACTION_TOOL = 1 << 37;
        /// 会话可以在 hub 建的 git 工作树里跑，会话记录仍归在项目下（v0.10.1 需求2：git 分支
        /// 浮层最下面一栏「Worktree」，`rust:git_worktree`）。进程的工作目录换成工作树以后，
        /// 会话存哪儿是各家自己的事——只有能把「会话记录存放的目录」和「进程的工作目录」
        /// 分开的通道才声明（pi 通道：`--session-dir`）。声明了这一位，界面才画那一栏，发送
        /// 入口才会把会话带进工作树；引擎侧的落点是角色 [`crate::agent::WorktreeSessionAdapter`]
        ///（`TransportAdapter::as_worktree_sessions`）。能力诚实：别的通道照旧在项目目录里跑。
        const WORKTREE_SESSION = 1 << 38;
        /// 这家智能体的运行时在**项目目录**里的会话带 `jishu_step_result` 工具（随包扩展
        /// `hub-ext.step-result` 只在 pi 运行时里注册；任务步骤在项目目录里跑，主智能体工作目录不带）。
        /// 任务指挥台据此决定跟执行者说「调工具上报结果」还是「在回复末尾写 STEP_RESULT 行」——
        /// 问能力位，不按智能体身份判断（同 `LEAD_ACTION_TOOL`）。用户裁决「只有内置
        /// jishu agent 用内部工具，判定按智能体写死，不做能力探测」：
        /// 写死的位置就是这一位声明。仅 pi 通道声明。
        const STEP_RESULT_TOOL = 1 << 39;

        const CONFIG_GLOBAL        = 1 << 40;
        const CONFIG_PROJECT       = 1 << 41;
        const CONFIG_BACKUP        = 1 << 42;
        const CONFIG_TEMPLATES     = 1 << 43;

        const SUBAGENT_DISPATCH    = 1 << 50;
        const SUBAGENT_RECEIVE     = 1 << 51;

        /// Session history is persisted on the hub side (manifest agents with
        /// store="hub"; v0.8.1 需求1 M2). The chat page's turn_complete hook
        /// calls `persist_agent_turn` only when this bit is declared —
        /// declaration-driven, no agentId branching.
        const HUB_SESSION_PERSIST  = 1 << 54;
        /// hub 可为本智能体的会话生成 AI 标题：hub 能读引擎原生会话文件取素材
        /// （pi 通道：sessions/**/*.jsonl 的首条用户消息 + 最近 provider/model）、
        /// 并按引擎原生命名机制把标题落回（pi 原生 `session_info` 条目）。会话
        /// 不具备这种「可读 + 可命名落回」存储形态的通道不声明。仅 pi 通道声明。
        const SESSION_TITLE_GENERATION = 1 << 55;
        /// 这个智能体的会话有原始记录文件（v0.10.2 需求13 评审修复 D26）：由
        /// `SessionAdapter::session_record_location` 这一口子推导——会话记录是
        /// 一个能定位到磁盘文件的形态时才声明，界面上的「导出会话文件」「打开
        /// 会话原始目录」两个入口按能力位显示，不按智能体身份判断。记录存库
        /// 不是文件形态的通道（Open Code：所有会话在一个 SQLite 库里）不声明。
        const SESSION_RECORD_FILE = 1 << 56;

        const RPC_BIDIRECTIONAL    = 1 << 60;
    }
}
#[derive(Debug, Clone, Serialize)]
pub struct AgentHealth {
    pub installed: bool,
    pub version: Option<String>,
    pub error: Option<String>,
    pub binary_path: Option<String>,
    pub last_checked_at: i64,
}
