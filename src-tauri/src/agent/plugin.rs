//! 统一插件模型（v0.8.1 需求2）：内建 Rust 实现 agent 与 manifest 声明式
//! agent 的统一装载层。
//!
//! 【规模处置说明（拆分已执行）】本文件原 2000+ 行，
//! 已按预案完成两段纯移动拆出（零逻辑变更）：组合插件落盘/导入/流水线/
//! 确认信箱 → [`composed`]；agent-tool 物化与冲突检查 → [`agent_tools`]。
//! 子模块项经本文件根 `pub use` 重导出，`crate::agent::plugin::X` 外部路径
//! 不变；装载/启停/装配主线仍留本文件（单一装载层的内聚性）。
//!
//! 「插件」= agent 的装载单元。内建插件（claude-code / codex / opencode /
//! jishu-self）随 hub 分发，经 [`builtin_plugin_specs`] 工厂清单注入——
//! AgentRegistry::new() 不再硬编码 insert；manifest 插件（需求1 M2）自
//! `~/.jishu-hub/agents/*.toml` 装载。两类插件同一描述符
//! （[`PluginDescriptor`]）、同一启停存储（`plugins.json`）。
//!
//! 命名边界：本模块的 `PluginKind::Builtin`（装载来源）与 trait
//! `AgentManifest::is_builtin()`（核心引擎托管标志，仅 jishu-self）是两个
//! 概念，后者驱动 UI 置顶与任务模式，不得混用。

mod agent_tools;
mod composed;
pub mod market;

// 子模块项经根重导出：外部 `crate::agent::plugin::X` 路径保持拆分前形态
//（原 pub 项经根 pub use 重导出）。allow：部分名字的消费面是
// #[cfg(test)] tests 模块——lib check 时未编译。
#[allow(unused_imports)]
pub use agent_tools::{
    ensure_agent_tool_names_free, load_agent_tools, materialize_agent_tools, AgentToolEntry,
};
#[allow(unused_imports)]
pub use composed::{
    adapt_declarations, clear_pending_confirm_marker, composed_manifest_value,
    composed_pipeline_by_id, composed_plugins_dir, composed_session_manifests,
    composed_session_plugin_specs, delete_composed_plugin, ensure_builtin_composed_manifests,
    is_builtin_composed, materialize_builtin_composed, pending_confirm_extras,
    pending_confirm_list, reject_builtin_session_id_collision, resolve_pipeline_stages,
    save_composed_manifest, validate_composed_guards, PendingAssetInfo, PendingHybridPlugin,
};

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use serde::{Deserialize, Serialize};

use super::traits::AgentPlugin;

/// 插件来源分类。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginKind {
    /// 内建插件：Rust 实现，随 hub 分发（版本 = 应用版本）。
    Builtin,
    /// manifest 智能体插件：TOML 声明，来自 ~/.jishu-hub/agents/。
    Manifest,
    /// 工具插件（v0.8.1 需求7）：CLI 能力单元，kind = "tool" 的 manifest，
    /// 不进 AgentRegistry，经会话 + 菜单注入智能体上下文。
    Tool,
    /// 会话能力插件（v0.9.2 需求1）：前端会话区的可插拔能力（导航列、
    /// 流程全景、HTML 渲染等）。实现编译在前端注册表，此处只登记描述符
    /// （统一管理面 + plugins.json 启停持久化），不进 AgentRegistry。
    Session,
}

/// 一个已装载插件的描述（UI / CLI 插件管理面的数据源）。
#[derive(Debug, Clone, Serialize)]
pub struct PluginDescriptor {
    pub id: String,
    pub display_name: String,
    /// 中文说明（v0.9.3 需求11 补充：插件中心卡片展示）。manifest/tool 取
    /// plugin.toml [info].description；builtin 智能体取内置对照表；session
    /// 插件由前端 i18n 兜底（此处 None）。
    pub description: Option<String>,
    pub kind: PluginKind,
    /// Builtin = 应用版本；Manifest = probe 探测版本（未探测为 None）。
    pub version: Option<String>,
    /// Manifest 插件的来源文件路径；Builtin 为 None。
    pub source_path: Option<String>,
    /// 核心引擎（jishu-self）：不可禁用/删除。
    pub core: bool,
    /// 当前是否装载（false = 用户禁用，registry 无此 agent；数据保留）。
    pub enabled: bool,
    /// 声明了 [mcp] 段（v0.9.0 需求1：hub 聚合 MCP server 的工具来源）。
    pub has_mcp: bool,
    /// 声明了 [panel] 段（v0.9.0 需求8：声明式面板）。
    pub has_panel: bool,
    /// 声明了 [skill] 段（v0.9.0 需求20：skill 分发服务的来源）。
    pub has_skill: bool,
    /// 声明了 [pi_extension] 段（v0.8.1 需求10：自适应/深度形态——前端
    /// 「自定义插件」分类依据之一，v0.9.0 需求19 第三轮）。
    pub has_pi_extension: bool,
    /// [panel] 声明详情（has_panel 时非 None；前端面板 Dialog 数据源）。
    pub panel: Option<PanelDecl>,
    /// 系统插件（v0.9.0 需求1 二期）：hub 随包分发、启动幂等重部署——
    /// 不可卸载/编辑（删了也会回来，编辑会被重部署覆盖），可禁用。
    pub system: bool,
    /// info.icon 声明值（v0.9.0 需求19：前端图标注册表渲染，未知键回退 Bot）。
    pub icon: String,
    /// 组合式插件（v0.9.3 需求13：manifest 装配，可经向导创建/删除）。
    pub composed: bool,
    /// 声明了 [[pipeline.stages]]（v0.9.5 需求1（原需求26）1d：流水线形态
    /// 插件——插件中心独立「流水线」tab，不混入「会话能力」）。
    pub has_pipeline: bool,
    /// 需求14 M4（G10 分类显式化）：清单显式声明的业务分类（八类枚举：
    /// agent/core/session/pipeline/mcp/skill/cli/custom——A 家族 [info].category
    /// / 组合家族 [plugin].category）。None = 未声明，前端按推断链兜底；
    /// 显式声明优先于一切推断（CORE_ENGINE 前端硬编码名单由此退役）。
    pub category: Option<String>,
    /// v0.9.7 需求3（2026-11-14 标签裁决）：[info].form 形态显式声明
    ///（session/sidebar/floating/none）。None = 未声明，前端按挂载位推导。
    pub form: Option<String>,
    /// 随包件的名字与说明的其它语言（v0.10.1 需求1 B4-1）：语言代码 → 文字。
    /// 界面语言对得上就用这里的，对不上用上面的字。第三方件和自己建的件是 None。
    /// 出清单时按 id 从 [`first_party_i18n`] 挂上，构造描述符的地方不用管。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub i18n: Option<BTreeMap<String, LocalizedPluginText>>,
}

/// 一件随包件在某种语言下的名字与说明（v0.10.1 需求1 B4-1）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LocalizedPluginText {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// 随包件的名字与说明的其它语言（按插件 id）。数据在
/// `resources/plugins/first-party-i18n.json`：内置智能体的说明、随包单文件扩展、
/// 核心工具件的中文写在各自的对照表或清单里，英文集中记在那一份文件里。
/// 不给 plugin.toml 加字段——旧版本应用遇到不认识的字段会拒收整张清单。
pub fn first_party_i18n(id: &str) -> Option<BTreeMap<String, LocalizedPluginText>> {
    first_party_i18n_table().get(id).cloned()
}

/// 整张随包件多语言表（单测拿它逐条核对）。
pub(crate) fn first_party_i18n_table(
) -> &'static BTreeMap<String, BTreeMap<String, LocalizedPluginText>> {
    static TABLE: OnceLock<BTreeMap<String, BTreeMap<String, LocalizedPluginText>>> =
        OnceLock::new();
    TABLE.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../resources/plugins/first-party-i18n.json"
        ))
        .expect("first-party-i18n.json must parse")
    })
}

/// 给描述符挂上随包件的其它语言（清单出口处调用；没有登记的件原样返回）。
pub(crate) fn attach_first_party_i18n(descriptor: &mut PluginDescriptor) {
    descriptor.i18n = first_party_i18n(&descriptor.id);
}

/// [panel] 声明的 UI 投影（v0.9.0 需求8）。
#[derive(Debug, Clone, Serialize)]
pub struct PanelDecl {
    pub title: String,
    pub items: Vec<PanelDeclItem>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PanelDeclItem {
    pub label: String,
    pub command: String,
}

/// 插件启停配置（`~/.jishu-hub/plugins.json`，hub state 文件同款模式）。
/// 只记 disabled 集合——默认启用，新增 manifest 插件零配置自动生效。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PluginConfig {
    #[serde(default)]
    pub disabled: Vec<String>,
    #[serde(default)]
    pub updated_at: i64,
}

/// 核心引擎 id 清单（恒装载，禁用请求双层拒绝的依据）。
/// v0.10.0 一页纸批注第 5 条起多一个：`session.command-center`（插件中心里的「任务指挥台」
/// 设置卡）——指挥台是独立顶级区域，不能关，那张卡只放设置、没有开关。
pub const CORE_PLUGIN_IDS: [&str; 2] = [super::JISHU_SELF_AGENT_ID, "session.command-center"];

/// 系统插件 id 清单（v0.9.0 需求1 二期）：hub 随包分发、启动幂等重部署——
/// 卸载/编辑无意义（下次启动即恢复），plugin_remove 拒绝、前端隐藏入口；
/// 可禁用（mcp-resolver 禁用 = MCP 服务总开关，见 mcp_inject）。
pub const SYSTEM_PLUGIN_IDS: [&str; 9] = [
    "mcp-resolver",
    "skill-resolver",
    // v0.9.0 需求22：预置核心引擎指南（jishu CLI / MCP 创建 / Skill 创建）。
    "jishu-cli-guide",
    "mcp-create-tool",
    "skill-create-tool",
    // v0.9.5 需求2：subagent 委派（纯闸门）。
    "jishu-subagent",
    // v0.9.5 需求5：pi 扩展包插件化治理（纯闸门 + packages 注册同步）。
    // （mcp-adapter 已随 pi 1.1.0 原生 MCP 退役移除——需求11）
    "pi-todo",
    "pi-lens",
    // v0.9.5 需求5 T8：Web 搜索/抓取（用户裁决默认安装）。
    "pi-web-access",
];

/// 系统插件判定。
pub fn is_system_plugin(id: &str) -> bool {
    SYSTEM_PLUGIN_IDS.contains(&id)
}

/// v0.9.5 需求5：npm 扩展包 ↔ 插件 id 映射（packages 注册同步的治理面）。
/// `--tools` 白名单只藏工具不卸载扩展（pi-lens 的 tool_result 事件钩子在
/// 「禁用但包仍注册」时依旧运行自动诊断），故启停须同步 settings.json
/// `packages` 数组：禁用 → 摘除该包全部条目（下轮 spawn 生效）；启用 →
/// 确保条目在、版本与实装一致（钉定源取自 jishu_self::pinned_source_for_package；
/// v0.10.0 需求13 起目标跟实装版本走，见 [`pinned_registration`]）。
pub const PI_PACKAGE_PLUGIN_MAP: &[(&str, &str)] = &[
    // v0.9.5 需求11（pi 1.1.0）：mcp-adapter 已退役（pi 原生 MCP client 落地，
    // adapter 的 /mcp 命令压制 builtin:mcp）——映射移除，残留清理见
    // jishu_self::cleanup_retired_adapter。
    ("jishu-subagent", "pi-subagents"),
    ("interactive-qa", "@juicesharp/rpiv-ask-user-question"),
    ("pi-todo", "@juicesharp/rpiv-todo"),
    ("pi-lens", "pi-lens"),
    ("pi-web-access", "pi-web-access"),
];

/// v0.9.8 评审修复轮 R1-0：包名 → 其启停闸门插件 id。内置 pi 扩展包同时
/// 是一个 hub 插件，这个插件的启停态就是「该扩展是否生效」的**源头**——
/// 注册同步（[`sync_pi_packages_with_plugins`]）据此决定保留还是摘除该包
/// 的注册。此前「停用并安装」只改了登记簿和注册表、没改这里，下次同步便
/// 按仍启用把停用的包补了回来。
pub fn pi_package_plugin_id(package_name: &str) -> Option<&'static str> {
    PI_PACKAGE_PLUGIN_MAP
        .iter()
        .find(|(_, pkg)| *pkg == package_name)
        .map(|(id, _)| *id)
}

/// 插件是否已安装（盘面有 manifest）——与注册同步的启用判据同源。
pub(crate) fn plugin_installed(id: &str) -> bool {
    super::manifest::manifest_dir()
        .join(format!("{id}.toml"))
        .is_file()
}

/// `id` 是否为内置 pi 扩展包的启停闸门插件。
pub fn is_pi_package_plugin(id: &str) -> bool {
    PI_PACKAGE_PLUGIN_MAP.iter().any(|(pid, _)| *pid == id)
}

/// packages 条目与包名匹配（`npm:<name>` 精确或 `npm:<name>@<ver>` 前缀）。
fn package_entry_matches(entry: &str, name: &str) -> bool {
    entry == format!("npm:{name}") || entry.starts_with(&format!("npm:{name}@"))
}

/// 启用的内置包在注册表里应有的那一条；没有钉定源的包返回 None（它们的条目
/// 原样保留）。有钉定源的包才归一，目标是**实际装着的那一版**，实装目录读不到
///（没装 / 读不了）才回落钉定版本。
///
/// v0.10.0 需求13（2026-12-06 用户装包反馈）：修前一律归一到钉定版本。内置包手动
/// 更新后（实装 4.5.3、登记 4.5.3），之后任何一次插件启停触发的对齐都把登记改回
/// 4.3.0——登记与实装不一致，检查更新按登记比就永远报「可更新」。条目版本要和实装
/// 一致引擎才不重装，所以目标跟着实装走。
pub(crate) fn pinned_registration(
    name: &str,
    installed: &dyn Fn(&str) -> Option<String>,
) -> Option<String> {
    let pinned = super::jishu_self::JishuSelfAgent::pinned_source_for_package(name)?;
    let version = installed(name)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    Some(match version {
        Some(version) => {
            let name_part = pinned.rsplit_once('@').map_or(pinned, |(head, _)| head);
            format!("{name_part}@{version}")
        }
        None => pinned.to_string(),
    })
}

/// 纯函数：按插件启停计算 packages 数组目标形态（启用 → 归一化为一条与实装
/// 一致的条目——条目版本若与实装不归一会致 pi 判 needsInstall 离线跳过不装载；
/// 禁用 → 摘该包全部条目；其余用户条目原样保留）。`installed` 给出包目录实际
/// 装着的版本，读不到返回 None。
pub fn plan_packages_sync_with(
    existing: &[String],
    enabled_packages: &[(&str, bool)],
    installed: &dyn Fn(&str) -> Option<String>,
) -> Vec<String> {
    let mut out: Vec<String> = existing.to_vec();
    for (name, enabled) in enabled_packages {
        if *enabled {
            if let Some(target) = pinned_registration(name, installed) {
                if !out.iter().any(|v| *v == target) {
                    // 保留无关条目，摘该包旧变体，补目标条目（追加在末尾）。
                    out.retain(|v| !package_entry_matches(v, name));
                    out.push(target);
                }
            }
        } else {
            out.retain(|v| !package_entry_matches(v, name));
        }
    }
    out
}

/// [`plan_packages_sync_with`] 的无实装信息版本（实装目录读不到的口径：回落钉定版本）。
/// 只有测试用：生产路径一律带着实装版本走 [`plan_packages_sync_with`]（经 `planned_packages`）。
#[cfg(test)]
pub fn plan_packages_sync(existing: &[String], enabled_packages: &[(&str, bool)]) -> Vec<String> {
    plan_packages_sync_with(existing, enabled_packages, &|_| None)
}

/// pi-package 插件 → (包名, 启用) 表。评审 P1-7：启用判据 = 不在 disabled
/// 集 **且 manifest toml 存在**——pi-package 形态的市场卸载
/// （market_uninstall）撤 toml 后走 forget_plugin_disabled，disabled 集里
/// 没有它，旧判据（只看 disabled 集）会在下次 sync 时把被卸载的包重新写回
/// settings.json packages（「卸载复活」）。toml 不在 = 未安装 = 按禁用。
/// manifest_dir 参数化便于单测注入虚拟目录（prod 传 manifest_dir()——真值
/// 依赖用户 home，不可在测试直调 sync 全函数）。
fn pi_package_enabled_states(
    manifest_dir: &std::path::Path,
    disabled: &[String],
) -> Vec<(&'static str, bool)> {
    PI_PACKAGE_PLUGIN_MAP
        .iter()
        .map(|(id, name)| {
            let toml_present = manifest_dir.join(format!("{id}.toml")).is_file();
            (*name, toml_present && !disabled.iter().any(|d| d == id))
        })
        .collect()
}

/// packages 注册与插件启停对齐（启动与 rebuild_registry 调用；幂等——
/// 目标态与现状一致则不写盘）。
pub fn sync_pi_packages_with_plugins() {
    let Ok(agent_dir) = super::jishu_self::paths::agent_dir() else {
        return;
    };
    let settings_path = agent_dir.join("settings.json");
    let content = std::fs::read_to_string(&settings_path).unwrap_or_else(|_| "{}".to_string());
    let Ok(mut settings) = serde_json::from_str::<serde_json::Value>(&content) else {
        log::warn!("[plugin] pi settings.json invalid, skip packages sync");
        return;
    };
    if !settings.is_object() {
        return;
    }
    let existing: Vec<String> = settings
        .get("packages")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let next = planned_packages(&existing);
    if next == existing {
        return;
    }
    settings["packages"] =
        serde_json::Value::Array(next.into_iter().map(serde_json::Value::String).collect());
    if let Ok(new_content) = serde_json::to_string_pretty(&settings) {
        // 三轮评审 B3：原子写——pi 进程并发读取 settings.json 不致读到半写
        // 文件（与全仓 atomic_write 惯例对齐）。
        if let Err(e) = crate::util::atomic_write(&settings_path, new_content.as_bytes()) {
            log::warn!("[plugin] pi settings.json 原子写失败: {e}");
        }
    }
}

/// 注册同步的**全部决策**（纯读）：按当前插件启停态与盘面算出注册表应有
/// 的样子。[`sync_pi_packages_with_plugins`] 照此写盘；测试直接调它——
/// 验证的就是生产同步走的那段逻辑（R1-0：停用的内置扩展不在这里补回）。
pub(crate) fn planned_packages(existing: &[String]) -> Vec<String> {
    let disabled = load_plugin_config().disabled;
    let enabled_packages = pi_package_enabled_states(&super::manifest::manifest_dir(), &disabled);
    plan_packages_sync_with(
        existing,
        &enabled_packages,
        &super::jishu_self::installed_package_version,
    )
}

/// MCP 解析器启用态（注入门控，mcp_inject::sync_hub_mcp_entries）：
/// plugins.json disabled 集不含 mcp-resolver 即启用（默认启用——disabled
/// 为 opt-in 存储，全新环境零配置即在位）。
pub fn is_mcp_resolver_enabled() -> bool {
    !load_plugin_config()
        .disabled
        .iter()
        .any(|x| x == "mcp-resolver")
}

/// Skill 解析器启用态（skill 分发总开关，skill_deploy::sync_skill_deployments）。
pub fn is_skill_resolver_enabled() -> bool {
    !load_plugin_config()
        .disabled
        .iter()
        .any(|x| x == "skill-resolver")
}

pub fn plugin_config_path() -> PathBuf {
    super::manifest::hub_home().join("plugins.json")
}

/// 读取启停配置；文件缺失/损坏 → 全启用（= 插件化之前的行为，安全方向）。
pub fn load_plugin_config() -> PluginConfig {
    let Ok(content) = std::fs::read_to_string(plugin_config_path()) else {
        return PluginConfig::default();
    };
    match serde_json::from_str(&content) {
        Ok(config) => config,
        Err(e) => {
            log::warn!(
                "[plugin] invalid plugins.json ({}), falling back to all-enabled",
                e
            );
            PluginConfig::default()
        }
    }
}

/// 写启停配置（写失败 log 降级——下次写或重启时自愈）。
pub fn save_plugin_config(config: &PluginConfig) -> Result<(), String> {
    let path = plugin_config_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let content = serde_json::to_string_pretty(config).map_err(|e| e.to_string())?;
    crate::util::atomic_write(&path, content.as_bytes()).map_err(|e| e.to_string())
}

/// 需求14 测试期修复（T16）：卸载后清理 disabled 引用——remove 旧的
/// set_plugin_enabled(id, true) 在 id 已离开 known 集时静默失败（"Unknown
/// plugin"），plugins.json 残留死键。恒幂等：load→retain≠id→save。
pub fn forget_plugin_disabled(id: &str) {
    let mut config = load_plugin_config();
    let before = config.disabled.len();
    config.disabled.retain(|x| x != id);
    if config.disabled.len() != before {
        config.updated_at = crate::util::now_ms();
        let _ = save_plugin_config(&config);
    }
}

/// 已知插件 id 集合（内置 + 已安装 manifest），启停校验用。
/// 需求25 P2：组合/混合插件（plugins/<id>/plugin.toml，session-composed
/// 形态）被 load_manifests 前置跳过（agent/manifest/mod.rs composed 分流），
/// 但其描述符经 composed_session_plugin_specs 进插件页、启停同走本通道
/// ——不补入则 set_plugin_enabled 对混合 id 恒拒 "Unknown plugin"（CLI
/// add_hybrid 侧曾因此走直写 disabled 兜底），确认卡「启用」链路不通。
fn known_plugin_ids() -> HashSet<String> {
    let mut ids: HashSet<String> = builtin_plugin_specs()
        .iter()
        .map(|(factory, _)| factory().info().id)
        .collect();
    for (id, _name) in builtin_session_plugin_specs() {
        ids.insert(id.to_string());
    }
    let (agents, tools, _errors) = super::manifest::load_manifests(&[]);
    for (file, _path) in agents.into_iter().chain(tools) {
        ids.insert(file.info.id);
    }
    for (id, _manifest) in composed_session_manifests() {
        ids.insert(id);
    }
    // v0.10.0 需求6-B：随包单文件扩展（hub-ext.*）进了插件体系，启停同走本通道。
    ids.extend(crate::extension_deploy::own_bundled_extension_ids().map(str::to_string));
    ids
}

/// v0.9.8 需求15-F5：插件显示名解析（守卫提示人话化——此前直出内部 id
/// 如 session.mermaid-render，用户在卡片上看到的是中文名）。优先级：
/// 内置会话能力清单兜底名 → 市场精选目录标题 → 退回 id 本身。
/// 需求15 深挖轮补充（04-R4）：核心引擎 jishu-self 映射正式产品名。
/// 清单排在最前：核心引擎里的「任务指挥台」卡（`session.command-center`）登记在清单上，
/// 名字用它的——「Jishu Agent」只是 jishu-self 这一个的名字。
fn plugin_display_name(id: &str) -> String {
    if let Some((_, name)) = builtin_session_plugin_specs()
        .iter()
        .find(|(pid, _)| *pid == id)
    {
        return (*name).to_string();
    }
    if CORE_PLUGIN_IDS.contains(&id) {
        return "Jishu Agent".to_string();
    }
    // v0.10.0 需求6-B：随包单文件扩展的登记名。
    if let Some(ext) = crate::extension_deploy::bundled_extension(id) {
        return ext.display_name.to_string();
    }
    if let Some(entry) = market::market_list_curated(None)
        .into_iter()
        .find(|e| e.id == id)
    {
        return entry.title;
    }
    id.to_string()
}

/// 内置会话能力插件清单（v0.9.2 需求1）。
///
/// 前端实现（`src/features/session-kernel/plugins`）按 id 对齐；此处登记
/// 描述符供统一插件管理面展示与启停持久化。**注册纪律**：前端实现未落地
/// 的 id 不登记（插件页不出现无实现的开关）——`session.html-render` 随 M4
/// 增补。任务流程类能力（原 `session.flow` 及其后继的任务看板）已随现有
/// 任务实现清除（v0.10.0），此处不登记。
pub fn builtin_session_plugin_specs() -> &'static [(&'static str, &'static str)] {
    &[
        // (id, display_name)——display_name 为兜底文案，插件页按 id 走 i18n。
        // v0.9.2 M4 首期批次（用户圈定 2026-09-06）
        ("session.mermaid-render", "Mermaid 图表渲染"),
        ("session.export", "会话导出"),
        ("session.usage", "用量成本面板"),
        // v0.9.2 底座增强后拆出
        ("session.search", "消息搜索"),
        // v0.9.2 测试期（sidebar-panel 首个插件）：产物中心——HTML/图片/
        // Markdown/文本全类型预览（agent preview_html 自动预览 + 手动点选
        // 主会话与子节点产物）。
        ("session.artifacts", "产物中心"),
        // v0.9.3 需求3（P1-3）：流式状态挂件——PluginStreamState 首个真实
        // 订阅消费者（SessionDataHub 真订阅链路的验收件）。
        ("session.stream-status", "流式状态挂件"),
        // v0.9.3 需求8：上下文水位环——自 chat-page 内置渲染迁移为插件
        //（composer-trailing 挂载点首插件，ctx 压缩命令面）。
        ("session.context-ring", "上下文水位环"),
        // v0.10.1 需求1 C-3：回合花销——混合插件的样例（hybrid-samples/turn-cost）转正成内置件：
        // 输入区尾部常驻本轮花了多少钱，保温另起一段；数据取用量账本（usage_store）。
        ("session.turn-cost", "回合花销"),
        // v0.9.7 需求12：jishu agent 预连接池——无挂载的「引擎级」会话插件
        //（开关=池总闸、配置面 maxPool=池深）；实现全在 Rust（preconnect.rs），
        // 前端描述符仅承担管理面（开关/配置/详情），mounts 为空。
        ("session.agent-preconnect", "Agent 预连接"),
        // v0.10.0 需求2：步骤会话右缘的任务面板（仅当该会话属于某个任务步骤时出现；
        // 数据取指挥台查询命令）。任务能力一律经插件挂载点进入，内核不含任务分支；
        // 不登记的话插件页的启用集里没有它，面板会被启用过滤摘掉。
        ("session.command-center-step", "任务步骤面板"),
        // v0.10.0 装包后第四轮反馈：主智能体会话里的方案卡片（代码块语言 jishu-plan 的渲染件；
        // 读会话时数据层把落了地的方案换成这种代码块）。同上，不登记会被启用过滤摘掉。
        ("session.command-center-plan-card", "方案卡片"),
        // v0.10.0 公司实测反馈轮装包后第二轮：主智能体给引擎的动作块（代码块语言 jishu-action）在
        // 会话里写成一行「它的决定」。收口批评审 R-B P1-3 从内核渲染组件挪成插件条目，同样要登记。
        ("session.command-center-action-note", "主智能体的决定"),
        // v0.10.3 需求2 批次02 反馈（装包后往来卡露原生 JSON 的根因）：往来卡片（代码块语言
        // jishu-interaction 的渲染件）——批次01 只登记了前端描述符，漏了这里；启用判定与清单
        // 取交集，清单外永不启用，卡片照普通代码块画、JSON 原样露出。登记纪律（前端实现
        // 未落地不登记）满足：前端实现在批次01 已落地。
        ("session.command-center-interaction", "往来卡片"),
        // v0.10.0 公司实测反馈轮第 3 条（需求1）：会话头「对话记忆」入口 + 悬浮窗（记忆库摘要、
        // 本会话钉住的内容、进入记忆菜单；写入后自动弹开）。同样要登记，不然启用过滤会摘掉它。
        ("session.dialog-memory", "对话记忆"),
        // v0.10.0 一页纸批注第 5 条（2026-12-04）：任务指挥台的设置卡——无挂载、不可关（列在
        // CORE_PLUGIN_IDS），只承担插件中心的配置面；设置就是指挥台引擎读的那一份
        //（`command_center/settings.rs`）。不登记的话启用集里没有它，插件页不出这张卡。
        ("session.command-center", "任务指挥台"),
    ]
}

/// 这个 id 是不是内置会话插件。
pub fn is_builtin_session_plugin(id: &str) -> bool {
    builtin_session_plugin_specs()
        .iter()
        .any(|(builtin, _)| *builtin == id)
}

/// 交给前端装配的组合清单（v0.10.1 需求1 C-3「同装去重」，纯函数）：**自制的**组合件和内置会话插件
/// 同 id 时不交出去——与插件清单同一条规矩（`AgentRegistry::new`：内置登记优先保留）。
/// 不滤的话，前端的装载器会把那份同名的代码也装进来：同一个挂件画两遍；
/// 它要是装失败了，还会按 id 把内置的那一份一起停用。
///
/// 随包的组合件（如 `session.mermaid-render`：描述符由组合清单承载、启停登记在内置清单上，
/// 两边同 id 是既有设计）必须照交。第一版没留这个口子，把 mermaid 渲染也滤掉了——
/// 是在真机上数「交给前端几项」时发现的（应当只少 1 项，实际少了 2 项）。
pub fn composed_manifests_for_frontend(
    items: Vec<(String, serde_json::Value)>,
) -> Vec<(String, serde_json::Value)> {
    items
        .into_iter()
        .filter(|(id, _)| is_builtin_composed(id) || !is_builtin_session_plugin(id))
        .collect()
}

/// pi 扩展工具兜底集（v0.9.2 需求7 fail-safe）：清单聚合结果为空时回落，
/// 宁可"关不掉"不可"流程死"（历史教训：闸门清单里缺了某个流程必需的工具，
/// 整个流程停摆）。
/// v0.9.5 需求5：自研 request_user_input / dispatch_subagent /
/// list_subagent_models 下线，兜底集换为等价新集合（ask_user_question /
/// subagent / bg_wait）+ 新纳管包工具（todo / mcp / mcpScript）；lens 可
/// 禁用能力不进兜底。
/// v0.10.0：任务流程的三个工具（lock_requirement / commit_plan /
/// dispatch_to_node）随现有任务实现清除——注册它们的扩展已不存在。
pub const DEFAULT_PI_TOOLS: [&str; 6] = [
    "ask_user_question",
    "subagent",
    "bg_wait",
    "todo",
    "mcp",
    "mcpScript",
];

/// 聚合已启用插件声明的 pi 扩展工具（v0.9.2 需求7 热插拔闸门，纯函数）：
/// 输入 (插件 id, 声明工具) 列表与禁用集，输出保序去重的工具名并集。
pub fn merge_pi_extension_tools(
    declared: &[(String, Vec<String>)],
    disabled: &std::collections::HashSet<String>,
) -> Vec<String> {
    let mut merged: Vec<String> = Vec::new();
    for (id, tools) in declared {
        if disabled.contains(id) {
            continue;
        }
        for tool in tools {
            if !merged.iter().any(|existing| existing == tool) {
                merged.push(tool.clone());
            }
        }
    }
    merged
}

/// 当前应注入 spawn --tools 白名单的 pi 扩展工具（fs 包装）：读插件禁用集
/// 与已装载 manifest 的 [pi_extension].tools 声明聚合；结果为空时兜底
/// DEFAULT_PI_TOOLS。每次 spawn 调用（文件 IO 轻，PiRpc 每会话一次）。
pub fn enabled_pi_extension_tools() -> Vec<String> {
    let disabled: std::collections::HashSet<String> =
        load_plugin_config().disabled.iter().cloned().collect();
    let (_agents, tools, _errors) = super::manifest::load_manifests(&[]);
    let declared: Vec<(String, Vec<String>)> = tools
        .iter()
        .map(|(file, _path)| {
            (
                file.info.id.clone(),
                file.pi_extension
                    .as_ref()
                    .map(|section| section.tools.clone())
                    .unwrap_or_default(),
            )
        })
        .collect();
    let merged = merge_pi_extension_tools(&declared, &disabled);
    if merged.is_empty() {
        return DEFAULT_PI_TOOLS.iter().map(|s| s.to_string()).collect();
    }
    merged
}

// 组合插件族（内置清单/落盘/导入/流水线/确认信箱）与 agent-tool 物化族
// 已于三轮评审拆出至 plugin/{composed,agent_tools}.rs（零逻辑纯移动）。
/// 会话能力插件描述符（纯函数，可测）：不进 AgentRegistry（无 agent 实现），
/// 启停与 agent/tool 插件共用 plugins.json 禁用集合。
pub fn session_plugin_descriptors(disabled: &HashSet<String>) -> Vec<PluginDescriptor> {
    builtin_session_plugin_specs()
        .iter()
        .map(|(id, display_name)| PluginDescriptor {
            id: id.to_string(),
            display_name: display_name.to_string(),
            description: None,
            kind: PluginKind::Session,
            version: Some(env!("CARGO_PKG_VERSION").to_string()),
            source_path: None,
            // 核心件（任务指挥台的设置卡）没有开关、不可禁用——手工写进禁用集也不算关（双保险，
            // 同内置智能体）；其余会话插件看禁用集。
            core: CORE_PLUGIN_IDS.contains(id),
            enabled: CORE_PLUGIN_IDS.contains(id) || !disabled.contains(*id),
            has_mcp: false,
            has_panel: false,
            has_skill: false,
            has_pi_extension: false,
            panel: None,
            system: false,
            icon: String::new(),
            composed: false,
            has_pipeline: false,
            category: None,
            form: None,
            i18n: None,
        })
        .collect()
}

/// v0.10.0 需求6-B：随包单文件扩展的描述符（纯函数，可测）——插件中心里给它们
/// 一张带开关的卡。按「工具插件 + 系统件 + 核心引擎类目」登记：不可卸载 / 编辑
/// （随包分发），可禁用。html-preview 复用已有插件 id，不在这里重复出卡。
pub fn bundled_extension_descriptors(disabled: &HashSet<String>) -> Vec<PluginDescriptor> {
    crate::extension_deploy::own_bundled_extension_ids()
        .filter_map(crate::extension_deploy::bundled_extension)
        .map(|ext| PluginDescriptor {
            id: ext.id.to_string(),
            display_name: ext.display_name.to_string(),
            description: Some(ext.description.to_string()),
            kind: PluginKind::Tool,
            version: Some(env!("CARGO_PKG_VERSION").to_string()),
            source_path: None,
            core: false,
            enabled: !disabled.contains(ext.id),
            has_mcp: false,
            has_panel: false,
            has_skill: false,
            has_pi_extension: true,
            panel: None,
            system: true,
            icon: "terminal".to_string(),
            composed: false,
            has_pipeline: false,
            category: Some("core".to_string()),
            form: None,
            i18n: None,
        })
        .collect()
}

/// 设置插件启停并落盘。core 插件拒绝；未知 id 拒绝（配置漂移防写入）。
/// v0.9.7 需求3 C3.3 曾拒绝禁用 curated `required` 件（默认安装 19 件）。
/// v0.10.0 需求6-B 放开：用户原话「扩展支持关闭，尤其是内置的扩展，现在只能开着，
/// 没法关闭」——现在只有核心引擎（jishu-self）不可关；默认安装集里的件和随包的
/// 单文件扩展都能关，风险提示放在界面上（关闭前确认），这里不再拦。
pub fn set_plugin_enabled(id: &str, enabled: bool) -> Result<PluginConfig, String> {
    if CORE_PLUGIN_IDS.contains(&id) {
        return Err(format!(
            "插件「{}」是核心引擎，不可禁用",
            plugin_display_name(id)
        ));
    }
    let known = known_plugin_ids();
    if !known.contains(id) {
        return Err(format!("Unknown plugin: {id}"));
    }
    // v0.9.7 第三轮评审修复 P1-2：启用链补组合守卫——安装/保存链的
    // validate_composed_guards 只对「当时已启用集」校验，启用本身不复查：
    // 装 A（默认禁用不占语言位）→ 装 B（A 未启用放行）→ 先后启用可让
    // 同语言双插件并存，接管静默拼运气。启用即占语言位/菜单位/工具名，
    // 与保存同纪律（fail loud 指认先装者）。GUI 确认卡/开关与 CLI enable
    // 均经本函数收口；禁用方向不占资源，无需守卫。
    if enabled {
        if let Some(value) = composed_manifest_value(id) {
            validate_composed_guards(id, &value)?;
        }
        // v0.9.8 评审修复轮 R1-0：启用即占工具名——被冲突替代而停用的内置
        // 扩展，替代者还在时不得启用（两个工具撞名的包同时装载 = 引擎启动
        // 即退出）。与上方组合守卫同一纪律：启用时复查冲突，fail loud。
        ensure_not_replaced_by_conflict(id)?;
    }
    apply_plugin_enabled(id, enabled)
}

/// 写插件启停态并落盘（入口守卫通过后的共同落点）。
///
/// 内置 pi 扩展包的「停用/恢复」也写这里（经登记簿级联，见
/// `extensions_db::cascade_disable`）——那是决定注册表内容的源头。该场景
/// 是用户在确认卡上明确选择的冲突处置，不受「默认安装集不可禁用」约束，
/// 故不经入口守卫；登记簿此时已是停用/启用态，事实与闸门一致。
pub(crate) fn apply_plugin_enabled(id: &str, enabled: bool) -> Result<PluginConfig, String> {
    let mut config = load_plugin_config();
    if enabled {
        config.disabled.retain(|x| x != id);
    } else if !config.disabled.iter().any(|x| x == id) {
        config.disabled.push(id.to_string());
    }
    config.updated_at = crate::util::now_ms();
    save_plugin_config(&config)?;
    // v0.9.5 需求1 6b/6c：启停联动——agent-tool 物化清单即时刷新
    //（plugin-invoke 扩展下次读取即新集；运行中 agent 会话的工具集在
    // 下次会话启动时对齐——验收 6-3 语义）。
    materialize_agent_tools();
    Ok(config)
}

/// 启用冲突守卫（v0.9.8 评审修复轮 R1-0）：启用一个内置 pi 扩展包插件
/// 之前，核对它在扩展登记簿里的冲突替代关系。
///
/// - 被替代而停用、**替代者仍在 pi 注册表** → 拒绝。启用它 = 让两个工具
///   撞名的包同时注册，下次引擎启动即退出（全线对话失败）。错误指明解除
///   办法：卸载替代者（卸载时自动恢复本扩展）。
/// - 被替代但替代者已不在注册表 → 这段替代关系事实上已解除：清掉登记簿
///   里的过期关系（回到启用态、级联恢复其适配件），照常启用。
pub(crate) fn ensure_not_replaced_by_conflict(id: &str) -> Result<(), String> {
    let Some(package) = PI_PACKAGE_PLUGIN_MAP
        .iter()
        .find(|(pid, _)| *pid == id)
        .map(|(_, pkg)| *pkg)
    else {
        return Ok(());
    };
    let pkg_key = format!("npm:{package}");
    let entry = crate::agent::extensions_db::disabled_entry_by_pkg(&pkg_key).map_err(|e| {
        format!(
            "无法核对「{}」的冲突替代关系，暂不能启用：{e}",
            plugin_display_name(id)
        )
    })?;
    let Some(entry) = entry else {
        return Ok(());
    };
    let key_of = |source: &str| {
        crate::agent::extensions_db::pkg_key_of(source).unwrap_or_else(|| source.to_string())
    };
    let replacer_key = key_of(&entry.replaced_by);
    let replacer_live = crate::agent::jishu_self::pi_registry::registered_packages()
        .iter()
        .any(|source| key_of(source) == replacer_key);
    if replacer_live {
        let replacer = crate::agent::extensions_db::display_of_pkg(&replacer_key)
            .unwrap_or_else(|| replacer_key.trim_start_matches("npm:").to_string());
        return Err(format!(
            "插件「{}」已被「{replacer}」替代而停用，两者同时启用会因工具重名无法启动。如需启用，请先在扩展生态中卸载「{replacer}」",
            plugin_display_name(id)
        ));
    }
    crate::agent::extensions_db::set_extension_active(&pkg_key)?;
    Ok(())
}

/// id 冲突检查（内置 + agents/ + plugins/ 全量已装）。GUI/CLI 各安装通道
/// 共用（v0.9.4 需求3 从 install_manifest_file 提出）。
pub fn ensure_plugin_id_free(id: &str) -> Result<(), String> {
    let builtin_ids: Vec<String> = builtin_plugin_specs()
        .iter()
        .map(|(factory, _)| factory().info().id)
        .collect();
    let (installed_agents, installed_tools, _errors) =
        super::manifest::load_manifests(&builtin_ids);
    if builtin_ids.iter().any(|b| b == id)
        || installed_agents
            .iter()
            .chain(installed_tools.iter())
            .any(|(f, _)| f.info.id == id)
    {
        return Err(format!(
            "agent id {:?} conflicts with a builtin or already-installed plugin",
            id
        ));
    }
    Ok(())
}

/// v0.9.4 需求3：以「文件夹形式」安装 skill 插件——目录形式插件
/// `plugins/<id>/plugin.toml` + `skills/<skill_name>/`（整目录复制自
/// skill_src，SKILL.md 以表单渲染内容覆写）。skill 发现与分发走既有
/// 目录形式源链路（文件即权威，附属文件镜像同步到各 agent）。
/// 校验由调用方先行完成；skill_name 必须是纯目录名（防路径逃逸）。
pub fn install_skill_folder_plugin(
    file: &super::manifest::schema::AgentManifestFile,
    content_toml: &str,
    skill_src: &std::path::Path,
    skill_name: &str,
    skill_md_content: &str,
) -> Result<(String, PathBuf), String> {
    if skill_name.is_empty()
        || skill_name.contains('/')
        || skill_name.contains('\\')
        || skill_name.contains("..")
    {
        return Err("skill name must be a plain directory name".to_string());
    }
    if !skill_src.join("SKILL.md").is_file() {
        return Err(format!(
            "source skill folder has no SKILL.md: {}",
            skill_src.display()
        ));
    }
    ensure_plugin_id_free(&file.info.id)?;
    let plugin_root = super::manifest::hub_home()
        .join("plugins")
        .join(&file.info.id);
    std::fs::create_dir_all(&plugin_root).map_err(|e| e.to_string())?;
    let toml_path = plugin_root.join("plugin.toml");
    if toml_path.exists() {
        return Err(format!(
            "target file already exists: {} (remove it first)",
            toml_path.display()
        ));
    }
    crate::util::atomic_write(&toml_path, content_toml.as_bytes()).map_err(|e| e.to_string())?;

    // skills/<name>/ 整目录复制（跳过根 SKILL.md，随后以表单渲染覆写）。
    let skill_dst = plugin_root.join("skills").join(skill_name);
    copy_skill_tree(skill_src, &skill_dst)?;
    crate::util::atomic_write(&skill_dst.join("SKILL.md"), skill_md_content.as_bytes())
        .map_err(|e| e.to_string())?;
    log::info!(
        "[plugin] installed skill folder plugin {} -> {} (skill: {})",
        file.info.id,
        plugin_root.display(),
        skill_name
    );
    Ok((file.info.id.clone(), toml_path))
}

/// 递归复制目录（覆盖式；v0.9.4 需求3，junction 处理对齐
/// agent_install::copy_dir_recursive）。
fn copy_skill_tree(src: &std::path::Path, dst: &std::path::Path) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in std::fs::read_dir(src).map_err(|e| e.to_string())?.flatten() {
        let s = entry.path();
        let d = dst.join(entry.file_name());
        if std::fs::metadata(&s).map(|m| m.is_dir()).unwrap_or(false) {
            copy_skill_tree(&s, &d)?;
        } else {
            std::fs::copy(&s, &d)
                .map_err(|e| format!("copy {} -> {}: {e}", s.display(), d.display()))?;
        }
    }
    Ok(())
}

/// 安装一个 manifest 插件：id 冲突检查（内置 + 已安装）→ 写入 agents 目录。
/// 校验（schema/validate）由调用方先行完成——CLI `plugins add`（原始 TOML
/// 内容）与 GUI `plugin_create`（表单 JSON → 后端生成 TOML）共用此落盘通道。
/// 返回 (插件 id, 写入路径)。
pub fn install_manifest_file(
    file: &super::manifest::schema::AgentManifestFile,
    content_toml: &str,
) -> Result<(String, PathBuf), String> {
    ensure_plugin_id_free(&file.info.id)?;
    let target = super::manifest::manifest_dir().join(format!("{}.toml", file.info.id));
    if target.exists() {
        return Err(format!(
            "target file already exists: {} (remove it first)",
            target.display()
        ));
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    // M6：原子写（与 plugin_update 一致）——修前裸 fs::write 半写文件可被
    // 装载管线读到。
    crate::util::atomic_write(&target, content_toml.as_bytes()).map_err(|e| e.to_string())?;
    log::info!(
        "[plugin] installed manifest plugin {} → {}",
        file.info.id,
        target.display()
    );
    Ok((file.info.id.clone(), target))
}

/// 内建插件工厂：`(工厂, 是否核心引擎)`。装载顺序稳定 = 插件化之前的
/// insert 顺序（claude-code → codex → opencode → jishu-self）。
pub type PluginFactory = fn() -> Box<dyn AgentPlugin + Send + Sync>;

/// 内建自适应插件清单（v0.8.1 需求10）：hub 内嵌 TOML（含 [pi_extension]
/// 与 [tool] 双段），启动时部署到 ~/.jishu-hub/agents/ 与 pi extensions 目录。
/// 这些是 hub 分发的能力插件——与用户自建 manifest 同一装载管线，但不可卸载。
/// （任务流程的两个能力插件——需求讨论 / 流程规划——已随现有任务实现
/// 清除，回收见 `RETIRED_BUILTIN_PLUGINS`。）
pub fn builtin_adaptive_plugins() -> Vec<(&'static str, &'static str)> {
    vec![
        // v0.9.2 需求7：交互问答纯闸门插件（v0.9.5 需求5 改治 npm 包
        // rpiv-ask-user-question 的 ask_user_question，热插拔）。
        (
            "interactive-qa",
            include_str!("../../resources/plugins/interactive-qa/plugin.toml"),
        ),
        // v0.9.2 测试期：HTML 页面预览纯闸门插件（治理 preview_html，热插拔；
        // 工具由全局部署的 extensions/html-preview.ts 注册）。
        (
            "html-preview",
            include_str!("../../resources/plugins/html-preview/plugin.toml"),
        ),
        // v0.9.5 需求2→需求5：subagent 委派纯闸门插件——自研 jishu-subagent.ts
        // 已下线，现治理 npm 包 pi-subagents 的 subagent/bg_wait（热插拔）。
        (
            "jishu-subagent",
            include_str!("../../resources/plugins/jishu-subagent/plugin.toml"),
        ),
        // v0.9.5 需求5：npm 扩展包插件化治理——pi-todo、pi-lens。
        // （mcp-adapter 条目已随 pi 1.1.0 原生 MCP 退役移除——需求11）
        (
            "pi-todo",
            include_str!("../../resources/plugins/pi-todo/plugin.toml"),
        ),
        (
            "pi-lens",
            include_str!("../../resources/plugins/pi-lens/plugin.toml"),
        ),
        // v0.9.5 需求5 T8：Web 搜索/抓取纯闸门插件（web_enable 装载器 +
        // 激活后 4 件 web 工具全量白名单）。
        (
            "pi-web-access",
            include_str!("../../resources/plugins/pi-web-access/plugin.toml"),
        ),
        // v0.9.0 需求22：预置核心引擎指南插件（[skill] 声明——经 Skill 解析器
        // 分发到 agent skill 目录，agent 原生发现；内容 = 给 agent 的操作指南）。
        (
            "jishu-cli-guide",
            include_str!("../../resources/plugins/jishu-cli-guide/plugin.toml"),
        ),
        (
            "mcp-create-tool",
            include_str!("../../resources/plugins/mcp-create-tool/plugin.toml"),
        ),
        (
            "skill-create-tool",
            include_str!("../../resources/plugins/skill-create-tool/plugin.toml"),
        ),
    ]
}

/// MCP 解析器系统插件（v0.9.0 需求1 二期）：聚合 server（jishu-cli mcp
/// serve）的管理面实体——默认安装+启用、可禁用（= MCP 服务总开关）、
/// 不可卸载。panel-only（无 [tool]/[mcp]——[mcp] 会自指）：面板命令在部署
/// 时烘焙 jishu-cli 绝对路径（TOML 转义由 toml::Value 承担；路径变化时
/// 内容比较不齐即重写）。与 task-* 静态内嵌不同，本 manifest 为生成式。
pub fn resolver_plugin_toml() -> String {
    let cli = crate::agent::jishu_self::resolve_jishu_cli_binary()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| "jishu-cli".to_string());
    let command = format!("\"{cli}\" mcp status");
    format!(
        "schema = 1\n\
         kind = \"tool\"\n\
         \n\
         [info]\n\
         id = \"mcp-resolver\"\n\
         display_name = \"MCP 解析器\"\n\
         icon = \"blocks\"\n\
         category = \"core\"\n\
         \n\
         [panel]\n\
         title = \"MCP 服务状态\"\n\
         \n\
         [[panel.items]]\n\
         label = \"聚合服务与插件清单\"\n\
         command = {}\n",
        toml::Value::String(command)
    )
}

/// Skill 解析器系统插件（v0.9.0 需求20）：skill 分发服务的管理面实体——
/// 默认安装+启用、可禁用（= 分发总开关）、不可卸载；面板命令烘焙 CLI 路径
///（与 mcp-resolver 同构）。
pub fn skill_resolver_plugin_toml() -> String {
    let cli = crate::agent::jishu_self::resolve_jishu_cli_binary()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| "jishu-cli".to_string());
    let command = format!("\"{cli}\" skill status");
    format!(
        "schema = 1
         kind = \"tool\"
         
         [info]
         id = \"skill-resolver\"
         display_name = \"Skill 解析器\"
         icon = \"sparkles\"
         category = \"core\"

         [panel]
         title = \"Skill 服务状态\"
         
         [[panel.items]]
         label = \"分发目标与 skill 清单\"
         command = {}
",
        toml::Value::String(command)
    )
}

/// 退役内建插件 id 清单（幂等回收用）。
/// - v0.9.5 需求11：mcp-adapter——pi 1.1.0 原生 MCP client 落地，adapter
///   桥接层退役（D0 开源优先）。
/// - v0.10.0：task-requirements / task-plan——原任务流程的需求讨论 / 流程
///   规划两个能力插件，随现有任务实现清除；它们曾是市场推荐件，用户机器
///   上可能已物化成 toml。
const RETIRED_BUILTIN_PLUGINS: &[&str] = &["mcp-adapter", "task-requirements", "task-plan"];

/// 部署内建自适应插件与 MCP 解析器（幂等——文件已存在且内容一致则跳过）。
/// 仅写 manifest TOML 到 agents 目录（与用户自建走同一装载管线）；
/// pi 扩展入口文件由 pi_deploy 部署管线与 extension_deploy 的随包单文件
/// 扩展通道管理，本函数不碰。
pub fn ensure_builtin_adaptive_plugins() {
    let dir = super::manifest::manifest_dir();
    let _ = std::fs::create_dir_all(&dir);
    // v0.9.5 需求11：退役内建插件回收——清单移除后已部署侧的 toml 残留
    // 会以用户插件形态继续装载（闸门指向不存在的 adapter 工具），逐个清理。
    for retired in RETIRED_BUILTIN_PLUGINS {
        let target = dir.join(format!("{retired}.toml"));
        if target.exists() {
            match std::fs::remove_file(&target) {
                Ok(()) => log::info!("[plugin] retired builtin plugin removed: {retired}"),
                Err(e) => log::warn!("[plugin] cannot remove retired builtin {retired}: {e}"),
            }
        }
    }
    let statics = builtin_adaptive_plugins();
    // v0.9.7 需求3 C3.4：只物化 curated required 集（agents/pi-package 形态）。
    // 非必需件（pi-lens 等推荐件）默认不落盘
    // = 不在 plugin_list = 市场可见可装；已物化的不覆盖（尊重改造）。
    let required_ids = market::required_agent_ids();
    let required_pi = market::required_pi_package_ids();
    for (id, toml) in statics
        .into_iter()
        .map(|(id, t)| (id.to_string(), t.to_string()))
        .chain(std::iter::once((
            "mcp-resolver".to_string(),
            resolver_plugin_toml(),
        )))
        .chain(std::iter::once((
            "skill-resolver".to_string(),
            skill_resolver_plugin_toml(),
        )))
    {
        let is_required = required_ids.contains(&id.as_str())
            || required_pi.contains(&id.as_str())
            || id == "mcp-resolver"
            || id == "skill-resolver";
        let target = dir.join(format!("{id}.toml"));
        if !is_required {
            // 非必需且未物化 → 跳过；已物化 → 原样保留（不覆盖不删除）。
            continue;
        }
        let needs_write = match std::fs::read_to_string(&target) {
            Ok(existing) => existing != toml,
            Err(_) => true,
        };
        if needs_write {
            // 评审 P2：required 自愈改原子写（与全仓 atomic_write 惯例对齐，
            // pi 进程并发读取不致读到半写 manifest）。
            if let Err(e) = crate::util::atomic_write(&target, toml.as_bytes()) {
                log::warn!("[plugin] cannot deploy builtin system plugin {id}: {e}");
            }
        }
    }
}

pub fn builtin_plugin_specs() -> Vec<(PluginFactory, bool)> {
    vec![
        (
            || Box::new(super::ClaudeCodeAgent::new()) as Box<dyn AgentPlugin + Send + Sync>,
            false,
        ),
        (
            || {
                Box::new(super::adapters::codex::CodexAdapter::new())
                    as Box<dyn AgentPlugin + Send + Sync>
            },
            false,
        ),
        (
            || {
                Box::new(super::adapters::opencode::OpencodeAdapter::new())
                    as Box<dyn AgentPlugin + Send + Sync>
            },
            false,
        ),
        (
            || {
                Box::new(super::jishu_self::JishuSelfAgent::new())
                    as Box<dyn AgentPlugin + Send + Sync>
            },
            true,
        ),
    ]
}

/// 内置智能体的中文说明（AgentInfo 无 description 字段，此处单点对照；
/// 未列出的 id（测试 fake 等）回退 None）。
fn builtin_agent_description(id: &str) -> Option<String> {
    Some(
        match id {
            "jishu-self" => {
                "内置智能体（内嵌 Pi 引擎，机枢 agent 本体，可作为任务指挥台的分派者或执行者）"
            }
            "claude-code" => "Claude Code 接入适配器（经 ACP 通道驱动官方 CLI）",
            "codex" => "Codex 接入适配器（经 app-server 协议驱动官方 CLI）",
            "opencode" => "OpenCode 接入适配器（第三方开源编码智能体）",
            _ => return None,
        }
        .to_string(),
    )
}

/// 装配核心（纯函数，可测）：内建插件 + manifest 插件 + 禁用集合 →
/// (agents 表, 插件描述符列表)。无禁用输入时产出与插件化之前的
/// 硬编码装载逐项等价（行为不变的实现保证）。
pub fn assemble(
    builtins: Vec<(Box<dyn AgentPlugin + Send + Sync>, bool)>,
    manifests: Vec<(Arc<super::manifest::schema::AgentManifestFile>, PathBuf)>,
    disabled: &HashSet<String>,
) -> (
    HashMap<String, Box<dyn AgentPlugin + Send + Sync>>,
    Vec<PluginDescriptor>,
) {
    let mut agents: HashMap<String, Box<dyn AgentPlugin + Send + Sync>> = HashMap::new();
    let mut plugins = Vec::new();

    for (plugin, core) in builtins {
        let info = plugin.info();
        let id = info.id.clone();
        // core 恒装载（装配层挡一次，手工改配置文件也无效——双保险）。
        let enabled = core || !disabled.contains(&id);
        if enabled {
            agents.insert(id.clone(), plugin);
        }
        plugins.push(PluginDescriptor {
            id: id.clone(),
            display_name: info.display_name,
            description: builtin_agent_description(&id),
            kind: PluginKind::Builtin,
            version: Some(env!("CARGO_PKG_VERSION").to_string()),
            source_path: None,
            core,
            enabled,
            has_mcp: false,
            has_panel: false,
            has_skill: false,
            has_pi_extension: false,
            panel: None,
            system: false,
            icon: info.icon.clone(),
            composed: false,
            has_pipeline: false,
            category: None,
            form: None,
            i18n: None,
        });
    }

    for (file, path) in manifests {
        let id = file.info.id.clone();
        let enabled = !disabled.contains(&id);
        if enabled {
            // {plugin_dir} 展开源——仅目录形态
            //（plugins/<id>/plugin.toml）派生插件目录（agents/ 单文件形态
            // 无目录语义）；从清单落点派生，不接受清单自报路径。
            let plugin_dir = (|| {
                let dir = path.parent()?;
                let is_dir_form = path.file_name()?.to_string_lossy() == "plugin.toml"
                    && dir.file_name()?.to_string_lossy() == id;
                if is_dir_form {
                    Some(dir.to_path_buf())
                } else {
                    None
                }
            })();
            agents.insert(
                id.clone(),
                Box::new(super::manifest::agent::ManifestAgent::new_with_dir(
                    file.clone(),
                    plugin_dir,
                )),
            );
        }
        plugins.push(PluginDescriptor {
            id: id.clone(),
            display_name: file.info.display_name.clone(),
            // 需求14 测试期补（T12）：[info].description 透出（此前恒 None）。
            description: file.info.description.clone(),
            kind: PluginKind::Manifest,
            // 版本在 AgentRegistry::list_plugins 里经 health_cache 回填
            //（assemble 不做 IO）。
            version: None,
            source_path: Some(path.to_string_lossy().to_string()),
            core: false,
            enabled,
            has_mcp: false,
            has_panel: false,
            has_skill: false,
            has_pi_extension: false,
            panel: None,
            system: false,
            icon: file.info.icon.clone(),
            composed: false,
            has_pipeline: false,
            category: file.info.category.clone(),
            form: file.info.form.clone(),
            i18n: None,
        });
    }

    (agents, plugins)
}

/// 工具/能力插件的中文说明来源：[tool].description（注入用完整描述，取
/// 首句前的主句——通常本身即一句说明）优先，[skill]/[[skill]] 声明描述次之，
/// [info].description 再次（评审 P2-15：skillhub 生成的目录形式 manifest
/// 只带 [info].description，无 [tool]/[skill]——此前该形态说明恒空、回退
/// 到 SKILL.md frontmatter 时曾把块标量记号「|-」当值显示）。
fn manifest_plugin_description(file: &super::manifest::schema::AgentManifestFile) -> String {
    if let Some(tool) = file.tool.as_ref() {
        let first_sentence = tool
            .description
            .split(['。', '\n'])
            .find(|s| !s.trim().is_empty())
            .unwrap_or(&tool.description);
        return first_sentence.trim().to_string();
    }
    if let Some(skill) = file.skill.as_ref() {
        if let Some((_name, description, _body)) = skill.entries().into_iter().next() {
            return description.to_string();
        }
    }
    if let Some(info_desc) = file.info.description.as_deref() {
        let trimmed = info_desc.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    String::new()
}

/// 工具插件 → 描述符（plugin_list 合并渲染用）。
pub fn tool_descriptor(plugin: &super::tool_plugin::ToolPlugin) -> PluginDescriptor {
    // v0.9.4 需求3：目录形式 skill 插件（plugins/<id>/skills/<name>/）无
    // [skill] 段——描述回退取首个 SKILL.md frontmatter，has_skill 以目录
    // 源存在为准（插件中心 skill 分类与状态展示不受影响）。
    let dir_root = plugin.source_path.parent().filter(|p| {
        p.file_name()
            .is_some_and(|n| n == plugin.file.info.id.as_str())
    });
    let dir_skills =
        dir_root.map(|r| crate::agent::skill_deploy::dir_source_skills(r, &plugin.file.info.id));
    let mut description = manifest_plugin_description(&plugin.file);
    if description.is_empty() {
        if let Some(first) = dir_skills.as_ref().and_then(|v| v.first()) {
            description = first.description.clone();
        }
    }
    PluginDescriptor {
        id: plugin.file.info.id.clone(),
        display_name: plugin.file.info.display_name.clone(),
        description: Some(description),
        kind: PluginKind::Tool,
        version: None,
        source_path: Some(plugin.source_path.to_string_lossy().to_string()),
        core: false,
        enabled: plugin.enabled,
        has_mcp: plugin.file.mcp.is_some(),
        has_panel: plugin.file.panel.is_some(),
        has_skill: plugin.file.skill.is_some()
            || dir_skills.as_ref().is_some_and(|v| !v.is_empty()),
        has_pi_extension: plugin.file.pi_extension.is_some(),
        panel: plugin.file.panel.as_ref().map(|p| PanelDecl {
            title: p.title.clone(),
            items: p
                .items
                .iter()
                .map(|i| PanelDeclItem {
                    label: i.label.clone(),
                    command: i.command.clone(),
                })
                .collect(),
        }),
        system: is_system_plugin(&plugin.file.info.id),
        icon: plugin.file.info.icon.clone(),
        composed: false,
        has_pipeline: false,
        category: plugin.file.info.category.clone(),
        form: plugin.file.info.form.clone(),
        i18n: first_party_i18n(&plugin.file.info.id),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// v0.9.7 需求2 砍除#8：phase.* 模板段退役——引用即报错；纯自定义段
    /// 正常展开（key 缺省 stage-N、声明覆盖 gate）。
    #[test]
    fn resolve_pipeline_stages_custom_shape_and_retired_template() {
        let manifest: serde_json::Value = toml::from_str(
            r#"
            [plugin]
            id = "session.video-maker"
            name = "视频生成助手"
            kind = "session-composed"

            [[pipeline.stages]]
            template = "phase.discuss"

            [[pipeline.stages]]
            name = "分镜设计"
            prompt = "依据需求文档产出分镜表。"

            [[pipeline.stages]]
            name = "视频生成"
            prompt = "渲染合成。"
            gate = "confirm"
            "#,
        )
        .unwrap();
        let err = resolve_pipeline_stages(&manifest).unwrap_err();
        assert!(err.contains("已退役的阶段模板"), "{err}");

        let custom_only: serde_json::Value = toml::from_str(
            r#"
            [plugin]
            id = "session.video-maker"
            name = "视频生成助手"
            kind = "session-composed"

            [[pipeline.stages]]
            name = "分镜设计"
            prompt = "依据需求文档产出分镜表。"

            [[pipeline.stages]]
            name = "视频生成"
            prompt = "渲染合成。"
            gate = "confirm"
            "#,
        )
        .unwrap();
        let stages = resolve_pipeline_stages(&custom_only).unwrap();
        assert_eq!(stages.len(), 2);
        let first = &stages[0];
        assert_eq!(first["key"], "stage-1");
        assert_eq!(first["name"], "分镜设计");
        assert_eq!(first["prompt"], "依据需求文档产出分镜表。");
        assert_eq!(first["gate"], "none");
        assert_eq!(first["tools"].as_array().unwrap().len(), 0);
        assert_eq!(stages[1]["gate"], "confirm");
    }

    #[test]
    fn resolve_pipeline_stages_rejects_missing_or_unknown_template() {
        let no_pipeline: serde_json::Value = serde_json::json!({ "plugin": { "id": "x" } });
        assert!(resolve_pipeline_stages(&no_pipeline).is_err());
        let retired: serde_json::Value = serde_json::json!({
            "pipeline": { "stages": [ { "template": "phase.discuss" } ] }
        });
        let err = resolve_pipeline_stages(&retired).unwrap_err();
        assert!(err.contains("已退役"));
        let empty: serde_json::Value = serde_json::json!({ "pipeline": { "stages": [] } });
        assert!(resolve_pipeline_stages(&empty).is_err());
    }

    // assemble 用假插件测形状与过滤（真 adapter 的行为等价由既有 registry
    // 测试锁定）；plugins.json 读写经 JISHU_HUB_HOME + tempdir 隔离。

    struct FakeAgent {
        id: &'static str,
        name: &'static str,
    }
    impl super::super::traits::AgentManifest for FakeAgent {
        fn info(&self) -> super::super::AgentInfo {
            super::super::AgentInfo {
                id: self.id.to_string(),
                display_name: self.name.to_string(),
                version: "?".to_string(),
                icon: "bot".to_string(),
                logo_path: None,
                enabled: true,
            }
        }
    }
    impl super::super::traits::TransportAdapter for FakeAgent {
        fn transport_surface(&self) -> super::super::TransportSurface {
            super::super::TransportSurface::Cli
        }
        fn build_chat_command(&self, _args: super::super::ChatRequest) -> tokio::process::Command {
            tokio::process::Command::new("fake")
        }
    }
    impl super::super::traits::ConfigAdapter for FakeAgent {
        fn load_config(&self) -> Result<serde_json::Value, String> {
            Ok(serde_json::json!({}))
        }
        fn save_config(&self, _: &serde_json::Value) -> Result<(), String> {
            Ok(())
        }
    }
    impl super::super::traits::SessionAdapter for FakeAgent {
        fn list_sessions(&self, _: &str) -> Result<Vec<crate::session::Session>, String> {
            Ok(vec![])
        }
        fn get_session_messages(
            &self,
            _: &str,
            _: &str,
        ) -> Result<Vec<crate::session::Message>, String> {
            Ok(vec![])
        }
    }
    impl super::super::traits::TerminalAdapter for FakeAgent {
        fn open_in_terminal(
            &self,
            _: &str,
            _: Option<&str>,
        ) -> Result<u32, Box<dyn std::error::Error>> {
            unimplemented!()
        }
        fn open_in_terminal_with_command(
            &self,
            _: &str,
            _: &str,
        ) -> Result<u32, Box<dyn std::error::Error>> {
            unimplemented!()
        }
        fn build_resume_command(&self, _: &str) -> String {
            String::new()
        }
    }
    impl super::super::traits::ProjectAdapter for FakeAgent {
        fn scan_projects(&self) -> Vec<crate::project::Project> {
            vec![]
        }
        fn add_project(&self, _: &str) -> Option<crate::project::Project> {
            None
        }
        fn decode_project_path(&self, _: &str) -> String {
            String::new()
        }
        fn encode_project_path(&self, _: &str) -> String {
            String::new()
        }
        fn get_level1_dir(&self, _: &str) -> Option<String> {
            None
        }
        fn init_project(&self, _: &str) -> Result<bool, String> {
            Ok(false)
        }
        fn load_project_settings(
            &self,
            _: &str,
        ) -> Result<crate::project_config::ProjectSettings, String> {
            Err("Not supported".to_string())
        }
        fn load_project_settings_local(
            &self,
            _: &str,
        ) -> Result<crate::project_config::ProjectSettings, String> {
            Err("Not supported".to_string())
        }
        fn save_project_settings(
            &self,
            _: &str,
            _: &crate::project_config::ProjectSettings,
        ) -> Result<(), String> {
            Err("Not supported".to_string())
        }
        fn save_project_settings_local(
            &self,
            _: &str,
            _: &crate::project_config::ProjectSettings,
        ) -> Result<(), String> {
            Err("Not supported".to_string())
        }
    }
    impl super::super::traits::EventNormalizer for FakeAgent {}

    fn fake(id: &'static str, core: bool) -> (Box<dyn AgentPlugin + Send + Sync>, bool) {
        (Box::new(FakeAgent { id, name: id }), core)
    }

    fn manifest_file(id: &str) -> Arc<super::super::manifest::schema::AgentManifestFile> {
        Arc::new(super::super::manifest::schema::AgentManifestFile {
            schema: 1,
            kind: Default::default(),
            info: super::super::manifest::schema::InfoSection {
                id: id.to_string(),
                display_name: format!("Manifest {id}"),
                icon: String::new(),
                install_hint: None,
                category: None,
                form: None,
                description: None,
            },
            probe: None,
            transport: Some(super::super::manifest::schema::TransportSection {
                kind: super::super::manifest::schema::TransportKind::Cli,
                chat_command: Some(vec!["x".into(), "{prompt}".into()]),
                acp_command: None,
                cwd: None,
                pipe_stdin: false,
                abort_bytes: None,
            }),
            config: None,
            session: None,
            capabilities: None,
            pi_extension: None,
            mcp: None,
            panel: None,
            skill: None,
            skills: None,
            tool: None,
        })
    }

    #[test]
    fn assemble_equivalent_to_legacy_when_nothing_disabled() {
        let (agents, plugins) = assemble(
            vec![fake("claude-code", false), fake("jishu-self", true)],
            vec![(manifest_file("demo"), PathBuf::from("/agents/demo.toml"))],
            &HashSet::new(),
        );
        assert_eq!(agents.len(), 3);
        assert!(agents.contains_key("claude-code"));
        assert!(agents.contains_key("jishu-self"));
        assert!(agents.contains_key("demo"));
        assert!(plugins.iter().all(|p| p.enabled));
        let core = plugins.iter().find(|p| p.id == "jishu-self").unwrap();
        assert!(core.core);
        assert_eq!(core.kind, PluginKind::Builtin);
        assert_eq!(core.version.as_deref(), Some(env!("CARGO_PKG_VERSION")));
    }

    #[test]
    fn disabled_builtin_not_loaded_but_described() {
        let mut disabled = HashSet::new();
        disabled.insert("codex".to_string());
        let (agents, plugins) = assemble(
            vec![fake("codex", false), fake("jishu-self", true)],
            vec![],
            &disabled,
        );
        assert!(!agents.contains_key("codex"));
        let codex = plugins.iter().find(|p| p.id == "codex").unwrap();
        assert!(!codex.enabled);
        assert_eq!(codex.kind, PluginKind::Builtin);
    }

    #[test]
    fn core_plugin_always_loaded_even_if_disabled_in_config() {
        let mut disabled = HashSet::new();
        disabled.insert("jishu-self".to_string());
        let (agents, plugins) = assemble(vec![fake("jishu-self", true)], vec![], &disabled);
        assert!(
            agents.contains_key("jishu-self"),
            "core ignores disabled set"
        );
        let core = plugins.iter().find(|p| p.id == "jishu-self").unwrap();
        assert!(core.enabled);
    }

    #[test]
    fn disabled_manifest_kept_in_descriptors_with_path() {
        let mut disabled = HashSet::new();
        disabled.insert("demo".to_string());
        let (agents, plugins) = assemble(
            vec![],
            vec![(manifest_file("demo"), PathBuf::from("/agents/demo.toml"))],
            &disabled,
        );
        assert!(agents.is_empty());
        let demo = plugins.iter().find(|p| p.id == "demo").unwrap();
        assert!(!demo.enabled);
        assert_eq!(demo.kind, PluginKind::Manifest);
        assert_eq!(demo.source_path.as_deref(), Some("/agents/demo.toml"));
        assert!(!demo.core);
    }

    use crate::agent::manifest::env_test_lock;

    #[test]
    fn resolver_plugin_toml_parses_and_system_guards() {
        // v0.9.0 需求1 二期：解析器 manifest 生成合法（panel-only 工具插件）
        // + 系统插件判定。测试进程旁通常无 jishu-cli → 命令回退裸名，解析不受影响。
        let toml = resolver_plugin_toml();
        let file: super::super::manifest::schema::AgentManifestFile =
            toml::from_str(&toml).unwrap();
        assert!(file.validate().is_ok(), "resolver manifest must be valid");
        assert_eq!(file.info.id, "mcp-resolver");
        assert!(file.panel.is_some());
        assert!(file.mcp.is_none()); // 解析器是 server 本体，[mcp] 会自指
        assert!(file.tool.is_none());
        assert!(is_system_plugin("mcp-resolver"));
        assert!(is_system_plugin("pi-lens"));
        assert!(!is_system_plugin("user-tool"));
    }

    #[test]
    fn resolver_default_enabled_and_disable_gates_off() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        // 无 plugins.json → 默认启用。
        assert!(is_mcp_resolver_enabled());
        let mut cfg = load_plugin_config();
        cfg.disabled.push("mcp-resolver".to_string());
        save_plugin_config(&cfg).unwrap();
        assert!(!is_mcp_resolver_enabled());
        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// v0.9.5 需求5 测试期修复回归：统一插件清单 id 无重复（内置会话描述符
    /// 与组合清单同 id 双注册曾致插件中心重复卡 + React key 冲突串台）。
    #[test]
    fn registry_plugin_ids_unique() {
        let reg = super::super::AgentRegistry::new();
        let mut ids: Vec<String> = reg.list_plugins().into_iter().map(|p| p.id).collect();
        let total = ids.len();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), total, "插件清单存在重复 id");
    }

    /// v0.10.3 需求2 批次02 反馈（装包后往来卡露原生 JSON 的根因）：指挥台三张卡（方案 / 决定行 /
    /// 往来卡片）都是前端 builtin 描述符 + 后端统一清单登记的双登记件——启用判定与后端清单取
    /// 交集（registry.ts enabledSessionPluginIds），清单外的 id 被摘掉、块渲染器永不接管。
    /// 往来卡片就是批次01 漏了后端那条（方案卡 / 决定行都登记了，就它没有），三条钉在这。
    /// （待办卡不在此钉：它经 SESSION_PLUGIN_PROXY 代理到 pi-todo，pi-todo 是随包 manifest
    /// 工具件、经 load_tool_plugins 进清单，不在本函数的两个静态清单里。）
    #[test]
    fn builtin_session_specs_register_every_frontend_builtin() {
        let specs: Vec<&str> = builtin_session_plugin_specs()
            .iter()
            .map(|(id, _)| *id)
            .collect();
        for id in [
            "session.command-center-plan-card",
            "session.command-center-action-note",
            // 批次02 反馈钉主：这条漏了往来卡就照普通代码块露 JSON。
            "session.command-center-interaction",
        ] {
            assert!(
                specs.iter().any(|s| *s == id),
                "后端清单缺 {id}——前端启用集会被摘掉，插件永不生效"
            );
        }
    }

    /// v0.9.5 需求5：packages 注册同步纯函数——启用归一化钉定源（含旧
    /// 版本变体收敛）、禁用摘全部条目、无关条目原样保留。
    #[test]
    fn plan_packages_sync_adds_enabled_removes_disabled() {
        let existing = vec![
            "npm:pi-mcp-adapter@2.32.1".to_string(),
            "npm:pi-subagents@0.71.0".to_string(), // 用户自装旧版 → 归一化
            "npm:other-package".to_string(),       // 无关包
        ];
        let plan = plan_packages_sync(
            &existing,
            &[
                ("pi-mcp-adapter", false), // 禁用 → 摘
                ("pi-subagents", true),    // 启用 → 旧变体归一化为钉定源
                ("pi-lens", true),         // 启用 → 缺条目补钉定源
            ],
        );
        assert!(!plan.iter().any(|v| v.starts_with("npm:pi-mcp-adapter")));
        assert!(plan.contains(&"npm:pi-subagents@0.72.0".to_string()));
        assert!(!plan.contains(&"npm:pi-subagents@0.71.0".to_string()));
        assert!(plan.contains(&"npm:pi-lens@4.3.0".to_string()));
        assert!(plan.contains(&"npm:other-package".to_string()));
        // 幂等：目标态再跑不变。
        assert_eq!(plan_packages_sync(&plan, &[("pi-lens", true)]), plan);
        // 精确名匹配（npm:<name> 无版本后缀）也算该包条目（禁用侧）。
        let exact = vec!["npm:pi-lens".to_string()];
        assert!(plan_packages_sync(&exact, &[("pi-lens", false)]).is_empty());
        // scoped 包名前缀匹配不误伤同前缀其它包。
        let scoped = vec![
            "npm:@juicesharp/rpiv-todo@2.10.0".to_string(),
            "npm:@juicesharp/other".to_string(),
        ];
        let plan3 = plan_packages_sync(&scoped, &[("@juicesharp/rpiv-todo", false)]);
        assert_eq!(plan3, vec!["npm:@juicesharp/other".to_string()]);
    }

    /// v0.10.0 需求13：内置包手动更新后（实装 4.5.3），对齐把登记落到实装版本，
    /// 不再改回钉定版本；再跑一遍不变。
    #[test]
    fn plan_packages_sync_keeps_a_manually_updated_builtin_at_the_installed_version() {
        let existing = vec![
            "npm:pi-lens@4.3.0".to_string(),
            "npm:pi-web-access@0.32.0".to_string(),
            "npm:other-package".to_string(),
        ];
        let enabled = [("pi-lens", true), ("pi-web-access", true)];
        let installed = |name: &str| (name == "pi-lens").then(|| "4.5.3".to_string());
        let once = plan_packages_sync_with(&existing, &enabled, &installed);
        assert_eq!(
            once,
            vec![
                "npm:pi-web-access@0.32.0".to_string(),
                "npm:other-package".to_string(),
                "npm:pi-lens@4.5.3".to_string(),
            ]
        );
        assert_eq!(
            plan_packages_sync_with(&once, &enabled, &installed),
            once,
            "幂等"
        );
        // 登记已是实装版本（刚更新完、引擎写回的那一条）：不动。
        let fresh = vec!["npm:pi-lens@4.5.3".to_string()];
        assert_eq!(
            plan_packages_sync_with(&fresh, &[("pi-lens", true)], &installed),
            fresh
        );
    }

    /// 实装读不到（没装 / 读不了）：仍归一到钉定版本；scoped 包只换版本段。
    #[test]
    fn plan_packages_sync_falls_back_to_the_pinned_version_when_nothing_is_installed() {
        let stale = vec!["npm:pi-lens@4.5.3".to_string()];
        assert_eq!(
            plan_packages_sync_with(&stale, &[("pi-lens", true)], &|_| None),
            vec!["npm:pi-lens@4.3.0".to_string()]
        );
        let scoped = vec!["npm:@juicesharp/rpiv-todo@2.9.0".to_string()];
        let newer = |name: &str| (name == "@juicesharp/rpiv-todo").then(|| "2.12.0".to_string());
        assert_eq!(
            plan_packages_sync_with(&scoped, &[("@juicesharp/rpiv-todo", true)], &newer),
            vec!["npm:@juicesharp/rpiv-todo@2.12.0".to_string()]
        );
    }

    #[test]
    fn ensure_deploys_system_plugins_idempotent() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        // v0.10.0：已退役内建插件（需求讨论 / 流程规划——原任务流程的两个
        // 能力插件）在用户机器上可能已物化成 toml；清单移除后必须回收，否则
        // 它们会以用户插件形态继续装载。预置残留再跑部署。
        let dir = super::super::manifest::manifest_dir();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("task-requirements.toml"), "# residue").unwrap();
        std::fs::write(dir.join("task-plan.toml"), "# residue").unwrap();
        ensure_builtin_adaptive_plugins();
        for retired in ["task-requirements", "task-plan"] {
            assert!(
                !dir.join(format!("{retired}.toml")).exists(),
                "已退役内建插件 {retired} 的残留未被回收"
            );
        }
        // v0.9.7 需求3 C3.4：收敛后只物化 curated required 集——
        // pi-lens（编程推荐件）默认不落盘。
        let deployed: Vec<&str> = SYSTEM_PLUGIN_IDS
            .iter()
            .copied()
            .filter(|id| *id != "pi-lens")
            .collect();
        for id in &deployed {
            assert!(
                dir.join(format!("{id}.toml")).exists(),
                "{id} should be deployed"
            );
        }
        assert!(
            !dir.join("pi-lens.toml").exists(),
            "pi-lens should NOT be deployed by default (market/recommendation item)"
        );
        // 全部已部署系统 manifest 解析且校验合法；指南插件为 [skill] 声明形态。
        for id in &deployed {
            let toml_src = std::fs::read_to_string(dir.join(format!("{id}.toml"))).unwrap();
            let file: super::super::manifest::schema::AgentManifestFile =
                toml::from_str(&toml_src).unwrap();
            assert!(file.validate().is_ok(), "{id} manifest invalid");
        }
        let skill_toml = std::fs::read_to_string(dir.join("skill-resolver.toml")).unwrap();
        let skill_file: super::super::manifest::schema::AgentManifestFile =
            toml::from_str(&skill_toml).unwrap();
        assert_eq!(skill_file.info.id, "skill-resolver");
        assert!(skill_file.skill.is_none());
        let guide: super::super::manifest::schema::AgentManifestFile =
            toml::from_str(&std::fs::read_to_string(dir.join("mcp-create-tool.toml")).unwrap())
                .unwrap();
        assert!(guide.skill.is_some() && guide.mcp.is_none());
        // 幂等：二次部署不报错、内容不变。
        let before = std::fs::read_to_string(dir.join("mcp-resolver.toml")).unwrap();
        ensure_builtin_adaptive_plugins();
        let after = std::fs::read_to_string(dir.join("mcp-resolver.toml")).unwrap();
        assert_eq!(before, after);
        std::env::remove_var("JISHU_HUB_HOME");
    }

    #[test]
    fn plugin_config_roundtrip_and_set_enabled_guards() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        // set_plugin_enabled 依赖 known_plugin_ids → 会实例化真 adapter 并扫
        // manifest 目录（tempdir 下无 manifest）。claude-code 是已知内置。
        let config = set_plugin_enabled("claude-code", false).unwrap();
        assert!(config.disabled.contains(&"claude-code".to_string()));
        // 幂等重复 disable
        set_plugin_enabled("claude-code", false).unwrap();
        // core 拒绝
        assert!(set_plugin_enabled("jishu-self", false).is_err());
        // 未知 id 拒绝
        assert!(set_plugin_enabled("no-such", false).is_err());
        // enable 移除
        let config = set_plugin_enabled("claude-code", true).unwrap();
        assert!(!config.disabled.contains(&"claude-code".to_string()));
        // 落盘可读回
        assert_eq!(load_plugin_config().disabled.len(), 0);
        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// v0.10.1 需求1 B4-1：随包件的英文名字与说明——表里每一条都对着一件真实存在的
    /// 随包件（内置智能体 / 随包单文件扩展 / 系统插件），英文不空、不含汉字；
    /// 内置智能体和随包扩展在这两类的真实描述符上核对「出清单时挂上了英文」。
    #[test]
    fn first_party_i18n_table_covers_real_plugins_with_english() {
        let has_cjk = |s: &str| s.chars().any(|c| ('\u{3400}'..='\u{9fff}').contains(&c));

        let mut known: HashSet<String> = SYSTEM_PLUGIN_IDS.iter().map(|s| s.to_string()).collect();
        known.extend(
            crate::extension_deploy::BUNDLED_EXTENSIONS
                .iter()
                .map(|e| e.id.to_string()),
        );
        for (factory, _) in builtin_plugin_specs() {
            known.insert(factory().info().id);
        }

        let table = first_party_i18n_table();
        assert!(table.len() >= 14, "随包件多语言表只有 {} 条", table.len());
        for (id, langs) in table {
            assert!(
                known.contains(id),
                "first-party-i18n.json 里的「{id}」不是随包件（件被删了，或 id 写错了）"
            );
            let en = langs
                .get("en")
                .unwrap_or_else(|| panic!("「{id}」没有英文"));
            let name = en.display_name.as_deref().unwrap_or("");
            let description = en.description.as_deref().unwrap_or("");
            assert!(
                !description.is_empty() && !has_cjk(description),
                "「{id}」的英文说明是「{description}」"
            );
            assert!(!has_cjk(name), "「{id}」的英文名字是「{name}」");
        }

        // 出清单那一步（AgentRegistry::list_plugins）给随包件挂上英文：拿真实清单逐件核对。
        // 核心工具件不在这份清单里（它们走 tool_descriptor，要在磁盘上有清单文件），由界面用例 UL-10 核对。
        let listed = super::super::AgentRegistry::new().list_plugins();
        let mut expected: Vec<String> = builtin_plugin_specs()
            .iter()
            .map(|(factory, _)| factory().info().id)
            .collect();
        expected.extend(crate::extension_deploy::own_bundled_extension_ids().map(str::to_string));
        for id in expected {
            let d = listed
                .iter()
                .find(|d| d.id == id)
                .unwrap_or_else(|| panic!("清单里没有「{id}」"));
            let en = d
                .i18n
                .as_ref()
                .and_then(|m| m.get("en"))
                .unwrap_or_else(|| panic!("「{id}」出清单时没挂上英文"));
            assert!(
                !en.description.as_deref().unwrap_or("").is_empty(),
                "「{id}」的英文说明是空的"
            );
        }
    }

    /// 没有多语言文字的件，清单里不出现 `i18n` 这个键（老前端、命令行照旧读得懂）。
    #[test]
    fn plugin_descriptor_omits_i18n_when_absent() {
        let listed = super::super::AgentRegistry::new().list_plugins();
        let with = listed
            .iter()
            .find(|d| d.i18n.is_some())
            .expect("清单里一件带英文的都没有");
        assert!(serde_json::to_value(with)
            .unwrap()
            .get("i18n")
            .is_some_and(|v| v.get("en").is_some()));
        let bare = listed
            .iter()
            .find(|d| d.i18n.is_none())
            .expect("清单里一件不带英文的都没有");
        assert!(serde_json::to_value(bare).unwrap().get("i18n").is_none());
    }

    /// 需求15-F5：守卫提示人话化——显示名解析（内置清单兜底名 → 市场目录
    /// 标题 → id 退回），禁用守卫错误不再直出内部 id。
    #[test]
    fn plugin_display_name_resolution_and_guard_message() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        // 内置会话能力件 → 中文兜底名（specs 清单）
        assert_eq!(
            plugin_display_name("session.mermaid-render"),
            "Mermaid 图表渲染"
        );
        // 04-R4：核心引擎 → 正式产品名（非内部代号 jishu-self）
        assert_eq!(plugin_display_name("jishu-self"), "Jishu Agent");
        // v0.10.0 一页纸批注第 5 条：任务指挥台的设置卡也是核心引擎，但名字是清单上登记的那个
        assert_eq!(plugin_display_name("session.command-center"), "任务指挥台");
        // 未知 id → 原样退回（不猜测）
        assert_eq!(plugin_display_name("no-such-plugin"), "no-such-plugin");
        // v0.10.0 需求6-B：随包单文件扩展 → 登记名
        assert_eq!(plugin_display_name("hub-ext.tool-approval"), "工具审批");
        // 核心引擎守卫的文案含显示名、不含「Plugin <id>」前缀形态。
        //（v0.9.7 的「默认安装集不可禁用」守卫已随需求6-B 放开，见下一个用例。）
        let err = set_plugin_enabled("jishu-self", false).expect_err("核心引擎禁用应被守卫拒绝");
        assert!(err.contains("Jishu Agent"), "文案应含显示名: {err}");
        assert!(
            !err.contains("Plugin jishu-self"),
            "不应直出 id 前缀: {err}"
        );
        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// v0.10.0 需求6-B（CU-4）：随包单文件扩展与默认安装集里的件都能关、能再开；
    /// 核心引擎与未知 id 仍拒绝；插件中心给随包扩展出带开关的卡。
    #[test]
    fn bundled_extensions_and_default_set_can_be_disabled() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        // 随包单文件扩展：id 进了已知集，可关可开
        let config = set_plugin_enabled("hub-ext.tool-approval", false).unwrap();
        assert!(config
            .disabled
            .contains(&"hub-ext.tool-approval".to_string()));
        set_plugin_enabled("hub-ext.tool-approval", true).unwrap();
        assert!(
            !load_plugin_config()
                .disabled
                .iter()
                .any(|x| x == "hub-ext.tool-approval"),
            "再开后应从禁用集移除"
        );
        // 默认安装集里的件也能关（required 不再挡禁用，可关是既定语义）。
        // 系统件（mcp-resolver / html-preview）的清单是启动时部署到 hub 目录的：测试环境先部署一份。
        ensure_builtin_adaptive_plugins();
        for id in ["session.mermaid-render", "mcp-resolver", "html-preview"] {
            assert!(
                market::is_required_plugin(id),
                "{id} 应在默认安装集里——前提变了要同步本用例"
            );
            set_plugin_enabled(id, false).unwrap_or_else(|e| panic!("{id} 应可关: {e}"));
            set_plugin_enabled(id, true).unwrap_or_else(|e| panic!("{id} 应可再开: {e}"));
        }
        assert!(
            load_plugin_config().disabled.is_empty(),
            "用例收尾后禁用集应为空"
        );
        // 核心引擎与未知 id 仍拒绝
        assert!(set_plugin_enabled("jishu-self", false).is_err());
        assert!(set_plugin_enabled("hub-ext.nope", false).is_err());
        // 描述符：七件自己的卡（html-preview 复用已有插件的卡），系统件、可关、核心引擎类目
        let disabled: HashSet<String> = ["hub-ext.batch-guard".to_string()].into_iter().collect();
        let descriptors = bundled_extension_descriptors(&disabled);
        let mut ids: Vec<&str> = descriptors.iter().map(|d| d.id.as_str()).collect();
        ids.sort();
        assert_eq!(
            ids,
            [
                "hub-ext.batch-guard",
                "hub-ext.lead-action",
                "hub-ext.plugin-invoke",
                "hub-ext.session-context",
                "hub-ext.step-result",
                "hub-ext.tool-approval",
                "hub-ext.worktree-tool"
            ]
        );
        for d in &descriptors {
            assert!(d.system && !d.core && d.has_pi_extension);
            assert_eq!(d.category.as_deref(), Some("core"));
            assert_eq!(d.version.as_deref(), Some(env!("CARGO_PKG_VERSION")));
            assert!(!d.description.as_deref().unwrap_or("").is_empty());
        }
        assert!(
            !descriptors
                .iter()
                .find(|d| d.id == "hub-ext.batch-guard")
                .unwrap()
                .enabled
        );
        assert!(
            descriptors
                .iter()
                .find(|d| d.id == "hub-ext.tool-approval")
                .unwrap()
                .enabled
        );
        std::env::remove_var("JISHU_HUB_HOME");
    }

    #[test]
    fn corrupted_config_falls_back_to_all_enabled() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        std::fs::write(plugin_config_path(), "{not json").unwrap();
        assert!(load_plugin_config().disabled.is_empty());
        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// 评审 P1-7：pi-package「卸载复活」回归——toml 被市场卸载撤除后，
    /// sync 判据必须把它当禁用（不回写 settings.json packages）；toml 在
    /// 位（已安装/required 自愈）时恢复钉定源条目。
    #[test]
    fn pi_package_sync_treats_missing_toml_as_disabled() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let manifest_dir = super::super::manifest::manifest_dir();
        std::fs::create_dir_all(&manifest_dir).unwrap();
        // 市场卸载后盘面：settings.json 仍有条目、toml 已撤、disabled 无记录。
        let existing = vec!["npm:pi-lens@4.3.0".to_string()];
        let states = pi_package_enabled_states(&manifest_dir, &[]);
        let lens_state = states.iter().find(|(name, _)| *name == "pi-lens").unwrap();
        assert!(!lens_state.1, "toml 缺失时 pi-lens 必须判禁用");
        // sync 目标态：条目被摘除（不复活）。
        let plan = plan_packages_sync(&existing, &states);
        assert!(
            !plan.iter().any(|v| v.contains("pi-lens")),
            "卸载后不得回写 packages，got {plan:?}"
        );
        // toml 在位（重新安装/自愈）→ 恢复钉定源条目。
        std::fs::write(manifest_dir.join("pi-lens.toml"), "schema = 1").unwrap();
        let states = pi_package_enabled_states(&manifest_dir, &[]);
        let plan = plan_packages_sync(&existing, &states);
        assert!(
            plan.contains(&"npm:pi-lens@4.3.0".to_string()),
            "toml 在位应恢复钉定源，got {plan:?}"
        );
        // disabled 集优先：toml 在位但显式禁用 → 仍摘除。
        let states = pi_package_enabled_states(&manifest_dir, &["pi-lens".to_string()]);
        assert!(states.iter().all(|(_, enabled)| !enabled));
        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// v0.9.2 需求7：pi 扩展工具聚合——禁用插件剔除、多插件并集保序去重。
    #[test]
    fn merge_pi_extension_tools_filters_disabled_and_dedups() {
        use std::collections::HashSet;
        let declared = vec![
            (
                "interactive-qa".to_string(),
                vec!["ask_user_question".to_string()],
            ),
            ("jishu-subagent".to_string(), vec!["subagent".to_string()]),
            (
                "dup-plugin".to_string(),
                vec!["ask_user_question".to_string()],
            ),
        ];
        let disabled: HashSet<String> = ["jishu-subagent".to_string()].into_iter().collect();
        let merged = merge_pi_extension_tools(&declared, &disabled);
        assert_eq!(merged, vec!["ask_user_question".to_string()]);
        // 全禁用 → 空（调用方兜底 DEFAULT_PI_TOOLS）
        let all_disabled: HashSet<String> = declared.iter().map(|(id, _)| id.clone()).collect();
        assert!(merge_pi_extension_tools(&declared, &all_disabled).is_empty());
    }

    /// v0.9.2 需求1：会话能力插件描述符——kind=Session、随禁用集合启停；且进入 known ids
    /// （set_plugin_enabled 可用）。例外只有任务指挥台的设置卡：它是核心件（不可关）。
    #[test]
    fn session_plugin_descriptors_follow_disabled_set() {
        let disabled: std::collections::HashSet<String> =
            ["session.stream-status".to_string()].into_iter().collect();
        let descriptors = session_plugin_descriptors(&disabled);
        assert!(descriptors.iter().all(|d| d.kind == PluginKind::Session));
        let core: Vec<&str> = descriptors
            .iter()
            .filter(|d| d.core)
            .map(|d| d.id.as_str())
            .collect();
        assert_eq!(
            core,
            vec!["session.command-center"],
            "会话插件里只有任务指挥台的设置卡是核心件"
        );
        let nav = descriptors
            .iter()
            .find(|d| d.id == "session.stream-status")
            .unwrap();
        assert!(!nav.enabled);
        assert!(
            session_plugin_descriptors(&Default::default())
                .iter()
                .find(|d| d.id == "session.stream-status")
                .unwrap()
                .enabled
        );
    }

    /// v0.10.0 一页纸批注第 5 条：任务指挥台的设置卡不能关——手工把它写进禁用集也不算关，
    /// 启停请求被拒。
    #[test]
    fn the_command_center_card_cannot_be_disabled() {
        let mut disabled: std::collections::HashSet<String> = Default::default();
        disabled.insert("session.command-center".to_string());
        assert!(
            session_plugin_descriptors(&disabled)
                .iter()
                .find(|d| d.id == "session.command-center")
                .unwrap()
                .enabled,
            "描述符恒启用（前端据此不画开关）"
        );
        let err =
            set_plugin_enabled("session.command-center", false).expect_err("指挥台设置卡不能关");
        assert!(err.contains("任务指挥台"), "守卫提示要说对是哪张卡：{err}");
    }

    /// v0.10.1 需求1 C-3：回合花销登记成内置会话插件，默认启用（不在禁用集里就是启用）。
    #[test]
    fn turn_cost_is_a_builtin_session_plugin_enabled_by_default() {
        assert!(is_builtin_session_plugin("session.turn-cost"));
        let descriptors = session_plugin_descriptors(&Default::default());
        let card = descriptors
            .iter()
            .find(|d| d.id == "session.turn-cost")
            .expect("回合花销登记在内置清单上");
        assert!(card.enabled, "默认装");
        assert_eq!(card.display_name, "回合花销");
    }

    /// C-3「同装去重」：装着同名的样例（session.turn-cost）时，交给前端的组合清单里没有它
    ///（内置的那一份算数）；别的组合件照旧交出去。随包的组合件（session.mermaid-render）两边同 id
    /// 是既有设计，必须照交——第一版把它也滤掉了，mermaid 渲染跟着没了。
    #[test]
    fn composed_manifests_for_the_frontend_skip_builtin_session_ids() {
        let items = vec![
            (
                "session.turn-cost".to_string(),
                serde_json::json!({"plugin": {"id": "session.turn-cost"}}),
            ),
            (
                "session.my-widget".to_string(),
                serde_json::json!({"plugin": {"id": "session.my-widget"}}),
            ),
            ("session.context-ring".to_string(), serde_json::json!({})),
            ("session.mermaid-render".to_string(), serde_json::json!({})),
        ];
        let ids: Vec<String> = composed_manifests_for_frontend(items)
            .into_iter()
            .map(|(id, _)| id)
            .collect();
        assert_eq!(
            ids,
            vec![
                "session.my-widget".to_string(),
                "session.mermaid-render".to_string()
            ]
        );
    }
}

// ── agent-tool 物化与冲突检查（v0.9.5 需求1（原需求26）6b/6c——方向四）──

#[cfg(test)]
mod review_tests {
    use super::*;

    /// 评审 P2-15：skillhub 生成的目录形式 manifest 只带 [info].description
    /// （无 [tool]/[skill]）——说明取 [info].description，不再回退 SKILL.md
    /// frontmatter（曾把块标量记号「|-」当值显示在技能卡上）。
    #[test]
    fn manifest_plugin_description_prefers_info_description() {
        let file: super::super::manifest::schema::AgentManifestFile = toml::from_str(
            r#"
schema = 1
kind = "tool"

[info]
id = "multi-search-engine"
display_name = "多引擎搜索"
icon = ""
description = "通过公开搜索URL在16个搜索引擎中做跨引擎检索。"
"#,
        )
        .unwrap();
        assert!(file.tool.is_none());
        let desc = manifest_plugin_description(&file);
        assert_eq!(desc, "通过公开搜索URL在16个搜索引擎中做跨引擎检索。");
    }
}
