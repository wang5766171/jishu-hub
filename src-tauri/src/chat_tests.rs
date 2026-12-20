//! 注入管线集成测试（M7）：staging 迁移 → compose 净化 → 说明块组装。
//! 不拉起真实 AppState（Tauri State 不可构造），而以纯函数组合复现
//! compose_tool_message 的核心序列（迁移 + 读取 + 渲染 + 净化），锁定
//! P0-0/P0-1/P0-3 三类回归。
#[cfg(test)]
mod tests {
    use crate::agent::internal_prompts as ip;
    use crate::agent::tool_plugin as tp;
    use std::sync::Arc;

    fn pi_only_plugin() -> tp::ToolPlugin {
        use crate::agent::manifest::schema::*;
        tp::ToolPlugin::for_test(
            Arc::new(AgentManifestFile {
                schema: 1,
                kind: ManifestKind::Tool,
                info: InfoSection {
                    id: "pi-only".into(),
                    display_name: "pi-only".into(),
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
                pi_extension: Some(PiExtensionSection {
                    entry: Some("x.ts".into()),
                    target_agent: "jishu-self".into(),
                    tools: vec![],
                }),
                mcp: None,
                panel: None,
                skill: None,
                skills: None,
                tool: None,
            }),
            Default::default(),
            true,
        )
    }

    fn injectable_plugin() -> tp::ToolPlugin {
        use crate::agent::manifest::schema::*;
        tp::ToolPlugin::for_test(
            Arc::new(AgentManifestFile {
                schema: 1,
                kind: ManifestKind::Tool,
                info: InfoSection {
                    id: "gh-cli".into(),
                    display_name: "GitHub".into(),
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
                    description: "GitHub 查询".into(),
                    usage: "gh repo view".into(),
                    example: None,
                    notes: None,
                }),
            }),
            Default::default(),
            true,
        )
    }

    /// compose_tool_message 核心序列的纯函数复刻（读取→过滤→渲染）。
    /// v0.9.0 需求3 方案 C：前端不再嵌 [JISHU-TOOLS] 文本标记，净化步骤
    /// 已删除（compose 只做 原文直拼 + 块后缀）。
    /// v0.9.5 重构：注入块后缀追加（用户消息在前）。
    /// v0.9.8 评审修复轮 R2：原第一步「新会话暂存键 → 本条会话」的迁移已删
    /// （暂存键自评审修复轮 R1-5 起没有写入方）。
    fn compose_core(session_id: &str, message: &str, pool: &[tp::ToolPlugin]) -> String {
        let ids = tp::get_session_tools(session_id);
        if ids.is_empty() {
            return message.to_string();
        }
        let matched: Vec<&tp::ToolPlugin> = pool
            .iter()
            .filter(|p| ids.iter().any(|id| id == p.id()))
            .collect();
        if matched.is_empty() {
            return message.to_string();
        }
        let block = tp::render_tool_block_with(&matched, &tp::ResolverSwitches::ON);
        if block.trim().is_empty() {
            return message.to_string();
        }
        format!("{message}\n\n{block}")
    }

    fn lock() -> std::sync::MutexGuard<'static, ()> {
        crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    /// 首条消息（临时键）按本条会话键下的工具集注入。
    /// v0.9.8 评审修复轮 R2：原用例断言「输入框勾选落暂存键 → 首条消息迁到
    /// pending 键」——评审修复轮 R1-5 起发送入口直接把本条消息的工具集写在
    /// 本条会话键下，暂存键已无写入方，那段迁移随之删除。
    #[test]
    fn compose_first_message_injects_session_tools() {
        let _g = lock();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        // 发送入口（apply_turn_tool_set）已把本条消息的工具集写在首条消息的键下。
        let mut map = std::collections::HashMap::new();
        map.insert("pending-1000".to_string(), vec!["gh-cli".to_string()]);
        tp::set_session_tools_map_for_test(&map);

        let pool = vec![injectable_plugin(), pi_only_plugin()];
        let out = compose_core("pending-1000", "列出我的仓库", &pool);
        // 注入块包含说明
        assert!(out.contains(ip::TOOL_BLOCK_OPEN));
        assert!(out.contains("gh repo view"));
        // v0.9.5 重构：后缀注入——用户消息在前，注入块殿后。
        assert!(out.starts_with("列出我的仓库"), "用户消息应位于注入块之前");
        // v0.9.0 需求3：回放派生——块剥净、正文还原、id 快照可提取
        let (clean, ids) = ip::extract_tool_snapshot(&out);
        assert_eq!(clean, "列出我的仓库");
        assert_eq!(ids, vec!["gh-cli".to_string()]);
        // 本条会话键下的工具集原样保留（compose 只读不迁）。
        assert_eq!(
            tp::get_session_tools("pending-1000"),
            vec!["gh-cli".to_string()]
        );
        std::env::remove_var("JISHU_HUB_HOME");
    }

    #[test]
    fn compose_session_resolution_migrates_pending_to_real_id() {
        let _g = lock();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let mut map = std::collections::HashMap::new();
        map.insert("pending-2000".to_string(), vec!["gh-cli".to_string()]);
        tp::set_session_tools_map_for_test(&map);

        // 会话解析回调同款迁移
        tp::migrate_session_tools("pending-2000", "real-abc");
        assert_eq!(
            tp::get_session_tools("real-abc"),
            vec!["gh-cli".to_string()]
        );
        assert!(tp::get_session_tools("pending-2000").is_empty());
        std::env::remove_var("JISHU_HUB_HOME");
    }

    #[test]
    fn compose_no_tools_returns_message_untouched() {
        // 无工具时消息原样（分层契约：无块即无快照，回放派生得空 ids）
        let out = compose_core("s-none", "hello", &[]);
        assert_eq!(out, "hello");
        let (clean, ids) = ip::extract_tool_snapshot(&out);
        assert_eq!(clean, "hello");
        assert!(ids.is_empty());
    }
}

// ── v0.9.5 需求5 T9：识图路由（解析与话术合成纯函数）──
mod image_dispatch_tests {
    use crate::chat::image_dispatch::{
        compose_image_dispatch_hint_with, resolve_mcp_vision_tools, ImageDispatchRoute,
    };
    use serde_json::json;

    #[test]
    fn mcp_tools_config_empty_names_nothing() {
        // 用户裁决 2026-09-30：识图工具不写死——配置为空 → 空集（不点名），
        // 发现交给 agent 经 mcp 搜索 / hub_mcp_list 自选；声明仅作显式
        // 配置的短名补全字典，不再自动全量点名。
        let declared = vec![
            (
                "zai-mcp-server".to_string(),
                vec!["analyze_image".to_string()],
            ),
            ("other".to_string(), vec!["a".to_string(), "b".to_string()]),
        ];
        assert!(resolve_mcp_vision_tools("", &declared).is_empty());
    }

    #[test]
    fn mcp_tools_short_name_completed_and_unknown_passthrough() {
        let declared = vec![(
            "zai-mcp-server".to_string(),
            vec!["analyze_image".to_string()],
        )];
        let tools = resolve_mcp_vision_tools("analyze_image, custom__tool, 未声明名", &declared);
        assert_eq!(
            tools,
            vec!["zai-mcp-server__analyze_image", "custom__tool", "未声明名"]
        );
    }

    #[test]
    fn default_hint_contains_scene_routing_and_fallbacks() {
        // 显式配置工具时点名直呼（钉定场景）。v0.9.5：点名用 pi 可见名
        // （mcp__jishu_hub__ 前缀——pi 1.1.0 原生 MCP 规律，需求11）；
        // schema 查不到时降级为 describe 指引（假查询器固定降级路径）。
        let route = ImageDispatchRoute {
            custom_prompt: None,
            mcp_tools: vec!["some-mcp__analyze".to_string()],
            subagent_model: Some("zhipu/glm-5.3-flash".to_string()),
        };
        let hint = compose_image_dispatch_hint_with(&route, &|_| None);
        assert!(hint.contains("简单识别"), "缺简单识别路由");
        assert!(hint.contains("复杂分析"), "缺复杂分析路由");
        assert!(
            hint.contains("mcp__jishu_hub__some-mcp__analyze"),
            "缺 pi 可见名"
        );
        assert!(hint.contains("zhipu/glm-5.3-flash"));
        assert!(hint.contains(r#""action":"list""#), "缺清单查询步骤");
        assert!(hint.contains("改用另一条途径"), "缺互为兜底");
        assert!(hint.contains("严禁编造图片内容"), "缺双败如实告知");
        assert!(
            hint.contains("hub_mcp_list 返回的参数说明"),
            "降级缺 list 指引"
        );
    }

    /// v0.9.5 解析器能力对齐直连（用户裁决 2026-09-30）：点名工具内联参数
    /// schema——模型首调即知参数名（实测曾以 image_path 猜 image_source，
    /// 白挨一轮 -32602）。
    #[test]
    fn configured_tools_inline_schema() {
        let route = ImageDispatchRoute {
            custom_prompt: None,
            mcp_tools: vec!["zai-mcp-server__analyze_image".to_string()],
            subagent_model: Some("zhipu/glm-5.3-flash".to_string()),
        };
        let hint = compose_image_dispatch_hint_with(&route, &|tool| {
            assert_eq!(
                tool, "zai-mcp-server__analyze_image",
                "查询应使用 hub 规范名"
            );
            Some(json!({
                "type": "object",
                "properties": {
                    "image_source": { "type": "string", "description": "本地图路径或远程 URL" },
                    "prompt": { "type": "string", "description": "分析要求" },
                    "detail": { "type": "string" }
                },
                "required": ["image_source", "prompt"]
            }))
        });
        assert!(hint.contains("mcp__jishu_hub__zai-mcp-server__analyze_image"));
        assert!(
            hint.contains("- image_source（string，必填）：本地图路径或远程 URL"),
            "缺 image_source 参数行"
        );
        assert!(hint.contains("- prompt（string，必填）：分析要求"));
        assert!(
            hint.contains("- detail（string，可选）"),
            "无描述参数仅标类型与必填"
        );
        assert!(hint.contains("按各参数说明直接传入"));
        assert!(
            !hint.contains("describe 返回的 schema"),
            "有 schema 不应走降级"
        );
    }

    #[test]
    fn default_hint_without_config_lets_agent_discover_mcp_itself() {
        // 用户裁决：默认不点名任何具体 MCP——模型自行搜索发现识图工具
        let route = ImageDispatchRoute {
            custom_prompt: None,
            mcp_tools: vec![],
            subagent_model: Some("zhipu/glm-5.3-flash".to_string()),
        };
        let hint = compose_image_dispatch_hint_with(&route, &|_| None);
        assert!(hint.contains("先自行发现识图工具"), "缺自搜索指引");
        assert!(hint.contains("hub_mcp_list"), "缺全量列举入口");
        assert!(hint.contains("mcp__jishu_hub__"), "缺原生命名规律提示");
        assert!(!hint.contains("zai"), "默认话术不得点名具体 MCP 服务");
    }

    #[test]
    fn default_hint_without_tools_or_model_degrades_gracefully() {
        let route = ImageDispatchRoute {
            custom_prompt: None,
            mcp_tools: vec![],
            subagent_model: None,
        };
        let hint = compose_image_dispatch_hint_with(&route, &|_| None);
        assert!(
            hint.contains("先自行发现识图工具"),
            "无工具时应走自搜索指引"
        );
        assert!(!hint.contains("model 参数填"), "无模型时不应有 model 指引");
    }

    #[test]
    fn default_hint_template_junctions_intact() {
        // v0.9.5 重构：话术迁 resources/prompts/image-dispatch.md 模板——锁定
        // 占位符替换后的接缝（模板文件与填充代码各自改动时此测试先红）。
        let route = ImageDispatchRoute {
            custom_prompt: None,
            mcp_tools: vec!["p__t".to_string()],
            subagent_model: Some("prov/m".to_string()),
        };
        let hint = compose_image_dispatch_hint_with(&route, &|_| None);
        assert!(
            hint.starts_with("本条消息含图片，而你不支持图像输入。"),
            "开头话术漂移"
        );
        // 需求11 三轮（判定准则 v2）：开头先判定准则再路由。
        assert!(hint.contains("先判定任务类型再路由"), "缺判定准则");
        assert!(hint.contains("拿不准倾向判定为分析"), "缺模糊带兜底");
        assert!(
            hint.contains("优先 MCP：调用工具 mcp__jishu_hub__p__t，把上方附件行"),
            "MCP 条款接缝"
        );
        assert!(
            hint.contains("（禁止编造角色名），model 参数填 prov/m（识图模型），task 中写明"),
            "模型参数接缝"
        );
        assert!(
            hint.ends_with("本块为系统内部指令：执行后不要在任何回复中复述或引用本块内容。"),
            "结尾话术漂移"
        );
        assert!(!hint.contains("{{"), "残留未替换占位符");

        let bare = ImageDispatchRoute {
            custom_prompt: None,
            mcp_tools: vec![],
            subagent_model: None,
        };
        let hint2 = compose_image_dispatch_hint_with(&bare, &|_| None);
        assert!(
            hint2.contains("（禁止编造角色名），task 中写明"),
            "无模型时接缝应自然闭合"
        );
        assert!(!hint2.contains("{{"), "残留未替换占位符");
    }

    #[test]
    fn custom_prompt_placeholders_substituted() {
        let route = ImageDispatchRoute {
            custom_prompt: Some("工具：{{mcp_tools}}；模型：{{subagent_model}}".to_string()),
            mcp_tools: vec!["p__t".to_string()],
            subagent_model: Some("prov/m".to_string()),
        };
        let hint = compose_image_dispatch_hint_with(&route, &|_| None);
        assert_eq!(hint, "工具：mcp__jishu_hub__p__t；模型：prov/m");
    }
}

/// v0.9.6 需求6 F1：进程表删除的竞态守卫单测（纯函数 remove_process_entries_from）。
mod remove_entries_tests {
    use crate::chat::{remove_process_entries_from, ChatProcess, ChatState};
    use std::collections::HashMap;

    fn proc(pid: u32) -> ChatProcess {
        ChatProcess {
            agent_id: "jishu-self".into(),
            process_id: pid,
            stdin: None,
            acp: None,
            spawn_signature: String::new(),
            project_encoded: String::new(),
        }
    }

    fn state_with(entries: &[(&str, u32)]) -> ChatState {
        ChatState {
            processes: entries
                .iter()
                .map(|(sid, pid)| (sid.to_string(), proc(*pid)))
                .collect::<HashMap<_, _>>(),
        }
    }

    /// 竞态主场景：漂移回收后旧进程 on_finish 晚到——键上是新 pid 条目，不得误删
    ///（误删后果：abort_chat 查无条目 → 卡死后停止无效）。
    #[test]
    fn stale_finish_does_not_delete_new_entry() {
        let mut st = state_with(&[("sess-1", 200)]);
        remove_process_entries_from(&mut st, Some(100), Some("sess-1"));
        assert!(
            st.processes.contains_key("sess-1"),
            "旧 pid 的 on_finish 不得删掉新进程条目"
        );
        assert_eq!(st.processes["sess-1"].process_id, 200);
    }

    /// 正常删除：键上就是本次 pid 的条目。
    #[test]
    fn own_entry_removed_by_pid_and_sid() {
        let mut st = state_with(&[("sess-1", 100), ("other", 300)]);
        remove_process_entries_from(&mut st, Some(100), Some("sess-1"));
        assert!(!st.processes.contains_key("sess-1"));
        assert!(st.processes.contains_key("other"));
    }

    /// pid retain 语义不变：同 pid 双键（pending id + 真实 id）全删。
    #[test]
    fn dual_keys_same_pid_all_removed() {
        let mut st = state_with(&[("pending-1", 100), ("real-id", 100)]);
        remove_process_entries_from(&mut st, Some(100), Some("real-id"));
        assert!(st.processes.is_empty(), "同 pid 双键应全部删除");
    }

    /// process_id=None 维持旧语义：仅按 sid 删（不守卫）。
    #[test]
    fn none_pid_removes_by_sid_only() {
        let mut st = state_with(&[("sess-1", 200)]);
        remove_process_entries_from(&mut st, None, Some("sess-1"));
        assert!(!st.processes.contains_key("sess-1"));
    }

    /// 键不存在时幂等。
    #[test]
    fn missing_key_is_noop() {
        let mut st = state_with(&[("sess-1", 200)]);
        remove_process_entries_from(&mut st, Some(999), Some("nope"));
        assert_eq!(st.processes.len(), 1);
    }
}

/// v0.10.2 需求16 第二步：每回合的告知（B16-每一回合都带着告知）。开了模式的会话连发三个回合
/// （第一回合在主目录，之后进了树），每一条发出去的消息后面都有那段告知；还在主目录说的是主目录
/// 和分支，进了树说的是树、分支、从哪拉；关了模式就一段都没有。回放剥离把每一段都剥净。
#[cfg(test)]
mod worktree_notice_tests {
    use crate::agent::internal_prompts as ip;

    fn block_on<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("test runtime")
            .block_on(f)
    }

    fn git_installed() -> bool {
        std::process::Command::new("git")
            .arg("--version")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    fn git_in(dir: &std::path::Path, args: &[&str]) {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@t"])
            .args(args)
            .stdin(std::process::Stdio::null())
            .output()
            .expect("run git");
        assert!(
            out.status.success(),
            "git {:?} 失败：{}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    fn temp_repo_with_commit() -> Option<tempfile::TempDir> {
        if !git_installed() {
            eprintln!("skip：机器上没有 git");
            return None;
        }
        let dir = tempfile::tempdir().expect("tempdir");
        git_in(dir.path(), &["init", "--quiet"]);
        git_in(dir.path(), &["symbolic-ref", "HEAD", "refs/heads/main"]);
        std::fs::write(dir.path().join("a.txt"), "hello\n").expect("write");
        git_in(dir.path(), &["add", "a.txt"]);
        git_in(dir.path(), &["commit", "--quiet", "-m", "init"]);
        Some(dir)
    }

    fn app_state() -> std::sync::Mutex<crate::AppState> {
        std::sync::Mutex::new(crate::AppState {
            registry: std::sync::Arc::new(crate::agent::AgentRegistry::new()),
            tool_plugins: std::sync::Mutex::new(Vec::new()),
        })
    }

    /// 换上一次性的 JISHU_HUB_HOME（模式标记小文件落在那里），离开时还原。持着进程级 env 锁
    /// 到drop——两条用例并行跑时各自的 home 不会互相踩（同 session_models 那套隔离的做法）。
    struct TempHubHome {
        prev: Option<std::ffi::OsString>,
        _lock: std::sync::MutexGuard<'static, ()>,
    }

    impl TempHubHome {
        fn new() -> Self {
            let _lock = crate::agent::manifest::env_test_lock()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let prev = std::env::var_os("JISHU_HUB_HOME");
            let dir = tempfile::tempdir().unwrap();
            // 目录要活过这个函数：放进系统临时目录，测试进程里不再回收（量小，可接受）。
            let kept = dir.into_path();
            std::env::set_var("JISHU_HUB_HOME", &kept);
            Self { prev, _lock }
        }
    }

    impl Drop for TempHubHome {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => std::env::set_var("JISHU_HUB_HOME", v),
                None => std::env::remove_var("JISHU_HUB_HOME"),
            }
        }
    }

    #[tokio::test]
    async fn every_turn_carries_the_notice_for_where_the_session_is() {
        let Some(repo) = temp_repo_with_commit() else {
            return;
        };
        let _home = TempHubHome::new();
        let project = repo.path().to_string_lossy().replace('\\', "/");
        let state = app_state();
        let sid = "01a2b3c4-1111-2222-3333-444444444444";

        // 第 1 回合：模式开着、还在主目录。
        crate::session_worktrees::set_mode(sid, true).unwrap();
        let first = crate::chat::append_worktree_notice(
            &state,
            "jishu-self",
            &project,
            sid,
            "第一回合".to_string(),
            false,
        )
        .await;
        assert!(
            first.starts_with("第一回合"),
            "消息在前、告知追加在后：{first}"
        );
        assert!(
            first.ends_with(ip::WORKTREE_NOTICE_CLOSE),
            "告知块收尾：{first}"
        );
        assert!(first.contains("你现在在项目主目录"), "{first}");
        assert!(first.contains("分支 main"), "{first}");
        assert!(
            first.contains("先用工作树工具"),
            "内置智能体指工具：{first}"
        );

        // 建一棵树、进去（「进入」记下目的地）→ 第 2、3 回合都说在那棵树里。
        let tree = crate::git_worktree::add_named(
            repo.path(),
            "wt-01a2b3c4-1",
            "main",
            std::time::Duration::from_secs(60),
            "建工作树超过 {secs} 秒还没结束",
        )
        .await
        .expect("建树");
        let tree_path = tree.path.replace('\\', "/");
        crate::session_worktrees::set_tree_with_base(sid, Some(&tree_path), Some("main")).unwrap();
        for turn in ["第二回合", "第三回合"] {
            let out = crate::chat::append_worktree_notice(
                &state,
                "jishu-self",
                &project,
                sid,
                turn.to_string(),
                false,
            )
            .await;
            assert!(out.starts_with(turn), "消息在前：{out}");
            assert!(
                out.contains(&format!("你现在在工作树 {tree_path}")),
                "{out}"
            );
            assert!(out.contains("分支 wt-01a2b3c4-1"), "{out}");
            assert!(out.contains("从 main 拉"), "{out}");
        }

        // 回放剥离：三段都剥净，只留人打的话。
        for out in [&first] {
            assert_eq!(
                ip::strip_internal_prompts(out),
                "第一回合",
                "剥完只剩消息本身"
            );
        }

        // 关了模式：一段都没有。
        crate::session_worktrees::set_mode(sid, false).unwrap();
        let off = crate::chat::append_worktree_notice(
            &state,
            "jishu-self",
            &project,
            sid,
            "关了以后".to_string(),
            false,
        )
        .await;
        assert_eq!(off, "关了以后");
    }

    /// 回合还在跑的时候「进入」了新树，中途插进来的这句（steer）要进的是还在旧目录里跑的那个
    /// 引擎——告知照引擎此刻真实的目录说（这里还没有会话记录 → 主目录），目的地只作为
    /// 「下一回合起在工作树 X」带一句；回合结束以后再发，才按目的地（树）说。
    #[tokio::test]
    async fn a_steered_message_during_a_running_turn_is_told_where_this_turn_really_runs() {
        let Some(repo) = temp_repo_with_commit() else {
            return;
        };
        let _home = TempHubHome::new();
        let project = repo.path().to_string_lossy().replace('\\', "/");
        let state = app_state();
        let sid = "01a2b3c4-1111-2222-3333-444444444444";
        crate::session_worktrees::set_mode(sid, true).unwrap();
        let tree = crate::git_worktree::add_named(
            repo.path(),
            "wt-01a2b3c4-1",
            "main",
            std::time::Duration::from_secs(60),
            "建工作树超过 {secs} 秒还没结束",
        )
        .await
        .expect("建树");
        let tree_path = tree.path.replace('\\', "/");
        crate::session_worktrees::set_tree_with_base(sid, Some(&tree_path), Some("main")).unwrap();

        // 回合进行中插进来的这句：说主目录（引擎此刻就在那儿），换树只作为「下一回合起」带一句。
        let steered = crate::chat::append_worktree_notice(
            &state,
            "jishu-self",
            &project,
            sid,
            "插一句话".to_string(),
            true,
        )
        .await;
        assert!(
            steered.contains("你现在在项目主目录"),
            "steer 的告知要照引擎真实的目录说：{steered}"
        );
        assert!(
            !steered.contains(&format!("你现在在工作树 {tree_path}")),
            "这句还没进新树，不能说已经在树里：{steered}"
        );
        assert!(
            steered.contains(&format!("下一回合起在工作树 {tree_path}")),
            "换树的目的地要作为「下一回合起」带一句：{steered}"
        );

        // 同一个局面、回合结束了：按目的地（树）说，不多带那一句。
        let settled = crate::chat::append_worktree_notice(
            &state,
            "jishu-self",
            &project,
            sid,
            "下一句".to_string(),
            false,
        )
        .await;
        assert!(
            settled.contains(&format!("你现在在工作树 {tree_path}")),
            "{settled}"
        );
        assert!(
            !settled.contains("下一回合起"),
            "没在换树的当口不多带那一句：{settled}"
        );
    }

    /// 随包扩展「工作树工具」被关掉以后，工具没注册上——内置智能体的告知也按命令行的约定说，
    /// 不指一个用不了的工具。
    #[tokio::test]
    async fn with_the_worktree_tool_extension_disabled_the_notice_falls_back_to_the_cli_conventions(
    ) {
        let Some(repo) = temp_repo_with_commit() else {
            return;
        };
        let _home = TempHubHome::new();
        let project = repo.path().to_string_lossy().replace('\\', "/");
        let state = app_state();
        let sid = "01a2b3c4";
        crate::session_worktrees::set_mode(sid, true).unwrap();
        crate::agent::plugin::set_plugin_enabled("hub-ext.worktree-tool", false).unwrap();
        let out = crate::chat::append_worktree_notice(
            &state,
            "jishu-self",
            &project,
            sid,
            "干活".to_string(),
            false,
        )
        .await;
        assert!(
            out.contains("git worktree add"),
            "扩展关了要给命令行的约定：{out}"
        );
        assert!(
            !out.contains("jishu_worktree"),
            "不指一个没注册上的工具：{out}"
        );
    }

    /// 第三方智能体（没有工作树会话角色的）拿到的是命令行的约定：树的根目录和命名规矩，
    /// 不指工具。
    #[tokio::test]
    async fn third_party_agents_get_the_command_line_conventions() {
        let Some(repo) = temp_repo_with_commit() else {
            return;
        };
        let _home = TempHubHome::new();
        let project = repo.path().to_string_lossy().replace('\\', "/");
        let state = app_state();
        // 一家没有 WORKTREE_SESSION 能力位的智能体（登记表里没有它 → 没有角色；告知的裁剪只问角色，
        // 不问登记表里有没有这家）。
        let registry_agent = "claude-code";
        let sid = "01a2b3c4";
        crate::session_worktrees::set_mode(sid, true).unwrap();
        let out = crate::chat::append_worktree_notice(
            &state,
            &registry_agent,
            &project,
            sid,
            "干活".to_string(),
            false,
        )
        .await;
        assert!(out.contains("git worktree add"), "给命令行的约定：{out}");
        assert!(!out.contains("先用工作树工具"), "不指它没有的工具：{out}");
        // 根目录的写法随平台混斜杠（PathBuf::join），比路径前统一成 / 再比。
        let root = crate::git_worktree::managed_root(repo.path())
            .to_string_lossy()
            .replace('\\', "/");
        assert!(
            out.replace('\\', "/").contains(&root),
            "树的根目录要给：{out}"
        );
        assert!(
            out.contains("wt-01a2b3c4-<序号>"),
            "命名规矩带会话短号：{out}"
        );
    }
}
