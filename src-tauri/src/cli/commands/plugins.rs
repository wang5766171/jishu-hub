//! `jishu-cli plugins` 子命令（v0.8.1 需求4）：manifest 插件的本地生命周期
//! 管理——add（校验安装）/ add-hybrid（需求25 P2：混合插件目录包，默认禁用
//! + 确认标记）/ list / remove / enable / disable。与 GUI 插件页（需求3）
//!
//! 共享 plugin.rs 的配置与 manifest 装载逻辑；CLI 是独立进程，写操作即时
//! 落盘，运行中的 GUI 经插件页「重新加载」或重启感知。
//!
//! 边界：add 仅接受本地 TOML 文件、add-hybrid 仅接受本地目录（无 URL/远程
//! 市场——供应链校验体系缺失，留后续）；安装即校验（fail loud），坏
//! manifest 不会进入 agents 目录。

use crate::agent;
use crate::cli::args::PluginAction;
use crate::cli::error::CliError;
use crate::cli::output::ExecutionContext;

pub fn run(action: PluginAction, ctx: &ExecutionContext) -> Result<(), CliError> {
    match action {
        PluginAction::Api => api_reference(),
        PluginAction::Add { path } => add(&path, ctx),
        PluginAction::AddHybrid { path } => add_hybrid(&path, ctx),
        PluginAction::List => list(ctx),
        PluginAction::Get { id } => get(&id, ctx),
        PluginAction::Update { id, path } => update(&id, &path, ctx),
        PluginAction::Edit { id, field, open } => edit(&id, &field, open, ctx),
        PluginAction::Remove { id } => remove(&id, ctx),
        PluginAction::Enable { id } => set_enabled(&id, true, ctx),
        PluginAction::Disable { id } => set_enabled(&id, false, ctx),
        PluginAction::Validate { path } => validate(&path, ctx),
        PluginAction::ImportExtension { path } => import_extension(&path, ctx),
    }
}

fn add(path: &str, ctx: &ExecutionContext) -> Result<(), CliError> {
    // 需求14 M3（B4）：目录形态——智能体桥插件（plugin.toml + bridge.js 等
    // 附带文件）整体落 plugins/<id>/（运行时 load_manifests 目录形态装载）。
    if std::path::Path::new(path).is_dir() {
        return add_agent_dir(path, ctx);
    }
    let content = std::fs::read_to_string(path)
        .map_err(|e| CliError::InvalidArg(format!("cannot read {path}: {e}")))?;
    // 1b（v0.9.5 需求1，原需求26）先判别后解析：读 TOML 为 toml::Value 检查
    // 顶层段——[plugin].id → 组合式/流水线（落 plugins/<id>/）；[info]/[schema]
    // → 智能体/工具清单（落 agents/）。**不采用 try-parse 回退**：
    // AgentManifestFile 带 deny_unknown_fields 且 schema/info 必填，组合式
    // 清单先走 agent 解析会抛 "missing field `schema`"/"unknown field
    // `plugin`" 等误导性错误（评审 V2 P1'-2）。
    let value: toml::Value = content
        .parse()
        .map_err(|e| CliError::InvalidArg(format!("invalid TOML: {e}")))?;
    if value
        .get("plugin")
        .and_then(|p| p.get("id"))
        .and_then(|v| v.as_str())
        .is_some()
    {
        return add_composed(&content, ctx);
    }
    if value.get("info").is_some() || value.get("schema").is_some() {
        let parsed: agent::manifest::schema::AgentManifestFile = toml::from_str(&content)
            .map_err(|e| CliError::InvalidArg(format!("invalid manifest TOML: {e}")))?;
        parsed
            .validate()
            .map_err(|e| CliError::InvalidArg(format!("invalid manifest: {e}")))?;
        // v0.8.1 需求6：落盘通道与 GUI plugin_create 共享（冲突检查 + 写文件）。
        let (id, target) = agent::plugin::install_manifest_file(&parsed, &content)
            .map_err(CliError::InvalidArg)?;

        if ctx.json {
            println!(
                "{}",
                serde_json::json!({
                    "installed": true,
                    "id": id,
                    "path": target.to_string_lossy(),
                })
            );
        } else {
            println!("Installed plugin {} ({})", id, target.display());
            println!("Restart the GUI (or use its plugin page's Reload) to load it.");
        }
        return Ok(());
    }
    Err(CliError::InvalidArg(
        "unrecognized manifest format: composed/pipeline manifests need a [plugin].id table; \
         agent/tool manifests need an [info] table"
            .to_string(),
    ))
}

/// 智能体桥插件目录安装（需求14 M3/B4）：`<dir>/plugin.toml`（A 家族
/// [info] 清单）+ 附带文件（bridge.js 等）整体复制到 plugins/<id>/（目录
/// 形态——运行时 load_manifests 装载、{plugin_dir} 从此派生）；组合家族
/// 目录请走 add-hybrid。安全阀与混合件同级：默认禁用 + 确认标记，且携带
/// 可执行体清单（bridges——确认卡最高警示级）。
fn add_agent_dir(dir_path: &str, ctx: &ExecutionContext) -> Result<(), CliError> {
    let dir = std::path::Path::new(dir_path);
    let toml_path = dir.join("plugin.toml");
    let content = std::fs::read_to_string(&toml_path)
        .map_err(|e| CliError::InvalidArg(format!("cannot read {}: {e}", toml_path.display())))?;
    let value: toml::Value = content
        .parse()
        .map_err(|e| CliError::InvalidArg(format!("invalid TOML: {e}")))?;
    // 判别：[plugin].id = 组合家族目录 → 指引 add-hybrid（通道不混用）。
    if value
        .get("plugin")
        .and_then(|p| p.get("id"))
        .and_then(|v| v.as_str())
        .is_some()
    {
        return Err(CliError::InvalidArg(
            "composed/session manifests in directory form go through `plugins add-hybrid` (this path is for agent manifests with [info])".to_string(),
        ));
    }
    let parsed: agent::manifest::schema::AgentManifestFile = toml::from_str(&content)
        .map_err(|e| CliError::InvalidArg(format!("invalid manifest TOML: {e}")))?;
    parsed
        .validate()
        .map_err(|e| CliError::InvalidArg(format!("invalid manifest: {e}")))?;
    let id = parsed.info.id.clone();
    let name = parsed.info.display_name.clone();
    let target_dir = agent::plugin::composed_plugins_dir().join(&id);
    std::fs::create_dir_all(&target_dir).map_err(|e| {
        CliError::InvalidArg(format!("cannot create {}: {e}", target_dir.display()))
    })?;
    // 浅层常规文件整体复制（plugin.toml + bridge.js 等；与 _files/资产纪律
    // 同口径——附带文件必须平铺）。
    let mut bridges: Vec<String> = Vec::new();
    const EXECUTABLE_EXTS: &[&str] = &["js", "mjs", "cjs", "exe", "cmd", "bat", "ps1", "sh", "py"];
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let file_name = entry.file_name().to_string_lossy().to_string();
        if file_name == ".pending-confirm" {
            continue;
        }
        let Ok(bytes) = std::fs::read(entry.path()) else {
            continue;
        };
        let dest = target_dir.join(&file_name);
        crate::util::atomic_write(&dest, &bytes)
            .map_err(|e| CliError::InvalidArg(format!("cannot write {}: {e}", dest.display())))?;
        let ext = file_name
            .rsplit('.')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        if file_name != "plugin.toml" && EXECUTABLE_EXTS.contains(&ext.as_str()) {
            bridges.push(file_name);
        }
    }
    // 默认禁用 + 确认标记（桥=可执行体最高警示）+ 输出。已知 id 含目录形态
    //（load_manifests 扫描）——set 失败时直写 disabled 兜底（同 finalize）。
    if agent::plugin::set_plugin_enabled(&id, false).is_err() {
        let mut config = agent::plugin::load_plugin_config();
        if !config.disabled.iter().any(|x| x == &id) {
            config.disabled.push(id.clone());
            config.updated_at = crate::util::now_ms();
            let _ = agent::plugin::save_plugin_config(&config);
        }
    }
    let (assets, _) = std::fs::read_to_string(target_dir.join("plugin.toml"))
        .ok()
        .and_then(|c| c.parse::<toml::Value>().ok())
        .map(|v| agent::plugin::pending_confirm_extras(&target_dir, &v))
        .unwrap_or_default();
    let pending = serde_json::json!({
        "id": id,
        "name": name,
        "mount": "agent",
        "codeLines": 0,
        "dir": target_dir.to_string_lossy(),
        "assets": assets,
        "takeover": Some(format!(
            "将以外部智能体形式接入（{}）",
            parsed.transport.as_ref().map(|t| match t.kind {
                agent::manifest::schema::TransportKind::Acp => "ACP 传输",
                agent::manifest::schema::TransportKind::Cli => "CLI 传输",
            }).unwrap_or("未声明传输")
        )),
        "bridges": bridges,
    });
    crate::util::atomic_write(
        &target_dir.join(".pending-confirm"),
        pending.to_string().as_bytes(),
    )
    .map_err(|e| CliError::InvalidArg(format!("cannot write pending-confirm marker: {e}")))?;
    if ctx.json {
        println!(
            "{}",
            serde_json::json!({"installed": true, "id": id, "dir": target_dir.to_string_lossy(), "bridges": bridges})
        );
    } else {
        println!("Installed agent plugin {id} ({})", target_dir.display());
        if !bridges.is_empty() {
            println!(
                "WARNING: this plugin ships executables ({}) — review before enabling.",
                bridges.join(", ")
            );
        }
        println!("Disabled by default; enable it via the hub GUI confirmation card.");
    }
    Ok(())
}

/// 安装组合式/流水线清单（1b 统一寻址组合臂）：经
/// [`agent::plugin::save_composed_manifest`] 落盘 plugins/<id>/plugin.toml
///（session. 前缀/内置保护/id 一致/原子写守卫同源复用），默认禁用 + 确认卡
/// 标记（热生效链与 add-hybrid 同构）。
fn add_composed(content: &str, ctx: &ExecutionContext) -> Result<(), CliError> {
    let value: toml::Value = content
        .parse()
        .map_err(|e| CliError::InvalidArg(format!("invalid plugin TOML: {e}")))?;
    let (id, name, mount) = composed_manifest_meta(&value)?;
    agent::plugin::save_composed_manifest(&id, content).map_err(CliError::InvalidArg)?;
    finalize_composed_install(&id, &name, &mount, 0, ctx)
}

/// 组合式清单元数据提取（plugin.id 必填；name/mount 兜底——纯流水线无
/// render 段时 mount 用 "pipeline"，确认卡可区分形态）。
fn composed_manifest_meta(value: &toml::Value) -> Result<(String, String, String), CliError> {
    let id = value
        .get("plugin")
        .and_then(|p| p.get("id"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| CliError::InvalidArg("manifest missing [plugin].id".to_string()))?
        .to_string();
    let name = value
        .get("plugin")
        .and_then(|p| p.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or(&id)
        .to_string();
    let mount = value
        .get("render")
        .and_then(|r| r.get("mount"))
        .and_then(|v| v.as_str())
        .unwrap_or("pipeline")
        .to_string();
    Ok((id, name, mount))
}

/// 组合式安装公共尾部（1b 从 add_hybrid 抽出共用）：默认禁用（确认卡安全
/// 阀）+ `.pending-confirm` 标记（CLI 是独立进程发不了 plugins-changed 广播，
/// 标记文件即跨进程信箱，确认卡轮询读取补位热更链）+ 输出。
fn finalize_composed_install(
    id: &str,
    name: &str,
    mount: &str,
    code_lines: u64,
    ctx: &ExecutionContext,
) -> Result<(), CliError> {
    // 默认禁用（确认卡安全阀）。set_plugin_enabled 的 known-ids 已含组合式
    //（known_plugin_ids ← composed_session_manifests），失败时直写 disabled
    // 集合兜底（同一 plugins.json 通道，语义等同）。
    if agent::plugin::set_plugin_enabled(id, false).is_err() {
        let mut config = agent::plugin::load_plugin_config();
        if !config.disabled.iter().any(|x| x == id) {
            config.disabled.push(id.to_string());
            config.updated_at = crate::util::now_ms();
            agent::plugin::save_plugin_config(&config)
                .map_err(|e| CliError::InvalidArg(format!("cannot update plugins.json: {e}")))?;
        }
    }
    let target_dir = agent::plugin::composed_plugins_dir().join(id);
    // 确认卡资产清单（名/字节/指纹）+ 语言接管
    // 摘要——从刚落盘的清单与目录现状计算；解析失败降级为空（标记主字段
    // 不受影响）。CLI/GUI 两写入端共用同一计算（composed.rs）。
    let (assets, takeover) = std::fs::read_to_string(target_dir.join("plugin.toml"))
        .ok()
        .and_then(|c| c.parse::<toml::Value>().ok())
        .map(|v| agent::plugin::pending_confirm_extras(&target_dir, &v))
        .unwrap_or_default();
    let pending = serde_json::json!({
        "id": id,
        "name": name,
        "mount": mount,
        "codeLines": code_lines,
        "dir": target_dir.to_string_lossy(),
        "assets": assets,
        "takeover": takeover,
    });
    crate::util::atomic_write(
        &target_dir.join(".pending-confirm"),
        pending.to_string().as_bytes(),
    )
    .map_err(|e| CliError::InvalidArg(format!("cannot write pending-confirm marker: {e}")))?;

    if ctx.json {
        println!(
            "{}",
            serde_json::json!({
                "installed": true,
                "id": id,
                "dir": target_dir.to_string_lossy(),
                "codeLines": code_lines,
            })
        );
    } else {
        println!("Installed composed plugin {id} ({})", target_dir.display());
        println!("Disabled by default; enable it via the hub GUI confirmation card.");
    }
    Ok(())
}

/// 二十三轮：打印插件开放能力参考（API.md 单源——与 jishu-plugin-authoring
/// 技能同文；agent 造插件前的能力发现入口）。
fn api_reference() -> Result<(), CliError> {
    const API_MD: &str = include_str!("../../../resources/skills/jishu-plugin-authoring/API.md");
    println!("{API_MD}");
    Ok(())
}

/// 安装混合插件目录包（需求25 P2）：`<dir>/plugin.toml`（组合式清单，非
/// AgentManifestFile 同形）+ `<dir>/component.js`（自定义代码组件）。清单
/// 经 [`agent::plugin::save_composed_manifest`] 落盘（session. 前缀/内置
/// 保护/原子写守卫同源复用），代码文件写同一插件目录；默认禁用（安全阀：
/// 前端确认卡点「启用」后才装载注入）。CLI 是独立进程发不了 plugins-changed
/// 广播——改写 `.pending-confirm` 标记文件，确认卡轮询读取补位热更链。
fn add_hybrid(dir_path: &str, ctx: &ExecutionContext) -> Result<(), CliError> {
    let dir = std::path::Path::new(dir_path);
    // 第三轮评审修复：传入的是文件（如 agents 清单 .toml）时给通道指引，
    // 不当目录拼 plugin.toml 报误导性路径错误（修前 "cannot read
    // xxx.toml\plugin.toml: 系统找不到指定的文件"）。
    if dir.is_file() {
        return Err(CliError::InvalidArg(format!(
            "{dir_path} 是文件——agent/manifest 清单请走 `jishu-cli plugins add <toml>`；add-hybrid 接收组合插件目录（含 plugin.toml）"
        )));
    }
    let toml_path = dir.join("plugin.toml");
    let toml_content = std::fs::read_to_string(&toml_path)
        .map_err(|e| CliError::InvalidArg(format!("cannot read {}: {e}", toml_path.display())))?;
    // 组合式清单与 save_composed_manifest 同规则：toml::Value 提取 plugin.id
    //（deny_unknown_fields 的 AgentManifestFile 解析不了 [plugin]/[render] 段）。
    let value: toml::Value = toml_content
        .parse()
        .map_err(|e| CliError::InvalidArg(format!("invalid plugin.toml: {e}")))?;
    let id = value
        .get("plugin")
        .and_then(|p| p.get("id"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| CliError::InvalidArg("plugin.toml missing [plugin].id".to_string()))?
        .to_string();
    // 评审 P1-19：组合件三段守卫（菜单 ≤5 / agent-tool 名唯一 / 语言接管
    // 互斥）在写盘前过闸——与 save_composed_manifest 同源守卫（抽取版），
    // 失败给中文错误（fail loud，exit 2），不产生半装目录。
    // v0.10.1 需求1 C-3：和内置会话插件重名的也在这时拦（装了也会被内置的挡住）。
    agent::plugin::reject_builtin_session_id_collision(&id).map_err(CliError::InvalidArg)?;
    agent::plugin::validate_composed_guards(&id, &value).map_err(CliError::InvalidArg)?;
    // 确认卡展示元数据（name/mount 兜底同 composed_session_plugin_specs）。
    let name = value
        .get("plugin")
        .and_then(|p| p.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or(&id)
        .to_string();
    let mount = value
        .get("render")
        .and_then(|r| r.get("mount"))
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();

    // 代码契约校验：非空 + JishuPlugin.register 注册调用（安装即 fail loud）。
    // 需求14 M2：主题形态（[theme] 段 + theme.css、无 component.js）放行——
    // 渲染体是 css 而非代码组件，JishuPlugin 契约不适用（css 存在性由
    // save_composed_manifest → attach_plugin_files 的 _file_error 链兜底）。
    let code_path = dir.join("component.js");
    let theme_form = value.get("theme").is_some() && !code_path.is_file();
    let code = if theme_form {
        String::new()
    } else {
        std::fs::read_to_string(&code_path).map_err(|e| {
            CliError::InvalidArg(format!("cannot read {}: {e}", code_path.display()))
        })?
    };
    let code_lines = code.lines().count();
    if !theme_form {
        if code_lines == 0 {
            return Err(CliError::InvalidArg(
                "component.js is empty (expected JishuPlugin.register)".to_string(),
            ));
        }
        if !code.contains("JishuPlugin.register") {
            return Err(CliError::InvalidArg(
                "component.js missing \"JishuPlugin.register\" (code contract)".to_string(),
            ));
        }
        // 评审九（装链补查）：API 版本声明与 CLI validate 基础校验同款——
        // component.js 须声明 version: 1（当前 PLUGIN_API_VERSION），缺失
        // fail loud（文案对齐 validate 既有中文提示）。
        if !code.contains("version: 1") && !code.contains("version:1") {
            return Err(CliError::InvalidArg(
                "component.js 应声明 version: 1（当前 PLUGIN_API_VERSION）".to_string(),
            ));
        }
    }

    // 落盘两文件：清单走 save_composed_manifest（继承全部守卫并建目录），
    // 代码文件随后写入同一目录（~/.jishu-hub/plugins/<id>/）。
    agent::plugin::save_composed_manifest(&id, &toml_content).map_err(CliError::InvalidArg)?;
    let target_dir = agent::plugin::composed_plugins_dir().join(&id);
    // 主题形态无代码文件——不落空 component.js（避免空文件进 _files 指纹表）。
    if !theme_form {
        let target_code = target_dir.join("component.js");
        crate::util::atomic_write(&target_code, code.as_bytes()).map_err(|e| {
            CliError::InvalidArg(format!("cannot write {}: {e}", target_code.display()))
        })?;
    }

    // 需求14 M1（S1 资产随插件分发）：源目录浅层常规文件整体复制——
    // plugin.toml/component.js 之外的资产（echarts.min.js 等库文件）。
    // 浅层与 attach_plugin_files 的 _files 扫描口径一致（B3：资产平铺）。
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if name == "plugin.toml" || name == "component.js" || name == ".pending-confirm" {
            continue;
        }
        let Ok(bytes) = std::fs::read(entry.path()) else {
            continue;
        };
        crate::util::atomic_write(&target_dir.join(&name), &bytes)
            .map_err(|e| CliError::InvalidArg(format!("cannot write asset {name}: {e}")))?;
    }

    // 默认禁用 + 确认标记 + 输出（1b：与 add 组合臂共用公共尾部）。
    finalize_composed_install(&id, &name, &mount, code_lines as u64, ctx)
}

/// 打印已装插件的完整 manifest TOML（页面/CLI 能力一致：GUI plugin_get 面；
/// 1b 统一寻址：agents/ 与 plugins/ 双落点查找）。
fn get(id: &str, ctx: &ExecutionContext) -> Result<(), CliError> {
    // 1b 统一寻址：先查 agents/<id>.toml，未命中再查 plugins/<id>/plugin.toml。
    let agents_path = agent::manifest::manifest_dir().join(format!("{id}.toml"));
    let composed_path = agent::plugin::composed_plugins_dir()
        .join(id)
        .join("plugin.toml");
    let path = if agents_path.exists() {
        agents_path
    } else if composed_path.exists() {
        composed_path
    } else {
        return Err(CliError::InvalidArg(format!(
            "plugin not found: {id} (searched {} and {})",
            agents_path.display(),
            composed_path.display()
        )));
    };
    let content = std::fs::read_to_string(&path)
        .map_err(|e| CliError::InvalidArg(format!("cannot read {}: {e}", path.display())))?;
    // 需求14 M5（B10）：agent 自验回路输出增强——启用态 / 资产清单（名/字节/
    // 指纹）/ 能力接管摘要（目录形态经 pending_confirm_extras 与确认卡同源；
    // agents/ 单文件形态仅启用态）。skill 端到端流程第 7 步依赖本输出。
    let disabled = agent::plugin::load_plugin_config();
    let enabled = !disabled.disabled.iter().any(|x| x == id);
    let (assets, takeover) = std::fs::read_to_string(&path)
        .ok()
        .and_then(|c| c.parse::<toml::Value>().ok())
        .map(|v| agent::plugin::pending_confirm_extras(path.parent().unwrap_or(&path), &v))
        .unwrap_or_default();
    let pending = path
        .parent()
        .map(|d| d.join(".pending-confirm").is_file())
        .unwrap_or(false);
    if ctx.json {
        println!(
            "{}",
            serde_json::json!({
                "id": id,
                "path": path.to_string_lossy(),
                "enabled": enabled,
                "pendingConfirm": pending,
                "takeover": takeover,
                "files": assets,
                "manifest": content,
            })
        );
    } else {
        print!("{content}");
        println!(
            "
# --- 状态 ---"
        );
        println!(
            "# enabled: {enabled}{}",
            if enabled { "" } else { "（已禁用）" }
        );
        if pending {
            println!("# pending-confirm: 待确认安装（hub 确认卡启用）");
        }
        if let Some(t) = &takeover {
            println!("# takeover: {t}");
        }
        for a in &assets {
            println!("# file: {} ({} B, sha8 {})", a.name, a.size, a.sha8);
        }
    }
    Ok(())
}

/// 需求14 M4（R9）：定点编辑——`--field section.key=value`（可重复）就地改
/// 清单字段（dotted path 末段为键、中间段须是表；值先按 TOML 解析、失败
/// 回落字符串；数组元素不可寻址），落盘走与 update 同源守卫（组合式经
/// save_composed_manifest；A 家族经 schema 校验 + 原子写），保持启用态、
/// 不重落确认标记（定点微调 ≠ 整包覆盖）；`--open` 仅在文件管理器定位
/// 清单（改完经 update 应用）。注意：字段编辑会规范化重排清单格式
///（注释不保留）——在意格式请用 --open + update。
fn edit(id: &str, fields: &[String], open: bool, ctx: &ExecutionContext) -> Result<(), CliError> {
    // 双落点寻址（同 update/get）：agents/ 单文件优先，plugins/<id>/ 次之。
    let single = agent::manifest::manifest_dir().join(format!("{id}.toml"));
    let dir_toml = agent::plugin::composed_plugins_dir()
        .join(id)
        .join("plugin.toml");
    let path = if single.is_file() {
        single
    } else if dir_toml.is_file() {
        dir_toml.clone()
    } else {
        return Err(CliError::InvalidArg(format!(
            "plugin not found: {id} (expected {} or {})",
            single.display(),
            dir_toml.display()
        )));
    };
    if open {
        crate::os_adapter::file_reveal::reveal_in_file_manager(&path.to_string_lossy())
            .map_err(|e| CliError::InvalidArg(format!("cannot open {}: {e}", path.display())))?;
        if ctx.json {
            println!(
                "{}",
                serde_json::json!({"opened": true, "id": id, "path": path.to_string_lossy()})
            );
        } else {
            println!(
                "Opened {} — apply changes via `plugins update {id} <toml>`.",
                path.display()
            );
        }
        return Ok(());
    }
    if fields.is_empty() {
        return Err(CliError::InvalidArg(
            "nothing to do: pass --field section.key=value (repeatable) or --open".to_string(),
        ));
    }
    let content = std::fs::read_to_string(&path)
        .map_err(|e| CliError::InvalidArg(format!("cannot read {}: {e}", path.display())))?;
    let mut value: toml::Value = content
        .parse()
        .map_err(|e| CliError::InvalidArg(format!("invalid TOML in {}: {e}", path.display())))?;
    for spec in fields {
        let (key_path, raw) = spec.rsplit_once('=').ok_or_else(|| {
            CliError::InvalidArg(format!("--field expects section.key=value, got {spec:?}"))
        })?;
        let segs: Vec<&str> = key_path
            .split('.')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if segs.is_empty() {
            return Err(CliError::InvalidArg(format!(
                "--field empty key path in {spec:?}"
            )));
        }
        // 数组下标形态（languages[0]）不支持——fail loud 而非当普通键插入
        // 静默产生垃圾段。
        if segs.iter().any(|s| s.contains('[') || s.contains(']')) {
            return Err(CliError::InvalidArg(format!(
                "--field array items are not addressable, got {spec:?}"
            )));
        }
        let new_value: toml::Value = raw
            .parse()
            .unwrap_or_else(|_| toml::Value::String(raw.to_string()));
        let mut cur = &mut value;
        for seg in &segs[..segs.len() - 1] {
            let table = cur.as_table_mut().ok_or_else(|| {
                CliError::InvalidArg(format!(
                    "--field path segment {seg:?} is not a table (array items are not addressable)"
                ))
            })?;
            cur = table
                .entry(seg.to_string())
                .or_insert_with(|| toml::Value::Table(toml::map::Map::new()));
        }
        let last = segs[segs.len() - 1].to_string();
        cur.as_table_mut()
            .ok_or_else(|| {
                CliError::InvalidArg(format!(
                    "--field path segment {last:?} is not a table (array items are not addressable)"
                ))
            })?
            .insert(last, new_value);
    }
    let new_toml = toml::to_string_pretty(&value)
        .map_err(|e| CliError::InvalidArg(format!("cannot serialize TOML: {e}")))?;
    let is_composed = path == dir_toml;
    if is_composed {
        agent::plugin::save_composed_manifest(id, &new_toml).map_err(CliError::InvalidArg)?;
    } else {
        let parsed: agent::manifest::schema::AgentManifestFile = toml::from_str(&new_toml)
            .map_err(|e| CliError::InvalidArg(format!("invalid manifest TOML: {e}")))?;
        parsed
            .validate()
            .map_err(|e| CliError::InvalidArg(format!("invalid manifest: {e}")))?;
        crate::util::atomic_write(&path, new_toml.as_bytes())
            .map_err(|e| CliError::InvalidArg(format!("cannot write {}: {e}", path.display())))?;
    }
    if ctx.json {
        println!(
            "{}",
            serde_json::json!({"edited": true, "id": id, "path": path.to_string_lossy(), "fields": fields})
        );
    } else {
        println!(
            "Edited {id} ({}) — reload the GUI (or its plugin page's Reload) to apply.",
            path.display()
        );
        println!("Note: the manifest was re-serialized (comments not preserved).");
    }
    Ok(())
}

/// 覆盖更新既有插件（页面/CLI 能力一致：GUI plugin_update 面——manifest 的
/// info.id 必须与目标一致；校验后原子写。1b 统一寻址：组合式清单走
/// plugins/<id>/plugin.toml 覆盖 + 确认卡热生效链；agents/ 分支需重载生效）。
fn update(id: &str, path_str: &str, ctx: &ExecutionContext) -> Result<(), CliError> {
    let content = std::fs::read_to_string(path_str)
        .map_err(|e| CliError::InvalidArg(format!("cannot read {path_str}: {e}")))?;
    // 1b 统一寻址：组合式清单（[plugin] 段）走 plugins/<id>/ 覆盖 + 确认卡
    // 热生效链；agent/tool 清单走 agents/ 原路径。先判别后解析（同 add）。
    let probe: toml::Value = content
        .parse()
        .map_err(|e| CliError::InvalidArg(format!("invalid TOML: {e}")))?;
    if probe
        .get("plugin")
        .and_then(|p| p.get("id"))
        .and_then(|v| v.as_str())
        .is_some()
    {
        let (decl_id, name, mount) = composed_manifest_meta(&probe)?;
        if decl_id != id {
            return Err(CliError::InvalidArg(format!(
                "plugin id cannot change on update (target {id:?}, manifest declares {decl_id:?}) — remove and re-add instead"
            )));
        }
        let target = agent::plugin::composed_plugins_dir()
            .join(id)
            .join("plugin.toml");
        if !target.exists() {
            return Err(CliError::InvalidArg(format!(
                "composed plugin not found: {id} (expected {}) — add it first",
                target.display()
            )));
        }
        agent::plugin::save_composed_manifest(id, &content).map_err(CliError::InvalidArg)?;
        // 热生效：更新即新内容需重新确认——落确认卡标记（用户点「启用」→
        // set_enabled 幂等 + plugins-changed → loader 热重建读新清单）。
        // 保持当前启用态（禁用态插件更新后仍禁用，与 add 行为一致）。
        let enabled_now = !agent::plugin::load_plugin_config()
            .disabled
            .iter()
            .any(|x| x == id);
        finalize_composed_install(id, &name, &mount, 0, ctx)?;
        if enabled_now {
            let _ = agent::plugin::set_plugin_enabled(id, true);
        }
        return Ok(());
    }
    let parsed: agent::manifest::schema::AgentManifestFile = toml::from_str(&content)
        .map_err(|e| CliError::InvalidArg(format!("invalid manifest TOML: {e}")))?;
    if parsed.info.id != id {
        return Err(CliError::InvalidArg(format!(
            "plugin id cannot change on update (target {id:?}, manifest declares {:?}) — remove and re-add instead",
            parsed.info.id
        )));
    }
    parsed
        .validate()
        .map_err(|e| CliError::InvalidArg(format!("invalid manifest: {e}")))?;
    let target = agent::manifest::manifest_dir().join(format!("{id}.toml"));
    if !target.exists() {
        return Err(CliError::InvalidArg(format!(
            "plugin file not found: {}",
            target.display()
        )));
    }
    crate::util::atomic_write(&target, content.as_bytes())
        .map_err(|e| CliError::InvalidArg(format!("cannot write {}: {e}", target.display())))?;
    if ctx.json {
        println!(
            "{}",
            serde_json::json!({"updated": true, "id": id, "path": target.to_string_lossy()})
        );
    } else {
        println!(
            "Updated plugin {id} ({}); reload the hub app to apply.",
            target.display()
        );
    }
    Ok(())
}

fn list(ctx: &ExecutionContext) -> Result<(), CliError> {
    let registry = agent::AgentRegistry::new();
    // v0.8.1 需求7：合并工具插件（kind = "tool"，不进 registry）。
    let mut plugins = registry.list_plugins();
    plugins.extend(
        agent::tool_plugin::load_tool_plugins(&Default::default())
            .iter()
            .map(agent::plugin::tool_descriptor),
    );
    let errors = &registry.manifest_errors;

    if ctx.json {
        for p in &plugins {
            println!(
                "{}",
                serde_json::json!({
                    "id": p.id,
                    "display_name": p.display_name,
                    "kind": p.kind,
                    "version": p.version,
                    "source_path": p.source_path,
                    "core": p.core,
                    "enabled": p.enabled,
                })
            );
        }
        for (file, reason) in errors {
            println!(
                "{}",
                serde_json::json!({"id": null, "error_file": file, "error": reason})
            );
        }
        return Ok(());
    }

    println!(
        "{:<16} {:<10} {:<8} {:<8} VERSION",
        "ID", "KIND", "CORE", "ENABLED"
    );
    for p in &plugins {
        println!(
            "{:<16} {:<10} {:<8} {:<8} {}",
            p.id,
            match p.kind {
                agent::plugin::PluginKind::Builtin => "builtin",
                agent::plugin::PluginKind::Manifest => "manifest",
                agent::plugin::PluginKind::Tool => "tool",
                agent::plugin::PluginKind::Session => "session",
            },
            if p.core { "yes" } else { "-" },
            if p.enabled { "yes" } else { "no" },
            p.version.as_deref().unwrap_or("-"),
        );
    }
    if !errors.is_empty() {
        println!("\nFailed manifests:");
        for (file, reason) in errors {
            println!("  {file}: {reason}");
        }
    }
    Ok(())
}

fn remove(id: &str, ctx: &ExecutionContext) -> Result<(), CliError> {
    // 与 GUI 的 plugin_remove 同规则：agent manifest + 工具插件均可卸载
    // （评审 III：修前只查 registry.list_plugins()——tool 插件不在其中，
    // CLI remove 找不到 → 与 GUI「支持卸载工具插件」不对称）。活跃会话
    // 检查不适用于 CLI（看不到 GUI 进程的会话表）——删除后 GUI 侧活跃
    // 会话行为同禁用。
    let registry = agent::AgentRegistry::new();
    let registry_plugin = registry.list_plugins().into_iter().find(|p| p.id == id);
    let tool_plugin = if registry_plugin.is_none() {
        agent::tool_plugin::load_tool_plugins(&Default::default())
            .into_iter()
            .find(|p| p.id() == id)
    } else {
        None
    };
    let source: Option<std::path::PathBuf> = match (&registry_plugin, &tool_plugin) {
        (Some(p), _) if p.core => {
            return Err(CliError::InvalidArg(format!(
                "plugin {id} is the core engine and cannot be removed"
            )));
        }
        // 1b 统一寻址组合臂：组合式/流水线/混合插件（kind Session、无
        // agents/ 落点）→ 删除 plugins/<id>/ 目录。需求14 M4：组合件描述符
        // source_path 已改为插件目录（Some）——判别加 composed 旗标，旧
        // source_path None 路径（内置 TS 会话件）保持原语义。
        (Some(p), _)
            if p.kind == agent::plugin::PluginKind::Session
                && (p.source_path.is_none() || p.composed) =>
        {
            // v0.9.7 需求3 C3.2：内置组合件仅 curated required（默认安装集）
            // 拒绝卸载；非必需内置件允许卸载 = 还原未部署态（市场可重装）。
            if agent::plugin::is_builtin_composed(id)
                && agent::plugin::market::is_required_plugin(id)
            {
                return Err(CliError::InvalidArg(format!(
                    "plugin {id} is a built-in composed plugin and cannot be removed"
                )));
            }
            let dir = agent::plugin::composed_plugins_dir().join(id);
            // 先清 disabled 引用再删目录（known_plugin_ids 扫描 plugins/，
            // 目录删除后 id 不可知 → set_plugin_enabled 会拒）。
            let _ = agent::plugin::set_plugin_enabled(id, true);
            crate::safe_delete::remove_under(
                &dir,
                &[agent::plugin::composed_plugins_dir()],
                crate::safe_delete::DeleteOrigin::user("CLI 卸载插件"),
            )
            .map_err(|e| CliError::InvalidArg(format!("cannot remove {}: {e}", dir.display())))?;
            // 评审十：skillhub 台账收尾——对齐 GUI 卸载链「先 plugin_remove
            // 后清台账」语义（skillhub_install 注册的 hub 插件目录形态，
            // id 即台账 slug；无条目幂等无操作）。
            // 评审修复轮 R3：台账读不出来时它不写（写等于清空），如实提示。
            if let Err(e) = agent::skillhub::skillhub_forget(id) {
                eprintln!("warn: {e}");
            }
            // 04-R3：卸载后刷新 agent-tool 物化清单（防幽灵工具残留）。
            agent::plugin::materialize_agent_tools();
            if ctx.json {
                println!(
                    "{}",
                    serde_json::json!({"removed": true, "id": id, "path": dir})
                );
            } else {
                println!("Removed composed plugin {id} ({})", dir.display());
            }
            return Ok(());
        }
        (Some(p), _) => p.source_path.as_ref().map(std::path::PathBuf::from),
        (None, Some(tp)) => Some(tp.source_path.clone()),
        (None, None) => {
            // 1b 统一寻址组合臂：plugins/<id>/ 目录（组合式/流水线/混合）。
            let composed_dir = agent::plugin::composed_plugins_dir().join(id);
            if !composed_dir.exists() {
                return Err(CliError::InvalidArg(format!("unknown plugin: {id}")));
            }
            if agent::plugin::is_builtin_composed(id) {
                return Err(CliError::InvalidArg(format!(
                    "plugin {id} is a built-in composed plugin and cannot be removed"
                )));
            }
            agent::plugin::forget_plugin_disabled(id); // 清 disabled 引用（T16：id 已离 known 集时 set_enabled 静默失败残留死键）（先于删目录）
            crate::safe_delete::remove_under(
                &composed_dir,
                &[agent::plugin::composed_plugins_dir()],
                crate::safe_delete::DeleteOrigin::user("CLI 卸载插件"),
            )
            .map_err(|e| CliError::InvalidArg(format!("cannot remove {}: {e}", composed_dir.display())))?;
            // 评审十：skillhub 台账收尾（同上——卸载链先删目录后清台账）。
            // 评审修复轮 R3：台账读不出来时它不写（写等于清空），如实提示。
            if let Err(e) = agent::skillhub::skillhub_forget(id) {
                eprintln!("warn: {e}");
            }
            // 04-R3：卸载后刷新 agent-tool 物化清单（防幽灵工具残留）。
            agent::plugin::materialize_agent_tools();
            if ctx.json {
                println!(
                    "{}",
                    serde_json::json!({"removed": true, "id": id, "path": composed_dir})
                );
            } else {
                println!("Removed composed plugin {id} ({})", composed_dir.display());
            }
            return Ok(());
        }
    };
    // 随包扩展拒绝（v0.10.0 收口批，与 GUI plugin_remove 同一个判据）：它的清单每次启动都会
    // 补回来，而下面「清 disabled 引用」会把用户刚关掉的它悄悄打开。
    if let Some(reason) = crate::extension_deploy::refuse_removing_bundled(id) {
        return Err(CliError::InvalidArg(reason));
    }
    // 系统插件拒绝（v0.9.0 需求1 二期，与 GUI plugin_remove 同规则）：
    // 随包分发、启动幂等重部署——卸载是无操作。
    if agent::plugin::is_system_plugin(id) {
        return Err(CliError::InvalidArg(format!(
            "plugin {id} is a system plugin and cannot be removed"
        )));
    }
    let source = source.ok_or_else(|| {
        CliError::InvalidArg(format!("plugin {id} is builtin and cannot be removed"))
    })?;
    // 需求14 测试期修复（T14R）：目录形态（plugins/<id>/plugin.toml）只删清单
    // 会孤儿残留附带文件（bridge.js 等）——判目录形态删整个目录（与组合件
    // 同纪律；单文件形态 agents/<id>.toml 维持删文件）。
    let is_dir_form = source
        .file_name()
        .map(|n| n == "plugin.toml")
        .unwrap_or(false)
        && source
            .parent()
            .and_then(|p| p.file_name())
            .map(|n| n == id)
            .unwrap_or(false);
    if is_dir_form {
        let dir = source.parent().expect("plugin.toml has parent");
        // 删目录只走 safe_delete（根 = 组合插件根；去向回收站）
        crate::safe_delete::remove_under(
            dir,
            &[agent::plugin::composed_plugins_dir()],
            crate::safe_delete::DeleteOrigin::user("CLI 卸载插件"),
        )
        .map_err(|e| CliError::InvalidArg(format!("cannot remove {}: {e}", dir.display())))?;
    } else {
        std::fs::remove_file(&source).map_err(|e| {
            CliError::InvalidArg(format!("cannot remove {}: {e}", source.display()))
        })?;
    }
    agent::plugin::forget_plugin_disabled(id); // 清 disabled 引用（T16：id 已离 known 集时 set_enabled 静默失败残留死键）
                                               // 评审十：skillhub 台账收尾——对齐 GUI 卸载链「先 plugin_remove 后清
                                               // 台账」语义（无条目幂等无操作）。
    if let Err(e) = agent::skillhub::skillhub_forget(id) {
        eprintln!("warn: {e}");
    }
    // 04-R3：卸载后刷新 agent-tool 物化清单（防幽灵工具残留——CLI 跨进程
    // 无法借 GUI 侧启停联动刷新，必须自带；GUI 两链同款收口）。
    agent::plugin::materialize_agent_tools();

    if ctx.json {
        println!(
            "{}",
            serde_json::json!({"removed": true, "id": id, "path": source})
        );
    } else {
        println!("Removed plugin {id} ({})", source.display());
    }
    Ok(())
}

fn set_enabled(id: &str, enabled: bool, ctx: &ExecutionContext) -> Result<(), CliError> {
    agent::plugin::set_plugin_enabled(id, enabled)
        .map_err(|e| CliError::InvalidArg(format!("cannot update plugins.json: {e}")))?;
    // v0.9.8 需求10-①：跨进程信箱（.pending-confirm 同款模式，D3 用户裁决）
    // ——CLI 改启停发不了 plugins-changed 广播，落 `.cli-plugin-changed` 标记
    // 由 GUI 确认卡轮询感知；GUI 点「同步」时 plugin_reload 落档刷新并消费
    // 标记。多条改动累积（读改写数组），GUI 一次轮询全量取走。
    record_cli_plugin_change(id, if enabled { "enable" } else { "disable" });
    // v0.10.0 收口批（二轮评审 P1-2）：随包扩展的「关 = 删掉部署到智能体扩展目录的文件」在命令行
    // 也要当场落地——只写账本的话引擎照样装载，要等界面点「同步」或下次启动才真关。
    if crate::extension_deploy::bundled_extension(id).is_some() {
        if let Err(reason) = crate::extension_deploy::sync_bundled_extension(id) {
            eprintln!("warn: {reason}");
        }
    }
    if ctx.json {
        println!("{}", serde_json::json!({"id": id, "enabled": enabled}));
    } else {
        println!(
            "Plugin {id} {}d (the GUI will offer to sync on its next check).",
            if enabled { "enable" } else { "disable" }
        );
    }
    Ok(())
}

/// CLI 启停变更标记（累积数组；GUI `cli_plugin_changed_poll` 消费后删除）。
fn record_cli_plugin_change(id: &str, action: &str) {
    let marker = agent::manifest::hub_home().join(".cli-plugin-changed");
    let mut changes: Vec<serde_json::Value> = std::fs::read_to_string(&marker)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v.get("changes").and_then(|c| c.as_array()).cloned())
        .unwrap_or_default();
    changes.push(serde_json::json!({
        "id": id,
        "action": action,
        "at": chrono::Utc::now().to_rfc3339(),
    }));
    let payload = serde_json::json!({ "changes": changes });
    // v0.9.8 需求10 R10-B：原子写（tmp+rename）——修前 File::create 直写，
    // 两个 CLI 并发启停理论互相截断（半截 JSON → 轮询解析失败变更丢失）。
    let _ = crate::util::atomic_write(
        &marker,
        format!(
            "{payload}
"
        )
        .as_bytes(),
    );
}

/// 导入 pi 扩展（7c 层三）：安全摘要输出 + 复制到 extensions/（默认不启用
/// ——显式启用走 hub GUI 提示卡或下次会话手动注册 settings.json）。
fn import_extension(path: &str, ctx: &ExecutionContext) -> Result<(), CliError> {
    // 8d：目录路径走成套导入（三件一次装）；单文件回落普通扩展导入。
    if std::path::Path::new(path).is_dir() {
        let report = crate::agent::pi_extension_import::import_extension_bundle(path)
            .map_err(CliError::InvalidArg)?;
        if ctx.json {
            println!(
                "{}",
                serde_json::json!({
                    "kind": report.kind,
                    "extension": report.extension,
                    "toolPlugin": report.tool_plugin,
                    "rendererPlugin": report.renderer_plugin,
                })
            );
        } else {
            println!("Imported extension bundle ({}):", report.kind);
            if let Some(ext) = &report.extension {
                println!("  extension  → {ext}（默认不启用）");
            }
            if let Some(id) = &report.tool_plugin {
                println!("  tool plugin → agents/{id}.toml");
            }
            if let Some(id) = &report.renderer_plugin {
                println!("  renderer    → plugins/{id}（确认卡启用）");
            }
        }
        return Ok(());
    }
    let source = std::fs::read_to_string(path)
        .map_err(|e| CliError::InvalidArg(format!("cannot read {path}: {e}")))?;
    let summary = crate::agent::pi_extension_import::parse_extension_summary(&source);
    let target = crate::agent::pi_extension_import::import_pi_extension(path)
        .map_err(CliError::InvalidArg)?;
    if ctx.json {
        println!(
            "{}",
            serde_json::json!({
                "imported": true,
                "path": target,
                "enabled": false,
                "summary": {
                    "tools": summary.tools,
                    "commands": summary.commands,
                    "events": summary.events,
                    "fileOps": summary.file_ops,
                    "network": summary.network,
                    "subprocess": summary.subprocess,
                    "arbitraryCodeWarning": crate::agent::pi_extension_import::ARBITRARY_CODE_WARNING,
                },
            })
        );
    } else {
        println!("Imported pi extension → {target}");
        println!("Disabled by default; enable via the hub GUI extension card.");
        if !summary.tools.is_empty() {
            println!("  tools: {}", summary.tools.join(", "));
        }
        if !summary.commands.is_empty() {
            println!("  commands: {}", summary.commands.join(", "));
        }
        if !summary.events.is_empty() {
            println!("  events: {}", summary.events.join(", "));
        }
        if summary.file_ops || summary.network || summary.subprocess {
            println!(
                "  ⚠ fileOps={} network={} subprocess={}",
                summary.file_ops, summary.network, summary.subprocess
            );
        }
        println!(
            "  ⚠ {}",
            crate::agent::pi_extension_import::ARBITRARY_CODE_WARNING
        );
    }
    Ok(())
}

/// 校验插件目录/清单（1c，v0.9.5 需求1（原需求26））：基础结构检查（Rust
/// 本地）+ 经标记文件调运行中 hub 前端的 TS 校验器（validateManifest /
/// validatePipeline——与 GUI 向导同一份实现，单一校验真源）。hub 未运行
/// （响应超时）时降级：仅输出基础校验结果 + ⚠ 提示，不静默失败。
///
/// 标记协议（CLI ↔ hub 前端的跨进程信箱，同 .pending-confirm 模式）：
/// - 请求 `.cli-validate-req-<nonce>.json`：{nonce, dir, manifest, componentJs}——
///   manifest 为 toml→JSON 转换值（前端校验器直接消费），componentJs 为
///   目录内 component.js 源码（前端做契约检查，无任意路径文件访问）；
///   nonce 后缀支持多终端并发互不踩（三轮评审信箱并发修复）；
/// - 响应 `.cli-validate-resp-<nonce>.json`：{nonce, valid, errors}——前端校
///   验完成后经 cli_validate_submit 命令写回，CLI 轮询匹配 nonce 取结果。
fn validate(path: &str, ctx: &ExecutionContext) -> Result<(), CliError> {
    let input = std::path::Path::new(path);
    let (dir, toml_path) = if input.is_dir() {
        (input.to_path_buf(), input.join("plugin.toml"))
    } else if input.extension().is_some_and(|e| e == "toml") {
        (
            input.parent().unwrap_or(input).to_path_buf(),
            input.to_path_buf(),
        )
    } else {
        return Err(CliError::InvalidArg(
            "expected a plugin directory (holding plugin.toml) or a plugin.toml file".to_string(),
        ));
    };
    if !toml_path.exists() {
        return Err(CliError::InvalidArg(format!(
            "plugin.toml not found: {}",
            toml_path.display()
        )));
    }
    let content = std::fs::read_to_string(&toml_path)
        .map_err(|e| CliError::InvalidArg(format!("cannot read {}: {e}", toml_path.display())))?;

    // ── 基础校验（Rust 结构检查——hub 未运行时的降级面）──
    let value: toml::Value = content
        .parse()
        .map_err(|e| CliError::InvalidArg(format!("invalid TOML: {e}")))?;
    let mut basic_errors: Vec<String> = Vec::new();
    let id = value
        .get("plugin")
        .and_then(|p| p.get("id"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| CliError::InvalidArg("manifest missing [plugin].id".to_string()))?
        .to_string();
    if !id.starts_with("session.") {
        basic_errors.push(format!(
            "[plugin] id 须以 session. 开头（安装通道要求），got {id:?}"
        ));
    }
    if let Some(component) = value
        .get("render")
        .and_then(|r| r.get("component"))
        .and_then(|v| v.as_str())
    {
        if let Some(rel) = component.strip_prefix("@file:") {
            let file = dir.join(rel);
            if !file.exists() {
                basic_errors.push(format!("[render] @file: 引用的文件不存在: {rel}"));
            }
        }
    }
    if let Some(stages) = value.get("pipeline").and_then(|p| p.get("stages")) {
        if stages.as_array().map_or(true, |a| a.is_empty()) {
            basic_errors.push("[pipeline] stages 为空（流水线至少需要一个阶段）".to_string());
        }
    }
    let component_js = match std::fs::read_to_string(dir.join("component.js")) {
        Ok(code) => {
            if !code.contains("JishuPlugin.register") {
                basic_errors.push(
                    "component.js missing \"JishuPlugin.register\" (code contract)".to_string(),
                );
            }
            if !code.contains("version: 1") && !code.contains("version:1") {
                basic_errors
                    .push("component.js 应声明 version: 1（当前 PLUGIN_API_VERSION）".to_string());
            }
            Some(code)
        }
        Err(_) => None,
    };

    // ── 完整校验（hub 运行中）：写请求标记 → 轮询响应 ──
    let manifest_json = serde_json::to_value(&value)
        .map_err(|e| CliError::InvalidArg(format!("manifest 转换失败: {e}")))?;
    let nonce = crate::util::now_ms() as u64;
    let req = serde_json::json!({
        "nonce": nonce,
        "dir": dir.to_string_lossy(),
        "manifest": manifest_json,
        "componentJs": component_js,
    });
    let hub = agent::manifest::hub_home();
    // 三轮评审信箱并发修复：请求/响应文件名带 nonce——多终端并发 validate
    // 不共用单一文件（hub 侧 poll/submit 按同名约定联动）。
    let req_path = hub.join(format!(".cli-validate-req-{nonce}.json"));
    let resp_path = hub.join(format!(".cli-validate-resp-{nonce}.json"));
    crate::util::atomic_write(&req_path, req.to_string().as_bytes())
        .map_err(|e| CliError::InvalidArg(format!("cannot write validate request: {e}")))?;

    let mut hub_errors: Option<Vec<String>> = None;
    for _ in 0..24 {
        std::thread::sleep(std::time::Duration::from_millis(500));
        if let Ok(resp_content) = std::fs::read_to_string(&resp_path) {
            if let Ok(resp) = serde_json::from_str::<serde_json::Value>(&resp_content) {
                if resp.get("nonce").and_then(|n| n.as_u64()) == Some(nonce) {
                    hub_errors = Some(
                        resp.get("errors")
                            .and_then(|e| e.as_array())
                            .map(|a| {
                                a.iter()
                                    .filter_map(|x| x.as_str().map(String::from))
                                    .collect()
                            })
                            .unwrap_or_default(),
                    );
                    let _ = std::fs::remove_file(&resp_path);
                    break;
                }
            }
        }
    }

    let (valid, all_errors, hub_live) = match hub_errors {
        Some(hub_errs) => {
            let mut errs = basic_errors.clone();
            errs.extend(hub_errs);
            (errs.is_empty(), errs, true)
        }
        None => (basic_errors.is_empty(), basic_errors.clone(), false),
    };
    let _ = std::fs::remove_file(&req_path);

    if ctx.json {
        println!(
            "{}",
            serde_json::json!({
                "id": id,
                "path": toml_path.to_string_lossy(),
                "valid": valid,
                "hubFullValidation": hub_live,
                "errors": all_errors,
            })
        );
    } else {
        if valid {
            println!("✓ valid: {id} ({})", toml_path.display());
        } else {
            println!("✗ invalid: {id}");
            for e in &all_errors {
                println!("  - {e}");
            }
        }
        if !hub_live {
            println!("⚠ hub 未运行，仅完成基础校验；完整校验需启动 hub 后重试");
        }
    }
    if !valid {
        // 校验失败以非零码退出（脚本可判）——std::process::exit 由 main 层统一，
        // 这里返回 InvalidArg 语义化（json 模式已打印结果）。
        return Err(CliError::InvalidArg(format!(
            "validation failed with {} error(s)",
            all_errors.len()
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::agent::manifest::env_test_lock;

    /// 1b（v0.9.5 需求1，原需求26）统一寻址：先判别后解析 + 双落点寻址。
    /// 开发机可能设 JISHU_HUB_HOME（shell env 优先于 cfg(test) 隔离），用例
    /// 显式 set_var 到 tempdir + crate 级共享 env 锁（plugin.rs 测试同款）。
    fn lock_env() -> std::sync::MutexGuard<'static, ()> {
        env_test_lock().lock().unwrap_or_else(|e| e.into_inner())
    }

    fn composed_toml(id: &str, name: &str) -> String {
        format!(
            r#"
[plugin]
id = "{id}"
name = "{name}"
kind = "session-composed"

[source]
type = "messages"

[render]
component = "render.list"
mount = "dock-panel"
"#
        )
    }

    fn ctx() -> ExecutionContext {
        ExecutionContext::new(true)
    }

    fn composed_dir(id: &str) -> std::path::PathBuf {
        agent::plugin::composed_plugins_dir().join(id)
    }

    #[test]
    fn add_dispatches_composed_manifest_to_plugins_dir() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let dir = tempfile::tempdir().unwrap();
        let toml_path = dir.path().join("panel.toml");
        std::fs::write(
            &toml_path,
            composed_toml("session.cli-test-panel", "CLI 测试面板"),
        )
        .unwrap();
        add(toml_path.to_str().unwrap(), &ctx()).expect("add composed");
        // 1b-1：落在 plugins/<id>/plugin.toml（不是 agents/）。
        let target = composed_dir("session.cli-test-panel").join("plugin.toml");
        assert!(
            target.exists(),
            "composed manifest should land in plugins/, got {target:?}"
        );
        assert!(!agent::manifest::manifest_dir()
            .join("session.cli-test-panel.toml")
            .exists());
        // 热生效链：.pending-confirm 标记就位（前端确认卡轮询数据源）。
        assert!(composed_dir("session.cli-test-panel")
            .join(".pending-confirm")
            .exists());
        // 默认禁用（确认卡安全阀）。
        assert!(agent::plugin::load_plugin_config()
            .disabled
            .iter()
            .any(|x| x == "session.cli-test-panel"));
        std::env::remove_var("JISHU_HUB_HOME");
    }

    #[test]
    fn get_resolves_composed_plugin_from_plugins_dir() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        // 1b-2：get 统一寻址——组合式插件可从 plugins/<id>/ 读回完整 TOML。
        agent::plugin::save_composed_manifest(
            "session.cli-test-get",
            &composed_toml("session.cli-test-get", "面板"),
        )
        .unwrap();
        get("session.cli-test-get", &ctx()).expect("get composed");
        // agents/ 优先：同 id 不存在时组合式命中（上面已证）；双缺失给双路径提示。
        let err = get("session.no-such-plugin", &ctx()).unwrap_err();
        let msg = match err {
            CliError::InvalidArg(m) => m,
            other => format!("{other:?}"),
        };
        assert!(msg.contains("searched"), "got: {msg}");
        std::env::remove_var("JISHU_HUB_HOME");
    }

    #[test]
    fn update_composed_overwrites_and_keeps_marker_chain() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        // 1b-3：组合式 update——id 一致校验 + 覆盖写回 + 确认卡标记。
        agent::plugin::save_composed_manifest(
            "session.cli-test-upd",
            &composed_toml("session.cli-test-upd", "v1"),
        )
        .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let toml_path = dir.path().join("panel-v2.toml");
        std::fs::write(&toml_path, composed_toml("session.cli-test-upd", "面板 v2")).unwrap();
        update("session.cli-test-upd", toml_path.to_str().unwrap(), &ctx())
            .expect("update composed");
        let content =
            std::fs::read_to_string(composed_dir("session.cli-test-upd").join("plugin.toml"))
                .unwrap();
        assert!(
            content.contains("面板 v2"),
            "update should overwrite manifest"
        );
        // 热生效链：更新后确认标记在位。
        assert!(composed_dir("session.cli-test-upd")
            .join(".pending-confirm")
            .exists());
        // id 不一致拒绝。
        let err = update("session.other-id", toml_path.to_str().unwrap(), &ctx()).unwrap_err();
        let msg = match err {
            CliError::InvalidArg(m) => m,
            other => format!("{other:?}"),
        };
        assert!(msg.contains("cannot change on update"), "got: {msg}");
        std::env::remove_var("JISHU_HUB_HOME");
    }

    #[test]
    fn remove_composed_deletes_directory() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        // 1b-4：组合式 remove——删除 plugins/<id>/ 目录 + 清 disabled 引用。
        agent::plugin::save_composed_manifest(
            "session.cli-test-rm",
            &composed_toml("session.cli-test-rm", "面板"),
        )
        .unwrap();
        let _ = agent::plugin::set_plugin_enabled("session.cli-test-rm", false);
        remove("session.cli-test-rm", &ctx()).expect("remove composed");
        assert!(!composed_dir("session.cli-test-rm").exists());
        assert!(!agent::plugin::load_plugin_config()
            .disabled
            .iter()
            .any(|x| x == "session.cli-test-rm"));
        std::env::remove_var("JISHU_HUB_HOME");
    }

    #[test]
    fn remove_rejects_builtin_composed_plugin() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        // v0.9.7 需求3 C3：收敛后 ensure 只物化 required 件——required 内置
        // 件（mermaid）拒绝卸载；非必需内置件（video-maker）物化后可卸载
        //（还原未部署态）。
        agent::plugin::ensure_builtin_composed_manifests();
        let err = remove("session.mermaid-render", &ctx()).unwrap_err();
        let msg = match err {
            CliError::InvalidArg(m) => m,
            other => format!("{other:?}"),
        };
        assert!(msg.contains("cannot be removed"), "got: {msg}");

        agent::plugin::materialize_builtin_composed("session.video-maker").unwrap();
        remove("session.video-maker", &ctx()).expect("non-required builtin removable");
        assert!(!agent::plugin::composed_plugins_dir()
            .join("session.video-maker")
            .exists());
        std::env::remove_var("JISHU_HUB_HOME");
    }

    #[test]
    fn add_rejects_unrecognized_manifest_shape() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        // 既无 [plugin].id 也无 [info]/[schema]——判别失败给明确指引。
        let dir = tempfile::tempdir().unwrap();
        let toml_path = dir.path().join("mystery.toml");
        std::fs::write(
            &toml_path,
            "[whatever]
key = 1
",
        )
        .unwrap();
        let err = add(toml_path.to_str().unwrap(), &ctx()).unwrap_err();
        let msg = match err {
            CliError::InvalidArg(m) => m,
            other => format!("{other:?}"),
        };
        assert!(msg.contains("unrecognized manifest format"), "got: {msg}");
        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// 需求14 M4（R9）：edit --field 定点编辑——dotted path 赋值 + 值 TOML 化；
    /// 与 update 同守卫（组合件经 save_composed_manifest）；非法路径/未知插件拒绝。
    #[test]
    fn edit_field_targets_composed_manifest() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        // 语言封闭集清单（code-block）——改 name 顶层 [plugin] 段字段。
        let toml_src = r#"[plugin]
id = "session.edit-me"
name = "旧名"
kind = "session-composed"
[source]
type = "code-block"
languages = ["echarts"]
[render]
component = "render.mono-text"
mount = "block-renderer"
"#;
        agent::plugin::save_composed_manifest("session.edit-me", toml_src).unwrap();
        edit(
            "session.edit-me",
            &[
                "plugin.name=新名字".to_string(),
                "render.fallback=\"render.mono-text\"".to_string(),
            ],
            false,
            &ctx(),
        )
        .expect("edit ok");
        let updated =
            std::fs::read_to_string(composed_dir("session.edit-me").join("plugin.toml")).unwrap();
        assert!(updated.contains("新名字"), "got: {updated}");
        assert!(updated.contains("render.mono-text"));
        // 守卫仍生效：id 不可变（改 id → save_composed_manifest 拒绝清单 id 不一致）。
        let err = edit(
            "session.edit-me",
            &["plugin.id=session.other".to_string()],
            false,
            &ctx(),
        )
        .expect_err("id change must be rejected");
        assert!(
            format!("{err:?}").contains("不一致") || format!("{err:?}").contains("cannot change"),
            "got: {err:?}"
        );
        // 非法 dotted path（数组元素）拒绝。
        let err = edit(
            "session.edit-me",
            &["source.languages[0]=x".to_string()],
            false,
            &ctx(),
        )
        .expect_err("array item must be rejected");
        assert!(format!("{err:?}").contains("--field"), "got: {err:?}");
        // 未知插件拒绝。
        let err = edit("session.no-such", &["a.b=1".to_string()], false, &ctx())
            .expect_err("unknown id must be rejected");
        assert!(
            format!("{err:?}").contains("plugin not found"),
            "got: {err:?}"
        );
        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// 需求14 M2：add-hybrid 主题形态——无 component.js 但有 theme.css 时
    /// 放行（渲染体是 css），目标目录不落空 component.js，资产随装。
    #[test]
    fn add_hybrid_accepts_theme_form_without_component_js() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let src = tempfile::tempdir().unwrap();
        std::fs::write(
            src.path().join("plugin.toml"),
            r#"[plugin]
id = "session.theme-cli"
name = "CLI 主题"
kind = "session-composed"
category = "appearance"
[theme]
css = "@file:theme.css"
base = "dark"
[render]
mount = "app-theme"
"#,
        )
        .unwrap();
        std::fs::write(
            src.path().join("theme.css"),
            "[data-jishu-theme=\"session.theme-cli\"]{}",
        )
        .unwrap();
        add_hybrid(src.path().to_str().unwrap(), &ctx()).expect("theme form installs");
        let target = agent::plugin::composed_plugins_dir().join("session.theme-cli");
        assert!(target.join("theme.css").is_file(), "theme.css 随装");
        assert!(
            !target.join("component.js").exists(),
            "主题形态不落空 component.js"
        );
        assert!(target.join(".pending-confirm").is_file(), "确认标记就位");
        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// 需求14 M3（B4）：add 目录形态——智能体桥插件整体落 plugins/<id>/，
    /// 可执行体进确认标记（最高警示），组合家族目录指引 add-hybrid。
    #[test]
    fn add_agent_directory_installs_with_bridge_warning() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let src = tempfile::tempdir().unwrap();
        std::fs::write(
            src.path().join("plugin.toml"),
            r#"schema = 1
kind = "agent"
[info]
id = "zcode-test"
display_name = "zcode test"
[transport]
kind = "acp"
acp_command = ["node", "{plugin_dir}/bridge.js", "--stdio"]
"#,
        )
        .unwrap();
        std::fs::write(src.path().join("bridge.js"), "/* bridge */").unwrap();
        add(src.path().to_str().unwrap(), &ctx()).expect("dir add installs");
        let target = agent::plugin::composed_plugins_dir().join("zcode-test");
        assert!(target.join("plugin.toml").is_file(), "清单落目录形态");
        assert!(target.join("bridge.js").is_file(), "桥脚本随装");
        assert!(!agent::manifest::manifest_dir()
            .join("zcode-test.toml")
            .exists());
        // 默认禁用（确认卡安全阀）。
        assert!(agent::plugin::load_plugin_config()
            .disabled
            .iter()
            .any(|x| x == "zcode-test"));
        // 标记：bridges 最高警示 + ACP 接管摘要。
        let marker = std::fs::read_to_string(target.join(".pending-confirm")).unwrap();
        assert!(marker.contains("bridge.js"), "bridges in marker: {marker}");
        assert!(marker.contains("ACP"), "takeover in marker: {marker}");
        // 组合家族目录 → 指引 add-hybrid。
        let comp = tempfile::tempdir().unwrap();
        std::fs::write(
            comp.path().join("plugin.toml"),
            "[plugin]\nid = \"session.x\"\nname = \"x\"\nkind = \"session-composed\"\n",
        )
        .unwrap();
        let err = add(comp.path().to_str().unwrap(), &ctx()).expect_err("composed dir rejected");
        assert!(format!("{err:?}").contains("add-hybrid"), "got: {err:?}");
        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// 需求14 M5（B10）：get 输出增强数据源——extras（资产指纹+接管摘要）与
    /// get 同源计算；agent 自验回路（skill 第 7 步）依赖该结构。
    #[test]
    fn get_reports_enabled_and_file_fingerprints() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let toml_src = "[plugin]
id = \"session.get-me\"
name = \"g\"
kind = \"session-composed\"
[source]
type = \"code-block\"
languages = [\"echarts\"]
[render]
component = \"@file:component.js\"
mount = \"block-renderer\"
";
        agent::plugin::save_composed_manifest("session.get-me", toml_src).unwrap();
        std::fs::write(
            composed_dir("session.get-me").join("component.js"),
            "JishuPlugin.register(1)",
        )
        .unwrap();
        // get 的增强数据源（同源计算）。
        let path = composed_dir("session.get-me").join("plugin.toml");
        let value: toml::Value = std::fs::read_to_string(&path).unwrap().parse().unwrap();
        let (assets, takeover) =
            agent::plugin::pending_confirm_extras(path.parent().unwrap(), &value);
        assert!(assets
            .iter()
            .any(|a| a.name == "component.js" && a.sha8.len() == 8 && a.size > 0));
        assert_eq!(takeover.as_deref(), Some("将接管 echarts 语言代码块渲染"));
        // 启用态：未禁用。
        assert!(!agent::plugin::load_plugin_config()
            .disabled
            .iter()
            .any(|x| x == "session.get-me"));
        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// 评审 P1-19：add-hybrid 安装前组合件守卫——同语言双装（用户插件之间
    /// 语言集相交）在写盘前拒绝（中文错误、不产生半装目录）。
    #[test]
    fn add_hybrid_rejects_same_language_double_install() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let hybrid_toml = |id: &str| {
            format!(
                r#"[plugin]
id = "{id}"
name = "渲染件"
kind = "session-composed"
[source]
type = "code-block"
languages = ["mermaid"]
[render]
component = "@file:component.js"
mount = "block-renderer"
"#
            )
        };
        let component = "JishuPlugin.register({ version: 1 });";
        let dir_a = tempfile::tempdir().unwrap();
        std::fs::write(
            dir_a.path().join("plugin.toml"),
            hybrid_toml("session.cli-lang-a"),
        )
        .unwrap();
        std::fs::write(dir_a.path().join("component.js"), component).unwrap();
        add_hybrid(dir_a.path().to_str().unwrap(), &ctx()).expect("首装放行");
        assert!(composed_dir("session.cli-lang-a")
            .join("plugin.toml")
            .is_file());
        // 语言守卫只对启用集校验（禁用件不占语言位）——CLI 装的件默认禁用
        //（确认卡安全阀），先启用 A 再装同语言 B 才触发冲突。
        agent::plugin::set_plugin_enabled("session.cli-lang-a", true).unwrap();
        // 同语言第二件：写盘前拒绝（中文错误）。
        let dir_b = tempfile::tempdir().unwrap();
        std::fs::write(
            dir_b.path().join("plugin.toml"),
            hybrid_toml("session.cli-lang-b"),
        )
        .unwrap();
        std::fs::write(dir_b.path().join("component.js"), component).unwrap();
        let err =
            add_hybrid(dir_b.path().to_str().unwrap(), &ctx()).expect_err("同语言双装必须拒绝");
        let msg = match err {
            CliError::InvalidArg(m) => m,
            other => format!("{other:?}"),
        };
        assert!(msg.contains("语言接管冲突"), "got: {msg}");
        assert!(msg.contains("已由插件"), "错误须指认接管者: {msg}");
        // 守卫在写盘前——半装目录不产生。
        assert!(!composed_dir("session.cli-lang-b").exists());
        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// 评审九（装链补查）：add-hybrid 的 component.js 须声明 version: 1
    ///（与 CLI validate 基础校验同款；缺失 fail loud）。
    #[test]
    fn add_hybrid_requires_version_declaration() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let toml_src = r#"[plugin]
id = "session.cli-ver"
name = "v"
kind = "session-composed"
[source]
type = "code-block"
languages = ["toml-demo"]
[render]
component = "@file:component.js"
mount = "block-renderer"
"#;
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("plugin.toml"), toml_src).unwrap();
        // 缺版本声明 → 拒。
        std::fs::write(dir.path().join("component.js"), "JishuPlugin.register({});").unwrap();
        let err = add_hybrid(dir.path().to_str().unwrap(), &ctx()).expect_err("缺 version 拒绝");
        let msg = match err {
            CliError::InvalidArg(m) => m,
            other => format!("{other:?}"),
        };
        assert!(msg.contains("version: 1"), "got: {msg}");
        assert!(!composed_dir("session.cli-ver").exists());
        // 声明在位 → 放行。
        std::fs::write(
            dir.path().join("component.js"),
            "JishuPlugin.register({ version: 1 });",
        )
        .unwrap();
        add_hybrid(dir.path().to_str().unwrap(), &ctx()).expect("version: 1 在位放行");
        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// 评审十：CLI remove 收尾清 skillhub 台账——台账含 slug → remove →
    /// 台账无（对齐 GUI 卸载链「先 plugin_remove 后清台账」）。
    #[test]
    fn remove_clears_skillhub_ledger_entry() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let id = "session.cli-rm-ledger";
        agent::plugin::save_composed_manifest(id, &composed_toml(id, "台账件")).unwrap();
        // 伪造台账条目（skillhub_install 注册的 hub 插件目录形态，id 即 slug）。
        std::fs::write(
            tmp.path().join("skillhub-installed.json"),
            format!(r#"{{"{id}": "1.0.0"}}"#),
        )
        .unwrap();
        assert!(agent::skillhub::skillhub_installed()
            .unwrap()
            .contains_key(id));
        remove(id, &ctx()).expect("remove ok");
        assert!(!agent::skillhub::skillhub_installed()
            .unwrap()
            .contains_key(id));
        std::env::remove_var("JISHU_HUB_HOME");
    }
}
