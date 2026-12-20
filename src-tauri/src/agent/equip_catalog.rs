//! 可装插件目录注入块（v0.10.1 需求5 S3）：给智能体拼消息时，附不附目录、附哪些。
//!
//! 产品语义（用户裁决 Z2=A + 宁缺毋滥）：目录只含按「当前项目标签 + 这条消息」
//! 在本地货架上匹配出来的候选（[`super::equip_match`]，与前端建议条同一套规则）。
//! - **首条消息**：附「项目标签 + 候选目录」，明确要求智能体对照项目评估一次；
//!   项目有具体标签而本地候选不足 3 件时，再按具体标签（最多 5 个，放在同一次
//!   检索里彼此做交叉）检索一次（[`super::equip_search`]，有 10 分钟缓存），把
//!   第三方候选一并放进目录。检索是联网操作——带超时，超时就只带本地候选，发送
//!   最多等这一个时限。真项目里
//!   连打标引导（`jishu-cli project tags add` 的写法）一起给；默认空间和分派者的
//!   工作目录不是项目，不给（R1-09）；
//! - **之后的消息**：本地匹配出「这个会话没推过、也没给智能体看过」的新候选时
//!   才附；
//! - **不附**：这个会话已出过卡（到达每会话次数上限）、总开关或会话卡开关关着、
//!   技能安装台账读不出来（已装态不明，不把可能已装的当未装推）。
//!
//! 判定是纯函数（[`plan_attach`]），IO 围着它转。

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::Duration;

use super::command_config::is_transient_session_id;
use super::equip_match::{self, is_generic_tag, rank, Target};
use super::equip_search::{self, InstalledSet, Source};
use super::equipment_db;
use super::internal_prompts::{EQUIP_CATALOG_CLOSE, EQUIP_CATALOG_OPEN, PROMPT_EQUIP_CATALOG};
use super::plugin::market::{is_theme_entry, market_list_curated};
use super::project_profile;

/// 预检索总时限：所有标签并行，发送最多等这么久；超时只带本地候选。
pub const PRE_SEARCH_TIMEOUT: Duration = Duration::from_secs(8);
/// 本地候选不足这么多件才预检索。
pub const PRE_SEARCH_MIN_LOCAL: usize = 3;
/// 最多拿几个具体标签去检索（几个标签放在同一次检索里查，彼此做交叉）。项目标签是
/// 按字母排的，具体标签超过这么多个时排在后面的不查。
pub const PRE_SEARCH_MAX_TAGS: usize = 5;
/// 一轮预检索总共最多带回几件（官方件算在内）。
pub const PRE_SEARCH_LIMIT: usize = 8;

/// 一件候选（官方件或第三方件）。
#[derive(Debug, Clone)]
pub struct Candidate {
    pub r#ref: String,
    pub title: String,
    pub tags: Vec<String>,
    pub description: String,
    pub stars: u8,
    pub score: f64,
    pub official: bool,
    /// 是这一轮预检索带回来的（不在本地货架上）。
    pub from_search: bool,
}

/// 本地匹配的结果。
#[derive(Debug, Clone)]
pub struct LocalScan {
    /// 当前项目的标签（三类来源合并后的）。
    pub tags: Vec<String>,
    /// 这个目录不是真项目（默认空间 / 分派者的工作目录）：不给打标引导、不预检索。
    pub not_a_project: bool,
    /// 命中的候选，分数从高到低，至多「候选目录」上限那么多件。
    pub hits: Vec<Candidate>,
    pub installed: InstalledSet,
}

pub(super) fn installed_pi_refs() -> HashSet<String> {
    match crate::commands::packages::pi_package_installed_sources() {
        Ok(sources) => sources.iter().map(|s| equip_search::pi_ref_of(s)).collect(),
        // 扩展的已装集读不到：本地匹配照做（已装的扩展行上有安装时刻，本来就进不了货架）。
        Err(_) => HashSet::new(),
    }
}

/// 本地匹配：项目标签 + 这条消息 → 货架上对得上的未装件。
pub fn local_scan(
    project_path: &str,
    message: &str,
    installed_curated: &[String],
    installed_skillhub: &[String],
    third_party: bool,
) -> LocalScan {
    let installed = InstalledSet {
        curated: installed_curated.iter().cloned().collect(),
        skillhub: installed_skillhub.iter().cloned().collect(),
        pi: installed_pi_refs(),
    };
    let tags: Vec<String> = project_profile::profile_get(project_path)
        .map(|p| p.tags.into_iter().map(|t| t.tag).collect())
        .unwrap_or_default();

    let mut shelf: Vec<Candidate> = Vec::new();
    for entry in market_list_curated(None) {
        // 可推荐的官方件：非必需、不是主题、没装。
        if entry.required || is_theme_entry(&entry) || installed.curated.contains(&entry.id) {
            continue;
        }
        shelf.push(Candidate {
            r#ref: format!("curated:{}", entry.id),
            title: entry.title.clone(),
            tags: entry.tags.clone(),
            description: entry.description.clone(),
            stars: entry.stars,
            score: entry.stars as f64,
            official: true,
            from_search: false,
        });
    }
    if third_party {
        if let Ok(rows) = equipment_db::tags_list() {
            for row in rows {
                // 只要「见过、没装」的行；有说明、星级够的才进货架。标签可能为
                // 空——货架标签是市场真实分类，没有分类的件照样是候选（资格线
                // 由 rank 统一判：标题或说明为空才排除）。
                if row.installed_at.is_some() || row.stars < 3 || row.description.trim().is_empty()
                {
                    continue;
                }
                let already = match row.r#ref.strip_prefix("skillhub:") {
                    Some(slug) => installed.skillhub.contains(slug),
                    None => row.r#ref.starts_with("pi:") && installed.pi.contains(&row.r#ref),
                };
                if already {
                    continue;
                }
                shelf.push(Candidate {
                    r#ref: row.r#ref.clone(),
                    title: if row.title.trim().is_empty() {
                        row.r#ref.trim_start_matches("skillhub:").to_string()
                    } else {
                        row.title.clone()
                    },
                    tags: row.tags.clone(),
                    description: row.description.clone(),
                    stars: row.stars,
                    score: row
                        .stars_note
                        .trim()
                        .parse::<f64>()
                        .unwrap_or(row.stars as f64),
                    official: false,
                    from_search: false,
                });
            }
        }
    }
    let targets: Vec<Target<'_>> = shelf
        .iter()
        .map(|c| Target {
            r#ref: &c.r#ref,
            tags: &c.tags,
            title: &c.title,
            description: &c.description,
            stars: c.stars,
            quality: c.score,
            kind: None,
        })
        .collect();
    let hits = rank(
        &targets,
        &tags,
        message,
        &HashSet::new(),
        !third_party,
        &HashSet::new(),
        equip_match::rules().limits.catalog,
    );
    let by_ref: HashMap<&str, &Candidate> = shelf.iter().map(|c| (c.r#ref.as_str(), c)).collect();
    let hits = hits
        .iter()
        .filter_map(|h| by_ref.get(h.r#ref.as_str()).copied().cloned())
        .collect();
    LocalScan {
        tags,
        // 分派者的工作目录（hub 自己的 command-center\dispatcher）不是任何人的
        // 项目：和默认空间同等对待（R1-09）——分派者照引导打标会把内部目录
        // 记成项目，有了标签之后每个新任务开头还会白等一次联网预检索。
        not_a_project: crate::project::is_default_workspace(Path::new(project_path))
            || crate::agent_runtime::is_lead_workspace(project_path),
        hits,
        installed,
    }
}

/// 判定要用到的全部事实（纯数据，[`plan_attach`] 只读它们）。
pub struct AttachInput<'a> {
    /// 新会话的第一条消息（会话号还是临时号）。
    pub is_first_message: bool,
    /// 不是真项目（默认空间 / 分派者目录）：不给打标引导，没有候选就不附。
    pub not_a_project: bool,
    /// 本地匹配出的候选（有序）。
    pub local: &'a [Candidate],
    /// 预检索带回来的第三方候选（有序，排在本地候选之后）。
    pub searched: &'a [Candidate],
    /// 这个会话已经出过卡推荐过的 ref。
    pub recommended: &'a HashSet<String>,
    /// 这个会话已推荐的批次 数（每会话次数上限按它算）。
    pub recommended_count: i64,
    pub session_limit: u32,
    /// 目录里已经给智能体看过的候选。
    pub shown: &'a HashSet<String>,
    pub limit: usize,
}

/// 附目录的决定。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attach {
    /// 目录里的候选（有序）。
    pub refs: Vec<String>,
    /// 这一块明确要求智能体对照项目评估一次。
    pub evaluate_once: bool,
    /// 带打标引导。
    pub guide_tagging: bool,
}

/// 要不要预检索：首条消息、项目有具体标签、本地候选不足。
pub fn should_pre_search(
    is_first_message: bool,
    has_specific_tag: bool,
    local_hits: usize,
) -> bool {
    is_first_message && has_specific_tag && local_hits < PRE_SEARCH_MIN_LOCAL
}

/// 判定（纯函数）：这一条消息附不附目录、附哪些。
pub fn plan_attach(input: &AttachInput<'_>) -> Option<Attach> {
    if input.is_first_message {
        // 首条消息：目录 = 本地候选 + 检索到的；真项目带一次打标引导。
        let mut refs: Vec<String> = Vec::new();
        for r#ref in input.local.iter().chain(input.searched).map(|c| &c.r#ref) {
            if refs.len() >= input.limit {
                break;
            }
            if !refs.contains(r#ref) {
                refs.push(r#ref.clone());
            }
        }
        let guide_tagging = !input.not_a_project;
        if refs.is_empty() && !guide_tagging {
            return None;
        }
        return Some(Attach {
            // 没有候选可评估时不硬要评估——只给打标引导。
            evaluate_once: !refs.is_empty(),
            refs,
            guide_tagging,
        });
    }
    // 之后的消息：这个会话已出过卡（到达上限）就不再附。
    if input.recommended_count >= input.session_limit as i64 {
        return None;
    }
    let mut refs: Vec<String> = Vec::new();
    for r#ref in input.local.iter().chain(input.searched).map(|c| &c.r#ref) {
        if refs.len() >= input.limit {
            break;
        }
        if input.recommended.contains(r#ref) || input.shown.contains(r#ref) || refs.contains(r#ref)
        {
            continue;
        }
        refs.push(r#ref.clone());
    }
    if refs.is_empty() {
        return None;
    }
    Some(Attach {
        refs,
        evaluate_once: false,
        guide_tagging: false,
    })
}

/// 目录的一行：官方件列标签，第三方件列「标题：标签」；检索到的注明。
pub fn catalog_line(candidate: &Candidate) -> String {
    let tags = candidate.tags.join("/");
    let state = if candidate.from_search {
        "未装（刚检索到）"
    } else {
        "未装"
    };
    if candidate.official {
        format!(
            "- {} | ★{} | {} | {}",
            candidate.r#ref, candidate.stars, tags, state
        )
    } else {
        format!(
            "- {} | ★{} | {}：{} | {}",
            candidate.r#ref, candidate.stars, candidate.title, tags, state
        )
    }
}

/// 去掉 / 保留 `{{#name}}…{{/name}}` 包住的片段（标记各占一行）。保留时只去掉
/// 标记行；去掉时连同前后的空行一并收拾干净。
fn trim_block(text: &str, open: &str, close: &str, keep: bool) -> String {
    let mut out = String::new();
    let mut skipping = false;
    for line in text.lines() {
        let trimmed = line.trim();
        let is_open = trimmed.contains(open);
        let is_close = trimmed.contains(close);
        if is_open || is_close {
            if !keep && is_open {
                skipping = true;
            }
            if is_close {
                skipping = false;
            }
            // 标记行：保留时去掉标记本身，行里还有别的字就留下。
            if keep {
                let rest = trimmed.replace(open, "").replace(close, "");
                if !rest.is_empty() {
                    out.push_str(&rest);
                    out.push('\n');
                }
            }
            continue;
        }
        if skipping {
            continue;
        }
        out.push_str(line);
        out.push('\n');
    }
    // 片段前后的空行并成一个。
    while out.contains("\n\n\n") {
        out = out.replace("\n\n\n", "\n\n");
    }
    out
}

/// 拼出整块（纯函数）。空串表示不附。
pub fn render_block(
    attach: &Attach,
    project_tags: &[String],
    not_a_project: bool,
    candidates: &[&Candidate],
    cli_path: Option<&str>,
) -> String {
    let turn_note = if attach.evaluate_once {
        "这是新会话的第一条消息：请先对照当前项目判断一次——上面的目录里有没有贴合这条任务的插件；有就输出推荐块，没有就不提。\n\n"
    } else if attach.refs.is_empty() {
        ""
    } else {
        "这一轮出现了新的候选：请对照当前项目和这条消息判断一次，贴合才输出推荐块，拿不准就不提。\n\n"
    };
    let project_tags_line = if not_a_project {
        String::new()
    } else if project_tags.is_empty() {
        "[当前项目标签：还没有]\n".to_string()
    } else {
        format!("[当前项目标签：{}]\n", project_tags.join("、"))
    };
    let by_ref: HashMap<&str, &Candidate> =
        candidates.iter().map(|c| (c.r#ref.as_str(), *c)).collect();
    let catalog_lines: Vec<String> = attach
        .refs
        .iter()
        .filter_map(|r| by_ref.get(r.as_str()).map(|c| catalog_line(c)))
        .collect();
    let cli_path_note = match cli_path {
        Some(path) if !path.trim().is_empty() => {
            format!("（找不到 `jishu-cli` 命令时用 `{}`）", path.trim())
        }
        _ => String::new(),
    };
    let body = PROMPT_EQUIP_CATALOG
        .body()
        .replace("{{turn_note}}", turn_note)
        .replace("{{project_tags}}", &project_tags_line)
        .replace(
            "{{catalog_lines}}",
            &if catalog_lines.is_empty() {
                "（本地没有对得上当前项目与这条消息的候选）".to_string()
            } else {
                catalog_lines.join("\n")
            },
        )
        .replace("{{cli_path_note}}", &cli_path_note);
    let body = trim_block(&body, "{{#project}}", "{{/project}}", attach.guide_tagging);
    format!("{EQUIP_CATALOG_OPEN}{body}{EQUIP_CATALOG_CLOSE}")
}

/// 找不到 `jishu-cli` 命令时的兜底：hub 安装目录下那一份（与 hub 主程序同目录）。
pub fn cli_fallback_path() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let name = if cfg!(windows) {
        "jishu-cli.exe"
    } else {
        "jishu-cli"
    };
    let path = dir.join(name);
    path.is_file().then(|| path.to_string_lossy().to_string())
}

/// 预检索负缓存的键：标签已归一，不带项目——不会把一个项目的失败算到另一个头上。
fn negative_cache_key(tag: &str) -> String {
    format!("{}{tag}", equipment_db::SEARCH_NEGATIVE_KEY_PREFIX)
}

/// 按具体标签各检索一次（并行），带回第三方候选。在阻塞线程上跑：缓存与货架
/// 都要写库。任何一路失败只少几件，不报错。
fn pre_search_blocking(tags: &[String], installed: &InstalledSet) -> Vec<Candidate> {
    pre_search_with_backend(&equip_search::RealBackend, tags, installed)
}

/// [`pre_search_blocking`] 的可注入版（单测给计数替身，不联网）。
///
/// 检索包一层 [`equip_search::CachedBackend`]：同一个标签 10 分钟内直接用上次
/// 的结果，不再联网（「有缓存」——此前只有命令行
/// 接了缓存，hub 这条路每次都联网）。失败 / 超时的标签另记一笔短时负缓存
/// （[`super::equipment_db::SEARCH_NEGATIVE_TTL_MS`]）：断网或市场不通时，
/// 不是每个新对话的第一句都白等满一个超时。
///
/// 几个标签放在同一次检索里查（2026-12-13）：一件东西同时对上项目里几个标签的
/// 排在前面（交叉），分开一个一个查就比不出来。最近失败过的标签这次不拿去查。
fn pre_search_with_backend(
    backend: &dyn equip_search::SearchBackend,
    tags: &[String],
    installed: &InstalledSet,
) -> Vec<Candidate> {
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return Vec::new();
    };
    runtime.block_on(async {
        // 负缓存：最近失败过的查询短时间内不再重试联网，当这一路查不到。
        let live: Vec<String> = tags
            .iter()
            .filter(|tag| {
                let remembered = equipment_db::search_negative_get(&negative_cache_key(tag));
                if remembered {
                    log::info!(
                        "[equip-recommend] 「{tag}」最近一次预检索没查成，{} 分钟内不再重试联网",
                        equipment_db::SEARCH_NEGATIVE_TTL_MS / 60_000
                    );
                }
                !remembered
            })
            .cloned()
            .collect();
        if live.is_empty() {
            return Vec::new();
        }
        // 借用提前借好：缓存层要一直借着出口，检索那一步借着缓存层。
        let ports = equip_search::db_ports(backend);
        let cached = equip_search::CachedBackend::new(backend, &ports);
        let ports = equip_search::db_ports(&cached);
        let report =
            equip_search::search(&live, Source::All, PRE_SEARCH_LIMIT, installed, &ports).await;
        // 没查成的标签各记一笔短时负缓存（旁路资产：写失败只少一层保护）。
        for tag in &report.failed_keywords {
            equipment_db::search_negative_put(&negative_cache_key(tag));
        }
        report
            .items
            .into_iter()
            .filter(|hit| hit.source != "curated")
            .map(|hit| Candidate {
                r#ref: hit.r#ref,
                title: hit.title,
                tags: vec![hit.matched_keyword],
                description: hit.description,
                stars: hit.stars,
                score: hit.score.unwrap_or(0.0),
                official: false,
                from_search: true,
            })
            .collect()
    })
}

struct Prepared {
    scan: LocalScan,
    recommended: HashSet<String>,
    recommended_count: i64,
    shown: HashSet<String>,
}

/// 拼装入口：返回这一条消息要附的目录块，空串 = 不附。
/// 调用方给新会话传临时会话号（`pending-…`）——据此认出「首条消息」。
pub async fn compose_block(
    installed_curated: &[String],
    session_id: &str,
    project_path: &str,
    message: &str,
) -> String {
    // 开关关着不附（默认关闭；用户打开后才开始）。
    let cfg = crate::hub::equip_recommend_config();
    if !(cfg.enabled && cfg.session_card) {
        return String::new();
    }
    // 技能台账读不出来 = 已装态不明：不给推荐清单，照常发消息。
    let installed_skillhub: Vec<String> = match super::skillhub::skillhub_installed() {
        Ok(installed) => installed.keys().cloned().collect(),
        Err(e) => {
            log::warn!("[equip-recommend] 技能安装台账读不出来，这一条不带推荐清单: {e}");
            return String::new();
        }
    };
    let (project, message, installed_curated, session) = (
        project_path.to_string(),
        message.to_string(),
        installed_curated.to_vec(),
        session_id.to_string(),
    );
    let third_party = cfg.third_party;
    let prepared = tauri::async_runtime::spawn_blocking(move || {
        let scan = local_scan(
            &project,
            &message,
            &installed_curated,
            &installed_skillhub,
            third_party,
        );
        let recommended: HashSet<String> = equipment_db::recommended_list(&session)
            .unwrap_or_default()
            .into_iter()
            .collect();
        let recommended_count = equipment_db::recommended_batch_count(&session).unwrap_or(0);
        let shown: HashSet<String> = equipment_db::shown_list(&session)
            .unwrap_or_default()
            .into_iter()
            .collect();
        Prepared {
            scan,
            recommended,
            recommended_count,
            shown,
        }
    })
    .await;
    let Ok(prepared) = prepared else {
        return String::new();
    };
    let Prepared {
        scan,
        recommended,
        recommended_count,
        shown,
    } = prepared;

    let is_first_message = is_transient_session_id(session_id);
    let specific: Vec<String> = scan
        .tags
        .iter()
        .filter(|t| !is_generic_tag(t))
        .cloned()
        .collect();
    let mut searched: Vec<Candidate> = Vec::new();
    // 分派者目录 / 默认空间不是项目：不预检索（R1-09）。
    if !scan.not_a_project
        && should_pre_search(is_first_message, !specific.is_empty(), scan.hits.len())
    {
        let tags: Vec<String> = specific.iter().take(PRE_SEARCH_MAX_TAGS).cloned().collect();
        log::info!(
            "[equip-recommend] 首条消息本地候选 {} 件，按具体标签预检索：{}",
            scan.hits.len(),
            tags.join("、")
        );
        let installed = scan.installed.clone();
        let timeout_tags = tags.clone();
        let lookup =
            tauri::async_runtime::spawn_blocking(move || pre_search_blocking(&tags, &installed));
        match tokio::time::timeout(PRE_SEARCH_TIMEOUT, lookup).await {
            Ok(Ok(hits)) => searched = hits,
            Ok(Err(e)) => log::warn!("[equip-recommend] 预检索没跑成，只带本地候选: {e}"),
            Err(_) => {
                log::info!(
                    "[equip-recommend] 预检索 {} 秒内没有返回，只带本地候选",
                    PRE_SEARCH_TIMEOUT.as_secs()
                );
                // 总时限到了：这几个标签记成「最近失败」，短时间内不再重试联网。
                for tag in &timeout_tags {
                    equipment_db::search_negative_put(&negative_cache_key(tag));
                }
            }
        }
    }

    let limit = equip_match::rules().limits.catalog;
    let attach = plan_attach(&AttachInput {
        is_first_message,
        not_a_project: scan.not_a_project,
        local: &scan.hits,
        searched: &searched,
        recommended: &recommended,
        recommended_count,
        session_limit: cfg.session_limit,
        shown: &shown,
        limit,
    });
    let Some(attach) = attach else {
        return String::new();
    };
    if !attach.refs.is_empty() {
        let session = session_id.to_string();
        let refs = attach.refs.clone();
        // 记「已看过」：之后只在有新候选时才再附。失败不影响这一条。
        let _ =
            tauri::async_runtime::spawn_blocking(move || equipment_db::shown_add(&session, &refs))
                .await;
    }
    let candidates: Vec<&Candidate> = scan.hits.iter().chain(searched.iter()).collect();
    render_block(
        &attach,
        &scan.tags,
        scan.not_a_project,
        &candidates,
        cli_fallback_path().as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn candidate(r#ref: &str, official: bool, from_search: bool) -> Candidate {
        Candidate {
            r#ref: r#ref.to_string(),
            title: r#ref.to_string(),
            tags: vec!["标签".to_string()],
            description: "说明".to_string(),
            stars: 5,
            score: 5.0,
            official,
            from_search,
        }
    }

    fn plan(
        is_first_message: bool,
        not_a_project: bool,
        local: &[Candidate],
        shown: &[&str],
        recommended: &[&str],
        recommended_count: i64,
        session_limit: u32,
    ) -> Option<Attach> {
        let recommended: HashSet<String> = recommended.iter().map(|s| s.to_string()).collect();
        let shown: HashSet<String> = shown.iter().map(|s| s.to_string()).collect();
        plan_attach(&AttachInput {
            is_first_message,
            not_a_project,
            local,
            searched: &[],
            recommended: &recommended,
            recommended_count,
            session_limit,
            shown: &shown,
            limit: 8,
        })
    }

    /// 目录注入判定（B01-CU-11）。
    #[test]
    fn attach_decision() {
        let a = candidate("curated:a", true, false);
        let b = candidate("skillhub:b", false, false);
        let none: Vec<Candidate> = Vec::new();

        // 首条消息：必附（本地候选够不够都附）。
        let first = plan(true, false, &[a.clone(), b.clone()], &[], &[], 0, 1).unwrap();
        assert_eq!(first.refs, ["curated:a", "skillhub:b"]);
        assert!(first.evaluate_once && first.guide_tagging);
        // 首条消息、本地候选不够：照样附（预检索另行触发，见 should_pre_search）。
        let thin = plan(true, false, &[a.clone()], &[], &[], 0, 1).unwrap();
        assert_eq!(thin.refs, ["curated:a"]);
        // 首条消息、真项目、什么候选都没有：只给打标引导，不硬要评估。
        let guide_only = plan(true, false, &none, &[], &[], 0, 1).unwrap();
        assert!(
            guide_only.refs.is_empty() && guide_only.guide_tagging && !guide_only.evaluate_once
        );
        // 默认空间的第一条、没有候选：不附（没有项目可打标）。
        assert!(plan(true, true, &none, &[], &[], 0, 1).is_none());
        // 默认空间的第一条、输入命中了候选：附，但不带打标引导。
        let default_space = plan(true, true, &[a.clone()], &[], &[], 0, 1).unwrap();
        assert_eq!(default_space.refs, ["curated:a"]);
        assert!(!default_space.guide_tagging);

        // 之后：有没推过、没看过的新候选才附。
        let later = plan(
            false,
            false,
            &[a.clone(), b.clone()],
            &["curated:a"],
            &[],
            0,
            1,
        )
        .unwrap();
        assert_eq!(later.refs, ["skillhub:b"], "看过的不再出现");
        assert!(!later.evaluate_once && !later.guide_tagging);
        // 之后：全是看过的 / 推过的 → 不附。
        assert!(plan(
            false,
            false,
            &[a.clone(), b.clone()],
            &["curated:a", "skillhub:b"],
            &[],
            0,
            1
        )
        .is_none());
        assert!(
            plan(false, false, &[a.clone()], &[], &["curated:a"], 0, 1).is_none(),
            "推过没装的不出现"
        );
        // 之后：没有新候选 → 不附。
        assert!(plan(false, false, &none, &[], &[], 0, 1).is_none());
        // 已达每会话次数上限 → 不附（即使有新候选）。
        assert!(plan(false, false, &[a.clone()], &[], &[], 1, 1).is_none());
        assert!(
            plan(false, false, &[a.clone()], &[], &[], 1, 5).is_some(),
            "上限调高了就还能附"
        );
    }

    /// 预检索的触发条件：首条消息 + 项目有具体标签 + 本地候选不足 3 件。
    #[test]
    fn pre_search_is_triggered_only_when_needed() {
        assert!(should_pre_search(true, true, 0));
        assert!(should_pre_search(true, true, 2));
        assert!(!should_pre_search(true, true, 3), "本地候选够了不检索");
        assert!(
            !should_pre_search(true, false, 0),
            "没有具体标签（只有泛标签 / 没标签）不检索"
        );
        assert!(!should_pre_search(false, true, 0), "之后的消息不检索");
    }

    /// 拼出来的块：首条消息带项目标签、评估要求、打标命令写法；默认空间不带打标
    /// 引导；之后的消息不带「第一条消息」那句；占位符全部填掉。
    #[test]
    fn rendered_block_carries_tags_evaluation_and_tagging_command() {
        let a = candidate("curated:pi-lens", true, false);
        let s = candidate("skillhub:rust-helper", false, true);
        let first = Attach {
            refs: vec!["curated:pi-lens".into(), "skillhub:rust-helper".into()],
            evaluate_once: true,
            guide_tagging: true,
        };
        let block = render_block(
            &first,
            &["rust".to_string(), "开发".to_string()],
            false,
            &[&a, &s],
            Some(r"D:\Apps\jishu-cli.exe"),
        );
        assert!(block.starts_with(EQUIP_CATALOG_OPEN) && block.ends_with(EQUIP_CATALOG_CLOSE));
        assert!(block.contains("第一条消息"), "首条消息明确要求评估一次");
        assert!(block.contains("[当前项目标签：rust、开发]"));
        assert!(block.contains("- curated:pi-lens | ★5 | 标签 | 未装"));
        assert!(block.contains(
            "- skillhub:rust-helper | ★5 | skillhub:rust-helper：标签 | 未装（刚检索到）"
        ));
        assert!(
            block.contains("jishu-cli project tags add"),
            "连打标命令的写法一起给"
        );
        assert!(
            block.contains("jishu-cli equip search"),
            "话术 v4：改成检索命令"
        );
        assert!(
            block.contains(r"D:\Apps\jishu-cli.exe"),
            "找不到命令时的兜底写法"
        );
        assert!(
            !block.contains("联网查技能市场"),
            "旧的「自己去联网逛网站」不在了"
        );
        assert!(!block.contains("3~6 件"), "「一次 3~6 件为宜」不在了");
        assert!(!block.contains("{{"), "占位符与裁剪标记全部处理掉：{block}");

        // 默认空间：没有项目标签行、没有打标引导。
        let default_space = Attach {
            refs: vec!["curated:pi-lens".into()],
            evaluate_once: true,
            guide_tagging: false,
        };
        let block = render_block(&default_space, &[], true, &[&a], None);
        assert!(!block.contains("[当前项目标签"));
        assert!(!block.contains("project tags add"));
        assert!(block.contains("jishu-cli equip search"), "检索命令照给");
        assert!(!block.contains("{{"));

        // 之后的消息：带「新的候选」的说明，不带「第一条消息」。
        let later = Attach {
            refs: vec!["curated:pi-lens".into()],
            evaluate_once: false,
            guide_tagging: false,
        };
        let block = render_block(&later, &["rust".to_string()], false, &[&a], None);
        assert!(block.contains("新的候选") && !block.contains("第一条消息"));
        // 真项目但还没有标签：标签行如实写「还没有」。
        let guide_only = Attach {
            refs: vec![],
            evaluate_once: false,
            guide_tagging: true,
        };
        let block = render_block(&guide_only, &[], false, &[&a], None);
        assert!(block.contains("[当前项目标签：还没有]"));
        assert!(block.contains("（本地没有对得上当前项目与这条消息的候选）"));
    }

    /// 本地匹配：项目标签 + 这条消息 → 货架上对得上的未装件（真项目目录 + 临时库）。
    #[test]
    fn local_scan_matches_project_tags_and_message() {
        let _guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        let db = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_EQUIPMENT_DB", db.path().join("equipment.db"));
        equipment_db::ensure_schema().unwrap();
        // 临时项目：纯 rust 库 → 标签 rust、开发。
        let project = tempfile::tempdir().unwrap();
        std::fs::write(
            project.path().join("Cargo.toml"),
            "[package]\nname = \"lib\"\n",
        )
        .unwrap();
        let project_path = project.path().to_string_lossy().to_string();
        // 货架：一件对得上的第三方（rust）、一件装了的、一件没有说明的。
        for (r#ref, desc, installed_at) in [
            ("skillhub:rust-helper", "rust 项目的测试助手", None),
            ("skillhub:installed-one", "装了的技能", Some(1)),
            ("skillhub:no-desc", "", None),
        ] {
            equipment_db::shelf_seen(&equipment_db::SeenItem {
                r#ref,
                title: r#ref.trim_start_matches("skillhub:"),
                tags: &["rust".to_string()],
                stars: 4,
                stars_basis: "skillhub-score",
                stars_note: "1200",
                description: desc,
                downloads: None,
            })
            .unwrap();
            if installed_at.is_some() {
                equipment_db::record_install(r#ref, "manual", None, None).unwrap();
            }
        }
        // 标签为空（市场没给分类）但标题与说明都有的行：也是货架候选——资格线
        // 不再要求第三方件有标签（v0.10.1 需求5 改动2）。
        equipment_db::shelf_seen(&equipment_db::SeenItem {
            r#ref: "skillhub:no-category",
            title: "no-category",
            tags: &[],
            stars: 4,
            stars_basis: "skillhub-score",
            stars_note: "1200",
            description: "rust 的另一件助手",
            downloads: None,
        })
        .unwrap();

        // 空输入：只有写后诊断对得上「开发」，加上货架上的 rust 件。
        let scan = local_scan(&project_path, "", &[], &[], true);
        assert_eq!(scan.tags, ["rust", "开发"]);
        let refs = scan
            .hits
            .iter()
            .map(|h| h.r#ref.as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            refs,
            [
                "skillhub:no-category",
                "skillhub:rust-helper",
                "curated:pi-lens"
            ]
        );
        assert!(!scan.not_a_project);
        // 分派者的工作目录（hub 内部目录）：和默认空间同等对待（R1-09）。
        let scan = local_scan(
            &crate::agent_runtime::lead_workspace_dir().to_string_lossy(),
            "",
            &[],
            &[],
            true,
        );
        assert!(scan.not_a_project);
        // 输入「做完提醒我」：桌面通知排最前。
        let scan = local_scan(&project_path, "做完提醒我", &[], &[], true);
        assert_eq!(scan.hits[0].r#ref, "curated:session.desktop-notify");
        // 已装的官方件不出现；不含第三方时只有官方件。
        let scan = local_scan(&project_path, "", &["pi-lens".to_string()], &[], false);
        assert!(scan
            .hits
            .iter()
            .all(|h| h.official && h.r#ref != "curated:pi-lens"));
        // 默认空间（没有项目）+ 空输入：什么都不出。
        let empty = tempfile::tempdir().unwrap();
        let scan = local_scan(&empty.path().to_string_lossy(), "", &[], &[], true);
        assert!(scan.hits.is_empty());
        std::env::remove_var("JISHU_EQUIPMENT_DB");
    }

    /// 计数替身数据源：记技能市场被拿什么词查过几次；可以让它全失败，或只对某一个
    /// 词失败。全内存，不联网。
    struct CountingBackend {
        skillhub_calls: std::sync::atomic::AtomicUsize,
        asked: std::sync::Mutex<Vec<String>>,
        fail_all: bool,
        fail_for: &'static str,
    }

    impl CountingBackend {
        fn new(fail_all: bool, fail_for: &'static str) -> Self {
            CountingBackend {
                skillhub_calls: std::sync::atomic::AtomicUsize::new(0),
                asked: std::sync::Mutex::new(Vec::new()),
                fail_all,
                fail_for,
            }
        }

        fn skillhub_calls(&self) -> usize {
            self.skillhub_calls
                .load(std::sync::atomic::Ordering::SeqCst)
        }

        fn asked(&self) -> Vec<String> {
            self.asked.lock().unwrap_or_else(|e| e.into_inner()).clone()
        }
    }

    impl equip_search::SearchBackend for CountingBackend {
        fn skillhub_page(
            &self,
            keyword: &str,
            _page_size: u32,
        ) -> equip_search::Query<'_, Result<Vec<crate::agent::skillhub::SkillhubEntry>, String>>
        {
            self.skillhub_calls
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.asked
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(keyword.to_string());
            if self.fail_all || keyword == self.fail_for {
                Box::pin(async { Err("网络不通".to_string()) })
            } else {
                let entries = vec![crate::agent::skillhub::SkillhubEntry {
                    slug: format!("{keyword}-helper"),
                    name: format!("{keyword} 助手"),
                    description: format!("{keyword} 项目的测试助手"),
                    category: String::new(),
                    sub_categories: Vec::new(),
                    downloads: None,
                    score: serde_json::json!(1200),
                    version: String::new(),
                    requires_api_key: false,
                    publisher_verified: false,
                    publisher_name: String::new(),
                }];
                Box::pin(async move { Ok(entries) })
            }
        }

        fn piindex(
            &self,
        ) -> equip_search::Query<'_, Result<Vec<crate::agent::piindex::PiindexEntry>, String>>
        {
            Box::pin(async { Ok(Vec::new()) })
        }
    }

    /// 预检索走缓存层（R1-08）：同一个标签 10 分钟内第二次不再联网；失败记短时
    /// 负缓存，短时间内同一个查询不再重试联网。
    #[test]
    fn pre_search_goes_through_the_cache_and_remembered_failures() {
        let _guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        let db = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_EQUIPMENT_DB", db.path().join("equipment.db"));
        equipment_db::ensure_schema().unwrap();
        let installed = InstalledSet::default();

        // 成功的那一路：结果进 10 分钟缓存——第二次调用不再联网。
        let backend = CountingBackend::new(false, "");
        let tags = ["rust".to_string()];
        let first = pre_search_with_backend(&backend, &tags, &installed);
        assert_eq!(first.len(), 1, "查到的第三方件带回来");
        assert!(first[0].from_search);
        assert_eq!(first[0].r#ref, "skillhub:rust-helper");
        let second = pre_search_with_backend(&backend, &tags, &installed);
        assert_eq!(second.len(), 1, "缓存里的结果原样带回");
        assert_eq!(backend.skillhub_calls(), 1, "第二次走缓存，不再联网");

        // 失败的那一路：记短时负缓存——短时间内同一个查询不再重试联网。
        let failing = CountingBackend::new(true, "");
        let tags = ["python".to_string()];
        assert!(
            pre_search_with_backend(&failing, &tags, &installed).is_empty(),
            "查不到就不带"
        );
        assert!(
            pre_search_with_backend(&failing, &tags, &installed).is_empty(),
            "负缓存期间还是查不到"
        );
        assert_eq!(
            failing.skillhub_calls(),
            1,
            "失败记了负缓存：第二次不重试联网"
        );
        std::env::remove_var("JISHU_EQUIPMENT_DB");
    }

    /// 几个标签一起查（彼此做交叉）；只把真没查成的那个标签记成「最近失败」——
    /// 查成了的那个不受牵连。
    #[test]
    fn tags_are_searched_together_and_only_the_failed_one_is_remembered() {
        let _guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        let db = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_EQUIPMENT_DB", db.path().join("equipment.db"));
        equipment_db::ensure_schema().unwrap();
        let installed = InstalledSet::default();
        let backend = CountingBackend::new(false, "tauri");
        let tags = ["rust".to_string(), "tauri".to_string()];

        let found = pre_search_with_backend(&backend, &tags, &installed);
        assert_eq!(
            found.iter().map(|c| c.r#ref.as_str()).collect::<Vec<_>>(),
            ["skillhub:rust-helper"],
            "一次检索带上两个标签；tauri 没查成，rust 照常带回"
        );
        assert_eq!(backend.asked(), ["rust", "tauri"], "两个标签在同一次检索里");

        // 第二次：tauri 在负缓存里不拿去查；rust 照常（结果在 10 分钟缓存里，也不联网）。
        // 负缓存要是不管用，tauri 会被再问一次——联网次数就变成 3。
        let again = pre_search_with_backend(&backend, &tags, &installed);
        assert_eq!(
            again.iter().map(|c| c.r#ref.as_str()).collect::<Vec<_>>(),
            ["skillhub:rust-helper"]
        );
        assert_eq!(backend.skillhub_calls(), 2, "tauri 不重试，rust 走缓存");
        std::env::remove_var("JISHU_EQUIPMENT_DB");
    }

    /// 分派者（主智能体）的工作目录不是项目（R1-09）：首条消息不附打标引导、
    /// 不预检索——和默认空间同等对待；真项目在同一条消息下照常拿到打标引导。
    #[tokio::test]
    async fn dispatcher_workspace_is_not_treated_as_a_project() {
        let _guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        let dir = tempfile::tempdir().unwrap();
        crate::hub::set_state_dir_for_test(Some(dir.path().to_path_buf()));
        crate::hub::set_equip_recommend_config(Some(true), Some(true), None, None, None, None)
            .unwrap();
        let lead = crate::agent_runtime::lead_workspace_dir();
        let lead = lead.to_string_lossy().to_string();
        // 货架空、没有标签：旧逻辑在这里会拿到「只给打标引导」的目录块，
        // 分派者照做就会把 hub 自己的内部目录记成一个项目。
        let block = compose_block(&[], "pending-x", &lead, "随便看一眼").await;
        assert!(block.is_empty(), "分派者目录不是项目，不附任何块: {block}");
        // 对照：真项目（哪怕认不出技术栈）照常拿到打标引导——这条路没被关掉。
        let project = tempfile::tempdir().unwrap();
        let project = project.path().to_string_lossy().to_string();
        let block = compose_block(&[], "pending-x", &project, "随便看一眼").await;
        assert!(
            block.contains("jishu-cli project tags add"),
            "真项目照常拿到打标引导: {block}"
        );
        crate::hub::set_state_dir_for_test(None);
    }

    /// 开关关着：不发任何请求、不读台账，直接不附（B01-CU-1 的后端一侧）。
    #[tokio::test]
    async fn nothing_is_attached_while_the_switch_is_off() {
        let _guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        crate::hub::set_state_dir_for_test(Some(dir.path().to_path_buf()));
        // 从没设置过 = 关。
        assert!(compose_block(&[], "pending-x", "Z:/ nowhere", "做完提醒我")
            .await
            .is_empty());
        crate::hub::set_equip_recommend_config(Some(true), Some(false), None, None, None, None)
            .unwrap();
        assert!(
            compose_block(&[], "pending-x", "Z:/ nowhere", "做完提醒我")
                .await
                .is_empty(),
            "会话卡开关关着也不附"
        );
        crate::hub::set_state_dir_for_test(None);
    }
}
