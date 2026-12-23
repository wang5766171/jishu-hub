//! pi_rpc_runtime 子模块（v0.9.5 三轮评审 C13 拆分：零逻辑变更纯移动，
//! 来源与拆分说明见主文件头处置说明）。

/// hub_invoke 桥接命令分发：pi 扩展经带保留标题前缀的
/// `extension_ui_request(method="select")` 发起同步调用，Hub 直接执行后端函数
/// 并通过 extension_ui_response 返回结果，不经过前端。
/// 当前的调用方是 hub 随包部署的几个单文件扩展（组合插件流水线查询 /
/// preview_html / plugin-invoke）。
///
/// v0.10.0：任务执行器与任务编排器的桥接命令（步骤上报 / 计划修订 / 节点派发 /
/// 运行启动等）随现有任务实现整体清除，不再受理。
pub(crate) static HUB_APP_HANDLE: std::sync::OnceLock<tauri::AppHandle> =
    std::sync::OnceLock::new();

pub(crate) fn handle_hub_invoke(
    command: &str,
    params: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    match command {
        // 组合插件的流水线阶段查询：按插件 id 取展开后的阶段声明（展开在
        // Rust 侧，调用方保持薄）。
        "composed_plugin_pipeline" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or("composed_plugin_pipeline 参数缺少 id")?;
            crate::agent::plugin::composed_pipeline_by_id(id)
        }
        // v0.9.2 测试期：preview_html 工具落点——校验文件后向前端广播预览事件
        //（会话插件 session.html-preview 的停靠面板接收渲染并自动展开）。
        // v0.9.3 测试期（前端项目预览）：新增 url 模式——agent 开发前端项目时
        // 先起 dev server（vite/webpack 等），预览应指向 http://localhost:端口
        // （外链 CSS/JS、HMR 均由 dev server 提供；单文件 srcDoc 预览必然丢样
        // 式——用户实测 agent 被迫内联资源）。仅放行本机回环地址。
        "plugin_preview_html" => {
            // v0.10.0 需求6-B：用户关了「HTML 预览」插件后不再打开面板——关着的新会话里
            // 扩展本就不装载，这里兜住关之前就已经起着的会话。
            if !crate::extension_deploy::is_bundled_extension_enabled("html-preview") {
                return Err(
                    "「HTML 预览」插件已关闭，无法打开预览（在插件中心重新打开即可）".to_string(),
                );
            }
            let session_id = params
                .get("session_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if let Some(url) = params
                .get("url")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
            {
                validate_loopback_preview_url(url)?;
                if let Some(app) = HUB_APP_HANDLE.get() {
                    use tauri::Emitter;
                    let _ = app.emit(
                        "session-plugin-preview",
                        serde_json::json!({
                            "url": url,
                            "session_id": session_id,
                        }),
                    );
                } else {
                    return Err("Hub 界面未就绪，无法打开预览".to_string());
                }
                return serde_json::to_value(serde_json::json!({ "opened": true, "url": url }))
                    .map_err(|e| e.to_string());
            }
            let file = params
                .get("file")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .ok_or("plugin_preview_html: file is required")?;
            let path = std::path::PathBuf::from(file);
            if !path.is_file() {
                return Err(format!("文件不存在: {file}"));
            }
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase());
            if !matches!(ext.as_deref(), Some("html") | Some("htm")) {
                return Err("仅支持 .html / .htm 文件".to_string());
            }
            let size = std::fs::metadata(&path).map_err(|e| e.to_string())?.len();
            if size > 2 * 1024 * 1024 {
                return Err(format!("文件 {size} 字节超过 2MB 预览上限"));
            }
            // Windows canonicalize() 产出 \\?\C:\... verbatim 前缀，会被
            // read_text_file 的 validate_path 当 UNC 路径拒绝（用户实测
            // 「UNC paths are not allowed」）——剥前缀还原普通盘符路径。
            // v0.9.7 需求6 F3：抽公共 crate::commands::sessions::canonicalize_stripped。
            let canonical =
                crate::commands::sessions::canonicalize_stripped(std::path::Path::new(file));
            if let Some(app) = HUB_APP_HANDLE.get() {
                use tauri::Emitter;
                let _ = app.emit(
                    "session-plugin-preview",
                    serde_json::json!({
                        "file": canonical,
                        "session_id": session_id,
                    }),
                );
            } else {
                return Err("Hub 界面未就绪，无法打开预览".to_string());
            }
            serde_json::to_value(serde_json::json!({ "opened": true, "file": canonical }))
                .map_err(|e| e.to_string())
        }
        // v0.9.5 需求1（原需求26）6b——方向四：agent 经 plugin-invoke 扩展
        // 触发插件动作。闸门：agent-tools.json 物化清单存在该工具（= 插件
        // 启用且声明过 [[agent-tool]]）；执行：向 webview 广播事件（前端
        // 动作链消费），同步返回受理结果（UI 类动作异步执行——工具返回
        // "已触发"语义，与 preview_html 的受理模式同构）。
        "plugin_invoke" => {
            // v0.10.0 收口批（评审 P1）：用户关了「插件工具调用」后不再放行——与
            // plugin_preview_html 同一道闸，兜住关之前就已经起着的会话。
            if !crate::extension_deploy::is_bundled_extension_enabled("hub-ext.plugin-invoke") {
                return Err(
                    "「插件工具调用」已关闭，无法调用插件工具（在插件中心重新打开即可）"
                        .to_string(),
                );
            }
            let tool = params
                .get("tool")
                .and_then(|v| v.as_str())
                .ok_or("plugin_invoke 参数缺少 tool")?;
            let args = params
                .get("args")
                .cloned()
                .unwrap_or(serde_json::Value::Null);
            let tools = crate::agent::plugin::load_agent_tools();
            let entry = tools
                .iter()
                .find(|e| e.name == tool)
                .ok_or(format!("agent-tool {tool:?} 不存在或插件已停用"))?;
            // 三轮评审 B1（能力诚实）：无 UI 宿主时明确报错而非假报成功——
            // 与 plugin_preview_html 同款「Hub 界面未就绪」语义，agent 拿到
            // 真实失败可如实告知用户。
            let app = HUB_APP_HANDLE
                .get()
                .ok_or("Hub 界面未就绪，无法触发插件动作（无 UI 宿主）")?;
            use tauri::Emitter;
            let _ = app.emit(
                "plugin-tool-invoke",
                serde_json::json!({
                    "pluginId": entry.plugin_id,
                    "tool": entry.name,
                    "args": args,
                }),
            );
            Ok(serde_json::json!({
                "triggered": true,
                "pluginId": entry.plugin_id,
                "tool": entry.name,
            }))
        }
        // v0.10.0 需求2 装包后（产物中心里多出 `…/dispatcher/nul`，用户选定「给它一个交动作的工具」）：
        // 主智能体经 jishu_action 工具交动作（随包扩展 jishu-lead-action.ts）。v0.10.1「出方案改成一段」
        // 第一段起动作里可以带完整方案、要当场校验落地（读写档案库，异步），所以它的应答搬到了
        // [`answer_lead_action`]（在 `answer_hub_invoke` 里、写回之前认出来）；这里不再受理 lead_action。
        // v0.10.1 需求4 反馈 #5（2026-12-10，用户裁决「只有内置 jishu agent 用内部工具上报」）：
        // 执行者经 jishu_step_result 工具上报步骤结果（随包扩展 jishu-step-result.ts）。是不是在追踪的
        // 执行者会话、结果认不认得，都在服务里按会话号判；这里只做转发，回执原样进工具结果。
        "step_result" => {
            // 用户关了这个扩展：还起着的旧进程里工具还在，这里兜住（同 lead_action 的闸）。
            if !crate::extension_deploy::is_bundled_extension_enabled("hub-ext.step-result") {
                return Err(
                    "「执行者上报结果」已关闭，结果没有报上（在插件中心重新打开即可）".to_string(),
                );
            }
            let session_id = params
                .get("session_id")
                .and_then(|v| v.as_str())
                .ok_or("step_result 参数缺少 session_id")?;
            let result = params
                .get("result")
                .cloned()
                .ok_or("step_result 参数缺少 result")?;
            let app = HUB_APP_HANDLE.get().ok_or("Hub 界面未就绪，结果没有报上")?;
            let service = crate::commands::command_center::service_of(app)
                .ok_or("任务指挥台没有启动，结果没有报上")?;
            let message = service.record_step_tool_result(session_id, result)?;
            Ok(serde_json::json!({ "message": message }))
        }
        _ => Err(format!("未知 hub_invoke 命令: {command}")),
    }
}

/// 预览 url 校验：仅放行 http/https 的本机回环地址（localhost / 127.0.0.1 /
/// [::1]）。dev server 预览的安全边界——外网/内网地址一律拒绝（防把 Hub
/// 面板当任意站点浏览器用）。
fn validate_loopback_preview_url(url: &str) -> Result<(), String> {
    let (scheme, rest) = url
        .split_once("://")
        .ok_or("预览地址需为 http/https URL（dev server 地址，如 http://localhost:5173）")?;
    if scheme != "http" && scheme != "https" {
        return Err("预览地址仅支持 http/https（dev server 地址）".to_string());
    }
    // authority = 端口前的主机部分（截掉路径/查询/锚点；剥 userinfo）。
    let authority = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .rsplit('@')
        .next()
        .unwrap_or("");
    let host = if authority.starts_with('[') {
        authority
            .split(']')
            .next()
            .unwrap_or("")
            .trim_start_matches('[') // IPv6 字面量 [::1]
    } else {
        authority.split(':').next().unwrap_or("")
    };
    match host {
        "localhost" | "127.0.0.1" | "::1" => Ok(()),
        other => Err(format!(
            "仅支持本机回环地址预览（localhost/127.0.0.1），收到: {other}"
        )),
    }
}

/// hub_invoke 桥接的回写半程（v0.9.8 评审修复轮 R2 自连接循环纯移出，零逻辑
/// 变更）：从 select 标题里取出 `{command, params}`，经 [`handle_hub_invoke`]
/// 执行后，把 `{success, data|error}` 的 JSON 串作为这个请求的应答写回引擎
/// ——扩展侧 `ctx.ui.select` 拿到的返回值就是它。
///
/// `lead_action`（jishu_action 工具）不再走 [`handle_hub_invoke`]：动作里带了
/// **完整方案**的 plan 要当场校验落地（读写档案库，异步），见 [`answer_lead_action`]。
pub(crate) async fn answer_hub_invoke(
    stdin: &std::sync::Arc<tokio::sync::Mutex<tokio::process::ChildStdin>>,
    title: &str,
    msg: &serde_json::Value,
) {
    let payload_str = title.strip_prefix("\x00hub_invoke:").unwrap_or("{}");
    let request_id = msg
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let payload: serde_json::Value =
        serde_json::from_str(payload_str).unwrap_or_else(|_| serde_json::json!({}));
    let command = payload
        .get("command")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let params = payload
        .get("params")
        .cloned()
        .unwrap_or_else(|| serde_json::json!({}));
    if command == "lead_action" {
        answer_lead_action(stdin, &request_id, &params).await;
        return;
    }
    if command == "worktree_action" {
        answer_worktree_action(stdin, &request_id, &params).await;
        return;
    }
    let result = handle_hub_invoke(command, &params);
    write_invoke_response(stdin, &request_id, result).await;
}

/// hub_invoke 桥的应答写回：`{success, data|error}` 的 JSON 串作为这个请求的应答
/// 写回引擎（和成功的应答同一个形状）。流的类型见 [`super::send_pi_command`]。
async fn write_invoke_response<W>(
    stdin: &std::sync::Arc<tokio::sync::Mutex<W>>,
    request_id: &str,
    result: Result<serde_json::Value, String>,
) where
    W: tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let response_value = match result {
        Ok(data) => serde_json::json!({
            "type": "extension_ui_response",
            "id": request_id,
            "value": serde_json::json!({ "success": true, "data": data }).to_string()
        }),
        Err(err) => serde_json::json!({
            "type": "extension_ui_response",
            "id": request_id,
            "value": serde_json::json!({ "success": false, "error": err }).to_string()
        }),
    };
    let _ = super::send_pi_command(stdin, &response_value).await;
}

/// `worktree_action`（jishu_worktree 工具，v0.10.2 需求16 第二步）的应答 glue：扩展开关的闸、
/// 应用句柄在这里；本体在 [`crate::commands::git_worktree::worktree_tool_action`]（建 / 列 / 进 / 删
/// 都要跑 git，异步）。同 lead_action 的死锁理由：连接循环里不等，起独立任务做、做完把应答写回。
async fn answer_worktree_action<W>(
    stdin: &std::sync::Arc<tokio::sync::Mutex<W>>,
    request_id: &str,
    params: &serde_json::Value,
) where
    W: tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    // 用户关了这个扩展：还起着的旧进程里工具还在，这里兜住（同 lead_action 的闸）。
    if !crate::extension_deploy::is_bundled_extension_enabled("hub-ext.worktree-tool") {
        write_invoke_response(
            stdin,
            request_id,
            Err("「工作树工具」已关闭，动作没有做成（在插件中心重新打开即可）".to_string()),
        )
        .await;
        return;
    }
    let Some(app) = HUB_APP_HANDLE.get() else {
        write_invoke_response(
            stdin,
            request_id,
            Err("Hub 界面未就绪，动作没有做成".to_string()),
        )
        .await;
        return;
    };
    let params = params.clone();
    let request_id = request_id.to_string();
    let stdin = stdin.clone();
    tokio::spawn(async move {
        use tauri::Manager as _;
        let state = app.state::<std::sync::Mutex<crate::AppState>>();
        let outcome = crate::commands::git_worktree::worktree_tool_action(
            app.clone(),
            state.inner(),
            &params,
        )
        .await;
        write_invoke_response(&stdin, &request_id, outcome).await;
    });
}

/// `lead_action`（jishu_action 工具，v0.10.0 需求2）的应答 glue：扩展开关的闸、参数、
/// 从应用句柄拿服务，都在这里；本体在 [`answer_lead_action_with_service`]（测试直接驱动它）。
async fn answer_lead_action(
    stdin: &std::sync::Arc<tokio::sync::Mutex<tokio::process::ChildStdin>>,
    request_id: &str,
    params: &serde_json::Value,
) {
    // 用户关了这个扩展：还起着的旧进程里工具还在，这里兜住（同 plugin_invoke 的闸）。
    if !crate::extension_deploy::is_bundled_extension_enabled("hub-ext.lead-action") {
        write_invoke_response(
            stdin,
            request_id,
            Err("「主智能体交动作」已关闭，动作没有交上（在插件中心重新打开即可）".to_string()),
        )
        .await;
        return;
    }
    let Some(session_id) = params.get("session_id").and_then(|v| v.as_str()) else {
        write_invoke_response(
            stdin,
            request_id,
            Err("lead_action 参数缺少 session_id".to_string()),
        )
        .await;
        return;
    };
    let Some(action) = params.get("action").cloned() else {
        write_invoke_response(
            stdin,
            request_id,
            Err("lead_action 参数缺少 action".to_string()),
        )
        .await;
        return;
    };
    let Some(app) = HUB_APP_HANDLE.get() else {
        write_invoke_response(
            stdin,
            request_id,
            Err("Hub 界面未就绪，动作没有交上".to_string()),
        )
        .await;
        return;
    };
    let Some(service) = crate::commands::command_center::service_of(app) else {
        write_invoke_response(
            stdin,
            request_id,
            Err("任务指挥台没有启动，动作没有交上".to_string()),
        )
        .await;
        return;
    };
    let tool_call_id = params
        .get("tool_call_id")
        .and_then(|v| v.as_str())
        .filter(|id| !id.trim().is_empty());
    answer_lead_action_with_service(
        stdin,
        request_id,
        session_id,
        action,
        tool_call_id,
        &service,
    )
    .await;
}

/// [`answer_lead_action`] 的本体。同步能定的（会话不对、动作认不出、没人在和它说话、
/// 这个任务已经有方案了、只带验收标准的 plan）当场写回应答；带了**完整方案**的 plan
/// 起**独立任务**去校验落地（[`CommandCenterService::land_handed_plan_tool`]），做完把
/// 应答写回引擎，这里立刻返回——连接循环里不做档案库操作。
///
/// 不能等的原因（死锁）：人在和主智能体说话的这一轮正攥着这个任务的发言权
/// （`lead_turns`）；落地若在这条连接循环里做，就是「工具等落地、落地等这一轮结束、
/// 这一轮又在等工具返回」。spawn 起在当前的 tokio 运行时上（连接循环本身跑在
/// tauri 的异步运行时里，同一个运行时）。
pub(crate) async fn answer_lead_action_with_service<W>(
    stdin: &std::sync::Arc<tokio::sync::Mutex<W>>,
    request_id: &str,
    session_id: &str,
    action: serde_json::Value,
    tool_call_id: Option<&str>,
    service: &std::sync::Arc<crate::command_center::CommandCenterService>,
) where
    W: tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    // 怎么交来的（plan_adopted 记录里的 handed）：工具调用的号。旧版随包扩展不带这个字段
    // （要等随包扩展重新部署），记 kind=tool——照样分得清「不是文字交的」。
    let handed = match tool_call_id {
        Some(id) => serde_json::json!({ "tool_call_id": id }),
        None => serde_json::json!({ "kind": "tool" }),
    };
    let receipt = service.record_lead_tool_action(session_id, action);
    match receipt {
        Err(error) => write_invoke_response(stdin, request_id, Err(error)).await,
        Ok(receipt) => match receipt {
            crate::command_center::talk::LeadToolReceipt::Done(message) => {
                write_invoke_response(
                    stdin,
                    request_id,
                    Ok(serde_json::json!({ "message": message })),
                )
                .await;
            }
            crate::command_center::talk::LeadToolReceipt::HandedPlan { task_id, action } => {
                let stdin = stdin.clone();
                let request_id = request_id.to_string();
                let session_id = session_id.to_string();
                let service = std::sync::Arc::clone(service);
                tokio::spawn(async move {
                    let outcome = service
                        .land_handed_plan_tool(&session_id, &task_id, action, handed)
                        .await;
                    write_invoke_response(
                        &stdin,
                        &request_id,
                        outcome.map(|message| serde_json::json!({ "message": message })),
                    )
                    .await;
                });
            }
            crate::command_center::talk::LeadToolReceipt::HandedScheduling { task_id, action } => {
                // 九个调度动作（v0.10.2 需求15 批次02）同样当场做：要读写档案库、可能起一轮，
                // 连接循环里不等（同 plan / instruct 的死锁理由）。
                let stdin = stdin.clone();
                let request_id = request_id.to_string();
                let service = std::sync::Arc::clone(service);
                tokio::spawn(async move {
                    let outcome = service.land_handed_scheduling_tool(&task_id, action).await;
                    write_invoke_response(
                        &stdin,
                        &request_id,
                        outcome.map(|message| serde_json::json!({ "message": message })),
                    )
                    .await;
                });
            }
            crate::command_center::talk::LeadToolReceipt::HandedAddBatch {
                task_id,
                session_id,
                action,
            } => {
                // 安排下一批（v0.10.3 需求2，02 文末「补充」）受理时先判前置：要读档案库，
                // 连接循环里不等（同 plan / instruct / scheduling 的死锁理由）。
                let stdin = stdin.clone();
                let request_id = request_id.to_string();
                let service = std::sync::Arc::clone(service);
                tokio::spawn(async move {
                    let outcome = service
                        .land_handed_add_batch_tool(&session_id, &task_id, action)
                        .await;
                    write_invoke_response(
                        &stdin,
                        &request_id,
                        outcome.map(|message| serde_json::json!({ "message": message })),
                    )
                    .await;
                });
            }
            crate::command_center::talk::LeadToolReceipt::HandedInstruct { task_id, action } => {
                // 「给某一步补一句话」当场做、回执照做成的结果说（2026-12-14 公司体验反馈第 7 条）。
                // 同样起独立任务：做要读写档案库、起一轮，连接循环里不等。
                let crate::command_center::talk::TalkAction::Instruct { step, text } = action
                else {
                    write_invoke_response(
                        stdin,
                        request_id,
                        Err("动作认不出来，没有交上".to_string()),
                    )
                    .await;
                    return;
                };
                let stdin = stdin.clone();
                let request_id = request_id.to_string();
                let service = std::sync::Arc::clone(service);
                tokio::spawn(async move {
                    let outcome = service
                        .land_handed_instruct_tool(&task_id, &step, &text)
                        .await;
                    write_invoke_response(
                        &stdin,
                        &request_id,
                        outcome.map(|message| serde_json::json!({ "message": message })),
                    )
                    .await;
                });
            }
        },
    }
}
