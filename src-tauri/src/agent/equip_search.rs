//! 插件 / 技能检索（v0.10.1 需求5 H4）：`jishu-cli equip search` 与新会话首条
//! 消息的预检索调的是这同一个函数——以后输入框联网检索也是它。
//!
//! 产品语义（用户裁决 Z1=A）：hub 给智能体一个现成的检索能力，一次查完技能市场
//! 与扩展库，查到的记进货架（标签 = 市场给的分类；靠哪个关键词找到的只进日志，
//! 不再入库——检索词当标签曾把货架污染成推荐跑偏的根因），下次本地就匹配得到，
//! 不用智能体自己去联网逛网站。
//!
//! 一轮检索的环节：
//! - **整理**：去空白、转小写、去重；不合格的丢掉并说明原因；一个都不剩就返回
//!   空并说明原因；
//! - **官方件（本地）**：标签 / 名称 / 说明命中任一关键词的、可推荐的官方件；
//! - **技能市场（联网）**：每个关键词各查一次（按评分排序，每次取前 8），并行，
//!   单次超时 8 秒；按 slug 去重；记下是哪个关键词找到它的；
//! - **扩展库（本地缓存）**：关键词在名称 / 包名 / 搜索词 / 中文说明里命中即入选；
//! - **过滤**：没有一句话说明的不返回；技能市场评分排在本次结果后半的不返回；
//! - **汇总**：官方件在前；第三方按信号（技能市场评分、扩展的周下载 / star）从高
//!   到低；技能和扩展各占不超过一半名额；
//! - **失败**：哪一路失败都不影响其它路，结果里写明哪一路没查成；全失败返回空加
//!   原因，不 panic；
//! - **缓存**：同一组关键词 10 分钟内直接用上次的结果；
//! - **副作用**：查到的未装第三方件写进本地货架。
//!
//! 可测性：网络、缓存、货架三个出口都经 [`SearchPorts`] 注入——单测用计数替身，
//! 不联网、不碰用户的 equipment.db。

use std::collections::HashSet;
use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;

use super::equip_match::{fold, term_hits};
use super::equipment_db;
use super::piindex::PiindexEntry;
use super::plugin::market::{is_theme_entry, market_list_curated};
use super::skillhub::SkillhubEntry;

/// 一次最多几个关键词。
pub const MAX_KEYWORDS: usize = 5;
/// 每个关键词至少几个字符。
pub const MIN_KEYWORD_CHARS: usize = 2;
/// 默认返回几件、上限几件（u8：命令行的 --limit 就是这个类型）。
pub const DEFAULT_LIMIT: u8 = 8;
pub const MAX_LIMIT: u8 = 20;
/// 技能市场每个关键词取评分前几。
pub const SKILLHUB_PER_QUERY: u32 = 8;
/// 单路联网等多久（秒）。
pub const TIMEOUT_SECS: u64 = 8;

/// 数据源方法的返回类型（pub：[`SearchBackend`] 是公开出口，替身数据源要拼这个签名）。
pub type Query<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// 两处数据源的取数出口（真实现走网络与缓存目录；测试给替身）。
pub trait SearchBackend: Send + Sync {
    fn skillhub(&self, keyword: &str) -> Query<'_, Result<Vec<SkillhubEntry>, String>>;
    fn piindex(&self) -> Query<'_, Result<Vec<PiindexEntry>, String>>;
}

/// 真实数据源：技能市场列表接口（关键词、按评分排序）与扩展库整份目录。
pub struct RealBackend;

impl SearchBackend for RealBackend {
    fn skillhub(&self, keyword: &str) -> Query<'_, Result<Vec<SkillhubEntry>, String>> {
        // 关键词先拿成自己的：返回的 future 只能借用 `self`，不能带调用方那个 &str。
        let keyword = keyword.to_string();
        Box::pin(async move {
            super::skillhub::skillhub_list(None, Some(&keyword), 1, SKILLHUB_PER_QUERY)
                .await
                .map(|r| r.entries)
        })
    }

    fn piindex(&self) -> Query<'_, Result<Vec<PiindexEntry>, String>> {
        Box::pin(async move { super::piindex::piindex_entries().await })
    }
}

/// 检索要用的外围出口。生产接 equipment.db（缓存表与货架行）；测试给内存实现。
pub struct SearchPorts<'a> {
    pub backend: &'a dyn SearchBackend,
    /// 取没过期的缓存（JSON 原文）；没有返回 None。
    pub cache_get: Box<dyn Fn(&str) -> Option<String> + Sync + 'a>,
    /// 写缓存（旁路资产，失败不影响检索）。
    pub cache_put: Box<dyn Fn(&str, &str) + Sync + 'a>,
    /// 查到的未装第三方件记进货架。
    pub seen: Box<dyn Fn(&SeenHit<'_>) -> Result<(), String> + Sync + 'a>,
    /// 单路联网等多久；到点放弃那一路，其余照常。
    pub timeout: Duration,
}

/// 一件查到的第三方件（给货架用的字段）。
pub struct SeenHit<'a> {
    pub r#ref: &'a str,
    pub title: &'a str,
    /// 市场给的分类（技能市场 subCategories 的中文名 / 扩展库 category 拆开）
    /// ——检索词不再入库（v0.10.1 需求5 改动2），排查线索在 search 里记日志。
    pub tags: &'a [String],
    pub stars: u8,
    pub stars_basis: &'a str,
    pub stars_note: &'a str,
    pub description: &'a str,
    /// 技能市场的总下载量（扩展库没有）。
    pub downloads: Option<i64>,
}

/// 生产出口：缓存与货架都落在 equipment.db；单路等 [`TIMEOUT_SECS`] 秒。
pub fn db_ports(backend: &dyn SearchBackend) -> SearchPorts<'_> {
    SearchPorts {
        backend,
        cache_get: Box::new(|key| equipment_db::search_cache_get(key)),
        cache_put: Box::new(|key, payload| equipment_db::search_cache_put(key, payload)),
        seen: Box::new(|hit| {
            equipment_db::shelf_seen(&equipment_db::SeenItem {
                r#ref: hit.r#ref,
                title: hit.title,
                tags: hit.tags,
                stars: hit.stars,
                stars_basis: hit.stars_basis,
                stars_note: hit.stars_note,
                description: hit.description,
                downloads: hit.downloads,
            })
        }),
        timeout: Duration::from_secs(TIMEOUT_SECS),
    }
}

/// 带缓存的数据源：同一个关键词 10 分钟内直接用上次的结果，不再联网。
pub struct CachedBackend<'a> {
    inner: &'a dyn SearchBackend,
    cache_get: &'a (dyn Fn(&str) -> Option<String> + Sync),
    cache_put: &'a (dyn Fn(&str, &str) + Sync),
    used: Mutex<Vec<String>>,
}

impl<'a> CachedBackend<'a> {
    /// 借用 `ports` 里的两个缓存出口：`ports` 要活得和这个数据源一样久。
    pub fn new(backend: &'a dyn SearchBackend, ports: &'a SearchPorts<'_>) -> Self {
        Self {
            inner: backend,
            cache_get: &*ports.cache_get,
            cache_put: &*ports.cache_put,
            used: Mutex::new(Vec::new()),
        }
    }

    /// 这次检索哪些关键词 / 哪一路用的是缓存（空 = 全是现查的）。
    pub fn cache_hits(&self) -> Vec<String> {
        self.used.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

impl SearchBackend for CachedBackend<'_> {
    fn skillhub(&self, keyword: &str) -> Query<'_, Result<Vec<SkillhubEntry>, String>> {
        let keyword = keyword.to_string();
        Box::pin(async move {
            let key = format!("skillhub:{keyword}");
            if let Some(payload) = (self.cache_get)(&key) {
                if let Ok(entries) = serde_json::from_str::<Vec<SkillhubEntry>>(&payload) {
                    self.used
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push(key);
                    return Ok(entries);
                }
            }
            let result = self.inner.skillhub(&keyword).await;
            if let Ok(entries) = &result {
                if let Ok(payload) = serde_json::to_string(entries) {
                    (self.cache_put)(&key, &payload);
                }
            }
            result
        })
    }

    fn piindex(&self) -> Query<'_, Result<Vec<PiindexEntry>, String>> {
        Box::pin(async move {
            let key = "piindex:list".to_string();
            if let Some(payload) = (self.cache_get)(&key) {
                if let Ok(entries) = serde_json::from_str::<Vec<PiindexEntry>>(&payload) {
                    self.used
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push(key);
                    return Ok(entries);
                }
            }
            let result = self.inner.piindex().await;
            if let Ok(entries) = &result {
                if let Ok(payload) = serde_json::to_string(entries) {
                    (self.cache_put)(&key, &payload);
                }
            }
            result
        })
    }
}

/// 查哪几处：all（默认）= 技能市场 + 扩展库；官方件是本地的，每次都查。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    All,
    Skillhub,
    Piindex,
}

impl Source {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "all" => Some(Self::All),
            "skillhub" => Some(Self::Skillhub),
            "piindex" => Some(Self::Piindex),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Skillhub => "skillhub",
            Self::Piindex => "piindex",
        }
    }
}

/// 已装集（三个来源各一个集合；官方件按 id、技能按 slug、扩展按规范后的 ref）。
#[derive(Debug, Default, Clone)]
pub struct InstalledSet {
    pub curated: HashSet<String>,
    pub skillhub: HashSet<String>,
    pub pi: HashSet<String>,
}

/// npm 源去掉版本段（scoped 包的 `@scope` 不是版本分隔）；git 源不带协议前缀——
/// 与前端已装集的归一规则同一种写法，两边认得出同一件。
pub fn pi_ref_of(source: &str) -> String {
    if let Some(rest) = source.strip_prefix("npm:") {
        let key = match rest.rfind('@') {
            Some(0) | None => rest,
            Some(at) => &rest[..at],
        };
        return format!("pi:npm:{key}");
    }
    // git 源落盘可能带协议前缀（git:https://…），安装命令尾段不带——去掉协议、
    // 留着 `git:`，和前端已装集的归一规则（features/equipment/installed 的
    // piRefOf）同一种写法，两边认得出同一件。
    let bare = source
        .strip_prefix("git:https://")
        .or_else(|| source.strip_prefix("git:http://"))
        .map(|rest| format!("git:{rest}"))
        .unwrap_or_else(|| source.to_string());
    format!("pi:{bare}")
}

/// 一件查到的东西。
#[derive(Debug, Clone, Serialize)]
pub struct SearchHit {
    /// curated:<id> | skillhub:<slug> | pi:<源>——推荐块与安装都认这个写法。
    pub r#ref: String,
    pub title: String,
    pub description: String,
    /// curated | skillhub | piindex
    pub source: &'static str,
    pub stars: u8,
    /// 质量信号的原始数字（技能市场评分 / 扩展的周下载或 star）；官方件没有。
    pub score: Option<f64>,
    /// 靠哪个关键词找到它的。
    pub matched_keyword: String,
    #[serde(rename = "requires_api_key")]
    pub requires_api_key: bool,
    /// 货架标签（市场真实分类）：技能市场是 subCategories 的中文名、扩展库是
    /// category 按「/」拆开。只用于入库，不进对外 JSON。
    #[serde(skip)]
    pub shelf_tags: Vec<String>,
    /// 技能市场的总下载量（扩展库没有总下载量）。只用于入库，不进对外 JSON。
    #[serde(skip)]
    pub downloads: Option<i64>,
}

/// 一轮检索的结果。
#[derive(Debug, Clone, Serialize)]
pub struct SearchReport {
    /// 整理后真正拿去查的关键词。
    pub keywords: Vec<String>,
    pub source: String,
    pub items: Vec<SearchHit>,
    /// 被丢掉的关键词与原因。
    pub rejected: Vec<String>,
    /// 哪一路没查成（空 = 都查成了）。
    pub failed: Vec<String>,
    /// 一个关键词都没剩下，或每一路都没查成且一件都没查到。
    pub all_failed: bool,
}

/// 关键词整理：去空白、转小写、去重；太短的、超量的丢掉并说明原因。
pub fn normalize_keywords(raw: &[String]) -> (Vec<String>, Vec<String>) {
    let mut kept: Vec<String> = Vec::new();
    let mut rejected: Vec<String> = Vec::new();
    for word in raw {
        let word = fold(word.trim());
        if word.is_empty() {
            continue;
        }
        if word.chars().count() < MIN_KEYWORD_CHARS {
            rejected.push(format!(
                "关键词「{word}」太短：至少 {MIN_KEYWORD_CHARS} 个字符"
            ));
        } else if kept.contains(&word) {
            rejected.push(format!("关键词「{word}」重复"));
        } else if kept.len() >= MAX_KEYWORDS {
            rejected.push(format!(
                "关键词「{word}」超出上限：一次最多 {MAX_KEYWORDS} 个"
            ));
        } else {
            kept.push(word);
        }
    }
    (kept, rejected)
}

fn score_of(value: &serde_json::Value) -> f64 {
    value
        .as_f64()
        .or_else(|| value.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
        .unwrap_or(0.0)
}

/// 信号 → 星级：3 星起步，过百 4 星，过千 5 星（两处数据源的评分都是量级很大的
/// 计数，不是五分制）。质量线不靠星级卡——靠同批中位数。
fn stars_for_signal(signal: f64) -> u8 {
    if signal >= 1000.0 {
        5
    } else if signal >= 100.0 {
        4
    } else {
        3
    }
}

fn official_hits(keywords: &[String], installed: &InstalledSet) -> Vec<SearchHit> {
    let mut out = Vec::new();
    for entry in market_list_curated(None) {
        // 可推荐的官方件：非必需、不是主题、没装。
        if entry.required || is_theme_entry(&entry) || installed.curated.contains(&entry.id) {
            continue;
        }
        let haystack = fold(
            &entry
                .tags
                .iter()
                .chain(std::iter::once(&entry.title))
                .chain(std::iter::once(&entry.description))
                .cloned()
                .collect::<Vec<String>>()
                .join("\n"),
        );
        let Some(keyword) = keywords.iter().find(|k| term_hits(&haystack, k)) else {
            continue;
        };
        out.push(SearchHit {
            r#ref: format!("curated:{}", entry.id),
            title: entry.title.clone(),
            description: entry.description.clone(),
            source: "curated",
            stars: entry.stars,
            score: None,
            matched_keyword: keyword.clone(),
            requires_api_key: false,
            shelf_tags: Vec::new(),
            downloads: None,
        });
    }
    out
}

fn skillhub_hits(
    keyword: &str,
    entries: Vec<SkillhubEntry>,
    installed: &InstalledSet,
) -> Vec<(SearchHit, f64)> {
    let mut scored: Vec<(f64, SkillhubEntry)> = entries
        .into_iter()
        .map(|e| (score_of(&e.score), e))
        .filter(|(_, e)| !e.slug.is_empty() && !installed.skillhub.contains(&e.slug))
        .filter(|(_, e)| {
            // 关键词（或缩写同组词）必须真的出现在 slug / 名称 / 说明里——与
            // official_hits / piindex_hits 同一个 term_hits 口径。市场端是模糊
            // 匹配：keyword=react 会带回 reactor-* / reactive-*，keyword=ci 会
            // 带回 cic / cinematic-*（2026-12-13 实测），不校验就会把无关件
            // 连同检索词写进货架（需求5 推荐跑偏的根因）。
            let haystack =
                fold(&[e.slug.clone(), e.name.clone(), e.description.clone()].join("\n"));
            term_hits(&haystack, keyword)
        })
        .collect();
    scored.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.slug.cmp(&b.1.slug)));
    // 评分排在本次结果后半的不返回（至少留一件）；没有一句话说明的不返回。
    // 校验后一件都不剩就返回空——宁缺毋滥，不兜底（E4）。
    let keep = scored.len().div_ceil(2).max(1);
    scored
        .into_iter()
        .take(keep)
        .filter(|(_, e)| !e.description.trim().is_empty())
        .map(|(signal, e)| {
            let title = if e.name.trim().is_empty() {
                e.slug.clone()
            } else {
                e.name.clone()
            };
            (
                SearchHit {
                    r#ref: format!("skillhub:{}", e.slug),
                    title,
                    description: e.description.clone(),
                    source: "skillhub",
                    stars: stars_for_signal(signal),
                    score: Some(signal),
                    matched_keyword: keyword.to_string(),
                    requires_api_key: e.requires_api_key,
                    // 货架标签 = 市场真实分类（subCategories 的中文名）；下载量
                    // 只有技能市场有。
                    shelf_tags: e.sub_categories.clone(),
                    downloads: e.downloads,
                },
                signal,
            )
        })
        .collect()
}

fn piindex_hits(
    keywords: &[String],
    list: &[PiindexEntry],
    installed: &InstalledSet,
) -> Vec<(SearchHit, f64, &'static str)> {
    let mut out = Vec::new();
    for entry in list {
        // 主题不进推荐。
        if entry.kind_label.contains("主题") || entry.description.trim().is_empty() {
            continue;
        }
        let source = match entry.npm_package.as_deref() {
            Some(pkg) if !pkg.is_empty() => pkg.to_string(),
            _ => match entry.install_command.trim().strip_prefix("pi install ") {
                Some(tail) if !tail.is_empty() => tail.trim().to_string(),
                _ => continue,
            },
        };
        let r#ref = pi_ref_of(&source);
        if installed.pi.contains(&r#ref) {
            continue;
        }
        let haystack = fold(
            &[
                entry.name.clone(),
                entry.npm_package.clone().unwrap_or_default(),
                entry.search_text.clone(),
                entry.description.clone(),
            ]
            .join("\n"),
        );
        let Some(keyword) = keywords.iter().find(|k| term_hits(&haystack, k)) else {
            continue;
        };
        let (signal, stars_basis) = match entry.weekly_downloads {
            Some(weekly) => (weekly as f64, "weekly-downloads"),
            None => match entry.stars {
                Some(stars) => (stars as f64, "github-stars"),
                None => (0.0, "signals"),
            },
        };
        // 货架标签 = 扩展库的中文分类（多分类以「/」连接，拆开存）。
        let shelf_tags = entry
            .category
            .split('/')
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(str::to_string)
            .collect::<Vec<String>>();
        out.push((
            SearchHit {
                r#ref,
                title: entry.name.clone(),
                description: entry.description.clone(),
                source: "piindex",
                stars: stars_for_signal(signal),
                score: Some(signal),
                matched_keyword: keyword.clone(),
                requires_api_key: false,
                shelf_tags,
                // 扩展库没有总下载量（只有周下载，已进 stars_note）。
                downloads: None,
            },
            signal,
            stars_basis,
        ));
    }
    out
}

/// 检索：整理 → 官方件（本地）→ 技能市场（并行、各自超时）→ 扩展库 → 过滤 → 汇总。
/// 任何一路失败都不影响其它路；全失败返回空加原因。
pub async fn search(
    raw_keywords: &[String],
    source: Source,
    limit: usize,
    installed: &InstalledSet,
    ports: &SearchPorts<'_>,
) -> SearchReport {
    let (keywords, rejected) = normalize_keywords(raw_keywords);
    let mut report = SearchReport {
        keywords: keywords.clone(),
        source: source.as_str().to_string(),
        items: Vec::new(),
        rejected,
        failed: Vec::new(),
        all_failed: false,
    };
    if keywords.is_empty() {
        report.all_failed = true;
        return report;
    }
    let limit = limit.clamp(1, MAX_LIMIT as usize);

    // 官方件（本地）：永远查得到，不算「路」。
    let mut official = official_hits(&keywords, installed);
    official.truncate(limit);

    // 第三方：每件带着它的信号与星级依据；同一个 ref 只留信号最高的那一次。
    #[allow(clippy::type_complexity)]
    let mut third: Vec<(SearchHit, f64, bool, &'static str)> = Vec::new();
    let push_third = |third: &mut Vec<(SearchHit, f64, bool, &'static str)>,
                      hit: SearchHit,
                      signal: f64,
                      is_skill: bool,
                      basis: &'static str| {
        match third.iter_mut().find(|(h, _, _, _)| h.r#ref == hit.r#ref) {
            // 找到它的关键词记第一个（关键词按顺序处理）。
            Some((_, existing_signal, _, _)) => {
                if signal > *existing_signal {
                    *existing_signal = signal;
                }
            }
            None => third.push((hit, signal, is_skill, basis)),
        }
    };

    let mut routes = 0usize;
    let mut routes_failed = 0usize;
    let timeout = ports.timeout;
    if matches!(source, Source::All | Source::Skillhub) {
        routes += 1;
        let queries: Vec<Query<'_, Result<Vec<SkillhubEntry>, String>>> =
            keywords.iter().map(|k| ports.backend.skillhub(k)).collect();
        let results = futures_util::future::join_all(
            queries
                .into_iter()
                .map(|query| tokio::time::timeout(timeout, query)),
        )
        .await;
        let mut any_ok = false;
        // 同一路只报一次失败（几个关键词各查一次，失败原因通常是同一个）。
        let mut reported = false;
        for (keyword, result) in keywords.iter().zip(results) {
            match result {
                Ok(Ok(entries)) => {
                    any_ok = true;
                    for (hit, signal) in skillhub_hits(keyword, entries, installed) {
                        push_third(&mut third, hit, signal, true, "skillhub-score");
                    }
                }
                Ok(Err(e)) => {
                    if !reported {
                        report.failed.push(format!("skillhub：{e}"));
                        reported = true;
                    }
                }
                Err(_) => {
                    if !reported {
                        report
                            .failed
                            .push(format!("skillhub：{timeout:?} 内没有返回"));
                        reported = true;
                    }
                }
            }
        }
        if !any_ok {
            routes_failed += 1;
        }
    }
    if matches!(source, Source::All | Source::Piindex) {
        routes += 1;
        let mut ok = false;
        match tokio::time::timeout(timeout, ports.backend.piindex()).await {
            Ok(Ok(list)) => {
                ok = true;
                for (hit, signal, basis) in piindex_hits(&keywords, &list, installed) {
                    push_third(&mut third, hit, signal, false, basis);
                }
            }
            Ok(Err(e)) => report.failed.push(format!("piindex：{e}")),
            Err(_) => report
                .failed
                .push(format!("piindex：{timeout:?} 内没有返回")),
        }
        if !ok {
            routes_failed += 1;
        }
    }

    // 副作用：查到的未装第三方件写进货架（旁路资产，失败只记日志）。标签存
    // 市场真实分类；靠哪个关键词找到它不再入库（v0.10.1 需求5 改动2），排查
    // 线索在这里记一笔日志。
    let mut traced: Vec<String> = Vec::new();
    for (hit, _, _, basis) in &third {
        if let Err(e) = (ports.seen)(&SeenHit {
            r#ref: &hit.r#ref,
            title: &hit.title,
            tags: &hit.shelf_tags,
            stars: hit.stars,
            stars_basis: basis,
            stars_note: &hit.score.map(|s| format!("{s}")).unwrap_or_default(),
            description: &hit.description,
            downloads: hit.downloads,
        }) {
            log::warn!("[equip-search] 货架入库失败 ref={}: {e}", hit.r#ref);
        } else {
            traced.push(format!("{}→{}", hit.matched_keyword, hit.r#ref));
        }
    }
    if !traced.is_empty() {
        log::info!(
            "[equip-search] 检索入库 {} 件（关键词→ref）：{}",
            traced.len(),
            traced.join("；")
        );
    }

    // 汇总：第三方按信号从高到低（同信号按 ref）；技能和扩展各占不超过一半名额。
    third.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.r#ref.cmp(&b.0.r#ref)));
    let remaining = limit.saturating_sub(official.len());
    let cap = remaining.div_ceil(2);
    let (mut skills, mut extensions) = (0usize, 0usize);
    for (hit, _, is_skill, _) in third {
        if official.len() >= limit {
            break;
        }
        let used = if is_skill {
            &mut skills
        } else {
            &mut extensions
        };
        if *used >= cap {
            continue;
        }
        *used += 1;
        official.push(hit);
    }
    report.items = official;
    report.all_failed = routes > 0 && routes_failed == routes && report.items.is_empty();
    report
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn skill(slug: &str, description: &str, score: f64) -> SkillhubEntry {
        skill_full(slug, description, score, &[], None)
    }

    /// 带市场真实分类（subCategories 的中文名）与总下载量的技能市场件。
    fn skill_full(
        slug: &str,
        description: &str,
        score: f64,
        sub_categories: &[&str],
        downloads: Option<i64>,
    ) -> SkillhubEntry {
        SkillhubEntry {
            slug: slug.to_string(),
            name: slug.to_string(),
            description: description.to_string(),
            category: String::new(),
            sub_categories: sub_categories.iter().map(|c| c.to_string()).collect(),
            downloads,
            score: serde_json::json!(score),
            version: String::new(),
            requires_api_key: false,
            publisher_verified: false,
            publisher_name: String::new(),
        }
    }

    fn ext(name: &str, pkg: &str, description: &str, weekly: u64, kind: &str) -> PiindexEntry {
        ext_categorized(name, pkg, description, weekly, kind, "")
    }

    /// 带中文分类（多分类以「/」连接，与扩展库接口同一形态）的扩展件。
    fn ext_categorized(
        name: &str,
        pkg: &str,
        description: &str,
        weekly: u64,
        kind: &str,
        category: &str,
    ) -> PiindexEntry {
        PiindexEntry {
            name: name.to_string(),
            description: description.to_string(),
            npm_package: Some(pkg.to_string()),
            github_url: None,
            install_command: format!("pi install {pkg}"),
            category: category.to_string(),
            kind_label: kind.to_string(),
            detail_url: None,
            stars: None,
            weekly_downloads: Some(weekly),
            download_trend: None,
            search_text: String::new(),
        }
    }

    /// 计数替身：记每个关键词查了几次；可以让某一路失败或卡住。全部在内存里，不联网。
    #[derive(Default)]
    struct FakeBackend {
        skillhub_calls: AtomicUsize,
        piindex_calls: AtomicUsize,
        skillhub_fail: Mutex<bool>,
        piindex_fail: Mutex<bool>,
        hang: Mutex<bool>,
    }

    impl SearchBackend for FakeBackend {
        fn skillhub(&self, keyword: &str) -> Query<'_, Result<Vec<SkillhubEntry>, String>> {
            self.skillhub_calls.fetch_add(1, Ordering::SeqCst);
            let keyword = keyword.to_string();
            Box::pin(async move {
                if *self.hang.lock().unwrap_or_else(|e| e.into_inner()) {
                    std::future::pending::<()>().await;
                }
                if *self.skillhub_fail.lock().unwrap_or_else(|e| e.into_inner()) {
                    return Err("网络不可用".to_string());
                }
                Ok(match keyword.as_str() {
                    // 五件取前三（前半），其中一件没有说明 → 最后只剩两件。
                    "rust" => vec![
                        skill_full(
                            "rust-top",
                            "rust 项目的测试助手",
                            900.0,
                            &["代码生成", "测试"],
                            Some(1200),
                        ),
                        skill("rust-nodesc", "", 800.0),
                        skill("shared-kit", "rust 与 tauri 通用的工具集", 700.0),
                        skill("rust-mid", "rust 调试工具", 500.0),
                        skill("rust-low", "rust 代码片段", 10.0),
                    ],
                    // 三件取前两件；shared-kit 也被 rust 找到。
                    "tauri" => vec![
                        skill_full("tauri-kit", "tauri 组件合集", 900.0, &["前端开发"], None),
                        skill("shared-kit", "rust 与 tauri 通用的工具集", 800.0),
                        skill("tauri-low", "tauri 零碎", 100.0),
                    ],
                    // 市场端模糊匹配的真实形态（2026-12-13 实测）：keyword=react
                    // 带回 reactor-* / reactive-*，keyword=ci 带回 cic /
                    // cinematic-* / city-*——名字和说明里根本没有那个词。
                    "react" => vec![
                        skill(
                            "reactor-vessel-procurement-radar",
                            "反应釜招投标商机查询",
                            85000.0,
                        ),
                        skill("reactive-hopcroft", "公众号文章创作-龙虾版", 67035.9),
                        skill("react-video-composer-cn", "react 视频合成助手", 64313.1),
                    ],
                    "ci" => vec![
                        skill("cic", "全国电子印章互认平台", 100000.0),
                        skill("cinematic-comic", "电影级漫画生成", 60011.9),
                        skill(
                            "city-weather-poster-generator-showapi",
                            "城市天气海报生成",
                            50003.2,
                        ),
                    ],
                    _ => vec![],
                })
            })
        }

        fn piindex(&self) -> Query<'_, Result<Vec<PiindexEntry>, String>> {
            self.piindex_calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move {
                if *self.piindex_fail.lock().unwrap_or_else(|e| e.into_inner()) {
                    return Err("piindex 不可达".to_string());
                }
                Ok(vec![
                    ext_categorized(
                        "Rust Lens",
                        "npm:rust-lens",
                        "rust 代码浏览扩展",
                        5000,
                        "扩展包",
                        "开发工具/代码质量",
                    ),
                    ext(
                        "Tauri DevTools",
                        "npm:tauri-devtools",
                        "tauri 开发者工具",
                        200,
                        "扩展包",
                    ),
                    ext("No Desc", "npm:no-desc", "", 9000, "扩展包"),
                    ext("Night Theme", "npm:night-theme", "深色主题包", 9000, "主题"),
                    ext(
                        "Python Kit",
                        "npm:python-kit",
                        "python 工具集",
                        100,
                        "扩展包",
                    ),
                ])
            })
        }
    }

    /// 内存出口：缓存与货架都是内存表——不碰用户的 equipment.db。
    /// 货架行记 (ref, 标签, 说明, 下载量)。
    #[derive(Default)]
    struct Memory {
        cache: Mutex<HashMap<String, String>>,
        seen: Mutex<Vec<(String, Vec<String>, String, Option<i64>)>>,
    }

    impl Memory {
        /// 出口全在内存里；单路时限压到 50 毫秒（「卡住就放弃」的用例不用真等）。
        fn ports<'a>(&'a self, backend: &'a dyn SearchBackend) -> SearchPorts<'a> {
            SearchPorts {
                backend,
                cache_get: Box::new(move |key| {
                    self.cache
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .get(key)
                        .cloned()
                }),
                cache_put: Box::new(move |key, payload| {
                    self.cache
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(key.to_string(), payload.to_string());
                }),
                seen: Box::new(move |hit: &SeenHit<'_>| {
                    self.seen.lock().unwrap_or_else(|e| e.into_inner()).push((
                        hit.r#ref.to_string(),
                        hit.tags.to_vec(),
                        hit.description.to_string(),
                        hit.downloads,
                    ));
                    Ok(())
                }),
                timeout: Duration::from_millis(50),
            }
        }

        fn shelf(&self) -> Vec<(String, Vec<String>, String, Option<i64>)> {
            self.seen.lock().unwrap_or_else(|e| e.into_inner()).clone()
        }
    }

    async fn run(
        raw: &[&str],
        source: Source,
        limit: usize,
        installed: &InstalledSet,
        backend: &FakeBackend,
        memory: &Memory,
    ) -> SearchReport {
        let keywords: Vec<String> = raw.iter().map(|s| s.to_string()).collect();
        search(&keywords, source, limit, installed, &memory.ports(backend)).await
    }

    fn refs(report: &SearchReport) -> Vec<String> {
        report.items.iter().map(|h| h.r#ref.clone()).collect()
    }

    fn set(flag: &Mutex<bool>, value: bool) {
        *flag.lock().unwrap_or_else(|e| e.into_inner()) = value;
    }

    /// 输入整理与失败（B01-CU-8）：太短的、超量的丢掉并说明原因；一个都不剩
    /// 返回空；一路失败不影响其它路且写明；全失败返回空加原因；超时不拖住。
    #[tokio::test]
    async fn keywords_are_normalized_and_failures_are_reported() {
        let backend = FakeBackend::default();
        let memory = Memory::default();

        // 整理：去空白、转小写、去重；太短与超量的说明原因（纯空白不算词，不说明）。
        let (kept, rejected) = normalize_keywords(&[
            "  Rust ".to_string(),
            "rust".to_string(),
            "a".to_string(),
            "   ".to_string(),
            "tauri".to_string(),
            "vue".to_string(),
            "go".to_string(),
            "java".to_string(),
            "php".to_string(),
        ]);
        assert_eq!(
            kept,
            ["rust", "tauri", "vue", "go", "java"],
            "最多 5 个，去重转小写"
        );
        assert_eq!(rejected.len(), 3, "{rejected:?}");
        assert!(
            rejected
                .iter()
                .any(|r| r.contains("「a」") && r.contains("至少 2 个")),
            "{rejected:?}"
        );
        assert!(
            rejected
                .iter()
                .any(|r| r.contains("「rust」") && r.contains("重复")),
            "{rejected:?}"
        );
        assert!(
            rejected
                .iter()
                .any(|r| r.contains("「php」") && r.contains("最多 5 个")),
            "{rejected:?}"
        );

        // 一个都不剩：返回空并说明原因，不发任何请求。
        let empty = run(
            &[" ", "x"],
            Source::All,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert!(empty.all_failed && empty.items.is_empty() && empty.keywords.is_empty());
        assert_eq!(backend.skillhub_calls.load(Ordering::SeqCst), 0);

        // 技能市场失败：官方件与扩展库照常返回，失败的那一路写明。
        set(&backend.skillhub_fail, true);
        let partial = run(
            &["rust", "review"],
            Source::All,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert_eq!(
            refs(&partial),
            ["curated:pi-lens", "pi:npm:rust-lens"],
            "官方件在前，失败不影响其它路"
        );
        assert_eq!(partial.failed.len(), 1);
        assert!(
            partial.failed[0].starts_with("skillhub") && partial.failed[0].contains("网络不可用"),
            "{}",
            partial.failed[0]
        );
        assert!(!partial.all_failed);
        set(&backend.skillhub_fail, false);

        // 扩展库失败：官方件与技能市场照常返回。
        set(&backend.piindex_fail, true);
        let partial = run(
            &["rust", "review"],
            Source::All,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert!(refs(&partial).contains(&"skillhub:rust-top".to_string()));
        assert!(partial.failed.iter().any(|f| f.starts_with("piindex")));
        set(&backend.piindex_fail, false);

        // 全失败：关键词没有任何本地命中、两路都失败 → 空加原因。
        set(&backend.skillhub_fail, true);
        set(&backend.piindex_fail, true);
        let none = run(
            &["zzz-no-such-thing"],
            Source::All,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert!(none.items.is_empty() && none.all_failed);
        assert_eq!(none.failed.len(), 2, "两路都写明：{:?}", none.failed);
        set(&backend.skillhub_fail, false);
        set(&backend.piindex_fail, false);

        // 只查一处：另一处不发请求。
        let before = backend.piindex_calls.load(Ordering::SeqCst);
        run(
            &["rust"],
            Source::Skillhub,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert_eq!(
            backend.piindex_calls.load(Ordering::SeqCst),
            before,
            "--source skillhub 不查扩展库"
        );
    }

    /// 技能市场那一路卡住：到时限就放弃，只带本地与另一路的结果，不拖住。
    #[tokio::test]
    async fn a_hanging_route_gives_up_at_the_timeout() {
        let backend = FakeBackend::default();
        let memory = Memory::default();
        set(&backend.hang, true);
        let report = run(
            &["rust", "review"],
            Source::All,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert!(
            report.items.iter().any(|h| h.r#ref == "curated:pi-lens"),
            "本地候选还在"
        );
        assert!(
            report.items.iter().any(|h| h.r#ref == "pi:npm:rust-lens"),
            "另一路照常"
        );
        assert!(
            report
                .failed
                .iter()
                .any(|f| f.starts_with("skillhub") && f.contains("没有返回")),
            "{:?}",
            report.failed
        );
    }

    /// 过滤与汇总（B01-CU-7）：没有说明的不返回；评分在同批后半的不返回；官方件
    /// 在前；第三方按信号排；技能和扩展各占不超过一半；同一个技能只出现一次。
    #[tokio::test]
    async fn filtering_and_summary() {
        let backend = FakeBackend::default();
        let memory = Memory::default();
        let report = run(
            &["rust", "review"],
            Source::All,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        let got = refs(&report);
        assert_eq!(
            got,
            [
                "curated:pi-lens",
                "pi:npm:rust-lens",
                "skillhub:rust-top",
                "skillhub:shared-kit"
            ],
            "官方件在前，第三方按信号排"
        );
        assert!(report.failed.is_empty(), "{:?}", report.failed);
        // 关键词 review 命中的是官方件（标签里有它），不靠技能市场。
        assert_eq!(report.items[0].matched_keyword, "review");

        // rust-mid 有说明但排在后半；rust-nodesc 在前半但没有说明。
        let three = run(
            &["rust"],
            Source::Skillhub,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert_eq!(refs(&three), ["skillhub:rust-top", "skillhub:shared-kit"]);

        // 名额：limit=3、官方件 1 件 → 剩 2 个名额，技能与扩展各不超过一半（各 1）。
        let tight = run(
            &["rust", "tauri", "review"],
            Source::All,
            3,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        let skills = tight
            .items
            .iter()
            .filter(|h| h.source == "skillhub")
            .count();
        let exts = tight.items.iter().filter(|h| h.source == "piindex").count();
        assert!(
            skills <= 1 && exts <= 1,
            "技能 {skills} 扩展 {exts}：{:?}",
            refs(&tight)
        );

        // 同一个技能被两个关键词找到：只出现一次。
        let both = run(
            &["rust", "tauri"],
            Source::Skillhub,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert_eq!(
            both.items
                .iter()
                .filter(|h| h.r#ref == "skillhub:shared-kit")
                .count(),
            1
        );
        assert_eq!(
            both.items
                .iter()
                .find(|h| h.r#ref == "skillhub:shared-kit")
                .unwrap()
                .matched_keyword,
            "rust"
        );

        // 已装的不再返回：官方件按 id、技能按 slug、扩展按规范后的 ref。
        let installed = InstalledSet {
            curated: ["pi-lens".to_string()].into_iter().collect(),
            skillhub: ["rust-top".to_string()].into_iter().collect(),
            pi: ["pi:npm:rust-lens".to_string()].into_iter().collect(),
        };
        let report = run(
            &["rust", "review"],
            Source::All,
            8,
            &installed,
            &backend,
            &memory,
        )
        .await;
        let got = refs(&report);
        assert!(
            !got.iter().any(|r| r == "curated:pi-lens"
                || r == "skillhub:rust-top"
                || r == "pi:npm:rust-lens"),
            "{got:?}"
        );
    }

    /// 检索缓存（B01-CU-9）：同一组关键词 10 分钟内第二次不发请求；换一组照常发。
    #[tokio::test]
    async fn same_keywords_reuse_the_cached_results() {
        let backend = FakeBackend::default();
        let memory = Memory::default();
        let run_cached = async |raw: &[&str]| {
            let ports = memory.ports(&backend);
            let cached = CachedBackend::new(&backend, &ports);
            let keywords: Vec<String> = raw.iter().map(|s| s.to_string()).collect();
            let report = search(
                &keywords,
                Source::All,
                8,
                &InstalledSet::default(),
                &memory.ports(&cached),
            )
            .await;
            (report, cached.cache_hits())
        };
        let (first, hits) = run_cached(&["rust", "tauri"]).await;
        assert!(hits.is_empty(), "第一次现查：{hits:?}");
        assert_eq!(backend.skillhub_calls.load(Ordering::SeqCst), 2);
        assert_eq!(backend.piindex_calls.load(Ordering::SeqCst), 1);
        let (second, hits) = run_cached(&["rust", "tauri"]).await;
        assert_eq!(refs(&second), refs(&first), "结果一致");
        assert_eq!(hits.len(), 3, "两个关键词 + 扩展库都走缓存：{hits:?}");
        assert_eq!(
            backend.skillhub_calls.load(Ordering::SeqCst),
            2,
            "第二次不发请求"
        );
        assert_eq!(backend.piindex_calls.load(Ordering::SeqCst), 1);
        let (_, hits) = run_cached(&["rust", "vue"]).await;
        assert_eq!(
            hits.len(),
            2,
            "换一组：只有缓存过的那部分命中（rust 与扩展库）：{hits:?}"
        );
        assert_eq!(
            backend.skillhub_calls.load(Ordering::SeqCst),
            3,
            "新关键词照常发"
        );
    }

    /// 检索入库的标签与下载量（改动2 / 改动3）：货架标签存市场真实分类——
    /// 技能市场是 subCategories 的中文名、扩展库是 category 按「/」拆开，
    /// 检索词不再写进标签；技能市场的下载量跟着入库；被过滤掉的不进；
    /// 已装的不进。
    #[tokio::test]
    async fn found_items_join_the_shelf_with_market_categories() {
        let backend = FakeBackend::default();
        let memory = Memory::default();
        run(
            &["rust", "tauri"],
            Source::All,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        let shelf = memory.shelf();
        let row_of = |r#ref: &str| shelf.iter().find(|(r, _, _, _)| r == r#ref).cloned();
        let tags_of = |r#ref: &str| row_of(r#ref).map(|(_, tags, _, _)| tags);
        assert_eq!(
            tags_of("skillhub:rust-top").as_deref(),
            Some(&["代码生成".to_string(), "测试".to_string()][..]),
            "技能市场的件存 subCategories 的中文名"
        );
        assert!(
            !tags_of("skillhub:rust-top")
                .unwrap_or_default()
                .iter()
                .any(|t| t == "rust" || t == "tauri"),
            "检索词不再写进标签"
        );
        assert_eq!(
            tags_of("skillhub:tauri-kit").as_deref(),
            Some(&["前端开发".to_string()][..])
        );
        assert_eq!(
            tags_of("pi:npm:rust-lens").as_deref(),
            Some(&["开发工具".to_string(), "代码质量".to_string()][..]),
            "扩展库的件按「/」拆开分类"
        );
        assert_eq!(
            row_of("skillhub:rust-top").map(|(_, _, _, downloads)| downloads),
            Some(Some(1200)),
            "技能市场的总下载量跟着入库"
        );
        assert_eq!(
            row_of("pi:npm:rust-lens").map(|(_, _, _, downloads)| downloads),
            Some(None),
            "扩展库没有总下载量"
        );
        assert!(tags_of("skillhub:rust-mid").is_none(), "被过滤掉的不进货架");
        // 已装的不进货架。
        let installed = InstalledSet {
            skillhub: ["rust-top".to_string()].into_iter().collect(),
            ..Default::default()
        };
        let memory2 = Memory::default();
        run(&["rust"], Source::All, 8, &installed, &backend, &memory2).await;
        assert!(memory2
            .shelf()
            .iter()
            .all(|(r, _, _, _)| r != "skillhub:rust-top"));
    }

    /// 技能市场那一路的关键词校验（改动1）：市场端是模糊匹配，keyword=react 会
    /// 带回 reactor-* / reactive-*、keyword=ci 会带回 cic / cinematic-*——名字
    /// 和说明里根本没有那个词的一律不返回；一件真命中都没有就如实返回空，
    /// 不兜底（E4）；污染件也不进货架。
    #[tokio::test]
    async fn skillhub_route_keeps_only_real_keyword_hits() {
        let backend = FakeBackend::default();
        let memory = Memory::default();
        let react = run(
            &["react"],
            Source::Skillhub,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert_eq!(
            refs(&react),
            ["skillhub:react-video-composer-cn"],
            "只有名字里真带 react 的那件返回"
        );
        assert_eq!(react.items[0].matched_keyword, "react");
        // 一件真命中都没有：如实返回空——「查成了但没有对得上的」不算失败。
        let ci = run(
            &["ci"],
            Source::Skillhub,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert!(ci.items.is_empty(), "{:?}", refs(&ci));
        assert!(ci.failed.is_empty(), "{:?}", ci.failed);
        assert!(!ci.all_failed);
        // 污染件不进货架。
        assert!(memory
            .shelf()
            .iter()
            .all(|(r, _, _, _)| *r == "skillhub:react-video-composer-cn"));
    }

    /// 源写法归一：npm 去版本段（scoped 包的 @scope 不算）、git 去协议前缀。
    #[test]
    fn pi_source_normalization() {
        assert_eq!(pi_ref_of("npm:pkg@1.0.0"), "pi:npm:pkg");
        assert_eq!(pi_ref_of("npm:@scope/pkg@2.1.0"), "pi:npm:@scope/pkg");
        assert_eq!(pi_ref_of("npm:pkg"), "pi:npm:pkg");
        // git 源：带不带协议前缀都是同一个写法（与前端 piRefOf 同一种归一）。
        assert_eq!(
            pi_ref_of("git:https://github.com/a/b"),
            "pi:git:github.com/a/b"
        );
        assert_eq!(pi_ref_of("git:github.com/a/b"), "pi:git:github.com/a/b");
        assert_eq!(Source::parse("ALL"), Some(Source::All));
        assert_eq!(Source::parse("nope"), None);
    }
}
