//! 持久记忆文件仓（v0.10.0 需求1：记忆与指令体系——全局 / 项目两层）。
//!
//! 职责：主题文件（一主题一文件，Markdown + frontmatter）与概览文件
//! `overview.md`（一行标题 + 一张三列表格）的读写、成对写入事务、检索与双向
//! 对账。管理页（GUI）与 `jishu-cli memo` 共用本模块——单一实现两端消费，
//! 禁止两套。
//!
//! 存储契约（实施细化编号 M-a ~ M-d）：
//! - 层根目录：全局 `<hub_home>/memory/`；项目 `<project>/.jishu-hub/memory/`
//!   （随项目走）。其余位置一概不认。
//! - 主题文件：`<层根>/<文件名>.md`。正文以平铺 `key: value` frontmatter 开头
//!   （tier / hit_count / scope / source / origin_session_id / origin_message_id
//!   / created_at / updated_at，值不加引号，不引入 YAML 库），其后为正文。读出
//!   时缺字段按默认值补（tier=formal、hit_count=0、scope=所在层）；未知字段
//!   原行保留，重写不丢。
//! - 概览：`<层根>/overview.md` = `# 记忆概览` + 表格 `| 文件 | 内容 | 标签 |`，
//!   一行一个主题文件，标签以 `·` 连接；新增行恒追加在表格**末尾**。解析容忍
//!   首尾无竖线、多余空格、CRLF、缺标签列。
//! - 保留名：`overview.md`、`instructions.md`（全局指令正文，见
//!   memory_settings）——不进列表，不可作主题文件名。
//! - 原子性：主题文件与概览行成对写入——先在内存算好新概览文本，再写主题
//!   文件、后写概览；任一步失败则把两处恢复为写入前内容（尽力而为）后报错。
//!   所有落盘一律 atomic_write（temp + rename）。
//! - 并发：层级文件锁 `<层根>/.memory.lock`（create_new + 重试 ≤5 秒；超过 30
//!   秒的锁视为持锁进程已死的残锁，破除后重取）串行化跨进程写入；进程内再以
//!   一把互斥量串行（中毒强制恢复）。只读接口不加锁。
//! - 幂等：同层、同文件名、同 `origin_message_id` 的重复 add 判为重放 →
//!   `MEMO_EXISTS`（按来源消息判重，不按内容哈希），`force` 也不放行。
//! - 错误前缀（需要前端分支判断的错误以稳定前缀开头，前端先按前缀分支）：
//!   `MEMO_EXISTS:` /
//!   `MEMO_NOT_FOUND:` / `MEMO_INVALID_NAME:` / `MEMO_IO:`；其余为人话。

// ---------------------------------------------------------------------------
// v0.10.0 拆分（原单文件 2367 行超线）。按职责**纯移动**：
//   overview.rs      概览表 overview.md 的解析与渲染
//   frontmatter.rs   主题文件 frontmatter 的解析与渲染、层内文件枚举
//   lock.rs          跨进程层级文件锁 + 「主题文件 + 概览」成对写入事务
//   import_export.rs 导入导出（zip 包）
//   tests.rs         存储层单测
// 只挪位置、改可见性（子模块项 `pub(super)`），不改逻辑；对外的使用路径不变，
// 仍是 `crate::memory_files::…`。
mod frontmatter;
mod import_export;
mod lock;
mod overview;
#[cfg(test)]
mod tests;

pub use import_export::{
    export_archive, import_archive, preview_archive, ImportPreview, ImportResult,
};

use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

use frontmatter::{
    load_topic, render_topic, same_origin, topic_file_names, topic_path, TopicOnDisk,
};
use lock::{process_lock, LayerLock, PairTx};
use overview::{normalize_tags, read_rows, render_overview, write_overview, Row, TAG_SEP};

/// 概览文件名（保留）。
const OVERVIEW_FILE: &str = "overview.md";
/// 全局指令正文文件名（保留；列表与 `memo` 不显示）。
const INSTRUCTIONS_FILE: &str = "instructions.md";
/// 检索片段上限（字符）。
const SNIPPET_CHARS: usize = 160;
/// 对账自动补行时的摘要上限（字符）。
const AUTO_SUMMARY_CHARS: usize = 120;

// ---------------------------------------------------------------------------
// 层与数据形态
// ---------------------------------------------------------------------------

/// 记忆层：全局（跨项目跨 agent）或项目（随项目目录走）。
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MemoryScope {
    Global,
    Project,
}

impl MemoryScope {
    /// 跨端字符串形态（与 frontmatter `scope` 同名）。
    pub fn as_str(self) -> &'static str {
        match self {
            MemoryScope::Global => "global",
            MemoryScope::Project => "project",
        }
    }
}

/// 一个记忆层的定位：全局层无项目根；项目层带项目根（可相对，取层根时补全）。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct MemoryLayer {
    pub scope: MemoryScope,
    pub project_root: Option<PathBuf>,
}

impl MemoryLayer {
    pub fn global() -> Self {
        MemoryLayer {
            scope: MemoryScope::Global,
            project_root: None,
        }
    }

    pub fn project(root: &Path) -> Self {
        MemoryLayer {
            scope: MemoryScope::Project,
            project_root: Some(root.to_path_buf()),
        }
    }

    /// 层根目录。项目层的相对路径按当前目录补全后做**词法**规范化（不解析
    /// 符号链接、不要求目录已存在——记忆目录首次写入时才创建）。
    pub fn root(&self) -> Result<PathBuf, String> {
        match self.scope {
            MemoryScope::Global => Ok(crate::agent::manifest::hub_home().join("memory")),
            MemoryScope::Project => {
                let base = self
                    .project_root
                    .clone()
                    .unwrap_or_else(|| PathBuf::from("."));
                let abs = if base.is_absolute() {
                    base
                } else {
                    std::env::current_dir()
                        .map_err(|e| format!("MEMO_IO: 无法确定当前目录：{e}"))?
                        .join(base)
                };
                Ok(lexical_normalize(abs).join(".jishu-hub").join("memory"))
            }
        }
    }
}

/// 详情文件 frontmatter 的已知字段（写入规范：范围 / 源消息 / 更新时间）。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct MemoryMeta {
    /// 分级（候选 / 备选 / 正式）——v0.10.0 全 formal，v0.12.0 接 D7。
    pub tier: String,
    pub hit_count: u32,
    /// 写入时判定的适用范围（防「单次场景被扩展成全局要求」）。
    pub scope: String,
    /// 创建通道：manual | agent | cli | conversation_upgrade。
    pub source: String,
    /// 源消息追溯（manual 可空）；`origin_message_id` 是幂等判重的依据。
    pub origin_session_id: Option<String>,
    pub origin_message_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 列表条目 = 概览行 ∪ 主题文件 的合并视图。
/// `missing_file`：有行无文件（失效条目，管理页据此提示清理）；
/// `missing_row`：有文件无行（对账时自动补行）。
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct MemoryEntry {
    pub file: String,
    pub summary: String,
    pub tags: Vec<String>,
    pub meta: MemoryMeta,
    pub size_bytes: u64,
    pub missing_file: bool,
    pub missing_row: bool,
}

/// 单篇记忆：条目 + 正文（不含 frontmatter）。
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct MemoryFile {
    pub entry: MemoryEntry,
    pub content: String,
}

/// 新增请求。`force`：同名文件已存在时覆盖（概览行同步更新摘要与标签）。
pub struct AddRequest {
    pub file: String,
    pub summary: String,
    pub tags: Vec<String>,
    pub content: String,
    pub source: String,
    pub origin_session_id: Option<String>,
    pub origin_message_id: Option<String>,
    pub force: bool,
}

/// 更新请求：`None` 的字段保持不变。`new_file` 与正文改动、概览行同事务。
pub struct UpdateRequest {
    pub summary: Option<String>,
    pub tags: Option<Vec<String>>,
    pub content: Option<String>,
    pub new_file: Option<String>,
    pub source: Option<String>,
}

/// 检索命中：条目 + 首个命中行片段。
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct MemoryHit {
    pub entry: MemoryEntry,
    pub snippet: String,
}

/// 双向对账报告。`ok` = 对账后没有失效行（有文件无行已就地补齐）。
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct CheckReport {
    /// 本次自动补了概览行的文件（有文件无行）。
    pub added_rows: Vec<String>,
    /// 有行无文件的失效行——只报告，绝不自动删。
    pub stale_rows: Vec<String>,
    pub ok: bool,
}

// ---------------------------------------------------------------------------
// 读取
// ---------------------------------------------------------------------------

/// 层内全部条目（概览行 ∪ 主题文件），按文件名排序。目录不存在 → 空表。
pub fn list(layer: &MemoryLayer) -> Result<Vec<MemoryEntry>, String> {
    let root = layer.root()?;
    let rows = read_rows(&root)?;
    let files = topic_file_names(&root)?;
    let mut entries = Vec::new();
    for name in &files {
        let topic = load_topic(&topic_path(&root, name), layer.scope)?;
        entries.push(entry_of(name, &topic, &rows, layer.scope));
    }
    // 有行无文件 = 失效条目：如实列出，等用户在管理页清理（同名重复行并入文件）。
    let on_disk: Vec<String> = files.iter().map(|f| fold(f)).collect();
    for row in &rows {
        if on_disk.contains(&fold(&row.file)) {
            continue;
        }
        entries.push(stale_entry(row, layer.scope));
    }
    entries.sort_by(|a, b| {
        fold(&a.file)
            .cmp(&fold(&b.file))
            .then_with(|| a.file.cmp(&b.file))
    });
    Ok(entries)
}

/// 读单篇（正文不含 frontmatter）。文件不存在 → `MEMO_NOT_FOUND:`。
pub fn read(layer: &MemoryLayer, file: &str) -> Result<MemoryFile, String> {
    let name = validate_file_name(file)?;
    let root = layer.root()?;
    let name = on_disk_name(&root, &name).unwrap_or(name);
    let path = topic_path(&root, &name);
    if !path.is_file() {
        return Err(format!("MEMO_NOT_FOUND: 记忆文件不存在：{name}"));
    }
    let topic = load_topic(&path, layer.scope)?;
    let rows = read_rows(&root)?;
    Ok(MemoryFile {
        entry: entry_of(&name, &topic, &rows, layer.scope),
        content: topic.body,
    })
}

/// 概览各行正文（一行一条 `文件 | 内容 | 标签`，标签 `·` 连接，无标签则省略
/// 这一层有几个主题文件——只列目录、不读内容（记忆页「项目记忆」分区一次问很多个
/// 项目用，v0.10.0 公司实测反馈轮第 2 条）。目录不存在 → 0。
pub fn topic_count(layer: &MemoryLayer) -> Result<usize, String> {
    let root = layer.root()?;
    if !root.is_dir() {
        return Ok(0);
    }
    Ok(topic_file_names(&root)?.len())
}

/// 第三列），供注入块当「记忆目录」携带。没有任何条目 → 空串（调用方据此判
/// 「该层为空」）。有文件无行的也按对账同款规则取正文首行作摘要，保证目录
/// 完整；失效行（有行无文件）不进注入。
pub fn overview_body(layer: &MemoryLayer) -> Result<String, String> {
    let lines: Vec<String> = list(layer)?
        .into_iter()
        .filter(|e| !e.missing_file)
        .map(|e| match e.tags.is_empty() {
            true => format!("{} | {}", e.file, e.summary),
            false => format!("{} | {} | {}", e.file, e.summary, e.tags.join(TAG_SEP)),
        })
        .collect();
    Ok(lines.join("\n"))
}

/// 关键词检索：文件名 / 摘要 / 标签 / 正文做大小写不敏感的子串匹配。片段 =
/// 首个命中行（截到 160 字符）；只在文件名或标签命中时给正文首个非空行。
/// 关键词为空 → Err。
pub fn search(layer: &MemoryLayer, keyword: &str) -> Result<Vec<MemoryHit>, String> {
    let keyword = keyword.trim();
    if keyword.is_empty() {
        return Err("关键词不能为空".to_string());
    }
    let needle = keyword.to_lowercase();
    let root = layer.root()?;
    let mut hits = Vec::new();
    for entry in list(layer)? {
        let head_hit = fold(&entry.file).contains(&needle)
            || fold(&entry.summary).contains(&needle)
            || entry.tags.iter().any(|t| fold(t).contains(&needle));
        let body = if entry.missing_file {
            String::new()
        } else {
            load_topic(&topic_path(&root, &entry.file), layer.scope)?.body
        };
        let body_hit = fold(&body).contains(&needle);
        if !head_hit && !body_hit {
            continue;
        }
        let snippet = snippet_for(&needle, &entry.summary, &body);
        hits.push(MemoryHit { entry, snippet });
    }
    Ok(hits)
}

// ---------------------------------------------------------------------------
// 写入（一律先取进程内互斥量、再取层级文件锁）
// ---------------------------------------------------------------------------

/// 新增主题文件 + 概览行（追加在表格末尾），成对写入。
///
/// - 同名文件已存在 → `MEMO_EXISTS:`，`force` 时覆盖并把概览行的摘要 / 标签
///   换成新值（创建时间与命中计数沿用原条目）。
/// - 同层、同名、同 `origin_message_id` → `MEMO_EXISTS:`（重放保护，`force`
///   也不放行——避免自动化重试冲掉用户后来的手改）。
/// - 摘要留空时取正文首个非空行（≤120 字符）；正文也空 → Err。
pub fn add(layer: &MemoryLayer, req: &AddRequest) -> Result<MemoryEntry, String> {
    let name = validate_file_name(&req.file)?;
    let body = req.content.trim().to_string();
    let summary = non_blank(&req.summary)
        .or_else(|| first_line_summary(&body, AUTO_SUMMARY_CHARS))
        .ok_or_else(|| "摘要不能为空：请填写一句话内容，或提供可提取首行的正文".to_string())?;
    let tags = normalize_tags(&req.tags);
    let root = layer.root()?;
    let _process = process_lock();
    let _layer_lock = LayerLock::acquire(&root)?;
    let name = on_disk_name(&root, &name).unwrap_or(name);
    let path = topic_path(&root, &name);
    let mut rows = read_rows(&root)?;
    let existing = if path.is_file() {
        Some(load_topic(&path, layer.scope)?)
    } else {
        None
    };
    if let Some(topic) = &existing {
        if same_origin(&req.origin_message_id, &topic.meta.origin_message_id) {
            return Err(format!(
                "MEMO_EXISTS: {name} 已由同一条来源消息写入，按重放拒绝（--force 也不覆盖）"
            ));
        }
        if !req.force {
            return Err(format!(
                "MEMO_EXISTS: 记忆文件已存在：{name}（--force 覆盖）"
            ));
        }
    }
    let now = now_ms();
    let source = non_blank(&req.source).unwrap_or_else(|| "manual".to_string());
    let meta = MemoryMeta {
        tier: "formal".to_string(),
        hit_count: existing.as_ref().map(|t| t.meta.hit_count).unwrap_or(0),
        scope: layer.scope.as_str().to_string(),
        source,
        origin_session_id: clean_opt(&req.origin_session_id),
        origin_message_id: clean_opt(&req.origin_message_id),
        created_at: existing
            .as_ref()
            .map(|t| t.meta.created_at)
            .filter(|t| *t > 0)
            .unwrap_or(now),
        updated_at: now,
    };
    let row = Row {
        file: name.clone(),
        summary: summary.clone(),
        tags: tags.clone(),
    };
    match find_row(&rows, &name) {
        Some(i) => rows[i] = row,
        None => rows.push(row),
    }
    let content = render_topic(&meta, &[], &body);
    PairTx::new(
        &root,
        path,
        Some(content.into_bytes()),
        render_overview(&rows),
    )
    .commit()?;
    let size_bytes = std::fs::metadata(topic_path(&root, &name))
        .map(|m| m.len())
        .unwrap_or(0);
    Ok(MemoryEntry {
        file: name,
        summary,
        tags,
        meta,
        size_bytes,
        missing_file: false,
        missing_row: false,
    })
}

/// 向已有主题文件正文末尾追加一段（带时间戳小节），刷新 updated_at。文件必须
/// 存在。`source` 非空且文件尚无创建通道时补记（已有创建通道不覆盖）。
pub fn append(
    layer: &MemoryLayer,
    file: &str,
    text: &str,
    source: &str,
) -> Result<MemoryEntry, String> {
    let name = validate_file_name(file)?;
    let addition = text.trim();
    if addition.is_empty() {
        return Err("追加内容不能为空".to_string());
    }
    let root = layer.root()?;
    let _process = process_lock();
    let _layer_lock = LayerLock::acquire(&root)?;
    let name = on_disk_name(&root, &name).unwrap_or(name);
    let path = topic_path(&root, &name);
    if !path.is_file() {
        return Err(format!("MEMO_NOT_FOUND: 记忆文件不存在：{name}"));
    }
    let mut topic = load_topic(&path, layer.scope)?;
    if topic.meta.source.trim().is_empty() {
        if let Some(source) = non_blank(source) {
            topic.meta.source = source;
        }
    }
    topic.meta.updated_at = now_ms();
    let stamp = chrono::Local::now().format("%Y-%m-%d %H:%M").to_string();
    topic.body = format!("{}\n\n## {stamp}\n{addition}", topic.body);
    let content = render_topic(&topic.meta, &topic.extra, &topic.body);
    crate::util::atomic_write(&path, content.as_bytes()).map_err(|e| io_err("写入主题文件", e))?;
    topic.size_bytes = content.len() as u64;
    let rows = read_rows(&root)?;
    Ok(entry_of(&name, &topic, &rows, layer.scope))
}

/// 改摘要 / 标签 / 正文 / 来源，改名（`new_file`）与概览行同一事务；改名后
/// 概览行原位更新（不挪到末尾）。摘要不允许为空；新名字撞上别的文件 →
/// `MEMO_EXISTS:`。
pub fn update(layer: &MemoryLayer, file: &str, req: &UpdateRequest) -> Result<MemoryEntry, String> {
    let name = validate_file_name(file)?;
    let new_name = match &req.new_file {
        Some(n) => validate_file_name(n)?,
        None => name.clone(),
    };
    let summary_override = match &req.summary {
        Some(s) => match non_blank(s) {
            Some(s) => Some(s),
            None => return Err("摘要不能为空".to_string()),
        },
        None => None,
    };
    let content_override = match &req.content {
        Some(c) => match non_blank(c) {
            Some(c) => Some(c),
            None => return Err("内容不能为空".to_string()),
        },
        None => None,
    };
    let root = layer.root()?;
    let _process = process_lock();
    let _layer_lock = LayerLock::acquire(&root)?;
    let name = on_disk_name(&root, &name).unwrap_or(name);
    let path = topic_path(&root, &name);
    if !path.is_file() {
        return Err(format!("MEMO_NOT_FOUND: 记忆文件不存在：{name}"));
    }
    let mut topic = load_topic(&path, layer.scope)?;
    let mut rows = read_rows(&root)?;
    let row_idx = find_row(&rows, &name);
    if let Some(body) = content_override {
        topic.body = body;
    }
    if let Some(source) = &req.source {
        if let Some(source) = non_blank(source) {
            topic.meta.source = source;
        }
    }
    topic.meta.updated_at = now_ms();

    let renamed = !same_name(&name, &new_name);
    let new_path = topic_path(&root, &new_name);
    if renamed && new_path.is_file() {
        return Err(format!("MEMO_EXISTS: 记忆文件已存在：{new_name}"));
    }
    // 概览行落点：原行原位更新；文件原本无行时接管新名字的失效行（没有才追加
    // 到末尾）。改名后新名字的失效行被这一行取代——同一文件不留两行。
    let stale_idx = if renamed {
        find_row(&rows, &new_name)
    } else {
        None
    };
    let summary = summary_override
        .or_else(|| {
            row_idx
                .or(stale_idx)
                .map(|i| rows[i].summary.clone())
                .and_then(|s| non_blank(&s))
        })
        .or_else(|| first_line_summary(&topic.body, AUTO_SUMMARY_CHARS))
        .unwrap_or_default();
    let tags = match &req.tags {
        Some(t) => normalize_tags(t),
        None => row_idx
            .or(stale_idx)
            .map(|i| rows[i].tags.clone())
            .unwrap_or_default(),
    };
    let row = Row {
        file: new_name.clone(),
        summary: summary.clone(),
        tags: tags.clone(),
    };
    match (row_idx, stale_idx) {
        (Some(i), Some(j)) if i != j => {
            rows[i] = row;
            rows.remove(j);
        }
        (Some(i), _) => rows[i] = row,
        (None, Some(j)) => rows[j] = row,
        (None, None) => rows.push(row),
    }
    let content = render_topic(&topic.meta, &topic.extra, &topic.body);
    let mut tx = PairTx::new(
        &root,
        new_path,
        Some(content.clone().into_bytes()),
        render_overview(&rows),
    );
    if renamed {
        tx = tx.removing(path);
    }
    tx.commit()?;
    topic.size_bytes = content.len() as u64;
    Ok(entry_of(&new_name, &topic, &rows, layer.scope))
}

/// 删除主题文件与概览行（同事务）。文件与行都不存在 → `MEMO_NOT_FOUND:`；
/// 只剩失效行时删行。
pub fn delete(layer: &MemoryLayer, file: &str) -> Result<(), String> {
    let name = validate_file_name(file)?;
    let root = layer.root()?;
    let _process = process_lock();
    let _layer_lock = LayerLock::acquire(&root)?;
    let name = on_disk_name(&root, &name).unwrap_or(name);
    let path = topic_path(&root, &name);
    let mut rows = read_rows(&root)?;
    let row_idx = find_row(&rows, &name);
    let file_exists = path.is_file();
    if !file_exists && row_idx.is_none() {
        return Err(format!("MEMO_NOT_FOUND: 记忆文件不存在：{name}"));
    }
    if let Some(i) = row_idx {
        rows.remove(i);
    }
    let overview = render_overview(&rows);
    if file_exists {
        PairTx::new(&root, path.clone(), None, overview)
            .removing(path)
            .commit()
    } else {
        write_overview(&root, &overview)
    }
}

/// 双向对账：有文件无行 → 自动补行（摘要 = 正文首个非空行 ≤120 字符，标签
/// 空）；有行无文件 → 记入 `stale_rows`，**绝不自动删**。只有真的补了行才写
/// 概览（文件 mtime 不变即证明没写）。
pub fn check(layer: &MemoryLayer) -> Result<CheckReport, String> {
    let root = layer.root()?;
    let _process = process_lock();
    let _layer_lock = LayerLock::acquire(&root)?;
    let mut rows = read_rows(&root)?;
    let files = topic_file_names(&root)?;
    let mut added_rows = Vec::new();
    for name in &files {
        if find_row(&rows, name).is_some() {
            continue;
        }
        let topic = load_topic(&topic_path(&root, name), layer.scope)?;
        rows.push(Row {
            file: name.clone(),
            summary: first_line_summary(&topic.body, AUTO_SUMMARY_CHARS).unwrap_or_default(),
            tags: Vec::new(),
        });
        added_rows.push(name.clone());
    }
    let on_disk: Vec<String> = files.iter().map(|f| fold(f)).collect();
    let mut stale_rows: Vec<String> = rows
        .iter()
        .filter(|r| !on_disk.contains(&fold(&r.file)))
        .map(|r| r.file.clone())
        .collect();
    stale_rows.sort();
    if !added_rows.is_empty() {
        write_overview(&root, &render_overview(&rows))?;
    }
    Ok(CheckReport {
        ok: stale_rows.is_empty(),
        added_rows,
        stale_rows,
    })
}

// ---------------------------------------------------------------------------
// 层定位（CLI / 探测）
// ---------------------------------------------------------------------------

/// 按「层必选」规则定位层：`global` 与 `project` 必须**恰好**给一个（M-t：不给
/// 层即报错——自动化场景的歧义是事故源）。项目路径可为相对路径：补全为绝对
/// 路径并 canonicalize；不是已存在的目录 → Err（探测失败 fail loud，不猜）。
pub fn resolve_layer(global: bool, project: Option<&str>) -> Result<MemoryLayer, String> {
    let project = project.map(str::trim).filter(|p| !p.is_empty());
    match (global, project) {
        (true, Some(_)) => Err("层只能二选一：全局与项目不能同时指定".to_string()),
        (true, None) => Ok(MemoryLayer::global()),
        (false, None) => Err("必须指定层：全局或项目（不设默认层）".to_string()),
        (false, Some(p)) => {
            let path = Path::new(p);
            let abs = if path.is_absolute() {
                path.to_path_buf()
            } else {
                std::env::current_dir()
                    .map_err(|e| format!("无法确定当前目录：{e}"))?
                    .join(path)
            };
            let canonical = std::fs::canonicalize(&abs).unwrap_or_else(|_| abs.clone());
            if !canonical.is_dir() {
                return Err(format!("项目目录不存在或不是目录：{}", abs.display()));
            }
            Ok(MemoryLayer::project(&strip_verbatim(&canonical)))
        }
    }
}

/// 自当前目录向上找项目根：第一个含 `.jishu-hub/` 目录或 `.git/`（目录或文件
/// 均算——worktree / submodule 的 `.git` 是文件）的祖先目录。找不到 → None。
///
/// hub **自己的数据目录不是项目标记**（v0.10.0 落地时修正）：它的缺省位置就在
/// 用户主目录下（`~/.jishu-hub`），而主目录下的任何非项目目录（Temp、Documents…）
/// 向上找都会先碰上「主目录里有个 `.jishu-hub` 目录」——当成项目，主目录就被当
/// 成项目根，「当前目录不是项目」悄悄解析成 `~/.jishu-hub/memory`，CLI 的「层
/// 必选」形同虚设。所以 `.jishu-hub` 子目录若本身是 hub home（有效位置，含
/// `JISHU_HUB_HOME` 覆盖；或缺省位置），不算标记；`.git` 标记不受影响。
pub fn detect_project_root(cwd: &Path) -> Option<PathBuf> {
    let abs = if cwd.is_absolute() {
        cwd.to_path_buf()
    } else {
        std::env::current_dir().ok()?.join(cwd)
    };
    let mut current: Option<&Path> = Some(abs.as_path());
    while let Some(dir) = current {
        let data_dir = dir.join(".jishu-hub");
        let has_project_data_dir = data_dir.is_dir() && !is_hub_home(&data_dir);
        if has_project_data_dir || dir.join(".git").exists() {
            return Some(lexical_normalize(dir.to_path_buf()));
        }
        current = dir.parent();
    }
    None
}

/// `path` 是否为 hub 的数据目录：有效 hub home 或其缺省位置 `~/.jishu-hub`。两边
/// 都补全为绝对路径并做词法归一后比整条路径；Windows 下大小写不敏感（与
/// project::is_default_workspace 同一口径）。
fn is_hub_home(path: &Path) -> bool {
    let absolute = |path: &Path| {
        if path.is_absolute() {
            path.to_path_buf()
        } else {
            std::env::current_dir()
                .map(|cwd| cwd.join(path))
                .unwrap_or_else(|_| path.to_path_buf())
        }
    };
    let same_path = |a: &Path, b: &Path| {
        if cfg!(windows) {
            a.to_string_lossy()
                .eq_ignore_ascii_case(&b.to_string_lossy())
        } else {
            a == b
        }
    };
    let path = lexical_normalize(absolute(path));
    // 需求17（D9 甲）：两个缺省目录都要认（`~/.jishu-hub` 与开发实例的
    // `~/.jishu-hub-dev`），再加上当下的数据目录与显式重定向——hub 自己的
    // 数据目录在任何构建里都不能被当成项目标记。
    [
        Some(crate::agent::manifest::hub_home()),
        crate::agent::manifest::default_hub_home(),
        crate::agent::manifest::default_hub_home_dev(),
    ]
    .into_iter()
    .flatten()
    .any(|home| same_path(&path, &lexical_normalize(absolute(&home))))
}

/// 文件名约束（M-c）：必须以 `.md` 结尾（缺则补、重复则并成一个）；禁止
/// `< > : " / \\ | ? *` 与控制字符、Windows 保留名（CON / PRN / AUX / NUL /
/// COM1-9 / LPT1-9）、首尾空格与点；`overview.md`、`instructions.md` 为保留
/// 名。返回归一后的名字（已去首尾空格、单一 `.md` 后缀）。不合法 →
/// `MEMO_INVALID_NAME:`。
pub fn validate_file_name(name: &str) -> Result<String, String> {
    let invalid = |reason: &str| format!("MEMO_INVALID_NAME: {reason}");
    let mut stem = name.trim().to_string();
    while let Some(head) = strip_suffix_ci(&stem, ".md") {
        stem = head.trim_end().to_string();
    }
    if stem.is_empty() {
        return Err(invalid("文件名不能为空"));
    }
    if stem.starts_with('.') || stem.ends_with('.') {
        return Err(invalid("文件名不能以点开头或结尾"));
    }
    if let Some(bad) = stem.chars().find(|c| {
        matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || c.is_control()
    }) {
        return Err(invalid(&format!("文件名不能包含保留字符 {bad:?}")));
    }
    if [OVERVIEW_FILE, INSTRUCTIONS_FILE]
        .iter()
        .any(|r| r.eq_ignore_ascii_case(&format!("{stem}.md")))
    {
        return Err(invalid(&format!("{stem}.md 是保留名")));
    }
    if is_windows_reserved(&stem) {
        return Err(invalid(&format!("{stem} 是 Windows 保留设备名")));
    }
    Ok(format!("{stem}.md"))
}

// ---------------------------------------------------------------------------
// 层内文件布局与概览表
// ---------------------------------------------------------------------------

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn io_err(what: &str, e: std::io::Error) -> String {
    format!("MEMO_IO: {what}失败：{e}")
}

/// 比较用的折叠：去首尾空白 + 小写（Windows 文件名不区分大小写，概览行的键
/// 与文件名按同一口径比对，跨平台行为一致）。
fn fold(s: &str) -> String {
    s.trim().to_lowercase()
}

fn same_name(a: &str, b: &str) -> bool {
    fold(a) == fold(b)
}

fn find_row(rows: &[Row], name: &str) -> Option<usize> {
    rows.iter().position(|r| same_name(&r.file, name))
}

/// 层内实际落盘的文件名（大小写以磁盘为准；没有同名文件 → None）。
fn on_disk_name(root: &Path, name: &str) -> Option<String> {
    topic_file_names(root)
        .ok()?
        .into_iter()
        .find(|n| same_name(n, name))
}

fn strip_suffix_ci<'a>(s: &'a str, suffix: &str) -> Option<&'a str> {
    let at = s.len().checked_sub(suffix.len())?;
    if !s.is_char_boundary(at) {
        return None;
    }
    let (head, tail) = s.split_at(at);
    tail.eq_ignore_ascii_case(suffix).then_some(head)
}

fn is_windows_reserved(stem: &str) -> bool {
    // Windows 看第一个点之前的主体：`CON.x.md` 同样保留。
    let base = stem
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    if matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        return true;
    }
    let is_com_lpt = matches!(base.get(0..3), Some("COM" | "LPT"));
    is_com_lpt && base.len() == 4 && matches!(base.as_bytes().get(3), Some(b'1'..=b'9'))
}

fn is_reserved_name(name: &str) -> bool {
    [OVERVIEW_FILE, INSTRUCTIONS_FILE]
        .iter()
        .any(|r| r.eq_ignore_ascii_case(name))
}

fn has_md_ext(name: &str) -> bool {
    strip_suffix_ci(name, ".md").is_some()
}

fn lexical_normalize(path: PathBuf) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        return PathBuf::from(".");
    }
    out
}

/// canonicalize 在 Windows 上产出 verbatim 路径（`\\?\C:\…`），剥回普通形态
/// ——这种路径会原样出现在注入块里给 agent 读，部分工具不认（与
/// commands/sessions.rs `canonicalize_stripped` 同一口径，存储层不反向依赖
/// commands 层，故此处自带一份）。
fn strip_verbatim(path: &Path) -> PathBuf {
    let s = path.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

fn non_blank(s: &str) -> Option<String> {
    let t = s.trim();
    (!t.is_empty()).then(|| t.to_string())
}

/// 可选字段净化：空白串视为「没有」。
fn clean_opt(s: &Option<String>) -> Option<String> {
    s.as_deref().and_then(non_blank)
}

fn first_line_summary(text: &str, max_chars: usize) -> Option<String> {
    text.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(|l| truncate_chars(l, max_chars))
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        s.to_string()
    } else {
        s.chars().take(max_chars).collect()
    }
}

fn snippet_for(needle: &str, summary: &str, body: &str) -> String {
    let candidates = std::iter::once(summary).chain(body.lines());
    candidates
        .clone()
        .map(str::trim)
        .find(|l| !l.is_empty() && l.to_lowercase().contains(needle))
        .or_else(|| body.lines().map(str::trim).find(|l| !l.is_empty()))
        .map(|l| truncate_chars(l, SNIPPET_CHARS))
        .unwrap_or_default()
}

fn entry_of(name: &str, topic: &TopicOnDisk, rows: &[Row], scope: MemoryScope) -> MemoryEntry {
    let mut meta = topic.meta.clone();
    if meta.scope.trim().is_empty() {
        meta.scope = scope.as_str().to_string();
    }
    let (summary, tags, missing_row) = match find_row(rows, name) {
        Some(i) => (rows[i].summary.clone(), rows[i].tags.clone(), false),
        None => (
            first_line_summary(&topic.body, AUTO_SUMMARY_CHARS).unwrap_or_default(),
            Vec::new(),
            true,
        ),
    };
    MemoryEntry {
        file: name.to_string(),
        summary,
        tags,
        meta,
        size_bytes: topic.size_bytes,
        missing_file: false,
        missing_row,
    }
}

fn stale_entry(row: &Row, scope: MemoryScope) -> MemoryEntry {
    MemoryEntry {
        file: row.file.clone(),
        summary: row.summary.clone(),
        tags: row.tags.clone(),
        meta: MemoryMeta {
            tier: "formal".to_string(),
            hit_count: 0,
            scope: scope.as_str().to_string(),
            source: String::new(),
            origin_session_id: None,
            origin_message_id: None,
            created_at: 0,
            updated_at: 0,
        },
        size_bytes: 0,
        missing_file: true,
        missing_row: false,
    }
}
