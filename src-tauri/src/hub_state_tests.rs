//! Hub 状态文件（`state.json`）的写入纪律（D2）。
//!
//! 工具模式、语言、主题、上次打开的项目……都放在一个文件里，各处「读出来、改一项、
//! 写回去」。同步命令在主线程跑、异步命令在异步运行时线程跑，两拨写入者撞在一起时
//! 各写各的快照，后写的把先写的改动盖掉——界面上就是「切了档位，读回还是旧值」。
//! 另一类事故：读文件失败时拿默认值顶替着写回去，把用户的所有设置一起抹掉。

use super::*;
use crate::agent::manifest::env_test_lock;

/// 一套隔离的状态文件；调用方持有共享的测试锁（同一进程里改这个目录的测试串行）。
fn isolated() -> (tempfile::TempDir, std::sync::MutexGuard<'static, ()>) {
    let guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
    let dir = tempfile::tempdir().expect("临时目录");
    set_state_dir_for_test(Some(dir.path().to_path_buf()));
    (dir, guard)
}

/// 直接从文件读某个智能体的工具模式（绕开各个 `load_*` 的错误处理，看盘上到底是什么）。
fn on_disk_tool_mode(agent_id: &str) -> Option<String> {
    load_state().ok()?.agent_tool_mode.get(agent_id).cloned()
}

#[test]
fn ambient_light_defaults_to_off_and_round_trips() {
    let (_dir, _guard) = isolated();
    // 没设置过 = 关：氛围光是偏好不是必需（见 AppState::ambient_light）
    assert!(!get_ambient_light());
    set_ambient_light(true).unwrap();
    assert!(get_ambient_light());
    set_ambient_light(false).unwrap();
    assert!(!get_ambient_light());
}

/// v0.10.1 需求1 D-7：界面密度——从没设置过是 None（界面按标准处理）；存了就读得回；
/// 不合法的档位在落盘前拦住、原来存的值不动。
#[test]
fn density_is_unset_by_default_and_rejects_unknown_levels() {
    let (_dir, _guard) = isolated();
    assert_eq!(load_density().unwrap(), None, "从没设置过：None");
    save_density("compact").unwrap();
    assert_eq!(load_density().unwrap().as_deref(), Some("compact"));
    for bad in ["cozy", "", "COMPACT", "compact "] {
        assert!(
            save_density(bad).is_err(),
            "不合法的档位 {bad:?} 要在落盘前拦住"
        );
    }
    assert_eq!(
        load_density().unwrap().as_deref(),
        Some("compact"),
        "被拦下的那次没有改动原来存的值"
    );
    save_density("comfortable").unwrap();
    assert_eq!(load_density().unwrap().as_deref(), Some("comfortable"));
    save_density("standard").unwrap();
    assert_eq!(load_density().unwrap().as_deref(), Some("standard"));
}

/// v0.10.1 需求5 N1：插件推荐默认关闭、可手动打开。
/// - 从没设置过 → 关；
/// - 显式打开过 → 不受默认值变化影响，仍是开；关掉再开，其余键的设置保留；
/// - 状态文件读不出来 → 按关（不按全开），且不拿默认值把文件改回去。
#[test]
fn equip_recommend_defaults_to_off_and_an_explicit_choice_wins() {
    let (dir, _guard) = isolated();
    let untouched = equip_recommend_config();
    assert!(!untouched.enabled, "从没设置过：关");
    assert_eq!(untouched.session_limit, 1);
    // 其余各键默认开：总开关一开，各处按默认值运作。
    assert!(
        untouched.session_card
            && untouched.input_bar
            && untouched.market_zone
            && untouched.third_party
    );

    set_equip_recommend_config(Some(true), Some(false), Some(3), None, None, None).unwrap();
    let opened = equip_recommend_config();
    assert!(opened.enabled, "显式打开过：开");
    assert!(!opened.session_card);
    assert_eq!(opened.session_limit, 3);
    // 关掉总开关不清其余键；重开即恢复原配置。
    set_equip_recommend_config(Some(false), None, None, None, None, None).unwrap();
    assert!(!equip_recommend_config().enabled);
    set_equip_recommend_config(Some(true), None, None, None, None, None).unwrap();
    let reopened = equip_recommend_config();
    assert!(reopened.enabled && !reopened.session_card && reopened.session_limit == 3);

    // 读不出来：按关处理，文件原样留着。
    std::fs::write(dir.path().join("state.json"), b"{ broken").unwrap();
    assert!(
        !equip_recommend_config().enabled,
        "读不到配置按关，不按全开"
    );
    assert_eq!(
        std::fs::read(dir.path().join("state.json")).unwrap(),
        b"{ broken"
    );
}

#[test]
fn concurrent_writers_do_not_lose_each_others_updates() {
    let (_dir, _guard) = isolated();
    set_onboarded(true).unwrap();
    save_agent_tool_mode("jishu-self", "full").unwrap();

    // 每个线程只写自己的那一个键，写完立刻读回：读回的不是刚写的值，就是被别的
    // 写入者拿旧快照盖掉了（丢更新）。别人写的字段（引导完成、另一个智能体的
    // 档位）最后一起对账。
    const THREADS: usize = 8;
    const ROUNDS: usize = 250;
    let lost = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let workers: Vec<_> = (0..THREADS)
        .map(|i| {
            let lost = std::sync::Arc::clone(&lost);
            std::thread::spawn(move || {
                let agent = format!("agent-{i}");
                for n in 0..ROUNDS {
                    let mode = format!("mode-{n}");
                    if let Err(e) = save_agent_tool_mode(&agent, &mode) {
                        lost.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        eprintln!("write failed: {e}");
                        break;
                    }
                    match on_disk_tool_mode(&agent) {
                        Some(seen) if seen == mode => {}
                        other => {
                            lost.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            eprintln!("lost update on {agent}: wrote {mode}, read back {other:?}");
                            break;
                        }
                    }
                }
            })
        })
        .collect();
    for worker in workers {
        worker.join().expect("线程没有 panic");
    }

    assert_eq!(
        lost.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "并发写入 state.json 时丢了 {} 次更新",
        lost.load(std::sync::atomic::Ordering::SeqCst)
    );
    let state = load_state().unwrap();
    for i in 0..THREADS {
        let agent = format!("agent-{i}");
        assert_eq!(
            state.agent_tool_mode.get(&agent).map(String::as_str),
            Some(format!("mode-{}", ROUNDS - 1).as_str()),
            "{agent} 最后一次写入要还在"
        );
    }
    assert_eq!(state.onboarded, Some(true), "别人写的字段没有被抹掉");
    assert_eq!(
        state.agent_tool_mode.get("jishu-self").map(String::as_str),
        Some("full"),
        "开工前写的工具模式要还在"
    );
}

#[test]
fn a_state_file_that_cannot_be_read_is_never_overwritten_with_defaults() {
    let (dir, _guard) = isolated();
    let path = dir.path().join("state.json");
    let broken = b"{ this is not json";
    std::fs::write(&path, broken).unwrap();

    // 每一条「读-改-写」的路：读不出来就报错，文件原样留着等人来修——绝不拿默认值
    // 顶替着写回去（那会把工具模式、语言、主题一起抹掉）。
    assert!(save_agent_tool_mode("jishu-self", "full-approve").is_err());
    assert!(save_last_project("x").is_err());
    assert!(save_language("zh").is_err());
    assert!(save_always_on_top(true).is_err());
    assert!(save_close_behavior("tray").is_err());
    assert!(save_font_sizes("s", "s").is_err());
    assert!(save_last_update_check(1).is_err());
    assert!(set_onboarded(true).is_err());
    assert!(set_onboarding_scenes(vec!["a".into()]).is_err());
    assert!(set_scene_suggest_dismissed(true).is_err());
    assert!(set_ambient_light(true).is_err());
    assert!(save_density("compact").is_err());
    assert!(set_equip_recommend_config(None, Some(false), None, None, None, None).is_err());
    assert!(save_agent_auto_compaction("jishu-self", true).is_err());
    assert!(save_agent_last_thinking_level("jishu-self", "high").is_err());
    assert_eq!(
        std::fs::read(&path).unwrap(),
        broken,
        "读不出来的文件被改写了"
    );
    assert!(load_state().is_err());
}

#[test]
fn a_missing_state_file_reads_as_defaults_and_the_first_write_creates_it() {
    let (dir, _guard) = isolated();
    assert_eq!(load_state().unwrap().last_project, None);
    assert_eq!(load_agent_tool_mode("jishu-self").unwrap(), None);
    save_agent_tool_mode("jishu-self", "smart-approve").unwrap();
    assert_eq!(
        load_agent_tool_mode("jishu-self").unwrap().as_deref(),
        Some("smart-approve")
    );
    assert!(dir.path().join("state.json").exists());
}

#[test]
fn readers_report_an_unreadable_file_instead_of_looking_like_defaults() {
    let (dir, _guard) = isolated();
    std::fs::write(dir.path().join("state.json"), b"{ not json").unwrap();
    let error = load_agent_tool_mode("jishu-self").unwrap_err();
    assert!(!error.to_string().trim().is_empty());
    assert!(load_state().is_err());
}

#[test]
fn removing_a_tool_mode_takes_the_agent_back_to_never_set() {
    let (_dir, _guard) = isolated();
    save_agent_tool_mode("jishu-self", "full-approve").unwrap();
    remove_agent_tool_mode("jishu-self").unwrap();
    assert_eq!(load_agent_tool_mode("jishu-self").unwrap(), None);
    assert!(
        remove_agent_tool_mode("jishu-self").is_ok(),
        "本来就没设过也无害"
    );
}

/// v0.10.3 需求23：每智能体「最近一次选择」的思考档位——没选过是 None（新会话照旧用
/// 模型自己的缺省档）；选了读得回；再选覆盖（只记最近一次）；每家智能体各是各的；
/// 老的 state.json（没有这个字段）读入为空。
#[test]
fn last_thinking_level_round_trips_and_latest_selection_wins() {
    let (dir, _guard) = isolated();
    assert_eq!(
        load_agent_last_thinking_level("jishu-self"),
        None,
        "从没设置过：None"
    );
    save_agent_last_thinking_level("jishu-self", "max").unwrap();
    assert_eq!(
        load_agent_last_thinking_level("jishu-self").as_deref(),
        Some("max")
    );
    // 再选覆盖：只记最近一次
    save_agent_last_thinking_level("jishu-self", "low").unwrap();
    assert_eq!(
        load_agent_last_thinking_level("jishu-self").as_deref(),
        Some("low")
    );
    // 每家智能体各是各的
    assert_eq!(load_agent_last_thinking_level("another"), None);
    save_agent_last_thinking_level("another", "high").unwrap();
    assert_eq!(
        load_agent_last_thinking_level("jishu-self").as_deref(),
        Some("low"),
        "另一家的选择不影响这一家"
    );

    // 老 state.json（v0.10.3 之前写的，没有这个字段）：读入为空，不报错
    std::fs::write(dir.path().join("state.json"), b"{ \"language\": \"zh\" }\n").unwrap();
    assert_eq!(
        load_agent_last_thinking_level("jishu-self"),
        None,
        "老文件没有这个字段：读作没选过"
    );
}

/// 隐藏 → 取消隐藏的落盘闭环（「移除项目」= 隐藏；人再添加一次时要真的把它从隐藏集合里拿掉；
/// 文件不存在时取消隐藏无害）。
#[test]
fn unhide_removes_only_the_named_project_from_the_hidden_set() {
    let (_dir, _guard) = isolated();
    hide_project("D--Code--alpha").unwrap();
    hide_project("D--Code--beta").unwrap();
    assert_eq!(load_hidden_set().len(), 2);
    assert!(is_project_hidden("D--Code--alpha").unwrap());

    unhide_project("D--Code--alpha").unwrap();
    let hidden = load_hidden_set();
    assert_eq!(hidden.len(), 1);
    assert!(!is_project_hidden("D--Code--alpha").unwrap());
    assert!(is_project_hidden("D--Code--beta").unwrap());

    // 本来就没隐藏过的：无害、幂等。
    unhide_project("D--never-hidden").unwrap();
    assert_eq!(load_hidden_set().len(), 1);

    // 隐藏文件还不存在时取消隐藏也不报错（全新安装的第一天）。
    std::fs::remove_file(_dir.path().join("hidden_projects.json")).unwrap();
    assert!(unhide_project("D--Code--beta").is_ok());
    assert!(load_hidden_set().is_empty());
}

/// 人主动「添加项目」以后，项目要从「已移除」里出来（按它的编码名，和哪家智能体无关）。
/// 以前只有别家智能体的添加动作自己会取消隐藏，内置智能体那一份不会：项目移除以后再添加，
/// 命令返回成功，项目却还留在「已移除」里、列表里不出现。
#[test]
fn adding_a_project_back_takes_it_out_of_the_hidden_set() {
    let (_dir, _guard) = isolated();
    let work = tempfile::tempdir().expect("临时目录");
    let dir = work.path().join("alpha");
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.to_str().unwrap();
    // 内置智能体的项目也是按这个编码名认的（它的添加动作返回的就是这样的项目）
    let project = crate::project::project_from_agent_path(path, "jishu-self", 0, None).unwrap();
    assert_eq!(
        project.encoded_name,
        crate::project::encode_project_path(path)
    );

    // 「移除项目」记下的是它的编码名
    hide_project(&project.encoded_name).unwrap();
    assert!(is_project_hidden(&project.encoded_name).unwrap());

    crate::project::unhide_added_project(&project).unwrap();
    assert!(!is_project_hidden(&project.encoded_name).unwrap());

    // 别的「已移除」的项目不受影响；没移除过的项目再添加一次也无害
    hide_project("D--Code--other").unwrap();
    crate::project::unhide_added_project(&project).unwrap();
    assert!(is_project_hidden("D--Code--other").unwrap());
    assert!(!is_project_hidden(&project.encoded_name).unwrap());
}

/// 需求17（03-实施计划 1.2）：机枢状态文件所在的 hub 目录要问 `hub_home()`——
/// 显式设了 `JISHU_HUB_HOME` 就落在那份数据目录里，不再自己拼用户主目录下的
/// `~/.jishu-hub`（修复前返回真实 home 的路径，断言红）。
/// state.json 本身另有 isolated_state_dir 的测试隔离（见 [`isolated`]），
/// 这条只测 `hub_dir` 这个路径解析跟着环境变量走。
#[test]
fn hub_dir_follows_jishu_hub_home() {
    let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().expect("临时目录");
    std::env::set_var("JISHU_HUB_HOME", tmp.path());
    let dir = hub_dir().unwrap();
    std::env::remove_var("JISHU_HUB_HOME");
    assert_eq!(dir, tmp.path(), "机枢状态目录要跟着 JISHU_HUB_HOME 走");
}
