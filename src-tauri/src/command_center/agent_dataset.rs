//! 智能体任务数据集（v0.10.3 需求1）：一份所有任务共用的「谁管过什么」台账。
//!
//! 三处都记：
//! - **分派落定**：方案落地（初次出方案、调整方案、安排下一批）里每一步写了执行者的，记一笔
//!   （哪个智能体、担的角色、这一步的标题、来源四种之一，确认16）；执行者没写（= 用默认）的
//!   不记——默认是「没有选择」，台账只记选择。
//! - **方案面板换人**：人在方案确认面板 / 步骤卡上换掉某一步的执行者（[`super::step_agent`] 的
//!   `set_step_agent`），记一笔 `source = changed`，`previous_agent` 记换下的是谁——推荐排序按它
//!   把被换下的人在那个角色下往后挪（验收 9）。
//! - **标签增删改**：主智能体遵从要求后贴的（`tag` 动作）、人在智能体管理页加的、改名的、删掉的。
//!
//! 推荐（确认15）就是这张数据集算出来的排序，不引入别的模型或打分：同一角色下，
//! 「净次数」多的在前（当主体分派到这个角色一次 +1；被人在面板里从这个角色换下去一次 −1），
//! 一样多的最近用过的在前；只列**当时能被分派**的智能体，且只列现在还带着这个角色标签的——
//! 标签删了，下一次出方案的推荐里就不再按这个角色推它（验收 10、11）。
//!
//! 数据在档案库的两张表里（schema v15，确认13：跟着任务档案一起备份、导出，不另起文件）：
//! `agent_task_records`（台账）与 `agent_tags`（智能体现在带着哪些角色标签）。这里只有落库、
//! 读出与推荐计算；分派落定的记账点在 `dispatch.rs` / `batch.rs`（方案落地之后），换人记账点在
//! `step_agent.rs`，标签的写入点在本模块的服务方法与命令层。

use rusqlite::params;
use serde::Serialize;

use super::model::NewEvent;
use super::store::{db_err, placeholders, query_all, query_one};
use super::Store;

/// 分派的来源（确认16）四种之一。落库用 snake_case。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum DispatchSource {
    /// 你点名的（目标 / 要求里写明了谁负责什么，主智能体照做）。
    Named,
    /// 按你以前说的（「以后……都……」的照旧）。
    Previous,
    /// 按推荐的（出方案材料里的【执行者推荐】）。
    Recommended,
    /// 你后来改的（方案面板 / 步骤卡上人换的）。
    Changed,
}

impl DispatchSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            DispatchSource::Named => "named",
            DispatchSource::Previous => "previous",
            DispatchSource::Recommended => "recommended",
            DispatchSource::Changed => "changed",
        }
    }

    /// 从方案 `agent_source` 字段解析；没写、空白、认不出都按推荐——那是四级顺序的兜底一级，
    /// 台账宁可少记一个「点名」，不把推荐记成点名。
    pub fn parse_or_default(s: Option<&str>) -> Self {
        match s.map(str::trim).filter(|s| !s.is_empty()) {
            Some("named") => DispatchSource::Named,
            Some("previous") => DispatchSource::Previous,
            Some("changed") => DispatchSource::Changed,
            _ => DispatchSource::Recommended,
        }
    }

    /// 时间线 / 日志里人话的说法。
    pub fn label(&self) -> &'static str {
        match self {
            DispatchSource::Named => "你点名的",
            DispatchSource::Previous => "按你以前说的",
            DispatchSource::Recommended => "按推荐的",
            DispatchSource::Changed => "你后来改的",
        }
    }
}

/// 台账 `kind` 列的取值：分派落定，或标签的加 / 改 / 删。
pub const KIND_DISPATCH: &str = "dispatch";
pub const KIND_TAG_ADD: &str = "tag_add";
pub const KIND_TAG_RENAME: &str = "tag_rename";
pub const KIND_TAG_REMOVE: &str = "tag_remove";

/// 要落库的一笔分派记录。`step_*` 三样标签事件没有（空）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewDispatchRecord {
    pub task_id: String,
    pub step_id: Option<String>,
    pub step_no: Option<u32>,
    pub agent_id: String,
    /// 换人那笔记换下的是谁；其余为空。
    pub previous_agent: Option<String>,
    pub role_tag: Option<String>,
    pub step_title: String,
    pub source: DispatchSource,
}

/// 要落库的一笔标签事件。`detail` 是改 / 删时的旧标签名。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewTagRecord {
    pub task_id: String,
    pub agent_id: String,
    pub kind: &'static str,
    /// 标签事件的主角标签（改名记新名）。
    pub tag: String,
    pub detail: Option<String>,
}

/// 从档案里读出的一笔记录（推荐计算的输入）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RecordRow {
    pub agent_id: String,
    pub previous_agent: Option<String>,
    pub role_tag: String,
    pub kind: String,
    pub source: Option<String>,
    pub at: i64,
}

/// 一个智能体身上的一个标签（智能体管理页的读法）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AgentTagRow {
    pub agent_id: String,
    pub tag: String,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 一个角色下的推荐排序（[`recommend_executors`] 的输出，也是话术的取料）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RoleRecommendation {
    pub role: String,
    pub agents: Vec<AgentRecommendation>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AgentRecommendation {
    pub agent_id: String,
    /// 净次数：主体分派到这个角色 +1，被人在面板里换下去 −1。
    pub score: i64,
    /// 最近一次以主体身份分派到这个角色的时间；没分派过为 `None`。
    pub last_at: Option<i64>,
}

/// 一次分派该不该记、记谁：方案里这一步写了执行者（非空）才记——没写的是默认执行者，
/// 台账只记选择（见模块注释）。
pub fn dispatch_worth_recording(agent_id: Option<&str>) -> bool {
    agent_id.map(str::trim).is_some_and(|a| !a.is_empty())
}

/// 方案里写的角色清洗一下：空白按没写；太长的截到 40 个字符——角色名是标签的名字，
/// 超长多半是模型把说明写进了 role，截断保台账干净。
pub fn clean_role(raw: Option<&str>) -> Option<String> {
    let role = raw.map(str::trim).filter(|r| !r.is_empty())?;
    Some(role.chars().take(40).collect())
}

impl Store {
    /// 一个事务里落多笔分派记录（方案落地之后调用；没有记录什么都不写）。
    pub fn insert_dispatch_records(
        &self,
        records: &[NewDispatchRecord],
        at: i64,
    ) -> Result<(), String> {
        if records.is_empty() {
            return Ok(());
        }
        let conn = self.connect()?;
        let tx = super::task_state::immediate(&conn)?;
        for record in records {
            tx.execute(
                "INSERT INTO agent_task_records \
                 (task_id, step_id, step_no, agent_id, previous_agent, role_tag, step_title, kind, source, at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'dispatch', ?8, ?9)",
                params![
                    record.task_id,
                    record.step_id,
                    record.step_no.map(|n| n as i64),
                    record.agent_id,
                    record.previous_agent,
                    record.role_tag.as_deref().unwrap_or_default(),
                    record.step_title,
                    record.source.as_str(),
                    at,
                ],
            )
            .map_err(db_err)?;
        }
        tx.commit().map_err(db_err)
    }

    /// 落一笔标签事件（标签增删改与分派落定同一份台账）。
    pub fn insert_tag_record(&self, record: &NewTagRecord, at: i64) -> Result<(), String> {
        let conn = self.connect()?;
        conn.execute(
            "INSERT INTO agent_task_records \
             (task_id, agent_id, role_tag, step_title, kind, detail, at) \
             VALUES (?1, ?2, ?3, '', ?4, ?5, ?6)",
            params![
                record.task_id,
                record.agent_id,
                record.tag,
                record.kind,
                record.detail,
                at,
            ],
        )
        .map_err(db_err)?;
        Ok(())
    }

    /// 全部标签（旧的在前；同一次加的按智能体、名字排）。智能体管理页与推荐共用。
    pub fn list_agent_tags(&self) -> Result<Vec<AgentTagRow>, String> {
        let conn = self.connect()?;
        query_all(
            &conn,
            "SELECT agent_id, tag, created_at, updated_at FROM agent_tags \
             ORDER BY created_at, agent_id, tag",
            params![],
            |row| {
                Ok(AgentTagRow {
                    agent_id: row.get(0)?,
                    tag: row.get(1)?,
                    created_at: row.get(2)?,
                    updated_at: row.get(3)?,
                })
            },
        )
    }

    /// 给智能体加一个标签。已经带着同名的 → 什么都不改（意思一样的标签沿用已有的，确认14），返回 `false`；
    /// 新加了返回 `true`。
    pub fn add_agent_tag(&self, agent_id: &str, tag: &str, at: i64) -> Result<bool, String> {
        let conn = self.connect()?;
        let existed: Option<i64> = query_one(
            &conn,
            "SELECT 1 FROM agent_tags WHERE agent_id = ?1 AND tag = ?2 LIMIT 1",
            params![agent_id, tag],
            |row| row.get(0),
        )?;
        if existed.is_some() {
            return Ok(false);
        }
        conn.execute(
            "INSERT INTO agent_tags (agent_id, tag, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
            params![agent_id, tag, at],
        )
        .map_err(db_err)?;
        Ok(true)
    }

    /// 给智能体的一个标签改名。旧名不在、或新名已经带着 → 报错（调用方回给人话）。
    pub fn rename_agent_tag(
        &self,
        agent_id: &str,
        old: &str,
        new: &str,
        at: i64,
    ) -> Result<(), String> {
        let conn = self.connect()?;
        let tx = super::task_state::immediate(&conn)?;
        // 新名撞上了它已有的另一个标签：先查再改（走查 B3：修复前 UPDATE 在前，主键先撞、
        // 界面看到的是数据库原始错误，下面那句人话根本到不了）。
        let dup: Option<i64> = query_one(
            &tx,
            "SELECT 1 FROM agent_tags WHERE agent_id = ?1 AND tag = ?2 AND tag != ?3 LIMIT 1",
            params![agent_id, new, old],
            |row| row.get(0),
        )?;
        if dup.is_some() {
            return Err(format!("「{agent_id}」已经带着「{new}」这个标签"));
        }
        let rows = tx
            .execute(
                "UPDATE agent_tags SET tag = ?3, updated_at = ?4 WHERE agent_id = ?1 AND tag = ?2",
                params![agent_id, old, new, at],
            )
            .map_err(db_err)?;
        if rows == 0 {
            return Err(format!("「{agent_id}」身上没有「{old}」这个标签"));
        }
        tx.commit().map_err(db_err)
    }

    /// 删掉智能体的一个标签。不在 → 返回 `false`（调用方回「本来就没有」）；删了返回 `true`。
    pub fn delete_agent_tag(&self, agent_id: &str, tag: &str) -> Result<bool, String> {
        let conn = self.connect()?;
        let rows = conn
            .execute(
                "DELETE FROM agent_tags WHERE agent_id = ?1 AND tag = ?2",
                params![agent_id, tag],
            )
            .map_err(db_err)?;
        Ok(rows > 0)
    }

    /// 台账里与一个任务相关的记录（旧→新，最近 [`DISPATCH_RECORDS_READ_LIMIT`] 笔）。
    /// 「相关」按 [`task_record_scope`] 给的两份清单过滤：智能体在任务的默认执行者 /
    /// 各步骤执行者里，或角色是步骤里出现过的、或这些智能体现挂的标签（走查 B6：主会话
    /// 每轮为【执行者推荐】读台账，别的任务的历史不进来、台账只增不删也不整表读）。
    /// 标签事件也在表里（kind 不同），推荐计算自己滤。
    pub fn list_dispatch_records_for(
        &self,
        agents: &[String],
        roles: &[String],
    ) -> Result<Vec<RecordRow>, String> {
        if agents.is_empty() && roles.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.connect()?;
        let mut where_parts: Vec<String> = Vec::new();
        let mut binds: Vec<String> = Vec::new();
        if !agents.is_empty() {
            where_parts.push(format!(
                "(agent_id IN ({0}) OR previous_agent IN ({0}))",
                placeholders(agents.len())
            ));
            binds.extend(agents.iter().cloned());
            binds.extend(agents.iter().cloned());
        }
        if !roles.is_empty() {
            where_parts.push(format!("role_tag IN ({})", placeholders(roles.len())));
            binds.extend(roles.iter().cloned());
        }
        // 最近 N 笔（新的在前取限量），再转回旧→新交给推荐计算（排序对顺序不敏感，
        // 保持与旧全表读同一份顺序语义）。
        let sql = format!(
            "SELECT agent_id, previous_agent, role_tag, kind, source, at FROM (\
             SELECT agent_id, previous_agent, role_tag, kind, source, at, id FROM agent_task_records \
             WHERE {} ORDER BY at DESC, id DESC LIMIT {}) ORDER BY at, id",
            where_parts.join(" OR "),
            DISPATCH_RECORDS_READ_LIMIT,
        );
        let bind_refs: Vec<&dyn rusqlite::ToSql> =
            binds.iter().map(|b| b as &dyn rusqlite::ToSql).collect();
        query_all(&conn, &sql, bind_refs.as_slice(), |row| {
            Ok(RecordRow {
                agent_id: row.get(0)?,
                previous_agent: row.get(1)?,
                role_tag: row.get(2)?,
                kind: row.get(3)?,
                source: row.get(4)?,
                at: row.get(5)?,
            })
        })
    }
}

/// 台账按任务读的限量（走查 B6）：最近 500 笔。台账只增不删，全表读会随使用时长线性涨；
/// 推荐只看「当前任务相关的智能体 / 角色」，再往前的历史不参与计分。
pub(crate) const DISPATCH_RECORDS_READ_LIMIT: i64 = 500;

/// 一个任务相关的台账过滤口径（走查 B6，用户裁决「只读当前任务的数据」）：任务的默认
/// 执行者与各步骤执行者，加上步骤里出现过的角色、这些智能体现挂着的角色标签。空清单一并
/// 由 [`Store::list_dispatch_records_for`] 兜住（直接回空）。
pub(crate) fn task_record_scope(
    task: &super::model::Task,
    steps: &[super::model::Step],
    tags: &[AgentTagRow],
) -> (Vec<String>, Vec<String>) {
    let mut agents: Vec<String> = Vec::new();
    let mut roles: Vec<String> = Vec::new();
    let push = |value: &Option<String>, out: &mut Vec<String>| {
        if let Some(v) = value.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
            if !out.iter().any(|x| x == v) {
                out.push(v.to_string());
            }
        }
    };
    push(&task.executor_agent_id, &mut agents);
    for step in steps {
        push(&step.agent_id, &mut agents);
        push(&step.role_tag, &mut roles);
    }
    // 这些智能体现挂着的标签也算任务相关角色：主智能体说了「以后这类活找它」，
    // 它在这个任务里的分派史按那个角色参与计分。
    for tag in tags {
        if agents.iter().any(|a| a == &tag.agent_id) && !roles.iter().any(|r| r == &tag.tag) {
            roles.push(tag.tag.clone());
        }
    }
    roles.sort();
    (agents, roles)
}

/// 用书名号包住角色名（推荐文本里给人 / 模型看）；名字里的书名号换成单书名号，不破坏排版。
fn quote(tag: &str) -> String {
    format!("「{}」", tag.replace('「', "『").replace('」', "』"))
}

/// 出方案材料里的【执行者推荐】段（确认15）的取料：按角色列出每个智能体被分派过多少次、
/// 最近一次什么时候；同一角色里净次数多的在前、一样多时最近用过的在前；只列
/// `dispatchable` 里（当时能被分派）且现在还带着这个角色标签的智能体。没有可推荐的
/// （没有标签、或标签的载体都不能被分派）→ 空清单（调用方整段不带）。
pub fn recommend_executors(
    records: &[RecordRow],
    tags: &[AgentTagRow],
    dispatchable: &[String],
) -> Vec<RoleRecommendation> {
    let usable = |agent: &str| dispatchable.iter().any(|a| a == agent);
    // 角色清单 = 现在还挂在某个（可被分派的）智能体身上的标签名；按名字排（输出稳定，对照样本才不抖）。
    let mut roles: Vec<String> = Vec::new();
    for tag in tags {
        if !usable(&tag.agent_id) {
            continue;
        }
        if !roles.iter().any(|r| r == &tag.tag) {
            roles.push(tag.tag.clone());
        }
    }
    roles.sort();
    let mut out = Vec::with_capacity(roles.len());
    for role in roles {
        // 这个角色下能被分派、且现在带着标签的智能体。
        let mut candidates: Vec<String> = tags
            .iter()
            .filter(|t| t.tag == role && usable(&t.agent_id))
            .map(|t| t.agent_id.clone())
            .collect();
        candidates.sort();
        candidates.dedup();
        let mut agents: Vec<AgentRecommendation> = candidates
            .into_iter()
            .map(|agent_id| {
                let mut score: i64 = 0;
                let mut last_at: Option<i64> = None;
                for record in records {
                    if record.kind != KIND_DISPATCH || record.role_tag != role {
                        continue;
                    }
                    if record.agent_id == agent_id {
                        score += 1;
                        last_at = Some(last_at.map_or(record.at, |prev| prev.max(record.at)));
                    }
                    // 被人在面板里从这个角色换下去：净次数 −1（验收 9 的「排序往后落」）。
                    if record.previous_agent.as_deref() == Some(agent_id.as_str()) {
                        score -= 1;
                    }
                }
                AgentRecommendation {
                    agent_id,
                    score,
                    last_at,
                }
            })
            .collect();
        // 净次数多的在前；一样多时最近用过的在前；再一样按 id 排（输出稳定）。
        agents.sort_by(|a, b| {
            b.score
                .cmp(&a.score)
                .then(b.last_at.cmp(&a.last_at))
                .then(a.agent_id.cmp(&b.agent_id))
        });
        out.push(RoleRecommendation { role, agents });
    }
    out
}

/// 推荐段的数据行（话术里 `{{recommendation_lines}}` 的值）：每个角色一行。
/// 没分派过的写「还没分派过」；`default_executor` 那一家标〔默认〕。
pub fn recommendation_lines(
    recommendations: &[RoleRecommendation],
    default_executor: &str,
) -> String {
    let mut out = String::new();
    for role in recommendations {
        out.push_str(&format!("- 角色{}：", quote(&role.role)));
        let items: Vec<String> = role
            .agents
            .iter()
            .map(|agent| {
                let mut text = if agent.score > 0 {
                    let recent = agent
                        .last_at
                        .and_then(format_recommendation_time)
                        .map(|t| format!("，最近 {t}"))
                        .unwrap_or_default();
                    format!("{}（{} 次{}）", agent.agent_id, agent.score, recent)
                } else {
                    format!("{}（还没分派过）", agent.agent_id)
                };
                if agent.agent_id == default_executor {
                    text.push_str("〔默认〕");
                }
                text
            })
            .collect();
        out.push_str(&items.join("、"));
        out.push('\n');
    }
    out
}

/// 推荐行里的时间：本地时区的「MM-DD HH:mm」（够认、不啰嗦）。
fn format_recommendation_time(at: i64) -> Option<String> {
    use chrono::TimeZone as _;
    chrono::Local
        .timestamp_millis_opt(at)
        .single()
        .map(|t| t.format("%m-%d %H:%M").to_string())
}

/// 时间线事件：智能体的标签有了变化（主智能体贴的、管理页加改删的）。
pub(crate) const AGENT_TAG_CHANGED_EVENT: &str = "agent_tag_changed";

impl super::CommandCenterService {
    /// 贴标签（v0.10.3 需求1，确认14）：主智能体的 `tag` 动作与智能体管理页的「加」共用这一份。
    /// 意思一样的（同名标签已经挂着）沿用已有的不重复起；无论新贴还是沿用，台账都记一笔
    /// `tag_add`，时间线写一句。返回是不是新贴的（`false` = 沿用已有的）。
    pub async fn lead_add_agent_tag(
        &self,
        task_id: &str,
        agent_id: &str,
        tag: &str,
        agent_label: String,
    ) -> Result<bool, String> {
        let tag = clean_role(Some(tag)).ok_or_else(|| "标签名不能是空的".to_string())?;
        let now = self.now();
        let agent = agent_id.to_string();
        let tag_for_db = tag.clone();
        let added = self
            .db(move |s| s.add_agent_tag(&agent, &tag_for_db, now))
            .await?;
        let (kind, detail) = (KIND_TAG_ADD, None);
        let text = tag_event_text(kind, &agent_label, &tag, detail);
        let record = NewTagRecord {
            task_id: task_id.to_string(),
            agent_id: agent_id.to_string(),
            kind,
            tag: tag.clone(),
            detail: detail.map(str::to_string),
        };
        let event = NewEvent::new(
            task_id,
            None,
            AGENT_TAG_CHANGED_EVENT,
            text,
            Some(serde_json::json!({ "agent_id": agent_id, "tag": tag })),
            now,
        );
        let written = self
            .db(move |s| {
                s.insert_tag_record(&record, now)?;
                s.add_event(&event)
            })
            .await?;
        if let Some(written) = written {
            self.emit_event(&written);
        }
        log::info!(
            "[command-center] agent_dataset: {}（智能体 {agent_id}，标签「{tag}」，任务 {task_id}）",
            if added { "贴了标签" } else { "沿用已有标签" },
        );
        Ok(added)
    }

    /// 改标签名（智能体管理页的「改」）：台账记 `tag_rename`（detail 记旧名），时间线写一句。
    /// 返回时间线那句话。
    pub async fn rename_agent_tag(
        &self,
        agent_id: &str,
        old: &str,
        new: &str,
        agent_label: String,
    ) -> Result<String, String> {
        let new = clean_role(Some(new)).ok_or_else(|| "标签名不能是空的".to_string())?;
        let now = self.now();
        let agent = agent_id.to_string();
        let old_tag = old.to_string();
        let new_for_db = new.clone();
        self.db(move |s| s.rename_agent_tag(&agent, &old_tag, &new_for_db, now))
            .await?;
        let text = tag_event_text(KIND_TAG_RENAME, &agent_label, &new, Some(old));
        let record = NewTagRecord {
            task_id: String::new(),
            agent_id: agent_id.to_string(),
            kind: KIND_TAG_RENAME,
            tag: new.clone(),
            detail: Some(old.to_string()),
        };
        // 标签可以在任务外改（管理页）：没有任务挂时间线，事件不落；台账照记（task_id 留空）。
        // （走查 B9：修复前这里还拼了一个 `event` 又 `let _ = event;` 扔掉。）
        self.db(move |s| s.insert_tag_record(&record, now)).await?;
        log::info!(
            "[command-center] agent_dataset: 标签改名（智能体 {agent_id}，「{old}」→「{new}」）"
        );
        Ok(text)
    }

    /// 删标签（智能体管理页的「删」）：台账记 `tag_remove`。标签不在 → `Ok(false)`（调用方回
    /// 「本来就没有」）。返回时间线那句话（任务里删的才有意义；这里只管台账与日志）。
    pub async fn delete_agent_tag(
        &self,
        agent_id: &str,
        tag: &str,
        agent_label: String,
    ) -> Result<bool, String> {
        let now = self.now();
        let agent = agent_id.to_string();
        let tag_name = tag.to_string();
        let removed = self
            .db(move |s| s.delete_agent_tag(&agent, &tag_name))
            .await?;
        if !removed {
            return Ok(false);
        }
        let record = NewTagRecord {
            task_id: String::new(),
            agent_id: agent_id.to_string(),
            kind: KIND_TAG_REMOVE,
            tag: tag.to_string(),
            detail: None,
        };
        self.db(move |s| s.insert_tag_record(&record, now)).await?;
        let _ = agent_label;
        log::info!("[command-center] agent_dataset: 删了标签（智能体 {agent_id}，「{tag}」）");
        Ok(true)
    }

    /// 全部标签（智能体管理页读）。
    pub async fn agent_tags(&self) -> Result<Vec<AgentTagRow>, String> {
        self.db(|s| s.list_agent_tags()).await
    }
}

/// 标签事件的时间线那句话（`agent_tag_changed` 事件用）：加 / 改 / 删各一句，点名智能体与标签。
/// `agent_label` 是智能体的显示名（叫不出时调用方给中性占位）。
pub fn tag_event_text(kind: &str, agent_label: &str, tag: &str, detail: Option<&str>) -> String {
    let tag = quote(tag);
    match kind {
        KIND_TAG_ADD => format!("给 {agent_label} 贴了标签{tag}"),
        KIND_TAG_RENAME => {
            let old = detail.map(quote).unwrap_or_default();
            format!("{agent_label} 的标签{old}改名为{tag}")
        }
        KIND_TAG_REMOVE => format!("把 {agent_label} 的标签{tag}删掉了"),
        _ => format!("{agent_label} 的标签{tag}有了变动"),
    }
}
