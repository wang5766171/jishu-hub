//! `jishu-cli project tags`（v0.10.1 需求5 P2）：看一个项目的标签；`tags add`
//! 给项目加标签。
//!
//! 智能体在日常会话里给项目打标走这里（四家智能体都能用——与 `memory`、
//! `memo` 是同一种做法）。文件识别只管「用什么写的」，这一步补的是「是做什么
//! 的」。标签只能加、不能删；用户在管理页手工删过的，这里加不回来。存取与
//! 合并规则都在 `agent::project_profile`。
//!
//! 路径缺省为当前目录，内部规范成绝对路径（与 `jishu-cli memory` 的项目键同一
//! 算法）。`--json` 输出形状固定：
//! - 看：`{ project, project_path, tags: [{tag, source, at}], removed: [] }`
//! - 加：`{ project, project_path, added: [tag], tags: [...] }`

use crate::agent::project_profile;
use crate::cli::args::{ProjectAction, ProjectTagsAction};
use crate::cli::error::CliError;
use crate::cli::output::ExecutionContext;

pub fn run(action: ProjectAction, ctx: &ExecutionContext) -> Result<(), CliError> {
    match action {
        ProjectAction::Tags {
            action: None,
            project,
        } => show(project.as_deref().unwrap_or("."), ctx),
        ProjectAction::Tags {
            action: Some(ProjectTagsAction::Add { tags, project }),
            ..
        } => add(&tags, project.as_deref().unwrap_or("."), ctx),
    }
}

fn show(project: &str, ctx: &ExecutionContext) -> Result<(), CliError> {
    let profile = project_profile::profile_get(project)
        .map_err(|e| CliError::Internal(format!("read project tags: {e}")))?;
    if ctx.json {
        println!("{}", serde_json::to_string(&profile).unwrap_or_default());
        return Ok(());
    }
    println!("Project: {}", profile.display_path);
    if profile.tags.is_empty() {
        println!("(no tags)");
    } else {
        println!("| Tag | Source | Added at |");
        println!("| --- | --- | --- |");
        for tag in &profile.tags {
            println!("| {} | {} | {} |", tag.tag, tag.source, format_time(tag.at));
        }
    }
    if !profile.removed.is_empty() {
        println!(
            "removed by the user (not used for recommendations): {}",
            profile.removed.join(", ")
        );
    }
    Ok(())
}

fn add(tags: &[String], project: &str, ctx: &ExecutionContext) -> Result<(), CliError> {
    let (profile, added) = project_profile::profile_add_agent(project, tags)
        .map_err(|e| CliError::Internal(format!("add project tags: {e}")))?;
    if ctx.json {
        println!(
            "{}",
            serde_json::json!({
                "project": profile.display_path,
                "project_path": profile.project_path,
                "added": added,
                "tags": profile.tags,
            })
        );
        return Ok(());
    }
    let tags_line = profile
        .tags
        .iter()
        .map(|t| format!("{} [{}]", t.tag, t.source))
        .collect::<Vec<_>>()
        .join(", ");
    if added.is_empty() {
        println!(
            "No new tags for {} (already present, invalid, or removed by the user)",
            profile.display_path
        );
    } else {
        println!("Added {} for {}", added.join(", "), profile.display_path);
    }
    println!("Tags: {tags_line}");
    Ok(())
}

fn format_time(epoch_ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(epoch_ms)
        .map(|t| {
            t.with_timezone(&chrono::Local)
                .format("%Y-%m-%d %H:%M")
                .to_string()
        })
        .unwrap_or_else(|| epoch_ms.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser as _;

    fn parse(argv: &[String]) -> (ProjectAction, ExecutionContext) {
        let cli = crate::cli::args::Cli::try_parse_from(argv).unwrap();
        let ctx = ExecutionContext::new(cli.json);
        match cli.command {
            crate::cli::args::Commands::Project { action } => (action, ctx),
            other => panic!("{other:?}"),
        }
    }

    /// 打标命令（B01-CU-12）：命令路径端到端——带空格的路径、重复添加幂等、
    /// 中文标签。库落在临时目录里，项目也是临时目录（不给用户真实项目打标）。
    #[test]
    fn tags_command_round_trips() {
        let _guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let db = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_EQUIPMENT_DB", db.path().join("equipment.db"));
        crate::agent::equipment_db::ensure_schema().unwrap();
        let project = tempfile::tempdir().unwrap();
        // 目录名带空格：验证路径不被拆开。
        let dir = project.path().join("my project");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("requirements.txt"), "flask\n").unwrap();
        let path = dir.to_string_lossy().to_string();

        let argv = |tags: &[&str]| -> Vec<String> {
            let mut v: Vec<String> = ["jishu-cli", "project", "tags", "add"]
                .iter()
                .chain(tags.iter())
                .map(|s| s.to_string())
                .collect();
            v.push("--project".to_string());
            v.push(path.clone());
            v
        };
        // 第一次：文件标签（python、flask、开发）+ 智能体标签一起出现。
        let (action, _ctx) = parse(&argv(&["记账工具", "flask"]));
        run(action, &ExecutionContext::new(false)).unwrap();
        let profile = project_profile::profile_get(&path).unwrap();
        assert!(
            profile.display_path.ends_with("my project"),
            "带空格的路径不被拆开：{}",
            profile.display_path
        );
        let source_of = |tag: &str| {
            profile
                .tags
                .iter()
                .find(|t| t.tag == tag)
                .map(|t| t.source.clone())
        };
        assert_eq!(source_of("python").as_deref(), Some("file"));
        assert_eq!(
            source_of("flask").as_deref(),
            Some("file"),
            "清单里的依赖也认"
        );
        assert_eq!(source_of("记账工具").as_deref(), Some("agent"));
        // 第二次重复：幂等，不报错。
        let (action, _ctx) = parse(&argv(&["记账工具"]));
        run(action, &ExecutionContext::new(false)).unwrap();
        let again = project_profile::profile_get(&path).unwrap();
        assert_eq!(again.tags.iter().filter(|t| t.tag == "记账工具").count(), 1);
        assert_eq!(
            again.project_path, profile.project_path,
            "同一个项目同一条记录（路径没被拆开）"
        );
        std::env::remove_var("JISHU_EQUIPMENT_DB");
    }
}
