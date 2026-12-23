use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

pub mod adapters;
pub mod capability;
pub mod policy;
pub mod tool_view;
// v0.8.0 需求2 Phase 1：classify.rs（死代码）已删除，分类唯一权威在 tool_view.rs。
pub mod claude_code;
pub mod command_config;
// v0.8.1 需求1 M1：ConfigAdapter 角色拆分（raw/备份/模型库/MCP/bridge/权限模式六角色）。
pub mod config_roles;
// v0.8.1 需求1 M4：Once 审批记忆 SQLite 持久化（approval.db）。
pub mod discovery;
pub mod interaction;
pub mod jishu_self;
// v0.10.1 需求10：模型选择器候选的纯函数自 jishu_self/ 上移到共享层——共享层不认识具体智能体。
pub mod model_picker;
pub mod policy_store;
// v0.8.1 需求1 M2（Phase 3）：声明式 agent manifest——标准形态 CLI/ACP agent 零代码接入。
pub mod manifest;
pub mod normalized;
pub mod pi_extension_import;
// v0.8.1 需求2：统一插件模型（内建/manifest 插件的描述符、启停配置、装配管线）。
pub mod adaptive;
// v0.9.0 需求1 P2：hub MCP 聚合 server + 四家配置注入（方案 b 聚合代理）。
pub mod mcp_inject;
pub mod mcp_server;
pub mod plugin_options;
pub mod skill_deploy;
// v0.9.0 需求2：pi 扩展部署管线（[pi_extension].entry → pi extensions 目录）。
pub mod pi_deploy;
// v0.9.5 重构：内部提示词统一管理（标记对 + 话术版本登记 + 回放剥离单源）。
pub mod internal_prompts;
// v0.9.7 需求3 C2-③：技能市场（腾讯 SkillHub 对接）。
pub mod piindex;
pub mod plugin;
pub mod registry_list;
pub mod skillhub;
pub mod tool_plugin;
pub mod traits;
// 需求4 D4-8（v0.9.8）：扩展统一登记簿 extensions.db——插件↔扩展 M:N
// 关系、停用台账（方案A迁入）、级联停用/恢复、前端查询视图。
pub mod extensions_db;
// 需求5（v0.9.8 合并版）：equipment.db——装备推荐四资产（第三方件标签
// 库/任务画像/已推记忆/来源台账）；官方件档案真源在 curated.json 不落库。
pub mod equipment_db;
// v0.10.1 需求5：项目画像——按项目顶层文件认技术栈（随包对照表），三层标签
//（文件 / 智能体 / 手工）的合并与存取；自动推荐「先认项目，再谈推荐」的地基。
pub mod project_profile;
// v0.10.1 需求5：命中与打分规则（hub 侧）——与前端 match.ts 读同一份规则表与样例。
pub mod equip_match;
// 决策清单 D29（2026-12-11）：第三方智能体「起不来 / 连接断开」的界面文案（中文三段式，
// 报错原文只进日志）。各第三方运行时判型，句子单源在这里。
pub(crate) mod third_party_error;
// v0.10.1 需求5：插件 / 技能检索（`jishu-cli equip search` 与首条消息预检索共用）。
pub mod equip_search;
// v0.10.1 需求5：检索的相关度规则（标签出现在哪一档、交叉命中）与「拿哪个词去市场查」。
pub mod equip_relevance;
// v0.10.1 需求5：可装插件目录注入块——附不附、附哪些（判定是纯函数）。
pub mod equip_catalog;
// v0.10.1 需求5：货架上技能市场的件缺下载量时，启动后在后台补上。
pub mod equip_downloads;
// v0.10.1 需求5（D48）：每天第一次启动后，按最近的项目标签各去市场问一遍，结果进货架。
pub mod equip_prefetch;
// 需求5（v0.9.8 合并版）：工作区场景分析——顶层文件标记零推理判定
// （代码目录→programming 等；L0/L1 场景信号，冷启动即有）。
pub mod workspace_scene;

pub use capability::{AgentCapabilities, AgentHealth};
pub use claude_code::ClaudeCodeAgent;
pub use normalized::NormalizedEvent;
pub use traits::*;

pub type StreamEventNormalizer = fn(&serde_json::Value) -> Vec<NormalizedEvent>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedSessionPromptInjection {
    pub open_tag: String,
    pub close_tag: String,
    pub session_id_field: String,
    pub guidance: String,
}

impl ResolvedSessionPromptInjection {
    pub fn apply(&self, message: &str, session_id: &str) -> String {
        // Slash commands must start with '/' as the very first character for
        // Pi's command dispatcher to recognize them. Injecting runtime context
        // before a '/' breaks command detection — bypass for slash commands.
        if message.trim_start().starts_with('/') {
            return message.to_string();
        }
        let mut lines = vec![
            self.open_tag.clone(),
            format!("{}: {}", self.session_id_field, session_id),
        ];
        if !self.guidance.trim().is_empty() {
            lines.push(self.guidance.clone());
        }
        lines.push(self.close_tag.clone());
        lines.push(String::new());
        lines.push(message.to_string());
        lines.join("\n")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentInfo {
    pub id: String,
    pub display_name: String,
    pub version: String,
    pub icon: String,
    pub logo_path: Option<String>,
    pub enabled: bool,
}

/// Extended agent info with capability and health data for the platform API
#[derive(Debug, Clone, Serialize)]
pub struct AgentStatus {
    pub id: String,
    pub display_name: String,
    pub icon: String,
    pub logo_path: Option<String>,
    pub capabilities: String,
    pub health: AgentHealth,
    /// 配置目录是否存在（v0.9.0 需求21：CLI 未装但目录在——桌面端形态——
    /// 也可进入设置页配置；读取时现算不进探测缓存）。
    pub config_dir_exists: bool,
    pub install_hint: Option<String>,
    pub native_install_command: Option<String>,
    pub available_version: Option<String>,
    pub install_package_manager: Option<String>,
    pub auto_installed: bool,
    pub config_surface: ConfigSurface,
    pub project_settings_surface: ProjectSettingsSurface,
    pub terminal_surface: TerminalSurface,
    pub transport: TransportSurface,
    /// MCP adapter installation status (only populated when config_surface declares supports_mcp).
    pub mcp_installed: bool,
    pub mcp_version: Option<String>,
    /// Transport-bridge dependency status (only populated when the agent
    /// declares supports_transport_bridge — e.g. claude_code's claude-agent-acp).
    pub transport_bridge: TransportBridgeStatus,
    /// 可切换的权限模式（空 = 不支持；v0.7.3 需求2 P-3 统一权限入口）。
    pub permission_modes: Vec<String>,
    /// 权限模式的读写提供方；无权限模式时为 None。
    pub permission_mode_provider: Option<PermissionModeProvider>,
    /// 可选 thinking 档位（空 = 不支持，UI 隐藏选择器；v0.7.4 需求1 A7）。
    pub thinking_levels: Vec<String>,
    /// 恒为 None（v0.10.0 需求6-A：档位属于会话，不属于智能体——会话内生效值以
    /// thinking_level_changed 事件为准；字段留着是为了不破坏状态清单的形状）。
    pub thinking_level: Option<String>,
    /// 内建 agent（随 hub 分发/升级；环境检测置顶、任务模式引擎）。
    /// v0.7.4 需求3：共享层按此标志分支，不写死 agent id。
    #[serde(default)]
    pub builtin: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ConfigSurface {
    Structured {
        schema_id: String,
        supports_model_picker: bool,
        supports_small_model: bool,
        supports_large_model: bool,
        supports_api_provider: bool,
        /// 快速配置（代理服务商引导）入口显隐（v0.7.4 需求2 R2a）。
        #[serde(default)]
        supports_proxy_setup: bool,
        /// 「测试连接」按钮显隐（v0.7.4 需求2 R2c）。
        #[serde(default)]
        supports_config_test: bool,
        /// 「推理力度」配置入口显隐（v0.7.4 需求4 B1：codex 声明；静态
        /// 配置字段，新会话生效——与 jishu 的运行时档位能力不同类）。
        #[serde(default)]
        supports_reasoning_effort: bool,
        /// 思考预算快捷入口（env.MAX_THINKING_TOKENS）显隐（需求4 B1：
        /// claude 声明；数字预算，0=禁用）。
        #[serde(default)]
        supports_thinking_budget: bool,
        /// 模型推荐目录标识（v0.7.4：adapter 声明自己的目录——"claude" /
        /// "opencode"，前端据此渲染当前模型大卡与 small/large 下拉的候选项，
        /// 不按 agentId 分支；None = 仅自由输入）。
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model_catalog: Option<String>,
        /// 支持自定义模型供应商管理（v0.7.4 R12：opencode 的 provider 段，
        /// 模型设置页提供添加/编辑供应商与模型的管理块）。
        #[serde(default)]
        supports_custom_providers: bool,
        /// 支持 model_providers 渠道管理（v0.7.5 需求7：codex 的
        /// config.toml `[model_providers]` + 顶层 `model_provider` 直连/中转
        /// 切换，密钥经 env_key 环境变量在 spawn 时注入——与 opencode 的
        /// provider 段机制不同，单独声明）。前端据此渲染渠道管理块。
        #[serde(default)]
        supports_model_providers: bool,
    },
    Raw {
        format: String,
    },
    ModelStore {
        provider: String,
        supports_picker: bool,
        #[serde(default)]
        supports_mcp: bool,
    },
    Unsupported,
}

impl ConfigSurface {
    /// Structured 面声明的模型推荐目录标识；其余面返回 None。
    pub fn model_catalog_id(&self) -> Option<&str> {
        match self {
            ConfigSurface::Structured { model_catalog, .. } => model_catalog.as_deref(),
            _ => None,
        }
    }
}

/// 权限模式的读写提供方（v0.7.3 需求2 P-3）：决定 GUI 的读写路径。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PermissionModeProvider {
    /// 模式存于 agent 自己的项目设置（project_settings_surface.access_modes）。
    ProjectSettings,
    /// 模式由 Hub 全局管理（agent 工具模式，PiRpc 落 --tools 白名单）。
    HubToolMode,
    /// 模式存于 agent 自己的配置文件（如 codex 的 approval_policy）。
    AgentConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProjectSettingsSurface {
    Supported {
        scopes: Vec<ProjectSettingsScope>,
        access_modes: Vec<String>,
        /// 该 agent 项目配置实际支持的字段（v0.7.4 项目配置适配）：
        /// permissions / env / model / hooks / thinking_level 的子集——
        /// 前端表单按此渲染，adapter 只落盘自己真实支持的字段。
        #[serde(default = "default_project_settings_fields")]
        fields: Vec<String>,
    },
    Unsupported {
        reason: Option<String>,
    },
}

fn default_project_settings_fields() -> Vec<String> {
    vec![
        "permissions".to_string(),
        "env".to_string(),
        "model".to_string(),
        "hooks".to_string(),
    ]
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProjectSettingsScope {
    Shared,
    Local,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TerminalSurface {
    Supported,
    Unsupported { reason: Option<String> },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TransportSurface {
    AcpPreferred,
    /// Pi's native --mode rpc protocol (JSON-line, distinct from ACP JSON-RPC 2.0).
    PiRpc,
    Cli,
    Embedded,
    /// codex's JSON-RPC 2.0 app-server protocol (thread/turn model). Added for
    /// v0.6.0 interaction generalization — codex answers structured business
    /// questions via EXPERIMENTAL `item/tool/requestUserInput`.
    CodexAppServer,
}

impl TransportSurface {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::AcpPreferred => "ACP",
            Self::PiRpc => "PiRPC",
            Self::Cli => "CLI",
            Self::Embedded => "Embedded",
            Self::CodexAppServer => "CodexAppServer",
        }
    }
}

/// Transport-bridge dependency status. Only meaningful when
/// `ConfigAdapter::supports_transport_bridge` is true — i.e. the agent's
/// effective transport depends on an external binary not bundled with its CLI
/// (claude_code needs `claude-agent-acp` to reach AcpPreferred; absent → Cli).
/// Surfaced to the env-check page the same way MCP adapter status is.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct TransportBridgeStatus {
    /// Whether this agent declares a transport-bridge dependency at all.
    pub supported: bool,
    /// Whether the bridge binary is currently resolvable on PATH.
    pub installed: bool,
    pub version: Option<String>,
    /// Human-facing bridge binary label (e.g. `claude-agent-acp`).
    pub name: Option<String>,
}

/// 官方直连认证状态（v0.7.6 需求3）。仅对有「官方渠道 + OAuth 登录」概念
/// 的 agent（codex / claude_code）有意义——`AgentManifest::official_auth`
/// 返回 None 时 UI 不渲染认证卡。authenticated 基于本机凭证文件存在性
/// （尽力而为：Linux/macOS 凭证在 keychain，探测不到时返回 false 并给出
/// 登录入口，不误报已认证）。login_command 供前端 run_in_terminal 触发
/// 官方登录流程（codex login 自动打开浏览器；claude 在 REPL 内 /login）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OfficialAuthStatus {
    pub authenticated: bool,
    /// 官方登录命令（在终端中执行）。
    pub login_command: String,
}

pub struct AgentRegistry {
    agents: HashMap<String, Box<dyn AgentPlugin + Send + Sync>>,
    health_cache: Arc<Mutex<HashMap<String, AgentHealth>>>,
    /// manifest 加载失败清单（文件名, 原因），环境检测页与插件管理页展示
    /// （v0.8.1 需求1 M2：fail loud 但局部——单文件拒绝不拖垮启动）。
    pub manifest_errors: Vec<(String, String)>,
    /// 装载结果快照（v0.8.1 需求2：内建 + manifest 插件统一描述符）。
    plugins: Vec<plugin::PluginDescriptor>,
}

const HEALTH_CACHE_TTL_MS: i64 = 60_000;

/// 内置 jishu agent 的权威 id（registry key、DB 字段、协议 payload 统一用它）。
///
/// 命名分层（2026-07-25 确立）：
/// - 用户可见：`Jishu Agent`（走 `AgentInfo::display_name` / i18n，**禁止**在 UI 直出本常量）
/// - 内部标识：本常量
/// - 命令行：`jishu-hub`(CLI) / `jishu agent`(TUI)
pub const JISHU_SELF_AGENT_ID: &str = "jishu-self";

impl AgentRegistry {
    pub fn new() -> Self {
        // v0.8.1 需求2：装载统一走插件管线——内建插件工厂清单注入（替换原
        // 硬编码 insert，行为等价）+ manifest 声明式插件（需求1 M2）+ 用户
        // 启停过滤（plugins.json，core 插件恒装载）。
        let builtins: Vec<(Box<dyn AgentPlugin + Send + Sync>, bool)> =
            plugin::builtin_plugin_specs()
                .into_iter()
                .map(|(factory, core)| (factory(), core))
                .collect();
        let builtin_ids: Vec<String> = builtins.iter().map(|(p, _)| p.info().id).collect();
        let (manifests, _tool_manifests, manifest_errors) = manifest::load_manifests(&builtin_ids);
        for (file_name, reason) in &manifest_errors {
            log::error!("[manifest] skipped {file_name}: {reason}");
        }
        let config = plugin::load_plugin_config();
        let disabled: std::collections::HashSet<String> = config.disabled.iter().cloned().collect();
        let manifests: Vec<(
            std::sync::Arc<manifest::schema::AgentManifestFile>,
            std::path::PathBuf,
        )> = manifests
            .into_iter()
            .map(|(file, path)| (std::sync::Arc::new(file), path))
            .collect();
        let (agents, plugins) = plugin::assemble(builtins, manifests, &disabled);
        // v0.9.2 需求1：会话能力插件描述符并入统一插件清单（不进 agents
        // map——无 agent 实现；启停与 agent/tool 插件共用 plugins.json）。
        let mut plugins = plugins;
        plugins.extend(plugin::session_plugin_descriptors(&disabled));
        // v0.10.0 需求6-B：随包单文件扩展也进清单（带开关的卡）。
        plugins.extend(plugin::bundled_extension_descriptors(&disabled));
        // v0.9.3 需求13 C1：组合式插件（manifest 驱动，前端引擎装配）。
        // v0.9.5 需求5 测试期修复：按 id 去重——内置会话描述符与部署组合
        // 清单可能同 id（session.mermaid-render 双注册，插件中心渲染重复
        // 卡 + React key 冲突致 tab 切换串台）；内置登记优先保留。
        let known_ids: std::collections::HashSet<String> =
            plugins.iter().map(|p| p.id.clone()).collect();
        plugins.extend(
            plugin::composed_session_plugin_specs(&disabled)
                .into_iter()
                .filter(|p| !known_ids.contains(&p.id)),
        );

        Self {
            agents,
            health_cache: Arc::new(Mutex::new(HashMap::new())),
            manifest_errors,
            plugins,
        }
    }

    /// 插件清单（装载结果快照；manifest 插件版本经 health_cache 回填）。
    pub fn list_plugins(&self) -> Vec<plugin::PluginDescriptor> {
        let health_cache = self.health_cache.lock().unwrap_or_else(|e| e.into_inner());
        self.plugins
            .iter()
            .map(|p| {
                let mut descriptor = p.clone();
                if descriptor.kind == plugin::PluginKind::Manifest {
                    if let Some(health) = health_cache.get(&descriptor.id) {
                        descriptor.version = health.version.clone();
                    }
                }
                plugin::attach_first_party_i18n(&mut descriptor);
                descriptor
            })
            .collect()
    }

    /// 热重建后保留旧实例的健康缓存（按 id 原样继承）：禁用/启用/重载不
    /// 改变智能体健康状态，避免全局闪回「未探测/未安装」假象与无谓重探测。
    /// 新装 manifest 插件无旧条目，自然保持未探测（由 refresh 流程补）。
    pub fn retain_health_from(&self, previous: &AgentRegistry) {
        let inherited = previous
            .health_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        *self.health_cache.lock().unwrap_or_else(|e| e.into_inner()) = inherited;
    }

    /// v0.7.0：全局 active agent 概念已移除（需求一：智能体切换去全局化）。
    /// 各模块（会话/管理）按自身作用域选择 agent，通过 agent_id 入参显式指定；
    /// 会话与智能体在 Session 层绑定。本 registry 仅负责插件解析，不再持有"当前选中"态。
    pub fn require_agent(
        &self,
        agent_id: &str,
    ) -> Result<&(dyn AgentPlugin + Send + Sync), String> {
        self.agents
            .get(agent_id)
            .map(|a| a.as_ref())
            .ok_or_else(|| format!("Unknown agent id: {}", agent_id))
    }

    pub fn list_agents(&self) -> Vec<AgentInfo> {
        self.agents.values().map(|a| a.info()).collect()
    }

    /// List all agents with health and capability status (platform API)
    pub fn list_agent_statuses(&self) -> Vec<AgentStatus> {
        // 健康缓存拷一份就把锁放掉（2026-12-08）：下面逐个智能体做的检查里，桥接程序那一项要起子进程问版本
        //（Node 启动平时就要大半秒，机器忙时十几秒）。原先攥着这把锁做，期间别的线程读健康缓存只能干等——
        // `plugin_list` 是同步命令、跑在主线程上，它一等整个窗口就卡住（实测进指挥台读候选时卡 3～16 秒）。
        let health_cache: HashMap<String, AgentHealth> = self
            .health_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        self.agents
            .values()
            .map(|a| {
                let info = a.info();
                let caps = a.capabilities();
                let health = health_cache
                    .get(&info.id)
                    .cloned()
                    .unwrap_or_else(|| AgentHealth {
                        installed: false,
                        version: None,
                        error: Some("Not probed yet".to_string()),
                        binary_path: None,
                        last_checked_at: 0,
                    });
                let config_dir_exists = a.config_dir().map(|d| d.exists()).unwrap_or(false);
                let (mcp_installed, mcp_version) = match a.as_mcp() {
                    Some(mcp) => {
                        // Auto-migrate on first status check.
                        mcp.migrate_mcp_if_needed();
                        match mcp.check_mcp() {
                            Ok(v) => (
                                v.get("installed")
                                    .and_then(|v| v.as_bool())
                                    .unwrap_or(false),
                                v.get("version").and_then(|v| v.as_str()).map(String::from),
                            ),
                            Err(_) => (false, None),
                        }
                    }
                    None => (false, None),
                };
                let transport_bridge = match a.as_transport_bridge() {
                    Some(bridge) => match bridge.check_transport_bridge() {
                        Ok(v) => TransportBridgeStatus {
                            supported: true,
                            installed: v
                                .get("installed")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false),
                            version: v.get("version").and_then(|v| v.as_str()).map(String::from),
                            name: v.get("name").and_then(|v| v.as_str()).map(String::from),
                        },
                        Err(_) => TransportBridgeStatus {
                            supported: true,
                            ..Default::default()
                        },
                    },
                    None => TransportBridgeStatus::default(),
                };
                let (permission_modes, permission_mode_provider) = a
                    .permission_modes()
                    .map_or((Vec::new(), None), |(modes, provider)| {
                        (modes, Some(provider))
                    });
                let thinking_levels = a.thinking_levels();
                // v0.10.0 需求6-A：不再有「智能体级」的当前档位——档位属于会话
                //（会话内以 thinking_level_changed 事件为准，没在跑的会话由
                // session_thinking_level 读会话记录）。字段留着，恒为 None。
                let thinking_level: Option<String> = None;
                AgentStatus {
                    id: info.id.clone(),
                    display_name: info.display_name.clone(),
                    icon: info.icon.clone(),
                    logo_path: info.logo_path.clone(),
                    capabilities: caps.bits().to_string(),
                    health,
                    config_dir_exists,
                    install_hint: a.install_hint(),
                    native_install_command: a.native_install_command(),
                    available_version: a.available_version(),
                    install_package_manager: a.install_package_manager(),
                    auto_installed: a.auto_installed(),
                    config_surface: a.config_surface(),
                    project_settings_surface: a.project_settings_surface(),
                    terminal_surface: a.terminal_surface(),
                    transport: a.resolve_transport(),
                    mcp_installed,
                    mcp_version,
                    transport_bridge,
                    permission_modes,
                    permission_mode_provider,
                    thinking_levels,
                    thinking_level,
                    builtin: a.is_builtin(),
                }
            })
            .collect()
    }

    pub fn get(&self, id: &str) -> Option<&(dyn AgentPlugin + Send + Sync)> {
        self.agents.get(id).map(|a| a.as_ref())
    }

    /// Probe all agents and update health cache
    /// This method must NOT be called while holding an external MutexGuard over self,
    /// since it internally borrows self across .await points.
    pub async fn refresh_health(&self) {
        // Probe every agent concurrently. `probe()` is awaited per agent (its
        // default impl wraps `probe_sync` in an async block), so serialising
        // the loop made first-load latency grow linearly with agent count.
        let results: Vec<(String, AgentHealth)> = {
            let agents: Vec<_> = self.agents.iter().collect();
            futures_util::future::join_all(
                agents
                    .into_iter()
                    .map(|(id, agent)| async move { (id.clone(), agent.probe().await) }),
            )
            .await
        };

        let mut cache = self.health_cache.lock().unwrap_or_else(|e| e.into_inner());
        for (id, health) in results {
            cache.insert(id, health);
        }
    }

    /// 同步并发探测所有 agent 健康状态并更新缓存（v0.7.2 需求 1 / M2.3）。
    ///
    /// 用 scoped threads 并发跑 `probe_sync`（每个 agent 一个线程），把 N 个 agent
    /// 的探测耗时从"顺序之和"降到"最慢单项"。设计为同步方法，供命令层用
    /// `spawn_blocking` 调用以免阻塞 tokio worker。
    pub fn refresh_health_blocking(&self) {
        let agents: Vec<(String, &(dyn AgentPlugin + Send + Sync))> = self
            .agents
            .iter()
            .map(|(id, p)| (id.clone(), p.as_ref()))
            .collect();
        let results: Vec<(String, AgentHealth)> = std::thread::scope(|scope| {
            let handles: Vec<_> = agents
                .into_iter()
                .map(|(id, agent)| scope.spawn(move || (id, agent.probe_sync())))
                .collect();
            handles.into_iter().filter_map(|h| h.join().ok()).collect()
        });
        let mut cache = self.health_cache.lock().unwrap_or_else(|e| e.into_inner());
        for (id, health) in results {
            cache.insert(id, health);
        }
    }

    /// Collect (id, &(dyn AgentPlugin + Send + Sync)) pairs for synchronous probing
    pub fn agents_info(&self) -> Vec<(String, &(dyn AgentPlugin + Send + Sync))> {
        self.agents
            .iter()
            .map(|(id, plugin)| (id.clone(), plugin.as_ref()))
            .collect()
    }

    pub fn scan_projects(&self) -> Vec<crate::project::Project> {
        // v0.7.2 需求 1 / M2.1：每个 agent 一个 scoped thread，把「installed 检查 +
        // 探测 + 扫描」整体并发。此前 filter 在主线程顺序 probe_sync 全部 agent，冷启动
        // 耗时为各项之和（实测 ~20s，Node CLI --version 各 3-5s）；改为并发后降为最慢单项。
        let per_agent: Vec<Vec<crate::project::Project>> = std::thread::scope(|scope| {
            let handles: Vec<_> = self
                .agents
                .iter()
                .map(|(id, agent)| {
                    scope.spawn(move || {
                        if agent.requires_installation_for_project_scan() {
                            let now = now_ms();
                            let cached_installed = self
                                .health_cache
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .get(id)
                                .map(|h| {
                                    now.saturating_sub(h.last_checked_at) < HEALTH_CACHE_TTL_MS
                                        && h.installed
                                })
                                .unwrap_or(false);
                            if !cached_installed {
                                // miss：探测在锁外执行，不阻塞其它 agent 线程
                                let health = agent.probe_sync();
                                let installed = health.installed;
                                self.health_cache
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .insert(id.to_string(), health);
                                if !installed {
                                    return Vec::new();
                                }
                            }
                        }
                        agent.scan_projects()
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|h| h.join().unwrap_or_default())
                .collect()
        });

        let mut all: Vec<crate::project::Project> = per_agent.into_iter().flatten().collect();
        // v0.10.3 需求7：登记簿里目录还在、没被移除的，还没有会话也列出来——「人主动添加的目录一添加
        // 就算项目」（目录已删的落不下；已移除 / 合并掉的由 merge_projects 统一挡）。
        crate::project::append_manual_registry_projects(&mut all);
        crate::project::merge_projects(all)
    }

    #[allow(dead_code)]
    fn agent_installed_cached(&self, id: &str, agent: &(dyn AgentPlugin + Send + Sync)) -> bool {
        let now = now_ms();
        if let Some(health) = self
            .health_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .cloned()
        {
            if now.saturating_sub(health.last_checked_at) < HEALTH_CACHE_TTL_MS {
                return health.installed;
            }
        }

        let health = agent.probe_sync();
        let installed = health.installed;
        self.health_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id.to_string(), health);
        installed
    }

    /// Update health cache with pre-computed results
    pub fn update_health_cache(&self, results: Vec<(String, AgentHealth)>) {
        let mut cache = self.health_cache.lock().unwrap_or_else(|e| e.into_inner());
        for (id, health) in results {
            cache.insert(id, health);
        }
    }
}

fn now_ms() -> i64 {
    crate::util::now_ms()
}

fn default_stream_event_normalizer(event: &serde_json::Value) -> Vec<NormalizedEvent> {
    vec![NormalizedEvent::Raw {
        agent: "unknown".to_string(),
        raw: event.clone(),
    }]
}

#[derive(Debug, Clone)]
pub struct ChatRequest {
    pub project_path: String,
    pub session_id: Option<String>,
    pub message: String,
    /// v0.9.5 需求2：模型覆盖 (provider, model)——None 用全局 active；
    /// 流程节点子会话按节点声明模型 spawn（spawn 签名机制天然区分：
    /// 不同模型=不同签名=独立进程，互不干扰）。仅 jishu-self 消费
    ///（--provider/--model 为 pi 参数）；其余 adapter 忽略。
    pub model_override: Option<(String, String)>,
    /// v0.10.2 需求15 批次04（D19）：这一回合按任务会话对待（指挥台拉起的回合，或人在主智能体
    /// 工作目录 / 某一步骤的会话里发的话）。jishu-self 的 `build_acp_command` 用它换算生效档位
    /// ——任务会话永远不带只读白名单（[`crate::agent::policy::effective_tool_mode`]）。
    /// 发送侧统一在 `agent_runtime::prepare_gui_turn` 里判定；无头 / CLI 路径恒 false。
    pub task_session: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcpCommandSpec {
    pub program: String,
    pub args: Vec<String>,
    pub envs: Vec<(String, String)>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn require_agent_resolves_registered_plugin() {
        let registry = AgentRegistry::new();

        // 已注册的 agent 能解析（拿核心那一家：它不受启停配置影响，并行用例改了数据目录也在）
        let plugin = registry
            .require_agent("jishu-self")
            .expect("jishu-self should be registered");
        assert_eq!(plugin.info().id, "jishu-self");

        // 未注册的 agent 返回错误
        assert!(registry.require_agent("no-such-agent").is_err());
    }

    /// v0.9.8 评审修复轮 R1-2：丢消息保护按**能力位**生效，不按智能体名字
    /// 分支——仅「用户消息自己落盘并回报落盘事实」的通道声明（pi 通道）；
    /// ACP 通道无落盘回执，记账会永假「未送达」，不声明。
    #[test]
    fn persisted_receipt_capability_declared_only_by_pi_channel() {
        assert!(
            builtin_capabilities("jishu-self").contains(AgentCapabilities::PERSISTED_RECEIPT),
            "pi 通道应声明落盘回执"
        );
        for id in ["claude-code", "codex", "opencode"] {
            assert!(
                !builtin_capabilities(id).contains(AgentCapabilities::PERSISTED_RECEIPT),
                "{id} 无落盘回执，不应声明"
            );
        }
    }

    /// v0.10.0 终审 Z-P1-7：主智能体交动作走工具还是走文字块，按**能力位**定——只有运行时里会注册
    /// `jishu_action` 的通道（pi）声明；别的智能体当主智能体时在回复末尾写动作块。
    #[test]
    fn lead_action_tool_capability_declared_only_by_pi_channel() {
        assert!(
            builtin_capabilities("jishu-self").contains(AgentCapabilities::LEAD_ACTION_TOOL),
            "pi 通道应声明交动作的工具"
        );
        for id in ["claude-code", "codex", "opencode"] {
            assert!(
                !builtin_capabilities(id).contains(AgentCapabilities::LEAD_ACTION_TOOL),
                "{id} 的运行时不注册这个工具，不应声明"
            );
        }
    }

    /// v0.10.1 需求4（2026-12-10 第四个测试包反馈第 5 条）：执行者上报步骤结果走工具还是走明文行，同样
    /// 按**能力位**定——只有运行时里会注册 `jishu_step_result` 的通道（pi）声明。用户裁决「只有内置
    /// jishu agent 用内部工具，判定按智能体写死」：写死的位置就是这一位声明。
    #[test]
    fn step_result_tool_capability_declared_only_by_pi_channel() {
        assert!(
            builtin_capabilities("jishu-self").contains(AgentCapabilities::STEP_RESULT_TOOL),
            "pi 通道应声明上报步骤结果的工具"
        );
        for id in ["claude-code", "codex", "opencode"] {
            assert!(
                !builtin_capabilities(id).contains(AgentCapabilities::STEP_RESULT_TOOL),
                "{id} 的运行时不注册这个工具，不应声明"
            );
        }
    }

    /// 内置四家智能体各自声明的能力位——直接问内置件。不经注册表：注册表要读 hub 数据目录里的启停配置
    /// （`plugins.json`），那是进程级的状态（用户停用了谁、并行的用例把数据目录指到哪儿都会变）；而这几条
    /// 断言的只是写死的能力位。
    fn builtin_capabilities(id: &str) -> AgentCapabilities {
        plugin::builtin_plugin_specs()
            .into_iter()
            .find_map(|(factory, _)| {
                let agent = factory();
                (agent.info().id == id).then(|| agent.capabilities())
            })
            .unwrap_or_else(|| panic!("内置里没有 {id} 这家智能体"))
    }

    /// 能力位不随「谁被停用」变：三家非核心的智能体在启停配置里被停掉时，注册表里确实没有它们了——
    /// 按能力位判定的断言要是从注册表取，这时候就会取不到。
    #[test]
    fn capability_bits_do_not_depend_on_which_agents_are_disabled() {
        struct Reset;
        impl Drop for Reset {
            fn drop(&mut self) {
                std::env::remove_var("JISHU_HUB_HOME");
            }
        }
        let _env = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        // 先于锁放下（声明在锁之后，反向析构）。
        let _reset = Reset;
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", home.path());
        std::fs::write(
            home.path().join("plugins.json"),
            r#"{"disabled":["claude-code","codex","opencode"],"updated_at":0}"#,
        )
        .unwrap();
        for id in ["jishu-self", "claude-code", "codex", "opencode"] {
            assert!(
                !builtin_capabilities(id).is_empty(),
                "{id} 的能力位不该因为它被停用就取不到"
            );
        }
    }

    #[test]
    fn agent_status_serializes_capabilities_as_decimal_string() {
        let status = AgentStatus {
            id: "codex".to_string(),
            display_name: "Codex".to_string(),
            icon: "bot".to_string(),
            logo_path: None,
            capabilities: (AgentCapabilities::RPC_BIDIRECTIONAL
                | AgentCapabilities::APPROVAL_REQUEST)
                .bits()
                .to_string(),
            health: AgentHealth {
                installed: true,
                version: Some("1.0.0".to_string()),
                error: None,
                binary_path: Some("codex".to_string()),
                last_checked_at: 1,
            },
            config_dir_exists: false,
            install_hint: None,
            native_install_command: None,
            available_version: None,
            install_package_manager: None,
            auto_installed: false,
            config_surface: ConfigSurface::Raw {
                format: "toml".to_string(),
            },
            project_settings_surface: ProjectSettingsSurface::Unsupported { reason: None },
            terminal_surface: TerminalSurface::Supported,
            transport: TransportSurface::Cli,
            mcp_installed: false,
            mcp_version: None,
            transport_bridge: TransportBridgeStatus::default(),
            permission_modes: Vec::new(),
            permission_mode_provider: None,
            thinking_levels: Vec::new(),
            thinking_level: None,
            builtin: false,
        };

        let value = serde_json::to_value(status).unwrap();
        assert_eq!(
            value["capabilities"],
            serde_json::Value::String("1152921506754330624".to_string())
        );
        // v0.7.4 需求3 M1：builtin 序列化为布尔（缺省 false，旧状态兼容）。
        assert_eq!(value["builtin"], serde_json::Value::Bool(false));
    }

    /// 2026-12-08：拼状态清单时逐个智能体做的检查里，有一项要起子进程问桥接程序的版本（平时大半秒，
    /// 机器忙时十几秒）。清单在拼的时候健康缓存必须能被别的线程拿到——`plugin_list` 是同步命令、跑在
    /// 主线程上，它等这把锁就是整个窗口卡住。
    ///
    /// 做法是回归守卫：另一个线程进清单函数，这边从它进去 20 毫秒后开始、每 5 毫秒试拿一次锁，数有几回
    /// 拿不到。攥着锁拼清单（老的写法）回回拿不到——红；新写法只在开头拷贝时碰一下锁，一回也拿不到不了。
    /// 清单拼得太快（比如这台机器上桥接程序没装、检查不花时间）时采不到样，这条用例等于没量（打印一句、不判红）。
    #[test]
    fn health_cache_is_not_held_while_statuses_are_being_listed() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let registry = Arc::new(AgentRegistry::new());
        let cache = registry.health_cache.clone();
        let entered = Arc::new(AtomicBool::new(false));
        let entered_in = Arc::clone(&entered);
        let worker = {
            let registry = Arc::clone(&registry);
            std::thread::spawn(move || {
                entered_in.store(true, Ordering::SeqCst);
                registry.list_agent_statuses()
            })
        };
        while !entered.load(Ordering::SeqCst) {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        // 给它 20 毫秒：进到函数里、做完开头那一下拷贝
        std::thread::sleep(std::time::Duration::from_millis(20));
        let started = std::time::Instant::now();
        let (mut sampled, mut busy) = (0usize, 0usize);
        while !worker.is_finished() && started.elapsed() < std::time::Duration::from_secs(30) {
            sampled += 1;
            if cache.try_lock().is_err() {
                busy += 1;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let statuses = worker.join().expect("拼清单的线程不该 panic");
        assert!(!statuses.is_empty());
        if sampled >= 20 {
            assert_eq!(
                busy, 0,
                "清单开始 20 毫秒以后还有 {busy}/{sampled} 次拿不到健康缓存的锁：锁被攥着了"
            );
        } else {
            eprintln!("这条用例这次没量到（清单拼得太快，只采到 {sampled} 个样）");
        }
    }

    #[test]
    fn registry_exposes_adapter_surfaces_without_agent_id_branching() {
        let registry = AgentRegistry::new();
        let statuses = registry.list_agent_statuses();

        let jishu = statuses
            .iter()
            .find(|status| status.id == "jishu-self")
            .expect("jishu-self status should exist");
        assert_eq!(
            jishu.config_surface,
            ConfigSurface::ModelStore {
                provider: "pi".to_string(),
                supports_picker: true,
                supports_mcp: true,
            }
        );
        assert_eq!(jishu.terminal_surface, TerminalSurface::Supported);
        assert_eq!(jishu.transport, TransportSurface::PiRpc);
        assert_eq!(
            jishu.available_version.as_deref(),
            Some(crate::agent::jishu_self::PI_AGENT_VERSION)
        );
        // v0.7.4 需求3 M1：内建标志经 adapter 声明。
        assert!(jishu.builtin, "jishu-self should declare is_builtin");
        // v0.7.4 需求4：会话页思考档位选择器按 thinking_levels 声明显隐
        //（adapter 驱动，未来 agent 支持动态档位时只需声明即可出现）。
        assert_eq!(
            jishu.thinking_levels.len(),
            7,
            "jishu-self declares the pi level set"
        );
        // 能力位经 adapter 声明（序列化为十进制串）：落盘回执位——发送防丢账
        // 按它生效（chat.rs send_message），不按 agent id 分支。
        let jishu_caps = jishu
            .capabilities
            .parse::<u64>()
            .expect("capabilities decimal string");
        assert!(
            AgentCapabilities::from_bits_retain(jishu_caps)
                .contains(AgentCapabilities::PERSISTED_RECEIPT),
            "jishu-self should declare PERSISTED_RECEIPT"
        );

        // v0.7.4：模型推荐目录由 adapter 声明（前端按目录渲染候选，无 agentId 分支）。
        let claude = statuses
            .iter()
            .find(|status| status.id == "claude-code")
            .expect("claude-code status should exist");
        assert_eq!(
            claude.config_surface.model_catalog_id(),
            Some("claude"),
            "claude-code should declare its model catalog"
        );
        let opencode_status = statuses
            .iter()
            .find(|status| status.id == "opencode")
            .expect("opencode status should exist");
        assert_eq!(
            opencode_status.config_surface.model_catalog_id(),
            Some("opencode"),
            "opencode should declare its model catalog"
        );

        let codex = statuses
            .iter()
            .find(|status| status.id == "codex")
            .expect("codex status should exist");
        assert!(!codex.builtin, "non-managed agents are not builtin");
        assert_eq!(codex.config_surface.model_catalog_id(), None);
        for status in statuses.iter().filter(|s| s.id != "jishu-self") {
            assert!(
                status.thinking_levels.is_empty(),
                "{} must not declare thinking levels until its transport supports it",
                status.id
            );
        }
        assert_eq!(
            codex.config_surface,
            ConfigSurface::Structured {
                schema_id: "codex-config".to_string(),
                // v0.9.0 需求14：model/list 实时拉取接入 ModelStore。
                supports_model_picker: true,
                supports_small_model: false,
                supports_large_model: false,
                supports_api_provider: false,
                supports_proxy_setup: false,
                supports_config_test: false,
                supports_reasoning_effort: true,
                supports_thinking_budget: false,
                model_catalog: None,
                supports_custom_providers: false,
                // v0.7.5 需求7：codex 渠道管理（model_providers 直连/中转）。
                supports_model_providers: true,
            }
        );

        let opencode = statuses
            .iter()
            .find(|status| status.id == "opencode")
            .expect("opencode status should exist");
        assert_eq!(opencode.transport, TransportSurface::AcpPreferred);

        // v0.8.0 需求1 A5：会话分支仅 jishu-self（Pi 原生 clone RPC）真实实现；
        // codex/opencode 的历史虚假声明已回收——实现前不声明（不能假装支持）。
        assert!(
            AgentCapabilities::from_bits_retain(jishu_caps)
                .contains(AgentCapabilities::SESSION_FORK),
            "jishu-self should declare SESSION_FORK (native clone RPC)"
        );
        // v0.8.0 需求1 P-2：逐次工具审批——jishu 真实声明（fork 内置
        // jishu-tool-approval 扩展 + hub 策略链接入）。
        assert!(
            AgentCapabilities::from_bits_retain(jishu_caps)
                .contains(AgentCapabilities::APPROVAL_REQUEST),
            "jishu-self should declare APPROVAL_REQUEST (tool approval extension)"
        );
        assert!(
            AgentCapabilities::from_bits_retain(jishu_caps)
                .contains(AgentCapabilities::PRE_EXECUTION_INTERCEPTION),
            "jishu-self should declare PRE_EXECUTION_INTERCEPTION (beforeToolCall)"
        );
        let codex_caps = codex
            .capabilities
            .parse::<u64>()
            .expect("codex capabilities decimal string");
        assert!(
            !AgentCapabilities::from_bits_retain(codex_caps)
                .contains(AgentCapabilities::SESSION_FORK),
            "codex must not declare SESSION_FORK until its adapter implements it"
        );
        let opencode_caps = opencode_status
            .capabilities
            .parse::<u64>()
            .expect("opencode capabilities decimal string");
        let opencode_bits = AgentCapabilities::from_bits_retain(opencode_caps);
        assert!(
            !opencode_bits.contains(AgentCapabilities::SESSION_FORK),
            "opencode must not declare SESSION_FORK until its adapter implements it"
        );
        assert!(
            !opencode_bits.contains(AgentCapabilities::SESSION_EXPORT),
            "opencode must not declare SESSION_EXPORT until its adapter implements it"
        );
        assert!(
            !opencode_bits.contains(AgentCapabilities::SESSION_IMPORT),
            "opencode must not declare SESSION_IMPORT until its adapter implements it"
        );

        // MCP: only jishu-self declares supports_mcp; others should have defaults.
        assert!(!codex.mcp_installed);
        assert!(codex.mcp_version.is_none());
        assert!(!opencode.mcp_installed);
        assert!(opencode.mcp_version.is_none());

        let claude = statuses
            .iter()
            .find(|status| status.id == "claude-code")
            .expect("claude-code status should exist");
        assert_eq!(
            claude.project_settings_surface,
            ProjectSettingsSurface::Supported {
                scopes: vec![ProjectSettingsScope::Shared, ProjectSettingsScope::Local],
                access_modes: vec![
                    "default".to_string(),
                    "bypassPermissions".to_string(),
                    "plan".to_string()
                ],
                fields: vec![
                    "permissions".to_string(),
                    "env".to_string(),
                    "model".to_string(),
                    "hooks".to_string(),
                ],
            }
        );

        // v0.7.4 项目配置适配 + v0.7.5 路径修正：jishu（.jishu-agent/settings.json）与
        // opencode（项目 opencode.json，model）声明各自真实支持的字段；
        // codex 原生无项目配置文件，如实 Unsupported（带原因）。
        assert_eq!(
            jishu.project_settings_surface,
            ProjectSettingsSurface::Supported {
                scopes: vec![ProjectSettingsScope::Shared],
                access_modes: Vec::new(),
                fields: vec![
                    "model".to_string(),
                    "thinking_level".to_string(),
                    "compaction".to_string()
                ],
            }
        );
        assert_eq!(
            opencode.project_settings_surface,
            ProjectSettingsSurface::Supported {
                scopes: vec![ProjectSettingsScope::Shared],
                access_modes: Vec::new(),
                fields: vec!["model".to_string()],
            }
        );
        assert!(matches!(
            &codex.project_settings_surface,
            ProjectSettingsSurface::Unsupported { reason: Some(_) }
        ));

        // Transport bridge: claude_code declares a claude-agent-acp dependency
        // (others default to unsupported). `installed`/`version` depend on the
        // host PATH, so only the supported flag + name contract are asserted.
        assert!(claude.transport_bridge.supported);
        assert_eq!(
            claude.transport_bridge.name.as_deref(),
            Some("claude-agent-acp")
        );
        assert!(!codex.transport_bridge.supported);
        assert!(!opencode.transport_bridge.supported);
    }
}
