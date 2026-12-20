use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PiRuntimeSource {
    BinEnv,
    NodeModule,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PiRuntimeCommand {
    pub(crate) program: PathBuf,
    pub(crate) base_args: Vec<String>,
    pub(crate) source: PiRuntimeSource,
}

pub(crate) fn resolve_pi_runtime() -> Result<PiRuntimeCommand, String> {
    let env: HashMap<String, String> = std::env::vars().collect();
    resolve_pi_runtime_with(&env, find_on_path, |path| path.exists())
}

/// 给起出来的引擎进程带上智能体目录（v0.10.2 需求17 批次02）：机枢取到的目录和引擎用的必须是
/// 同一份——不传的话引擎按它自己的缺省落到 `~/.jishu-agent`。会话进程的环境在
/// `build_acp_command` 里拼；这里是探针、装包、自检那几处直接起引擎的地方。
pub(crate) fn with_agent_dir_envs(cmd: &mut tokio::process::Command) {
    for (key, value) in super::paths::agent_dir_envs() {
        cmd.env(key, value);
    }
}

pub(crate) fn resolve_pi_runtime_with<F, G>(
    env: &HashMap<String, String>,
    path_lookup: F,
    file_exists: G,
) -> Result<PiRuntimeCommand, String>
where
    F: Fn(&str) -> Option<PathBuf>,
    G: Fn(&Path) -> bool,
{
    // 1. Env override for binary
    if let Some(path) = env_path(env, "JISHU_PI_BIN") {
        if file_exists(&path) {
            return Ok(PiRuntimeCommand {
                program: path,
                base_args: Vec::new(),
                source: PiRuntimeSource::BinEnv,
            });
        }
        return Err(format!(
            "JISHU_PI_BIN points to a missing executable: {}",
            path.display()
        ));
    }

    // v0.8.1 需求10 修复：新机器无 Node.js 时 pi-bundle 不可用（"未安装"
    // + "无法对话"）。打包脚本把便携 node 嵌入 pi-bundle/bin/，安装时随
    // pi-bundle 落到 ~/.jishu-agent/bin/。解析顺序：内嵌 → PATH → 裸 node。
    // v0.10.1 需求3：内嵌的那一份新名字优先（jishu-engine → 改名前的 node），
    // 引擎进程不叫 node（见 engine_bin）。探活 / 预热池 / 引擎共用这一条解析。
    let node_bin = pick_engine_program(&embedded_engine_dirs(), path_lookup);

    // 2. User-installed Node Module (from UI updates)
    if let Some(agent_dir) = crate::agent::jishu_self::pi_agent_dir() {
        if let Some(entry) = coding_agent_entry(Path::new(&agent_dir), &file_exists) {
            let base_args = vec![entry.to_string_lossy().to_string()];
            return Ok(PiRuntimeCommand {
                program: node_bin,
                base_args,
                source: PiRuntimeSource::NodeModule,
            });
        }
    }

    // 3. Embedded Node Module (from Tauri bundle)
    let internal_pi_dir = if let Ok(mut install_dir) = std::env::current_exe() {
        install_dir.pop();
        install_dir.join("third_party").join("pi-bundle")
    } else {
        PathBuf::from("")
    };

    if let Some(agent_dir) = Some(internal_pi_dir) {
        if let Some(entry) = coding_agent_entry(&agent_dir, &file_exists) {
            let base_args = vec![entry.to_string_lossy().to_string()];
            return Ok(PiRuntimeCommand {
                program: node_bin,
                base_args,
                source: PiRuntimeSource::NodeModule,
            });
        }
    }

    Err(
        "Cannot find Pi agent. Ensure Jishu Agent is installed or pi submodule is built."
            .to_string(),
    )
}

/// 解析 pi coding-agent 的 CLI 入口。
/// v0.85.0 起产物为上游 bundle 布局（packages/coding-agent/dist/bundle/cli.js），
/// 旧安装（≤0.84.2-11）为 dist/cli.js——新布局优先，旧布局回退保兼容。
fn coding_agent_entry<G>(agent_dir: &Path, file_exists: &G) -> Option<PathBuf>
where
    G: Fn(&Path) -> bool,
{
    let dist = PathBuf::from(agent_dir)
        .join("packages")
        .join("coding-agent")
        .join("dist");
    [dist.join("bundle").join("cli.js"), dist.join("cli.js")]
        .into_iter()
        .find(|entry| file_exists(entry))
}

/// 内嵌的引擎可执行文件可能在的几处运行时目录（各自的 `bin/` 下）：安装后的
/// ~/.jishu-agent/ 在前，hub 安装目录/third_party/pi-bundle/ 在后
/// （v0.8.1 需求10：打包脚本把便携 node 嵌入 pi-bundle/bin/）。
fn embedded_engine_dirs() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(agent_dir) = crate::agent::jishu_self::pi_agent_dir() {
        roots.push(PathBuf::from(agent_dir));
    }
    if let Ok(mut install_dir) = std::env::current_exe() {
        install_dir.pop();
        roots.push(install_dir.join("third_party").join("pi-bundle"));
    }
    roots
}

/// 引擎用哪个程序跑：内嵌（新名字 → 改名前的 node）→ PATH 上的 node → 裸 `node`
/// （交给系统按 PATH 找；找不到就是这台机器没有 node）。
fn pick_engine_program<F>(embedded_dirs: &[PathBuf], path_lookup: F) -> PathBuf
where
    F: FnOnce(&str) -> Option<PathBuf>,
{
    super::engine_bin::find_embedded(embedded_dirs, &|path: &Path| path.is_file())
        .or_else(|| path_lookup("node"))
        .unwrap_or_else(|| PathBuf::from("node"))
}

pub(crate) fn build_pi_interactive_args(
    sessions_root: &Path,
    session_file: Option<&Path>,
    model_args: &[String],
) -> Vec<String> {
    let mut args = vec![
        "--session-dir".to_string(),
        sessions_root.to_string_lossy().to_string(),
    ];

    if let Some(session_file) = session_file {
        args.push("--session".to_string());
        args.push(session_file.to_string_lossy().to_string());
    }

    args.extend(model_args.iter().cloned());
    args
}

fn env_path(env: &HashMap<String, String>, key: &str) -> Option<PathBuf> {
    env.get(key)
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn find_on_path(bin: &str) -> Option<PathBuf> {
    let path_var: OsString = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(bin);
        if candidate.is_file() {
            return Some(candidate);
        }

        #[cfg(windows)]
        {
            let candidate = dir.join(format!("{bin}.exe"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::jishu_self::engine_bin::{ENGINE_FILE_NAME, LEGACY_ENGINE_FILE_NAME};

    /// B01-CU-1（v0.10.1 需求3）：引擎程序的解析顺序。内嵌那一段新名字 → 改名前的
    /// node；内嵌和 PATH 都没有时给裸 `node`（PATH 上也找不到就是这台机器没有 node）。
    /// 只在临时目录里摆文件，不碰真实的运行时目录。
    #[test]
    fn engine_program_is_the_new_name_then_the_legacy_one_then_path() {
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let (engine, legacy) = (
            bin.join(ENGINE_FILE_NAME),
            bin.join(LEGACY_ENGINE_FILE_NAME),
        );
        let on_path = root.path().join("elsewhere").join(LEGACY_ENGINE_FILE_NAME);
        let dirs = [root.path().to_path_buf()];
        let has_path_node = |_: &str| Some(on_path.clone());

        std::fs::write(&engine, b"engine").unwrap();
        assert_eq!(
            pick_engine_program(&dirs, has_path_node),
            engine,
            "只有新名字"
        );

        std::fs::rename(&engine, &legacy).unwrap();
        assert_eq!(
            pick_engine_program(&dirs, has_path_node),
            legacy,
            "只有旧名字（还没自愈的老安装）"
        );

        std::fs::write(&engine, b"engine").unwrap();
        assert_eq!(
            pick_engine_program(&dirs, has_path_node),
            engine,
            "两个都有 → 新名字"
        );

        std::fs::remove_file(&engine).unwrap();
        std::fs::remove_file(&legacy).unwrap();
        assert_eq!(
            pick_engine_program(&dirs, has_path_node),
            on_path,
            "都没有 → PATH 上的 node"
        );
        assert_eq!(
            pick_engine_program(&dirs, |_| None),
            PathBuf::from("node"),
            "PATH 上也没有 → 裸 node"
        );
    }

    /// 测试期间把 `JISHU_PI_BIN` 从环境里摘掉，离开作用域放回原值（它的优先级最高，会把解析带偏）。
    struct WithoutPiBinOverride(Option<std::ffi::OsString>);

    impl WithoutPiBinOverride {
        fn arm() -> Self {
            let previous = std::env::var_os("JISHU_PI_BIN");
            std::env::remove_var("JISHU_PI_BIN");
            WithoutPiBinOverride(previous)
        }
    }

    impl Drop for WithoutPiBinOverride {
        fn drop(&mut self) {
            match &self.0 {
                Some(value) => std::env::set_var("JISHU_PI_BIN", value),
                None => std::env::remove_var("JISHU_PI_BIN"),
            }
        }
    }

    /// B01-CU-1 的端到端一半：走真正的解析入口（探活 / 预热池 / 引擎共用它），看的是运行时目录。
    /// `bin/` 下只有改名前留下的 node.exe 时用它（老安装自愈之前的那一刻）；自愈之后新名字优先。
    /// home 换成了一次性临时目录，不碰真实的 `~/.jishu-agent`。
    #[test]
    fn resolve_pi_runtime_uses_the_renamed_engine_of_the_agent_dir() {
        let _globals = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        let _override = WithoutPiBinOverride::arm();

        let agent_dir = crate::agent::jishu_self::paths::agent_root().unwrap();
        let bin = agent_dir.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join(LEGACY_ENGINE_FILE_NAME), b"legacy").unwrap();
        let cli = agent_dir
            .join("packages")
            .join("coding-agent")
            .join("dist")
            .join("bundle")
            .join("cli.js");
        std::fs::create_dir_all(cli.parent().unwrap()).unwrap();
        std::fs::write(&cli, b"// cli").unwrap();
        let cli_arg = [cli.to_string_lossy().to_string()];

        let runtime = resolve_pi_runtime().unwrap();
        assert_eq!(runtime.program, bin.join(LEGACY_ENGINE_FILE_NAME));
        assert_eq!(runtime.source, PiRuntimeSource::NodeModule);
        assert_eq!(runtime.base_args, cli_arg);

        std::fs::write(bin.join(ENGINE_FILE_NAME), b"engine").unwrap();
        let runtime = resolve_pi_runtime().unwrap();
        assert_eq!(runtime.program, bin.join(ENGINE_FILE_NAME));
        assert_eq!(runtime.base_args, cli_arg);
    }
}
