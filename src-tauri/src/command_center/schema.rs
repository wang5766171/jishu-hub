//! 任务档案库的表结构与版本迁移（`store.rs` 的同一个 `impl Store`）。
//!
//! 版本记在 `PRAGMA user_version`。v1 建表；v2（v0.10.0 评审修复轮）给请求表
//! 原地加三列；v3（v0.10.0 任务批次（原「需求3」））加批次表、给步骤表原地加批次号，存量
//! 任务各自回填成第 1 批；v4（v0.10.0 公司实测反馈轮第 1 条）给任务表原地加「自动执行」
//! 一列（按任务记「方案出来直接开始、不再确认」）；v5 给任务表加定格的执行模型；v6（v0.10.0 需求2
//! 装包后反馈）加主智能体会话的标记表；v7（v0.10.1 需求4 按步骤指定执行智能体）给任务表原地加
//! 「执行者方式」一列，存量任务都是统一执行者；v8（v0.10.1 需求4 评审修复后的真机回归）给任务表
//! 原地加「方案确认过没有」一列；v9（v0.10.1 需求11 会话列表优化）加有标记的会话表（现在只有「归档」
//! 一种标记）、给任务表原地加「已归档」一列；v10（v0.10.2 需求15 任务指挥台逻辑优化，批次01 与
//! 批次02 的六样一次做完，见 [`MIGRATE_V9_TO_V10`]）加方案修订表、停下的说明表，给任务表加
//! 「当前修订号」「主会话上次看过」，给步骤表加「服务商 / 模型」，并把存量的方案记录与步骤编号
//! 一次性整理进去；v11（v0.10.2 需求16 Worktree 模式）给任务表加「Worktree 模式」「集成分支」、给步骤表
//! 加工作树五列、加活实例表；v12（v0.10.3 需求19 任务分组）加分组表、给任务表原地加
//! 「属于哪个分组」一列。v13（v0.10.3 需求2 主智能体作为统一控制中枢，前半）加**往来记录表**
//! `interactions`——主智能体和执行者的每一次往来（方向 / 类型 / 子类 / 哪一步 / 对方 / 内容全文 /
//! 调度动作的最终结果）在发生的那一刻由引擎落一条，主会话的往来卡片和看板往来读的是同一份。以后加版本时在 [`MIGRATION_STEPS`] 上补一步原地迁移——
//! 不 DROP、不重建（任务档案是不可再生的长期数据，重建等于清空用户档案）。每一级迁移是一个事务
//! （语句和版本号同生同灭），做到一半失败不留半截。
//! 单独成文件只是为了让 `store.rs` 不越过千行。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, Transaction, TransactionBehavior};

use super::store::Store;

/// 当前程序支持的档案库版本（`PRAGMA user_version`）。
pub const SCHEMA_VERSION: i64 = 15;

/// 等锁的时间：同进程内多个后台任务各开连接写同一个库时靠它排队。
const BUSY_TIMEOUT_MS: u64 = 5000;

const CREATE_V1: &str = "
CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL, goal TEXT NOT NULL, acceptance TEXT,
    project_scope TEXT NOT NULL, tier TEXT NOT NULL, status TEXT NOT NULL,
    dispatcher_agent_id TEXT NOT NULL, dispatcher_provider TEXT, dispatcher_model TEXT,
    dispatcher_session_id TEXT, executor_agent_id TEXT, plan_summary TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER,
    known_projects TEXT NOT NULL, known_agents TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS steps (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, position INTEGER NOT NULL,
    title TEXT NOT NULL, instruction TEXT NOT NULL, project_path TEXT NOT NULL,
    depends_on TEXT NOT NULL, agent_id TEXT, status TEXT NOT NULL,
    attempt INTEGER NOT NULL, rework_rounds INTEGER NOT NULL, session_id TEXT,
    result_summary TEXT, error TEXT, attention TEXT NOT NULL,
    suspected_stuck INTEGER NOT NULL, stuck_since INTEGER, lease_token TEXT,
    lease_at INTEGER, last_progress_at INTEGER, started_at INTEGER,
    finished_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_steps_task ON steps(task_id, position);
CREATE INDEX IF NOT EXISTS idx_steps_status ON steps(status);
CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, step_id TEXT,
    at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, data TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id, seq);
CREATE TABLE IF NOT EXISTS requests (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, step_id TEXT,
    session_key TEXT NOT NULL, kind TEXT NOT NULL, request_key TEXT NOT NULL,
    payload TEXT NOT NULL, state TEXT NOT NULL, tier TEXT NOT NULL,
    dispatcher_summary TEXT, dispatcher_suggestion TEXT, final_answer TEXT,
    created_at INTEGER NOT NULL, resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_requests_task ON requests(task_id, created_at);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS dispatcher_turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, at INTEGER NOT NULL,
    kind TEXT NOT NULL, step_id TEXT, prompt TEXT NOT NULL, output TEXT, ok INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dispatcher_turns_task ON dispatcher_turns(task_id, id);
";

/// v1 → v2：`requests` 原地加三列（风险分级、因高风险转交的原因、分派者的理由）。
/// 旧行原样保留，新列取默认值（`risk` = `normal`）。
const MIGRATE_V1_TO_V2: &str = "
ALTER TABLE requests ADD COLUMN risk TEXT NOT NULL DEFAULT 'normal';
ALTER TABLE requests ADD COLUMN escalated_reason TEXT;
ALTER TABLE requests ADD COLUMN dispatcher_reason TEXT;
";

/// v2 → v3（v0.10.0 任务批次（原「需求3」））：加批次表；步骤表原地加批次号；存量任务各自
/// 回填成第 1 批（没有单独的要求——它的要求就是任务目标），状态取任务此刻的状态。
/// 新建的库刚建完 v1 的表、还没有任务，回填那一句什么都不写。
const MIGRATE_V2_TO_V3: &str = "
CREATE TABLE IF NOT EXISTS batches (
    task_id TEXT NOT NULL, no INTEGER NOT NULL, instruction TEXT,
    status TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY (task_id, no)
);
ALTER TABLE steps ADD COLUMN batch_no INTEGER NOT NULL DEFAULT 1;
INSERT INTO batches (task_id, no, instruction, status, created_at)
    SELECT id, 1, NULL, status, created_at FROM tasks;
";

/// v3 → v4（v0.10.0 公司实测反馈轮第 1 条）：任务表原地加「自动执行」。旧行都是「不自动」
/// （原来那个全局的「先确认方案」开关随之取消——按任务记，不再影响所有任务）。
const MIGRATE_V3_TO_V4: &str = "
ALTER TABLE tasks ADD COLUMN auto_run INTEGER NOT NULL DEFAULT 0;
";

/// v4 → v5（v0.10.0 公司实测反馈轮第 3 / 4 / 7 条）：任务表原地加「定格的执行模型」两列。
/// 旧行两列为空 = 这个任务照旧跟随全局激活模型（不追溯）。
const MIGRATE_V4_TO_V5: &str = "
ALTER TABLE tasks ADD COLUMN executor_provider TEXT;
ALTER TABLE tasks ADD COLUMN executor_model TEXT;
";

/// v5 → v6：主智能体会话的标记表——按**会话号**记
/// 「这条会话是某个任务里主智能体的会话」，常规会话区据此不列它（不看它在哪个目录：主智能体的
/// 工作目录里照样能有人的普通会话）。存量任务里记了会话号的，原样补进标记表；没记会话号的旧任务
/// 不在这一步里猜（它们的会话由启动时的一次性补标处理，见 `Store::backfill_lead_marks_once`）。
/// 标记不随任务删：删任务不删会话文件，标记就得跟着会话文件留下来。
const MIGRATE_V5_TO_V6: &str = "
CREATE TABLE IF NOT EXISTS lead_sessions (
    session_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, marked_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO lead_sessions (session_id, task_id, marked_at)
    SELECT dispatcher_session_id, id, updated_at FROM tasks
    WHERE dispatcher_session_id IS NOT NULL AND dispatcher_session_id != '';
";

/// v6 → v7（v0.10.1 需求4「按步骤指定执行智能体」）：任务表原地加「执行者方式」。存量任务都是统一
/// 执行者（引入之前的任务全部步骤用同一个执行智能体），默认值就是它；步骤自己的执行者列早就有，不动。
const MIGRATE_V6_TO_V7: &str = "
ALTER TABLE tasks ADD COLUMN executor_mode TEXT NOT NULL DEFAULT 'unified';
";

/// v7 → v8（v0.10.1 需求4 评审修复后的真机回归）：任务表原地加「方案确认过没有」。巡检按它按住没人
/// 确认的方案；以前只看任务状态是不是「方案待确认」，调整方案把状态改成「分派中」的那几分钟就按不住了。
///
/// 存量任务只给两种回填成「没确认」：停在「方案待确认」的；停在「分派中」、有方案，而且按时间线看人没
/// 确认过的（最后一次「方案出来了，等人确认」之后没有「人确认了方案」）——那是调整方案调到一半应用就
/// 关了。其余都算确认过、升级前后行为不变：已经开跑过的照旧跑，勾了自动执行的不用确认；停在「分派中」
/// 但方案早就确认过的（在跑的方案再调整）重起之后照旧接着跑。没有方案的任务这一列没有意义，之后方案
/// 一落地就按落地结果写（`store::write_plan_rows`）。
const MIGRATE_V7_TO_V8: &str = "
ALTER TABLE tasks ADD COLUMN plan_confirmed INTEGER NOT NULL DEFAULT 1;
UPDATE tasks SET plan_confirmed = 0
WHERE status = 'confirming'
   OR (status = 'dispatching'
       AND EXISTS (SELECT 1 FROM steps s WHERE s.task_id = tasks.id)
       AND COALESCE((SELECT MAX(seq) FROM events e
                     WHERE e.task_id = tasks.id AND e.kind = 'plan_awaiting_confirmation'), 0)
           > COALESCE((SELECT MAX(seq) FROM events e
                       WHERE e.task_id = tasks.id AND e.kind = 'plan_confirmed'), 0));
";

/// v8 → v9（v0.10.1 需求11 会话列表优化）：归档。会话这一侧加一张**有标记的会话表**——一行是「会话号 +
/// 标记种类」，现在只有「归档」（`archived`）一种；和主智能体会话的标记表（[`MIGRATE_V5_TO_V6`] 的
/// `lead_sessions`）一个存法，按**会话号**记。以后会话上再有别的标记，往这张表里加一种就行，表结构不用再动。
/// 任务这一侧在任务行上原地加「已归档」一列，存量任务都是「没归档」。只是加表、加列，不动任何一行存量数据
/// （读写在 `archive.rs`）。
const MIGRATE_V8_TO_V9: &str = "
CREATE TABLE IF NOT EXISTS session_marks (
    session_id TEXT NOT NULL, kind TEXT NOT NULL, marked_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, kind)
);
ALTER TABLE tasks ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
";

/// v9 → v10（v0.10.2 需求15 任务指挥台逻辑优化；02 第 2 节 = 批次01 的三样 + 第 18 节 = 批次02 的
/// 三样，**一次迁移做完**——已经升过的库不会再跑同一条迁移，所以两批的迁移内容开工前一起定清楚）：
///
/// - **方案修订记录**（新表 `plan_revisions`）：每改一次方案记一行（谁、什么时候、为什么、一句话摘要、
///   当时的完整方案）；点「开始执行」那一刻把任务上的设置整份存进当前一版的 `settings_json`。
///   升级时把时间线上已有的 `plan_adopted`（`data` 是完整方案快照，`dispatch.rs` 的 record）按先后
///   回填成修订行（第 1 版起）：`source` 按原记录推断（调整过的 = 主智能体调整；批次号大于 1 =
///   安排下一批；其余 = 初次出方案），`actor` 记主智能体。快照的步骤位置：第 1 版按步骤行**重排前**
///   的编号对（这就是「重排前的完整编号留在方案修订记录里」的落点，`<任务>-<方案 id>` 与撞名后缀
///   `~n`、批次前缀 `<任务>-b<n>-<方案 id>` 都认，对不上的按方案自身次序 1 … N）；后续版本按方案
///   自身的次序。字段名与 [`super::plan_revisions::PlanSnapshotStep`] 序列化后的形状一致（camelCase）。
/// - **停下的说明**（新表 `step_stops`，批次02）：升级前不回填，从升级以后才开始记。
/// - **任务上的两列**：`plan_revision` 当前是第几版（回填出最新一版，没有方案记录的为 0）、
///   `lead_seen_at` 主会话上次看过的时间（批次02 用，先加列）。
/// - **步骤上的两列**：`provider` / `model` 这一步指定的服务商与模型（空 = 照任务规则）。
/// - **位置重排**：每个任务的步骤按现有先后（批次、原位置）改成连续的 1 … N。用一张临时表先冻结
///   新编号再 UPDATE——边读边写同一张表会读到改了一半的旧值。
const MIGRATE_V9_TO_V10: &str = "
CREATE TABLE IF NOT EXISTS plan_revisions (
    task_id TEXT NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL,
    source TEXT NOT NULL, actor TEXT NOT NULL, reason TEXT, summary TEXT NOT NULL,
    plan_json TEXT NOT NULL, settings_json TEXT,
    PRIMARY KEY (task_id, revision)
);
CREATE TABLE IF NOT EXISTS step_stops (
    id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, step_id TEXT NOT NULL,
    at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, suggestion TEXT,
    by TEXT NOT NULL, resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_step_stops_step ON step_stops(step_id);
ALTER TABLE tasks ADD COLUMN plan_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN lead_seen_at INTEGER;
ALTER TABLE steps ADD COLUMN provider TEXT;
ALTER TABLE steps ADD COLUMN model TEXT;
INSERT INTO plan_revisions (task_id, revision, created_at, source, actor, reason, summary, plan_json, settings_json)
SELECT e.task_id,
       (SELECT COUNT(*) FROM events e0
         WHERE e0.task_id = e.task_id AND e0.kind = 'plan_adopted' AND e0.seq <= e.seq),
       e.at,
       CASE
         WHEN json_extract(e.data, '$.adjusted') IN (1, 'true') THEN 'lead_replan'
         WHEN COALESCE(json_extract(e.data, '$.batch_no'), 1) > 1 THEN 'batch'
         ELSE 'initial'
       END,
       'lead',
       json_extract(e.data, '$.reason'),
       '共 ' || COALESCE(json_array_length(e.data, '$.plan.steps'), 0) || ' 步',
       json_object('steps', (
           SELECT json_group_array(json_object(
                      'id', json_extract(value, '$.id'),
                      'position', CASE WHEN NOT EXISTS (
                              SELECT 1 FROM events earlier
                               WHERE earlier.task_id = e.task_id
                                 AND earlier.kind = 'plan_adopted' AND earlier.seq < e.seq
                          ) THEN COALESCE((
                              SELECT s.position FROM steps s
                               WHERE s.task_id = e.task_id
                                 AND (s.id = e.task_id || '-' || json_extract(value, '$.id')
                                   OR s.id GLOB e.task_id || '-' || json_extract(value, '$.id') || '~*'
                                   OR s.id = e.task_id || '-b'
                                      || COALESCE(json_extract(e.data, '$.batch_no'), 1)
                                      || '-' || json_extract(value, '$.id')
                                   OR s.id GLOB e.task_id || '-b'
                                      || COALESCE(json_extract(e.data, '$.batch_no'), 1)
                                      || '-' || json_extract(value, '$.id') || '~*')
                               ORDER BY s.id LIMIT 1), json_each.key + 1)
                          ELSE json_each.key + 1 END,
                      'title', json_extract(value, '$.title'),
                      'instruction', json_extract(value, '$.instruction'),
                      'project', json_extract(value, '$.project'),
                      'dependsOn', json_extract(value, '$.depends_on'),
                      'agentId', json_extract(value, '$.agent'),
                      'provider', NULL,
                      'model', NULL
                  ))
             FROM json_each(e.data, '$.plan.steps')
       )),
       NULL
  FROM events e
 WHERE e.kind = 'plan_adopted' AND json_valid(e.data) AND json_type(e.data, '$.plan.steps') = 'array';
UPDATE tasks SET plan_revision =
    COALESCE((SELECT MAX(revision) FROM plan_revisions WHERE task_id = tasks.id), 0);
CREATE TEMP TABLE renumber_map AS
SELECT id AS step_id,
       ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY batch_no, position, id) AS new_pos
  FROM steps;
UPDATE steps SET position = (SELECT new_pos FROM renumber_map WHERE step_id = steps.id);
";

/// v10 → v11（v0.10.2 需求16 Worktree 模式，02 第 5 节）：任务表原地加「Worktree 模式」与「集成分支」，
/// 步骤表原地加工作树五列（树的路径、分支名、从哪个提交拉的、共用时的组名、租约归属的实例号），
/// 加「活实例」表（一个步骤一个执行者：每个机枢进程启动时登记、每隔几秒心跳、退出时删；心跳过期的算死）。
/// 纯加列加表，不动任何一行存量数据：存量任务都是「没开 Worktree 模式」，存量步骤都没有树。
const MIGRATE_V10_TO_V11: &str = "
ALTER TABLE tasks ADD COLUMN worktree_mode INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN integration_branch TEXT;
ALTER TABLE steps ADD COLUMN worktree_path TEXT;
ALTER TABLE steps ADD COLUMN worktree_branch TEXT;
ALTER TABLE steps ADD COLUMN base_commit TEXT;
ALTER TABLE steps ADD COLUMN worktree_group TEXT;
ALTER TABLE steps ADD COLUMN lease_owner TEXT;
CREATE TABLE IF NOT EXISTS live_instances (
    instance_id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL
);
";

/// v11 → v12（v0.10.3 需求19 任务分组）：加一张**分组表** `task_groups`（每行一个分组：号、名字、
/// 建的时间——顺序按建的先后，同毫秒按落库先后，见 `task_groups.rs` 的读法）、任务表原地加
/// 「属于哪个分组」一列（`group_id`，空 = 没进分组）。一个任务只在一个分组里：一列装得下，
/// 挪分组 / 移出就是改这一列（定向写点在 `task_groups.rs`，整行覆盖不碰它）。纯加表加列，
/// 不动任何一行存量数据：存量任务都不在分组里。
const MIGRATE_V11_TO_V12: &str = "
CREATE TABLE IF NOT EXISTS task_groups (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL
);
ALTER TABLE tasks ADD COLUMN group_id TEXT;
";

/// v12 → v13（v0.10.3 需求2 前半）：加**往来记录表** `interactions`——主智能体和执行者的每一次往来
/// 在发生的那一刻由引擎落一条（方向 / 类型 / 子类 / 哪一步 / 对方 / 内容全文照实），主会话的往来
/// 卡片读它合成（`talk.rs` 的投影），看板往来（后半）读同一份。调度动作族的记录带最终结果两列
/// （受理中 → 成了带结果一句 / 没成带原因）。纯加表，不动任何一行存量数据：存量任务没有往来
/// 记录，卡片从升级以后的新往来开始出现（旧往来在时间线里照旧）。只追加（`INSERT`），读按任务
/// 升序，没有更新 / 删除的路径。
const MIGRATE_V12_TO_V13: &str = "
CREATE TABLE IF NOT EXISTS interactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, step_id TEXT, step_no INTEGER,
    at INTEGER NOT NULL, direction TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL,
    counterpart TEXT, summary TEXT NOT NULL, content TEXT NOT NULL,
    result_state TEXT, result_note TEXT
);
CREATE INDEX IF NOT EXISTS idx_interactions_task ON interactions(task_id, id);
";

/// v13 → v14（v0.10.3 需求10）：给步骤表加「沿用谁」一列 `session_from`——记被沿用那一步的步骤 id。
/// 沿用会话的步骤在方案落地（或人直接调整、克隆）时把被沿用那步的会话号抄到自己的 `session_id`
/// 上（同一条会话往下记），`session_from` 留着来源，界面上「沿用第 N 步的会话」小字、执行者第一轮
/// 的「这个会话之前做的是第 N 步」附注、被沿用的树不清都按它认。存量步骤没有来源 = 新会话，原样。
const MIGRATE_V13_TO_V14: &str = "
ALTER TABLE steps ADD COLUMN session_from TEXT;
";

/// v14 → v15（v0.10.3 需求1 主智能体分派执行者与智能体标签）：加**智能体任务数据集**的两张表、
/// 给步骤表原地加「担的角色」一列——
///
/// - `agent_task_records`：每次分派落定记一笔（哪个智能体、它在这一步担的角色标签、这一步的标题、
///   来源四种之一：`named` 你点名的 / `previous` 按你以前说的 / `recommended` 按推荐的 / `changed`
///   你后来改的，确认16）；人在方案面板里换掉某一步的执行者也记一笔（`source = 'changed'`，
///   `previous_agent` 记换下的是谁，推荐排序按它把被换下的人往后挪）；标签增删改也记（`kind`
///   取 `tag_add` / `tag_rename` / `tag_remove`，这三种没有来源与步骤）。读写与推荐计算在
///   `agent_dataset.rs`。
/// - `agent_tags`：智能体身上的标签（主智能体遵从要求后贴的，名字由它起、意思一样的沿用已有的，
///   确认14；智能体管理页能看、能加、能改、能删）。按（智能体，标签名）一行；改名就是改这一行的名字。
/// - 步骤行的 `role_tag`：方案里这一步担的角色（主智能体写 `role` 字段带进来的，空 = 没写）。
///   方案面板换人时数据集那一笔按它记角色，不用再猜。
///
/// 纯加表加列，不动任何一行存量数据：存量任务没有分派记录，存量步骤没写过角色，存量智能体没有标签——
/// 推荐从升级以后的新记录开始算。这张表会涨（几周几百到几千笔，规划期 01 的核查 4），按
/// （智能体，角色）建索引给推荐算排序用。
const MIGRATE_V14_TO_V15: &str = "
CREATE TABLE IF NOT EXISTS agent_task_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL DEFAULT '', step_id TEXT,
    step_no INTEGER, agent_id TEXT NOT NULL, previous_agent TEXT,
    role_tag TEXT NOT NULL DEFAULT '', step_title TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL, source TEXT, detail TEXT, at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_task_records_role ON agent_task_records(agent_id, role_tag, kind);
CREATE TABLE IF NOT EXISTS agent_tags (
    agent_id TEXT NOT NULL, tag TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY (agent_id, tag)
);
ALTER TABLE steps ADD COLUMN role_tag TEXT;
";

impl Store {
    /// 打开（必要时创建）档案库并迁移到当前版本。版本过高时返回错误。
    pub fn open<P: Into<PathBuf>>(path: P) -> Result<Store, String> {
        let path = path.into();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("无法创建任务档案库所在目录：{e}"))?;
            }
        }
        let conn = Connection::open(&path).map_err(|e| format!("无法打开任务档案库：{e}"))?;
        Self::tune(&conn)?;
        // 读写各开连接：WAL 让读不被写挡住。个别文件系统不支持时退回默认
        // 日志模式，靠 busy_timeout 排队，不算错误。
        let _ = conn.query_row("PRAGMA journal_mode=WAL", [], |_| Ok(()));
        Self::migrate(&conn)?;
        Ok(Store { path })
    }

    /// 档案库文件路径（测试用：直接开连接核对落库结果）。
    #[cfg(test)]
    pub fn db_path(&self) -> &std::path::Path {
        &self.path
    }

    fn tune(conn: &Connection) -> Result<(), String> {
        conn.busy_timeout(std::time::Duration::from_millis(BUSY_TIMEOUT_MS))
            .map_err(|e| format!("设置任务档案库等锁时间失败：{e}"))
    }

    pub(super) fn connect(&self) -> Result<Connection, String> {
        let conn = Connection::open(&self.path).map_err(|e| format!("无法打开任务档案库：{e}"))?;
        Self::tune(&conn)?;
        Ok(conn)
    }

    /// 逐级迁移到 [`SCHEMA_VERSION`]：v1 建表，v2 给请求表原地加列，v3 加批次，v4 给任务表加「自动执行」，
    /// v5 给任务表加定格的执行模型，v6 加主智能体会话的标记表并从存量任务回填，v7 给任务表加「执行者方式」，
    /// v8 给任务表加「方案确认过没有」并回填，v9 加有标记的会话表、给任务表加「已归档」，v10 加方案修订
    /// 表与停下的说明表、回填存量方案记录、重排步骤编号，v11 加任务的 Worktree 模式两列、步骤的工作树
    /// 五列与活实例表，v12 加任务分组表与任务表上的分组列，v13 加往来记录表，v14 给步骤表加
    /// 「沿用谁」一列（v0.10.3 需求10）。
    /// 以后加版本时在 [`MIGRATION_STEPS`] 上补一步原地迁移即可——不 DROP、不重建
    /// （任务档案是不可再生的长期数据）。
    ///
    /// 每一级是一个事务：这一级的语句和「版本号 = 这一级」同生同灭。做到一半失败（磁盘满、被杀毒
    /// 软件占住、这一刻断电）就整级回滚，下次启动从这一级重来。收口批评审 R-A P1-1：此前每句各自
    /// 生效、版本号最后才写，中途失败一次之后再启动会撞上「上一次已经加过的列」，指挥台再也打不开。
    pub fn migrate(conn: &Connection) -> Result<(), String> {
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(|e| format!("读取任务档案库版本失败：{e}"))?;
        if version > SCHEMA_VERSION {
            return Err(format!(
                "任务档案库的版本（{version}）高于当前程序支持的版本（{SCHEMA_VERSION}），请先升级应用"
            ));
        }
        let mut current = version;
        for (target, sql, failure) in MIGRATION_STEPS {
            if current >= target {
                continue;
            }
            apply_migration_step(conn, target, sql).map_err(|e| format!("{failure}：{e}"))?;
            current = target;
        }
        Ok(())
    }
}

/// (迁到哪一版, 这一级的语句, 失败时的说明)，按先后排。新建的库从 v0 起一级一级走到最新。
const MIGRATION_STEPS: [(i64, &str, &str); 15] = [
    (1, CREATE_V1, "初始化任务档案库失败"),
    // v1 → v2（v0.10.0 评审修复轮 R2 / R5）：请求表原地加三列。
    (2, MIGRATE_V1_TO_V2, "升级任务档案库到 v2 失败"),
    // v2 → v3（v0.10.0 任务批次（原「需求3」））：批次表、步骤的批次号、存量任务回填第 1 批。
    (3, MIGRATE_V2_TO_V3, "升级任务档案库到 v3 失败"),
    // v3 → v4（v0.10.0 公司实测反馈轮第 1 条）：任务表原地加「自动执行」。
    (4, MIGRATE_V3_TO_V4, "升级任务档案库到 v4 失败"),
    // v4 → v5（v0.10.0 公司实测反馈轮第 3 / 4 / 7 条）：任务表原地加定格的执行模型。
    (5, MIGRATE_V4_TO_V5, "升级任务档案库到 v5 失败"),
    // v6（v0.10.0 需求2 装包后反馈）：主智能体会话的标记表，存量任务的会话号回填。
    (6, MIGRATE_V5_TO_V6, "升级任务档案库到 v6 失败"),
    // v7（v0.10.1 需求4 按步骤指定执行智能体）：任务表原地加「执行者方式」。
    (7, MIGRATE_V6_TO_V7, "升级任务档案库到 v7 失败"),
    // v8（v0.10.1 需求4 评审修复后的真机回归）：任务表原地加「方案确认过没有」，存量任务回填。
    (8, MIGRATE_V7_TO_V8, "升级任务档案库到 v8 失败"),
    // v9（v0.10.1 需求11 会话列表优化）：有标记的会话表（现在只有「归档」一种），任务表原地加「已归档」。
    (9, MIGRATE_V8_TO_V9, "升级任务档案库到 v9 失败"),
    // v10（v0.10.2 需求15 任务指挥台逻辑优化）：方案修订表、停下的说明表、任务与步骤的新列，
    // 存量方案记录回填成修订行、步骤编号一次性重排。
    (10, MIGRATE_V9_TO_V10, "升级任务档案库到 v10 失败"),
    // v11（v0.10.2 需求16 Worktree 模式）：任务的 Worktree 模式与集成分支、步骤的工作树五列、活实例表。
    (11, MIGRATE_V10_TO_V11, "升级任务档案库到 v11 失败"),
    // v12（v0.10.3 需求19 任务分组）：分组表、任务表原地加「属于哪个分组」。
    (12, MIGRATE_V11_TO_V12, "升级任务档案库到 v12 失败"),
    // v13（v0.10.3 需求2 前半）：往来记录表（主会话的往来卡片与看板往来读的同一份）。
    (13, MIGRATE_V12_TO_V13, "升级任务档案库到 v13 失败"),
    // v14（v0.10.3 需求10 步骤沿用会话）：步骤表原地加「沿用谁」一列（被沿用那步的步骤 id）。
    (14, MIGRATE_V13_TO_V14, "升级任务档案库到 v14 失败"),
    // v15（v0.10.3 需求1 主智能体分派执行者与智能体标签）：智能体任务数据集两张表、步骤表的「担的角色」列。
    (15, MIGRATE_V14_TO_V15, "升级任务档案库到 v15 失败"),
];

/// 档案库文件在 hub 数据目录里的位置（整个程序只有这一处拼这个路径）。
pub fn db_path(hub_home: &Path) -> PathBuf {
    hub_home.join("command-center.db")
}

/// 只读打开档案库，读出全部打了标的会话号（主智能体会话）。给拿不到指挥台运行态的地方用——
/// 项目扫描在注册表里跑、没有应用状态。只读：不迁移、不建文件、不改一个字节；库不在、
/// 表还没有（库比当前程序旧）、打不开 → 空集（这一回扫描就当没有打了标的会话，列表那一层
/// 还会再按运行态滤一遍）。
pub(crate) fn marked_lead_sessions_on_disk(db_path: &Path) -> HashSet<String> {
    if !db_path.is_file() {
        return HashSet::new();
    }
    let read = || -> rusqlite::Result<HashSet<String>> {
        let conn = Connection::open_with_flags(
            db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.busy_timeout(Duration::from_millis(BUSY_TIMEOUT_MS))?;
        let mut stmt = conn.prepare("SELECT session_id FROM lead_sessions")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        let mut out = HashSet::new();
        for row in rows {
            out.insert(row?);
        }
        Ok(out)
    };
    read().unwrap_or_default()
}

/// 一级迁移：语句和版本号写在同一个事务里。先拿写锁（IMMEDIATE），免得做到一半才发现别人在写。
fn apply_migration_step(conn: &Connection, target: i64, sql: &str) -> rusqlite::Result<()> {
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    tx.execute_batch(sql)?;
    tx.execute_batch(&format!("PRAGMA user_version = {target};"))?;
    tx.commit()
}
