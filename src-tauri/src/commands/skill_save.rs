//! 插件编辑表单 → 目录形式插件 `skills/<name>/SKILL.md` 的落盘（v0.10.3
//! 需求22 第一处，确认89：没改不写、写就写全、文件变过先提示）。
//!
//! 修前（v0.9.4 需求3 起）：保存一律按表单三样（名字/描述/正文）整份重写
//! SKILL.md——内容没变也重写，文件被刷成「最新」，下一次同步把旧内容盖回
//! 四处副本；重写还会丢 `version` 这类 frontmatter 字段。
//!
//! 三条规则（都是用户定的甲方案）：
//! 1. **没改不写**：表单条目与文件**此刻**内容逐个比对（描述、正文），一样
//!    的不碰文件——名字的对应物是部署目录名，改目录名走「新建 skill」流程
//!    到不了写路径，名字不参与比对。
//! 2. **写就写全**：真要写只换 description 行的值和正文，frontmatter 其余
//!    字段（`version` 等）原样留着、顺序不变（[`splice_description_and_body`]）。
//! 3. **文件变过先提示**：表单开着时文件被别处改过（打开时的 SHA-256 与
//!    此刻对不上）且表单值与当前内容不同 → 未确认时整笔拒绝保存（返回
//!    [`SKILL_FILE_CONFLICT_PREFIX`] 开头的错误，前端弹「听表单」确认卡，
//!    确认后带 `confirm_overwrite = true` 重试——人刚改的优先）。

use std::collections::HashMap;
use std::path::Path;

/// 冲突拒绝错误的固定前缀（前端按它识别并弹「听表单」确认卡）。
pub(crate) const SKILL_FILE_CONFLICT_PREFIX: &str = "SKILL_FILE_CHANGED:";

/// 一笔表单保存的落盘结果（逐技能一行，日志与测试判定用）。
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct SkillSaveOutcome {
    /// 真写了的技能（目录名）。
    pub written: Vec<String>,
    /// 内容一致没碰的技能（目录名）。
    pub skipped: Vec<String>,
    /// 文件在表单打开后变过、本次被「听表单」盖掉的技能（目录名）。
    pub overwritten_confirmed: Vec<String>,
}

/// 表单保存条目（与 `SkillDecl::entries()` 同形：名字可空 = 单数形态用插件 id）。
type FormEntry<'a> = (Option<&'a str>, &'a str, &'a str);

/// 把一批表单 skill 条目落盘到 `skills_root/<dir_name>/SKILL.md`。
/// `expect` = 表单打开时的内容哈希（技能目录名 → SHA-256 hex，plugin_get
/// 给的 `skill_files`）；`confirm_overwrite` = 用户已在「听表单」确认卡上
/// 点过「仍按表单保存」。冲突且未确认时**整笔拒绝**（一个文件都不动）。
/// 目录不存在的条目跳过（新建 skill 走创建流程，与既有行为一致）。
pub(crate) fn apply_skill_form_edits(
    skills_root: &Path,
    plugin_id: &str,
    entries: &[FormEntry<'_>],
    expect: Option<&HashMap<String, String>>,
    confirm_overwrite: bool,
) -> Result<SkillSaveOutcome, String> {
    let mut outcome = SkillSaveOutcome::default();
    // 第一遍：分类 + 冲突检测（不动任何文件）。
    let mut plan: Vec<(String, std::path::PathBuf, String, String, bool)> = Vec::new();
    for (name, description, body) in entries {
        let dir_name = name.unwrap_or(plugin_id).to_string();
        let target = skills_root.join(&dir_name).join("SKILL.md");
        if !target.exists() {
            continue; // 表单条目对应目录不存在（新建 skill 走创建流程）
        }
        let current_bytes =
            std::fs::read(&target).map_err(|e| format!("cannot read {}: {e}", target.display()))?;
        let current_hash = sha256_hex(&current_bytes);
        let current_text = String::from_utf8_lossy(&current_bytes).into_owned();
        let parsed = crate::commands::skill_import::parse_skill_md(&current_text, &dir_name);
        // 尾随空白归一（表单 textarea 与 parse 的尾换行口径差异不算改动——
        // 纯尾换行差异触发改写只会白刷 mtime）。
        let unchanged =
            parsed.description == *description && parsed.body.trim_end() == body.trim_end();
        // 冲突 = 文件在表单打开以后被别处改过（哈希对不上）且表单值与当前内容不同
        //（一致则本来就不写，无需提示）。
        let conflict = !unchanged
            && expect
                .and_then(|m| m.get(&dir_name))
                .is_some_and(|open_hash| *open_hash != current_hash);
        if unchanged {
            outcome.skipped.push(dir_name);
            continue;
        }
        plan.push((
            dir_name,
            target,
            description.to_string(),
            body.to_string(),
            conflict,
        ));
    }
    // 冲突未确认：整笔拒绝，列出冲突的技能（分支决策日志：拒绝路径必打）。
    let conflicts: Vec<&(String, std::path::PathBuf, String, String, bool)> =
        plan.iter().filter(|(.., c)| *c).collect();
    if !conflicts.is_empty() && !confirm_overwrite {
        let names: Vec<&str> = conflicts.iter().map(|(n, ..)| n.as_str()).collect();
        log::warn!(
            "[skill-form] {plugin_id}: 技能 {} 的 SKILL.md 在表单打开后变过，未经确认拒绝保存（听表单需用户确认）",
            names.join("、")
        );
        return Err(format!("{SKILL_FILE_CONFLICT_PREFIX}{}", names.join(",")));
    }
    // 第二遍：落盘（写就写全——只换描述与正文）。
    for (dir_name, target, description, body, conflict) in plan {
        let current = std::fs::read_to_string(&target)
            .map_err(|e| format!("cannot read {}: {e}", target.display()))?;
        let updated = splice_description_and_body(&current, &description, &body);
        crate::util::atomic_write(&target, updated.as_bytes())
            .map_err(|e| format!("cannot write {}: {e}", target.display()))?;
        if conflict {
            outcome.overwritten_confirmed.push(dir_name.clone());
            log::info!(
                "[skill-form] {plugin_id}/{dir_name}: 文件在表单打开后变过，用户确认听表单，已按表单覆盖（只换描述与正文）"
            );
        } else {
            log::info!("[skill-form] {plugin_id}/{dir_name}: SKILL.md 已更新（只换描述与正文，其余字段原样保留）");
        }
        outcome.written.push(dir_name);
    }
    if !outcome.skipped.is_empty() {
        log::info!(
            "[skill-form] {plugin_id}: {} 项与文件此刻内容一致，未写文件",
            outcome.skipped.join("、")
        );
    }
    Ok(outcome)
}

/// 打开表单时的内容快照：`skills_root` 下每个技能的（名字, SHA-256 hex），
/// 名字与 plugin_get 回填表单的条目名同源（`<pid>__<name>` 剥前缀）。
/// plugin_get 把它作为 `skill_files` 数组注入返回值，前端原样随保存带回。
pub(crate) fn skill_file_hashes(skills_root: &Path, plugin_id: &str) -> Vec<(String, String)> {
    let Ok(entries) = std::fs::read_dir(skills_root) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let skill_md = entry.path().join("SKILL.md");
        if !skill_md.is_file() {
            continue;
        }
        let Some(raw_name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let name = raw_name
            .strip_prefix(&format!("{plugin_id}__"))
            .unwrap_or(&raw_name)
            .to_string();
        match std::fs::read(&skill_md) {
            Ok(bytes) => out.push((name, sha256_hex(&bytes))),
            Err(_) => continue,
        }
    }
    out.sort();
    out
}

/// 只换 description 的值与正文，frontmatter 其余字段原样保留、顺序不变。
/// - description 行：值原样替换为单行标量（与既有 render_skill_md 同一
///   书写约定）；旧值是块标量（`|`/`|-`/`>`/`>-`）时，其缩进行（收集范围
///   与 [`crate::agent::skill_deploy::frontmatter_description`] 同一规则）随值
///   一起替换；frontmatter 里没有 description 时插在 name 行之后
///   （没有 name 行就插在最前）。
/// - 正文：frontmatter 闭合 `---` 之后的全部内容替换为「空行 + 正文 + 换行」。
fn splice_description_and_body(current: &str, new_description: &str, new_body: &str) -> String {
    let content = current.trim_start_matches('\u{feff}');
    let rest = match content.strip_prefix("---") {
        Some(rest) => rest
            .strip_prefix('\r')
            .unwrap_or(rest)
            .strip_prefix('\n')
            .unwrap_or(rest),
        None => {
            // 没有 frontmatter：当正文处理（与 parse_skill_md 的容错同形）。
            return format!("---\nname: \ndescription: {new_description}\n---\n\n{new_body}\n");
        }
    };
    let Some(end_rel) = rest.find("\n---") else {
        return format!("---\ndescription: {new_description}\n---\n\n{new_body}\n");
    };
    // frontmatter 行（不含首尾 --- 行）与闭合行之后的位置。
    let fm_text = &rest[..end_rel];
    let mut lines: Vec<String> = fm_text.lines().map(str::to_string).collect();
    let desc_idx = lines
        .iter()
        .position(|l| l.trim_start().starts_with("description:"));
    match desc_idx {
        Some(i) => {
            let indent_len = lines[i].len() - lines[i].trim_start().len();
            let indent: String = lines[i].chars().take(indent_len).collect();
            let raw = lines[i]
                .split_once("description:")
                .map(|(_, v)| v.trim().to_string())
                .unwrap_or_default();
            let is_block = matches!(raw.as_str(), "|" | "|-" | ">" | ">-");
            lines[i] = format!("{indent}description: {new_description}");
            if is_block {
                // 块标量：收集范围与 frontmatter_description 一致（更深缩进、
                // 空行终止），随值一起替换。
                let mut j = i + 1;
                while j < lines.len() {
                    let t = lines[j].trim();
                    if t.is_empty() || lines[j].len() - lines[j].trim_start().len() <= indent_len {
                        break;
                    }
                    j += 1;
                }
                lines.drain(i + 1..j);
            }
        }
        None => {
            let at = lines
                .iter()
                .position(|l| l.trim_start().starts_with("name:"))
                .map(|p| p + 1)
                .unwrap_or(0);
            lines.insert(at, format!("description: {new_description}"));
        }
    }
    format!("---\n{}\n---\n\n{new_body}\n", lines.join("\n"))
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 临时 skills 根 + 一个带 version 字段的目录形式 SKILL.md（表单往返
    /// 的标准样本）。测试全程落在 tempfile 里，不碰用户目录。
    fn sample_skill(dir: &Path, name: &str, description: &str, body: &str) -> std::path::PathBuf {
        let root = dir.join(name);
        std::fs::create_dir_all(&root).unwrap();
        let md = format!(
            "---\nname: {name}\ndescription: {description}\nversion: \"1.0\"\n---\n\n{body}\n"
        );
        std::fs::write(root.join("SKILL.md"), md).unwrap();
        root
    }

    fn entry<'a>(
        name: &'a str,
        description: &'a str,
        body: &'a str,
    ) -> (Option<&'a str>, &'a str, &'a str) {
        (Some(name), description, body)
    }

    fn hashes(root: &Path, pid: &str) -> HashMap<String, String> {
        skill_file_hashes(root, pid).into_iter().collect()
    }

    /// 验收 1（没改不写）：表单与文件此刻一致 → 不碰文件（内容与 mtime 都不动）。
    #[test]
    fn unchanged_entries_do_not_touch_the_file() {
        let tmp = tempfile::tempdir().unwrap();
        let root = sample_skill(tmp.path(), "demo", "原描述", "原正文");
        let before = std::fs::metadata(root.join("SKILL.md"))
            .unwrap()
            .modified()
            .unwrap();
        let expect = hashes(tmp.path(), "p1");

        let outcome = apply_skill_form_edits(
            tmp.path(),
            "p1",
            &[entry("demo", "原描述", "原正文")],
            Some(&expect),
            false,
        )
        .unwrap();

        assert_eq!(
            outcome,
            SkillSaveOutcome {
                skipped: vec!["demo".to_string()],
                ..Default::default()
            }
        );
        let md = std::fs::read_to_string(root.join("SKILL.md")).unwrap();
        assert!(md.contains("version: \"1.0\""));
        let after = std::fs::metadata(root.join("SKILL.md"))
            .unwrap()
            .modified()
            .unwrap();
        assert_eq!(
            before, after,
            "没改不写：mtime 不许动（动了会被同步判成最新）"
        );
    }

    /// 验收 2（写就写全）：改描述保存 → 描述变了，`version` 等其余字段与
    /// 顺序原样保留，正文不动。
    #[test]
    fn description_edit_keeps_other_frontmatter_fields_in_order() {
        let tmp = tempfile::tempdir().unwrap();
        sample_skill(tmp.path(), "demo", "原描述", "原正文");
        let expect = hashes(tmp.path(), "p1");

        let outcome = apply_skill_form_edits(
            tmp.path(),
            "p1",
            &[entry("demo", "新描述", "原正文")],
            Some(&expect),
            false,
        )
        .unwrap();

        assert_eq!(outcome.written, vec!["demo".to_string()]);
        let md = std::fs::read_to_string(tmp.path().join("demo/SKILL.md")).unwrap();
        assert_eq!(
            md, "---\nname: demo\ndescription: 新描述\nversion: \"1.0\"\n---\n\n原正文\n",
            "只换描述；name/version 与顺序原样"
        );
    }

    /// 写就写全（正文）：改正文 → frontmatter 整块原样，只有正文被换。
    #[test]
    fn body_edit_keeps_frontmatter_intact() {
        let tmp = tempfile::tempdir().unwrap();
        sample_skill(tmp.path(), "demo", "原描述", "原正文");
        let expect = hashes(tmp.path(), "p1");

        apply_skill_form_edits(
            tmp.path(),
            "p1",
            &[entry("demo", "原描述", "新正文第一行\n新正文第二行")],
            Some(&expect),
            false,
        )
        .unwrap();

        let md = std::fs::read_to_string(tmp.path().join("demo/SKILL.md")).unwrap();
        assert_eq!(
            md,
            "---\nname: demo\ndescription: 原描述\nversion: \"1.0\"\n---\n\n新正文第一行\n新正文第二行\n"
        );
    }

    /// 写就写全（块标量描述）：`|-` 折叠块随值一起替换，后续字段不残留。
    #[test]
    fn block_scalar_description_is_replaced_whole() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("demo");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join("SKILL.md"),
            "---\nname: demo\ndescription: |-\n  第一行说明。\n  第二行说明。\nversion: \"2.0\"\n---\n\n正文\n",
        )
        .unwrap();
        let expect = hashes(tmp.path(), "p1");

        apply_skill_form_edits(
            tmp.path(),
            "p1",
            &[entry("demo", "换成单行", "正文")],
            Some(&expect),
            false,
        )
        .unwrap();

        let md = std::fs::read_to_string(root.join("SKILL.md")).unwrap();
        assert_eq!(
            md, "---\nname: demo\ndescription: 换成单行\nversion: \"2.0\"\n---\n\n正文\n",
            "块标量的缩进行随值一起换掉，version 不动"
        );
    }

    /// 验收 3（文件变过先提示）：表单打开后文件被别处改过、表单又改了描述
    /// → 未确认时整笔拒绝（返回冲突前缀，文件一个都不动）；确认后听表单。
    #[test]
    fn externally_changed_file_refuses_until_confirmed_then_listens_to_form() {
        let tmp = tempfile::tempdir().unwrap();
        sample_skill(tmp.path(), "demo", "打开时的描述", "打开时的正文");
        let expect = hashes(tmp.path(), "p1");
        // 别处改文件（模拟表单开着时的外部更新——正文被别人更新了）。
        std::fs::write(
            tmp.path().join("demo/SKILL.md"),
            "---\nname: demo\ndescription: 打开时的描述\nversion: \"1.0\"\n---\n\n别处更新过的正文\n",
        )
        .unwrap();

        // 表单里改了描述、保存 → 拒绝 + 文件保持别处改过的样子。
        let err = apply_skill_form_edits(
            tmp.path(),
            "p1",
            &[entry("demo", "表单里的新描述", "打开时的正文")],
            Some(&expect),
            false,
        )
        .unwrap_err();
        assert!(err.starts_with(SKILL_FILE_CONFLICT_PREFIX), "{err}");
        assert!(err.contains("demo"), "{err}");
        let md = std::fs::read_to_string(tmp.path().join("demo/SKILL.md")).unwrap();
        assert!(md.contains("别处更新过的正文"), "拒绝即不动文件：{md}");

        // 用户确认「仍按表单保存」→ 听表单，按表单内容覆盖。
        let outcome = apply_skill_form_edits(
            tmp.path(),
            "p1",
            &[entry("demo", "表单里的新描述", "打开时的正文")],
            Some(&expect),
            true,
        )
        .unwrap();
        assert_eq!(outcome.overwritten_confirmed, vec!["demo".to_string()]);
        let md = std::fs::read_to_string(tmp.path().join("demo/SKILL.md")).unwrap();
        assert_eq!(
            md,
            "---\nname: demo\ndescription: 表单里的新描述\nversion: \"1.0\"\n---\n\n打开时的正文\n",
            "听表单：描述与正文按表单，version 照旧"
        );
    }

    /// 无冲突的组合保存：一条没改（跳过）+ 一条改了（写），互不牵连。
    #[test]
    fn mixed_entries_skip_unchanged_and_write_changed() {
        let tmp = tempfile::tempdir().unwrap();
        sample_skill(tmp.path(), "a", "甲", "正文甲");
        sample_skill(tmp.path(), "b", "乙", "正文乙");
        let expect = hashes(tmp.path(), "p1");

        let outcome = apply_skill_form_edits(
            tmp.path(),
            "p1",
            &[entry("a", "甲", "正文甲"), entry("b", "乙改", "正文乙")],
            Some(&expect),
            false,
        )
        .unwrap();

        assert_eq!(outcome.skipped, vec!["a".to_string()]);
        assert_eq!(outcome.written, vec!["b".to_string()]);
    }

    /// 目录不存在的条目照旧跳过（新建 skill 走创建流程）；没带 expect
    /// （如批量导入路径）时不做冲突检测、直接按规则落盘。
    #[test]
    fn missing_dirs_are_skipped_and_absent_expect_skips_conflict_gate() {
        let tmp = tempfile::tempdir().unwrap();
        sample_skill(tmp.path(), "real", "描述", "正文");

        let outcome = apply_skill_form_edits(
            tmp.path(),
            "p1",
            &[
                entry("ghost", "描述", "正文"),
                entry("real", "描述改", "正文"),
            ],
            None,
            false,
        )
        .unwrap();
        assert_eq!(outcome.written, vec!["real".to_string()]);
        assert!(!tmp.path().join("ghost").exists(), "目录不存在的条目不落盘");

        // 没带 expect：外部改过的文件也直接按规则写（无冲突闸）。
        std::fs::write(
            tmp.path().join("real/SKILL.md"),
            "---\nname: real\ndescription: 别处改的\nversion: \"1.0\"\n---\n\n正文\n",
        )
        .unwrap();
        let outcome = apply_skill_form_edits(
            tmp.path(),
            "p1",
            &[entry("real", "表单描述", "正文")],
            None,
            false,
        )
        .unwrap();
        assert_eq!(outcome.written, vec!["real".to_string()]);
    }

    /// 打开快照（skill_file_hashes）与落盘同一套哈希：外部改动后哈希必变。
    #[test]
    fn snapshot_hashes_track_external_changes() {
        let tmp = tempfile::tempdir().unwrap();
        sample_skill(tmp.path(), "p1__demo", "描述", "正文");
        let first = hashes(tmp.path(), "p1");
        assert!(first.contains_key("demo"), "目录前缀剥成表单条目名");
        std::fs::write(
            tmp.path().join("p1__demo/SKILL.md"),
            "---\nname: p1__demo\ndescription: 描述\nversion: \"1.0\"\n---\n\n正文改\n",
        )
        .unwrap();
        let second = hashes(tmp.path(), "p1");
        assert_ne!(first["demo"], second["demo"]);
    }
}
