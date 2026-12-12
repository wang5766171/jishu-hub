use std::sync::Mutex;

use tauri::Manager;

use crate::{agent, with_app_state, AppState};

#[tauri::command]
pub(crate) fn list_agents(
    state: tauri::State<'_, Mutex<AppState>>,
) -> Result<Vec<agent::AgentInfo>, String> {
    let s = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    Ok(s.registry.list_agents())
}

#[tauri::command]
pub(crate) async fn agent_list_statuses(
    state: tauri::State<'_, Mutex<AppState>>,
) -> Result<Vec<agent::AgentStatus>, String> {
    // 2026-12-08：脱锁取登记簿，拼状态清单放到阻塞线程池里做（同 `agent_refresh_health`）。
    // 它原是同步命令——同步命令跑在主线程上，而清单里桥接程序那一项要起子进程问版本（平时 0.8 秒，
    // 机器忙时十几秒）；攥着应用状态锁在主线程上做，期间整个窗口和所有要这把锁的命令都得等。
    let registry = with_app_state(&state, |s| s.registry.clone())?;
    tauri::async_runtime::spawn_blocking(move || registry.list_agent_statuses())
        .await
        .map_err(|e| e.to_string())
}

/// manifest 加载失败清单（v0.8.1 需求1 M2）：环境检测页渲染警示条，
/// 让坏 manifest（未知字段/非法模板/id 冲突）对用户可见而非仅 log。
#[tauri::command]
pub(crate) fn agent_manifest_errors(
    state: tauri::State<'_, Mutex<AppState>>,
) -> Vec<(String, String)> {
    let s = state.lock().unwrap_or_else(|e| e.into_inner());
    s.registry.manifest_errors.clone()
}

/// v0.9.8 需求10-①：CLI 启停变更跨进程信箱消费（D3 用户裁决）——读
/// `.cli-plugin-changed` 标记（CLI set_enabled 落盘）并**删除**（一次性
/// 消费语义）。返回 None = 无变更（轮询轻量）。GUI 确认卡展示变更清单，
/// 点「同步」走 plugin_reload（读新 plugins.json 热重建 + emit
/// plugins-changed），「暂不」仅关卡片（状态留待下次手动重载）。
#[tauri::command]
pub(crate) fn cli_plugin_changed_poll() -> Option<serde_json::Value> {
    let marker = agent::manifest::hub_home().join(".cli-plugin-changed");
    let content = std::fs::read_to_string(&marker).ok()?;
    let _ = std::fs::remove_file(&marker);
    serde_json::from_str::<serde_json::Value>(&content).ok()
}

/// CLI plugins validate 的跨进程信箱（v0.9.5 需求1（原需求26）1c）：读请求
/// 标记（CLI 写入的 .cli-validate-req-<nonce>.json——manifest JSON + componentJs
/// 源码自包含，前端零任意路径访问）。返回 None 表示无待处理请求。
/// 三轮评审信箱并发修复：请求/响应文件名带 nonce 后缀——多终端并发
/// validate 不再共用单一文件互相覆盖（修前第二个 CLI 覆盖第一个的请求，
/// nonce 不匹配各自超时）。取最早写入的请求（FIFO）。
#[tauri::command]
pub(crate) fn cli_validate_poll() -> Option<serde_json::Value> {
    let hub = agent::manifest::hub_home();
    let mut oldest: Option<(std::time::SystemTime, std::path::PathBuf)> = None;
    let Ok(entries) = std::fs::read_dir(&hub) else {
        return None;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with(".cli-validate-req-") || !name.ends_with(".json") {
            continue;
        }
        let mtime = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        // MSRV 1.79：is_none_or 需 1.82，用 map_or 等价表达。
        if oldest.as_ref().map_or(true, |(t, _)| mtime < *t) {
            oldest = Some((mtime, entry.path()));
        }
    }
    let (_, req_path) = oldest?;
    let Ok(content) = std::fs::read_to_string(&req_path) else {
        return None;
    };
    // 同 nonce 的旧响应残留——清掉避免本次误配（nonce 匹配在 CLI 侧）。
    if let Some(nonce) = serde_json::from_str::<serde_json::Value>(&content)
        .ok()
        .and_then(|v| v.get("nonce").and_then(|n| n.as_u64()))
    {
        let resp_path = hub.join(format!(".cli-validate-resp-{nonce}.json"));
        if resp_path.exists() {
            let _ = std::fs::remove_file(&resp_path);
        }
    }
    serde_json::from_str(&content).ok()
}

/// CLI validate 信箱回写：前端校验器（validateManifest/validatePipeline——
/// 与 GUI 向导同一份 TS 实现）跑完写 .cli-validate-resp-<nonce>.json，CLI
/// 轮询匹配 nonce 取结果（并发隔离，见 poll 注释）。
#[tauri::command]
pub(crate) fn cli_validate_submit(response: serde_json::Value) -> Result<(), String> {
    let nonce = response
        .get("nonce")
        .and_then(|n| n.as_u64())
        .ok_or("cli_validate_submit 响应缺少 nonce")?;
    let resp_path = agent::manifest::hub_home().join(format!(".cli-validate-resp-{nonce}.json"));
    crate::util::atomic_write(&resp_path, response.to_string().as_bytes())
        .map_err(|e| format!("cannot write validate response: {e}"))
}

#[tauri::command]
pub(crate) async fn agent_refresh_health(
    state: tauri::State<'_, Mutex<AppState>>,
) -> Result<(), String> {
    // v0.7.2 需求 1 / M2.2+M2.3：脱锁取 Arc<registry>，用 spawn_blocking 调
    // refresh_health_blocking（scoped threads 并发 probe_sync）。此前命令持锁顺序
    // probe_sync 4 个 agent，耗时为各项之和且阻塞所有 AppState 命令。
    let __t = std::time::Instant::now();
    let registry = with_app_state(&state, |s| s.registry.clone())?;
    tauri::async_runtime::spawn_blocking(move || registry.refresh_health_blocking())
        .await
        .map_err(|e| e.to_string())?;
    log::info!("[startup] agent_refresh_health: {:?}", __t.elapsed());
    Ok(())
}

/// Check transport-bridge installation status for a specific agent (routed
/// through adapter contract — e.g. claude_code's claude-agent-acp dependency).
#[tauri::command]
pub(crate) fn check_transport_bridge(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
) -> Result<serde_json::Value, String> {
    let s = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    let agent = s
        .registry
        .get(&agent_id)
        .ok_or_else(|| format!("Agent not found: {}", agent_id))?;
    agent
        .as_transport_bridge()
        .ok_or_else(|| format!("Agent {} has no transport bridge", agent_id))?
        .check_transport_bridge()
}

/// 官方直连认证状态（v0.7.6 需求3，adapter contract 路由）。None = 该
/// agent 无官方认证概念（UI 不渲染认证卡）。
#[tauri::command]
pub(crate) fn agent_official_auth(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
) -> Result<Option<agent::OfficialAuthStatus>, String> {
    let s = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    let agent = s
        .registry
        .get(&agent_id)
        .ok_or_else(|| format!("Agent not found: {}", agent_id))?;
    Ok(agent.official_auth())
}

/// Install transport bridge for a specific agent (routed through adapter
/// contract). The MutexGuard is released before .await to keep the future
/// Send-safe (mirrors install_mcp_adapter; v0.8.1 需求1 M1 经
/// TransportBridgeDependency 角色分发，消除对 ClaudeCodeAgent 的硬编码).
#[tauri::command]
pub(crate) async fn install_transport_bridge(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
) -> Result<String, String> {
    let registry = with_app_state(&state, |s| s.registry.clone())?;
    let agent = registry
        .get(&agent_id)
        .ok_or_else(|| format!("Agent not found: {}", agent_id))?;
    agent
        .as_transport_bridge()
        .ok_or_else(|| format!("Agent {} has no transport bridge", agent_id))?
        .install_transport_bridge()
        .await
}

// ── 权限模式（v0.7.3 需求2 P-1/P-3/P-4）─────────────────────────────────────

/// 给界面的错误：说清楚是哪一步没成功、为什么。底层错误的文字是空的时候换成一句
/// 说明——空字符串的拒绝在界面上什么也看不到（D2）。
fn plain_error(step: &str, error: impl std::fmt::Display) -> String {
    let reason = error.to_string();
    let reason = reason.trim();
    if reason.is_empty() {
        format!("{step}没有成功（底层没有给出原因）")
    } else {
        format!("{step}没有成功：{reason}")
    }
}

/// 读取 agent 工具模式（Hub 全局；jishu-self 的 full/readonly）。`None` = 从未设置过
/// （界面按「完全访问」显示）。读不出来时报错，不再悄悄当成「没设置过」（D2）。
#[tauri::command]
pub(crate) fn get_agent_tool_mode(agent_id: String) -> Result<Option<String>, String> {
    crate::hub::load_agent_tool_mode(&agent_id).map_err(|e| plain_error("读取工具模式", e))
}

/// 设置 agent 工具模式并持久化（合法值以 adapter 声明的 permission_modes 为准）。
/// 工具集经 spawn 参数（--tools）注入，而 PiRpc 会话是持久进程——模式变化时
/// 终止该 agent 的活跃会话进程，下一条消息自动重启（--session-id 恢复历史），
/// 使新模式立即对既有会话生效。
#[tauri::command]
pub(crate) async fn set_agent_tool_mode(
    app: tauri::AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    mode: String,
) -> Result<(), String> {
    let (modes, provider) = {
        let s = state
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?;
        let agent = s.registry.require_agent(&agent_id)?;
        agent
            .permission_modes()
            .ok_or_else(|| format!("Agent {} has no permission modes", agent_id))?
    };
    if provider != crate::agent::PermissionModeProvider::HubToolMode {
        return Err(format!("Agent {} does not use hub tool mode", agent_id));
    }
    if !modes.contains(&mode) {
        return Err(format!("Unknown tool mode: {}", mode));
    }

    // v0.8.0 需求1 P-2 收尾（融入会话工具模式，用户裁决）：full-approve 档
    // 联动写 Pi settings 的 toolApproval=smart（逐次审批扩展读此键）；
    // full 档写 off（原行为）。工具集本身两档相同（full），审批开关是唯一
    // 差异——重启会话使内存设置即时生效（扩展每次评估读内存设置）。
    let tool_approval = match mode.as_str() {
        "full-approve" => "ask_always",
        "smart-approve" => "smart",
        "full" => "off",
        _ => "off", // readonly 工具白名单已限制写操作，审批关闭
    };
    // 重启判定以 Pi 侧 toolApproval 新旧值为准（v0.8.1 GUI 实测修复）：
    // 此前按 hub 档位对比且 None 视同 full——首次显式选择 full 不重启会话，
    // 但从未配置时 Pi 扩展的内存默认值是 smart（≠ off），旧进程继续逐次审批，
    // 完全访问档照样弹窗。凡 Pi 侧生效值变化（含 None→off）都重启。
    let old_approval = crate::agent::jishu_self::config::load_jishu_config()
        .ok()
        .and_then(|cfg| {
            cfg.get("toolApproval")
                .and_then(|v| v.as_str())
                .map(str::to_string)
        });
    let approval_changed = old_approval.as_deref() != Some(tool_approval);

    // hub 档位变化（驱动 GUI 选择态与策略链）同样触发重启；两判据取或，
    // hub 档位未变但 Pi 侧值变化时也要刷新（上面 approval_changed）。
    let previous =
        crate::hub::load_agent_tool_mode(&agent_id).map_err(|e| plain_error("读取工具模式", e))?;
    let changed = previous.as_deref().unwrap_or("full") != mode || approval_changed;

    // 两半都要落盘（D2）。先落 Hub 这一半：写不进去就到此为止，另一半不动。
    crate::hub::save_agent_tool_mode(&agent_id, &mode)
        .map_err(|e| plain_error("保存工具模式", e))?;
    // Pi 设置是另一半（审批开关）。写不进去就把 Hub 的改回去——不留「界面说变更前
    // 审批、引擎照旧不弹」的半截状态，也不再把失败吞掉。
    // 错误立刻换成文字：底层错误的盒子不是 `Send`，不能带着它跨过后面的 `.await`。
    let saved = crate::agent::jishu_self::config::save_jishu_config(&serde_json::json!({
        "toolApproval": tool_approval
    }))
    .map_err(|e| e.to_string());
    if let Err(e) = saved {
        let rolled_back = match &previous {
            Some(before) => crate::hub::save_agent_tool_mode(&agent_id, before),
            None => crate::hub::remove_agent_tool_mode(&agent_id),
        };
        if let Err(rollback) = rolled_back {
            log::warn!("[tool-mode] 工具模式回滚没有写回去：{rollback}");
        }
        return Err(plain_error("保存审批开关（Pi 设置）", e));
    }

    if changed {
        // 收集并清空该 agent 会话条目的 AcpControl（gui id 与 resolved id 可能各持一份
        // 克隆，shutdown 幂等），existing_acp_session 随后找不到可复用进程即触发 respawn。
        //
        // v0.10.0 公司实测反馈第 6 点（用户裁决「这个不应该打断」）：回合还在跑的会话
        // **不重启**——它带着旧档位把这一轮跑完。审批开关已经进了启动签名
        // （`ConfigAdapter::process_config_tag`），回合结束后进程留着，下一次发送时按
        // 漂移回收重拉，新档位从下一轮起生效。空闲的会话照旧立即重启。
        let chat_state = app.state::<std::sync::Mutex<crate::chat::ChatState>>();
        let (still_running, controls): (usize, Vec<crate::acp_runtime::AcpControl>) = {
            let mut s = chat_state
                .lock()
                .map_err(|_| "Chat state lock poisoned".to_string())?;
            let turn_running =
                |p: &crate::chat::ChatProcess| p.acp.as_ref().is_some_and(|acp| acp.turn_active());
            let still_running = s
                .processes
                .values()
                .filter(|p| p.agent_id == agent_id && turn_running(p))
                .count();
            let keys: Vec<String> = s
                .processes
                .iter()
                .filter(|(_, p)| p.agent_id == agent_id && !turn_running(p))
                .map(|(k, _)| k.clone())
                .collect();
            let controls = keys
                .iter()
                .filter_map(|k| s.processes.get_mut(k).and_then(|p| p.acp.take()))
                .collect();
            (still_running, controls)
        };
        if still_running > 0 {
            log::info!(
                "[tool-mode] {agent_id} 有 {still_running} 个会话的回合还在跑，没有重启；下一次发送前按新档位重拉"
            );
        }
        for control in controls {
            control.shutdown().await;
        }
    }
    Ok(())
}

/// 读取 agent 配置承载的权限模式（如 codex 的 approval_policy）。
#[tauri::command]
pub(crate) fn get_agent_permission_mode(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
) -> Result<Option<String>, String> {
    let s = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    match s
        .registry
        .require_agent(&agent_id)?
        .as_permission_mode_config()
    {
        Some(cfg) => cfg.get_permission_mode(),
        None => Ok(None),
    }
}

/// 设置 agent 配置承载的权限模式。
#[tauri::command]
pub(crate) fn set_agent_permission_mode(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    mode: String,
) -> Result<(), String> {
    let s = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    s.registry
        .require_agent(&agent_id)?
        .as_permission_mode_config()
        .ok_or_else(|| {
            format!(
                "Agent {} does not back permission mode by its config",
                agent_id
            )
        })?
        .set_permission_mode(&mode)
}

// ── 需求16：迁移状态查询与重试（前端阻断卡/进度呈现） ──

#[tauri::command]
pub(crate) fn migration_status() -> serde_json::Value {
    crate::migrations::status()
}

#[tauri::command]
pub(crate) fn migration_retry(app: tauri::AppHandle) -> Result<(), String> {
    crate::migrations::run_pending(Some(app))
}

// 安装登记的用例在 `agents/install_ledger_tests.rs`（文件规模的原因，见该
// 文件头）；它只含用例。
#[cfg(test)]
mod install_ledger_tests;

#[cfg(test)]
mod tests {

    /// 2026-12-08：拼状态清单里有要起子进程的检查（桥接程序的版本）。同步命令跑在主线程上，攥着应用状态锁
    /// 在主线程里拼清单，期间整个窗口和所有要这把锁的命令都得等（实测进指挥台读候选时卡 3～16 秒）。
    /// 源码守卫：命令是 `async`、先脱锁取登记簿、清单放到阻塞线程池里拼（同 `agent_refresh_health`）。
    /// 找的几句都拼出来（不写成整句字面量）——这个文件连着这段测试一起读，整句写在这儿会被它自己匹配上
    ///（第一版就是这样：把命令改回同步，用例照样过）。
    #[test]
    fn listing_statuses_runs_off_the_main_thread_without_the_app_state_lock() {
        let src = include_str!("agents.rs");
        let signature = ["pub(crate) async fn agent_", "list_statuses("].concat();
        let head = src
            .split(&signature)
            .nth(1)
            .expect("agent_list_statuses 必须是 async 命令——同步命令跑在主线程上");
        let body = head.split("\n}\n").next().expect("找到命令体");
        let unlock_first = ["with_app_state(&state, |s| s.registry", ".clone())"].concat();
        let off_thread = ["spawn_blocking(move || registry.list_agent_", "statuses())"].concat();
        assert!(body.contains(&unlock_first), "要先脱锁取登记簿：{body}");
        assert!(
            body.contains(&off_thread),
            "清单要放到阻塞线程池里拼：{body}"
        );
    }
}

#[cfg(test)]
mod tool_mode_error_tests {
    use super::plain_error;

    /// 给界面的错误永远非空：底层给不出原因时也要说清楚是哪一步（D2）。
    #[test]
    fn errors_sent_to_the_ui_are_never_empty() {
        let blank = plain_error("保存工具模式", "");
        assert!(
            blank.contains("保存工具模式") && !blank.trim().is_empty(),
            "{blank}"
        );
        let spaces = plain_error("读取工具模式", "   ");
        assert!(
            spaces.contains("读取工具模式") && !spaces.trim().is_empty(),
            "{spaces}"
        );
        let real = plain_error("保存工具模式", "系统找不到指定的文件。 (os error 2)");
        assert_eq!(
            real,
            "保存工具模式没有成功：系统找不到指定的文件。 (os error 2)"
        );
    }
}
