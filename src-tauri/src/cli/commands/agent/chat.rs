use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;

use crate::agent::jishu_self::{pi_model, pi_runtime, pi_session};
use crate::agent::normalized::ContentBlock;
use crate::agent::{AgentRegistry, ConfigSurface, NormalizedEvent, TransportSurface};
use crate::agent_runtime::{run_turn_blocking, transport_for_agent, AgentTurnRequest};
use crate::cli::args::ChatAction;
use crate::cli::error::CliError;
use crate::cli::jsonl::JsonlWriter;
use crate::cli::output::ExecutionContext;

pub fn run(action: ChatAction, _ctx: &ExecutionContext) -> Result<(), CliError> {
    match action {
        ChatAction::Start { agent, project } => start(agent, project),
        ChatAction::Send {
            agent,
            project,
            message,
            message_file,
            message_stdin,
            session,
            stream_json,
            no_wait,
        } => send(
            agent,
            project,
            message,
            message_file,
            message_stdin,
            session,
            stream_json,
            no_wait,
        ),
        ChatAction::Resume { id } => resume(&id),
        ChatAction::Abort { id } => abort(&id),
        ChatAction::Tail { id } => tail(&id),
    }
}

// CLI send 的参数面与 ChatAction 解构一一对应，参数无法再收窄。
#[allow(clippy::too_many_arguments)]
fn send(
    agent_id: String,
    project: String,
    message: Option<String>,
    message_file: Option<String>,
    message_stdin: bool,
    session: Option<String>,
    stream_json: bool,
    no_wait: bool,
) -> Result<(), CliError> {
    let msg = resolve_message(message, message_file, message_stdin)?;
    if no_wait {
        return Err(CliError::InvalidArg(
            "--no-wait is not supported by the unified AgentRuntime send path".to_string(),
        ));
    }

    let registry = AgentRegistry::new();
    if registry.get(&agent_id).is_none() {
        return Err(CliError::NotFound(format!("Agent not found: {agent_id}")));
    }
    // 要起 pi 引擎的发送与交互同一条自愈（D18 甲）：别的 transport 不碰共享池，
    // 不多此一举。判法与 run_turn_blocking 派发用的同一个 resolve_transport。
    if transport_for_agent(&registry, &agent_id).map_err(CliError::Internal)?
        == TransportSurface::PiRpc
    {
        ensure_pi_pool_ready_for_engine_start()?;
    }

    let output = run_turn_blocking(
        &registry,
        AgentTurnRequest {
            agent_id,
            project_path: project.clone(),
            session_id: session,
            message: msg,
            timeout_secs: 600,
            model_override: None,
            pending_entry: None,
            user_text: None,
            // 命令行发话不进工作树（会话级工作树只属于界面里的对话，v0.10.1 需求2）
            worktree_path: None,
            // 命令行不经指挥台，恒非任务会话（v0.10.2 需求15 批次04）
            task_session: false,
        },
        None,
    )
    .map_err(CliError::Internal)?;
    // 这个项目可能才刚被机枢认识（会话记录刚落在它名下）：告诉正在运行的界面项目清单可能变了。
    // 回合没跑完也一样——记录已经落了。
    announce_turn_in_project(&project);

    emit_runtime_events(&output.events, stream_json)?;
    if !output.exit_success {
        return Err(CliError::Internal(format!(
            "Agent failed: {:?}",
            output.exit_code
        )));
    }
    Ok(())
}

/// 在一个项目里跑过回合之后：告诉正在运行的界面「这个路径的项目可能新登记了」（v0.10.2 需求9 批次02）。
/// 界面没在跑、这个平台没有这条通道，都当没事——不改退出码、不往输出里写。相对路径按当前目录补全。
fn announce_turn_in_project(project: &str) {
    let Some(path) = std::fs::canonicalize(project)
        .ok()
        .filter(|path| path.is_dir())
    else {
        return;
    };
    let path =
        crate::os_adapter::file_reveal::strip_verbatim_prefix(&path.to_string_lossy()).to_string();
    let line = crate::project_signals::format_signal(
        &crate::project_signals::ProjectSignal::ProjectsChanged { path: Some(path) },
    );
    let _ = crate::project_signals::send(&line);
}

fn emit_runtime_events(events: &[NormalizedEvent], stream_json: bool) -> Result<(), CliError> {
    if stream_json {
        let mut writer = JsonlWriter::stdout();
        for event in events {
            writer
                .emit(event)
                .map_err(|e| CliError::Internal(e.to_string()))?;
        }
        return Ok(());
    }

    for event in events {
        match event {
            NormalizedEvent::TextDelta { delta } | NormalizedEvent::Thinking { delta } => {
                print!("{delta}");
            }
            NormalizedEvent::Message { content } => {
                for block in content {
                    print_content_block(block);
                }
            }
            NormalizedEvent::Error { message, .. } => eprintln!("{message}"),
            _ => {}
        }
    }
    std::io::stdout().flush().map_err(CliError::Io)
}

fn print_content_block(block: &ContentBlock) {
    match block {
        ContentBlock::Text { text } => print!("{text}"),
        ContentBlock::Thinking { thinking } => print!("{thinking}"),
        _ => {}
    }
}

fn resolve_message(
    message: Option<String>,
    message_file: Option<String>,
    message_stdin: bool,
) -> Result<String, CliError> {
    let sources = [message.is_some(), message_file.is_some(), message_stdin];
    let count = sources.iter().filter(|&&x| x).count();
    if count > 1 {
        return Err(CliError::InvalidArg(
            "--message, --message-file, --message-stdin are mutually exclusive".to_string(),
        ));
    }
    if let Some(msg) = message {
        return Ok(msg);
    }
    if let Some(path) = message_file {
        return std::fs::read_to_string(&path).map_err(CliError::Io);
    }
    if message_stdin {
        let mut buf = String::new();
        std::io::stdin()
            .read_to_string(&mut buf)
            .map_err(CliError::Io)?;
        return Ok(buf);
    }
    Err(CliError::InvalidArg(
        "One of --message, --message-file, --message-stdin is required".to_string(),
    ))
}

fn start(agent_id: String, project: String) -> Result<(), CliError> {
    let registry = AgentRegistry::new();
    let agent = registry
        .get(&agent_id)
        .ok_or_else(|| CliError::NotFound(format!("Agent not found: {agent_id}")))?;
    let result = if matches!(agent.config_surface(), ConfigSurface::ModelStore { .. }) {
        run_jishu_self_interactive(&project, None)
    } else {
        run_native_interactive(agent, &project, None)
    };
    announce_turn_in_project(&project);
    result
}

fn resume(id: &str) -> Result<(), CliError> {
    let location = pi_session::find_pi_session_location(id).map_err(CliError::Internal)?;
    let result = run_jishu_self_interactive(&location.project_path, Some(location.path.as_path()));
    announce_turn_in_project(&location.project_path);
    result
}

/// 起引擎前先走机枢同一条自愈（D18 甲的口径：命令行直起的引擎装包时也要拿
/// 安装锁）。包齐全时零代价——不拿锁、不起任何子进程；要装就拿跨进程安装
/// 锁装齐（同 [`crate::agent::jishu_self::install_gate`]）。装不上或等锁到
/// 期限：不起引擎，把原因用用户语言报出去（调用方非零退出）。不包住引擎
/// 运行的整个过程——只在起引擎前对齐一次。
fn ensure_pi_pool_ready_for_engine_start() -> Result<(), CliError> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| CliError::Internal(e.to_string()))?;
    let outcome = runtime
        .block_on(crate::agent::jishu_self::JishuSelfAgent::ensure_pi_extensions_installed())
        .map_err(CliError::Internal)?;
    // 与机枢启动同一收尾：装上了就同步运行时配置与注册表（部分失败也同步装成了的）。
    crate::agent::jishu_self::JishuSelfAgent::apply_install_outcome(&outcome);
    if !outcome.failed.is_empty() {
        // 装不上不起引擎：带着缺口起引擎，引擎会自己去装（第二个安装程序），
        // 正是裁决要堵的并发。非零退出由调用方按 Err 返回。
        return Err(CliError::Internal(format!(
            concat!(
                "扩展包装不上（{}）",
                "，无法启动对话",
                "；请稍后再试或检查网络"
            ),
            outcome.failed.join("；")
        )));
    }
    Ok(())
}

fn run_jishu_self_interactive(
    project_path: &str,
    session_file: Option<&Path>,
) -> Result<(), CliError> {
    ensure_pi_pool_ready_for_engine_start()?;
    let runtime = pi_runtime::resolve_pi_runtime().map_err(CliError::Internal)?;
    let model_args = pi_model::build_pi_model_args_from_active().map_err(CliError::Internal)?;
    let sessions_root = pi_session::pi_sessions_root().map_err(CliError::Internal)?;
    std::fs::create_dir_all(&sessions_root).map_err(CliError::Io)?;

    let invocation = build_jishu_self_interactive_invocation(
        runtime,
        &sessions_root,
        session_file,
        &model_args,
        project_path,
    );
    run_process_in_current_terminal(invocation)
}

fn run_native_interactive(
    agent: &(dyn crate::agent::traits::AgentPlugin + Send + Sync),
    project_path: &str,
    session_id: Option<&str>,
) -> Result<(), CliError> {
    let command = session_id
        .map(|sid| agent.build_resume_command(sid))
        .unwrap_or_else(|| agent.build_launch_command());
    run_shell_command_in_current_terminal(&command, project_path)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ProcessInvocation {
    program: PathBuf,
    args: Vec<String>,
    cwd: String,
    envs: Vec<(String, String)>,
}

fn build_jishu_self_interactive_invocation(
    runtime: pi_runtime::PiRuntimeCommand,
    sessions_root: &Path,
    session_file: Option<&Path>,
    model_args: &[String],
    project_path: &str,
) -> ProcessInvocation {
    let mut args = runtime.base_args;
    args.extend(pi_runtime::build_pi_interactive_args(
        sessions_root,
        session_file,
        model_args,
    ));
    args.push("--append-system-prompt".to_string());
    args.push(crate::agent::jishu_self::JISHU_AGENT_IDENTITY_PROMPT.to_string());

    let mut envs = vec![("PI_SKIP_VERSION_CHECK".to_string(), "1".to_string())];
    // 智能体目录告诉引擎：命令行起的引擎和界面起的落在同一份目录里（开发构建是它自己的那一份）。
    envs.extend(crate::agent::jishu_self::paths::agent_dir_envs());

    ProcessInvocation {
        program: runtime.program,
        args,
        cwd: project_path.to_string(),
        envs,
    }
}

fn run_process_in_current_terminal(invocation: ProcessInvocation) -> Result<(), CliError> {
    let mut cmd = std::process::Command::new(&invocation.program);
    cmd.args(&invocation.args)
        .current_dir(&invocation.cwd)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    for (key, value) in invocation.envs {
        cmd.env(key, value);
    }
    let status = cmd.status().map_err(CliError::Io)?;
    if status.success() {
        Ok(())
    } else {
        Err(CliError::Internal(format!(
            "Interactive agent exited with: {:?}",
            status.code()
        )))
    }
}

fn run_shell_command_in_current_terminal(command: &str, cwd: &str) -> Result<(), CliError> {
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut cmd = std::process::Command::new("cmd");
        cmd.args(["/C", command]);
        cmd
    };

    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut cmd = std::process::Command::new("sh");
        cmd.args(["-lc", command]);
        cmd
    };

    let status = cmd
        .current_dir(cwd)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()
        .map_err(CliError::Io)?;
    if status.success() {
        Ok(())
    } else {
        Err(CliError::Internal(format!(
            "Interactive command exited with: {:?}",
            status.code()
        )))
    }
}

fn abort(_id: &str) -> Result<(), CliError> {
    Err(CliError::Internal("abort: not yet implemented".to_string()))
}

fn tail(_id: &str) -> Result<(), CliError> {
    Err(CliError::Internal("tail: not yet implemented".to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::jishu_self::pi_runtime::{PiRuntimeCommand, PiRuntimeSource};

    #[test]
    fn jishu_interactive_invocation_uses_pi_without_bridge_or_json_mode() {
        let runtime = PiRuntimeCommand {
            program: PathBuf::from("node"),
            base_args: vec!["D:\\pi\\packages\\coding-agent\\dist\\cli.js".to_string()],
            source: PiRuntimeSource::BinEnv,
        };
        let model_args = vec![
            "--provider".to_string(),
            "anthropic".to_string(),
            "--model".to_string(),
            "claude-sonnet-4-5".to_string(),
        ];

        let invocation = build_jishu_self_interactive_invocation(
            runtime,
            Path::new(r"D:\sessions"),
            Some(Path::new(
                r"D:\sessions\--D-Work-app--\2026-06-06T00-00-00.000Z_sid-1.jsonl",
            )),
            &model_args,
            r"D:\Work\app",
        );

        assert_eq!(invocation.program, PathBuf::from("node"));
        assert_eq!(invocation.cwd, r"D:\Work\app");
        assert!(invocation.args.iter().any(|arg| arg == "--session-dir"));
        assert!(invocation.args.iter().any(|arg| arg == "--session"));
        assert!(invocation
            .args
            .iter()
            .any(|arg| arg.ends_with("2026-06-06T00-00-00.000Z_sid-1.jsonl")));
        assert!(invocation
            .args
            .iter()
            .any(|arg| arg == "--append-system-prompt"));
        assert!(!invocation.args.iter().any(|arg| arg == "agent-bridge"));
        assert!(!invocation.args.iter().any(|arg| arg == "--mode"));
    }

    // ── 批次02 追加（D18 甲）：起引擎前先走机枢同一条自愈 ──

    /// 测试隔离：进程级锁（探针替身、环境变量与安装闸全局态共用）+ 临时 home。
    struct Isolation {
        _env_lock: std::sync::MutexGuard<'static, ()>,
        _home: crate::agent::jishu_self::paths::TestHome,
    }

    impl Isolation {
        fn new() -> Self {
            let _env_lock = crate::agent::manifest::env_test_lock()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
            Isolation { _env_lock, _home }
        }

        fn agent_root(&self) -> std::path::PathBuf {
            self._home.path().join(".jishu-agent")
        }
    }

    /// 把 5 个内置包按钉定版本布齐（parse_npm_source 取版本——与自愈同口径）。
    fn lay_current_builtin_pool(agent_root: &std::path::Path) {
        let root = agent_root.join("agent").join("npm").join("node_modules");
        for (source, dir, _) in crate::agent::jishu_self::builtin_extensions() {
            let (_, ver) = crate::agent::jishu_self::parse_npm_source(&source);
            let pkg = root.join(dir.as_str());
            std::fs::create_dir_all(&pkg).unwrap();
            std::fs::write(
                pkg.join("package.json"),
                format!(r#"{{"name":"{dir}","version":"{ver}"}}"#),
            )
            .unwrap();
        }
    }

    /// 健康路径零代价：包齐全时直接过——不拿锁（install.lock 不出现）、
    /// 不起任何子进程。
    #[test]
    fn engine_start_heal_is_zero_cost_when_pool_is_current() {
        let iso = Isolation::new();
        lay_current_builtin_pool(&iso.agent_root());
        ensure_pi_pool_ready_for_engine_start().expect("包齐全应直接过");
        assert!(
            !iso.agent_root().join("install.lock").exists(),
            "健康路径不该拿安装锁"
        );
    }

    /// 包缺了、装不上（测试环境解析不到运行时）：不起引擎，报用户语言。
    #[test]
    fn engine_start_refuses_when_packages_cannot_be_installed() {
        let iso = Isolation::new();
        lay_current_builtin_pool(&iso.agent_root());
        // 弄缺一个：整个目录删掉。
        let root = iso
            .agent_root()
            .join("agent")
            .join("npm")
            .join("node_modules");
        std::fs::remove_dir_all(root.join("pi-subagents")).unwrap();
        let err = match ensure_pi_pool_ready_for_engine_start() {
            Ok(()) => panic!("装不上不该放行起引擎"),
            Err(e) => e.to_string(),
        };
        assert!(err.contains("无法启动对话"), "给用户的话：{err}");
        assert!(err.contains("请稍后再试"), "给下一步：{err}");
    }

    /// 别的进程拿着安装锁、又到了期限：不起引擎，报「另一个程序正在安装…」。
    #[test]
    fn engine_start_reports_when_another_process_is_installing() {
        let iso = Isolation::new();
        lay_current_builtin_pool(&iso.agent_root());
        std::fs::remove_dir_all(
            iso.agent_root()
                .join("agent")
                .join("npm")
                .join("node_modules")
                .join("pi-subagents"),
        )
        .unwrap();
        let lock_file = iso.agent_root().join("install.lock");
        let mut child =
            crate::agent::jishu_self::install_gate::tests::spawn_lock_holder(&lock_file);
        let _timeout = crate::agent::jishu_self::install::tests::InstallTimeoutGuard::arm(300);
        let err = match ensure_pi_pool_ready_for_engine_start() {
            Ok(()) => panic!("锁被别人拿着、装不上，不该放行"),
            Err(e) => e.to_string(),
        };
        assert!(err.contains("另一个程序正在安装"), "不出现内部术语：{err}");
        assert!(err.contains("请稍后再试"), "给下一步：{err}");
        let _ = child.kill();
        let _ = child.wait();
    }
}
