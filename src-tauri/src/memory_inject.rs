//! 记忆注入的会话状态、三时机判定与注入块渲染（v0.10.0 需求1：记忆与指令体系）。
//!
//! 职责三块：
//! 1. **每会话注入状态** `<hub_home>/memory-sessions.json`：
//!    `{ "会话号": { first_done, seen_compactions, cycle_injected, pinned_dirty,
//!    pinned_cycle_injected } }`——三时机的「同周期去重」「压缩后补一次」按会话
//!    记状态（实施细化 M-g）；会话删除时清对应键。
//! 2. **判定**（M-i，纯函数）：`plan` 在发送前依次判 ①该会话从未注入 → 首轮；
//!    ②压缩次数前进 → 压缩后；③阈值模式且水位 ≥ 阈值且本压缩周期未补 →
//!    过线；命中其一即注入。对话记忆（钉住）同源但**无首轮**：①钉住清单有
//!    变动（脏标记）→ 带；②压缩后 → 带；③过线且本周期未带过 → 带。
//!    `apply_plan` 把一次判定结果写回状态。
//! 3. **渲染**：按四种裁剪形态拼装 `<JISHU-MEMORY-GUIDE>` /
//!    `<JISHU-SESSION-PINNED>` 的**标记内正文**——话术正文存
//!    `resources/prompts/`（话术文件化），占位符填充与形态开关在这里。
//!
//! 标记对本身**不在此定义**：登记在 agent/internal_prompts.rs（标记单源——
//! 标记对与剥离链只在一个模块定义，别处复用、不复制），注入方用那里的常量包住本模块返回的正文。话术正文
//! 同样只在登记处 `include_str!` 一份，这里一律经 `internal_prompts::prompt_body`
//! 按 id 取——两条补发状态行与「无记忆」说明行也走这条路（它们原先是本文件
//! 的代码常量，v0.10.0 落地时迁入话术目录）。
//!
//! 4. **发送入口的后缀拼装** [`compose_suffix`]：chat.rs::compose_tool_message 在
//!    每条用户消息发送前调用——读设置与该会话状态、取水位、判定、渲染两块、
//!    写回状态、记一条注入记录。任何存储故障都只记日志、返回空后缀，**绝不
//!    阻塞发送**。
//!
//! 临时会话号（`pending-` / `new_session_`，首轮发送时的占位号，M-k）：状态
//! **不落盘**（防草稿会话的占位键在文件里堆积），由进程内暂存区承接——
//! `load_states` 会把它们并回结果；会话号解析后 `migrate_session_state(临时号,
//! 真实号)` 把状态迁到真实号下落盘。进程重启则临时号状态随暂存区消失，等价
//! 于那个草稿还没注入过。
//!
//! 文件语义：缺失 / 损坏 → 空表；全默认状态等价于「无记录」，不落盘；写入
//! 原子（temp + rename）；读-改-写经进程内互斥量串行（中毒强制恢复）。
//! `load_states → 改 → save_states` 须在同一调用栈内连续完成（两步之间不持锁）。

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};

use serde::{Deserialize, Serialize};

use crate::agent::command_config::is_transient_session_id;
use crate::agent::internal_prompts::{
    self, PROMPT_MEMORY_GUIDE, PROMPT_MEMORY_GUIDE_EMPTY_NOTE, PROMPT_MEMORY_GUIDE_RESEND,
    PROMPT_SESSION_PINNED, PROMPT_SESSION_PINNED_RESEND,
};
use crate::memory_files::MemoryLayer;
use crate::memory_settings::{InjectLogEntry, MemorySettings};

const STATES_FILE: &str = "memory-sessions.json";

// ---- 占位符（文档 02 页首清单；`session-pinned.md` 的条目清单占位符由本模块约定）----
const PH_GLOBAL_OVERVIEW: &str = "{{global_overview}}";
const PH_PROJECT_NAME: &str = "{{project_name}}";
const PH_PROJECT_OVERVIEW: &str = "{{project_overview}}";
const PH_GLOBAL_ROOT: &str = "{{global_root}}";
const PH_PROJECT_ROOT: &str = "{{project_root}}";
const PH_INSTRUCTIONS: &str = "{{instructions}}";
const PH_PINNED_ITEMS: &str = "{{pinned_items}}";

// ---- `memory-guide.md` 的裁剪片段标记：`{{#overview}}…{{/overview}}` 包住的文字
// 只对「有记忆」成立。有记忆的形态原样保留（只去标记）；「无记忆只有指令」
// 形态整段去掉，整行只剩这种片段的（「本块已附各层概览」）随之消失 ----
const OVERVIEW_OPEN: &str = "{{#overview}}";
const OVERVIEW_CLOSE: &str = "{{/overview}}";
// ---- 同一个文件的「这一层还空着」片段：`{{#global_empty}}…{{/global_empty}}`、
// `{{#project_empty}}…{{/project_empty}}` 包住的文字只对「另一层有记忆、这一层还没有」
// 成立。这一层的行和它的根目录照样要给：不给的话，agent 手里只有另一层的路径，
// 这一层的第一条记忆永远建不出来 ----
const SPAN_GLOBAL_EMPTY: &str = "global_empty";
const SPAN_PROJECT_EMPTY: &str = "project_empty";

/// 水位来源标记（注入记录 `water_source` 列）：取自 usage_store 的用量行。
pub const WATER_SOURCE_USAGE: &str = "usage";
/// 水位来源标记：该会话没有用量行（非内置智能体的会话），降级为仅首轮。
pub const WATER_SOURCE_UNAVAILABLE: &str = "unavailable";

// ---------------------------------------------------------------------------
// 每会话注入状态
// ---------------------------------------------------------------------------

/// 一个会话的注入进度。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default)]
pub struct SessionInjectState {
    /// 记忆引导块是否已在该会话注入过（首轮已发）。
    pub first_done: bool,
    /// 上次看到的压缩次数；比它大 = 发生过新的压缩。
    pub seen_compactions: u64,
    /// 本压缩周期内「过线补发」已发生时的压缩次数（同周期去重）。
    pub cycle_injected: Option<u64>,
    /// 钉住清单在上次携带之后变过（增 / 改 / 删且仍有条目）。
    pub pinned_dirty: bool,
    /// 同 `cycle_injected`，对话记忆块用。
    pub pinned_cycle_injected: Option<u64>,
    /// 主会话的记忆集合里已经注入过的项目（v0.10.3 需求12 批次03）：下一句只补集合里还没注入过
    /// 的新加入项目；过线 / 压缩后的那一笔发全集合。普通会话恒空（它只有一个项目层，随首轮注入）。
    pub projects_injected: Vec<String>,
}

static STATES_MUTEX: Mutex<()> = Mutex::new(());

fn states_path() -> PathBuf {
    crate::agent::manifest::hub_home().join(STATES_FILE)
}

/// 状态文件的读-改-写互斥。中毒强制恢复。
fn states_lock() -> MutexGuard<'static, ()> {
    STATES_MUTEX.lock().unwrap_or_else(|e| e.into_inner())
}

/// 临时会话号的状态暂存区（不落盘；见模块头）。调用方须已持 `states_lock`
/// （锁序恒为 STATES_MUTEX → 暂存区）。
fn transient_states() -> MutexGuard<'static, HashMap<String, SessionInjectState>> {
    static OVERLAY: OnceLock<Mutex<HashMap<String, SessionInjectState>>> = OnceLock::new();
    OVERLAY
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// 只读磁盘上的状态（缺失 / 损坏 → 空表）。
fn read_states_disk() -> HashMap<String, SessionInjectState> {
    let Ok(text) = std::fs::read_to_string(states_path()) else {
        return HashMap::new();
    };
    serde_json::from_str(&text).unwrap_or_else(|e| {
        log::warn!("[memory-inject] {STATES_FILE} 解析失败（{e}），按空表处理");
        HashMap::new()
    })
}

/// 磁盘 ∪ 暂存区（暂存区优先）。
fn merged_states() -> HashMap<String, SessionInjectState> {
    let mut map = read_states_disk();
    for (key, state) in transient_states().iter() {
        map.insert(key.clone(), state.clone());
    }
    map
}

/// 落盘：真实会话号写文件，临时会话号进暂存区；全默认状态不写。
fn persist_states(map: &HashMap<String, SessionInjectState>) -> Result<(), String> {
    let mut transient = HashMap::new();
    let mut disk: BTreeMap<&String, &SessionInjectState> = BTreeMap::new();
    for (key, state) in map {
        if is_transient_session_id(key) {
            transient.insert(key.clone(), state.clone());
        } else if *state != SessionInjectState::default() {
            disk.insert(key, state);
        }
    }
    *transient_states() = transient;
    let path = states_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建数据目录失败：{e}"))?;
    }
    let text = serde_json::to_string_pretty(&disk).map_err(|e| e.to_string())?;
    crate::util::atomic_write(&path, text.as_bytes())
        .map_err(|e| format!("写入 {STATES_FILE} 失败：{e}"))
}

/// 锁内完成「读 → 改 → 写」整体（并发修改不丢更新）。
fn modify_states(f: impl FnOnce(&mut HashMap<String, SessionInjectState>)) -> Result<(), String> {
    let _guard = states_lock();
    let mut map = merged_states();
    f(&mut map);
    persist_states(&map)
}

/// 读全部会话状态（磁盘 ∪ 临时号暂存区）。缺失 / 损坏 → 空表。
pub fn load_states() -> Result<HashMap<String, SessionInjectState>, String> {
    let _guard = states_lock();
    Ok(merged_states())
}

/// 写回全部会话状态。临时会话号（`pending-` / `new_session_`）**不落盘**——
/// 由进程内暂存区承接，`load_states` 仍能读回。
///
/// 发送入口不走这条（它用 [`apply_plan_for_session`] 在锁内只改自己那一个会话，
/// 不覆盖别的会话这期间的更新）；本条留给「`load_states` → 改 → 写回」的调用方，
/// 目前只有单测在用。
#[allow(dead_code)]
pub fn save_states(map: &HashMap<String, SessionInjectState>) -> Result<(), String> {
    let _guard = states_lock();
    persist_states(map)
}

/// 会话号迁移（首轮以临时号发送 → 解析出真实号，在 id 解析回调里调用；与
/// `migrate_session_tools` 同一挂载点）：临时号下的注入进度搬到真实号下续记。
/// 真实号已有状态时合并（首轮标记取或、压缩次数取大、周期标记跟大者）。
/// `from == to` 或 `from` 无状态时无操作；失败只记日志（迁移是尽力而为，最坏
/// 结果是该会话多注入一次首轮）。
pub fn migrate_session_state(from: &str, to: &str) {
    if from == to || from.trim().is_empty() || to.trim().is_empty() {
        return;
    }
    let result = modify_states(|map| {
        if let Some(moved) = map.remove(from) {
            merge_state(map.entry(to.to_string()).or_default(), moved);
        }
    });
    if let Err(e) = result {
        log::warn!("[memory-inject] 会话注入状态迁移失败 {from} → {to}：{e}");
    }
}

/// 会话删除时清对应键（M-g）。失败只记日志。
pub fn remove_session_state(session_id: &str) {
    if session_id.trim().is_empty() {
        return;
    }
    let result = modify_states(|map| {
        map.remove(session_id);
    });
    if let Err(e) = result {
        log::warn!("[memory-inject] 清理会话注入状态失败 {session_id}：{e}");
    }
}

/// 钉住清单变了：给该会话置脏标记，下一条消息起携带对话记忆块。
pub fn mark_pinned_dirty(session_id: &str) {
    if session_id.trim().is_empty() {
        return;
    }
    let result = modify_states(|map| {
        map.entry(session_id.to_string()).or_default().pinned_dirty = true;
    });
    if let Err(e) = result {
        log::warn!("[memory-inject] 置钉住脏标记失败 {session_id}：{e}");
    }
}

/// 把一次判定结果写回该会话的状态并在锁内落盘（与 `modify_states` 同一把锁）。
/// 给发送入口用：判定基于一份状态快照，写回时若整表覆盖会丢掉这期间别的会话
/// 的更新；这里在锁内重读整表、只对这一个会话套用 `apply_plan`（纯函数，
/// 结果只取决于当前状态、计划与水位），其余会话的状态原样保留。
/// 空 / 临时会话号：临时号照常进暂存区（见模块头），空号无操作。
/// 不带集合的写回（单测用；发送路径走 [`apply_plan_for_session_with_projects`]）。
#[cfg(test)]
pub fn apply_plan_for_session(
    session_id: &str,
    plan: &InjectPlan,
    water: &WaterInfo,
) -> Result<(), String> {
    apply_plan_for_session_with_projects(session_id, plan, water, &[])
}

/// 同 [`apply_plan_for_session`]，并把这一笔真正带了的记忆项目记进「已注入过的项目」（主会话的
/// 记忆集合，v0.10.3 需求12 批次03）：下一句只补集合里还没注入过的。空列表 = 普通会话，不动。
pub fn apply_plan_for_session_with_projects(
    session_id: &str,
    plan: &InjectPlan,
    water: &WaterInfo,
    memory_projects: &[String],
) -> Result<(), String> {
    if session_id.trim().is_empty() {
        return Ok(());
    }
    modify_states(|map| {
        let state = map.entry(session_id.to_string()).or_default();
        apply_plan(state, plan, water);
        for path in memory_projects {
            if !state.projects_injected.contains(path) {
                state.projects_injected.push(path.clone());
            }
        }
    })
}

fn merge_state(target: &mut SessionInjectState, moved: SessionInjectState) {
    target.first_done |= moved.first_done;
    target.pinned_dirty |= moved.pinned_dirty;
    if moved.seen_compactions > target.seen_compactions {
        target.seen_compactions = moved.seen_compactions;
        target.cycle_injected = moved.cycle_injected;
        target.pinned_cycle_injected = moved.pinned_cycle_injected;
    }
    for path in moved.projects_injected {
        if !target.projects_injected.contains(&path) {
            target.projects_injected.push(path);
        }
    }
}

// ---------------------------------------------------------------------------
// 三时机判定（纯函数）
// ---------------------------------------------------------------------------

/// 注入时机。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Timing {
    /// 记忆引导块：会话首轮；对话记忆块：钉住清单变动后的首次携带。
    First,
    /// 水位过线补发（本压缩周期内只一次）。
    Threshold,
    /// 上下文压缩后的第一条消息。
    PostCompaction,
    /// 主会话的记忆集合里新加入了项目（v0.10.3 需求12 批次03）：下一句只补新加入的那几个项目的
    /// 记忆，不动全局层、不重发指令。只有主会话那一条路会给出，`plan()` 不产它。
    Incremental,
}

impl Timing {
    /// 注入记录 `timing` 字段的取值。
    pub fn as_str(self) -> &'static str {
        match self {
            Timing::First => "first",
            Timing::Threshold => "threshold",
            Timing::PostCompaction => "post_compaction",
            Timing::Incremental => "incremental",
        }
    }

    /// 补发形态（块首加状态行）：过线与压缩后；首轮、新项目补充不带。
    pub fn is_resend(self) -> bool {
        matches!(self, Timing::Threshold | Timing::PostCompaction)
    }
}

/// 注入记录 `memory_mode` 的取值：这一笔的记忆引导块带的是主会话记忆集合的全集合（首轮 / 过线 /
/// 压缩后）还是只补新加入的项目（v0.10.3 需求12 批次03）。普通会话不写这个字段。
pub const MEMORY_MODE_FULL: &str = "full";
/// 同上：只补新加入的项目。
pub const MEMORY_MODE_INCREMENTAL: &str = "incremental";

/// 水位数据：上下文已用百分比与压缩次数，取自 usage_store 该会话最近一行。
/// 智能体没有用量行时 `used_percent` 为 None（降级为仅首轮）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WaterInfo {
    pub used_percent: Option<u32>,
    pub compactions: u64,
}

/// 一次发送的判定结果：两块各自要不要带、以什么时机带。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct InjectPlan {
    pub memory: Option<Timing>,
    pub pinned: Option<Timing>,
}

/// M-i 判定（纯函数，不读盘）。`has_pinned` = 该会话当前钉住清单非空。
///
/// 记忆引导：①从未注入 → 首轮；②压缩次数前进 → 压缩后；③阈值模式且水位 ≥
/// 阈值且本压缩周期未补过 → 过线。`first_only` 模式与水位不可用的会话只有 ①。
/// 对话记忆：无首轮——①脏 → 带；②压缩后 → 带；③过线且本周期未带过 → 带。
pub fn plan(
    state: &SessionInjectState,
    water: &WaterInfo,
    settings: &MemorySettings,
    has_pinned: bool,
) -> InjectPlan {
    let threshold_mode = settings.is_threshold_mode();
    let cycle_advanced = water.compactions > state.seen_compactions;
    // 本周期尚未补发过：标记为空，或标记记的是更早的周期
    let over_threshold = |last: Option<u64>| {
        threshold_mode
            && water
                .used_percent
                .is_some_and(|used| used >= settings.inject_threshold_percent)
            && last != Some(water.compactions)
    };
    let memory = if !state.first_done {
        Some(Timing::First)
    } else if threshold_mode && cycle_advanced {
        Some(Timing::PostCompaction)
    } else if over_threshold(state.cycle_injected) {
        Some(Timing::Threshold)
    } else {
        None
    };
    let pinned = if !has_pinned {
        None
    } else if state.pinned_dirty {
        Some(Timing::First)
    } else if threshold_mode && cycle_advanced {
        Some(Timing::PostCompaction)
    } else if over_threshold(state.pinned_cycle_injected) {
        Some(Timing::Threshold)
    } else {
        None
    };
    InjectPlan { memory, pinned }
}

/// 把一次判定结果写回状态（纯函数）。每次 `plan` 之后都要调用一次——**不论本轮
/// 是否真的注入了块**：压缩次数前进时「本周期已补发」标记随旧周期作废，这一步
/// 与是否注入无关，漏调会让压缩后补发反复触发。
pub fn apply_plan(state: &mut SessionInjectState, plan: &InjectPlan, water: &WaterInfo) {
    if water.compactions > state.seen_compactions {
        state.seen_compactions = water.compactions;
        state.cycle_injected = None;
        state.pinned_cycle_injected = None;
    }
    match plan.memory {
        Some(Timing::Threshold) => {
            state.first_done = true;
            state.cycle_injected = Some(water.compactions);
        }
        Some(_) => state.first_done = true,
        None => {}
    }
    match plan.pinned {
        Some(Timing::Threshold) => {
            state.pinned_dirty = false;
            state.pinned_cycle_injected = Some(water.compactions);
        }
        Some(_) => state.pinned_dirty = false,
        None => {}
    }
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------

/// 渲染结果。`text` 为标记内正文（不含标记、首尾无空行），注入方用
/// internal_prompts 的标记常量包住；其余字段直接对应注入记录
/// （memory_settings::InjectLogEntry）的各列。
#[derive(Clone, Debug)]
pub struct Rendered {
    pub text: String,
    pub timing: Timing,
    pub block_chars: usize,
    /// 记忆引导块：块内记忆条目 `全局 · 文件名 · 摘要` / `项目 · 文件名 · 摘要`
    /// （与注入记录 `entries` 同格式）。对话记忆块：各条摘要。
    pub entries: Vec<String>,
    /// 块内「用户指令」段的字符数；没有该段为 0。
    pub instructions_chars: usize,
    /// 对话记忆块的条目数；记忆引导块恒 0。
    pub pinned_count: usize,
}

/// 对话记忆块的一条（由调用方从 session_pinned 的清单映射而来——本模块不读
/// 那个文件，渲染保持纯函数）。
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct PinnedItemView {
    pub summary: String,
    pub content: String,
}

/// 取登记话术的正文（登记处单源，见 `internal_prompts::prompt_body`；归一——
/// 去尾部空白、CRLF → LF——由登记处做）。未登记只可能是开发期改坏登记表，
/// 守卫测试兜着；渲染方按「这块不注入」降级并记日志，不 panic。
fn template_text(id: &str) -> Option<String> {
    match internal_prompts::prompt_body(id) {
        Some(body) => Some(body),
        None => {
            log::warn!("[memory-inject] 话术未登记：{id}");
            None
        }
    }
}

/// 补发状态行（块首）。话术未登记 → 空串（块照常注入，只少一句说明）。
fn resend_line(id: &str) -> String {
    template_text(id).unwrap_or_default()
}

/// 记忆引导块里的一个项目层（v0.10.3 需求12 批次03：主会话的记忆集合可能带几个项目层）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProjectMemoryView {
    /// 项目名（项目根目录名，话术里「「{{project_name}}」项目记忆」）。
    pub name: String,
    /// 项目层 overview.md 的正文（已读好；空 = 这一层还没有记忆）。
    pub overview: String,
    /// 项目层记忆根目录（`<项目>/.jishu-hub/memory`）。
    pub root: String,
}

/// 单项目层的记忆引导块（普通会话；主会话集合里只有一个项目时同此）。见 [`render_memory_guide_layers`]。
/// 发送路径现在直接走多层形态；这一层只给既有单测用。
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub fn render_memory_guide(
    timing: Timing,
    global_overview: &str,
    global_root: &str,
    project_name: &str,
    project_overview: &str,
    project_root: &str,
    instructions: &str,
    instructions_enabled: bool,
) -> Option<Rendered> {
    render_memory_guide_layers(
        timing,
        global_overview,
        global_root,
        &[ProjectMemoryView {
            name: project_name.to_string(),
            overview: project_overview.to_string(),
            root: project_root.to_string(),
        }],
        true,
        instructions,
        instructions_enabled,
    )
}

/// 拼装记忆引导块的标记内正文（四种裁剪形态，按传入的数据自动选）：
/// - **全量**：两层概览都有 + 指令开 → 话术全文，占位符填好。
/// - **只有一层有记忆**：空着的那一层的概览行照画，概览处换成「（还没有）」；使用规则第 1 条
///   两个根目录都给——agent 手里得有空着那一层的路径，点名了当前项目的记忆才落得进项目层。
/// - **无记忆只有指令**：两层都空 → 开头声明 + 「如何使用记忆」小节（一行说明
///   → 使用规则五条：第 1 条去掉只对概览成立的片段、两个根都给——新建的记忆
///   要落在哪）+ 用户指令段。
/// - **无指令**：指令关闭或为空 → 去掉「用户指令」段。
///
/// `Timing::Threshold` / `PostCompaction` 为补发形态：块首加一行状态说明。
/// 两层都空且指令段也拿不出来 → `None`（没什么可说的，调用方不注入）；话术
/// 未登记同样 `None`。
/// [`render_memory_guide`] 的多层形态（v0.10.3 需求12 批次03）：`projects` 是块里的项目层——主会话的
/// 记忆集合可能带几个，项目那一行按项目逐行画、根目录逐个列（几个项目时写明「项目根「名」：路径」）；
/// `show_global` 为假时不画全局层（只补新加入的项目那一笔：全局层在首轮 / 全集合那一笔里已经给过）。
/// 条目标签：只带一个项目层时是「项目」（与从前逐字相同），带几个时是「项目 <项目名>」——分得清
/// 哪条是哪个项目的。
pub fn render_memory_guide_layers(
    timing: Timing,
    global_overview: &str,
    global_root: &str,
    projects: &[ProjectMemoryView],
    show_global: bool,
    instructions: &str,
    instructions_enabled: bool,
) -> Option<Rendered> {
    let global_overview = global_overview.trim();
    let instructions = instructions.trim();
    let projects: Vec<ProjectMemoryView> = projects
        .iter()
        .map(|p| ProjectMemoryView {
            name: p.name.trim().to_string(),
            overview: p.overview.trim().to_string(),
            root: p.root.trim().to_string(),
        })
        .collect();
    let has_global = show_global && !global_overview.is_empty();
    let has_project = projects.iter().any(|p| !p.overview.is_empty());
    let has_memory = has_global || has_project;
    let show_instructions = instructions_enabled && !instructions.is_empty();
    if !has_memory && !show_instructions {
        return None;
    }
    let template = template_text(PROMPT_MEMORY_GUIDE.id)?;
    let (memory_part, instructions_part) = split_instructions_section(&template);
    let mut out = String::new();
    if timing.is_resend() {
        let line = resend_line(PROMPT_MEMORY_GUIDE_RESEND.id);
        if !line.is_empty() {
            out.push_str(&line);
            out.push('\n');
        }
    }
    // 无记忆只有指令：保留开头声明（防 agent 把指令当成用户刚说的话），不硬塞
    // 空的概览段；说明行取自话术文件（未登记 → 空行也不留）。
    let no_memory_note = (!has_memory)
        .then(|| template_text(PROMPT_MEMORY_GUIDE_EMPTY_NOTE.id))
        .flatten();
    // 四种形态里两层的根目录都给：有记忆的形态 agent 要知道往哪写、空着的那一层也要能建第一条；
    // 「无记忆只有指令」的形态靠说明行那一句带出来。
    let give_roots = has_memory || no_memory_note.is_some();
    out.push_str(&render_memory_section(
        &memory_part,
        has_global,
        has_project,
        global_overview,
        &projects,
        show_global,
        give_roots.then_some(global_root),
        give_roots,
        no_memory_note.as_deref(),
    ));
    if show_instructions {
        out.push_str("\n\n");
        out.push_str(&fill_instructions(&instructions_part, instructions));
    }
    let text = out.trim().to_string();
    let multi = projects.len() > 1;
    let mut entries = overview_entries("全局", global_overview);
    for project in &projects {
        let label = if multi {
            format!("项目 {}", project.name)
        } else {
            "项目".to_string()
        };
        entries.extend(overview_entries(&label, &project.overview));
    }
    Some(Rendered {
        block_chars: text.chars().count(),
        entries,
        instructions_chars: if show_instructions {
            instructions.chars().count()
        } else {
            0
        },
        pinned_count: 0,
        timing,
        text,
    })
}

/// 拼装对话记忆块的标记内正文：话术全文 + 编号条目（全文携带）。条目格式
/// `N. 内容`；摘要不是内容首行的前缀时先给一行摘要 `N. 摘要` 再接全文。
/// `Timing::First` = 钉住变动后的首次携带（无状态行）；`Threshold` /
/// `PostCompaction` 为补发（块首状态行）。没有条目 / 话术未登记 → `None`。
pub fn render_session_pinned(timing: Timing, items: &[PinnedItemView]) -> Option<Rendered> {
    if items.is_empty() {
        return None;
    }
    let template = template_text(PROMPT_SESSION_PINNED.id)?;
    let mut out = String::new();
    if timing.is_resend() {
        let line = resend_line(PROMPT_SESSION_PINNED_RESEND.id);
        if !line.is_empty() {
            out.push_str(&line);
            out.push('\n');
        }
    }
    let numbered: Vec<String> = items
        .iter()
        .enumerate()
        .map(|(i, item)| format_pinned_entry(i + 1, item))
        .collect();
    out.push_str(&template.replace(PH_PINNED_ITEMS, &numbered.join("\n\n")));
    let text = out.trim().to_string();
    Some(Rendered {
        block_chars: text.chars().count(),
        entries: items
            .iter()
            .map(|i| i.summary.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect(),
        instructions_chars: 0,
        pinned_count: items.len(),
        timing,
        text,
    })
}

fn format_pinned_entry(index: usize, item: &PinnedItemView) -> String {
    let content = item.content.trim();
    let summary = item.summary.trim();
    let summary_echoes_content = summary.is_empty()
        || content
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .is_some_and(|first| first.starts_with(summary));
    // 摘要就是正文首行（自动摘要的常态）时不重复一遍。
    match summary_echoes_content {
        true => format!("{index}. {content}"),
        false => format!("{index}. {summary}\n{content}"),
    }
}

/// 把话术切成「记忆部分」与「用户指令小节」（占位符上方的二级标题起至末尾）。
fn split_instructions_section(template: &str) -> (String, String) {
    let lines: Vec<&str> = template.lines().collect();
    let Some(placeholder) = lines.iter().position(|l| l.contains(PH_INSTRUCTIONS)) else {
        return (template.to_string(), String::new());
    };
    let heading = lines[..placeholder]
        .iter()
        .rposition(|l| l.starts_with("## "))
        .unwrap_or(placeholder);
    (
        lines[..heading].join("\n").trim_end().to_string(),
        lines[heading..].join("\n").trim_end().to_string(),
    )
}

/// 记忆部分逐行处理。有记忆的形态（含一层还空着）：空层的概览行照画，概览处由话术里的行内片段
/// `{{#global_empty}}` / `{{#project_empty}}` 换成「（还没有）」，两个根目录都给；「无记忆只有指令」
/// 的形态（`no_memory_note` 为 `Some`）：话术里 `{{#overview}}…{{/overview}}` 的片段整段去掉，整行只剩
/// 这种片段的连行去掉，说明行接在使用规则之后（话术原文「可按上述规则创建」指代上方规则）；段落之间
/// 收拢成至多一个空行。其余行原样保留——话术一个字不改。
///
/// 多个项目层（v0.10.3 需求12 批次03）：项目那一行按 `projects` 逐行画，每行各自裁「（还没有）」；
/// `show_global` 为假（只补新加入的项目那一笔）时全局那一行整行不画。
#[allow(clippy::too_many_arguments)]
fn render_memory_section(
    memory_part: &str,
    has_global: bool,
    has_project: bool,
    global_overview: &str,
    projects: &[ProjectMemoryView],
    show_global: bool,
    global_root: Option<&str>,
    give_project_roots: bool,
    no_memory_note: Option<&str>,
) -> String {
    let no_memory = no_memory_note.is_some();
    let mut out: Vec<String> = Vec::new();
    for raw_line in memory_part.lines() {
        let line = match no_memory {
            true => remove_overview_spans(raw_line),
            false => keep_overview_spans(raw_line),
        };
        if no_memory && !raw_line.trim().is_empty() && line.trim().is_empty() {
            continue;
        }
        // 一层还空着、另一层有记忆：空的那一行照画，概览处换成「（还没有）」，
        // 根目录也照给（agent 往哪写由它按规则挑，两层的路径都得看得到）。
        let show_empty_layers = !no_memory;
        if line.contains(PH_GLOBAL_OVERVIEW) {
            // 只补新加入的项目那一笔不画全局层（批次03）：全局层在首轮 / 全集合那一笔里已经给过。
            if !show_global || (!has_global && !show_empty_layers) {
                continue;
            }
            let rendered = line.replace(
                PH_GLOBAL_OVERVIEW,
                if has_global { global_overview } else { "" },
            );
            out.push(clip_span(
                &rendered,
                SPAN_GLOBAL_EMPTY,
                show_empty_layers && !has_global,
            ));
            continue;
        }
        if line.contains(PH_PROJECT_OVERVIEW) {
            if !has_project && !show_empty_layers {
                continue;
            }
            // 项目那一行按项目逐行画（主会话的记忆集合可能带几个项目层），每行各自裁「（还没有）」。
            for project in projects {
                let has_this = !project.overview.is_empty();
                let rendered = line
                    .replace(
                        PH_PROJECT_OVERVIEW,
                        if has_this {
                            project.overview.as_str()
                        } else {
                            ""
                        },
                    )
                    .replace(PH_PROJECT_NAME, &project.name);
                out.push(clip_span(
                    &rendered,
                    SPAN_PROJECT_EMPTY,
                    show_empty_layers && !has_this,
                ));
            }
            continue;
        }
        if line.contains(PH_GLOBAL_ROOT) || line.contains(PH_PROJECT_ROOT) {
            let roots: Vec<Option<&str>> = projects
                .iter()
                .map(|p| give_project_roots.then_some(p.root.as_str()))
                .collect();
            out.push(replace_roots_clause(&line, global_root, projects, &roots));
            continue;
        }
        let rendered = clip_span(&line, SPAN_GLOBAL_EMPTY, show_empty_layers && !has_global);
        out.push(clip_span(
            &rendered,
            SPAN_PROJECT_EMPTY,
            show_empty_layers && !has_project,
        ));
    }
    if let Some(note) = no_memory_note {
        out.push(String::new());
        out.push(note.to_string());
    }
    if no_memory {
        join_paragraphs(&out)
    } else {
        out.join("\n").trim_end().to_string()
    }
}

/// 行内的裁剪片段 `{{{name}}}…{{/{name}}}`：成立就只留内容（去标记），不成立整段去掉
/// （连同标记）。未闭合的片段（话术被改坏）去掉到行尾，保守处理。
///
/// 和指挥台那一份跨段裁剪（`command_center::prompt_render::clip_section`）是**两套语义**：
/// 标记写法相同，这里只在单行内裁、不处理换行归属——记忆引导的话术按行渲染，别照
/// 跨段那一套的换行规则写。
fn clip_span(line: &str, name: &str, holds: bool) -> String {
    let open = format!("{{{{#{name}}}}}");
    let close = format!("{{{{/{name}}}}}");
    let mut out = String::new();
    let mut rest = line;
    while let Some(start) = rest.find(&open) {
        out.push_str(&rest[..start]);
        let after_open = &rest[start + open.len()..];
        match after_open.find(&close) {
            Some(end) => {
                if holds {
                    out.push_str(&after_open[..end]);
                }
                rest = &after_open[end + close.len()..];
            }
            None => return out,
        }
    }
    out.push_str(rest);
    out
}

/// 去掉行内全部 `{{#overview}}…{{/overview}}` 片段（连同标记）。未闭合的片段
/// （话术被改坏）去掉到行尾，保守处理。
fn remove_overview_spans(line: &str) -> String {
    clip_span(line, "overview", false)
}

/// 片段原样保留，只去标记。
fn keep_overview_spans(line: &str) -> String {
    line.replace(OVERVIEW_OPEN, "").replace(OVERVIEW_CLOSE, "")
}

/// 逐行重排：段落之间至多一个空行（整行被去掉后留下的连续空行在此收拢），
/// 首尾不留空行。
fn join_paragraphs(lines: &[String]) -> String {
    let mut out: Vec<&str> = Vec::new();
    let mut blank_pending = false;
    for line in lines {
        if line.trim().is_empty() {
            blank_pending = true;
            continue;
        }
        if !out.is_empty() && blank_pending {
            out.push("");
        }
        blank_pending = false;
        out.push(line.as_str());
    }
    out.join("\n")
}

fn replace_roots_clause(
    line: &str,
    global_root: Option<&str>,
    projects: &[ProjectMemoryView],
    project_roots: &[Option<&str>],
) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(root) = global_root {
        parts.push(format!("全局根：{root}"));
    }
    // 几个项目层时写明哪个根是哪个项目的（批次03）；只有一个时与从前逐字相同。
    let named = project_roots.iter().flatten().count() > 1;
    for (project, root) in projects.iter().zip(project_roots) {
        if let Some(root) = root {
            parts.push(match named {
                true => format!("项目根「{}」：{root}", project.name),
                false => format!("项目根：{root}"),
            });
        }
    }
    let (global_at, project_at) = match (line.find(PH_GLOBAL_ROOT), line.find(PH_PROJECT_ROOT)) {
        (Some(g), Some(p)) if g < p => (g, p),
        // 话术被改写、两个占位符不同时在一行：退化为逐个替换，不留占位符。
        _ => {
            let roots = project_roots
                .iter()
                .flatten()
                .copied()
                .collect::<Vec<_>>()
                .join("，");
            return line
                .replace(PH_GLOBAL_ROOT, global_root.unwrap_or_default())
                .replace(PH_PROJECT_ROOT, &roots);
        }
    };
    let open = line[..global_at].rfind('（').unwrap_or(global_at);
    let after_project = project_at + PH_PROJECT_ROOT.len();
    let close = line[after_project..]
        .find('）')
        .map(|offset| after_project + offset + '）'.len_utf8())
        .unwrap_or(line.len());
    let clause = match parts.is_empty() {
        true => String::new(),
        false => format!("（{}）", parts.join("，")),
    };
    format!("{}{}{}", &line[..open], clause, &line[close..])
}

fn fill_instructions(instructions_part: &str, instructions: &str) -> String {
    match instructions_part.contains(PH_INSTRUCTIONS) {
        true => instructions_part.replace(PH_INSTRUCTIONS, instructions),
        // 话术被改写、占位符不在：至少把指令正文带上，不静默丢。
        false => instructions.to_string(),
    }
}

/// 概览文本 → 块内条目清单。每行 `文件 | 摘要 | 标签`（标签列可缺）→
/// `前缀 · 文件 · 摘要`；没有摘要列时只到文件名。
fn overview_entries(prefix: &str, overview: &str) -> Vec<String> {
    overview
        .lines()
        .filter_map(|line| {
            let mut cells = line.split('|');
            let file = cells.next()?.trim();
            if file.is_empty() {
                return None;
            }
            let summary = cells.next().unwrap_or_default().trim();
            Some(match summary.is_empty() {
                true => format!("{prefix} · {file}"),
                false => format!("{prefix} · {file} · {summary}"),
            })
        })
        .collect()
}

// ---------------------------------------------------------------------------
// 发送入口的后缀拼装（chat.rs::compose_tool_message 调用）
// ---------------------------------------------------------------------------

/// 用量行 → 水位数据（M-h）。`used_percent = 100 × (窗口总量 − 剩余) / 窗口总量`
/// 四舍五入；两个字段任一缺失或总量为 0 → None（水位源不可用，降级为仅首轮）。
/// 没有用量行 → None、压缩次数 0。
pub fn water_of_row(row: Option<&crate::usage_store::SessionUsageRow>) -> WaterInfo {
    let Some(row) = row else {
        return WaterInfo {
            used_percent: None,
            compactions: 0,
        };
    };
    let used_percent = match (row.context_remaining, row.context_window_total) {
        (Some(remaining), Some(total)) if total > 0 => {
            let used = total.saturating_sub(remaining);
            Some(
                ((used as f64) * 100.0 / (total as f64))
                    .round()
                    .clamp(0.0, 100.0) as u32,
            )
        }
        _ => None,
    };
    WaterInfo {
        used_percent,
        compactions: row.compactions,
    }
}

/// 发送前拼装记忆后缀：对话记忆块在前、记忆引导块在后（各自用标记对包住，
/// 与前面的消息之间空一行）。本条不需要注入、或没有任何可注入的内容 → 空串。
///
/// chat.rs 在每条用户消息发送前调用。**绝不阻塞发送**：读设置 / 概览 / 指令
/// 失败 → 记日志、返回空后缀，这一条不带记忆块，状态不动（下一条重试）。
/// 注入内容已定之后，写回状态或记注入记录失败只记日志——块照常注入，最坏
/// 结果是下一条多注入一次。
///
/// `memory_projects`（v0.10.3 需求12 批次02 反馈 / 批次03）：记忆的项目层按哪些项目取——主会话
/// （分派者会话）跑在 hub 自己的目录里、那一层永远空着，发送入口改按任务的**记忆集合**传进来
/// （范围所选 ∪ 步骤所在；哪一笔带集合里的哪几个在这里判：首轮 / 过线 / 压缩后发全集合，否则只补
/// 新加入的项目）；空 = 按 `project_path`（普通会话）。`project_path` 始终是会话自己的项目——记录的
/// `project_path`（设置页跳转依据）按它写，记忆项目不同时另记 `memory_project_path`（首个）、
/// `memory_projects`（这一笔带的全部）与 `memory_mode`（全集合 / 只补新加入的）。
pub fn compose_suffix(
    session_id: &str,
    project_path: &str,
    memory_projects: &[String],
    agent_id: &str,
) -> String {
    compose_suffix_with(
        session_id,
        project_path,
        memory_projects,
        agent_id,
        crate::usage_store::get_optional,
    )
}

/// [`compose_suffix`] 的本体，水位查询经参数注入（单测不碰真实用量库）。
fn compose_suffix_with(
    session_id: &str,
    project_path: &str,
    memory_projects: &[String],
    agent_id: &str,
    water_of: impl FnOnce(&str) -> Result<Option<crate::usage_store::SessionUsageRow>, String>,
) -> String {
    let water = match water_of(session_id) {
        Ok(row) => water_of_row(row.as_ref()),
        Err(e) => {
            log::warn!("[memory-inject] 读取会话用量失败，按无水位处理 {session_id}：{e}");
            WaterInfo {
                used_percent: None,
                compactions: 0,
            }
        }
    };
    match render_send(session_id, project_path, memory_projects, agent_id, &water) {
        Ok(Some(send)) => {
            if let Err(e) = apply_plan_for_session_with_projects(
                session_id,
                &send.plan,
                &water,
                &send.memory_projects,
            ) {
                log::warn!("[memory-inject] 写回会话注入状态失败 {session_id}：{e}");
            }
            if let Err(e) = crate::memory_settings::push_inject_log(&send.log_entry) {
                log::warn!("[memory-inject] 记注入记录失败 {session_id}：{e}");
            }
            // v0.10.3 需求12：同一笔进按会话存的追踪（面板「记忆追踪」与
            // 「按会话查」命令的数据源）；临时号先进暂存区，id 解析时迁移。
            if let Err(e) = crate::memory_settings::push_inject_trace(&send.log_entry) {
                log::warn!("[memory-inject] 记注入追踪失败 {session_id}：{e}");
            }
            // 时序锚点：每次注入的时间点、时机与条目数（不打正文，不打凭据）。
            log::info!(
                "[memory-inject] 注入已记 {session_id} 时机={} 条目={} 钉住={}",
                send.log_entry.timing,
                send.log_entry.entries.len(),
                send.log_entry.pinned_count
            );
            // 分支决策 / 关键数据（v0.10.3 需求12 批次02 反馈 / 批次03）：主会话的记忆取自任务涉及的
            // 项目、不是会话目录——写明这一笔带了集合里的哪几个、是全集合还是只补新加入的，真机排障时
            // 「这笔的项目层为什么不是会话项目 / 为什么少了几个」从这里对。
            if let Some(mode) = send.log_entry.memory_mode.as_deref() {
                log::info!(
                    "[memory-inject] 记忆集合 {} 个项目，{}：{}（会话 {session_id}）",
                    send.log_entry.memory_projects.len(),
                    mode,
                    send.log_entry.memory_projects.join(" | ")
                );
            }
            send.text
        }
        Ok(None) => String::new(),
        Err(e) => {
            log::warn!("[memory-inject] 记忆后缀拼装失败，本条消息不注入 {session_id}：{e}");
            String::new()
        }
    }
}

/// 一次发送拼装出的后缀：文本 + 要写回的状态 + 要记的注入记录。
struct SendSuffix {
    text: String,
    plan: InjectPlan,
    log_entry: InjectLogEntry,
    /// 这一笔记忆引导块真正带了的项目层（主会话的记忆集合里 carried 的那几个；普通会话就是它自己
    /// 的项目——不过普通会话不记进「已注入过的项目」，见 [`apply_plan_for_session_with_projects`]）。
    memory_projects: Vec<String>,
}

/// 这一笔记忆引导块带哪些项目层、怎么带（v0.10.3 需求12 批次03，主会话的记忆集合）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MemoryCarry {
    /// 不带记忆引导块（只有钉住块，或什么都不带）。
    None,
    /// 首轮 / 过线 / 压缩后：全集合——全局层 + 集合里全部项目 + 指令。
    Full(Timing),
    /// 集合里新加入了项目、这一句只补它们的记忆：不动全局层、不带指令（用户的规矩：只补充新加入的）。
    Incremental,
}

/// 判定 + 渲染（不落盘）。返回 `Ok(None)` = 这一条不需要注入。
///
/// 计划里排了、但实际没渲染出块的时机（记忆引导块「没什么可说」——两层记忆
/// 与指令都空）不计入写回：首轮留给第一条**有内容**的消息，否则新用户的第一轮
/// 会被一个空块消耗掉，之后建的第一条记忆要等水位过线才注入。
///
/// 主会话的记忆集合（`memory_projects` 非空；批次03）：首轮 / 过线 / 压缩后那一笔发**全集合**；
/// 判定没排、集合里有还没注入过的项目 → 这一句**只补新加入的**；没有新加入的不注入。
fn render_send(
    session_id: &str,
    project_path: &str,
    memory_projects: &[String],
    agent_id: &str,
    water: &WaterInfo,
) -> Result<Option<SendSuffix>, String> {
    let settings = crate::memory_settings::load()
        .map(|file| file.settings)
        .unwrap_or_default();
    let states = load_states()?;
    let state = states.get(session_id).cloned().unwrap_or_default();
    let pinned = crate::session_pinned::list(session_id);
    let plan = plan(&state, water, &settings, !pinned.is_empty());
    // 记忆的项目层按哪些项目取（v0.10.3 需求12 批次02 反馈 / 批次03）：主会话按记忆集合（发送入口
    // 传进来、非空），普通会话按会话项目。集合去空白、去重（同一项目带不带尾部斜杠算一个）。
    let lead_set: Option<Vec<String>> = (!memory_projects.is_empty()).then(|| {
        memory_projects
            .iter()
            .filter_map(|p| {
                let trimmed = p.trim();
                (!trimmed.is_empty()).then(|| trimmed.to_string())
            })
            .fold(Vec::new(), |mut acc, path| {
                let key = path.trim_end_matches(['/', '\\']).to_string();
                if !acc
                    .iter()
                    .any(|p: &String| p.trim_end_matches(['/', '\\']) == key)
                {
                    acc.push(path);
                }
                acc
            })
    });
    let memory_set: Vec<String> = lead_set
        .clone()
        .unwrap_or_else(|| vec![project_path.to_string()]);
    // 这一笔怎么带（见 [`MemoryCarry`]）。
    let carry = match plan.memory {
        Some(timing) => MemoryCarry::Full(timing),
        None if lead_set.is_some() => {
            let fresh: Vec<String> = memory_set
                .iter()
                .filter(|p| !state.projects_injected.contains(p))
                .cloned()
                .collect();
            if fresh.is_empty() {
                MemoryCarry::None
            } else {
                MemoryCarry::Incremental
            }
        }
        None => MemoryCarry::None,
    };
    let carried: Vec<String> = match &carry {
        MemoryCarry::None => Vec::new(),
        MemoryCarry::Full(_) => memory_set.clone(),
        MemoryCarry::Incremental => memory_set
            .iter()
            .filter(|p| !state.projects_injected.contains(p))
            .cloned()
            .collect(),
    };
    let show_global = matches!(carry, MemoryCarry::Full(_));
    let memory_mode = lead_set.as_ref().map(|_| match carry {
        MemoryCarry::Incremental => MEMORY_MODE_INCREMENTAL,
        _ => MEMORY_MODE_FULL,
    });

    let mut parts: Vec<String> = Vec::new();
    let mut block_chars = 0;
    let mut pinned_timing = None;
    let mut pinned_count = 0;
    if let Some(timing) = plan.pinned {
        let items: Vec<PinnedItemView> = pinned
            .iter()
            .map(|item| PinnedItemView {
                summary: item.summary.clone(),
                content: item.content.clone(),
            })
            .collect();
        if let Some(rendered) = render_session_pinned(timing, &items) {
            block_chars += rendered.block_chars;
            pinned_count = rendered.pinned_count;
            pinned_timing = Some(timing);
            parts.push(wrap_block(
                internal_prompts::SESSION_PINNED_OPEN,
                internal_prompts::SESSION_PINNED_CLOSE,
                &rendered.text,
            ));
        }
    }

    let mut memory: Option<Rendered> = None;
    if let Some(timing) = match carry {
        MemoryCarry::Full(timing) => Some(timing),
        MemoryCarry::Incremental => Some(Timing::Incremental),
        MemoryCarry::None => None,
    } {
        let global = MemoryLayer::global();
        // 只补新加入的项目时不碰全局层（不读、不画）；根目录照给——规则里「往哪写」要它。
        let global_overview = if show_global {
            crate::memory_files::overview_body(&global)?
        } else {
            String::new()
        };
        let global_root = global.root()?.to_string_lossy().to_string();
        let mut projects: Vec<ProjectMemoryView> = Vec::with_capacity(carried.len());
        for path in &carried {
            let layer = MemoryLayer::project(std::path::Path::new(path));
            // 项目名取自**项目根**（调用方传入的已解析路径），不是记忆层目录
            // `<项目>/.jishu-hub/memory` ——那是它的最后一段恒为 memory。
            projects.push(ProjectMemoryView {
                name: project_name_of(std::path::Path::new(path)),
                overview: crate::memory_files::overview_body(&layer)?,
                root: layer.root()?.to_string_lossy().to_string(),
            });
        }
        let instructions = if show_global {
            crate::memory_settings::instruction_read()?
        } else {
            String::new()
        };
        memory = render_memory_guide_layers(
            timing,
            &global_overview,
            &global_root,
            &projects,
            show_global,
            &instructions,
            settings.instructions_enabled,
        );
        if let Some(rendered) = &memory {
            block_chars += rendered.block_chars;
            parts.push(wrap_block(
                internal_prompts::MEMORY_GUIDE_OPEN,
                internal_prompts::MEMORY_GUIDE_CLOSE,
                &rendered.text,
            ));
        }
    }
    if parts.is_empty() {
        return Ok(None);
    }

    // 只写回真正注入了的块对应的时机。
    let applied = InjectPlan {
        memory: memory.as_ref().and(plan.memory),
        pinned: pinned_timing,
    };
    // 注入记录的时机以记忆引导块为准；只有钉住块时记钉住块的时机。
    let timing = memory.as_ref().map(|m| m.timing).or(pinned_timing);
    // 记录里的「带了的全部项目」只对主会话的记忆集合写（普通会话一层就是会话项目，与从前一样不写）。
    let memory_layers: Vec<String> = match (&memory, &lead_set) {
        (Some(_), Some(_)) => carried.clone(),
        _ => Vec::new(),
    };
    let log_entry = InjectLogEntry {
        at: chrono::Utc::now().timestamp_millis(),
        session_id: session_id.to_string(),
        // v0.10.3 需求12：项目根进记录——设置页「注入记录」表「点一下进那个会话」
        // 的跳转依据（旧记录没有这个字段，缺省 None，旧行只显示、跳不动）。
        project_path: Some(project_path.to_string()),
        // v0.10.3 需求12 批次02 反馈：记忆取自别的项目（主会话按任务项目取）时写明首个；普通会话 None。
        memory_project_path: lead_set
            .as_ref()
            .map(|_| memory_layers.first().cloned().unwrap_or_default())
            .filter(|first| !first.is_empty() && first != project_path),
        // v0.10.3 需求12 批次03：这一笔带了的全部项目层（主会话的记忆集合里 carried 的那几个）与
        // 带法（全集合 / 只补新加入的）；普通会话分别为空 / None。面板展开据此显示。
        memory_projects: memory_layers.clone(),
        memory_mode: memory_mode
            .filter(|_| !memory_layers.is_empty())
            .map(str::to_string),
        agent_id: agent_id.to_string(),
        timing: timing.map(Timing::as_str).unwrap_or_default().to_string(),
        water_percent: water.used_percent,
        water_source: if water.used_percent.is_some() {
            WATER_SOURCE_USAGE
        } else {
            WATER_SOURCE_UNAVAILABLE
        }
        .to_string(),
        block_chars,
        entries: memory
            .as_ref()
            .map(|m| m.entries.clone())
            .unwrap_or_default(),
        instructions_chars: memory.as_ref().map(|m| m.instructions_chars).unwrap_or(0),
        pinned_count,
    };
    Ok(Some(SendSuffix {
        text: parts.join(""),
        plan: applied,
        log_entry,
        memory_projects: memory_layers,
    }))
}

/// `"\n\n" + 起始标记 + 换行 + 正文 + 换行 + 闭合标记`：与前面的消息之间空一行。
fn wrap_block(open: &str, close: &str, inner: &str) -> String {
    format!("\n\n{open}\n{}\n{close}", inner.trim())
}

/// 项目名 = 项目根路径的最后一段（`D:/work/app` → `app`；结尾的 `.`、`/` 不算）。
/// 路径以 `..` 收尾或是盘符根，没有可当名字的段，用整个路径。
fn project_name_of(project_root: &std::path::Path) -> String {
    for component in project_root.components().rev() {
        match component {
            std::path::Component::Normal(name) => {
                return name.to_string_lossy().to_string();
            }
            std::path::Component::CurDir => continue,
            _ => break,
        }
    }
    project_root.to_string_lossy().to_string()
}

#[cfg(test)]
mod tests {
    use super::Timing::{First, PostCompaction, Threshold};
    use super::*;
    use crate::agent::internal_prompts::{
        MEMORY_GUIDE_CLOSE, MEMORY_GUIDE_OPEN, SESSION_PINNED_CLOSE, SESSION_PINNED_OPEN,
    };
    use crate::memory_settings::{MODE_FIRST_ONLY, MODE_THRESHOLD};

    const GLOBAL_ROOT: &str = "C:/hub/memory";
    const PROJECT_ROOT: &str = "D:/work/app/.jishu-hub/memory";
    const PROJECT_NAME: &str = "我的应用";
    const GLOBAL: &str = "a.md | 摘要A | 偏好\nb.md | 摘要B";
    const PROJECT: &str = "c.md | 摘要C";
    const INSTRUCTIONS: &str = "回答用中文";

    fn settings(mode: &str, threshold: u32) -> MemorySettings {
        MemorySettings {
            inject_mode: mode.to_string(),
            inject_threshold_percent: threshold,
            ..MemorySettings::default()
        }
    }

    fn water(used: Option<u32>, compactions: u64) -> WaterInfo {
        WaterInfo {
            used_percent: used,
            compactions,
        }
    }

    fn guide(
        timing: Timing,
        global: &str,
        project: &str,
        instructions: &str,
        enabled: bool,
    ) -> Option<Rendered> {
        render_memory_guide(
            timing,
            global,
            GLOBAL_ROOT,
            PROJECT_NAME,
            project,
            PROJECT_ROOT,
            instructions,
            enabled,
        )
    }

    fn memory_of(
        state: &SessionInjectState,
        water: &WaterInfo,
        settings: &MemorySettings,
    ) -> Option<Timing> {
        plan(state, water, settings, false).memory
    }

    fn pinned_of(
        state: &SessionInjectState,
        water: &WaterInfo,
        settings: &MemorySettings,
        has: bool,
    ) -> Option<Timing> {
        plan(state, water, settings, has).pinned
    }

    /// 一轮「判定 → 写回」的简写：返回 (计划, 写回后的状态)。
    fn turn(
        state: &SessionInjectState,
        water: &WaterInfo,
        settings: &MemorySettings,
        has_pinned: bool,
    ) -> (InjectPlan, SessionInjectState) {
        let plan = plan(state, water, settings, has_pinned);
        let mut next = state.clone();
        apply_plan(&mut next, &plan, water);
        (plan, next)
    }

    // ── 判定表（M-i）──

    #[test]
    fn plan_first_turn_is_first_regardless_of_water() {
        let s = settings(MODE_THRESHOLD, 50);
        for w in [water(Some(0), 0), water(Some(49), 0), water(None, 0)] {
            let p = plan(&SessionInjectState::default(), &w, &s, true);
            assert_eq!(p.memory, Some(Timing::First), "{w:?}");
            assert_eq!(
                p.pinned, None,
                "清单未变动、无新压缩、未过线：钉住块没有首轮 {w:?}"
            );
        }
        // 对话记忆没有「首轮」概念：同一条消息里水位已过线就按 ③ 带
        let p = plan(
            &SessionInjectState::default(),
            &water(Some(80), 0),
            &s,
            true,
        );
        assert_eq!(p.memory, Some(Timing::First));
        assert_eq!(p.pinned, Some(Timing::Threshold));
        // 会话里已有压缩史（功能上线前建的旧会话）：记忆块仍记作首轮；钉住块按 ② 判压缩后
        let p = plan(
            &SessionInjectState::default(),
            &water(Some(95), 3),
            &s,
            true,
        );
        assert_eq!(p.memory, Some(Timing::First));
        assert_eq!(p.pinned, Some(Timing::PostCompaction));
        // 首轮也把已存在的压缩次数记下，否则下一轮会误判「压缩后」
        let (p, next) = turn(
            &SessionInjectState::default(),
            &water(Some(10), 3),
            &s,
            false,
        );
        assert_eq!(p.memory, Some(Timing::First));
        assert_eq!(next.seen_compactions, 3);
        assert!(next.first_done);
        assert_eq!(memory_of(&next, &water(Some(10), 3), &s), None);
    }

    #[test]
    fn plan_second_turn_below_threshold_is_none() {
        let s = settings(MODE_THRESHOLD, 50);
        let state = SessionInjectState {
            first_done: true,
            ..SessionInjectState::default()
        };
        for used in [0, 1, 49] {
            assert_eq!(memory_of(&state, &water(Some(used), 0), &s), None);
        }
        assert_eq!(memory_of(&state, &water(None, 0), &s), None);
        let (p, next) = turn(&state, &water(Some(30), 0), &s, true);
        assert_eq!(p, InjectPlan::default());
        assert_eq!(next, state, "不注入的轮次不改状态");
    }

    #[test]
    fn plan_at_or_above_threshold_once_per_cycle() {
        let s = settings(MODE_THRESHOLD, 50);
        let state = SessionInjectState {
            first_done: true,
            ..SessionInjectState::default()
        };
        // 恰好等于阈值也算过线
        let (p, next) = turn(&state, &water(Some(50), 0), &s, false);
        assert_eq!(p.memory, Some(Timing::Threshold));
        assert_eq!(next.cycle_injected, Some(0));
        // 同一压缩周期内再过线 → 不再补
        assert_eq!(memory_of(&next, &water(Some(60), 0), &s), None);
        assert_eq!(memory_of(&next, &water(Some(89), 0), &s), None);
        // 水位回落再过线：仍是同一周期 → 不补
        assert_eq!(memory_of(&next, &water(Some(10), 0), &s), None);
        assert_eq!(memory_of(&next, &water(Some(70), 0), &s), None);
        // 阈值可配：阈值 70 时 60 不过线
        assert_eq!(
            memory_of(&state, &water(Some(60), 0), &settings(MODE_THRESHOLD, 70)),
            None
        );
        assert_eq!(
            memory_of(&state, &water(Some(60), 0), &settings(MODE_THRESHOLD, 10)),
            Some(Timing::Threshold)
        );
    }

    #[test]
    fn plan_compaction_advances_resends_and_resets_cycle() {
        let s = settings(MODE_THRESHOLD, 50);
        // 第一周期已经补发过
        let state = SessionInjectState {
            first_done: true,
            cycle_injected: Some(0),
            ..SessionInjectState::default()
        };
        assert_eq!(memory_of(&state, &water(Some(80), 0), &s), None);
        // 压缩次数前进 → 压缩后立即补一次（哪怕水位已回落到很低）
        let (p, next) = turn(&state, &water(Some(5), 1), &s, false);
        assert_eq!(p.memory, Some(Timing::PostCompaction));
        assert_eq!(next.seen_compactions, 1);
        assert_eq!(next.cycle_injected, None, "旧周期的「已补发」标记作废");
        // 新周期里过线 → 再补一次；之后同周期不再补
        let (p, next2) = turn(&next, &water(Some(55), 1), &s, false);
        assert_eq!(p.memory, Some(Timing::Threshold));
        assert_eq!(next2.cycle_injected, Some(1));
        assert_eq!(memory_of(&next2, &water(Some(88), 1), &s), None);
        // 没有新压缩 → 不再触发压缩后
        assert_eq!(memory_of(&next2, &water(Some(3), 1), &s), None);
        // 压缩跨了不止一次也算一次「压缩后」
        let (p, next3) = turn(&next2, &water(Some(2), 4), &s, false);
        assert_eq!(p.memory, Some(Timing::PostCompaction));
        assert_eq!(next3.seen_compactions, 4);
    }

    #[test]
    fn plan_first_only_mode_injects_only_first() {
        let s = settings(MODE_FIRST_ONLY, 50);
        let fresh = SessionInjectState::default();
        let (p, next) = turn(&fresh, &water(Some(95), 2), &s, true);
        assert_eq!(
            p,
            InjectPlan {
                memory: Some(Timing::First),
                pinned: None
            }
        );
        // 过线、压缩前进都不再补
        assert_eq!(memory_of(&next, &water(Some(95), 2), &s), None);
        assert_eq!(memory_of(&next, &water(Some(10), 5), &s), None);
        // 钉住块：只有清单变动才带
        let dirty = SessionInjectState {
            first_done: true,
            pinned_dirty: true,
            ..SessionInjectState::default()
        };
        assert_eq!(
            pinned_of(&dirty, &water(Some(0), 0), &s, true),
            Some(Timing::First)
        );
        assert_eq!(pinned_of(&dirty, &water(Some(0), 0), &s, false), None);
        let (_, clean) = turn(&dirty, &water(Some(0), 0), &s, true);
        assert!(!clean.pinned_dirty);
        assert_eq!(pinned_of(&clean, &water(Some(99), 9), &s, true), None);
    }

    #[test]
    fn plan_without_usage_data_only_first() {
        let s = settings(MODE_THRESHOLD, 50);
        let fresh = SessionInjectState::default();
        assert_eq!(memory_of(&fresh, &water(None, 0), &s), Some(Timing::First));
        let (_, next) = turn(&fresh, &water(None, 0), &s, false);
        assert_eq!(memory_of(&next, &water(None, 0), &s), None);
        // 没有水位就谈不上过线，即便阈值调到最低
        assert_eq!(
            memory_of(&next, &water(None, 0), &settings(MODE_THRESHOLD, 10)),
            None
        );
        // 压缩次数仍可用时照常判压缩后（水位缺失与压缩计数是两回事）
        assert_eq!(
            memory_of(&next, &water(None, 1), &s),
            Some(Timing::PostCompaction)
        );
    }

    #[test]
    fn plan_pinned_dirty_then_compaction_then_threshold() {
        let s = settings(MODE_THRESHOLD, 50);
        let clean = SessionInjectState::default();
        // 清单干净且在低位 → 不带
        assert_eq!(pinned_of(&clean, &water(Some(20), 0), &s, true), None);
        // 脏 → 带（时机记作 First：钉住变动后的首次携带），水位多低都带
        let (p, next) = turn(
            &SessionInjectState {
                pinned_dirty: true,
                ..SessionInjectState::default()
            },
            &water(Some(1), 0),
            &s,
            true,
        );
        assert_eq!(p.pinned, Some(Timing::First));
        assert!(!next.pinned_dirty);
        assert_eq!(next.pinned_cycle_injected, None);
        // 压缩后 → 带
        let (p, next) = turn(&next, &water(Some(5), 1), &s, true);
        assert_eq!(p.pinned, Some(Timing::PostCompaction));
        // 新周期过线 → 带一次；同周期不再带
        let (p, next) = turn(&next, &water(Some(50), 1), &s, true);
        assert_eq!(p.pinned, Some(Timing::Threshold));
        assert_eq!(next.pinned_cycle_injected, Some(1));
        assert_eq!(pinned_of(&next, &water(Some(85), 1), &s, true), None);
        // 脏标记与压缩前进同时出现：按顺序先命中「脏」；写回后周期标记照常作废
        let both = SessionInjectState {
            pinned_dirty: true,
            pinned_cycle_injected: Some(1),
            ..next.clone()
        };
        let (p, after) = turn(&both, &water(Some(3), 2), &s, true);
        assert_eq!(p.pinned, Some(Timing::First));
        assert_eq!(
            (
                after.seen_compactions,
                after.pinned_dirty,
                after.pinned_cycle_injected
            ),
            (2, false, None)
        );
    }

    #[test]
    fn plan_without_pinned_items_never_plans_pinned_block() {
        let s = settings(MODE_THRESHOLD, 10);
        let dirty = SessionInjectState {
            pinned_dirty: true,
            ..SessionInjectState::default()
        };
        for w in [water(Some(0), 0), water(Some(90), 0), water(Some(0), 7)] {
            assert_eq!(plan(&dirty, &w, &s, false).pinned, None, "{w:?}");
        }
    }

    #[test]
    fn apply_plan_updates_state() {
        let w = water(Some(60), 2);
        let mut state = SessionInjectState::default();
        apply_plan(
            &mut state,
            &InjectPlan {
                memory: Some(Timing::PostCompaction),
                pinned: Some(Timing::Threshold),
            },
            &w,
        );
        assert_eq!(
            state,
            SessionInjectState {
                first_done: true,
                seen_compactions: 2,
                cycle_injected: None, // 压缩后补发不占「过线」名额
                pinned_dirty: false,
                pinned_cycle_injected: Some(2),
                projects_injected: Vec::new(),
            }
        );
        // 周期标记记的是压缩次数：旧周期的标记不拦新周期
        state.cycle_injected = Some(1);
        assert_eq!(
            memory_of(&state, &w, &settings(MODE_THRESHOLD, 50)),
            Some(Timing::Threshold)
        );
        // 只前进压缩次数（没有任何注入）也要写回
        let mut state = SessionInjectState {
            first_done: true,
            cycle_injected: Some(1),
            pinned_cycle_injected: Some(1),
            seen_compactions: 1,
            ..SessionInjectState::default()
        };
        apply_plan(&mut state, &InjectPlan::default(), &w);
        assert_eq!(state.seen_compactions, 2);
        assert_eq!(
            (state.cycle_injected, state.pinned_cycle_injected),
            (None, None)
        );
        // 压缩次数没前进时不碰周期标记
        state.cycle_injected = Some(2);
        state.pinned_cycle_injected = Some(2);
        apply_plan(&mut state, &InjectPlan::default(), &water(Some(1), 1));
        assert_eq!(state.seen_compactions, 2);
        assert_eq!(
            (state.cycle_injected, state.pinned_cycle_injected),
            (Some(2), Some(2))
        );
        // Timing 的字符串形态与补发判定
        assert_eq!(
            (
                Timing::First.as_str(),
                Timing::Threshold.as_str(),
                Timing::PostCompaction.as_str()
            ),
            ("first", "threshold", "post_compaction")
        );
        assert!(
            !Timing::First.is_resend()
                && Timing::Threshold.is_resend()
                && Timing::PostCompaction.is_resend()
        );
    }

    // ── 话术文件对账 ──

    /// 话术正文的取用口径：经登记处按 id 取（与 include_str! 原文归一后同文）。
    fn guide_template() -> String {
        template_text(PROMPT_MEMORY_GUIDE.id).unwrap()
    }

    fn resend_line_of(prompt: &internal_prompts::VersionedPrompt) -> String {
        template_text(prompt.id).unwrap()
    }

    #[test]
    fn templates_are_inner_bodies_with_placeholders() {
        for (name, id) in [
            ("memory-guide", PROMPT_MEMORY_GUIDE.id),
            ("session-pinned", PROMPT_SESSION_PINNED.id),
        ] {
            let body = template_text(id).unwrap();
            assert!(!body.is_empty(), "{name}");
            assert!(!body.contains('\r'), "{name} 正文含 CR");
            assert!(
                !body.contains("<JISHU-"),
                "{name} 不得混入标记（标记单源在 internal_prompts）"
            );
            assert!(!body.contains("</JISHU-"), "{name} 不得混入标记");
            // 与登记常量同文（登记处 include_str! 是唯一的一份）
            assert_eq!(
                body,
                internal_prompts::registered_prompts()
                    .iter()
                    .find(|p| p.id == id)
                    .map(|p| p.body())
                    .unwrap(),
                "{name}"
            );
        }
        let guide = guide_template();
        for ph in [
            PH_GLOBAL_OVERVIEW,
            PH_PROJECT_NAME,
            PH_PROJECT_OVERVIEW,
            PH_GLOBAL_ROOT,
            PH_PROJECT_ROOT,
            PH_INSTRUCTIONS,
        ] {
            assert!(guide.contains(ph), "memory-guide.md 缺占位符 {ph}");
        }
        // 裁剪锚点（改了话术措辞要同步改渲染代码）
        assert!(guide.contains(
            "\n- 全局记忆：{{global_overview}}{{#global_empty}}（还没有）{{/global_empty}}\n"
        ));
        assert!(guide.contains("\n- 「{{project_name}}」项目记忆：{{project_overview}}{{#project_empty}}（还没有）{{/project_empty}}\n"));
        assert!(guide.contains("（全局根：{{global_root}}，项目根：{{project_root}}）"));
        assert!(guide.contains("\n## ") && guide.trim_end().ends_with(PH_INSTRUCTIONS));
        // 占位符各出现一次；裁剪片段标记成对出现
        let markers = [
            OVERVIEW_OPEN,
            OVERVIEW_CLOSE,
            "{{#global_empty}}",
            "{{/global_empty}}",
            "{{#project_empty}}",
            "{{/project_empty}}",
        ];
        let placeholders = guide.matches("{{").count()
            - markers
                .iter()
                .map(|m| guide.matches(m).count())
                .sum::<usize>();
        assert_eq!(placeholders, 6, "占位符各出现一次");
        for marker in markers.iter().skip(2) {
            assert_eq!(
                guide.matches(marker).count(),
                1,
                "「这一层还空着」的标记各出现一次：{marker}"
            );
        }
        assert_eq!(
            guide.matches(OVERVIEW_OPEN).count(),
            guide.matches(OVERVIEW_CLOSE).count(),
            "裁剪片段标记须成对"
        );
        assert!(guide.matches(OVERVIEW_OPEN).count() >= 3);
        // 说明行插在该部分第一个二级标题之后（指令小节的标题之前）
        let first_heading = guide.find("\n## ").unwrap();
        let second_heading = guide[first_heading + 1..]
            .find("\n## ")
            .map(|at| first_heading + 1 + at)
            .expect("话术有两个二级标题");
        assert!(first_heading < second_heading);
        assert!(guide[first_heading..].starts_with("\n## 如何使用记忆"));
        let pinned = template_text(PROMPT_SESSION_PINNED.id).unwrap();
        assert!(pinned.contains(PH_PINNED_ITEMS));
        assert_eq!(pinned.matches("{{").count(), 1);
        assert!(pinned.starts_with("# 重点上下文（用户从本对话钉入）"));
    }

    // ── 四种裁剪形态 ──

    #[test]
    fn render_full_form_is_template_with_placeholders_filled() {
        let r = guide(First, GLOBAL, PROJECT, INSTRUCTIONS, true).unwrap();
        // 全量形态 = 话术去掉裁剪片段标记后填好占位符
        let expected = keep_overview_spans(&guide_template())
            .replace(PH_GLOBAL_OVERVIEW, GLOBAL)
            .replace(PH_PROJECT_OVERVIEW, PROJECT)
            .replace(PH_PROJECT_NAME, PROJECT_NAME)
            .replace(PH_GLOBAL_ROOT, GLOBAL_ROOT)
            .replace(PH_PROJECT_ROOT, PROJECT_ROOT)
            .replace(PH_INSTRUCTIONS, INSTRUCTIONS);
        // 两层都有记忆：「（还没有）」那两段不成立，整段去掉
        let expected = clip_span(&expected, SPAN_GLOBAL_EMPTY, false);
        let expected = clip_span(&expected, SPAN_PROJECT_EMPTY, false);
        assert_eq!(r.text, expected);
        assert!(!r.text.contains("（还没有）"));
        assert_eq!(r.timing, First);
        assert_eq!(r.block_chars, r.text.chars().count());
        assert_eq!(r.instructions_chars, INSTRUCTIONS.chars().count());
        assert_eq!(r.pinned_count, 0);
        assert_eq!(
            r.entries,
            [
                "全局 · a.md · 摘要A",
                "全局 · b.md · 摘要B",
                "项目 · c.md · 摘要C"
            ]
        );
        assert!(!r.text.contains("{{"));
        assert!(r.text.starts_with(
            "# 用户记忆与指令\n\n本块为系统注入的用户长期记忆引导，非用户本人消息内容。"
        ));
        assert!(r
            .text
            .ends_with(&format!("## 用户指令（每轮生效）\n\n{INSTRUCTIONS}")));
    }

    /// 项目层还空着：这一行照样列出来（写明「还没有」）、根目录也照给——agent 手里得有这一层的
    /// 路径，才建得出这一层的第一条记忆。曾经是整行去掉、根目录也不给，于是说了「当前这个项目」
    /// 的记忆只能写进全局层。
    #[test]
    fn render_empty_project_layer_keeps_its_bullet_and_root() {
        let r = guide(First, GLOBAL, "", INSTRUCTIONS, true).unwrap();
        let t = &r.text;
        assert!(t.contains(&format!(
            "- 「{PROJECT_NAME}」项目记忆：（还没有）\n\n使用规则："
        )));
        assert!(t.contains("（全局根：C:/hub/memory，项目根：D:/work/app/.jishu-hub/memory），不要凭概览一句话猜测详情"));
        // 全文 = 话术填好以后，只去掉「全局还空着」那一段
        let expected = keep_overview_spans(&guide_template())
            .replace(PH_GLOBAL_OVERVIEW, GLOBAL)
            .replace(PH_PROJECT_OVERVIEW, "")
            .replace(PH_PROJECT_NAME, PROJECT_NAME)
            .replace(PH_GLOBAL_ROOT, GLOBAL_ROOT)
            .replace(PH_PROJECT_ROOT, PROJECT_ROOT)
            .replace(PH_INSTRUCTIONS, INSTRUCTIONS);
        let expected = clip_span(&expected, SPAN_GLOBAL_EMPTY, false);
        let expected = clip_span(&expected, SPAN_PROJECT_EMPTY, true);
        assert_eq!(*t, expected.trim_end());
        assert_eq!(r.entries, ["全局 · a.md · 摘要A", "全局 · b.md · 摘要B"]);
        // 空白串等同于空
        assert_eq!(
            guide(First, GLOBAL, "  \n ", INSTRUCTIONS, true)
                .unwrap()
                .text,
            *t
        );
    }

    /// 规则里写明：用户点名了当前这个项目的，一律写项目层，不往全局层的主题文件里追加。
    #[test]
    fn the_rules_tell_the_agent_to_put_project_specific_notes_in_the_project_layer() {
        let t = guide(First, GLOBAL, PROJECT, INSTRUCTIONS, true)
            .unwrap()
            .text;
        assert!(t.contains("一律写项目层，不要追加进全局层已有的主题文件"));
    }

    #[test]
    fn render_no_memory_only_instructions() {
        // 形态顺序：开头声明 → 「## 如何使用记忆」→ 使用规则五条
        // （第 1 条去掉只对概览成立的片段、两个根都给）→ 说明行 → 用户指令
        let r = guide(First, "", "", INSTRUCTIONS, true).unwrap();
        let note = template_text(PROMPT_MEMORY_GUIDE_EMPTY_NOTE.id).unwrap();
        assert_eq!(
            note,
            "（用户尚未建立记忆；用户要求记住信息时可按上述规则创建）"
        );
        let template = keep_overview_spans(&guide_template());
        // 规则第 2–5 条原样取自话术（一个字不改）
        let (memory_part, _) = split_instructions_section(&template);
        let rule_2_at = memory_part.find("\n2. ").unwrap();
        let rules_tail = memory_part[rule_2_at..].trim_end();
        let expected = format!(
            "# 用户记忆与指令\n\n本块为系统注入的用户长期记忆引导，非用户本人消息内容。\n\n\
             ## 如何使用记忆\n\n\
             使用规则：\n1. 用 Read 工具读取对应详情文件（全局根：{GLOBAL_ROOT}，项目根：{PROJECT_ROOT}）。\
             {rules_tail}\n\n{note}\n\n\
             ## 用户指令（每轮生效）\n\n{INSTRUCTIONS}"
        );
        assert_eq!(r.text, expected);
        assert!(r.entries.is_empty());
        assert_eq!(r.instructions_chars, INSTRUCTIONS.chars().count());
        assert!(!r.text.contains("{{"), "裁剪片段标记与占位符都不留");
        assert!(
            !r.text.contains("本块已附各层概览"),
            "没有记忆就不声称附了概览"
        );
        assert!(!r.text.contains("概览即目录"));
        assert_eq!(r.block_chars, r.text.chars().count());
        // 两层都只是空白 → 同一形态
        assert_eq!(
            guide(First, "\n", "   ", INSTRUCTIONS, true).unwrap().text,
            r.text
        );
        // 「可按上述规则创建」的指代对象在说明行上方：使用规则五条在前、说明行在后
        let note_at = r.text.find(&note).unwrap();
        let rules_at = r.text.find("使用规则：").unwrap();
        assert!(rules_at < note_at);
        let rule_count = r
            .text
            .lines()
            .filter(|l| l.starts_with(|c: char| c.is_ascii_digit()))
            .count();
        assert_eq!(rule_count, 5, "使用规则共五条");
        // 这个形态全靠指令段撑着：指令关闭 → 没什么可说的，不注入（与
        // render_returns_none_when_nothing_to_say 同一口径）
        assert!(guide(First, "", "", INSTRUCTIONS, false).is_none());
    }

    #[test]
    fn render_no_instructions_drops_instruction_section() {
        for enabled in [true, false] {
            let instructions = if enabled { "   " } else { INSTRUCTIONS };
            let r = guide(First, GLOBAL, PROJECT, instructions, enabled).unwrap();
            let t = &r.text;
            assert!(!t.contains("用户指令（每轮生效）"), "enabled={enabled}");
            assert!(!t.contains(INSTRUCTIONS), "enabled={enabled}");
            assert!(!t.contains("## 用户指令"));
            assert!(
                t.ends_with("以用户为准，并建议更新对应记忆文件。"),
                "enabled={enabled}"
            );
            assert_eq!(r.instructions_chars, 0);
            assert!(t.contains(&format!("- 「{PROJECT_NAME}」项目记忆：{PROJECT}")));
            assert_eq!(r.entries.len(), 3);
        }
    }

    #[test]
    fn render_returns_none_when_nothing_to_say() {
        assert!(guide(First, "", "", "", true).is_none());
        assert!(guide(Threshold, "", "", INSTRUCTIONS, false).is_none());
        assert!(guide(PostCompaction, "  ", "", "  ", false).is_none());
    }

    #[test]
    fn render_global_empty_project_present_is_symmetric() {
        let r = guide(First, "", PROJECT, INSTRUCTIONS, true).unwrap();
        let t = &r.text;
        assert!(t.contains("- 全局记忆：（还没有）\n"));
        assert!(t.contains(GLOBAL_ROOT));
        assert!(t.contains("（全局根：C:/hub/memory，项目根：D:/work/app/.jishu-hub/memory），不要凭概览一句话猜测详情"));
        assert!(t.contains(&format!("- 「{PROJECT_NAME}」项目记忆：{PROJECT}")));
        assert_eq!(r.entries, ["项目 · c.md · 摘要C"]);
    }

    #[test]
    fn render_resend_forms_prepend_status_line() {
        // 状态行取自话术文件（登记 id memory-guide-resend），不再是代码常量
        let line = resend_line_of(&PROMPT_MEMORY_GUIDE_RESEND);
        assert_eq!(
            line,
            "（定期同步：以下为用户记忆与指令的最新状态，为此前已注入内容的刷新）"
        );
        assert_eq!(line.lines().count(), 1, "状态行是单行");
        let first = guide(First, GLOBAL, PROJECT, INSTRUCTIONS, true)
            .unwrap()
            .text;
        for timing in [Timing::Threshold, Timing::PostCompaction] {
            let r = guide(timing, GLOBAL, PROJECT, INSTRUCTIONS, true).unwrap();
            assert_eq!(r.timing, timing);
            assert_eq!(
                r.text,
                format!("{line}\n{first}"),
                "补发 = 状态行 + 与首轮相同的正文"
            );
            assert!(r.text.starts_with("（定期同步："));
            assert_eq!(r.block_chars, r.text.chars().count());
        }
        // 裁剪形态下补发同样只加状态行
        for (global, project) in [("", ""), (GLOBAL, ""), ("", PROJECT)] {
            let trimmed_first = guide(First, global, project, INSTRUCTIONS, true)
                .unwrap()
                .text;
            let trimmed_resend = guide(Timing::Threshold, global, project, INSTRUCTIONS, true)
                .unwrap()
                .text;
            assert_eq!(trimmed_resend, format!("{line}\n{trimmed_first}"));
        }
        // 全量形态的正文 = 话术去掉裁剪片段标记后填好占位符（标记不留痕迹）
        assert!(!first.contains("overview}}"));
    }

    // ── 对话记忆块 ──

    #[test]
    fn render_session_pinned_numbers_full_content() {
        let items = [
            PinnedItemView {
                summary: "API 重试策略".into(),
                content: "失败后指数退避，最多 3 次".into(),
            },
            PinnedItemView {
                summary: "".into(),
                content: "  端口是 48080\n".into(),
            },
            // 摘要是正文首行的前缀（自动摘要的常态）→ 不重复一行
            PinnedItemView {
                summary: "用户纠正：端口是48080".into(),
                content: "用户纠正：端口是48080，不是 8080，改配置\n第二行".into(),
            },
        ];
        let r = render_session_pinned(First, &items).unwrap();
        assert_eq!(
            r.text,
            "# 重点上下文（用户从本对话钉入）\n\n\
             以下内容由用户从本对话中明确钉入，视为需持续关注的重要上下文（全文已随本块携带，无需查找其他来源）：\n\n\
             1. API 重试策略\n失败后指数退避，最多 3 次\n\n\
             2. 端口是 48080\n\n\
             3. 用户纠正：端口是48080，不是 8080，改配置\n第二行"
        );
        assert_eq!(r.timing, First);
        assert_eq!(r.pinned_count, 3);
        assert_eq!(r.instructions_chars, 0);
        assert_eq!(r.block_chars, r.text.chars().count());
        assert_eq!(r.entries, ["API 重试策略", "用户纠正：端口是48080"]);
        assert!(!r.text.contains("{{"));
        assert!(!r.text.contains("定期同步"), "首次携带不带状态行");

        // 补发：块首状态行（取自话术文件，登记 id session-pinned-resend）
        let line = resend_line_of(&PROMPT_SESSION_PINNED_RESEND);
        assert_eq!(
            line,
            "（定期同步：以下为用户钉入重点上下文的刷新，非新钉入内容）"
        );
        for timing in [Timing::Threshold, Timing::PostCompaction] {
            let r = render_session_pinned(timing, &items).unwrap();
            assert_eq!(
                r.text,
                format!(
                    "{line}\n{}",
                    render_session_pinned(First, &items).unwrap().text
                )
            );
            assert_eq!(r.pinned_count, 3);
        }
    }

    #[test]
    fn render_session_pinned_none_without_items() {
        assert!(render_session_pinned(First, &[]).is_none());
        assert!(render_session_pinned(Timing::Threshold, &[]).is_none());
    }

    // ── 会话状态文件 ──

    /// 测试隔离（与 session_models 同模式）：持进程级 env 锁 + 把 JISHU_HUB_HOME
    /// 指到一次性临时目录；guard 析构时恢复原值。字段顺序即析构顺序。
    struct HubHome {
        _dir: tempfile::TempDir,
        prev: Option<std::ffi::OsString>,
        _lock: MutexGuard<'static, ()>,
    }

    impl HubHome {
        fn new() -> Self {
            let lock = crate::agent::manifest::env_test_lock()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let dir = tempfile::tempdir().unwrap();
            let prev = std::env::var_os("JISHU_HUB_HOME");
            std::env::set_var("JISHU_HUB_HOME", dir.path());
            // 暂存区是进程级的：别的用例失败时可能留下临时号，这里清干净再开始。
            transient_states().clear();
            HubHome {
                _dir: dir,
                prev,
                _lock: lock,
            }
        }
    }

    impl Drop for HubHome {
        fn drop(&mut self) {
            transient_states().clear();
            match &self.prev {
                Some(v) => std::env::set_var("JISHU_HUB_HOME", v),
                None => std::env::remove_var("JISHU_HUB_HOME"),
            }
        }
    }

    fn disk_text() -> String {
        std::fs::read_to_string(states_path()).unwrap_or_default()
    }

    #[test]
    fn states_missing_or_corrupt_file_is_empty() {
        let _home = HubHome::new();
        assert!(load_states().unwrap().is_empty());
        std::fs::write(states_path(), "{ 这不是 json").unwrap();
        assert!(load_states().unwrap().is_empty());
        // 缺字段的旧文件照样能读（新增字段取默认）
        std::fs::write(states_path(), r#"{"s1":{"first_done":true}}"#).unwrap();
        let states = load_states().unwrap();
        assert_eq!(
            states.get("s1"),
            Some(&SessionInjectState {
                first_done: true,
                ..SessionInjectState::default()
            })
        );
    }

    #[test]
    fn states_transient_keys_stay_in_memory_and_migrate_to_real_id() {
        let _home = HubHome::new();
        let mut map = HashMap::new();
        map.insert(
            "real-1".to_string(),
            SessionInjectState {
                first_done: true,
                ..SessionInjectState::default()
            },
        );
        map.insert(
            "pending-9".to_string(),
            SessionInjectState {
                first_done: true,
                seen_compactions: 2,
                ..SessionInjectState::default()
            },
        );
        map.insert(
            "new_session_x".to_string(),
            SessionInjectState {
                pinned_dirty: true,
                ..SessionInjectState::default()
            },
        );
        map.insert("untouched".to_string(), SessionInjectState::default());
        save_states(&map).unwrap();

        // 磁盘：只有真实号，且全默认的不写
        let disk = disk_text();
        assert!(disk.contains("real-1") && !disk.contains("untouched"));
        assert!(!disk.contains("pending-9") && !disk.contains("new_session_x"));
        // 读回：临时号从暂存区并回
        let loaded = load_states().unwrap();
        assert_eq!(loaded.len(), 3);
        assert_eq!(loaded.get("pending-9"), map.get("pending-9"));
        assert_eq!(loaded.get("new_session_x"), map.get("new_session_x"));

        // 临时号 → 真实号：状态跟着搬家，临时号消失
        migrate_session_state("pending-9", "real-2");
        let loaded = load_states().unwrap();
        assert!(loaded.get("pending-9").is_none());
        assert_eq!(
            loaded.get("real-2"),
            Some(&SessionInjectState {
                first_done: true,
                seen_compactions: 2,
                ..SessionInjectState::default()
            })
        );
        let disk = disk_text();
        assert!(disk.contains("real-2") && !disk.contains("pending-9"));

        // 真实号已有状态 → 合并（首轮取或、压缩次数取大、周期标记跟大者）
        let mut map = load_states().unwrap();
        map.insert(
            "real-3".to_string(),
            SessionInjectState {
                first_done: true,
                seen_compactions: 1,
                cycle_injected: Some(1),
                ..SessionInjectState::default()
            },
        );
        save_states(&map).unwrap();
        migrate_session_state("real-2", "real-3");
        let loaded = load_states().unwrap();
        assert!(loaded.get("real-2").is_none());
        assert_eq!(
            loaded.get("real-3"),
            Some(&SessionInjectState {
                first_done: true,
                seen_compactions: 2,
                cycle_injected: None,
                ..SessionInjectState::default()
            })
        );
        migrate_session_state("new_session_x", "real-4");
        let loaded = load_states().unwrap();
        assert_eq!(loaded.get("new_session_x"), None);
        assert!(loaded.get("real-4").is_some_and(|s| s.pinned_dirty));

        // 无操作情形：同一号、来源无状态、空号
        migrate_session_state("real-3", "real-3");
        migrate_session_state("nope", "real-5");
        migrate_session_state("", "real-6");
        let loaded = load_states().unwrap();
        assert!(!loaded.contains_key("real-5") && !loaded.contains_key("real-6"));
        assert!(loaded.contains_key("real-3"));

        // 删除会话：键清掉（真实号与临时号都清）
        remove_session_state("real-3");
        remove_session_state("new_session_x");
        remove_session_state("");
        let loaded = load_states().unwrap();
        assert!(!loaded.contains_key("real-3") && !loaded.contains_key("new_session_x"));
        assert!(loaded.contains_key("real-1") && loaded.contains_key("real-4"));
        assert!(!disk_text().contains("real-3"));
    }

    #[test]
    fn mark_pinned_dirty_sets_flag_for_real_and_transient_ids() {
        let _home = HubHome::new();
        mark_pinned_dirty("real-1");
        mark_pinned_dirty("pending-1");
        mark_pinned_dirty("");
        let loaded = load_states().unwrap();
        assert_eq!(
            loaded.get("real-1"),
            Some(&SessionInjectState {
                pinned_dirty: true,
                ..SessionInjectState::default()
            })
        );
        assert!(loaded.get("pending-1").is_some_and(|s| s.pinned_dirty));
        assert!(!loaded.contains_key(""));
        let disk = disk_text();
        assert!(disk.contains("real-1") && !disk.contains("pending-1"));
        // 已有状态不被置脏覆盖
        let mut map = load_states().unwrap();
        map.insert(
            "real-2".to_string(),
            SessionInjectState {
                first_done: true,
                seen_compactions: 3,
                ..SessionInjectState::default()
            },
        );
        save_states(&map).unwrap();
        mark_pinned_dirty("real-2");
        let state = load_states().unwrap().get("real-2").cloned().unwrap();
        assert_eq!(
            state,
            SessionInjectState {
                first_done: true,
                seen_compactions: 3,
                pinned_dirty: true,
                ..SessionInjectState::default()
            }
        );
        // 暂存区条目随 save_states 整体覆盖（调用方按 load → 改 → save 使用）
        save_states(&HashMap::new()).unwrap();
        assert!(load_states().unwrap().get("pending-1").is_none());
    }

    // ── 水位换算 ──

    /// 项目名取项目根的最后一段：结尾的 `.` / 分隔符不算，以 `..` 收尾或盘符根
    /// 没有名字可用时用整个路径（绝不能取成记忆层目录名 memory）。
    #[test]
    fn project_name_comes_from_project_root() {
        assert_eq!(project_name_of(std::path::Path::new("D:/work/app")), "app");
        assert_eq!(project_name_of(std::path::Path::new("D:/work/app/")), "app");
        assert_eq!(
            project_name_of(std::path::Path::new("D:/work/app/.")),
            "app"
        );
        assert_eq!(
            project_name_of(std::path::Path::new("D:\\work\\我的项目")),
            "我的项目"
        );
        assert_ne!(
            project_name_of(std::path::Path::new("D:/work/app")),
            project_name_of(
                &MemoryLayer::project(std::path::Path::new("D:/work/app"))
                    .root()
                    .unwrap()
            ),
            "项目名不是记忆层目录名"
        );
        // `..` 收尾：没有可当名字的段，用整个路径
        assert_eq!(
            project_name_of(std::path::Path::new("D:/work/app/..")),
            "D:/work/app/.."
        );
    }

    #[test]
    fn water_of_row_rounds_and_degrades() {
        assert_eq!(
            water_of_row(None),
            WaterInfo {
                used_percent: None,
                compactions: 0,
            }
        );
        let row = |remaining: Option<u64>, total: Option<u64>, compactions| {
            crate::usage_store::SessionUsageRow {
                context_remaining: remaining,
                context_window_total: total,
                compactions,
                ..Default::default()
            }
        };
        assert_eq!(
            water_of_row(Some(&row(Some(100_000), Some(200_000), 3))),
            WaterInfo {
                used_percent: Some(50),
                compactions: 3,
            }
        );
        // 四舍五入：1/3 → 33，2/3 → 67；已用光 → 100
        assert_eq!(
            water_of_row(Some(&row(Some(2), Some(3), 0))).used_percent,
            Some(33)
        );
        assert_eq!(
            water_of_row(Some(&row(Some(1), Some(3), 0))).used_percent,
            Some(67)
        );
        assert_eq!(
            water_of_row(Some(&row(Some(0), Some(7), 0))).used_percent,
            Some(100)
        );
        // 字段缺失 / 总量为 0 → 水位不可用，压缩次数照取
        for r in [
            row(None, Some(200_000), 1),
            row(Some(1), None, 1),
            row(Some(1), Some(0), 1),
            row(None, None, 1),
        ] {
            assert_eq!(
                water_of_row(Some(&r)),
                WaterInfo {
                    used_percent: None,
                    compactions: 1,
                }
            );
        }
        // 剩余大于总量的异常读数 → 0，不出现负数
        assert_eq!(
            water_of_row(Some(&row(Some(300), Some(200), 0))).used_percent,
            Some(0)
        );
    }

    // ── 发送入口的后缀拼装（compose_suffix）──

    /// 没有用量行（非内置智能体的会话）。
    fn no_usage(_session_id: &str) -> Result<Option<crate::usage_store::SessionUsageRow>, String> {
        Ok(None)
    }

    /// 用量行：窗口 100，已用 `used_percent`，压缩 `compactions` 次。
    fn usage_of(
        used_percent: u64,
        compactions: u64,
    ) -> impl FnOnce(&str) -> Result<Option<crate::usage_store::SessionUsageRow>, String> {
        move |_| {
            Ok(Some(crate::usage_store::SessionUsageRow {
                context_remaining: Some(100 - used_percent),
                context_window_total: Some(100),
                compactions,
                ..Default::default()
            }))
        }
    }

    fn suffix(
        session_id: &str,
        project_path: &str,
        water: impl FnOnce(&str) -> Result<Option<crate::usage_store::SessionUsageRow>, String>,
    ) -> String {
        compose_suffix_with(session_id, project_path, &[], "agent-x", water)
    }

    fn add_memory(layer: &MemoryLayer, file: &str, summary: &str, content: &str) {
        crate::memory_files::add(
            layer,
            &crate::memory_files::AddRequest {
                file: file.into(),
                summary: summary.into(),
                tags: Vec::new(),
                content: content.into(),
                source: "manual".into(),
                origin_session_id: None,
                origin_message_id: None,
                force: false,
            },
        )
        .unwrap();
    }

    fn state_of(session_id: &str) -> Option<SessionInjectState> {
        load_states().unwrap().get(session_id).cloned()
    }

    fn inject_log() -> Vec<InjectLogEntry> {
        crate::memory_settings::load().unwrap().inject_log
    }

    /// 首条消息：钉住块在前、记忆引导块在后（各用标记对包住、与消息空一行），
    /// 状态记首轮、注入记录一条；第二条低位无变动 → 不带。
    #[test]
    fn compose_suffix_first_send_carries_both_blocks_then_goes_quiet() {
        let _home = HubHome::new();
        let project = tempfile::tempdir().unwrap();
        let project_path = project.path().to_string_lossy().to_string();
        add_memory(&MemoryLayer::global(), "画像.md", "独立开发者", "偏好 Rust");
        add_memory(
            &MemoryLayer::project(project.path()),
            "约定.md",
            "提交用中文",
            "提交说明一律中文",
        );
        crate::memory_settings::instruction_write("回答用中文").unwrap();
        crate::session_pinned::add("s1", "端口 48080", "端口是 48080", None, "manual").unwrap();

        let first = suffix("s1", &project_path, no_usage);
        let guide_at = first.find(MEMORY_GUIDE_OPEN).unwrap();
        let close_at = first.find(MEMORY_GUIDE_CLOSE).unwrap();
        assert!(
            first.starts_with(&format!("\n\n{SESSION_PINNED_OPEN}\n")),
            "与消息空一行，钉住块在前：{first:?}"
        );
        assert!(first[..guide_at].contains(SESSION_PINNED_CLOSE));
        assert!(first[..guide_at].contains("端口是 48080"));
        assert_eq!(
            close_at + MEMORY_GUIDE_CLOSE.len(),
            first.len(),
            "记忆引导块殿后最后"
        );
        let guide = &first[guide_at..];
        assert!(guide.contains("画像.md | 独立开发者"));
        assert!(guide.contains("约定.md | 提交用中文"));
        assert!(guide.contains(&format!(
            "「{}」项目记忆",
            project.path().file_name().unwrap().to_string_lossy()
        )));
        assert!(guide.ends_with("## 用户指令（每轮生效）\n\n回答用中文\n</JISHU-MEMORY-GUIDE>"));
        assert!(!first.contains("定期同步"), "首轮不带状态行");
        assert!(!first.contains("{{"));
        // 回放：整个后缀经统一剥离链剥净，只留消息
        let full = format!("你好{first}");
        assert_eq!(internal_prompts::strip_internal_prompts(&full), "你好");

        let state = state_of("s1").unwrap();
        assert!(state.first_done && !state.pinned_dirty);
        assert_eq!(state.seen_compactions, 0);
        // 注入记录形状
        let log = inject_log();
        assert_eq!(log.len(), 1);
        let entry = &log[0];
        assert_eq!(
            (
                entry.session_id.as_str(),
                entry.agent_id.as_str(),
                entry.timing.as_str()
            ),
            ("s1", "agent-x", "first")
        );
        assert_eq!(
            (entry.water_percent, entry.water_source.as_str()),
            (None, "unavailable")
        );
        assert_eq!(
            entry.entries,
            ["全局 · 画像.md · 独立开发者", "项目 · 约定.md · 提交用中文"]
        );
        assert_eq!(entry.pinned_count, 1);
        assert_eq!(entry.instructions_chars, "回答用中文".chars().count());
        assert!(entry.block_chars > 0 && entry.block_chars < first.chars().count());
        assert!(entry.at > 0);
        // v0.10.3 需求12：项目根路径进记录（设置页「点一下进那个会话」的跳转依据）。
        assert_eq!(entry.project_path.as_deref(), Some(project_path.as_str()));
        // v0.10.3 需求12 批次02 反馈：普通会话的记忆项目就是会话项目，不另记。
        assert_eq!(entry.memory_project_path, None);

        // v0.10.3 需求12：按会话存的追踪同笔落库（面板「记忆追踪」的数据源），
        // 内容与全局表同一条。
        let trace = crate::memory_settings::session_injections("s1").unwrap();
        assert_eq!(trace.len(), 1);
        assert_eq!(trace[0], log[0]);

        // 第二条：低位、清单没变 → 不带，不再记
        assert_eq!(suffix("s1", &project_path, no_usage), "");
        assert_eq!(inject_log().len(), 1);
        assert_eq!(
            crate::memory_settings::session_injections("s1")
                .unwrap()
                .len(),
            1
        );
    }

    /// 主会话（v0.10.3 需求12 批次02 反馈；批次03 之前它只带一个项目）：会话跑在分派者目录里——按会话
    /// 目录取记忆三层全空，一笔都不带、不写状态、不记追踪（反馈里「没有注入记录」的真相）。改按任务的
    /// 项目取：块里是任务项目的条目与项目名；记录 `project_path` 仍是会话项目（跳转依据）、`memory_project_path`
    /// 记记忆项目（首个）、`memory_projects` 记这一笔带的全部、`memory_mode` = full（首轮发全集合）；
    /// 状态（含「已注入过的项目」）与追踪按会话号照常记。
    #[test]
    fn compose_suffix_lead_session_takes_task_project_memory_and_records_both_projects() {
        let _home = HubHome::new();
        let session_project = tempfile::tempdir().unwrap();
        let task_project = tempfile::tempdir().unwrap();
        let session_path = session_project.path().to_string_lossy().to_string();
        let task_path = task_project.path().to_string_lossy().to_string();
        add_memory(
            &MemoryLayer::project(task_project.path()),
            "约定.md",
            "提交用中文",
            "提交说明一律中文",
        );

        // 从前的主会话：按会话目录取 → 没有（项目层空、全局空、指令空）；空集合照旧
        assert_eq!(
            compose_suffix_with("lead-1", &session_path, &[], "jishu-self", no_usage),
            "",
            "按分派者目录取不到记忆，什么都不带"
        );
        assert!(state_of("lead-1").is_none(), "不带就不写状态");
        assert!(
            crate::memory_settings::session_injections("lead-1")
                .unwrap()
                .is_empty(),
            "不带就不记追踪"
        );

        // 改按任务项目取：块里有任务项目的条目、项目名与根目录，没有会话目录
        let with_task = compose_suffix_with(
            "lead-1",
            &session_path,
            std::slice::from_ref(&task_path),
            "jishu-self",
            no_usage,
        );
        let guide_at = with_task.find(MEMORY_GUIDE_OPEN).expect("带了记忆引导块");
        let guide = &with_task[guide_at..];
        assert!(guide.contains("约定.md | 提交用中文"));
        assert!(guide.contains(&format!(
            "「{}」项目记忆",
            task_project.path().file_name().unwrap().to_string_lossy()
        )));
        assert!(guide.contains(&task_path));
        assert!(!with_task.contains(&session_path), "会话自己的目录不进块");
        assert!(!with_task.contains("定期同步"), "首轮不带状态行");

        // 记录：会话项目与记忆项目各记各的；状态、追踪按会话号
        let state = state_of("lead-1").unwrap();
        assert!(state.first_done && !state.pinned_dirty);
        assert_eq!(
            state.projects_injected,
            std::slice::from_ref(&task_path),
            "首轮注入过的项目记下"
        );
        let trace = crate::memory_settings::session_injections("lead-1").unwrap();
        assert_eq!(trace.len(), 1);
        assert_eq!(trace[0].timing, "first");
        assert_eq!(
            trace[0].project_path.as_deref(),
            Some(session_path.as_str())
        );
        assert_eq!(
            trace[0].memory_project_path.as_deref(),
            Some(task_path.as_str()),
            "记忆取自任务项目——写明"
        );
        assert_eq!(
            trace[0].memory_projects,
            std::slice::from_ref(&task_path),
            "这一笔带的全部"
        );
        assert_eq!(
            trace[0].memory_mode.as_deref(),
            Some("full"),
            "首轮发全集合"
        );
        assert_eq!(trace[0].entries, ["项目 · 约定.md · 提交用中文"]);
        assert_eq!(inject_log()[0], trace[0], "全局表同一笔");

        // 同一个集合再发一句：没有新加入的项目 → 不注入、不记录
        assert_eq!(
            compose_suffix_with(
                "lead-1",
                &session_path,
                std::slice::from_ref(&task_path),
                "jishu-self",
                no_usage
            ),
            "",
            "没有新加入的项目不补充"
        );
        assert_eq!(
            crate::memory_settings::session_injections("lead-1")
                .unwrap()
                .len(),
            1
        );

        // 普通会话（发送入口传空）：按会话项目取，记录不带集合字段（与从前逐字相同）
        add_memory(&MemoryLayer::global(), "画像.md", "独立开发者", "偏好 Rust");
        let same = compose_suffix_with("lead-2", &task_path, &[], "jishu-self", no_usage);
        assert!(same.contains(MEMORY_GUIDE_OPEN));
        let same_trace = crate::memory_settings::session_injections("lead-2").unwrap();
        assert_eq!(same_trace[0].memory_project_path, None);
        assert!(same_trace[0].memory_projects.is_empty() && same_trace[0].memory_mode.is_none());
        assert!(state_of("lead-2").unwrap().projects_injected.is_empty());
    }

    /// 主会话的记忆集合（v0.10.3 需求12 批次03，用户的规矩）：首轮发全集合；方案落地 / 调整方案后
    /// 步骤所在项目并入集合，下一句**只补新加入的**（不动全局层、不带指令）；没有新加入的不注入；
    /// 上下文过线 / 压缩后那一笔发**全集合**。记录每笔写明「记忆取自哪些项目 / 全集合还是补充」。
    #[test]
    fn compose_suffix_lead_session_carries_the_memory_set_full_then_incremental_then_full() {
        let _home = HubHome::new();
        crate::memory_settings::instruction_write("回答用中文").unwrap();
        add_memory(&MemoryLayer::global(), "画像.md", "独立开发者", "偏好 Rust");
        let session_project = tempfile::tempdir().unwrap();
        let project_a = tempfile::tempdir().unwrap();
        let project_b = tempfile::tempdir().unwrap();
        let session_path = session_project.path().to_string_lossy().to_string();
        let a = project_a.path().to_string_lossy().to_string();
        let b = project_b.path().to_string_lossy().to_string();
        let name_a = project_a
            .path()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .to_string();
        let name_b = project_b
            .path()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .to_string();
        add_memory(
            &MemoryLayer::project(project_a.path()),
            "约定A.md",
            "A 的约定",
            "A 项目提交用中文",
        );
        add_memory(
            &MemoryLayer::project(project_b.path()),
            "约定B.md",
            "B 的约定",
            "B 项目测试先行",
        );
        let dir_name = |p: &str| {
            std::path::Path::new(p)
                .file_name()
                .unwrap()
                .to_string_lossy()
                .to_string()
        };
        assert!(dir_name(&a) != dir_name(&b), "两个临时项目目录名不同");

        // ① 建档时选了项目范围 {A}：第一句发全集合 = {A}（+ 全局层 + 指令）
        let first = compose_suffix_with(
            "lead-set",
            &session_path,
            std::slice::from_ref(&a),
            "jishu-self",
            no_usage,
        );
        let first_trace = crate::memory_settings::session_injections("lead-set").unwrap();
        assert_eq!(first_trace[0].timing, "first");
        assert_eq!(first_trace[0].memory_projects, [a.clone()]);
        assert_eq!(first_trace[0].memory_mode.as_deref(), Some("full"));
        assert!(first.contains("约定A.md | A 的约定") && first.contains("画像.md | 独立开发者"));
        assert!(!first.contains("约定B.md"), "B 还没进集合");
        assert!(first.contains("回答用中文"), "全集合那一笔带指令");
        assert_eq!(state_of("lead-set").unwrap().projects_injected, [a.clone()]);

        // ② 方案落地，步骤落在 A、B：集合 {A, B}；下一句只补新加入的 B——不动全局层、不带指令
        let incremental = compose_suffix_with(
            "lead-set",
            &session_path,
            &[a.clone(), b.clone()],
            "jishu-self",
            no_usage,
        );
        let inc_at = incremental.find(MEMORY_GUIDE_OPEN).expect("带了补充块");
        let inc = &incremental[inc_at..];
        assert!(inc.contains("约定B.md | B 的约定"), "补的是 B 的记忆");
        assert!(!inc.contains("约定A.md"), "A 已经注入过，不再补");
        assert!(!inc.contains("全局记忆"), "只补新加入的项目：不画全局层");
        assert!(!inc.contains("画像.md"), "不重发全局层概览");
        assert!(!inc.contains("回答用中文"), "只补新加入的项目：不带指令");
        assert!(!inc.contains("定期同步"), "补充不是过线补发，不带状态行");
        assert!(
            inc.contains(&b),
            "根目录照给：B 的记忆根（规则里往哪读 / 往哪写）"
        );
        assert!(!inc.contains(&a), "A 没带，根目录也不列");
        assert!(!incremental.contains(&session_path), "会话自己的目录不进块");
        let inc_trace = crate::memory_settings::session_injections("lead-set").unwrap();
        assert_eq!(inc_trace.len(), 2);
        assert_eq!(
            inc_trace[0].timing, "incremental",
            "时机记「新项目加入后补充」"
        );
        assert_eq!(inc_trace[0].memory_projects, [b.clone()], "这一笔只带 B");
        assert_eq!(
            inc_trace[0].memory_project_path.as_deref(),
            Some(b.as_str()),
            "首个 = B"
        );
        assert_eq!(
            inc_trace[0].memory_mode.as_deref(),
            Some("incremental"),
            "带法记「只补新加入的」"
        );
        assert_eq!(
            inc_trace[0].entries,
            ["项目 · 约定B.md · B 的约定"],
            "只带一个项目层时标签仍是「项目」"
        );
        assert_eq!(inc_trace[0].instructions_chars, 0);
        assert_eq!(
            state_of("lead-set").unwrap().projects_injected,
            [a.clone(), b.clone()],
            "注入过的项目并入集合"
        );

        // ③ 没有新加入的项目：不注入、不记录
        assert_eq!(
            compose_suffix_with(
                "lead-set",
                &session_path,
                &[a.clone(), b.clone()],
                "jishu-self",
                no_usage
            ),
            "",
            "没有新加入的不补充"
        );
        assert_eq!(
            crate::memory_settings::session_injections("lead-set")
                .unwrap()
                .len(),
            2
        );

        // ④ 过线（默认阈值 50）→ 发全集合 {A, B}：两层都带、条目标签带项目名、根目录写明哪个是哪个、带指令
        let full = compose_suffix_with(
            "lead-set",
            &session_path,
            &[a.clone(), b.clone()],
            "jishu-self",
            usage_of(60, 0),
        );
        let full_at = full.find(MEMORY_GUIDE_OPEN).unwrap();
        let full_guide = &full[full_at..];
        assert!(
            full_guide.contains("约定A.md | A 的约定")
                && full_guide.contains("约定B.md | B 的约定")
        );
        assert!(
            full_guide.contains("画像.md | 独立开发者"),
            "全集合带全局层"
        );
        assert!(full_guide.contains("回答用中文"), "全集合带指令");
        assert!(full_guide.contains("定期同步"), "过线补发带状态行");
        assert!(
            full_guide.contains(&format!("项目根「{name_a}」："))
                && full_guide.contains(&format!("项目根「{name_b}」：")),
            "几个项目层时根目录写明哪个是哪个项目的"
        );
        assert!(
            full_guide.contains(&format!("「{name_a}」项目记忆"))
                && full_guide.contains(&format!("「{name_b}」项目记忆"))
        );
        let full_trace = crate::memory_settings::session_injections("lead-set").unwrap();
        assert_eq!(full_trace.len(), 3);
        assert_eq!(full_trace[0].timing, "threshold");
        assert_eq!(
            full_trace[0].memory_projects,
            [a.clone(), b.clone()],
            "全集合"
        );
        assert_eq!(full_trace[0].memory_mode.as_deref(), Some("full"));
        assert_eq!(
            full_trace[0].entries,
            [
                "全局 · 画像.md · 独立开发者".to_string(),
                format!("项目 {name_a} · 约定A.md · A 的约定"),
                format!("项目 {name_b} · 约定B.md · B 的约定"),
            ],
            "带几个项目层时条目标签带项目名"
        );
        // 同周期过线不再补；压缩后再发一次全集合
        assert_eq!(
            compose_suffix_with(
                "lead-set",
                &session_path,
                &[a.clone(), b.clone()],
                "jishu-self",
                usage_of(70, 0)
            ),
            ""
        );
        let post = compose_suffix_with(
            "lead-set",
            &session_path,
            &[a.clone(), b.clone()],
            "jishu-self",
            usage_of(10, 1),
        );
        assert!(
            post.contains("约定A.md") && post.contains("约定B.md"),
            "压缩后补发也是全集合"
        );
        let post_trace = crate::memory_settings::session_injections("lead-set").unwrap();
        assert_eq!(post_trace[0].timing, "post_compaction");
        assert_eq!(post_trace[0].memory_projects, [a.clone(), b.clone()]);

        // ⑤ 用户的例子：没选范围、步骤 1/2/3 在 A、4/5 在 B → 集合 {A, B}；第一句（首轮）发全集合 {A, B}
        let example = compose_suffix_with(
            "lead-example",
            &session_path,
            &[a.clone(), b.clone()],
            "jishu-self",
            no_usage,
        );
        let ex_at = example.find(MEMORY_GUIDE_OPEN).unwrap();
        assert!(example[ex_at..].contains("约定A.md") && example[ex_at..].contains("约定B.md"));
        let ex_trace = crate::memory_settings::session_injections("lead-example").unwrap();
        assert_eq!(ex_trace[0].timing, "first");
        assert_eq!(ex_trace[0].memory_projects, [a.clone(), b.clone()]);
        assert_eq!(ex_trace[0].memory_mode.as_deref(), Some("full"));
        assert_eq!(
            ex_trace[0].memory_project_path.as_deref(),
            Some(a.as_str()),
            "首个 = 范围 / 顺序第一个"
        );

        // ⑥ 新加入的项目还没有记忆、全局与指令也不带（只补新加入的）：没什么可说 → 不注入、不记录
        let project_c = tempfile::tempdir().unwrap();
        let c = project_c.path().to_string_lossy().to_string();
        assert_eq!(
            compose_suffix_with(
                "lead-set",
                &session_path,
                &[a.clone(), b.clone(), c.clone()],
                "jishu-self",
                no_usage
            ),
            "",
            "新加入的项目没有记忆：补充块没什么可说"
        );
        assert_eq!(
            state_of("lead-set").unwrap().projects_injected,
            [a.clone(), b.clone()],
            "没注入就不记"
        );
    }

    /// 阈值模式：过线补发一次（带状态行）、同周期不再补、压缩后再补；切到
    /// 「仅首轮」后过线与压缩都不补，新会话仍有首轮。
    #[test]
    fn compose_suffix_resends_above_threshold_only_in_threshold_mode() {
        let _home = HubHome::new();
        crate::memory_settings::instruction_write("回答用中文").unwrap();
        let project = tempfile::tempdir().unwrap();
        let path = project.path().to_string_lossy().to_string();

        let first = suffix("s1", &path, no_usage);
        assert!(first.contains(MEMORY_GUIDE_OPEN) && !first.contains("定期同步"));
        // 低位不补
        assert_eq!(suffix("s1", &path, usage_of(49, 0)), "");
        // 过线（默认阈值 50，恰好等于也算）→ 补发，带状态行；同周期不再补
        let resend = suffix("s1", &path, usage_of(50, 0));
        assert!(resend.contains(MEMORY_GUIDE_OPEN) && resend.contains("定期同步"));
        assert_eq!(suffix("s1", &path, usage_of(80, 0)), "");
        // 压缩后 → 再补一次（水位已回落也补）
        let post = suffix("s1", &path, usage_of(5, 1));
        assert!(post.contains("定期同步"));

        // 仅首轮：过线、压缩前进都不补
        crate::memory_settings::update_settings(|s| s.inject_mode = MODE_FIRST_ONLY.into())
            .unwrap();
        assert_eq!(suffix("s1", &path, usage_of(90, 1)), "");
        assert_eq!(suffix("s1", &path, usage_of(90, 5)), "");
        // 新会话仍有首轮
        assert!(suffix("s2", &path, usage_of(90, 5)).contains(MEMORY_GUIDE_OPEN));

        // 注入记录：新在前；水位与来源随用量行
        let log = inject_log();
        let shape: Vec<(String, String, Option<u32>, String)> = log
            .iter()
            .map(|e| {
                (
                    e.session_id.clone(),
                    e.timing.clone(),
                    e.water_percent,
                    e.water_source.clone(),
                )
            })
            .collect();
        assert_eq!(
            shape,
            [
                ("s2".into(), "first".into(), Some(90), "usage".into()),
                (
                    "s1".into(),
                    "post_compaction".into(),
                    Some(5),
                    "usage".into()
                ),
                ("s1".into(), "threshold".into(), Some(50), "usage".into()),
                ("s1".into(), "first".into(), None, "unavailable".into()),
            ]
        );
    }

    /// 临时会话号（首轮的占位号）：钉住清单恒空、状态只进暂存区不落盘；解析成
    /// 真实号后状态跟着搬家。空号、不存在的项目路径都不出事。
    #[test]
    fn compose_suffix_transient_session_keeps_state_in_memory() {
        let _home = HubHome::new();
        crate::memory_settings::instruction_write("回答用中文").unwrap();
        let pending = "pending-1700000000000";
        let first = suffix(pending, "D:/no/such/project", no_usage);
        assert!(first.contains(MEMORY_GUIDE_OPEN));
        assert!(!first.contains(SESSION_PINNED_OPEN), "临时号没有钉住清单");
        // 状态在暂存区：第二条不再带；磁盘上没有临时号的键
        assert!(state_of(pending).is_some_and(|s| s.first_done));
        assert_eq!(suffix(pending, "D:/no/such/project", no_usage), "");
        assert!(!disk_text().contains("pending-"), "临时号不落盘");
        // 解析成真实号 → 续记（第二条按真实号不再带）
        migrate_session_state(pending, "real-1");
        assert!(state_of(pending).is_none());
        assert_eq!(suffix("real-1", "D:/no/such/project", no_usage), "");
        assert!(disk_text().contains("real-1"));
        // 空会话号 / 空项目路径：不 panic、照常拼装
        for (sid, path) in [("", ""), ("new_session_x", "")] {
            let out = suffix(sid, path, no_usage);
            assert!(out.contains(MEMORY_GUIDE_OPEN), "sid={sid:?} path={path:?}");
        }
        // 首轮注入记录里保留当时的号（M-k）
        assert!(inject_log().iter().any(|e| e.session_id == pending));
    }

    /// 只有钉住块可注入（两层记忆与指令都空）：记忆引导「没什么可说」→ 不注入，
    /// 也**不消耗首轮**——之后建的第一条指令在下一条消息就按首轮注入。
    #[test]
    fn compose_suffix_empty_first_round_is_not_consumed() {
        let _home = HubHome::new();
        let project = tempfile::tempdir().unwrap();
        let path = project.path().to_string_lossy().to_string();
        crate::session_pinned::add("s1", "端口 48080", "端口是 48080", None, "manual").unwrap();

        let out = suffix("s1", &path, no_usage);
        assert!(out.contains(SESSION_PINNED_OPEN) && !out.contains(MEMORY_GUIDE_OPEN));
        // 这一轮没有可写的状态变化（钉住脏标记清掉后恰为全默认）：存储层把
        // 全默认状态视同「无记录」，不落盘——首轮没被消耗
        assert!(
            !state_of("s1").is_some_and(|state| state.first_done),
            "空的首轮不消耗"
        );
        assert!(!state_of("s1").is_some_and(|state| state.pinned_dirty));
        let log = inject_log();
        assert_eq!(log.len(), 1);
        assert_eq!(
            (
                log[0].timing.as_str(),
                log[0].entries.as_slice(),
                log[0].pinned_count,
                log[0].instructions_chars
            ),
            ("first", [].as_slice(), 1, 0)
        );
        // 钉住已带过、低位 → 空
        assert_eq!(suffix("s1", &path, no_usage), "");

        // 建第一条指令 → 下一条按首轮注入记忆引导，钉住块不重复
        crate::memory_settings::instruction_write("回答用中文").unwrap();
        let next = suffix("s1", &path, no_usage);
        assert!(next.contains(MEMORY_GUIDE_OPEN) && !next.contains(SESSION_PINNED_OPEN));
        assert!(state_of("s1").unwrap().first_done);
        assert_eq!(inject_log()[0].timing, "first");
        assert_eq!(inject_log()[0].pinned_count, 0);
    }

    /// 存储故障（概览读不出来）：空后缀、记日志、状态不动（首轮不消耗），故障
    /// 消除后下一条照常注入——绝不阻塞发送。
    #[test]
    fn compose_suffix_storage_error_yields_empty_suffix_without_touching_state() {
        let _home = HubHome::new();
        crate::memory_settings::instruction_write("回答用中文").unwrap();
        let root = MemoryLayer::global().root().unwrap();
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir(root.join("overview.md")).unwrap();

        assert_eq!(suffix("s1", "D:/nope", no_usage), "");
        assert!(
            !state_of("s1").is_some_and(|s| s.first_done),
            "失败不消耗首轮"
        );
        assert!(inject_log().is_empty());

        std::fs::remove_dir(root.join("overview.md")).unwrap();
        assert!(suffix("s1", "D:/nope", no_usage).contains(MEMORY_GUIDE_OPEN));
        // 用量库读不出来：按无水位处理，照常注入
        assert!(
            suffix("s2", "D:/nope", |_| Err("db locked".to_string())).contains(MEMORY_GUIDE_OPEN)
        );
    }

    /// 写回只动自己的会话：判定基于快照，期间别的会话落盘的更新不被覆盖。
    #[test]
    fn apply_plan_for_session_keeps_other_sessions_updates() {
        let _home = HubHome::new();
        // A 的快照（此刻整表为空）读出之后，B 先落盘
        let snapshot = load_states().unwrap();
        assert!(snapshot.is_empty());
        mark_pinned_dirty("B");
        apply_plan_for_session(
            "A",
            &InjectPlan {
                memory: Some(First),
                pinned: None,
            },
            &WaterInfo {
                used_percent: None,
                compactions: 0,
            },
        )
        .unwrap();
        let states = load_states().unwrap();
        assert!(states.get("A").is_some_and(|s| s.first_done));
        assert!(states.get("B").is_some_and(|s| s.pinned_dirty));
        // 空号无操作；临时号进暂存区
        apply_plan_for_session(
            "",
            &InjectPlan {
                memory: Some(First),
                pinned: None,
            },
            &WaterInfo {
                used_percent: None,
                compactions: 0,
            },
        )
        .unwrap();
        assert!(!states.contains_key(""));
        apply_plan_for_session(
            "pending-1",
            &InjectPlan {
                memory: Some(First),
                pinned: None,
            },
            &WaterInfo {
                used_percent: None,
                compactions: 0,
            },
        )
        .unwrap();
        assert!(state_of("pending-1").is_some_and(|s| s.first_done));
        assert!(!disk_text().contains("pending-1"));
    }
}
