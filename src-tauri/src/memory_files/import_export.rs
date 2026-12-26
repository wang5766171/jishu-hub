//! 记忆导入导出（`memory_files` 子模块，v0.10.0 需求1：实施细化 M-q）。
//!
//! - **导出** [`export_archive`]：全局层 `memory/` 目录的全部文件 +
//!   `memory-settings.json` 打成一个 zip（条目名 `memory/<相对路径>` 与
//!   `memory-settings.json`）。锁文件与原子写留下的临时文件不进包；设置文件
//!   不存在时写默认设置——导出包永远可导入。
//! - **导入预览** [`preview_archive`]：只读 zip、不写任何东西。列出 `memory/`
//!   下的主题文件及其与本地的冲突（全局层已有同名文件）、包里有没有设置 / 指令。
//! - **导入应用** [`import_archive`]：
//!   - `overwrite`（覆盖）：整个全局层目录 + 设置 + 指令换成包里的内容。替换前
//!     把原来的 `memory/` 目录与 `memory-settings.json` 挪到
//!     `<hub_home>/memory.bak-<时间戳>/`；旧备份不自动删。落盘中途失败则把备份
//!     挪回去（数据回到导入前）。
//!   - `merge`（合并）：包里本地没有的主题文件直接写入；同名冲突默认用包里的
//!     版本覆盖，列在 `keep_existing` 里的保留本地版本。每个写入的文件连同它
//!     的概览行成对落盘（原位替换 / 追加在末尾，与 `add` 同一规则，经同一把
//!     锁）。设置与指令只在覆盖模式生效。
//!
//! 文件字节原样进出：frontmatter 的创建时间、来源、扩展字段在导入后不变
//! （合并模式不经 `add` 重写——`add` 会按新条目重算 frontmatter，且对同来源
//! 消息的冲突文件即使 `force` 也按重放拒绝）。
//!
//! zip 包是**不可信输入**：条目名先过 zip-slip 校验（绝对路径 / `..` / 盘符 /
//! 反斜杠一律拒绝），主题文件名再过 `validate_file_name`；符号链接条目跳过；
//! 条目数与解压后总量都有上限。整个包读进内存（记忆都是小文本文件），不在
//! 用户数据目录里落临时文件。

use std::io::Read;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::frontmatter::parse_topic;
use super::lock::{process_lock, LayerLock, PairTx, LOCK_FILE};
use super::overview::{overview_path, parse_overview, read_rows, render_overview, Row};
use super::{
    find_row, first_line_summary, fold, list, on_disk_name, same_name, topic_path, MemoryLayer,
    MemoryScope, AUTO_SUMMARY_CHARS, INSTRUCTIONS_FILE,
};
use crate::memory_settings::{settings_path, MemorySettingsFile};

/// 导入方式：整个全局层 + 设置 + 指令换成包里的内容（旧内容留备份）。
pub const MODE_OVERWRITE: &str = "overwrite";
/// 导入方式：只补包里本地没有的主题文件，冲突文件按 `keep_existing` 逐条决定。
pub const MODE_MERGE: &str = "merge";

/// 记忆目录名（hub 数据根目录下），也是 zip 包里记忆条目的前缀。
const MEMORY_DIR: &str = "memory";
/// zip 包里设置文件的条目名（与 hub 数据根目录下的文件同名）。
const SETTINGS_ENTRY: &str = "memory-settings.json";
/// 旧内容备份目录名前缀：`<hub_home>/memory.bak-<时间戳>/`。
const BACKUP_PREFIX: &str = "memory.bak-";
/// 条目数上限（防小文件洪泛）。
const MAX_ENTRIES: usize = 5000;
/// 单个条目解压后的上限。
const MAX_ENTRY_BYTES: u64 = 16 * 1024 * 1024;
/// 整个包解压后的总量上限。
const MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024;

/// 导入预览里的一条主题文件。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct ImportPreviewFile {
    /// 归一后的文件名（含 `.md`）。
    pub file: String,
    /// 包里概览行的摘要；包里没有这一行时取正文首个非空行。
    pub summary: String,
    /// 本地全局层已有同名文件——合并导入时要用户决定留哪一份。
    pub conflict: bool,
}

/// 导入预览（只读，不写任何东西）。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct ImportPreview {
    /// 包里 `memory/` 下的主题文件（不含 overview.md / instructions.md），按文件名排序。
    pub files: Vec<ImportPreviewFile>,
    /// 与本地冲突的条数（页面据此决定要不要出冲突清单）。
    pub conflicts: usize,
    /// 包里带 `memory-settings.json`。
    pub has_settings: bool,
    /// 包里带 `memory/instructions.md`（全局指令正文）。
    pub has_instructions: bool,
}

/// 导入结果。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct ImportResult {
    /// 写入（新增或覆盖）的主题文件数。
    pub imported: usize,
    /// 因 `keep_existing` 保留本地版本的冲突文件数（覆盖模式恒 0）。
    pub skipped: usize,
}

/// 导出结果。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct ExportSummary {
    /// 实际写入的 zip 路径。
    pub path: String,
    /// 包里 `memory/` 下的文件数（含 overview.md、instructions.md 等）。
    pub memory_files: usize,
    /// 其中的主题文件数。
    pub topic_files: usize,
    /// 导出时本地没有 `memory/` 目录（包里只有设置）。
    pub had_memory_dir: bool,
}

// ---------------------------------------------------------------------------
// 导出
// ---------------------------------------------------------------------------

/// 导出为 zip：全局层 `memory/` 目录全部文件 + `memory-settings.json` → `path`
/// （覆盖已有文件；原子写）。
pub fn export_archive(path: &Path) -> Result<ExportSummary, String> {
    let layer = MemoryLayer::global();
    let memory_dir = layer.root()?;
    let had_memory_dir = memory_dir.is_dir();

    let mut files: Vec<(PathBuf, String)> = Vec::new();
    collect_files(&memory_dir, "", &mut files)?;
    // 锁文件与原子写的临时文件是运行期产物，不进包。
    files.retain(|(_, rel)| {
        let base = rel.rsplit('/').next().unwrap_or_default();
        base != LOCK_FILE && !base.ends_with(".tmp")
    });
    files.sort_by(|a, b| a.1.cmp(&b.1));
    let topic_files = files.iter().filter(|(_, rel)| is_topic_rel(rel)).count();

    let settings = match std::fs::read(settings_path()) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            serde_json::to_vec_pretty(&MemorySettingsFile::default())
                .map_err(|e| format!("生成默认设置失败：{e}"))?
        }
        Err(e) => return Err(format!("读取机制设置失败：{e}")),
    };

    let mut buffer = std::io::Cursor::new(Vec::<u8>::new());
    {
        let mut writer = zip::ZipWriter::new(&mut buffer);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (abs, rel) in &files {
            zip_err(
                writer.start_file(format!("{MEMORY_DIR}/{rel}"), options),
                "写入导出包",
            )?;
            let bytes = std::fs::read(abs).map_err(|e| format!("读取记忆文件失败：{e}"))?;
            std::io::Write::write_all(&mut writer, &bytes)
                .map_err(|e| format!("写入导出包失败：{e}"))?;
        }
        zip_err(writer.start_file(SETTINGS_ENTRY, options), "写入导出包")?;
        std::io::Write::write_all(&mut writer, &settings)
            .map_err(|e| format!("写入导出包失败：{e}"))?;
        zip_err(writer.finish(), "完成导出包")?;
    }
    crate::util::atomic_write(path, buffer.get_ref())
        .map_err(|e| format!("写入导出文件失败：{e}"))?;
    Ok(ExportSummary {
        path: path.to_string_lossy().to_string(),
        memory_files: files.len(),
        topic_files,
        had_memory_dir,
    })
}

/// 递归收集目录下的文件：`(绝对路径, 以 / 分隔的相对路径)`。目录不存在 → 空。
fn collect_files(dir: &Path, prefix: &str, out: &mut Vec<(PathBuf, String)>) -> Result<(), String> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("读取记忆目录失败：{e}")),
    };
    for entry in entries {
        let entry = entry.map_err(|e| format!("读取记忆目录失败：{e}"))?;
        let name = entry.file_name().to_string_lossy().to_string();
        let rel = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        // 用 symlink_metadata：目录联接点 / 符号链接不跟随，按条目本身处理。
        let kind = entry
            .file_type()
            .map_err(|e| format!("读取记忆目录失败：{e}"))?;
        if kind.is_dir() {
            collect_files(&entry.path(), &rel, out)?;
        } else {
            out.push((entry.path(), rel));
        }
    }
    Ok(())
}

fn zip_err<T>(result: zip::result::ZipResult<T>, what: &str) -> Result<T, String> {
    result.map_err(|e| format!("{what}失败：{e}"))
}

// ---------------------------------------------------------------------------
// 读包
// ---------------------------------------------------------------------------

/// zip 包里解析出的内容。
#[derive(Default)]
struct ArchiveBundle {
    /// 主题文件：(归一后的文件名, 原始字节)。按文件名排序；同名（不分大小写）只留一份。
    topics: Vec<(String, Vec<u8>)>,
    /// 包里 overview.md 的概览行。
    rows: Vec<Row>,
    /// `memory-settings.json` 的原始字节。
    settings: Option<Vec<u8>>,
    /// `memory/` 下除主题文件与 overview.md 之外的文件：(相对路径, 字节)——
    /// instructions.md、instructions.history.json 及用户自己放进去的其他文件。
    extras: Vec<(String, Vec<u8>)>,
}

fn is_topic_rel(rel: &str) -> bool {
    !rel.contains('/')
        && rel
            .rsplit_once('.')
            .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("md"))
        && !rel.eq_ignore_ascii_case(super::OVERVIEW_FILE)
        && !rel.eq_ignore_ascii_case(INSTRUCTIONS_FILE)
}

/// 读入并校验整个包（防 zip-slip、限条目数与解压量）。任何可疑之处整体拒绝——
/// 调用方（预览 / 应用）在读包阶段不会写任何东西。
fn read_bundle(path: &Path) -> Result<ArchiveBundle, String> {
    let file = std::fs::File::open(path).map_err(|e| format!("打不开导入包：{e}"))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| format!("导入包不是有效的 zip 文件：{e}"))?;
    if archive.len() > MAX_ENTRIES {
        return Err(format!(
            "导入包里的文件太多（{} 个，上限 {MAX_ENTRIES} 个）",
            archive.len()
        ));
    }
    let mut bundle = ArchiveBundle::default();
    let mut total: u64 = 0;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|e| format!("导入包损坏：{e}"))?;
        if entry.is_dir() || entry.is_symlink() {
            continue;
        }
        let name = entry.name().to_string();
        // zip-slip 防护：只认「纯相对路径」的条目——绝对路径、盘符、`..`、反斜杠
        // 一律拒绝（enclosed_name 已挡掉前三种里的绝大部分，这里再卡一道）。
        let rel = entry
            .enclosed_name()
            .filter(|p| p.components().all(|c| matches!(c, Component::Normal(_))))
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .filter(|p| !p.is_empty())
            .ok_or_else(|| format!("导入包里有可疑路径，已拒绝：{name}"))?;
        let bytes = read_entry(&mut entry, &name)?;
        total += bytes.len() as u64;
        if total > MAX_TOTAL_BYTES {
            return Err(format!(
                "导入包解压后超过上限（{} MB）",
                MAX_TOTAL_BYTES / (1024 * 1024)
            ));
        }
        if rel.eq_ignore_ascii_case(SETTINGS_ENTRY) {
            bundle.settings = Some(bytes);
            continue;
        }
        let Some(inner) = rel
            .strip_prefix(MEMORY_DIR)
            .and_then(|rest| rest.strip_prefix('/'))
        else {
            // 包根下不认识的条目（压缩工具附带的说明文件等）：忽略。
            continue;
        };
        if inner.is_empty() {
            continue;
        }
        if inner.eq_ignore_ascii_case(super::OVERVIEW_FILE) && !inner.contains('/') {
            bundle.rows = parse_overview(&String::from_utf8_lossy(&bytes));
        } else if is_topic_rel(inner) {
            let name = super::validate_file_name(inner)
                .map_err(|e| format!("导入包里有不合法的记忆文件名（{inner}）：{e}"))?;
            upsert_topic(&mut bundle.topics, name, bytes);
        } else {
            bundle.extras.push((inner.to_string(), bytes));
        }
    }
    // 与 list() 同一排序口径：先按折叠后的文件名，再按原名。
    bundle
        .topics
        .sort_by(|a, b| fold(&a.0).cmp(&fold(&b.0)).then_with(|| a.0.cmp(&b.0)));
    Ok(bundle)
}

/// 读一个条目的全部字节，超过单条目上限即拒绝（声明的解压后大小不可信，按实际
/// 读到的量算）。
fn read_entry<R: Read>(entry: &mut R, name: &str) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    entry
        .take(MAX_ENTRY_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读取导入包里的 {name} 失败：{e}"))?;
    if bytes.len() as u64 > MAX_ENTRY_BYTES {
        return Err(format!("导入包里的 {name} 超过单文件上限"));
    }
    Ok(bytes)
}

/// 同名（不分大小写）只留一份：后读到的覆盖先读到的，位置不动。
fn upsert_topic(topics: &mut Vec<(String, Vec<u8>)>, name: String, bytes: Vec<u8>) {
    match topics
        .iter_mut()
        .find(|(existing, _)| same_name(existing, &name))
    {
        Some(slot) => {
            slot.1 = bytes;
        }
        None => topics.push((name, bytes)),
    }
}

/// 包里某一行的摘要：优先取包里概览行的摘要，没有这一行或摘要为空则取正文首个
/// 非空行（与对账自动补行同一规则）。
fn summary_of(bundle: &ArchiveBundle, name: &str, bytes: &[u8]) -> String {
    let from_row = bundle
        .rows
        .iter()
        .find(|row| same_name(&row.file, name))
        .map(|row| row.summary.trim().to_string())
        .filter(|summary| !summary.is_empty());
    let (_, _, body) = parse_topic(&String::from_utf8_lossy(bytes), MemoryScope::Global, 0);
    from_row
        .or_else(|| first_line_summary(&body, AUTO_SUMMARY_CHARS))
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// 导入预览
// ---------------------------------------------------------------------------

/// 导入预览：列出包里的主题文件、哪些与本地全局层同名、有没有设置 / 指令。
/// 只读，不写任何东西。
pub fn preview_archive(path: &Path) -> Result<ImportPreview, String> {
    let bundle = read_bundle(path)?;
    let existing: Vec<String> = list(&MemoryLayer::global())?
        .into_iter()
        .filter(|entry| !entry.missing_file)
        .map(|entry| entry.file)
        .collect();
    let files: Vec<ImportPreviewFile> = bundle
        .topics
        .iter()
        .map(|(name, bytes)| ImportPreviewFile {
            file: name.clone(),
            summary: summary_of(&bundle, name, bytes),
            conflict: existing.iter().any(|local| same_name(local, name)),
        })
        .collect();
    let conflicts = files.iter().filter(|file| file.conflict).count();
    Ok(ImportPreview {
        files,
        conflicts,
        has_settings: bundle.settings.is_some(),
        has_instructions: bundle
            .extras
            .iter()
            .any(|(rel, _)| rel.eq_ignore_ascii_case(INSTRUCTIONS_FILE)),
    })
}

// ---------------------------------------------------------------------------
// 导入应用
// ---------------------------------------------------------------------------

/// 导入应用。`mode` = [`MODE_OVERWRITE`] | [`MODE_MERGE`]；`keep_existing` 只在
/// 合并模式有意义（保留本地版本的冲突文件名清单，来自预览）。
pub fn import_archive(
    path: &Path,
    mode: &str,
    keep_existing: &[String],
) -> Result<ImportResult, String> {
    let bundle = read_bundle(path)?;
    match mode {
        MODE_OVERWRITE => import_overwrite(bundle),
        MODE_MERGE => import_merge(bundle, keep_existing),
        other => Err(format!(
            "不认识的导入方式：{other}（应为 {MODE_OVERWRITE} 或 {MODE_MERGE}）"
        )),
    }
}

/// 覆盖导入：旧 `memory/` 目录与设置文件挪进备份目录 → 落新内容；落盘中途
/// 失败把备份挪回去。最后对一次账。
fn import_overwrite(bundle: ArchiveBundle) -> Result<ImportResult, String> {
    let imported = overwrite_swap(&bundle)?;
    // 对账放在进程内互斥量**之外**：`check` 自己会取同一把锁，在持锁期间调它
    // 就是自我死锁（std Mutex 不可重入）。目录换过的瞬间别的进程（如
    // jishu-cli memo）若恰好往新目录里写了文件，其概览行可能被导入的概览盖掉
    // ——对一次账把行补回来（只补不删）；对账失败不影响导入结果。
    if let Err(e) = super::check(&MemoryLayer::global()) {
        log::warn!("[memory-import] 导入后对账失败（不影响导入结果）：{e}");
    }
    Ok(ImportResult {
        imported,
        skipped: 0,
    })
}

/// 备份 → 落新内容 → （失败）回滚，全程持进程内互斥量；返回写入的主题文件数。
fn overwrite_swap(bundle: &ArchiveBundle) -> Result<usize, String> {
    let _process = process_lock();
    let hub = crate::agent::manifest::hub_home();
    let memory_dir = MemoryLayer::global().root()?;
    let settings = settings_path();
    let had_memory_dir = memory_dir.exists();
    let had_settings = settings.exists();

    let mut backup: Option<PathBuf> = None;
    if had_memory_dir || had_settings {
        let backup_dir = backup_dir_for(&hub);
        std::fs::create_dir_all(&backup_dir).map_err(|e| format!("创建备份目录失败：{e}"))?;
        if had_memory_dir {
            std::fs::rename(&memory_dir, backup_dir.join(MEMORY_DIR))
                .map_err(|e| format!("备份原记忆目录失败：{e}"))?;
        }
        if had_settings {
            std::fs::rename(&settings, backup_dir.join(SETTINGS_ENTRY))
                .map_err(|e| format!("备份原设置文件失败：{e}"))?;
        }
        backup = Some(backup_dir);
    }

    if let Err(e) = install_bundle(bundle) {
        return match backup {
            Some(backup_dir) => match rollback_overwrite(&backup_dir, had_memory_dir, had_settings)
            {
                Ok(()) => Err(format!("{e}（已恢复为导入前的内容）")),
                Err(rollback) => Err(format!(
                    "{e}，且恢复未完成（{rollback}）；导入前的内容在备份目录 {}",
                    backup_dir.display()
                )),
            },
            None => Err(e),
        };
    }
    Ok(bundle.topics.len())
}

/// 空目录 `memory/` + 主题文件 + 概览 + 其余文件 + 设置，全部原子写。调用方已持
/// 进程内互斥量——这里不得再调 `check` / `add` 等自己取锁的入口。
fn install_bundle(bundle: &ArchiveBundle) -> Result<(), String> {
    let root = MemoryLayer::global().root()?;
    std::fs::create_dir_all(&root).map_err(|e| format!("创建记忆目录失败：{e}"))?;
    for (name, bytes) in &bundle.topics {
        crate::util::atomic_write(&topic_path(&root, name), bytes)
            .map_err(|e| format!("写入记忆文件失败：{e}"))?;
    }
    crate::util::atomic_write(
        &overview_path(&root),
        render_overview(&bundle.rows).as_bytes(),
    )
    .map_err(|e| format!("写入概览失败：{e}"))?;
    for (rel, bytes) in &bundle.extras {
        let target = root.join(rel);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建记忆目录失败：{e}"))?;
        }
        crate::util::atomic_write(&target, bytes)
            .map_err(|e| format!("写入记忆目录下的文件失败：{e}"))?;
    }
    if let Some(bytes) = &bundle.settings {
        crate::util::atomic_write(&settings_path(), bytes)
            .map_err(|e| format!("写入机制设置失败：{e}"))?;
    }
    Ok(())
}

/// 覆盖导入失败时的恢复：清掉刚装进去的，把备份挪回原位；备份目录空了才删。
fn rollback_overwrite(
    backup_dir: &Path,
    had_memory_dir: bool,
    had_settings: bool,
) -> Result<(), String> {
    let memory_dir = MemoryLayer::global().root()?;
    let settings = settings_path();
    if memory_dir.exists() {
        // 刚装进去的那份记忆清掉：只走 safe_delete（根 = 记忆根的上一级，去向回收站——回滚也不把用户的
        // 记忆目录直接永久删，备份挂回去之前它在回收站里）
        let roots = [memory_dir
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| memory_dir.clone())];
        crate::safe_delete::remove_under(
            &memory_dir,
            &roots,
            crate::safe_delete::DeleteOrigin::system("覆盖导入回滚"),
        )
        .map_err(|e| format!("清除未完成的导入失败：{e}"))?;
    }
    if settings.exists() {
        std::fs::remove_file(&settings).map_err(|e| format!("清除未完成的导入失败：{e}"))?;
    }
    if had_memory_dir {
        std::fs::rename(backup_dir.join(MEMORY_DIR), &memory_dir)
            .map_err(|e| format!("恢复原记忆目录失败：{e}"))?;
    }
    if had_settings {
        std::fs::rename(backup_dir.join(SETTINGS_ENTRY), &settings)
            .map_err(|e| format!("恢复原设置文件失败：{e}"))?;
    }
    let _ = std::fs::remove_dir(backup_dir);
    Ok(())
}

/// 不与其他备份撞名的目录：`memory.bak-<时间戳>`，同一秒内第二次起加 `-2`、`-3`…
fn backup_dir_for(hub: &Path) -> PathBuf {
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
    let mut counter = 1;
    loop {
        let name = match counter {
            1 => format!("{BACKUP_PREFIX}{stamp}"),
            n => format!("{BACKUP_PREFIX}{stamp}-{n}"),
        };
        let candidate = hub.join(name);
        if !candidate.exists() {
            return candidate;
        }
        counter += 1;
    }
}

/// 合并导入：包里的主题文件逐个写入全局层（本地没有 → 新增；同名 → 覆盖，
/// `keep_existing` 点名的保留本地版本）。文件字节原样落盘，概览行用包里那一行
/// （没有则正文首行作摘要），原位替换或追加在末尾——与 `add` 同一规则、同一把锁。
fn import_merge(bundle: ArchiveBundle, keep_existing: &[String]) -> Result<ImportResult, String> {
    let layer = MemoryLayer::global();
    let root = layer.root()?;
    let _process = process_lock();
    let _layer_lock = LayerLock::acquire(&root)?;
    let mut rows = read_rows(&root)?;
    let mut imported = 0;
    let mut skipped = 0;
    for (name, bytes) in &bundle.topics {
        // 大小写以磁盘为准（与 add / update 同一口径）。
        let on_disk = on_disk_name(&root, name).unwrap_or_else(|| name.clone());
        let exists = topic_path(&root, &on_disk).is_file();
        if exists
            && keep_existing
                .iter()
                .any(|keep| same_name(keep.trim(), name))
        {
            skipped += 1;
            continue;
        }
        let summary = summary_of(&bundle, name, bytes);
        let row = Row {
            file: on_disk.clone(),
            summary,
            tags: bundle
                .rows
                .iter()
                .find(|row| same_name(&row.file, name))
                .map(|row| row.tags.clone())
                .unwrap_or_default(),
        };
        match find_row(&rows, &on_disk) {
            Some(index) => rows[index] = row,
            None => rows.push(row),
        }
        PairTx::new(
            &root,
            topic_path(&root, &on_disk),
            Some(bytes.clone()),
            render_overview(&rows),
        )
        .commit()?;
        imported += 1;
    }
    Ok(ImportResult { imported, skipped })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试隔离（与 session_models 同模式）：持进程级 env 锁 + 把 JISHU_HUB_HOME
    /// 指到一次性临时目录；guard 析构时恢复原值。字段顺序即析构顺序。
    struct HubHome {
        _dir: tempfile::TempDir,
        prev: Option<std::ffi::OsString>,
        _lock: std::sync::MutexGuard<'static, ()>,
    }

    impl HubHome {
        fn new() -> Self {
            let lock = crate::agent::manifest::env_test_lock()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let dir = tempfile::tempdir().unwrap();
            let prev = std::env::var_os("JISHU_HUB_HOME");
            std::env::set_var("JISHU_HUB_HOME", dir.path());
            HubHome {
                _dir: dir,
                prev,
                _lock: lock,
            }
        }

        fn hub(&self) -> &Path {
            self._dir.path()
        }
    }

    impl Drop for HubHome {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => std::env::set_var("JISHU_HUB_HOME", v),
                None => std::env::remove_var("JISHU_HUB_HOME"),
            }
        }
    }

    fn add(file: &str, summary: &str, tags: &[&str], content: &str, origin: Option<&str>) {
        super::super::add(
            &MemoryLayer::global(),
            &super::super::AddRequest {
                file: file.into(),
                summary: summary.into(),
                tags: tags.iter().map(|t| t.to_string()).collect(),
                content: content.into(),
                source: "agent".into(),
                origin_session_id: Some("s-origin".into()),
                origin_message_id: origin.map(str::to_string),
                force: false,
            },
        )
        .unwrap();
    }

    fn read_global(file: &str) -> super::super::MemoryFile {
        super::super::read(&MemoryLayer::global(), file).unwrap()
    }

    fn global_root() -> PathBuf {
        MemoryLayer::global().root().unwrap()
    }

    fn overview_text() -> String {
        std::fs::read_to_string(overview_path(&global_root())).unwrap()
    }

    fn backup_dirs(hub: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(hub)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with(BACKUP_PREFIX))
            .collect();
        names.sort();
        names
    }

    /// 手工造一个导入包（模拟「另一台机器导出的 zip」）。
    fn write_zip(path: &Path, entries: &[(&str, &str)]) {
        let mut writer = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        let options: zip::write::SimpleFileOptions = Default::default();
        for (name, body) in entries {
            writer.start_file(*name, options).unwrap();
            std::io::Write::write_all(&mut writer, body.as_bytes()).unwrap();
        }
        writer.finish().unwrap();
    }

    const ZIP_A: &[(&str, &str)] = &[
        (
            "memory/a.md",
            "---\ntier: formal\nhit_count: 0\nscope: global\nsource: cli\ncreated_at: 11\nupdated_at: 22\n---\n\n包里的甲\n",
        ),
        ("memory/new.md", "包里新增的\n第二行\n"),
        (
            "memory/overview.md",
            "# 记忆概览\n\n| 文件 | 内容 | 标签 |\n| --- | --- | --- |\n| a.md | 包里的甲摘要 | 包标签 |\n| new.md | 包里的新增摘要 |  |\n",
        ),
        ("memory/instructions.md", "包里的指令\n"),
        (
            "memory-settings.json",
            r#"{"settings":{"inject_mode":"first_only","inject_threshold_percent":70,"pinned_budget_tokens":1000,"instructions_enabled":false},"inject_log":[]}"#,
        ),
    ];

    // ── 导出 → 清空 → 覆盖导入 ──

    /// 导出→清空→导入（覆盖）：记忆文件字节不变（创建时间、来源都在）、概览、
    /// 指令、指令历史、机制设置全部回来。
    #[test]
    fn export_wipe_import_overwrite_restores_everything() {
        let _home = HubHome::new();
        add(
            "画像.md",
            "独立开发者",
            &["偏好", "技术"],
            "偏好 Rust",
            Some("s1#7"),
        );
        add(
            "客户信息.md",
            "主要客户张总",
            &["事实"],
            "张总 138xxxx",
            None,
        );
        crate::memory_settings::instruction_write("第一版指令").unwrap();
        crate::memory_settings::instruction_write("第二版指令").unwrap();
        crate::memory_settings::update_settings(|s| {
            s.inject_threshold_percent = 30;
            s.pinned_budget_tokens = 2500;
            s.instructions_enabled = false;
        })
        .unwrap();

        let before_overview = overview_text();
        let before_a = std::fs::read(global_root().join("画像.md")).unwrap();
        let zip_path = _home.hub().join("导出.zip");
        let summary = export_archive(&zip_path).unwrap();
        assert_eq!((summary.memory_files, summary.topic_files), (5, 2));
        assert!(summary.had_memory_dir);
        assert!(zip_path.is_file());
        assert_eq!(summary.path, zip_path.to_string_lossy());
        // 锁文件、临时文件不进包
        let mut archive = zip::ZipArchive::new(std::fs::File::open(&zip_path).unwrap()).unwrap();
        let mut names: Vec<String> = (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().name().to_string())
            .collect();
        names.sort();
        assert_eq!(
            names,
            [
                "memory-settings.json",
                "memory/instructions.history.json",
                "memory/instructions.md",
                "memory/overview.md",
                "memory/客户信息.md",
                "memory/画像.md",
            ]
        );

        // 清空全部
        std::fs::remove_dir_all(global_root()).unwrap();
        std::fs::remove_file(settings_path()).unwrap();
        assert!(list(&MemoryLayer::global()).unwrap().is_empty());

        // 预览：两条（按文件名排序）、无冲突、带设置与指令
        let preview = preview_archive(&zip_path).unwrap();
        assert_eq!(preview.conflicts, 0);
        assert_eq!(
            preview
                .files
                .iter()
                .map(|f| f.file.as_str())
                .collect::<Vec<_>>(),
            ["客户信息.md", "画像.md"]
        );
        assert_eq!(preview.files[0].summary, "主要客户张总");
        assert!(preview.has_settings && preview.has_instructions);

        // 覆盖导入
        let result = import_archive(&zip_path, MODE_OVERWRITE, &[]).unwrap();
        assert_eq!(
            result,
            ImportResult {
                imported: 2,
                skipped: 0
            }
        );
        assert_eq!(overview_text(), before_overview);
        assert_eq!(
            std::fs::read(global_root().join("画像.md")).unwrap(),
            before_a
        );
        let profile = read_global("画像.md");
        assert_eq!(profile.entry.tags, ["偏好", "技术"]);
        assert_eq!(profile.entry.meta.source, "agent");
        assert_eq!(
            profile.entry.meta.origin_message_id.as_deref(),
            Some("s1#7")
        );
        assert_eq!(
            crate::memory_settings::instruction_read().unwrap(),
            "第二版指令"
        );
        assert_eq!(
            crate::memory_settings::instruction_history().unwrap()[0].content,
            "第一版指令"
        );
        let settings = crate::memory_settings::load().unwrap().settings;
        assert_eq!(
            (
                settings.inject_threshold_percent,
                settings.pinned_budget_tokens,
                settings.instructions_enabled
            ),
            (30, 2500, false)
        );
        // 原来什么都没有：不留空备份目录
        assert!(backup_dirs(_home.hub()).is_empty());
    }

    /// 覆盖导入到已有数据上：旧 memory/ 目录与设置文件进 `memory.bak-<时间戳>/`，
    /// 备份不自动删；备份里的内容就是导入前的那一份。
    #[test]
    fn overwrite_import_keeps_previous_data_in_backup() {
        let _home = HubHome::new();
        add("旧记忆.md", "导入前的", &[], "导入前的正文", None);
        crate::memory_settings::update_settings(|s| s.inject_threshold_percent = 60).unwrap();
        let zip_path = _home.hub().join("包.zip");
        write_zip(&zip_path, ZIP_A);

        let result = import_archive(&zip_path, MODE_OVERWRITE, &[]).unwrap();
        assert_eq!(
            result,
            ImportResult {
                imported: 2,
                skipped: 0
            }
        );

        let names = backup_dirs(_home.hub());
        assert_eq!(names.len(), 1, "{names:?}");
        let backup = _home.hub().join(&names[0]);
        assert!(backup.join("memory").join("旧记忆.md").is_file());
        assert!(backup.join("memory").join("overview.md").is_file());
        assert!(backup.join(SETTINGS_ENTRY).is_file());
        // 新内容就位，旧记忆不在新目录里
        let files: Vec<String> = list(&MemoryLayer::global())
            .unwrap()
            .into_iter()
            .map(|e| e.file)
            .collect();
        assert_eq!(files, ["a.md", "new.md"]);
        assert!(!global_root().join("旧记忆.md").exists());
        assert_eq!(
            crate::memory_settings::load()
                .unwrap()
                .settings
                .inject_threshold_percent,
            70
        );
        assert_eq!(
            crate::memory_settings::instruction_read().unwrap(),
            "包里的指令"
        );

        // 再导入一次：又多一份备份，上一份还在
        import_archive(&zip_path, MODE_OVERWRITE, &[]).unwrap();
        let names = backup_dirs(_home.hub());
        assert_eq!(names.len(), 2, "{names:?}");
    }

    // ── 合并导入 ──

    /// 合并：本地没有的直接写入；冲突文件点名保留的留本地版本，没点名的用包里的
    /// 覆盖（字节原样）；概览行原位更新不重复；设置与指令在合并模式不动。
    #[test]
    fn merge_imports_new_files_and_respects_keep_existing() {
        let _home = HubHome::new();
        add("a.md", "本地的甲摘要", &["本地标签"], "本地的甲正文", None);
        add("local.md", "只在本地", &[], "本地正文", None);
        crate::memory_settings::update_settings(|s| s.inject_threshold_percent = 10).unwrap();
        let zip_path = _home.hub().join("包.zip");
        write_zip(&zip_path, ZIP_A);

        // 预览：a.md 冲突，new.md 不冲突；摘要取自包里的概览行
        let preview = preview_archive(&zip_path).unwrap();
        assert_eq!(preview.conflicts, 1);
        assert_eq!(
            preview
                .files
                .iter()
                .map(|f| (f.file.as_str(), f.conflict))
                .collect::<Vec<_>>(),
            [("a.md", true), ("new.md", false)]
        );
        assert_eq!(preview.files[0].summary, "包里的甲摘要");

        // 合并，保留本地 a.md
        let result = import_archive(&zip_path, MODE_MERGE, &["a.md".to_string()]).unwrap();
        assert_eq!(
            result,
            ImportResult {
                imported: 1,
                skipped: 1
            }
        );
        assert_eq!(read_global("a.md").content, "本地的甲正文");
        assert_eq!(read_global("a.md").entry.tags, ["本地标签"]);
        let new = read_global("new.md");
        assert_eq!(new.content, "包里新增的\n第二行");
        assert_eq!(
            (new.entry.summary.clone(), new.entry.tags.clone()),
            ("包里的新增摘要".to_string(), Vec::<String>::new())
        );
        assert!(!new.entry.missing_row);
        let rows: Vec<String> = overview_text()
            .lines()
            .skip(4)
            .map(str::to_string)
            .collect();
        assert_eq!(
            rows,
            [
                "| a.md | 本地的甲摘要 | 本地标签 |",
                "| local.md | 只在本地 |  |",
                "| new.md | 包里的新增摘要 |  |",
            ]
        );
        assert_eq!(
            crate::memory_settings::load()
                .unwrap()
                .settings
                .inject_threshold_percent,
            10,
            "合并模式不动设置"
        );
        assert_eq!(
            crate::memory_settings::instruction_read().unwrap(),
            "",
            "合并模式不动指令"
        );

        // 再合并，a.md 不保留 → 用包里的版本覆盖（字节原样），概览行原位更新
        let result = import_archive(&zip_path, MODE_MERGE, &[]).unwrap();
        assert_eq!(
            result,
            ImportResult {
                imported: 2,
                skipped: 0
            }
        );
        let a = read_global("a.md");
        assert_eq!(a.content, "包里的甲");
        assert_eq!(
            (a.entry.summary.clone(), a.entry.tags.clone()),
            ("包里的甲摘要".to_string(), vec!["包标签".to_string()])
        );
        assert_eq!(
            (
                a.entry.meta.created_at,
                a.entry.meta.updated_at,
                a.entry.meta.source.as_str()
            ),
            (11, 22, "cli")
        );
        let rows: Vec<String> = overview_text()
            .lines()
            .skip(4)
            .map(str::to_string)
            .collect();
        assert_eq!(rows.len(), 3, "不留重复行：{rows:?}");
        assert_eq!(rows[0], "| a.md | 包里的甲摘要 | 包标签 |");
        assert_eq!(list(&MemoryLayer::global()).unwrap().len(), 3);
        assert!(!global_root().join(LOCK_FILE).exists(), "锁已释放");
    }

    /// 包里没有概览行、也没有 frontmatter 的手写文件：合并后概览行按正文首行补上。
    #[test]
    fn merge_adds_overview_row_for_files_without_one() {
        let _home = HubHome::new();
        let zip_path = _home.hub().join("手写.zip");
        write_zip(
            &zip_path,
            &[
                ("memory/手写.md", "\n\n  首行即摘要  \n第二行\n"),
                (
                    "memory/overview.md",
                    "# 记忆概览\n\n| 文件 | 内容 | 标签 |\n| --- | --- | --- |\n",
                ),
            ],
        );
        let result = import_archive(&zip_path, MODE_MERGE, &[]).unwrap();
        assert_eq!(
            result,
            ImportResult {
                imported: 1,
                skipped: 0
            }
        );
        let file = read_global("手写.md");
        // 文件字节原样落盘：没有 frontmatter 的手写文件整篇是正文（只去尾部空白，
        // 与存储层读手写文件的既有行为一致）
        assert_eq!(file.content, "\n\n  首行即摘要  \n第二行");
        assert_eq!(file.entry.summary, "首行即摘要");
        assert!(!file.entry.missing_row);
    }

    // ── 拒绝可疑的包 ──

    /// zip-slip 条目、不是 zip、不合法的记忆文件名、不认识的导入方式：整体拒绝，
    /// 本地数据一个字节不动。
    #[test]
    fn suspicious_archives_are_rejected_without_writing() {
        let _home = HubHome::new();
        add("a.md", "本地", &[], "本地正文", None);
        let before = overview_text();
        let hub = _home.hub();

        let slip = hub.join("slip.zip");
        write_zip(&slip, &[("../escape.md", "evil"), ("memory/ok.md", "x")]);
        let err = import_archive(&slip, MODE_OVERWRITE, &[]).unwrap_err();
        assert!(err.contains("可疑路径"), "{err}");
        assert!(!hub.join("escape.md").exists());
        assert!(preview_archive(&slip).is_err());

        let absolute = hub.join("abs.zip");
        write_zip(&absolute, &[("/memory/abs.md", "x")]);
        assert!(import_archive(&absolute, MODE_MERGE, &[]).is_err());

        let not_zip = hub.join("not.zip");
        std::fs::write(&not_zip, "这只是一个文本文件").unwrap();
        assert!(preview_archive(&not_zip)
            .unwrap_err()
            .contains("不是有效的 zip"));
        assert!(preview_archive(&hub.join("不存在.zip"))
            .unwrap_err()
            .contains("打不开导入包"));

        let bad_name = hub.join("bad-name.zip");
        write_zip(&bad_name, &[("memory/CON.md", "x")]);
        let err = import_archive(&bad_name, MODE_MERGE, &[]).unwrap_err();
        assert!(err.contains("不合法的记忆文件名"), "{err}");

        let ok = hub.join("ok.zip");
        write_zip(&ok, ZIP_A);
        let err = import_archive(&ok, "replace-everything", &[]).unwrap_err();
        assert!(err.contains("不认识的导入方式"), "{err}");

        // 全部被拒之后：本地照旧
        assert_eq!(overview_text(), before);
        assert_eq!(read_global("a.md").content, "本地正文");
        assert_eq!(list(&MemoryLayer::global()).unwrap().len(), 1);
    }

    /// 从没建过记忆的新环境也能导出：包里只有默认设置；导入这个包把已有数据
    /// 换成空层（预览里看得见是空的）。
    #[test]
    fn export_without_memory_dir_yields_settings_only() {
        let fresh = tempfile::tempdir().unwrap();
        let zip_path = fresh.path().join("空.zip");
        {
            let _home = HubHome::new();
            let summary = export_archive(&zip_path).unwrap();
            assert!(!summary.had_memory_dir);
            assert_eq!((summary.memory_files, summary.topic_files), (0, 0));
            let preview = preview_archive(&zip_path).unwrap();
            assert!(preview.files.is_empty() && preview.conflicts == 0);
            assert!(preview.has_settings && !preview.has_instructions);
            // 包里的设置文件是默认设置（本地从未保存过）
            let raw: serde_json::Value =
                serde_json::from_str(&String::from_utf8_lossy(&read_settings_entry(&zip_path)))
                    .unwrap();
            assert_eq!(raw["settings"]["inject_mode"], "threshold");
            assert_eq!(raw["settings"]["inject_threshold_percent"], 50);
            assert_eq!(raw["inject_log"].as_array().unwrap().len(), 0);
        }
        let _home = HubHome::new();
        add("旧.md", "旧", &[], "旧正文", None);
        let result = import_archive(&zip_path, MODE_OVERWRITE, &[]).unwrap();
        assert_eq!(
            result,
            ImportResult {
                imported: 0,
                skipped: 0
            }
        );
        assert!(list(&MemoryLayer::global()).unwrap().is_empty());
        // 旧内容在备份里
        let names = backup_dirs(_home.hub());
        assert_eq!(names.len(), 1);
        assert!(_home
            .hub()
            .join(&names[0])
            .join("memory")
            .join("旧.md")
            .is_file());
    }

    fn read_settings_entry(zip_path: &Path) -> Vec<u8> {
        let mut archive = zip::ZipArchive::new(std::fs::File::open(zip_path).unwrap()).unwrap();
        let mut bytes = Vec::new();
        archive
            .by_name(SETTINGS_ENTRY)
            .unwrap()
            .read_to_end(&mut bytes)
            .unwrap();
        bytes
    }
}
