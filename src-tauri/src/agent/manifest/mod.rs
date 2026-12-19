//! 声明式 agent manifest（v0.8.1 需求1 M2，Phase 3）：标准形态 agent 零代码接入。
//!
//! 加载规则：内置 agent 注册后扫描 `~/.jishu-hub/agents/*.toml`；
//! 单个文件解析/校验失败或 id 冲突 → log error + 收集进
//! `AgentRegistry::manifest_errors`（fail loud 但局部，不拖垮启动）。
//! 目录扫描是只读的（目录不存在 → 静默空，无 create_dir_all 副作用），
//! 保证 cargo test 在任意机器上的确定性。

pub mod agent;
pub mod schema;
pub mod store;

use std::path::PathBuf;

/// 测试共享锁：所有改 `JISHU_HUB_HOME` 的测试经此串行（M7）——各模块此
/// 前各持私有锁，跨模块并行时 env 互相踩踏（tool_plugin/chat_tests/
/// memory_store/plugin.rs 的迁移与落盘断言随机挂）。
#[cfg(test)]
pub fn env_test_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

/// hub 数据根目录：`JISHU_HUB_HOME` 环境变量可覆盖（测试隔离），缺省按构建
/// 类型定（需求17 D9 甲）：开发构建 `~/.jishu-hub-dev`，正式构建照旧
/// `~/.jishu-hub`。开发构建不认「带进来的安装版缺省目录」（需求17 D12 甲，
/// 2026-12-19）：`JISHU_HUB_HOME` 指向 `~/.jishu-hub` 而没带非空的确认变量
/// `JISHU_HUB_HOME_CONFIRMED` 时，忽略它、改用 `~/.jishu-hub-dev`，并写一行
/// 启动日志——机枢给执行者的命令行环境注入的正是那个值
/// （[`crate::agent_runtime::hub_context_envs`]），执行者的 shell 继承它，从
/// 那样的环境里起开发实例会把启动恢复派到安装版的任务档案上。判定（含「什么
/// 算用户自己设的」）在 [`resolve_hub_home`]。只读解析，零副作用。
pub fn hub_home() -> PathBuf {
    let env_home = std::env::var("JISHU_HUB_HOME").ok();
    let home = dirs::home_dir();
    if env_value_set(env_home.as_deref()) {
        // 确认变量只在设了 JISHU_HUB_HOME 时才有意义，紧挨着读。
        let confirmed = std::env::var("JISHU_HUB_HOME_CONFIRMED").ok();
        let (dir, ignored) = resolve_hub_home(
            env_home.as_deref(),
            confirmed.as_deref(),
            cfg!(debug_assertions),
            home.as_deref(),
        );
        if ignored {
            // 一次启动只写一行：hub_home 会被反复调用，忽略这件事每回都一样。
            static LOGGED: std::sync::atomic::AtomicBool =
                std::sync::atomic::AtomicBool::new(false);
            if !LOGGED.swap(true, std::sync::atomic::Ordering::Relaxed) {
                log::info!(
                    "[hub-home] 忽略了带进来的 JISHU_HUB_HOME（{}）：开发构建缺省不落在安装版的数据目录，改用 {}；确要用那一份，设非空的 JISHU_HUB_HOME_CONFIRMED 再启动",
                    env_home.as_deref().unwrap_or_default(),
                    dir.display()
                );
            }
        }
        return dir;
    }
    #[cfg(test)]
    {
        // 测试隔离（v0.8.1 需求7 测试期发现）：cargo test 直接读开发机真实
        // ~/.jishu-hub 会让「构造 AgentRegistry 的测试」取决于用户的插件启停
        // 配置（plugins.json 禁用某内置 agent → require_agent 失败）。
        // 进程级固定临时目录兜底；显式 set_var 的测试仍走上方 env 分支。
        static TEST_HOME: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
        return TEST_HOME
            .get_or_init(|| tempfile::tempdir().expect("create test hub home").keep())
            .clone();
    }
    #[allow(unreachable_code)]
    {
        // 没设变量走判定的「缺省」分支；忽略分支不会触发。
        resolve_hub_home(None, None, cfg!(debug_assertions), home.as_deref()).0
    }
}

/// 环境变量的值算不算「设了」：非空（去空白）才算。`JISHU_HUB_HOME` 与确认变量
/// 共用这一条空值口径。
fn env_value_set(raw: Option<&str>) -> bool {
    raw.map(str::trim).is_some_and(|value| !value.is_empty())
}

/// 数据目录判定（需求17 D12 甲）的纯函数：输入环境里的值、是不是开发构建、
/// 用户主目录，输出（数据目录, 有没有忽略带进来的值）。**什么算用户自己设的
/// `JISHU_HUB_HOME`**：值不是安装版的缺省目录 `~/.jishu-hub` → 用户自己设的，
/// 照用；值是它、且带着非空的 `JISHU_HUB_HOME_CONFIRMED` → 用户确认过要用这
/// 一份，照用（确认变量写什么都行、非空即确认，习惯写 `1`；重起脚本给了
/// `--hub-home` 就同时设它）；其余（值是安装版的缺省目录又没有确认）→ 视为
/// 机枢注入的，开发构建忽略、改用 `~/.jishu-hub-dev` 并报告忽略了。正式构建
/// 不受影响：设了就照设的走，确认变量不参与判定。
pub fn resolve_hub_home(
    env_home: Option<&str>,
    env_confirmed: Option<&str>,
    dev_build: bool,
    home: Option<&std::path::Path>,
) -> (PathBuf, bool) {
    if let Some(dir) = env_home
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
    {
        let confirmed = env_value_set(env_confirmed);
        if dev_build && !confirmed {
            let prod_default = default_hub_home_in(home, false);
            if prod_default.as_ref().is_some_and(|p| *p == dir) {
                return (
                    default_hub_home_in(home, true).unwrap_or_else(|| PathBuf::from(".")),
                    true,
                );
            }
        }
        return (dir, false);
    }
    (
        default_hub_home_in(home, dev_build).unwrap_or_else(|| PathBuf::from(".")),
        false,
    )
}

/// hub 数据目录的**缺省位置** `~/.jishu-hub`：只看用户主目录，不看
/// `JISHU_HUB_HOME`、不做测试重定向。给「这个目录是不是项目」的判定用——hub
/// 自己的数据目录永远不是项目标记，否则主目录下的任何非项目目录向上找都会先
/// 碰上它（见 memory_files::detect_project_root）。
pub fn default_hub_home() -> Option<PathBuf> {
    default_hub_home_in(dirs::home_dir().as_deref(), false)
}

/// 缺省数据目录按构建类型取（需求17 D9 甲，2026-12-18 上午）：开发构建
/// `~/.jishu-hub-dev`、正式构建照旧 `~/.jishu-hub`。只看主目录，不看
/// `JISHU_HUB_HOME`（显式设了环境变量的在 [`hub_home`] 的判定里，不到这里）。
/// 只有用例在用：正式代码各走下面两个公开取值。
#[cfg(test)]
fn default_hub_home_for(dev_build: bool) -> Option<PathBuf> {
    default_hub_home_in(dirs::home_dir().as_deref(), dev_build)
}

/// 开发构建的缺省数据目录 `~/.jishu-hub-dev`（需求17 D9 甲）：只看用户主目录，
/// 不看 `JISHU_HUB_HOME`、不做测试重定向。「这个目录是不是项目」的判定对两个
/// 缺省目录都要认（见 memory_files::detect_project_root），否则开发实例的数据
/// 目录会被当成项目标记。
pub fn default_hub_home_dev() -> Option<PathBuf> {
    default_hub_home_in(dirs::home_dir().as_deref(), true)
}

/// 缺省数据目录的取值式子（唯一一份，上面三个公开取值与 [`resolve_hub_home`]
/// 的判定都经它）：`home` 下按构建类型取 `.jishu-hub` / `.jishu-hub-dev`。
fn default_hub_home_in(home: Option<&std::path::Path>, dev_build: bool) -> Option<PathBuf> {
    home.map(|home| {
        if dev_build {
            home.join(".jishu-hub-dev")
        } else {
            home.join(".jishu-hub")
        }
    })
}

/// manifest 目录 `~/.jishu-hub/agents`（只读解析，零副作用）。
pub fn manifest_dir() -> PathBuf {
    hub_home().join("agents")
}

/// 目录形式插件（plugins/<id>/plugin.toml）是否携带 skill 目录源
///（skills/<name>/SKILL.md，v0.9.4 需求3）：落盘链路剥离 [skill] 段后
/// 的“裸骨架”合法性依据（validate_with_bare_tool）。轻量探测不解析内容
///——只看一级子目录有无 SKILL.md；agents/ 单文件形式恒 false。
pub fn dir_form_has_skill_source(toml_path: &std::path::Path) -> bool {
    if toml_path.file_name().and_then(|n| n.to_str()) != Some("plugin.toml") {
        return false;
    }
    let Some(plugin_root) = toml_path.parent() else {
        return false;
    };
    let Ok(entries) = std::fs::read_dir(plugin_root.join("skills")) else {
        return false;
    };
    entries
        .flatten()
        .any(|e| e.path().join("SKILL.md").is_file())
}

/// manifest 扫描结果三元组：(agent 形态清单, tool 形态清单, 错误清单)——
/// 清单项为 (manifest, 来源路径)，错误项为 (文件名, 原因)。
pub type ManifestScanResult = (
    Vec<(schema::AgentManifestFile, PathBuf)>,
    Vec<(schema::AgentManifestFile, PathBuf)>,
    Vec<(String, String)>,
);

/// 扫描并加载全部合法 manifest（v0.8.1 需求7：按 kind 分流）。
///
/// `builtin_ids`：内置 agent id 清单（冲突拒绝，agent 与 tool 共享 id
/// namespace）。返回 (agent 形态清单, tool 形态清单, 错误清单)——清单项为
/// (manifest, 来源路径)。错误项为 (文件名, 原因)，供环境检测页与插件页展示。
pub fn load_manifests(builtin_ids: &[String]) -> ManifestScanResult {
    let dir = manifest_dir();
    // v0.9.4 需求3 修复：agents/ 不存在时不再 early return——否则全新
    // 环境（从未装过单文件插件）下 plugins/<id>/ 目录形式插件全部静默
    // 不加载（skill 插件导入后“失联”被回收链删除的直接诱因之一）。
    let mut files: Vec<PathBuf> = std::fs::read_dir(&dir)
        .map(|entries| {
            entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.extension().is_some_and(|e| e == "toml"))
                .collect()
        })
        .unwrap_or_default();
    files.sort();

    let mut seen_ids: Vec<String> = builtin_ids.to_vec();
    let mut agent_manifests = Vec::new();
    let mut tool_manifests = Vec::new();
    let mut errors = Vec::new();

    // v0.9.0 需求2：目录形式插件 `~/.jishu-hub/plugins/<id>/plugin.toml`
    //（pi 扩展插件的 entry TS 与插件目录同放；agents/ 单文件形式优先——
    // 同 id 时目录形式跳过）。
    let mut dir_form: Vec<PathBuf> = Vec::new();
    let plugins_dir = hub_home().join("plugins");
    if let Ok(subs) = std::fs::read_dir(&plugins_dir) {
        let mut sub_paths: Vec<PathBuf> = subs.flatten().map(|e| e.path()).collect();
        sub_paths.sort();
        for sub in sub_paths {
            let candidate = sub.join("plugin.toml");
            if candidate.is_file() {
                dir_form.push(candidate);
            }
        }
    }
    files.extend(dir_form);

    for path in files {
        let file_name = path
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "<unknown>".to_string());
        let content = match std::fs::read_to_string(&path) {
            Ok(content) => content,
            Err(e) => {
                errors.push((file_name, format!("cannot read file: {e}")));
                continue;
            }
        };
        // v0.9.3 需求13：同域共存（设计决策 1）——组合式会话插件清单
        //（kind=session-composed，[plugin]/[source]/[render] 段）与本扫描器
        // 的 AgentManifestFile schema 不同形。此处前置识别并跳过（由
        // composed_session_manifests 扫描装载）；不做 kind 预判会因
        // deny_unknown_fields 报「unknown field `plugin`」刷屏插件中心。
        let composed = content
            .parse::<toml::Value>()
            .ok()
            .and_then(|v| {
                v.get("plugin")
                    .and_then(|p| p.get("id"))
                    .and_then(|v| v.as_str())
                    .map(|id| id.starts_with("session."))
            })
            .unwrap_or(false)
            && content.contains("session-composed");
        if composed {
            continue;
        }
        let parsed: schema::AgentManifestFile = match toml::from_str(&content) {
            Ok(parsed) => parsed,
            Err(e) => {
                errors.push((file_name, format!("invalid TOML or schema: {e}")));
                continue;
            }
        };
        if let Err(reason) = parsed.validate_with_bare_tool(dir_form_has_skill_source(&path)) {
            errors.push((file_name, reason));
            continue;
        }
        if seen_ids.contains(&parsed.info.id) {
            errors.push((
                file_name,
                format!(
                    "agent id {:?} conflicts with a builtin or already-loaded agent",
                    parsed.info.id
                ),
            ));
            continue;
        }
        seen_ids.push(parsed.info.id.clone());
        log::info!(
            "[manifest] loaded {} plugin {} from {}",
            match parsed.kind {
                schema::ManifestKind::Agent => "agent",
                schema::ManifestKind::Tool => "tool",
            },
            parsed.info.id,
            file_name
        );
        match parsed.kind {
            schema::ManifestKind::Agent => agent_manifests.push((parsed, path)),
            schema::ManifestKind::Tool => tool_manifests.push((parsed, path)),
        }
    }

    (agent_manifests, tool_manifests, errors)
}

#[cfg(test)]
mod tests {
    use super::*;

    // load_manifests 读真实 ~/.jishu-hub/agents——测试环境该目录一般不存在，
    // 返回空且无副作用；不对其内容做断言（开发机放置了 manifest 也不影响测试确定性）。

    #[test]
    fn missing_directory_yields_empty_silently() {
        // 用一个不存在的覆盖目录验证「目录不存在 → 空」路径的形状：
        // manifest_dir 本身不可注入，此处仅验证返回结构约定。
        // 持 env 锁：JISHU_HUB_HOME 被并行测试临时改写时，本测试会读到他人
        // 临时 home（v0.9.4 需求6 全量跑测实际踩中 tools 非空断言）。
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let (agents, tools, errors) = load_manifests(&["jishu-self".to_string()]);
        if !manifest_dir().exists() {
            assert!(agents.is_empty());
            assert!(tools.is_empty());
            assert!(errors.is_empty());
        }
    }

    /// 目录形式 skill 骨架插件（plugin_create_skill_folder 落盘产物：
    /// 剥离 [skill] 段、能力声明在 skills/<name>/SKILL.md）——修复前
    /// load_manifests 以 "requires a [tool] section" 拒绝，插件中心报错
    /// 且分发回收链把已分发 skill 目录回收删除；修复后凭目录源放行。
    /// agents/ 单文件骨架（无目录源佐证）仍被拒绝。
    #[test]
    fn dir_form_bare_skeleton_loads_with_skill_source() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());

        // 1) 目录形式骨架 + skills/<name>/SKILL.md → 装载成功。
        let plugin_root = tmp.path().join("plugins").join("my-pack");
        let skill_dir = plugin_root.join("skills").join("demo");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: demo\ndescription: d\n---\nbody",
        )
        .unwrap();
        std::fs::write(
            plugin_root.join("plugin.toml"),
            "schema = 1\nkind = \"tool\"\n\n[info]\nid = \"my-pack\"\ndisplay_name = \"My Pack\"\n",
        )
        .unwrap();

        let (agents, tools, errors) = load_manifests(&[]);
        assert!(errors.is_empty(), "unexpected errors: {errors:?}");
        assert!(agents.is_empty());
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].0.info.id, "my-pack");
        assert!(tools[0].0.tool.is_none());
        assert_eq!(
            tools[0].1,
            plugin_root.join("plugin.toml"),
            "source_path 指向目录形式 plugin.toml（目录源分发依赖 parent 目录名 = id）"
        );

        // 2) 同骨架无 skills/ 目录源 → 拒绝（凭空裸骨架不合法）。
        let bare_root = tmp.path().join("plugins").join("bare-pack");
        std::fs::create_dir_all(&bare_root).unwrap();
        std::fs::write(
            bare_root.join("plugin.toml"),
            "schema = 1\nkind = \"tool\"\n\n[info]\nid = \"bare-pack\"\ndisplay_name = \"Bare\"\n",
        )
        .unwrap();
        let (_agents, tools, errors) = load_manifests(&[]);
        assert_eq!(tools.len(), 1, "bare-pack 不应装载");
        assert!(errors
            .iter()
            .any(|(f, r)| f == "plugin.toml" && r.contains("requires a [tool] section")));

        // 3) agents/ 单文件骨架（目录源探测恒 false）→ 拒绝。
        std::fs::create_dir_all(tmp.path().join("agents")).unwrap();
        std::fs::write(
            tmp.path().join("agents").join("single.toml"),
            "schema = 1\nkind = \"tool\"\n\n[info]\nid = \"single\"\ndisplay_name = \"Single\"\n",
        )
        .unwrap();
        let (_agents, tools, errors) = load_manifests(&[]);
        assert_eq!(tools.len(), 1, "single 不应装载");
        assert!(errors
            .iter()
            .any(|(f, r)| f == "single.toml" && r.contains("requires a [tool] section")));

        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// 需求17（D9 甲，2026-12-18 上午）：缺省数据目录按构建类型定——开发构建
    /// `~/.jishu-hub-dev`、正式构建 `~/.jishu-hub`；显式设了 `JISHU_HUB_HOME`
    /// 的照设的走（那是 [`hub_home`] 的 env 分支，另有用例）。
    /// 取值函数按「是不是开发构建」显式给参：cfg(test) 下 [`hub_home`] 走进程级
    /// 临时目录（测试隔离），这条用例只测取值本身的形状。
    #[test]
    fn default_hub_home_follows_build_kind() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        std::env::remove_var("JISHU_HUB_HOME");
        let dev = default_hub_home_for(true).expect("取不到系统主目录");
        assert_eq!(
            dev.file_name().and_then(|n| n.to_str()),
            Some(".jishu-hub-dev"),
            "开发构建的缺省数据目录应该是 ~/.jishu-hub-dev：{}",
            dev.display()
        );
        let prod = default_hub_home_for(false).expect("取不到系统主目录");
        assert_eq!(
            prod.file_name().and_then(|n| n.to_str()),
            Some(".jishu-hub"),
            "正式构建的缺省数据目录照旧是 ~/.jishu-hub：{}",
            prod.display()
        );
    }

    /// 需求17 D12 甲（2026-12-19）：开发构建绝不落在安装版的缺省目录上。
    /// 机枢给执行者的命令行环境注入 `JISHU_HUB_HOME`（值是机枢自己的数据目录，
    /// 安装版就是 `~/.jishu-hub`）——从那样的环境里起开发实例，变量被带下去，
    /// 启动恢复会把安装版里正在跑的步骤重派一遍。这条用例钉 [`hub_home`] 的接线：
    /// 开发构建 + 变量指向安装版缺省目录 + 没带确认变量 → 改用 `~/.jishu-hub-dev`。
    /// 只做路径判定（hub_home 只读解析），不写任何目录。
    #[test]
    fn hub_home_ignores_injected_prod_default_without_confirmation() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let home = dirs::home_dir().expect("取不到系统主目录");
        std::env::set_var("JISHU_HUB_HOME", home.join(".jishu-hub"));
        std::env::remove_var("JISHU_HUB_HOME_CONFIRMED");
        let dir = hub_home();
        std::env::remove_var("JISHU_HUB_HOME");
        assert_eq!(
            dir,
            home.join(".jishu-hub-dev"),
            "开发构建应忽略带进来的、指向安装版缺省目录的 JISHU_HUB_HOME：{}",
            dir.display()
        );
    }

    /// D12 的确认腿：值指向安装版的缺省目录、但带着非空的确认变量
    /// `JISHU_HUB_HOME_CONFIRMED` → 用户确认过要用这一份，照用。
    #[test]
    fn hub_home_honors_prod_default_with_confirmation() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let home = dirs::home_dir().expect("取不到系统主目录");
        std::env::set_var("JISHU_HUB_HOME", home.join(".jishu-hub"));
        std::env::set_var("JISHU_HUB_HOME_CONFIRMED", "1");
        let dir = hub_home();
        std::env::remove_var("JISHU_HUB_HOME");
        std::env::remove_var("JISHU_HUB_HOME_CONFIRMED");
        assert_eq!(
            dir,
            home.join(".jishu-hub"),
            "带了确认变量的显式设置应照设的走：{}",
            dir.display()
        );
    }

    /// D12 判定的纯函数用例（①）：开发构建 + 值指向安装版的缺省目录 + 无确认 →
    /// 改用 `~/.jishu-hub-dev` 并报告忽略了。结尾的分隔符、空白的确认值不算差别。
    #[test]
    fn resolve_hub_home_ignores_injected_prod_default_under_dev_build() {
        let home = PathBuf::from(if cfg!(windows) {
            "C:/Users/req17"
        } else {
            "/tmp/req17-home"
        });
        let injected = home.join(".jishu-hub").to_string_lossy().to_string();
        let (dir, ignored) = resolve_hub_home(Some(&injected), None, true, Some(&home));
        assert!(ignored, "应报告忽略了带进来的值");
        assert_eq!(dir, home.join(".jishu-hub-dev"));
        // 结尾多一个本平台的分隔符也是同一个目录（注入方拼路径时可能带上）。
        let with_sep = format!("{injected}{}", std::path::MAIN_SEPARATOR);
        let (dir, ignored) = resolve_hub_home(Some(&with_sep), None, true, Some(&home));
        assert!(ignored, "结尾分隔符不影响「指向安装版缺省目录」的判定");
        assert_eq!(dir, home.join(".jishu-hub-dev"));
        // 确认变量是空白 → 不算确认过。
        let (dir, ignored) = resolve_hub_home(Some(&injected), Some("  "), true, Some(&home));
        assert!(ignored, "空白的确认值不算确认");
        assert_eq!(dir, home.join(".jishu-hub-dev"));
    }

    /// D12 判定的纯函数用例（②）：值指向安装版的缺省目录、带着非空确认变量 →
    /// 用户确认过要用这一份，照用、不报告忽略。
    #[test]
    fn resolve_hub_home_honors_confirmed_prod_default_under_dev_build() {
        let home = PathBuf::from(if cfg!(windows) {
            "C:/Users/req17"
        } else {
            "/tmp/req17-home"
        });
        let confirmed_value = home.join(".jishu-hub").to_string_lossy().to_string();
        let (dir, ignored) = resolve_hub_home(Some(&confirmed_value), Some("1"), true, Some(&home));
        assert!(!ignored);
        assert_eq!(dir, home.join(".jishu-hub"));
    }

    /// D12 判定的纯函数用例（③）：开发构建 + 值指向别的目录（不是安装版的缺省
    /// 目录）→ 用户自己设的，照用、不报告忽略。
    #[test]
    fn resolve_hub_home_honors_other_dir_under_dev_build() {
        let home = PathBuf::from(if cfg!(windows) {
            "C:/Users/req17"
        } else {
            "/tmp/req17-home"
        });
        let (dir, ignored) = resolve_hub_home(Some("D:/hub/另一个目录"), None, true, Some(&home));
        assert!(!ignored);
        assert_eq!(dir, PathBuf::from("D:/hub/另一个目录"));
    }

    /// D12 判定的纯函数用例（④）：正式构建的行为一字不变——设了照设的走
    /// （包括安装版的缺省目录，确认变量不参与）、缺省照旧 `~/.jishu-hub`。
    #[test]
    fn resolve_hub_home_release_build_follows_env_and_keeps_default() {
        let home = PathBuf::from(if cfg!(windows) {
            "C:/Users/req17"
        } else {
            "/tmp/req17-home"
        });
        let prod_default = home.join(".jishu-hub").to_string_lossy().to_string();
        let (dir, ignored) = resolve_hub_home(Some(&prod_default), None, false, Some(&home));
        assert!(!ignored, "正式构建不带确认变量也照设的走");
        assert_eq!(dir, home.join(".jishu-hub"));
        let (dir, ignored) = resolve_hub_home(Some("D:/hub/正式目录"), None, false, Some(&home));
        assert!(!ignored);
        assert_eq!(dir, PathBuf::from("D:/hub/正式目录"));
        let (dir, ignored) = resolve_hub_home(None, None, false, Some(&home));
        assert!(!ignored);
        assert_eq!(dir, home.join(".jishu-hub"), "正式构建的缺省不变");
    }

    /// D12 判定的纯函数用例（⑤）：没设变量 → 各自缺省（开发构建 -dev、正式构建
    /// 照旧）；确认变量不改变缺省。值是空白也算没设。
    #[test]
    fn resolve_hub_home_without_env_takes_build_default() {
        let home = PathBuf::from(if cfg!(windows) {
            "C:/Users/req17"
        } else {
            "/tmp/req17-home"
        });
        let (dir, ignored) = resolve_hub_home(None, None, true, Some(&home));
        assert!(!ignored);
        assert_eq!(dir, home.join(".jishu-hub-dev"));
        let (dir, ignored) = resolve_hub_home(None, Some("1"), true, Some(&home));
        assert!(!ignored, "没设 JISHU_HUB_HOME 时确认变量不起作用");
        assert_eq!(dir, home.join(".jishu-hub-dev"));
        let (dir, ignored) = resolve_hub_home(Some("   "), None, true, Some(&home));
        assert!(!ignored, "空白的值算没设");
        assert_eq!(dir, home.join(".jishu-hub-dev"));
    }

    /// D12 判定的边界：取不到用户主目录时无从比对——设了照用（不能把用户的
    /// 显式设置丢掉），没设退到原来的 `.` 兜底。
    #[test]
    fn resolve_hub_home_without_home_dir_keeps_env_and_falls_back() {
        let (dir, ignored) = resolve_hub_home(Some("D:/hub/没有主目录也能用"), None, true, None);
        assert!(!ignored);
        assert_eq!(dir, PathBuf::from("D:/hub/没有主目录也能用"));
        let (dir, ignored) = resolve_hub_home(None, None, true, None);
        assert!(!ignored);
        assert_eq!(dir, PathBuf::from("."));
    }

    /// 「这个目录是不是项目」的判定要两个缺省目录都认（需求17 03-实施计划 1.2）：
    /// 开发实例的数据目录（~/.jishu-hub-dev）在任何构建里都不能被当成项目标记。
    #[test]
    fn both_default_homes_are_known() {
        let dev = default_hub_home_dev().expect("取不到系统主目录");
        assert_eq!(
            dev.file_name().and_then(|n| n.to_str()),
            Some(".jishu-hub-dev")
        );
        let prod = default_hub_home().expect("取不到系统主目录");
        assert_eq!(
            prod.file_name().and_then(|n| n.to_str()),
            Some(".jishu-hub")
        );
    }
}
