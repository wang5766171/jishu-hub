mod acp;
mod acp_runtime;
mod agent;
mod agent_runtime;
mod agent_runtime_init;
mod chat;
#[cfg(test)]
mod chat_tests;
mod cli_runtime;
mod codex_app_server_runtime;
mod command;
// v0.10.0 需求2：任务指挥台——引擎核心（分派 / 执行 / 复核 / 三档审批 / 看护 /
// 档案库）。任务层不依赖任何界面框架类型；接入层在 commands/command_center*.rs，
// 事件门在 acp_runtime。
mod command_center;
// 输入历史与未发送草稿（composer-state.json）：用户亲手打的内容落 hub 数据目录，
// 不放浏览器本地存储（前端只剩一次性搬迁时对旧键的读取）。
mod commands;
mod composer_state;
mod config;
// v0.9.5 需求2 测试期：后端运行时日志 → 前端日志中心桥（hub-dev-log 事件）。
mod channel_models_store;
mod dev_log_bridge;
mod dialog_commands;
mod extension_deploy;
// v0.10.1 需求2：会话级 git 工作树（工作树的建 / 列 / 删；会话在不在工作树里问智能体的 adapter）。
mod git_worktree;
mod history;
mod hub;
mod image;
mod llm;
// v0.10.0 需求1：记忆与指令体系——分层记忆文件仓 / 机制设置与全局指令 / 发送前
// 注入判定与渲染 / 会话钉住。存储层被 GUI 命令与 `jishu-cli memo` 共用。
mod memory_files;
mod memory_inject;
mod memory_settings;
mod memory_store;
// 需求16（v0.9.8）：版本数据迁移框架（每版本 append-only 迁移注册表；
// GUI setup 与 CLI main 双入口，数据消费者之前执行）。
mod migrations;
// v0.9.6 需求6 F3：用户消息发送受理即落盘（pending_messages.db）。
pub mod os_adapter;
mod pending_messages;
// v0.9.7 需求12：jishu agent 预连接池（内置插件 session.agent-preconnect）。
mod pi_rpc_runtime;
mod preconnect;
mod process_command;
mod process_control;
mod project;
mod project_config;
mod project_signals;
// v0.10.3 需求32：删除安全基线（范围 / 阈值 / 去向 / 审计）——递归删除的唯一入口。
mod safe_delete;
mod session;
// v0.9.7 需求14：会话级模型表（模型切换只影响当前会话）。
mod session_models;
// 会话的 Worktree 模式状态（模式标记 +「进入」记下的换树目的地），小文件按会话号存。
mod session_worktrees;
// v0.10.0 需求1：会话级钉住（对话记忆）存取。
mod session_pinned;
// v0.10.1 需求6：跨智能体会话共享——聚合会话（在原会话上切换智能体，各家原生会话按先后串起来）。
mod session_handoff;
// v0.10.0 需求6-A：思考等级只影响会话内（还没生效的选择在进程内记一次性意图）。
mod thinking_scope;
mod usage_store;
mod util;
// v0.10.0 需求7：关闭到托盘与退出保护（窗口关闭分流、托盘、退出前的「正在执行」清单）。
mod window_lifecycle;

#[cfg(feature = "cli")]
pub mod cli;

use std::sync::{Arc, Mutex};

use tauri::Manager;

pub struct AppState {
    pub registry: Arc<agent::AgentRegistry>,
    /// 工具插件装载快照（v0.8.1 需求7）：与 registry 的 agent 插件同一份
    /// plugins.json 启停配置；plugin_reload 命令重建两者并广播
    /// plugins-changed 事件。
    pub tool_plugins: std::sync::Mutex<Vec<agent::tool_plugin::ToolPlugin>>,
}

/// 安全访问 AppState：若 Mutex 中毒（某持锁线程 panic），强制恢复内部数据继续
/// 服务而非返回错误（v0.7.2 需求 1 / M1.6）。中毒本身说明发生过 panic，根源仍需
/// 配合 panic 日志排查；此为兜底，避免单点 panic 传染为全功能瘫痪。
pub(crate) fn with_app_state<T>(
    state: &tauri::State<'_, Mutex<AppState>>,
    f: impl FnOnce(&AppState) -> T,
) -> Result<T, String> {
    let guard = state.lock().unwrap_or_else(|poisoned| {
        log::error!("AppState lock 中毒，已强制恢复（曾有持锁线程 panic）");
        poisoned.into_inner()
    });
    Ok(f(&guard))
}

// IPC 命令按领域拆分至 commands/ 目录（v0.7.3 需求 1），此处 glob 引入供
// generate_handler 注册；main.rs 仍通过 lib 根路径调用 run_install_agent_cli。
pub use commands::agent_install::run_install_agent_cli;

/// 深链统一处理（v0.9.3 测试期·通知点击跳回）：`jishu-hub://session/<id>` →
/// 聚焦主窗 + 广播 desktop-notify-click（前端经 ctx.switchSession 定位）；
/// `jishu-hub://open` → 仅聚焦。运行中实例（single-instance 转发）与冷启动
///（deep-link 事件）共用。
/// 需求10（会话通知点击跨标签定位）：随事件附会话所属项目（sessions 目录
/// 文件名 `…_<session_id>.jsonl` 的项目目录名 + 解码后的路径）——前端据此
/// 自动切换到对应标签；反查失败回落仅 sessionId（原行为）。
fn session_project_of(session_id: &str) -> Option<(String, String)> {
    let root = crate::agent::jishu_self::pi_session::pi_sessions_root().ok()?;
    session_project_in_root(&root, session_id)
}

/// 会话目录名剥首尾 `--` 包裹（`--C--Users-...--` → `C--Users-...`）。
/// 需求10 收口（2026-11-11 用户实测回归）：pi 会话目录名带首尾包裹 `--`，
/// 而前端 projects[].encoded_name 是 hub encode（无包裹）——原样返回恒不
/// 匹配，前端 find 静默失败=点击通知不切标签。
/// 第五轮评审 P2-6：原本 lib.rs 与 commands/sessions.rs 两处裸拷贝——收敛
/// 单源。精确双端剥（trim_matches 会连项目路径自身的尾部 '-' 一并误剥，
/// 如 `--D--foo---` 应得 `D--foo-` 而非 `D--foo`）；无完整包裹原样返回。
pub(crate) fn strip_session_dir_wrap(dir_name: &str) -> String {
    dir_name
        .strip_prefix("--")
        .and_then(|s| s.strip_suffix("--"))
        .unwrap_or(dir_name)
        .to_string()
}

/// `session_project_of` 的纯函数核心（root 注入，tempdir 单测覆盖）：
/// 扫 pi sessions 目录下 `--<encoded>--/<ts>_<session_id>.jsonl` 反查会话
/// 所属项目。返回 (剥过包裹的 encoded, 解码路径)。
fn session_project_in_root(root: &std::path::Path, session_id: &str) -> Option<(String, String)> {
    let suffix = format!("_{session_id}.jsonl");
    for entry in std::fs::read_dir(root).ok()?.flatten() {
        let dir_name = entry.file_name().to_string_lossy().to_string();
        if !dir_name.starts_with("--") || !entry.path().is_dir() {
            continue;
        }
        let Ok(files) = std::fs::read_dir(entry.path()) else {
            continue;
        };
        if files
            .flatten()
            .any(|f| f.file_name().to_string_lossy().ends_with(&suffix))
        {
            // 剥包裹单源（decode 同用剥过包裹的入参：带包裹名 find("--")
            // 命中位置 0，盘符解析错位）。
            let encoded = strip_session_dir_wrap(&dir_name);
            let project_path = crate::project::decode_project_path(&encoded);
            return Some((encoded, project_path));
        }
    }
    None
}

fn handle_deep_link(app: &tauri::AppHandle, url: &str) {
    use tauri::{Emitter, Manager};
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    let session_id = url
        .strip_prefix("jishu-hub://session/")
        .filter(|sid| !sid.is_empty());
    let (project_encoded, project_path) = session_id
        .and_then(session_project_of)
        .map(|(enc, path)| (Some(enc), Some(path)))
        .unwrap_or((None, None));
    let _ = app.emit(
        "desktop-notify-click",
        serde_json::json!({
            "sessionId": session_id,
            "projectEncoded": project_encoded,
            "projectPath": project_path,
        }),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 需求10 收口：pi 目录名剥首尾 `--` 包裹（与前端 encoded_name 同形）。
    #[test]
    fn session_project_in_root_strips_wrapper_dashes() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("--E--JishuTest--");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("2026-11-11T00-00-00-000Z_abc123.jsonl"), b"{}").unwrap();

        let (encoded, path) = session_project_in_root(root.path(), "abc123").expect("found");
        assert_eq!(
            encoded, "E--JishuTest",
            "encoded must match hub encode (no wrapper dashes)"
        );
        assert!(
            path.starts_with("E:"),
            "decoded path is a drive path: {path}"
        );

        // 其他会话 / 空目录不误报。
        assert!(session_project_in_root(root.path(), "other").is_none());
    }

    /// 第五轮评审 P2-6：剥包裹纯函数表驱动边界——精确双端剥，路径自身
    /// 的尾部 '-' 不误剥；无完整包裹原样返回。
    #[test]
    fn strip_session_dir_wrap_boundaries() {
        for (input, expected) in [
            ("--C--Users-tester--", "C--Users-tester"), // 常规包裹
            ("--D--foo---", "D--foo-"),                 // 路径自身尾部 '-'（trim_matches 会误剥）
            ("--a--", "a"),                             // 最短完整包裹
            ("--abc", "--abc"),                         // 只有前缀无后缀——原样返回
            ("abc--", "abc--"),                         // 只有后缀无前缀——原样返回
            ("abc", "abc"),                             // 无包裹
            ("----", ""),                               // 空名包裹
        ] {
            assert_eq!(
                strip_session_dir_wrap(input),
                expected,
                "input {input:?} must strip to {expected:?}"
            );
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // v0.9.3 测试期（通知点击跳回·通知中心补点）：single-instance 必须最先
    // 注册——protocol toast 点击时 Windows 会启动新进程携带 jishu-hub://
    // URL，本插件把参数转发给运行中实例（弹窗与通知中心补点统一路由）。
    // 仅 release 注册：dev 实例与安装版共用 identifier com.jishu-hub.app，
    // 安装版运行时起 dev 会被判为「第二实例」静默退出——表现为 tauri dev
    // 起不来、vite 被 teardown 连杀（退出码 -1）。开发期允许与安装版并存
    // （通知点击链路在安装版上验证）。
    #[cfg(not(debug_assertions))]
    let builder =
        tauri::Builder::default().plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(url) = argv.iter().find(|a| a.starts_with("jishu-hub://")) {
                handle_deep_link(app, url);
            } else {
                // v0.10.0 需求7：程序已经开着（可能缩在托盘里）时再点一次图标 → 把窗口叫出来。
                window_lifecycle::show_main_window(app);
            }
        }));
    #[cfg(debug_assertions)]
    let builder = tauri::Builder::default();

    builder
        .plugin(tauri_plugin_dialog::init())
        // v0.9.2 需求1 M4：桌面通知插件（会话能力插件 session.desktop-notify 消费）
        .plugin(tauri_plugin_notification::init())
        // v0.9.3 测试期：jishu-hub:// scheme（通知点击跳回的协议激活接收端）。
        .plugin(tauri_plugin_deep_link::init())
        // 注册日志后端：pi_rpc_runtime 等模块的 log::info!/warn! 才会真正输出（此前 tauri_plugin_log
        // 虽在依赖里但未注册，导致所有 log 调用被静默丢弃）。插件的默认去向是终端 + 日志文件两处都写
        //（开发模式和安装版一样）：文件在 <本地应用数据>/com.jishu-hub.app/logs/。
        .plugin({
            let log = tauri_plugin_log::Builder::default()
                .level(log::LevelFilter::Info)
                // 插件的默认值是单个文件上限 40KB、超了就把整个文件删掉重写（KeepOne）：跑一会儿旧日志
                // 就没了，出了事再来看只剩最近几分钟（v0.10.0 需求2 装包后第七轮反馈第 5 条）。改成
                // 单文件 4MB、最多留 5 份旧的（转存时按时间改名）；启动时只往后接着写，不清空。
                .max_file_size(4_000_000)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(5))
                // 时间用本机时区（插件默认是世界时）：和会话文件、界面上的时间对得上，不用再换算。
                .timezone_strategy(tauri_plugin_log::TimezoneStrategy::UseLocal);
            // 开发实例（debug 构建）和安装版可以同时开着，插件的转存是「改名正在写的文件 + 按时间删旧件」：
            // 两个实例追加同一个文件，一个转存，另一个的句柄就跟着改名走、之后的日志写进归档件，再被
            // 清理删掉——日志悄悄没了。各写各的文件（`Jishu Hub-dev.log`），从根上不共用。
            // 排障备注（插件的两个既有行为）：转存时某个旧件被别的程序占着删不掉，这次写失败、缓冲不清，
            // 文件日志就停了（内存随日志量涨）；启动时活动件已到上限、转存又失败，会从 build() 报出来、
            // 应用起不来。日志突然停了或起不来，先看 logs 目录里有没有被占着的旧件。
            #[cfg(debug_assertions)]
            let log = log.targets({
                use tauri_plugin_log::{Target, TargetKind};
                [
                    Target::new(TargetKind::Stdout),
                    Target::new(TargetKind::LogDir {
                        file_name: Some("Jishu Hub-dev".into()),
                    }),
                ]
            });
            log.build()
        })
        // v0.10.0 需求7：关闭窗口一律先拦下，再按设置分流到「托盘 / 退出 / 弹窗问」
        //（逻辑在 window_lifecycle；系统关机 / 注销不经过这里，不拦）。
        // v0.10.3 需求29 批次03：每张窗的事件先交给网页面板分流（主窗口移动 / 缩放 → 浏览器窗口跟随；
        // 浏览器窗口自己的关闭请求 → 销毁 + 通知前端收面板）——它的 CloseRequested 不走主窗口的
        // 「关闭到托盘 / 退出」分流，否则焦点在网页上按 Alt+F4 会把主窗口藏起来。
        .on_window_event(|window, event| {
            commands::web_panel::on_window_event(window, event);
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if commands::web_panel::role_of(window.label()) != commands::web_panel::Role::Browser {
                    window_lifecycle::on_window_close(window.app_handle(), api);
                }
            }
        })
        .setup(|app| {
            let __setup_t0 = std::time::Instant::now();
            // 需求16：版本数据迁移（所有数据消费者之前；critical 失败发
            // migration-failed 事件由前端阻断卡接管，不在此 abort——
            // 用户要看到友好界面+重试出路，不是闪退）。
            if let Err(e) = migrations::run_pending(Some(app.handle().clone())) {
                log::error!("[startup] 数据迁移未完成: {e}");
            }
            // 资产协议的 scope 在 tauri.conf.json 里只登记了缺省安装目录（$HOME/.jishu-hub/plugins/**）；
            // 开发构建缺省的 -dev 目录、JISHU_HUB_HOME 指开的目录都不在其中——组合插件的实时预览
            // （component.js 按地址取脚本，`hybrid_preview_write` 落盘的那份）在这些目录上会吃 403。
            // 启动时把运行时实际的 plugins 目录补进 scope（幂等；缺省位置等于重复允许，无害）。
            {
                let plugins_dir = agent::manifest::hub_home().join("plugins");
                if let Err(e) = app.asset_protocol_scope().allow_directory(&plugins_dir, true) {
                    log::warn!(
                        "[startup] 资产 scope 没能补上 plugins 目录（{}）：{e}",
                        plugins_dir.display()
                    );
                }
            }
            // 需求4 D4-8：登记簿启动对账（注册面∪[[adapt]] 关系∪内置判定
            // 预置∪级联——索引层，失败不阻断启动）。
            agent::extensions_db::sync_all();
            // 货架上技能市场的件缺下载量（升上来之前进的都没有）：后台向市场要一遍补上，不挡启动；
            // 没有缺的就不联网。
            agent::equip_downloads::spawn_backfill();
            // 需求17 批次02（D23 甲）：这一份构建用的是另一份智能体目录（开发构建缺省的 -dev 目录、
            // 或 JISHU_AGENT_DIR 指开的目录）而它里面还没有模型配置时，从安装版那一份拷一份 models.json
            // 过去——只此一个文件、只有第一次。缺省位置上什么都不做。
            agent::jishu_self::paths::seed_models_for_relocated_root();
            // 启动日志里写明用的是哪一份智能体目录（开发构建缺省在 -dev 目录下，排障时先看这一行）。
            if let Ok(root) = agent::jishu_self::paths::agent_root() {
                log::info!("[agent-dir] 智能体目录：{}", root.display());
            }
            // 需求17：pi defaultTools 幂等初始化（全量核心工具）——spawn
            // 不再传 --tools，核心工具由 pi settings defaultTools 管，
            // 扩展工具由 packages 数组管（对齐 pi 原生机制）。
            agent::jishu_self::pi_tools_config::ensure_default_tools_config();
            // 需求18：TUI jishu 命令启动自愈（幂等；缺失/死链写 shim 到 npm 全局 bin）。
            agent::jishu_self::shim::ensure_jishu_command_shim();
            let _ = hub::migrate_v0_5_0();
            // v0.10.0：任务执行器扩展下线（现有任务实现整体清除）——回收
            // 历史版本部署到用户机器的扩展文件 / 注册条目 / 工具名 / 技能包
            //（幂等；取代此前每次启动重新部署该扩展的 ensure 调用）。
            extension_deploy::retire_task_runner_extension();
            // v0.9.3 需求13 C1：内置组合式插件清单幂等部署。
            agent::plugin::ensure_builtin_composed_manifests();
            // v0.8.1 需求9/10：内置自适应插件（任务需求/流程规划）随包分发，
            // 首启落 ~/.jishu-hub/agents/（幂等）。
            agent::plugin::ensure_builtin_adaptive_plugins();
            // v0.9.7 需求5：默认工作空间（~\.jishu-hub\JishuProjects）幂等就绪
            //（建目录 + manual 注册 + 预置「默认空间」名；hide 尊重语义见
            // project.rs——已注册则不重复 unhide）。失败不阻断启动（前端
            // get_default_workspace / E2 兜底换算可自愈）。
            if let Err(e) = project::ensure_default_workspace() {
                log::warn!("[startup] default workspace ensure deferred: {e}");
            }
            // v0.9.1 需求13 测试期：重试默认固化（pi 未配置原生回退 3 次，
            // hub 默认 10 需落盘触达；幂等——已有任何显式值不覆盖）。
            agent::jishu_self::config::ensure_default_retry_settings();
            // v0.10.1 需求1 C-4：保温默认固化——pi 自己默认空闲也保温（idle），hub 默认收成
            // 只在生成时保温（streaming）；只在键缺失时写，用户选过的值不碰。
            agent::jishu_self::config::ensure_default_cache_warming();
            // v0.10.0 需求6 装包后反馈第 4 条：全局默认思考档位退役——设置文件里还留着旧值的，启动时
            // 落盘剔掉（幂等；不靠别的保存顺手带走）。
            agent::jishu_self::config::ensure_retired_keys_gone();
            // v0.9.0 需求2：[pi_extension] 声明插件的 entry 部署/回收（幂等）。
            agent::pi_deploy::ensure_pi_extension_deployments();
            // v0.9.5 需求5：自研 request_user_input 扩展下线（能力由 npm 包
            // rpiv-ask-user-question 的 ask_user_question 承接，确认卡链路不变）。
            extension_deploy::retire_request_user_input_extension();
            // 随包单文件扩展（审批、批次守卫、session-context、html-preview、plugin-invoke、主智能体「交动作」、
            // 执行者「上报结果」……）：按登记表逐件对齐到各自的开关，用户关了的那些对齐成「不部署」。
            // 只调用这一处、按登记表走，不逐件手写一行——v0.10.1 需求4 真机核对时抓到：新加的「执行者
            // 上报结果」登记了，开机这一串逐件的调用里却漏了它，工具根本没部署出去。
            extension_deploy::ensure_bundled_extensions();
            // v0.10.3 需求32：hub 回收目录的过期清理（保留天数在设置里，默认 14 天；回收站不可用时删除的
            // 去向）。只动 hub 自己的 trash/<日期>/，失败不阻断启动。
            safe_delete::cleanup_expired_trash_at_startup();
            // v0.9.5 需求5：自研 dispatch_subagent 扩展下线（能力由 npm 包
            // pi-subagents 的 subagent 承接，前台流式工具卡不变）+ pi-subagents
            // 运行时配置（asyncByDefault:false）+ packages 注册与插件启停对齐。
            extension_deploy::retire_jishu_subagent_extension();
            extension_deploy::ensure_subagents_runtime_config();
            agent::plugin::sync_pi_packages_with_plugins();
            agent::plugin::materialize_agent_tools();
            let registry = Arc::new(agent::AgentRegistry::new());
            // v0.9.0 需求1 P2/二期：四家 MCP 配置同步（MCP 解析器 mcp-resolver
            // 系统插件默认启用 → 注入 jishu-hub 聚合条目，禁用 → 回收；
            // 单家失败不影响启动）。
            // v0.9.2 测试期：pi 桥接（hub_invoke）事件广播句柄注册。
            let _ = crate::pi_rpc_runtime::HUB_APP_HANDLE.set(app.handle().clone());
            // v0.9.3 测试期（通知点击跳回）：jishu-hub:// scheme 运行时注册
            //（幂等——dev 二进制路径每次变化必须运行时注册，安装版亦由此兜底）
            //+ 冷启动深链（应用未运行时点通知：进程带 URL 启动，延迟广播等
            // 前端监听就绪）。运行中实例的路由由 single-instance 插件承担。
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let _ = app.deep_link().register_all();
            }
            if let Some(url) = std::env::args().find(|a| a.starts_with("jishu-hub://")) {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(1500));
                    crate::handle_deep_link(&handle, &url);
                });
            }
            let _ = agent::mcp_inject::sync_hub_mcp_entries();
            // v0.9.0 需求20：skill 分发同步（skill-resolver 门控；单目标失败
            // 不影响启动）。
            let _ = agent::skill_deploy::sync_skill_deployments(false);
            // v0.9.7 需求1 T3（P0-2 收口）：**初始化触发点唯一化**——启动侧
            // 无条件 ensure_agent_runtime。旧的两项启动自愈（v0.9.5 需求11
            // MCP 条目 + 需求5 四个 pi 扩展包）收编进安装序列（Ready 路径
            // 零动作——「按需初始化」语义；用户侧误删运行时由 pi 版本变更
            // 或环境检测页手动安装兜底）。进度走 `agent-runtime-progress`
            // 事件，引导页（需求4）只消费不触发。
            // v0.10.0 需求8 装包后反馈：经 `ensure_agent_runtime_at_startup`
            // ——多一层闸门，装完之前预热池和新会话不起 pi 进程（否则它们占住
            // 引擎的可执行文件（`bin\jishu-engine.exe`），安装必败，横幅一直挂着）。
            {
                let runtime_app = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    match agent_runtime_init::ensure_agent_runtime_at_startup(&runtime_app).await {
                        Ok(agent_runtime_init::AgentRuntimeState::Ready) => {
                            log::info!(
                                "[startup] agent runtime ready (record matches {})",
                                agent::jishu_self::PI_AGENT_VERSION
                            );
                        }
                        Ok(_) => log::info!("[startup] agent runtime installed"),
                        Err(e) => log::warn!(
                            "[startup] agent runtime init deferred: {e}（横幅显示原因；环境检测页手动安装兜底）"
                        ),
                    }
                });
            }
            // v0.10.3 需求15：登记随包快照的 resource 目录（安装包带的常用
            // 清单前 300；三级回落的最后一级，dev 模式多半没有 → 缺省无快照）。
            if let Ok(dir) = app.path().resource_dir() {
                agent::registry_list::set_snapshot_resource_dir(dir);
            }
            // v0.9.8 需求8 A1：piindex 启动后台预拉取——延后 10s 避开启动
            // 高峰（update 检查同款模式）；每日对齐从「首次打开市场」提前到
            // 「应用启动」，公司弱网首开市场直接渲染缓存。失败静默（重试一次
            // 后放弃，下次启动再来），不弹任何 UI。
            {
                let prefetch_app = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                    agent::piindex::piindex_prefetch(prefetch_app).await;
                });
            }
            // v0.7.0：全局 active agent 已移除（需求一：智能体切换去全局化）。
            // 各模块按自身作用域选择 agent，通过 agent_id 入参显式指定；
            // 会话与智能体在 Session 层绑定。启动时不再加载/设置全局 active。
            // v0.8.1 M0：清扫上次运行残留的孤儿 pending-* 会话工具键
            // （发送中断未迁移的占位条目，防跨草稿会话串扰）。
            agent::tool_plugin::cleanup_stale_pending_sessions();
            // v0.9.5：内部提示词版本锚点（resources/prompts/ 台账对账——
            // 历史会话剥离异常时先核对此行与话术版本是否匹配）。v0.9.8 评审
            // 修复轮 R2：清单改从登记处取（internal_prompts::registered_prompts）
            // ——此前在这里手抄一份，装备目录话术加进来时漏了，锚点比登记
            // 少一项。
            log::info!(
                "[startup] internal prompts: {}",
                agent::internal_prompts::version_anchor_line()
            );
            // v0.8.1 M6：装载期预热工具插件安装探测（PATH where/which 与
            // --version）——compose_tool_message 持 AppState 锁渲染说明块时
            // 惰性探测会同步 spawn 子进程并阻塞全部命令，预热后命中缓存。
            let tool_plugins = {
                let disabled: std::collections::HashSet<String> =
                    agent::plugin::load_plugin_config()
                        .disabled
                        .iter()
                        .cloned()
                        .collect();
                let plugins = agent::tool_plugin::load_tool_plugins(&disabled);
                for p in &plugins {
                    let _ = p.installed();
                }
                plugins
            };
            app.manage(Mutex::new(AppState {
                registry,
                tool_plugins: std::sync::Mutex::new(tool_plugins),
            }));
            app.manage(std::sync::Mutex::new(chat::ChatState::new()));
            // v0.10.0 需求2：任务指挥台——打开任务档案库、装事件门、起巡检循环。
            // 必须在上面两项登记之后（它的适配器按需现取登记簿与会话进程表）。
            // 档案库打不开不阻断启动：服务留空，命令返回一句说明。
            commands::command_center::setup(app.handle());
            // v0.10.1 需求6：打开聚合会话库，把「读会话 / 显示名」交给引擎（某一步换人重做要用）。
            // 必须在指挥台启动之后；库打不开不阻断启动，跨智能体会话共享不启用。
            commands::session_handoff::setup(app.handle());
            // v0.10.2 需求9 批次02：起线程看数据目录里的信号文件，收命令行的「项目可能变了」信号
            // （界面收到 projects-changed 才重读项目清单）。起不来只记日志。
            commands::project_signals::setup(app.handle());
            if let Ok(pinned) = hub::load_always_on_top() {
                if pinned {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.set_always_on_top(true);
                    }
                }
            }
            log::info!("[startup] setup 闭包总耗时: {:?}", __setup_t0.elapsed());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // v0.9.4 需求12：开发日志强制开关（settings.json 持久化）。
            commands::dev_log::get_dev_log_forced,
            commands::dev_log::set_dev_log_forced,
            commands::agents::list_agents,
            commands::projects::scan_projects,
            commands::projects::list_project_files,
            commands::projects::add_project,
            commands::projects::remove_project,
            // v0.10.0 需求5：输入框「+」旁的 git 分支徽标（当前分支 / 切换 / 新建 / 拉取更新）。
            commands::git_branch::git_branch_info,
            commands::git_branch::git_branch_switch,
            commands::git_branch::git_branch_create,
            commands::git_branch::git_branch_pull,
            // v0.10.1 需求2 / v0.10.2 需求16：git 分支浮层最下面一栏「Worktree」（模式开关 /
            // 换树 / 清理一棵 / 停用并清理）。
            commands::git_worktree::git_worktree_info,
            commands::git_worktree::git_worktree_mode,
            commands::git_worktree::git_worktree_enter,
            commands::git_worktree::git_worktree_remove_tree,
            commands::git_worktree::git_worktree_remove,
            // 输入历史与未发送草稿：存 hub 数据目录 composer-state.json
            // （输入框 ↑ 回溯、切会话草稿恢复；键由前端给：项目编码名 / <项目>:<会话号或 new>）。
            composer_state::composer_history_get,
            composer_state::composer_history_push,
            composer_state::composer_draft_get,
            composer_state::composer_draft_set,
            commands::sessions::list_sessions,
            // v0.10.2 需求13：会话原始记录的定位与导出（只对内置引擎 jishu-agent）。
            commands::session_records::locate_session_record,
            commands::session_records::export_session_files,
            // v0.10.1 需求11：归档 / 取消归档一批会话（单个右键和批量共用）。
            commands::sessions::archive_set_sessions,
            commands::sessions::usage_overview,
            commands::sessions::export_text_file,
            commands::sessions::export_binary_file,
            commands::channel_probe::probe_channel_models,
            channel_models_store::channel_models_probe_and_store,
            channel_models_store::channel_models_stored,
            channel_models_store::channel_custom_models_get,
            channel_models_store::channel_custom_models_set,
            channel_models_store::model_visibility_list,
            channel_models_store::model_visibility_set,
            commands::sessions::get_session_messages,
            // v0.10.3 需求13 批次03：子代理子会话的只读发现与读取（待办面板过程视图）。
            commands::subagent_children::subagent_child_runs,
            commands::subagent_children::subagent_child_messages,
            commands::sessions::delete_agent_session,
            commands::sessions::persist_interaction_blocks,
            commands::sessions::persist_partial_assistant,
            commands::sessions::read_text_file,
            commands::sessions::reveal_in_file_manager,
            commands::sessions::open_with_default_app,
            commands::sessions::get_session_names,
            commands::sessions::rename_session,
            commands::sessions::delete_session_name,
            commands::config::load_config,
            commands::config::load_raw_config,
            commands::config::save_raw_config,
            commands::config::load_history,
            commands::config::save_config,
            commands::config::get_models_config,
            commands::config::get_model_picker_options,
            commands::config::set_models_config,
            commands::config::get_active,
            commands::config::set_active,
            commands::config::list_backups,
            commands::config::restore_backup,
            dialog_commands::export_config_dialog,
            dialog_commands::import_config_dialog,
            dialog_commands::export_raw_config_dialog,
            commands::settings::load_language,
            commands::settings::save_language,
            commands::settings::load_always_on_top,
            commands::settings::toggle_always_on_top,
            commands::settings::load_theme,
            commands::settings::save_theme,
            commands::settings::safe_delete_settings_load,
            commands::settings::safe_delete_settings_save,
            commands::settings::load_last_project,
            commands::settings::open_url,
            // v0.10.3 需求29 批次03：应用内侧边栏浏览器（独立 WebviewWindow 承载）。
            commands::web_panel::web_panel_open,
            commands::web_panel::web_panel_set_bounds,
            commands::web_panel::web_panel_close,
            commands::web_panel::web_panel_back,
            commands::web_panel::web_panel_forward,
            commands::web_panel::web_panel_reload,
            commands::sessions::open_html_external,
            commands::sessions::desktop_notify_send,
            commands::sessions::validate_preview_file,
            commands::settings::save_last_project,
            commands::settings::get_onboarded,
            commands::settings::set_onboarded,
            commands::settings::get_onboarding_scenes,
            commands::settings::set_onboarding_scenes,
            commands::settings::get_scene_suggest_dismissed,
            commands::settings::set_scene_suggest_dismissed,
            // v0.10.1 需求1 A4-3：氛围光开关（外观页）。
            commands::settings::get_ambient_light,
            commands::settings::set_ambient_light,
            commands::settings::load_font_sizes,
            commands::settings::save_font_sizes,
            // v0.10.1 需求1 D-7：界面密度（外观页三选一，全局外观偏好）。
            commands::settings::load_density,
            commands::settings::save_density,
            // v0.10.0 需求7：关闭窗口 / 托盘 / 退出。
            commands::window_lifecycle::window_close_behavior_get,
            commands::window_lifecycle::window_close_behavior_set,
            commands::window_lifecycle::resolve_close_request,
            commands::window_lifecycle::request_quit,
            commands::window_lifecycle::confirm_quit,
            commands::window_lifecycle::cancel_quit,
            commands::custom_commands::list_custom_commands,
            commands::custom_commands::agent_command_presets,
            commands::custom_commands::save_custom_command,
            commands::custom_commands::delete_custom_command,
            commands::terminal::open_in_terminal,
            commands::terminal::register_terminal_session,
            commands::terminal::find_session_terminal,
            commands::terminal::focus_session_terminal,
            commands::terminal::cleanup_dead_sessions,
            commands::projects::init_project,
            commands::projects::get_default_workspace,
            commands::projects::is_default_workspace,
            commands::terminal::run_in_terminal,
            commands::projects::load_project_settings,
            commands::projects::load_project_settings_local,
            commands::projects::save_project_settings,
            commands::projects::save_project_settings_local,
            commands::projects::load_claude_md,
            // v0.10.0 需求1：项目指令可视化（路径表经 adapter）。
            commands::projects::project_instruction_list,
            commands::projects::project_instruction_read,
            commands::projects::project_instruction_write,
            commands::projects::load_project_metas,
            commands::projects::save_project_meta,
            commands::projects::get_level1_dir_cmd,
            commands::projects::get_mergeable_projects,
            commands::projects::merge_projects_logical,
            commands::projects::split_project,
            commands::projects::get_project_merges,
            commands::projects::get_merged_secondaries,
            commands::presets::list_config_templates,
            commands::presets::list_presets,
            commands::presets::save_preset,
            commands::presets::delete_preset,
            commands::presets::apply_preset,
            commands::settings::get_app_dir,
            commands::agents::agent_list_statuses,
            commands::agents::agent_refresh_health,
            commands::agents::get_agent_tool_mode,
            commands::agents::set_agent_tool_mode,
            commands::agents::get_agent_permission_mode,
            commands::agents::set_agent_permission_mode,
            commands::env_check::check_prerequisite,
            commands::agent_install::install_agent_command,
            commands::agent_install::install_command_needs_elevation,
            commands::agent_install::agent_runtime_status,
            commands::agent_install::agent_runtime_init,
            commands::env_check::check_environment,
            commands::runtime_update::runtime_update,
            commands::agents::check_transport_bridge,
            commands::agents::install_transport_bridge,
            commands::agents::agent_official_auth,
            commands::agents::agent_manifest_errors,
            commands::plugins::plugin_list,
            commands::plugins::plugin_set_enabled,
            commands::plugins::plugin_remove,
            commands::plugins::plugin_reload,
            commands::plugin_panel::plugin_panel_run,
            commands::plugin_panel::mcp_plugin_health,
            commands::skill_import::skill_import_sources,
            commands::skill_import::skill_import_file,
            commands::skill_import::skill_import_folder,
            commands::sessions::session_generate_title,
            commands::plugins::plugin_create,
            commands::plugins::plugin_create_skill_folder,
            commands::plugins::plugin_get,
            commands::plugins::plugin_read_file,
            commands::plugins::plugin_write_theme_css,
            commands::plugins::plugin_save_theme_asset,
            commands::plugins::plugin_update,
            // 需求22 确认90：技能卡「副本是你自己放的」的数据源。
            commands::plugins::skill_preexisting_copies,
            commands::plugins::plugin_config_get_all,
            commands::plugins::plugin_config_set,
            commands::plugins::plugin_preconnect_focus,
            commands::plugins::plugin_preconnect_clear,
            commands::sessions::session_model_get,
            commands::sessions::session_model_set,
            chat::edit_last_user_message,
            chat::dismiss_pending_message,
            commands::plugins::composed_plugin_manifests,
            commands::plugins::composed_plugin_save,
            commands::plugins::composed_plugin_delete,
            commands::plugins::plugin_confirm_pending,
            commands::agents::cli_plugin_changed_poll,
            commands::agents::cli_validate_poll,
            commands::agents::cli_validate_submit,
            commands::market::market_list_curated,
            commands::market::market_list_bundles,
            commands::market::market_install,
            commands::market::market_uninstall,
            // v0.9.8 需求5（合并版）：装备推荐数据面（equipment.db 四表+配置）。
            commands::market::equipment_tags_list,
            commands::market::workspace_scene,
            commands::market::pi_slash_commands,
            commands::market::equipment_tag_upsert,
            commands::market::task_profile_latest,
            commands::market::task_profile_upsert,
            commands::market::equip_recommended_list,
            commands::market::equip_recommended_count,
            commands::market::equip_recommended_add,
            commands::market::equip_recommended_clear,
            commands::market::equip_origins_list,
            commands::market::equip_config_get,
            commands::market::equip_config_set,
            // v0.10.1 需求5：项目画像（看 / 清单 / 加标签 / 删标签）与货架的「见过即入库」。
            commands::equip::project_profile_get,
            commands::equip::project_profile_list,
            commands::equip::project_profile_add_tag,
            commands::equip::project_profile_remove_tag,
            commands::equip::equip_note_seen,
            commands::equip::equip_prefetch_recent,
            commands::packages::pi_package_catalog,
            commands::packages::pi_package_search,
            commands::packages::pi_package_installed_sources,
            commands::packages::pi_package_installed_versions,
            commands::sessions::hub_plugin_sessions,
            commands::sessions::usage_session,
            commands::packages::pi_package_builtin_pins,
            commands::packages::pi_package_install_online,
            commands::packages::pi_package_install_confirmed,
            commands::packages::pi_package_uninstall_online,
            commands::packages::pi_extension_overrides_list,
            // v0.10.0 需求6 补修：扩展包卡上的开关。
            commands::packages::pi_package_set_enabled,
            // 需求4 D4-8/D4-8b：扩展统一登记簿（界面/基于行、判定落档）。
            commands::packages::extension_registry_list,
            commands::packages::plugin_extension_deps,
            commands::packages::extension_gui_verdict_set,
            // 需求16：迁移状态查询与重试。
            commands::agents::migration_status,
            commands::agents::migration_retry,
            commands::market::skillhub_list,
            commands::market::skillhub_detail,
            commands::market::skillhub_installed,
            commands::market::skillhub_install,
            commands::market::skillhub_uninstall,
            commands::packages::piindex_search,
            commands::packages::piindex_refresh,
            commands::packages::registry_list_status,
            commands::packages::pi_package_lookup,
            commands::packages::extension_check_update,
            commands::market::skillhub_check_update,
            commands::packages::extension_check_updates,
            commands::packages::extension_update,
            commands::packages::pi_builtin_extensions_health,
            commands::market::skillhub_check_updates,
            commands::market::skillhub_update,
            commands::plugins::hybrid_preview_write,
            commands::plugins::hybrid_preview_dir,
            commands::plugins::hybrid_plugin_save,
            commands::plugins::pi_extension_scan,
            commands::plugins::pi_extension_safety_notes,
            commands::plugins::pi_extension_import,
            commands::plugins::pi_extension_import_bundle,
            commands::plugins::pi_extension_enable,
            commands::plugins::pi_extension_ignore,
            commands::session_tools::session_tool_list,
            commands::session_tools::session_set_tools,
            commands::sessions::persist_agent_turn,
            commands::memory::memory_set,
            commands::memory::memory_get,
            // v0.10.0 需求1：记忆与指令体系（分层记忆文件 / 机制设置 / 全局指令 /
            // 导入导出 / 会话钉住 / 会话头徽标数据）。命令名 `memory_list` /
            // `memory_delete` 归这一组——旧 KV 的同名 IPC 命令已移除（Tauri 命令名
            // 必须唯一；移除前前端无调用方）。
            commands::memory_files::memory_list,
            commands::memory_files::memory_read,
            commands::memory_files::memory_add,
            commands::memory_files::memory_update,
            commands::memory_files::memory_delete,
            commands::memory_files::memory_search,
            commands::memory_files::memory_check,
            commands::memory_files::memory_settings_get,
            commands::memory_files::memory_settings_set,
            commands::memory_files::memory_inject_trace_get,
            commands::memory_files::memory_instruction_get,
            commands::memory_files::memory_instruction_save,
            commands::memory_files::memory_instruction_restore,
            commands::memory_files::memory_export,
            commands::memory_files::memory_import_preview,
            commands::memory_files::memory_import_apply,
            commands::memory_files::memory_pin_list,
            commands::memory_files::memory_pin_add,
            commands::memory_files::memory_pin_update,
            commands::memory_files::memory_pin_remove,
            commands::memory_files::memory_pin_to_project,
            commands::memory_files::memory_counts,
            commands::memory_files::memory_heads,
            commands::memory_files::memory_project_counts,
            commands::update::check_available_updates,
            commands::update::check_for_update,
            commands::update::download_update,
            os_adapter::cli_link::check_cli_symlink,
            os_adapter::cli_link::install_cli_symlink,
            commands::update::install_update,
            chat::send_message,
            chat::abort_chat,
            chat::steer_chat,
            chat::set_agent_thinking_level,
            commands::sessions::session_thinking_level,
            chat::compact_agent_session,
            chat::fork_agent_session,
            chat::chat_turn_active,
            commands::chat_queries::chat_turn_model,
            // 页面打开会话时问：这场会话还有没有挂着等人的提问 / 审批（页面卸掉再回来时把活卡补回来）。
            commands::chat_queries::chat_pending_prompts,
            // v0.9.6 需求4：全局活跃回合会话清单（标题栏项目标签数据源）。
            chat::chat_active_sessions,
            chat::get_session_usage,
            chat::get_agent_auto_compaction,
            chat::set_agent_auto_compaction,
            chat::resolve_chat_permission,
            chat::respond_chat_interaction,
            image::save_session_files,
            image::read_image_as_data_url,
            image::read_file_as_base64,
            image::get_clipboard_file_paths,
            commands::native_mcp::native_mcp_list,
            commands::native_mcp::native_mcp_upsert,
            commands::native_mcp::native_mcp_remove,
            commands::native_mcp::native_mcp_toggle,
            commands::models::test_model,
            commands::models::test_llm_connection,
            // v0.10.0 需求2：任务指挥台（命令名与入参以前端 features/command-center/api.ts 为准）。
            commands::command_center::command_center_projects,
            commands::command_center::command_center_agents,
            commands::command_center::command_center_create_task,
            commands::command_center::command_center_start_task_from_conversation,
            commands::command_center::command_center_agent_tags,
            commands::command_center::command_center_agent_tag_add,
            commands::command_center::command_center_agent_tag_rename,
            commands::command_center::command_center_agent_tag_delete,
            commands::command_center::command_center_list_tasks,
            commands::command_center::command_center_get_task,
            // v0.10.3 需求20：任务右键「重命名」——只写名字这一列的命令。
            commands::command_center::command_center_rename_task,
            // v0.10.3 需求19：任务分组——列表、建（上限后拦）、改名、删除（不删任务）、任务进出分组。
            commands::command_center::command_center_list_groups,
            commands::command_center::command_center_create_group,
            commands::command_center::command_center_rename_group,
            commands::command_center::command_center_delete_group,
            commands::command_center::command_center_set_task_group,
            commands::command_center::command_center_cancel_task,
            // v0.10.0 评审修复轮：方案确认（R1）、删除已结束任务、需要处理的任务（S7）。
            commands::command_center::command_center_start_task,
            commands::command_center::command_center_delete_task,
            // v0.10.1 需求11：归档 / 取消归档一批任务（单个右键和批量共用）。
            commands::command_center::archive_set_tasks,
            commands::command_center::command_center_attention_tasks,
            commands::command_center::command_center_replan_task,
            // v0.10.0 任务批次（原「需求3」）——任务走完后带着前面的结果再安排一轮。
            commands::command_center::command_center_add_batch,
            commands::command_center::command_center_set_tier,
            commands::command_center::command_center_interrupt_step,
            commands::command_center::command_center_advance_step,
            commands::command_center::command_center_lead_session,
            // v0.10.0 需求2 装包后第八轮反馈第 3 条：发起页是常规会话页的输入框——任务还没建时要知道分派者会话在哪个目录。
            commands::command_center::command_center_lead_workspace,
            // v0.10.0 需求2 装包后第七轮反馈第 2 条：界面接上跑到一半的出方案轮次时补那条「正在出方案」分隔线。
            commands::command_center::command_center_plan_turn_title,
            // v0.10.2 需求15 批次02（17.4 / E48）：主会话忙不忙——引擎问着的那一轮活着时，人在主会话里的话排队。
            commands::command_center::command_center_lead_busy,
            commands::command_center::command_center_artifacts,
            commands::command_center::command_center_retry_step,
            commands::command_center::command_center_skip_step,
            commands::command_center::command_center_answer_request,
            commands::command_center::command_center_step_for_session,
            commands::command_center::command_center_lead_task_for_session,
            commands::command_center::command_center_task_context,
            commands::command_center::command_center_attention_count,
            // v0.10.2 需求16 第一步：档案被另一个活实例占着 → 指挥台顶部的占用提示。
            commands::command_center::command_center_archive_held,
            // v0.10.1 需求4：按步骤指定执行智能体（改某一步的执行者）、「没拿到方案」之后重试。
            commands::command_center::command_center_set_step_agent,
            commands::command_center::command_center_retry_plan,
            // v0.10.2 需求15：方案修订记录（历次摘要 + 某一版的完整方案，只读）。
            commands::command_center::command_center_plan_revisions,
            commands::command_center::command_center_plan_revision_plan,
            // v0.10.2 需求15（02 第 2 / 4 / 5 条）：人在界面上直接调整方案 + 暂缓 / 取消暂缓。
            commands::command_center::command_center_append_step,
            commands::command_center::command_center_insert_step,
            commands::command_center::command_center_update_step,
            commands::command_center::command_center_move_step,
            commands::command_center::command_center_remove_step,
            commands::command_center::command_center_hold_step,
            commands::command_center::command_center_release_step,
            commands::command_center::command_center_clone_step,
            // v0.10.2 需求15（02 第 9 条）：只读的「执行设置」面板。
            commands::command_center::command_center_execution_settings,
            // v0.10.1 需求6：跨智能体会话共享（聚合会话、切换智能体、某一步换执行者重做）。
            commands::session_handoff::session_handoff_lookup,
            commands::session_handoff::session_handoff_get,
            commands::session_handoff::session_handoff_earlier_messages,
            commands::session_handoff::session_handoff_switch,
            commands::session_handoff::session_handoff_for_step,
            commands::session_handoff::session_handoff_redo_step,
        ])
        // v0.9.7 需求12：带 RunEvent 回调运行——Exit 时杀光预连接池进程
        //（池进程无连接循环看护，不清理会残留成孤儿 jishu agent 进程）。
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                preconnect::shutdown_all("app-exit");
            }
        });
}
