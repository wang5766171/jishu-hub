use serde_json::Value;

use super::command_config::AgentCommandPreset;
use super::{
    AcpCommandSpec, AgentCapabilities, AgentHealth, AgentInfo, ChatRequest, ConfigSurface,
    NormalizedEvent, ProjectSettingsSurface, ResolvedSessionPromptInjection, StreamEventNormalizer,
    TerminalSurface, TransportSurface,
};
use crate::history::HistoryEntry;
use crate::project::Project;
use crate::project_config::ProjectSettings;
use crate::session::{Message, Session};

pub trait AgentManifest {
    fn info(&self) -> AgentInfo;
    fn capabilities(&self) -> AgentCapabilities {
        AgentCapabilities::empty()
    }
    /// 智能体的配置目录（v0.9.0 需求21：CLI 未安装但目录存在——桌面端形态
    /// ——也应能进入设置页配置；None = 无固定目录概念）。
    fn config_dir(&self) -> Option<std::path::PathBuf> {
        None
    }

    /// 本应用内建管理的 agent（随 hub 分发/升级；环境检测置顶展示、
    /// 承担任务模式引擎等核心职责）。v0.7.4 需求3：共享层按此标志分支，
    /// 不得写死 agent id——判断「是不是内建」只问这一个标志。
    fn is_builtin(&self) -> bool {
        false
    }
    /// Selectable thinking levels (v0.7.4 需求1 A7). Empty = the agent has no
    /// thinking-level control (UI hides the selector). Values are the agent's
    /// own level ids (pi: off/minimal/low/medium/high/xhigh/max); the agent
    /// clamps per-model and reports the effective level back via events.
    fn thinking_levels(&self) -> Vec<String> {
        Vec::new()
    }
    fn install_hint(&self) -> Option<String> {
        None
    }
    /// 官方直连认证状态（v0.7.6 需求3）。None = 该 agent 无官方渠道认证
    /// 概念（UI 不渲染认证卡）；Some 时前端按状态渲染徽标并提供「前往
    /// 认证」（run_in_terminal 跑 login_command）。
    fn official_auth(&self) -> Option<super::OfficialAuthStatus> {
        None
    }
    fn native_install_command(&self) -> Option<String> {
        None
    }
    /// Version bundled or otherwise managed by the application itself.
    fn available_version(&self) -> Option<String> {
        None
    }
    /// Package manager used for native install (e.g. "winget", "choco").
    fn install_package_manager(&self) -> Option<String> {
        None
    }
    /// Whether this agent is installed automatically with the application.
    fn auto_installed(&self) -> bool {
        false
    }
    fn requires_installation_for_project_scan(&self) -> bool {
        true
    }
    fn probe_sync(&self) -> AgentHealth {
        AgentHealth {
            installed: false,
            version: None,
            error: None,
            binary_path: None,
            last_checked_at: 0,
        }
    }
    fn probe(
        &self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = AgentHealth> + Send + '_>> {
        let health = self.probe_sync();
        Box::pin(async move { health })
    }
}

pub trait TransportAdapter {
    fn transport_surface(&self) -> TransportSurface;
    /// The effective transport to dispatch this turn on. Defaults to the
    /// declarative `transport_surface()`. An adapter whose ACP backend is an
    /// external bridge that may or may not be installed (claude_code →
    /// claude-agent-acp) overrides this to probe the bridge binary and fall
    /// back to `Cli` when it is absent — so chat keeps working (design R4:
    /// "失败降级") instead of breaking on a missing dependency. Callers that
    /// decide Acp-vs-Cli dispatch must use this, not `transport_surface()`.
    fn resolve_transport(&self) -> TransportSurface {
        self.transport_surface()
    }
    fn build_chat_command(&self, args: ChatRequest) -> tokio::process::Command;
    fn build_acp_command(&self, _args: &ChatRequest) -> Result<AcpCommandSpec, String> {
        Err("ACP transport is not supported by this agent".to_string())
    }
    fn resolved_session_prompt_injection(&self) -> Option<ResolvedSessionPromptInjection> {
        None
    }
    fn pipe_chat_stdin(&self) -> bool {
        self.abort_chat_sequence().is_some()
    }
    fn consumes_stdin_message(&self) -> bool {
        false
    }
    fn abort_chat_sequence(&self) -> Option<&'static [u8]> {
        None
    }
    fn abort_chat_grace_period(&self) -> std::time::Duration {
        std::time::Duration::from_millis(1200)
    }
    fn abort_chat_process(&self, process_id: u32) -> Result<(), String> {
        crate::process_control::terminate_process_tree(process_id)
    }
    /// 角色访问器：会话级 git 工作树的引擎侧落点（v0.10.1 需求2）。默认 None；声明了
    /// [`AgentCapabilities::WORKTREE_SESSION`] 的智能体返回 Some。共享层（发送入口、git 浮层）
    /// 只经这里拿角色，不按智能体身份分支。
    fn as_worktree_sessions(&self) -> Option<&dyn WorktreeSessionAdapter> {
        None
    }
    /// 角色访问器：四类「花费 / 损失」提示的判定来源（v0.10.1 需求1 D11 甲）。默认 None
    /// = 这个智能体经本通道不产生这类提示。transport 运行时只经这里拿判定入口
    /// （直播开播 / fork 换会话号时接续判定状态、每条事件喂判定、发之前问开关），
    /// 不认识任何具体适配器的内部模块；判定规则与开关读取都留在适配器自己目录里。
    fn session_notice_source(&self) -> Option<std::sync::Arc<dyn SessionNoticeSource>> {
        None
    }
    /// Whether stderr lines should be relayed as NormalizedEvent::Error.
    fn stderr_relay_as_events(&self) -> bool {
        false
    }
    /// Whether to treat EOF as TurnComplete after seeing agent output.
    fn treat_eof_as_complete_after_output(&self) -> bool {
        false
    }
}

/// 四类提示的接续判定状态（v0.10.1 D11 甲）：一场会话从会话文件末尾接上之后，
/// 按引擎事件往前推。实现方是适配器内部的跟踪器类型；transport 只拿这个
/// trait 对象，盒子随判定状态一起走（Send：判定在阻塞线程池里做）。
pub trait SessionNoticeJudger: Send {
    /// 一条引擎事件：得出提示（0 ~ n 条），同时把判定状态往前推。开关不在这里管——
    /// 调用方拿到非空结果后经 [`SessionNoticeSource::switches_now`] 挑。
    fn observe_event(
        &mut self,
        event_type: &str,
        event: &serde_json::Value,
    ) -> Vec<crate::session::SessionNotice>;
}

/// 四类提示的判定来源（v0.10.1 D11 甲，适配器契约）：transport 经 [`TransportAdapter::session_notice_source`]
/// 拿到它。会话文件怎么找、判定规则是什么、开关存在哪个设置文件里，都是适配器的私有知识。
pub trait SessionNoticeSource: Send + Sync {
    /// 直播开播 / fork 换会话号时：把这场会话文件从头走到尾，拿接续用的判定状态
    /// （没有文件的会话 = 从零开始）。
    fn tracker_at_end_of_session(&self, session_id: &str) -> Box<dyn SessionNoticeJudger>;
    /// 现在的四个开关（读设置那一步留在适配器里）。
    fn switches_now(&self) -> crate::session::NoticeSwitches;
}

/// 一条「在工作树里跑」的会话（v0.10.1 需求2）：会话号 + 它自己的会话记录里记着的工作目录。
/// `worktree_path` 一定是 hub 建的那一种（`rust:git_worktree::is_managed_path`）——用户自己在别处
/// 建的工作树里跑出来的会话是另一个项目的事，不在这里报。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeSession {
    pub session_id: String,
    pub worktree_path: String,
}

/// 会话级 git 工作树的引擎侧落点（v0.10.1 需求2）。
///
/// 工作树怎么建 / 列 / 删归 `rust:git_worktree`（git 的事，和智能体无关）；**会话在不在工作树里、
/// 怎么离开**只有智能体自己知道——会话记录是它的私有数据，这里就是它回答这两件事的地方。
/// 进程的工作目录换成工作树以后，各家的会话存放规则不同：有的跟着工作目录走（那样会话就从
/// 项目的列表里消失了），只有能把两者分开的通道才声明 [`AgentCapabilities::WORKTREE_SESSION`]
/// 并实现这个角色。
pub trait WorktreeSessionAdapter: Send + Sync {
    /// 这个会话此刻是不是在工作树里跑：看它自己的会话记录。不在、或没有这个会话的记录 → None。
    /// 只读这一个会话的记录，不把整个项目的会话都读一遍（发送入口每次发消息都问）。
    fn session_worktree(&self, session_id: &str, project_path: &str) -> Option<WorktreeSession>;
    /// 这个项目的会话里所有在工作树里跑的（会话记录里记的工作目录在 hub 建的工作树里）。
    fn sessions_in_worktrees(&self, project_path: &str) -> Vec<WorktreeSession>;
    /// 会话离开工作树：把它记录里的工作目录改回项目目录，下次拉起就在主目录里跑。
    /// 调用方负责先叫这个会话的引擎退出——引擎还在写这份记录的时候不能改。
    fn release_worktree_session(
        &self,
        session: &WorktreeSession,
        project_path: &str,
    ) -> Result<(), String>;
    /// 会话换到这棵树里跑（v0.10.2 需求16「进入」的后半程）：把它记录里的工作目录改成树，
    /// 下次拉起就在树里跑。同样要引擎先退出。默认实现报不支持——只有能把会话头改写的通道
    /// 才换得动；找不到会话记录也报错（还没落盘的新会话用不着换，进程的工作目录说了算）。
    fn enter_worktree_session(
        &self,
        _session_id: &str,
        _worktree_path: &str,
        _project_path: &str,
    ) -> Result<(), String> {
        Err("这家智能体的会话换不了工作树".to_string())
    }
    /// 进程改在工作树里跑之后，启动命令要跟着变的地方（会话记录仍归在项目下）。
    /// `command` 是按项目目录照常生成的命令，这里在它上面改；`worktree_path` 是进程的工作目录。
    fn worktree_command(
        &self,
        command: AcpCommandSpec,
        project_path: &str,
        worktree_path: &str,
    ) -> AcpCommandSpec;
}

pub trait ConfigAdapter: Send + Sync {
    fn config_surface(&self) -> ConfigSurface {
        ConfigSurface::Unsupported
    }
    fn load_config(&self) -> Result<Value, String>;
    fn save_config(&self, config: &Value) -> Result<(), String>;
    fn config_templates(&self) -> Vec<crate::hub::ConfigTemplate> {
        vec![]
    }
    /// 权限档位声明（surface 性质声明）：可选档位列表 + 读写提供方。
    /// get/set 才是角色方法（PermissionModeConfig）。
    fn permission_modes(&self) -> Option<(Vec<String>, crate::agent::PermissionModeProvider)> {
        None
    }
    /// 进程身份里「不在命令行上、但进程一启动就固定下来」的配置（v0.10.0 公司实测反馈
    /// 第 6 点：切换访问权限档位不打断正在跑的回合）。启动签名会带上它——这类配置一变：
    /// 按旧配置起的**空闲**进程在下一次发送前按漂移回收重拉、预连接池里的旧进程不被接管；
    /// 回合进行中的进程照旧不动。`None` = 这个智能体没有这类配置（签名只看命令行与环境）。
    fn process_config_tag(&self) -> Option<String> {
        None
    }

    // ---- 角色访问器（v0.8.1 M1）：能力即接口，默认 None ----
    fn as_raw_config(&self) -> Option<&dyn crate::agent::config_roles::RawConfigStore> {
        None
    }
    fn as_backup_store(&self) -> Option<&dyn crate::agent::config_roles::ConfigBackupStore> {
        None
    }
    fn as_model_store(&self) -> Option<&dyn crate::agent::config_roles::ModelStore> {
        None
    }
    fn as_mcp(&self) -> Option<&dyn crate::agent::config_roles::McpIntegration> {
        None
    }
    fn as_transport_bridge(
        &self,
    ) -> Option<&dyn crate::agent::config_roles::TransportBridgeDependency> {
        None
    }
    fn as_permission_mode_config(
        &self,
    ) -> Option<&dyn crate::agent::config_roles::PermissionModeConfig> {
        None
    }
}

/// 一个原生会话自己的记录在磁盘上的什么地方（v0.10.1 需求6，D16 乙）。各家存法不同：
/// 一个会话一个文件，或者所有会话在一个库里。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionRecordLocation {
    /// 一个会话一个文件（JSONL：每行一条记录）。
    File(std::path::PathBuf),
    /// 所有会话在一个 SQLite 库里：库的路径，和「这一条会话怎么从库里读出来」的一句说明（各家表结构不同，
    /// 只有适配器自己知道）。
    Database {
        path: std::path::PathBuf,
        how_to_read: String,
    },
}

pub trait SessionAdapter {
    fn list_sessions(&self, encoded_name: &str) -> Result<Vec<Session>, String>;
    /// 给人看的会话名（用户改过的名字优先，没有就取首条用户消息的开头）。
    /// 会话记录是各家的私有数据：共享层要会话名只能问这里，不直接去某一家的目录里找
    /// （v0.10.0 收口批评审 P1：退出保护的清单只在内置智能体的目录里找，别家的会话显示成一串编号）。
    /// 默认从 [`SessionAdapter::list_sessions`] 的结果里取 `display_name`；取法不同的适配器自己覆盖。
    /// 找不到 / 读不了 → None（调用方显示会话号）。
    fn session_display_title(&self, session_id: &str, encoded_name: &str) -> Option<String> {
        self.list_sessions(encoded_name)
            .ok()?
            .into_iter()
            .find(|session| session.id == session_id)
            .and_then(|session| session.display_name)
            .filter(|name| !name.trim().is_empty())
    }
    /// 这个会话上一次用的思考等级（给选择器显示「这个会话用的是哪一档」）。档位记在哪是各家自己的
    /// 事：只有把它记进自己会话记录的适配器实现这个方法。默认 None = 读不出来（界面显示「默认」）。
    /// 收口批评审 R-D P1-1：此前读档位的命令写死去内置智能体的会话目录里找，不管问的是哪家。
    fn session_thinking_level(&self, _session_id: &str) -> Option<String> {
        None
    }
    /// 这个原生会话自己的记录在磁盘的什么地方（v0.10.1 需求6，D16 乙）：切换智能体时把路径告诉接手的
    /// 智能体——它想看细节自己去读，hub 不另抄一份全文。会话记录是各家的私有数据：共享层要知道它在哪
    /// 只能问这里，不直接去某一家的目录里找（同 `session_display_title` 的规矩）。
    /// 默认从 [`SessionAdapter::list_sessions`] 的结果里取这一条的 `path`，是现存的文件才算「一个会话
    /// 一个文件」；存法不是这样的适配器（Open Code：所有会话在一个 SQLite 库里）自己覆盖。
    /// 找不到 / 读不了 / 这一段还没有记录（临时键）→ `None`。
    fn session_record_location(
        &self,
        session_id: &str,
        encoded_name: &str,
    ) -> Option<SessionRecordLocation> {
        let path = self
            .list_sessions(encoded_name)
            .ok()?
            .into_iter()
            .find(|session| session.id == session_id)
            .map(|session| session.path)?;
        path.is_file().then_some(SessionRecordLocation::File(path))
    }
    fn get_session_messages(
        &self,
        session_id: &str,
        encoded_name: &str,
    ) -> Result<Vec<Message>, String>;
    fn persist_interaction_blocks(
        &self,
        _session_path: Option<&str>,
        _session_id: Option<&str>,
        _encoded_name: Option<&str>,
        _interactions: Vec<Value>,
    ) -> Result<(), String> {
        Err("Interaction persistence is not supported by this agent adapter".to_string())
    }
    /// Persist the in-progress assistant text/thinking that the agent's own
    /// store would otherwise lose when a turn is cancelled mid-stream. Only
    /// Claude Code needs this (its transcript is owned by the external `claude`
    /// process, which abandons an interrupted message); agents that durably
    /// persist incrementally (opencode's SQLite, pi's session log) no-op.
    fn persist_partial_assistant(
        &self,
        _session_path: Option<&str>,
        _session_id: Option<&str>,
        _encoded_name: Option<&str>,
        _text: &str,
        _thinking: &str,
    ) -> Result<(), String> {
        Ok(())
    }
    /// Persist a completed turn's messages for hub-session agents
    /// (HUB_SESSION_PERSIST capability, v0.8.1 需求1 M2). Builtin adapters
    /// no-op — their native store is written by the CLI process itself.
    fn persist_turn_messages(
        &self,
        _session_id: &str,
        _encoded_name: &str,
        _messages: &[Message],
    ) -> Result<(), String> {
        Ok(())
    }
    fn load_history(&self) -> Vec<HistoryEntry> {
        vec![]
    }
    /// Delete a native session (v0.7.4 需求1 B4). Adapters that declare the
    /// SESSION_DELETE capability must implement this; the default returns a
    /// structured "not supported" error so the IPC layer can surface it.
    fn delete_session(&self, _session_id: &str, _encoded_name: &str) -> Result<(), String> {
        Err("Session deletion is not supported by this agent adapter".to_string())
    }
}

pub trait TerminalAdapter {
    fn terminal_surface(&self) -> TerminalSurface {
        TerminalSurface::Supported
    }
    fn open_in_terminal(
        &self,
        project_path: &str,
        resume_session_id: Option<&str>,
    ) -> Result<u32, Box<dyn std::error::Error>>;
    fn open_in_terminal_with_command(
        &self,
        project_path: &str,
        command: &str,
    ) -> Result<u32, Box<dyn std::error::Error>>;
    fn build_resume_command(&self, session_id: &str) -> String;

    /// The command to launch this agent for a new session.
    /// Default: empty string — adapters must override.
    fn build_launch_command(&self) -> String {
        String::new()
    }

    /// The command to initialize a project with this agent.
    fn build_init_command(&self) -> String {
        let prompt = "Please initialize this project and tell me when it's done.";
        format!("{} \"{prompt}\"", self.build_launch_command())
    }

    /// Built-in command presets for this agent (shown in the Commands page).
    /// Default: empty — adapters must override.
    fn built_in_commands(&self) -> Vec<AgentCommandPreset> {
        vec![]
    }
}

pub trait ProjectAdapter {
    fn project_settings_surface(&self) -> ProjectSettingsSurface {
        ProjectSettingsSurface::Unsupported { reason: None }
    }
    fn scan_projects(&self) -> Vec<Project>;
    fn add_project(&self, path: &str) -> Option<Project>;
    fn decode_project_path(&self, encoded: &str) -> String;
    fn encode_project_path(&self, path: &str) -> String;
    fn get_level1_dir(&self, path: &str) -> Option<String>;
    fn init_project(&self, project_path: &str) -> Result<bool, String>;
    fn load_project_settings(&self, path: &str) -> Result<ProjectSettings, String>;
    fn load_project_settings_local(&self, path: &str) -> Result<ProjectSettings, String>;
    fn save_project_settings(&self, path: &str, settings: &ProjectSettings) -> Result<(), String>;
    fn save_project_settings_local(
        &self,
        path: &str,
        settings: &ProjectSettings,
    ) -> Result<(), String>;
    fn load_claude_md(&self, _path: &str) -> Result<Option<String>, String> {
        Err("Not supported".to_string())
    }
    /// 该智能体在项目里的指令文件清单（v0.10.0 需求1「项目指令可视化」，实施细化
    /// M-r）。默认 `Err("Not supported")`：没有项目指令文件概念的智能体不实现，
    /// 命令层把错误原样给页面（页面据此不出编辑区）。`exists` 按磁盘现状如实填
    /// ——不存在时页面显示「保存即创建」。
    fn instruction_files(&self, _project_path: &str) -> Result<Vec<InstructionFile>, String> {
        Err("Not supported".to_string())
    }
}

/// 项目指令文件（v0.10.0 需求1「项目指令可视化」）。项目指令（CLAUDE.md /
/// AGENTS.md 等）各家智能体自己读，hub 只做可视化查看 / 编辑——哪些文件、在
/// 项目里的什么相对路径，由 adapter 在 [`ProjectAdapter::instruction_files`] 里
/// 声明（各家差异经 adapter 表达，不写在页面里）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct InstructionFile {
    /// 给用户看的标签 = 相对项目根的路径（`/` 分隔）；读写命令回传它当键。
    pub label: String,
    /// 相对项目根的文件路径（`/` 分隔）。
    pub file: String,
    /// 文件当前存在。
    pub exists: bool,
}

/// 按相对路径表生成 [`InstructionFile`] 清单（`exists` 按磁盘现状填）。各 adapter
/// 的 `instruction_files` 实现都走它，路径表各自给。
pub fn instruction_files_in(project_path: &str, files: &[&str]) -> Vec<InstructionFile> {
    let root = std::path::Path::new(project_path);
    files
        .iter()
        .map(|file| InstructionFile {
            label: file.to_string(),
            file: file.to_string(),
            exists: root.join(file).is_file(),
        })
        .collect()
}

pub trait EventNormalizer {
    fn stream_event_normalizer(&self) -> StreamEventNormalizer {
        crate::agent::default_stream_event_normalizer
    }
    fn normalize_stream_event(&self, event: &Value) -> Vec<NormalizedEvent> {
        vec![NormalizedEvent::Raw {
            agent: "unknown".to_string(),
            raw: event.clone(),
        }]
    }
    fn parse_stream_event(&self, _event: &Value) -> String {
        "unknown".to_string()
    }
}

pub trait AgentPlugin:
    AgentManifest
    + TransportAdapter
    + ConfigAdapter
    + SessionAdapter
    + TerminalAdapter
    + ProjectAdapter
    + EventNormalizer
    + Send
    + Sync
{
}

impl<T> AgentPlugin for T where
    T: AgentManifest
        + TransportAdapter
        + ConfigAdapter
        + SessionAdapter
        + TerminalAdapter
        + ProjectAdapter
        + EventNormalizer
        + Send
        + Sync
{
}

#[cfg(test)]
mod session_title_tests {
    use super::*;

    /// 只报清单的假适配器：(会话号, 名字)。
    struct Stub(Vec<(&'static str, Option<&'static str>)>);

    impl SessionAdapter for Stub {
        fn list_sessions(&self, _encoded_name: &str) -> Result<Vec<Session>, String> {
            Ok(self
                .0
                .iter()
                .map(|(id, name)| Session {
                    id: (*id).to_string(),
                    path: std::path::PathBuf::new(),
                    messages: Vec::new(),
                    started_at: None,
                    display_name: name.map(str::to_string),
                    last_active: None,
                    project_path: None,
                    agent_id: None,
                })
                .collect())
        }
        fn get_session_messages(
            &self,
            _session_id: &str,
            _encoded_name: &str,
        ) -> Result<Vec<Message>, String> {
            Ok(Vec::new())
        }
    }

    /// 收口批（评审 P1）：会话名经适配器取——默认实现只认会话号对得上的那一条；
    /// 空名字、找不到、清单读不了都是 None（调用方显示会话号）。
    #[test]
    fn session_display_title_default_takes_the_matching_session_only() {
        let stub = Stub(vec![
            ("a", Some("整理笔记")),
            ("b", Some("  ")),
            ("c", None),
        ]);
        assert_eq!(
            stub.session_display_title("a", "enc").as_deref(),
            Some("整理笔记")
        );
        assert_eq!(stub.session_display_title("b", "enc"), None);
        assert_eq!(stub.session_display_title("c", "enc"), None);
        assert_eq!(stub.session_display_title("zzz", "enc"), None);

        struct Broken;
        impl SessionAdapter for Broken {
            fn list_sessions(&self, _encoded_name: &str) -> Result<Vec<Session>, String> {
                Err("read failed".to_string())
            }
            fn get_session_messages(
                &self,
                _session_id: &str,
                _encoded_name: &str,
            ) -> Result<Vec<Message>, String> {
                Ok(Vec::new())
            }
        }
        assert_eq!(Broken.session_display_title("a", "enc"), None);
    }

    /// 收口批（评审 R-D P1-1）：会话的思考等级经适配器问——没把档位记进会话记录的智能体
    /// 不实现这个方法，答 None（界面显示「默认」），不去任何一家的目录里找。
    #[test]
    fn session_thinking_level_defaults_to_none_for_agents_that_do_not_record_it() {
        let stub = Stub(vec![("a", Some("整理笔记"))]);
        assert_eq!(stub.session_thinking_level("a"), None);
    }
}
