//! `jishu-cli equip search`（v0.10.1 需求5）：一次查完官方件、技能市场与扩展库。
//!
//! hub 给智能体的现成检索能力（用户裁决 Z1=A）：智能体不必自己去联网逛网站。
//! 检索本体在 `agent::equip_search`（与新会话首条消息的预检索是同一个函数），
//! 这里只管命令行这一面：参数、已装集、输出。
//!
//! - `--json`：一行一个 JSON 对象（给智能体用）：`{ keywords, source, items[],
//!   rejected[], failed[], all_failed }`，items 里每件带 `ref`——推荐块与安装都认
//!   这个写法；
//! - 不带 `--json`：给人看的清单；
//! - 一个可用关键词都没有 → 退出码 2；每一路都没查成且一件都没查到 → 输出空
//!   结果与原因后退出码 1（不 panic）；只有某一路失败 → 照常退出，`failed` 里写明。

use std::collections::HashSet;

use crate::agent::equip_search::{self, CachedBackend, InstalledSet, RealBackend, Source};
use crate::cli::args::EquipAction;
use crate::cli::error::CliError;
use crate::cli::output::ExecutionContext;

pub fn run(action: EquipAction, ctx: &ExecutionContext) -> Result<(), CliError> {
    let EquipAction::Search {
        keywords,
        source,
        limit,
    } = action;
    let source = Source::parse(&source).ok_or_else(|| {
        CliError::InvalidArg(format!(
            "unknown --source {source:?}: use all, skillhub or piindex"
        ))
    })?;
    // 缓存表在 equipment.db 里（与 hub 同一个库：智能体检索过的，hub 的预检索直接用）。
    crate::agent::equipment_db::ensure_schema()
        .map_err(|e| CliError::Internal(format!("equipment.db 不可用: {e}")))?;
    let _ = crate::agent::equipment_db::search_cache_prune();

    let (report, cached_hits) = {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| CliError::Internal(e.to_string()))?;
        runtime.block_on(async {
            let backend = RealBackend;
            let ports = equip_search::db_ports(&backend);
            let cached = CachedBackend::new(&backend, &ports);
            let report = equip_search::search(
                &keywords,
                source,
                limit as usize,
                &installed_set(),
                &equip_search::db_ports(&cached),
            )
            .await;
            (report, cached.cache_hits())
        })
    };

    if ctx.json {
        println!("{}", serde_json::to_string(&report).unwrap_or_default());
    } else {
        print_table(&report, &cached_hits);
    }
    if report.keywords.is_empty() {
        let why = if report.rejected.is_empty() {
            "no keyword given".to_string()
        } else {
            report.rejected.join("; ")
        };
        return Err(CliError::InvalidArg(format!("no usable keyword: {why}")));
    }
    if report.all_failed {
        return Err(CliError::Internal(format!(
            "nothing found: {}",
            report.failed.join("; ")
        )));
    }
    Ok(())
}

/// 已装集（与 `jishu-cli plugins list` 同一个来源：registry + 工具插件）加技能
/// 台账与扩展注册串。读不出来的那一份当空集——最多是把一件已装的再列出来。
fn installed_set() -> InstalledSet {
    let registry = crate::agent::AgentRegistry::new();
    let mut curated: HashSet<String> = registry
        .list_plugins()
        .iter()
        .map(|p| p.id.clone())
        .collect();
    for tool in crate::agent::tool_plugin::load_tool_plugins(&Default::default()) {
        curated.insert(tool.id().to_string());
    }
    let skillhub = crate::agent::skillhub::skillhub_installed()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    let pi = crate::commands::packages::pi_package_installed_sources()
        .map(|sources| sources.iter().map(|s| equip_search::pi_ref_of(s)).collect())
        .unwrap_or_default();
    InstalledSet {
        curated,
        skillhub,
        pi,
    }
}

fn print_table(report: &equip_search::SearchReport, cached: &[String]) {
    println!("keywords: {}", report.keywords.join(", "));
    if !cached.is_empty() {
        println!("(from the 10-minute cache: {})", cached.join(", "));
    }
    if !report.rejected.is_empty() {
        println!("rejected:");
        for line in &report.rejected {
            println!("  - {line}");
        }
    }
    if report.items.is_empty() {
        println!("(no results)");
    } else {
        println!("| Ref | Stars | Source | Matched | Title |");
        println!("| --- | --- | --- | --- | --- |");
        for hit in &report.items {
            println!(
                "| {} | ★{} | {} | {} | {} |",
                hit.r#ref, hit.stars, hit.source, hit.matched_keyword, hit.title
            );
        }
        println!();
        for hit in &report.items {
            println!("{} — {}", hit.r#ref, hit.description);
            if hit.requires_api_key {
                println!("  (requires API key)");
            }
        }
    }
    if !report.failed.is_empty() {
        println!("failed:");
        for line in &report.failed {
            println!("  - {line}");
        }
    }
}
