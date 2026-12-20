//! v0.10.1 需求2：会话级 git 工作树在 pi 这一头（[`WorktreeSessionAdapter`] 的落点）。
//!
//! pi 的会话记录里，会话头（文件首行）记着这个会话的工作目录（`cwd`），每次拉起都照它跑——进程的
//! 工作目录只是「记录里没有」时的默认值（`SessionManager.open`）。所以：
//! - 这个会话在不在工作树里跑：问会话头；从它分叉出来的会话记的是同一个目录，一样算；
//! - 让会话回主目录：改会话头的这一个字段（先叫引擎退出，见角色说明）；
//! - 会话文件照旧放在**项目**的会话目录下：进程在工作树里跑的时候用 `--session-dir` 指过去
//!   （`JishuSelfAgent::worktree_command`）。不指的话 pi 按工作目录另开一个目录，这条会话就从
//!   项目的列表里消失了。
//!
//! 只认 hub 建的那一种工作树（`crate::git_worktree::is_managed_path`）：用户自己在别处建的工作树里
//! 跑出来的会话，在 hub 眼里是另一个项目，不碰。
//!
//! 改会话头只动首行里的 `cwd` 一个字段，后面每一行原样照抄（字节不动）；改之前留一份原样的备份。
//! 测试一律在临时目录里做（`*_in_*` 只吃传进来的目录，不问 home）。

use std::fs;
use std::path::Path;

use crate::agent::{WorktreeSession, WorktreeSessionAdapter};

/// 这条会话的记录里记的工作目录在 hub 建的工作树里 → 报出来。只读这一个会话的文件，不把整个
/// 项目的会话都读一遍（发送入口每次发消息都问）。`agent_dir`：pi 的 agent 目录（`paths::agent_dir`）。
pub(crate) fn session_worktree_in_root(
    agent_dir: &Path,
    session_id: &str,
) -> Option<WorktreeSession> {
    let path = super::pi_session::find_pi_session_file_in_agent_dir(agent_dir, session_id)?;
    worktree_session_of_file(&path)
}

fn worktree_session_of_file(path: &Path) -> Option<WorktreeSession> {
    let (id, cwd) = super::pi_session::read_session_header(path)?;
    crate::git_worktree::is_managed_path(Path::new(&cwd)).then(|| WorktreeSession {
        session_id: id,
        worktree_path: cwd,
    })
}

/// 这个项目的会话目录里，所有在工作树里跑的会话（按会话号排）。目录不存在 / 读不了 → 空。
pub(crate) fn sessions_in_worktrees_in_dir(session_dir: &Path) -> Vec<WorktreeSession> {
    let Ok(entries) = fs::read_dir(session_dir) else {
        return Vec::new();
    };
    let mut found: Vec<WorktreeSession> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "jsonl"))
        .filter_map(|path| worktree_session_of_file(&path))
        .collect();
    found.sort_by(|a, b| a.session_id.cmp(&b.session_id));
    found
}

/// 会话文件的整份备份（改会话头前留的原样一份）。改写成功后就该清掉、删会话时也跟着删
/// （评审 C3 / P2-3：备份是改写这一下的保险，成功了使命就完了；留着它，用户删掉的对话
/// 在磁盘上永远还有一份）。会话删除那一头（`pi_session::delete_pi_session_in_dir`）也按这个名字收。
pub(super) fn backup_path(session_file: &Path) -> std::path::PathBuf {
    std::path::PathBuf::from(format!("{}.worktree-bak", session_file.display()))
}

/// 会话文件的头一行和它后面的全部内容（后一段从换行符开始，原样保留）。
fn split_header(content: &str) -> Option<(&str, &str)> {
    let newline = content.find('\n')?;
    Some(content.split_at(newline))
}

/// 把会话头里记的工作目录改成 `cwd`（会话离开工作树、回到主目录）。只有首行变，而且只变 `cwd`
/// 一个字段；第一行不是会话头、或者读不出来，就什么都不改。
/// 调用方负责先叫这个会话的引擎退出（引擎还在写这份文件的时候不能改），写之前过
/// `paths::assert_write_stays_in_test_home`。
pub(crate) fn retarget_session_cwd(session_file: &Path, cwd: &str) -> Result<(), String> {
    let content = fs::read_to_string(session_file)
        .map_err(|e| format!("读不了会话记录（{}）：{e}", session_file.display()))?;
    let (header, rest) =
        split_header(&content).ok_or_else(|| "会话记录的第一行不是会话头，没有改动".to_string())?;
    let mut value: serde_json::Value = serde_json::from_str(header.trim_end_matches('\r'))
        .map_err(|_| "会话记录的会话头读不出来，没有改动".to_string())?;
    let is_session_header = value.get("type").and_then(|kind| kind.as_str()) == Some("session");
    if !is_session_header {
        return Err("会话记录的第一行不是会话头，没有改动".to_string());
    }
    let Some(object) = value.as_object_mut() else {
        return Err("会话记录的会话头读不出来，没有改动".to_string());
    };
    object.insert(
        "cwd".to_string(),
        serde_json::Value::String(cwd.to_string()),
    );

    // 原样留一份（覆盖式单份），万一改坏了有地方恢复
    let backup = backup_path(session_file);
    fs::copy(session_file, &backup).map_err(|e| format!("备份会话记录失败：{e}"))?;
    crate::util::atomic_write(session_file, format!("{value}{rest}").as_bytes())
        .map_err(|e| format!("改写会话记录失败：{e}"))?;
    // 改写成功了，备份的使命就完了：跟着会话文件清掉（评审 C3 / P2-3）。
    // 失败的会话文件已经换好了，备份删不掉只算没清干净，不算改写失败。
    let _ = fs::remove_file(&backup);
    Ok(())
}

/// 这个项目的会话目录。按 `paths::home` 取（不从别处直接问系统）——测试换上临时 home 时跟着走，
/// 用例里读写会话记录才不会落到用户真实的目录。
fn sessions_dir_for(project_path: &str) -> Option<std::path::PathBuf> {
    let home = super::paths::home().ok()?;
    Some(super::pi_session::pi_session_dir_for_home(
        &home,
        project_path,
    ))
}

impl WorktreeSessionAdapter for super::JishuSelfAgent {
    fn session_worktree(&self, session_id: &str, _project_path: &str) -> Option<WorktreeSession> {
        let agent_dir = super::paths::agent_dir().ok()?;
        session_worktree_in_root(&agent_dir, session_id)
    }

    fn sessions_in_worktrees(&self, project_path: &str) -> Vec<WorktreeSession> {
        sessions_dir_for(project_path)
            .map(|dir| sessions_in_worktrees_in_dir(&dir))
            .unwrap_or_default()
    }

    fn release_worktree_session(
        &self,
        session: &WorktreeSession,
        project_path: &str,
    ) -> Result<(), String> {
        let agent_dir = super::paths::agent_dir().map_err(|e| e.to_string())?;
        let file =
            super::pi_session::find_pi_session_file_in_agent_dir(&agent_dir, &session.session_id)
                .ok_or_else(|| format!("找不到会话 {} 的记录", session.session_id))?;
        // 按 home 定位的写入点：测试换上了临时 home 时，要写的路径必须落在它里面。
        super::paths::assert_write_stays_in_test_home(&file);
        retarget_session_cwd(&file, project_path)
    }

    /// v0.10.2 需求16「进入」：会话头的工作目录改成那棵树——pi 每次拉起都照会话头跑，改了它，
    /// 下一回合（重拉起来的进程）就在树里。和回到主目录同一个写法（`retarget_session_cwd`）。
    fn enter_worktree_session(
        &self,
        session_id: &str,
        worktree_path: &str,
        _project_path: &str,
    ) -> Result<(), String> {
        let agent_dir = super::paths::agent_dir().map_err(|e| e.to_string())?;
        let file = super::pi_session::find_pi_session_file_in_agent_dir(&agent_dir, session_id)
            .ok_or_else(|| format!("找不到会话 {session_id} 的记录"))?;
        super::paths::assert_write_stays_in_test_home(&file);
        if !crate::git_worktree::is_managed_path(Path::new(worktree_path)) {
            return Err(format!("这个路径（{worktree_path}）不是 hub 建的工作树。"));
        }
        retarget_session_cwd(&file, worktree_path)
    }

    fn worktree_command(
        &self,
        mut command: crate::agent::AcpCommandSpec,
        project_path: &str,
        _worktree_path: &str,
    ) -> crate::agent::AcpCommandSpec {
        // 会话记录照旧放在项目的会话目录下。目录取不到就不加这一段——那种情况下 pi 会按工作目录
        // 另开一个目录，会话仍在，只是归到了别处；比因为建不出路径而起不了进程强。
        if let Some(dir) = sessions_dir_for(project_path) {
            command.args.push("--session-dir".to_string());
            command.args.push(dir.to_string_lossy().to_string());
        }
        command
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::jishu_self::{paths, JishuSelfAgent};
    // 角色访问器是 `TransportAdapter` 上的方法：测试里直接调它，要把 trait 引进来
    use crate::agent::traits::TransportAdapter as _;

    fn write(path: &Path, content: &str) {
        fs::write(path, content).expect("write session");
    }

    /// 一个临时的会话目录，里面三条会话：一条在主目录、一条在工作树甲、一条（从它分叉出来的）
    /// 也在工作树甲，还有一条在工作树乙；外加一份不是会话的东西。
    fn session_dir() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        let main = r#"{"type":"session","version":3,"id":"sess-main","timestamp":"2026-12-09T00:00:00.000Z","cwd":"D:\\work\\app"}"#;
        let in_a = r#"{"type":"session","version":3,"id":"sess-a","timestamp":"2026-12-09T00:00:01.000Z","cwd":"D:\\work\\app\\.jishu-hub\\worktrees\\wt-a"}"#;
        let in_a_fork = r#"{"type":"session","version":3,"id":"sess-fork","timestamp":"2026-12-09T00:00:02.000Z","cwd":"D:\\work\\app\\.jishu-hub\\worktrees\\wt-a"}"#;
        let in_b = r#"{"type":"session","version":3,"id":"sess-b","timestamp":"2026-12-09T00:00:03.000Z","cwd":"D:\\work\\app\\.jishu-hub\\worktrees\\wt-b"}"#;
        let body = r#"{"type":"message","id":"m1","parentId":null,"timestamp":"2026-12-09T00:00:05.000Z","cwd":"D:\\work\\app\\.jishu-hub\\worktrees\\wt-a","message":{"role":"user","content":[{"type":"text","text":"你好，\"引号\"和\\反斜杠都在"}]}}
{"type":"message_end","id":"m1","timestamp":"2026-12-09T00:00:06.000Z"}
"#;
        write(
            &dir.path().join("2026-12-09T00-00-00-000Z_sess-main.jsonl"),
            &format!("{main}\n{body}"),
        );
        write(
            &dir.path().join("2026-12-09T00-00-01-000Z_sess-a.jsonl"),
            &format!("{in_a}\n{body}"),
        );
        write(
            &dir.path().join("2026-12-09T00-00-02-000Z_sess-fork.jsonl"),
            &format!("{in_a_fork}\n{body}"),
        );
        write(
            &dir.path().join("2026-12-09T00-00-03-000Z_sess-b.jsonl"),
            &format!("{in_b}\n{body}"),
        );
        // 不是会话文件的东西（交互旁车）：不读
        write(
            &dir.path()
                .join("2026-12-09T00-00-01-000Z_sess-a.jishu-interactions"),
            "[]",
        );
        dir
    }

    fn record(id: &str, worktree: &str) -> WorktreeSession {
        WorktreeSession {
            session_id: id.to_string(),
            worktree_path: worktree.to_string(),
        }
    }

    const WT_A: &str = r"D:\work\app\.jishu-hub\worktrees\wt-a";
    const WT_B: &str = r"D:\work\app\.jishu-hub\worktrees\wt-b";

    #[test]
    fn worktree_sessions_in_a_project_directory_are_listed_and_sorted() {
        let dir = session_dir();
        assert_eq!(
            sessions_in_worktrees_in_dir(dir.path()),
            vec![
                record("sess-a", WT_A),
                record("sess-b", WT_B),
                record("sess-fork", WT_A)
            ]
        );
        // 目录不存在：空，不报错
        assert!(sessions_in_worktrees_in_dir(&dir.path().join("nowhere")).is_empty());
    }

    /// B01-CU-5：老会话（记录里记的是项目目录）→ 不在工作树里，当作在主目录跑。在工作树里的那些
    /// 才报；临时会话号没有记录，也不报。
    #[test]
    fn only_sessions_whose_record_points_into_a_hub_worktree_are_reported() {
        let agent_dir = tempfile::tempdir().expect("tempdir");
        let sessions = agent_dir.path().join("sessions");
        fs::create_dir_all(&sessions).expect("mkdir");
        let _project_dir = session_dir();
        let project_dir = _project_dir.path();
        // 把临时的会话目录摆成 pi 的样子：<agent>/sessions/<项目编码>/
        let encoded = sessions.join("--D-work-app--");
        for entry in fs::read_dir(project_dir).expect("read").flatten() {
            let target = encoded.join(entry.file_name());
            fs::create_dir_all(&encoded).expect("mkdir");
            fs::copy(entry.path(), target).expect("copy");
        }

        assert_eq!(
            session_worktree_in_root(agent_dir.path(), "sess-a"),
            Some(record("sess-a", WT_A))
        );
        assert_eq!(
            session_worktree_in_root(agent_dir.path(), "sess-fork"),
            Some(record("sess-fork", WT_A))
        );
        // 老会话：记录里的工作目录是项目目录
        assert_eq!(
            session_worktree_in_root(agent_dir.path(), "sess-main"),
            None
        );
        // 还没落盘的新会话 / 不存在的会话
        assert_eq!(
            session_worktree_in_root(agent_dir.path(), "pending-1234"),
            None
        );
        assert_eq!(session_worktree_in_root(agent_dir.path(), "nope"), None);
    }

    /// 用户自己在别处建的工作树里跑出来的会话：不是 hub 建的那一种，不算。
    #[test]
    fn sessions_in_user_made_worktrees_are_left_alone() {
        let dir = tempfile::tempdir().expect("tempdir");
        write(
            &dir.path().join("2026-12-09T00-00-09-000Z_sess-user.jsonl"),
            "{\"type\":\"session\",\"id\":\"sess-user\",\"cwd\":\"D:\\\\work\\\\app-wt\"}\n{\"type\":\"message\",\"id\":\"m\"}\n",
        );
        assert!(sessions_in_worktrees_in_dir(dir.path()).is_empty());
    }

    /// v0.10.2 需求16「进入」的后半程：会话头的工作目录改成那棵树（pi 每次拉起都照会话头跑，
    /// 改了它，下一回合重拉起来的进程就在树里）；只动首行的 cwd，后面一字不动。不是 hub 建的
    /// 那种路径 → 拒绝、文件一字不动。
    #[test]
    fn entering_rewrites_the_header_cwd_to_the_tree() {
        let _home = paths::use_temp_home_for_test();
        let agent = JishuSelfAgent::new();
        let role = agent.as_worktree_sessions().expect("pi 通道有这个角色");
        let project = r"D:\work\app";
        let dir = sessions_dir_for(project).expect("session dir");
        std::fs::create_dir_all(&dir).expect("mkdir");
        let file = dir.join("2026-12-20T00-00-01-000Z_sess-e.jsonl");
        let header =
            serde_json::json!({ "type": "session", "id": "sess-e", "cwd": project }).to_string();
        write(
            &file,
            &format!("{header}\n{{\"type\":\"message\",\"id\":\"m\"}}\n"),
        );
        let body_before = std::fs::read_to_string(&file)
            .expect("read")
            .split_once('\n')
            .expect("two lines")
            .1
            .to_string();

        let tree = WT_A;
        role.enter_worktree_session("sess-e", tree, project)
            .expect("enter");
        let after = std::fs::read_to_string(&file).expect("read back");
        let (head, body_after) = after.split_once('\n').expect("two lines");
        assert_eq!(body_after, body_before, "首行之后必须一字不动");
        let value: serde_json::Value = serde_json::from_str(head).expect("header is json");
        assert_eq!(value.get("cwd").and_then(|v| v.as_str()), Some(tree));
        // 记录从此说它在树里。
        assert_eq!(
            role.session_worktree("sess-e", project),
            Some(record("sess-e", WT_A))
        );
        // 再换回主目录，还是同一个写法（release 已有用例，这里只确认来回换不坏）。
        role.release_worktree_session(&record("sess-e", WT_A), project)
            .expect("release");
        assert_eq!(role.session_worktree("sess-e", project), None);
        // 不是 hub 建的那种路径：拒绝，文件一字不动。
        let err = role
            .enter_worktree_session("sess-e", r"D:\elsewhere\wt-x", project)
            .expect_err("不是 hub 建的工作树");
        assert!(err.contains("不是 hub 建的工作树"), "{err}");
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            format!("{header}\n{body_before}")
        );
    }

    /// 会话回到主目录：会话头的 `cwd` 改成项目目录，后面每一行一字不动；留了一份原样的备份。
    #[test]
    fn retarget_rewrites_only_the_header_cwd_and_keeps_the_rest() {
        let dir = session_dir();
        let file = dir.path().join("2026-12-09T00-00-01-000Z_sess-a.jsonl");
        let before = fs::read_to_string(&file).expect("read");
        let body_before = before.split_once('\n').expect("two lines").1.to_string();

        retarget_session_cwd(&file, r"D:\work\app").expect("retarget");

        let after = fs::read_to_string(&file).expect("read");
        let (header, body_after) = after.split_once('\n').expect("two lines");
        assert_eq!(body_after, body_before, "首行之后必须一字不动");
        let value: serde_json::Value = serde_json::from_str(header).expect("header is json");
        assert_eq!(
            value.get("cwd").and_then(|v| v.as_str()),
            Some(r"D:\work\app")
        );
        assert_eq!(value.get("id").and_then(|v| v.as_str()), Some("sess-a"));
        assert_eq!(value.get("type").and_then(|v| v.as_str()), Some("session"));
        assert_eq!(
            value.get("timestamp").and_then(|v| v.as_str()),
            Some("2026-12-09T00:00:01.000Z")
        );
        // 已经不在工作树里了
        assert_eq!(worktree_session_of_file(&file), None);
        assert_eq!(
            sessions_in_worktrees_in_dir(dir.path()),
            vec![record("sess-b", WT_B), record("sess-fork", WT_A)]
        );
        // C3（评审 P2-3）：改写成功之后备份跟着会话文件清掉——备份是改写这一下的保险，
        // 成功了使命就完了；留着它，用户删掉的对话在磁盘上永远还有一份
        assert!(!backup_path(&file).exists(), "改写成功后备份不该留着");
    }

    /// 第一行不是会话头、或者文件只有一行没有换行：什么都不改，报错。
    #[test]
    fn retarget_refuses_files_without_a_session_header() {
        let dir = tempfile::tempdir().expect("tempdir");
        let not_header = dir.path().join("a.jsonl");
        write(
            &not_header,
            "{\"type\":\"message\",\"id\":\"m\"}\n{\"type\":\"message\",\"id\":\"n\"}\n",
        );
        assert!(retarget_session_cwd(&not_header, "D:\\x").is_err());
        assert_eq!(
            fs::read_to_string(&not_header).unwrap(),
            "{\"type\":\"message\",\"id\":\"m\"}\n{\"type\":\"message\",\"id\":\"n\"}\n"
        );

        let single_line = dir.path().join("b.jsonl");
        write(
            &single_line,
            "{\"type\":\"session\",\"id\":\"s\",\"cwd\":\"D:\\\\y\"}",
        );
        assert!(retarget_session_cwd(&single_line, "D:\\x").is_err());
        assert_eq!(
            fs::read_to_string(&single_line).unwrap(),
            "{\"type\":\"session\",\"id\":\"s\",\"cwd\":\"D:\\\\y\"}"
        );
        assert!(
            !dir.path().join("b.jsonl.worktree-bak").exists(),
            "没改就不留备份"
        );
    }

    /// 会话头的写法不同（斜杠、大小写）也认得是同一个工作树。
    #[test]
    fn worktree_paths_are_compared_by_normalized_key() {
        assert!(
            crate::git_worktree::same_path(WT_A, "d:/work/app/.jishu-hub/worktrees/wt-a")
                || !cfg!(windows)
        );
        assert!(!crate::git_worktree::same_path(WT_A, WT_B));
    }

    /// 角色本身：进程改在工作树里跑之后，启动命令多一段 `--session-dir <项目的会话目录>`——会话记录
    /// 仍归在项目下；别的参数原样不动。（只拼路径，不读不写任何目录。）
    #[test]
    fn worktree_commands_keep_the_session_in_the_project_session_directory() {
        let home = paths::use_temp_home_for_test();
        let agent = JishuSelfAgent::new();
        let role = agent.as_worktree_sessions().expect("pi 通道有这个角色");
        let command = crate::agent::AcpCommandSpec {
            program: "node".to_string(),
            args: vec![
                "--mode".to_string(),
                "rpc".to_string(),
                "--session-id".to_string(),
                "s".to_string(),
            ],
            envs: vec![("A".to_string(), "1".to_string())],
        };
        let out = role.worktree_command(
            command,
            r"D:\work\app",
            r"D:\work\app\.jishu-hub\worktrees\wt-a",
        );
        assert_eq!(out.program, "node");
        assert_eq!(out.envs, vec![("A".to_string(), "1".to_string())]);
        assert_eq!(out.args[..4], ["--mode", "rpc", "--session-id", "s"]);
        assert_eq!(out.args[4], "--session-dir");
        // 目录是按 home 拼出来的项目会话目录（pi 自己的编码：盘符的冒号也换成「-」），不是工作树的
        let dir = std::path::PathBuf::from(&out.args[5]);
        assert!(
            dir.starts_with(home.path()),
            "要按（测试的）home 取：{}",
            dir.display()
        );
        let encoded = crate::agent::jishu_self::pi_session::pi_encode_cwd(std::path::Path::new(
            r"D:\work\app",
        ));
        assert_eq!(
            dir.file_name().and_then(|name| name.to_str()),
            Some(encoded.as_str()),
            "{}",
            dir.display()
        );
        assert_eq!(
            dir.parent()
                .and_then(Path::file_name)
                .and_then(|name| name.to_str()),
            Some("sessions")
        );
        assert!(
            crate::git_worktree::role_of(&crate::agent::AgentRegistry::new(), "jishu-self")
                .is_some()
        );
    }

    /// 经角色问「这个会话在不在工作树里」：读的是临时 home 下的会话记录（不碰用户的目录）。
    #[test]
    fn the_role_reads_the_session_record_under_the_test_home() {
        let home = paths::use_temp_home_for_test();
        let agent = JishuSelfAgent::new();
        let role = agent.as_worktree_sessions().expect("pi 通道有这个角色");
        let project = r"D:\work\app";
        assert_eq!(role.session_worktree("sess-a", project), None);
        assert!(role.sessions_in_worktrees(project).is_empty());

        let dir = sessions_dir_for(project).expect("session dir");
        assert!(dir.starts_with(home.path()), "会话目录要落在临时 home 里");
        std::fs::create_dir_all(&dir).expect("mkdir");
        let file = dir.join("2026-12-09T00-00-01-000Z_sess-a.jsonl");
        // 会话头用 serde_json 拼：路径里的反斜杠在 JSON 里要转义，手拼会拼出读不出来的头
        let header =
            serde_json::json!({ "type": "session", "id": "sess-a", "cwd": WT_A }).to_string();
        write(
            &file,
            &format!("{header}\n{{\"type\":\"message\",\"id\":\"m\"}}\n"),
        );
        assert_eq!(
            role.session_worktree("sess-a", project),
            Some(record("sess-a", WT_A))
        );
        assert_eq!(
            role.sessions_in_worktrees(project),
            vec![record("sess-a", WT_A)]
        );

        // 回到主目录：记录里的工作目录改成项目目录；改写成功，备份（C3）跟着清掉
        role.release_worktree_session(&record("sess-a", WT_A), project)
            .expect("release");
        assert_eq!(role.session_worktree("sess-a", project), None);
        assert!(
            !file
                .with_file_name("2026-12-09T00-00-01-000Z_sess-a.jsonl.worktree-bak")
                .is_file(),
            "改写成功后备份不该留着"
        );
    }
}
