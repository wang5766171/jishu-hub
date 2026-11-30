//! 概览文件 `overview.md` 的读写（`memory_files` 子模块）：一行标题 + 一张三列
//! 表格（`| 文件 | 内容 | 标签 |`），一行一个主题文件，标签以 `·` 连接。
//!
//! 这里只管「文本 ⇄ 行」：解析容忍首尾无竖线、多余空格、CRLF、缺标签列；渲染
//! 做单元格净化（竖线 / 换行会破坏表格列）。行追加在末尾还是原位替换，由调用方
//! 改 `rows` 时决定，本模块不关心。
//!
//! v0.10.0 自 memory_files.rs 按职责纯移动而来（DEVELOP_READ §14.3）：只挪位置、
//! 改可见性，不改逻辑。

use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use super::{has_md_ext, io_err, same_name, OVERVIEW_FILE};

/// 概览行里的标签分隔符（M-a）。
pub(super) const TAG_SEP: &str = "·";

const OVERVIEW_HEADING: &str = "# 记忆概览";
const OVERVIEW_HEADER: &str = "| 文件 | 内容 | 标签 |";
const OVERVIEW_SEPARATOR: &str = "| --- | --- | --- |";

/// 概览表的一行。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Row {
    pub(super) file: String,
    pub(super) summary: String,
    pub(super) tags: Vec<String>,
}

pub(super) fn overview_path(root: &Path) -> PathBuf {
    root.join(OVERVIEW_FILE)
}

// ---- 概览表读写 ----

pub(super) fn read_rows(root: &Path) -> Result<Vec<Row>, String> {
    let text = match std::fs::read_to_string(overview_path(root)) {
        Ok(t) => t,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(io_err("读取概览", e)),
    };
    Ok(parse_overview(&text))
}

pub(super) fn write_overview(root: &Path, text: &str) -> Result<(), String> {
    std::fs::create_dir_all(root).map_err(|e| io_err("创建记忆目录", e))?;
    crate::util::atomic_write(&overview_path(root), text.as_bytes())
        .map_err(|e| io_err("写入概览", e))
}

pub(super) fn render_overview(rows: &[Row]) -> String {
    let mut out = format!("{OVERVIEW_HEADING}\n\n{OVERVIEW_HEADER}\n{OVERVIEW_SEPARATOR}\n");
    for row in rows {
        let tags = normalize_tags(&row.tags).join(TAG_SEP);
        out.push_str(&format!(
            "| {} | {} | {} |\n",
            table_cell(&row.file),
            table_cell(&row.summary),
            table_cell(&tags)
        ));
    }
    out
}

/// 单元格净化：竖线与换行会破坏表格列，分别替换为全角竖线与空格。
fn table_cell(s: &str) -> String {
    s.replace('|', "｜")
        .replace(['\n', '\r'], " ")
        .trim()
        .to_string()
}

/// 概览表解析（M-a）：跳过标题行、表头、分隔线与空行；容忍首尾无竖线、多余
/// 空格、CRLF、缺标签列；无竖线的行若首个词以 `.md` 结尾则按「文件 [摘要]」
/// 读；其余散文行忽略（概览的契约就是一张表）。
pub(super) fn parse_overview(text: &str) -> Vec<Row> {
    let normalized = text.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.lines().collect();
    let mut rows = Vec::new();
    for (i, raw) in lines.iter().copied().enumerate() {
        let Some(cells) = table_cells(raw) else {
            continue;
        };
        if cells.iter().all(String::is_empty) {
            continue;
        }
        if is_separator(raw) {
            continue;
        }
        // 表头 = 紧挨分隔线的那一行（兜底再认一次标准表头文字）。
        let next_is_separator = lines[i + 1..]
            .iter()
            .map(|l| l.trim())
            .find(|l| !l.is_empty())
            .is_some_and(is_separator);
        if next_is_separator || cells == ["文件", "内容", "标签"] {
            continue;
        }
        let file = cells[0].trim();
        if file.is_empty() {
            continue;
        }
        rows.push(Row {
            file: file.to_string(),
            summary: cells
                .get(1)
                .map(|s| s.trim().to_string())
                .unwrap_or_default(),
            tags: cells
                .iter()
                .skip(2)
                .flat_map(|c| c.split(TAG_SEP))
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(str::to_string)
                .collect(),
        });
    }
    rows
}

/// 一行拆成单元格（已 trim）。不是表格行 → None。
fn table_cells(raw: &str) -> Option<Vec<String>> {
    let t = raw.trim();
    if t.is_empty() || t.starts_with('#') {
        return None;
    }
    if !t.contains('|') {
        // 无竖线：`文件.md` 或 `文件.md 摘要`
        let (first, rest) = t.split_once(char::is_whitespace).unwrap_or((t, ""));
        return has_md_ext(first).then(|| {
            let mut cells = vec![first.to_string()];
            if !rest.trim().is_empty() {
                cells.push(rest.trim().to_string());
            }
            cells
        });
    }
    let inner = t.strip_prefix('|').unwrap_or(t);
    let inner = inner.strip_suffix('|').unwrap_or(inner);
    Some(inner.split('|').map(|c| c.trim().to_string()).collect())
}

fn is_separator(line: &str) -> bool {
    let inner = line.trim().trim_matches('|');
    !inner.trim().is_empty()
        && inner
            .split('|')
            .all(|c| !c.trim().is_empty() && c.trim().chars().all(|ch| ch == '-' || ch == ':'))
}

pub(super) fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for tag in tags {
        let tag = tag.trim();
        if tag.is_empty() || out.iter().any(|t| same_name(t, tag)) {
            continue;
        }
        out.push(tag.replace('|', "｜").replace(['\n', '\r'], " "));
    }
    out
}
