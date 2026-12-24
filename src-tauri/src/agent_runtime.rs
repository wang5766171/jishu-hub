use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
use tokio::process::ChildStdin;

use crate::acp_runtime::AcpControl;
use crate::agent::normalized::{TurnEndReason, UsageStats};
use crate::agent::{
    AcpCommandSpec, AgentPlugin, AgentRegistry, ChatRequest, NormalizedEvent,
    ResolvedSessionPromptInjection, TransportSurface,
};

pub struct AgentTurnRequest {
    pub agent_id: String,
    pub project_path: String,
    pub session_id: Option<String>,
    pub message: String,
    pub timeout_secs: u64,
    /// v0.9.5 需求2：模型覆盖 (provider, model)——透传 ChatRequest
    /// （jishu-self 的 --provider/--model）；None 用全局 active。
    pub model_override: Option<(String, String)>,
    /// v0.9.8 评审修复轮 R1-1：发送入口防丢账的身份——随请求带到引擎侧，
    /// prompt 真正落地时按它结算入口账（仅声明「落盘回执可对账」能力的
    /// 通道消费）。
    pub pending_entry: Option<crate::pending_messages::PendingEntryRef>,
    /// 用户原文（未经消息组装）。GUI 发送入口带入——扩展命令必须按原文交给
    /// 引擎（见 [`crate::acp_runtime::PromptPayload::user_text`]）；其余入口 None。
    pub user_text: Option<String>,
    /// v0.10.1 需求2：这个会话在 hub 建的 git 工作树里跑时，工作树的路径——进程的工作目录换成
    /// 它，别的（项目归属、上下文环境变量）照旧按 `project_path`。调用方照会话记录解析出来
    /// （`chat::session_worktree_dir` / `git_worktree::claim_standby`）；`None` = 在项目目录里跑。
    /// 只有声明了 `WORKTREE_SESSION` 能力位的智能体、且走长连接通道时才生效（见 `prepare_gui_turn`）。
    pub worktree_path: Option<String>,
    /// v0.10.2 需求15 批次04（D19）：这一回合已知按任务会话对待（指挥台拉起的回合传 `true`——
    /// 新会话拿临时键发起，按会话号找不到步骤）；人在界面上发的话传 `false`，`prepare_gui_turn`
    /// 里再按判定源算（全局档位是只读时才问）。
    pub task_session: bool,
}

/// hub 上下文环境变量（v0.8.1 需求8 P1）：GUI 会话 spawn 智能体进程时
/// 注入。智能体的 shell 工具继承 env，因此工具插件 / 自研 CLI 同样可读
/// （`echo $JISHU_PROJECT_PATH` / `jishu-cli memory set --project ...`）。
/// ACP 与 CLI 两条 turn 路径共用；无头任务路径不注入（边界）。
pub fn hub_context_envs(
    agent_id: &str,
    project_path: &str,
    session_id: Option<&str>,
) -> Vec<(String, String)> {
    let mut envs = vec![
        ("JISHU_AGENT_ID".to_string(), agent_id.to_string()),
        ("JISHU_PROJECT_PATH".to_string(), project_path.to_string()),
        (
            "JISHU_SESSION_ID".to_string(),
            session_id.unwrap_or("").to_string(),
        ),
        (
            "JISHU_HUB_HOME".to_string(),
            crate::agent::manifest::hub_home()
                .to_string_lossy()
                .to_string(),
        ),
    ];
    // v0.10.0 需求2 装包后：主智能体工作目录里的会话带「交动作」工具——随包扩展 jishu-lead-action.ts 只在
    // 带了这个标记的进程里注册 jishu_action。不带标记的进程里那个扩展文件什么都不做：开发实例会把文件部署进
    // 同一个智能体目录，还开着的旧版本应用的新会话也加载它——不能让旧版的主智能体看到一个它那边调不通的工具。
    if is_lead_workspace(project_path) {
        envs.push(("JISHU_LEAD_ACTION_TOOL".to_string(), "1".to_string()));
        // v0.10.2 需求15 批次02：这个 hub 支持主智能体的九个调度动作（look / continue / hold /
        // release / skip / retry / move / add_step / edit_step）。随包扩展 jishu-lead-action.ts 只在
        // `JISHU_LEAD_ACTIONS=2` 时才把这九种写进 jishu_action 的说明和参数——还开着的旧版本应用的
        // 主智能体进程不带它，看到的行为和旧版完全一样（旧引擎解析不了这九种，给了只会照着交、交了报错）。
        envs.push(("JISHU_LEAD_ACTIONS".to_string(), "2".to_string()));
        // v0.10.3 需求3 批次04：这个 hub 支持主智能体的 tag 动作（给智能体贴标签，需求1 落的——
        // 话术 task-talk-executors 教过、引擎解析与落账都在，工具参数表一直没暴露它，本批补上）。
        // 开关不并进 JISHU_LEAD_ACTIONS：那个 =2 在还开着的 v0.10.2 应用上也设，而它的引擎不认
        // tag（「不能让旧版看到调不通的工具」同门口径）。随包扩展只在 `JISHU_LEAD_TAG=1` 时把
        // tag 写进 jishu_action 的说明和参数。
        envs.push(("JISHU_LEAD_TAG".to_string(), "1".to_string()));
    }
    // v0.10.1 需求4 反馈 #5：项目目录里的会话带「上报步骤结果」的工具——随包扩展 jishu-step-result.ts 只在
    // 带了这个标记的进程里注册 jishu_step_result（任务步骤在项目里跑；主智能体工作目录不带）。同上面那个
    // 标记一样按目录给、不按智能体认：扩展文件只部署进声明了 `STEP_RESULT_TOOL` 能力位的通道（pi）的
    // 扩展目录，别家智能体的进程不装载它，标记对它们没有作用。标记按进程给，分不出哪条会话是步骤：
    // 内置 jishu agent 在项目里的普通对话也看得到这个工具，调了由服务层按会话号回一句「不需要上报」
    //（不按报错处理，`CommandCenterService::record_step_tool_result`）。
    if !is_lead_workspace(project_path) {
        envs.push(("JISHU_STEP_RESULT_TOOL".to_string(), "1".to_string()));
    }
    // v0.10.2 需求16 第二步：开了 Worktree 模式的会话带「工作树工具」的标记——随包扩展
    // jishu-worktree.ts 只在带了这个标记的进程里注册 jishu_worktree（建 / 列 / 进入 / 删）。
    // 第三方智能体的扩展目录里没有那个文件，标记对它们没有作用（门同 JISHU_STEP_RESULT_TOOL，
    // 按进程给；还开着的旧版本应用的新会话里文件在但标记不带，和旧 hub 互配不炸）。
    if session_id.is_some_and(|sid| crate::session_worktrees::mode_on(sid)) {
        envs.push(("JISHU_WORKTREE_TOOL".to_string(), "1".to_string()));
        // 第三步（D8 / E24）：子代理的工作树根目录指到 hub 数据目录下（pi-subagents 只认这个
        // env，不开模式的会话不注入、它按自己的默认走）。叶子长在
        // `<根>/<仓库目录名>/pi-worktree-<runId>-<序号>`，分支带 `pi-subagents/` 前缀，跑完默认
        // 留着——hub 把它们列进浮层（`git_worktree::subagent_trees`），清理不替它做。
        envs.push((
            "PI_SUBAGENTS_WORKTREE_DIR".to_string(),
            crate::agent::manifest::hub_home()
                .join("worktrees")
                .to_string_lossy()
                .to_string(),
        ));
    }
    envs
}

/// 主智能体（分派者）的工作目录：`<hub 目录>/command-center/dispatcher`。这一条式子只写在这里（v0.10.0
/// 终审 Z-P1-7）——建目录的地方（`commands::command_center::setup`，上层）和认目录的地方
/// （[`is_lead_workspace`]）都问这里，两边不会各写一遍写岔。
pub fn lead_workspace_dir() -> std::path::PathBuf {
    crate::agent::manifest::hub_home()
        .join("command-center")
        .join("dispatcher")
}

/// 这个目录是不是主智能体（分派者）的工作目录（[`lead_workspace_dir`]）。大小写、斜杠方向、结尾的
/// 斜杠不算差别。
pub fn is_lead_workspace(project_path: &str) -> bool {
    fn norm(path: &std::path::Path) -> String {
        let text = path.to_string_lossy().replace('\\', "/");
        let trimmed = text.trim_end_matches('/');
        if cfg!(windows) {
            trimmed.to_lowercase()
        } else {
            trimmed.to_string()
        }
    }
    norm(std::path::Path::new(project_path)) == norm(&lead_workspace_dir())
}

pub struct RuntimeStdinBridge {
    pub receiver: tokio::sync::mpsc::UnboundedReceiver<String>,
    pub cancelled: Arc<Mutex<bool>>,
}

#[derive(Debug, Clone)]
pub struct AgentTurnOutput {
    pub events: Vec<NormalizedEvent>,
    pub exit_success: bool,
    pub exit_code: Option<i32>,
}

pub enum PreparedGuiTurn {
    Cli(PreparedCliTurn),
    Acp(PreparedAcpTurn),
}

pub struct PreparedCliTurn {
    pub agent_id: String,
    pub session_id: Option<String>,
    pub message: String,
    pub command: tokio::process::Command,
    pub pipe_stdin: bool,
    pub consumes_stdin: bool,
    pub normalizer: crate::agent::StreamEventNormalizer,
    pub stderr_relay: bool,
    pub eof_is_complete: bool,
    /// hub 上下文 env 注入源（v0.8.1 需求8 P1）：spawn 时附加
    /// JISHU_AGENT_ID / JISHU_PROJECT_PATH / JISHU_SESSION_ID / JISHU_HUB_HOME。
    /// 构造后经 hub_context_envs 闭包消费，字段本体无读取面。
    #[allow(dead_code)]
    pub project_path: String,
}

pub struct PreparedAcpTurn {
    pub agent_id: String,
    /// 进程的工作目录。平时就是项目目录；这个会话在 git 工作树里跑时是工作树的路径
    /// （v0.10.1 需求2，`prepare_gui_turn`）——预连接池按它比「是不是同一个项目」，所以池里
    /// 按项目目录暖着的进程不会被工作树里的会话接管走。
    pub project_path: String,
    pub gui_session_id: Option<String>,
    pub native_session_id: Option<String>,
    pub message: String,
    pub command: AcpCommandSpec,
    /// 进程启动时就固定下来、又不在命令行上的配置（[`crate::agent::ConfigAdapter::process_config_tag`]）；
    /// 启动签名的一部分。
    pub config_tag: Option<String>,
    pub transport: TransportSurface,
    pub resolved_session_prompt_injection: Option<ResolvedSessionPromptInjection>,
    /// 随请求带来的防丢账身份（见 [`AgentTurnRequest::pending_entry`]）。
    pub pending_entry: Option<crate::pending_messages::PendingEntryRef>,
    /// 随请求带来的用户原文（见 [`AgentTurnRequest::user_text`]）。
    pub user_text: Option<String>,
}

pub struct GuiTurnHandle {
    pub agent_id: String,
    pub session_id: String,
    pub process_id: u32,
    pub stdin: Option<Arc<Mutex<Option<ChildStdin>>>>,
    pub acp: Option<AcpControl>,
}

/// 启动签名（临时需求：模型切换不生效修复）：AcpCommandSpec 的稳定摘要——
/// program + args + 排序 envs + 进程启动时固定的配置（[`PreparedAcpTurn::config_tag`]）的 sha256。
/// **归一排除**易变项：
/// - args 中 `--session-id <值>`（首条消息以 pending id 启动、后续以真实 id
///   重建，值不同但进程语义相同，不排除会每轮假漂移）；
/// - env `JISHU_SESSION_ID`（同因）。
///
/// 其余任何差异（--provider/--model、通道 env、工具面、系统提示、审批开关这类
/// 启动时读入的配置）都视为配置漂移——调用方据此回收长驻进程并按当前配置重拉
/// （回合进行中的不回收，见 `chat::send_message` 的漂移检测）。
pub fn acp_turn_signature(prepared: &PreparedGuiTurn) -> Option<String> {
    let PreparedGuiTurn::Acp(acp) = prepared else {
        return None;
    };
    acp_command_signature(&acp.command, acp.config_tag.as_deref())
}

/// v0.9.7 需求12：command 级启动签名（`acp_turn_signature` 的底层——
/// 预连接池持有 AcpCommandSpec（无 PreparedGuiTurn 包装）时直接计算，
/// 归一规则与回合签名完全一致（同一把尺子，池条目与真实回合可互比）。
/// `config_tag` 是这个智能体「启动时固定、不在命令行上」的配置
/// （[`crate::agent::ConfigAdapter::process_config_tag`]）；没有就传 `None`。
pub fn acp_command_signature(
    command: &crate::agent::AcpCommandSpec,
    config_tag: Option<&str>,
) -> Option<String> {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(command.program.as_bytes());
    hasher.update(b"\x00args\x00");
    let mut skip_next = false;
    for arg in &command.args {
        if skip_next {
            skip_next = false;
            continue;
        }
        if arg == "--session-id" {
            skip_next = true;
            continue;
        }
        hasher.update(arg.as_bytes());
        // 显式 escape 防编辑器剥控制字符（评审 P1-1）：args 间以 0x1f 分隔，
        // 否则 ["--model","abc"] 与 ["--modelabc"] 拼接后同串、签名碰撞。
        hasher.update(b"\x1f");
    }
    hasher.update(b"\x00envs\x00");
    let mut envs: Vec<&(String, String)> = command.envs.iter().collect();
    envs.sort();
    for (key, value) in envs {
        if key == "JISHU_SESSION_ID" {
            continue;
        }
        hasher.update(key.as_bytes());
        hasher.update(b"=");
        hasher.update(value.as_bytes());
        // 显式 escape 防编辑器剥控制字符（评审 P1-1）：env 间以 0x1e 分隔。
        hasher.update(b"\x1e");
    }
    // 启动时固定、不在命令行上的配置（v0.10.0 公司实测反馈第 6 点）。固定写上这段分隔，
    // 让「没有这类配置」和「有、值为空串」不会落到同一个摘要上。
    hasher.update(b"\x00config\x00");
    hasher.update(config_tag.unwrap_or("").as_bytes());
    Some(format!("{:x}", hasher.finalize()))
}

/// v0.9.7 需求12：AcpCommandSpec → tokio 进程构造（stdin/stdout/stderr 全
/// piped、no-window、用户级 PATH 补全）。`start_gui_acp_turn` 与预连接池
/// 共用——保证池中进程与真实回合进程的启动形态逐字节一致（cwd 除外，
/// 由调用方传入）。
pub fn build_tokio_command_from_spec(
    spec: &crate::agent::AcpCommandSpec,
    cwd: &str,
) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(&spec.program);
    command.args(&spec.args).current_dir(cwd);
    for (key, value) in &spec.envs {
        command.env(key, value);
    }
    command.stdin(std::process::Stdio::piped());
    command.stdout(std::process::Stdio::piped());
    command.stderr(std::process::Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        crate::process_command::tokio_no_window(&mut command);
    }
    crate::process_command::extend_path_for_child_tokio(&mut command);
    command
}

pub fn transport_for_agent(
    registry: &AgentRegistry,
    agent_id: &str,
) -> Result<TransportSurface, String> {
    registry
        .get(agent_id)
        .map(|agent| agent.resolve_transport())
        .ok_or_else(|| format!("Agent not found: {agent_id}"))
}

/// Emit a diagnostic event recording the transport a GUI turn **actually**
/// dispatched over — i.e. the subprocess genuinely spawned (a CLI child vs. an
/// ACP/PiRPC/CodexAppServer JSON-RPC process). This is the runtime ground
/// truth, NOT the probe/declarative surface: it only fires after a successful
/// spawn, so what the F12 console sees is the real command path. The frontend
/// listens on `agent-dispatch` and logs it. Only the GUI (chat) path emits
/// (it is the only path that has an `AppHandle`).
fn emit_dispatch(
    app: &AppHandle,
    agent_id: &str,
    session_id: &str,
    transport: &TransportSurface,
    program: Option<&str>,
    pid: u32,
) {
    let payload = json!({
        "agent_id": agent_id,
        "session_id": session_id,
        // Serializes to snake_case ("acp_preferred" / "pi_rpc" / "cli" / ...),
        // matching the transport field the frontend already consumes.
        "transport": transport,
        "program": program,
        "pid": pid,
    });
    if let Err(e) = app.emit("agent-dispatch", &payload) {
        log::warn!("failed to emit agent-dispatch diagnostic: {e}");
    }
}

pub fn prepare_gui_turn(
    registry: &AgentRegistry,
    request: AgentTurnRequest,
) -> Result<PreparedGuiTurn, String> {
    // v0.9.7 需求5 E2：project_root 兜底换算（双保险——send_message IPC 入口
    // 已换算；此处覆盖其余构造 AgentTurnRequest 的调用方）。
    let request = AgentTurnRequest {
        project_path: crate::project::resolve_project_root_or_default(&request.project_path),
        ..request
    };
    let agent = registry
        .get(&request.agent_id)
        .ok_or_else(|| format!("Agent not found: {}", request.agent_id))?;
    let transport = transport_for_agent(registry, &request.agent_id)?;
    let gui_session_id = request.session_id.clone();
    let native_session_id = request
        .session_id
        .clone()
        .filter(|session_id| !crate::agent::command_config::is_transient_session_id(session_id));
    // v0.10.1 需求2 + v0.10.2 需求16：会话在 git 工作树里跑。给了树就把进程的工作目录换成它——
    // 会话那一栏只有声明了 `WORKTREE_SESSION` 能力位的智能体会给（界面的领用入口只认那几家）；
    // 任务步骤的树是引擎备的，**和执行者是哪家无关**（第三方执行者也在自己的树里跑，02 第 4 节）。
    // 启动命令的调整（会话记录仍归在项目下这类）交给声明了角色的适配器；没有角色的只换目录。
    // 项目归属、上下文环境变量（JISHU_PROJECT_PATH）照旧按项目目录——工作树是「在哪儿干活」，
    // 不是另一个项目。
    let worktree = request.worktree_path.clone();

    // v0.10.2 需求15 批次04（D19「任务模式下不提供只读模式」）：任务会话的引擎永远不带只读
    // 白名单。指挥台拉起的回合（`task_session`）直接算；人在界面上发的话按判定源算——全局
    // 档位是只读时才问（换算只在那种情况下改变结果，别的时候不多查）。在这里统一判定，发送
    // 入口、漂移重签、静默恢复三条路都带上（ChatRequest.task_session），不留第二处判断。
    let task_session = request.task_session
        || (crate::hub::load_agent_tool_mode(&request.agent_id)
            .ok()
            .flatten()
            .as_deref()
            == Some("readonly")
            && request.session_id.as_deref().is_some_and(|sid| {
                crate::agent::policy::probe_task_session(&request.project_path, sid)
            }));

    match transport {
        TransportSurface::AcpPreferred
        | TransportSurface::PiRpc
        | TransportSurface::CodexAppServer => {
            let req = ChatRequest {
                project_path: request.project_path.clone(),
                session_id: native_session_id.clone(),
                message: request.message.clone(),
                model_override: request.model_override.clone(),
                task_session,
            };
            let mut command = agent.build_acp_command(&req)?;
            // hub 上下文 env 注入（v0.8.1 需求8 P1）：ACP 会话进程同样可读。
            command.envs.extend(hub_context_envs(
                &request.agent_id,
                &request.project_path,
                gui_session_id.as_deref(),
            ));
            // 工作树里的会话：启动命令按这家智能体的规则调整，进程的工作目录换成工作树
            let (command, cwd) = match worktree.as_deref() {
                Some(worktree_path) => match agent.as_worktree_sessions() {
                    Some(role) => (
                        role.worktree_command(command, &request.project_path, worktree_path),
                        worktree_path.to_string(),
                    ),
                    None => (command, request.project_path.clone()),
                },
                None => (command, request.project_path.clone()),
            };
            Ok(PreparedGuiTurn::Acp(PreparedAcpTurn {
                agent_id: request.agent_id,
                project_path: cwd,
                gui_session_id,
                native_session_id,
                pending_entry: request.pending_entry,
                user_text: request.user_text,
                message: request.message,
                command,
                config_tag: agent.process_config_tag(),
                transport,
                resolved_session_prompt_injection: agent.resolved_session_prompt_injection(),
            }))
        }
        TransportSurface::Cli | TransportSurface::Embedded => {
            let project_path = request.project_path.clone();
            let req = ChatRequest {
                project_path: request.project_path.clone(),
                session_id: native_session_id,
                message: request.message.clone(),
                model_override: request.model_override.clone(),
                task_session,
            };
            let mut command = agent.build_chat_command(req);
            for (key, value) in hub_context_envs(
                &request.agent_id,
                &request.project_path,
                gui_session_id.as_deref(),
            ) {
                command.env(key, value);
            }
            Ok(PreparedGuiTurn::Cli(PreparedCliTurn {
                agent_id: request.agent_id,
                session_id: gui_session_id,
                message: request.message,
                command,
                pipe_stdin: agent.pipe_chat_stdin(),
                consumes_stdin: agent.consumes_stdin_message(),
                normalizer: agent.stream_event_normalizer(),
                stderr_relay: agent.stderr_relay_as_events(),
                eof_is_complete: agent.treat_eof_as_complete_after_output(),
                project_path,
            }))
        }
    }
}

pub async fn start_gui_turn<Finish, Resolve>(
    app: AppHandle,
    prepared: PreparedGuiTurn,
    on_finish: Finish,
    on_session_resolved: Resolve,
) -> Result<GuiTurnHandle, String>
where
    Finish: FnOnce() + Send + 'static,
    Resolve: Fn(&str) + Send + Sync + 'static,
{
    match prepared {
        PreparedGuiTurn::Cli(turn) => {
            start_gui_cli_turn(app, turn, on_finish, on_session_resolved).await
        }
        PreparedGuiTurn::Acp(turn) => {
            // 需求8 装包后反馈：pi 运行时正在安装/更新（启动期钩子或一键更新）
            // 时等它装完再起进程——现在起只会占住引擎的可执行文件（`bin\jishu-engine.exe`，改名前是 `node.exe`）让安装必败，
            // 起来的也是旧运行时。只有 pi 这一种 transport 等闸。
            if turn.transport == TransportSurface::PiRpc {
                crate::agent_runtime_init::wait_pi_spawn_allowed().await;
            }
            let message = turn.message.clone();
            start_gui_acp_turn(app, turn, Some(message), on_finish, on_session_resolved)
        }
    }
}

/// v0.8.0 需求1 A5：为「历史会话 fork」拉起一个仅 resume、不发首条消息的
/// PiRpc 会话进程（first_message=None：get_state 解析后停在 Idle，等待
/// ForkSession 的 clone）。仅支持 PiRpc transport（clone 是 Pi 原生能力）。
pub async fn start_gui_piresume_session<Finish, Resolve>(
    app: AppHandle,
    prepared: PreparedGuiTurn,
    on_finish: Finish,
    on_session_resolved: Resolve,
) -> Result<GuiTurnHandle, String>
where
    Finish: FnOnce() + Send + 'static,
    Resolve: Fn(&str) + Send + Sync + 'static,
{
    match prepared {
        PreparedGuiTurn::Cli(_) => {
            Err("Session fork requires a stream transport session".to_string())
        }
        PreparedGuiTurn::Acp(turn) => {
            if turn.transport != TransportSurface::PiRpc {
                return Err("Session fork is not supported by this agent".to_string());
            }
            crate::agent_runtime_init::wait_pi_spawn_allowed().await;
            start_gui_acp_turn(app, turn, None, on_finish, on_session_resolved)
        }
    }
}

/// 「这家智能体叫什么」（决策清单 D29）：登记簿里它的显示名——与聊天页智能体切换器是
/// 同一个字段（先例：`command_center::agent_label_probe`、pi 的 `notice_source`
/// 取法）。只读登记簿、不探测；叫不出（登记簿缺席 / 名字为空）给「所选智能体」，
/// 界面文案永不落内部 id。
pub(crate) fn agent_display_name(app: &AppHandle, agent_id: &str) -> String {
    app.try_state::<Mutex<crate::AppState>>()
        .and_then(|state| {
            let s = state.lock().ok()?;
            s.registry
                .get(agent_id)
                .map(|agent| agent.info().display_name)
        })
        .filter(|name: &String| !name.trim().is_empty())
        .unwrap_or_else(|| "所选智能体".to_string())
}

/// 决策清单 D29：spawn 失败（程序找不到 / 启动命令执行失败）的出口——系统报错原文
/// 进日志，界面拿中文三段式（哪家 / 可能原因 / 怎么办）。
fn spawn_failed_message(app: &AppHandle, agent_id: &str, raw: String) -> String {
    log::warn!("{raw}");
    crate::agent::third_party_error::user_message(
        crate::agent::third_party_error::ThirdPartyFailureKind::SpawnFailed,
        &agent_display_name(app, agent_id),
    )
}

async fn start_gui_cli_turn<Finish, Resolve>(
    app: AppHandle,
    mut turn: PreparedCliTurn,
    on_finish: Finish,
    on_session_resolved: Resolve,
) -> Result<GuiTurnHandle, String>
where
    Finish: FnOnce() + Send + 'static,
    Resolve: Fn(&str) + Send + Sync + 'static,
{
    if turn.pipe_stdin {
        turn.command.stdin(std::process::Stdio::piped());
    }
    turn.command
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    let mut child = turn.command.spawn().map_err(|e| {
        // 决策清单 D29：原文（含系统报错）只进日志；界面拿中文三段式。
        spawn_failed_message(
            &app,
            &turn.agent_id,
            format!("Failed to spawn {}: {e}", turn.agent_id),
        )
    })?;
    let pid = child.id().unwrap_or(0);
    let sid = turn
        .session_id
        .clone()
        .unwrap_or_else(|| format!("pending-{pid}"));

    // Record the real dispatch path (CLI subprocess) for F12 inspection.
    emit_dispatch(
        &app,
        &turn.agent_id,
        &sid,
        &TransportSurface::Cli,
        None,
        pid,
    );

    if turn.consumes_stdin {
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(turn.message.as_bytes())
                .await
                .map_err(|e| format!("Failed to write prompt to {} stdin: {e}", turn.agent_id))?;
            if let Err(e) = stdin.shutdown().await {
                log::warn!("Failed to shutdown {} stdin: {}", turn.agent_id, e);
            }
        }
    }

    let stdin = child
        .stdin
        .take()
        .map(|handle| Arc::new(Mutex::new(Some(handle))));
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| format!("No stdout from {} process", turn.agent_id))?;
    let stderr = child.stderr.take();

    crate::cli_runtime::spawn_stream_reader(
        app,
        turn.agent_id.clone(),
        sid.clone(),
        turn.normalizer,
        stdout,
        stderr,
        on_finish,
        on_session_resolved,
        turn.stderr_relay,
        turn.eof_is_complete,
    );
    tauri::async_runtime::spawn(async move {
        let _ = child.wait().await;
    });

    Ok(GuiTurnHandle {
        agent_id: turn.agent_id,
        session_id: sid,
        process_id: pid,
        stdin,
        acp: None,
    })
}

fn start_gui_acp_turn<Finish, Resolve>(
    app: AppHandle,
    turn: PreparedAcpTurn,
    first_message: Option<String>,
    on_finish: Finish,
    on_session_resolved: Resolve,
) -> Result<GuiTurnHandle, String>
where
    Finish: FnOnce() + Send + 'static,
    Resolve: Fn(&str) + Send + Sync + 'static,
{
    let mut command = build_tokio_command_from_spec(&turn.command, &turn.project_path);

    // v0.9.7 需求12：预连接接管——新会话首连（PiRpc、无 native_session_id、
    // 目标 agent 声明 PRECONNECTABLE——评审 P2-⑤ 能力化替代 agent id 分支）
    // 优先从预连接池取现成进程，跳过冷启动（扩展装载/MCP 连接已在池中完成）。
    // resume/fork 轮（--session-id 定死于启动参数）与其余 transport 不接管。
    let reused = app
        .try_state::<std::sync::Mutex<crate::AppState>>()
        .and_then(|state| {
            let s = state.lock().ok()?;
            crate::preconnect::take_for_turn(&s.registry, &turn)
        });
    let took_preconnect = reused.is_some();
    let child = match reused {
        Some(child) => child,
        None => command.spawn().map_err(|e| {
            // 决策清单 D29：原文（含系统报错）只进日志；界面拿中文三段式。
            spawn_failed_message(
                &app,
                &turn.agent_id,
                format!(
                    "Failed to spawn {} {}: {e}",
                    turn.agent_id,
                    turn.transport.as_str()
                ),
            )
        })?,
    };
    let pid = child.id().unwrap_or(0);
    let sid = turn
        .gui_session_id
        .clone()
        .unwrap_or_else(|| format!("pending-{pid}"));

    // Record the real dispatch path (ACP/PiRPC/CodexAppServer JSON-RPC
    // subprocess, plus the actual launched program) for F12 inspection.
    emit_dispatch(
        &app,
        &turn.agent_id,
        &sid,
        &turn.transport,
        Some(turn.command.program.as_str()),
        pid,
    );

    log::info!(
        "Spawning {} session: agent={}, pid={}, project_path={}",
        turn.transport.as_str(),
        turn.agent_id,
        pid,
        turn.project_path
    );

    // v0.9.7 需求12：预连接用掉即补——保持池深（「用掉的不算」语义）。焦点
    // 已切走时 ensure_focus 内部按当前 focus 自行裁决（不补旧项目）。
    // 注意 manage 的类型是 Mutex<AppState>（try_state 按 exact type 查，
    // 写 AppState 运行时恒 None——dev 实测曾因此 refill 静默不触发）。
    if took_preconnect {
        if let Some(state) = app.try_state::<std::sync::Mutex<crate::AppState>>() {
            if let Ok(s) = state.lock() {
                crate::preconnect::ensure_focus(&s.registry, &turn.project_path);
            }
        }
    }

    // 首条 prompt 的防丢账身份、用户原文随消息一起交给通道（仅 PiRpc 落地结算）。
    let first_pending_entries: Vec<crate::pending_messages::PendingEntryRef> =
        turn.pending_entry.into_iter().collect();
    let first_user_text = turn.user_text;
    // Dispatch to the transport's runtime:
    // - PiRpc         → Pi native `--mode rpc` protocol (JSON-line).
    // - CodexAppServer → codex `app-server` (newline-delimited JSON-RPC, turn model).
    // - AcpPreferred  → ACP JSON-RPC 2.0.
    let acp = match turn.transport {
        TransportSurface::PiRpc => crate::pi_rpc_runtime::spawn_pi_rpc_session(
            app,
            turn.agent_id.clone(),
            sid.clone(),
            child,
            turn.project_path,
            turn.native_session_id,
            first_message.map(|message| match first_user_text {
                Some(user_text) => crate::acp_runtime::PromptPayload::composed(
                    message,
                    user_text,
                    first_pending_entries,
                ),
                None => crate::acp_runtime::PromptPayload {
                    message,
                    pending_entries: first_pending_entries,
                    user_text: None,
                },
            }),
            turn.resolved_session_prompt_injection,
            on_finish,
            on_session_resolved,
        ),
        TransportSurface::CodexAppServer => {
            crate::codex_app_server_runtime::spawn_codex_app_server_session(
                app,
                turn.agent_id.clone(),
                sid.clone(),
                child,
                turn.project_path,
                turn.native_session_id,
                first_message.unwrap_or_else(|| turn.message.clone()),
                on_finish,
                on_session_resolved,
            )
        }
        _ => crate::acp_runtime::spawn_acp_session(
            app,
            turn.agent_id.clone(),
            sid.clone(),
            child,
            turn.project_path,
            turn.native_session_id,
            first_message.unwrap_or_else(|| turn.message.clone()),
            on_finish,
            on_session_resolved,
        ),
    };

    Ok(GuiTurnHandle {
        agent_id: turn.agent_id,
        session_id: sid,
        process_id: pid,
        stdin: None,
        acp: Some(acp),
    })
}

/// 阻塞式跑一轮（CLI `jishu agent run` / `chat send`）。
///
/// `cancellation` 取消令牌的内部管线保留（读行 / 等响应处可提前退出，
/// `read_process_line` 有单测），但本入口不接令牌——此前唯一的带令牌调用方
/// 是任务编排器的节点执行，随任务实现清除。
pub fn run_turn_blocking(
    registry: &AgentRegistry,
    request: AgentTurnRequest,
    stdin_bridge: Option<RuntimeStdinBridge>,
) -> Result<AgentTurnOutput, String> {
    let agent = registry
        .get(&request.agent_id)
        .ok_or_else(|| format!("Agent not found: {}", request.agent_id))?;
    let transport = transport_for_agent(registry, &request.agent_id)?;
    let cancellation: Option<Arc<AtomicBool>> = None;

    match transport {
        TransportSurface::AcpPreferred => run_acp_turn_blocking(agent, request, cancellation),
        TransportSurface::PiRpc => run_pi_rpc_turn_blocking(agent, request, cancellation),
        TransportSurface::Cli | TransportSurface::Embedded => {
            run_cli_turn_blocking(agent, request, stdin_bridge, cancellation)
        }
        // Blocking runs drive codex through its CLI form rather than the
        // app-server turn model — interaction generalization targets the
        // interactive GUI path, which is the only consumer of codex's
        // structured mid-turn questions.
        TransportSurface::CodexAppServer => {
            run_cli_turn_blocking(agent, request, stdin_bridge, cancellation)
        }
    }
}

fn run_pi_rpc_turn_blocking(
    agent: &(dyn AgentPlugin + Send + Sync),
    request: AgentTurnRequest,
    cancellation: Option<Arc<AtomicBool>>,
) -> Result<AgentTurnOutput, String> {
    let native_session_id = request
        .session_id
        .clone()
        .filter(|session_id| !crate::agent::command_config::is_transient_session_id(session_id));
    let req = ChatRequest {
        project_path: request.project_path.clone(),
        session_id: native_session_id,
        message: request.message.clone(),
        model_override: request.model_override.clone(),
        // 无头路径：不经指挥台，恒非任务会话（见 ChatRequest::task_session）。
        task_session: false,
    };
    let spec = agent.build_acp_command(&req)?;
    let resolved_session_prompt_injection = agent.resolved_session_prompt_injection();
    let mut cmd = tokio::process::Command::new(&spec.program);
    cmd.args(&spec.args)
        .current_dir(&request.project_path)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    for (key, value) in &spec.envs {
        cmd.env(key, value);
    }
    cmd.kill_on_drop(true);
    crate::process_command::tokio_no_window(&mut cmd);
    crate::process_command::extend_path_for_child_tokio(&mut cmd);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| format!("Runtime: {error}"))?;

    rt.block_on(async move {
        let inner = async move {
            let mut child = cmd
                .spawn()
                .map_err(|error| format!("Spawn PiRPC {}: {error}", request.agent_id))?;
            let mut stdin = child
                .stdin
                .take()
                .ok_or_else(|| "PiRPC process missing stdin".to_string())?;
            let stdout = child
                .stdout
                .take()
                .ok_or_else(|| "PiRPC process missing stdout".to_string())?;
            let mut lines = tokio::io::BufReader::new(stdout).lines();
            let mut events = Vec::new();

            write_pi_rpc_command(&mut stdin, json!({"type": "get_state"})).await?;
            let session_id = loop {
                let line = read_process_line(&mut lines, cancellation.as_ref(), "PiRPC")
                    .await?
                    .ok_or_else(|| "PiRPC stdout closed during initialization".to_string())?;
                let Ok(message) = serde_json::from_str::<serde_json::Value>(&line) else {
                    continue;
                };
                if message.get("type").and_then(|value| value.as_str()) == Some("response")
                    && message.get("command").and_then(|value| value.as_str()) == Some("get_state")
                {
                    break message
                        .get("data")
                        .and_then(|value| value.get("sessionId"))
                        .and_then(|value| value.as_str())
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("pending-{}", child.id().unwrap_or_default()));
                }
            };
            events.push(NormalizedEvent::SessionResolved {
                session_id: session_id.clone(),
            });
            let message = crate::pi_rpc_runtime::apply_resolved_session_prompt_injection(
                request.message,
                &session_id,
                resolved_session_prompt_injection.as_ref(),
            );

            write_pi_rpc_command(&mut stdin, json!({"type": "prompt", "message": message})).await?;

            let mut completed = false;
            let mut awaiting_interaction = false;
            while let Some(line) =
                read_process_line(&mut lines, cancellation.as_ref(), "PiRPC").await?
            {
                let Ok(message) = serde_json::from_str::<serde_json::Value>(&line) else {
                    continue;
                };
                if message.get("type").and_then(|value| value.as_str()) == Some("response")
                    && message.get("command").and_then(|value| value.as_str()) == Some("prompt")
                    && message.get("success").and_then(|value| value.as_bool()) == Some(false)
                {
                    let error = message
                        .get("error")
                        .and_then(|value| value.as_str())
                        .unwrap_or("PiRPC prompt failed");
                    events.push(NormalizedEvent::Error {
                        message: error.to_string(),
                        recoverable: false,
                    });
                    events.push(NormalizedEvent::TurnComplete {
                        reason: TurnEndReason::Error,
                        usage: None,
                    });
                    completed = true;
                    break;
                }

                let normalized = crate::pi_rpc_runtime::normalize_pi_agent_event(
                    &message,
                    None,
                    &mut Vec::new(),
                );
                completed = normalized
                    .iter()
                    .any(|event| matches!(event, NormalizedEvent::TurnComplete { .. }));
                awaiting_interaction = normalized
                    .iter()
                    .any(|event| matches!(event, NormalizedEvent::InteractionRequest { .. }));
                events.extend(normalized);
                if completed || awaiting_interaction {
                    break;
                }
            }

            drop(stdin);
            let exit_code =
                match tokio::time::timeout(std::time::Duration::from_secs(3), child.wait()).await {
                    Ok(Ok(status)) => status.code(),
                    Ok(Err(error)) => return Err(format!("PiRPC wait: {error}")),
                    Err(_) => {
                        let _ = child.kill().await;
                        None
                    }
                };
            Ok(AgentTurnOutput {
                events,
                exit_success: completed || awaiting_interaction,
                exit_code,
            })
        };

        tokio::time::timeout(std::time::Duration::from_secs(request.timeout_secs), inner)
            .await
            .map_err(|_| format!("Agent dispatch timed out ({}s)", request.timeout_secs))?
    })
}

async fn write_pi_rpc_command(
    stdin: &mut ChildStdin,
    command: serde_json::Value,
) -> Result<(), String> {
    stdin
        .write_all(format!("{command}\n").as_bytes())
        .await
        .map_err(|error| format!("PiRPC write: {error}"))?;
    stdin
        .flush()
        .await
        .map_err(|error| format!("PiRPC flush: {error}"))
}

fn run_cli_turn_blocking(
    agent: &(dyn AgentPlugin + Send + Sync),
    request: AgentTurnRequest,
    stdin_bridge: Option<RuntimeStdinBridge>,
    cancellation: Option<Arc<AtomicBool>>,
) -> Result<AgentTurnOutput, String> {
    let req = ChatRequest {
        project_path: request.project_path.clone(),
        session_id: request.session_id.clone(),
        message: request.message.clone(),
        model_override: request.model_override.clone(),
        // 无头路径：不经指挥台，恒非任务会话（见 ChatRequest::task_session）。
        task_session: false,
    };
    let mut cmd = agent.build_chat_command(req);
    let pipe_stdin = agent.pipe_chat_stdin();
    let consumes_stdin = agent.consumes_stdin_message();

    if pipe_stdin {
        cmd.stdin(std::process::Stdio::piped());
    }
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());
    cmd.kill_on_drop(true);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("Runtime: {e}"))?;

    rt.block_on(async move {
        let inner = async move {
            let mut child = cmd
                .spawn()
                .map_err(|e| format!("Spawn {}: {e}", request.agent_id))?;

            if pipe_stdin {
                if let Some(mut stdin) = child.stdin.take() {
                    stdin
                        .write_all(request.message.as_bytes())
                        .await
                        .map_err(|e| format!("Write stdin: {e}"))?;
                    if consumes_stdin {
                        stdin
                            .shutdown()
                            .await
                            .map_err(|e| format!("Close stdin: {e}"))?;
                    } else {
                        stdin
                            .write_all(b"\n")
                            .await
                            .map_err(|e| format!("Write stdin newline: {e}"))?;
                        stdin
                            .flush()
                            .await
                            .map_err(|e| format!("Flush stdin: {e}"))?;
                        if let Some(mut bridge) = stdin_bridge {
                            tokio::spawn(async move {
                                while let Some(msg) = bridge.receiver.recv().await {
                                    if *bridge.cancelled.lock().unwrap_or_else(|e| e.into_inner()) {
                                        break;
                                    }
                                    let _ = stdin.write_all(msg.as_bytes()).await;
                                    let _ = stdin.write_all(b"\n").await;
                                    let _ = stdin.flush().await;
                                }
                            });
                        }
                    }
                }
            }

            let mut events = Vec::new();
            let mut awaiting_interaction = false;
            if let Some(stdout) = child.stdout.take() {
                let reader = tokio::io::BufReader::new(stdout);
                let mut lines = reader.lines();
                while let Some(line) =
                    read_process_line(&mut lines, cancellation.as_ref(), "CLI").await?
                {
                    if line.trim().is_empty() {
                        continue;
                    }
                    let normalized = parse_agent_line(agent, &request.agent_id, &line);
                    awaiting_interaction = normalized
                        .iter()
                        .any(|event| matches!(event, NormalizedEvent::InteractionRequest { .. }));
                    events.extend(normalized);
                    if awaiting_interaction {
                        break;
                    }
                }
            }

            if awaiting_interaction {
                let _ = child.kill().await;
                return Ok::<_, String>(AgentTurnOutput {
                    events,
                    exit_success: true,
                    exit_code: None,
                });
            }
            let status = child.wait().await.map_err(|e| format!("Wait: {e}"))?;
            Ok::<_, String>(AgentTurnOutput {
                events,
                exit_success: status.success(),
                exit_code: status.code(),
            })
        };

        tokio::time::timeout(std::time::Duration::from_secs(request.timeout_secs), inner)
            .await
            .map_err(|_| format!("Agent dispatch timed out ({}s)", request.timeout_secs))?
    })
}

fn parse_agent_line(
    agent: &(dyn AgentPlugin + Send + Sync),
    agent_id: &str,
    line: &str,
) -> Vec<NormalizedEvent> {
    if let Ok(event) = serde_json::from_str::<NormalizedEvent>(line) {
        return vec![event];
    }

    match serde_json::from_str::<serde_json::Value>(line) {
        Ok(raw) => agent.normalize_stream_event(&raw),
        Err(error) => {
            // 决策清单 D29：serde 原文只进日志；界面拿中文三段式。单行坏件是可恢复的
            //（跳过该行、流继续），recoverable 保持 true。
            log::warn!("JSON stream line failed to parse (agent {agent_id}): {error}");
            vec![NormalizedEvent::Error {
                message: crate::agent::third_party_error::user_message(
                    crate::agent::third_party_error::ThirdPartyFailureKind::OutputUnparsable,
                    &agent.info().display_name,
                ),
                recoverable: true,
            }]
        }
    }
}

fn run_acp_turn_blocking(
    agent: &(dyn AgentPlugin + Send + Sync),
    request: AgentTurnRequest,
    cancellation: Option<Arc<AtomicBool>>,
) -> Result<AgentTurnOutput, String> {
    let native_session_id = request
        .session_id
        .clone()
        .filter(|session_id| !crate::agent::command_config::is_transient_session_id(session_id));
    let req = ChatRequest {
        project_path: request.project_path.clone(),
        session_id: native_session_id.clone(),
        message: request.message.clone(),
        model_override: request.model_override.clone(),
        // 无头路径：不经指挥台，恒非任务会话（见 ChatRequest::task_session）。
        task_session: false,
    };
    let spec = agent.build_acp_command(&req)?;
    let mut cmd = tokio::process::Command::new(&spec.program);
    cmd.args(&spec.args)
        .current_dir(&request.project_path)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    for (key, value) in &spec.envs {
        cmd.env(key, value);
    }
    cmd.kill_on_drop(true);
    crate::process_command::tokio_no_window(&mut cmd);
    crate::process_command::extend_path_for_child_tokio(&mut cmd);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("Runtime: {e}"))?;

    rt.block_on(async move {
        let inner = async move {
            let mut child = cmd
                .spawn()
                .map_err(|e| format!("Spawn ACP {}: {e}", request.agent_id))?;
            let mut stdin = child
                .stdin
                .take()
                .ok_or_else(|| "ACP process missing stdin".to_string())?;
            let stdout = child
                .stdout
                .take()
                .ok_or_else(|| "ACP process missing stdout".to_string())?;
            let mut lines = tokio::io::BufReader::new(stdout).lines();
            let mut next_id = 0_i64;
            let mut events = Vec::new();
            let mut usage: Option<UsageStats> = None;

            let init_id = crate::acp_runtime::write_jsonrpc_request(
                &mut stdin,
                &mut next_id,
                "initialize",
                crate::acp_runtime::acp_initialize_params(),
            )
            .await?;
            acp_wait_for_response(
                &mut stdin,
                &mut lines,
                init_id,
                &mut events,
                &mut usage,
                cancellation.as_ref(),
            )
            .await?;

            let session_method = if native_session_id.is_some() {
                "session/resume"
            } else {
                "session/new"
            };
            let mut session_params = json!({
                "cwd": request.project_path,
                "mcpServers": []
            });
            if let Some(session_id) = native_session_id.as_deref() {
                session_params["sessionId"] = json!(session_id);
            }
            let session_request_id = crate::acp_runtime::write_jsonrpc_request(
                &mut stdin,
                &mut next_id,
                session_method,
                session_params,
            )
            .await?;
            let session_result = acp_wait_for_response(
                &mut stdin,
                &mut lines,
                session_request_id,
                &mut events,
                &mut usage,
                cancellation.as_ref(),
            )
            .await?;
            let acp_session_id = session_result
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    format!(
                        "ACP session creation/resume {}",
                        crate::agent::third_party_error::MARKER_NO_SESSION_ID
                    )
                })?
                .to_string();
            events.push(NormalizedEvent::SessionResolved {
                session_id: acp_session_id.clone(),
            });

            let prompt_id = crate::acp_runtime::write_jsonrpc_request(
                &mut stdin,
                &mut next_id,
                "session/prompt",
                json!({
                    "sessionId": acp_session_id,
                    "prompt": [{ "type": "text", "text": request.message }]
                }),
            )
            .await?;
            let prompt_result = acp_wait_for_response(
                &mut stdin,
                &mut lines,
                prompt_id,
                &mut events,
                &mut usage,
                cancellation.as_ref(),
            )
            .await;
            let awaiting_interaction = matches!(
                prompt_result.as_ref(),
                Err(error) if error == TASK_INTERACTION_PENDING
            );
            let success = prompt_result.is_ok() || awaiting_interaction;
            if let Err(error) = prompt_result {
                if !awaiting_interaction {
                    events.push(NormalizedEvent::Error {
                        message: error,
                        recoverable: false,
                    });
                    events.push(NormalizedEvent::TurnComplete {
                        reason: TurnEndReason::Error,
                        usage,
                    });
                }
            } else if !awaiting_interaction {
                events.push(NormalizedEvent::TurnComplete {
                    reason: TurnEndReason::Complete,
                    usage,
                });
            }

            drop(stdin);
            let status =
                match tokio::time::timeout(std::time::Duration::from_secs(3), child.wait()).await {
                    Ok(Ok(status)) => status,
                    Ok(Err(error)) => return Err(format!("ACP wait: {error}")),
                    Err(_) => {
                        let _ = child.kill().await;
                        return Ok(AgentTurnOutput {
                            events,
                            exit_success: success,
                            exit_code: None,
                        });
                    }
                };

            Ok(AgentTurnOutput {
                events,
                exit_success: success && status.success(),
                exit_code: status.code(),
            })
        };

        tokio::time::timeout(std::time::Duration::from_secs(request.timeout_secs), inner)
            .await
            .map_err(|_| format!("Agent dispatch timed out ({}s)", request.timeout_secs))?
    })
}

const TASK_INTERACTION_PENDING: &str = "task interaction pending";

async fn acp_wait_for_response(
    stdin: &mut tokio::process::ChildStdin,
    lines: &mut tokio::io::Lines<tokio::io::BufReader<tokio::process::ChildStdout>>,
    target_id: i64,
    events: &mut Vec<NormalizedEvent>,
    usage: &mut Option<UsageStats>,
    cancellation: Option<&Arc<AtomicBool>>,
) -> Result<serde_json::Value, String> {
    loop {
        let line = read_process_line(lines, cancellation, "ACP")
            .await?
            .ok_or_else(|| "ACP stdout closed".to_string())?;

        match crate::acp_runtime::handle_acp_response_line(&line, target_id, usage)? {
            crate::acp_runtime::AcpResponse::Update(new_events) => {
                let awaiting_interaction = new_events
                    .iter()
                    .any(|event| matches!(event, NormalizedEvent::InteractionRequest { .. }));
                events.extend(new_events);
                if awaiting_interaction {
                    return Err(TASK_INTERACTION_PENDING.to_string());
                }
            }
            crate::acp_runtime::AcpResponse::PermissionRequest { id, params } => {
                let request_id = id
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| id.to_string());
                events.push(NormalizedEvent::ApprovalRequest {
                    request_id,
                    approval_kind: crate::agent::normalized::ApprovalKind::Other,
                    payload: params.clone(),
                });
                if let Some(option_id) = crate::acp_runtime::permission_option_id(&params, false) {
                    crate::acp_runtime::write_permission_response(stdin, &id, &option_id).await?;
                }
                // 阻塞式运行没有审批交互通道：工具权限请求一律回写拒绝，并以
                // 错误结束本轮（交互会话的审批走策略链 + 前端弹窗）。
                return Err(
                    "ACP tool permission denied (non-interactive run has no approval channel)"
                        .to_string(),
                );
            }
            crate::acp_runtime::AcpResponse::Result(val) => return Ok(val),
            crate::acp_runtime::AcpResponse::Error(err) => {
                return Err(format!("ACP response error: {}", err))
            }
            crate::acp_runtime::AcpResponse::Ignored => continue,
        }
    }
}

async fn read_process_line(
    lines: &mut tokio::io::Lines<tokio::io::BufReader<tokio::process::ChildStdout>>,
    cancellation: Option<&Arc<AtomicBool>>,
    transport: &str,
) -> Result<Option<String>, String> {
    if cancellation.is_some_and(|token| token.load(Ordering::Acquire)) {
        return Err("Agent dispatch cancelled".into());
    }

    let next_line = lines.next_line();
    tokio::pin!(next_line);
    loop {
        tokio::select! {
            result = &mut next_line => {
                return result.map_err(|error| format!("{transport} read: {error}"));
            }
            _ = tokio::time::sleep(std::time::Duration::from_millis(25)),
                if cancellation.is_some() =>
            {
                if cancellation.is_some_and(|token| token.load(Ordering::Acquire)) {
                    return Err("Agent dispatch cancelled".into());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::agent::{AgentRegistry, TransportSurface};
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };

    #[test]
    fn runtime_transport_uses_adapter_contract_not_bridge_wrapping() {
        let registry = AgentRegistry::new();

        assert_eq!(
            super::transport_for_agent(&registry, "opencode").unwrap(),
            TransportSurface::AcpPreferred
        );
        assert_eq!(
            super::transport_for_agent(&registry, "codex").unwrap(),
            TransportSurface::CodexAppServer
        );
        assert_eq!(
            super::transport_for_agent(&registry, "jishu-self").unwrap(),
            TransportSurface::PiRpc
        );
    }

    /// 决策清单 D29（通用 JSON 流）守卫：一段解析不了的非协议输出——发往界面的消息是
    /// 中文三段式：有显示名「Open Code」与「怎么办」+ 日志指引，没有 serde
    /// 原文（expected …）、没有内部 id；serde 原文只进日志（parse_agent_line
    /// 里的 log::warn，单测不可见）。单行坏件可恢复（流继续）。撤掉中文化
    /// （parse_agent_line 改回 format!("Failed to parse …")），本用例必红。
    #[test]
    fn unparsable_stream_line_reports_three_part_chinese() {
        let registry = AgentRegistry::new();
        let agent = registry.get("opencode").expect("opencode 在登记簿里");
        let events = super::parse_agent_line(agent, "opencode", "这不是 JSON >>>");
        assert_eq!(events.len(), 1, "坏行产出一条可恢复 Error");
        match &events[0] {
            crate::agent::normalized::NormalizedEvent::Error {
                message,
                recoverable,
            } => {
                assert!(*recoverable, "单行坏件可恢复：{message}");
                assert!(message.contains("Open Code"), "缺显示名：{message}");
                assert!(message.contains("请"), "缺「怎么办」：{message}");
                assert!(message.contains("日志中心"), "缺日志指引：{message}");
                assert!(
                    !message.contains("Failed to parse"),
                    "混入英文原文：{message}"
                );
                assert!(!message.contains("expected"), "混入 serde 原文：{message}");
                assert!(
                    !message.contains("opencode"),
                    "界面文案不落内部 id：{message}"
                );
            }
            other => panic!("期望 Error 事件，得到 {other:?}"),
        }
    }

    /// v0.10.2 需求16：开了 Worktree 模式的会话才带工作树的两个变量——「工作树工具」的标记
    /// （随包扩展 jishu-worktree.ts 见到它才注册 jishu_worktree）和子代理的工作树根目录
    /// （PI_SUBAGENTS_WORKTREE_DIR，指到 hub 数据目录下）。没开模式的会话一个都不带：这两个
    /// 都进了进程签名，多带一个变量，池里预连的进程就对不上。
    #[test]
    fn only_mode_on_sessions_get_the_worktree_envs() {
        let _guard = crate::agent::manifest::env_test_lock().lock().unwrap();
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", home.path());
        crate::session_worktrees::set_mode("s-mode", true).unwrap();

        let envs = super::hub_context_envs("jishu-self", "D:/work/app", Some("s-mode"));
        let value_of = |key: &str| {
            envs.iter()
                .find(|(k, _)| k == key)
                .map(|(_, v)| v.clone())
                .unwrap_or_default()
        };
        assert_eq!(value_of("JISHU_WORKTREE_TOOL"), "1");
        let root = value_of("PI_SUBAGENTS_WORKTREE_DIR").replace('\\', "/");
        assert!(
            root.ends_with("worktrees"),
            "子代理的树根在 hub 数据目录下：{root}"
        );
        assert!(
            root.starts_with(home.path().to_string_lossy().replace('\\', "/").as_str()),
            "按 hub home 拼：{root}"
        );

        // 没开模式的会话（没有会话号 / 有号没开）：一个都不带。
        for sid in [None, Some("s-plain"), Some("")] {
            let envs = super::hub_context_envs("jishu-self", "D:/work/app", sid);
            assert!(
                !envs.iter().any(|(k, _)| k == "JISHU_WORKTREE_TOOL"),
                "{sid:?} 不该带工具标记"
            );
            assert!(
                !envs.iter().any(|(k, _)| k == "PI_SUBAGENTS_WORKTREE_DIR"),
                "{sid:?} 不该带子代理树根"
            );
        }
        let _ = crate::session_worktrees::set_mode("s-mode", false);
        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// v0.10.0 需求2 装包后：只有主智能体工作目录里的会话带「交动作」工具的标记（随包扩展
    /// jishu-lead-action.ts 见到它才注册 jishu_action）。别的目录一律不带——它进了进程签名，
    /// 多带一个变量，池里预连的进程就对不上。原有的四个变量不受影响。
    #[test]
    fn only_the_lead_workspace_gets_the_lead_action_tool_marker() {
        let _guard = crate::agent::manifest::env_test_lock().lock().unwrap();
        let lead = super::lead_workspace_dir().to_string_lossy().to_string();
        let marked = |path: &str| {
            super::hub_context_envs("jishu-self", path, Some("s1"))
                .iter()
                .any(|(key, value)| key == "JISHU_LEAD_ACTION_TOOL" && value == "1")
        };
        assert!(marked(&lead), "{lead}");
        // 结尾多一个斜杠、分隔符换向，还是同一个目录。
        assert!(marked(&format!("{lead}/")), "结尾斜杠");
        assert!(marked(&lead.replace('\\', "/")), "分隔符换向");
        #[cfg(windows)]
        assert!(marked(&lead.to_uppercase()), "大小写");
        for other in [
            format!("{lead}-other"),
            format!("{lead}{}sessions", std::path::MAIN_SEPARATOR),
            "D:/p".to_string(),
            String::new(),
        ] {
            assert!(!marked(&other), "不该带标记：{other}");
            assert!(
                !super::is_lead_workspace(&other),
                "不该认成主智能体目录：{other}"
            );
        }
        let envs = super::hub_context_envs("jishu-self", &lead, Some("s1"));
        let keys: Vec<&str> = envs.iter().map(|(key, _)| key.as_str()).collect();
        assert_eq!(
            keys,
            [
                "JISHU_AGENT_ID",
                "JISHU_PROJECT_PATH",
                "JISHU_SESSION_ID",
                "JISHU_HUB_HOME",
                "JISHU_LEAD_ACTION_TOOL",
                // v0.10.2 需求15 批次02：九个调度动作的开关（随包扩展只在它 =2 时把九种动作
                // 写进 jishu_action 的说明和参数）。
                "JISHU_LEAD_ACTIONS",
                // v0.10.3 需求3 批次04：tag 动作的开关（随包扩展只在它 =1 时把 tag 写进
                // jishu_action 的说明和参数；v0.10.2 的旧应用不设它）。
                "JISHU_LEAD_TAG"
            ]
        );
        assert_eq!(super::hub_context_envs("jishu-self", "D:/p", None).len(), 5);
    }

    /// v0.10.2 需求15 批次02：主智能体进程还带「九个调度动作」的版本开关——随包扩展
    /// jishu-lead-action.ts 只在 `JISHU_LEAD_ACTIONS=2` 时把 look / continue / hold / release /
    /// skip / retry / move / add_step / edit_step 写进 jishu_action 的说明和参数。别的目录不带：
    /// 和上面的标记一样进了进程签名，多带一个变量，池里预连的进程就对不上。
    #[test]
    fn only_the_lead_workspace_gets_the_scheduling_actions_flag() {
        let _guard = crate::agent::manifest::env_test_lock().lock().unwrap();
        let lead = super::lead_workspace_dir().to_string_lossy().to_string();
        let flagged = |path: &str| {
            super::hub_context_envs("jishu-self", path, None)
                .iter()
                .any(|(key, value)| key == "JISHU_LEAD_ACTIONS" && value == "2")
        };
        assert!(flagged(&lead), "{lead}");
        for other in [format!("{lead}-other"), "D:/p".to_string(), String::new()] {
            assert!(!flagged(&other), "不该带开关：{other}");
        }
        // 随包扩展那头真的按这个开关出两版说明（旧 hub 看到的和现在完全一样）。
        let extension = include_str!("../resources/extensions/jishu-lead-action.ts");
        assert!(
            extension.contains("JISHU_LEAD_ACTIONS") && extension.contains("\"2\""),
            "扩展里得有这个开关的判定"
        );
    }

    /// v0.10.3 需求3 批次04：主智能体进程还带「tag 动作」的开关——随包扩展 jishu-lead-action.ts
    /// 只在 `JISHU_LEAD_TAG=1` 时把 tag（给智能体贴标签，需求1 落的动作）写进 jishu_action 的
    /// 说明和参数。开关不并进 JISHU_LEAD_ACTIONS：那个 =2 在还开着的 v0.10.2 应用上也设，而
    /// 它的引擎不认 tag。别的目录不带（同上，进了进程签名）。
    #[test]
    fn only_the_lead_workspace_gets_the_tag_action_flag() {
        let _guard = crate::agent::manifest::env_test_lock().lock().unwrap();
        let lead = super::lead_workspace_dir().to_string_lossy().to_string();
        let flagged = |path: &str| {
            super::hub_context_envs("jishu-self", path, None)
                .iter()
                .any(|(key, value)| key == "JISHU_LEAD_TAG" && value == "1")
        };
        assert!(flagged(&lead), "{lead}");
        for other in [format!("{lead}-other"), "D:/p".to_string(), String::new()] {
            assert!(!flagged(&other), "不该带开关：{other}");
        }
        // 随包扩展那头真的按这个开关出两版参数（旧 v0.10.2 应用看到的和升级前完全一样）。
        let extension = include_str!("../resources/extensions/jishu-lead-action.ts");
        assert!(
            extension.contains("JISHU_LEAD_TAG") && extension.contains("\"1\""),
            "扩展里得有这个开关的判定"
        );
    }

    /// v0.10.1 需求4 反馈 #5：项目目录里的会话带「上报步骤结果」的标记（随包扩展 jishu-step-result.ts
    /// 见到它才注册 jishu_step_result）；主智能体工作目录里不带（分派者不执行步骤）。标记按目录给、
    /// 不按智能体认（同主智能体「交动作」的标记）：扩展文件只部署进声明了 `STEP_RESULT_TOOL` 能力位的
    /// 通道，别家智能体的进程不装载它，带不带标记对它们没有作用。
    #[test]
    fn only_project_sessions_get_the_step_result_tool_marker() {
        let _guard = crate::agent::manifest::env_test_lock().lock().unwrap();
        let lead = super::lead_workspace_dir().to_string_lossy().to_string();
        let marked = |path: &str| {
            super::hub_context_envs("jishu-self", path, Some("s1"))
                .iter()
                .any(|(key, value)| key == "JISHU_STEP_RESULT_TOOL" && value == "1")
        };
        assert!(marked("D:/p"));
        assert!(!marked(&lead), "主智能体工作目录不带（不执行步骤）");
        assert!(!marked(&format!("{lead}/")), "结尾斜杠还是主智能体工作目录");
        assert!(marked(&format!("{lead}-other")), "别的目录照带");
        // 按目录给、不按智能体认。
        assert!(
            super::hub_context_envs("executor-agent", "D:/p", Some("s1"))
                .iter()
                .any(|(key, value)| key == "JISHU_STEP_RESULT_TOOL" && value == "1")
        );
    }

    #[tokio::test]
    async fn process_line_reader_observes_cancellation_without_waiting_for_eof() {
        #[cfg(target_os = "windows")]
        let mut command = {
            let mut command = tokio::process::Command::new("cmd");
            command.args(["/C", "ping -n 6 127.0.0.1 >nul & echo done"]);
            command
        };
        #[cfg(not(target_os = "windows"))]
        let mut command = {
            let mut command = tokio::process::Command::new("sh");
            command.args(["-c", "sleep 5; echo done"]);
            command
        };
        command
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true);
        let mut child = command.spawn().unwrap();
        let stdout = child.stdout.take().unwrap();
        let mut lines = tokio::io::AsyncBufReadExt::lines(tokio::io::BufReader::new(stdout));
        let cancellation = Arc::new(AtomicBool::new(false));
        let signal = cancellation.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            signal.store(true, Ordering::Release);
        });

        let result = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            super::read_process_line(&mut lines, Some(&cancellation), "test"),
        )
        .await
        .unwrap();
        assert_eq!(result.unwrap_err(), "Agent dispatch cancelled");
        let _ = child.kill().await;
    }
}

#[cfg(test)]
mod signature_tests {
    use super::*;

    fn acp_prepared(args: Vec<String>, envs: Vec<(String, String)>) -> PreparedGuiTurn {
        acp_prepared_with_tag(args, envs, None)
    }

    /// 同上，带「启动时固定的配置」（[`PreparedAcpTurn::config_tag`]）。
    fn acp_prepared_with_tag(
        args: Vec<String>,
        envs: Vec<(String, String)>,
        config_tag: Option<&str>,
    ) -> PreparedGuiTurn {
        PreparedGuiTurn::Acp(PreparedAcpTurn {
            agent_id: "jishu-self".into(),
            project_path: "D:/p".into(),
            gui_session_id: Some("s1".into()),
            native_session_id: Some("s1".into()),
            message: String::new(),
            command: crate::agent::AcpCommandSpec {
                program: "node".into(),
                args,
                envs,
            },
            config_tag: config_tag.map(str::to_string),
            transport: TransportSurface::PiRpc,
            resolved_session_prompt_injection: None,
            pending_entry: None,
            user_text: None,
        })
    }

    /// v0.10.0 公司实测反馈第 6 点（CU-F7）：命令行、环境都一样，只有启动时固定的配置变了
    /// （内置智能体三个「完全」档之间的审批开关）——必须算漂移，否则切换档位之后，空闲的
    /// 旧进程下一次发送照旧被复用，新档位不生效。配置没变则签名不变（不假漂移）。
    #[test]
    fn signature_changes_when_startup_config_changes() {
        let args = vec!["--mode".into(), "rpc".into()];
        let before = acp_turn_signature(&acp_prepared_with_tag(
            args.clone(),
            vec![],
            Some("toolApproval=off"),
        ))
        .unwrap();
        let same = acp_turn_signature(&acp_prepared_with_tag(
            args.clone(),
            vec![],
            Some("toolApproval=off"),
        ))
        .unwrap();
        let after = acp_turn_signature(&acp_prepared_with_tag(
            args,
            vec![],
            Some("toolApproval=smart"),
        ))
        .unwrap();
        assert_eq!(before, same, "配置没变不算漂移");
        assert_ne!(before, after, "审批开关变了必须算漂移");
    }

    /// 临时需求（模型切换不生效）：签名归一——session id 变化不产生假漂移
    /// （pending→真实 id 重建），模型变化必须检出。
    #[test]
    fn signature_normalizes_session_id_and_detects_model_change() {
        let base = acp_prepared(
            vec![
                "--provider".into(),
                "zhipu".into(),
                "--model".into(),
                "glm-5.3-flashx".into(),
                "--session-id".into(),
                "pending-abc".into(),
            ],
            vec![("JISHU_SESSION_ID".into(), "pending-abc".into())],
        );
        let same_real_id = acp_prepared(
            vec![
                "--provider".into(),
                "zhipu".into(),
                "--model".into(),
                "glm-5.3-flashx".into(),
                "--session-id".into(),
                "2026-09-19_real".into(),
            ],
            vec![("JISHU_SESSION_ID".into(), "2026-09-19_real".into())],
        );
        let model_switched = acp_prepared(
            vec![
                "--provider".into(),
                "zhipu".into(),
                "--model".into(),
                "glm-5.3-flash".into(),
                "--session-id".into(),
                "pending-abc".into(),
            ],
            vec![("JISHU_SESSION_ID".into(), "pending-abc".into())],
        );
        let s1 = acp_turn_signature(&base).unwrap();
        let s2 = acp_turn_signature(&same_real_id).unwrap();
        let s3 = acp_turn_signature(&model_switched).unwrap();
        assert_eq!(s1, s2, "session id 归一：pending→真实 id 不得假漂移");
        assert_ne!(s1, s3, "模型切换必须检出");
    }

    #[test]
    fn signature_detects_env_change() {
        let a = acp_prepared(vec![], vec![("ANTHROPIC_MODEL".into(), "m1".into())]);
        let b = acp_prepared(vec![], vec![("ANTHROPIC_MODEL".into(), "m2".into())]);
        assert_ne!(
            acp_turn_signature(&a).unwrap(),
            acp_turn_signature(&b).unwrap()
        );
    }

    /// 评审 P1-1：分隔符恢复回归——无分隔符时 ["--model","abc"] 与
    /// ["--modelabc"] 拼接后同串导致签名碰撞；显式 0x1f 分隔后必须不同。
    #[test]
    fn signature_separator_prevents_arg_concat_collision() {
        let split = acp_prepared(vec!["--model".into(), "abc".into()], vec![]);
        let joined = acp_prepared(vec!["--modelabc".into()], vec![]);
        assert_ne!(
            acp_turn_signature(&split).unwrap(),
            acp_turn_signature(&joined).unwrap()
        );
    }
}
