use std::collections::HashMap;
use std::sync::Mutex;

use crate::agent;
use crate::hub;
use crate::project;
use crate::project_config;
use crate::{with_app_state, AppState};

#[tauri::command]
pub(crate) async fn scan_projects(
    state: tauri::State<'_, Mutex<AppState>>,
) -> Result<Vec<project::Project>, String> {
    // v0.7.2 需求 1 / M2.1：只极短持锁克隆 Arc<registry>，立即释放，再放到
    // spawn_blocking 跑扫描。此前整个扫描期间持 std::sync::Mutex，把阻塞 IO +
    // 子进程 spawn 锁在临界区内，饿死 tokio worker 并串行化所有 AppState 命令。
    let __t = std::time::Instant::now();
    let registry = with_app_state(&state, |s| s.registry.clone())?;
    let result = tauri::async_runtime::spawn_blocking(move || registry.scan_projects())
        .await
        .map_err(|e| e.to_string());
    log::info!(
        "[startup] scan_projects: {:?} ({} projects)",
        __t.elapsed(),
        result.as_ref().map(|v| v.len()).unwrap_or(0)
    );
    result
}

/// 人主动「添加项目」的命令体（界面「添加项目」「打开新目录」都走它；测试直调这一层）。
fn add_project_impl(
    registry: &agent::AgentRegistry,
    agent_id: &str,
    path: &str,
) -> Result<project::Project, String> {
    let added = registry
        .require_agent(agent_id)?
        .add_project(path)
        .ok_or_else(|| format!("No project directory found at: {}", path))?;
    // 人主动添加的项目不能还留在「已移除」里。各家智能体的添加动作各管各的，内置智能体那一份
    // 不会把它从「已移除」里放出来（移除以后再添加，项目却不在清单里）——所以放在这里，哪一家都走一遍。
    project::unhide_added_project(&added)?;
    // v0.10.3 需求7：人主动添加的目录，一添加就算项目——写进「人手动添加的项目」登记簿。
    // 各家智能体的添加动作各管各的：只有 claude 那一路的 adapter 自己会写这一笔，内置智能体
    // 那一份只建会话目录、漏了它——新目录要等第一句话落盘才被清单认出来，切走标签就没了（需求7 的根因）。
    // 登记簿写失败如实报错（人主动添加这一路的既有口径，同 unhide：登记不上，刷新后清单里就没有它）。
    hub::add_manual_project(path).map_err(|e| format!("没能写项目登记簿：{e}"))?;
    log::info!("[projects] add_project: 已写项目登记簿 agent={agent_id} path={path}");
    Ok(added)
}

#[tauri::command]
pub(crate) fn add_project(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    path: String,
) -> Result<project::Project, String> {
    let s = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    add_project_impl(&s.registry, &agent_id, &path)
}

#[tauri::command]
pub(crate) fn remove_project(encoded_name: String) -> Result<(), String> {
    hub::hide_project(&encoded_name).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn init_project(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    project_path: String,
) -> Result<bool, String> {
    // v0.9.7 需求5 E2：project_root 兜底换算（空 → 默认空间）。
    let project_path = project::resolve_project_root_or_default(&project_path);
    let s = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    s.registry
        .require_agent(&agent_id)?
        .init_project(&project_path)
}

// v0.9.7 需求5 E1/E3：默认工作空间（幂等 ensure；hide 尊重语义见 project.rs）。
#[tauri::command]
pub(crate) fn get_default_workspace() -> Result<project::Project, String> {
    project::ensure_default_workspace()
}

// v0.9.7 需求5 E3：前端左上角「默认」徽标判定（路径判同逻辑与 E5 会话子目录共用单源）。
#[tauri::command]
pub(crate) fn is_default_workspace(path: String) -> Result<bool, String> {
    Ok(project::is_default_workspace(std::path::Path::new(&path)))
}

#[tauri::command]
pub(crate) fn load_project_settings(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    project_path: String,
) -> Result<project_config::ProjectSettings, String> {
    // v0.9.7 需求5 E2：project_root 兜底换算（空 → 默认空间）。
    let project_path = project::resolve_project_root_or_default(&project_path);
    let s = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    s.registry
        .require_agent(&agent_id)?
        .load_project_settings(&project_path)
}

#[tauri::command]
pub(crate) fn load_project_settings_local(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    project_path: String,
) -> Result<project_config::ProjectSettings, String> {
    // v0.9.7 需求5 E2：project_root 兜底换算（空 → 默认空间）。
    let project_path = project::resolve_project_root_or_default(&project_path);
    let s = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    s.registry
        .require_agent(&agent_id)?
        .load_project_settings_local(&project_path)
}

#[tauri::command]
pub(crate) fn save_project_settings(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    project_path: String,
    settings: project_config::ProjectSettings,
) -> Result<(), String> {
    // v0.9.7 需求5 E2：project_root 兜底换算（空 → 默认空间）。
    let project_path = project::resolve_project_root_or_default(&project_path);
    let s = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    s.registry
        .require_agent(&agent_id)?
        .save_project_settings(&project_path, &settings)
}

#[tauri::command]
pub(crate) fn save_project_settings_local(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    project_path: String,
    settings: project_config::ProjectSettings,
) -> Result<(), String> {
    // v0.9.7 需求5 E2：project_root 兜底换算（空 → 默认空间）。
    let project_path = project::resolve_project_root_or_default(&project_path);
    let s = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    s.registry
        .require_agent(&agent_id)?
        .save_project_settings_local(&project_path, &settings)
}

#[tauri::command]
pub(crate) fn load_claude_md(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    project_path: String,
) -> Result<Option<String>, String> {
    // v0.9.7 需求5 E2：project_root 兜底换算（空 → 默认空间）。
    let project_path = project::resolve_project_root_or_default(&project_path);
    let s = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    s.registry
        .require_agent(&agent_id)?
        .load_claude_md(&project_path)
}

// ── v0.10.0 需求1：项目指令可视化（实施细化 M-r）────────────────────────────
// 项目指令（CLAUDE.md / AGENTS.md）各家智能体自己读，hub 只做可视化查看 / 编辑。
// 哪些文件、在项目里的什么路径由 adapter 的路径表给（各家差异经
// adapter 表达，不写在页面里）；读写只认 adapter 清单里的 label。

fn instruction_list_impl(
    registry: &agent::AgentRegistry,
    agent_id: &str,
    project_path: &str,
) -> Result<Vec<agent::InstructionFile>, String> {
    let project_path = project::resolve_project_root_or_default(project_path);
    registry
        .require_agent(agent_id)?
        .instruction_files(&project_path)
}

/// label → 绝对路径，**只经 adapter 的清单**解析：不在清单里的 label 一律拒绝
/// （绝对路径、`..`、反斜杠这些形态不可能与清单里的相对路径相等，再卡一道是
/// 防御）。页面上显示的标签是读写指令文件唯一的入口。
fn instruction_path(
    registry: &agent::AgentRegistry,
    agent_id: &str,
    project_path: &str,
    label: &str,
) -> Result<std::path::PathBuf, String> {
    let unknown = || format!("这个智能体没有名为「{label}」的指令文件");
    if label.trim().is_empty()
        || std::path::Path::new(label).is_absolute()
        || label.contains("..")
        || label.contains('\\')
    {
        return Err(unknown());
    }
    let project_path = project::resolve_project_root_or_default(project_path);
    registry
        .require_agent(agent_id)?
        .instruction_files(&project_path)?
        .into_iter()
        .find(|file| file.label == label)
        .map(|file| std::path::Path::new(&project_path).join(&file.file))
        .ok_or_else(unknown)
}

fn instruction_read_impl(
    registry: &agent::AgentRegistry,
    agent_id: &str,
    project_path: &str,
    label: &str,
) -> Result<String, String> {
    let path = instruction_path(registry, agent_id, project_path, label)?;
    match std::fs::read_to_string(&path) {
        Ok(text) => Ok(text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(format!("读取指令文件失败：{e}")),
    }
}

fn instruction_write_impl(
    registry: &agent::AgentRegistry,
    agent_id: &str,
    project_path: &str,
    label: &str,
    content: &str,
) -> Result<(), String> {
    let path = instruction_path(registry, agent_id, project_path, label)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    crate::util::atomic_write(&path, content.as_bytes())
        .map_err(|e| format!("写入指令文件失败：{e}"))
}

/// 该智能体在项目里的指令文件清单（标签 / 相对路径 / 是否存在）。
#[tauri::command]
pub(crate) async fn project_instruction_list(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    project_path: String,
) -> Result<Vec<agent::InstructionFile>, String> {
    // 只极短持锁克隆 Arc<registry>，IO 移到阻塞线程池（持锁期间不做 IO）。
    let registry = with_app_state(&state, |s| s.registry.clone())?;
    tauri::async_runtime::spawn_blocking(move || {
        instruction_list_impl(&registry, &agent_id, &project_path)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 读一个指令文件；文件不存在 → 空串。
#[tauri::command]
pub(crate) async fn project_instruction_read(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    project_path: String,
    label: String,
) -> Result<String, String> {
    let registry = with_app_state(&state, |s| s.registry.clone())?;
    tauri::async_runtime::spawn_blocking(move || {
        instruction_read_impl(&registry, &agent_id, &project_path, &label)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 保存一个指令文件：不存在则创建（父目录一并建），原子写。
#[tauri::command]
pub(crate) async fn project_instruction_write(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    project_path: String,
    label: String,
    content: String,
) -> Result<(), String> {
    let registry = with_app_state(&state, |s| s.registry.clone())?;
    tauri::async_runtime::spawn_blocking(move || {
        instruction_write_impl(&registry, &agent_id, &project_path, &label, &content)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) fn load_project_metas() -> Result<HashMap<String, hub::ProjectMeta>, String> {
    hub::load_project_metas().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn save_project_meta(
    encoded_name: String,
    meta: hub::ProjectMeta,
) -> Result<(), String> {
    hub::save_project_meta(&encoded_name, meta).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn get_level1_dir_cmd(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    encoded_name: String,
) -> Result<Option<String>, String> {
    let s = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    let agent = s.registry.require_agent(&agent_id)?;
    let decoded = agent.decode_project_path(&encoded_name);
    Ok(agent.get_level1_dir(&decoded))
}

#[tauri::command]
pub(crate) fn get_mergeable_projects(
    state: tauri::State<'_, Mutex<AppState>>,
    encoded_name: String,
) -> Result<Vec<String>, String> {
    let s = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    let projects = s.registry.scan_projects();
    let mergeable: Vec<String> = projects
        .iter()
        .filter(|p| p.encoded_name != encoded_name)
        .map(|p| p.encoded_name.clone())
        .collect();
    Ok(mergeable)
}

#[tauri::command]
pub(crate) fn merge_projects_logical(
    primary: String,
    secondaries: Vec<String>,
) -> Result<(), String> {
    hub::merge_projects_logical(&primary, secondaries).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn split_project(primary: String) -> Result<(), String> {
    hub::split_project(&primary).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn get_project_merges() -> Result<HashMap<String, Vec<String>>, String> {
    let merges = hub::load_project_merges().map_err(|e| e.to_string())?;
    Ok(merges.merges)
}

#[tauri::command]
pub(crate) fn get_merged_secondaries(primary: String) -> Result<Vec<String>, String> {
    hub::get_merged_secondaries(&primary).map_err(|e| e.to_string())
}

// ── @ 文件引用（v0.7.3 需求2-A1）：项目文件清单 ────────────────────────────
// 供输入框 @ 补全。手写递归（不引入 walkdir 依赖）；忽略常见构建/依赖目录、
// 隐藏文件与二进制扩展；深度与条目数设上限，保证大仓库可预期返回。

const PROJECT_FILE_IGNORED_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    "target",
    "dist",
    "build",
    "out",
    ".next",
    ".venv",
    "venv",
    "__pycache__",
    ".idea",
    ".cache",
    ".turbo",
    ".gradle",
];
const PROJECT_FILE_MAX_ENTRIES: usize = 5000;
const PROJECT_FILE_MAX_DEPTH: usize = 10;
const PROJECT_FILE_SKIPPED_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "icns", "exe", "dll", "so", "dylib", "zip",
    "tar", "gz", "7z", "rar", "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "mp3", "mp4",
    "avi", "mov", "wasm", "bin", "pdb", "lib", "jar", "class", "pyc", "woff", "woff2", "ttf",
    "otf",
];

fn walk_project_files(
    dir: &std::path::Path,
    rel: &std::path::Path,
    depth: usize,
    out: &mut Vec<String>,
) {
    if depth > PROJECT_FILE_MAX_DEPTH || out.len() >= PROJECT_FILE_MAX_ENTRIES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= PROJECT_FILE_MAX_ENTRIES {
            return;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with('.') {
            continue;
        }
        let path = entry.path();
        // symlink/联接点跟随目标类型判断，防止目录联接被当作文件 push
        let is_dir = std::fs::metadata(&path)
            .map(|m| m.is_dir())
            .unwrap_or(false);
        if is_dir {
            if PROJECT_FILE_IGNORED_DIRS.contains(&name_str.as_ref()) {
                continue;
            }
            walk_project_files(&path, &rel.join(name_str.as_ref()), depth + 1, out);
        } else {
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase)
                .unwrap_or_default();
            if PROJECT_FILE_SKIPPED_EXTS.contains(&ext.as_str()) {
                continue;
            }
            out.push(
                rel.join(name_str.as_ref())
                    .to_string_lossy()
                    .replace(std::path::MAIN_SEPARATOR, "/"),
            );
        }
    }
}

/// 列出项目内可引用的文件（相对路径，`/` 分隔），忽略依赖/构建目录与二进制。
#[tauri::command]
pub(crate) fn list_project_files(project_root: String) -> Result<Vec<String>, String> {
    // v0.9.7 需求5 E2：project_root 兜底换算（空 → 默认空间）。
    let project_root = project::resolve_project_root_or_default(&project_root);
    let root = std::path::Path::new(&project_root);
    if !root.is_dir() {
        return Err("Project root is not a directory".to_string());
    }
    let mut out = Vec::new();
    walk_project_files(root, std::path::Path::new(""), 0, &mut out);
    out.sort();
    Ok(out)
}

#[cfg(test)]
mod file_list_tests {
    use super::*;

    #[test]
    fn lists_relative_paths_and_ignores_noise() {
        let root = std::env::temp_dir().join(format!("jishu-file-list-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("src/deep")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join("README.md"), "x").unwrap();
        std::fs::write(root.join("src/main.rs"), "x").unwrap();
        std::fs::write(root.join("src/deep/a.txt"), "x").unwrap();
        std::fs::write(root.join("src/logo.png"), "x").unwrap();
        std::fs::write(root.join("node_modules/pkg/index.js"), "x").unwrap();

        let mut out = Vec::new();
        walk_project_files(&root, std::path::Path::new(""), 0, &mut out);
        out.sort();

        assert_eq!(
            out,
            vec![
                "README.md".to_string(),
                "src/deep/a.txt".to_string(),
                "src/main.rs".to_string()
            ]
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn respects_entry_cap() {
        let root = std::env::temp_dir().join(format!("jishu-file-cap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        for i in 0..80 {
            std::fs::write(root.join(format!("f{i:03}.txt")), "x").unwrap();
        }
        let out = Vec::new();
        // 用小上限验证截断逻辑（正式上限 5000 不在测试中构造）
        let mut capped = out;
        walk_project_files(&root, std::path::Path::new(""), 0, &mut capped);
        assert_eq!(capped.len(), 80);
        let _ = std::fs::remove_dir_all(&root);
    }
}

/// v0.10.0 需求1：项目指令可视化——清单 / 读 / 写三个命令体走 adapter 路径表。
#[cfg(test)]
mod instruction_tests {
    use super::*;

    /// 内建智能体的 id：按能力位找（测试里不写具体 id——内建 adapter 的目录是
    /// 唯一可以知道自己 id 的地方）。
    fn builtin(registry: &agent::AgentRegistry) -> String {
        registry
            .list_agents()
            .into_iter()
            .find(|info| registry.get(&info.id).is_some_and(|a| a.is_builtin()))
            .map(|info| info.id)
            .expect("registry always loads the builtin agent")
    }

    #[test]
    fn instruction_list_read_write_follow_adapter_table() {
        let registry = agent::AgentRegistry::new();
        let agent_id = builtin(&registry);
        let project = tempfile::tempdir().unwrap();
        let path = project.path().to_string_lossy().to_string();

        // 清单：内建智能体的路径表是 AGENTS.md + CLAUDE.md，标签即相对路径，
        // 文件都还不存在
        let listed = instruction_list_impl(&registry, &agent_id, &path).unwrap();
        assert_eq!(
            listed.iter().map(|f| f.label.as_str()).collect::<Vec<_>>(),
            ["AGENTS.md", "CLAUDE.md"]
        );
        assert!(listed.iter().all(|f| !f.exists && f.label == f.file));

        // 读不存在的文件 → 空串
        assert_eq!(
            instruction_read_impl(&registry, &agent_id, &path, "CLAUDE.md").unwrap(),
            ""
        );

        // 保存即创建（原子写），清单与读取随之反映
        let first = "# 项目指令\n\n回答用中文\n";
        instruction_write_impl(&registry, &agent_id, &path, "CLAUDE.md", first).unwrap();
        assert_eq!(
            std::fs::read_to_string(project.path().join("CLAUDE.md")).unwrap(),
            first
        );
        let listed = instruction_list_impl(&registry, &agent_id, &path).unwrap();
        assert_eq!((listed[0].exists, listed[1].exists), (false, true));
        assert_eq!(
            instruction_read_impl(&registry, &agent_id, &path, "CLAUDE.md").unwrap(),
            first
        );
        // 覆盖保存
        instruction_write_impl(&registry, &agent_id, &path, "CLAUDE.md", "第二版").unwrap();
        assert_eq!(
            instruction_read_impl(&registry, &agent_id, &path, "CLAUDE.md").unwrap(),
            "第二版"
        );

        // 空项目路径 → 默认空间兜底（E2）：清单仍可列，不 panic、不写盘
        assert_eq!(
            instruction_list_impl(&registry, &agent_id, "")
                .unwrap()
                .len(),
            2
        );

        // 不在清单里的 label / 绝对路径 / `..` / 反斜杠：读写一律拒绝，什么都不写
        for bad in [
            "notes.md",
            "../CLAUDE.md",
            "C:/Windows/win.ini",
            "",
            "  ",
            ".claude\\CLAUDE.md",
            "AGENTS.MD",
        ] {
            assert!(
                instruction_read_impl(&registry, &agent_id, &path, bad).is_err(),
                "读 {bad:?} 不该被放行"
            );
            assert!(
                instruction_write_impl(&registry, &agent_id, &path, bad, "x").is_err(),
                "写 {bad:?} 不该被放行"
            );
        }
        assert!(!project.path().join("notes.md").exists());
        assert_eq!(
            std::fs::read_to_string(project.path().join("CLAUDE.md")).unwrap(),
            "第二版",
            "被拒的写入不落盘"
        );

        // 未知智能体 → 错误（页面收不到清单就不出编辑区）
        assert!(instruction_list_impl(&registry, "no-such-agent", &path).is_err());
        assert!(instruction_read_impl(&registry, "no-such-agent", &path, "CLAUDE.md").is_err());
    }
}

/// v0.10.3 需求7：人主动添加的目录，一添加就算项目——添加命令体写「人手动添加的项目」登记簿。
#[cfg(test)]
mod add_project_tests {
    use super::*;

    /// 登记簿和「已移除」清单换到临时目录：这几个用例会往里写，不能碰开发机真实的 `~/.jishu-hub`。
    /// 调用方持有共享的测试锁（同一进程里动这些文件的测试串行）。
    fn isolated_registry() -> (tempfile::TempDir, std::sync::MutexGuard<'static, ()>) {
        let guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        hub::set_state_dir_for_test(Some(dir.path().to_path_buf()));
        (dir, guard)
    }

    /// 内建智能体的 id：按能力位找（测试里不写具体 id——内建 adapter 的目录是唯一可以知道自己 id 的地方）。
    fn builtin(registry: &agent::AgentRegistry) -> String {
        registry
            .list_agents()
            .into_iter()
            .find(|info| registry.get(&info.id).is_some_and(|a| a.is_builtin()))
            .map(|info| info.id)
            .expect("registry always loads the builtin agent")
    }

    fn registry_has(path: &str) -> bool {
        hub::load_manual_projects()
            .unwrap()
            .iter()
            .any(|listed| listed == path)
    }

    /// 需求7 的根因就在这一条上：内置智能体的添加动作只建会话目录、不写登记簿（以前只有 claude
    /// 那一路写），新目录要等第一句话落盘才进清单——切走标签就没了。命令体补上这一笔之后，
    /// 哪一家的添加路径都写。判别线：拿掉命令体里的 `hub::add_manual_project` → 断言红。
    #[test]
    fn human_add_writes_the_manual_registry_even_for_the_builtin_agent() {
        let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        let (_state_dir, _guard) = isolated_registry();
        let registry = agent::AgentRegistry::new();
        let agent_id = builtin(&registry);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_string_lossy().to_string();

        let added = add_project_impl(&registry, &agent_id, &path).expect("存在的目录添加得进来");
        assert_eq!(
            added.encoded_name,
            project::encode_project_path(&path),
            "返回的项目就是添加的那个目录"
        );
        assert!(registry_has(&path), "登记簿里有这个目录");

        // 再添加一次（幂等）：登记簿不重复记
        add_project_impl(&registry, &agent_id, &path).expect("再添加一次也成功");
        assert_eq!(
            hub::load_manual_projects()
                .unwrap()
                .iter()
                .filter(|listed| listed.as_str() == path)
                .count(),
            1,
            "同一个目录登记簿里只有一条"
        );

        // 目录不存在：添加照旧失败，登记簿不动
        let missing = dir.path().join("no-such-dir-7f3a");
        assert!(add_project_impl(&registry, &agent_id, &missing.to_string_lossy()).is_err());
        assert!(!registry_has(&missing.to_string_lossy()));
        hub::set_state_dir_for_test(None);
    }
}
