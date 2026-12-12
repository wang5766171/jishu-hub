use std::sync::Mutex;

use crate::{agent, AppState};

// ── 会话工具插件（v0.8.1 需求7：+ 菜单勾选 → prompt 注入）──────────────────

/// 会话已启用的工具插件（+ 菜单渲染选中态；仅返回已装载且未禁用的）。
#[derive(serde::Serialize)]
pub(crate) struct SessionToolInfo {
    pub id: String,
    pub display_name: String,
    pub description: String,
    pub usage: String,
    pub enabled: bool,
    /// M3：是否可参与 CLI 注入（有 [tool] 段）。false = 仅 pi 扩展形态
    /// （PiOnly 自适应插件）——前端 + 菜单区分展示，勾选后不会注入说明块。
    pub injectable: bool,
    /// v0.9.0 需求20 第二轮：能力类别（+ 菜单两级分组）——mcp = [mcp] 声明
    ///（经 jishu-hub 结构化通道，注入提示块）；skill = [skill] 声明（已分发
    /// 到 agent skill 目录，注入提示块）；cli = 传统 [tool] 用法注入；
    /// extension = 已装 pi 扩展（v0.9.8 需求5：+ 菜单可引用/消息可点名）。
    pub category: String,
    /// v0.9.8 需求5：@[名] 引用时是否保留消息原文（true=扩展：点名即信息，
    /// 无 hub 侧说明块可注入；false=传统件：剥离原文并注入用法说明块）。
    pub keep_text: bool,
}

#[tauri::command]
pub(crate) fn session_tool_list(
    state: tauri::State<'_, Mutex<AppState>>,
    session_id: String,
) -> Vec<SessionToolInfo> {
    let selected: std::collections::HashSet<String> =
        agent::tool_plugin::get_session_tools(&session_id)
            .into_iter()
            .collect();
    let s = state.lock().unwrap_or_else(|e| e.into_inner());
    let tools = s.tool_plugins.lock().unwrap_or_else(|e| e.into_inner());
    session_tool_entries_with(
        &tools,
        &selected,
        &agent::tool_plugin::ResolverSwitches::load(),
    )
}

/// 会话挂载清单（session_tool_list 命令体；v0.9.8 评审修复轮 R1-5：发送
/// 入口的工具引用解析 [`resolve_tool_refs`] 同源复用——「显示名 → 工具 id」
/// 的归一口径只此一份）。两个总闸按这台机器此刻的开闭算。
fn session_tool_entries(
    tools: &[agent::tool_plugin::ToolPlugin],
    selected: &std::collections::HashSet<String>,
) -> Vec<SessionToolInfo> {
    session_tool_entries_with(
        tools,
        selected,
        &agent::tool_plugin::ResolverSwitches::load(),
    )
}

/// [`session_tool_entries`] 的本体。总闸关着的能力不进清单（收口批评审 R-D P1-3，与
/// `render_tool_block_with` 同一个判据）：MCP 解析器关了，[mcp] 那一类不列；技能解析器关了，技能
/// 那一类不列——列出来勾上也没用（小节不注入、服务条目 / 技能文件已回收）。一件插件只剩被关的
/// 那类小节时整件不列；什么段都没有的（纯 pi 扩展形态）照旧列。
fn session_tool_entries_with(
    tools: &[agent::tool_plugin::ToolPlugin],
    selected: &std::collections::HashSet<String>,
    switches: &agent::tool_plugin::ResolverSwitches,
) -> Vec<SessionToolInfo> {
    // v0.9.8 需求5（合并版，用户裁决「推荐效果一致」）：已装 pi 扩展进
    // 挂载清单（category=extension）——+ 菜单可引用、消息可 @[点名]，
    // 与 Skill 引用同款体验。keep_text=true：@[扩展名] 保留原文不剥离
    //（pi 扩展无 hub 侧工具说明文档可注入，点名本身就是要传给 agent 的
    // 信息——工具可用性由 pi 原生 packages 机制保证，装了就在）。
    let mut list = tools
        .iter()
        .filter(|p| p.enabled)
        .filter_map(|p| {
            let dir_root = p
                .source_path
                .parent()
                .filter(|r| r.file_name().is_some_and(|n| n == p.id()));
            let dir_skills = dir_root
                .map(|r| agent::skill_deploy::dir_source_skills(r, p.id()))
                .unwrap_or_default();
            let has_dir_skill = !dir_skills.is_empty();
            let mcp_visible = switches.mcp && p.file.mcp.is_some();
            let skill_visible = switches.skill && (p.file.skill.is_some() || has_dir_skill);
            let declares = p.file.mcp.is_some() || p.file.skill.is_some() || has_dir_skill;
            let visible = p.file.tool.is_some() || mcp_visible || skill_visible;
            if declares && !visible {
                return None;
            }
            let description = p
                .file
                .tool
                .as_ref()
                .map(|t| t.description.clone())
                .unwrap_or_else(|| {
                    dir_skills
                        .first()
                        .map(|d| d.description.clone())
                        .unwrap_or_default()
                });
            Some(SessionToolInfo {
                id: p.id().to_string(),
                display_name: p.file.info.display_name.clone(),
                description,
                usage: p
                    .file
                    .tool
                    .as_ref()
                    .map(|t| t.usage.clone())
                    .unwrap_or_default(),
                enabled: selected.contains(p.id()),
                injectable: visible,
                category: if mcp_visible {
                    "mcp".to_string()
                } else if skill_visible {
                    "skill".to_string()
                } else {
                    "cli".to_string()
                },
                keep_text: false,
            })
        })
        .collect::<Vec<_>>();
    if let Ok(entries) = agent::extensions_db::registry_list() {
        for e in entries.iter().filter(|e| e.state == "active") {
            list.push(SessionToolInfo {
                id: e.pkg_key.clone(),
                display_name: e.display.clone(),
                description: "pi 扩展（能力随安装自动注入，点名后 agent 优先使用）".to_string(),
                usage: String::new(),
                enabled: selected.contains(&e.pkg_key),
                injectable: true,
                category: "extension".to_string(),
                keep_text: true,
            });
        }
    }
    // 需求7 补充四：混合件 [[agent-tool]] 进挂载清单（插件级聚合）。
    // v0.10.0 需求6-B：用户关了「插件工具调用」扩展后，智能体调不到插件工具——
    // 清单里也不再列（列出来点上去也没用）。
    if crate::extension_deploy::is_bundled_extension_enabled("hub-ext.plugin-invoke") {
        list.extend(agent_tool_session_entries(selected));
    }

    list
}

/// 内联工具引用 `@[显示名]`（v0.8.1 需求7；与前端 TOOL_TOKEN_RE 同式）。
fn tool_ref_names(message: &str) -> impl Iterator<Item = &str> {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"@\[([^\]]+)\]").expect("valid tool ref regex"));
    re.captures_iter(message)
        .map(|cap| cap.get(1).map(|m| m.as_str()).unwrap_or(""))
}

/// 解析一条消息点名的工具（纯函数）：`@[显示名]` 归一为工具 id（清单里
/// 首个同名者；未匹配的引用原样保留在文本里，不产生 id）。
///
/// v0.9.8 评审修复轮 R1-5：路线甲下「本条消息带哪些工具」**完全由消息
/// 文本里的 `@[名]` 决定**——所以它是文本的纯函数，放在所有用户消息出口
/// 的必经点（send_message）解析，任何出口（手动发送 / 回合结束自动发送 /
/// 停止后重发 / 引导补发）都不可能再绕过。此前只有手动发送的出口解析并
/// 写入会话工具集，其余出口直接发原文：文本里带着 `@[工具B]`，B 的说明
/// 块却不注入（注入的仍是上一条消息的工具集）。
pub(crate) fn resolve_tool_refs(message: &str, entries: &[SessionToolInfo]) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for name in tool_ref_names(message) {
        if let Some(tool) = entries.iter().find(|e| e.display_name == name) {
            if !ids.contains(&tool.id) {
                ids.push(tool.id.clone());
            }
        }
    }
    ids
}

/// 按消息文本解析本条消息的工具集；挂载清单由 `entries` **按需**构建。
///
/// v0.9.8 评审修复轮 R2：消息里一个 `@[` 都没有，就不可能点名任何工具——
/// 直接返回空，不去构建挂载清单。此前每次发送都全量重建一遍（逐插件扫
/// 技能目录、开扩展登记库、读物化清单），而绝大多数消息根本不带工具引用。
/// `@[` 是引用语法的固定开头（见 `tool_ref_names` 的正则），这个预判与它同源。
pub(crate) fn resolve_tool_refs_from_message(
    message: &str,
    entries: impl FnOnce() -> Vec<SessionToolInfo>,
) -> Vec<String> {
    if !message.contains("@[") {
        return Vec::new();
    }
    resolve_tool_refs(message, &entries())
}

/// 发送入口确定并写入「本条消息的工具集」（send_message 在组装消息前
/// 调用——见 [`resolve_tool_refs`]）。
///
/// `explicit`：出口显式声明的工具集（编辑重发——文本之外还带着「编辑态
/// 保留的工具」这一意图）；None = 按消息文本解析。
pub(crate) fn apply_turn_tool_set(
    state: &Mutex<AppState>,
    session_id: &str,
    message: &str,
    explicit: Option<Vec<String>>,
) {
    let tool_ids = match explicit {
        None => resolve_tool_refs_from_message(message, || {
            let s = state.lock().unwrap_or_else(|e| e.into_inner());
            let tools = s.tool_plugins.lock().unwrap_or_else(|e| e.into_inner());
            session_tool_entries(&tools, &Default::default())
        }),
        // 编辑重发带着「编辑态保留的工具」：总闸关着的那一类此刻列不出来（服务条目已回收、小节不注入），
        // 停用着的插件同理——和按文本解析走同一条清单，否则消息后面会挂一段空头的工具块（收口批二轮评审）。
        Some(ids) if !ids.is_empty() => {
            let s = state.lock().unwrap_or_else(|e| e.into_inner());
            let tools = s.tool_plugins.lock().unwrap_or_else(|e| e.into_inner());
            let listed: std::collections::HashSet<String> =
                session_tool_entries(&tools, &Default::default())
                    .into_iter()
                    .map(|entry| entry.id)
                    .collect();
            ids.into_iter().filter(|id| listed.contains(id)).collect()
        }
        Some(ids) => ids,
    };
    if let Err(e) = session_set_tools(session_id.to_string(), tool_ids) {
        log::warn!("[send_message] 写入会话工具集失败（本条消息工具不注入）: {e}");
    }
}

/// 需求7 补充四（用户裁决 2026-11-22「自己加的无 UI 工具插件如何引用」）：
/// 启用态 [[agent-tool]] 混合件 → 插件级挂载条目（一件多工具聚合展示工具
/// 名清单）；keep_text=true（工具已由 pi 原生可用，@点名=本轮优先用，同
/// 扩展语义）。数据源=物化清单 agent-tools.json（启用态已过滤），显示名
/// 回退 plugin.toml [plugin].name。
fn agent_tool_session_entries(
    selected: &std::collections::HashSet<String>,
) -> Vec<SessionToolInfo> {
    let tools = agent::plugin::load_agent_tools();
    let manifests = agent::plugin::composed_session_manifests();
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for t in &tools {
        if !seen.insert(t.plugin_id.clone()) {
            continue; // 一件多工具 → 插件级一行
        }
        let (display, desc) = manifests
            .iter()
            .find(|(id, _)| *id == t.plugin_id)
            .map(|(_, m)| {
                let name = m
                    .get("plugin")
                    .and_then(|p| p.get("name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(t.plugin_id.as_str())
                    .to_string();
                let tool_names: Vec<String> = tools
                    .iter()
                    .filter(|x| x.plugin_id == t.plugin_id)
                    .map(|x| x.name.clone())
                    .collect();
                (name, format!("插件工具：{}", tool_names.join(" / ")))
            })
            .unwrap_or_else(|| (t.plugin_id.clone(), "插件工具".to_string()));
        let id = format!("plugin:{}", t.plugin_id);
        out.push(SessionToolInfo {
            id: id.clone(),
            display_name: display,
            description: desc,
            usage: String::new(),
            enabled: selected.contains(&id),
            injectable: true,
            category: "agent-tool".to_string(),
            keep_text: true,
        });
    }
    out
}

/// 收口批评审 R-D P1-3：「+」菜单的挂载清单看两个总闸——关着的那类小节不列（列出来勾上也没用）。
#[cfg(test)]
mod session_tool_entries_tests {
    use super::*;
    use crate::agent::manifest::schema::{
        AgentManifestFile, InfoSection, ManifestKind, McpSection, SkillDecl, SkillSection,
    };
    use crate::agent::tool_plugin::{ResolverSwitches, ToolPlugin};
    use std::path::PathBuf;
    use std::sync::Arc;

    fn plugin(id: &str, mcp: bool, skill: bool) -> ToolPlugin {
        ToolPlugin::for_test(
            Arc::new(AgentManifestFile {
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
                mcp: mcp.then(|| McpSection {
                    transport: Default::default(),
                    command: Some("npx".into()),
                    args: None,
                    env: None,
                    url: None,
                    vision_tools: None,
                    headers: None,
                }),
                panel: None,
                skill: skill.then(|| {
                    SkillDecl::One(SkillSection {
                        description: "自查清单".into(),
                        body: "逐文件检查。".into(),
                    })
                }),
                skills: None,
                tool: None,
            }),
            PathBuf::from(format!("/agents/{id}.toml")),
            true,
        )
    }

    fn ids_of(list: &[SessionToolInfo], prefix: &str) -> Vec<String> {
        list.iter()
            .filter(|e| e.id.starts_with(prefix))
            .map(|e| format!("{}={}", e.id, e.category))
            .collect()
    }

    #[test]
    fn entries_of_a_switched_off_kind_are_not_listed() {
        let tools = [plugin("t-mcp", true, false), plugin("t-skill", false, true)];
        let on = session_tool_entries_with(&tools, &Default::default(), &ResolverSwitches::ON);
        assert_eq!(ids_of(&on, "t-"), ["t-mcp=mcp", "t-skill=skill"]);

        let mcp_off = session_tool_entries_with(
            &tools,
            &Default::default(),
            &ResolverSwitches {
                mcp: false,
                skill: true,
            },
        );
        assert_eq!(
            ids_of(&mcp_off, "t-"),
            ["t-skill=skill"],
            "MCP 总闸关：只剩被关的小节的插件不列"
        );

        let skill_off = session_tool_entries_with(
            &tools,
            &Default::default(),
            &ResolverSwitches {
                mcp: true,
                skill: false,
            },
        );
        assert_eq!(
            ids_of(&skill_off, "t-"),
            ["t-mcp=mcp"],
            "技能总闸关：技能插件不列"
        );

        // 勾着也不列：之前勾上的 MCP 插件，总闸关了以后清单里没有它（@[名] 也解析不到）
        let selected: std::collections::HashSet<String> =
            ["t-mcp".to_string()].into_iter().collect();
        let still_gone = session_tool_entries_with(
            &tools,
            &selected,
            &ResolverSwitches {
                mcp: false,
                skill: false,
            },
        );
        assert!(ids_of(&still_gone, "t-").is_empty());
    }
}

#[cfg(test)]
mod agent_tool_entry_tests {
    use super::*;

    /// 需求7 补充四：物化清单+plugin.toml 名称 → 插件级条目（聚合+keep_text）。
    /// 环境隔离：JISHU_HUB_HOME 指临时目录。
    #[test]
    fn aggregates_plugin_level_entry_with_tool_names() {
        let _guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        std::fs::write(
            tmp.path().join("agent-tools.json"),
            r#"[{"plugin_id":"video-pipeline","name":"video_pipeline","description":"d"},
                {"plugin_id":"video-pipeline","name":"storyboard","description":"d"},
                {"plugin_id":"other","name":"x_tool","description":"d"}]"#,
        )
        .unwrap();
        let pdir = tmp.path().join("plugins").join("video-pipeline");
        std::fs::create_dir_all(&pdir).unwrap();
        std::fs::write(
            pdir.join("plugin.toml"),
            r#"[plugin]
id = "video-pipeline"
name = "视频流水线"
"#,
        )
        .unwrap();

        let entries = agent_tool_session_entries(&Default::default());
        assert_eq!(entries.len(), 2, "插件级聚合：两件两行");
        let first = entries
            .iter()
            .find(|e| e.id == "plugin:video-pipeline")
            .unwrap();
        assert_eq!(first.display_name, "视频流水线", "显示名取 plugin.toml");
        assert_eq!(first.category, "agent-tool");
        assert!(first.keep_text, "点名保留原文（同扩展语义）");
        assert!(first.description.contains("video_pipeline / storyboard"));
        let second = entries.iter().find(|e| e.id == "plugin:other").unwrap();
        assert_eq!(second.display_name, "other", "无 toml 回退插件 id");
        std::env::remove_var("JISHU_HUB_HOME");
    }
}

/// 设置会话启用的工具插件集合（prompt 注入依据；空集合移除条目）。
#[tauri::command]
pub(crate) fn session_set_tools(session_id: String, tool_ids: Vec<String>) -> Result<(), String> {
    // v0.9.8 需求5：tool_ids 可含 pi 扩展 pkg_key（消息点名 @[扩展] 的
    // 归一产物——pill 渲染/编辑重发走 tool_ids 快照）。扩展非 tool_plugins
    // 注册表成员，set_session_tools 的 known 校验会拒——会话启用集记录
    // 点名即可（compose 侧 tool_plugins 匹配自然滤掉，无说明块注入），
    // 此处拆分放行。
    let (extension_ids, plugin_ids): (Vec<String>, Vec<String>) =
        tool_ids.into_iter().partition(|id| {
            // 需求7 补充一：pi 扩展 pkg_key；补充四：agent-tool 混合件
            // plugin:<id>——两者都是 keep_text 点名形态（会话集记录点名，
            // compose 侧 tool_plugins 匹配自然滤掉）。
            id.starts_with("plugin:")
                || (id.starts_with("npm:")
                    && agent::extensions_db::registry_list()
                        .map(|l| l.iter().any(|e| e.pkg_key == *id && e.state == "active"))
                        .unwrap_or(false))
        });
    let _ = extension_ids;
    agent::tool_plugin::set_session_tools(&session_id, &plugin_ids)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool(id: &str, display_name: &str) -> SessionToolInfo {
        SessionToolInfo {
            id: id.to_string(),
            display_name: display_name.to_string(),
            description: String::new(),
            usage: String::new(),
            enabled: false,
            injectable: true,
            category: "cli".to_string(),
            keep_text: false,
        }
    }

    /// v0.9.8 评审修复轮 R1-5：发送入口统一解析工具引用——`@[显示名]`
    /// 归一为工具 id（按出现顺序，重复只算一次）；未匹配的引用不产生 id；
    /// 没有引用 = 本条不带工具（所见即所得）。
    #[test]
    fn resolve_tool_refs_matches_display_names_in_order() {
        let entries = [tool("tool-a", "甲工具"), tool("npm:ext-b", "乙扩展")];
        assert_eq!(
            resolve_tool_refs("请用 @[甲工具] 和 @[乙扩展]", &entries),
            vec!["tool-a".to_string(), "npm:ext-b".to_string()]
        );
        assert_eq!(
            resolve_tool_refs("@[甲工具] 再 @[甲工具] 还有 @[不存在的]", &entries),
            vec!["tool-a".to_string()]
        );
        assert_eq!(
            resolve_tool_refs("这条消息没有引用", &entries),
            Vec::<String>::new()
        );
    }

    /// v0.9.8 评审修复轮 R2：消息里没有 `@[` 就不构建挂载清单（逐插件扫
    /// 技能目录、开扩展登记库、读物化清单）；有引用才构建并解析。
    #[test]
    fn message_without_tool_ref_does_not_build_mount_catalog() {
        let never = || -> Vec<SessionToolInfo> {
            panic!("消息里没有 `@[`，不应构建挂载清单")
        };
        assert_eq!(
            resolve_tool_refs_from_message("这条消息没有引用", never),
            Vec::<String>::new()
        );
        assert_eq!(
            resolve_tool_refs_from_message("", never),
            Vec::<String>::new()
        );
        // 形似但不是引用语法：同样不构建。
        assert_eq!(
            resolve_tool_refs_from_message("邮箱 a@b.com / [@] 反着写", never),
            Vec::<String>::new()
        );

        let built = std::cell::Cell::new(false);
        let ids = resolve_tool_refs_from_message("请用 @[甲工具]", || {
            built.set(true);
            vec![tool("tool-a", "甲工具")]
        });
        assert_eq!(ids, vec!["tool-a".to_string()]);
        assert!(built.get(), "有引用才构建清单");
        // 有引用但清单里没人叫这个名：清单构建了，结果为空。
        assert_eq!(
            resolve_tool_refs_from_message("@[不存在的]", || vec![tool("tool-a", "甲工具")]),
            Vec::<String>::new()
        );
    }
}
