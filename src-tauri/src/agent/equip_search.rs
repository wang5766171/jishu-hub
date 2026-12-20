//! 插件 / 技能检索（v0.10.1 需求5 H4）：`jishu-cli equip search`、首条消息的预检索、
//! 启动后的按项目预取调的都是这同一个函数。
//!
//! 产品语义（用户裁决 Z1=A）：hub 给智能体一个现成的检索能力，一次查完技能市场
//! 与扩展库，查到的记进货架（标签 = 市场给的分类；靠哪个关键词找到的只进日志，
//! 不再入库——检索词当标签曾把货架污染成推荐跑偏的根因），下次本地就匹配得到，
//! 不用智能体自己去联网逛网站。
//!
//! 一轮检索的环节：
//! - **整理**：去空白、转小写、去重；不合格的丢掉并说明原因（太短、超量、普通英文词
//!   市场查不准的）；一个都不剩就返回空并说明原因；
//! - **官方件（本地）**：标签 / 名称 / 说明命中任一关键词的、可推荐的官方件；
//! - **技能市场（联网）**：每个关键词查一次，按下载量取 30 条；这一页是满的、名字
//!   对口的却不足 3 件，再取一次 100 条（对口的件在下载榜上最远排到第 89 名）。
//!   拿哪个词去查见 [`super::equip_relevance`]；
//! - **扩展库（本地缓存）**：关键词在名称 / 包名 / 搜索词 / 中文说明里命中即入选；
//! - **相关度**（两处数据源同一套，[`super::equip_relevance`]）：这个关键词出现在名字里 >
//!   说明的开头 > 说明的后文；同档看它同时对上同批几个别的关键词（交叉）；再同看
//!   下载量。每个关键词每个数据源只留最对口的前几件（[`equip_relevance::KEEP_PER_KEYWORD`]）；
//! - **汇总**：官方件在前；第三方按相关度排；技能和扩展各占不超过一半名额；
//! - **失败**：哪一路失败都不影响其它路，结果里写明哪一路没查成；全失败返回空加
//!   原因，不 panic；
//! - **缓存**：同一个词、同一页大小，10 分钟内直接用上次的结果；
//! - **副作用**：留下的未装第三方件写进本地货架。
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
use super::equip_relevance::{self, Relevance, KEEP_PER_KEYWORD, LEVEL_NAME};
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
/// 技能市场第一次每个关键词取多少条（按下载量）。实测（规则表认得的 72 个标签）：
/// 取 20 条有 44 个标签凑得出 3 件名字对口的，取 30 条 55 个，取 50 条 57 个——30 是拐点。
pub const SKILLHUB_FIRST_PAGE: u32 = 30;
/// 第一次里名字对口的不足 [`KEEP_PER_KEYWORD`]、而且这一页是满的，再取一次这么多
/// （接口上限）：凑得出的标签从 55 个到 61 个，只有 17 个标签需要这第二次。
pub const SKILLHUB_DEEP_PAGE: u32 = 100;
/// 单路联网等多久（秒）；一轮检索里两轮请求共用这一段时间。
pub const TIMEOUT_SECS: u64 = 8;

/// 数据源方法的返回类型（pub：[`SearchBackend`] 是公开出口，替身数据源要拼这个签名）。
pub type Query<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// 两处数据源的取数出口（真实现走网络与缓存目录；测试给替身）。
pub trait SearchBackend: Send + Sync {
    /// 技能市场按下载量排的第一页，取 `page_size` 条（上限 [`SKILLHUB_DEEP_PAGE`]）。
    fn skillhub_page(
        &self,
        keyword: &str,
        page_size: u32,
    ) -> Query<'_, Result<Vec<SkillhubEntry>, String>>;
    fn piindex(&self) -> Query<'_, Result<Vec<PiindexEntry>, String>>;
}

/// 真实数据源：技能市场列表接口（关键词、按下载量排序）与扩展库整份目录。
pub struct RealBackend;

impl SearchBackend for RealBackend {
    fn skillhub_page(
        &self,
        keyword: &str,
        page_size: u32,
    ) -> Query<'_, Result<Vec<SkillhubEntry>, String>> {
        // 关键词先拿成自己的：返回的 future 只能借用 `self`，不能带调用方那个 &str。
        let keyword = keyword.to_string();
        Box::pin(async move { super::skillhub::skillhub_search(&keyword, page_size).await })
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
    /// 一轮检索联网总共等多久；到点放弃还没回来的那一路，其余照常。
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

/// 生产出口：缓存与货架都落在 equipment.db；一轮共等 [`TIMEOUT_SECS`] 秒。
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

/// 带缓存的数据源：同一个词、同一页大小 10 分钟内直接用上次的结果，不再联网。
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

    /// 这次检索哪些页用的是缓存（空 = 全是现查的）。
    pub fn cache_hits(&self) -> Vec<String> {
        self.used.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

impl SearchBackend for CachedBackend<'_> {
    fn skillhub_page(
        &self,
        keyword: &str,
        page_size: u32,
    ) -> Query<'_, Result<Vec<SkillhubEntry>, String>> {
        let keyword = keyword.to_string();
        Box::pin(async move {
            let key = format!("skillhub:{page_size}:{keyword}");
            if let Some(payload) = (self.cache_get)(&key) {
                if let Ok(entries) = serde_json::from_str::<Vec<SkillhubEntry>>(&payload) {
                    self.used
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push(key);
                    return Ok(entries);
                }
            }
            let result = self.inner.skillhub_page(&keyword, page_size).await;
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
    /// 靠哪个关键词找到它的（几个都对得上时算最对口的那个）。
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
    /// 技能市场这一路哪些关键词没查成（空 = 都查成了）。调用方拿它记「最近失败过」。
    #[serde(skip)]
    pub failed_keywords: Vec<String>,
    /// 一个关键词都没剩下，或每一路都没查成且一件都没查到。
    pub all_failed: bool,
}

/// 关键词整理：去空白、转小写、去重；太短的、超量的、普通英文词市场查不准的丢掉并说明原因。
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
        } else if equip_relevance::is_never_searched(&word) {
            rejected.push(format!("「{word}」是常用词，市场查不准"));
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

/// 留下来的一件第三方件：给界面 / 命令行用的字段，加上排序与入货架要用的依据。
#[derive(Clone)]
struct Third {
    hit: SearchHit,
    /// 质量信号（技能市场评分 / 扩展的周下载或 star）：入货架用。
    signal: f64,
    /// 同档同交叉时的先后：技能市场看总下载量，扩展看周下载或 star。
    popularity: f64,
    relevance: Relevance,
    is_skill: bool,
    basis: &'static str,
}

/// 相关度高的在前：先比档位，再比交叉，再比下载量，最后按 ref（两端同序）。
fn sort_third(items: &mut [Third]) {
    items.sort_by(|a, b| {
        b.relevance
            .cmp(&a.relevance)
            .then(b.popularity.total_cmp(&a.popularity))
            .then(a.hit.r#ref.cmp(&b.hit.r#ref))
    });
}

/// 技能市场查回来的一页里，对得上 `keyword` 的件，按相关度排好（没截断）。
/// 关键词（或缩写同组词）必须真的出现在 slug / 名称 / 说明里——与 official_hits /
/// piindex 同一个 term_hits 口径。市场端是模糊匹配：keyword=react 会带回 reactor-*，
/// keyword=ci 会带回 cic / cinematic-*（2026-12-13 实测），不校验就会把无关件连同
/// 检索词写进货架（需求5 推荐跑偏的根因）。普通英文词的关键词只认技术分类下的件。
/// 一件真命中都没有就返回空——宁缺毋滥，不兜底（E4）。
fn skillhub_picks(
    keyword: &str,
    keywords: &[String],
    entries: &[SkillhubEntry],
    installed: &InstalledSet,
) -> Vec<Third> {
    let strict = equip_relevance::needs_technical_category(keyword);
    let mut out: Vec<Third> = Vec::new();
    for entry in entries {
        if entry.slug.is_empty() || installed.skillhub.contains(&entry.slug) {
            continue;
        }
        if strict && !equip_relevance::is_technical_category(&entry.category) {
            continue;
        }
        // 没有一句话说明的不返回。
        if entry.description.trim().is_empty() {
            continue;
        }
        let name_lower = fold(&[entry.slug.as_str(), entry.name.as_str()].join("\n"));
        let description_lower = fold(&entry.description);
        let relevance =
            equip_relevance::relevance_of(keyword, keywords, &name_lower, &description_lower);
        if relevance.level == 0 {
            continue;
        }
        let title = if entry.name.trim().is_empty() {
            entry.slug.clone()
        } else {
            entry.name.clone()
        };
        let signal = score_of(&entry.score);
        out.push(Third {
            hit: SearchHit {
                r#ref: format!("skillhub:{}", entry.slug),
                title,
                description: entry.description.clone(),
                source: "skillhub",
                stars: stars_for_signal(signal),
                score: Some(signal),
                matched_keyword: keyword.to_string(),
                requires_api_key: entry.requires_api_key,
                // 货架标签 = 市场真实分类（subCategories 的中文名）；下载量
                // 只有技能市场有。
                shelf_tags: entry.sub_categories.clone(),
                downloads: entry.downloads,
            },
            signal,
            popularity: entry.downloads.unwrap_or(0) as f64,
            relevance,
            is_skill: true,
            basis: "skillhub-score",
        });
    }
    sort_third(&mut out);
    out
}

/// 加深那一页在前（按下载量排的，本来就包含第一页的件）；第一页里它没有的接在
/// 后面（两次请求之间市场变了）。
fn merge_pages(deep: Vec<SkillhubEntry>, first: Vec<SkillhubEntry>) -> Vec<SkillhubEntry> {
    let mut out = deep;
    for entry in first {
        if !out.iter().any(|kept| kept.slug == entry.slug) {
            out.push(entry);
        }
    }
    out
}

/// 总时限之内等一个请求；到点返回「没有返回」。
async fn within<T>(
    deadline: tokio::time::Instant,
    query: Query<'_, Result<T, String>>,
    timeout: Duration,
) -> Result<T, String> {
    match tokio::time::timeout_at(deadline, query).await {
        Ok(result) => result,
        Err(_) => Err(format!("{timeout:?} 内没有返回")),
    }
}

/// 技能市场这一路的结果。
struct SkillhubRoute {
    /// 留下的件（每个关键词最对口的前几件）。
    picks: Vec<Third>,
    /// 没查成的原因（一次都没查成才写）。
    failure: Option<String>,
    /// 第一轮就没查成的关键词（加深没成不算：第一轮的件照用）。
    failed_keywords: Vec<String>,
    /// 第一轮查成了几个关键词。
    ok: usize,
}

/// 技能市场这一路：每个关键词按下载量取一页（并行）；对口的不足、而且这一页是满的，
/// 再取一次深的那一页。两轮共用一段总时限——加深那一轮只剩用剩的时间。
async fn skillhub_route(
    keywords: &[String],
    installed: &InstalledSet,
    ports: &SearchPorts<'_>,
    deadline: tokio::time::Instant,
) -> SkillhubRoute {
    let timeout = ports.timeout;
    let first_round =
        futures_util::future::join_all(keywords.iter().enumerate().map(|(index, keyword)| {
            let query = ports.backend.skillhub_page(
                equip_relevance::market_keyword(keyword),
                SKILLHUB_FIRST_PAGE,
            );
            async move { (index, within(deadline, query, timeout).await) }
        }))
        .await;
    let mut pages: Vec<Option<Vec<SkillhubEntry>>> = vec![None; keywords.len()];
    let mut failed: Vec<Option<String>> = vec![None; keywords.len()];
    for (index, result) in first_round {
        match result {
            Ok(entries) => pages[index] = Some(entries),
            Err(reason) => failed[index] = Some(reason),
        }
    }

    let mut picks: Vec<Vec<Third>> = vec![Vec::new(); keywords.len()];
    let mut deepen: Vec<usize> = Vec::new();
    for (index, keyword) in keywords.iter().enumerate() {
        let Some(entries) = &pages[index] else {
            continue;
        };
        picks[index] = skillhub_picks(keyword, keywords, entries, installed);
        let on_topic = picks[index]
            .iter()
            .filter(|item| item.relevance.level == LEVEL_NAME)
            .count();
        // 这一页不满 = 市场里就这么多，再取也是这些。
        if entries.len() >= SKILLHUB_FIRST_PAGE as usize && on_topic < KEEP_PER_KEYWORD {
            deepen.push(index);
        }
    }
    if !deepen.is_empty() {
        log::info!(
            "[equip-search] 对口的不足，加深一页：{}",
            deepen
                .iter()
                .map(|index| keywords[*index].as_str())
                .collect::<Vec<_>>()
                .join("、")
        );
        let second_round = futures_util::future::join_all(deepen.iter().map(|index| {
            let query = ports.backend.skillhub_page(
                equip_relevance::market_keyword(&keywords[*index]),
                SKILLHUB_DEEP_PAGE,
            );
            async move { (*index, within(deadline, query, timeout).await) }
        }))
        .await;
        for (index, result) in second_round {
            let keyword = keywords[index].as_str();
            match result {
                Ok(more) => {
                    let first = pages[index].take().unwrap_or_default();
                    let merged = merge_pages(more, first);
                    picks[index] = skillhub_picks(keyword, keywords, &merged, installed);
                    pages[index] = Some(merged);
                }
                Err(reason) => log::info!("[equip-search] 「{keyword}」加深没成：{reason}"),
            }
        }
    }

    let mut route = SkillhubRoute {
        picks: Vec::new(),
        failure: None,
        failed_keywords: Vec::new(),
        ok: 0,
    };
    // 同一路只报一次失败（几个关键词各查一次，失败原因通常是同一个）。
    for (index, reason) in failed.into_iter().enumerate() {
        match reason {
            Some(reason) => {
                if route.failure.is_none() {
                    route.failure = Some(format!("skillhub：{reason}"));
                }
                route.failed_keywords.push(keywords[index].clone());
            }
            None => route.ok += 1,
        }
    }
    for mut per_keyword in picks {
        per_keyword.truncate(KEEP_PER_KEYWORD);
        route.picks.extend(per_keyword);
    }
    route
}

/// 扩展库里对得上关键词的件，按关键词分好、各留最对口的前几件。
fn piindex_picks(
    keywords: &[String],
    list: &[PiindexEntry],
    installed: &InstalledSet,
) -> Vec<Third> {
    let mut per_keyword: Vec<Vec<Third>> = vec![Vec::new(); keywords.len()];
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
        // 主题不进推荐。目录里有的主题没填形态（kind 是空的），名字和搜索词里带着
        // theme——一并认出来（2026-12-13 实测：pi-digital-rust-theme 是一套配色，
        // 名字里的 rust 是铁锈色，不挡的话会推给 Rust 项目）。
        let name_lower = fold(
            &[
                entry.name.clone(),
                entry.npm_package.clone().unwrap_or_default(),
                entry.search_text.clone(),
            ]
            .join("\n"),
        );
        let themed = entry.kind_label.contains("主题")
            || name_lower
                .split(|c: char| !c.is_ascii_alphanumeric())
                .any(|word| word == "theme" || word == "themes");
        if themed {
            continue;
        }
        // 先便宜地筛一遍：整份目录有一万多件，一个关键词都对不上就不必逐档细算。
        let quick = fold(
            &[
                entry.name.clone(),
                entry.npm_package.clone().unwrap_or_default(),
                entry.search_text.clone(),
                entry.description.clone(),
            ]
            .join("\n"),
        );
        if !keywords.iter().any(|keyword| term_hits(&quick, keyword)) {
            continue;
        }
        let description_lower = fold(&entry.description);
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
        for (index, keyword) in keywords.iter().enumerate() {
            let relevance =
                equip_relevance::relevance_of(keyword, keywords, &name_lower, &description_lower);
            if relevance.level == 0 {
                continue;
            }
            per_keyword[index].push(Third {
                hit: SearchHit {
                    r#ref: r#ref.clone(),
                    title: entry.name.clone(),
                    description: entry.description.clone(),
                    source: "piindex",
                    stars: stars_for_signal(signal),
                    score: Some(signal),
                    matched_keyword: keyword.clone(),
                    requires_api_key: false,
                    shelf_tags: shelf_tags.clone(),
                    // 扩展库没有总下载量（只有周下载，已进 stars_note）。
                    downloads: None,
                },
                signal,
                popularity: signal,
                relevance,
                is_skill: false,
                basis: stars_basis,
            });
        }
    }
    let mut out = Vec::new();
    for mut items in per_keyword {
        sort_third(&mut items);
        items.truncate(KEEP_PER_KEYWORD);
        out.extend(items);
    }
    out
}

/// 检索：整理 → 官方件（本地）→ 技能市场（并行、加深一轮、共用时限）→ 扩展库 →
/// 相关度排序 → 汇总。任何一路失败都不影响其它路；全失败返回空加原因。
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
        failed_keywords: Vec::new(),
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

    let mut third: Vec<Third> = Vec::new();
    let mut routes = 0usize;
    let mut routes_failed = 0usize;
    let timeout = ports.timeout;
    let deadline = tokio::time::Instant::now() + timeout;

    if matches!(source, Source::All | Source::Skillhub) {
        routes += 1;
        let route = skillhub_route(&keywords, installed, ports, deadline).await;
        if let Some(reason) = route.failure {
            report.failed.push(reason);
        }
        report.failed_keywords.extend(route.failed_keywords);
        if route.ok == 0 {
            routes_failed += 1;
        }
        third.extend(route.picks);
    }
    if matches!(source, Source::All | Source::Piindex) {
        routes += 1;
        let mut ok = false;
        match within(deadline, ports.backend.piindex(), timeout).await {
            Ok(list) => {
                ok = true;
                third.extend(piindex_picks(&keywords, &list, installed));
            }
            Err(e) => report.failed.push(format!("piindex：{e}")),
        }
        if !ok {
            routes_failed += 1;
        }
    }

    // 同一个 ref 被几个关键词找到：留最对口的那一次。
    sort_third(&mut third);
    let mut unique: Vec<Third> = Vec::new();
    for item in third {
        if !unique
            .iter()
            .any(|kept: &Third| kept.hit.r#ref == item.hit.r#ref)
        {
            unique.push(item);
        }
    }
    let third = unique;

    // 副作用：留下的未装第三方件写进货架（旁路资产，失败只记日志）。标签存
    // 市场真实分类；靠哪个关键词找到它不再入库（v0.10.1 需求5 改动2），排查
    // 线索在这里记一笔日志。
    let mut traced: Vec<String> = Vec::new();
    for item in &third {
        if let Err(e) = (ports.seen)(&SeenHit {
            r#ref: &item.hit.r#ref,
            title: &item.hit.title,
            tags: &item.hit.shelf_tags,
            stars: item.hit.stars,
            stars_basis: item.basis,
            stars_note: &item.signal.to_string(),
            description: &item.hit.description,
            downloads: item.hit.downloads,
        }) {
            log::warn!("[equip-search] 货架入库失败 ref={}: {e}", item.hit.r#ref);
        } else {
            traced.push(format!("{}→{}", item.hit.matched_keyword, item.hit.r#ref));
        }
    }
    if !traced.is_empty() {
        log::info!(
            "[equip-search] 检索入库 {} 件（关键词→ref）：{}",
            traced.len(),
            traced.join("；")
        );
    }

    // 汇总：第三方已经按相关度排好；技能和扩展各占不超过一半名额。
    let remaining = limit.saturating_sub(official.len());
    let cap = remaining.div_ceil(2);
    let (mut skills, mut extensions) = (0usize, 0usize);
    for item in third {
        if official.len() >= limit {
            break;
        }
        let used = if item.is_skill {
            &mut skills
        } else {
            &mut extensions
        };
        if *used >= cap {
            continue;
        }
        *used += 1;
        official.push(item.hit);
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
        skill_in(slug, description, score, sub_categories, downloads, "")
    }

    /// 再带上市场的分类 key（dev-programming / business-ops …）。
    fn skill_in(
        slug: &str,
        description: &str,
        score: f64,
        sub_categories: &[&str],
        downloads: Option<i64>,
        category: &str,
    ) -> SkillhubEntry {
        SkillhubEntry {
            slug: slug.to_string(),
            name: slug.to_string(),
            description: description.to_string(),
            category: category.to_string(),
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

    /// 再带上搜索词（扩展库目录给的搜索关键词）。
    fn ext_search(
        name: &str,
        pkg: &str,
        description: &str,
        weekly: u64,
        kind: &str,
        search_text: &str,
    ) -> PiindexEntry {
        let mut entry = ext(name, pkg, description, weekly, kind);
        entry.search_text = search_text.to_string();
        entry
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

    /// 一页「大杂烩」：名字里没有这个词、只在说明开头提到——市场按下载量排在前面的多是这种。
    fn fillers(count: usize, keyword: &str) -> Vec<SkillhubEntry> {
        (0..count)
            .map(|i| {
                skill(
                    &format!("filler-{i:02}"),
                    &format!("通用工具箱 {i}：{keyword} 项目的常用操作"),
                    1000.0 - i as f64,
                )
            })
            .collect()
    }

    /// 计数替身：记技能市场被拿什么词、取多少条查过；可以让某一路失败或卡住。
    /// 全部在内存里，不联网。
    #[derive(Default)]
    struct FakeBackend {
        skillhub_calls: AtomicUsize,
        piindex_calls: AtomicUsize,
        skillhub_fail: Mutex<bool>,
        /// 加深那一页（比第一页大）要不到；第一页照常。
        deep_fail: Mutex<bool>,
        piindex_fail: Mutex<bool>,
        hang: Mutex<bool>,
        asked: Mutex<Vec<(String, u32)>>,
    }

    impl SearchBackend for FakeBackend {
        fn skillhub_page(
            &self,
            keyword: &str,
            page_size: u32,
        ) -> Query<'_, Result<Vec<SkillhubEntry>, String>> {
            self.skillhub_calls.fetch_add(1, Ordering::SeqCst);
            self.asked
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push((keyword.to_string(), page_size));
            let keyword = keyword.to_string();
            Box::pin(async move {
                if *self.hang.lock().unwrap_or_else(|e| e.into_inner()) {
                    std::future::pending::<()>().await;
                }
                if *self.skillhub_fail.lock().unwrap_or_else(|e| e.into_inner()) {
                    return Err("网络不可用".to_string());
                }
                if page_size > SKILLHUB_FIRST_PAGE
                    && *self.deep_fail.lock().unwrap_or_else(|e| e.into_inner())
                {
                    return Err("网络不可用".to_string());
                }
                Ok(match keyword.as_str() {
                    // 名字里带 rust 的三件（其中一件没有说明）+ 一件只在说明里提到的通用件。
                    "rust" => vec![
                        skill_full(
                            "rust-top",
                            "rust 项目的测试助手",
                            900.0,
                            &["代码生成", "测试"],
                            Some(1200),
                        ),
                        skill("rust-nodesc", "", 800.0),
                        skill_full(
                            "shared-kit",
                            "rust 与 tauri 通用的工具集",
                            700.0,
                            &[],
                            Some(5000),
                        ),
                        skill("rust-mid", "rust 调试工具", 500.0),
                        skill("rust-low", "rust 代码片段", 10.0),
                    ],
                    "tauri" => vec![
                        skill_full("tauri-kit", "tauri 组件合集", 900.0, &["前端开发"], None),
                        skill_full(
                            "shared-kit",
                            "rust 与 tauri 通用的工具集",
                            800.0,
                            &[],
                            Some(5000),
                        ),
                        skill("tauri-low", "tauri 零碎", 100.0),
                    ],
                    // 市场端模糊匹配的真实形态（2026-12-13 实测）：keyword=react
                    // 带回 reactor-* / reactive-*——名字和说明里根本没有那个词。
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
                    // 交叉：两件都叫 vite，其中一件的说明里还带 react。
                    "vite" => vec![
                        skill_full("vite-starter", "Vite 脚手架", 1.0, &[], Some(900)),
                        skill_full(
                            "vite-starter-react",
                            "Vite 脚手架，带 React 模板",
                            1.0,
                            &[],
                            Some(300),
                        ),
                    ],
                    // 被两个关键词同时找到的一件（名字里两个词都有）。
                    "alpha" => vec![
                        skill_full(
                            "alpha-beta-kit",
                            "alpha 与 beta 通用的工具集",
                            700.0,
                            &[],
                            None,
                        ),
                        skill("alpha-pro", "alpha 开发专家", 900.0),
                    ],
                    "beta" => vec![
                        skill_full(
                            "alpha-beta-kit",
                            "alpha 与 beta 通用的工具集",
                            800.0,
                            &[],
                            None,
                        ),
                        skill("beta-pro", "beta 开发专家", 900.0),
                    ],
                    // 普通英文词：市场里同名的有电子显微镜（生意类分类）。
                    "electron" => vec![
                        skill_in(
                            "electron-microscope-procurement-radar",
                            "电子显微镜招投标商机查询",
                            85000.0,
                            &[],
                            Some(22000),
                            "business-ops",
                        ),
                        skill_in(
                            "electron",
                            "构建安全的 Electron 桌面应用",
                            900.0,
                            &[],
                            Some(3754),
                            "dev-programming",
                        ),
                        skill_in(
                            "desktop-kit",
                            "跨平台桌面工具，支持 electron",
                            800.0,
                            &[],
                            None,
                            "life-service",
                        ),
                    ],
                    // 换词：标签 go 是拿 golang 去查的（返回的件有的写作 go，有的写作 golang）。
                    "golang" => vec![
                        skill_full("golang-idioms", "Go 语言惯用写法", 1.0, &[], Some(1326)),
                        skill_full("go-web-expert", "Go Web 开发专家", 1.0, &[], None),
                    ],
                    // 加深用：第一页（30 条）全是只在说明里提到的，深的那页末尾才有 3 件对口的。
                    "deep" => {
                        if page_size <= SKILLHUB_FIRST_PAGE {
                            fillers(30, "deep")
                        } else {
                            let mut page = fillers(97, "deep");
                            page.push(skill("deep-pro", "deep 开发专家", 1.0));
                            page.push(skill("deep-kit", "deep 工具集", 1.0));
                            page.push(skill("deep-lab", "deep 实验室", 1.0));
                            page
                        }
                    }
                    // 第一页里就有 4 件对口的：不用加深。
                    "rich" => {
                        let mut page = fillers(26, "rich");
                        for name in ["rich-a", "rich-b", "rich-c", "rich-d"] {
                            page.push(skill(name, "rich 开发助手", 1.0));
                        }
                        page
                    }
                    // 市场里一共只有 8 件：这一页不满，不用加深。
                    "thin" => fillers(8, "thin"),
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
                    // 目录里没填形态的一套配色：名字里的 rust 是铁锈色。
                    ext_search(
                        "pi-digital-rust-theme",
                        "npm:pi-digital-rust-theme",
                        "受损坏硬件启发的温暖技术反乌托邦配色",
                        25,
                        "",
                        "Dark Themes themes",
                    ),
                    ext(
                        "Python Kit",
                        "npm:python-kit",
                        "python 工具集",
                        100,
                        "扩展包",
                    ),
                    // 周下载很大，但 python 只出现在说明里。
                    ext(
                        "Data Wizard",
                        "npm:data-wizard",
                        "数据处理，可用 python 脚本扩展",
                        90000,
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
        /// 出口全在内存里；一轮的时限压到 50 毫秒（「卡住就放弃」的用例不用真等）。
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

    fn asked(backend: &FakeBackend) -> Vec<(String, u32)> {
        backend
            .asked
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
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

        // 技能市场失败：官方件与扩展库照常返回，失败的那一路写明、没查成的关键词点名。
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
        assert_eq!(partial.failed_keywords, ["rust", "review"]);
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
        assert!(partial.failed_keywords.is_empty());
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

    /// 汇总（B01-CU-7）：官方件在前；第三方按相关度排；技能和扩展各占不超过一半
    /// 名额；同一个技能被两个关键词找到只出现一次；已装的不再返回。
    #[tokio::test]
    async fn summary_and_caps() {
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
                "skillhub:rust-low",
                "skillhub:rust-mid"
            ],
            "官方件在前；第三方都是名字里带 rust 的，同档按下载量"
        );
        assert!(report.failed.is_empty(), "{:?}", report.failed);
        // 关键词 review 命中的是官方件（标签里有它），不靠技能市场。
        assert_eq!(report.items[0].matched_keyword, "review");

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

        // 同一个技能被两个关键词找到：只出现一次，算在先对上它的那个关键词名下。
        let both = run(
            &["alpha", "beta"],
            Source::Skillhub,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert_eq!(
            refs(&both),
            [
                "skillhub:alpha-beta-kit",
                "skillhub:alpha-pro",
                "skillhub:beta-pro"
            ],
            "通用的那件两个关键词都对得上（交叉到另一个），排在前面；各只出现一次"
        );
        assert_eq!(
            both.items[0].matched_keyword, "alpha",
            "两个关键词一样对得上：算在第一个名下"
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

    /// 对口的排在大杂烩前面（2026-12-13）：名字里带这个标签的在前（下载量多的在前），
    /// 只在说明开头提了一嘴的在后。按评分排会让 7 万人下载的大杂烩压过对口的件。
    #[tokio::test]
    async fn on_topic_items_rank_ahead_of_bigger_generalists() {
        let backend = FakeBackend::default();
        let memory = Memory::default();
        let report = run(
            &["rust"],
            Source::Skillhub,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert_eq!(
            refs(&report),
            ["skillhub:rust-top", "skillhub:rust-low", "skillhub:rust-mid"],
            "名字里带 rust 的三件在前（同档按下载量、再按 ref）；只在说明里提到的 shared-kit 排在后面，凑不进前三"
        );
    }

    /// 交叉：同档里，同时对上项目里别的标签的排在前面（vite + react 一起查时，
    /// 带 React 模板的那件排在下载量更高的通用脚手架前面；只查 vite 时反过来）。
    #[tokio::test]
    async fn items_that_also_match_another_keyword_of_the_same_search_come_first() {
        let backend = FakeBackend::default();
        let memory = Memory::default();
        let alone = run(
            &["vite"],
            Source::Skillhub,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert_eq!(
            refs(&alone),
            ["skillhub:vite-starter", "skillhub:vite-starter-react"],
            "只查 vite：没有交叉可比，下载量多的在前"
        );
        let together = run(
            &["react", "vite"],
            Source::Skillhub,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert_eq!(
            refs(&together),
            ["skillhub:vite-starter-react", "skillhub:vite-starter", "skillhub:react-video-composer-cn"],
            "同查 react：同时带 react 的排到前面；名字里带 react 的那件交叉不到别的，按 ref 排在下载量更高的后面"
        );
        assert_eq!(
            together.items[0].matched_keyword, "vite",
            "算在它最对口的那个关键词名下"
        );
    }

    /// 加深：第一页（30 条）是满的、名字对口的不足 3 件 → 再取一次 100 条，
    /// 对口的件从深的那页里挑出来。
    #[tokio::test]
    async fn a_full_page_with_too_few_on_topic_items_is_deepened_once() {
        let backend = FakeBackend::default();
        let memory = Memory::default();
        let report = run(
            &["deep"],
            Source::Skillhub,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert_eq!(
            asked(&backend),
            [("deep".to_string(), 30), ("deep".to_string(), 100)],
            "先取 30，不够再取 100"
        );
        assert_eq!(
            refs(&report),
            [
                "skillhub:deep-kit",
                "skillhub:deep-lab",
                "skillhub:deep-pro"
            ],
            "三件对口的都在深的那页的末尾"
        );
        assert!(report.failed.is_empty(), "{:?}", report.failed);
    }

    /// 不加深的三种情形：第一页里对口的已经够 3 件；这一页不满（市场里就这么多）；
    /// 加深那一页要不到（第一轮挑的照用，也不算这一路失败）。
    #[tokio::test]
    async fn deepening_is_skipped_when_it_cannot_add_anything() {
        let backend = FakeBackend::default();
        let memory = Memory::default();
        let rich = run(
            &["rich"],
            Source::Skillhub,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert_eq!(
            refs(&rich),
            ["skillhub:rich-a", "skillhub:rich-b", "skillhub:rich-c"]
        );
        assert_eq!(
            asked(&backend),
            [("rich".to_string(), 30)],
            "对口的够 3 件：不再取"
        );

        let backend = FakeBackend::default();
        let thin = run(
            &["thin"],
            Source::Skillhub,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert_eq!(
            refs(&thin),
            [
                "skillhub:filler-00",
                "skillhub:filler-01",
                "skillhub:filler-02"
            ],
            "对口的不足，也只能留说明开头提到的前三件"
        );
        assert_eq!(
            asked(&backend),
            [("thin".to_string(), 30)],
            "这一页不满：不再取"
        );

        let backend = FakeBackend::default();
        set(&backend.deep_fail, true);
        let kept = run(
            &["deep"],
            Source::Skillhub,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert_eq!(
            refs(&kept),
            [
                "skillhub:filler-00",
                "skillhub:filler-01",
                "skillhub:filler-02"
            ],
            "加深没成：用第一轮挑的"
        );
        assert!(
            kept.failed.is_empty() && kept.failed_keywords.is_empty(),
            "加深没成不算这一路失败"
        );
    }

    /// 普通英文词的标签只认技术分类下的件：电子显微镜（生意类）不返回、不入货架。
    #[tokio::test]
    async fn a_common_english_word_only_trusts_items_filed_under_a_technical_category() {
        let backend = FakeBackend::default();
        let memory = Memory::default();
        let report = run(
            &["electron"],
            Source::Skillhub,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert_eq!(
            refs(&report),
            ["skillhub:electron"],
            "名字里带 electron 的电子显微镜（下载量更大）不要"
        );
        assert_eq!(
            memory
                .shelf()
                .iter()
                .map(|(r, _, _, _)| r.as_str())
                .collect::<Vec<_>>(),
            ["skillhub:electron"]
        );
    }

    /// 换词：标签 go 是拿 golang 去市场查的；返回的件照旧按标签 go 校验
    /// （同组缩写认得 golang），算在 go 名下。
    #[tokio::test]
    async fn some_tags_are_asked_with_a_more_specific_word() {
        let backend = FakeBackend::default();
        let memory = Memory::default();
        let report = run(
            &["go"],
            Source::Skillhub,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert_eq!(asked(&backend), [("golang".to_string(), 30)]);
        assert_eq!(
            refs(&report),
            ["skillhub:golang-idioms", "skillhub:go-web-expert"]
        );
        assert_eq!(report.items[0].matched_keyword, "go");
        assert_eq!(report.keywords, ["go"]);
    }

    /// 普通英文词、市场查出来全是别的东西的标签（echo / fiber / rocket）：不查，说明原因。
    #[test]
    fn a_common_english_word_the_market_mixes_up_is_not_searched() {
        let (kept, rejected) = normalize_keywords(&["echo".to_string(), "rust".to_string()]);
        assert_eq!(kept, ["rust"]);
        assert_eq!(rejected.len(), 1, "{rejected:?}");
        assert!(rejected[0].contains("「echo」"), "{rejected:?}");
    }

    /// 每个关键词只留最对口的前 3 件，进货架的也只有这几件。
    #[tokio::test]
    async fn only_the_best_three_per_keyword_join_the_shelf() {
        let backend = FakeBackend::default();
        let memory = Memory::default();
        run(
            &["rust", "tauri"],
            Source::Skillhub,
            20,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        let mut shelf: Vec<String> = memory.shelf().into_iter().map(|(r, _, _, _)| r).collect();
        shelf.sort();
        assert_eq!(
            shelf,
            [
                "skillhub:rust-low",
                "skillhub:rust-mid",
                "skillhub:rust-top",
                "skillhub:shared-kit",
                "skillhub:tauri-kit",
                "skillhub:tauri-low"
            ],
            "rust 留三件、tauri 留三件；没有说明的 rust-nodesc 不留"
        );

        // 一个关键词对口的超过 3 件：只留前 3 件。
        let memory = Memory::default();
        run(
            &["rich"],
            Source::Skillhub,
            20,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        let mut shelf: Vec<String> = memory.shelf().into_iter().map(|(r, _, _, _)| r).collect();
        shelf.sort();
        assert_eq!(
            shelf,
            ["skillhub:rich-a", "skillhub:rich-b", "skillhub:rich-c"]
        );
    }

    /// 扩展库同一套相关度：名字里带关键词的排在「周下载很大、只在说明里提到」的前面。
    /// 目录里没填形态的配色主题（名字里的 rust 是铁锈色）不进推荐。
    #[tokio::test]
    async fn extensions_are_ranked_the_same_way_and_a_palette_is_not_a_rust_tool() {
        let backend = FakeBackend::default();
        let memory = Memory::default();
        let report = run(
            &["python"],
            Source::Piindex,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert_eq!(refs(&report), ["pi:npm:python-kit", "pi:npm:data-wizard"]);
        let report = run(
            &["rust"],
            Source::Piindex,
            8,
            &InstalledSet::default(),
            &backend,
            &memory,
        )
        .await;
        assert_eq!(
            refs(&report),
            ["pi:npm:rust-lens"],
            "名字里带 rust 的配色主题不要"
        );
    }

    /// 检索缓存（B01-CU-9）：同一组关键词 10 分钟内第二次不发请求；换一组照常发；
    /// 缓存按「词 + 页大小」分开记。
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
        let mut sorted = hits.clone();
        sorted.sort();
        assert_eq!(
            sorted,
            ["piindex:list", "skillhub:30:rust", "skillhub:30:tauri"],
            "两个关键词 + 扩展库都走缓存：{hits:?}"
        );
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
    /// 检索词不再写进标签；技能市场的下载量跟着入库；没留下的不进；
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
        assert!(
            tags_of("skillhub:rust-nodesc").is_none(),
            "没有说明的不进货架"
        );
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
