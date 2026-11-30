//! 主题文件的 frontmatter 与层内文件枚举（`memory_files` 子模块）。
//!
//! - frontmatter = 文件开头的 `---` 行到下一个 `---` 行，中间平铺 `key: value`
//!   （首个冒号切分，值不加引号，不引入 YAML 库；实施细化 M-b）。已知字段进
//!   [`MemoryMeta`]；不认识的属性行原样保留，重写时不丢 agent 手写的扩展字段。
//! - 读出时缺字段按默认值补（tier=formal、hit_count=0、scope=所在层）；没有
//!   frontmatter 的手写文件整篇当正文。
//! - 层内主题文件的枚举：`*.md` 且不是保留名，按折叠后的文件名排序。
//!
//! v0.10.0 自 memory_files.rs 按职责纯移动而来（DEVELOP_READ §14.3）：只挪位置、
//! 改可见性，不改逻辑。

use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use super::{
    clean_opt, fold, has_md_ext, io_err, is_reserved_name, non_blank, MemoryMeta, MemoryScope,
};

/// 从磁盘读出的主题文件（解析后）。
pub(super) struct TopicOnDisk {
    pub(super) meta: MemoryMeta,
    /// frontmatter 里不认识的属性行——重写时原样带回，不丢 agent 手写的扩展字段。
    pub(super) extra: Vec<String>,
    pub(super) body: String,
    pub(super) size_bytes: u64,
}

pub(super) fn topic_path(root: &Path, name: &str) -> PathBuf {
    root.join(name)
}

fn system_time_ms(t: SystemTime) -> Option<i64> {
    t.duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

// ---- 主题文件读写 ----

pub(super) fn topic_file_names(root: &Path) -> Result<Vec<String>, String> {
    let entries = match std::fs::read_dir(root) {
        Ok(e) => e,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(io_err("读取记忆目录", e)),
    };
    let mut names: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.path().is_file())
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| has_md_ext(n) && !is_reserved_name(n))
        .collect();
    names.sort_by(|a, b| fold(a).cmp(&fold(b)).then_with(|| a.cmp(b)));
    Ok(names)
}

pub(super) fn load_topic(path: &Path, scope: MemoryScope) -> Result<TopicOnDisk, String> {
    let bytes = std::fs::read(path).map_err(|e| io_err("读取记忆文件", e))?;
    let modified_ms = std::fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(system_time_ms)
        .unwrap_or(0);
    let (meta, extra, body) = parse_topic(&String::from_utf8_lossy(&bytes), scope, modified_ms);
    Ok(TopicOnDisk {
        meta,
        extra,
        body,
        size_bytes: bytes.len() as u64,
    })
}

/// frontmatter = 文件开头的 `---` 行到下一个 `---` 行；中间每个 `key: value`
/// （首个冒号切分，值不加引号）。没有 frontmatter → 全部当正文、字段取默认。
pub(super) fn parse_topic(
    text: &str,
    scope: MemoryScope,
    fallback_ts: i64,
) -> (MemoryMeta, Vec<String>, String) {
    let text = text.replace("\r\n", "\n");
    let (fm, body) = match text.strip_prefix("---\n") {
        Some(after_open) => {
            let lines: Vec<&str> = after_open.lines().collect();
            match lines.iter().position(|l| l.trim() == "---") {
                Some(close) => {
                    let offset: usize = lines[..=close].iter().map(|l| l.len() + 1).sum();
                    let body = after_open.get(offset..).unwrap_or("");
                    (
                        lines[..close].to_vec(),
                        body.strip_prefix('\n').unwrap_or(body),
                    )
                }
                None => (Vec::new(), text.as_str()),
            }
        }
        None => (Vec::new(), text.as_str()),
    };
    let mut meta = MemoryMeta {
        tier: "formal".to_string(),
        hit_count: 0,
        scope: scope.as_str().to_string(),
        source: String::new(),
        origin_session_id: None,
        origin_message_id: None,
        created_at: fallback_ts,
        updated_at: fallback_ts,
    };
    let mut extra = Vec::new();
    for line in fm {
        let Some((key, value)) = line.split_once(':') else {
            if !line.trim().is_empty() {
                extra.push(line.trim().to_string());
            }
            continue;
        };
        let value = value.trim();
        match key.trim() {
            "tier" => meta.tier = non_blank(value).unwrap_or_default(),
            "hit_count" => meta.hit_count = value.parse().unwrap_or(0),
            "scope" => meta.scope = non_blank(value).unwrap_or_else(|| scope.as_str().to_string()),
            "source" => meta.source = non_blank(value).unwrap_or_default(),
            "origin_session_id" => meta.origin_session_id = non_blank(value),
            "origin_message_id" => meta.origin_message_id = non_blank(value),
            "created_at" => meta.created_at = value.parse().unwrap_or(fallback_ts),
            "updated_at" => meta.updated_at = value.parse().unwrap_or(fallback_ts),
            _ => extra.push(line.trim().to_string()),
        }
    }
    (meta, extra, body.trim_end().to_string())
}

pub(super) fn render_topic(meta: &MemoryMeta, extra: &[String], body: &str) -> String {
    let mut lines = vec![
        format!("tier: {}", flat(&meta.tier)),
        format!("hit_count: {}", meta.hit_count),
        format!("scope: {}", flat(&meta.scope)),
        format!("source: {}", flat(&meta.source)),
    ];
    if let Some(v) = clean_opt(&meta.origin_session_id) {
        lines.push(format!("origin_session_id: {v}"));
    }
    if let Some(v) = clean_opt(&meta.origin_message_id) {
        lines.push(format!("origin_message_id: {v}"));
    }
    lines.push(format!("created_at: {}", meta.created_at));
    lines.push(format!("updated_at: {}", meta.updated_at));
    lines.extend(extra.iter().cloned());
    format!("---\n{}\n---\n\n{}\n", lines.join("\n"), body.trim_end())
}

/// frontmatter 的值必须单行。
fn flat(s: &str) -> String {
    s.replace(['\n', '\r'], " ").trim().to_string()
}

pub(super) fn same_origin(request: &Option<String>, existing: &Option<String>) -> bool {
    match (request.as_deref(), existing.as_deref()) {
        (Some(a), Some(b)) => !a.trim().is_empty() && a.trim() == b.trim(),
        _ => false,
    }
}
