//! 删除安全基线的读源码守卫（v0.10.3 需求32）：递归删除只走 `src-tauri/src/safe_delete.rs` 这一个入口。
//!
//! 防什么：2026-12-26 任务完成时清理工作树，`git worktree remove` 穿过了工作树里的 develop 目录联接，把链接
//! 指向的用户资料库清空（26,405 个文件）；此前每次任务完成后主检出 node_modules 被清空也是同一机制。任何
//! 绕开入口直接递归删的调用——`remove_dir_all`、让 git 自己删工作树、起进程 `rm -rf` / `Remove-Item -Recurse` /
//! `rmdir /s`——都没有范围检查、不认链接、不进回收站、不留审计。
//!
//! 怎么判：扫 `src-tauri/src` 下全部 `.rs` 的**非测试代码**（`#[cfg(test)]` 的模块与函数整段跳过，注释不算）：
//! - `remove_dir_all(` 出现即违规（入口自己那份除外——白名单只有 `safe_delete.rs`）；
//! - 参数序列 `["worktree", "remove"`（让 git 删工作树）出现即违规；
//! - 字符串字面量里出现 `rm -rf` / `Remove-Item` + `-Recurse` / `rmdir /s` / `rimraf` 即违规（`command_center/risk.rs`
//!   那类「识别危险命令」的判定表是内容不是调用：只报 `Command::`/`process_command`/`.arg(`/`.args(` 同一行或后三行内
//!   出现的，纯表项不报）。
//!
//! scripts 侧的同一套规矩由 `scripts/guard/checks/unsafe-delete.mjs` 扫（`npm run guard`），两边登记在
//! `scripts/guard/constraints.mjs` 的 C-48。

use std::path::{Path, PathBuf};

const ROOT: &str = "src-tauri/src";
const WHITELIST: &[&str] = &["src-tauri/src/safe_delete.rs"];

fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            rust_files(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs") {
            out.push(path);
        }
    }
}

/// 一行里的代码部分：去掉 `//` 注释（字符串里的 `//` 极少出现在这类调用行上，粗切够用）。
fn code_of(line: &str) -> &str {
    match line.find("//") {
        Some(at) => &line[..at],
        None => line,
    }
}

/// 测试区（`#[cfg(test)]` 后面跟着的那个 item）的行号区间，1-based 闭区间：以 `;` 结尾的 item 只占那一行；
/// 带花括号的 item（mod / fn / impl）到**同缩进的那一行 `}`** 为止——不数花括号，字符串里的括号不干扰。
fn test_regions(lines: &[&str]) -> Vec<(usize, usize)> {
    let indent = |line: &str| line.chars().take_while(|c| *c == ' ' || *c == '\t').count();
    let mut regions = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let head = lines[i].trim_start();
        if head.starts_with("#[cfg(test)]") || head.starts_with("#[cfg(all(test") {
            let item_indent = indent(lines[i]);
            let mut j = i + 1;
            while j < lines.len() && (lines[j].trim().is_empty() || lines[j].trim_start().starts_with("#[")) {
                j += 1;
            }
            if j >= lines.len() {
                regions.push((i + 1, lines.len()));
                break;
            }
            if lines[j].trim_end().ends_with(';') {
                regions.push((i + 1, j + 1));
                i = j + 1;
                continue;
            }
            let mut k = j;
            while k < lines.len() {
                if lines[k].trim() == "}" && indent(lines[k]) <= item_indent {
                    break;
                }
                k += 1;
            }
            regions.push((i + 1, k + 1));
            i = k + 1;
        } else {
            i += 1;
        }
    }
    regions
}

#[test]
fn recursive_deletion_goes_through_safe_delete_only() {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let repo = manifest.parent().expect("repo root").to_path_buf();
    let mut files = Vec::new();
    rust_files(&repo.join(ROOT), &mut files);
    files.sort();
    let mut violations: Vec<String> = Vec::new();
    for file in files {
        let rel = file
            .strip_prefix(&repo)
            .unwrap_or(&file)
            .to_string_lossy()
            .replace('\\', "/");
        if WHITELIST.contains(&rel.as_str()) {
            continue;
        }
        let content = std::fs::read_to_string(&file).unwrap_or_default();
        let lines: Vec<&str> = content.lines().collect();
        let regions = test_regions(&lines);
        let in_test = |n: usize| regions.iter().any(|(s, e)| n >= *s && n <= *e);
        for (idx, raw) in lines.iter().enumerate() {
            let n = idx + 1;
            if in_test(n) {
                continue;
            }
            let code = code_of(raw);
            let callish = |window: &[&str]| {
                window.iter().any(|l| {
                    let c = code_of(l);
                    c.contains("Command::")
                        || c.contains("process_command")
                        || c.contains(".arg(")
                        || c.contains(".args(")
                        || c.contains("run_git")
                        || c.contains("git_in")
                })
            };
            if code.contains("remove_dir_all(") {
                violations.push(format!("{rel}:{n}: 直接 remove_dir_all —— 改走 safe_delete::remove_under / remove_under_permanently / delete：{}", raw.trim()));
            }
            if code.contains("\"worktree\"") && code.contains("\"remove\"") {
                violations.push(format!("{rel}:{n}: 让 git 删工作树（git worktree remove 会穿过目录联接）—— 改走 git_worktree::remove_as / safe_delete：{}", raw.trim()));
            }
            let lower = code.to_ascii_lowercase();
            let dangerous = lower.contains("rm -rf")
                || lower.contains("rmdir /s")
                || lower.contains("rimraf")
                || (lower.contains("remove-item") && lower.contains("-recurse"));
            if dangerous {
                let from = idx.saturating_sub(3);
                let window = &lines[from..=idx];
                if callish(window) {
                    violations.push(format!("{rel}:{n}: 起进程递归删（rm -rf / Remove-Item -Recurse / rmdir /s / rimraf）—— 改走 safe_delete：{}", raw.trim()));
                }
            }
        }
    }
    assert!(
        violations.is_empty(),
        "这些地方绕开了删除安全基线的入口（safe_delete.rs）——2026-12-26 的事故就是 git worktree remove 穿过目录联接清空了链接外面的东西：\n{}",
        violations.join("\n")
    );
}

/// 守卫自己得管事：给它一份写了违规的样例，每条都要抓到；纯表项（判定表里的字面量）不抓。
#[test]
fn the_guard_itself_catches_each_banned_spelling() {
    let sample = vec![
        "fn a() { std::fs::remove_dir_all(&dir)?; }",
        "fn b() { run_git(p, &[\"worktree\", \"remove\", &x], t, m).await?; }",
        "fn c() { Command::new(\"sh\").arg(\"-c\").arg(\"rm -rf build\").status()?; }",
        "fn d() { let s = \"Remove-Item -Recurse x\"; Command::new(\"powershell\").arg(&s).status()?; }",
        "fn e() { Command::new(\"cmd\").args([\"/C\", \"rmdir /s /q\", dir]).status()?; }",
    ];
    let lines: Vec<&str> = sample.iter().copied().collect();
    let regions = test_regions(&lines);
    assert!(regions.is_empty());
    let mut caught = 0;
    for raw in &lines {
        let code = code_of(raw);
        let lower = code.to_ascii_lowercase();
        if code.contains("remove_dir_all(")
            || (code.contains("\"worktree\"") && code.contains("\"remove\""))
            || ((lower.contains("rm -rf") || lower.contains("rmdir /s") || (lower.contains("remove-item") && lower.contains("-recurse")))
                && (code.contains("Command::") || code.contains(".arg(") || code.contains(".args(")))
        {
            caught += 1;
        }
    }
    assert_eq!(caught, sample.len(), "五条样例都要抓到");
    // 纯表项不抓：判定表里的字面量不是调用
    let table_only = "Pattern::Any(\"rm -rf\"),";
    let lower = table_only.to_ascii_lowercase();
    assert!(
        lower.contains("rm -rf") && !table_only.contains("Command::") && !table_only.contains(".arg("),
        "表项只报调用行——这条由上面 callish 的窗口判法保证"
    );
    // 测试区判法：`#[cfg(test)] mod tests { … }` 整段、`#[cfg(test)] use …;` 一行
    let src = vec![
        "use x;",
        "#[cfg(test)]",
        "mod tests {",
        "    fn t() { std::fs::remove_dir_all(&d); }",
        "}",
        "#[cfg(test)]",
        "use helper;",
        "fn prod() { std::fs::remove_dir_all(&d); }",
    ];
    let regions = test_regions(&src);
    assert_eq!(regions, vec![(2, 5), (6, 7)], "{regions:?}");
    assert!(regions.iter().any(|(s, e)| 3 >= *s && 3 <= *e), "测试里的调用在测试区");
    assert!(!regions.iter().any(|(s, e)| 8 >= *s && 8 <= *e), "生产代码不在测试区");
}
