//! 审批策略链（Approval Policy Chain，v0.8.0 需求2 Phase 2）。
//!
//! 把「允许吗？」决策统一为可组合的 waterfall 链。铁律：策略**拥有决策就短路返回
//! Allow/Deny**；否则**必须委托下家**；全链 Delegate = 交给既有交互路径
//! （弹 UI；非交互的 CLI 阻塞运行没有审批通道，由 agent_runtime 直接回写
//! 拒绝）。
//!
//! 单调性取舍：v1 用顺序折叠——从前往后第一个拥有决策者生效，
//! 天然满足「Deny 不可被后续翻转」；策略顺序即配置语义。
//!
//! 诚实边界：外部 CLI agent 的工具在子进程执行，hub 无法真正 pre-execution
//! 拦截；链挂在**审批决策点**（agent 原生审批请求到达时先过链再决定是否
//! 打扰用户）。`PRE_EXECUTION_INTERCEPTION` 能力位留给进程内/fork 钩子路径
//! （需求1 P-2 将以 beforeToolCall 真实声明）。
//!
//! v0.10.0：决策通道枚举（无头任务 / 任务编排器两档）与只对这两档有意义的
//! 内置策略（无头拒绝、节点 payload 门、高风险门）随现有任务实现清除。
//! 当前到达策略链的审批请求全部来自交互会话，上下文里不再带通道位。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, RwLock};

/// 审批动作三分类（wire 语义，对齐 normalized::ApprovalKind）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalKindWire {
    /// 预留：按工具类别的粗分 wire 变体（当前经 ApprovalKind::for_tool 动态分类）。
    #[allow(dead_code)]
    Command,
    #[allow(dead_code)]
    FileWrite,
    Other,
}

/// 决策上下文：策略唯一输入（不可变快照，策略无副作用）。
#[derive(Debug, Clone)]
pub struct ApprovalContext {
    pub kind: ApprovalKindWire,
    pub session_id: String,
    /// 动作标识（工具名，LowRisk 判定用）。
    pub tool: Option<String>,
    pub payload: serde_json::Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PolicyDecision {
    Allow,
    /// 策略链直接拒绝。v0.10.0：无头拒绝策略随任务实现清除后，当前没有内置
    /// 策略产出 Deny；变体是链契约的一部分——短路 Allow/Deny 是链的统一语义，
    /// 三个 transport 的路由都接它，后续接入产出 Deny 的策略即生效。
    #[allow(dead_code)]
    Deny,
    Delegate,
}

/// 策略：对上下文给出决策或委托下家。
pub trait ApprovalPolicy: Send + Sync {
    /// 稳定标识（日志/错误文案溯源用）。
    fn id(&self) -> &'static str;
    fn evaluate(&self, ctx: &ApprovalContext) -> PolicyDecision;
}

/// 链 outcome：短路者（含策略 id）或全链委托。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChainOutcome {
    Allow(&'static str),
    Deny(&'static str),
    Delegate,
}

/// 策略链：顺序折叠，第一个 Allow/Deny 生效。
#[derive(Clone, Default)]
pub struct PolicyChain {
    policies: Arc<[Box<dyn ApprovalPolicy>]>,
}

impl PolicyChain {
    pub fn new(policies: Vec<Box<dyn ApprovalPolicy>>) -> Self {
        Self {
            policies: policies.into(),
        }
    }

    pub fn empty() -> Self {
        Self::new(Vec::new())
    }

    pub fn evaluate(&self, ctx: &ApprovalContext) -> ChainOutcome {
        for policy in self.policies.iter() {
            match policy.evaluate(ctx) {
                PolicyDecision::Allow => return ChainOutcome::Allow(policy.id()),
                PolicyDecision::Deny => return ChainOutcome::Deny(policy.id()),
                PolicyDecision::Delegate => continue,
            }
        }
        ChainOutcome::Delegate
    }

    #[allow(dead_code)]
    pub fn is_empty(&self) -> bool {
        self.policies.is_empty()
    }
}

impl std::fmt::Debug for PolicyChain {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PolicyChain")
            .field("len", &self.policies.len())
            .finish()
    }
}

// ---------------------------------------------------------------------------
// 内置策略
// ---------------------------------------------------------------------------

/// 低风险自动放行：动作经 tool_view 分类为已知只读类（FileRead/Search/Think）
/// → Allow；未知一律委托弹窗（保守：只放行已知读类）。
pub struct LowRiskAutoAllowPolicy;

impl ApprovalPolicy for LowRiskAutoAllowPolicy {
    fn id(&self) -> &'static str {
        "low-risk-auto-allow"
    }
    fn evaluate(&self, ctx: &ApprovalContext) -> PolicyDecision {
        let Some(tool) = ctx.tool.as_deref() else {
            return PolicyDecision::Delegate;
        };
        match crate::agent::tool_view::classify_name(tool) {
            crate::agent::tool_view::ToolViewKind::FileRead
            | crate::agent::tool_view::ToolViewKind::Search
            | crate::agent::tool_view::ToolViewKind::Think => PolicyDecision::Allow,
            _ => PolicyDecision::Delegate,
        }
    }
}

/// 直接放行（完全访问档）。
pub struct AlwaysAllowPolicy;

impl ApprovalPolicy for AlwaysAllowPolicy {
    fn id(&self) -> &'static str {
        "always-allow"
    }
    fn evaluate(&self, _ctx: &ApprovalContext) -> PolicyDecision {
        PolicyDecision::Allow
    }
}

#[allow(dead_code)]
/// 直接委托（即弹窗；测试用）。
pub struct AlwaysAskPolicy;

impl ApprovalPolicy for AlwaysAskPolicy {
    fn id(&self) -> &'static str {
        "always-ask"
    }
    fn evaluate(&self, _ctx: &ApprovalContext) -> PolicyDecision {
        PolicyDecision::Delegate
    }
}

/// 会话内 Once 记忆：同会话同动作（kind + 规范化 payload 键）已批准过 →
/// Allow；否则委托。记忆经 `OnceMemory` trait 注入：交互会话默认链挂的是
/// SQLite 默认记忆（跨重启有效，v0.8.1 M4 起；回写见 [`remember_for_session`]），
/// 测试注入内存实现。
pub struct OnceApprovalPolicy {
    session: String,
    memory: Arc<dyn crate::agent::policy_store::OnceMemory>,
}

impl OnceApprovalPolicy {
    /// 同一会话的多轮审批共享同一 memory 实例（装配助手持有）。
    fn new(session: &str, memory: Arc<dyn crate::agent::policy_store::OnceMemory>) -> Self {
        Self {
            session: session.to_string(),
            memory,
        }
    }

    fn action_key(ctx: &ApprovalContext) -> String {
        // 规范化 payload 键：排序键名拼接（值不进键——同动作不同参数仍算
        // 「已批准过」，与「批准读文件」而非「批准读这个文件」的直觉一致）。
        let mut keys: Vec<String> = ctx
            .payload
            .as_object()
            .map(|obj| obj.keys().cloned().collect())
            .unwrap_or_default();
        keys.sort();
        // 注意含 tool 名（测试锁定）：只按 kind+payload
        // 键会让「批准过 bash」误放行「grep」——同形状不同工具是不同动作。
        format!(
            "{}|{:?}|{}",
            ctx.tool.as_deref().unwrap_or(""),
            ctx.kind,
            keys.join(",")
        )
    }
}

impl ApprovalPolicy for OnceApprovalPolicy {
    fn id(&self) -> &'static str {
        "once-approval"
    }
    fn evaluate(&self, ctx: &ApprovalContext) -> PolicyDecision {
        if ctx.session_id == self.session {
            let key = Self::action_key(ctx);
            if self.memory.has_once(&self.session, &key) {
                return PolicyDecision::Allow;
            }
        }
        PolicyDecision::Delegate
    }
}

/// 记录一次用户批准（resolve_chat_permission 允许后调用）：经默认
/// SQLite 记忆落库，跨重启有效（v0.8.1 需求1 M4）。
pub fn remember_for_session(session_id: &str, ctx: &ApprovalContext) {
    let key = OnceApprovalPolicy::action_key(ctx);
    crate::agent::policy_store::default_memory().remember_once(session_id, &key);
}

// ---------------------------------------------------------------------------
// 到达上下文登记（「始终允许」形状一致回写）：Delegate 弹窗时按 request_id
// 登记链评估所用的原始 ApprovalContext；resolve_chat_permission 取回并以
// 同一形状回写 Once 记忆。action_key 含 tool/kind/payload 键——到达与回写
// 两侧形状不一致 = 记忆永不命中（曾因宽松兜底 tool=None 导致「始终允许」
// 无效）。登记在 resolve 时取回即清理；超时被 agent 自答的残留条目靠
// 容量上限兜底清理。
// ---------------------------------------------------------------------------

fn arrival_contexts() -> &'static Mutex<HashMap<String, ApprovalContext>> {
    static REGISTRY: std::sync::OnceLock<Mutex<HashMap<String, ApprovalContext>>> =
        std::sync::OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Delegate（转弹窗）时登记：三个到达点（Pi 审批型 confirm / ACP
/// request_permission / codex try_policy_or_register）各以 request_id 为键。
pub fn register_arrival_context(request_id: &str, ctx: &ApprovalContext) {
    let mut map = arrival_contexts().lock().unwrap_or_else(|e| e.into_inner());
    if map.len() >= 256 {
        map.clear();
    }
    map.insert(request_id.to_string(), ctx.clone());
}

/// resolve 时取回并清理；未登记（异常路径）返回 None。
pub fn take_arrival_context(request_id: &str) -> Option<ApprovalContext> {
    arrival_contexts()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(request_id)
}

/// 交互会话默认链（挂持久化 Once 记忆，v0.8.1 M4 起跨重启）。
pub fn for_interactive_session(session_id: &str) -> PolicyChain {
    PolicyChain::new(vec![
        Box::new(OnceApprovalPolicy::new(
            session_id,
            crate::agent::policy_store::default_memory(),
        )),
        Box::new(LowRiskAutoAllowPolicy),
    ])
}

/// 变更前审批档链：[LowRisk]——读类自动放行（变更前审批只拦「变更」，
/// 读取不该打扰）；写/执行类**每次**弹窗，不含 Once 记忆（用户裁决：
/// 该档语义是每次变更亲自确认，与智能档的差异就在是否记住「始终允许」）。
pub fn for_ask_always_session(_session_id: &str) -> PolicyChain {
    PolicyChain::new(vec![Box::new(LowRiskAutoAllowPolicy)])
}

/// 按 hub 工具档位选审批链（v0.8.1 修复：完全访问模式审批窗——修前
/// [Once, LowRisk]，完全访问档下部分命令仍弹审批窗——v0.8.0 四档接入只
/// 覆盖了 PiRpc 的 toolApproval 机制，外部 transport 的审批链漏配）。
///
/// - full（缺省，完全访问）→ [AlwaysAllow]：全部自动放行，不打扰
/// - full-approve（变更前审批）→ [LowRisk]：读放行、变更每次弹窗
/// - smart-approve（智能审批）→ [Once, LowRisk]：读放行 + 「始终允许」记忆
/// - readonly → [LowRisk]：ACP/codex 无工具白名单语义（真白名单仅 PiRpc
///   的 --tools 机制），与变更前审批同链——写类弹窗由用户亲自拒绝
/// - 未知值 → 保守走智能审批链
///
/// v0.10.2 需求15 批次04（D19）：档位先经 [`effective_session_tool_mode`] 换算——
/// 任务会话在只读档下按完全访问走链。
pub fn for_session_tool_mode(agent_id: &str, project_path: &str, session_id: &str) -> PolicyChain {
    let mode = effective_session_tool_mode(agent_id, project_path, session_id);
    chain_for_tool_mode(mode.as_deref(), session_id)
}

/// 「这条会话是不是任务会话」的判定源（v0.10.2 需求15 批次04，D19）：收（项目目录、会话号）、
/// 答是不是。由接入层在指挥台建好之后安装（事件门同款——运行时层不认识任务层，上层把判定装
/// 下来）；没装 = 没有任务会话（指挥台没起来时本来也没有）。任务层的判定口径只有一处
/// （`CommandCenterService::is_task_session`），这里只是它在运行时层的出口。
pub type TaskSessionProbe = Arc<dyn Fn(&str, &str) -> bool + Send + Sync>;

static TASK_SESSION_PROBE: RwLock<Option<TaskSessionProbe>> = RwLock::new(None);

/// 安装 / 替换任务会话判定源；`None` = 卸下（进程级一份，后装的为准）。
pub fn set_task_session_probe(probe: Option<TaskSessionProbe>) {
    *TASK_SESSION_PROBE
        .write()
        .unwrap_or_else(|e| e.into_inner()) = probe;
}

/// 问判定源这条会话是不是任务会话（没装 = 不是）。只该在全局档位是「只读」时问——换算只在
/// 那种情况下改变结果（[`effective_tool_mode`]），别的时候问了也白问（调用方自己把关）。
pub fn probe_task_session(project_path: &str, session_id: &str) -> bool {
    task_session_probe().is_some_and(|probe| probe(project_path, session_id))
}

fn task_session_probe() -> Option<TaskSessionProbe> {
    TASK_SESSION_PROBE
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

/// 全局档位 → 生效档位的换算（v0.10.2 需求15 批次04，用户裁决 D19「任务模式下不提供只读模式」）：
/// 全局是「只读」且这条会话是任务会话 → 按「完全访问」；其余原样。任务要做事——只读白名单里没有
/// 交方案（`jishu_action`）、写文件的工具，只读下建出的任务只会停在「待分派」还说不清为什么。
/// 档位换算的唯一去处：起引擎（`jishu_self` 的 `build_acp_command`）与审批链都走它，不留第二套判断。
pub fn effective_tool_mode(global: Option<&str>, task_session: bool) -> Option<&str> {
    if task_session && global == Some("readonly") {
        Some("full")
    } else {
        global
    }
}

/// 这条会话此刻的生效档位：读全局档位 + 只读时问任务会话判定源 + 换算。全局不是只读时不问
/// 判定源（结果用不上，不多查）。读不到全局档位按没设置过处理（完全访问）。
pub fn effective_session_tool_mode(
    agent_id: &str,
    project_path: &str,
    session_id: &str,
) -> Option<String> {
    let global = crate::hub::load_agent_tool_mode(agent_id).unwrap_or_else(|e| {
        log::warn!("[policy] 读不到 {agent_id} 的工具模式，按没设置过处理：{e}");
        None
    });
    let task_session =
        global.as_deref() == Some("readonly") && probe_task_session(project_path, session_id);
    effective_tool_mode(global.as_deref(), task_session).map(str::to_string)
}

/// 纯函数分派（单测面）：mode 缺省/未知与 full 同为完全访问。
fn chain_for_tool_mode(mode: Option<&str>, session_id: &str) -> PolicyChain {
    match mode {
        Some("full-approve") | Some("readonly") => for_ask_always_session(session_id),
        Some("smart-approve") => for_interactive_session(session_id),
        None | Some("full") | Some(_) => PolicyChain::new(vec![Box::new(AlwaysAllowPolicy)]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx(tool: Option<&str>) -> ApprovalContext {
        ApprovalContext {
            kind: ApprovalKindWire::Other,
            session_id: "s1".into(),
            tool: tool.map(str::to_string),
            payload: serde_json::json!({}),
        }
    }

    /// 测试用拒绝策略：产出 Deny，用来验链的单调性（内置策略当前没有产出
    /// Deny 的——见 `PolicyDecision::Deny` 注释）。
    struct DenyAllPolicy;

    impl ApprovalPolicy for DenyAllPolicy {
        fn id(&self) -> &'static str {
            "deny-all"
        }
        fn evaluate(&self, _ctx: &ApprovalContext) -> PolicyDecision {
            PolicyDecision::Deny
        }
    }

    #[test]
    fn chain_folds_in_order_and_delegates_when_all_delegate() {
        let chain = PolicyChain::new(vec![
            Box::new(AlwaysAskPolicy),
            Box::new(LowRiskAutoAllowPolicy),
        ]);
        // 只读工具：always-ask 委托 → low-risk 放行。
        assert_eq!(
            chain.evaluate(&ctx(Some("read"))),
            ChainOutcome::Allow("low-risk-auto-allow")
        );
        // 未知工具：全链委托。
        assert_eq!(chain.evaluate(&ctx(Some("bash"))), ChainOutcome::Delegate);
        // 空链全委托。
        assert_eq!(
            PolicyChain::empty().evaluate(&ctx(None)),
            ChainOutcome::Delegate
        );
    }

    #[test]
    fn deny_cannot_be_flipped_by_later_policies() {
        let chain = PolicyChain::new(vec![Box::new(DenyAllPolicy), Box::new(AlwaysAllowPolicy)]);
        // 第一个拥有决策者生效：deny 短路，后面的 allow 翻不了。
        assert_eq!(
            chain.evaluate(&ctx(Some("read"))),
            ChainOutcome::Deny("deny-all")
        );
        // Deny 排在放行之后则轮不到它：前面的 low-risk 已短路。
        let late = PolicyChain::new(vec![
            Box::new(LowRiskAutoAllowPolicy),
            Box::new(DenyAllPolicy),
        ]);
        assert_eq!(
            late.evaluate(&ctx(Some("read"))),
            ChainOutcome::Allow("low-risk-auto-allow")
        );
        assert_eq!(
            late.evaluate(&ctx(Some("bash"))),
            ChainOutcome::Deny("deny-all")
        );
    }

    #[test]
    fn low_risk_only_allows_known_readonly_kinds() {
        let p = LowRiskAutoAllowPolicy;
        for tool in ["read", "grep", "glob", "thinking"] {
            assert_eq!(
                p.evaluate(&ctx(Some(tool))),
                PolicyDecision::Allow,
                "{tool}"
            );
        }
        for tool in ["bash", "write", "edit", "unknown", "webfetch"] {
            assert_eq!(
                p.evaluate(&ctx(Some(tool))),
                PolicyDecision::Delegate,
                "{tool}"
            );
        }
        // 无工具名 → 委托（保守）。
        assert_eq!(p.evaluate(&ctx(None)), PolicyDecision::Delegate);
    }

    #[test]
    fn once_memory_hits_within_same_session_and_action_shape() {
        // v0.8.1 M4：Once 记忆经 OnceMemory trait 注入（测试用内存实现，
        // 不写真实 approval.db）。
        let memory: std::sync::Arc<dyn crate::agent::policy_store::OnceMemory> =
            std::sync::Arc::new(crate::agent::policy_store::InMemoryOnceMemory::new());
        let chain = PolicyChain::new(vec![
            Box::new(OnceApprovalPolicy::new("s1", memory.clone())),
            Box::new(LowRiskAutoAllowPolicy),
        ]);
        // 首次：委托。
        let first = ctx(Some("bash"));
        assert_eq!(chain.evaluate(&first), ChainOutcome::Delegate);
        // 记录批准后：同会话同动作形状 → once 命中放行。
        memory.remember_once("s1", &OnceApprovalPolicy::action_key(&first));
        assert_eq!(chain.evaluate(&first), ChainOutcome::Allow("once-approval"));
        // 不同会话不共享记忆。
        let other_session = ApprovalContext {
            session_id: "s2".into(),
            ..ctx(Some("bash"))
        };
        assert_eq!(chain.evaluate(&other_session), ChainOutcome::Delegate);
        // 只读工具即使无记忆也被 low-risk 放行（链顺序语义）。
        assert_eq!(
            chain.evaluate(&ctx(Some("grep"))),
            ChainOutcome::Allow("low-risk-auto-allow")
        );
    }

    #[test]
    fn ask_always_chain_allows_reads_and_ignores_once_memory() {
        // 变更前审批档 = [LowRisk]：读类放行（只拦「变更」）；写/执行类每次
        // 委托弹窗——即使此前写入过「始终允许」记忆（该档链不挂 Once）。
        let chain = for_ask_always_session("s-ask-always");
        assert_eq!(
            chain.evaluate(&ctx(Some("read"))),
            ChainOutcome::Allow("low-risk-auto-allow")
        );
        let write = ctx(Some("bash"));
        assert_eq!(chain.evaluate(&write), ChainOutcome::Delegate);
        remember_for_session("s-ask-always", &write);
        assert_eq!(chain.evaluate(&write), ChainOutcome::Delegate);
    }

    #[test]
    fn arrival_context_roundtrip_makes_always_allow_hit() {
        // 真实链路：到达（Delegate 弹窗）登记 → 「始终允许」取回同形状回写 →
        // 同动作再次到达经 Once 命中。形状（tool/kind/payload 键）任一侧漂移
        // 记忆即失效——曾因回写侧 tool=None 兜底导致「始终允许」无效。
        let mut arrival = ctx(Some("bash"));
        // session_id 与链/记忆桶一致（evaluate 有 ctx.session_id == policy.session 前置）。
        arrival.session_id = "s-roundtrip".into();
        arrival.payload =
            serde_json::json!({ "tool": "bash", "summary": "rm -rf", "mode": "smart" });
        // 注入内存 Once 记忆（对齐 ：452 测试的既有模式）：default_memory 是
        // SQLite 持久库（approval.db 跨进程重启）——本测试自 remember 后若走
        // 默认库，下一轮跑测首评直接命中 Allow 而失败（v0.9.4 需求6 全量跑测
        // 实际踩中；历史上被 env 竞态把库落到临时目录意外掩盖）。
        let memory = std::sync::Arc::new(crate::agent::policy_store::InMemoryOnceMemory::new());
        let chain = PolicyChain::new(vec![
            Box::new(OnceApprovalPolicy::new("s-roundtrip", memory.clone())),
            Box::new(LowRiskAutoAllowPolicy),
        ]);
        assert_eq!(chain.evaluate(&arrival), ChainOutcome::Delegate);
        register_arrival_context("req-1", &arrival);
        // resolve「始终允许」：取回原始上下文回写（chat.rs 同逻辑；回写目标
        // 为注入记忆，形状语义与 remember_for_session 一致）。
        let replayed = take_arrival_context("req-1").expect("arrival registered");
        crate::agent::policy_store::OnceMemory::remember_once(
            memory.as_ref(),
            "s-roundtrip",
            &OnceApprovalPolicy::action_key(&replayed),
        );
        assert_eq!(
            chain.evaluate(&arrival),
            ChainOutcome::Allow("once-approval")
        );
        // 登记已被取走清理；同动作不同工具仍委托（action_key 含工具名）。
        assert!(take_arrival_context("req-1").is_none());
        let mut other_tool = arrival.clone();
        other_tool.tool = Some("write".into());
        other_tool.payload =
            serde_json::json!({ "tool": "write", "summary": "x", "mode": "smart" });
        assert_eq!(chain.evaluate(&other_tool), ChainOutcome::Delegate);
    }

    // ── v0.10.2 需求15 批次04（D19）：任务会话不提供只读 ──────────────────

    /// 换算（纯函数面）：只改「只读 + 任务会话」这一种组合，其余原样。
    #[test]
    fn effective_tool_mode_only_rewrites_readonly_for_task_sessions() {
        use super::effective_tool_mode as f;
        assert_eq!(f(Some("readonly"), true), Some("full"));
        assert_eq!(f(Some("readonly"), false), Some("readonly"));
        assert_eq!(f(Some("full"), true), Some("full"));
        assert_eq!(f(Some("full-approve"), true), Some("full-approve"));
        assert_eq!(f(Some("smart-approve"), false), Some("smart-approve"));
        assert_eq!(f(None, true), None);
        assert_eq!(f(None, false), None);
    }

    /// 审批链：全局只读 + 任务会话 → 完全访问那条链（写类也放行）；同样只读、不是任务会话
    /// → 照旧 LowRisk（写类委托弹窗）。全局不是只读时不问判定源（换了也白换）。
    #[test]
    fn task_session_under_readonly_gets_full_access_chain() {
        let _guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", home.path());
        crate::hub::save_agent_tool_mode("jishu-self", "readonly").expect("写测试档位");

        // 判定源说不是任务会话：照旧只读链（写类委托）。
        set_task_session_probe(Some(Arc::new(|_project, _session| false)));
        let regular = for_session_tool_mode("jishu-self", "D:/work/alpha", "sess-1");
        assert_eq!(
            regular.evaluate(&ctx(Some("bash"))),
            ChainOutcome::Delegate,
            "全局只读的普通会话：写类照旧弹窗"
        );

        // 判定源说是任务会话：完全访问链（写类放行、不打扰）。
        set_task_session_probe(Some(Arc::new(|_project, _session| true)));
        let task = for_session_tool_mode("jishu-self", "D:/work/alpha", "sess-1");
        assert_eq!(
            task.evaluate(&ctx(Some("bash"))),
            ChainOutcome::Allow("always-allow"),
            "全局只读的任务会话：按完全访问走链"
        );

        // 没装判定源 = 没有任务会话：照旧只读链。
        set_task_session_probe(None);
        let no_probe = for_session_tool_mode("jishu-self", "D:/work/alpha", "sess-1");
        assert_eq!(
            no_probe.evaluate(&ctx(Some("bash"))),
            ChainOutcome::Delegate
        );

        // 换算只在只读下改变结果：全局完全访问时，任务会话与普通会话同链。
        crate::hub::save_agent_tool_mode("jishu-self", "full").expect("写测试档位");
        set_task_session_probe(Some(Arc::new(|_project, _session| true)));
        let full_mode = for_session_tool_mode("jishu-self", "D:/work/alpha", "sess-1");
        assert_eq!(
            full_mode.evaluate(&ctx(Some("bash"))),
            ChainOutcome::Allow("always-allow")
        );

        set_task_session_probe(None);
        std::env::remove_var("JISHU_HUB_HOME");
    }
}
