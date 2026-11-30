//! `jishu-cli memo`（v0.10.0 需求1）：分层长期记忆（全局 / 项目两层）的命令行读写
//! 入口——自动化（无人值守任务、智能体脚本）写记忆的唯一通道。与 GUI 管理页
//! 共用 crate::memory_files 同一份实现（单一实现两端消费，禁止两套）。旧的
//! `jishu-cli memory`（项目级 KV）不变，两者不混用。
//!
//! 用法要点（文档 03、实施细化 M-s / M-t）：
//! - **层必选**：`--project <路径>` > `--global` > 环境变量 `JISHU_PROJECT_PATH`
//!   （hub 拉起的智能体进程自带）> 从当前目录向上探测 `.jishu-hub/` 或 git 根。
//!   都定不了就报错退出（退出码 2）——不设默认层，自动化场景的歧义是事故源；
//!   `--global` 与 `--project` 同时给也报错。
//! - **内容来源**：`--from-file` 与 `--content` 二选一；都没给就读标准输入（终端
//!   里直接运行、没有管道 → 报错退出，不挂起等输入）。给了显式来源就不再看标准
//!   输入：智能体的 shell 里标准输入常是非终端的空管道 / NUL，把「非终端」当来源
//!   会让 `--content` 永远报冲突，去读它还可能阻塞。
//! - **输出**：默认人类可读（表格 / 一行一条），`--json` 每个对象一行紧凑 JSON。
//! - **退出码**：参数不合法 / 重名 / 文件名不合法 → 2；找不到 → 3；IO 及其他 → 1。
//!   `check` 发现「有行无文件」时先报告再以 3 退出（自动化链路末尾自检用）。

use std::io::{IsTerminal, Read};
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::cli::args::MemoAction;
use crate::cli::error::CliError;
use crate::cli::jsonl::JsonlWriter;
use crate::cli::output::ExecutionContext;
use crate::memory_files::{self, CheckReport, MemoryEntry, MemoryLayer};

pub fn run(action: MemoAction, ctx: &ExecutionContext) -> Result<(), CliError> {
    match action {
        MemoAction::Add {
            global,
            project,
            file,
            summary,
            tag,
            content,
            from_file,
            force,
        } => add(
            &LayerChoice { global, project },
            &file,
            &summary,
            &tag,
            content.as_deref(),
            from_file.as_deref(),
            force,
            ctx,
        ),
        MemoAction::Append {
            global,
            project,
            file,
            content,
            from_file,
        } => append(
            &LayerChoice { global, project },
            &file,
            content.as_deref(),
            from_file.as_deref(),
            ctx,
        ),
        MemoAction::List { global, project } => list(&LayerChoice { global, project }, ctx),
        MemoAction::Show {
            global,
            project,
            file,
        } => show(&LayerChoice { global, project }, &file, ctx),
        MemoAction::Search {
            global,
            project,
            keyword,
        } => search(&LayerChoice { global, project }, &keyword, ctx),
        MemoAction::Delete {
            global,
            project,
            file,
        } => delete(&LayerChoice { global, project }, &file, ctx),
        MemoAction::Rename {
            global,
            project,
            file,
            to,
        } => rename(&LayerChoice { global, project }, &file, &to, ctx),
        MemoAction::Check { global, project } => check(&LayerChoice { global, project }, ctx),
    }
}

// ---------------------------------------------------------------------------
// 层定位
// ---------------------------------------------------------------------------

/// 命令行给出的层选择（已解包）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LayerChoice {
    pub global: bool,
    pub project: Option<String>,
}

/// 层定位（纯函数：环境变量与目录探测经参数注入，便于单测）。优先级
/// `--project` > `--global` > `JISHU_PROJECT_PATH` > 从 cwd 向上探测；项目路径
/// 必须是已存在的目录（fail loud，不猜）。
pub fn resolve_layer(
    choice: &LayerChoice,
    env_project: Option<&str>,
    cwd: &Path,
    detect: impl FnOnce(&Path) -> Option<PathBuf>,
) -> Result<MemoryLayer, String> {
    let project = choice
        .project
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty());
    match (choice.global, project) {
        (true, Some(_)) => Err("--global 与 --project 只能给一个".to_string()),
        (true, None) => Ok(MemoryLayer::global()),
        (false, Some(path)) => memory_files::resolve_layer(false, Some(path)),
        (false, None) => {
            if let Some(path) = env_project.map(str::trim).filter(|path| !path.is_empty()) {
                return memory_files::resolve_layer(false, Some(path));
            }
            match detect(cwd) {
                Some(root) => {
                    memory_files::resolve_layer(false, Some(&root.to_string_lossy()))
                }
                None => Err(
                    "无法确定记忆层：请用 --global 或 --project <项目路径> 指定（当前目录不是项目，也没有设置 JISHU_PROJECT_PATH）"
                        .to_string(),
                ),
            }
        }
    }
}

fn layer(choice: &LayerChoice) -> Result<MemoryLayer, CliError> {
    let env_project = std::env::var("JISHU_PROJECT_PATH").ok();
    let cwd = std::env::current_dir().map_err(CliError::Io)?;
    resolve_layer(
        choice,
        env_project.as_deref(),
        &cwd,
        memory_files::detect_project_root,
    )
    .map_err(CliError::InvalidArg)
}

/// 人类可读输出里的层标签：`global` 或 `project <项目根>`。
fn layer_label(layer: &MemoryLayer) -> String {
    match layer.scope {
        memory_files::MemoryScope::Global => "global".to_string(),
        memory_files::MemoryScope::Project => format!(
            "project {}",
            layer
                .root()
                .map(|root| root.to_string_lossy().to_string())
                .unwrap_or_default()
        ),
    }
}

// ---------------------------------------------------------------------------
// 内容来源
// ---------------------------------------------------------------------------

/// 内容来源（已解包）：`--from-file` 与 `--content` 互斥，都没给就是标准输入。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContentSource {
    Text(String),
    File(String),
    Stdin,
}

pub fn content_source(
    from_file: Option<&str>,
    content: Option<&str>,
) -> Result<ContentSource, CliError> {
    match (from_file, content) {
        (Some(_), Some(_)) => Err(CliError::InvalidArg(
            "--from-file 与 --content 只能给一个".to_string(),
        )),
        (Some(path), _) => Ok(ContentSource::File(path.to_string())),
        (_, Some(text)) => Ok(ContentSource::Text(text.to_string())),
        (None, None) => Ok(ContentSource::Stdin),
    }
}

/// 按来源取内容。标准输入：终端里没有管道时直接报错（不挂起等输入）；按 UTF-8
/// 读（无效字节替换），不做别的加工。
pub fn read_content(source: ContentSource, stdin_is_terminal: bool) -> Result<String, CliError> {
    match source {
        ContentSource::Text(text) => Ok(text),
        ContentSource::File(path) => std::fs::read_to_string(&path)
            .map_err(|e| CliError::InvalidArg(format!("读不了文件 {path}：{e}"))),
        ContentSource::Stdin => {
            if stdin_is_terminal {
                return Err(CliError::InvalidArg(
                    "没有内容：请用 --content、--from-file，或通过管道把内容传给标准输入"
                        .to_string(),
                ));
            }
            let mut bytes = Vec::new();
            std::io::stdin()
                .read_to_end(&mut bytes)
                .map_err(CliError::Io)?;
            Ok(String::from_utf8_lossy(&bytes).to_string())
        }
    }
}

fn content_of(from_file: Option<&str>, content: Option<&str>) -> Result<String, CliError> {
    let text = read_content(
        content_source(from_file, content)?,
        std::io::stdin().is_terminal(),
    )?;
    if text.trim().is_empty() {
        return Err(CliError::InvalidArg("内容不能为空".to_string()));
    }
    Ok(text)
}

// ---------------------------------------------------------------------------
// 错误映射
// ---------------------------------------------------------------------------

/// 存储层错误 → CLI 错误（纯函数）：`MEMO_NOT_FOUND:` → 3；`MEMO_EXISTS:` /
/// `MEMO_INVALID_NAME:` → 2；其余（`MEMO_IO:` 与人话）→ 1。机器前缀不进用户
/// 可见的消息。
pub fn storage_error(message: String) -> CliError {
    for (prefix, invalid_arg) in [
        ("MEMO_NOT_FOUND:", false),
        ("MEMO_EXISTS:", true),
        ("MEMO_INVALID_NAME:", true),
    ] {
        if let Some(rest) = message.strip_prefix(prefix) {
            return if invalid_arg {
                CliError::InvalidArg(rest.trim().to_string())
            } else {
                CliError::NotFound(rest.trim().to_string())
            };
        }
    }
    CliError::Internal(message)
}

fn arg_required(value: &str, what: &str) -> Result<String, CliError> {
    let value = value.trim();
    if value.is_empty() {
        return Err(CliError::InvalidArg(format!("{what}不能为空")));
    }
    Ok(value.to_string())
}

// ---------------------------------------------------------------------------
// 子命令
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
fn add(
    choice: &LayerChoice,
    file: &str,
    summary: &str,
    tags: &[String],
    content: Option<&str>,
    from_file: Option<&str>,
    force: bool,
    ctx: &ExecutionContext,
) -> Result<(), CliError> {
    let file = arg_required(file, "文件名")?;
    let summary = arg_required(summary, "摘要")?;
    let body = content_of(from_file, content)?;
    let layer = layer(choice)?;
    let entry = memory_files::add(
        &layer,
        &memory_files::AddRequest {
            file,
            summary,
            tags: tags.to_vec(),
            content: body,
            source: "cli".to_string(),
            origin_session_id: None,
            origin_message_id: None,
            force,
        },
    )
    .map_err(storage_error)?;
    if ctx.json {
        emit(&entry)?;
    } else {
        println!(
            "Added {} — {}  [{}]",
            entry.file,
            entry.summary,
            layer_label(&layer)
        );
    }
    Ok(())
}

fn append(
    choice: &LayerChoice,
    file: &str,
    content: Option<&str>,
    from_file: Option<&str>,
    ctx: &ExecutionContext,
) -> Result<(), CliError> {
    let file = arg_required(file, "文件名")?;
    let text = content_of(from_file, content)?;
    let layer = layer(choice)?;
    let entry = memory_files::append(&layer, &file, &text, "cli").map_err(storage_error)?;
    if ctx.json {
        emit(&entry)?;
    } else {
        println!("Appended to {}  [{}]", entry.file, layer_label(&layer));
    }
    Ok(())
}

/// `list --json` 的一行。
fn list_json(entry: &MemoryEntry) -> serde_json::Value {
    serde_json::json!({
        "file": entry.file,
        "summary": entry.summary,
        "tags": entry.tags,
        "tier": entry.meta.tier,
        "hit_count": entry.meta.hit_count,
        "updated_at": entry.meta.updated_at,
    })
}

fn list(choice: &LayerChoice, ctx: &ExecutionContext) -> Result<(), CliError> {
    let layer = layer(choice)?;
    let entries = memory_files::list(&layer).map_err(storage_error)?;
    if ctx.json {
        let mut writer = JsonlWriter::stdout();
        for entry in entries.iter().filter(|entry| !entry.missing_file) {
            writer.emit(&list_json(entry))?;
        }
        return Ok(());
    }
    let topics: Vec<&MemoryEntry> = entries.iter().filter(|e| !e.missing_file).collect();
    if topics.is_empty() {
        println!("(no memories)");
    } else {
        println!("| File | Summary | Tags |");
        println!("| --- | --- | --- |");
        for entry in topics {
            println!(
                "| {} | {} | {} |",
                entry.file,
                entry.summary.replace('|', "\\|"),
                entry.tags.join("·")
            );
        }
    }
    // 对账提示：有文件无行可 `memo check` 补，有行无文件请手动清理
    for entry in entries.iter().filter(|e| !e.missing_file && e.missing_row) {
        println!(
            "note: {} has no overview row — run `memo check` to add it",
            entry.file
        );
    }
    for entry in entries.iter().filter(|e| e.missing_file) {
        println!(
            "note: overview row {} has no file — remove it with `memo delete {}`",
            entry.file, entry.file
        );
    }
    Ok(())
}

/// `show --json` 的形状。
#[derive(Serialize)]
struct ShowJson<'a> {
    file: &'a str,
    summary: &'a str,
    tags: &'a [String],
    content: &'a str,
    meta: &'a memory_files::MemoryMeta,
}

fn show(choice: &LayerChoice, file: &str, ctx: &ExecutionContext) -> Result<(), CliError> {
    let file = arg_required(file, "文件名")?;
    let layer = layer(choice)?;
    let found = memory_files::read(&layer, &file).map_err(storage_error)?;
    if ctx.json {
        emit(&ShowJson {
            file: &found.entry.file,
            summary: &found.entry.summary,
            tags: &found.entry.tags,
            content: &found.content,
            meta: &found.entry.meta,
        })?;
    } else {
        // stdout 只输出正文本身，便于重定向 / 管道给别的命令
        print!("{}", found.content);
        if !found.content.ends_with('\n') {
            println!();
        }
    }
    Ok(())
}

fn search(choice: &LayerChoice, keyword: &str, ctx: &ExecutionContext) -> Result<(), CliError> {
    let keyword = arg_required(keyword, "关键词")?;
    let layer = layer(choice)?;
    let hits = memory_files::search(&layer, &keyword).map_err(storage_error)?;
    if ctx.json {
        let mut writer = JsonlWriter::stdout();
        for hit in &hits {
            writer.emit(&serde_json::json!({
                "file": hit.entry.file,
                "summary": hit.entry.summary,
                "snippet": hit.snippet,
            }))?;
        }
        return Ok(());
    }
    if hits.is_empty() {
        println!("(no matches)");
        return Ok(());
    }
    for hit in hits {
        println!("{}\t{}\t{}", hit.entry.file, hit.entry.summary, hit.snippet);
    }
    Ok(())
}

fn delete(choice: &LayerChoice, file: &str, ctx: &ExecutionContext) -> Result<(), CliError> {
    let file = arg_required(file, "文件名")?;
    let layer = layer(choice)?;
    memory_files::delete(&layer, &file).map_err(storage_error)?;
    let file = memory_files::validate_file_name(&file).map_err(storage_error)?;
    if ctx.json {
        emit(&serde_json::json!({ "ok": true, "file": file }))?;
    } else {
        println!("Deleted {file}  [{}]", layer_label(&layer));
    }
    Ok(())
}

fn rename(
    choice: &LayerChoice,
    file: &str,
    to: &str,
    ctx: &ExecutionContext,
) -> Result<(), CliError> {
    let file = arg_required(file, "文件名")?;
    let to = arg_required(to, "新文件名")?;
    let layer = layer(choice)?;
    let entry = memory_files::update(
        &layer,
        &file,
        &memory_files::UpdateRequest {
            summary: None,
            tags: None,
            content: None,
            new_file: Some(to),
            source: None,
        },
    )
    .map_err(storage_error)?;
    if ctx.json {
        emit(&serde_json::json!({ "ok": true, "file": entry.file }))?;
    } else {
        println!(
            "Renamed {file} -> {}  [{}]",
            entry.file,
            layer_label(&layer)
        );
    }
    Ok(())
}

fn check(choice: &LayerChoice, ctx: &ExecutionContext) -> Result<(), CliError> {
    let layer = layer(choice)?;
    let report = memory_files::check(&layer).map_err(storage_error)?;
    if ctx.json {
        emit(&report)?;
    } else {
        print_check_report(&report);
    }
    // 有行无文件 = 异常：报告之后以非 0 退出（自动化链路末尾自检；自动补行
    // 不算异常，退出 0）。
    if !report.ok {
        return Err(CliError::NotFound(format!(
            "概览里有 {} 行找不到对应文件：{}",
            report.stale_rows.len(),
            report.stale_rows.join("、")
        )));
    }
    Ok(())
}

fn print_check_report(report: &CheckReport) {
    if !report.added_rows.is_empty() {
        println!("Added overview rows: {}", report.added_rows.join(", "));
    }
    if !report.stale_rows.is_empty() {
        println!(
            "Overview rows without a file (remove with `memo delete <file>`): {}",
            report.stale_rows.join(", ")
        );
    }
    if report.added_rows.is_empty() && report.stale_rows.is_empty() {
        println!("OK");
    }
}

fn emit<T: Serialize>(value: &T) -> Result<(), CliError> {
    JsonlWriter::stdout().emit(value).map_err(CliError::Io)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory_files::MemoryHit;
    use clap::{CommandFactory, Parser};

    fn choice_project(dir: &tempfile::TempDir) -> LayerChoice {
        LayerChoice {
            global: false,
            project: Some(dir.path().to_string_lossy().to_string()),
        }
    }

    /// 任何层都定不了时的探测桩。
    fn detect_none(_cwd: &Path) -> Option<PathBuf> {
        None
    }

    // ── 层定位优先级 ──

    #[test]
    fn layer_resolution_precedence() {
        let explicit = tempfile::tempdir().unwrap();
        let from_env = tempfile::tempdir().unwrap();
        let detected = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        let canonical = |dir: &tempfile::TempDir| {
            let layer =
                memory_files::resolve_layer(false, Some(dir.path().to_str().unwrap())).unwrap();
            layer.root().unwrap()
        };

        // --project 最优先：环境变量与探测都不看
        let layer = resolve_layer(
            &choice_project(&explicit),
            Some(from_env.path().to_str().unwrap()),
            cwd.path(),
            |_| Some(detected.path().to_path_buf()),
        )
        .unwrap();
        assert_eq!(layer.root().unwrap(), canonical(&explicit));

        // --global 压过环境变量与探测（hub 拉起的智能体进程总带着环境变量，
        // --global 在它底下必须仍可用）
        assert_eq!(
            resolve_layer(
                &LayerChoice {
                    global: true,
                    project: None
                },
                Some(from_env.path().to_str().unwrap()),
                cwd.path(),
                |_| Some(detected.path().to_path_buf())
            )
            .unwrap(),
            MemoryLayer::global()
        );
        // 环境变量压过探测
        let layer = resolve_layer(
            &LayerChoice::default(),
            Some(from_env.path().to_str().unwrap()),
            cwd.path(),
            |_| Some(detected.path().to_path_buf()),
        )
        .unwrap();
        assert_eq!(layer.root().unwrap(), canonical(&from_env));
        assert_eq!(layer.scope, memory_files::MemoryScope::Project);
        // 没有环境变量 → 探测
        let layer = resolve_layer(&LayerChoice::default(), None, cwd.path(), |arg| {
            assert_eq!(arg, cwd.path());
            Some(detected.path().to_path_buf())
        })
        .unwrap();
        assert_eq!(layer.root().unwrap(), canonical(&detected));
        // 环境变量只是空白 → 当没设
        let layer = resolve_layer(&LayerChoice::default(), Some("   "), cwd.path(), |_| {
            Some(detected.path().to_path_buf())
        })
        .unwrap();
        assert_eq!(layer.root().unwrap(), canonical(&detected));
        // --global 与 --project 同时给 → 错误
        let err = resolve_layer(
            &LayerChoice {
                global: true,
                project: Some(explicit.path().to_string_lossy().to_string()),
            },
            None,
            cwd.path(),
            detect_none,
        )
        .unwrap_err();
        assert!(err.contains("只能给一个"), "{err}");
        // --project 指向不存在的目录 / 文件 → 错误（不猜）
        let missing = cwd.path().join("不存在");
        let err = resolve_layer(
            &LayerChoice {
                global: false,
                project: Some(missing.to_string_lossy().to_string()),
            },
            None,
            cwd.path(),
            detect_none,
        )
        .unwrap_err();
        assert!(err.contains("项目目录不存在"), "{err}");
        // 都定不了 → 人话报错，指明怎么指定
        let err =
            resolve_layer(&LayerChoice::default(), None, cwd.path(), detect_none).unwrap_err();
        assert!(
            err.contains("无法确定记忆层") && err.contains("--global") && err.contains("--project"),
            "{err}"
        );
        // --global 不看当前目录（探测根本不该被调到）
        assert_eq!(
            resolve_layer(
                &LayerChoice {
                    global: true,
                    project: None
                },
                None,
                cwd.path(),
                detect_none
            )
            .unwrap(),
            MemoryLayer::global()
        );
    }

    // ── 内容来源 ──

    #[test]
    fn content_source_is_exclusive_and_defaults_to_stdin() {
        assert_eq!(
            content_source(Some("notes.txt"), Some("文本"))
                .unwrap_err()
                .exit_code(),
            2,
            "两个都给 → 报错"
        );
        assert_eq!(
            content_source(Some("notes.txt"), None).unwrap(),
            ContentSource::File("notes.txt".into())
        );
        assert_eq!(
            content_source(None, Some("文本")).unwrap(),
            ContentSource::Text("文本".into())
        );
        assert_eq!(content_source(None, None).unwrap(), ContentSource::Stdin);
        // 终端里没有管道 → 报错退出，不挂起等输入
        let err = read_content(ContentSource::Stdin, true).unwrap_err();
        assert_eq!(err.exit_code(), 2);
        assert!(matches!(err, CliError::InvalidArg(_)));
        // --content 原样（不去空白、不转义）
        assert_eq!(
            read_content(
                ContentSource::Text("  张总 \"138\"\n第二行 \\ ".into()),
                true
            )
            .unwrap(),
            "  张总 \"138\"\n第二行 \\ "
        );
        // --from-file：读不到 → 参数错误；读到 → 原样
        let err = read_content(ContentSource::File("不存在.txt".into()), true).unwrap_err();
        assert_eq!(err.exit_code(), 2);
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("多行.txt");
        std::fs::write(&file, "第一行：引号 \" 反斜杠 \\ \n第二行").unwrap();
        assert_eq!(
            read_content(
                ContentSource::File(file.to_string_lossy().to_string()),
                true
            )
            .unwrap(),
            "第一行：引号 \" 反斜杠 \\ \n第二行"
        );
    }

    // ── JSON 形状 ──

    #[test]
    fn json_shapes_match_contract() {
        let dir = tempfile::tempdir().unwrap();
        let layer = memory_files::resolve_layer(false, Some(dir.path().to_str().unwrap())).unwrap();
        let entry = memory_files::add(
            &layer,
            &memory_files::AddRequest {
                file: "客户信息.md".into(),
                summary: "主要客户张总".into(),
                tags: vec!["事实".into(), "客户".into()],
                content: "张总 138xxxx".into(),
                source: "cli".into(),
                origin_session_id: None,
                origin_message_id: None,
                force: false,
            },
        )
        .unwrap();
        let keys = |value: &serde_json::Value| -> Vec<String> {
            let mut keys: Vec<String> = value.as_object().unwrap().keys().cloned().collect();
            keys.sort();
            keys
        };
        // list：{file, summary, tags, tier, hit_count, updated_at}
        let list_line = serde_json::to_value(list_json(&entry)).unwrap();
        assert_eq!(
            keys(&list_line),
            ["file", "hit_count", "summary", "tags", "tier", "updated_at"]
        );
        assert_eq!(list_line["tags"], serde_json::json!(["事实", "客户"]));
        assert_eq!(
            (list_line["tier"].as_str(), list_line["hit_count"].as_u64()),
            (Some("formal"), Some(0))
        );
        assert!(list_line["updated_at"].as_i64().is_some_and(|t| t > 0));
        // add / append：整个条目
        let add_line = serde_json::to_value(&entry).unwrap();
        assert_eq!(
            keys(&add_line),
            [
                "file",
                "meta",
                "missing_file",
                "missing_row",
                "size_bytes",
                "summary",
                "tags"
            ]
        );
        // show：{file, summary, tags, content, meta}
        let found = memory_files::read(&layer, "客户信息.md").unwrap();
        let show_line = serde_json::to_value(ShowJson {
            file: &found.entry.file,
            summary: &found.entry.summary,
            tags: &found.entry.tags,
            content: &found.content,
            meta: &found.entry.meta,
        })
        .unwrap();
        assert_eq!(
            keys(&show_line),
            ["content", "file", "meta", "summary", "tags"]
        );
        assert_eq!(show_line["content"], "张总 138xxxx");
        // search：{file, summary, snippet}
        let hit: &MemoryHit = &memory_files::search(&layer, "张总").unwrap()[0];
        let search_line = serde_json::json!({ "file": hit.entry.file, "summary": hit.entry.summary, "snippet": hit.snippet });
        assert_eq!(keys(&search_line), ["file", "snippet", "summary"]);
        // check：{ok, added_rows, stale_rows}
        let report: CheckReport = memory_files::check(&layer).unwrap();
        let check_line = serde_json::to_value(&report).unwrap();
        assert_eq!(keys(&check_line), ["added_rows", "ok", "stale_rows"]);
        assert_eq!(check_line["ok"], true);
        // rename / delete：{ok: true, file}
        let ok_line = serde_json::json!({ "ok": true, "file": entry.file });
        assert_eq!(keys(&ok_line), ["file", "ok"]);
        // 每个对象序列化成单行（JSON-lines）
        for line in [list_line, show_line, check_line, ok_line] {
            assert!(!serde_json::to_string(&line).unwrap().contains('\n'));
        }
    }

    // ── 退出码 ──

    #[test]
    fn storage_errors_map_to_exit_codes() {
        let not_found = storage_error("MEMO_NOT_FOUND: 记忆文件不存在：a.md".into());
        assert_eq!(not_found.exit_code(), 3);
        assert!(
            matches!(not_found, CliError::NotFound(ref m) if m == "记忆文件不存在：a.md"),
            "机器前缀不进消息"
        );
        assert_eq!(
            storage_error("MEMO_EXISTS: 记忆文件已存在：a.md（--force 覆盖）".into()).exit_code(),
            2
        );
        assert_eq!(
            storage_error("MEMO_INVALID_NAME: CON.md 是 Windows 保留设备名".into()).exit_code(),
            2
        );
        assert_eq!(storage_error("MEMO_IO: 写入概览失败".into()).exit_code(), 1);
        assert_eq!(storage_error("创建数据目录失败".into()).exit_code(), 1);
        // 层定不了 / 参数为空：2
        assert_eq!(CliError::InvalidArg("无法确定记忆层".into()).exit_code(), 2);
        assert_eq!(arg_required("  ", "关键词").unwrap_err().exit_code(), 2);
        assert_eq!(arg_required(" 张总 ", "关键词").unwrap(), "张总");
    }

    /// 全流程（真实命令体，项目层用临时目录）：add → list → show → append →
    /// rename → search → check → delete；重名被拒、`--force` 覆盖、删除后再删找不到。
    #[test]
    fn command_flow_on_project_layer() {
        let dir = tempfile::tempdir().unwrap();
        let choice = choice_project(&dir);
        let human = ExecutionContext::new(false);
        let json = ExecutionContext::new(true);
        let add = |file: &str, summary: &str, force: bool| MemoAction::Add {
            global: false,
            project: choice.project.clone(),
            file: file.into(),
            summary: summary.into(),
            tag: vec!["事实".into()],
            content: Some(format!("{summary}的正文")),
            from_file: None,
            force,
        };
        let simple = |make: fn(Option<String>) -> MemoAction| make(choice.project.clone());

        run(add("客户信息.md", "主要客户张总", false), &json).unwrap();
        // 同名再 add → 退出 2，提示 --force；--force 改摘要 → 概览行同步更新
        let err = run(add("客户信息.md", "另一个说法", false), &human).unwrap_err();
        assert_eq!(err.exit_code(), 2);
        assert!(err.to_string().contains("--force"), "{err}");
        run(add("客户信息.md", "客户张总（更新）", true), &human).unwrap();
        let layer = layer(&choice).unwrap();
        assert_eq!(
            memory_files::read(&layer, "客户信息.md")
                .unwrap()
                .entry
                .summary,
            "客户张总（更新）"
        );
        // 内容为空 / 两个来源 → 2；没有来源且在终端里 → 2（测试进程的标准输入
        // 是否终端不确定，这里只验显式来源的两条）
        assert_eq!(
            run(
                MemoAction::Add {
                    global: false,
                    project: choice.project.clone(),
                    file: "x.md".into(),
                    summary: "s".into(),
                    tag: vec![],
                    content: Some("   ".into()),
                    from_file: None,
                    force: false
                },
                &human
            )
            .unwrap_err()
            .exit_code(),
            2
        );
        assert_eq!(
            run(
                MemoAction::Add {
                    global: false,
                    project: choice.project.clone(),
                    file: "x.md".into(),
                    summary: "s".into(),
                    tag: vec![],
                    content: Some("a".into()),
                    from_file: Some("b.txt".into()),
                    force: false
                },
                &human
            )
            .unwrap_err()
            .to_string(),
            "invalid argument: --from-file 与 --content 只能给一个"
        );

        // list / show（人类可读与 JSON 两种）
        run(
            simple(|project| MemoAction::List {
                global: false,
                project,
            }),
            &human,
        )
        .unwrap();
        run(
            simple(|project| MemoAction::List {
                global: false,
                project,
            }),
            &json,
        )
        .unwrap();
        run(
            simple(|project| MemoAction::Show {
                global: false,
                project,
                file: "客户信息.md".into(),
            }),
            &human,
        )
        .unwrap();
        run(
            simple(|project| MemoAction::Show {
                global: false,
                project,
                file: "客户信息.md".into(),
            }),
            &json,
        )
        .unwrap();
        // show 不存在的文件 → 3
        let err = run(
            simple(|project| MemoAction::Show {
                global: false,
                project,
                file: "nope.md".into(),
            }),
            &human,
        )
        .unwrap_err();
        assert_eq!(err.exit_code(), 3);

        // append：带时间戳小节；对不存在的文件 → 3
        run(
            simple(|project| MemoAction::Append {
                global: false,
                project,
                file: "客户信息.md".into(),
                content: Some("张总换了新邮箱".into()),
                from_file: None,
            }),
            &json,
        )
        .unwrap();
        assert!(memory_files::read(&layer, "客户信息.md")
            .unwrap()
            .content
            .ends_with("张总换了新邮箱"));
        assert_eq!(
            run(
                simple(|project| MemoAction::Append {
                    global: false,
                    project,
                    file: "nope.md".into(),
                    content: Some("x".into()),
                    from_file: None
                }),
                &human
            )
            .unwrap_err()
            .exit_code(),
            3
        );

        // rename：文件与概览行同步
        run(
            simple(|project| MemoAction::Rename {
                global: false,
                project,
                file: "客户信息.md".into(),
                to: "客户.md".into(),
            }),
            &json,
        )
        .unwrap();
        assert!(layer.root().unwrap().join("客户.md").is_file());
        assert!(!layer.root().unwrap().join("客户信息.md").exists());
        // search / check
        run(
            simple(|project| MemoAction::Search {
                global: false,
                project,
                keyword: "张总".into(),
            }),
            &json,
        )
        .unwrap();
        run(
            simple(|project| MemoAction::Search {
                global: false,
                project,
                keyword: "没有这个词".into(),
            }),
            &human,
        )
        .unwrap();
        run(
            simple(|project| MemoAction::Check {
                global: false,
                project,
            }),
            &json,
        )
        .unwrap();
        // check 发现「有行无文件」：先报告，再以 3 退出
        std::fs::remove_file(layer.root().unwrap().join("客户.md")).unwrap();
        let err = run(
            simple(|project| MemoAction::Check {
                global: false,
                project,
            }),
            &human,
        )
        .unwrap_err();
        assert_eq!(err.exit_code(), 3);
        // delete：只剩概览行也能删，删干净
        run(
            simple(|project| MemoAction::Delete {
                global: false,
                project,
                file: "客户.md".into(),
            }),
            &json,
        )
        .unwrap();
        assert!(memory_files::list(&layer).unwrap().is_empty());
        assert_eq!(
            run(
                simple(|project| MemoAction::Delete {
                    global: false,
                    project,
                    file: "客户.md".into()
                }),
                &human
            )
            .unwrap_err()
            .exit_code(),
            3
        );
        // 空参数 → 2
        assert_eq!(
            run(
                simple(|project| MemoAction::Search {
                    global: false,
                    project,
                    keyword: "  ".into()
                }),
                &human
            )
            .unwrap_err()
            .exit_code(),
            2
        );
    }

    /// 命令行解析：参数名（--tag 可重复、--from-file、--force）与默认值。
    #[test]
    fn clap_definitions_parse_as_documented() {
        use crate::cli::args::Cli;
        let parsed = Cli::try_parse_from([
            "jishu-cli",
            "--json",
            "memo",
            "add",
            "--global",
            "--file",
            "客户信息.md",
            "--summary",
            "主要客户张总",
            "--tag",
            "事实",
            "--tag",
            "客户",
            "--from-file",
            "notes.txt",
            "--force",
        ])
        .unwrap();
        match parsed.command {
            crate::cli::args::Commands::Memo {
                action:
                    MemoAction::Add {
                        global,
                        project,
                        file,
                        summary,
                        tag,
                        content,
                        from_file,
                        force,
                    },
            } => {
                assert!(parsed.json);
                assert!(global && force);
                assert_eq!((project, content), (None, None));
                assert_eq!(file, "客户信息.md");
                assert_eq!(summary, "主要客户张总");
                assert_eq!(tag, ["事实", "客户"]);
                assert_eq!(from_file.as_deref(), Some("notes.txt"));
            }
            other => panic!("unexpected command: {other:?}"),
        }
        // --content 与 --from-file 都不给也能解析（运行时再按标准输入处理）
        let parsed = Cli::try_parse_from([
            "jishu-cli",
            "memo",
            "append",
            "--project",
            ".",
            "--file",
            "a.md",
        ])
        .unwrap();
        assert!(matches!(
            parsed.command,
            crate::cli::args::Commands::Memo {
                action: MemoAction::Append { .. }
            }
        ));
        // 子命令清单与 `memo add` 的参数名如文档所述（帮助文案全英文由 args.rs 的
        // help_text_carries_no_internal_notes 守卫）
        let mut cli = Cli::command();
        let subcommands: Vec<String> = cli
            .get_subcommands_mut()
            .find(|command| command.get_name() == "memo")
            .expect("memo subcommand")
            .get_subcommands()
            .map(|command| command.get_name().to_string())
            .collect();
        assert_eq!(
            subcommands,
            ["add", "append", "list", "show", "search", "delete", "rename", "check"]
                .map(String::from)
        );
        let mut buffer = Vec::new();
        cli.get_subcommands_mut()
            .find(|command| command.get_name() == "memo")
            .expect("memo subcommand")
            .get_subcommands_mut()
            .find(|command| command.get_name() == "add")
            .expect("memo add subcommand")
            .write_long_help(&mut buffer)
            .unwrap();
        let help = String::from_utf8(buffer).unwrap();
        for option in [
            "--global",
            "--project",
            "--file",
            "--summary",
            "--tag",
            "--content",
            "--from-file",
            "--force",
        ] {
            assert!(
                help.contains(option),
                "memo add 的帮助缺 {option}：\n{help}"
            );
        }
    }
}
