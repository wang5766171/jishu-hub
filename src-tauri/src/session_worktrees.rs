//! 会话的 Worktree 模式状态（v0.10.2 需求16 第二步，02 第 1.1 / 1.4 节）。
//!
//! 开了模式的会话有两样 hub 这一侧才记得住的事，按会话号记在一个小文件里
//! （照会话级模型 `session_models` 的做法）：
//! - **模式开着**（`mode`）：起手不建树（D6 乙），会话从主目录起跑；每一回合的告知、
//!   引擎进程的标记（工作树工具、子代理的树根目录）都从它来。
//! - **换树目的地**（`tree`）：智能体经工具「进入」一棵树时记下的目的地。本回合还在
//!   原目录里跑（引擎不动）；下一次发送按它算工作目录——启动签名随之漂移，发送入口
//!   现成的「漂移回收」就是设计里说的「回合收场后停引擎、下次发送时重拉」。引擎在新树
//!   里重新落会话头之后，会话记录自己也指向那棵树，这一条就成了冗余备份（清理时一并清）。
//!
//! 存储：`~/.jishu-hub/session-worktrees.json`
//! ```json
//! { "<sessionId>": { "mode": true, "tree": "D:/p/.jishu-hub/worktrees/wt-x" } }
//! ```
//! 语义与 session-models.json 同款：缺失 / 损坏 → 空表；写入原子（tempfile 替换）；
//! 条目随会话删除不主动清理（低频小文件，残留无行为影响——会话不存在则查不到）。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

#[cfg(test)]
use crate::agent::manifest::env_test_lock;

/// 「下一个新对话开 Worktree 模式」的一次性意图（开关在新对话页上拨的，那时还没有会话号可记）。
/// 按（智能体，项目）记在进程内，第一句话发出去的时候由发送入口取走、落到会话号下
/// （和思考等级的「下一个新会话」同一个做法）；没发出去就一直在——开关在浮层里看得见，
/// 拨回去即撤。进程重启丢掉它是可接受的（同思考等级的一次性意图）。
static ARMED_NEXT: OnceLock<Mutex<HashMap<(String, String), ()>>> = OnceLock::new();

fn armed_next() -> &'static Mutex<HashMap<(String, String), ()>> {
    ARMED_NEXT.get_or_init(|| Mutex::new(HashMap::new()))
}

fn armed_key(agent_id: &str, project_path: &str) -> (String, String) {
    (
        agent_id.trim().to_string(),
        crate::git_worktree::path_key(project_path),
    )
}

/// 给下一个新对话拨开模式（新对话页上的开关）。
pub fn arm_next_session(agent_id: &str, project_path: &str) {
    armed_next()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(armed_key(agent_id, project_path), ());
}

/// 拨回去（同一个开关再点一下）。
pub fn disarm_next_session(agent_id: &str, project_path: &str) {
    armed_next()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&armed_key(agent_id, project_path));
}

/// 浮层问「开关是不是已经打开」（不取走）。
pub fn next_session_armed(agent_id: &str, project_path: &str) -> bool {
    armed_next()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains_key(&armed_key(agent_id, project_path))
}

/// 发送入口取走：这个新对话开不开模式。取走即清（一次性）。
pub fn take_next_session_armed(agent_id: &str, project_path: &str) -> bool {
    let armed = next_session_armed(agent_id, project_path);
    if armed {
        disarm_next_session(agent_id, project_path);
    }
    armed
}

fn config_path() -> std::path::PathBuf {
    super::agent::manifest::hub_home().join("session-worktrees.json")
}

/// 进程内写锁（同 session-models 的评审 P1-5 短期方案）：串行化 load-modify-write。
fn write_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn load_all() -> HashMap<String, serde_json::Value> {
    let Ok(content) = std::fs::read_to_string(config_path()) else {
        return HashMap::new();
    };
    serde_json::from_str(&content).unwrap_or_else(|e| {
        log::warn!("[session-worktree] invalid session-worktrees.json ({e}), ignoring");
        HashMap::new()
    })
}

fn save_all(all: &HashMap<String, serde_json::Value>) -> Result<(), String> {
    let content = serde_json::to_string_pretty(all).map_err(|e| e.to_string())?;
    crate::util::atomic_write(&config_path(), content.as_bytes())
        .map_err(|e| format!("write session-worktrees.json failed: {e}"))
}

fn valid_key(session_id: &str) -> bool {
    // 空号不算；临时号（pending-* / new_session_*）算——新对话的第一回合还没解析出真实号，
    // 模式先记在临时号下，解析回调里跟着换名（`rename_session`）。
    !session_id.trim().is_empty()
}

/// 这个会话开了 Worktree 模式吗（没记 / 空号 → 没开）。
pub fn mode_on(session_id: &str) -> bool {
    if !valid_key(session_id) {
        return false;
    }
    load_all()
        .get(session_id)
        .is_some_and(|entry| entry.get("mode").and_then(|v| v.as_bool()).unwrap_or(false))
}

/// 开 / 关这个会话的 Worktree 模式。关的时候连换树目的地一起清（回到主目录）。
pub fn set_mode(session_id: &str, on: bool) -> Result<(), String> {
    if !valid_key(session_id) {
        return Err("session_id is required".to_string());
    }
    let _guard = write_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut all = load_all();
    if on {
        let entry = all
            .entry(session_id.to_string())
            .or_insert_with(|| serde_json::json!({}));
        if let Some(map) = entry.as_object_mut() {
            map.insert("mode".to_string(), serde_json::json!(true));
        }
    } else {
        // 模式关掉：整条删（换树目的地只在模式里才有意义）。
        all.remove(session_id);
    }
    save_all(&all)
}

/// 这个会话的换树目的地（「进入」记下的那棵；没记 / 目录已经不在 → `None`）。
pub fn tree_override(session_id: &str) -> Option<String> {
    if !valid_key(session_id) {
        return None;
    }
    let tree = load_all()
        .get(session_id)?
        .get("tree")?
        .as_str()?
        .trim()
        .to_string();
    if tree.is_empty() || !std::path::Path::new(&tree).is_dir() {
        return None;
    }
    Some(tree)
}

/// 新会话的真实号解析出来了：临时号下记的整条跟着换名（`chat::send_turn` 的解析回调，
/// 和会话工具集那些搬家是同一批）。
pub fn rename_session(from: &str, to: &str) {
    if from == to || !valid_key(from) || !valid_key(to) {
        return;
    }
    let _guard = write_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut all = load_all();
    if let Some(entry) = all.remove(from) {
        all.insert(to.to_string(), entry);
        let _ = save_all(&all);
    }
}

/// 这个会话此刻在哪棵树、那棵树从哪条分支拉的（告知话术要说的两样；没有 → 都没有）。
/// 「从哪拉」在建 / 进树的时候记下（pi 的会话头只记 cwd，不记这个；树本身又没有登记表——
/// 02 第 5 节），所以跟换树目的地一起放在这份会话自己的小文件里。
pub fn tree_with_base(session_id: &str) -> Option<(String, Option<String>)> {
    let tree = tree_override(session_id)?;
    let base = load_all()
        .get(session_id)
        .and_then(|entry| entry.get("base"))
        .and_then(|v| v.as_str())
        .map(str::to_string);
    Some((tree, base))
}

/// 记目的地的时候连「从哪条分支拉的」一起记（`None` = 不知道，告知里那半句就不说）。
pub fn set_tree_with_base(
    session_id: &str,
    tree: Option<&str>,
    base: Option<&str>,
) -> Result<(), String> {
    if !valid_key(session_id) {
        return Err("session_id is required".to_string());
    }
    let _guard = write_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut all = load_all();
    match tree.filter(|t| !t.trim().is_empty()) {
        Some(tree) => {
            let entry = all
                .entry(session_id.to_string())
                .or_insert_with(|| serde_json::json!({}));
            if let Some(map) = entry.as_object_mut() {
                map.insert("tree".to_string(), serde_json::json!(tree));
                match base.filter(|b| !b.trim().is_empty()) {
                    Some(base) => {
                        map.insert("base".to_string(), serde_json::json!(base));
                    }
                    None => {
                        map.remove("base");
                    }
                }
            }
        }
        None => {
            if let Some(entry) = all.get_mut(session_id) {
                if let Some(map) = entry.as_object_mut() {
                    map.remove("tree");
                    map.remove("base");
                }
            }
            if all
                .get(session_id)
                .is_some_and(|entry| entry.as_object().is_some_and(|map| map.is_empty()))
            {
                all.remove(session_id);
            }
        }
    }
    save_all(&all)
}

/// 建树的时候记一笔「这棵树从哪条分支拉的」（按树的名字记在会话自己的条目里——「进入」的时候
/// 告知话术要说，而 pi 的会话头只记 cwd、树本身又没有登记表）。名字是建树时定的那一个
/// （`wt-<短号>-<名字>` 的全名）。
pub fn set_tree_base(session_id: &str, tree_name: &str, base: &str) -> Result<(), String> {
    if !valid_key(session_id) {
        return Err("session_id is required".to_string());
    }
    let _guard = write_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut all = load_all();
    let entry = all
        .entry(session_id.to_string())
        .or_insert_with(|| serde_json::json!({}));
    if let Some(map) = entry.as_object_mut() {
        let bases = map
            .entry("bases".to_string())
            .or_insert_with(|| serde_json::json!({}));
        if let Some(bases) = bases.as_object_mut() {
            bases.insert(tree_name.to_string(), serde_json::json!(base));
        }
    }
    save_all(&all)
}

/// 问「这棵树（按建树时的名字）从哪条分支拉的」——没记过 → `None`。
pub fn tree_base_of(session_id: &str, tree_name: &str) -> Option<String> {
    if tree_name.is_empty() {
        return None;
    }
    load_all()
        .get(session_id)?
        .get("bases")?
        .get(tree_name)?
        .as_str()
        .map(str::to_string)
}

/// 把目的地指向这棵树（路径键比对：斜杠、大小写不算差别）的条目清掉——树被清理 / 删掉时调。
/// 那棵树的「从哪拉的」记录（bases，按树名记）一并清：树都没了，记着也没人问。
pub fn forget_tree(worktree_path: &str) {
    let name = crate::git_worktree::tree_name_of(worktree_path).map(str::to_string);
    let _guard = write_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut all = load_all();
    let mut dirty = false;
    for (_, entry) in all.iter_mut() {
        let Some(map) = entry.as_object_mut() else {
            continue;
        };
        if map
            .get("tree")
            .and_then(|v| v.as_str())
            .is_some_and(|recorded| crate::git_worktree::same_path(recorded, worktree_path))
        {
            map.remove("tree");
            // 「从哪拉的」和目的地是一对：树没了它也没人问。
            map.remove("base");
            dirty = true;
        }
        if let Some(name) = name.as_deref() {
            if let Some(bases) = map.get_mut("bases").and_then(|v| v.as_object_mut()) {
                dirty |= bases.remove(name).is_some();
            }
        }
        // 只剩空壳的条目收掉。
        if map.is_empty() {
            dirty = true;
        }
    }
    if dirty {
        all.retain(|_, entry| !entry.as_object().is_some_and(|map| map.is_empty()));
        let _ = save_all(&all);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试隔离（与 session_models 同模式）：持进程级 env 锁 + JISHU_HUB_HOME 指到一次性临时目录。
    struct Isolated {
        _dir: tempfile::TempDir,
        prev: Option<std::ffi::OsString>,
        _lock: std::sync::MutexGuard<'static, ()>,
    }

    impl Isolated {
        fn new() -> Self {
            let lock = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
            let dir = tempfile::tempdir().unwrap();
            let prev = std::env::var_os("JISHU_HUB_HOME");
            std::env::set_var("JISHU_HUB_HOME", dir.path());
            Isolated {
                _dir: dir,
                prev,
                _lock: lock,
            }
        }
    }

    impl Drop for Isolated {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => std::env::set_var("JISHU_HUB_HOME", v),
                None => std::env::remove_var("JISHU_HUB_HOME"),
            }
        }
    }

    #[test]
    fn mode_roundtrip_and_rename() {
        let _home = Isolated::new();
        assert!(!mode_on("s1"));
        assert!(!mode_on(""), "空号永远算没开");
        set_mode("s1", true).unwrap();
        assert!(mode_on("s1"));
        assert!(!mode_on("s2"), "只记这一个会话");
        // 临时号换真实号：整条跟着走。
        set_mode("pending-7", true).unwrap();
        rename_session("pending-7", "real-1");
        assert!(!mode_on("pending-7"));
        assert!(mode_on("real-1"));
        // 关模式连目的地一起清。
        set_tree_with_base("real-1", Some("D:/does-not-exist"), None).unwrap();
        set_mode("real-1", false).unwrap();
        assert!(!mode_on("real-1"));
        assert_eq!(tree_override("real-1"), None);
    }

    #[test]
    fn armed_next_is_per_agent_project_and_one_shot() {
        let _home = Isolated::new();
        assert!(!next_session_armed("jishu-self", "D:/work/app"));
        arm_next_session("jishu-self", "D:/work/app");
        // 同一个项目（斜杠、大小写不算差别）看得见；别的项目、别的智能体看不见。
        assert!(next_session_armed("jishu-self", "d:\\work\\app"));
        assert!(!next_session_armed("jishu-self", "D:/work/other"));
        assert!(!next_session_armed("claude", "D:/work/app"));
        // 取走一次性；拨回去即撤。
        assert!(take_next_session_armed("jishu-self", "D:/work/app"));
        assert!(!next_session_armed("jishu-self", "D:/work/app"));
        arm_next_session("jishu-self", "D:/work/app");
        disarm_next_session("jishu-self", "D:/work/app");
        assert!(!take_next_session_armed("jishu-self", "D:/work/app"));
    }

    #[test]
    fn base_travels_with_the_tree_and_forgotten_with_it() {
        let _home = Isolated::new();
        let dir = tempfile::tempdir().unwrap();
        let tree = dir.path().join("wt-a");
        std::fs::create_dir_all(&tree).unwrap();
        set_mode("s1", true).unwrap();
        set_tree_with_base("s1", Some(tree.to_str().unwrap()), Some("main")).unwrap();
        assert_eq!(
            tree_with_base("s1").map(|(path, base)| (path, base)),
            Some((tree.to_string_lossy().to_string(), Some("main".to_string())))
        );
        // 换树：base 跟着换（不知道就 None）。
        let tree2 = dir.path().join("wt-b");
        std::fs::create_dir_all(&tree2).unwrap();
        set_tree_with_base("s1", Some(tree2.to_str().unwrap()), None).unwrap();
        assert_eq!(
            tree_with_base("s1"),
            Some((tree2.to_string_lossy().to_string(), None))
        );
        // 树没了（被收掉）：目的地和 base 一起失效。
        std::fs::remove_dir_all(&tree2).unwrap();
        assert_eq!(tree_with_base("s1"), None);
        // forget_tree 连 base 一起清。
        std::fs::create_dir_all(&tree).unwrap();
        set_tree_with_base("s1", Some(tree.to_str().unwrap()), Some("main")).unwrap();
        forget_tree(&tree.to_string_lossy());
        assert!(!load_all()
            .get("s1")
            .is_some_and(|entry| entry.get("base").is_some()));
    }

    #[test]
    fn tree_override_only_answers_for_existing_directories() {
        let _home = Isolated::new();
        let dir = tempfile::tempdir().unwrap();
        let tree = dir.path().join("wt-a");
        std::fs::create_dir_all(&tree).unwrap();
        set_mode("s1", true).unwrap();
        set_tree_with_base("s1", Some(tree.to_str().unwrap()), None).unwrap();
        assert_eq!(
            tree_override("s1").as_deref().map(|p| p.replace('\\', "/")),
            Some(tree.to_string_lossy().replace('\\', "/"))
        );
        // 目录没了（树被收掉）：不再当目的地。
        std::fs::remove_dir_all(&tree).unwrap();
        assert_eq!(tree_override("s1"), None);
        // forget_tree 清路径对得上的条目（大小写、斜杠不算差别）。
        set_tree_with_base("s1", Some(dir.path().join("wt-b").to_str().unwrap()), None).unwrap();
        std::fs::create_dir_all(dir.path().join("wt-b")).unwrap();
        let recorded = tree_override("s1").unwrap();
        let flipped = if cfg!(windows) {
            recorded
                .chars()
                .next()
                .map(|c| c.to_ascii_uppercase())
                .map(|c| c.to_string())
                .unwrap_or_default()
                + &recorded[1..]
        } else {
            recorded.clone()
        };
        forget_tree(&flipped.replace('/', "\\"));
        assert_eq!(tree_override("s1"), None);
    }
}
