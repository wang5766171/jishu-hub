//! 分层记忆文件仓的单测。v0.10.0 自 memory_files.rs 按职责拆分时**纯移动**而来
//! （DEVELOP_READ §14.3）：用例、夹具与断言未改，只去掉了原来包在外面的
//! `mod tests { … }` 一层（本文件本身就是 tests 模块，`super` 即 memory_files）。
//! 导入导出的单测在 import_export.rs 里。

use super::lock::{LayerLock, FAIL_NEXT_OVERVIEW_WRITE, LOCK_FILE, LOCK_STALE};
use super::overview::parse_overview;
use super::*;
use std::sync::MutexGuard;
use std::time::{Duration, Instant, SystemTime};

/// 测试隔离（与 session_models 同模式）：持进程级 env 锁 + 把 JISHU_HUB_HOME
/// 指到一次性临时目录；guard 析构时恢复原值，不把失效路径漏给别的测试。
/// 字段顺序即析构顺序：先删临时目录、再恢复环境变量、最后才放锁。
struct HubHome {
    _dir: tempfile::TempDir,
    prev: Option<std::ffi::OsString>,
    _lock: MutexGuard<'static, ()>,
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
}

impl Drop for HubHome {
    fn drop(&mut self) {
        match &self.prev {
            Some(v) => std::env::set_var("JISHU_HUB_HOME", v),
            None => std::env::remove_var("JISHU_HUB_HOME"),
        }
    }
}

/// 让下一次「写概览」失败（见 PairTx::commit 的测试注入点）。
fn fail_next_overview_write() {
    FAIL_NEXT_OVERVIEW_WRITE.with(|flag| flag.set(true));
}

/// 项目层不需要 hub_home：每个测试各用一个临时目录当项目根，互不串扰。
fn layer() -> (tempfile::TempDir, MemoryLayer) {
    let dir = tempfile::tempdir().unwrap();
    let layer = MemoryLayer::project(dir.path());
    (dir, layer)
}

fn req(file: &str, summary: &str, content: &str) -> AddRequest {
    AddRequest {
        file: file.into(),
        summary: summary.into(),
        tags: Vec::new(),
        content: content.into(),
        source: "manual".into(),
        origin_session_id: None,
        origin_message_id: None,
        force: false,
    }
}

fn overview_text(layer: &MemoryLayer) -> String {
    std::fs::read_to_string(layer.root().unwrap().join(OVERVIEW_FILE)).unwrap()
}

/// 概览表的数据行（跳过标题、空行、表头、分隔线），逐行 owned。
fn overview_rows(layer: &MemoryLayer) -> Vec<String> {
    overview_text(layer)
        .lines()
        .skip(4)
        .map(str::to_string)
        .collect()
}

// ── 概览表解析 / 渲染 ──

#[test]
fn overview_render_parse_roundtrip() {
    let rows = vec![
        Row {
            file: "用户画像.md".into(),
            summary: "独立开发者，偏好 Rust".into(),
            tags: vec!["偏好".into(), "技术".into()],
        },
        Row {
            file: "deploy.md".into(),
            summary: "含 | 竖线".into(),
            tags: Vec::new(),
        },
    ];
    let text = render_overview(&rows);
    assert!(text.starts_with("# 记忆概览\n\n| 文件 | 内容 | 标签 |\n| --- | --- | --- |\n"));
    let parsed = parse_overview(&text);
    assert_eq!(parsed.len(), 2);
    assert_eq!(parsed[0], rows[0]);
    // 单元格里的竖线被替换成全角，不破坏列；解析后不再是原始字符
    assert_eq!(parsed[1].file, "deploy.md");
    assert_eq!(parsed[1].summary, "含 ｜ 竖线");
    assert!(parsed[1].tags.is_empty());
}

#[test]
fn overview_parse_tolerates_messy_rows() {
    let text = "# 记忆概览\r\n\r\n| 文件 | 内容 | 标签 |\r\n|---|---|---|\r\n\
                |  a.md   |  摘要 A  |  甲 · 乙  |\r\n\
                b.md | 摘要 B\r\n\
                c.md\r\n\
                | d.md |   |   |\r\n\
                这是一句无关的散文\r\n\
                | e.md | 多一列 | 标签 | 多余 |\r\n";
    let rows = parse_overview(text);
    let files: Vec<&str> = rows.iter().map(|r| r.file.as_str()).collect();
    assert_eq!(files, ["a.md", "b.md", "c.md", "d.md", "e.md"]);
    assert_eq!(rows[0].summary, "摘要 A");
    assert_eq!(rows[0].tags, ["甲", "乙"]);
    assert_eq!(rows[1].summary, "摘要 B"); // 首尾无竖线
    assert!(rows[1].tags.is_empty());
    assert_eq!(rows[2].summary, ""); // 只有一个单元格
    assert_eq!(rows[3].summary, ""); // 空摘要
    assert_eq!(rows[4].summary, "多一列");
    assert_eq!(rows[4].tags, ["标签", "多余"]);
    // 只有表头（没有数据行）→ 空；标准表头文字单独出现也不算数据
    assert_eq!(parse_overview("| 文件 | 内容 | 标签 |\n").len(), 0);
    assert_eq!(
        parse_overview("| 文件 | 内容 | 标签 |\n| --- | --- | --- |\n").len(),
        0
    );
    // 缺列：只有文件 + 摘要
    assert_eq!(parse_overview("| x.md | 只有一列半").len(), 1);
    // 解析 → 渲染 → 再解析，结果稳定
    let again = parse_overview(&render_overview(&rows));
    assert_eq!(again.len(), rows.len());
    assert_eq!(again[0], rows[0]);
    assert_eq!(again[4].tags, rows[4].tags);
}

// ── 新增 ──

#[test]
fn add_appends_overview_row_at_end() {
    let (_dir, layer) = layer();
    add(&layer, &req("zeta.md", "先加的", "正文一")).unwrap();
    add(&layer, &req("alpha.md", "后加的", "正文二")).unwrap();
    add(&layer, &req("客户信息", "", "主要客户张总\n第二行")).unwrap();
    let rows = overview_rows(&layer);
    assert_eq!(
        rows,
        [
            "| zeta.md | 先加的 |  |",
            "| alpha.md | 后加的 |  |",
            "| 客户信息.md | 主要客户张总 |  |",
        ]
    );
    // list 按文件名排序（与概览行序无关）
    let names: Vec<String> = list(&layer).unwrap().into_iter().map(|e| e.file).collect();
    assert_eq!(names, ["alpha.md", "zeta.md", "客户信息.md"]);
    // 摘要留空 → 正文首个非空行
    assert_eq!(list(&layer).unwrap()[2].summary, "主要客户张总");
}

#[test]
fn add_writes_frontmatter_and_reads_back() {
    let (_dir, layer) = layer();
    let mut r = req("画像.md", "摘要", "  第一行\n\n第三行  ");
    r.tags = vec![" 偏好 ".into(), "偏好".into(), "".into()];
    r.source = "agent".into();
    r.origin_session_id = Some("s-1".into());
    r.origin_message_id = Some("s-1#7".into());
    let entry = add(&layer, &r).unwrap();
    assert_eq!(entry.tags, ["偏好"]); // 去空白、去重、去空
    assert!(entry.size_bytes > 0 && !entry.missing_file && !entry.missing_row);

    let raw = std::fs::read_to_string(layer.root().unwrap().join("画像.md")).unwrap();
    assert!(raw.starts_with("---\ntier: formal\nhit_count: 0\nscope: project\nsource: agent\n"));
    assert!(raw.contains("origin_session_id: s-1\norigin_message_id: s-1#7\n"));
    assert!(raw.contains("\n---\n\n第一行\n\n第三行\n"));
    assert!(!raw.contains("tags:"));

    let file = read(&layer, "画像.md").unwrap();
    assert_eq!(file.content, "第一行\n\n第三行");
    assert_eq!(file.entry.meta.source, "agent");
    assert_eq!(file.entry.meta.scope, "project");
    assert_eq!(file.entry.meta.origin_message_id.as_deref(), Some("s-1#7"));
    assert!(
        file.entry.meta.created_at > 0 && file.entry.meta.updated_at >= file.entry.meta.created_at
    );
}

#[test]
fn add_duplicate_rejected_then_force_updates_row() {
    let (_dir, layer) = layer();
    add(&layer, &req("a.md", "旧摘要", "旧正文")).unwrap();
    let err = add(&layer, &req("a.md", "新摘要", "新正文")).unwrap_err();
    assert!(err.starts_with("MEMO_EXISTS:"), "{err}");
    assert_eq!(read(&layer, "a.md").unwrap().content, "旧正文");

    let mut forced = req("A.MD", "新摘要", "新正文");
    forced.force = true;
    forced.tags = vec!["新标签".into()];
    let entry = add(&layer, &forced).unwrap();
    assert_eq!(entry.summary, "新摘要");
    assert_eq!(entry.file, "a.md"); // 大小写以磁盘为准
    let after = read(&layer, "a.md").unwrap();
    assert_eq!(after.content, "新正文");
    assert_eq!(after.entry.summary, "新摘要");
    assert_eq!(after.entry.tags, ["新标签"]);
    let rows = overview_rows(&layer);
    assert_eq!(rows, ["| a.md | 新摘要 | 新标签 |"]);
}

#[test]
fn add_same_origin_is_replay_even_with_force() {
    let (_dir, layer) = layer();
    let mut first = req("客户.md", "v1", "内容一");
    first.origin_message_id = Some("s#42".into());
    add(&layer, &first).unwrap();

    let mut replay = req("客户.md", "v1", "换个说法的同一偏好");
    replay.origin_message_id = Some(" s#42 ".into());
    replay.force = true;
    let err = add(&layer, &replay).unwrap_err();
    assert!(err.starts_with("MEMO_EXISTS:"), "{err}");
    assert_eq!(read(&layer, "客户.md").unwrap().content, "内容一"); // 没被重放冲掉

    // 同名、不同来源消息 + force → 放行（不是重放）
    let mut other = req("客户.md", "v2", "内容二");
    other.origin_message_id = Some("s#50".into());
    other.force = true;
    add(&layer, &other).unwrap();
    assert_eq!(read(&layer, "客户.md").unwrap().content, "内容二");

    // 同名、无来源消息 + force → 放行
    let mut manual = req("客户.md", "v3", "内容三");
    manual.force = true;
    add(&layer, &manual).unwrap();

    // 同来源消息、不同文件名 → 不算重放（判重键是「层 + 文件名 + 来源消息」）
    let mut elsewhere = req("另一主题.md", "v1", "内容一");
    elsewhere.origin_message_id = Some("s#42".into());
    assert!(add(&layer, &elsewhere).is_ok());
}

#[test]
fn add_rejects_blank_summary_and_content() {
    let (_dir, layer) = layer();
    let err = add(&layer, &req("a.md", "  ", "  \n ")).unwrap_err();
    assert!(err.contains("摘要不能为空"), "{err}");
    assert!(!layer.root().unwrap().join("a.md").exists());
}

// ── 原子性 ──

/// 让概览读不出来：把 overview.md 换成同名目录。此时事务在**读取阶段**就
/// 终止（走不到回滚），用来验证「读不出 → 写都不写」。
fn block_overview(layer: &MemoryLayer) {
    let root = layer.root().unwrap();
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join(OVERVIEW_FILE);
    if path.is_dir() {
        return;
    }
    let _ = std::fs::remove_file(&path);
    std::fs::create_dir(&path).unwrap();
}

#[test]
fn unreadable_overview_fails_loud_before_any_write() {
    let (_dir, layer) = layer();
    block_overview(&layer);
    let err = add(&layer, &req("新.md", "摘要", "正文")).unwrap_err();
    assert!(err.starts_with("MEMO_IO:"), "{err}");
    let root = layer.root().unwrap();
    assert!(!root.join("新.md").exists(), "读不出概览时一个字节都不写");
    assert!(root.join(OVERVIEW_FILE).is_dir(), "占位目录原样");
    assert!(!root.join(LOCK_FILE).exists(), "锁已释放");
}

#[test]
fn rollback_add_when_overview_write_fails() {
    let (_dir, layer) = layer();
    fail_next_overview_write();
    let err = add(&layer, &req("新.md", "摘要", "正文")).unwrap_err();
    assert!(err.starts_with("MEMO_IO:"), "{err}");
    assert!(err.contains("已回滚"), "{err}");
    let root = layer.root().unwrap();
    assert!(!root.join("新.md").exists(), "主题文件不得残留半态");
    assert!(
        !root.join(OVERVIEW_FILE).exists(),
        "原本没有的概览不被凭空造出来"
    );
    assert!(!root.join(LOCK_FILE).exists(), "锁已释放");
    assert!(list(&layer).unwrap().is_empty());
    assert_eq!(overview_body(&layer).unwrap(), "");

    // 已有概览时：概览内容保持写入前
    add(&layer, &req("a.md", "A", "一")).unwrap();
    let overview_before = std::fs::read(root.join(OVERVIEW_FILE)).unwrap();
    fail_next_overview_write();
    assert!(add(&layer, &req("新.md", "摘要", "正文")).is_err());
    assert!(!root.join("新.md").exists());
    assert_eq!(
        std::fs::read(root.join(OVERVIEW_FILE)).unwrap(),
        overview_before
    );
    // 注入只生效一次：之后的写入恢复正常
    add(&layer, &req("新.md", "摘要", "正文")).unwrap();
    assert_eq!(list(&layer).unwrap().len(), 2);
}

#[test]
fn rollback_force_overwrite_when_overview_write_fails() {
    let (_dir, layer) = layer();
    add(&layer, &req("a.md", "v1", "正文一")).unwrap();
    let before = std::fs::read(layer.root().unwrap().join("a.md")).unwrap();
    let overview_before = std::fs::read(layer.root().unwrap().join(OVERVIEW_FILE)).unwrap();
    fail_next_overview_write();
    let mut forced = req("a.md", "v2", "正文二");
    forced.force = true;
    let err = add(&layer, &forced).unwrap_err();
    assert!(
        err.starts_with("MEMO_IO:") && err.contains("已回滚"),
        "{err}"
    );
    let root = layer.root().unwrap();
    assert_eq!(std::fs::read(root.join("a.md")).unwrap(), before);
    assert_eq!(
        std::fs::read(root.join(OVERVIEW_FILE)).unwrap(),
        overview_before
    );
}

#[test]
fn rollback_update_rename_and_delete_when_overview_write_fails() {
    let (_dir, layer) = layer();
    add(&layer, &req("a.md", "摘要", "正文")).unwrap();
    let root = layer.root().unwrap();
    let original = std::fs::read(root.join("a.md")).unwrap();
    let original_overview = std::fs::read(root.join(OVERVIEW_FILE)).unwrap();
    let update_req = UpdateRequest {
        summary: Some("新摘要".into()),
        tags: None,
        content: Some("新正文".into()),
        new_file: Some("b.md".into()),
        source: None,
    };

    // 只改内容：概览写失败 → 正文恢复
    fail_next_overview_write();
    let err = update(
        &layer,
        "a.md",
        &UpdateRequest {
            summary: Some("新摘要".into()),
            tags: None,
            content: Some("新正文".into()),
            new_file: None,
            source: None,
        },
    )
    .unwrap_err();
    assert!(
        err.starts_with("MEMO_IO:") && err.contains("已回滚"),
        "{err}"
    );
    assert_eq!(std::fs::read(root.join("a.md")).unwrap(), original);

    // 改名 + 改正文：概览写失败 → 新文件不残留，旧文件原样
    fail_next_overview_write();
    let err = update(&layer, "a.md", &update_req).unwrap_err();
    assert!(
        err.starts_with("MEMO_IO:") && err.contains("已回滚"),
        "{err}"
    );
    assert!(!root.join("b.md").exists());
    assert_eq!(std::fs::read(root.join("a.md")).unwrap(), original);

    // 追加：单文件写，不涉及概览——照常成功
    append(&layer, "a.md", "补一段", "").unwrap();

    // 删除：概览写失败 → 文件恢复（恢复成删除前刚追加过的那份）
    let before_delete = std::fs::read(root.join("a.md")).unwrap();
    fail_next_overview_write();
    let err = delete(&layer, "a.md").unwrap_err();
    assert!(
        err.starts_with("MEMO_IO:") && err.contains("已回滚"),
        "{err}"
    );
    assert_eq!(std::fs::read(root.join("a.md")).unwrap(), before_delete);
    assert_eq!(
        std::fs::read(root.join(OVERVIEW_FILE)).unwrap(),
        original_overview
    );
    assert!(!root.join(LOCK_FILE).exists());

    // 回滚没留下坏状态：同一批操作随后照常成功
    update(&layer, "a.md", &update_req).unwrap();
    assert!(!root.join("a.md").exists() && root.join("b.md").is_file());
    assert_eq!(overview_rows(&layer), ["| b.md | 新摘要 |  |".to_string()]);
}

// ── 改名 / 删除 / 追加 ──

#[test]
fn rename_updates_row_in_place() {
    let (_dir, layer) = layer();
    add(&layer, &req("z.md", "Z", "一")).unwrap();
    add(&layer, &req("a.md", "A", "二")).unwrap();
    let mut tags = req("t.md", "T", "三");
    tags.tags = vec!["旧标签".into()];
    add(&layer, &tags).unwrap();
    std::fs::remove_file(layer.root().unwrap().join("t.md")).unwrap();

    let entry = update(
        &layer,
        "a.md",
        &UpdateRequest {
            summary: Some("A2".into()),
            tags: Some(vec!["x".into()]),
            content: None,
            new_file: Some("b.MD".into()),
            source: None,
        },
    )
    .unwrap();
    assert_eq!(entry.file, "b.md");
    assert_eq!(entry.summary, "A2");
    assert_eq!(entry.tags, ["x"]);
    let root = layer.root().unwrap();
    assert!(!root.join("a.md").exists() && root.join("b.md").is_file());
    // 行原位更新：仍在第二行，没挪到末尾
    let rows = overview_rows(&layer);
    assert_eq!(
        rows,
        [
            "| z.md | Z |  |",
            "| b.md | A2 | x |",
            "| t.md | T | 旧标签 |"
        ]
    );

    // 新名字撞上别的文件 → MEMO_EXISTS，原文件不动
    let clash = UpdateRequest {
        summary: None,
        tags: None,
        content: None,
        new_file: Some("z.md".into()),
        source: None,
    };
    let err = update(&layer, "b.md", &clash).unwrap_err();
    assert!(err.starts_with("MEMO_EXISTS:"), "{err}");
    assert!(root.join("b.md").is_file() && root.join("z.md").is_file());

    // 摘要清空 → 拒绝；内容清空 → 拒绝；文件不存在 → MEMO_NOT_FOUND
    let empty_summary = UpdateRequest {
        summary: Some("   ".into()),
        tags: None,
        content: None,
        new_file: None,
        source: None,
    };
    assert!(update(&layer, "b.md", &empty_summary)
        .unwrap_err()
        .contains("摘要不能为空"));
    let empty_content = UpdateRequest {
        summary: None,
        tags: None,
        content: Some("".into()),
        new_file: None,
        source: None,
    };
    assert!(update(&layer, "b.md", &empty_content)
        .unwrap_err()
        .contains("内容不能为空"));
    let noop = UpdateRequest {
        summary: None,
        tags: None,
        content: None,
        new_file: None,
        source: Some("cli".into()),
    };
    assert!(update(&layer, "nope.md", &noop)
        .unwrap_err()
        .starts_with("MEMO_NOT_FOUND:"));
    // 只改来源：其余字段原样
    let entry = update(&layer, "b.md", &noop).unwrap();
    assert_eq!(entry.meta.source, "cli");
    assert_eq!(entry.summary, "A2");
    assert_eq!(entry.tags, ["x"]);
}

#[test]
fn rename_takes_over_stale_row_of_new_name() {
    let (_dir, layer) = layer();
    add(&layer, &req("a.md", "A", "一")).unwrap();
    std::fs::write(
        layer.root().unwrap().join(OVERVIEW_FILE),
        "# 记忆概览\n\n| 文件 | 内容 | 标签 |\n| --- | --- | --- |\n| a.md | A |  |\n| b.md | 旧行 |  |\n",
    )
    .unwrap();
    update(
        &layer,
        "a.md",
        &UpdateRequest {
            summary: None,
            tags: None,
            content: None,
            new_file: Some("b.md".into()),
            source: None,
        },
    )
    .unwrap();
    let rows = overview_rows(&layer);
    assert_eq!(rows, ["| b.md | A |  |"]); // 失效行被原位接管，不留两行
    assert_eq!(list(&layer).unwrap().len(), 1);
}

#[test]
fn delete_removes_file_and_row() {
    let (_dir, layer) = layer();
    add(&layer, &req("a.md", "A", "一")).unwrap();
    add(&layer, &req("b.md", "B", "二")).unwrap();
    delete(&layer, "a.md").unwrap();
    let root = layer.root().unwrap();
    assert!(!root.join("a.md").exists() && root.join("b.md").is_file());
    let rows = overview_rows(&layer);
    assert_eq!(rows, ["| b.md | B |  |"]);
    assert!(list(&layer).unwrap().iter().all(|e| e.file == "b.md"));
    let err = delete(&layer, "a.md").unwrap_err();
    assert!(err.starts_with("MEMO_NOT_FOUND:"), "{err}");
    // 只剩失效行：delete 清行
    std::fs::remove_file(root.join("b.md")).unwrap();
    delete(&layer, "b.md").unwrap();
    assert_eq!(list(&layer).unwrap().len(), 0);
    assert!(overview_text(&layer).lines().count() == 4);
}

#[test]
fn append_adds_timestamped_section() {
    let (_dir, layer) = layer();
    add(&layer, &req("c.md", "C", "首段")).unwrap();
    let before = read(&layer, "c.md").unwrap();
    let entry = append(&layer, "c.md", "  张总换了新邮箱\n", "cli").unwrap();
    let after = read(&layer, "c.md").unwrap();
    let lines: Vec<&str> = after.content.lines().collect();
    assert_eq!(lines.len(), 4, "{}", after.content);
    assert_eq!(lines[0], "首段");
    assert_eq!(lines[1], "");
    assert!(lines[2].starts_with("## "), "{}", lines[2]);
    assert_eq!(
        lines[2].len(),
        "## ".len() + "YYYY-MM-DD HH:MM".len(),
        "{}",
        lines[2]
    );
    assert_eq!(lines[3], "张总换了新邮箱");
    assert!(after.entry.meta.updated_at >= before.entry.meta.updated_at);
    assert_eq!(after.entry.meta.created_at, before.entry.meta.created_at);
    assert_eq!(after.entry.summary, "C"); // 概览行不变
    assert_eq!(entry.file, "c.md");
    assert!(append(&layer, "nope.md", "x", "cli")
        .unwrap_err()
        .starts_with("MEMO_NOT_FOUND:"));
    assert!(append(&layer, "c.md", "   ", "cli")
        .unwrap_err()
        .contains("不能为空"));
}

// ── 检索 ──

#[test]
fn search_matches_name_summary_tags_body_case_insensitively() {
    let (_dir, layer) = layer();
    let mut customer = req("客户信息.md", "主要客户张总", "张总 138xxxx\n邮箱 a@b.c");
    customer.tags = vec!["事实".into(), "客户".into()];
    add(&layer, &customer).unwrap();
    add(
        &layer,
        &req("deploy.md", "发布", "NSIS 打包流程\n先跑 build 脚本"),
    )
    .unwrap();

    let files = |kw: &str| -> Vec<String> {
        search(&layer, kw)
            .unwrap()
            .into_iter()
            .map(|h| h.entry.file)
            .collect()
    };
    assert_eq!(files("张总"), ["客户信息.md"]); // 摘要 + 正文
    assert_eq!(files("客户"), ["客户信息.md"]); // 文件名 + 标签
    assert_eq!(files("nsis"), ["deploy.md"]); // 大小写不敏感
    assert_eq!(files("BUILD"), ["deploy.md"]); // 正文
    assert_eq!(files("DEPLOY"), ["deploy.md"]); // 文件名
    assert_eq!(files("没有这个词").len(), 0);

    let by_summary = search(&layer, "张总").unwrap().remove(0);
    assert_eq!(by_summary.snippet, "主要客户张总"); // 首个命中行（摘要行在正文之前）
    let by_body = search(&layer, "build").unwrap().remove(0);
    assert_eq!(by_body.snippet, "先跑 build 脚本");
    let by_name = search(&layer, "deploy").unwrap().remove(0);
    assert_eq!(by_name.snippet, "NSIS 打包流程"); // 只在文件名命中 → 正文首个非空行
    let by_tag = search(&layer, "事实").unwrap().remove(0);
    assert_eq!(by_tag.snippet, "张总 138xxxx"); // 只在标签命中 → 正文首个非空行
    assert!(search(&layer, "").unwrap_err().contains("关键词不能为空"));
    assert!(search(&layer, "   ")
        .unwrap_err()
        .contains("关键词不能为空"));
}

#[test]
fn search_snippet_is_trimmed_to_160_chars() {
    let (_dir, layer) = layer();
    let long = format!("{}尾部关键词", "字".repeat(200));
    add(&layer, &req("long.md", "长", &long)).unwrap();
    let hit = search(&layer, "尾部关键词").unwrap().remove(0);
    assert_eq!(hit.snippet.chars().count(), SNIPPET_CHARS);
    assert!(hit.snippet.starts_with("字字字"));
}

// ── 对账 ──

#[test]
fn check_auto_adds_rows_and_reports_stale_without_deleting() {
    let (_dir, layer) = layer();
    add(&layer, &req("a.md", "A", "一")).unwrap();
    let root = layer.root().unwrap();
    // 有文件无行：手写一个主题文件（无 frontmatter）
    std::fs::write(root.join("手写.md"), "\n\n  首行即摘要  \n第二行\n").unwrap();
    // 有行无文件
    let mut text = overview_text(&layer);
    text.push_str("| 失效.md | 有行无文件 |  |\n");
    std::fs::write(root.join(OVERVIEW_FILE), text).unwrap();

    let report = check(&layer).unwrap();
    assert_eq!(report.added_rows, ["手写.md"]);
    assert_eq!(report.stale_rows, ["失效.md"]);
    assert!(!report.ok);
    let rows = overview_rows(&layer);
    assert_eq!(
        rows,
        [
            "| a.md | A |  |",
            "| 失效.md | 有行无文件 |  |",
            "| 手写.md | 首行即摘要 |  |"
        ]
    );
    // 失效行还在：对账只报告，不删
    let stale = list(&layer)
        .unwrap()
        .into_iter()
        .find(|e| e.missing_file)
        .unwrap();
    assert_eq!(
        (stale.file.as_str(), stale.summary.as_str()),
        ("失效.md", "有行无文件")
    );
    assert!(overview_body(&layer)
        .unwrap()
        .lines()
        .all(|l| !l.contains("失效.md")));

    // 再对账一次：无变化 → 不写概览（mtime 不变）
    let before = std::fs::metadata(root.join(OVERVIEW_FILE))
        .unwrap()
        .modified()
        .unwrap();
    let again = check(&layer).unwrap();
    assert!(again.added_rows.is_empty() && !again.ok);
    let after = std::fs::metadata(root.join(OVERVIEW_FILE))
        .unwrap()
        .modified()
        .unwrap();
    assert_eq!(before, after);
}

#[test]
fn check_reports_ok_when_consistent() {
    let (_dir, populated) = layer();
    add(&populated, &req("a.md", "A", "一")).unwrap();
    let report = check(&populated).unwrap();
    assert!(report.ok && report.added_rows.is_empty() && report.stale_rows.is_empty());
    // 从未写过的层：目录都还没建 → 视为一致（取锁会顺手建出空目录，仅此而已）
    let (_empty, empty_layer) = layer();
    let report = check(&empty_layer).unwrap();
    assert!(report.ok && report.added_rows.is_empty());
    assert_eq!(
        std::fs::read_dir(empty_layer.root().unwrap())
            .unwrap()
            .count(),
        0
    );
}

// ── list 合并视图 ──

#[test]
fn list_merges_rows_files_and_frontmatter_defaults() {
    let (_dir, layer) = layer();
    let root = layer.root().unwrap();
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(
        root.join("画像.md"),
        "---\ntier: formal\nhit_count: 3\nscope: global\nsource: agent\norigin_message_id: s#1\ncreated_at: 11\nupdated_at: 22\ncustom: 保留我\n---\n\n正文甲\n",
    )
    .unwrap();
    std::fs::write(root.join("手写.md"), "手写记忆\n第二行").unwrap();
    std::fs::write(root.join("overview.md"), "# 记忆概览\n\n| 文件 | 内容 | 标签 |\n| --- | --- | --- |\n| 画像.md | 概览摘要 | a·b |\n| 失效.md | 有行无文件 |  |\n").unwrap();
    std::fs::write(root.join("instructions.md"), "指令正文").unwrap();
    std::fs::write(root.join("notes.txt"), "不是主题文件").unwrap();
    std::fs::create_dir(root.join("目录.md")).unwrap();

    let entries = list(&layer).unwrap();
    let names: Vec<&str> = entries.iter().map(|e| e.file.as_str()).collect();
    assert_eq!(names, ["失效.md", "手写.md", "画像.md"]); // 按文件名排序（失效行混排）
    let by_name = |n: &str| entries.iter().find(|e| e.file == n).unwrap().clone();
    let profile = by_name("画像.md");
    assert_eq!(profile.summary, "概览摘要");
    assert_eq!(profile.tags, ["a", "b"]);
    assert_eq!(profile.meta.hit_count, 3);
    assert_eq!(profile.meta.scope, "global");
    assert_eq!((profile.meta.created_at, profile.meta.updated_at), (11, 22));
    assert!(!profile.missing_file && !profile.missing_row);
    let hand = by_name("手写.md");
    assert!(hand.missing_row && !hand.missing_file);
    assert_eq!(hand.summary, "手写记忆"); // 无行 → 正文首行
    assert_eq!(
        (
            hand.meta.tier.as_str(),
            hand.meta.hit_count,
            hand.meta.scope.as_str()
        ),
        ("formal", 0, "project")
    );
    assert_eq!(hand.meta.source, "");
    assert!(hand.meta.created_at > 0); // 缺 created_at → 文件 mtime
    let stale = by_name("失效.md");
    assert!(stale.missing_file && !stale.missing_row);
    assert_eq!(stale.summary, "有行无文件");
    assert_eq!(stale.meta.scope, "project");
    assert_eq!(
        overview_body(&layer).unwrap(),
        "手写.md | 手写记忆\n画像.md | 概览摘要 | a·b"
    );
    // 重写不丢 agent 的扩展字段
    append(&layer, "画像.md", "补一段", "").unwrap();
    let raw = std::fs::read_to_string(root.join("画像.md")).unwrap();
    assert!(raw.contains("custom: 保留我"));
    assert!(raw.contains("source: agent")); // 已有创建通道不被 append 的空 source 覆盖
}

// ── 文件名约束 ──

#[test]
fn validate_file_name_normalizes_suffix_and_space() {
    assert_eq!(validate_file_name("画像").unwrap(), "画像.md");
    assert_eq!(validate_file_name("  画像.md  ").unwrap(), "画像.md");
    assert_eq!(validate_file_name("画像.MD").unwrap(), "画像.md");
    assert_eq!(validate_file_name("画像.md.md").unwrap(), "画像.md");
    assert_eq!(validate_file_name("画像.MD.md").unwrap(), "画像.md");
    assert_eq!(validate_file_name("a.b.md").unwrap(), "a.b.md");
    assert_eq!(validate_file_name("md").unwrap(), "md.md");
}

#[test]
fn validate_file_name_rejects_bad_names() {
    let bad = [
        "",
        "   ",
        ".md",
        "overview.md",
        "OVERVIEW.md",
        "instructions.md",
        "Instructions.MD",
        "a/b.md",
        "a\\b.md",
        "a:b.md",
        "a*b.md",
        "a?b.md",
        "a\"b.md",
        "a<b.md",
        "a>b.md",
        "a|b.md",
        "a\u{1}b.md",
        "a\u{7f}b.md",
        ".隐藏.md",
        "a..md",
        "CON.md",
        "con.md",
        "Nul.md",
        "PRN.md",
        "AUX.md",
        "COM1.md",
        "com9.md",
        "LPT1.md",
        "lpt9.md",
        "COM1.x.md",
    ];
    for name in bad {
        let err = validate_file_name(name).unwrap_err();
        assert!(err.starts_with("MEMO_INVALID_NAME:"), "{name:?} → {err}");
    }
    for name in [
        "COM10.md",
        "COM0.md",
        "console.md",
        "CONSOLE.md",
        "auxiliary.md",
        "lpt.md",
        "a.b.md",
        "画像.md",
        "a . md",
    ] {
        assert!(validate_file_name(name).is_ok(), "{name}");
    }
    // 层内不合法的名字进不来
    let (_dir, layer) = layer();
    assert!(add(&layer, &req("CON", "x", "y"))
        .unwrap_err()
        .starts_with("MEMO_INVALID_NAME:"));
    assert!(add(&layer, &req("overview.md", "x", "y"))
        .unwrap_err()
        .starts_with("MEMO_INVALID_NAME:"));
}

// ── 层定位 ──

#[test]
fn project_layer_root_is_normalized_and_under_jishu_hub() {
    let dir = tempfile::tempdir().unwrap();
    let root = MemoryLayer::project(&dir.path().join("sub").join(".."))
        .root()
        .unwrap();
    assert_eq!(root, dir.path().join(".jishu-hub").join("memory"));
    assert_eq!(
        root.components().count(),
        dir.path().components().count() + 2
    );
    // 相对项目根 → 按当前目录补全
    let cwd = std::env::current_dir().unwrap();
    assert_eq!(
        MemoryLayer::project(Path::new(".")).root().unwrap(),
        cwd.join(".jishu-hub").join("memory")
    );
    assert_eq!(
        MemoryLayer::project(Path::new("a/../b")).root().unwrap(),
        cwd.join("b").join(".jishu-hub").join("memory")
    );
    assert_eq!(MemoryLayer::global().scope, MemoryScope::Global);
    assert_eq!(MemoryLayer::global().project_root, None);
    assert_eq!(MemoryScope::Project.as_str(), "project");
}

#[test]
fn resolve_layer_requires_exactly_one_layer() {
    assert!(resolve_layer(true, None).unwrap().scope == MemoryScope::Global);
    assert!(resolve_layer(true, Some("x"))
        .unwrap_err()
        .contains("二选一"));
    assert!(resolve_layer(false, None)
        .unwrap_err()
        .contains("必须指定层"));
    assert!(resolve_layer(false, Some("  "))
        .unwrap_err()
        .contains("必须指定层"));

    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("不存在");
    let err = resolve_layer(false, missing.to_str()).unwrap_err();
    assert!(err.contains("项目目录不存在"), "{err}");
    let file = dir.path().join("是文件");
    std::fs::write(&file, "x").unwrap();
    assert!(resolve_layer(false, file.to_str())
        .unwrap_err()
        .contains("不是目录"));

    let layer = resolve_layer(false, dir.path().to_str()).unwrap();
    assert_eq!(layer.scope, MemoryScope::Project);
    let canonical = strip_verbatim(&std::fs::canonicalize(dir.path()).unwrap());
    assert_eq!(
        layer.root().unwrap(),
        canonical.join(".jishu-hub").join("memory")
    );
    assert_eq!(layer.project_root, Some(canonical));
    let shown = layer.root().unwrap().to_string_lossy().to_string();
    assert!(!shown.starts_with(r"\\?\"), "verbatim 前缀要剥掉：{shown}");
    // 相对路径同样可解析
    let dot = resolve_layer(false, Some(".")).unwrap();
    assert_eq!(
        dot.root().unwrap(),
        strip_verbatim(&std::fs::canonicalize(".").unwrap())
            .join(".jishu-hub")
            .join("memory")
    );
}

#[test]
fn detect_project_root_walks_up_to_marker() {
    let dir = tempfile::tempdir().unwrap();
    // 临时目录的祖先里可能恰好有 .git（比如 TEMP 在仓库里）：先断言「更近的
    // 标记胜出」，再单独验证「完全没有标记」的情形由下面的相对分支覆盖。
    let deep = dir.path().join("a").join("b").join("c");
    std::fs::create_dir_all(&deep).unwrap();
    std::fs::write(dir.path().join(".git"), "gitdir: elsewhere").unwrap(); // worktree 形态的 .git 是文件
    assert_eq!(
        detect_project_root(&deep),
        Some(lexical_normalize(dir.path().to_path_buf()))
    );
    std::fs::create_dir_all(dir.path().join("a").join(".jishu-hub")).unwrap();
    assert_eq!(
        detect_project_root(&deep),
        Some(lexical_normalize(dir.path().join("a")))
    );
    assert_eq!(
        detect_project_root(&dir.path().join("a")),
        Some(lexical_normalize(dir.path().join("a")))
    );
    // 输入带 .. 也归一
    assert_eq!(
        detect_project_root(&dir.path().join("a").join(".jishu-hub").join("..")),
        Some(lexical_normalize(dir.path().join("a")))
    );
}

/// hub 自己的数据目录不是项目标记。真实布局：hub home 是主目录下的
/// `~/.jishu-hub`，主目录下的非项目目录（Temp、Documents…）向上找会先碰上「主
/// 目录里有个 `.jishu-hub` 目录」——当成项目，主目录就被当成项目根。有效 hub home
/// 与缺省位置都排除；断言不依赖本机目录里有什么（结果不得是那个假主目录）。
#[test]
fn detect_project_root_ignores_hub_home_as_marker() {
    /// 把 JISHU_HUB_HOME 指到指定目录的 guard（析构恢复原值；字段顺序即析构顺序）。
    struct EnvHome {
        _dir: tempfile::TempDir,
        prev: Option<std::ffi::OsString>,
        _lock: MutexGuard<'static, ()>,
    }
    impl EnvHome {
        fn new(path: std::ffi::OsString) -> Self {
            let lock = crate::agent::manifest::env_test_lock()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let prev = std::env::var_os("JISHU_HUB_HOME");
            std::env::set_var("JISHU_HUB_HOME", path);
            EnvHome {
                _dir: tempfile::tempdir().unwrap(),
                prev,
                _lock: lock,
            }
        }
    }
    impl Drop for EnvHome {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => std::env::set_var("JISHU_HUB_HOME", v),
                None => std::env::remove_var("JISHU_HUB_HOME"),
            }
        }
    }

    // 假主目录：<假主目录>/.jishu-hub 是 hub home（模仿 ~/.jishu-hub 的位置）
    let fake_home = tempfile::tempdir().unwrap();
    let hub = fake_home.path().join(".jishu-hub");
    std::fs::create_dir_all(&hub).unwrap();
    let notes = fake_home.path().join("Documents").join("notes");
    std::fs::create_dir_all(&notes).unwrap();
    let env = EnvHome::new(hub.clone().into_os_string());

    // 主目录下的非项目目录：不得把 hub home 所在的目录当成项目根
    assert_ne!(
        detect_project_root(&notes).as_deref(),
        Some(fake_home.path()),
        "hub home 所在的目录不得被当成项目根"
    );
    // 从 hub home 里面出发同理
    assert_ne!(
        detect_project_root(&hub.join("JishuProjects").join("x")).as_deref(),
        Some(fake_home.path())
    );
    // 缺省位置 ~/.jishu-hub 同理（目录存在与否都能断言：结果不得是主目录）
    if let Some(home_dir) = crate::agent::manifest::default_hub_home()
        .and_then(|default| default.parent().map(std::path::Path::to_path_buf))
    {
        assert_ne!(
            detect_project_root(&home_dir.join("Documents").join("notes")).as_deref(),
            Some(home_dir.as_path()),
            "缺省 hub home 所在的目录不得被当成项目根"
        );
    }
    // 真正的项目标记照常生效（项目也在假主目录下，比 hub home 更近一层）
    let project = fake_home.path().join("work").join("app");
    std::fs::create_dir_all(project.join(".jishu-hub")).unwrap();
    let nested = project.join("src");
    std::fs::create_dir_all(&nested).unwrap();
    assert_eq!(
        detect_project_root(&nested),
        Some(lexical_normalize(project.clone()))
    );
    drop(env);
}

// ── 锁 ──

#[test]
fn layer_lock_breaks_stale_lock_and_times_out_on_fresh_lock() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let lock = root.join(LOCK_FILE);
    std::fs::write(&lock, "999").unwrap();
    // 把 mtime 拨到 60 秒前 → 残锁，立即破除
    let f = std::fs::OpenOptions::new().write(true).open(&lock).unwrap();
    f.set_modified(SystemTime::now() - Duration::from_secs(60))
        .unwrap();
    drop(f);
    let held = LayerLock::acquire_with(root, Duration::from_millis(200), LOCK_STALE).unwrap();
    assert!(lock.exists());
    drop(held);
    assert!(!lock.exists(), "Drop 释放锁文件");

    // 新鲜的锁（他人持有）→ 等到超时 → MEMO_IO
    std::fs::write(&lock, "424242").unwrap();
    let started = Instant::now();
    let err = LayerLock::acquire_with(root, Duration::from_millis(250), LOCK_STALE).unwrap_err();
    assert!(err.starts_with("MEMO_IO:"), "{err}");
    assert!(started.elapsed() >= Duration::from_millis(250));
    assert_eq!(
        std::fs::read_to_string(&lock).unwrap(),
        "424242",
        "别人的锁不能被顺手删掉"
    );
    std::fs::remove_file(&lock).unwrap();
}

#[test]
fn writes_take_and_release_layer_lock() {
    let (_dir, layer) = layer();
    add(&layer, &req("a.md", "A", "一")).unwrap();
    assert!(!layer.root().unwrap().join(LOCK_FILE).exists());
    assert_eq!(list(&layer).unwrap().len(), 1);
}

/// 进程内互斥量 + 层级文件锁的实际效果：多线程同时往同一层写，一行不丢。
#[test]
fn concurrent_adds_to_one_layer_lose_no_rows() {
    let (_dir, layer) = layer();
    let layer = std::sync::Arc::new(layer);
    let workers: Vec<std::thread::JoinHandle<Result<(), String>>> = (0..8)
        .map(|n| {
            let layer = std::sync::Arc::clone(&layer);
            std::thread::spawn(move || {
                for k in 0..4 {
                    add(&layer, &req(&format!("t{n}-{k}.md"), "摘要", "正文"))?;
                }
                Ok(())
            })
        })
        .collect();
    for worker in workers {
        worker.join().unwrap().unwrap();
    }
    assert_eq!(list(&layer).unwrap().len(), 32);
    assert_eq!(overview_rows(&layer).len(), 32);
    assert!(!layer.root().unwrap().join(LOCK_FILE).exists());
}

// ── 全局层（走 hub_home）──

#[test]
fn global_layer_lives_under_hub_home() {
    let _home = HubHome::new();
    let layer = MemoryLayer::global();
    let root = layer.root().unwrap();
    assert_eq!(root, crate::agent::manifest::hub_home().join("memory"));
    let entry = add(&layer, &req("画像.md", "全局画像", "正文")).unwrap();
    assert_eq!(entry.meta.scope, "global");
    assert_eq!(list(&layer).unwrap().len(), 1);
    assert_eq!(overview_body(&layer).unwrap(), "画像.md | 全局画像");
    assert!(read(&layer, "画像.md").is_ok());
    delete(&layer, "画像.md").unwrap();
    assert!(list(&layer).unwrap().is_empty());
    assert_eq!(overview_body(&layer).unwrap(), "");
}
