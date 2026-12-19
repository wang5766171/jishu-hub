//! v0.8.0 需求10：会话用量记账（SQLite，`~/.jishu-hub/usage.db`）。
//!
//! 开发原则：记录类数据优先 SQLite，不落 JSONL、不依赖
//! 前端存储。Rust 在 pi turn_end **分段级**记账（工具循环的中间段以 toolUse
//! 停止、不发 TurnComplete，按回合级记账会漏掉这些分段的生成量）。
//!
//! 表结构（初期一次设计完整，为会话索引等后续能力预留）：
//! - `session_usage`：会话聚合（精确 in/out/cache/cost + 水位 + 构成估算 +
//!   分段数/压缩次数）。
//! - `usage_segment`：每个生成分段一行（精确 usage + 内容块归因估算）。
//! - `usage_compaction`：每次压缩一行——压缩前后规模（pi 上报）、数据定位
//!   （first_kept_entry_id 保留边界条目）、生成摘要的调用开销。
//! - `usage_warm`：保温（cache_warm）用量一笔一行（v0.10.1 需求1 C-2）。
//!   **不并进 session_usage / usage_segment**——回合成本、分段数照旧不含它，
//!   读的时候另外汇总成保温各列；老库打开时补建这张表，历史条目不回填。
//!
//! 归因口径：in/out/cache/cost 为 API 上报的**精确值**；思考/文本/工具/
//! 工具结果为对消息内容块的**估算值**（≈2.5 字符/token 中英混合粗估，仅供
//! 构成对比，UI 标注「估算」）。工具分类：pi-mcp-adapter 注册的 MCP 工具
//! 在 toolCall 块上**无标志**（实测仅 type/id/name/arguments 四字段），按
//! 用户裁决暂统一归入工具桶；est_mcp_tool/mcp_calls 列保留为前向预留。

use rusqlite::{Connection, OptionalExtension};
use std::path::PathBuf;
use std::sync::Mutex;

#[derive(Debug, Clone, Default)]
pub struct SegmentUsage {
    pub stop_reason: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub total_tokens: u64,
    pub total_cost: f64,
    pub context_remaining: Option<u64>,
    pub context_window_total: Option<u64>,
    pub est_thinking: u64,
    pub est_text: u64,
    pub est_builtin_tool: u64,
    pub est_mcp_tool: u64,
    pub est_tool_results: u64,
    pub tool_calls: u64,
    pub mcp_calls: u64,
}

/// 压缩记录（来自 pi compaction_end 的 CompactionResult）。
#[derive(Debug, Clone, Default)]
pub struct CompactionRecord {
    pub reason: String,
    pub aborted: bool,
    /// 压缩前上下文规模（pi 上报，精确）。 */
    pub tokens_before: u64,
    /// 压缩后估算（pi estimatedTokensAfter）。 */
    pub tokens_after: u64,
    /// 数据定位：保留边界条目 id（压缩把该条目之前的历史摘要化）。 */
    pub first_kept_entry_id: Option<String>,
    /// 生成摘要的 LLM 调用开销（并入会话总量，明细 stop=compaction_summary）。 */
    pub summary_input: u64,
    pub summary_output: u64,
    pub summary_cost: f64,
    /// 摘要正文的估算规模。 */
    pub est_summary: u64,
}

/// 保温用量（v0.10.1 需求1 C-2）：pi 为了让提示缓存不过期，在空闲 / 流式输出时
/// 另外发的调用。pi 把它写进会话落盘的用量条目（`type: "usage"`，`kind: "cache_warm"`），
/// 经 `entry_appended` 事件报过来。**单独一类，不并进回合成本**；历史条目不回填。
#[derive(Debug, Clone, Default)]
pub struct WarmUsage {
    /// pi 的用量类别。只认 `cache_warm`（评审 B2-4：别的 kind 是扩展经 `pi.appendUsage()`
    /// 写的别的用量，不得以保温名义进账）；列留着供对账。
    pub kind: String,
    pub provider: String,
    pub model: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub total_tokens: u64,
    pub total_cost: f64,
    /// pi 在条目上带的说明（比如「extension override」）。
    pub note: Option<String>,
    /// pi 会话条目的 id（`entry.id`）——保温账本的防重键（评审 B2-5）：同一个会话里
    /// 同一个条目再送进来只记一笔。条目上没有 id 的是 `None`，不参与防重。
    pub entry_id: Option<String>,
}

#[derive(Debug, Clone, Default, serde::Serialize, PartialEq)]
pub struct SessionUsageRow {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub total_cost: f64,
    pub context_remaining: Option<u64>,
    pub context_window_total: Option<u64>,
    pub est_thinking: u64,
    pub est_text: u64,
    pub est_builtin_tool: u64,
    pub est_mcp_tool: u64,
    pub est_tool_results: u64,
    pub tool_calls: u64,
    pub mcp_calls: u64,
    pub segments: u64,
    pub compactions: u64,
    pub updated_at: i64,
    /// 保温花费（C-2）：单独一列，不包含在上面的回合用量和 total_cost 里。
    pub warm_input: u64,
    pub warm_output: u64,
    pub warm_cache_read: u64,
    pub warm_cache_write: u64,
    pub warm_cost: f64,
    pub warm_count: u64,
    /// 本轮花费（v0.10.1 需求1 C-3）：最近这一轮（你发一句到它答完）的生成分段成本，
    /// 是 total_cost 的一部分。回合花销挂件显示的就是它。
    pub turn_cost: f64,
    /// 本轮的输入 / 输出量（套套餐价格要用，不交给前端）。
    #[serde(skip)]
    pub turn_input: u64,
    #[serde(skip)]
    pub turn_output: u64,
    /// 这一行里的回合金额（total_cost、turn_cost）是不是按套餐价格重算过：是 → 元，不是 → 引擎按
    /// 模型价目记的美元。前端据此写货币符号。账本里读出来的行都是 false；只有给界面看的那一份
    ///（[`get_for_display`]）在套了套餐价时置 true。保温那一列永远不套，不在这个记号里。
    pub pricing_applied: bool,
}

struct UsageStore {
    conn: Mutex<Connection>,
}

/// 全局账本句柄（一次性初始化：第一个打开成功的线程放进来，之后共享同一份；
/// Arc 让 store() 的调用方各拿各的句柄、连接仍在里面那把互斥锁后面）。
static STORE: Mutex<Option<std::sync::Arc<UsageStore>>> = Mutex::new(None);

/// 打开失败的冷却缓存（B2-6① 2026-12-09 评审）：失败也记一笔（带时间）。没有它，
/// 数据库被别的程序锁着时，之后每个用量事件都重新打开、重跑全部建表语句，每次卡到
/// rusqlite 的 busy 超时——连接循环被拖得一顿一顿。冷却期内直接回上一次的失败原因；
/// 到点后下一次调用自然重试（见 OPEN_RETRY_COOLDOWN）。
static LAST_OPEN_FAILURE: Mutex<Option<(std::time::Instant, String)>> = Mutex::new(None);

/// 打开失败后的重试冷却：30 秒。锁住的库多半是短占（备份、杀毒扫描、另一个实例），
/// 比用量事件的间隔（回合结束、保温条目几分钟一条）短得多——锁解了很快恢复记账，
/// 又不至于密到每个事件都撞一次 5 秒级的 busy 超时。
const OPEN_RETRY_COOLDOWN: std::time::Duration = std::time::Duration::from_secs(30);

/// 没换临时 home 的时候账本在哪：问 [`crate::agent::manifest::hub_home`]——
/// 显式设了 `JISHU_HUB_HOME` 照设的走，开发构建缺省落在 `~/.jishu-hub-dev`，
/// 正式构建照旧 `~/.jishu-hub`（需求17 D9 甲；原来自己从 agent 目录的上一级拼
/// `~/.jishu-hub`，环境变量盖不到它）。
#[cfg(not(test))]
fn unoverridden_ledger_dir() -> Result<PathBuf, String> {
    Ok(crate::agent::manifest::hub_home())
}

/// 没换临时 home 的时候账本在哪（测试构建）：进程专属的临时目录，**刻意不问环境变量**——
/// 线程局部的临时 home 盖不到连接循环（它跑在 Tauri 的全局运行时上，不在测试线程里），
/// 不这么兜的话每跑一遍 `cargo test` 都会往真实的 usage.db 里写测试数据（2026-12-10
/// 评审修复时查出的老账：真实的库里有千多条测试留下的压缩记录）。测试环境里外层
/// 可能带着 `JISHU_HUB_HOME`（比如执行者的会话本身就跑在设了它的实例里），账本不跟它走
/// 才守得住「测试不碰真实账本」；显式环境变量只对真实构建生效（见下一项）。
#[cfg(test)]
fn unoverridden_ledger_dir() -> Result<PathBuf, String> {
    Ok(std::env::temp_dir().join(format!("jishu-usage-test-{}", std::process::id())))
}

fn db_path() -> Result<PathBuf, String> {
    // B2-6②（2026-12-09 评审，老账）：home 经 paths 取——原来直接问 `dirs::home_dir()`，
    // 测试换上的临时 home 盖不到它，写入点也就没有闸门。换过临时 home 的线程落在临时
    // home 里；没换的见 [`unoverridden_ledger_dir`]。
    let dir = match crate::agent::jishu_self::paths::test_home_dir() {
        Some(home) => home.join(".jishu-hub"),
        None => unoverridden_ledger_dir()?,
    };
    let path = dir.join("usage.db");
    // 写入点过闸（2026-12-09 纪律），放在动文件系统之前：测试换上了临时 home 时，
    // 要写的路径必须落在它里面——隔离被绕开（比如有人改回直问系统 home）就在
    // create_dir_all 之前先红。
    crate::agent::jishu_self::paths::assert_write_stays_in_test_home(&path);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(path)
}

/// Schema 版本（user_version）。无兼容策略（用户裁决）：版本不符直接
/// DROP 重建，旧数据弃置——不写 ALTER/迁移代码。
const SCHEMA_VERSION: i64 = 2;

fn init_conn(conn: &Connection) -> Result<(), String> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap_or(0);
    if version != SCHEMA_VERSION {
        conn.execute_batch(
            "DROP TABLE IF EXISTS session_usage;
             DROP TABLE IF EXISTS usage_segment;
             DROP TABLE IF EXISTS usage_compaction;
             DROP TABLE IF EXISTS usage_warm;",
        )
        .map_err(|e| e.to_string())?;
    }
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS session_usage (
            session_id           TEXT PRIMARY KEY,
            agent_id             TEXT NOT NULL DEFAULT '',
            input_tokens         INTEGER NOT NULL DEFAULT 0,
            output_tokens        INTEGER NOT NULL DEFAULT 0,
            cache_read           INTEGER NOT NULL DEFAULT 0,
            cache_write          INTEGER NOT NULL DEFAULT 0,
            total_cost           REAL NOT NULL DEFAULT 0,
            context_remaining    INTEGER,
            context_window_total INTEGER,
            est_thinking         INTEGER NOT NULL DEFAULT 0,
            est_text             INTEGER NOT NULL DEFAULT 0,
            est_builtin_tool     INTEGER NOT NULL DEFAULT 0,
            est_mcp_tool         INTEGER NOT NULL DEFAULT 0,
            est_tool_results     INTEGER NOT NULL DEFAULT 0,
            tool_calls           INTEGER NOT NULL DEFAULT 0,
            mcp_calls            INTEGER NOT NULL DEFAULT 0,
            segments             INTEGER NOT NULL DEFAULT 0,
            compactions          INTEGER NOT NULL DEFAULT 0,
            updated_at           INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS usage_segment (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL,
            agent_id   TEXT NOT NULL DEFAULT '',
            ts INTEGER NOT NULL,
            stop_reason TEXT NOT NULL DEFAULT '',
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cache_read INTEGER NOT NULL DEFAULT 0,
            cache_write INTEGER NOT NULL DEFAULT 0,
            total_tokens INTEGER NOT NULL DEFAULT 0,
            est_thinking INTEGER NOT NULL DEFAULT 0,
            est_text INTEGER NOT NULL DEFAULT 0,
            est_builtin_tool INTEGER NOT NULL DEFAULT 0,
            est_mcp_tool INTEGER NOT NULL DEFAULT 0,
            est_tool_results INTEGER NOT NULL DEFAULT 0,
            tool_calls INTEGER NOT NULL DEFAULT 0,
            mcp_calls INTEGER NOT NULL DEFAULT 0,
            cost REAL NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_usage_segment_session
            ON usage_segment(session_id, id);
        CREATE TABLE IF NOT EXISTS usage_compaction (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL,
            agent_id   TEXT NOT NULL DEFAULT '',
            ts INTEGER NOT NULL,
            reason TEXT NOT NULL DEFAULT '',
            aborted INTEGER NOT NULL DEFAULT 0,
            tokens_before INTEGER NOT NULL DEFAULT 0,
            tokens_after INTEGER NOT NULL DEFAULT 0,
            summary_input INTEGER NOT NULL DEFAULT 0,
            summary_output INTEGER NOT NULL DEFAULT 0,
            summary_cost REAL NOT NULL DEFAULT 0,
            est_summary INTEGER NOT NULL DEFAULT 0,
            first_kept_entry_id TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_usage_compaction_session
            ON usage_compaction(session_id, id);
        CREATE TABLE IF NOT EXISTS usage_warm (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL,
            agent_id   TEXT NOT NULL DEFAULT '',
            entry_id   TEXT,
            ts INTEGER NOT NULL,
            kind TEXT NOT NULL DEFAULT '',
            provider TEXT NOT NULL DEFAULT '',
            model TEXT NOT NULL DEFAULT '',
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cache_read INTEGER NOT NULL DEFAULT 0,
            cache_write INTEGER NOT NULL DEFAULT 0,
            total_tokens INTEGER NOT NULL DEFAULT 0,
            cost REAL NOT NULL DEFAULT 0,
            note TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_usage_warm_session
            ON usage_warm(session_id, id);
        PRAGMA user_version = 2;",
    )
    .map_err(|e| e.to_string())?;
    // v0.9.3 需求7：usage_segment 补 cost 列（按日成本曲线数据源）。版本号
    // 不变（加列迁移，不触发 DROP 重建）——v2 旧库 ALTER 保数据，新建库经
    // 上方 CREATE 直接建列。
    let has_cost: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('usage_segment') WHERE name = 'cost'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if has_cost == 0 {
        conn.execute_batch("ALTER TABLE usage_segment ADD COLUMN cost REAL NOT NULL DEFAULT 0;")
            .map_err(|e| e.to_string())?;
    }
    // B2-5（2026-12-09 评审）：保温账本补防重键——给已有的库原地加 entry_id 列
    //（这一版测试包建过的库没有它），加列不升版本（v0.9.3 给 usage_segment 补
    // cost 列的先例）。entry_id 是 pi 会话条目的 id（稳定）；NULL（没带 id）在
    // 唯一索引里互不相等，不参与防重。索引在加列之后建；唯一索引建在
    // (session_id, entry_id) 上——条目 id 在一个会话文件里唯一，带上会话更稳。
    let has_entry_id: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('usage_warm') WHERE name = 'entry_id'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if has_entry_id == 0 {
        conn.execute_batch("ALTER TABLE usage_warm ADD COLUMN entry_id TEXT;")
            .map_err(|e| e.to_string())?;
    }
    conn.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_warm_entry
            ON usage_warm(session_id, entry_id);",
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// store() 的本体（B2-6① 抽出，注入槽位 / 失败缓存 / 打开器，能单测）：账本被别的
/// 程序锁住的场景在测试里没法对**进程级全局**可靠制造——别的用例（比如走真实连接
/// 循环的 pi_rpc_runtime 用例）可能已经把它打开了，先后手不定。打开方式经参数注入
///（同 `compose_suffix_with` 把查询函数经参数注入的做法）。
fn store_with(
    slot: &Mutex<Option<std::sync::Arc<UsageStore>>>,
    failures: &Mutex<Option<(std::time::Instant, String)>>,
    open: impl Fn() -> Result<UsageStore, String>,
) -> Result<std::sync::Arc<UsageStore>, String> {
    if let Some(s) = slot.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        return Ok(s);
    }
    // 冷却期内不再撞盘：直接回上一次的失败原因（best-effort 调用方会吞掉）。
    {
        let last = failures.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, err)) = last.as_ref() {
            if at.elapsed() < OPEN_RETRY_COOLDOWN {
                return Err(err.clone());
            }
        }
    }
    match open() {
        Ok(s) => {
            let s = std::sync::Arc::new(s);
            let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
            match guard.as_ref() {
                // 并发下别的线程先开好了：用它那份（它已过 init_conn）。
                Some(winner) => Ok(std::sync::Arc::clone(winner)),
                None => {
                    *guard = Some(std::sync::Arc::clone(&s));
                    Ok(s)
                }
            }
        }
        Err(err) => {
            // 失败也缓存（带时间）：别让每个用量事件都来撞一遍。
            let mut last = failures.lock().unwrap_or_else(|e| e.into_inner());
            *last = Some((std::time::Instant::now(), err.clone()));
            Err(err)
        }
    }
}

fn store() -> Result<std::sync::Arc<UsageStore>, String> {
    store_with(&STORE, &LAST_OPEN_FAILURE, open_store)
}

/// 打开真实账本（连文件、跑建表）。单例身份由 store_with 往槽位里放。
fn open_store() -> Result<UsageStore, String> {
    let conn = Connection::open(db_path()?).map_err(|e| e.to_string())?;
    init_conn(&conn)?;
    Ok(UsageStore {
        conn: Mutex::new(conn),
    })
}

/// 记一个生成分段：明细入 usage_segment，聚合 upsert 进 session_usage
/// （数值列累加；context 字段覆盖语义——缺省保留旧值）。best-effort。
pub fn record_segment(agent_id: &str, session_id: &str, seg: &SegmentUsage) {
    if let Ok(s) = store() {
        if let Ok(conn) = s.conn.lock() {
            let _ = record_segment_on(&conn, agent_id, session_id, seg);
        }
    }
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn record_segment_on(
    conn: &Connection,
    agent_id: &str,
    session_id: &str,
    seg: &SegmentUsage,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO usage_segment
            (session_id, agent_id, ts, stop_reason, input_tokens, output_tokens,
             cache_read, cache_write, total_tokens, est_thinking, est_text,
             est_builtin_tool, est_mcp_tool, est_tool_results, tool_calls, mcp_calls, cost)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
        rusqlite::params![
            session_id,
            agent_id,
            now_secs(),
            seg.stop_reason,
            seg.input_tokens,
            seg.output_tokens,
            seg.cache_read,
            seg.cache_write,
            seg.total_tokens,
            seg.est_thinking,
            seg.est_text,
            seg.est_builtin_tool,
            seg.est_mcp_tool,
            seg.est_tool_results,
            seg.tool_calls,
            seg.mcp_calls,
            seg.total_cost,
        ],
    )
    .map_err(|e| e.to_string())?;

    conn.execute(
        "INSERT INTO session_usage
            (session_id, agent_id, input_tokens, output_tokens, cache_read, cache_write,
             total_cost, context_remaining, context_window_total, est_thinking, est_text,
             est_builtin_tool, est_mcp_tool, est_tool_results, tool_calls, mcp_calls,
             segments, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, 1, ?17)
         ON CONFLICT(session_id) DO UPDATE SET
            agent_id = excluded.agent_id,
            input_tokens = session_usage.input_tokens + excluded.input_tokens,
            output_tokens = session_usage.output_tokens + excluded.output_tokens,
            cache_read = session_usage.cache_read + excluded.cache_read,
            cache_write = session_usage.cache_write + excluded.cache_write,
            total_cost = session_usage.total_cost + excluded.total_cost,
            context_remaining = COALESCE(excluded.context_remaining, session_usage.context_remaining),
            context_window_total = COALESCE(excluded.context_window_total, session_usage.context_window_total),
            est_thinking = session_usage.est_thinking + excluded.est_thinking,
            est_text = session_usage.est_text + excluded.est_text,
            est_builtin_tool = session_usage.est_builtin_tool + excluded.est_builtin_tool,
            est_mcp_tool = session_usage.est_mcp_tool + excluded.est_mcp_tool,
            est_tool_results = session_usage.est_tool_results + excluded.est_tool_results,
            tool_calls = session_usage.tool_calls + excluded.tool_calls,
            mcp_calls = session_usage.mcp_calls + excluded.mcp_calls,
            segments = session_usage.segments + 1,
            updated_at = excluded.updated_at",
        rusqlite::params![
            session_id,
            agent_id,
            seg.input_tokens,
            seg.output_tokens,
            seg.cache_read,
            seg.cache_write,
            seg.total_cost,
            seg.context_remaining,
            seg.context_window_total,
            seg.est_thinking,
            seg.est_text,
            seg.est_builtin_tool,
            seg.est_mcp_tool,
            seg.est_tool_results,
            seg.tool_calls,
            seg.mcp_calls,
            now_secs(),
        ],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// 记一次压缩：usage_compaction 行 + 摘要调用开销以 stop=compaction_summary
/// 分段并入总量 + session_usage.compactions 计数。best-effort。
pub fn record_compaction(agent_id: &str, session_id: &str, rec: &CompactionRecord) {
    if let Ok(s) = store() {
        if let Ok(conn) = s.conn.lock() {
            let _ = record_compaction_on(&conn, agent_id, session_id, rec);
        }
    }
}

fn record_compaction_on(
    conn: &Connection,
    agent_id: &str,
    session_id: &str,
    rec: &CompactionRecord,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO usage_compaction
            (session_id, agent_id, ts, reason, aborted, tokens_before, tokens_after,
             summary_input, summary_output, summary_cost, est_summary, first_kept_entry_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        rusqlite::params![
            session_id,
            agent_id,
            now_secs(),
            rec.reason,
            rec.aborted as i64,
            rec.tokens_before,
            rec.tokens_after,
            rec.summary_input,
            rec.summary_output,
            rec.summary_cost,
            rec.est_summary,
            rec.first_kept_entry_id,
        ],
    )
    .map_err(|e| e.to_string())?;

    // 摘要生成调用并入会话总量（作为特殊分段入明细）。
    let summary_seg = SegmentUsage {
        stop_reason: "compaction_summary".into(),
        input_tokens: rec.summary_input,
        output_tokens: rec.summary_output,
        total_cost: rec.summary_cost,
        est_text: rec.est_summary,
        ..Default::default()
    };
    record_segment_on(conn, agent_id, session_id, &summary_seg)?;

    // 压缩后水位即时更新：remaining = 窗口 - 压缩后规模（pi 上报
    // estimatedTokensAfter；窗口沿用会话行存量）——圆环无需等下一轮对话。
    conn.execute(
        "UPDATE session_usage SET
            compactions = compactions + 1,
            context_remaining = CASE
                WHEN context_window_total IS NOT NULL AND ?3 > 0
                THEN MAX(0, context_window_total - ?3)
                ELSE context_remaining
            END,
            updated_at = ?2
         WHERE session_id = ?1",
        rusqlite::params![session_id, now_secs(), rec.tokens_after as i64],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// 记一笔保温用量（v0.10.1 需求1 C-2）：只进 usage_warm 明细，**不动 session_usage**
/// ——回合成本、回合分段数都不含它；读的时候另外汇总成保温各列。best-effort。
///
/// 带条目 id（B2-5，2026-12-09 评审）：同一事件（同会话同 entry_id）再写进来撞
/// (session_id, entry_id) 唯一索引被丢弃——一个事件最多记一笔。entry_id 是 pi 会话条目
/// 的 id（`entry.id`，稳定），连接循环记账时从归一化结果上原样带过来。没带 id（None）
/// 照记：NULL 在唯一索引里互不相等，不参与防重——真引擎夹具里连续两条保温的内容
/// 完全相同（输出 1 个 token、缓存读取同量），不能按内容判重。
pub fn record_warm_with_entry_id(
    agent_id: &str,
    session_id: &str,
    warm: &WarmUsage,
    entry_id: Option<&str>,
) {
    if let Ok(s) = store() {
        if let Ok(conn) = s.conn.lock() {
            let _ = record_warm_on(&conn, agent_id, session_id, entry_id, warm);
        }
    }
}

fn record_warm_on(
    conn: &Connection,
    agent_id: &str,
    session_id: &str,
    entry_id: Option<&str>,
    warm: &WarmUsage,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO usage_warm
            (session_id, agent_id, entry_id, ts, kind, provider, model, input_tokens, output_tokens,
             cache_read, cache_write, total_tokens, cost, note)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
         ON CONFLICT(session_id, entry_id) DO NOTHING",
        rusqlite::params![
            session_id,
            agent_id,
            entry_id,
            now_secs(),
            warm.kind,
            warm.provider,
            warm.model,
            warm.input_tokens,
            warm.output_tokens,
            warm.cache_read,
            warm.cache_write,
            warm.total_tokens,
            warm.total_cost,
            warm.note,
        ],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// 一个会话的保温汇总（usage_warm 里没有行就是全 0）。只认 kind == "cache_warm"
/// （评审 B2-4）：别的 kind 的行（历史遗留 / 未来 pi 别的用量类别）不算保温花费。
fn warm_totals_on(
    conn: &Connection,
    session_id: &str,
) -> Result<(u64, u64, u64, u64, u64, f64), rusqlite::Error> {
    conn.query_row(
        "SELECT COUNT(*),
                COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0),
                COALESCE(SUM(cache_read), 0), COALESCE(SUM(cache_write), 0),
                COALESCE(SUM(cost), 0.0)
         FROM usage_warm WHERE session_id = ?1 AND kind = 'cache_warm'",
        [session_id],
        |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
            ))
        },
    )
}

/// 第五轮评审 P2-5：错误类型还原为 rusqlite::Error——调用方按需折叠
/// （get 折一切为全零行老口径；get_optional 仅折叠 QueryReturnedNoRows，
/// 其余上抛），不再在此提前 String 化丢失错误类别。
fn read_on(conn: &Connection, session_id: &str) -> Result<SessionUsageRow, rusqlite::Error> {
    conn.query_row(
        "SELECT input_tokens, output_tokens, cache_read, cache_write, total_cost,
                context_remaining, context_window_total, est_thinking, est_text,
                est_builtin_tool, est_mcp_tool, est_tool_results, tool_calls,
                mcp_calls, segments, compactions, updated_at
         FROM session_usage WHERE session_id = ?1",
        [session_id],
        |row| {
            Ok(SessionUsageRow {
                input_tokens: row.get(0)?,
                output_tokens: row.get(1)?,
                cache_read: row.get(2)?,
                cache_write: row.get(3)?,
                total_cost: row.get(4)?,
                context_remaining: row.get(5)?,
                context_window_total: row.get(6)?,
                est_thinking: row.get(7)?,
                est_text: row.get(8)?,
                est_builtin_tool: row.get(9)?,
                est_mcp_tool: row.get(10)?,
                est_tool_results: row.get(11)?,
                tool_calls: row.get(12)?,
                mcp_calls: row.get(13)?,
                segments: row.get(14)?,
                compactions: row.get(15)?,
                updated_at: row.get(16)?,
                warm_input: 0,
                warm_output: 0,
                warm_cache_read: 0,
                warm_cache_write: 0,
                warm_cost: 0.0,
                warm_count: 0,
                turn_cost: 0.0,
                turn_input: 0,
                turn_output: 0,
                pricing_applied: false,
            })
        },
    )
    // 保温各列另外汇总（v0.10.1 需求1 C-2）：不在 session_usage 里，不动回合口径。
    // 会话行查不到时不走这里（上面已经是 QueryReturnedNoRows）。本轮花费同理（C-3）。
    .and_then(|mut row| {
        let (count, input, output, cache_read, cache_write, cost) =
            warm_totals_on(conn, session_id)?;
        row.warm_count = count;
        row.warm_input = input;
        row.warm_output = output;
        row.warm_cache_read = cache_read;
        row.warm_cache_write = cache_write;
        row.warm_cost = cost;
        let (turn_cost, turn_input, turn_output) = turn_usage_on(conn, session_id)?;
        row.turn_cost = turn_cost;
        row.turn_input = turn_input;
        row.turn_output = turn_output;
        Ok(row)
    })
}

/// 最近这一轮的回合用量（v0.10.1 需求1 C-3）：上一次「回合收尾」之后的全部生成分段
///（含收尾的那一段）。回合收尾 = 停止原因不是工具循环（toolUse）的分段，被打断的那一轮也算；
/// 压缩摘要的开销（compaction_summary）不是你在对话里花的，既不算进来、也不切断这一轮。
/// 一轮都还没有就是 0。
fn turn_usage_on(conn: &Connection, session_id: &str) -> Result<(f64, u64, u64), rusqlite::Error> {
    let mut stmt = conn.prepare(
        "SELECT id, stop_reason FROM usage_segment WHERE session_id = ?1 ORDER BY id DESC",
    )?;
    let newest_first = stmt
        .query_map([session_id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let boundary = turn_boundary(&newest_first);
    conn.query_row(
        "SELECT COALESCE(SUM(cost), 0), COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0)
         FROM usage_segment
         WHERE session_id = ?1 AND stop_reason <> 'compaction_summary' AND id > ?2",
        rusqlite::params![session_id, boundary],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
}

/// 最近这一轮从哪一段之后算（纯函数，抽出供单测）。入参是某个会话的分段，**从新到旧**。
/// 返回本轮起点那一段的 id（不含它）；0 = 从头算。
/// - 最近一段是收尾段：这一轮就是最近一轮，起点 = 上一个收尾段；
/// - 最近一段是工具循环段：这一轮还在进行，起点 = 最近那个收尾段。
fn turn_boundary(newest_first: &[(i64, String)]) -> i64 {
    let mut finals_to_pass = 0usize;
    for (id, stop_reason) in newest_first {
        if stop_reason == "compaction_summary" {
            continue;
        }
        let is_final = stop_reason != "toolUse";
        if finals_to_pass == 0 {
            // 最近一段生成分段：决定要路过几个收尾段
            finals_to_pass = if is_final { 2 } else { 1 };
        }
        if is_final {
            finals_to_pass -= 1;
            if finals_to_pass == 0 {
                return *id;
            }
        }
    }
    0
}

/// 读取会话累计用量（无记录返回全零行）。
/// 用量总览（v0.9.2 需求1 M4 用量面板数据源）：累计 / 会话排行 / 近 7 日趋势。
#[derive(Debug, Clone, serde::Serialize)]
pub struct UsageOverview {
    pub totals: UsageTotals,
    pub top_sessions: Vec<UsageSessionSummary>,
    pub daily: Vec<UsageDailySummary>,
    /// 是否按套餐价格计价（金额是元；false 时金额是引擎按模型价目记的美元——前端据此写货币符号，
    /// 且记账成本为 0 时隐藏金额）。保温那一列永远不套。
    pub pricing_applied: bool,
}

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct UsageTotals {
    pub sessions: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// 回合成本（不含保温）。
    pub total_cost: f64,
    pub tool_calls: u64,
    /// 保温花费（v0.10.1 需求1 C-2）：单列，不并进 total_cost；是 pi 按模型价目报上来的数，
    /// 不套套餐价格（套餐价里没有缓存读取的价，保温的量几乎全在缓存读取上，套上去会算成 0）。
    pub warm_cost: f64,
    pub warm_count: u64,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct UsageSessionSummary {
    pub session_id: String,
    pub agent_id: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_cost: f64,
    pub updated_at: i64,
    /// 保温花费（C-2）：单列，不并进 total_cost，不套套餐价格。
    pub warm_cost: f64,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct UsageDailySummary {
    /// YYYY-MM-DD（本地日期由前端无所谓——按 UTC 天聚合即可，展示用）。
    pub day: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// v0.9.3 需求7：当日成本（记账值或套餐计价覆盖）。
    pub cost: f64,
    /// 当日保温花费（C-2）：单列、不套套餐价格；只有保温、没有回合的日子也出一行（回合各列是 0）。
    pub warm_cost: f64,
}

/// 套餐价格配置（v0.9.2 测试期，用户裁决：金额支持配置，不配置则隐藏）。
/// 文件 `~/.jishu-hub/usage-pricing.json`：
/// { "input_per_mtok": 4.0, "output_per_mtok": 16.0 }
/// 配置存在时金额 = token 按档计价（覆盖 store 记账成本）；缺失则沿用记账值，
/// 记账也为 0 时前端隐藏金额列（不显示无意义的 0）。
#[derive(Debug, Clone, serde::Deserialize)]
pub struct UsagePricingConfig {
    pub input_per_mtok: f64,
    pub output_per_mtok: f64,
}

fn load_pricing_config() -> Option<UsagePricingConfig> {
    let path = db_path().ok()?.parent()?.join("usage-pricing.json");
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

/// 按档计价（纯函数）：元/百万 token。
pub fn compute_pricing_cost(
    pricing: &UsagePricingConfig,
    input_tokens: u64,
    output_tokens: u64,
) -> f64 {
    input_tokens as f64 / 1_000_000.0 * pricing.input_per_mtok
        + output_tokens as f64 / 1_000_000.0 * pricing.output_per_mtok
}

/// 累计（抽出供单测：overview 走全局文件库不可测）。回合与保温各查各的表，
/// 保温各列单列、不并进 total_cost（v0.10.1 需求1 C-2）。
fn totals_on(conn: &Connection) -> Result<UsageTotals, String> {
    let mut totals = conn
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0),
                    COALESCE(SUM(total_cost),0), COALESCE(SUM(tool_calls),0)
             FROM session_usage",
            [],
            |row| {
                Ok(UsageTotals {
                    sessions: row.get(0)?,
                    input_tokens: row.get(1)?,
                    output_tokens: row.get(2)?,
                    total_cost: row.get(3)?,
                    tool_calls: row.get(4)?,
                    ..Default::default()
                })
            },
        )
        .optional()
        .map_err(|e| e.to_string())?
        .unwrap_or_default();
    let (warm_cost, warm_count): (f64, u64) = conn
        .query_row(
            // 只认 cache_warm（评审 B2-4），同 warm_totals_on
            "SELECT COALESCE(SUM(cost),0), COUNT(*) FROM usage_warm WHERE kind = 'cache_warm'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|e| e.to_string())?;
    totals.warm_cost = warm_cost;
    totals.warm_count = warm_count;
    Ok(totals)
}

pub fn overview() -> Result<UsageOverview, String> {
    let pricing = load_pricing_config();
    let store = store()?;
    let conn = store.conn.lock().map_err(|e| e.to_string())?;
    let mut totals = totals_on(&conn)?;
    let mut stmt = conn
        .prepare(
            "SELECT s.session_id, s.agent_id, s.input_tokens, s.output_tokens, s.total_cost, s.updated_at,
                    COALESCE((SELECT SUM(cost) FROM usage_warm w WHERE w.session_id = s.session_id AND w.kind = 'cache_warm'), 0)
             FROM session_usage s
             ORDER BY s.total_cost DESC
             LIMIT 10",
        )
        .map_err(|e| e.to_string())?;
    let mut top_sessions = stmt
        .query_map([], |row| {
            Ok(UsageSessionSummary {
                session_id: row.get(0)?,
                agent_id: row.get(1)?,
                input_tokens: row.get(2)?,
                output_tokens: row.get(3)?,
                total_cost: row.get(4)?,
                updated_at: row.get(5)?,
                warm_cost: row.get(6)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    // v0.9.3 需求7：修复预先存在的单位 bug——segment.ts 全线存**秒**
    //（now_secs），旧查询却按毫秒比较并 ts/1000 取日期 → 近 7 日趋势恒空。
    // 现按秒比较、date(ts) 直取；同时聚合 cost 列（按日成本曲线数据源）。
    let week_ago_secs = (std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0))
        - 7 * 24 * 3600;
    let mut daily = daily_summary_on(&conn, week_ago_secs)?;
    // 套餐价格优先：配置存在则按 token 计价覆盖金额字段
    let pricing_applied = pricing.is_some();
    if let Some(pricing) = &pricing {
        apply_pricing(pricing, &mut totals, &mut top_sessions, &mut daily);
    }

    Ok(UsageOverview {
        totals,
        top_sessions,
        daily,
        pricing_applied,
    })
}

/// 套餐计价（纯函数，抽出供单测）：回合的金额字段按 token 计价覆盖。
/// **保温那一列不动**（v0.10.1 需求1 C-2）：套餐价只有输入 / 输出两档，没有缓存读取的价，
/// 而保温请求是「原样重发 + 输出 1 个 token」、量几乎全在缓存读取上——套套餐价会把它算成 0。
fn apply_pricing(
    pricing: &UsagePricingConfig,
    totals: &mut UsageTotals,
    top_sessions: &mut [UsageSessionSummary],
    daily: &mut [UsageDailySummary],
) {
    totals.total_cost = compute_pricing_cost(pricing, totals.input_tokens, totals.output_tokens);
    for row in top_sessions.iter_mut() {
        row.total_cost = compute_pricing_cost(pricing, row.input_tokens, row.output_tokens);
    }
    for row in daily.iter_mut() {
        row.cost = compute_pricing_cost(pricing, row.input_tokens, row.output_tokens);
    }
}

fn daily_summary_on(conn: &Connection, since_secs: i64) -> Result<Vec<UsageDailySummary>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT date(ts, 'unixepoch'), SUM(input_tokens), SUM(output_tokens), COALESCE(SUM(cost), 0) FROM usage_segment WHERE ts >= ?1 GROUP BY 1 ORDER BY 1",
        )
        .map_err(|e| e.to_string())?;
    let mut rows: Vec<UsageDailySummary> = stmt
        .query_map([since_secs], |row| {
            Ok(UsageDailySummary {
                day: row.get::<_, String>(0)?,
                input_tokens: row.get::<_, Option<u64>>(1)?.unwrap_or(0),
                output_tokens: row.get::<_, Option<u64>>(2)?.unwrap_or(0),
                cost: row.get::<_, Option<f64>>(3)?.unwrap_or(0.0),
                warm_cost: 0.0,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    // 保温按天并进来（v0.10.1 需求1 C-2）：和回合同一天的并到同一行（回合各列不动），
    // 只有保温、没有回合的日子补一行。
    let mut warm_stmt = conn
        .prepare(
            // 只认 cache_warm（评审 B2-4），同 warm_totals_on
            "SELECT date(ts, 'unixepoch'), COALESCE(SUM(cost), 0) FROM usage_warm WHERE ts >= ?1 AND kind = 'cache_warm' GROUP BY 1 ORDER BY 1",
        )
        .map_err(|e| e.to_string())?;
    let warm_rows: Vec<(String, f64)> = warm_stmt
        .query_map([since_secs], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, f64>(1)?))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    for (day, warm_cost) in warm_rows {
        match rows.iter_mut().find(|r| r.day == day) {
            Some(row) => row.warm_cost = warm_cost,
            None => rows.push(UsageDailySummary {
                day,
                input_tokens: 0,
                output_tokens: 0,
                cost: 0.0,
                warm_cost,
            }),
        }
    }
    rows.sort_by(|a, b| a.day.cmp(&b.day));
    Ok(rows)
}

pub fn get(session_id: &str) -> Result<SessionUsageRow, String> {
    let s = store()?;
    let conn = s.conn.lock().map_err(|e| e.to_string())?;
    match read_on(&conn, session_id) {
        Ok(row) => Ok(row),
        // 老口径：miss/读失败一律全零行（chat/mcp_server 历史调用方依赖）。
        Err(_) => Ok(SessionUsageRow::default()),
    }
}

/// 界面上按会话看的用量（`get_session_usage` 命令，v0.10.1 需求1 C-3）：
/// 读会话行，金额套套餐价格（配了的话）——和用量看板同一条规矩，两处对同一个会话显示同一个数。
pub fn get_for_display(session_id: &str) -> Result<SessionUsageRow, String> {
    let mut row = get(session_id)?;
    apply_session_pricing(load_pricing_config().as_ref(), &mut row);
    Ok(row)
}

/// 按会话看的金额套套餐价格（纯函数，抽出供单测）：本轮和累计按套餐价重算，并记下「套过了」
///（`pricing_applied`，前端据此写 ¥ 而不是 $）；保温那一列不动（道理见 apply_pricing）。
/// 没配套餐价格时一个数都不动、记号也不动。
fn apply_session_pricing(pricing: Option<&UsagePricingConfig>, row: &mut SessionUsageRow) {
    let Some(pricing) = pricing else {
        return;
    };
    row.total_cost = compute_pricing_cost(pricing, row.input_tokens, row.output_tokens);
    row.turn_cost = compute_pricing_cost(pricing, row.turn_input, row.turn_output);
    row.pricing_applied = true;
}

/// 第四轮评审 P2：无记录语义——get 对 miss 返回全零行（chat/mcp_server
/// 等历史调用方依赖该口径）；hub 开放面（hub_plugin_sessions join /
/// usage_session 命令）需要区分「无记账」与「真零」，用本函数拿 None。
/// 第五轮评审 P2-5：仅「查无此行」折叠为 None——数据库损坏/IO 失败等
/// 真实错误原样上抛（修前一切 Err 都当「未记账」吞掉，权威源故障在
/// 统计面不可见）；列表 join 调用方自行局部化（warn 后按 None 计）。
pub fn get_optional(session_id: &str) -> Result<Option<SessionUsageRow>, String> {
    let s = store()?;
    let conn = s.conn.lock().map_err(|e| e.to_string())?;
    match read_on(&conn, session_id) {
        Ok(row) => Ok(Some(row)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// B2-6②（2026-12-09 评审，老账）：db_path 要走 paths 的 home 出口——这里原来
    /// 直接问 `dirs::home_dir()`，测试换上的临时 home 盖不到它，写入点也就没有
    /// 闸门。换上临时 home 后 usage.db 必须落在临时 home 里（修复前返回的是真实
    /// home 的路径，断言红；修复后 db_path 里还带 assert_write_stays_in_test_home，
    /// 哪天有人改回直问系统 home，会在返回之前先被闸门拦红）。
    #[test]
    fn db_path_lives_inside_the_test_home() {
        let home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        let path = db_path().unwrap();
        assert_eq!(
            path,
            home.path().join(".jishu-hub").join("usage.db"),
            "usage.db 要落在临时 home 里（闸门盖得到的地方）：{}",
            path.display()
        );
    }

    /// 没换临时 home 的线程（连接循环跑在 Tauri 的全局运行时上，就是这种线程）：测试构建里
    /// 账本落在进程专属的临时目录，不在用户真实的 home 下（2026-12-10 评审修复时查出的
    /// 老账：之前这里的路径就是真实的 `~/.jishu-hub/usage.db`）。
    #[test]
    fn db_path_never_points_at_the_real_ledger_in_tests() {
        let path = db_path().unwrap();
        let real_ledger_dir = dirs::home_dir().expect("系统 home").join(".jishu-hub");
        assert!(
            !path.starts_with(&real_ledger_dir),
            "测试里的账本不能在用户真实的 hub 目录下：{}",
            path.display()
        );
        assert!(
            path.starts_with(std::env::temp_dir()),
            "没换临时 home 时账本要落在临时目录里：{}",
            path.display()
        );
    }

    /// B2-6①（2026-12-09 评审）：账本打不开也要记一笔**带时间**的失败缓存——数据库
    /// 被别的程序锁着时，没有它，每个用量事件都重新打开、重跑全部建表语句、每次卡到
    /// busy 超时，连接循环被拖得一顿一顿。走 `store_with`（store() 的本体，槽位 /
    /// 失败缓存 / 打开器都注入）：打开器前两次必失败（模拟库被锁），第三次成功（故障
    /// 排除），用重试计数直接观测「有没有真的不重试」——
    /// ① 失败一次 → 故障排除 → 冷却期内再一次仍返回 Err，打开器只被调过 1 次
    ///   （修复前会立刻重试：计数 2，断言红）；
    /// ② 把缓存里的时间倒回去 31 秒（不真等 30 秒）模拟「到点」→ 再一次要真的重试
    ///   并成功（计数 2）——冷却只是缓一口气，不是判死刑；
    /// ③ 开成功之后再拿，直接命中槽位，不再动打开器（计数还是 2）。
    #[test]
    fn a_failed_store_open_is_cached_until_the_cooldown_expires() {
        let slot: Mutex<Option<std::sync::Arc<UsageStore>>> = Mutex::new(None);
        let failures: Mutex<Option<(std::time::Instant, String)>> = Mutex::new(None);
        let attempts = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let open_attempts = std::sync::Arc::clone(&attempts);
        let open = move || {
            let n = open_attempts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if n < 1 {
                // 第一次必失败（模拟库被锁住）；冷却挡住了紧跟着的重试，
                // 所以到点后的那次重试拿到的是这里的成功（故障已排除）。
                Err("unable to open database file（模拟库被锁住）".to_string())
            } else {
                let conn = Connection::open_in_memory().unwrap();
                init_conn(&conn).unwrap();
                Ok(UsageStore {
                    conn: Mutex::new(conn),
                })
            }
        };
        let first = match store_with(&slot, &failures, &open) {
            Ok(_) => panic!("账本打不开的模拟失效了：居然开成功了"),
            Err(e) => e,
        };
        let second = match store_with(&slot, &failures, &open) {
            Ok(_) => panic!("冷却期内不该重试成功：故障虽已排除，但冷却没到"),
            Err(e) => e,
        };
        assert_eq!(second, first, "冷却期内不重试，回上一次的失败原因");
        assert_eq!(
            attempts.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "冷却期内打开器只被调过一次（故障已排除也不重试）"
        );
        {
            let mut last = failures.lock().unwrap_or_else(|e| e.into_inner());
            let (at, _) = last.as_mut().expect("失败要已记入缓存");
            *at = std::time::Instant::now()
                .checked_sub(OPEN_RETRY_COOLDOWN + std::time::Duration::from_secs(1))
                .expect("回退 31 秒不会落到 Instant 的表示范围外");
        }
        store_with(&slot, &failures, &open).expect("冷却到期：要真的重试并成功");
        assert_eq!(
            attempts.load(std::sync::atomic::Ordering::SeqCst),
            2,
            "到点后打开器再被调过一次（真的重试了）"
        );
        store_with(&slot, &failures, &open).expect("开成功之后从槽位拿");
        assert_eq!(
            attempts.load(std::sync::atomic::Ordering::SeqCst),
            2,
            "槽位命中：不再动打开器"
        );
    }

    fn seg(input: u64, output: u64) -> SegmentUsage {
        SegmentUsage {
            stop_reason: "end_turn".into(),
            input_tokens: input,
            output_tokens: output,
            total_cost: 0.01,
            context_remaining: Some(9000),
            context_window_total: Some(200_000),
            est_thinking: 10,
            est_text: 20,
            est_builtin_tool: 30,
            tool_calls: 1,
            ..Default::default()
        }
    }

    #[test]
    fn accumulates_segments_and_covers_context() {
        let conn = Connection::open_in_memory().unwrap();
        init_conn(&conn).unwrap();

        record_segment_on(&conn, "jishu-self", "s1", &seg(100, 50)).unwrap();
        let mut s2 = seg(200, 30);
        s2.context_remaining = None; // 缺省保留旧值（覆盖语义）
        record_segment_on(&conn, "jishu-self", "s1", &s2).unwrap();

        let row = read_on(&conn, "s1").unwrap();
        assert_eq!(row.input_tokens, 300);
        assert_eq!(row.output_tokens, 80);
        assert_eq!(row.segments, 2);
        assert_eq!(row.context_remaining, Some(9000));
        assert_eq!(row.est_builtin_tool, 60);
        assert_eq!(row.tool_calls, 2);
        assert_eq!(row.compactions, 0);

        // 第四轮评审 P2：miss 必须 Err——get_optional 的 None 语义分叉点
        //（get 全零兜底 vs get_optional None，两者都以此为先决条件）。
        // 第五轮评审 P2-5：miss 的错误类别必须是 QueryReturnedNoRows
        //（get_optional 仅折叠该类，其余上抛——错误类别在此钉死）。
        let miss = read_on(&conn, "no-such-session").unwrap_err();
        assert!(
            matches!(miss, rusqlite::Error::QueryReturnedNoRows),
            "miss 应为 QueryReturnedNoRows，got: {miss:?}"
        );

        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM usage_segment WHERE session_id='s1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 2);
    }

    #[test]
    fn records_compaction_with_boundary_and_summary_cost() {
        let conn = Connection::open_in_memory().unwrap();
        init_conn(&conn).unwrap();
        record_segment_on(&conn, "jishu-self", "s1", &seg(1000, 500)).unwrap();

        record_compaction_on(
            &conn,
            "jishu-self",
            "s1",
            &CompactionRecord {
                reason: "threshold".into(),
                tokens_before: 190_000,
                tokens_after: 60_000,
                first_kept_entry_id: Some("entry-42".into()),
                summary_input: 180_000,
                summary_output: 8_000,
                summary_cost: 0.05,
                est_summary: 7_800,
                ..Default::default()
            },
        )
        .unwrap();

        // 压缩行 + 定位字段
        let (before, after, kept, reason): (i64, i64, String, String) = conn
            .query_row(
                "SELECT tokens_before, tokens_after, first_kept_entry_id, reason
                 FROM usage_compaction WHERE session_id='s1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(
            (before, after, reason.as_str()),
            (190_000, 60_000, "threshold")
        );
        assert_eq!(kept, "entry-42");

        // 摘要开销并入总量 + 分段数 + 压缩计数
        let row = read_on(&conn, "s1").unwrap();
        assert_eq!(row.input_tokens, 1000 + 180_000);
        assert_eq!(row.output_tokens, 500 + 8_000);
        assert!((row.total_cost - 0.06).abs() < 1e-9);
        assert_eq!(row.segments, 2);
        assert_eq!(row.compactions, 1);
        // 水位即时更新：200k 窗口 - 60k 压缩后 = 140k 剩余。
        assert_eq!(row.context_remaining, Some(140_000));
        assert_eq!(row.est_text, 20 + 7_800);

        // 摘要以特殊分段入明细
        let stops: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT stop_reason FROM usage_segment WHERE session_id='s1' ORDER BY id")
                .unwrap();
            stmt.query_map([], |r| r.get::<_, String>(0))
                .unwrap()
                .filter_map(Result::ok)
                .collect()
        };
        assert_eq!(stops, vec!["end_turn", "compaction_summary"]);
    }

    #[test]
    fn incompatible_schema_is_rebuilt_without_migration() {
        let conn = Connection::open_in_memory().unwrap();
        // 旧 v1 schema（8 列，无 user_version）。
        conn.execute_batch(
            "CREATE TABLE session_usage (
                session_id TEXT PRIMARY KEY,
                agent_id TEXT NOT NULL DEFAULT '',
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                total_cost REAL NOT NULL DEFAULT 0,
                context_remaining INTEGER,
                context_window_total INTEGER,
                updated_at INTEGER NOT NULL DEFAULT 0
            );
            INSERT INTO session_usage (session_id) VALUES ('old');",
        )
        .unwrap();
        init_conn(&conn).unwrap(); // 版本不符 → DROP 重建，旧数据弃置
        assert!(read_on(&conn, "old").is_err());
        record_segment_on(&conn, "jishu-self", "new", &seg(1, 1)).unwrap();
        assert_eq!(read_on(&conn, "new").unwrap().segments, 1);
    }

    /// v0.9.3 需求7：v2 旧库（usage_segment 无 cost 列）经 init_conn 迁移补列，
    /// 既有数据保留；新分段记账写入 cost。
    #[test]
    fn cost_column_migration_preserves_v2_data() {
        let conn = Connection::open_in_memory().unwrap();
        // 旧 v2 形状的 usage_segment（无 cost）+ user_version=2。
        conn.execute_batch(
            "CREATE TABLE usage_segment (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL,
            agent_id   TEXT NOT NULL DEFAULT '',
            ts INTEGER NOT NULL,
            stop_reason TEXT NOT NULL DEFAULT '',
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cache_read INTEGER NOT NULL DEFAULT 0,
            cache_write INTEGER NOT NULL DEFAULT 0,
            total_tokens INTEGER NOT NULL DEFAULT 0,
            est_thinking INTEGER NOT NULL DEFAULT 0,
            est_text INTEGER NOT NULL DEFAULT 0,
            est_builtin_tool INTEGER NOT NULL DEFAULT 0,
            est_mcp_tool INTEGER NOT NULL DEFAULT 0,
            est_tool_results INTEGER NOT NULL DEFAULT 0,
            tool_calls INTEGER NOT NULL DEFAULT 0,
            mcp_calls INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO usage_segment (session_id, agent_id, ts, input_tokens, output_tokens)
        VALUES ('legacy', 'jishu-self', 1700000000, 100, 50);
        PRAGMA user_version = 2;",
        )
        .unwrap();

        init_conn(&conn).unwrap();

        // 版本未变 → 未触发 DROP 重建，旧数据在且补了 cost 列（默认 0）。
        let (tokens, cost): (i64, f64) = conn
            .query_row(
                "SELECT input_tokens, cost FROM usage_segment WHERE session_id='legacy'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(tokens, 100);
        assert_eq!(cost, 0.0);

        // 新记账带 cost。
        let mut seg = seg(10, 5);
        seg.total_cost = 0.02;
        record_segment_on(&conn, "jishu-self", "new", &seg).unwrap();
        let cost: f64 = conn
            .query_row(
                "SELECT cost FROM usage_segment WHERE session_id='new'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!((cost - 0.02).abs() < 1e-9);
    }

    /// v0.9.3 需求7：按日聚合按**秒**比较与取日期（修复旧毫秒单位 bug——
    /// 旧查询下趋势恒空），cost 逐日累计。
    #[test]
    fn daily_summary_aggregates_by_day_in_seconds() {
        let conn = Connection::open_in_memory().unwrap();
        init_conn(&conn).unwrap();
        let base = 1_750_000_000i64; // 2025-06 起
        let day = 24 * 3600;
        // 两天各两段，显式 ts（record_segment_on 用当前时间不可控）。
        for (ts, in_tok, cost) in [
            (base, 100, 0.01),
            (base + 3600, 50, 0.02),
            (base + day, 200, 0.05),
        ] {
            conn.execute(
                "INSERT INTO usage_segment (session_id, agent_id, ts, input_tokens, cost)
             VALUES ('s1', 'a', ?1, ?2, ?3)",
                rusqlite::params![ts, in_tok, cost],
            )
            .unwrap();
        }

        let daily = daily_summary_on(&conn, base - day).unwrap();
        assert_eq!(daily.len(), 2);
        assert_eq!(daily[0].input_tokens, 150);
        assert!((daily[0].cost - 0.03).abs() < 1e-9);
        assert_eq!(daily[1].input_tokens, 200);
        assert!((daily[1].cost - 0.05).abs() < 1e-9);
        // 日期是真实日历日（旧 bug 下会是 1970 附近或恒空）。
        assert_ne!(daily[0].day, "1970-01-01");

        // 窗口外不聚合：since 晚于次日 → 只剩空。
        assert!(daily_summary_on(&conn, base + day + 1).unwrap().is_empty());
    }

    fn warm(input: u64, output: u64, cost: f64) -> WarmUsage {
        WarmUsage {
            kind: "cache_warm".into(),
            provider: "zhipu".into(),
            model: "glm-5.3-flash".into(),
            input_tokens: input,
            output_tokens: output,
            total_tokens: input + output,
            total_cost: cost,
            ..Default::default()
        }
    }

    /// v0.10.1 需求1 C-2：保温（cache_warm）花费单独一类——回合成本、回合分段数都不动；
    /// 会话行、按日汇总、累计里保温单列。回合和保温混着来（回合、保温、回合、保温）。
    #[test]
    fn warm_usage_is_recorded_apart_from_turn_cost() {
        let conn = Connection::open_in_memory().unwrap();
        init_conn(&conn).unwrap();
        record_segment_on(&conn, "jishu-self", "s1", &seg(100, 50)).unwrap();
        record_warm_on(&conn, "jishu-self", "s1", None, &warm(98_000, 12, 0.0042)).unwrap();
        record_segment_on(&conn, "jishu-self", "s1", &seg(200, 30)).unwrap();
        record_warm_on(&conn, "jishu-self", "s1", None, &warm(98_000, 10, 0.0040)).unwrap();

        let row = read_on(&conn, "s1").unwrap();
        assert_eq!(row.input_tokens, 300);
        assert_eq!(row.output_tokens, 80);
        assert!((row.total_cost - 0.02).abs() < 1e-9);
        assert_eq!(row.segments, 2, "回合分段数不因保温变多");
        assert_eq!(row.warm_count, 2);
        assert_eq!(row.warm_input, 196_000);
        assert_eq!(row.warm_output, 22);
        assert!((row.warm_cost - 0.0082).abs() < 1e-9);

        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM usage_segment WHERE session_id='s1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 2, "保温不往回合分段里写");
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM usage_warm WHERE session_id='s1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 2);

        // 没有保温的会话：保温各列是 0（不是读不出来）
        record_segment_on(&conn, "jishu-self", "s2", &seg(1, 1)).unwrap();
        let plain = read_on(&conn, "s2").unwrap();
        assert_eq!(plain.warm_count, 0);
        assert_eq!(plain.warm_cost, 0.0);

        let daily = daily_summary_on(&conn, 0).unwrap();
        assert_eq!(daily.len(), 1);
        assert!(
            (daily[0].cost - 0.03).abs() < 1e-9,
            "回合成本只有三个回合分段"
        );
        assert!((daily[0].warm_cost - 0.0082).abs() < 1e-9);

        let totals = totals_on(&conn).unwrap();
        assert!((totals.total_cost - 0.03).abs() < 1e-9);
        assert!((totals.warm_cost - 0.0082).abs() < 1e-9);
        assert_eq!(totals.warm_count, 2);
    }

    /// B2-5（2026-12-09 评审）：保温账本要有防重的键——`entry_id` 列 +
    /// (session_id, entry_id) 唯一索引。认「是同一个事件」的依据：pi 的保温条目在会话
    /// 落盘里带稳定 id（`entry.id`，8 位十六进制，真引擎夹具里两条分别是
    /// `00a7e8e4`/`752eddb4`），同名同会话再写一遍就撞索引。没带 id（NULL）的行不参与
    /// 防重——唯一索引里 NULL 互不相等，照记多少笔都行。
    #[test]
    fn usage_warm_has_a_dedup_key_on_session_and_entry_id() {
        let conn = Connection::open_in_memory().unwrap();
        init_conn(&conn).unwrap();
        let has_column: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('usage_warm') WHERE name = 'entry_id'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(has_column, 1, "usage_warm 要有 entry_id 列（防重键的一半）");
        conn.execute(
            "INSERT INTO usage_warm (session_id, entry_id, ts) VALUES ('s1', '00a7e8e4', 0)",
            [],
        )
        .unwrap();
        let dup = conn.execute(
            "INSERT INTO usage_warm (session_id, entry_id, ts) VALUES ('s1', '00a7e8e4', 0)",
            [],
        );
        assert!(
            dup.is_err(),
            "同一事件写第二笔要撞 (session_id, entry_id) 唯一索引"
        );
        // 没带 id 的不参与防重：两笔 NULL id 都放行。
        conn.execute(
            "INSERT INTO usage_warm (session_id, ts) VALUES ('s1', 0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO usage_warm (session_id, ts) VALUES ('s1', 0)",
            [],
        )
        .unwrap();
    }

    /// B2-5 的写路径半边：带条目 id 的写入口——同一个事件（同会话同 entry_id）写两遍
    /// 只记一笔；同样内容不同条目 id 是两个事件，都记；没带 id 的照记（当前连接循环
    /// 还没接线，行为与修复前一致——真引擎夹具里连续两条保温内容完全相同，不能按
    /// 内容判重）。
    #[test]
    fn warm_entries_dedupe_on_the_entry_id() {
        let conn = Connection::open_in_memory().unwrap();
        init_conn(&conn).unwrap();
        // read_on 要会话行在场（先记一段分段建行）；保温各列另行汇总，不受分段影响。
        record_segment_on(&conn, "jishu-self", "s1", &seg(10, 5)).unwrap();
        record_warm_on(
            &conn,
            "jishu-self",
            "s1",
            Some("00a7e8e4"),
            &warm(0, 1, 0.0201),
        )
        .unwrap();
        record_warm_on(
            &conn,
            "jishu-self",
            "s1",
            Some("00a7e8e4"),
            &warm(0, 1, 0.0201),
        )
        .unwrap();
        let row = read_on(&conn, "s1").unwrap();
        assert_eq!(row.warm_count, 1, "同一个事件写两遍只记一笔");
        record_warm_on(
            &conn,
            "jishu-self",
            "s1",
            Some("752eddb4"),
            &warm(0, 1, 0.0201),
        )
        .unwrap();
        let row = read_on(&conn, "s1").unwrap();
        assert_eq!(row.warm_count, 2, "不同条目 id 是两个事件，都记");
        record_warm_on(&conn, "jishu-self", "s1", None, &warm(0, 1, 0.0201)).unwrap();
        record_warm_on(&conn, "jishu-self", "s1", None, &warm(0, 1, 0.0201)).unwrap();
        let row = read_on(&conn, "s1").unwrap();
        assert_eq!(row.warm_count, 4, "没带 id 的不参与防重：照记");
    }

    /// B2-5 的兼容半边：这张表是这一版新建的，但已经有人用这一版的测试包跑过——已有的
    /// 库（v2、usage_warm 没有 entry_id 列）打开时要原地补列补索引，原有数据还在、版本
    /// 号不动（加列不升版本，v0.9.3 给 usage_segment 补 cost 列的先例）。
    #[test]
    fn entry_id_column_is_added_to_an_existing_v2_database() {
        let conn = Connection::open_in_memory().unwrap();
        init_conn(&conn).unwrap();
        record_segment_on(&conn, "jishu-self", "legacy", &seg(100, 50)).unwrap();
        // 把 usage_warm 换成「这一版测试包建出来」的老形状（无 entry_id），塞一行旧数据。
        conn.execute_batch(
            "DROP TABLE usage_warm;
             CREATE TABLE usage_warm (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                agent_id   TEXT NOT NULL DEFAULT '',
                ts INTEGER NOT NULL,
                kind TEXT NOT NULL DEFAULT '',
                provider TEXT NOT NULL DEFAULT '',
                model TEXT NOT NULL DEFAULT '',
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read INTEGER NOT NULL DEFAULT 0,
                cache_write INTEGER NOT NULL DEFAULT 0,
                total_tokens INTEGER NOT NULL DEFAULT 0,
                cost REAL NOT NULL DEFAULT 0,
                note TEXT
             );
             INSERT INTO usage_warm (session_id, ts, kind, input_tokens, cost)
                 VALUES ('legacy', 1700000000, 'cache_warm', 98000, 0.0042);
             PRAGMA user_version = 2;",
        )
        .unwrap();

        init_conn(&conn).unwrap();

        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, 2, "加列不升版本，不触发 DROP 重建");
        let has_column: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('usage_warm') WHERE name = 'entry_id'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(has_column, 1, "老库打开后要自动补上 entry_id 列");
        // 原有数据还在：回合的 1 行 + 保温的 1 行。
        let row = read_on(&conn, "legacy").unwrap();
        assert_eq!(row.input_tokens, 100, "回合数据没被动");
        assert_eq!(row.warm_count, 1, "旧保温行还在");
        assert!((row.warm_cost - 0.0042).abs() < 1e-9);
        // 补列之后防重就生效：同一 (session_id, entry_id) 第二笔撞索引。
        let dup = conn.execute(
            "INSERT INTO usage_warm (session_id, entry_id, ts) VALUES ('legacy', '00a7e8e4', 1)",
            [],
        );
        assert!(dup.is_ok(), "第一笔新形状要写得进去");
        let dup = conn.execute(
            "INSERT INTO usage_warm (session_id, entry_id, ts) VALUES ('legacy', '00a7e8e4', 1)",
            [],
        );
        assert!(dup.is_err(), "同一事件第二笔要撞唯一索引");
    }

    /// 只有保温、没有回合分段的那些天也出现在按日汇总里（保温那一列有数、回合那一列是 0）。
    #[test]
    fn daily_summary_lists_days_that_only_have_warm_usage() {
        let conn = Connection::open_in_memory().unwrap();
        init_conn(&conn).unwrap();
        conn.execute(
            "INSERT INTO usage_warm (session_id, agent_id, ts, kind, input_tokens, cost)
             VALUES ('s1', 'jishu-self', 1700000000, 'cache_warm', 1000, 0.5)",
            [],
        )
        .unwrap();
        let daily = daily_summary_on(&conn, 0).unwrap();
        assert_eq!(daily.len(), 1);
        assert_eq!(daily[0].day, "2023-11-14");
        assert_eq!(daily[0].input_tokens, 0);
        assert!((daily[0].cost - 0.0).abs() < 1e-9);
        assert!((daily[0].warm_cost - 0.5).abs() < 1e-9);
    }

    /// v0.10.1 评审 B2-4：保温的汇总只认 kind == "cache_warm" 的行。引擎把 `pi.appendUsage()`
    /// 开放给了扩展（示例 kind "subagent"）——那种用量哪怕落在了 usage_warm 表里（历史遗留 /
    /// 未来类别），也不得以「保温花费」的名义进会话行、累计、按日汇总。
    #[test]
    fn warm_totals_only_count_cache_warm_rows() {
        let conn = Connection::open_in_memory().unwrap();
        init_conn(&conn).unwrap();
        // 一笔回合分段（撑起 session_usage 的会话行）+ 一笔真保温 + 一笔别的 kind
        record_segment_on(&conn, "jishu-self", "s1", &seg(100, 50)).unwrap();
        record_warm_on(&conn, "jishu-self", "s1", None, &warm(98_000, 12, 0.0042)).unwrap();
        conn.execute(
            "INSERT INTO usage_warm (session_id, agent_id, ts, kind, input_tokens, cost)
             VALUES ('s1', 'jishu-self', 1700000000, 'subagent', 5000, 9.99)",
            [],
        )
        .unwrap();
        // 会话行：只有真保温那一笔
        let row = read_on(&conn, "s1").unwrap();
        assert_eq!(row.warm_count, 1);
        assert_eq!(row.warm_input, 98_000);
        assert!((row.warm_cost - 0.0042).abs() < 1e-9);
        // 累计
        let totals = totals_on(&conn).unwrap();
        assert_eq!(totals.warm_count, 1);
        assert!((totals.warm_cost - 0.0042).abs() < 1e-9);
        // 按日：保温各天加起来只有真保温那一笔（别的 kind 9.99 不进保温列）
        let daily = daily_summary_on(&conn, 0).unwrap();
        let warm_all: f64 = daily.iter().map(|day| day.warm_cost).sum();
        assert!((warm_all - 0.0042).abs() < 1e-9);
    }

    /// 老库（v2，没有 usage_warm 表）打开时补上这张表：旧数据不动、历史条目不回填。
    #[test]
    fn warm_table_is_added_to_an_existing_v2_database() {
        let conn = Connection::open_in_memory().unwrap();
        init_conn(&conn).unwrap();
        record_segment_on(&conn, "jishu-self", "legacy", &seg(100, 50)).unwrap();
        conn.execute_batch("DROP TABLE usage_warm; PRAGMA user_version = 2;")
            .unwrap();

        init_conn(&conn).unwrap();

        let row = read_on(&conn, "legacy").unwrap();
        assert_eq!(row.input_tokens, 100, "老数据没被动");
        assert_eq!(row.warm_count, 0, "历史条目不回填：老会话的保温就是 0");
        record_warm_on(&conn, "jishu-self", "legacy", None, &warm(10, 1, 0.001)).unwrap();
        let row = read_on(&conn, "legacy").unwrap();
        assert_eq!(row.warm_count, 1);
    }

    /// 配了套餐价格时：回合按套餐价重算，**保温那一列不动**——套餐价只有输入 / 输出两档，
    /// 而保温请求的量几乎全在缓存读取上（真引擎样本：输入 0、输出 1、缓存读取 20000），套上去会算成 0。
    #[test]
    fn pricing_leaves_warm_cost_as_reported() {
        let pricing = UsagePricingConfig {
            input_per_mtok: 4.0,
            output_per_mtok: 16.0,
        };
        let mut totals = UsageTotals {
            input_tokens: 1_000_000,
            output_tokens: 250_000,
            total_cost: 99.0,
            warm_cost: 0.0402,
            warm_count: 2,
            ..Default::default()
        };
        let mut top = vec![UsageSessionSummary {
            session_id: "s1".into(),
            agent_id: "jishu-self".into(),
            input_tokens: 500_000,
            output_tokens: 0,
            total_cost: 99.0,
            updated_at: 0,
            warm_cost: 0.0201,
        }];
        let mut daily = vec![UsageDailySummary {
            day: "2026-12-08".into(),
            input_tokens: 0,
            output_tokens: 0,
            cost: 99.0,
            warm_cost: 0.0201,
        }];

        apply_pricing(&pricing, &mut totals, &mut top, &mut daily);

        assert!((totals.total_cost - 8.0).abs() < 1e-9);
        assert!((top[0].total_cost - 2.0).abs() < 1e-9);
        assert!((daily[0].cost - 0.0).abs() < 1e-9);
        assert!((totals.warm_cost - 0.0402).abs() < 1e-9);
        assert!((top[0].warm_cost - 0.0201).abs() < 1e-9);
        assert!((daily[0].warm_cost - 0.0201).abs() < 1e-9);
        assert_eq!(totals.warm_count, 2);
    }

    /// 真引擎录下来的整条事件流过一遍记账。夹具是 `scripts/e2e/blocks/engine-probe.mjs --scenario warm`
    /// 录的（隔离目录起真的 `pi --mode rpc`：一个回合、两次保温，中间夹着消息落盘等别的事件）。
    /// 连接循环走的就是 book_pi_usage，这里把它交下来的账落进库：回合分段 1 行、保温 2 行，各是各的。
    #[test]
    fn real_engine_stream_books_warm_apart_from_turn_segments() {
        use crate::pi_rpc_runtime::{book_pi_usage, UsageBooking};
        let conn = Connection::open_in_memory().unwrap();
        init_conn(&conn).unwrap();
        let mut booked = Vec::new();
        for line in include_str!("pi_rpc_runtime/fixtures/pi-rpc-cache-warm.jsonl")
            .lines()
            .filter(|line| !line.trim().is_empty())
        {
            let event: serde_json::Value = serde_json::from_str(line).unwrap();
            let event_type = event
                .get("type")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            book_pi_usage(event_type, &event, Some(200_000), |booking| {
                booked.push(match booking {
                    UsageBooking::Segment(segment) => {
                        record_segment_on(&conn, "jishu-self", "s-real", &segment).unwrap();
                        "segment"
                    }
                    UsageBooking::Warm(warm) => {
                        // 和连接循环的调用点同一个写法：带上条目 id 落账
                        record_warm_on(
                            &conn,
                            "jishu-self",
                            "s-real",
                            warm.entry_id.as_deref(),
                            &warm,
                        )
                        .unwrap();
                        "warm"
                    }
                });
            });
        }
        assert_eq!(booked, vec!["segment", "warm", "warm"]);

        let row = read_on(&conn, "s-real").unwrap();
        assert_eq!(row.segments, 1);
        assert_eq!(row.input_tokens, 20_000);
        assert_eq!(row.output_tokens, 12);
        assert!((row.total_cost - 2.0012).abs() < 1e-9);
        assert_eq!(row.warm_count, 2);
        // 保温请求是「原样重发 + 输出上限 1 个 token」：量全在缓存读取上，输入是 0
        assert_eq!(row.warm_input, 0);
        assert_eq!(row.warm_output, 2);
        assert_eq!(row.warm_cache_read, 40_000);
        assert!((row.warm_cost - 0.0402).abs() < 1e-9);

        let totals = totals_on(&conn).unwrap();
        assert!((totals.total_cost - 2.0012).abs() < 1e-9);
        assert!((totals.warm_cost - 0.0402).abs() < 1e-9);
        assert_eq!(totals.warm_count, 2);

        // 同一条事件流重放一遍（评审 B2-5 的端到端）：两条保温的条目 id 和第一遍一样，撞唯一
        // 索引被丢弃——保温还是 2 笔、金额不变。回合分段没有防重键，不在这一条里判。
        for line in include_str!("pi_rpc_runtime/fixtures/pi-rpc-cache-warm.jsonl")
            .lines()
            .filter(|line| !line.trim().is_empty())
        {
            let event: serde_json::Value = serde_json::from_str(line).unwrap();
            let event_type = event
                .get("type")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            book_pi_usage(event_type, &event, Some(200_000), |booking| match booking {
                UsageBooking::Warm(warm) => {
                    let _ = record_warm_on(
                        &conn,
                        "jishu-self",
                        "s-real",
                        warm.entry_id.as_deref(),
                        &warm,
                    );
                }
                UsageBooking::Segment(_) => {}
            });
        }
        let replayed = read_on(&conn, "s-real").unwrap();
        assert_eq!(replayed.warm_count, 2, "同一个条目重放进来不该再多记一笔");
        assert!((replayed.warm_cost - 0.0402).abs() < 1e-9);
    }

    /// 带自定义停止原因和成本的生成分段（回合花销的用例用）。
    fn seg_cost(stop: &str, cost: f64) -> SegmentUsage {
        SegmentUsage {
            stop_reason: stop.into(),
            total_cost: cost,
            ..seg(1000, 100)
        }
    }

    /// v0.10.1 需求1 C-3：本轮花费只算最近这一轮——上一次回合收尾之后的全部生成分段
    ///（含收尾的那一段）。一轮 = 你发一句到它答完：中间的工具循环段（toolUse）都算这一轮；
    /// 被打断的那一轮也算一轮。压缩摘要的开销不是你在对话里花的，既不算进本轮、也不切断本轮。
    #[test]
    fn turn_cost_covers_only_the_latest_turn() {
        let conn = Connection::open_in_memory().unwrap();
        init_conn(&conn).unwrap();
        // 第一轮：工具循环 + 收尾
        record_segment_on(&conn, "jishu-self", "s1", &seg_cost("toolUse", 0.01)).unwrap();
        record_segment_on(&conn, "jishu-self", "s1", &seg_cost("stop", 0.03)).unwrap();
        assert!((read_on(&conn, "s1").unwrap().turn_cost - 0.04).abs() < 1e-9);

        // 中间压缩了一次：摘要的开销不该算成本轮，也不该把本轮清掉
        record_compaction_on(
            &conn,
            "jishu-self",
            "s1",
            &CompactionRecord {
                summary_cost: 0.5,
                ..Default::default()
            },
        )
        .unwrap();
        let row = read_on(&conn, "s1").unwrap();
        assert!((row.turn_cost - 0.04).abs() < 1e-9, "压缩摘要不算本轮花销");
        assert!((row.total_cost - 0.54).abs() < 1e-9, "累计里照旧有它");

        // 第二轮进行中（只有工具段）：本轮只算这一轮已经花掉的
        record_segment_on(&conn, "jishu-self", "s1", &seg_cost("toolUse", 0.05)).unwrap();
        assert!((read_on(&conn, "s1").unwrap().turn_cost - 0.05).abs() < 1e-9);
        // 第二轮收尾
        record_segment_on(&conn, "jishu-self", "s1", &seg_cost("stop", 0.07)).unwrap();
        let row = read_on(&conn, "s1").unwrap();
        assert!((row.turn_cost - 0.12).abs() < 1e-9);
        assert!((row.total_cost - 0.66).abs() < 1e-9);

        // 第三轮被打断：也是一轮
        record_segment_on(&conn, "jishu-self", "s1", &seg_cost("aborted", 0.09)).unwrap();
        let row = read_on(&conn, "s1").unwrap();
        assert!((row.turn_cost - 0.09).abs() < 1e-9);
        assert!((row.total_cost - 0.75).abs() < 1e-9);
    }

    /// 本轮起点怎么找（纯函数）：最近一段是收尾段 → 起点是上一个收尾段；这一轮还在进行 → 起点是最近那个收尾段；
    /// 还没有收尾过 → 从头；压缩摘要的行当它不存在（哪怕它排在最前面）。
    #[test]
    fn turn_boundary_picks_the_start_of_the_latest_turn() {
        let rows = |pairs: &[(i64, &str)]| {
            pairs
                .iter()
                .map(|(id, stop)| (*id, stop.to_string()))
                .collect::<Vec<_>>()
        };
        // 从新到旧：收尾(id 30) | 工具(20) | 收尾(10) —— 最近一轮是 20~30，起点是 10
        assert_eq!(
            turn_boundary(&rows(&[(30, "stop"), (20, "toolUse"), (10, "stop")])),
            10
        );
        // 这一轮在进行：工具(30) | 收尾(20) | 工具(10) —— 本轮是 30 往后，起点是 20
        assert_eq!(
            turn_boundary(&rows(&[(30, "toolUse"), (20, "stop"), (10, "toolUse")])),
            20
        );
        // 只有过了一轮：从头
        assert_eq!(turn_boundary(&rows(&[(30, "aborted"), (20, "toolUse")])), 0);
        // 第一轮还没收尾：从头
        assert_eq!(turn_boundary(&rows(&[(30, "toolUse"), (20, "toolUse")])), 0);
        // 最近一段是压缩摘要：当它不存在——最近一轮是 20~30，起点是 10
        assert_eq!(
            turn_boundary(&rows(&[
                (40, "compaction_summary"),
                (30, "stop"),
                (20, "toolUse"),
                (10, "stop")
            ])),
            10
        );
        // 压缩摘要插在两轮之间：这一轮在进行（工具 40），起点是收尾 30
        assert_eq!(
            turn_boundary(&rows(&[
                (40, "toolUse"),
                (35, "compaction_summary"),
                (30, "stop"),
                (20, "toolUse")
            ])),
            30
        );
        // 一段都没有
        assert_eq!(turn_boundary(&[]), 0);
    }

    /// 界面上按会话看的金额也套套餐价格——和用量看板同一条规矩（C-3）：
    /// 本轮和累计按套餐价重算，保温那一列不动。
    #[test]
    fn display_pricing_follows_the_same_tariff_as_the_overview() {
        let conn = Connection::open_in_memory().unwrap();
        init_conn(&conn).unwrap();
        let mut first = SegmentUsage {
            input_tokens: 1000,
            output_tokens: 100,
            ..seg_cost("stop", 99.0)
        };
        first.context_remaining = None;
        record_segment_on(&conn, "jishu-self", "s1", &first).unwrap();
        let mut second = SegmentUsage {
            input_tokens: 3000,
            output_tokens: 500,
            ..seg_cost("stop", 99.0)
        };
        second.context_remaining = None;
        record_segment_on(&conn, "jishu-self", "s1", &second).unwrap();
        record_warm_on(&conn, "jishu-self", "s1", None, &warm(0, 1, 0.0201)).unwrap();

        let mut row = read_on(&conn, "s1").unwrap();
        assert!((row.turn_cost - 99.0).abs() < 1e-9);
        let pricing = UsagePricingConfig {
            input_per_mtok: 4.0,
            output_per_mtok: 16.0,
        };
        apply_session_pricing(Some(&pricing), &mut row);

        // 本轮 = 第二轮：3000 入 × 4 + 500 出 × 16（每百万）
        assert!((row.turn_cost - 0.020).abs() < 1e-9);
        // 累计 = 两轮：(1000 + 3000) × 4 + (100 + 500) × 16
        assert!((row.total_cost - 0.0256).abs() < 1e-9);
        // 保温照引擎报的数
        assert!((row.warm_cost - 0.0201).abs() < 1e-9);

        // 没配套餐价格：一个数都不动
        let mut plain = read_on(&conn, "s1").unwrap();
        apply_session_pricing(None, &mut plain);
        assert!((plain.turn_cost - 99.0).abs() < 1e-9);
        assert!((plain.total_cost - 198.0).abs() < 1e-9);
    }

    /// 给界面的那一行要说清回合金额是哪种钱：套了套餐价 → 是元，记号（pricing_applied）是 true；
    /// 没套 → 还是引擎按模型价目记的美元，记号是 false。保温永远按引擎报的数，不走这个记号。
    #[test]
    fn display_row_says_whether_turn_amounts_are_package_priced() {
        let conn = Connection::open_in_memory().unwrap();
        init_conn(&conn).unwrap();
        let mut seg = SegmentUsage {
            input_tokens: 1000,
            output_tokens: 100,
            ..seg_cost("stop", 99.0)
        };
        seg.context_remaining = None;
        record_segment_on(&conn, "jishu-self", "s1", &seg).unwrap();
        record_warm_on(&conn, "jishu-self", "s1", None, &warm(0, 1, 0.0201)).unwrap();

        // 账本里读出来的行：没套过。字段名就是前端读的那个
        let booked = read_on(&conn, "s1").unwrap();
        assert!(!booked.pricing_applied);
        let raw = serde_json::to_value(&booked).unwrap();
        assert_eq!(raw["pricing_applied"], serde_json::Value::Bool(false));
        // 本轮的输入 / 输出量不交给前端（照旧）
        assert!(raw.get("turn_input").is_none());

        // 没配套餐价格：一个数都不动、记号也不动
        let mut plain = read_on(&conn, "s1").unwrap();
        apply_session_pricing(None, &mut plain);
        assert!(!plain.pricing_applied);
        assert!((plain.total_cost - 99.0).abs() < 1e-9);

        // 套了套餐价：回合金额换成元、记号是 true；保温还是引擎报的数
        let pricing = UsagePricingConfig {
            input_per_mtok: 4.0,
            output_per_mtok: 16.0,
        };
        let mut priced = read_on(&conn, "s1").unwrap();
        apply_session_pricing(Some(&pricing), &mut priced);
        assert!(priced.pricing_applied);
        // 1000 入 × 4 + 100 出 × 16（每百万）
        assert!((priced.total_cost - 0.0056).abs() < 1e-9);
        assert!((priced.warm_cost - 0.0201).abs() < 1e-9);
        let raw = serde_json::to_value(&priced).unwrap();
        assert_eq!(raw["pricing_applied"], serde_json::Value::Bool(true));
    }
}
