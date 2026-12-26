use std::collections::HashMap;
use std::sync::Mutex;

use tauri::Manager;

use crate::{agent, with_app_state, AppState};

// ── 插件管理（v0.8.1 需求2/3：统一插件模型的管理面）─────────────────────────

/// 插件清单（含 manifest 加载错误，插件页一并渲染）。v0.8.1 需求7：
/// 合并工具插件（kind = "tool"，不进 AgentRegistry，经 AppState 装载快照）。
#[derive(serde::Serialize)]
pub(crate) struct PluginListResult {
    pub plugins: Vec<agent::plugin::PluginDescriptor>,
    pub manifest_errors: Vec<(String, String)>,
}

#[tauri::command]
pub(crate) fn plugin_list(state: tauri::State<'_, Mutex<AppState>>) -> PluginListResult {
    let s = state.lock().unwrap_or_else(|e| e.into_inner());
    let mut plugins = s.registry.list_plugins();
    plugins.extend(
        s.tool_plugins
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(agent::plugin::tool_descriptor),
    );
    PluginListResult {
        plugins,
        manifest_errors: s.registry.manifest_errors.clone(),
    }
}

/// 锁内热重建 registry（启停/删除/重载/创建的生效通道）：Arc 替换原子完成，
/// 在途命令用旧实例完成请求（最终一致）；运行中会话进程表在 ChatState
/// 不受影响。重建后保留旧健康缓存并广播 `plugins-changed`——前端
/// AgentContext 据此重拉智能体列表并把仍指向已禁用智能体的记忆选择
/// 迁移到可用项（GUI 反馈 3：禁用后全局选择面必须同步收口）。
/// 需求7：工具插件装载快照（AppState.tool_plugins）随同一 plugins.json
/// 启停集合同步重载。
pub(super) fn rebuild_registry(
    app: &tauri::AppHandle,
    state: &tauri::State<'_, Mutex<AppState>>,
) -> Vec<String> {
    // v0.8.1 M6：装载与探测预热在拿 AppState 锁**之前**完成——工具插件的
    // installed() 首次探测会同步 spawn where/--version，放锁内会阻塞所有命令。
    let disabled: std::collections::HashSet<String> = agent::plugin::load_plugin_config()
        .disabled
        .iter()
        .cloned()
        .collect();
    let reloaded_tools = agent::tool_plugin::load_tool_plugins(&disabled);
    for p in &reloaded_tools {
        let _ = p.installed();
    }
    let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
    let previous = s.registry.clone();
    let rebuilt = std::sync::Arc::new(agent::AgentRegistry::new());
    rebuilt.retain_health_from(&previous);
    s.registry = rebuilt;
    *s.tool_plugins.lock().unwrap_or_else(|e| e.into_inner()) = reloaded_tools;
    use tauri::Emitter;
    let _ = app.emit("plugins-changed", ());
    // v0.9.0 需求1 P2：插件集变化后同步四家 MCP 条目（注入/回收，锁外执行）。
    let _ = crate::agent::mcp_inject::sync_hub_mcp_entries();
    // v0.9.0 需求20：skill 分发随插件启停同步。
    let _ = crate::agent::skill_deploy::sync_skill_deployments(false);
    // v0.9.0 需求2：pi 扩展部署随插件启停同步。
    crate::agent::pi_deploy::ensure_pi_extension_deployments();
    // v0.9.5 需求5：npm 扩展包注册（settings.json packages）随插件启停
    // 对齐——禁用即摘条目（扩展不装载，含事件钩子），启用即补钉定源。
    crate::agent::plugin::sync_pi_packages_with_plugins();
    // 需求4 D4-8：扩展统一登记簿随插件/启停/装卸变化对账（注册面∪
    // [[adapt]] 关系表∪级联停用——索引层，失败不阻断装载）。
    crate::agent::extensions_db::sync_all();
    // v0.10.0 需求6-B：随包单文件扩展随启停对齐（关 = 删掉部署文件并摘注册，开 = 补装并注册）。
    // 引擎装载的是磁盘上的文件，所以启用集在进程启动签名里按文件算（`process_config_tag`）：
    // 文件真动了签名才变，旧签名的空闲进程（含预连接池里的）在下次发话时被换掉，新起的会话
    // 装载的就是现在的集合；正在跑的那一轮不受影响，到它结束才变。没对齐的那些原因返回给调用方。
    crate::extension_deploy::sync_bundled_extensions()
}

/// 启停插件并热生效（core 插件拒绝；写 plugins.json 持久化；agent 与 tool
/// 插件共用同一启停集合——known ids 含两类）。
/// 需求25 P2：混合插件确认卡「启用/暂不」复用本命令——成功后顺带清除
/// `<id>/.pending-confirm` 安装标记（幂等，非混合插件无该文件则无操作）。
#[tauri::command]
pub(crate) fn plugin_set_enabled(
    app: tauri::AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    plugin_id: String,
    enabled: bool,
) -> Result<(), String> {
    agent::plugin::set_plugin_enabled(&plugin_id, enabled)?;
    let unsynced = rebuild_registry(&app, &state);
    agent::plugin::clear_pending_confirm_marker(&plugin_id);
    // v0.9.7 需求12：预连接插件开关联动（禁用即杀池/启用即重建）——非该
    // 插件的启停也可能间接影响（registry 重建），统一走一次联动（幂等）。
    let _ = with_app_state(&state, |s| {
        crate::preconnect::on_settings_changed(&s.registry)
    });
    if unsynced.is_empty() {
        log::info!(
            "[plugin] {} {}d (registry rebuilt)",
            plugin_id,
            if enabled { "enable" } else { "disable" }
        );
        Ok(())
    } else {
        // 账本已经记了、注册表也重建了，只是随包扩展部署到智能体目录的文件没对齐：
        // 把后端的原因原样给界面（收口批二轮评审 P1-4——此前删文件失败是不出声的）
        for reason in &unsynced {
            log::warn!("[plugin] {plugin_id} 启停后随包扩展没对齐：{reason}");
        }
        Err(unsynced.join("；"))
    }
}

/// 卸载 manifest 插件（删除其 toml 文件 + 清理启停配置 + 热重建）。
/// 内建插件拒绝；系统插件拒绝（v0.9.0 需求1 二期——随包分发、启动幂等
/// 重部署，卸载是无操作）；有活跃会话的插件拒绝（避免进程孤儿化——先结束会话）。
#[tauri::command]
pub(crate) fn plugin_remove(
    app: tauri::AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    plugin_id: String,
) -> Result<(), String> {
    // 解析来源文件路径（agent 与 tool 两类 manifest 插件均可卸载；内建拒绝）。
    let source_path = {
        let s = state
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?;
        let mut descriptors = s.registry.list_plugins();
        descriptors.extend(
            s.tool_plugins
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .map(agent::plugin::tool_descriptor),
        );
        let descriptor = descriptors
            .into_iter()
            .find(|p| p.id == plugin_id)
            .ok_or_else(|| format!("Unknown plugin: {plugin_id}"))?;
        if descriptor.core {
            return Err(format!(
                "Plugin {plugin_id} is the core engine and cannot be removed"
            ));
        }
        if agent::plugin::is_system_plugin(&plugin_id) {
            return Err(format!(
                "Plugin {plugin_id} is a system plugin and cannot be removed"
            ));
        }
        // v0.10.0 收口批（评审 P1）：随包扩展不能卸载——判据与命令行共用一份
        // （它的清单每次启动都会补回来，而卸载会顺手清掉停用标记，等于把用户刚关掉的扩展悄悄打开）。
        if let Some(reason) = crate::extension_deploy::refuse_removing_bundled(&plugin_id) {
            return Err(reason);
        }
        descriptor
            .source_path
            .ok_or_else(|| format!("Plugin {plugin_id} is builtin and cannot be removed"))?
    };

    // 活跃会话检查：agent 插件的进程仍在运行时拒绝卸载（tool 插件无进程）。
    {
        use tauri::Manager;
        let chat_state = app.state::<Mutex<crate::chat::ChatState>>();
        let s = chat_state
            .lock()
            .map_err(|_| "Chat state lock poisoned".to_string())?;
        let active = s
            .processes
            .values()
            .filter(|p| p.agent_id == plugin_id)
            .count();
        if active > 0 {
            return Err(format!(
                "Plugin {plugin_id} has {active} active session(s); stop them before removing"
            ));
        }
    }

    // 需求14 测试期修复（T14R，同 CLI remove）：目录形态删整目录防附带文件
    //（bridge.js 等）孤儿残留；单文件形态维持删文件。
    let source = std::path::Path::new(&source_path);
    let is_dir_form = source
        .file_name()
        .map(|n| n == "plugin.toml")
        .unwrap_or(false)
        && source
            .parent()
            .and_then(|p| p.file_name())
            .map(|n| n == plugin_id.as_str())
            .unwrap_or(false);
    if is_dir_form {
        let dir = source.parent().expect("plugin.toml has parent");
        // 删目录只走 safe_delete（根 = 组合插件根；去向回收站；v0.10.3 需求32）
        crate::safe_delete::remove_under(
            dir,
            &[agent::plugin::composed_plugins_dir()],
            crate::safe_delete::DeleteOrigin::user("卸载插件"),
        )
        .map_err(|e| format!("Cannot remove {}: {e}", dir.display()))?;
    } else {
        std::fs::remove_file(source).map_err(|e| format!("Cannot remove {source_path}: {e}"))?;
    }
    agent::plugin::forget_plugin_disabled(&plugin_id); // 清 disabled 引用（T16 同款）
                                                       // 04-R3：卸载后刷新 agent-tool 物化清单——load_agent_tools 读物化文件
                                                       //（非即时扫描），不刷新会残留幽灵工具名（spawn 白名单脏 + 直呼报
                                                       // unknown，直到下次启停/重启）。三卸载链（本处/market_uninstall/CLI
                                                       // remove）同收口。
    agent::plugin::materialize_agent_tools();
    rebuild_registry(&app, &state);
    log::info!("[plugin] removed {} ({})", plugin_id, source_path);
    Ok(())
}

/// 重扫描 manifest 目录并热重建（手工放置/删除文件后的刷新入口）。
#[tauri::command]
pub(crate) fn plugin_reload(app: tauri::AppHandle, state: tauri::State<'_, Mutex<AppState>>) {
    rebuild_registry(&app, &state);
}

/// 可视化创建 manifest 插件（v0.8.1 需求6）：前端表单 → manifest JSON →
/// 校验 → 后端生成 TOML（转义由 serde 承担，前端零拼 TOML）→ 安装 → 热重建。
#[derive(serde::Serialize)]
pub(crate) struct PluginCreated {
    pub id: String,
    pub path: String,
}

#[tauri::command]
pub(crate) fn plugin_create(
    app: tauri::AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    manifest: serde_json::Value,
) -> Result<PluginCreated, String> {
    let file: agent::manifest::schema::AgentManifestFile =
        serde_json::from_value(manifest).map_err(|e| format!("invalid manifest payload: {e}"))?;
    file.validate()?;
    let content_toml =
        toml::to_string_pretty(&file).map_err(|e| format!("cannot serialize manifest: {e}"))?;
    let (id, path) = agent::plugin::install_manifest_file(&file, &content_toml)?;
    rebuild_registry(&app, &state);
    Ok(PluginCreated {
        id,
        path: path.to_string_lossy().to_string(),
    })
}

/// 编辑模式：读取已装 manifest 插件的当前 manifest（表单预填数据源）。
#[tauri::command]
pub(crate) fn plugin_get(
    state: tauri::State<'_, Mutex<AppState>>,
    plugin_id: String,
) -> Result<serde_json::Value, String> {
    let _s = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    // agent 与 tool 两类 manifest 插件都在 ~/.jishu-hub/agents/ 下——直接按
    // 文件名读（<id>.toml），与装载同源。v0.9.4 需求3：目录形式插件
    //（plugins/<id>/plugin.toml，文件夹式 skill 等）回退读该处，并把
    // skills/<name>/SKILL.md 注入为 [[skill]] 条目——表单可编辑（保存时
    // plugin_update 目录形式路径写回，见下）。
    let single = agent::manifest::manifest_dir().join(format!("{plugin_id}.toml"));
    let dir_form = agent::manifest::hub_home()
        .join("plugins")
        .join(&plugin_id)
        .join("plugin.toml");
    let (path, is_dir_form) = if single.is_file() {
        (single, false)
    } else if dir_form.is_file() {
        (dir_form, true)
    } else {
        return Err(format!("cannot read {}: file not found", single.display()));
    };
    let content = std::fs::read_to_string(&path)
        .map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    let mut file: agent::manifest::schema::AgentManifestFile =
        toml::from_str(&content).map_err(|e| format!("stored manifest is invalid: {e}"))?;
    if is_dir_form && file.skill.is_none() {
        let root = path.parent().expect("plugin.toml has parent");
        let entries: Vec<agent::manifest::schema::SkillEntry> =
            agent::skill_deploy::dir_source_skills(root, &plugin_id)
                .into_iter()
                .map(|e| {
                    // dir_name = <pid>__<name> → 还原 skill 名；content 重析
                    // frontmatter（name/description/body 三字段回填表单）。
                    let name = e
                        .dir_name
                        .strip_prefix(&format!("{plugin_id}__"))
                        .unwrap_or(&e.dir_name)
                        .to_string();
                    let parsed = crate::commands::skill_import::parse_skill_md(&e.content, &name);
                    agent::manifest::schema::SkillEntry {
                        name,
                        description: parsed.description,
                        body: parsed.body,
                    }
                })
                .collect();
        if !entries.is_empty() {
            file.skill = Some(agent::manifest::schema::SkillDecl::Many(entries));
        }
    }
    let mut value = serde_json::to_value(&file).map_err(|e| e.to_string())?;
    // 需求22 确认89：表单打开时的内容快照（名字 → SHA-256），保存时随
    // skill_expect 带回——文件在表单开着时被别处改过、又在表单里改了描述，
    // 保存前要提示「听表单」。未知键对 parseManifest 透明（表单只认认识的键）。
    if is_dir_form {
        if let Some(obj) = value.as_object_mut() {
            let skills_root = path
                .parent()
                .expect("plugin.toml has parent")
                .join("skills");
            let files: Vec<serde_json::Value> =
                crate::commands::skill_save::skill_file_hashes(&skills_root, &plugin_id)
                    .into_iter()
                    .map(|(name, hash)| serde_json::json!({ "name": name, "hash": hash }))
                    .collect();
            obj.insert("skill_files".to_string(), serde_json::Value::Array(files));
        }
    }
    Ok(value)
}

/// 编辑模式：校验 → 覆盖写回原文件 → 热重建。id 不可变（后端防御：
/// v0.9.3 需求13 C3：新建组合插件向导落点——保存清单并广播 plugins-changed
///（前端 loader 热重建，新插件即时出现在插件中心与会话区）。
#[tauri::command]
pub(crate) fn composed_plugin_save(
    app: tauri::AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    id: String,
    toml: String,
) -> Result<(), String> {
    agent::plugin::save_composed_manifest(&id, &toml)?;
    // 需求14 补齐：保存后重建 registry——plugin_list 才能看到新插件
    //（外观页 enabledIds 过滤依赖 plugin_list；不重建则新装主题不可见）。
    rebuild_registry(&app, &state);
    Ok(())
}

/// 需求25 P2 安全阀：混合插件安装待确认清单——扫描 `plugins/*/.pending-confirm`
/// 标记（CLI `plugins add-hybrid` 落盘；CLI 是独立进程发不了广播，标记文件即
/// 跨进程信箱）。前端确认卡轮询读取；「启用/暂不」经 plugin_set_enabled
/// 落地并顺带清除标记。无待确认项返回空数组（轮询轻量）。
#[tauri::command]
pub(crate) fn plugin_confirm_pending() -> Vec<agent::plugin::PendingHybridPlugin> {
    agent::plugin::pending_confirm_list()
}

/// 混合插件预览代码写入（v0.9.5 需求1（原需求26）2b）：向导编辑器源码 →
/// `plugins/.preview/component.js`（assetProtocol scope 内的隐藏目录，
/// 无 plugin.toml 不会破插件扫描；原子写）→ 返回指纹（内容长度+毫秒时戳，
/// 前端 loadHybridComponent 按指纹热更重注入）。预览链完全复用正式装载
/// 链（非沙箱——评审 P1-6：iframe 沙箱与 CSP/assetProtocol 冲突）。
#[tauri::command]
pub(crate) fn hybrid_preview_write(source: String) -> Result<String, String> {
    let dir = agent::plugin::composed_plugins_dir().join(".preview");
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create preview dir: {e}"))?;
    let fingerprint = format!("{}-{}", source.len(), crate::util::now_ms());
    let target = dir.join("component.js");
    crate::util::atomic_write(&target, source.as_bytes())
        .map_err(|e| format!("cannot write preview component: {e}"))?;
    Ok(fingerprint)
}

/// v0.9.3 需求13 C3：删除用户组合插件（内置拒绝）并广播。
/// 用户实测补修（2026-11-15「删除后卡片残留」）：补 rebuild_registry——
/// 修前只删盘+emit，registry 仍含已删件，插件页 refresh 读旧数据卡片
/// 不消失（plugin_remove 同位置有 rebuild，本命令漏配对）。
#[tauri::command]
pub(crate) fn composed_plugin_delete(
    app: tauri::AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    id: String,
) -> Result<(), String> {
    agent::plugin::delete_composed_plugin(&id)?;
    rebuild_registry(&app, &state);
    Ok(())
}

/// v0.9.3 需求13 C1：组合式清单扫描（toml→JSON，前端组合引擎装配）。
/// 形状契约：`[{ id, manifest }]` 对象数组（元组会序列化成 `[id, manifest]`
/// 数组——前端 loader 形状不匹配致组合清单全军覆没，测试期用户实测踩坑）。
/// v0.10.1 需求1 C-3「同装去重」：和内置会话插件同 id 的已装件不交出去（内置登记优先，
/// 与插件清单同一条规矩）。
#[tauri::command]
pub(crate) fn composed_plugin_manifests() -> Result<Vec<serde_json::Value>, String> {
    Ok(
        agent::plugin::composed_manifests_for_frontend(agent::plugin::composed_session_manifests())
            .into_iter()
            .map(|(id, manifest)| serde_json::json!({ "id": id, "manifest": manifest }))
            .collect(),
    )
}

/// v0.9.3 需求12 P1：插件配置面——全量读取（前端与 defaults 合并）。
#[tauri::command]
pub(crate) fn plugin_config_get_all(
) -> Result<HashMap<String, HashMap<String, serde_json::Value>>, String> {
    Ok(agent::plugin_options::load_all())
}

/// v0.9.3 需求12 P1：覆写某插件配置组（原子落盘 + 广播 plugins-config-changed，
/// 前端订阅即时生效）。值合法性由前端按 configSchema 校验。
#[tauri::command]
pub(crate) fn plugin_config_set(
    app: tauri::AppHandle,
    plugin_id: String,
    values: HashMap<String, serde_json::Value>,
) -> Result<(), String> {
    agent::plugin_options::set_values(&plugin_id, values)?;
    // v0.9.7 需求12：预连接池深配置变更即时生效（补/缩/关）。
    if let Some(state) = app.try_state::<Mutex<AppState>>() {
        let _ = with_app_state(&state, |s| {
            crate::preconnect::on_settings_changed(&s.registry)
        });
    }
    use tauri::Emitter;
    let _ = app.emit(
        "plugins-config-changed",
        serde_json::json!({ "pluginId": plugin_id }),
    );
    Ok(())
}

/// v0.9.7 需求12：预连接焦点声明（前端启动/切标签触发，幂等）——对当前
/// 焦点标签项目维持 jishu agent 预连接池（深浅/开关跟随插件配置）。
#[tauri::command]
pub(crate) fn plugin_preconnect_focus(
    state: tauri::State<'_, Mutex<AppState>>,
    project_path: String,
) -> Result<(), String> {
    if project_path.trim().is_empty() {
        return Ok(());
    }
    with_app_state(&state, |s| {
        crate::preconnect::ensure_focus(&s.registry, &project_path);
    })
}

/// v0.9.7 需求12 补充（用户裁决）：关闭标签/无焦点项目时显式清空预连接池
///（幂等——随后的焦点切换会按新标签重建；主路径已由切换链覆盖，此处为
/// 显式释放语义+空态兜底）。
#[tauri::command]
pub(crate) fn plugin_preconnect_clear() -> Result<(), String> {
    crate::preconnect::shutdown_all("tab-closed");
    Ok(())
}

/// manifest.info.id 必须等于 plugin_id——文件名/会话归属/启停配置都以 id
/// 为 key，改名等于换插件，请卸载后新建）。
/// 源码读取结果（需求14 M4 R8：前端 fetch 插件文件会被 CSP connect-src 拦
///——无 asset 源，IPC 读取是唯一通路且顺带做目录越界校验）。
#[derive(Debug, serde::Serialize)]
pub(crate) struct PluginReadFile {
    pub path: String,
    pub content: String,
}

/// 读取插件源码文件（需求14 M4 G9 源码视图/编辑数据源）。
/// 需求14 补齐：保存主题资产文件（背景图等）——base64 解码写入插件目录。
#[tauri::command]
pub(crate) fn plugin_save_theme_asset(
    app: tauri::AppHandle,
    plugin_id: String,
    file_name: String,
    base64: String,
) -> Result<(), String> {
    let dir = agent::plugin::composed_plugins_dir().join(&plugin_id);
    if !dir.is_dir() {
        return Err(format!("plugin directory not found: {}", dir.display()));
    }
    // 安全校验：仅允许常见图片扩展名，拒绝路径分隔。
    let ext = file_name
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if !["jpg", "jpeg", "png", "webp", "gif", "svg"].contains(&ext.as_str()) {
        return Err(format!(
            "unsupported asset type: .{ext} (allowed: jpg/png/webp/gif/svg)"
        ));
    }
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err("invalid file name".to_string());
    }
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&base64)
        .map_err(|e| format!("base64 decode: {e}"))?;
    if bytes.len() > 10 * 1024 * 1024 {
        return Err("asset too large (max 10MB)".to_string());
    }
    crate::util::atomic_write(&dir.join(&file_name), &bytes)
        .map_err(|e| format!("cannot write {file_name}: {e}"))?;
    // 需求14 修复：广播让 loader 重扫目录——背景图写入后 _files 清单才会
    // 包含它，主题 CSS 的 url(@file:) 才能被展开。
    use tauri::Emitter;
    let _ = app.emit("plugins-changed", ());
    Ok(())
}

/// 需求14 补齐（GUI 主题向导）：写插件目录内的 theme.css——向导产出的
/// 颜色配置落盘（与 hybrid_plugin_save 配合：先 save 存 TOML，再此写 CSS）。
#[tauri::command]
pub(crate) fn plugin_write_theme_css(
    app: tauri::AppHandle,
    plugin_id: String,
    css: String,
) -> Result<(), String> {
    let dir = agent::plugin::composed_plugins_dir().join(&plugin_id);
    if !dir.is_dir() {
        return Err(format!("plugin directory not found: {}", dir.display()));
    }
    crate::util::atomic_write(&dir.join("theme.css"), css.as_bytes())
        .map_err(|e| format!("cannot write theme.css: {e}"))?;
    use tauri::Emitter;
    let _ = app.emit("plugins-changed", ());
    Ok(())
}

/// 寻址双落点同 plugin_update：目录形态 plugins/<id>/<file> 优先；单文件
/// 形态 agents/<id>.toml 仅接受虚拟名 "plugin.toml"。安全边界：file 只允许
/// 浅层普通文件名（拒绝路径分隔/父目录段/点开头），不越出插件自身目录。
#[tauri::command]
pub(crate) fn plugin_read_file(plugin_id: String, file: String) -> Result<PluginReadFile, String> {
    if file.is_empty()
        || file.contains('/')
        || file.contains('\\')
        || file.contains("..")
        || file.starts_with('.')
    {
        return Err(format!("非法文件名: {file}（仅限插件目录内文件）"));
    }
    let read = |path: std::path::PathBuf| -> Result<PluginReadFile, String> {
        let content = std::fs::read_to_string(&path)
            .map_err(|e| format!("cannot read {}: {e}", path.display()))?;
        Ok(PluginReadFile {
            path: path.to_string_lossy().to_string(),
            content,
        })
    };
    // 目录形态（组合/混合/目录式 A 家族）：plugins/<id>/<file>。
    let composed = agent::plugin::composed_plugins_dir()
        .join(&plugin_id)
        .join(&file);
    if composed.is_file() {
        return read(composed);
    }
    // 单文件形态（agents/<id>.toml）：仅清单本体，虚拟名 plugin.toml。
    if file == "plugin.toml" {
        let single = agent::manifest::manifest_dir().join(format!("{plugin_id}.toml"));
        if single.is_file() {
            return read(single);
        }
    }
    Err(format!("文件不存在：{plugin_id}/{file}"))
}

#[tauri::command]
pub(crate) fn plugin_update(
    app: tauri::AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    plugin_id: String,
    manifest: serde_json::Value,
    // 需求22 确认89：表单打开时的 SKILL.md 内容快照（技能名 → SHA-256）与
    // 「听表单」确认位。冲突且未确认时整笔拒绝（错误串带
    // SKILL_FILE_CHANGED: 前缀，前端弹确认卡后带 confirmOverwrite 重试）。
    skill_expect: Option<HashMap<String, String>>,
    confirm_overwrite: Option<bool>,
) -> Result<PluginCreated, String> {
    let mut file: agent::manifest::schema::AgentManifestFile =
        serde_json::from_value(manifest).map_err(|e| format!("invalid manifest payload: {e}"))?;
    if file.info.id != plugin_id {
        return Err(format!(
            "plugin id cannot change on edit (file is {plugin_id:?}, manifest declares {:?}) — \
             remove and re-create instead",
            file.info.id
        ));
    }
    file.validate()?;
    // v0.9.4 需求3：目录形式插件（agents/ 无、plugins/<id>/plugin.toml 有）
    // → 写回该处并剥离 [skill] 段（目录源文件即权威）；表单 skill 条目
    // 逐个渲染覆写 skills/<name>/SKILL.md（附件不动）。
    let single = agent::manifest::manifest_dir().join(format!("{plugin_id}.toml"));
    let dir_toml = agent::manifest::hub_home()
        .join("plugins")
        .join(&plugin_id)
        .join("plugin.toml");
    let (path, dir_form) = if single.exists() {
        (single, false)
    } else if dir_toml.exists() {
        (dir_toml, true)
    } else {
        return Err(format!("plugin file not found: {}", single.display()));
    };
    let skill_entries = if dir_form { file.skill.take() } else { None };
    let content_toml =
        toml::to_string_pretty(&file).map_err(|e| format!("cannot serialize manifest: {e}"))?;
    crate::util::atomic_write(&path, content_toml.as_bytes())
        .map_err(|e| format!("cannot write {}: {e}", path.display()))?;
    if let Some(decl) = skill_entries {
        let root = path
            .parent()
            .expect("plugin.toml has parent")
            .join("skills");
        // 需求22 确认89：没改不写、写就写全（只换描述与正文）、文件在表单
        // 打开后变过先提示听表单。规则与冲突闸都在 skill_save（单测覆盖），
        // 这里只接线。
        crate::commands::skill_save::apply_skill_form_edits(
            &root,
            &plugin_id,
            &decl.entries(),
            skill_expect.as_ref(),
            confirm_overwrite.unwrap_or(false),
        )?;
    }
    rebuild_registry(&app, &state);
    log::info!("[plugin] updated {} ({})", plugin_id, path.display());
    Ok(PluginCreated {
        id: plugin_id,
        path: path.to_string_lossy().to_string(),
    })
}

/// 需求22 确认90：归属登记 v2 里「启用前就在」的技能副本分布（技能目录名 →
/// agent 列表）——技能卡「这个技能在某几处的副本是你自己放的，禁用插件后
/// 还在」提示的数据源。只读登记表，失败不阻断（前端空表即不露提示）。
#[derive(serde::Serialize)]
pub(crate) struct SkillPreexistingCopy {
    pub dir_name: String,
    pub agents: Vec<String>,
}

#[tauri::command]
pub(crate) fn skill_preexisting_copies() -> Vec<SkillPreexistingCopy> {
    agent::skill_deploy::preexisting_copies()
        .into_iter()
        .map(|(dir_name, agents)| SkillPreexistingCopy { dir_name, agents })
        .collect()
}

/// v0.9.4 需求3：文件夹形式创建 skill 插件——manifest（含表单 skill 条目，
/// 校验后剥离 [skill] 段）落 `plugins/<id>/plugin.toml`；skill_dir 整目录
/// 复制到 `plugins/<id>/skills/<skill_name>/`，SKILL.md 以首条 skill 条目
/// 渲染覆写（表单可编辑语义）。分发走目录形式源镜像同步（含附属文件）。
#[tauri::command]
pub(crate) fn plugin_create_skill_folder(
    app: tauri::AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    manifest: serde_json::Value,
    skill_dir: String,
    skill_name: String,
) -> Result<PluginCreated, String> {
    let mut file: agent::manifest::schema::AgentManifestFile =
        serde_json::from_value(manifest).map_err(|e| format!("invalid manifest payload: {e}"))?;
    file.validate()?;
    // 首条 skill 条目 → SKILL.md 渲染（name 空则用插件 id，对齐单数形态
    // 部署目录名语义）；随后剥离 [skill] 段（目录源文件即权威，避免双源）。
    let skill_md = file.skill.as_ref().and_then(|decl| {
        decl.entries().into_iter().next().map(|(name, desc, body)| {
            agent::skill_deploy::render_skill_md(name.unwrap_or(&file.info.id), desc, body)
        })
    });
    file.skill = None;
    let content_toml =
        toml::to_string_pretty(&file).map_err(|e| format!("cannot serialize manifest: {e}"))?;
    let skill_src = std::path::PathBuf::from(&skill_dir);
    if !skill_src.is_dir() {
        return Err(format!("skill folder not found: {skill_dir}"));
    }
    let (id, path) = agent::plugin::install_skill_folder_plugin(
        &file,
        &content_toml,
        &skill_src,
        &skill_name,
        &skill_md.ok_or("folder skill manifest must declare the [skill] entry")?,
    )?;
    rebuild_registry(&app, &state);
    Ok(PluginCreated {
        id,
        path: path.to_string_lossy().to_string(),
    })
}

/// 预览目录绝对路径（2b：前端 loadHybridComponent 的 dir 参数——拼 asset URL）。
#[tauri::command]
pub(crate) fn hybrid_preview_dir() -> Result<String, String> {
    Ok(agent::plugin::composed_plugins_dir()
        .join(".preview")
        .to_string_lossy()
        .into_owned())
}

/// 混合插件 GUI 保存（v0.9.5 需求1（原需求26）3b）：向导产物落盘
/// plugins/<id>/（plugin.toml + component.js）——TOML 走 save_composed_manifest
/// 守卫，代码原子写；默认禁用 + `.pending-confirm` 标记（对齐 add-hybrid
/// 安全哲学：含代码的插件经确认卡启用，预览过也要确认）；广播热重建。
#[tauri::command]
pub(crate) fn hybrid_plugin_save(
    app: tauri::AppHandle,
    id: String,
    toml: String,
    component_js: String,
) -> Result<(), String> {
    agent::plugin::save_composed_manifest(&id, &toml)?;
    let dir = agent::plugin::composed_plugins_dir().join(&id);
    crate::util::atomic_write(&dir.join("component.js"), component_js.as_bytes())
        .map_err(|e| format!("cannot write component.js: {e}"))?;
    // 默认禁用（确认卡安全阀——GUI 亲手创建同样走确认，与 CLI 通道一致）。
    let _ = agent::plugin::set_plugin_enabled(&id, false);
    let toml_value: toml::Value = toml.parse().map_err(|e| format!("TOML 解析失败: {e}"))?;
    // 与 CLI finalize 同源计算资产清单与
    // 语言接管摘要（pending_confirm_extras 共用），两通道确认卡同形。
    let (assets, takeover) = agent::plugin::pending_confirm_extras(&dir, &toml_value);
    let pending = serde_json::json!({
        "id": id,
        "name": toml_value.get("plugin").and_then(|p| p.get("name")).and_then(|v| v.as_str()).unwrap_or(&id),
        "mount": toml_value.get("render").and_then(|r| r.get("mount")).and_then(|v| v.as_str()).unwrap_or("unknown"),
        "codeLines": component_js.lines().count(),
        "dir": dir.to_string_lossy(),
        "assets": assets,
        "takeover": takeover,
    });
    crate::util::atomic_write(
        &dir.join(".pending-confirm"),
        pending.to_string().as_bytes(),
    )
    .map_err(|e| format!("cannot write pending-confirm marker: {e}"))?;
    use tauri::Emitter;
    let _ = app.emit("plugins-changed", ());
    Ok(())
}

// ── pi 扩展导入（v0.9.5 需求1（原需求26）V4-P7）：扫描/导入/启用/忽略 ──

#[tauri::command]
pub(crate) fn pi_extension_scan() -> Vec<agent::pi_extension_import::UnregisteredExtension> {
    agent::pi_extension_import::scan_unregistered_extensions()
}

/// 摘要展示所需的安全声明常量（前端确认卡一并展示——评审 P1-7）。
#[tauri::command]
pub(crate) fn pi_extension_safety_notes() -> serde_json::Value {
    serde_json::json!({
        "arbitraryCodeWarning": agent::pi_extension_import::ARBITRARY_CODE_WARNING,
        "knownBypassSurface": agent::pi_extension_import::KNOWN_BYPASS_SURFACE,
    })
}

#[tauri::command]
pub(crate) fn pi_extension_import(path: String) -> Result<String, String> {
    agent::pi_extension_import::import_pi_extension(&path)
}

/// 8d：成套导入（extension.ts + plugin.toml + renderer.toml 三件一次装）。
#[tauri::command]
pub(crate) fn pi_extension_import_bundle(
    path: String,
) -> Result<agent::pi_extension_import::ExtensionBundleReport, String> {
    agent::pi_extension_import::import_extension_bundle(&path)
}

#[tauri::command]
pub(crate) fn pi_extension_enable(file_name: String) -> Result<(), String> {
    agent::pi_extension_import::enable_pi_extension(&file_name)
}

#[tauri::command]
pub(crate) fn pi_extension_ignore(file_name: String) -> Result<(), String> {
    agent::pi_extension_import::ignore_pi_extension(&file_name)
}

// ── 测试：预览目录契约 ─────────────────────────────────────────────────────

#[cfg(test)]
mod preview_tests {
    use super::*;

    /// 测试隔离（照 composer_state.rs 的 HubHome）：持进程级 env 锁 + 把
    /// JISHU_HUB_HOME 指到一次性临时目录；guard 析构时恢复原值。字段顺序
    /// 即析构顺序。
    struct HubHome {
        _dir: tempfile::TempDir,
        prev: Option<std::ffi::OsString>,
        _lock: std::sync::MutexGuard<'static, ()>,
    }

    impl HubHome {
        fn new() -> Self {
            let lock = crate::agent::manifest::env_test_lock()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let dir = tempfile::tempdir().unwrap();
            let prev = std::env::var_os("JISHU_HUB_HOME");
            std::env::set_var("JISHU_HUB_HOME", dir.path());
            HubHome {
                _dir: dir,
                prev,
                _lock: lock,
            }
        }

        fn path(&self) -> &std::path::Path {
            self._dir.path()
        }
    }

    impl Drop for HubHome {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => std::env::set_var("JISHU_HUB_HOME", v),
                None => std::env::remove_var("JISHU_HUB_HOME"),
            }
        }
    }

    /// 契约：hybrid_preview_dir() 返回的目录就是 hybrid_preview_write() 落盘
    /// 的目录——component.js 直接在它下面、内容一字不差；目录本身以 .preview
    /// 结尾、上一级以 plugins 结尾、整体落在测试临时目录内（不碰用户真实目录）。
    #[test]
    fn preview_dir_is_where_write_lands() {
        let home = HubHome::new();
        let source = "JishuPlugin.register(...)".to_string();
        hybrid_preview_write(source.clone()).unwrap();

        let dir = hybrid_preview_dir().unwrap();
        let written =
            std::fs::read_to_string(std::path::Path::new(&dir).join("component.js")).unwrap();
        assert_eq!(written, source, "component.js 内容与写入的源码一字不差");

        let path = std::path::PathBuf::from(&dir);
        assert_eq!(path.file_name().unwrap().to_str().unwrap(), ".preview");
        assert_eq!(
            path.parent()
                .unwrap()
                .file_name()
                .unwrap()
                .to_str()
                .unwrap(),
            "plugins"
        );
        assert!(
            path.starts_with(home.path()),
            "预览目录 {dir} 落在临时目录内"
        );
    }

    /// 指纹每次写都不同——前端靠它判断要不要重新注入脚本。指纹 = 内容长度 +
    /// 毫秒时刻：长度不同必不同；长度相同的两次写，只要不在同一毫秒就不同
    ///（预览链路两次写之间隔着 600 毫秒的防抖）。
    #[test]
    fn preview_write_fingerprint_changes_per_write() {
        let _home = HubHome::new();
        let short = "JishuPlugin.register(...)".to_string();
        let long = format!("{short} ");
        let first = hybrid_preview_write(short.clone()).unwrap();
        let second = hybrid_preview_write(long).unwrap();
        assert_ne!(
            first, second,
            "内容长度不同，指纹必不同（不依赖时钟走没走）"
        );

        // 同一份内容再写一次：等到毫秒时刻走了再写。系统时钟隔几毫秒到十几毫秒
        // 才走一步，固定睡一小会儿不够。
        let started = crate::util::now_ms();
        while crate::util::now_ms() == started {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        let third = hybrid_preview_write(short).unwrap();
        assert_ne!(first, third, "同一份内容、换了一个毫秒时刻写，指纹要变");
    }
}
