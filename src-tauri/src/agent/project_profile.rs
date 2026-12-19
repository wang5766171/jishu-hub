//! 项目画像（v0.10.1 需求5）：按项目顶层文件认技术栈，三层标签的合并与存取。
//!
//! 产品语义（用户裁决 2026-12-05）：新对话的自动推荐是纯自动的，必须和当前项目
//! 对得上、宁缺毋滥——所以先认项目，再谈推荐。项目标签有三个来源，取并集，每个
//! 标签记着是谁打的：
//! - **文件**：hub 按项目顶层文件认「用什么写的」（本模块的文件识别）；
//! - **智能体**：在日常会话里补「是做什么的」（`jishu-cli project tags add`）；
//! - **手工**：用户在管理页增删。
//!
//! 识别口径：**只认随包对照表里有的，认不出就不打、不猜**；只看项目顶层（一次
//! read_dir 加几个小清单文件），开销可忽略。文件是事实，每次读取重算并覆盖旧的
//! 文件标签。对照表是单一真源：`resources/project-profile/tech-stack.json`
//!（编译期内嵌；结构非法 fail loud——与精选名单同一个规矩）。
//!
//! 合并规则（`merge_row`）：文件标签每次重算时覆盖旧的文件标签；智能体标签只增
//! 不减；手工标签谁都不覆盖；用户手工删掉的标签进「已移除」清单，不再当作依据，
//! 文件识别与智能体都加不回来（只有用户自己再加回来才解除）。
//!
//! 存储：自己的小库 `project_profiles.db`（需求6「数据迁移精简」起与 equipment.db
//! 分家）：用户手工加、手工删的标签是不可再生数据——库带版本号、只原地升级、
//! 永不 DROP 重建（守卫护着）。文件标签与智能体标签可再生，但和手工标签合在
//! 一行里，跟着这张表一起保。旧表留在 equipment.db 里不删（回滚窗口用），搬
//! 家由迁移 `v0_10_2_project_profiles_move.rs` 一次完成。
//! 项目键 = 规范化后的绝对路径（与 `jishu-cli memory` 的项目键同一算法）。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

const STACK_JSON: &str = include_str!("../../resources/project-profile/tech-stack.json");

/// 标签来源：文件识别。
pub const SOURCE_FILE: &str = "file";
/// 标签来源：智能体打标。
pub const SOURCE_AGENT: &str = "agent";
/// 标签来源：用户手工增删。
pub const SOURCE_MANUAL: &str = "manual";

/// 单个标签的长度上限（字符数）：超过的截掉——标签是短语，不是句子。
const MAX_TAG_CHARS: usize = 40;

// ── 对照表 ──────────────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct TagRule {
    #[serde(default)]
    files: Vec<String>,
    #[serde(default)]
    globs: Vec<String>,
    #[serde(default)]
    tag: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    /// 同时认出这个标签时，本标签不生效（typescript 在，就不算 javascript）。
    #[serde(default)]
    superseded_by: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct FrameworkRule {
    manifests: Vec<String>,
    dep: String,
    tags: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PlatformRule {
    #[serde(default)]
    files: Vec<String>,
    #[serde(default)]
    dirs: Vec<String>,
    tags: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct LooseRule {
    exts: Vec<String>,
    tag: String,
    #[serde(default)]
    superseded_by: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SceneRule {
    scene: String,
    tag: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct StackTable {
    _meta: serde_json::Value,
    languages: Vec<TagRule>,
    #[serde(default)]
    frameworks: Vec<FrameworkRule>,
    #[serde(default)]
    platforms: Vec<PlatformRule>,
    #[serde(default)]
    loose_files: Vec<LooseRule>,
    #[serde(default = "default_loose_threshold")]
    loose_threshold: usize,
    generic: GenericRule,
    #[serde(default)]
    scenes: Vec<SceneRule>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct GenericRule {
    tag: String,
}

fn default_loose_threshold() -> usize {
    2
}

/// 出厂对照表（编译期内嵌）按声明的结构解析。解析失败返回 Err 不 panic
///（评审修复 C21：真坏了不该在 async 命令里 panic，那条发送会挂住）。
fn parse_stack_table(json: &str) -> Result<StackTable, String> {
    serde_json::from_str(json).map_err(|e| {
        format!("tech-stack.json 结构非法（项目画像对照表解析失败，检查字段拼写）: {e}")
    })
}

/// 对照表解析一次，全进程一份（首用解析）。真坏了——构建产物坏了，运行时没有
/// 别的路会改它——记一次日志，按「识别不了技术栈」处理（评审修复 C21）。
fn table() -> Result<&'static StackTable, &'static str> {
    static TABLE: std::sync::OnceLock<Result<StackTable, &'static str>> =
        std::sync::OnceLock::new();
    TABLE
        .get_or_init(|| match parse_stack_table(STACK_JSON) {
            Ok(table) => Ok(table),
            Err(e) => {
                log::error!("[project-profile] {e}；本版本识别不了技术栈，文件标签按空处理");
                Err("tech-stack.json 解析失败：识别不了技术栈")
            }
        })
        .as_ref()
        .map_err(|reason| *reason)
}

fn rule_tags(rule: &TagRule) -> Vec<String> {
    let mut out = rule.tags.clone();
    if let Some(tag) = &rule.tag {
        out.push(tag.clone());
    }
    out
}

// ── 文件识别 ────────────────────────────────────────────────────────────────

fn ext_of(name: &str) -> String {
    name.rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default()
}

/// 只认结尾通配的 glob（`*.csproj`）：文件名以 `*` 之后的部分结尾即命中。
fn glob_matches(glob: &str, lower_name: &str) -> bool {
    glob.strip_prefix('*')
        .filter(|tail| !tail.is_empty())
        .is_some_and(|tail| lower_name.ends_with(&tail.to_ascii_lowercase()))
}

/// 清单文件读进字符串（只读前 512KB：依赖段在头部，超大锁文件不必读完）。
fn read_manifest(dir: &Path, lower_name: &str) -> Option<String> {
    use std::io::Read;
    let file = std::fs::File::open(dir.join(lower_name)).ok()?;
    let mut text = String::new();
    file.take(512 * 1024).read_to_string(&mut text).ok()?;
    Some(text)
}

fn is_ident(s: &str) -> bool {
    !s.is_empty()
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
}

/// 取一个「看起来像包名」的串：字母数字开头，由字母数字与 `_ - .` 组成。
/// `>=1.0`、`==2` 这类版本串开头是符号，得到空串，不算。
fn leading_package_name(s: &str) -> Option<String> {
    let rest = s.trim_start_matches(|c: char| c.is_whitespace() || matches!(c, '[' | '\'' | '"'));
    let name: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        .collect();
    name.chars()
        .next()
        .is_some_and(|c| c.is_ascii_alphanumeric())
        .then(|| name.to_ascii_lowercase())
}

/// TOML 的键（`name = …` 形式的每一行）+ 行内表里改名后的真名（`package = "x"`）。
fn toml_dep_names(text: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    for line in text.lines() {
        let t = line.trim();
        if t.starts_with('#') || t.starts_with('[') {
            continue;
        }
        if let Some((key, _)) = t.split_once('=') {
            let key = key.trim();
            if is_ident(key) {
                out.insert(key.to_ascii_lowercase());
            }
        }
        // Cargo 改名依赖：`foo = { package = "real-name", version = "1" }`
        if let Some((_, after)) = t.split_once("package") {
            if let Some(rest) = after.trim_start().strip_prefix('=') {
                if let Some(name) = leading_package_name(rest) {
                    out.insert(name);
                }
            }
        }
    }
    out
}

/// JSON 清单（package.json / composer.json）：依赖段的键。只看顶层、`packages`
/// 工作区各包这两层的依赖段；清单里嵌的脚本、配置对象不算依赖。
fn json_dep_names(text: &str) -> HashSet<String> {
    const SECTIONS: [&str; 6] = [
        "dependencies",
        "devdependencies",
        "peerdependencies",
        "optionaldependencies",
        "require",
        "require-dev",
    ];
    let mut out = HashSet::new();
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
        return out;
    };
    let mut collect = |node: &serde_json::Value| {
        if let Some(obj) = node.as_object() {
            for (key, _) in obj {
                out.insert(key.to_ascii_lowercase());
            }
        }
    };
    let mut roots: Vec<&serde_json::Value> = vec![&value];
    if let Some(packages) = value.get("packages").and_then(|p| p.as_object()) {
        for (_, pkg) in packages {
            roots.push(pkg);
        }
    }
    for root in roots {
        if let Some(obj) = root.as_object() {
            for (name, child) in obj {
                if SECTIONS.contains(&name.to_ascii_lowercase().as_str()) {
                    collect(child);
                }
            }
        }
    }
    out
}

/// requirements.txt：每行开头的包名（`Django>=4.2`、`package[extra]==1`）。
fn requirement_names(text: &str) -> HashSet<String> {
    text.lines()
        .filter_map(|line| {
            let line = line
                .split('#')
                .next()
                .unwrap_or("")
                .split(';')
                .next()
                .unwrap_or("")
                .trim();
            if line.starts_with('-') {
                return None;
            }
            let base = line
                .split(['[', '=', '<', '>', '!', '~', ' ', '\t'])
                .next()
                .unwrap_or("")
                .trim();
            is_ident(base).then(|| base.to_ascii_lowercase())
        })
        .collect()
}

/// pyproject.toml：TOML 键（Poetry 的 `[tool.poetry.dependencies]` 逐行是键）
/// 加上依赖清单行里的字符串（PEP 621 / uv 的 `dependencies = ["a", "b"]`——
/// 清单可以跨多行，每一行一个带引号的依赖）。
fn pyproject_dep_names(text: &str) -> HashSet<String> {
    let mut out = toml_dep_names(text);
    let mut in_list = false;
    for line in text.lines() {
        let t = line.trim();
        if t.starts_with('#') {
            continue;
        }
        if in_list {
            if t.starts_with(']') {
                in_list = false;
            }
            // 按引号切开：奇数下标的片段是引号里面的内容。
            for (i, piece) in t.split('"').enumerate() {
                if i % 2 == 1 {
                    if let Some(name) = leading_package_name(piece) {
                        out.insert(name);
                    }
                }
            }
            continue;
        }
        let Some((key, value)) = t.split_once('=') else {
            continue;
        };
        if !key.trim().contains("dependencies") {
            continue;
        }
        for (i, piece) in value.split('"').enumerate() {
            if i % 2 == 1 {
                if let Some(name) = leading_package_name(piece) {
                    out.insert(name);
                }
            }
        }
        // 清单开了头还没收尾：后面几行都是清单里的项。
        if value.trim_start().starts_with('[') && !value.contains(']') {
            in_list = true;
        }
    }
    out
}

/// go.mod：`require` 里的模块路径（带 `/` 与 `.` 的那些记号；版本号不带 `/`）。
fn gomod_dep_paths(text: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    let mut in_block = false;
    for line in text.lines() {
        let t = line.trim();
        if t.starts_with("//") || t.is_empty() {
            continue;
        }
        if t == ")" {
            in_block = false;
            continue;
        }
        let body = match t.strip_prefix("require") {
            Some(rest) => rest.trim(),
            None if in_block => t,
            None => continue,
        };
        if body.ends_with('(') {
            in_block = true;
            continue;
        }
        for token in body.split_whitespace() {
            let lower = token.to_ascii_lowercase();
            if lower.contains('/') && lower.contains('.') && !lower.starts_with('v') {
                out.insert(lower);
            }
        }
    }
    out
}

/// pubspec.yaml：缩进的 `key:` 行（依赖段里每个依赖一行）。
fn pubspec_dep_names(text: &str) -> HashSet<String> {
    text.lines()
        .filter_map(|line| {
            if line.trim_start() == line {
                return None;
            }
            let (key, _) = line.trim().split_once(':')?;
            is_ident(key.trim()).then(|| key.trim().to_ascii_lowercase())
        })
        .collect()
}

/// Gemfile：`gem "rails", "~> 7"` 每行一个。
fn gemfile_dep_names(text: &str) -> HashSet<String> {
    text.lines()
        .filter_map(|line| {
            line.trim()
                .strip_prefix("gem ")
                .and_then(leading_package_name)
        })
        .collect()
}

/// 清单文件 → 依赖名集合（全部小写）。认不出的清单类型按 TOML 键处理。
fn dependency_names(lower_name: &str, text: &str) -> HashSet<String> {
    match lower_name {
        "package.json" | "composer.json" => json_dep_names(text),
        "requirements.txt" => requirement_names(text),
        "pyproject.toml" => pyproject_dep_names(text),
        "go.mod" => gomod_dep_paths(text),
        "pubspec.yaml" => pubspec_dep_names(text),
        "gemfile" => gemfile_dep_names(text),
        _ => toml_dep_names(text),
    }
}

fn push_tag(tags: &mut Vec<String>, seen: &mut HashSet<String>, tag: &str) {
    if seen.insert(tag.to_string()) {
        tags.push(tag.to_string());
    }
}

/// 按项目文件认技术栈（以顶层为主；规则里带路径的文件按路径判，见 `has_file`）：
/// 返回排序去重后的标签清单（对照表里没有的认不出，返回空）。目录不存在或读不出来
/// → 空（不报错：认不出就不打）。
pub fn detect_file_tags(dir: &Path) -> Vec<String> {
    // 对照表解析不了（table() 已记过一次日志）：识别不了技术栈是明确状态——
    // 文件标签为空，画像只剩智能体与手工两类来源（评审修复 C21）。
    let Ok(t) = table() else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut names: Vec<(String, bool)> = Vec::new();
    for entry in entries.flatten() {
        let lower = entry.file_name().to_string_lossy().to_ascii_lowercase();
        let is_dir = entry.file_type().map(|k| k.is_dir()).unwrap_or(false);
        names.push((lower, is_dir));
    }
    let has_file = |name: &str| {
        // 带路径的（如 `src-tauri/Cargo.toml`）按相对项目的真实路径判——Tauri 应用的
        // Rust 清单在子目录里，只比顶层清单认不出它；不带路径的只认顶层清单。
        if name.contains('/') || name.contains('\\') {
            dir.join(name).is_file()
        } else {
            names
                .iter()
                .any(|(n, dir)| !dir && n == &name.to_ascii_lowercase())
        }
    };
    // 目录按真实路径判（可以是嵌套的，如 `.github/workflows`）；文件默认只认顶层清单，
    // 规则里写了路径的才按路径判。
    let has_dir = |name: &str| dir.join(name.to_ascii_lowercase()).is_dir();

    let mut tags: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    // 被替代的标签 → 替代它的标签（typescript 在，就不算 javascript）。
    let mut supersede: Vec<(String, String)> = Vec::new();
    // 依赖名按清单文件缓存：同一份清单只读一次。
    let mut manifests: HashMap<String, HashSet<String>> = HashMap::new();

    // 语言：清单文件（规则里带路径的按路径判）。
    let mut code_seen = false;
    for rule in &t.languages {
        let hit = rule.files.iter().any(|file| has_file(file))
            || names
                .iter()
                .any(|(n, dir)| !dir && rule.globs.iter().any(|g| glob_matches(g, n)));
        if !hit {
            continue;
        }
        code_seen = true;
        for tag in rule_tags(rule) {
            push_tag(&mut tags, &mut seen, &tag);
        }
        if let Some(by) = &rule.superseded_by {
            for tag in rule_tags(rule) {
                supersede.push((tag, by.clone()));
            }
        }
    }

    // 框架与运行时：清单文件里出现某依赖（整名或路径尾段相等，不分大小写）。
    for rule in &t.frameworks {
        let Some(lower) = rule
            .manifests
            .iter()
            .map(|m| m.to_ascii_lowercase())
            .find(|m| has_file(m))
        else {
            continue;
        };
        let deps = manifests.entry(lower.clone()).or_insert_with(|| {
            read_manifest(dir, &lower)
                .map(|text| dependency_names(&lower, &text))
                .unwrap_or_default()
        });
        let dep = rule.dep.to_ascii_lowercase();
        if deps
            .iter()
            .any(|d| d == &dep || d.ends_with(&format!("/{dep}")))
        {
            for tag in &rule.tags {
                push_tag(&mut tags, &mut seen, tag);
            }
        }
    }

    // 平台与场景：顶层文件 / 目录。
    for rule in &t.platforms {
        if rule.files.iter().any(|file| has_file(file)) || rule.dirs.iter().any(|dir| has_dir(dir))
        {
            for tag in &rule.tags {
                push_tag(&mut tags, &mut seen, tag);
            }
        }
    }

    // 没有任何清单文件：顶层同类源码文件达到阈值也认（单个弱文件不定论）。
    if !code_seen {
        let mut counts: HashMap<&str, usize> = HashMap::new();
        for (n, dir) in &names {
            if *dir {
                continue;
            }
            let ext = ext_of(n);
            for rule in &t.loose_files {
                if rule.exts.iter().any(|e| e == &ext) {
                    *counts.entry(rule.tag.as_str()).or_default() += 1;
                }
            }
        }
        for rule in &t.loose_files {
            if counts.get(rule.tag.as_str()).copied().unwrap_or(0) >= t.loose_threshold {
                code_seen = true;
                push_tag(&mut tags, &mut seen, &rule.tag);
                if let Some(by) = &rule.superseded_by {
                    supersede.push((rule.tag.clone(), by.clone()));
                }
            }
        }
    }

    if code_seen {
        push_tag(&mut tags, &mut seen, &t.generic.tag);
    }

    // 粗场景识别的结果并入（办公 / 视频 / 数据分析 / 内容创作；编程由「开发」表达）。
    if let Some(scene) = super::workspace_scene::detect_workspace_scene(dir) {
        if let Some(rule) = t.scenes.iter().find(|r| r.scene == scene.scene) {
            push_tag(&mut tags, &mut seen, &rule.tag);
        }
    }

    // 同时认出替代者时去掉被替代的（typescript 在，就不算 javascript）。
    let present: HashSet<String> = tags.iter().cloned().collect();
    tags.retain(|tag| {
        !supersede
            .iter()
            .any(|(loser, winner)| loser == tag && present.contains(winner))
    });
    tags.sort();
    tags
}

// ── 项目键 ──────────────────────────────────────────────────────────────────

/// 路径的词法整理：去掉 `.` 与多余的分割符，`a/..` 抵消——canonicalize 用不上
/// （目录不存在）时也让同一个路径得到同一个键。
fn lexical_clean(path: &Path) -> PathBuf {
    let mut out: Vec<std::ffi::OsString> = Vec::new();
    for comp in path.components() {
        match comp {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                // 抵消前一段；根下面抵消不了的原样留着。
                if out.len() > 1 {
                    out.pop();
                }
            }
            other => out.push(other.as_os_str().to_os_string()),
        }
    }
    out.into_iter().collect()
}

/// 项目键：规范化成绝对路径（与 `jishu-cli memory` 的项目键同一算法）——目录
/// 存在时取规范路径，否则取词法整理后的绝对路径。相对路径按当前目录补全。
pub fn normalize_project_key(project: &str) -> String {
    let path = Path::new(project);
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };
    match abs.canonicalize() {
        Ok(p) => p.to_string_lossy().to_string(),
        Err(_) => lexical_clean(&abs).to_string_lossy().to_string(),
    }
}

/// 给人看的项目路径：去掉 Windows 规范路径的 `\\?\` 前缀。
pub fn display_path(key: &str) -> String {
    if let Some(rest) = key.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    key.strip_prefix(r"\\?\").unwrap_or(key).to_string()
}

// ── 标签文本 ────────────────────────────────────────────────────────────────

/// 标签文本规范化：去首尾空白、连续空白收成一个、ASCII 转小写、超长截断。
/// 规范化后没有任何字母数字或汉字的，不算标签（返回 None）。
pub fn normalize_tag(raw: &str) -> Option<String> {
    let mut tag: String = String::new();
    let mut last_space = false;
    for ch in raw.trim().chars() {
        if ch.is_whitespace() {
            if !last_space && !tag.is_empty() {
                tag.push(' ');
            }
            last_space = true;
        } else {
            tag.extend(ch.to_lowercase());
            last_space = false;
        }
    }
    let tag: String = tag.chars().take(MAX_TAG_CHARS).collect();
    tag.chars().any(|c| c.is_alphanumeric()).then_some(tag)
}

// ── 存取（project_profiles.db · project_profiles） ──────────────────────────

/// db 路径（测试隔离：JISHU_PROJECT_PROFILES_DB 重定向——与 extensions_db 同模式）。
pub(crate) fn db_path() -> PathBuf {
    if let Ok(p) = std::env::var("JISHU_PROJECT_PROFILES_DB") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    crate::agent::manifest::hub_home().join("project_profiles.db")
}

/// 当前程序支持的库版本（`PRAGMA user_version`）。库里有用户手工加、手工删的
/// 标签（不可再生）：**只原地升级，永不 DROP 重建**——以后改表结构时在
/// [`MIGRATION_STEPS`] 上补一步原地迁移。
pub const SCHEMA_VERSION: i64 = 1;

/// v1 建表（与 equipment.db 里那张旧表同构——搬家的行原样复制得进来）。
/// 两列 JSON 的含义：`tags` 是 `[{tag, source: file|agent|manual, at}]`；
/// `removed` 是用户手工删掉的标签清单（不再当作依据）。
const CREATE_V1: &str = "
CREATE TABLE IF NOT EXISTS project_profiles (
    project_path TEXT PRIMARY KEY,
    -- JSON：[{tag, source, at}]
    tags         TEXT NOT NULL DEFAULT '[]',
    -- JSON：[tag]，用户删过的
    removed      TEXT NOT NULL DEFAULT '[]',
    updated_at   INTEGER NOT NULL
);
";

/// (迁到哪一版, 这一级的语句, 失败时的说明)，按先后排。新建的库从 v0 起一级
/// 一级走到最新；以后加版本时在这里补一步原地迁移即可——不 DROP、不重建。
const MIGRATION_STEPS: [(i64, &str, &str); 1] = [(1, CREATE_V1, "初始化项目画像库失败")];

/// 这个库的连接出口。机枢与 `jishu-cli` 共用同一份库文件，都从这里走；
/// 开库先逐级迁移到 [`SCHEMA_VERSION`]。
fn with_conn<T>(f: impl FnOnce(&Connection) -> Result<T, rusqlite::Error>) -> Result<T, String> {
    let path = db_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let conn = Connection::open(&path).map_err(|e| format!("project_profiles.db 打开失败: {e}"))?;
    // 撞上另一个进程（jishu-cli / 搬家迁移）持锁时等一等，不直接报错。
    conn.busy_timeout(std::time::Duration::from_secs(3))
        .map_err(|e| format!("project_profiles.db busy_timeout 失败: {e}"))?;
    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(|e| format!("project_profiles.db WAL 失败: {e}"))?;
    migrate_to_current(&conn)?;
    f(&conn).map_err(|e| format!("project_profiles.db 操作失败: {e}"))
}

/// 逐级原地迁移到 [`SCHEMA_VERSION`]：每一级一个事务，语句和「版本号 = 这
/// 一级」同生同灭（与聚合会话库同款）。版本比程序新：报错不打开，不猜结构。
fn migrate_to_current(conn: &Connection) -> Result<(), String> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| format!("读取项目画像库版本失败: {e}"))?;
    if version > SCHEMA_VERSION {
        return Err(format!(
            "项目画像库的版本（{version}）高于当前程序支持的版本（{SCHEMA_VERSION}），请先升级应用"
        ));
    }
    let mut current = version;
    for (target, sql, failure) in MIGRATION_STEPS {
        if current >= target {
            continue;
        }
        let tx =
            rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)
                .map_err(|e| format!("{failure}：{e}"))?;
        tx.execute_batch(sql)
            .map_err(|e| format!("{failure}：{e}"))?;
        tx.execute_batch(&format!("PRAGMA user_version = {target};"))
            .map_err(|e| format!("{failure}：{e}"))?;
        tx.commit().map_err(|e| format!("{failure}：{e}"))?;
        current = target;
    }
    Ok(())
}

/// 搬家迁移的写入侧：把 equipment.db 旧表里的行原样复制进来——**只插入
/// 没有的行**（按项目键），已有的不动：连跑两遍结果一样（中途崩溃重跑不会
/// 把新库里已经改过的行冲回旧值）。
pub(crate) fn import_legacy_rows(rows: &[(String, String, String, i64)]) -> Result<(), String> {
    with_conn(|conn| {
        for (project_path, tags, removed, updated_at) in rows {
            conn.execute(
                "INSERT INTO project_profiles (project_path, tags, removed, updated_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(project_path) DO NOTHING",
                rusqlite::params![project_path, tags, removed, updated_at],
            )?;
        }
        Ok(())
    })
}

/// 一条项目标签：标签 + 来源（file / agent / manual）+ 打标时间（epoch 毫秒）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProfileTag {
    pub tag: String,
    pub source: String,
    pub at: i64,
}

/// 一个项目的画像。
#[derive(Debug, Clone, Serialize)]
pub struct ProjectProfile {
    /// 项目键（规范化后的绝对路径）。
    pub project_path: String,
    /// 给人看的项目路径。
    pub display_path: String,
    pub tags: Vec<ProfileTag>,
    /// 用户手工删掉的标签（不再当作依据；用户在这里能再加回来）。
    pub removed: Vec<String>,
    pub updated_at: i64,
}

/// 清单里的一行（管理页选项目用）：不重算文件标签，只读存着的。
#[derive(Debug, Clone, Serialize)]
pub struct ProjectProfileListItem {
    pub project_path: String,
    pub display_path: String,
    pub tags: Vec<ProfileTag>,
    pub updated_at: i64,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct Row {
    #[serde(default)]
    tags: Vec<ProfileTag>,
    #[serde(default)]
    removed: Vec<String>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn parse_row(tags_json: &str, removed_json: &str) -> Row {
    Row {
        tags: serde_json::from_str(tags_json).unwrap_or_default(),
        removed: serde_json::from_str(removed_json).unwrap_or_default(),
    }
}

/// 合并规则（纯函数）：「已移除」里的标签一律不算依据；文件标签覆盖旧的文件
/// 标签；智能体标签只增不减；手工标签谁都不覆盖。返回新行与是否有变化。
fn merge_row(row: Row, file_tags: &[String], now: i64) -> (Row, bool) {
    let removed: HashSet<String> = row.removed.iter().cloned().collect();
    // 旧行里还留着「已移除」的标签（手工删除那一刻之前存的）：丢掉它也算一次变化。
    let stale_dropped = row.tags.iter().any(|t| removed.contains(&t.tag));
    let mut kept: Vec<ProfileTag> = Vec::new();
    let mut old_file: HashSet<String> = HashSet::new();
    for tag in row.tags {
        if removed.contains(&tag.tag) {
            continue;
        }
        if tag.source == SOURCE_FILE {
            old_file.insert(tag.tag);
        } else {
            kept.push(tag);
        }
    }
    let existing: HashSet<String> = kept.iter().map(|t| t.tag.clone()).collect();
    let mut fresh: Vec<ProfileTag> = Vec::new();
    for tag in file_tags {
        if removed.contains(tag) || existing.contains(tag) {
            continue;
        }
        fresh.push(ProfileTag {
            tag: tag.clone(),
            source: SOURCE_FILE.to_string(),
            at: now,
        });
    }
    let new_file: HashSet<String> = fresh.iter().map(|t| t.tag.clone()).collect();
    let changed = new_file != old_file || stale_dropped;
    kept.extend(fresh);
    (
        Row {
            tags: kept,
            removed: row.removed,
        },
        changed,
    )
}

fn load_row(conn: &rusqlite::Connection, key: &str) -> Result<(Row, i64), rusqlite::Error> {
    use rusqlite::OptionalExtension;
    conn.query_row(
        "SELECT tags, removed, updated_at FROM project_profiles WHERE project_path = ?1",
        [key],
        |r| {
            Ok((
                parse_row(&r.get::<_, String>(0)?, &r.get::<_, String>(1)?),
                r.get(2)?,
            ))
        },
    )
    .optional()
    .map(|found| found.unwrap_or_else(|| (Row::default(), 0)))
}

fn save_row(conn: &rusqlite::Connection, key: &str, row: &Row) -> Result<(), rusqlite::Error> {
    let tags = serde_json::to_string(&row.tags).unwrap_or_else(|_| "[]".into());
    let removed = serde_json::to_string(&row.removed).unwrap_or_else(|_| "[]".into());
    conn.execute(
        "INSERT INTO project_profiles (project_path, tags, removed, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(project_path) DO UPDATE SET
           tags = excluded.tags, removed = excluded.removed, updated_at = excluded.updated_at",
        rusqlite::params![key, tags, removed, now_ms()],
    )?;
    Ok(())
}

fn profile_of(key: &str, row: Row, updated_at: i64) -> ProjectProfile {
    ProjectProfile {
        project_path: key.to_string(),
        display_path: display_path(key),
        tags: row.tags,
        removed: row.removed,
        updated_at,
    }
}

/// 一次画像变更要做的事。
enum Op {
    /// 只按文件重算（读取时都会做）。
    Refresh,
    /// 智能体加标签（只能加，不能删；用户删过的加不回来）。
    AddAgent(Vec<String>),
    /// 用户加一个标签（同时把它从「已移除」里解除）。
    AddManual(String),
    /// 用户删一个标签（进「已移除」，谁都不再当它是依据）。
    RemoveManual(String),
}

/// 读一次画像 = 重算文件标签 + 合并 + 可选的一次变更。返回画像与这次新加的标签。
fn mutate(project: &str, op: Op) -> Result<(ProjectProfile, Vec<String>), String> {
    let key = normalize_project_key(project);
    let file_tags = detect_file_tags(Path::new(&key));
    with_conn(|conn| {
        // 读—合并—写放进同一个 IMMEDIATE 事务（评审修复 C16）：一进来就取写
        // 锁，「两个写方读出同一份再各写各的」不再互相覆盖——管理页删标签和
        // 智能体加标签同时落，删掉的那个不会又回来。jishu-cli 是另一个进程，
        // 只靠 busy_timeout 排队挡不住这种丢失。
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let txn = || -> Result<(ProjectProfile, Vec<String>), rusqlite::Error> {
            let (row, _) = load_row(conn, &key)?;
            let now = now_ms();
            let (mut row, mut changed) = merge_row(row, &file_tags, now);
            let mut added: Vec<String> = Vec::new();
            match op {
                Op::Refresh => {}
                Op::AddAgent(raw) => {
                    for tag in raw.iter().filter_map(|t| normalize_tag(t)) {
                        // 用户手工删过的优先：智能体加不回来。已有的（任何来源）不重复。
                        if row.removed.contains(&tag) || row.tags.iter().any(|t| t.tag == tag) {
                            continue;
                        }
                        row.tags.push(ProfileTag {
                            tag: tag.clone(),
                            source: SOURCE_AGENT.to_string(),
                            at: now,
                        });
                        added.push(tag);
                        changed = true;
                    }
                }
                Op::AddManual(tag) => {
                    if let Some(tag) = normalize_tag(&tag) {
                        row.removed.retain(|t| t != &tag);
                        match row.tags.iter_mut().find(|t| t.tag == tag) {
                            // 已经在画像里（文件或智能体打的）：升为手工——手工标签谁都不覆盖。
                            Some(existing) => {
                                if existing.source != SOURCE_MANUAL {
                                    existing.source = SOURCE_MANUAL.to_string();
                                    changed = true;
                                }
                            }
                            None => {
                                row.tags.push(ProfileTag {
                                    tag: tag.clone(),
                                    source: SOURCE_MANUAL.to_string(),
                                    at: now,
                                });
                                added.push(tag);
                                changed = true;
                            }
                        }
                    }
                }
                Op::RemoveManual(tag) => {
                    if let Some(tag) = normalize_tag(&tag) {
                        let before = row.tags.len();
                        row.tags.retain(|t| t.tag != tag);
                        if before != row.tags.len() {
                            changed = true;
                        }
                        if !row.removed.contains(&tag) {
                            row.removed.push(tag);
                            changed = true;
                        }
                    }
                }
            }
            if changed {
                save_row(conn, &key, &row)?;
            }
            Ok((profile_of(&key, row, now), added))
        };
        match txn() {
            Ok(result) => {
                conn.execute_batch("COMMIT")?;
                Ok(result)
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    })
}

/// 读一个项目的画像：先按文件重算一遍，再返回合并后的标签。
pub fn profile_get(project: &str) -> Result<ProjectProfile, String> {
    mutate(project, Op::Refresh).map(|(profile, _)| profile)
}

/// 智能体给项目加标签（可多个）。返回合并后的画像与这次真正新加的标签
///（重复的、用户删过的不计入）。
pub fn profile_add_agent(
    project: &str,
    tags: &[String],
) -> Result<(ProjectProfile, Vec<String>), String> {
    mutate(project, Op::AddAgent(tags.to_vec()))
}

/// 用户给项目加一个标签。返回合并后的画像与这次真正新加的标签。
pub fn profile_add_manual(
    project: &str,
    tag: &str,
) -> Result<(ProjectProfile, Vec<String>), String> {
    mutate(project, Op::AddManual(tag.to_string()))
}

/// 用户删一个项目的标签（任何来源都能删）。
pub fn profile_remove_manual(project: &str, tag: &str) -> Result<ProjectProfile, String> {
    mutate(project, Op::RemoveManual(tag.to_string())).map(|(profile, _)| profile)
}

/// 存着的画像清单（有过标签的项目）。
pub fn profile_list() -> Result<Vec<ProjectProfileListItem>, String> {
    with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT project_path, tags, updated_at FROM project_profiles ORDER BY updated_at DESC",
        )?;
        let rows = stmt
            .query_map([], |r| {
                let project_path: String = r.get(0)?;
                let tags_json: String = r.get(1)?;
                Ok(ProjectProfileListItem {
                    display_path: display_path(&project_path),
                    project_path,
                    tags: parse_row(&tags_json, "[]").tags,
                    updated_at: r.get(2)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows.into_iter().filter(|p| !p.tags.is_empty()).collect())
    })
}

/// 一个项目存着的标签（只读库，不按文件重算；用户删过的不算）。
/// 给启动后的按项目预取用——那时候不想把每个项目的目录再扫一遍。
/// 路径先换成存的时候用的那把钥匙（[`normalize_project_key`]）：界面交来的是项目清单里的写法
/// （没有 `\\?\` 前缀、分隔符两种都可能有），拿原文去找一件都找不到。
pub fn profile_tags_stored(project: &str) -> Vec<String> {
    let found = with_conn(|conn| {
        let (row, _) = load_row(conn, &normalize_project_key(project))?;
        let removed: HashSet<String> = row.removed.iter().cloned().collect();
        Ok(row
            .tags
            .into_iter()
            .map(|tag| tag.tag)
            .filter(|tag| !removed.contains(tag))
            .collect::<Vec<_>>())
    });
    found.unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试隔离（与 equipment_db 同模式）：锁由测试持有整个周期——
    /// JISHU_PROJECT_PROFILES_DB 环境变量在并行测试间独占。全部落在临时目录里。
    /// 先开一次库（建表、定 WAL）——journal 模式的切换撞上别的连接持锁时是
    /// 立刻报错不吃 busy_timeout 的，后面的并发用例得在 WAL 已定的库上跑。
    fn temp_db(_guard: &std::sync::MutexGuard<'_, ()>) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var(
            "JISHU_PROJECT_PROFILES_DB",
            dir.path().join("project_profiles.db"),
        );
        with_conn(|_| Ok(())).unwrap();
        dir
    }

    fn lock() -> std::sync::MutexGuard<'static, ()> {
        crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    fn dir_with(files: &[&str], contents: &[(&str, &str)]) -> (tempfile::TempDir, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        for f in files {
            let p = tmp.path().join(f);
            if f.ends_with('/') {
                std::fs::create_dir_all(&p).unwrap();
            } else {
                std::fs::write(&p, "x").unwrap();
            }
        }
        for (name, body) in contents {
            std::fs::write(tmp.path().join(name), body).unwrap();
        }
        let path = tmp.path().to_path_buf();
        (tmp, path)
    }

    /// 四种目录样例（B01-CU-2）：jishu-hub 形态 / 纯 rust 库 / python 脚本目录 / 默认空间。
    #[test]
    fn four_directory_samples() {
        // ① jishu-hub 形态：Rust 清单在 src-tauri/ 下面（仓库顶层没有 Cargo.toml），
        //    package.json 含 react / vite / tailwind。
        let (_t, p) = dir_with(
            &["tsconfig.json", "src-tauri/"],
            &[
                (
                    "src-tauri/Cargo.toml",
                    "[package]\nname = \"jishu-hub\"\n\n[dependencies]\ntauri = { version = \"2\" }\n",
                ),
                (
                    "package.json",
                    "{\n  \"name\": \"jishu-hub\",\n  \"dependencies\": {\n    \"react\": \"^19\",\n    \"vite\": \"^6\"\n  },\n  \"devDependencies\": {\n    \"tailwindcss\": \"^4\"\n  }\n}\n",
                ),
            ],
        );
        // 返回的清单是排好序的（ASCII 在前，汉字按码位）。
        assert_eq!(
            detect_file_tags(&p),
            [
                "react",
                "rust",
                "tailwind",
                "tauri",
                "typescript",
                "vite",
                "开发",
                "桌面应用"
            ]
        );
        // ② 纯 rust 库。
        let (_t, p) = dir_with(
            &["src/"],
            &[(
                "Cargo.toml",
                "[package]\nname = \"lib\"\n\n[dependencies]\n",
            )],
        );
        assert_eq!(detect_file_tags(&p), ["rust", "开发"]);
        // ③ python 脚本目录（没有清单：顶层两个 .py 即成立）。
        let (_t, p) = dir_with(&["main.py", "util.py", "notes.md"], &[]);
        assert_eq!(detect_file_tags(&p), ["python", "开发"]);
        // ④ 默认空间（空目录 / 不存在的目录）：什么都不打。
        let (_t, p) = dir_with(&[], &[]);
        assert!(detect_file_tags(&p).is_empty());
        assert!(detect_file_tags(Path::new("Z:/不存在的目录/x")).is_empty());
    }

    /// 按项目预取只读存着的标签：界面交来的是项目清单里的路径写法（没有 `\\?\` 前缀、分隔符
    /// 两种都可能有），存的时候用的是规范路径——读的时候要按同一把钥匙找。2026-12-14 第十六个
    /// 测试包的包上冒烟抓到：启动预取在真机上一件都没查，日志写「没有可问的项目」。
    #[test]
    fn stored_tags_are_found_by_the_project_list_spelling_of_the_path() {
        let _guard = lock();
        let (t, p) = dir_with(
            &["Cargo.toml"],
            &[("Cargo.toml", "[package]\nname = \"x\"\n\n[dependencies]\n")],
        );
        let _dir = temp_db(&_guard);
        // 存：按一种写法（正斜杠）加一个手工标签。
        let spelled_with_slashes = p.to_string_lossy().replace('\\', "/");
        let (profile, _) = profile_add_manual(&spelled_with_slashes, "电子签章").unwrap();
        assert!(profile.tags.iter().any(|t| t.tag == "电子签章"));
        #[cfg(windows)]
        assert!(
            normalize_project_key(&spelled_with_slashes).starts_with(r"\\?\"),
            "存下来的键是规范路径"
        );
        // 读：项目清单里的两种写法读到的要一样，而且手工标签和按文件认出来的都在。
        let first = profile_tags_stored(&spelled_with_slashes);
        let second = profile_tags_stored(&p.to_string_lossy());
        assert_eq!(first, second, "两种写法读到的要一样");
        assert!(
            first.iter().any(|t| t == "电子签章") && first.iter().any(|t| t == "rust"),
            "按项目清单的写法来读也要找得到：{first:?}"
        );
        // 不认识的路径是空的。
        assert!(profile_tags_stored("Z:/不存在的目录/x").is_empty());
        drop(t);
    }

    /// jishu-hub 的真实布局：Rust 清单在 `src-tauri/` 下面，不在顶层——规则里带路径的
    /// 文件按相对路径判，rust 标签要认得出来（以前只比顶层清单，认不出）。
    #[test]
    fn file_rules_with_a_path_look_below_the_top_level() {
        let (_t, p) = dir_with(
            &["tsconfig.json", "src-tauri/"],
            &[
                (
                    "package.json",
                    "{\"devDependencies\":{\"@tauri-apps/cli\":\"2\"}}",
                ),
                ("src-tauri/Cargo.toml", "[package]\nname = \"app\"\n"),
            ],
        );
        let tags = detect_file_tags(&p);
        assert!(
            tags.contains(&"rust".to_string()),
            "认不出 src-tauri 下的 Cargo.toml：{tags:?}"
        );
        // 带路径的规则只认写明的那个位置：别处的同名文件不算。
        let (_t, p) = dir_with(&["other/"], &[("other/Cargo.toml", "[package]\n")]);
        assert!(!detect_file_tags(&p).contains(&"rust".to_string()));
    }

    /// 只认对照表：清单里不认识的依赖不打标签；typescript 在就不算 javascript；
    /// 平台目录、粗场景各自出标签。
    #[test]
    fn only_known_items_and_supersede() {
        let (_t, p) = dir_with(
            &[
                "tsconfig.json",
                "android/",
                ".github/workflows/",
                "Dockerfile",
            ],
            &[(
                "package.json",
                "{\"dependencies\":{\"unknown-lib\":\"1\",\"vue\":\"3\",\"electron\":\"^33\"}}",
            )],
        );
        assert_eq!(
            detect_file_tags(&p),
            [
                "ci",
                "docker",
                "electron",
                "typescript",
                "vue",
                "开发",
                "桌面应用",
                "移动端"
            ]
        );
        // 没有 tsconfig：算 javascript；单个弱文件（一个 .py）不定论。
        let (_t, p) = dir_with(
            &["one.py"],
            &[("package.json", "{\"dependencies\":{\"next\":\"15\"}}")],
        );
        assert_eq!(detect_file_tags(&p), ["javascript", "next", "开发"]);
        // 办公目录：粗场景并入标签。
        let (_t, p) = dir_with(&["计划.xlsx", "会议纪要.docx"], &[]);
        assert_eq!(detect_file_tags(&p), ["办公"]);
    }

    #[test]
    fn dependency_name_parsers() {
        let names = |file: &str, text: &str| dependency_names(file, text);
        assert!(names(
            "cargo.toml",
            "[dependencies]\naxum = \"0.7\"\nfoo = { package = \"real\", version = \"1\" }\n"
        )
        .contains("real"));
        assert!(names(
            "requirements.txt",
            "# 注释\nDjango>=4.2\npackage[extra]==1\n-r other.txt\n"
        )
        .contains("django"));
        assert!(names(
            "pyproject.toml",
            "[project]\nname = \"app\"\ndependencies = [\n  \"fastapi>=0.1\",\n]\n"
        )
        .contains("fastapi"));
        assert!(!names(
            "pyproject.toml",
            "[project]\nname = \"app\"\ndependencies = [\n  \"fastapi>=0.1\",\n]\n"
        )
        .contains("app"));
        assert!(names(
            "go.mod",
            "module x\n\ngo 1.22\n\nrequire (\n\tgithub.com/gin-gonic/gin v1.10\n)\n"
        )
        .contains("github.com/gin-gonic/gin"));
        assert!(names(
            "pubspec.yaml",
            "name: app\ndependencies:\n  flutter:\n    sdk: flutter\n"
        )
        .contains("flutter"));
        assert!(names(
            "gemfile",
            "source \"https://rubygems.org\"\ngem \"rails\", \"~> 7\"\n"
        )
        .contains("rails"));
    }

    /// 标签文本规范化：空白收拢、ASCII 小写、超长截断、没有字母数字的不算。
    #[test]
    fn tag_text_is_normalized() {
        assert_eq!(
            normalize_tag("  Rust  Backend ").as_deref(),
            Some("rust backend")
        );
        assert_eq!(normalize_tag("视频剪辑").as_deref(), Some("视频剪辑"));
        assert_eq!(normalize_tag("···").as_deref(), None);
        assert_eq!(normalize_tag("").as_deref(), None);
        let long = "标签".repeat(30);
        assert_eq!(
            normalize_tag(&long).map(|t| t.chars().count()),
            Some(MAX_TAG_CHARS)
        );
    }

    /// 合并规则（B01-CU-3）：文件标签重算覆盖；智能体标签只增且幂等；手工标签
    /// 不被覆盖；手工删掉的不再当依据（文件识别与智能体都加不回来）。
    #[test]
    fn merge_rules() {
        let now = 1_000;
        let row = Row {
            tags: vec![
                ProfileTag {
                    tag: "rust".into(),
                    source: SOURCE_FILE.to_string(),
                    at: 1,
                },
                ProfileTag {
                    tag: "tauri".into(),
                    source: SOURCE_FILE.to_string(),
                    at: 1,
                },
            ],
            removed: vec![],
        };
        // 文件重算：tauri 没了、多了 desktop——旧的文件标签被覆盖。
        let (row, changed) = merge_row(row, &["rust".to_string(), "desktop".to_string()], now);
        assert!(changed);
        let sources = |row: &Row, tag: &str| {
            row.tags
                .iter()
                .find(|t| t.tag == tag)
                .map(|t| t.source.clone())
        };
        assert_eq!(sources(&row, "rust").as_deref(), Some(SOURCE_FILE));
        assert_eq!(sources(&row, "desktop").as_deref(), Some(SOURCE_FILE));
        assert!(sources(&row, "tauri").is_none());
        // 一样的东西再算一遍：没有变化。
        let (_, changed_again) = merge_row(
            row.clone(),
            &["desktop".to_string(), "rust".to_string()],
            now + 1,
        );
        assert!(!changed_again);
        // 智能体标签与手工标签：重算时不动。
        let row = Row {
            tags: [
                row.tags.clone(),
                vec![
                    ProfileTag {
                        tag: "记账工具".into(),
                        source: SOURCE_AGENT.to_string(),
                        at: 2,
                    },
                    ProfileTag {
                        tag: "我的标签".into(),
                        source: SOURCE_MANUAL.to_string(),
                        at: 3,
                    },
                ],
            ]
            .concat(),
            removed: vec![],
        };
        let (row, _) = merge_row(row, &[], now);
        assert_eq!(sources(&row, "记账工具").as_deref(), Some(SOURCE_AGENT));
        assert_eq!(sources(&row, "我的标签").as_deref(), Some(SOURCE_MANUAL));
        // 手工删掉的：即使文件识别还认得它，也不回到画像里。
        let row = Row {
            tags: row.tags,
            removed: vec!["rust".into()],
        };
        let (row, _) = merge_row(row, &["rust".to_string()], now);
        assert!(sources(&row, "rust").is_none());
    }

    /// 存取全链路（临时库）：智能体加两次（重复一次）、手工加一个、手工删一个
    /// 智能体标签后再重算。
    #[test]
    fn profile_store_end_to_end() {
        let guard = lock();
        let db_dir = temp_db(&guard);
        let (project_dir, project) =
            dir_with(&["src/"], &[("Cargo.toml", "[package]\nname = \"lib\"\n")]);
        let project_key = normalize_project_key(project.to_string_lossy().as_ref());

        // 读：文件标签进画像，来源是文件。
        let profile = profile_get(project.to_string_lossy().as_ref()).unwrap();
        assert_eq!(profile.project_path, project_key);
        assert!(
            profile.display_path != profile.project_path
                || !profile.project_path.starts_with(r"\\?\"),
            "给人看的路径不带规范路径前缀"
        );
        let source_of = |profile: &ProjectProfile, tag: &str| {
            profile
                .tags
                .iter()
                .find(|t| t.tag == tag)
                .map(|t| t.source.clone())
        };
        assert_eq!(source_of(&profile, "rust").as_deref(), Some(SOURCE_FILE));

        // 智能体加标签两次（第二次重复）：只增且幂等。
        let (_, added) = profile_add_agent(
            project.to_string_lossy().as_ref(),
            &["记账工具".into(), "rust".into()],
        )
        .unwrap();
        assert_eq!(added, ["记账工具"], "已有的（文件打的 rust）不算新加");
        let (profile, added_again) =
            profile_add_agent(project.to_string_lossy().as_ref(), &["记账工具".into()]).unwrap();
        assert!(added_again.is_empty(), "重复添加幂等");
        assert_eq!(
            source_of(&profile, "记账工具").as_deref(),
            Some(SOURCE_AGENT)
        );
        assert_eq!(
            profile.tags.iter().filter(|t| t.tag == "记账工具").count(),
            1
        );

        // 手工加一个；手工删掉智能体标签，再重算：删掉的不回来。
        let (profile, added) =
            profile_add_manual(project.to_string_lossy().as_ref(), "毕业设计").unwrap();
        assert_eq!(added, ["毕业设计"]);
        assert_eq!(
            source_of(&profile, "毕业设计").as_deref(),
            Some(SOURCE_MANUAL)
        );
        let profile =
            profile_remove_manual(project.to_string_lossy().as_ref(), "记账工具").unwrap();
        assert!(source_of(&profile, "记账工具").is_none());
        assert!(profile.removed.contains(&"记账工具".to_string()));
        let profile = profile_get(project.to_string_lossy().as_ref()).unwrap();
        assert!(
            source_of(&profile, "记账工具").is_none(),
            "重算不把它加回来"
        );
        // 智能体也加不回来；用户自己再加回来才解除。
        let (_, added) =
            profile_add_agent(project.to_string_lossy().as_ref(), &["记账工具".into()]).unwrap();
        assert!(added.is_empty(), "用户删过的，智能体加不回来");
        let (profile, _) =
            profile_add_manual(project.to_string_lossy().as_ref(), "记账工具").unwrap();
        assert_eq!(
            source_of(&profile, "记账工具").as_deref(),
            Some(SOURCE_MANUAL)
        );
        assert!(!profile.removed.contains(&"记账工具".to_string()));
        // 手工删掉一个文件标签：文件识别还认得它，也不回来。
        profile_remove_manual(project.to_string_lossy().as_ref(), "rust").unwrap();
        assert!(source_of(
            &profile_get(project.to_string_lossy().as_ref()).unwrap(),
            "rust"
        )
        .is_none());

        // 清单里有这个项目。
        let list = profile_list().unwrap();
        assert!(list.iter().any(|p| p.project_path == project_key));
        drop(project_dir);
        drop(db_dir);
    }

    /// 画像的写要等得到外面的写锁（C16）：连接设了 busy_timeout，撞上别的进程
    /// （比如 jishu-cli）正持写事务时等一等而不是直接报「database is locked」。
    #[test]
    fn profile_write_waits_for_an_external_write_lock() {
        let guard = lock();
        let db_dir = temp_db(&guard);
        let (_project_dir, project) =
            dir_with(&["src/"], &[("Cargo.toml", "[package]\nname = \"lib\"\n")]);
        let project = project.to_string_lossy().to_string();

        let external =
            rusqlite::Connection::open(db_dir.path().join("project_profiles.db")).unwrap();
        external
            .busy_timeout(std::time::Duration::from_millis(0))
            .unwrap();
        external.execute_batch("BEGIN IMMEDIATE").unwrap();

        let writer = std::thread::spawn({
            let project = project.clone();
            move || profile_add_agent(&project, &["记账工具".to_string()])
        });
        // 让写的一方先跑到写库那一步（读在 WAL 下不挡），再放锁。
        std::thread::sleep(std::time::Duration::from_millis(300));
        external.execute_batch("COMMIT").unwrap();
        drop(external);

        let (profile, added) = writer.join().unwrap().unwrap();
        assert_eq!(added, ["记账工具"]);
        assert!(
            profile.tags.iter().any(|t| t.tag == "记账工具"),
            "等到了锁，写进去了"
        );
        drop(db_dir);
    }

    /// 两个线程同时读—合并—写同一份画像（C16）：两边的新增都得在，
    /// 谁也不把谁的改动盖掉。
    #[test]
    fn concurrent_profile_writers_both_land() {
        let guard = lock();
        let db_dir = temp_db(&guard);
        let (_project_dir, project) =
            dir_with(&["src/"], &[("Cargo.toml", "[package]\nname = \"lib\"\n")]);
        let project = project.to_string_lossy().to_string();

        let rounds = 8usize;
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let add =
            |prefix: &'static str, project: String, barrier: std::sync::Arc<std::sync::Barrier>| {
                std::thread::spawn(move || {
                    barrier.wait();
                    for i in 0..rounds {
                        let tag = format!("{prefix}{i}");
                        profile_add_agent(&project, &[tag])
                            .map_err(|e| e.to_string())
                            .unwrap();
                    }
                })
            };
        let a = add("甲", project.clone(), barrier.clone());
        let b = add("乙", project.clone(), barrier);
        a.join().unwrap();
        b.join().unwrap();

        let profile = profile_get(&project).unwrap();
        for i in 0..rounds {
            assert!(
                profile.tags.iter().any(|t| t.tag == format!("甲{i}")),
                "甲{i} 不见了：另一边的写把它盖掉了"
            );
            assert!(
                profile.tags.iter().any(|t| t.tag == format!("乙{i}")),
                "乙{i} 不见了：另一边的写把它盖掉了"
            );
        }
        drop(db_dir);
    }

    /// 结构守卫（C16）：读—合并—写要包在一次 `BEGIN IMMEDIATE` 事务里。
    /// 并发丢失在单测里很难稳定复现（窗口毫秒级），事务本身的存在在这里盯着。
    #[test]
    fn mutate_is_wrapped_in_one_immediate_transaction() {
        let src = include_str!("project_profile.rs");
        let body = src
            .split("fn mutate(")
            .nth(1)
            .expect("mutate 函数不见了")
            .split("pub fn profile_get")
            .next()
            .expect("mutate 函数边界不见了");
        assert!(
            body.contains("BEGIN IMMEDIATE"),
            "读—合并—写没有包进 BEGIN IMMEDIATE 事务"
        );
    }

    /// 守卫（C21）：出厂内嵌的对照表能按声明的结构解析、条目数大于 0——这份表
    /// 运行时没有别的路会改它，能不能解析在这里说死。
    #[test]
    fn shipped_stack_table_parses_and_carries_rules() {
        let table = parse_stack_table(STACK_JSON).expect("出厂对照表必须能解析");
        let entries = table
            .languages
            .iter()
            .map(|r| r.files.len() + r.globs.len())
            .sum::<usize>()
            + table.frameworks.len()
            + table
                .platforms
                .iter()
                .map(|p| p.files.len() + p.dirs.len())
                .sum::<usize>()
            + table.loose_files.len();
        assert!(entries > 0, "对照表得有条目：{entries}");
        assert!(!table.generic.tag.is_empty(), "泛标签得有值");
    }

    /// 守卫（C21）：对照表真坏了时走「识别不了技术栈」的明确状态——解析返回
    /// Err（table() 记一次日志，detect_file_tags 按空处理）——不在 async 命令里 panic。
    #[test]
    fn broken_stack_table_gives_a_clear_unknown_stack_state() {
        assert!(
            parse_stack_table("{ 坏掉的 json").is_err(),
            "解析失败返回 Err"
        );
        assert!(
            parse_stack_table(r#"{"languages": [] }"#).is_err(),
            "缺必填字段也算解析失败"
        );
    }
}
