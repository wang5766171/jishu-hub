//! 工具插件（v0.8.1 需求7）：CLI 能力单元（如钉钉 CLI、github-cli）。
//!
//! 与智能体插件同目录（`~/.jishu-hub/agents/*.toml`）、同 schema 家族，按
//! manifest 顶层 `kind = "tool"` 分流——**不进 AgentRegistry**（无会话语义）。
//! 使用面：会话输入区「+」菜单勾选后，send_message 组装 prompt 时把选中
//! 工具的说明块作为后缀注入智能体上下文（智能体经其原生 shell 工具调用，
//! 审批走既有策略链）。历史回放在 get_session_messages 命令层剥离标记块
//! （注入标记与剥离链统一于 internal_prompts.rs）。
//!
//! 会话启用集合持久化于 `~/.jishu-hub/session-tools.json`
//! （{ sessionId: [toolId] }，hub 会话状态文件族先例；读写失败降级）。

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;

use super::manifest::schema::{self, AgentManifestFile};

#[derive(Debug)]
pub struct ToolPlugin {
    pub file: Arc<AgentManifestFile>,
    pub source_path: PathBuf,
    pub enabled: bool,
    /// 命令可执行性探测缓存（None=未探测；Some(bool)=PATH 解析结果）。
    /// 注入块渲染时惰性探测一次——避免每次 send_message 重复跑 where/which。
    installed_cache: std::sync::Mutex<Option<bool>>,
}

impl ToolPlugin {
    /// 测试构造（绕过私有 installed_cache 字段）。
    #[cfg(test)]
    pub fn for_test(file: Arc<AgentManifestFile>, source_path: PathBuf, enabled: bool) -> Self {
        Self {
            file,
            source_path,
            enabled,
            installed_cache: std::sync::Mutex::new(None),
        }
    }

    /// 命令是否可执行（PATH 解析，缓存）。无 [probe] 段视为未检测到。
    pub fn installed(&self) -> bool {
        let mut cache = self
            .installed_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(known) = *cache {
            return known;
        }
        let known = self.probe_installed().is_some();
        *cache = Some(known);
        known
    }

    pub fn id(&self) -> &str {
        &self.file.info.id
    }

    /// 安装探测（PATH 解析 + 可选版本），与 manifest agent 的 probe 同源。
    pub fn probe_installed(&self) -> Option<String> {
        let probe = self.file.probe.as_ref()?;
        let name = probe.command.as_str();
        let path = super::discovery::probe_binary_sync(name, &[name])?;
        let version = match (&probe.version_args, &probe.version_regex) {
            (Some(version_args), _) => super::manifest::agent::probe_version_with_args(
                &path,
                version_args,
                probe.version_regex.as_deref(),
            ),
            _ => super::discovery::version_of_sync(&path),
        };
        Some(version.unwrap_or_else(|| "".to_string()))
    }
}

/// 装载全部工具插件（kind = "tool" 的合法 manifest，disabled 过滤）。
pub fn load_tool_plugins(disabled: &HashSet<String>) -> Vec<ToolPlugin> {
    // 复用 load_manifests 的解析与校验（agent 与 tool 共享 id namespace，
    // builtin_ids 传空——工具 id 与内置 id 的冲突在此不拦，装载侧由
    // install_manifest_file 的统一冲突检查守门）。
    let (_agents, tools, _errors) = super::manifest::load_manifests(&[]);
    tools
        .into_iter()
        .map(|(file, path)| {
            let enabled = !disabled.contains(&file.info.id);
            ToolPlugin {
                file: Arc::new(file),
                source_path: path,
                enabled,
                installed_cache: std::sync::Mutex::new(None),
            }
        })
        .collect()
}

// ---------------------------------------------------------------------------
// 会话启用状态（session-tools.json）
// ---------------------------------------------------------------------------

fn session_tools_path() -> PathBuf {
    super::manifest::hub_home().join("session-tools.json")
}

/// session-tools.json 读-改-写互斥（M6：多线程 Tauri 命令并发进入
/// set/migrate 时 atomic_write 只保证单次写原子，不保证读改写整体——
/// 两会话同时勾选会丢更新。所有写路径经此锁串行）。
static SESSION_TOOLS_WRITE_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn load_session_tools_map() -> std::collections::HashMap<String, Vec<String>> {
    let Ok(content) = std::fs::read_to_string(session_tools_path()) else {
        return std::collections::HashMap::new();
    };
    serde_json::from_str(&content).unwrap_or_else(|e| {
        log::warn!("[tool-plugin] invalid session-tools.json ({e}), ignoring");
        std::collections::HashMap::new()
    })
}

fn save_session_tools_map(map: &std::collections::HashMap<String, Vec<String>>) {
    let path = session_tools_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(content) = serde_json::to_string_pretty(map) {
        if let Err(e) = crate::util::atomic_write(&path, content.as_bytes()) {
            log::warn!("[tool-plugin] cannot save session-tools.json: {e}");
        }
    }
}

/// 测试注入：直接覆写 session-tools.json（绕过 unknown-id 校验）。
#[cfg(test)]
pub fn set_session_tools_map_for_test(map: &std::collections::HashMap<String, Vec<String>>) {
    let _guard = SESSION_TOOLS_WRITE_MUTEX
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    save_session_tools_map(map);
}

/// 读取会话启用的工具 id 集合（按装载顺序稳定排序）。
///
/// v0.9.8 评审修复轮 R2：原「新会话暂存键」`__new_session__` 常量已删——评审
/// 修复轮 R1-5 起前端不再往它写工具集（本条消息带哪些工具由发送入口解析并
/// 写入本条会话键），它已无任何写入方。
pub fn get_session_tools(session_id: &str) -> Vec<String> {
    let map = load_session_tools_map();
    map.get(session_id).cloned().unwrap_or_default()
}

/// 写会话启用集合（未知工具 id 拒绝——防配置漂移；空集合移除条目）。
pub fn set_session_tools(session_id: &str, tool_ids: &[String]) -> Result<(), String> {
    let known: HashSet<String> = load_tool_plugins(&HashSet::new())
        .iter()
        .map(|p| p.id().to_string())
        .collect();
    for id in tool_ids {
        if !known.contains(id) {
            return Err(format!("Unknown tool plugin: {id}"));
        }
    }
    let _guard = SESSION_TOOLS_WRITE_MUTEX
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut map = load_session_tools_map();
    if tool_ids.is_empty() {
        map.remove(session_id);
    } else {
        let mut sorted = tool_ids.to_vec();
        sorted.sort();
        sorted.dedup();
        map.insert(session_id.to_string(), sorted);
    }
    save_session_tools_map(&map);
    Ok(())
}

/// 迁移会话工具集：`from` 存在则并入（并集去重）`to` 并删除 `from` 条目。
/// 挂载点（M0）：会话 id 解析回调——pending-<ts> → 真实 session id。首条消息
/// 以临时键发送时，发送入口已把本条消息的工具集写在 pending 键下；解析出
/// 真实 id 后工具集跟着搬家，第二条消息起按真实键命中注入。
///
/// v0.9.8 评审修复轮 R2：原第二个挂载点（send_message 注入前把新会话暂存键
/// 迁到本条会话键）已删——评审修复轮 R1-5 起前端不再写暂存键，那次迁移
/// 永远迁不到内容。
///
/// from == to 或 from 不存在时为无操作（幂等）。
pub fn migrate_session_tools(from: &str, to: &str) {
    if from == to {
        return;
    }
    let _guard = SESSION_TOOLS_WRITE_MUTEX
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut map = load_session_tools_map();
    let Some(mut moved) = map.remove(from) else {
        return;
    };
    match map.get_mut(to) {
        Some(existing) => {
            existing.append(&mut moved);
            existing.sort();
            existing.dedup();
        }
        None => {
            moved.sort();
            moved.dedup();
            map.insert(to.to_string(), moved);
        }
    }
    save_session_tools_map(&map);
}

/// 启动清扫：删除 session-tools.json 中的孤儿 `pending-*` 键（M0）。
/// pending-<ts> 是一次性的首条消息发送键，正常路径在会话解析时已迁移到
/// 真实 id；残留（发送中断/崩溃）只占位并可能串扰，统一清理。
pub fn cleanup_stale_pending_sessions() {
    let _guard = SESSION_TOOLS_WRITE_MUTEX
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut map = load_session_tools_map();
    let before = map.len();
    map.retain(|k, _| !k.starts_with("pending-"));
    if map.len() != before {
        save_session_tools_map(&map);
        log::info!(
            "[tool-plugin] cleaned {} stale pending-* session tool entries",
            before - map.len()
        );
    }
}

// ---------------------------------------------------------------------------
// 注入与剥离
// ---------------------------------------------------------------------------

/// 两个总闸此刻的开闭：MCP 解析器（`mcp-resolver`）、技能解析器（`skill-resolver`）。
/// 回收部署（`mcp_inject` / `skill_deploy`）、发送入口的注入提示、「+」菜单条目都看这一对判据——
/// 注入的内容要和智能体实际拿得到的能力一致。收口批评审 R-D P1-3：此前总闸关了只回收条目，
/// 只要还有 MCP / 技能插件开着，每条消息后面仍在说「你有 MCP 服务 / 技能文件已在你的目录里」。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolverSwitches {
    pub mcp: bool,
    pub skill: bool,
}

impl ResolverSwitches {
    pub fn load() -> Self {
        Self {
            mcp: super::plugin::is_mcp_resolver_enabled(),
            skill: super::plugin::is_skill_resolver_enabled(),
        }
    }

    /// 测试用：两个总闸都开着（断言「有没有启用的插件」时不看这台机器上的 plugins.json）。
    #[cfg(test)]
    pub const ON: Self = Self {
        mcp: true,
        skill: true,
    };
}

/// 渲染注入块：紧凑说明（每工具 3-5 行），标记对包裹供回放剥离
/// （标记与头部话术统一于 internal_prompts，头部话术带版本登记）。
pub fn render_tool_block(plugins: &[&ToolPlugin]) -> String {
    render_tool_block_with(plugins, &ResolverSwitches::load())
}

/// [`render_tool_block`] 的本体：MCP 小节只在 MCP 解析器开着时写，技能小节只在技能解析器开着时写
/// （关着的时候服务条目 / 技能文件已经回收，写了智能体也用不上）。
pub fn render_tool_block_with(plugins: &[&ToolPlugin], switches: &ResolverSwitches) -> String {
    let mut body = String::new();
    for plugin in plugins {
        // v0.9.4 需求3 补口：目录形式 skill 骨架（plugin.toml 剥离 [skill]
        // 段，能力声明在插件目录 skills/<name>/SKILL.md）凭目录源参与注入
        //——与 tool_descriptor/分发链（dir_source_skills）同口径。
        let dir_skills = plugin
            .source_path
            .parent()
            .filter(|p| p.file_name().is_some_and(|n| n == plugin.id()))
            .map(|r| super::skill_deploy::dir_source_skills(r, plugin.id()))
            .unwrap_or_default();
        let skill_decl = plugin.file.skill.as_ref();
        let has_skill = switches.skill && (skill_decl.is_some() || !dir_skills.is_empty());
        let has_mcp = switches.mcp && plugin.file.mcp.is_some();
        // 一件插件此刻没有可写的小节 → 整件跳过：PiOnly 形态（没有 [tool]/[mcp]/[skill] 段，只走 pi 扩展
        // 部署管线，不进 prompt 注入——跳过而非 panic），或者它有的那几类小节此刻都被总闸关着。
        let participates = super::adaptive::participates_in_injection(&plugin.file);
        if (!participates && !has_skill) || (plugin.file.tool.is_none() && !has_mcp && !has_skill) {
            log::debug!(
                "[tool-plugin] skip {} in prompt injection (nothing to inject)",
                plugin.id()
            );
            continue;
        }
        // v0.9.0 需求20 第二轮：MCP/Skill 声明的小节（选中即注入提示；结构
        // 性可用与选择无关——MCP 经 jishu-hub 常驻通道，skill 已分发到 agent
        // skill 目录）。header 形态沿用 `## id — desc`（tool_ids 快照兼容）。
        if has_mcp {
            body.push_str(&format!("\n## {} — MCP 服务\n", plugin.file.info.id));
            // 三轮评审 C15：小节正文迁入 prompts/mcp-section.md（话术三件套
            // 纪律：改话术 = 改文件 + 版本号 +1 + CHANGELOG 台账；同批修正
            // 「为名干」笔误）。
            body.push_str(
                &crate::agent::internal_prompts::PROMPT_MCP_SECTION
                    .body()
                    .replace("{{display_name}}", &plugin.file.info.display_name)
                    .replace("{{plugin_id}}", &plugin.file.info.id),
            );
            body.push('\n');
        }
        // v0.9.1 需求9：[skill] 单/双形态共用小节——单数沿用插件 id 名，
        // 多 skill 逐项列出（部署名 `<pid>__<name>`）。
        if has_skill {
            body.push_str(&format!("\n## {} — Skill\n", plugin.file.info.id));
            match plugin.file.skill.as_ref() {
                Some(schema::SkillDecl::One(skill)) => {
                    body.push_str(&format!(
                        "本会话启用了 skill「{}」：{}\n（skill 文件已在你可访问的 skill 目录中，按 skill 名即可使用。）\n",
                        plugin.file.info.id, skill.description
                    ));
                }
                Some(schema::SkillDecl::Many(entries)) => {
                    for e in entries {
                        body.push_str(&format!(
                            "本会话启用了 skill「{}」：{}\n（skill 文件已在你可访问的 skill 目录中，按 skill 名即可使用。）\n",
                            super::skill_deploy::skill_dir_name(&plugin.file.info.id, &e.name),
                            e.description
                        ));
                    }
                }
                None => {}
            }
            // v0.9.4 需求3：目录形式 skill 骨架逐项小节（同 [[skill]] 多项
            // 形态的口径，部署名即 dir_name = `<pid>__<name>`）。
            for d in &dir_skills {
                body.push_str(&format!(
                    "本会话启用了 skill「{}」：{}\n（skill 文件已在你可访问的 skill 目录中，按 skill 名即可使用。）\n",
                    d.dir_name, d.description
                ));
            }
        }
        let Some(tool) = plugin.file.tool.as_ref() else {
            continue;
        };
        body.push_str(&format!(
            "\n## {} — {}\n",
            plugin.file.info.id, tool.description
        ));
        body.push_str(&format!("用法: {}\n", tool.usage));
        let status: &str = if plugin.installed() {
            "状态: 命令已安装，可直接执行"
        } else {
            "状态: 命令未检测到——按描述用等效 shell 方式实现，不要按插件名调用"
        };
        body.push_str(status);
        body.push('\n');
        if let Some(example) = &tool.example {
            body.push_str(&format!("示例: {example}\n"));
        }
        if let Some(notes) = &tool.notes {
            body.push_str(&format!("注意: {notes}\n"));
        }
    }
    // 一段小节都没有（总闸关着、或勾选的件只剩被关的小节）：不挂空头的「本会话启用了以下工具插件」
    //（收口批二轮评审）。调用方据此判空，消息原样返回。
    if body.trim().is_empty() {
        return String::new();
    }
    let mut out = String::new();
    out.push_str(super::internal_prompts::TOOL_BLOCK_OPEN);
    out.push('\n');
    out.push_str(&super::internal_prompts::PROMPT_TOOL_HEADER.body());
    out.push('\n');
    out.push_str(&body);
    out.push_str(super::internal_prompts::TOOL_BLOCK_CLOSE);
    out
}

/// v0.9.1 需求12：jishu-hub MCP 解析服务全局提示块——会话未勾选任何工具
/// 插件时注入（勾选路径走 render_tool_block，各服务小节已含同款指引），
/// 保证每个智能体每轮消息都能识别解析服务并优先经它调用 MCP 工具。
/// 存在**启用的** [mcp] 插件才产出（与聚合 server 的暴露范围一致）；MCP 解析器总闸关着时不产出
/// （服务条目已回收，智能体照提示去调一个没有的工具）。
pub fn render_hub_mcp_resolver_hint(plugins: &[&ToolPlugin]) -> String {
    render_hub_mcp_resolver_hint_with(plugins, ResolverSwitches::load().mcp)
}

/// [`render_hub_mcp_resolver_hint`] 的本体；`mcp_on` = MCP 解析器总闸开着。
pub fn render_hub_mcp_resolver_hint_with(plugins: &[&ToolPlugin], mcp_on: bool) -> String {
    let has_mcp = mcp_on && plugins.iter().any(|p| p.enabled && p.file.mcp.is_some());
    if !has_mcp {
        return String::new();
    }
    // v0.9.2 用户裁决：用标记包裹，展示面按格式剥离（agent 可见、用户不可见）。
    // v0.9.4 需求9 P2：文案如实两步走——册子上的工具集是 spawn 时静态抄录，
    // hub_mcp_list/hub_mcp_call 先查后调实现热插拔；需求9 补充：任务驱动而非
    // 点名调用。
    // v0.9.5 重构：正文迁 resources/prompts/mcp-hint.md（internal_prompts
    // 版本登记，变更台账见该目录 CHANGELOG.md）。
    format!(
        "{}\n{}\n{}",
        super::internal_prompts::MCP_HINT_OPEN,
        super::internal_prompts::PROMPT_MCP_HINT.body(),
        super::internal_prompts::MCP_HINT_CLOSE
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::manifest::schema::{InfoSection, ManifestKind, ToolSection};

    use crate::agent::manifest::env_test_lock;

    fn tool_plugin_no_tool_section(id: &str) -> ToolPlugin {
        ToolPlugin {
            file: Arc::new(AgentManifestFile {
                schema: 1,
                kind: ManifestKind::Tool,
                info: InfoSection {
                    id: id.to_string(),
                    display_name: id.to_string(),
                    icon: String::new(),
                    install_hint: None,
                    category: None,
                    description: None,
                    form: None,
                },
                probe: None,
                transport: None,
                config: None,
                session: None,
                capabilities: None,
                pi_extension: Some(super::super::manifest::schema::PiExtensionSection {
                    entry: Some("discuss.ts".to_string()),
                    target_agent: "jishu-self".to_string(),
                    tools: vec![],
                }),
                mcp: None,
                panel: None,
                skill: None,
                skills: None,
                tool: None,
            }),
            source_path: PathBuf::from(format!("/agents/{id}.toml")),
            enabled: true,
            installed_cache: std::sync::Mutex::new(None),
        }
    }

    fn tool_plugin(
        id: &str,
        description: &str,
        usage: &str,
        example: Option<&str>,
        notes: Option<&str>,
    ) -> ToolPlugin {
        ToolPlugin {
            file: Arc::new(AgentManifestFile {
                schema: 1,
                kind: ManifestKind::Tool,
                info: InfoSection {
                    id: id.to_string(),
                    display_name: id.to_string(),
                    icon: String::new(),
                    install_hint: None,
                    category: None,
                    description: None,
                    form: None,
                },
                probe: None,
                transport: None,
                config: None,
                session: None,
                capabilities: None,
                pi_extension: None,
                mcp: None,
                panel: None,
                skill: None,
                skills: None,
                tool: Some(ToolSection {
                    description: description.to_string(),
                    usage: usage.to_string(),
                    example: example.map(str::to_string),
                    notes: notes.map(str::to_string),
                }),
            }),
            source_path: PathBuf::from(format!("/agents/{id}.toml")),
            enabled: true,
            installed_cache: std::sync::Mutex::new(None),
        }
    }

    #[test]
    fn render_and_strip_roundtrip() {
        let plugins = [
            tool_plugin(
                "gh",
                "GitHub CLI",
                "gh pr list",
                Some("gh pr view 42"),
                Some("需要登录"),
            ),
            tool_plugin("dingtalk", "钉钉", "dt send --to x", None, None),
        ];
        let refs: Vec<&ToolPlugin> = plugins.iter().collect();
        let block = render_tool_block_with(&refs, &ResolverSwitches::ON);
        assert!(block.starts_with(crate::agent::internal_prompts::TOOL_BLOCK_OPEN));
        assert!(block.ends_with(crate::agent::internal_prompts::TOOL_BLOCK_CLOSE));
        assert!(block.contains("## gh — GitHub CLI"));
        // 无 [probe] 的 fixture → 状态行走「未检测到」分支（引导等效实现）。
        assert!(block.contains("状态: 命令未检测到"));
        assert!(block.contains("用法: gh pr list"));
        assert!(block.contains("示例: gh pr view 42"));
        assert!(block.contains("注意: 需要登录"));
        // 头部话术经 internal_prompts 版本登记（剥离 roundtrip 见其模块测试
        // 与 chat_tests 的 compose 契约测试）。
        assert!(block.contains("本会话启用了以下工具插件"));
    }

    #[test]
    fn tool_manifest_toml_parses_and_validates() {
        let src = r#"
schema = 1
kind = "tool"
[info]
id = "gh"
display_name = "GitHub CLI"
install_hint = "npm i -g @github/cli"
[probe]
command = "gh"
[tool]
description = "GitHub 仓库与 PR 操作"
usage = "gh pr list --repo <owner>/<repo>"
example = "gh pr view 42"
notes = "需要 gh auth login"
"#;
        let file: AgentManifestFile = toml::from_str(src).unwrap();
        assert_eq!(file.kind, ManifestKind::Tool);
        assert!(file.validate().is_ok());

        // tool 形态带 transport → 拒绝
        let bad = r#"
schema = 1
kind = "tool"
[info]
id = "x"
display_name = "X"
[tool]
description = "d"
usage = "u"
[transport]
kind = "cli"
chat_command = ["x", "{prompt}"]
"#;
        let file: AgentManifestFile = toml::from_str(bad).unwrap();
        assert!(file.validate().unwrap_err().contains("[transport]"));

        // agent 形态（缺省 kind）带 [tool] → 拒绝
        let bad2 = r#"
schema = 1
[info]
id = "x"
display_name = "X"
[transport]
kind = "cli"
chat_command = ["x", "{prompt}"]
[tool]
description = "d"
usage = "u"
"#;
        let file: AgentManifestFile = toml::from_str(bad2).unwrap();
        assert!(file.validate().unwrap_err().contains("[tool]"));
    }
    // ── M0/M3 回归测试：staging 迁移 / pending 清扫 / 无 [tool] 段 skip ──

    #[test]
    fn render_includes_mcp_and_skill_sections() {
        // v0.9.0 需求20 第二轮：MCP/Skill 小节渲染 + tool_ids 快照提取兼容。
        // Arc 构造：经 for_test/独立字面量建 manifest（file 是 Arc 不可变）。
        let mcp_plugin = ToolPlugin::for_test(
            std::sync::Arc::new(AgentManifestFile {
                schema: 1,
                kind: ManifestKind::Tool,
                info: InfoSection {
                    id: "mcp-x".to_string(),
                    display_name: "MCP X".to_string(),
                    icon: String::new(),
                    install_hint: None,
                    category: None,
                    description: None,
                    form: None,
                },
                probe: None,
                transport: None,
                config: None,
                session: None,
                capabilities: None,
                pi_extension: None,
                mcp: Some(crate::agent::manifest::schema::McpSection {
                    transport: Default::default(),
                    command: Some("npx".into()),
                    args: None,
                    env: None,
                    url: None,
                    vision_tools: None,
                    headers: None,
                }),
                panel: None,
                skill: None,
                skills: None,
                tool: None,
            }),
            PathBuf::from("/agents/mcp-x.toml"),
            true,
        );
        let skill_plugin = ToolPlugin::for_test(
            std::sync::Arc::new(AgentManifestFile {
                schema: 1,
                kind: ManifestKind::Tool,
                info: InfoSection {
                    id: "skill-y".to_string(),
                    display_name: "Skill Y".to_string(),
                    icon: String::new(),
                    install_hint: None,
                    category: None,
                    description: None,
                    form: None,
                },
                probe: None,
                transport: None,
                config: None,
                session: None,
                capabilities: None,
                pi_extension: None,
                mcp: None,
                panel: None,
                skill: Some(crate::agent::manifest::schema::SkillDecl::One(
                    crate::agent::manifest::schema::SkillSection {
                        description: "自查清单".into(),
                        body: "逐文件检查。".into(),
                    },
                )),
                skills: None,
                tool: None,
            }),
            PathBuf::from("/agents/skill-y.toml"),
            true,
        );
        // v0.9.1 需求12：全局解析服务提示块——启用 [mcp] 插件才有
        //（v0.9.5 mcp-hint v2：注册名以 list 返回为准，不引导拼接前缀）。
        // 总闸显式给「开」：断言的是「有没有启用的 [mcp] 插件」，不看这台机器上的 plugins.json。
        {
            let block = render_hub_mcp_resolver_hint_with(&[&mcp_plugin], true);
            assert!(block.contains("jishu-hub — MCP 解析服务"));
            assert!(block.contains("以 list 返回的名称为准"), "缺注册名如实指引");
            assert!(block.contains("hub_mcp_list"));
            assert!(block.contains("hub_mcp_call"));
            // 无 [mcp] 插件 → 空块。
            let none = render_hub_mcp_resolver_hint_with(&[&skill_plugin], true);
            assert!(none.is_empty());
            // 收口批评审 R-D P1-3：MCP 解析器总闸关了 → 空块（服务条目已回收，不能再叫智能体去调）。
            assert!(render_hub_mcp_resolver_hint_with(&[&mcp_plugin], false).is_empty());
            // 禁用的 [mcp] 插件 → 空块（与聚合 server 暴露范围一致）。
            let mut disabled_mcp = ToolPlugin::for_test(
                std::sync::Arc::new(AgentManifestFile {
                    schema: 1,
                    kind: ManifestKind::Tool,
                    info: InfoSection {
                        id: "mcp-off".to_string(),
                        display_name: "MCP Off".to_string(),
                        icon: String::new(),
                        install_hint: None,
                        category: None,
                        description: None,
                        form: None,
                    },
                    probe: None,
                    transport: None,
                    config: None,
                    session: None,
                    capabilities: None,
                    pi_extension: None,
                    mcp: Some(crate::agent::manifest::schema::McpSection {
                        transport: Default::default(),
                        command: Some("npx".into()),
                        args: None,
                        env: None,
                        url: None,
                        vision_tools: None,
                        headers: None,
                    }),
                    panel: None,
                    skill: None,
                    skills: None,
                    tool: None,
                }),
                PathBuf::from("/agents/mcp-off.toml"),
                false,
            );
            disabled_mcp.enabled = false;
            assert!(render_hub_mcp_resolver_hint_with(&[&disabled_mcp], true).is_empty());
        }

        let block = render_tool_block_with(&[&mcp_plugin, &skill_plugin], &ResolverSwitches::ON);
        assert!(block.contains("## mcp-x — MCP 服务"));
        assert!(block.contains("mcp-x__"));
        assert!(block.contains("## skill-y — Skill"));
        assert!(block.contains("自查清单"));
        assert!(!block.contains("## skill-y — d")); // skill-only 无 [tool] 小节
                                                    // 快照提取：两 id 均入列。
        let (_, ids) = crate::agent::internal_prompts::extract_tool_snapshot(&block);
        assert!(ids.contains(&"mcp-x".to_string()));
        assert!(ids.contains(&"skill-y".to_string()));

        // 收口批评审 R-D P1-3：总闸关着的小节不写——回收侧已经把服务条目 / 技能文件收走了，
        // 写了智能体也用不上。只剩被关的小节的插件整件不进块（快照里也没有它）。
        let mcp_off = render_tool_block_with(
            &[&mcp_plugin, &skill_plugin],
            &ResolverSwitches {
                mcp: false,
                skill: true,
            },
        );
        assert!(!mcp_off.contains("## mcp-x"), "MCP 总闸关：不写 MCP 小节");
        assert!(mcp_off.contains("## skill-y — Skill"), "技能总闸开着：照写");
        let (_, ids) = crate::agent::internal_prompts::extract_tool_snapshot(&mcp_off);
        assert!(!ids.contains(&"mcp-x".to_string()));
        assert!(ids.contains(&"skill-y".to_string()));

        let skill_off = render_tool_block_with(
            &[&mcp_plugin, &skill_plugin],
            &ResolverSwitches {
                mcp: true,
                skill: false,
            },
        );
        assert!(
            !skill_off.contains("## skill-y"),
            "技能总闸关：不写技能小节"
        );
        assert!(!skill_off.contains("skill 文件已在你可访问的 skill 目录中"));
        assert!(
            skill_off.contains("## mcp-x — MCP 服务"),
            "MCP 总闸开着：照写"
        );

        // 收口批二轮评审：勾选的件只剩被总闸关掉的小节 → 一段都不写，也不挂空头的
        //「本会话启用了以下工具插件」（此前块里只有头话术和标记）。
        let all_off = render_tool_block_with(
            &[&mcp_plugin, &skill_plugin],
            &ResolverSwitches {
                mcp: false,
                skill: false,
            },
        );
        assert!(all_off.is_empty(), "没有小节就不该有块：{all_off:?}");

        // 对照：带 [tool] 段的插件，总闸只关掉对应的小节，工具小节照写。
        let both = tool_plugin("both", "d", "u", None, None);
        let block = render_tool_block_with(&[&both], &ResolverSwitches::ON);
        assert!(block.contains("## both — d"));
    }

    #[test]
    fn render_skips_plugin_without_tool_section() {
        // M3：schema 允许 kind=tool 仅含 [pi_extension]——修前 render 的
        // .expect 直接 panic。现在应跳过该插件，块内只有另一个正常插件。
        let pi_only = tool_plugin_no_tool_section("pi-only");
        let normal = tool_plugin("normal", "d", "u", None, None);
        let block = render_tool_block_with(&[&pi_only, &normal], &ResolverSwitches::ON);
        assert!(block.contains("normal"));
        assert!(!block.contains("pi-only"));
    }

    #[test]
    fn session_tools_set_get_and_empty_cleanup() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        // set 校验未知 id 会扫 manifest 目录——用装载目录里不存在的 id 即拒绝
        assert!(set_session_tools("s1", &["no-such-tool".into()]).is_err());
        std::env::remove_var("JISHU_HUB_HOME");
    }

    #[test]
    fn migrate_session_tools_merges_and_clears_source() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        // 直接写 map 文件绕过 unknown-id 校验（迁移逻辑只操作 map）
        let mut map = std::collections::HashMap::new();
        map.insert("pending-1000".to_string(), vec!["tool-a".to_string()]);
        map.insert("target-session".to_string(), vec!["tool-b".to_string()]);
        save_session_tools_map(&map);

        migrate_session_tools("pending-1000", "target-session");
        let merged = get_session_tools("target-session");
        assert!(merged.contains(&"tool-a".to_string()));
        assert!(merged.contains(&"tool-b".to_string()));
        assert!(get_session_tools("pending-1000").is_empty());

        // 幂等：from 不存在时无操作
        migrate_session_tools("pending-1000", "target-session");
        assert_eq!(get_session_tools("target-session").len(), 2);

        // from == to 无操作
        migrate_session_tools("target-session", "target-session");
        assert_eq!(get_session_tools("target-session").len(), 2);
        std::env::remove_var("JISHU_HUB_HOME");
    }

    #[test]
    fn cleanup_stale_pending_sessions_removes_only_pending_keys() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let mut map = std::collections::HashMap::new();
        map.insert("pending-1787962861840".to_string(), vec!["a".to_string()]);
        map.insert("real-session".to_string(), vec!["c".to_string()]);
        save_session_tools_map(&map);

        cleanup_stale_pending_sessions();
        assert!(get_session_tools("pending-1787962861840").is_empty());
        assert_eq!(get_session_tools("real-session"), vec!["c".to_string()]);
        std::env::remove_var("JISHU_HUB_HOME");
    }
}
