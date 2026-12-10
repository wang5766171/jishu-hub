//! v0.10.1 需求6：聚合会话的动作与读法（H1 ~ H4、H6 的落库部分）。
//!
//! 这里的函数都是同步的、做文件与 SQLite 的 IO：命令层和引擎把它们放进阻塞线程池再调。
//! 依赖的东西（库、怎么读一个原生会话、智能体的显示名、记录文件放哪、现在几点）都从
//! [`HandoffContext`] 传进来——本模块不认识应用状态、不按智能体身份分支。
//!
//! 一个切换（普通会话 [`switch_conversation`]、任务的某一步换人重做 [`switch_step`]）做的是
//! 同一组事（方案 §3.1 / §4.2 第 3 步）：
//!
//! 1. 第一次切换：把当前这段包成一个聚合会话（第一段 = 当前智能体、当前原生会话）；
//! 2. 当前一段收尾（记下结束时刻和那一刻原生会话的消息条数）；切走了却一直没发消息的空段撤掉；
//! 3. 加一段目标智能体：新智能体的会话号先记「待定」（预先分配的临时键）；切回之前用过的
//!    智能体就接着它原来那段聊（同一个原生会话号、下标接着算）；
//! 4. 到那一刻为止的整个聚合会话导出成记录文件；
//! 5. 生成那段内部提示词并**登记**在这一段上（只登记、不发送：它跟在新一段第一条发出的
//!    消息后面，由发送入口取走——见 `chat::send_message_as`）。
//!
//! 读不到前面的会话不算失败（B01-CU-8）：切换照常完成，内部提示词里写明读不到。

use std::collections::HashMap;
use std::path::Path;

use serde::Serialize;

use super::export::{ExportSegment, write_record};
use super::model::{HandoffOrigin, HandoffSegment, HandoffSession};
use super::prompt::{self, HandoffInput, RecordInfo};
use super::read::{self, SessionReader};
use super::store::{HandoffStore, write_lock};
use crate::session::{Message, Session};

/// 做一次切换 / 读一次聚合会话要的东西。
pub struct HandoffContext<'a> {
    pub store: &'a HandoffStore,
    /// 读一个原生会话的原始消息：(智能体, 项目编码名, 会话号)。
    pub read: SessionReader<'a>,
    /// 智能体的显示名（给人和接手的智能体看的那一个）。
    pub label: &'a dyn Fn(&str) -> String,
    /// 记录文件的目录（hub 数据目录下的 `handoffs/`）。
    pub handoffs_dir: &'a Path,
    pub now: i64,
}

/// 新一段的临时键（与界面新会话、引擎预分配的键同一种写法）。
pub fn new_pending_key() -> String {
    format!("pending-{}", uuid::Uuid::new_v4())
}

/// 普通会话里切换智能体。
#[derive(Debug)]
pub struct ConversationSwitch<'a> {
    /// 这条会话已经是聚合会话时给它的编号；没给就按会话反查。
    pub handoff_id: Option<&'a str>,
    /// 当前智能体与当前一段的会话键（真实会话号，或还没解析出来的临时键）。
    pub agent_id: &'a str,
    pub session_key: &'a str,
    pub target_agent_id: &'a str,
    pub project_path: &'a str,
    pub project_encoded: &'a str,
    /// 聚合会话的标题（会话此刻显示的那个）；只有空白就不改。
    pub title: Option<&'a str>,
    pub reason: Option<&'a str>,
}

/// 任务的某一步换人重做：在步骤会话上切段。
#[derive(Debug)]
pub struct StepSwitch<'a> {
    pub task_id: &'a str,
    pub step_id: &'a str,
    /// 上一位执行者与它的原生会话号（这一步还没有会话时 `session_key` 为空）。
    pub from_agent_id: &'a str,
    pub session_key: &'a str,
    pub to_agent_id: &'a str,
    pub project_path: &'a str,
    pub project_encoded: &'a str,
    pub title: &'a str,
    pub goal: &'a str,
    /// 这一步现在的指令（重做时带着用户不满意的地方）。
    pub instruction: &'a str,
    /// 用户不满意的地方（看板上那一句话）。
    pub reason: Option<&'a str>,
    /// 上一位执行者这一段怎么收场的、产出摘要（步骤此刻的状态与摘要）。
    pub from_status: &'a str,
    pub from_summary: Option<&'a str>,
}

/// 一个原生会话读出来之后的三样东西：原始消息、看得见的那份、看得见的下标。
struct Loaded {
    raw: Vec<Message>,
    visible: Vec<usize>,
    messages: Vec<Message>,
}

impl Loaded {
    fn empty() -> Loaded {
        Loaded {
            raw: Vec::new(),
            visible: Vec::new(),
            messages: Vec::new(),
        }
    }

    /// 这一段覆盖的消息。
    fn slice_of(&self, segment: &HandoffSegment) -> Vec<Message> {
        read::slice_segment(segment, &self.messages)
    }
}

fn load(cx: &HandoffContext<'_>, agent_id: &str, encoded: &str, session_key: &str) -> Result<Loaded, String> {
    // 临时键不是会话文件：这一段还没有消息。
    if crate::agent::command_config::is_transient_session_id(session_key) {
        return Ok(Loaded::empty());
    }
    let raw = (cx.read)(agent_id, encoded, session_key)?;
    let clean = read::cleaned(agent_id, raw.clone());
    let visible = read::visible_indices(&clean);
    let messages = read::visible_messages(clean);
    Ok(Loaded {
        raw,
        visible,
        messages,
    })
}

/// 一段已经读出来的分段：哪家智能体的、它覆盖的消息。
type Part = (String, Vec<Message>);

/// 已结束的分段各自覆盖的消息；读不出来的那几段的原因放进 `errors`。
fn closed_parts(cx: &HandoffContext<'_>, session: &HandoffSession) -> (Vec<Part>, Vec<String>) {
    let mut parts = Vec::new();
    let mut errors = Vec::new();
    for segment in session.closed_segments() {
        match load(cx, &segment.agent_id, &session.project_encoded, &segment.session_key) {
            Ok(loaded) => parts.push((segment.agent_id.clone(), loaded.slice_of(segment))),
            Err(error) => errors.push(prompt::truncate_chars(error.trim(), 200)),
        }
    }
    (parts, errors)
}

fn start_time_of(raw: &[Message], fallback: i64) -> i64 {
    raw.iter().find_map(|message| message.timestamp).map_or(fallback, |stamp| {
        // 各家记的时间单位不一：秒级的换成毫秒；不像时间的当作没有。
        if stamp > 100_000_000_000 {
            stamp
        } else if stamp > 100_000_000 {
            stamp * 1000
        } else {
            fallback
        }
    })
}

fn label_of(cx: &HandoffContext<'_>, agent_id: &str) -> String {
    let label = (cx.label)(agent_id);
    if label.trim().is_empty() {
        agent_id.to_string()
    } else {
        label
    }
}

/// 当前这一段要收尾时的事实。
struct Closing<'a> {
    agent_id: &'a str,
    session_key: &'a str,
    project_path: &'a str,
    project_encoded: &'a str,
    title: &'a str,
    origin: HandoffOrigin,
    status: Option<&'a str>,
    result_summary: Option<&'a str>,
}

/// 传入的会话不是这个聚合会话当前的这一段：别人先切过了，或者页面拿的是旧的会话号。
const NOT_CURRENT: &str = "这条会话已经不是这个聚合会话的当前一段，请刷新后再试";

/// 在聚合会话里已经结束的那一段上（「在它里面查看原始会话」）又点了切换：给用户看的那句（不带前缀，原样给界面）。
const FINISHED_SEGMENT: &str = "这是那段对话里已经结束的一段，不能从这里切换智能体；请回到那段对话当前的会话里去切换";

/// 一个切换的落地（见模块说明的 1 ~ 5）。`build` 按接手的智能体要看的那几段拼材料：
/// 收 `covered`（哪家智能体的一段、它的消息）和「是不是切回去」。
///
/// R1-05（评审修复）：读分段的原生会话、写记录文件都在**锁外**做（备料，见 [`prepare`]）；
/// 拿着写锁的那一段里只做「从库里重读 + 核对 + 写」。每次发消息的开头（`take_handoff`）
/// 都要拿这把全局写锁，修前整个切换攥着它做文件 IO——Open Code 的读会话回落还会起子进程。
/// 拿着写锁时不能调库里的 `resolve_key` / `take_handoff` / `forget_session`：它们自己也要拿这把锁。
fn extend(
    cx: &HandoffContext<'_>,
    existing: Option<HandoffSession>,
    closing: &Closing<'_>,
    target_agent_id: &str,
    reason: Option<&str>,
    build: &dyn Fn(&[Part], bool) -> HandoffInput,
) -> Result<HandoffSession, String> {
    let now = cx.now;
    let asked_key = cx.store.real_key(closing.agent_id, closing.session_key)?;
    // 先在锁外核对「这条会话还是这个聚合会话的当前一段」。当前一段在库里还记着临时键、拿到的已经是
    // 真实会话号（会话号是在发送入口之外的路上解析出来的）：就地认下来——换会话号自己要拿那把写锁，
    // 不能带着锁做。
    let existing = match existing {
        Some(session) => {
            let current = session
                .current()
                .ok_or_else(|| "聚合会话里没有分段".to_string())?;
            if current.agent_id != closing.agent_id {
                return Err(NOT_CURRENT.to_string());
            }
            if current.session_key == asked_key {
                Some(session)
            } else if current.pending && !crate::agent::command_config::is_transient_session_id(&asked_key) {
                cx.store
                    .resolve_key(closing.agent_id, &current.session_key, &asked_key)?;
                Some(
                    cx.store
                        .get(&session.id)?
                        .ok_or_else(|| "没有找到这个聚合会话".to_string())?,
                )
            } else {
                return Err(NOT_CURRENT.to_string());
            }
        }
        None => None,
    };
    // 锁外备料：读各分段的原生会话、写记录文件、拼给接手智能体的内部提示词。
    let prepared = prepare(
        cx,
        existing.as_ref(),
        closing,
        &asked_key,
        target_agent_id,
        reason,
        now,
        build,
    )?;
    // 收尾后重读用的编号：已有聚合会话用它的；第一次切换用备好的新编号
    //（下面 match 会把 existing 拿走，先记下）。
    let stored_id = existing
        .as_ref()
        .map(|session| session.id.clone())
        .or_else(|| prepared.fresh.as_ref().map(|session| session.id.clone()));
    {
        let _guard = write_lock();
        let mut session = match existing {
            // 带着锁**从库里重读**再核（修前核的是锁外读的旧快照——两个窗口同时切同一份聚合
            // 会话，两次都能过检查，后到的按旧快照往下写）。核对两样：当前一段还是不是这一条；
            // 备料依据的分段结构动过没有（撤段 / 收尾 / 加段都会动；换会话号、取放提示词、
            // 改标题不会动，不误伤并发的发送）。
            Some(snapshot) => {
                let fresh = cx
                    .store
                    .get(&snapshot.id)?
                    .ok_or_else(|| "没有找到这个聚合会话".to_string())?;
                let current = fresh.current().ok_or_else(|| "聚合会话里没有分段".to_string())?;
                if current.agent_id != closing.agent_id || current.session_key != asked_key {
                    return Err(NOT_CURRENT.to_string());
                }
                if structure_of(&fresh) != prepared.basis {
                    return Err(NOT_CURRENT.to_string());
                }
                fresh
            }
            // 第一次切换：把当前这段包成一个聚合会话。撞上了（这条会话 / 这一步刚被别的切换
            // 包走）：如实拒绝，不建出第二个包着同一条会话的聚合会话。
            None => {
                match &closing.origin {
                    HandoffOrigin::Step { step_id, .. } => {
                        if cx.store.for_step(step_id)?.is_some() {
                            return Err("这一步刚刚已经换过执行者了，请刷新后再试".to_string());
                        }
                    }
                    HandoffOrigin::Conversation => {
                        if cx.store.for_session(closing.agent_id, &asked_key)?.is_some() {
                            return Err(FINISHED_SEGMENT.to_string());
                        }
                    }
                }
                let fresh = prepared
                    .fresh
                    .clone()
                    .ok_or_else(|| "没有找到这个聚合会话".to_string())?;
                cx.store.insert(&fresh)?;
                fresh
            }
        };
        // 当前一段要是还没发出过消息的空段：撤掉（切走了却一直没发消息，这一段没有内容）。
        if prepared.removes_pending {
            let index = session
                .current()
                .map(|segment| segment.index)
                .ok_or_else(|| "聚合会话里没有分段".to_string())?;
            cx.store.remove_last_segment(&session.id, index)?;
            session = cx
                .store
                .get(&session.id)?
                .ok_or_else(|| "没有找到这个聚合会话".to_string())?;
        }
        // 切到当前已经在用的智能体：选了没变化——把当前智能体改回去就完了。
        if prepared.shortcut {
            cx.store.set_current_agent(&session.id, target_agent_id, now)?;
            drop(_guard);
            let stored = cx
                .store
                .get(&session.id)?
                .ok_or_else(|| "没有找到这个聚合会话".to_string())?;
            return decorate(cx, stored);
        }
        // 当前一段收尾：记下结束时刻和那一刻原生会话的消息条数。第一次切换也走这一步：
        // 步骤来源的「怎么收场的、产出摘要」在这里落上（普通会话是 None/None）。
        let closing_index = session.segments.len() as u32 - 1;
        cx.store.close_segment(
            &session.id,
            closing_index,
            now,
            prepared.closing_count,
            closing.status,
            closing.result_summary,
        )?;
        // 加一段目标智能体，登记它第一条发出的消息要带的内部提示词（记录文件已备好）。
        cx.store.append_segment(&session.id, &prepared.next, target_agent_id, now)?;
        cx.store.set_handoff(
            &session.id,
            prepared.next.index,
            &prepared.handoff_text,
            prepared.record.as_ref().map(|record| record.path.as_str()),
            prepared.record.as_ref().map(|record| record.chars),
        )?;
    }
    // 轮数、说明卡的位置都是读会话算的：放到锁外（读不加锁）。
    let stored = cx
        .store
        .get(stored_id.as_deref().unwrap_or_default())?
        .ok_or_else(|| "没有找到这个聚合会话".to_string())?;
    decorate(cx, stored)
}

/// 分段的身份与边界（核对凭据）：下标、谁、起点、终点。撤段 / 收尾 / 加段都会动它；
/// 换会话号（别名解析）、取放内部提示词、改标题不会动——不误伤并发的发送。
fn structure_of(session: &HandoffSession) -> Vec<(u32, String, u32, Option<u32>)> {
    session
        .segments
        .iter()
        .map(|segment| {
            (
                segment.index,
                segment.agent_id.clone(),
                segment.start_index,
                segment.end_index,
            )
        })
        .collect()
}

/// 一次切换在锁外备齐的东西（R1-05）：锁内只做核对与落库，材料在这里备好。
struct Prepared {
    /// 第一次切换：要新建的聚合会话（含第一段）；已有聚合会话时为空。
    fresh: Option<HandoffSession>,
    /// 撤不撤待定的空段（库里最后一段还没发过消息）。
    removes_pending: bool,
    /// 当前一段（撤掉空段之后的最后一段）此刻的消息条数——收尾与导出都用它。
    closing_count: usize,
    /// 切回去的那一段（Some = 接着它原来那段聊）。落库的是 [`Self::next`]，这里留着备档。
    #[allow(dead_code)]
    returning: Option<HandoffSegment>,
    /// 要加的新一段（下标接在现有分段后面）。
    next: HandoffSegment,
    /// 换的就是当前智能体（撤掉空段之后）：不加段，只把当前智能体改回去。
    shortcut: bool,
    /// 给新一段登记的内部提示词（已渲染好；短路时为空）。
    handoff_text: String,
    /// 已写好的记录文件（锁外写的；短路 / 没读出任何一段时为空）。
    record: Option<RecordInfo>,
    /// 核对凭据：备料时手里那份快照各分段的 [`structure_of`]（拿锁后逐段对）。
    basis: Vec<(u32, String, u32, Option<u32>)>,
}

/// 锁外备料：按手里这份快照把一次切换要用的东西一次备齐——
/// 读各分段的原生会话、写记录文件、拼给接手智能体的内部提示词。
/// 拿锁之后 [`extend`] 核对快照没被动过（[`structure_of`]），再落库。
fn prepare(
    cx: &HandoffContext<'_>,
    existing: Option<&HandoffSession>,
    closing: &Closing<'_>,
    asked_key: &str,
    target_agent_id: &str,
    reason: Option<&str>,
    now: i64,
    build: &dyn Fn(&[Part], bool) -> HandoffInput,
) -> Result<Prepared, String> {
    let mut fresh: Option<HandoffSession> = None;
    let mut removes_pending = false;
    let closing_count;
    let project_encoded: String;
    let plan_segments: Vec<HandoffSegment>;
    match existing {
        // 第一次切换：把当前这段包成一个聚合会话（材料现在读，读不到降级、切换照常完成）。
        None => {
            if closing.agent_id == target_agent_id {
                return Err(format!(
                    "{}要换一个和现在不同的智能体",
                    super::model::ERR_HANDOFF_UNUSABLE
                ));
            }
            // 读不到不算失败（B01-CU-8）：按「还没有消息」降级，切换照常完成。
            let loaded = load(cx, closing.agent_id, closing.project_encoded, closing.session_key);
            let count = loaded.as_ref().map(|loaded| loaded.messages.len()).unwrap_or(0);
            let started = loaded
                .as_ref()
                .ok()
                .map(|loaded| start_time_of(&loaded.raw, now))
                .unwrap_or(now);
            let first = HandoffSegment::first(closing.agent_id, asked_key, started, now, count);
            plan_segments = vec![first.clone()];
            fresh = Some(HandoffSession {
                id: uuid::Uuid::new_v4().simple().to_string(),
                project_path: closing.project_path.to_string(),
                project_encoded: closing.project_encoded.to_string(),
                title: closing.title.trim().to_string(),
                current_agent_id: closing.agent_id.to_string(),
                origin: closing.origin.clone(),
                created_at: now,
                updated_at: now,
                segments: vec![first],
            });
            project_encoded = closing.project_encoded.to_string();
            closing_count = count;
        }
        Some(snapshot) => {
            let mut plan = snapshot.segments.clone();
            removes_pending = plan.last().is_some_and(|segment| segment.pending);
            if removes_pending {
                // 切走了却一直没发消息的空段不算：撤掉（锁内真的撤，这里只是不备它的料）。
                plan.pop();
            }
            let last = plan.last().ok_or_else(|| "聚合会话里没有分段".to_string())?;
            closing_count = load(cx, &last.agent_id, &snapshot.project_encoded, &last.session_key)
                .map(|loaded| loaded.messages.len())
                .unwrap_or(last.start_index as usize);
            plan_segments = plan;
            project_encoded = snapshot.project_encoded.clone();
        }
    }
    let Some(closing_seg) = plan_segments.last() else {
        return Err("聚合会话里没有分段".to_string());
    };
    // 切到当前已经在用的智能体：选了没变化（第一次切换不会有——上面已经拒了）。
    let shortcut = fresh.is_none() && closing_seg.agent_id == target_agent_id;
    // 切回之前用过的智能体：接着它原来那段聊（同一个原生会话号、下标接着算；当前一段不算）。
    // 「最近做完的一段、空段不算」这条规则单源在 model 的 last_finished_segment_of。
    let returning = super::model::last_finished_segment_of(&plan_segments, target_agent_id).cloned();
    let index = plan_segments.len() as u32;
    let next = match &returning {
        Some(previous) => HandoffSegment::fresh(
            index,
            target_agent_id,
            &previous.session_key,
            false,
            now,
            previous.end_index.unwrap_or(0) as usize,
            &closing_seg.agent_id,
            reason,
        ),
        None => HandoffSegment::fresh(
            index,
            target_agent_id,
            &new_pending_key(),
            true,
            now,
            0,
            &closing_seg.agent_id,
            reason,
        ),
    };
    // 到那一刻为止的整个聚合会话（待定的空段不算、当前一段此刻收尾——每一段都结束了）：
    // 读各分段的原生会话、写记录文件、拼内部提示词——全在锁外。
    let mut handoff_text = String::new();
    let mut record = None;
    if !shortcut {
        let mut readable: Vec<(usize, Vec<Message>)> = Vec::new();
        let mut errors: Vec<String> = Vec::new();
        for (at, segment) in plan_segments.iter().enumerate() {
            match load(cx, &segment.agent_id, &project_encoded, &segment.session_key) {
                Ok(loaded) => {
                    // 当前一段（最后一段）此刻收尾：导出用它此刻的条数与时刻
                    //（库里记的 end_index / end_at 是它上一轮收尾的旧值）。
                    let mut bounded = segment.clone();
                    if at + 1 == plan_segments.len() {
                        bounded.end_index = Some(closing_count.min(u32::MAX as usize) as u32);
                        bounded.end_at = Some(now);
                    }
                    readable.push((at, loaded.slice_of(&bounded)));
                }
                Err(error) => errors.push(prompt::truncate_chars(error.trim(), 200)),
            }
        }
        if !errors.is_empty() {
            log::warn!(
                "[session-handoff] 聚合会话有 {} 段读不出来：{}",
                errors.len(),
                errors.join("；")
            );
        }
        // 读得出来的那几段和它们各是第几段（读不出来的跳过，后面的不错位）。
        let labels: Vec<String> = readable
            .iter()
            .map(|(at, _)| label_of(cx, &plan_segments[*at].agent_id))
            .collect();
        let export: Vec<ExportSegment<'_>> = readable
            .iter()
            .zip(&labels)
            .map(|((at, messages), label)| ExportSegment {
                agent_label: label,
                start_at: plan_segments[*at].start_at,
                end_at: if *at + 1 == plan_segments.len() {
                    Some(now)
                } else {
                    plan_segments[*at].end_at
                },
                messages,
            })
            .collect();
        let (handoff_id, title, project_path) = match (&fresh, existing) {
            (Some(session), _) => (session.id.clone(), session.title.clone(), session.project_path.clone()),
            (None, Some(snapshot)) => (
                snapshot.id.clone(),
                snapshot.title.clone(),
                snapshot.project_path.clone(),
            ),
            (None, None) => unreachable!("备料时两者必有其一"),
        };
        record = if readable.is_empty() {
            // 前面的会话一段都没读出来：没有记录文件可写（内部提示词里写明读不到）。
            None
        } else {
            match write_record(cx.handoffs_dir, &handoff_id, index, &title, &project_path, &export) {
                Ok((path, chars)) => Some(RecordInfo {
                    path: path.to_string_lossy().into_owned(),
                    chars,
                }),
                // 记录文件写不出来不拦切换：内部提示词照常生成，只是没有文件那一段。
                Err(error) => {
                    log::warn!("[session-handoff] 会话记录文件没能写出来：{error}");
                    None
                }
            }
        };
        // 接手的智能体要看的范围：切回去的只看「它不在的这段时间」（它自己之前那几段不再交给它）。
        let covered: Vec<Part> = readable
            .iter()
            .filter(|(at, _)| {
                returning
                    .as_ref()
                    .is_none_or(|previous| plan_segments[*at].index > previous.index)
            })
            .map(|(at, messages)| (plan_segments[*at].agent_id.clone(), messages.clone()))
            .collect();
        let mut input = build(&covered, returning.is_some());
        input.from_agent = label_of(cx, &closing_seg.agent_id);
        input.record = record.clone();
        if readable.is_empty() && !plan_segments.is_empty() {
            // 前面的会话一段都没读出来：写明读不到（降级，切换照常完成）。
            input.unreadable = Some(errors.into_iter().next().unwrap_or_default());
        }
        handoff_text = prompt::render(&input);
    }
    Ok(Prepared {
        fresh,
        removes_pending,
        closing_count,
        returning,
        next,
        shortcut,
        handoff_text,
        record,
        basis: existing.map(structure_of).unwrap_or_default(),
    })
}

/// 普通会话里切换智能体：在原会话上切，不新增会话。**不自动发任何消息。**
pub fn switch_conversation(cx: &HandoffContext<'_>, req: &ConversationSwitch<'_>) -> Result<HandoffSession, String> {
    let existing = match req.handoff_id {
        Some(id) => Some(
            cx.store
                .get(id)?
                .ok_or_else(|| format!("没有找到这个聚合会话（{id}）"))?,
        ),
        None => cx.store.current_for_session(req.agent_id, req.session_key)?,
    };
    // 这条原生会话是某个聚合会话里已经结束的一段（「在它里面查看原始会话」打开的那一页）：不从这里切——
    // 切了就成了第二条聚合会话、同一段对话两个头。要在这段对话上继续换智能体，回到它当前的会话里去切。
    if req.handoff_id.is_none() && existing.is_none() {
        let key = cx.store.real_key(req.agent_id, req.session_key)?;
        if cx.store.for_session(req.agent_id, &key)?.is_some() {
            return Err(FINISHED_SEGMENT.to_string());
        }
    }
    let closing = Closing {
        agent_id: req.agent_id,
        session_key: req.session_key,
        project_path: req.project_path,
        project_encoded: req.project_encoded,
        title: req.title.unwrap_or_default(),
        origin: HandoffOrigin::Conversation,
        status: None,
        result_summary: None,
    };
    let session = extend(
        cx,
        existing,
        &closing,
        req.target_agent_id,
        req.reason,
        &|covered, returning| {
            let messages: Vec<Message> = covered.iter().flat_map(|(_, messages)| messages.iter()).cloned().collect();
            HandoffInput {
                returning,
                from_agent: String::new(),
                task_goal: None,
                step_instruction: None,
                dissatisfaction: None,
                output_summary: None,
                user_messages: prompt::user_texts(&messages),
                answers: prompt::answer_texts(&messages),
                // 各家的工具名不同：过程要点按各自那一家认。
                process_notes: covered
                    .iter()
                    .flat_map(|(agent_id, messages)| {
                        prompt::process_notes(agent_id, messages, prompt::PROCESS_NOTES_MAX)
                    })
                    .collect(),
                attachments: prompt::attachments(&messages),
                record: None,
                unreadable: None,
            }
        },
    )?;
    // 标题一个（E43）：会话此刻显示的标题就是聚合会话的标题。
    let title = req.title.unwrap_or_default().trim().to_string();
    if !title.is_empty() && title != session.title {
        cx.store.set_title(&session.id, &title, cx.now)?;
        return view(cx, &session.id);
    }
    Ok(session)
}

/// 任务的某一步换人重做：在步骤会话上切段（同一套）。这一步还没有会话时没有什么可交接的，
/// 返回空——新执行者照常从头做这一步。
pub fn switch_step(cx: &HandoffContext<'_>, req: &StepSwitch<'_>) -> Result<Option<HandoffSession>, String> {
    let existing = cx.store.for_step(req.step_id)?;
    if existing.is_none() && req.session_key.trim().is_empty() {
        return Ok(None);
    }
    let closing = Closing {
        agent_id: req.from_agent_id,
        session_key: req.session_key,
        project_path: req.project_path,
        project_encoded: req.project_encoded,
        title: req.title,
        origin: HandoffOrigin::Step {
            task_id: req.task_id.to_string(),
            step_id: req.step_id.to_string(),
        },
        status: Some(req.from_status),
        result_summary: req.from_summary,
    };
    let session = extend(
        cx,
        existing,
        &closing,
        req.to_agent_id,
        req.reason,
        &|covered, _returning| {
            let messages: Vec<Message> = covered.iter().flat_map(|(_, messages)| messages.iter()).cloned().collect();
            HandoffInput {
                returning: false,
                from_agent: String::new(),
                task_goal: Some(req.goal.to_string()),
                step_instruction: Some(req.instruction.to_string()),
                dissatisfaction: req.reason.map(str::to_string),
                output_summary: req.from_summary.map(str::to_string),
                user_messages: Vec::new(),
                answers: prompt::answer_texts(&messages),
                process_notes: covered
                    .iter()
                    .flat_map(|(agent_id, messages)| {
                        prompt::process_notes(agent_id, messages, prompt::PROCESS_NOTES_MAX)
                    })
                    .collect(),
                attachments: prompt::attachments(&messages),
                record: None,
                unreadable: None,
            }
        },
    )?;
    Ok(Some(session))
}

/// 读聚合会话（给人看的）：每一段算出轮数；带过内部提示词的段算出它挂在第几条用户消息上。
pub fn view(cx: &HandoffContext<'_>, id: &str) -> Result<HandoffSession, String> {
    let session = cx
        .store
        .get(id)?
        .ok_or_else(|| format!("没有找到这个聚合会话（{id}）"))?;
    decorate(cx, session)
}

/// 这条会话是不是某个聚合会话的当前一段；是就给出聚合会话。
pub fn current_for_session(
    cx: &HandoffContext<'_>,
    agent_id: &str,
    session_key: &str,
) -> Result<Option<HandoffSession>, String> {
    Ok(cx
        .store
        .current_for_session(agent_id, session_key)?
        .map(|session| decorate(cx, session))
        .transpose()?)
}

/// 某一步的聚合会话（换人重做过才有）：它的分段就是这一步的执行历史（H12）。
pub fn for_step(cx: &HandoffContext<'_>, step_id: &str) -> Result<Option<HandoffSession>, String> {
    Ok(cx
        .store
        .for_step(step_id)?
        .map(|session| decorate(cx, session))
        .transpose()?)
}

/// 已经结束的分段各自的消息（H3：折叠的段按需取）。
#[derive(Debug, Serialize)]
pub struct SegmentMessages {
    pub index: u32,
    pub agent_id: String,
    pub messages: Vec<Message>,
    pub carried_user_ordinal: Option<u32>,
    /// 这一段读不出来时的原因（D3：界面上要有一句提示，不能静默不画；读得出来 → 空）。
    pub error: Option<String>,
}

pub fn earlier_messages(cx: &HandoffContext<'_>, id: &str) -> Result<Vec<SegmentMessages>, String> {
    let session = cx
        .store
        .get(id)?
        .ok_or_else(|| format!("没有找到这个聚合会话（{id}）"))?;
    let mut out = Vec::new();
    for segment in session.closed_segments() {
        let (messages, carried_user_ordinal, error) = match load(
            cx,
            &segment.agent_id,
            &session.project_encoded,
            &segment.session_key,
        ) {
            Ok(loaded) => (
                loaded.slice_of(segment),
                // 这一段带着内部提示词才有「挂在第几条」；认的是原始消息里的标记（剥掉了就认不出、不画卡）。
                if segment.handoff_text.is_some() && !segment.handoff_pending {
                    read::carried_user_ordinal(segment, &loaded.raw, &loaded.visible)
                } else {
                    None
                },
                None,
            ),
            // D3：读不出来要把原因带回去（截到 200 字），不能静默回空。
            Err(error) => (Vec::new(), None, Some(prompt::truncate_chars(error.trim(), 200))),
        };
        out.push(SegmentMessages {
            index: segment.index,
            agent_id: segment.agent_id.clone(),
            messages,
            carried_user_ordinal,
            error,
        });
    }
    Ok(out)
}

/// 给聚合会话补上读的时候才算的两样：每一段的轮数、内部提示词挂在第几条用户消息上。
/// 同一个原生会话出现好几段（切回来的）只读一次；读不出来的那一段两样都不算。
fn decorate(cx: &HandoffContext<'_>, mut session: HandoffSession) -> Result<HandoffSession, String> {
    let encoded = session.project_encoded.clone();
    let mut cache: HashMap<(String, String), Option<Loaded>> = HashMap::new();
    for segment in &mut session.segments {
        if segment.pending {
            continue;
        }
        let key = (segment.agent_id.clone(), segment.session_key.clone());
        let loaded = cache.entry(key).or_insert_with(|| {
            load(cx, &segment.agent_id, &encoded, &segment.session_key).ok()
        });
        let Some(loaded) = loaded else {
            continue;
        };
        segment.turns = Some(read::user_turns(&loaded.slice_of(segment)));
        if segment.handoff_text.is_some() && !segment.handoff_pending {
            // R1-04：只认原始消息里的标记；认不出就 None（说明卡不画），没有「当第 1 条」的兜底——
            // 读取链拿到的都是没剥过的原文（通用加载器只解析不剥，剥离统一在读取出口）。
            segment.carried_user_ordinal =
                read::carried_user_ordinal(segment, &loaded.raw, &loaded.visible);
        }
    }
    Ok(session)
}

/// 会话列表的归属（H4 / H9）：
/// - 聚合会话只列在当前智能体名下：收进去的原生会话（不是当前一段的）不再在原来的智能体名单里单列；
/// - 当前一段的那一行，消息换成整个聚合会话的（侧栏搜索靠它跨段搜得到）、标题换成聚合会话的
///   （`names` 里用户给这条原生会话改过名就用他的）；
/// - 当前一段的会话号还没出来（待定）：在当前智能体名下列一行，会话号就是临时键。
/// `listed_project` 是「正在列哪个项目」（项目编码名）：聚合会话属于一个项目（换项目不做），
/// 待定的那一行只补进它自己项目里（R1-02；真实会话号出来之后那一行由适配器自己的清单给出，
/// 本来就只在正确的项目里）。出错时原样不动 `sessions`（D5：调用方照常拿原生列表）。
pub fn augment_session_list(
    cx: &HandoffContext<'_>,
    agent_id: &str,
    listed_project: &str,
    sessions: &mut Vec<Session>,
    names: &HashMap<String, String>,
) -> Result<(), String> {
    let absorbed = cx.store.absorbed(agent_id, listed_project)?;
    if absorbed.is_empty() {
        return Ok(());
    }
    // 先把要用的库数据一次取齐（这一步才可能出错；出错时 `sessions` 还没动——D5：上层照常拿原生列表）。
    let real_keys: Vec<String> = sessions
        .iter()
        .map(|session| cx.store.real_key(agent_id, &session.id))
        .collect::<Result<Vec<_>, _>>()?;
    let mut aggregates: HashMap<&str, super::model::HandoffSession> = HashMap::new();
    for row in &absorbed {
        if !aggregates.contains_key(row.handoff_id.as_str()) {
            if let Some(aggregate) = cx.store.get(&row.handoff_id)? {
                aggregates.insert(row.handoff_id.as_str(), aggregate);
            }
        }
    }
    // 以下不再碰库。
    let by_key: HashMap<&str, &super::model::AbsorbedSegment> =
        absorbed.iter().map(|row| (row.session_key.as_str(), row)).collect();
    let mut kept: Vec<Session> = Vec::with_capacity(sessions.len() + 1);
    for (mut session, real) in sessions.drain(..).zip(real_keys) {
        let Some(row) = by_key.get(real.as_str()) else {
            kept.push(session);
            continue;
        };
        if !row.current {
            continue;
        }
        let Some(aggregate) = aggregates.get(row.handoff_id.as_str()) else {
            kept.push(session);
            continue;
        };
        let Some(current) = aggregate.current() else {
            kept.push(session);
            continue;
        };
        let visible = read::visible_messages(read::cleaned(agent_id, session.messages.clone()));
        // 当前一段从它的起始下标起（切回来的那一段：前面的是它上一段的）。
        let own: Vec<Message> = if current.start_index > 0 {
            visible[current.start_index as usize..].to_vec()
        } else {
            visible
        };
        let mut messages = closed_messages(cx, aggregate);
        messages.extend(own);
        session.messages = messages;
        // 标题一个：用户给这条原生会话改过名就用他的，否则用聚合会话的。两边都是空白就不动原来的
        //（侧栏自己按消息起标题；写成空串反而没了标题）。
        let title = names
            .get(&session.id)
            .cloned()
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| aggregate.title.clone());
        if !title.trim().is_empty() {
            session.display_name = Some(title);
        }
        session.last_active = session
            .last_active
            .max(chrono::DateTime::from_timestamp_millis(aggregate.updated_at));
        session.agent_id = Some(agent_id.to_string());
        kept.push(session);
    }
    // 当前一段还没有原生会话（会话号待定）：列一行占着这一家名下的位置——只补进聚合会话
    // 自己的项目里（R1-02：聚合会话属于一个项目，别家项目的列表不串）。
    let mut pending_rows: Vec<Session> = Vec::new();
    for row in absorbed.iter().filter(|row| row.current && row.pending) {
        if kept.iter().any(|session| session.id == row.session_key) {
            continue;
        }
        let Some(aggregate) = aggregates.get(row.handoff_id.as_str()) else {
            continue;
        };
        if aggregate.project_encoded != listed_project {
            continue;
        }
        pending_rows.push(Session {
            id: row.session_key.clone(),
            path: std::path::PathBuf::from(&aggregate.project_path),
            messages: closed_messages(cx, aggregate),
            // 聚合会话还没起名（这一段一条消息都没有）就不写空标题：侧栏按前面分段的消息起标题。
            display_name: Some(aggregate.title.clone()).filter(|title| !title.trim().is_empty()),
            started_at: chrono::DateTime::from_timestamp_millis(aggregate.created_at),
            last_active: chrono::DateTime::from_timestamp_millis(aggregate.updated_at),
            project_path: Some(aggregate.project_path.clone()),
            agent_id: Some(agent_id.to_string()),
        });
    }
    // 新出现的排在最前面（列表按最近活跃倒序；这一行刚切换过）。
    pending_rows.extend(kept);
    *sessions = pending_rows;
    Ok(())
}

fn closed_messages(cx: &HandoffContext<'_>, session: &HandoffSession) -> Vec<Message> {
    closed_parts(cx, session)
        .0
        .into_iter()
        .flat_map(|(_, messages)| messages)
        .collect()
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
