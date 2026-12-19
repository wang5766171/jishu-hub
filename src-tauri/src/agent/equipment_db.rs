//! 需求5（v0.9.8 合并版：任务驱动装备推荐与自适应套装）：equipment.db。
//!
//! 存储选型（用户质询 2026-11-22 定案）：运行时四份资产合一个 SQLite/WAL
//! 库（一域一库，对齐需求4 extensions.db 方向）——按行更新粒度、并发写
//! WAL 化解（安装链挂标 vs 推荐卡回写 tags_hint vs 画像落盘）、「只增不
//! 减资产」语义用表约束表达。
//!
//! 迁移策略（需求6「数据迁移精简」用户裁决 2026-12-16）：本库全是**可再生**
//! 数据——版本不符（`PRAGMA user_version`，含从没设过版本号的旧库）就把
//! 可再生的六张表删了重建，不写 ALTER/迁移（可再生的数据不写迁移的纪律）。版本
//! 检查挂在 [`with_conn`] 开库那一步：机枢和 `jishu-cli` 共用这份库文件，
//! 两头走的是同一个检查。项目画像不在此列——用户手工加、手工删的项目标签
//! 是不可再生数据，已挪到自己的小库（[`super::project_profile`]）；本库的
//! 重建**永不碰**旧表 `project_profiles`（留在库里，回滚窗口用）。
//!
//! 数据分层（防两本账）：
//! - 官方件档案真源 = curated.json（编译期，tags/stars 随版本）——本库
//!   **不存官方件行**，前端合并视图（catalog）现场拼接；
//! - 第三方件标签 = 本库 equipment_tags（三时机固化：安装时/懒固化；
//!   开发时机在 curated 侧）；
//! - 已装态 = 派生态（plugin_list/skillhub_installed/pi sources 现场算），
//!   本库不镜像。

use rusqlite::Connection;
use std::path::PathBuf;

/// db 路径（测试隔离：JISHU_EQUIPMENT_DB 重定向——与 extensions_db 同模式）。
pub(crate) fn db_path() -> PathBuf {
    if let Ok(p) = std::env::var("JISHU_EQUIPMENT_DB") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    crate::agent::manifest::hub_home().join("equipment.db")
}

/// schema 版本（`PRAGMA user_version`）。可再生的六张表随它整体换代：改了
/// [`SCHEMA_SQL`] 里的任何一句，必须把这里抬一档——版本号是旧库触发重建的
/// 唯一信号（守卫会拦「改建表语句不抬版本号」）。
pub const SCHEMA_VERSION: i64 = 1;

/// 可再生的六张表（删表清单固定这六张，**永不含 `project_profiles`**——那是
/// 用户手工标签的旧表，回滚窗口用）。
const REGENERABLE_TABLES: [&str; 6] = [
    "equipment_tags",
    "task_profiles",
    "equip_recommended",
    "equip_origins",
    "equip_shown",
    "equip_search_cache",
];

/// 六张表的当前建表语句（全列都在 CREATE 里写齐——重建就是 DROP + 重建，
/// 没有 ALTER）。列的业务含义（写在 Rust 注释里，SQL 里的行内注释保持短句）：
/// - `equipment_tags.description`：第三方件的一句话说明（见过即入库时记下的；
///   没有说明的不进推荐——「没有说明的不推荐」的质量线靠它）；
/// - `equipment_tags.stars_note`：星级依据的原始数字（技能市场评分 / GitHub
///   星数 / 周下载量）；
/// - `equipment_tags.downloads` / `downloads_at`：技能市场的总下载量与取值
///   时刻（只有技能市场有；旧行都是 NULL，不拿评分顶替）。`downloads_at` 还兼作
///   「问过、市场没有数」的核对时刻（下载量仍 NULL，评审遗留第 17 条）；
/// - `equip_shown`：目录里已经给智能体看过的候选（「之后有新候选才提」的依据）；
/// - `equip_search_cache`：检索结果的短缓存（正缓存 10 分钟，同一组关键词
///   不重复联网）与负缓存行（键前缀 [`SEARCH_NEGATIVE_KEY_PREFIX`] 分开）。
const SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS equipment_tags (
  -- 装备统一 ref（skillhub:<slug> / pi:<source>；官方 curated:*
  -- 档案在 curated.json 不入库，防双真源）。
  ref          TEXT PRIMARY KEY,
  title        TEXT NOT NULL DEFAULT '',
  -- JSON 数组（中文短语，L0 子串命中）。
  tags         TEXT NOT NULL DEFAULT '[]',
  stars        INTEGER NOT NULL DEFAULT 3,
  -- official | tested | signals（官方件不落本表，此列多为
  -- install/lazy 场景的 signals；agent 实测可升 tested）。
  stars_basis  TEXT NOT NULL DEFAULT 'signals',
  -- install | lazy（固化时机；设计三时机之两机）。
  source       TEXT NOT NULL DEFAULT 'lazy',
  installed_at INTEGER,
  updated_at   INTEGER NOT NULL,
  -- 一句话说明。
  description  TEXT NOT NULL DEFAULT '',
  -- 星级依据的原始数字。
  stars_note   TEXT NOT NULL DEFAULT '',
  -- 总下载量与取值时刻。
  downloads    INTEGER,
  downloads_at INTEGER
);
CREATE TABLE IF NOT EXISTS task_profiles (
  session_id TEXT PRIMARY KEY,
  scene      TEXT NOT NULL DEFAULT 'custom',
  keywords   TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS equip_recommended (
  session_id TEXT NOT NULL,
  ref        TEXT NOT NULL,
  at         INTEGER NOT NULL,
  PRIMARY KEY (session_id, ref)
);
CREATE TABLE IF NOT EXISTS equip_origins (
  ref TEXT PRIMARY KEY,
  -- recommend-card | input-bar | market-zone | onboarding | manual
  via TEXT NOT NULL,
  at  INTEGER NOT NULL
);
-- 已给智能体看过的候选。
CREATE TABLE IF NOT EXISTS equip_shown (
  session_id TEXT NOT NULL,
  ref        TEXT NOT NULL,
  at         INTEGER NOT NULL,
  PRIMARY KEY (session_id, ref)
);
-- 检索短缓存与负缓存。
CREATE TABLE IF NOT EXISTS equip_search_cache (
  cache_key TEXT PRIMARY KEY,
  payload   TEXT NOT NULL,
  at        INTEGER NOT NULL
);
"#;

/// 这个库的连接出口。开库先核版本号（[`rebuild_if_stale`]），再交给调用方
/// ——机枢和 `jishu-cli` 两头共用这一份库文件，也都从这里走。
pub(super) fn with_conn<T>(
    f: impl FnOnce(&Connection) -> Result<T, rusqlite::Error>,
) -> Result<T, String> {
    let path = db_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let conn = Connection::open(&path).map_err(|e| format!("equipment.db 打开失败: {e}"))?;
    // 与 memory_store / pending_messages 同款：撞上别的进程（jishu-cli 是本版
    // 新增的第二个写方）持锁时等一等，不直接报错（评审修复 C16）。
    conn.busy_timeout(std::time::Duration::from_secs(3))
        .map_err(|e| format!("equipment.db busy_timeout 失败: {e}"))?;
    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(|e| format!("equipment.db WAL 失败: {e}"))?;
    rebuild_if_stale(&conn).map_err(|e| format!("equipment.db 版本检查失败: {e}"))?;
    f(&conn).map_err(|e| format!("equipment.db 操作失败: {e}"))
}

/// 版本不符（含从没设过版本号的旧库）就把可再生的六张表删了重建、写上当前
/// 版本号——与 usage_store 同一策略（本库全是可再生数据，旧数据弃置）。
///
/// 删表、重建、写版本号放在一个立即开始的事务里，拿到锁以后再核一次版本号
/// （与 `pending_messages` 同款）：机枢和 `jishu-cli` 是同一个库上的两个进程，
/// 不这样做的话后到的会把先到的刚建好的再删一遍。
fn rebuild_if_stale(conn: &Connection) -> Result<(), rusqlite::Error> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version == SCHEMA_VERSION {
        return Ok(());
    }
    conn.execute_batch("BEGIN IMMEDIATE")?;
    let rebuilt = || -> Result<(), rusqlite::Error> {
        let current: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if current != SCHEMA_VERSION {
            let drops = REGENERABLE_TABLES
                .iter()
                .map(|t| format!("DROP TABLE IF EXISTS {t};"))
                .collect::<Vec<_>>()
                .join("\n");
            conn.execute_batch(&format!(
                "{drops}\n{SCHEMA_SQL} PRAGMA user_version = {SCHEMA_VERSION};"
            ))?;
        }
        Ok(())
    }();
    match rebuilt {
        Ok(()) => conn.execute_batch("COMMIT"),
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}

/// 触发一次开库检查（版本不符就重建）。库的建表全部在 [`with_conn`] 开库那
/// 一步完成——这里只是显式开一次：`jishu-cli equip` 与测试用。
pub fn ensure_schema() -> Result<(), String> {
    with_conn(|_| Ok(()))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 安装链 meta（前端调用安装命令时的可选参数）：via=推荐链路来源
/// （recommend-card/input-bar/market-zone/onboarding，缺省 manual）；
/// title=第三方件友好名（agent 推荐块/市场卡带回）；tags=agent 推荐理由
/// 提取的标签（安装时机固化标签的原料，手动装缺省空）。
#[derive(Debug, Clone, Default, serde::Deserialize)]
pub struct InstallMeta {
    #[serde(default)]
    pub via: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
}

impl InstallMeta {
    /// via 归一：空 = manual。
    pub fn via_or_manual(&self) -> &str {
        if self.via.is_empty() {
            "manual"
        } else {
            &self.via
        }
    }
}

// ── equipment_tags：第三方件标签库（三时机固化的落点） ──

/// 标签行视图（前端整表拉取后本地算命中；hub 侧拼候选目录也读它）。
#[derive(Debug, Clone, serde::Serialize)]
pub struct EquipmentTagRow {
    pub r#ref: String,
    pub title: String,
    pub tags: Vec<String>,
    pub stars: u8,
    pub stars_basis: String,
    pub source: String,
    pub installed_at: Option<i64>,
    /// 一句话说明（见过即入库时记下的；没有说明的不进推荐）。
    pub description: String,
    /// 星级依据的原始数字（技能市场评分 / GitHub 星数 / 周下载量）。
    pub stars_note: String,
    /// 技能市场的总下载量（v0.10.1 需求5 改造）：旧行、取不到的都是 null。
    pub downloads: Option<i64>,
    /// downloads 是什么时候取到的（毫秒时间戳）；downloads 为 null 时它也是 null。
    pub downloads_at: Option<i64>,
}

fn read_tag_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<EquipmentTagRow> {
    let tags_json: String = r.get(2)?;
    Ok(EquipmentTagRow {
        r#ref: r.get(0)?,
        title: r.get(1)?,
        tags: serde_json::from_str(&tags_json).unwrap_or_default(),
        stars: r.get::<_, i64>(3)? as u8,
        stars_basis: r.get(4)?,
        source: r.get(5)?,
        installed_at: r.get(6)?,
        description: r.get::<_, Option<String>>(7)?.unwrap_or_default(),
        stars_note: r.get::<_, Option<String>>(8)?.unwrap_or_default(),
        downloads: r.get(9)?,
        downloads_at: r.get(10)?,
    })
}

const TAG_ROW_COLUMNS: &str = "ref, title, tags, stars, stars_basis, source, installed_at, description, stars_note, downloads, downloads_at FROM equipment_tags";

pub fn tags_list() -> Result<Vec<EquipmentTagRow>, String> {
    with_conn(|conn| {
        let mut stmt = conn.prepare(&format!("SELECT {TAG_ROW_COLUMNS} ORDER BY ref"))?;
        let rows = stmt
            .query_map([], read_tag_row)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    })
}

/// upsert 标签行（安装链挂标 / 懒固化 / tags_hint 回写共用）。
/// 空字段不覆盖已有值（COALESCE 语义）——手动装 tags 留空待懒固化补。
/// 调用即记 installed_at（安装时机的语义：装了的件才走这里）。
pub fn tag_upsert(
    r#ref: &str,
    title: Option<&str>,
    tags: Option<&[String]>,
    stars: Option<u8>,
    source: Option<&str>,
) -> Result<(), String> {
    shelf_upsert(&ShelfEntry {
        r#ref,
        title: title.unwrap_or(""),
        tags: tags.map(|t| serde_json::to_string(t).unwrap_or_else(|_| "[]".into())),
        stars: stars.map(|s| s as i64),
        stars_basis: None,
        stars_note: None,
        source: source.unwrap_or(""),
        installed_at: Some(now_ms()),
        description: None,
        downloads: None,
    })
}

/// 标签库一次写入的内容。空串 / None 的字段不覆盖已有值。
pub struct ShelfEntry<'a> {
    pub r#ref: &'a str,
    pub title: &'a str,
    /// JSON 数组；None = 不动已有标签。注意是 `Option`：传空串会被写成一个
    /// 不合法的 JSON（修前「空标签写成空串」就是这么来的），留空一律传 None。
    pub tags: Option<String>,
    pub stars: Option<i64>,
    pub stars_basis: Option<&'a str>,
    pub stars_note: Option<&'a str>,
    pub source: &'a str,
    /// Some = 这一刻装了；None = 只是见过（还没装）。
    pub installed_at: Option<i64>,
    pub description: Option<&'a str>,
    /// 技能市场的总下载量：Some = 这次取到的（覆盖旧值并刷新 downloads_at）；
    /// None = 不动已有值。
    pub downloads: Option<i64>,
}

/// 标签库的 upsert：空字段不覆盖已有值；星级只升不降；星级依据与它的原始数字
/// 跟着更高的那一次走；下载量给了就覆盖并刷新取值时刻，没给保留原值。
/// 「见过即入库」（检索到 / 打开详情 / 安装）三个时机与安装链挂标都落在这里
/// ——卸载不删行。
pub fn shelf_upsert(entry: &ShelfEntry<'_>) -> Result<(), String> {
    with_conn(|conn| shelf_upsert_on(conn, entry))
}

fn shelf_upsert_on(conn: &Connection, entry: &ShelfEntry<'_>) -> Result<(), rusqlite::Error> {
    let now = now_ms();
    // 这一路没带下载量就不写取值时刻（update 用 COALESCE 保留既有值——包括
    // 「问过、市场没有数」记下的核对时刻，再见一次不重置它）。
    let downloads_at = entry.downloads.map(|_| now);
    conn.execute(
        "INSERT INTO equipment_tags
           (ref, title, tags, stars, stars_basis, source, installed_at, updated_at, description, stars_note, downloads, downloads_at)
         VALUES (?1, ?2, COALESCE(?3, '[]'), COALESCE(?4, 3), COALESCE(?5, 'signals'), ?6, ?7, ?8, COALESCE(?9, ''), COALESCE(?10, ''), ?11, ?12)
         ON CONFLICT(ref) DO UPDATE SET
           title       = CASE WHEN excluded.title != '' THEN excluded.title ELSE equipment_tags.title END,
           tags        = CASE WHEN excluded.tags != '[]' THEN excluded.tags ELSE equipment_tags.tags END,
           stars       = MAX(equipment_tags.stars, excluded.stars),
           stars_basis = CASE WHEN excluded.stars >= equipment_tags.stars AND excluded.stars_basis != 'signals'
                              THEN excluded.stars_basis ELSE equipment_tags.stars_basis END,
           stars_note  = CASE WHEN excluded.stars >= equipment_tags.stars AND excluded.stars_note != ''
                              THEN excluded.stars_note ELSE equipment_tags.stars_note END,
           source      = CASE WHEN excluded.source != '' THEN excluded.source ELSE equipment_tags.source END,
           installed_at = COALESCE(excluded.installed_at, equipment_tags.installed_at),
           description = CASE WHEN excluded.description != '' THEN excluded.description ELSE equipment_tags.description END,
           downloads   = COALESCE(excluded.downloads, equipment_tags.downloads),
           downloads_at = COALESCE(excluded.downloads_at, equipment_tags.downloads_at),
           updated_at  = excluded.updated_at",
        rusqlite::params![
            entry.r#ref,
            entry.title,
            entry.tags,
            entry.stars,
            entry.stars_basis,
            entry.source,
            entry.installed_at,
            now,
            entry.description,
            entry.stars_note,
            entry.downloads,
            downloads_at,
        ],
    )?;
    Ok(())
}

/// 货架行最多带几个标签。
const MAX_SHELF_TAGS: usize = 8;

/// 一件第三方件「见过」时记下的内容（检索到 / 打开详情）。
pub struct SeenItem<'a> {
    pub r#ref: &'a str,
    pub title: &'a str,
    /// 市场给的分类（技能市场 subCategories 的中文名 / 扩展库 category 拆开）
    /// ——与货架上已有的标签取并集。v0.10.1 需求5 改造前记的是检索词，那是
    /// 货架被搜索词污染的根因。
    pub tags: &'a [String],
    pub stars: u8,
    /// 星级依据的代码（skillhub-score / weekly-downloads / github-stars / signals）。
    pub stars_basis: &'a str,
    pub stars_note: &'a str,
    pub description: &'a str,
    /// 技能市场的总下载量（扩展库没有）。给了就覆盖并刷新取值时刻。
    pub downloads: Option<i64>,
}

/// 见过即入库：写入或更新一件**没装**的第三方件的货架行。标签与已有的取并集
///（先到的在前，最多 8 个）——标签是市场给的分类。没有标签时写 `[]`。
pub fn shelf_seen(item: &SeenItem<'_>) -> Result<(), String> {
    use rusqlite::OptionalExtension;
    with_conn(|conn| {
        let existing: Vec<String> = conn
            .query_row(
                "SELECT tags FROM equipment_tags WHERE ref = ?1",
                [item.r#ref],
                |r| r.get::<_, String>(0),
            )
            .optional()?
            .and_then(|json| serde_json::from_str(&json).ok())
            .unwrap_or_default();
        let mut merged = existing;
        for tag in item.tags {
            if merged.len() < MAX_SHELF_TAGS && !merged.iter().any(|t| t == tag) {
                merged.push(tag.clone());
            }
        }
        let tags_json = serde_json::to_string(&merged).unwrap_or_else(|_| "[]".into());
        shelf_upsert_on(
            conn,
            &ShelfEntry {
                r#ref: item.r#ref,
                title: item.title,
                tags: Some(tags_json),
                stars: Some(item.stars as i64),
                stars_basis: Some(item.stars_basis),
                stars_note: Some(item.stars_note),
                source: "lazy",
                installed_at: None,
                description: Some(item.description),
                downloads: item.downloads,
            },
        )
    })
}

/// 货架上还没有下载量的技能市场的件（没装的——推荐里会出现的只有这些），最多 `limit` 件。
/// 给启动后的补数用：升上来的机器货架上已有的件都是这一版之前进的，没有这个数。
/// 市场答「没有这个数」的件在 [`DOWNLOADS_RECHECK_MS`] 之内不重问（见 [`shelf_note_downloads_asked`]，
/// 评审遗留第 17 条）。
pub fn downloads_missing(limit: usize) -> Vec<String> {
    let cutoff = now_ms() - DOWNLOADS_RECHECK_MS;
    let found = with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT ref FROM equipment_tags
             WHERE ref LIKE 'skillhub:%' AND installed_at IS NULL AND downloads IS NULL
               AND (downloads_at IS NULL OR downloads_at < ?2)
             ORDER BY ref LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(rusqlite::params![limit as i64, cutoff], |r| {
                r.get::<_, String>(0)
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    });
    found.unwrap_or_default()
}

/// 市场答「没有这个数」之后，隔多久再问它一次（评审遗留第 17 条）。补数一轮只在启动后跑
/// 一次：间隔按「问的节奏」定而不是按小时——一周。下载量不是急数据（界面取不到就不显示
/// 数字），新上的件最迟一周内会被再核对到；比这更短只是白问。
pub const DOWNLOADS_RECHECK_MS: i64 = 7 * 24 * 60 * 60 * 1000;

/// 记一笔「问过了，市场没有这个数」（评审遗留第 17 条）：只写核对时刻（`downloads_at`），
/// 下载量仍是 NULL。[`downloads_missing`] 在 [`DOWNLOADS_RECHECK_MS`] 之内不再把它排进
/// 要问的清单。旁路资产：写失败只记日志，不影响补数的结果。
pub fn shelf_note_downloads_asked(r#ref: &str) {
    let result = with_conn(|conn| {
        conn.execute(
            "UPDATE equipment_tags SET downloads_at = ?2 WHERE ref = ?1 AND downloads IS NULL",
            rusqlite::params![r#ref, now_ms()],
        )?;
        Ok(())
    });
    if let Err(e) = result {
        log::warn!("[equipment] 记「市场没有数」失败 {}: {e}", r#ref);
    }
}

/// 给一件补上下载量和取值时刻。只动这两列；已经有数的不覆盖（返回 false）。
pub fn shelf_set_downloads(r#ref: &str, downloads: i64) -> Result<bool, String> {
    with_conn(|conn| {
        let changed = conn.execute(
            "UPDATE equipment_tags SET downloads = ?1, downloads_at = ?2 WHERE ref = ?3 AND downloads IS NULL",
            rusqlite::params![downloads, now_ms(), r#ref],
        )?;
        Ok(changed > 0)
    })
}

// ── task_profiles：任务画像（L2 产出 / L1 消费；LRU 20） ──

#[derive(Debug, Clone, serde::Serialize)]
pub struct TaskProfileRow {
    pub session_id: String,
    pub scene: String,
    pub keywords: Vec<String>,
    pub updated_at: i64,
}

/// 最近一份画像（跨会话消费：市场推荐区/输入框建议条）。
pub fn profile_latest() -> Result<Option<TaskProfileRow>, String> {
    with_conn(|conn| {
        let mut stmt =
            conn.prepare("SELECT session_id, scene, keywords, updated_at FROM task_profiles ORDER BY updated_at DESC LIMIT 1")?;
        let mut rows = stmt.query_map([], |r| {
            let kw: String = r.get(2)?;
            Ok(TaskProfileRow {
                session_id: r.get(0)?,
                scene: r.get(1)?,
                keywords: serde_json::from_str(&kw).unwrap_or_default(),
                updated_at: r.get(3)?,
            })
        })?;
        match rows.next() {
            Some(Ok(p)) => Ok(Some(p)),
            Some(Err(e)) => Err(e),
            None => Ok(None),
        }
    })
}

/// 画像落盘（同会话覆盖刷新）+ LRU 淘汰（保留最近 20 条）。
pub fn profile_upsert(session_id: &str, scene: &str, keywords: &[String]) -> Result<(), String> {
    let kw = serde_json::to_string(keywords).unwrap_or_else(|_| "[]".into());
    with_conn(|conn| {
        conn.execute(
            "INSERT INTO task_profiles (session_id, scene, keywords, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(session_id) DO UPDATE SET
               scene = excluded.scene, keywords = excluded.keywords, updated_at = excluded.updated_at",
            rusqlite::params![session_id, scene, kw, now_ms()],
        )?;
        conn.execute(
            "DELETE FROM task_profiles WHERE session_id NOT IN (
               SELECT session_id FROM task_profiles ORDER BY updated_at DESC LIMIT 20
             )",
            [],
        )?;
        Ok(())
    })
}

// ── equip_recommended：已推记忆（防重复推 + 每会话限次的数据面） ──

pub fn recommended_list(session_id: &str) -> Result<Vec<String>, String> {
    with_conn(|conn| {
        let mut stmt =
            conn.prepare("SELECT ref FROM equip_recommended WHERE session_id = ?1 ORDER BY at")?;
        let rows = stmt
            .query_map([session_id], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    })
}

/// 推荐记录（幂等：同会话同 ref 只记一行；同一次调用=同一时刻=同一批）。
pub fn recommended_add(session_id: &str, refs: &[String]) -> Result<(), String> {
    let at = now_ms();
    with_conn(|conn| {
        for r#ref in refs {
            conn.execute(
                "INSERT INTO equip_recommended (session_id, ref, at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(session_id, ref) DO NOTHING",
                rusqlite::params![session_id, r#ref, at],
            )?;
        }
        Ok(())
    })
}

/// 该会话已推荐「批次」数（限次判定：同批多 ref 记一次时刻）。
pub fn recommended_batch_count(session_id: &str) -> Result<i64, String> {
    with_conn(|conn| {
        conn.query_row(
            "SELECT COUNT(DISTINCT at) FROM equip_recommended WHERE session_id = ?1",
            [session_id],
            |r| r.get(0),
        )
        .map_err(|e| e.into())
    })
}

/// 重置推荐记忆（设置页动作：清全表）。
pub fn recommended_clear() -> Result<(), String> {
    with_conn(|conn| {
        conn.execute("DELETE FROM equip_recommended", [])
            .map(|_| ())
    })
}

/// 会话删除时清理（与 recommended / shown / 画像三表同步）。
pub fn session_cleanup(session_id: &str) -> Result<(), String> {
    with_conn(|conn| {
        conn.execute(
            "DELETE FROM equip_recommended WHERE session_id = ?1",
            [session_id],
        )?;
        conn.execute(
            "DELETE FROM equip_shown WHERE session_id = ?1",
            [session_id],
        )?;
        conn.execute(
            "DELETE FROM task_profiles WHERE session_id = ?1",
            [session_id],
        )?;
        Ok(())
    })
}

// ── equip_shown：目录里已经给智能体看过的候选（v0.10.1 需求5 S3） ──
//
// 「之后有新候选才提」的依据：首条消息附过目录的候选记在这里；之后的消息只在
// 本地匹配出**这个会话没推过、也没给智能体看过**的候选时才再附。

/// 这个会话已经看过的候选 ref。
pub fn shown_list(session_id: &str) -> Result<Vec<String>, String> {
    with_conn(|conn| {
        let mut stmt =
            conn.prepare("SELECT ref FROM equip_shown WHERE session_id = ?1 ORDER BY at, ref")?;
        let rows = stmt
            .query_map([session_id], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    })
}

/// 记下这一批候选已经给智能体看过（幂等）。
pub fn shown_add(session_id: &str, refs: &[String]) -> Result<(), String> {
    if refs.is_empty() {
        return Ok(());
    }
    let at = now_ms();
    with_conn(|conn| {
        for r#ref in refs {
            conn.execute(
                "INSERT INTO equip_shown (session_id, ref, at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(session_id, ref) DO NOTHING",
                rusqlite::params![session_id, r#ref, at],
            )?;
        }
        Ok(())
    })
}

/// 会话号搬家（新会话的临时号 → 真实号）：已看过的候选跟着搬。
pub fn shown_rename_session(from: &str, to: &str) -> Result<(), String> {
    if from == to {
        return Ok(());
    }
    with_conn(|conn| {
        let refs = conn
            .prepare("SELECT ref FROM equip_shown WHERE session_id = ?1")?
            .query_map([from], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<String>, _>>()?;
        for r#ref in refs {
            conn.execute(
                "INSERT INTO equip_shown (session_id, ref, at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(session_id, ref) DO NOTHING",
                rusqlite::params![to, r#ref, now_ms()],
            )?;
        }
        conn.execute("DELETE FROM equip_shown WHERE session_id = ?1", [from])?;
        Ok(())
    })
}

// ── equip_search_cache：检索结果的短缓存（v0.10.1 需求5 H4） ──

/// 检索缓存的保留时长：10 分钟。
pub const SEARCH_CACHE_TTL_MS: i64 = 10 * 60 * 1000;

/// 取没过期的缓存；没有、过期、读不出来都返回 None（读不出来就当没有，照常联网）。
pub fn search_cache_get(cache_key: &str) -> Option<String> {
    use rusqlite::OptionalExtension;
    let found: Option<(String, i64)> = with_conn(|conn| {
        Ok(conn
            .query_row(
                "SELECT payload, at FROM equip_search_cache WHERE cache_key = ?1",
                [cache_key],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
            )
            .optional()?)
    })
    .ok()
    .flatten();
    found
        .filter(|(_, at)| now_ms().saturating_sub(*at) < SEARCH_CACHE_TTL_MS)
        .map(|(payload, _)| payload)
}

/// 写入检索缓存（旁路资产：写失败只记日志，不影响检索结果）。
pub fn search_cache_put(cache_key: &str, payload: &str) {
    let result = with_conn(|conn| {
        conn.execute(
            "INSERT INTO equip_search_cache (cache_key, payload, at) VALUES (?1, ?2, ?3)
             ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload, at = excluded.at",
            rusqlite::params![cache_key, payload, now_ms()],
        )?;
        Ok(())
    });
    if let Err(e) = result {
        log::warn!("[equipment] 检索缓存写入失败 {cache_key}: {e}");
    }
}

/// 清掉过期与过量的缓存行（保留最近 400 行——每次检索最多写几行，够 10 分钟窗口用）。
pub fn search_cache_prune() -> Result<(), String> {
    with_conn(|conn| {
        conn.execute(
            "DELETE FROM equip_search_cache WHERE at < ?1 OR cache_key NOT IN (
               SELECT cache_key FROM equip_search_cache ORDER BY at DESC LIMIT 400
             )",
            [now_ms() - SEARCH_CACHE_TTL_MS],
        )?;
        // 负缓存的行命短：过了它自己的保留时长就清，不占正缓存的 10 分钟窗口。
        conn.execute(
            "DELETE FROM equip_search_cache WHERE cache_key LIKE ?1 || '%' AND at < ?2",
            rusqlite::params![
                SEARCH_NEGATIVE_KEY_PREFIX,
                now_ms() - SEARCH_NEGATIVE_TTL_MS
            ],
        )?;
        Ok(())
    })
}

/// 负缓存的保留时长：预检索失败 / 超时后，同一个查询短时间内不再重试联网
///（比正缓存短——网络恢复后最多错过这几分钟的候选）。
pub const SEARCH_NEGATIVE_TTL_MS: i64 = 2 * 60 * 1000;

/// 负缓存行的键前缀：与正缓存共用 `equip_search_cache` 一张表，靠前缀分开键
/// 空间；读按负缓存的保留时长判过期，[`search_cache_prune`] 按它提前清行。
pub const SEARCH_NEGATIVE_KEY_PREFIX: &str = "presearch-fail:";

/// 这条查询最近有没有失败过（负缓存）：有就跳过联网，当这一路查不到。
pub fn search_negative_get(cache_key: &str) -> bool {
    use rusqlite::OptionalExtension;
    let found: Option<i64> = with_conn(|conn| {
        Ok(conn
            .query_row(
                "SELECT at FROM equip_search_cache WHERE cache_key = ?1",
                [cache_key],
                |r| r.get::<_, i64>(0),
            )
            .optional()?)
    })
    .ok()
    .flatten();
    found.is_some_and(|at| now_ms().saturating_sub(at) < SEARCH_NEGATIVE_TTL_MS)
}

/// 记一笔负缓存（旁路资产：写失败只记日志，不影响检索）。
pub fn search_negative_put(cache_key: &str) {
    let result = with_conn(|conn| {
        conn.execute(
            "INSERT INTO equip_search_cache (cache_key, payload, at) VALUES (?1, '', ?2)
             ON CONFLICT(cache_key) DO UPDATE SET payload = '', at = excluded.at",
            rusqlite::params![cache_key, now_ms()],
        )?;
        Ok(())
    });
    if let Err(e) = result {
        log::warn!("[equipment] 负缓存写入失败 {cache_key}: {e}");
    }
}

// ── equip_origins：来源台账（反馈信号：每件从哪来） ──

#[derive(Debug, Clone, serde::Serialize)]
pub struct OriginRow {
    pub r#ref: String,
    pub via: String,
    pub at: i64,
}

pub fn origins_list() -> Result<Vec<OriginRow>, String> {
    with_conn(|conn| {
        let mut stmt = conn.prepare("SELECT ref, via, at FROM equip_origins ORDER BY at DESC")?;
        let rows = stmt
            .query_map([], |r| {
                Ok(OriginRow {
                    r#ref: r.get(0)?,
                    via: r.get(1)?,
                    at: r.get(2)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    })
}

/// 安装链收尾统一挂点：来源 upsert（manual 为默认，推荐链路各面传入）。
pub fn origin_upsert(r#ref: &str, via: &str) -> Result<(), String> {
    with_conn(|conn| {
        conn.execute(
            "INSERT INTO equip_origins (ref, via, at) VALUES (?1, ?2, ?3)
             ON CONFLICT(ref) DO UPDATE SET via = excluded.via, at = excluded.at",
            rusqlite::params![r#ref, via, now_ms()],
        )?;
        Ok(())
    })
}

/// 安装链统一收尾（挂标 + 台账一步）：skillhub/pi 第三方件进标签库，
/// curated 官方件只记来源（档案真源在 curated.json，防双真源）。
pub fn record_install(
    r#ref: &str,
    via: &str,
    title: Option<&str>,
    tags_hint: Option<&[String]>,
) -> Result<(), String> {
    if r#ref.starts_with("curated:") {
        return origin_upsert(r#ref, via);
    }
    // 失败仅记日志不阻断安装主流程（台账是旁路资产——与卸载级联停用
    // 同语义：数据来源没了不该挡用户装东西）。
    let _ = tag_upsert(r#ref, title, tags_hint, None, Some("install"));
    if let Err(e) = origin_upsert(r#ref, via) {
        log::warn!("[equipment] origin upsert 失败 ref={}: {e}", r#ref);
    }
    Ok(())
}

// ── 装备目录注入块 ──
//
// v0.10.1 需求5 起挪到 `agent::equip_catalog`：目录只认「项目标签 + 这条消息」
// 匹配出来的候选（本库的标签库行是它的货架之一），判定与预检索都在那一边。

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试隔离（与 extensions_db 同模式）：guard 由测试持有整个周期——
    /// JISHU_EQUIPMENT_DB 环境变量在并行测试间独占。
    fn test_db(_guard: &std::sync::MutexGuard<'_, ()>) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_EQUIPMENT_DB", dir.path().join("equipment.db"));
        ensure_schema().unwrap();
        dir
    }

    fn lock() -> std::sync::MutexGuard<'static, ()> {
        crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    #[test]
    fn schema_idempotent_and_tag_upsert_semantics() {
        let guard = lock();
        let _dir = test_db(&guard);
        ensure_schema().unwrap(); // 二次建表幂等

        // 手动装：tags 留空，title 有值。
        tag_upsert(
            "skillhub:pmaster",
            Some("产品经理综合技能"),
            None,
            None,
            Some("install"),
        )
        .unwrap();
        let rows = tags_list().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].title, "产品经理综合技能");
        assert!(rows[0].tags.is_empty(), "手动装 tags 留空待懒固化");
        assert_eq!(rows[0].source, "install");
        assert!(rows[0].installed_at.is_some());

        // 懒固化补 tags：不覆盖 title，不降 stars。
        tag_upsert(
            "skillhub:pmaster",
            None,
            Some(&["产品经理".into(), "需求文档".into()]),
            Some(4),
            None,
        )
        .unwrap();
        let rows = tags_list().unwrap();
        assert_eq!(rows[0].tags, vec!["产品经理", "需求文档"]);
        assert_eq!(rows[0].title, "产品经理综合技能", "空 title 不覆盖");
        assert_eq!(rows[0].stars, 4);

        // 星级只升不降（MAX 语义）。
        tag_upsert("skillhub:pmaster", None, None, Some(2), None).unwrap();
        assert_eq!(tags_list().unwrap()[0].stars, 4);
    }

    #[test]
    fn profile_lru_and_latest() {
        let guard = lock();
        let _dir = test_db(&guard);
        assert!(profile_latest().unwrap().is_none());
        for i in 0..25 {
            profile_upsert(&format!("s{i}"), "video", &[format!("kw{i}")]).unwrap();
        }
        // 上限 20：最早的 5 条被淘汰。
        let latest = profile_latest().unwrap().unwrap();
        assert_eq!(latest.session_id, "s24");
        let count = with_conn(|c| {
            c.query_row("SELECT COUNT(*) FROM task_profiles", [], |r| {
                r.get::<_, i64>(0)
            })
        })
        .unwrap();
        assert_eq!(count, 20);
    }

    #[test]
    fn recommended_batch_and_clear() {
        let guard = lock();
        let _dir = test_db(&guard);
        recommended_add("s1", &["curated:pi-lens".into(), "skillhub:x".into()]).unwrap();
        recommended_add("s1", &["curated:pi-lens".into()]).unwrap(); // 幂等
        let list = recommended_list("s1").unwrap();
        assert_eq!(list.len(), 2, "同 ref 不重复");
        assert_eq!(
            recommended_batch_count("s1").unwrap(),
            1,
            "同刻两 ref = 一批"
        );
        recommended_add("s1", &["curated:session.outline".into()]).unwrap();
        assert_eq!(recommended_batch_count("s1").unwrap(), 2);
        recommended_clear().unwrap();
        assert!(recommended_list("s1").unwrap().is_empty());
    }

    #[test]
    fn record_install_routes_by_ref_prefix() {
        let guard = lock();
        let _dir = test_db(&guard);
        // curated 官方件：只记 origin，不进标签库（防双真源）。
        record_install("curated:pi-lens", "recommend-card", None, None).unwrap();
        assert!(tags_list().unwrap().is_empty());
        assert_eq!(origins_list().unwrap()[0].via, "recommend-card");
        // skillhub 件：标签库 + origin 双落。
        record_install(
            "skillhub:pmaster",
            "input-bar",
            Some("产品经理综合技能"),
            Some(&["需求文档".into()]),
        )
        .unwrap();
        let rows = tags_list().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].tags, vec!["需求文档"]);
        assert_eq!(origins_list().unwrap().len(), 2);
    }

    /// 空标签写成 `[]`，不是空串（B01-CU-10）：手动装没带标签时，库里存的得是
    /// 合法的 JSON 数组。
    #[test]
    fn empty_tags_are_stored_as_an_empty_array() {
        let guard = lock();
        let _dir = test_db(&guard);
        tag_upsert(
            "skillhub:no-tags",
            Some("没有标签的技能"),
            None,
            None,
            Some("install"),
        )
        .unwrap();
        let stored = with_conn(|c| {
            use rusqlite::OptionalExtension;
            Ok(c.query_row(
                "SELECT tags FROM equipment_tags WHERE ref = 'skillhub:no-tags'",
                [],
                |r| r.get::<_, String>(0),
            )
            .optional()?)
        })
        .unwrap()
        .expect("行在");
        assert_eq!(stored, "[]");
        // 走命令入口的也是一样。
        super::super::equipment_db::tag_upsert("skillhub:no-tags-2", None, None, None, None)
            .unwrap();
        assert_eq!(
            with_conn(|c| {
                use rusqlite::OptionalExtension;
                Ok(c.query_row(
                    "SELECT tags FROM equipment_tags WHERE ref = 'skillhub:no-tags-2'",
                    [],
                    |r| r.get::<_, String>(0),
                )
                .optional()?)
            })
            .unwrap()
            .unwrap(),
            "[]"
        );
    }

    /// 见过即入库（B01-CU-14）：检索到 → 入库；再见到 → 标签取并集；没有标签时
    /// 写 `[]`；装了之后行还在（卸载不删行——卸载路径根本不碰这张表）。
    #[test]
    fn seen_items_join_the_shelf_and_tags_merge() {
        let guard = lock();
        let _dir = test_db(&guard);
        shelf_seen(&SeenItem {
            r#ref: "skillhub:rust-pro",
            title: "Rust 助手",
            tags: &["rust".to_string()],
            stars: 4,
            stars_basis: "skillhub-score",
            stars_note: "1234",
            description: "rust 项目的测试与调试助手",
            downloads: None,
        })
        .unwrap();
        let row = |r#ref: &str| {
            tags_list()
                .unwrap()
                .into_iter()
                .find(|r| r.r#ref == r#ref)
                .expect("行在")
        };
        assert_eq!(row("skillhub:rust-pro").tags, vec!["rust"]);
        assert!(
            row("skillhub:rust-pro").installed_at.is_none(),
            "只是见过，没装"
        );
        assert_eq!(
            row("skillhub:rust-pro").description,
            "rust 项目的测试与调试助手"
        );
        assert_eq!(row("skillhub:rust-pro").stars_basis, "skillhub-score");
        assert_eq!(row("skillhub:rust-pro").stars_note, "1234");
        // 打开详情再见到：换了个关键词找到它——标签取并集，重复的不记；星级不降。
        shelf_seen(&SeenItem {
            r#ref: "skillhub:rust-pro",
            title: "Rust 助手",
            tags: &["tauri".to_string(), "rust".to_string()],
            stars: 3,
            stars_basis: "skillhub-score",
            stars_note: "999",
            description: "",
            downloads: None,
        })
        .unwrap();
        let merged = row("skillhub:rust-pro");
        assert_eq!(merged.tags, vec!["rust", "tauri"]);
        assert_eq!(merged.stars, 4, "星级只升不降");
        assert_eq!(merged.stars_note, "1234", "星级依据跟着更高的那一次走");
        assert_eq!(
            merged.description, "rust 项目的测试与调试助手",
            "空说明不覆盖"
        );
        // 没有标签：写 []。
        shelf_seen(&SeenItem {
            r#ref: "pi:npm:some-ext",
            title: "某个扩展",
            tags: &[],
            stars: 3,
            stars_basis: "weekly-downloads",
            stars_note: "88",
            description: "扩展说明",
            downloads: None,
        })
        .unwrap();
        assert_eq!(row("pi:npm:some-ext").tags, Vec::<String>::new());
        // 安装（经安装链）：同一行记上安装时刻，标签留着。
        record_install("skillhub:rust-pro", "market-zone", None, None).unwrap();
        assert!(row("skillhub:rust-pro").installed_at.is_some());
        assert_eq!(row("skillhub:rust-pro").tags, vec!["rust", "tauri"]);
    }

    /// 货架的下载量（改动3）：见过时给了 downloads 就写入并记取值时刻；没给
    /// 不冲掉已有值；旧行（安装链写的）读出来是 null。
    #[test]
    fn seen_items_write_downloads_and_refresh_the_timestamp() {
        let guard = lock();
        let _dir = test_db(&guard);
        let row = |r#ref: &str| {
            tags_list()
                .unwrap()
                .into_iter()
                .find(|r| r.r#ref == r#ref)
                .unwrap_or_else(|| panic!("{} 行在", r#ref))
        };
        let seen = |downloads: Option<i64>| {
            shelf_seen(&SeenItem {
                r#ref: "skillhub:cic",
                title: "全国电子印章互认平台",
                tags: &["电子签章".to_string()],
                stars: 5,
                stars_basis: "skillhub-score",
                stars_note: "100000",
                description: "跨省电子印章互认",
                downloads,
            })
            .unwrap();
        };
        // 首次见到：带着下载量入库。
        seen(Some(2570628));
        let first = row("skillhub:cic");
        assert_eq!(first.downloads, Some(2570628));
        let first_at = first.downloads_at.expect("给了下载量就有取值时刻");
        // 再见到、没给：保留原值与取值时刻。
        seen(None);
        let kept = row("skillhub:cic");
        assert_eq!(kept.downloads, Some(2570628), "没给不冲掉");
        assert_eq!(kept.downloads_at, Some(first_at), "没给就不刷新时刻");
        // 再见到、给了新值：覆盖并刷新时刻。
        seen(Some(2570629));
        let refreshed = row("skillhub:cic");
        assert_eq!(refreshed.downloads, Some(2570629));
        assert!(
            refreshed.downloads_at.unwrap() >= first_at,
            "给了就刷新时刻"
        );
        // 旧行（安装链写的，没有下载量这一说）：读出来是 null。
        tag_upsert(
            "skillhub:legacy",
            Some("旧口径行"),
            None,
            None,
            Some("install"),
        )
        .unwrap();
        assert_eq!(row("skillhub:legacy").downloads, None);
        assert_eq!(row("skillhub:legacy").downloads_at, None);
    }

    /// 已看过的候选：记、列、随会话号搬家、随会话删除。
    #[test]
    fn shown_candidates_follow_the_session() {
        let guard = lock();
        let _dir = test_db(&guard);
        shown_add(
            "pending-1",
            &["curated:pi-lens".into(), "skillhub:a".into()],
        )
        .unwrap();
        shown_add("pending-1", &["curated:pi-lens".into()]).unwrap();
        assert_eq!(
            shown_list("pending-1").unwrap(),
            vec!["curated:pi-lens", "skillhub:a"],
            "幂等"
        );
        shown_rename_session("pending-1", "real-1").unwrap();
        assert!(shown_list("pending-1").unwrap().is_empty());
        assert_eq!(shown_list("real-1").unwrap().len(), 2);
        session_cleanup("real-1").unwrap();
        assert!(shown_list("real-1").unwrap().is_empty());
    }

    /// 检索缓存：写入后能取到；过期的取不到；清掉过期行后表是空的。
    #[test]
    fn search_cache_expires() {
        let guard = lock();
        let _dir = test_db(&guard);
        assert!(search_cache_get("skillhub:rust").is_none());
        search_cache_put("skillhub:rust", "[{\"slug\":\"a\"}]");
        assert_eq!(
            search_cache_get("skillhub:rust").as_deref(),
            Some("[{\"slug\":\"a\"}]")
        );
        // 把时间拨到 10 分钟以前：过期。
        with_conn(|c| {
            c.execute(
                "UPDATE equip_search_cache SET at = at - ?1 - 1",
                [SEARCH_CACHE_TTL_MS],
            )?;
            Ok(())
        })
        .unwrap();
        assert!(
            search_cache_get("skillhub:rust").is_none(),
            "过期的缓存不算命中"
        );
        search_cache_prune().unwrap();
        let left = with_conn(|c| {
            use rusqlite::OptionalExtension;
            Ok(
                c.query_row("SELECT COUNT(*) FROM equip_search_cache", [], |r| {
                    r.get::<_, i64>(0)
                })
                .optional()?,
            )
        })
        .unwrap();
        assert_eq!(left, Some(0));
    }

    /// 负缓存（检索失败 / 超时的短时记忆）：在保留时长内算「最近失败过」，
    /// 键之间不互相污染；过了保留时长就不算了，行被 prune 清掉。
    #[test]
    fn negative_cache_is_only_fresh_within_its_ttl() {
        let guard = lock();
        let _dir = test_db(&guard);
        let key = "presearch-fail:rust";
        assert!(!search_negative_get(key), "没记过就不算");
        search_negative_put(key);
        assert!(search_negative_get(key));
        assert!(
            !search_negative_get("presearch-fail:python"),
            "别的键不互相污染"
        );
        // 把时间拨到负缓存的保留时长之外：过期。
        with_conn(|c| {
            c.execute(
                "UPDATE equip_search_cache SET at = at - ?1 - 1",
                [SEARCH_NEGATIVE_TTL_MS],
            )?;
            Ok(())
        })
        .unwrap();
        assert!(!search_negative_get(key), "过了保留时长的负缓存不算数");
        search_cache_prune().unwrap();
        let left = with_conn(|c| {
            use rusqlite::OptionalExtension;
            Ok(
                c.query_row("SELECT COUNT(*) FROM equip_search_cache", [], |r| {
                    r.get::<_, i64>(0)
                })
                .optional()?,
            )
        })
        .unwrap();
        assert_eq!(left, Some(0), "过期的负缓存行照常被清掉");
    }

    /// 版本不符重建（需求6 第 38 条）：旧样子的库（没有版本号、九列旧表、
    /// `project_profiles` 带着手工标签）开一次 → 可再生的六张表删了重建
    /// （结构是当前的、行清空）、版本号写上；`project_profiles` 一个字节不动。
    /// 第二个连接再开一次：已是当前版本，不再重建（先到的刚写进去的行还在）。
    /// 库落在临时目录里，不碰用户的 equipment.db。
    #[test]
    fn version_mismatch_rebuilds_the_regenerable_tables_and_never_touches_profiles() {
        let _guard = lock();
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("equipment.db");
        std::env::set_var("JISHU_EQUIPMENT_DB", &db);
        // 旧库：没有版本号；标签库是九列的旧样子，带着一行旧数据；画像表带着
        // 用户手工加的标签；推荐记录里也有旧数据。
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch(
                "CREATE TABLE equipment_tags (
                   ref TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]',
                   stars INTEGER NOT NULL DEFAULT 3, stars_basis TEXT NOT NULL DEFAULT 'signals',
                   source TEXT NOT NULL DEFAULT 'lazy', installed_at INTEGER, updated_at INTEGER NOT NULL
                 );
                 INSERT INTO equipment_tags (ref, title, tags, updated_at)
                 VALUES ('skillhub:old', '旧技能', '[\"旧标签\"]', 1);
                 CREATE TABLE equip_recommended (
                   session_id TEXT NOT NULL, ref TEXT NOT NULL, at INTEGER NOT NULL,
                   PRIMARY KEY (session_id, ref)
                 );
                 INSERT INTO equip_recommended VALUES ('s-old', 'curated:pi-lens', 1);
                 CREATE TABLE project_profiles (
                   project_path TEXT PRIMARY KEY, tags TEXT NOT NULL DEFAULT '[]',
                   removed TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL
                 );
                 INSERT INTO project_profiles (project_path, tags, removed, updated_at)
                 VALUES ('C:/proj', '[{\"tag\":\"我的标签\",\"source\":\"manual\",\"at\":1}]', '[\"删过的\"]', 1);",
            )
            .unwrap();
        }

        // 第一个连接开一次：重建 + 写版本号。
        let rows = tags_list().expect("重建以后标签库要读得出来");
        assert!(rows.is_empty(), "可再生的旧行清了：{rows:?}");
        let version = || {
            with_conn(|c| c.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))).unwrap()
        };
        assert_eq!(version(), 1, "版本号写上了");
        {
            let conn = Connection::open(&db).unwrap();
            let columns: Vec<String> = conn
                .prepare("PRAGMA table_info(equipment_tags)")
                .unwrap()
                .query_map([], |r| r.get::<_, String>(1))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            assert!(
                columns.iter().any(|c| c == "downloads")
                    && columns.iter().any(|c| c == "downloads_at"),
                "重建出来的是当前的列：{columns:?}"
            );
            let recommended: i64 = conn
                .query_row("SELECT COUNT(*) FROM equip_recommended", [], |r| r.get(0))
                .unwrap();
            assert_eq!(recommended, 0, "六张可再生的表都清了");
            let (tags, removed): (String, String) = conn
                .query_row(
                    "SELECT tags, removed FROM project_profiles WHERE project_path = 'C:/proj'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert_eq!(
                tags,
                "[{\"tag\":\"我的标签\",\"source\":\"manual\",\"at\":1}]"
            );
            assert_eq!(removed, "[\"删过的\"]", "画像表（手工标签）一个字节不动");
        }

        // 第二个连接开一次：不再重建——先到的刚写进去的行还在。
        shelf_seen(&SeenItem {
            r#ref: "skillhub:fresh",
            title: "新技能",
            tags: &["新标签".to_string()],
            stars: 4,
            stars_basis: "skillhub-score",
            stars_note: "100",
            description: "重建后进来的",
            downloads: None,
        })
        .unwrap();
        let again = tags_list().unwrap();
        assert!(
            again.iter().any(|r| r.r#ref == "skillhub:fresh"),
            "第二次开库不再重建：{again:?}"
        );
        assert_eq!(version(), 1);
    }
}
