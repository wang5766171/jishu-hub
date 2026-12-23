use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

fn serialize_pathbuf<S: serde::Serializer>(path: &Path, s: S) -> Result<S::Ok, S::Error> {
    s.serialize_str(&path.to_string_lossy())
}

/// 档案库里打着「主智能体会话」标记的会话号（`command_center::schema::lead_sessions`）。各智能体数项目里的
/// 会话时共用这一份：打了标的不算项目里的会话——主智能体（任务分派者）的会话只在任务区看，不进常规会话区
///（v0.10.0 需求2 装包后反馈；用户裁决「只能给会话ID打标记」，不按目录认：主智能体的工作目录里照样能有
/// 人的普通会话）。只读打开档案库：库不在、或者还是旧版本没有这张表，就是空集。
pub(crate) type LeadMarks = HashSet<String>;

pub(crate) fn marked_lead_sessions() -> LeadMarks {
    crate::command_center::schema::marked_lead_sessions_on_disk(
        &crate::command_center::schema::db_path(&crate::agent::manifest::hub_home()),
    )
}

/// 目录里的会话文件（只看 `.jsonl`），按文件名排序。
pub(crate) fn jsonl_files(dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .filter_map(|e| e.ok())
                .map(|e| e.path())
                .filter(|path| path.extension().map(|ext| ext == "jsonl").unwrap_or(false))
                .collect()
        })
        .unwrap_or_default();
    files.sort();
    files
}

/// 一个会话文件是不是打了标的主智能体会话：文件名里带着标记表里的会话号（Claude Code 的会话文件名就是
/// 会话号；Codex 的是 `rollout-<时间>-<会话号>.jsonl`，会话号是其中一段——按「文件名里有这个号」认，
/// 会话号是 UUID 这种长串，不会误中）。
pub(crate) fn file_is_marked_lead(path: &Path, lead: &LeadMarks) -> bool {
    let Some(name) = path.file_name().map(|n| n.to_string_lossy().to_string()) else {
        return false;
    };
    lead.iter()
        .any(|id| !id.is_empty() && name.contains(id.as_str()))
}

/// 目录里算数的会话（去掉打了标的主智能体会话）。
pub(crate) fn regular_files(dir: &Path, lead: &LeadMarks) -> Vec<PathBuf> {
    jsonl_files(dir)
        .into_iter()
        .filter(|path| !file_is_marked_lead(path, lead))
        .collect()
}

#[derive(Debug, Clone, Serialize)]
pub struct Project {
    pub name: String,
    #[serde(serialize_with = "serialize_pathbuf")]
    pub path: PathBuf,
    pub encoded_name: String,
    pub session_count: usize,
    pub last_active: Option<String>,
    pub has_claude_md: bool,
    #[serde(default)]
    pub agent_ids: Vec<String>,
    #[serde(default)]
    pub initialized: bool,
    /// 是不是默认工作空间（路径就是默认空间那个目录）。界面据此决定名字怎么显示：
    /// 后端预置的「默认空间」跟着界面语言走，人自己改过的名字照人改的显示（v0.10.1）。
    #[serde(default)]
    pub is_default_workspace: bool,
}

/// 项目扫描的第一个来源：`~/.claude/projects`（每个项目一个编码名目录）。
/// 第二个来源是手动添加清单（[`crate::hub::load_manual_projects`]）。
pub(crate) fn claude_projects_dir() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".claude").join("projects"))
}

pub fn scan_projects() -> Vec<Project> {
    let projects_dir = match claude_projects_dir() {
        Some(dir) => dir,
        None => return Vec::new(),
    };

    // v0.7.2 需求 1 / M4.1：一次性加载隐藏集合，避免每个项目重读 hidden_projects.json
    let hidden = crate::hub::load_hidden_set();
    // v0.10.0 需求2 装包后反馈：打了标的主智能体会话不算项目里的会话（一次读出来，下面各处共用）
    let lead = marked_lead_sessions();

    let mut projects = Vec::new();
    let mut seen_encoded = std::collections::HashSet::new();

    // Scan Claude Code projects
    if projects_dir.exists() {
        if let Ok(entries) = std::fs::read_dir(&projects_dir) {
            for entry in entries.flatten() {
                let encoded_name = entry.file_name().to_string_lossy().to_string();
                if hidden.contains(&encoded_name) {
                    continue;
                }
                if let Some(project) = parse_project(&projects_dir, &encoded_name, &lead) {
                    seen_encoded.insert(project.encoded_name.clone());
                    projects.push(project);
                }
            }
        }
    }

    // Add manual projects
    if let Ok(manual_paths) = crate::hub::load_manual_projects() {
        for path in &manual_paths {
            let encoded = encode_project_path(path);
            if seen_encoded.contains(&encoded) {
                continue;
            }
            if hidden.contains(&encoded) {
                continue;
            }
            if let Some(project) = build_project_from_path(path, &lead) {
                seen_encoded.insert(project.encoded_name.clone());
                projects.push(project);
            }
        }
    }

    // Filter out merged secondaries
    let secondaries = crate::hub::get_all_secondaries().unwrap_or_default();
    projects.retain(|p| !secondaries.contains(&p.encoded_name));

    // Aggregate session counts from merged secondaries into primaries
    if let Ok(merges) = crate::hub::load_project_merges() {
        for (primary, secs) in &merges.merges {
            if let Some(primary_project) = projects.iter_mut().find(|p| p.encoded_name == *primary)
            {
                for sec in secs {
                    let sec_dir = projects_dir.join(sec);
                    if sec_dir.exists() {
                        primary_project.session_count += count_sessions(&sec_dir, &lead);
                    }
                }
            }
        }
    }

    projects.sort_by(|a, b| b.last_active.cmp(&a.last_active));
    projects
}

/// v0.10.3 需求7：扫项目清单时，「人手动添加的项目」登记簿里目录还在、没被移除的，即使还没有会话也列出来
///（人主动添加的目录，一添加就算项目）。这份登记簿原先只有 claude 那一路的扫描会读，而且各家的扫描都只认
/// 「有会话的目录」——刚打开的新目录谁都不列，要等第一句话落盘（标签切走就没了的根因）。合并扫描
///（界面上的项目清单）在收录完各智能体的清单后，在这里补上登记簿这个来源：哪一家装没装都不影响。
/// 目录已经不在的条目这里就落不下（[`build_project_from_path`] 对着真实目录建）；「已移除」（hidden）与
/// 合并掉的由 [`merge_projects`] 统一挡。已在清单里的（比如 claude 那一路已经列出它）不重复。
pub(crate) fn append_manual_registry_projects(projects: &mut Vec<Project>) {
    let Ok(manual_paths) = crate::hub::load_manual_projects() else {
        return;
    };
    if manual_paths.is_empty() {
        return;
    }
    let seen: HashSet<String> = projects.iter().map(|p| p.encoded_name.clone()).collect();
    let lead = marked_lead_sessions();
    let mut added = 0usize;
    for path in &manual_paths {
        let encoded = encode_project_path(path);
        if seen.contains(encoded.as_str()) {
            continue;
        }
        if let Some(project) = build_project_from_path(path, &lead) {
            projects.push(project);
            added += 1;
        }
    }
    if added > 0 {
        log::info!("[projects] scan: 登记簿补列 {added} 个目录");
    }
}

pub fn merge_projects(projects: Vec<Project>) -> Vec<Project> {
    let secondaries = crate::hub::get_all_secondaries().unwrap_or_default();
    let mut merged: Vec<Project> = Vec::new();

    for project in projects {
        if crate::hub::is_project_hidden(&project.encoded_name).unwrap_or(false)
            || secondaries.contains(&project.encoded_name)
        {
            continue;
        }

        if let Some(existing) = merged
            .iter_mut()
            .find(|item| item.encoded_name == project.encoded_name)
        {
            existing.session_count = existing.session_count.max(project.session_count);
            existing.initialized = existing.initialized || project.initialized;
            existing.has_claude_md = existing.has_claude_md || project.has_claude_md;
            if project.last_active > existing.last_active {
                existing.last_active = project.last_active.clone();
            }
            for agent_id in project.agent_ids {
                if !existing.agent_ids.contains(&agent_id) {
                    existing.agent_ids.push(agent_id);
                }
            }
        } else {
            merged.push(project);
        }
    }

    merged.sort_by(|a, b| b.last_active.cmp(&a.last_active));
    merged
}

pub fn project_from_agent_path(
    path: &str,
    agent_id: &str,
    session_count: usize,
    last_active: Option<String>,
) -> Option<Project> {
    let project_path = Path::new(path);
    if !project_path.is_dir() {
        return None;
    }

    let name = project_path.file_name()?.to_string_lossy().to_string();
    let encoded = encode_project_path(path);

    Some(Project {
        name,
        path: project_path.to_path_buf(),
        encoded_name: encoded,
        session_count,
        last_active,
        has_claude_md: project_path.join(".claude").join("CLAUDE.md").exists(),
        agent_ids: vec![agent_id.to_string()],
        is_default_workspace: is_default_workspace(project_path),
        initialized: true,
    })
}

/// Build a Project from a filesystem path (for manually added projects)
fn build_project_from_path(path: &str, lead: &LeadMarks) -> Option<Project> {
    let project_path = std::path::Path::new(path);
    if !project_path.is_dir() {
        return None;
    }

    let name = project_path.file_name()?.to_string_lossy().to_string();
    let encoded = encode_project_path(path);

    let home = dirs::home_dir()?;
    let claude_project_dir = home.join(".claude").join("projects").join(&encoded);
    let initialized = claude_project_dir.is_dir();

    let session_count = if initialized {
        count_sessions(&claude_project_dir, lead)
    } else {
        0
    };

    let last_active = if initialized {
        last_active_among(&regular_files(&claude_project_dir, lead))
    } else {
        None
    };

    Some(Project {
        name,
        path: project_path.to_path_buf(),
        encoded_name: encoded,
        session_count,
        last_active,
        has_claude_md: project_path.join(".claude").join("CLAUDE.md").exists(),
        agent_ids: detect_project_agents(project_path, &claude_project_dir),
        initialized,
        is_default_workspace: is_default_workspace(project_path),
    })
}

/// `~/.claude/projects/<编码名>` 这一个项目。目录里有会话文件、但全是打了标的主智能体会话 → `None`
///（这个目录不算项目，v0.10.0 需求2 装包后反馈）；一个会话文件都没有的目录照旧算（打开过就有记录目录）。
/// 会话数、最后活跃时间都只看没打标的那些。
fn parse_project(projects_dir: &Path, encoded_name: &str, lead: &LeadMarks) -> Option<Project> {
    let project_dir = projects_dir.join(encoded_name);
    if !project_dir.is_dir() {
        return None;
    }

    let all = jsonl_files(&project_dir);
    let regular: Vec<PathBuf> = all
        .iter()
        .filter(|path| !file_is_marked_lead(path, lead))
        .cloned()
        .collect();
    if !all.is_empty() && regular.is_empty() {
        return None;
    }

    let decoded_path = decode_project_path(encoded_name);
    let name = Path::new(&decoded_path)
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_string();

    let session_count = regular.len();
    let last_active = last_active_among(&regular);
    let has_claude_md = Path::new(&decoded_path)
        .join(".claude")
        .join("CLAUDE.md")
        .exists();
    let agent_ids = detect_project_agents(Path::new(&decoded_path), &project_dir);
    // A project is "initialized" if it has a record in ~/.claude/projects/
    let initialized = project_dir.is_dir();

    Some(Project {
        name,
        path: PathBuf::from(&decoded_path),
        encoded_name: encoded_name.to_string(),
        session_count,
        last_active,
        has_claude_md,
        agent_ids,
        initialized,
        is_default_workspace: is_default_workspace(Path::new(&decoded_path)),
    })
}

fn detect_project_agents(project_path: &Path, claude_project_dir: &Path) -> Vec<String> {
    let mut agents = Vec::new();
    if claude_project_dir.is_dir() || project_path.join(".claude").join("CLAUDE.md").exists() {
        agents.push("claude-code".to_string());
    }
    if project_path.join("opencode.json").exists()
        || project_path.join("opencode.jsonc").exists()
        || project_path.join("opencode.toml").exists()
        || project_path.join(".opencode").is_dir()
    {
        agents.push("opencode".to_string());
    }
    agents
}

pub fn decode_project_path(encoded: &str) -> String {
    // Claude Code encodes paths: ':\' → '--', then '\'/' → '-', and spaces → '-'.
    // This makes decoding ambiguous (e.g., "TestProject---2" could be "TestProject - 2",
    // "TestProject-- 2", etc.). We resolve by matching against actual filesystem entries.
    if let Some(result) = decode_from_known_prefix(encoded) {
        return result.to_string_lossy().to_string();
    }

    if let Some(pos) = encoded.find("--") {
        let drive = &encoded[..pos];
        let rest = &encoded[pos + 2..];
        let base = PathBuf::from(format!("{}:\\", drive));

        if let Some(result) = decode_by_fs_matching(&base, rest) {
            return result.to_string_lossy().to_string();
        }

        // Fallback for deleted/missing directories
        format!("{}:\\{}", drive, rest.replace('-', "\\"))
    } else {
        encoded.replace('-', "\\")
    }
}

fn decode_from_known_prefix(encoded: &str) -> Option<PathBuf> {
    let mut prefixes = Vec::new();
    if let Some(home) = dirs::home_dir() {
        prefixes.push(home);
    }
    prefixes.push(std::env::temp_dir());
    if let Ok(cwd) = std::env::current_dir() {
        prefixes.push(cwd);
    }

    prefixes.sort();
    prefixes.dedup();
    prefixes.sort_by_key(|p| std::cmp::Reverse(p.to_string_lossy().len()));

    for prefix in prefixes {
        let prefix_string = prefix
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_string();
        let encoded_prefix = encode_project_path(&prefix_string);
        if encoded == encoded_prefix {
            return Some(PathBuf::from(prefix_string));
        }
        if let Some(remaining) = encoded.strip_prefix(&format!("{encoded_prefix}-")) {
            if let Some(result) = decode_by_fs_matching(&PathBuf::from(prefix_string), remaining) {
                return Some(result);
            }
        }
    }
    None
}

/// Encode a single directory name the way Claude Code does (spaces → dashes).
fn encode_segment(name: &str) -> String {
    name.replace(' ', "-")
}

/// Decode an encoded path suffix by matching against real filesystem entries.
/// At each level, enumerate actual directory names, encode each one, and check
/// if it consumes the next encoded segment. Longest valid match wins.
fn decode_by_fs_matching(current_dir: &Path, remaining: &str) -> Option<PathBuf> {
    if remaining.is_empty() {
        return Some(current_dir.to_path_buf());
    }

    if !current_dir.is_dir() {
        return None;
    }

    // Collect filesystem entries whose encoded name matches a prefix of `remaining`
    let mut matches: Vec<(PathBuf, usize)> = Vec::new();

    if let Ok(entries) = std::fs::read_dir(current_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let encoded_seg = encode_segment(&name);

            if remaining == encoded_seg || remaining.starts_with(&format!("{encoded_seg}-")) {
                matches.push((entry.path(), encoded_seg.len()));
            }
        }
    }

    // Greedy: try longest matches first
    matches.sort_by_key(|m| std::cmp::Reverse(m.1));

    for (path, consumed) in matches {
        let rest_after = &remaining[consumed..];
        // The next '-' (if any) is a path separator between segments
        let next_remaining = rest_after.strip_prefix('-').unwrap_or(rest_after);

        if next_remaining.is_empty() {
            if path.is_dir() {
                return Some(path);
            }
        } else if let Some(result) = decode_by_fs_matching(&path, next_remaining) {
            return Some(result);
        }
    }

    None
}

pub fn encode_project_path(path: &str) -> String {
    // Claude Code encodes: ':\' -> '--' (drive separator), '\'/' -> '-', spaces -> '-'
    // Normalize forward slashes to backslashes first so that 'E:/Claude/test' and
    // 'E:\Claude\test' produce the same encoded name.
    let path = path.replace('/', "\\");
    path.replace(":\\", "--").replace(['\\', ' '], "-")
}

/// Get the level-1 directory from a project path.
/// E:\projectA → E:\projectA
/// D:\MyCodes\claude-hub → D:\MyCodes
/// D:\MyCodes\Demo Project\all-tools → D:\MyCodes
pub fn get_level1_dir(path: &str) -> Option<String> {
    let path = std::path::Path::new(path);
    let components: Vec<std::path::Component<'_>> = path.components().collect();
    // Need at least: Prefix("D:") + RootDir + one Normal component (e.g., "D:\" + "MyCodes")
    // components: Prefix("D:"), RootDir, Normal("MyCodes"), Normal("claude-hub")
    if components.len() < 3 {
        return None;
    }
    // Build path from prefix + root + first normal component
    let mut result = std::path::PathBuf::new();
    result.push(components[0]); // drive prefix
    result.push(components[1]); // root dir
    result.push(components[2]); // first dir segment
    Some(result.to_string_lossy().to_string())
}

pub fn add_project(path: &str) -> Option<Project> {
    let project_path = Path::new(path);
    if !project_path.is_dir() {
        return None;
    }

    let encoded = encode_project_path(path);

    // Unhide if previously removed
    let _ = crate::hub::unhide_project(&encoded);
    // Persist as manual project
    let _ = crate::hub::add_manual_project(path);

    build_project_from_path(path, &marked_lead_sessions())
}

/// 人主动「添加项目」以后：把项目从「已移除」里放出来，不然添加了列表里也不出现。
///
/// 「已移除」按项目的编码名记，和哪家智能体无关，所以这一步放在所有智能体共用的那一层（命令里）。
/// 以前只有别家智能体的添加动作自己会取消隐藏，内置智能体那一份只建会话目录、漏了这一步：
/// 项目移除以后再添加，命令返回成功，项目却还在「已移除」里。写登记簿失败了如实报错，不吞。
pub fn unhide_added_project(project: &Project) -> Result<(), String> {
    crate::hub::unhide_project(&project.encoded_name).map_err(|e| format!("没能取消隐藏：{e}"))
}

/// 登记一个目录成项目，结果带回来（任务指挥台的自动登记用，v0.10.0 需求2 装包后第七轮反馈第 3 条）。
/// 和 [`add_project`] 的差别：写登记簿失败了如实报错（那边是吞掉的——扫列表时登记不上，下次再扫
/// 就是；这边登记不上，步骤就没有地方跑，不能报「已登记」）；`unhide` 为假时不取消隐藏——用户藏起来
/// 的项目，不因为分派者写了它就在左栏冒出来（hide 尊重语义见 [`ensure_default_workspace`]）。
/// 返回（这次是不是新写进登记簿，项目）。
pub fn register_project(path: &str, unhide: bool) -> Result<(bool, Project), String> {
    if !Path::new(path).is_dir() {
        return Err("目录不存在".to_string());
    }
    let encoded = encode_project_path(path);
    if unhide {
        crate::hub::unhide_project(&encoded).map_err(|e| format!("没能取消隐藏：{e}"))?;
    }
    let same_path =
        |listed: &String| listed == path || (cfg!(windows) && listed.eq_ignore_ascii_case(path));
    let already_listed = crate::hub::load_manual_projects()
        .map(|paths| paths.iter().any(same_path))
        .unwrap_or(false);
    if !already_listed {
        crate::hub::add_manual_project(path).map_err(|e| format!("没能写项目登记簿：{e}"))?;
    }
    let project = build_project_from_path(path, &marked_lead_sessions())
        .ok_or_else(|| "目录读不出项目信息".to_string())?;
    Ok((!already_listed, project))
}

// --- v0.9.7 需求5：默认工作空间（~\.jishu-hub\JishuProjects，Q10 已裁决） ---

/// 默认工作空间根目录：hub_home()/JishuProjects（不新增第三个显式目录）。
pub fn default_workspace_root() -> PathBuf {
    crate::agent::manifest::hub_home().join("JishuProjects")
}

/// 比路径用的写法（只给 Windows 用）。各家智能体报上来的同一个目录，写法不一样：Open Code 的库里
/// 记的是 `C:/…`（正斜杠），手动清单和会话头里记的是 `C:\…`。Windows 下两种斜杠是同一个分隔符，
/// 大小写也不敏感——比的时候都当成一回事。
#[cfg(windows)]
fn path_as_compared(path: &Path) -> String {
    path.to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase()
}

/// 是否默认工作空间（前端「默认」徽标与会话子目录判定共用）。
/// Windows 下大小写不敏感、两种斜杠等价，避免写法漂移误判。
pub fn is_default_workspace(path: &Path) -> bool {
    let expected = default_workspace_root();
    #[cfg(windows)]
    {
        path_as_compared(path) == path_as_compared(&expected)
    }
    #[cfg(not(windows))]
    {
        path == expected.as_path()
    }
}

/// 一次性测试项目根的目录名（场景包的一次性项目都建在它下面，环境变量换位置时也带着这个名字）。
const TEST_PROJECTS_DIR_SEGMENT: &str = ".jishu-hub-e2e-projects";

/// 测试项目目录名的前缀（worktree 类 `e2e-wt-…`、标签类 `e2e-tabclose-…` 都用它）。
const TEST_PROJECT_NAME_PREFIX: &str = "e2e-";

/// 这个项目是不是「测试留下的」（v0.10.3 需求4，认法见需求 01/02）：自动化测试与场景包的一次性
/// 项目，位置或名字对得上就算——①路径里有一段目录名是 [`TEST_PROJECTS_DIR_SEGMENT`]；
/// ②目录名以 [`TEST_PROJECT_NAME_PREFIX`] 开头；③项目在系统临时目录之下（登记簿里实测
/// 也有 `…\AppData\Local\Temp\jishu-sf5-*` 这类场景包临时目录残留）。比较不分大小写、
/// 不分斜杠（Windows 同一个目录两种写法，与 [`is_default_workspace`] 同一口径）。
///
/// 只用来滤「给人看 / 给分派者看的材料」（出方案材料的可用项目、发起页的范围搜索——后端在
/// 候选上标 `test_leftover`，两边同一把尺）：不从登记簿删东西、不影响方案校验——校验照旧对
/// 快照全量做，限定了范围的任务（包括建在一次性项目里的）照旧过得了校验。
pub(crate) fn is_test_leftover_project(name: &str, path: &str) -> bool {
    let in_test_projects_dir = path
        .split(['\\', '/'])
        .any(|segment| segment.eq_ignore_ascii_case(TEST_PROJECTS_DIR_SEGMENT));
    if in_test_projects_dir || starts_with_ignore_ascii_case(name, TEST_PROJECT_NAME_PREFIX) {
        return true;
    }
    path_is_under_temp_dir(path)
}

/// 前缀认 ASCII 开头（目录名可能是任意文字，不能按字符切片）。
fn starts_with_ignore_ascii_case(text: &str, prefix: &str) -> bool {
    text.len() >= prefix.len()
        && text.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
}

/// 路径是不是落在系统临时目录之下（相等也算）。
fn path_is_under_temp_dir(path: &str) -> bool {
    // Windows 的 `std::env::temp_dir()` 返回带尾反斜杠的形式（GetTempPath 的样子），先归一掊。
    fn as_compared(path: &str) -> String {
        path.replace('/', "\\")
            .trim_end_matches('\\')
            .to_ascii_lowercase()
    }
    let temp = as_compared(&std::env::temp_dir().to_string_lossy());
    let path = as_compared(path);
    !temp.is_empty() && (path == temp || path.starts_with(&format!("{temp}\\")))
}

/// 默认空间预置的名字（评审遗留第 13 条）。前端 `src/lib/project-display-name.ts` 的同名
/// 常量靠它判断「名字还是产品预置的那一个、跟着界面语言走」——两边逐字一致由前端
/// `project-display-name.test.ts` 读这里的源码对锚；要改名，两边一起改。
pub const DEFAULT_WORKSPACE_PRESET_NAME: &str = "默认空间";

/// 幂等确保默认工作空间就绪：建目录 + manual 注册 + 预置 custom_name「默认空间」。
///
/// hide 尊重语义（E3）：仅在「首次注册」（manual_projects 尚无此路径）时走
/// `add_project`（其内含 unhide）；此后启动发现已注册则不再 unhide——用户
/// 手动隐藏默认空间后，重启不会被悄悄翻回来（列表不显示，但兜底换算照发）。
pub fn ensure_default_workspace() -> Result<Project, String> {
    let root = default_workspace_root();
    std::fs::create_dir_all(&root).map_err(|e| format!("create default workspace: {e}"))?;
    let root_str = root.to_string_lossy().to_string();

    let registered = crate::hub::load_manual_projects()
        .map(|paths| paths.iter().any(|p| p == &root_str))
        .unwrap_or(false);
    if !registered {
        add_project(&root_str).ok_or_else(|| "register default workspace failed".to_string())?;
    }

    // 预置 custom_name「默认空间」：仅当从未设置过（用户改名后不覆盖）；
    // 保留既有 tags/notes。
    let encoded = encode_project_path(&root_str);
    if let Ok(metas) = crate::hub::load_project_metas() {
        let needs_preset = match metas.get(&encoded) {
            Some(meta) => meta.custom_name.is_none(),
            None => true,
        };
        if needs_preset {
            let existing = metas.get(&encoded).cloned().unwrap_or_default();
            let _ = crate::hub::save_project_meta(
                &encoded,
                crate::hub::ProjectMeta {
                    custom_name: Some(DEFAULT_WORKSPACE_PRESET_NAME.to_string()),
                    ..existing
                },
            );
        }
    }

    build_project_from_path(&root_str, &marked_lead_sessions())
        .ok_or_else(|| "build default workspace project".to_string())
}

/// project_root 兜底换算统一入口（E2）：空/空白 → 默认空间目录；否则原样。
pub fn resolve_project_root_or_default(input: &str) -> String {
    if input.trim().is_empty() {
        default_workspace_root().to_string_lossy().to_string()
    } else {
        input.to_string()
    }
}

/// 会话子目录（E5 落位 B）：仅默认工作空间有——`<默认空间>/sessions/<session_id>/`。
/// 非默认项目返回 project_root 本身（真实项目本就有项目根，不搞这套）。
/// 注意 cwd 仍是默认空间根（否则 scan_pi_projects 会把子目录识别成独立空间）；
/// 子目录只是该会话的文件/产物区。
pub fn session_workspace_dir(project_root: &Path, session_id: &str) -> PathBuf {
    if is_default_workspace(project_root) {
        project_root.join("sessions").join(session_id)
    } else {
        project_root.to_path_buf()
    }
}

/// 幂等确保会话子目录存在（send_message 拿到真实 session_id 后调用）。
/// 非默认空间返回 None（无需会话子目录）。
pub fn ensure_session_workspace(project_root: &Path, session_id: &str) -> Option<PathBuf> {
    if !is_default_workspace(project_root) {
        return None;
    }
    let dir = session_workspace_dir(project_root, session_id);
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

/// 目录里算数的会话数（去掉打了标的主智能体会话）。
fn count_sessions(dir: &Path, lead: &LeadMarks) -> usize {
    regular_files(dir, lead).len()
}

/// 目录内最新的会话文件的修改时间，格式 `YYYY-MM-DD HH:mm`（本地时间）。
///
/// 项目「最后活跃时间」的唯一出处——各智能体的项目扫描都用它。此前内置
/// 智能体自带一份同功能实现，输出的是 UTC 的 `2026-11-24T13:49:56`：界面上
/// 与其他智能体的项目格式不一、时间差 8 小时，跨智能体合并时按字符串比
/// 先后也会错。
///
/// 调用方给哪些会话文件算数（各智能体的项目扫描都会跳过打了标的主智能体会话），
/// 在它们里面取最新的修改时间。一个文件都没有 → `None`。
pub(crate) fn last_active_among(files: &[PathBuf]) -> Option<String> {
    files
        .iter()
        .filter_map(|path| std::fs::metadata(path).ok()?.modified().ok())
        .max()
        .map(|t| {
            let datetime: chrono::DateTime<chrono::Local> = t.into();
            datetime.format("%Y-%m-%d %H:%M").to_string()
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    // v0.9.7 需求5：默认工作空间纯函数面（ensure_default_workspace 集成面
    // 涉 manual_projects/project_meta 真实落盘，留 A7 GUI/CLI 实测）。
    // 需求9：本组测试持共享 env 锁——chat_tests 等测试并行 set_var
    // (JISHU_HUB_HOME) 期间，default_workspace_root()（每次现读 env）会漂移，
    // 曾致 ensure 幂等断言随机挂（并行竞态，非功能回归）。
    fn env_lock() -> std::sync::MutexGuard<'static, ()> {
        crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    #[test]
    fn test_default_workspace_root_under_hub_home() {
        let _g = env_lock();
        let root = default_workspace_root();
        assert_eq!(
            root,
            crate::agent::manifest::hub_home().join("JishuProjects")
        );
    }

    #[test]
    fn test_is_default_workspace_matches_root_and_case() {
        let _g = env_lock();
        let root = default_workspace_root();
        assert!(is_default_workspace(&root));
        // Windows 大小写不敏感；其他平台按原样比较。
        #[cfg(windows)]
        assert!(is_default_workspace(Path::new(
            &root.to_string_lossy().to_uppercase()
        )));
        assert!(!is_default_workspace(Path::new("D:\\SomeOther\\Project")));
        assert!(!is_default_workspace(
            &root.parent().unwrap().join("JishuProjects2")
        ));
        // Windows 下正斜杠和反斜杠是同一个分隔符（Open Code 的库里记的是正斜杠）。
        #[cfg(windows)]
        assert!(
            is_default_workspace(Path::new(&root.to_string_lossy().replace('\\', "/"))),
            "同一个目录写成正斜杠也要认"
        );
    }

    /// 测试隔离（与 composer_state 同模式）：持进程级 env 锁 + 把 JISHU_HUB_HOME 指到一次性临时目录；
    /// guard 析构时恢复原值。字段顺序即析构顺序。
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
    }

    impl Drop for HubHome {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => std::env::set_var("JISHU_HUB_HOME", v),
                None => std::env::remove_var("JISHU_HUB_HOME"),
            }
        }
    }

    #[test]
    fn test_built_project_says_whether_it_is_the_default_workspace() {
        let _home = HubHome::new();
        // 两个目录都建在临时 hub 目录下；这条测试除了它们不落任何盘。
        let root = default_workspace_root();
        fs::create_dir_all(&root).unwrap();
        let other = root.parent().unwrap().join("other-project");
        fs::create_dir_all(&other).unwrap();
        let lead = HashSet::new();
        let default = build_project_from_path(&root.to_string_lossy(), &lead).unwrap();
        let plain = build_project_from_path(&other.to_string_lossy(), &lead).unwrap();
        assert!(
            default.is_default_workspace,
            "默认空间目录建出来的项目要带标记"
        );
        assert!(!plain.is_default_workspace, "别的目录不能带标记");
    }

    /// 各家智能体各报一份、合成一份的时候留的是排前面那一份的标记，而谁排前面每次启动都不一样。
    /// 默认空间不管哪一份排在前面都要带着标记（正式包上冒烟抓到过：Open Code 那一份排在前面时标记丢了）。
    #[test]
    fn test_merged_default_workspace_keeps_its_mark_whichever_agent_came_first() {
        let _home = HubHome::new();
        let root = default_workspace_root();
        fs::create_dir_all(&root).unwrap();
        let as_opencode_reports_it = root.to_string_lossy().replace('\\', "/");
        let as_the_builtin_agent_reports_it = root.to_string_lossy().to_string();
        let report = |path: &str, agent: &str| {
            project_from_agent_path(path, agent, 1, None).expect("目录在，项目要建得出来")
        };
        for order in [
            (
                report(&as_opencode_reports_it, "opencode"),
                report(&as_the_builtin_agent_reports_it, "jishu-self"),
            ),
            (
                report(&as_the_builtin_agent_reports_it, "jishu-self"),
                report(&as_opencode_reports_it, "opencode"),
            ),
        ] {
            assert_eq!(
                order.0.encoded_name, order.1.encoded_name,
                "同一个目录，两份的编码名要一样（不一样就不会被合成一份）"
            );
            let merged = merge_projects(vec![order.0, order.1]);
            assert_eq!(merged.len(), 1, "同一个目录只留一份");
            assert!(
                merged[0].is_default_workspace,
                "默认空间合完要带着标记，不管哪一家排在前面"
            );
        }
    }

    #[test]
    fn test_resolve_project_root_or_default() {
        let _g = env_lock();
        let expected = default_workspace_root().to_string_lossy().to_string();
        assert_eq!(resolve_project_root_or_default(""), expected);
        assert_eq!(resolve_project_root_or_default("   \t "), expected);
        assert_eq!(
            resolve_project_root_or_default("D:\\real\\project"),
            "D:\\real\\project"
        );
    }

    #[test]
    fn test_session_workspace_dir_only_for_default() {
        let _g = env_lock();
        let root = default_workspace_root();
        // 默认空间：会话子目录；非默认项目：返回项目根本身。
        assert_eq!(
            session_workspace_dir(&root, "ses-abc"),
            root.join("sessions").join("ses-abc")
        );
        let real = Path::new("D:\\real\\project");
        assert_eq!(session_workspace_dir(real, "ses-abc"), real.to_path_buf());
    }

    #[test]
    fn test_ensure_session_workspace_creates_only_for_default() {
        let _g = env_lock();
        let root = default_workspace_root();
        let dir = ensure_session_workspace(&root, "ses-xyz").expect("default workspace ensure");
        assert!(dir.is_dir());
        assert_eq!(dir, root.join("sessions").join("ses-xyz"));
        // 幂等：再次调用不报错。
        assert!(ensure_session_workspace(&root, "ses-xyz").is_some());
        // 真实项目 no-op。
        assert!(ensure_session_workspace(Path::new("D:\\real\\project"), "s").is_none());
    }

    #[test]
    fn test_get_level1_dir() {
        assert_eq!(
            get_level1_dir("D:\\MyCodes\\claude-hub"),
            Some("D:\\MyCodes".to_string())
        );
        assert_eq!(
            get_level1_dir("E:\\projectA"),
            Some("E:\\projectA".to_string())
        );
        assert_eq!(
            get_level1_dir("D:\\MyCodes\\Demo Project\\all-tools"),
            Some("D:\\MyCodes".to_string())
        );
    }

    #[test]
    fn test_encode_project_path() {
        let encoded = encode_project_path("D:\\MyCodes\\claude-hub");
        assert_eq!(encoded, "D--MyCodes-claude-hub");
    }

    #[test]
    fn test_encode_path_forward_slash_same_as_backslash() {
        // Forward-slash paths (e.g. from Open Code's DB) must encode identically
        // to backslash paths so that merge_projects can deduplicate by encoded_name.
        assert_eq!(encode_project_path("E:/Claude/test"), "E--Claude-test");
        assert_eq!(
            encode_project_path("E:/Claude/test"),
            encode_project_path("E:\\Claude\\test")
        );
    }

    #[test]
    fn test_encode_path_with_spaces() {
        assert_eq!(
            encode_project_path("E:\\TestProject - 2"),
            "E--TestProject---2"
        );
    }

    #[test]
    fn test_decode_simple_path() {
        let tmp = std::env::temp_dir().join("test_simple_path");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let path = tmp.to_string_lossy().to_string();
        let encoded = encode_project_path(&path);
        let decoded = decode_project_path(&encoded);
        assert_eq!(decoded, path);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_decode_path_with_spaces() {
        let tmp = std::env::temp_dir().join("Demo Project");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let path = tmp.to_string_lossy().to_string();
        let encoded = encode_project_path(&path);
        let decoded = decode_project_path(&encoded);
        assert_eq!(decoded, path);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_decode_path_with_dashes() {
        let tmp = std::env::temp_dir().join("claude-hub");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let path = tmp.to_string_lossy().to_string();
        let encoded = encode_project_path(&path);
        let decoded = decode_project_path(&encoded);
        assert_eq!(decoded, path);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_decode_path_with_spaces_and_dashes() {
        let parent = std::env::temp_dir().join("My Project");
        let tmp = parent.join("my-sub-dir");
        let _ = fs::remove_dir_all(&parent);
        fs::create_dir_all(&tmp).unwrap();

        let path = tmp.to_string_lossy().to_string();
        let encoded = encode_project_path(&path);
        let decoded = decode_project_path(&encoded);
        assert_eq!(decoded, path);

        let _ = fs::remove_dir_all(&parent);
    }

    #[test]
    fn test_decode_path_space_dash_space() {
        // "TestProject - 2" → encoded "TestProject---2" (space→dash, dash stays, space→dash)
        let tmp = std::env::temp_dir().join("TestProject - 2");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let path = tmp.to_string_lossy().to_string();
        let encoded = encode_project_path(&path);

        // Verify the encoding has triple dash for " - "
        assert!(
            encoded.contains("TestProject---2"),
            "expected triple dash in: {encoded}"
        );

        let decoded = decode_project_path(&encoded);
        assert_eq!(decoded, path);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn last_active_is_local_time_in_display_format() {
        let tmp = std::env::temp_dir().join("jishu-test-last-active");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        // 目录里没有会话文件 → 没有最后活跃时间
        assert_eq!(last_active_among(&jsonl_files(&tmp)), None);

        let file = tmp.join("2026-01-01T00-00-00_01a00000-0000-7000-8000-000000000000.jsonl");
        fs::write(&file, "{}").unwrap();

        let got = last_active_among(&jsonl_files(&tmp)).expect("有会话文件就该有最后活跃时间");
        // 与该文件实际修改时间的本地显示一致：`YYYY-MM-DD HH:mm`，不带 T、不带秒、不是 UTC
        let modified: chrono::DateTime<chrono::Local> =
            fs::metadata(&file).unwrap().modified().unwrap().into();
        assert_eq!(got, modified.format("%Y-%m-%d %H:%M").to_string());
        assert_eq!(got.len(), 16);
        assert!(!got.contains('T'));

        let _ = fs::remove_dir_all(&tmp);
    }

    /// v0.10.0 需求2 装包后反馈：只看给定文件里的最新修改时间（内置智能体的项目扫描会跳过打了标的
    /// 主智能体会话）；一个文件都没有 → `None`。
    #[test]
    fn last_active_among_only_looks_at_the_given_files() {
        use std::time::{Duration, SystemTime};
        let tmp = std::env::temp_dir().join("jishu-test-last-active-among");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let last_group = |day: u32| format!("00000000000{day:02}");
        let name = |day: u32| {
            tmp.join(format!(
                "2026-01-{day:02}T00-00-00_00000000-0000-7000-8000-{}.jsonl",
                last_group(day)
            ))
        };
        let (older, newer, skipped) = (name(1), name(2), name(3));
        for path in [&older, &newer, &skipped] {
            fs::write(path, "{}").unwrap();
        }
        let base = SystemTime::UNIX_EPOCH + Duration::from_secs(1_767_225_600); // 2026-01-01 00:00:00 UTC
        let stamp = |path: &Path, plus_days: u64| {
            fs::OpenOptions::new()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(base + Duration::from_secs(plus_days * 86_400))
                .unwrap();
        };
        stamp(&older, 0);
        stamp(&newer, 1);
        stamp(&skipped, 2);
        let shown = |path: &Path| {
            let t: chrono::DateTime<chrono::Local> =
                fs::metadata(path).unwrap().modified().unwrap().into();
            t.format("%Y-%m-%d %H:%M").to_string()
        };

        assert_eq!(
            last_active_among(&[older.clone(), newer.clone()]),
            Some(shown(&newer)),
            "只看给的两个文件，取新的那个"
        );
        assert_eq!(
            last_active_among(&regular_files(&tmp, &HashSet::new())),
            Some(shown(&skipped)),
            "整目录看仍是第三个"
        );
        assert_eq!(
            last_active_among(&regular_files(&tmp, &HashSet::from([last_group(3)]))),
            Some(shown(&newer)),
            "文件名里带着打了标的会话号的那个文件不看"
        );
        assert_eq!(last_active_among(&[]), None);

        let _ = fs::remove_dir_all(&tmp);
    }

    /// v0.10.3 需求4：认法三条的正反例——路径段、名字前缀、系统临时目录；真项目不误伤。
    /// 判别线：认法恒 false（stub）→ 每个正例断言红；把真认法接上 → 绿。
    #[test]
    fn test_leftover_projects_are_recognized_by_location_or_name() {
        // ① 路径里有一段是一次性测试项目根：两种斜杠、大小写都认。
        assert!(is_test_leftover_project(
            "e2e-wt-1--367510",
            r"C:\Users\u\.jishu-hub-e2e-projects\e2e-wt-1--367510"
        ));
        assert!(is_test_leftover_project(
            "some-name",
            "C:/Users/u/.JISHU-HUB-E2E-PROJECTS/some-name"
        ));
        // ② 目录名以 e2e- 开头（项目被挪到别处时靠这条兜住）；只认名字开头，不认中间。
        assert!(is_test_leftover_project(
            "e2e-tabclose-a-118973",
            r"D:\elsewhere\e2e-tabclose-a-118973"
        ));
        assert!(!is_test_leftover_project("re2e-x", r"D:\elsewhere\re2e-x"));
        // ③ 系统临时目录之下。
        let temp = std::env::temp_dir().join("jishu-sf5-491481-W5p0TF");
        assert!(is_test_leftover_project(
            "jishu-sf5-491481-W5p0TF",
            &temp.to_string_lossy()
        ));
        // 不误伤：真项目、默认空间（路径写死——default_workspace_root() 现读 JISHU_HUB_HOME，
        // 并行测试改过它之后会残留，那会把这条反例带进临时目录）、名字带 e2e 但不在开头不在测试根下的。
        assert!(!is_test_leftover_project(
            "jishu-hub",
            r"D:\MyCodes\jishu-hub"
        ));
        assert!(!is_test_leftover_project(
            DEFAULT_WORKSPACE_PRESET_NAME,
            r"C:\Users\u\.jishu-hub\JishuProjects"
        ));
        assert!(!is_test_leftover_project("guide", r"D:\docs\e2e-guide"));
    }

    /// v0.10.0 需求2 装包后反馈：Claude Code 这边的项目扫描——打了标的主智能体会话不算数；目录里有会话文件
    /// 但全是打了标的 → 这个目录不算项目；一个会话文件都没有的目录照旧算（打开过就有记录目录）。
    /// 判别线：去掉「全是打了标的就不算」→ 第一个断言红；会话数把打了标的也算进去 → 第二个断言红。
    #[test]
    fn claude_project_scan_leaves_out_marked_lead_sessions() {
        let tmp = std::env::temp_dir().join("jishu-test-claude-lead-marks");
        let _ = fs::remove_dir_all(&tmp);
        let only_lead = tmp.join("D--only-lead");
        let mixed = tmp.join("D--mixed");
        let no_sessions = tmp.join("D--no-sessions");
        for dir in [&only_lead, &mixed, &no_sessions] {
            fs::create_dir_all(dir).unwrap();
        }
        let marked_id = "0199aaaa-0000-7000-8000-000000000001";
        let ordinary_id = "0199bbbb-0000-7000-8000-000000000002";
        fs::write(only_lead.join(format!("{marked_id}.jsonl")), "{}").unwrap();
        fs::write(mixed.join(format!("{marked_id}.jsonl")), "{}").unwrap();
        fs::write(mixed.join(format!("{ordinary_id}.jsonl")), "{}").unwrap();
        let lead = HashSet::from([marked_id.to_string()]);

        assert!(
            parse_project(&tmp, "D--only-lead", &lead).is_none(),
            "目录里有会话文件、但全是打了标的主智能体会话 → 不算项目"
        );
        let project = parse_project(&tmp, "D--mixed", &lead).expect("有普通会话的目录照常是项目");
        assert_eq!(project.session_count, 1, "会话数只算没打标的");
        assert!(project.last_active.is_some());
        let empty =
            parse_project(&tmp, "D--no-sessions", &lead).expect("没有会话文件的记录目录照旧算");
        assert_eq!(empty.session_count, 0);
        assert_eq!(empty.last_active, None);

        let _ = fs::remove_dir_all(&tmp);
    }
}

// --- v0.10.3 需求7：清单把登记簿里的目录列出来（还没有会话也算项目） ---

#[cfg(test)]
mod manual_registry_scan_tests {
    use super::*;

    /// 登记簿（manual_projects.json）和「已移除」清单（hidden_projects.json）换到临时目录：这几个用例会往里
    /// 登记、隐藏，不能碰开发机真实的 `~/.jishu-hub`。持共享测试锁——同一进程里动这些文件的测试串行。
    fn registry_lock_with_temp_state() -> (tempfile::TempDir, std::sync::MutexGuard<'static, ()>) {
        let guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        crate::hub::set_state_dir_for_test(Some(dir.path().to_path_buf()));
        (dir, guard)
    }

    /// 需求7 做法第 2 条：扫项目清单时，登记簿里目录还在的，即使还没有会话也列出来。内置智能体的扫描只认
    /// 有会话文件的目录，别的家没扫过它——空目录原先谁都不列（切走标签就没了）。合并扫描补上登记簿这个来源
    /// 之后，清单里就有它。判别线（这条单测直调函数，接线那一行由全量盖）：补列这一步没生效（函数早退）→
    /// 第一个断言红；补列不认「已在清单里」的去重 → 最后一个断言红（claude 那一路列出过的会重复两份）。
    #[test]
    fn scan_lists_a_registry_directory_even_without_any_session() {
        let (_state, _lock) = registry_lock_with_temp_state();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_string_lossy().to_string();
        crate::hub::add_manual_project(&path).unwrap();

        // 各智能体都扫不出它：空目录、没有会话，内置智能体的扫描不认（清单从空开始）
        let mut listed: Vec<Project> = Vec::new();
        append_manual_registry_projects(&mut listed);
        assert_eq!(listed.len(), 1, "登记簿里的空目录要在清单里");
        assert_eq!(listed[0].session_count, 0, "还没有会话：会话数 0");
        assert_eq!(listed[0].last_active, None);
        assert_eq!(listed[0].encoded_name, encode_project_path(&path));
        assert_eq!(
            listed[0].name,
            dir.path().file_name().unwrap().to_string_lossy(),
            "项目名就是目录名"
        );

        // 合并（真实扫描的下一步）：还是一份，排序不打没活跃时间的项目挤掉
        let merged = merge_projects(listed.clone());
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].encoded_name, listed[0].encoded_name);

        // 已经在清单里的不重复（比如 claude 那一路已经把它列出来了）
        append_manual_registry_projects(&mut listed);
        assert_eq!(listed.len(), 1, "登记簿补列不重复记已经在清单里的");

        crate::hub::set_state_dir_for_test(None);
    }

    /// 需求7 验收 7：登记簿里目录已经不存在了的条目，不出现在项目清单里；「已移除」（hidden）的也不列——
    /// 登记簿还留着它（移除不清登记簿），但清单不给它列条目。判别线：补列不认「目录在不在」（删目录那一条
    /// 混进来）→ 第一组断言红；「已移除」那一条靠的是 merge_projects 既有过滤，挡的改动在合并不再查 hidden
    /// 时红。
    #[test]
    fn removed_or_deleted_registry_entries_do_not_show_up() {
        let (_state, _lock) = registry_lock_with_temp_state();
        let parent = tempfile::tempdir().unwrap();
        let gone_dir = parent.path().join("r7-gone");
        let removed_dir = parent.path().join("r7-removed");
        let kept_dir = parent.path().join("r7-kept");
        for dir in [&gone_dir, &removed_dir, &kept_dir] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let as_str = |p: &Path| p.to_string_lossy().to_string();
        for dir in [&gone_dir, &removed_dir, &kept_dir] {
            crate::hub::add_manual_project(&as_str(dir)).unwrap();
        }
        // 「已移除」按编码名记（移除项目走的就是这一条，登记簿不动）
        crate::hub::hide_project(&encode_project_path(&as_str(&removed_dir))).unwrap();
        // 目录已经删掉的条目
        std::fs::remove_dir_all(&gone_dir).unwrap();

        let mut listed: Vec<Project> = Vec::new();
        append_manual_registry_projects(&mut listed);
        let merged = merge_projects(listed);
        let names: Vec<String> = merged.iter().map(|p| p.encoded_name.clone()).collect();
        assert!(
            !names.contains(&encode_project_path(&as_str(&gone_dir))),
            "目录已经不存在的条目不进清单（实际：{names:?}）"
        );
        assert!(
            !names.contains(&encode_project_path(&as_str(&removed_dir))),
            "「已移除」的条目不进清单（实际：{names:?}）"
        );
        assert_eq!(
            names,
            vec![encode_project_path(&as_str(&kept_dir))],
            "还在的照旧列"
        );

        crate::hub::set_state_dir_for_test(None);
    }
}
