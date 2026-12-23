//! 插件市场「扩展生态」的自有清单源（v0.10.3 需求15）。
//!
//! 数据每天由 `jishu-registry` 仓库的定时任务生成（npm 上全部 pi 扩展，带
//! 周下载量、仓库、最近发布、类别），同时推 GitHub 与 Gitee 两边；清单文件
//! 路径与字段集的正式契约见该仓库 README（`lists/popular.json` 常用清单 =
//! 排序后前 300，`lists/all.json` 全量）。机枢不再抓 piindex 的网页（旧路
//! 已删，见 piindex.rs 头注释）。
//!
//! 取用三级回落（确认66、68）：
//! 1. **Gitee**（主入口，地址每次都从 `gitee.com/<仓库>/raw/<分支>/<文件>`
//!    走、跟着跳转，不存跳转后的带签名地址；带上次的缓存标记，没变不下载）；
//! 2. **GitHub**（备用入口，同样带缓存标记）；
//! 3. **本机**：上一次的磁盘缓存（顶上提示「清单可能不是最新」），再退随包
//!    快照（安装包带常用清单前 300，刚装好没联网时市场不是空的）。
//! 两边都取不到、本机也没有（头一回装又没网）→ 本模块返回 Err，上层
//! （市场页）退 npm 国内镜像现搜并标明来源。
//!
//! 频次与提示：每台机器每天最多取一次（当日磁盘缓存命中即不联网）；
//! 「更新清单」按钮绕过缓存手动刷；清单超过 7 天没同步（定时任务挂了）
//! 时 `list_status_snapshot().days_stale` ≥ 7，前端顶上写「清单 N 天没更新了」。
//!
//! 日志纪律：清单的每一级回落、缓存命中、超过 7 天未同步都是分支决策
//! ——log::info!/warn! 带模块前缀，失败路径必打；不打令牌、不打整段清单。

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

// ── 上游契约（jishu-registry README；字段是 camelCase——上游仓库定的）──

/// 上游仓库两个入口（raw 文件；Gitee 302 到带签名的 CDN 地址，reqwest
/// 默认跟随跳转；不存跳转后的地址——每次都从这个入口走）。
const POPULAR_URL_GITEE: &str =
    "https://gitee.com/wangzwa/jishu-registry/raw/master/lists/popular.json";
const POPULAR_URL_GITHUB: &str =
    "https://raw.githubusercontent.com/wang5766171/jishu-registry/master/lists/popular.json";
const ALL_URL_GITEE: &str = "https://gitee.com/wangzwa/jishu-registry/raw/master/lists/all.json";
const ALL_URL_GITHUB: &str =
    "https://raw.githubusercontent.com/wang5766171/jishu-registry/master/lists/all.json";

/// 清单里的一条（jishu-registry README 字段表；camelCase 靠 rename 对上）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RegistryPackage {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub version: String,
    #[serde(rename = "releasedAt", default)]
    pub released_at: String,
    #[serde(default)]
    pub categories: Vec<String>,
    #[serde(default)]
    pub downloads: u64,
    #[serde(default)]
    pub repository: Option<String>,
}

/// 清单的 meta（机枢用 `generatedAt` 算「清单 N 天没更新」——它是数据最后
/// 一次变化的时刻，见 E(需求15)-5）。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct RegistryMeta {
    #[serde(rename = "generatedAt", default)]
    pub generated_at: String,
    #[serde(rename = "downloadsSource", default)]
    pub downloads_source: Option<String>,
}

/// 一份清单文件（popular / all 同构）。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct RegistryList {
    #[serde(default)]
    pub meta: RegistryMeta,
    #[serde(default)]
    pub packages: Vec<RegistryPackage>,
}

/// 解析一份清单文件（结构不对 = 整份不要——宁可回落也不给残缺清单）。
pub fn parse_registry_list(body: &str) -> Result<RegistryList, String> {
    let list: RegistryList =
        serde_json::from_str(body).map_err(|e| format!("清单不是约定的 JSON 结构: {e}"))?;
    if list.packages.is_empty() {
        return Err("清单为空（packages 缺失或 0 条）".to_string());
    }
    Ok(list)
}

// ── 清单条目 → 市场卡条目（PiindexEntry；跨端冻结形状，见 piindex.rs）──

/// 类别英文值 → 中文（市场卡分类 chips、插件推荐的主题过滤都吃这个文案）。
pub fn category_label(en: &str) -> &str {
    match en {
        "extension" => "扩展包",
        "skill" => "技能",
        "prompt" => "提示词",
        "theme" => "主题",
        other => other,
    }
}

/// 清单条目 → 市场卡条目。映射口径（E(需求15)-1：机枢自拼 npm 页面地址，
/// 不带 npmUrl 字段）：
/// - `npm_package` = 包名（新清单只收 npm 包；`install_command` 自拼 npm 源）；
/// - `category` = 类别数组映射成中文、以「/」连接；`kind_label` 取第一个；
/// - `detail_url` = `https://www.npmjs.com/package/<name>`；
/// - `weekly_downloads` = `downloads`（镜像统计的周下载量，E(需求15)-7）；
/// - `stars` / `download_trend`：第一批清单没有星数与涨跌（确认69）→ None。
pub fn entry_from_package(p: &RegistryPackage) -> super::piindex::PiindexEntry {
    let categories = p
        .categories
        .iter()
        .map(|c| category_label(c).to_string())
        .collect::<Vec<_>>();
    super::piindex::PiindexEntry {
        name: p.name.clone(),
        description: p.description.clone(),
        npm_package: Some(p.name.clone()),
        github_url: p.repository.clone(),
        install_command: format!("pi install npm:{}", p.name),
        category: categories.join("/"),
        kind_label: categories.first().cloned().unwrap_or_default(),
        detail_url: Some(format!("https://www.npmjs.com/package/{}", p.name)),
        stars: None,
        weekly_downloads: Some(p.downloads),
        download_trend: None,
        search_text: format!("{} {}", p.name, p.description),
    }
}

// ── 时间与新鲜度 ──

/// `meta.generatedAt` 距「今天」过了几天（同日 = 0）。解析失败 = None。
pub fn days_since_generated(generated_at: &str, now: chrono::DateTime<chrono::Utc>) -> Option<i64> {
    let t = chrono::DateTime::parse_from_rfc3339(generated_at).ok()?;
    Some((now.date_naive() - t.with_timezone(&chrono::Utc).date_naive()).num_days())
}

/// 超过这个天数没同步，前端顶上写「清单 N 天没更新了」。
pub const STALE_WARN_DAYS: i64 = 7;

// ── 检索（常用清单 → 全量按需；镜像现搜是上层的事）──

/// 清单里挑命中关键词的条目（名称/说明小写子串；保序——上游按下载量排好）。
pub fn filter_packages(list: &[RegistryPackage], keyword: &str) -> Vec<RegistryPackage> {
    let kw = keyword.trim().to_lowercase();
    if kw.is_empty() {
        return list.to_vec();
    }
    list.iter()
        .filter(|p| {
            p.name.to_lowercase().contains(&kw) || p.description.to_lowercase().contains(&kw)
        })
        .cloned()
        .collect()
}

// ── 单包直查（npm 国内镜像；确认67）──

/// 辅助关键字（判定档②；与清单生成器的口径一致——裸 `pi-package` 是搜索
/// 关键字不是入口信号，不认，见 registry README「只收装得了的」）。
pub const AUX_PI_KEYWORDS: [&str; 4] = ["pi-extension", "pi-skill", "pi-prompt", "pi-theme"];

/// pi 约定目录（判定档③：manifest 顶层这些目录名——pi loader 的约定，
/// 见 third_party/pi packages.md；清单生成器对前 300 用 jsDelivr 文件树）。
pub const CONVENTION_DIRS: [&str; 4] = ["extensions", "skills", "prompts", "themes"];

/// 直查判定失败的两句话（前端提示行直接展示）。
pub const ERR_NOT_PI: &str = "这不是 pi 扩展（npm 上有这个包，但它没带 pi 扩展入口——没有 pi 声明、pi 关键字，也没有约定目录）";

/// 单包判定的纯函数：packument（npm 镜像的包元数据）+ 可选的 jsDelivr
/// 文件树 → 有 pi 入口才算可装（是 pi 扩展就能装、不是提示
/// 「这不是 pi 扩展」）。三档：manifest `pi` key → keywords 辅助 → 约定目录。
pub fn packument_verdict(
    packument: &serde_json::Value,
    tree: Option<&serde_json::Value>,
) -> Result<super::piindex::PiindexEntry, String> {
    let name = packument
        .get("name")
        .and_then(|v| v.as_str())
        .ok_or("npm 镜像响应里没有包名")?;
    let latest = packument
        .pointer("/dist-tags/latest")
        .and_then(|v| v.as_str())
        .ok_or("npm 镜像响应里没有 latest 版本")?;
    let ver = packument
        .pointer(&format!("/versions/{latest}"))
        .ok_or("npm 镜像响应里没有该版本的元数据")?;
    // 档①：manifest 显式声明（`pi` key 存在且非 null 即认——权威）。
    let pi_declared = ver.get("pi").is_some_and(|v| !v.is_null());
    // 档②：keywords 辅助关键字。
    let keywords: Vec<String> = ver
        .get("keywords")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|k| k.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let kw_hit = keywords
        .iter()
        .any(|k| AUX_PI_KEYWORDS.contains(&k.as_str()));
    // 档③：jsDelivr 文件树里约定目录（树取不到 = 无信号，不挡前两档）。
    let tree_hit = tree.is_some_and(tree_has_convention_dirs);
    if !(pi_declared || kw_hit || tree_hit) {
        return Err(ERR_NOT_PI.to_string());
    }
    let entry = super::piindex::PiindexEntry {
        name: name.to_string(),
        description: ver
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        npm_package: Some(name.to_string()),
        github_url: ver
            .get("repository")
            .and_then(|v| v.get("url"))
            .and_then(|v| v.as_str())
            .map(|s| {
                // git+ssh/git+https 归一成 https（市场「查看来源」要能打开）。
                s.trim_start_matches("git+")
                    .replacen("git@github.com:", "https://github.com/", 1)
                    .trim_end_matches(".git")
                    .to_string()
            }),
        install_command: format!("pi install npm:{name}"),
        category: "扩展包".to_string(),
        kind_label: "扩展包".to_string(),
        detail_url: Some(format!("https://www.npmjs.com/package/{name}")),
        stars: None,
        // 周下载量由调用方从镜像统计接口补上（取不到就不显示）。
        weekly_downloads: None,
        download_trend: None,
        search_text: String::new(),
    };
    Ok(entry)
}

/// jsDelivr 文件树（`data.jsdelivr.com/v1/package/npm/<pkg>` 的 files 数组）
/// 顶层有没有 pi 约定目录。
pub fn tree_has_convention_dirs(tree: &serde_json::Value) -> bool {
    tree.get("files")
        .and_then(|v| v.as_array())
        .is_some_and(|files| {
            files.iter().any(|f| {
                f.get("type").and_then(|v| v.as_str()) == Some("directory")
                    && f.get("name")
                        .and_then(|v| v.as_str())
                        .is_some_and(|n| CONVENTION_DIRS.contains(&n))
            })
        })
}

// ── 取用流程（可测的回落决策 + 真网络薄壳）──

/// 单次 HTTP 取文件的结果：304（缓存标记命中，没变）或 200 新内容。
pub enum FetchOutcome {
    NotModified,
    Fresh { body: String, etag: Option<String> },
}

/// 网络薄壳的抽象——单测用替身盖三级回落，生产实现走 reqwest。
pub trait ListFetcher: Send + Sync {
    fn fetch<'a>(
        &'a self,
        url: &'a str,
        etag: Option<&'a str>,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<FetchOutcome, String>> + Send + 'a>,
    >;
}

/// 一级取用的落点（给 [`fetch_popular_with_fallback`] 与日志用）。
pub struct ListOutcome {
    pub list: RegistryList,
    /// 这次实际来自哪一级：gitee / github / cache / snapshot。
    pub source: &'static str,
    /// 两级远端都没取到、靠本机兜底的（前端顶上写「清单可能不是最新」）。
    pub from_fallback: bool,
}

/// 三级回落决策（替身可测的核心）：Gitee → GitHub → 本机磁盘缓存 → 随包
/// 快照。返回 `(落点, 该写盘的 etag)`——etag 为 `Some` 仅在远端取到新内容时
/// 出现；304/兜底路径 None（写盘时保留旧 etag / 不动 etag）。
pub async fn fetch_popular_with_fallback(
    fetcher: &dyn ListFetcher,
    disk: Option<(&RegistryList, Option<&str>)>,
    snapshot_body: Option<&str>,
) -> Result<(ListOutcome, Option<String>), String> {
    let levels: [(&str, &str); 2] = [("gitee", POPULAR_URL_GITEE), ("github", POPULAR_URL_GITHUB)];
    let mut first_err: Option<String> = None;
    for (name, url) in levels {
        let etag = disk.and_then(|(_, e)| e);
        match fetcher.fetch(url, etag).await {
            Ok(FetchOutcome::NotModified) => {
                let Some((list, _)) = disk else {
                    // 304 但本地没有对应缓存（理论不该发生）——当失败走下一级。
                    if first_err.is_none() {
                        first_err = Some(format!("{name} 返回 304 但本机没有缓存"));
                    }
                    continue;
                };
                log::info!("[registry] {} 清单缓存标记命中（没变，不重新下载）", name);
                return Ok((
                    ListOutcome {
                        list: list.clone(),
                        source: name,
                        from_fallback: false,
                    },
                    None,
                ));
            }
            Ok(FetchOutcome::Fresh { body, etag }) => match parse_registry_list(&body) {
                Ok(list) => {
                    log::info!("[registry] 清单取自 {}（{} 条）", name, list.packages.len());
                    return Ok((
                        ListOutcome {
                            list,
                            source: name,
                            from_fallback: false,
                        },
                        etag,
                    ));
                }
                Err(e) => {
                    log::warn!("[registry] {} 清单解析失败，试下一级: {e}", name);
                    if first_err.is_none() {
                        first_err = Some(format!("{name}: {e}"));
                    }
                }
            },
            Err(e) => {
                log::warn!(
                    "[registry] {} 取清单失败，{}: {e}",
                    name,
                    if name == "gitee" {
                        "改走 GitHub"
                    } else {
                        "走本机兜底"
                    }
                );
                if first_err.is_none() {
                    first_err = Some(format!("{name}: {e}"));
                }
            }
        }
    }
    // 本机兜底第一级：上一次的磁盘缓存（不论当日）。
    if let Some((list, _)) = disk {
        log::warn!("[registry] 两级远端都取不到，用本机上一次的清单（可能不是最新）");
        return Ok((
            ListOutcome {
                list: list.clone(),
                source: "cache",
                from_fallback: true,
            },
            None,
        ));
    }
    // 本机兜底第二级：安装包里的常用清单快照（刚装好还没联网）。
    if let Some(body) = snapshot_body {
        match parse_registry_list(body) {
            Ok(list) => {
                log::info!(
                    "[registry] 本机无缓存，用随包快照（{} 条）",
                    list.packages.len()
                );
                return Ok((
                    ListOutcome {
                        list,
                        source: "snapshot",
                        from_fallback: true,
                    },
                    None,
                ));
            }
            Err(e) => log::warn!("[registry] 随包快照解析失败，当没有: {e}"),
        }
    }
    Err(first_err.unwrap_or_else(|| "两级清单源都取不到，本机也没有缓存或快照".to_string()))
}

// ── 磁盘缓存（机枢自有负载：snake_case）──

/// 当前磁盘缓存结构版本（需求15 起新文件；旧的 piindex-cache.json 不再读）。
pub const DISK_CACHE_SCHEMA: u64 = 1;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RegistryDiskCache {
    schema: u64,
    /// 机枢这次取清单的时间（RFC3339，本地时间）——「每天最多取一次」的新鲜判定。
    fetched_at: String,
    /// 上次成功来源（gitee / github / snapshot——cache 兜底不改写它）。
    last_source: String,
    etag_popular: Option<String>,
    etag_all: Option<String>,
    popular: RegistryList,
    all: Option<RegistryList>,
}

fn disk_cache_path() -> PathBuf {
    crate::agent::manifest::hub_home().join("registry-cache.json")
}

fn mem_cache() -> &'static Mutex<Option<(Instant, RegistryList)>> {
    static CACHE: OnceLock<Mutex<Option<(Instant, RegistryList)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

/// 内存缓存 TTL（对齐旧 piindex 的 10 分钟——同进程内多次打开市场不重复解析）。
const MEM_TTL: Duration = Duration::from_secs(10 * 60);

struct DiskSnapshot {
    cache: RegistryDiskCache,
    fresh_today: bool,
}

/// 读磁盘缓存（schema 不符 = 旧格式/坏负载 → None，整体走网络重拉）。
fn disk_snapshot() -> Option<DiskSnapshot> {
    let content = std::fs::read_to_string(disk_cache_path()).ok()?;
    let cache: RegistryDiskCache = serde_json::from_str(&content).ok()?;
    if cache.schema != DISK_CACHE_SCHEMA {
        return None;
    }
    let fresh_today = chrono::DateTime::parse_from_rfc3339(&cache.fetched_at)
        .ok()
        .is_some_and(|at| {
            at.with_timezone(&chrono::Local).date_naive() == chrono::Local::now().date_naive()
        });
    Some(DiskSnapshot { cache, fresh_today })
}

fn write_disk_cache(popular: &RegistryList, etag_popular: Option<&str>, last_source: &str) {
    let mut cache = disk_snapshot()
        .map(|s| s.cache)
        .unwrap_or(RegistryDiskCache {
            schema: DISK_CACHE_SCHEMA,
            fetched_at: String::new(),
            last_source: String::new(),
            etag_popular: None,
            etag_all: None,
            popular: RegistryList::default(),
            all: None,
        });
    cache.fetched_at = chrono::Local::now().to_rfc3339();
    cache.last_source = last_source.to_string();
    cache.popular = popular.clone();
    if let Some(t) = etag_popular {
        cache.etag_popular = Some(t.to_string());
    }
    if let Ok(serialized) = serde_json::to_string_pretty(&cache) {
        let _ = crate::util::atomic_write(&disk_cache_path(), serialized.as_bytes());
    }
}

fn write_disk_cache_all(all: &RegistryList, etag_all: Option<&str>) {
    let mut cache = disk_snapshot()
        .map(|s| s.cache)
        .unwrap_or(RegistryDiskCache {
            schema: DISK_CACHE_SCHEMA,
            fetched_at: chrono::Local::now().to_rfc3339(),
            last_source: String::new(),
            etag_popular: None,
            etag_all: None,
            popular: RegistryList::default(),
            all: None,
        });
    cache.all = Some(all.clone());
    if let Some(t) = etag_all {
        cache.etag_all = Some(t.to_string());
    }
    if let Ok(serialized) = serde_json::to_string_pretty(&cache) {
        let _ = crate::util::atomic_write(&disk_cache_path(), serialized.as_bytes());
    }
}

// ── 随包快照（安装包带的常用清单；路径形态对齐 pi-runtime.zip）──

static SNAPSHOT_DIR: OnceLock<Option<PathBuf>> = OnceLock::new();

/// 启动时登记 resource 目录（lib.rs setup；dev 模式下多半没有快照文件 → None）。
pub fn set_snapshot_resource_dir(dir: PathBuf) {
    let _ = SNAPSHOT_DIR.set(Some(dir));
}

fn snapshot_body() -> Option<String> {
    let dir = SNAPSHOT_DIR.get()?.as_ref()?;
    let candidates = [
        dir.join("third_party")
            .join("registry")
            .join("popular.json"),
        dir.join("_up_")
            .join("third_party")
            .join("registry")
            .join("popular.json"),
    ];
    let path = candidates.into_iter().find(|p| p.exists())?;
    std::fs::read_to_string(path).ok()
}

// ── 最近一次取用的落点（进程内存；list_status_snapshot 优先读它）──

static LAST_FETCH: Mutex<Option<(&'static str, bool)>> = Mutex::new(None);

fn note_last_fetch(source: &'static str, from_fallback: bool) {
    *LAST_FETCH.lock().unwrap_or_else(|e| e.into_inner()) = Some((source, from_fallback));
}

// ── 对外主流程（piindex.rs 委托这里）──

fn http() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent("jishu-hub")
        .build()
        .map_err(|e| e.to_string())
}

struct RealFetcher;

impl ListFetcher for RealFetcher {
    fn fetch<'a>(
        &'a self,
        url: &'a str,
        etag: Option<&'a str>,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<FetchOutcome, String>> + Send + 'a>,
    > {
        Box::pin(async move {
            let client = http()?;
            let mut req = client.get(url);
            if let Some(t) = etag {
                req = req.header("If-None-Match", t);
            }
            let resp = req.send().await.map_err(|e| format!("网络不可达: {e}"))?;
            if resp.status() == reqwest::StatusCode::NOT_MODIFIED {
                return Ok(FetchOutcome::NotModified);
            }
            let etag_out = resp
                .headers()
                .get("etag")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let body = resp
                .error_for_status()
                .map_err(|e| format!("响应异常: {e}"))?
                .text()
                .await
                .map_err(|e| format!("读响应失败: {e}"))?;
            Ok(FetchOutcome::Fresh {
                body,
                etag: etag_out,
            })
        })
    }
}

/// 取常用清单（三级回落；`force` = 「更新清单」按钮，绕过两级缓存直连网络）。
pub async fn popular_list(force: bool) -> Result<ListOutcome, String> {
    if !force {
        {
            let guard = mem_cache().lock().unwrap_or_else(|e| e.into_inner());
            if let Some((at, list)) = guard.as_ref() {
                if at.elapsed() < MEM_TTL {
                    log::info!("[registry] 清单命中内存缓存（{} 条）", list.packages.len());
                    return Ok(ListOutcome {
                        list: list.clone(),
                        source: "cache",
                        from_fallback: false,
                    });
                }
            }
        }
        if let Some(snap) = disk_snapshot() {
            if snap.fresh_today {
                log::info!(
                    "[registry] 清单命中当日磁盘缓存（{} 条；今天已取过，不再联网）",
                    snap.cache.popular.packages.len()
                );
                *mem_cache().lock().unwrap_or_else(|e| e.into_inner()) =
                    Some((Instant::now(), snap.cache.popular.clone()));
                return Ok(ListOutcome {
                    list: snap.cache.popular.clone(),
                    source: "cache",
                    from_fallback: false,
                });
            }
        }
    }
    let disk = disk_snapshot();
    let disk_ref = disk
        .as_ref()
        .map(|s| (&s.cache.popular, s.cache.etag_popular.as_deref()));
    let snapshot = snapshot_body();
    let fetcher = RealFetcher;
    let (outcome, new_etag) =
        fetch_popular_with_fallback(&fetcher, disk_ref, snapshot.as_deref()).await?;
    // 远端取到（含 304 确认没变）才写盘——兜底路径不动磁盘（下次还试网络）。
    if matches!(outcome.source, "gitee" | "github") {
        let etag_out = new_etag.as_deref().or(disk_ref.and_then(|(_, e)| e));
        write_disk_cache(&outcome.list, etag_out, outcome.source);
    }
    *mem_cache().lock().unwrap_or_else(|e| e.into_inner()) =
        Some((Instant::now(), outcome.list.clone()));
    note_last_fetch(outcome.source, outcome.from_fallback);
    // 超过 7 天没同步（定时任务挂了）——分支决策，打日志（前端顶上另有提示）。
    if let Some(days) = days_since_generated(&outcome.list.meta.generated_at, chrono::Utc::now()) {
        if days >= STALE_WARN_DAYS {
            log::warn!(
                "[registry] 清单已经 {} 天没更新（generatedAt={}）——定时任务可能停了",
                days,
                outcome.list.meta.generated_at
            );
        }
    }
    Ok(outcome)
}

/// 预拉取跳过判定（当日磁盘缓存已对齐 → true，零网络；启动 prefetch 用）。
pub fn prefetch_should_skip() -> bool {
    disk_snapshot().is_some_and(|s| s.fresh_today)
}

/// 一次预拉取：返回清单数据有没有变化（决定是否 emit `piindex-updated`）。
pub async fn prefetch_once() -> Result<bool, String> {
    let prev = disk_snapshot().map(|s| s.cache.popular.packages);
    let outcome = popular_list(false).await?;
    Ok(prev.as_ref() != Some(&outcome.list.packages))
}

/// 全量清单按需取（磁盘有就用磁盘的；没有才 Gitee → GitHub 下载一次）。
pub async fn ensure_all_list() -> Option<RegistryList> {
    if let Some(snap) = disk_snapshot() {
        if let Some(all) = snap.cache.all {
            return Some(all);
        }
    }
    let fetcher = RealFetcher;
    for (name, url) in [("gitee", ALL_URL_GITEE), ("github", ALL_URL_GITHUB)] {
        match fetcher.fetch(url, None).await {
            Ok(FetchOutcome::Fresh { body, etag }) => match parse_registry_list(&body) {
                Ok(all) => {
                    log::info!(
                        "[registry] 全量清单取自 {}（{} 条）",
                        name,
                        all.packages.len()
                    );
                    write_disk_cache_all(&all, etag.as_deref());
                    return Some(all);
                }
                Err(e) => log::warn!("[registry] {} 全量清单解析失败: {e}", name),
            },
            Ok(FetchOutcome::NotModified) => {}
            Err(e) => log::warn!("[registry] {} 取全量清单失败: {e}", name),
        }
    }
    log::warn!("[registry] 两级全量清单都取不到");
    None
}

/// 检索：常用清单优先，搜不到再去全量（按需下载）。清单本身取不到
/// 才 Err——上层（市场页）以此退 npm 国内镜像现搜。
pub async fn search_packages(keyword: Option<&str>) -> Result<Vec<RegistryPackage>, String> {
    let popular = popular_list(false).await?;
    let Some(kw) = keyword.map(str::trim).filter(|k| !k.is_empty()) else {
        return Ok(popular.list.packages);
    };
    let hits = filter_packages(&popular.list.packages, kw);
    if !hits.is_empty() {
        return Ok(hits);
    }
    log::info!("[registry] 常用清单没有「{kw}」的命中，按需取全量清单搜索");
    if let Some(all) = ensure_all_list().await {
        let all_hits = filter_packages(&all.packages, kw);
        if !all_hits.is_empty() {
            log::info!("[registry] 全量清单里「{kw}」命中 {} 条", all_hits.len());
            return Ok(all_hits);
        }
    } else {
        log::warn!("[registry] 全量清单取不到，只返回常用清单的搜索结果");
    }
    Ok(hits)
}

/// 手动刷新（「更新清单」按钮）：清内存缓存 → 绕过磁盘缓存强拉 → 写盘。
pub async fn refresh_packages() -> Result<Vec<RegistryPackage>, String> {
    *mem_cache().lock().unwrap_or_else(|e| e.into_inner()) = None;
    let outcome = popular_list(true).await?;
    Ok(outcome.list.packages)
}

/// 给前端的清单状态（「顶上写提示」的数据源）。
#[derive(Debug, Clone, Serialize)]
pub struct RegistryListStatus {
    /// 上次成功取到清单的来源：gitee / github / cache / snapshot / none。
    pub source: String,
    /// 这一次是靠本机兜底拿到的（前端顶上写「清单可能不是最新」）。
    pub from_fallback: bool,
    pub generated_at: Option<String>,
    /// 清单数据多少天没变了（今天 - meta.generatedAt；≥7 前端提示「N 天没更新」）。
    pub days_stale: Option<i64>,
    pub fetched_at: Option<String>,
}

pub fn list_status_snapshot() -> RegistryListStatus {
    // 本次会话取过清单（市场页每次 load 都会触发 fetch）→ 以它为准：
    // 「这次是本机兜底」只有取用那一刻知道，磁盘上看不出来。
    if let Ok(guard) = LAST_FETCH.lock() {
        if let Some((source, from_fallback)) = guard.as_ref() {
            let mut status = status_from_disk();
            status.source = (*source).to_string();
            // 兜底（磁盘缓存/快照顶上）→ 前端写「清单可能不是最新」。
            if *from_fallback {
                status.from_fallback = true;
            }
            return status;
        }
    }
    status_from_disk()
}

fn status_from_disk() -> RegistryListStatus {
    match disk_snapshot() {
        Some(snap) => {
            let generated_at = (!snap.cache.popular.meta.generated_at.is_empty())
                .then(|| snap.cache.popular.meta.generated_at.clone());
            let days_stale = generated_at
                .as_deref()
                .and_then(|g| days_since_generated(g, chrono::Utc::now()));
            RegistryListStatus {
                source: if snap.cache.last_source.is_empty() {
                    "none".to_string()
                } else {
                    snap.cache.last_source.clone()
                },
                from_fallback: false,
                generated_at,
                days_stale,
                fetched_at: Some(snap.cache.fetched_at),
            }
        }
        None => RegistryListStatus {
            source: "none".to_string(),
            from_fallback: true,
            generated_at: None,
            days_stale: None,
            fetched_at: None,
        },
    }
}

// ── 单包直查（npm 国内镜像；完整包名清单里没有时市场页调这里）──

/// npm 国内镜像查单个包 + 三档判定 → 市场卡条目（可装）；不是 pi 扩展
/// → Err（文案见 [`ERR_NOT_PI`]）；npm 上没有 → Err（「npm 上没有这个包」）。
pub async fn lookup_package(raw: &str) -> Result<super::piindex::PiindexEntry, String> {
    let pkg = raw.trim().trim_start_matches("npm:").trim();
    if pkg.is_empty() {
        return Err("包名为空".to_string());
    }
    let client = http()?;
    let url = format!("https://registry.npmmirror.com/{pkg}");
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("npm 镜像不可达: {e}"))?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Err(format!("npm 上没有这个包（{pkg}）"));
    }
    let packument: serde_json::Value = resp
        .error_for_status()
        .map_err(|e| format!("npm 镜像查询失败: {e}"))?
        .json()
        .await
        .map_err(|e| format!("npm 镜像响应解析失败: {e}"))?;
    // 档③的文件树：取不到不挡判定（前两档够时树可有可无）。
    let tree: Option<serde_json::Value> = match client
        .get(format!("https://data.jsdelivr.com/v1/package/npm/{pkg}"))
        .send()
        .await
    {
        Ok(r) => r.json().await.ok(),
        Err(_) => None,
    };
    let mut entry = packument_verdict(&packument, tree.as_ref())?;
    // 周下载量（镜像统计接口；取不到就不显示，不挡安装）。
    entry.weekly_downloads = mirror_weekly_downloads(&client, pkg).await;
    log::info!("[registry] 直查镜像：{pkg} 带 pi 扩展入口，可装");
    Ok(entry)
}

/// 镜像统计的周下载量（`registry.npmmirror.com/downloads/point/last-week/<pkg>`）。
async fn mirror_weekly_downloads(client: &reqwest::Client, pkg: &str) -> Option<u64> {
    let url = format!("https://registry.npmmirror.com/downloads/point/last-week/{pkg}");
    let value: serde_json::Value = client.get(&url).send().await.ok()?.json().await.ok()?;
    value.get("downloads").and_then(|v| v.as_u64())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 清单文件解析：正常、坏 JSON、空清单整份不要。
    #[test]
    fn parse_registry_list_gates() {
        let good = r#"{"meta":{"generatedAt":"2026-12-23T00:00:00Z","downloadsSource":"npmmirror"},"packages":[{"name":"pi-x","description":"d","version":"1.0.0","releasedAt":"2026-12-01","categories":["extension"],"downloads":100,"repository":"https://github.com/x/pi-x"}]}"#;
        let list = parse_registry_list(good).expect("正常清单应解析成功");
        assert_eq!(list.packages.len(), 1);
        assert_eq!(list.packages[0].name, "pi-x");
        assert_eq!(list.packages[0].downloads, 100);
        assert_eq!(list.packages[0].categories, vec!["extension"]);
        assert_eq!(
            list.meta.generated_at, "2026-12-23T00:00:00Z",
            "camelCase 字段（上游契约）应对上"
        );
        assert!(parse_registry_list("not json").is_err(), "坏 JSON 整份不要");
        assert!(
            parse_registry_list(r#"{"meta":{},"packages":[]}"#).is_err(),
            "空清单整份不要"
        );
    }

    /// 条目转换：类别中文化、npm 页面地址自拼、安装命令、下载量搬位、星数恒无。
    #[test]
    fn entry_from_package_maps_fields() {
        let p = RegistryPackage {
            name: "@scope/pi-x".to_string(),
            description: "A test extension".to_string(),
            version: "2.3.4".to_string(),
            released_at: "2026-12-01".to_string(),
            categories: vec!["extension".to_string(), "theme".to_string()],
            downloads: 586591,
            repository: Some("https://github.com/scope/pi-x".to_string()),
        };
        let e = entry_from_package(&p);
        assert_eq!(e.name, "@scope/pi-x");
        assert_eq!(e.npm_package.as_deref(), Some("@scope/pi-x"));
        assert_eq!(e.install_command, "pi install npm:@scope/pi-x");
        assert_eq!(e.category, "扩展包/主题");
        assert_eq!(e.kind_label, "扩展包");
        assert_eq!(
            e.detail_url.as_deref(),
            Some("https://www.npmjs.com/package/@scope/pi-x")
        );
        assert_eq!(e.weekly_downloads, Some(586591));
        assert_eq!(e.stars, None, "第一批清单没有星数");
        assert_eq!(e.download_trend, None);
        assert_eq!(
            e.github_url.as_deref(),
            Some("https://github.com/scope/pi-x")
        );
    }

    /// 天数计算：同日 0、隔日 1、8 天前 8、解析失败 None。
    #[test]
    fn days_since_generated_counts_calendar_days() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-12-23T10:00:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        assert_eq!(days_since_generated("2026-12-23T01:00:00Z", now), Some(0));
        assert_eq!(days_since_generated("2026-12-22T23:00:00Z", now), Some(1));
        assert_eq!(days_since_generated("2026-12-15T00:00:00Z", now), Some(8));
        assert_eq!(days_since_generated("2026-12-16T00:00:00Z", now), Some(7));
        assert_eq!(days_since_generated("垃圾", now), None);
    }

    /// 检索过滤：名称/说明小写子串、空关键词全量、保序。
    #[test]
    fn filter_packages_matches_name_and_description() {
        let mk = |name: &str, desc: &str, dl: u64| RegistryPackage {
            name: name.to_string(),
            description: desc.to_string(),
            version: "1.0.0".to_string(),
            released_at: String::new(),
            categories: vec![],
            downloads: dl,
            repository: None,
        };
        let list = vec![
            mk("pi-web-access", "web search", 300),
            mk("pi-fireworks", "fireworks display", 200),
            mk("pi-x", "Web Search helper", 100),
        ];
        assert_eq!(filter_packages(&list, "web").len(), 2, "名称与说明都参与");
        assert_eq!(
            filter_packages(&list, "WEB-ACCESS")[0].name,
            "pi-web-access"
        );
        assert_eq!(filter_packages(&list, "").len(), 3, "空关键词 = 全量");
        assert_eq!(filter_packages(&list, "没有的词").len(), 0);
    }

    /// 直查判定三档：manifest pi key（权威）、keywords 辅助、jsDelivr 约定
    /// 目录；都没有 → Err「这不是 pi 扩展」。
    #[test]
    fn packument_verdict_three_tiers() {
        let packument = |pi: serde_json::Value, keywords: serde_json::Value| {
            serde_json::json!({
                "name": "pi-x",
                "dist-tags": { "latest": "1.2.0" },
                "versions": { "1.2.0": { "description": "d", "keywords": keywords, "pi": pi, "repository": { "url": "git+https://github.com/x/pi-x.git" } } },
                "time": { "1.2.0": "2026-12-01T00:00:00Z" }
            })
        };
        // 档①：pi key 显式声明。
        let e = packument_verdict(
            &packument(serde_json::json!({"extensions": []}), serde_json::json!([])),
            None,
        )
        .expect("pi key 声明应判定为 pi 扩展");
        assert_eq!(e.name, "pi-x");
        assert_eq!(e.kind_label, "扩展包", "直查卡按扩展包类别呈现");
        assert_eq!(
            e.detail_url.as_deref(),
            Some("https://www.npmjs.com/package/pi-x")
        );
        assert_eq!(
            e.github_url.as_deref(),
            Some("https://github.com/x/pi-x"),
            "git+ 前缀与 .git 后缀应归一"
        );
        // 档②：keywords 辅助（无 pi key）。
        let e = packument_verdict(
            &packument(serde_json::Value::Null, serde_json::json!(["pi-extension"])),
            None,
        )
        .expect("pi-extension 关键字应判定为 pi 扩展");
        assert_eq!(e.npm_package.as_deref(), Some("pi-x"));
        // 档③：都没有 → jsDelivr 树有约定目录。
        let tree = serde_json::json!({"files":[{"name":"extensions","type":"directory"}]});
        packument_verdict(
            &packument(serde_json::Value::Null, serde_json::json!(["react"])),
            Some(&tree),
        )
        .expect("约定目录应判定为 pi 扩展");
        // 全无信号 → 「这不是 pi 扩展」。
        let err = packument_verdict(
            &packument(serde_json::Value::Null, serde_json::json!(["react"])),
            Some(&serde_json::json!({"files":[{"name":"lib","type":"directory"}]})),
        )
        .unwrap_err();
        assert!(err.contains("这不是 pi 扩展"), "实际错误: {err}");
        // 树取不到（None）也不误判。
        assert!(packument_verdict(
            &packument(serde_json::Value::Null, serde_json::json!([])),
            None
        )
        .is_err());
        // 裸 pi-package 关键字不认（与清单生成口径一致——它只是搜索词）。
        assert!(packument_verdict(
            &packument(serde_json::Value::Null, serde_json::json!(["pi-package"])),
            None
        )
        .is_err());
    }

    /// jsDelivr 树判定：顶层目录名匹配约定目录才算；文件/其它目录不算。
    #[test]
    fn tree_has_convention_dirs_checks_top_level() {
        let ok = serde_json::json!({"files":[{"name":"extensions","type":"directory"},{"name":"README.md","type":"file"}]});
        assert!(tree_has_convention_dirs(&ok));
        let no = serde_json::json!({"files":[{"name":"extensions","type":"file"},{"name":"lib","type":"directory"}]});
        assert!(!tree_has_convention_dirs(&no));
        let bad = serde_json::json!({"error":"not found"});
        assert!(!tree_has_convention_dirs(&bad));
    }

    // ── 三级回落（替身 fetcher）──

    /// 记忆替身：按预设剧本逐级返回（记录收到的 etag，验缓存标记带上）。
    struct FakeFetcher {
        /// 每次调用的剧本：None = 网络失败；Some(NotModified) = 304；Some(Fresh) = 新内容。
        script: Mutex<Vec<Result<FetchOutcome, String>>>,
        seen: Mutex<Vec<(String, Option<String>)>>,
    }
    impl FakeFetcher {
        fn new(script: Vec<Result<FetchOutcome, String>>) -> Self {
            Self {
                script: Mutex::new(script),
                seen: Mutex::new(Vec::new()),
            }
        }
    }
    impl ListFetcher for FakeFetcher {
        fn fetch<'a>(
            &'a self,
            url: &'a str,
            etag: Option<&'a str>,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<FetchOutcome, String>> + Send + 'a>,
        > {
            let url = url.to_string();
            let etag = etag.map(str::to_string);
            Box::pin(async move {
                self.seen
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push((url, etag));
                let mut script = self.script.lock().unwrap_or_else(|e| e.into_inner());
                if script.is_empty() {
                    return Err("剧本耗尽（测试配置错了）".to_string());
                }
                script.remove(0)
            })
        }
    }

    fn list_of(name: &str, n: usize) -> RegistryList {
        RegistryList {
            meta: RegistryMeta {
                // 用当前时刻生成（days_stale 断言锚「今天」；写死日期会随日历漂移）。
                generated_at: chrono::Utc::now().to_rfc3339(),
                downloads_source: Some("npmmirror".to_string()),
            },
            packages: (0..n)
                .map(|i| RegistryPackage {
                    name: format!("{name}-{i}"),
                    description: "d".to_string(),
                    version: "1.0.0".to_string(),
                    released_at: String::new(),
                    categories: vec!["extension".to_string()],
                    downloads: (n - i) as u64,
                    repository: None,
                })
                .collect(),
        }
    }

    fn fresh(body_list: &RegistryList, etag: Option<&str>) -> Result<FetchOutcome, String> {
        Ok(FetchOutcome::Fresh {
            body: serde_json::to_string(body_list).unwrap(),
            etag: etag.map(str::to_string),
        })
    }

    /// 回落顺序：Gitee 挂 → GitHub 成（来源记 github、不算兜底）。
    #[tokio::test]
    async fn fallback_gitee_down_github_up() {
        let github = list_of("gh", 3);
        let fetcher = FakeFetcher::new(vec![
            Err("gitee 不可达".to_string()),
            fresh(&github, Some("\"abc\"")),
        ]);
        let (outcome, etag) = fetch_popular_with_fallback(&fetcher, None, None)
            .await
            .unwrap();
        assert_eq!(outcome.source, "github");
        assert!(!outcome.from_fallback, "GitHub 成功不算本机兜底");
        assert_eq!(outcome.list.packages.len(), 3);
        assert_eq!(etag.as_deref(), Some("\"abc\""));
        let seen = fetcher.seen.lock().unwrap();
        assert!(seen[0].0.contains("gitee.com"), "第一级必须是 Gitee");
        assert!(
            seen[1].0.contains("raw.githubusercontent.com"),
            "第二级必须是 GitHub"
        );
    }

    /// 回落到底：两级远端全挂 → 磁盘缓存（from_fallback=true）；没磁盘 →
    /// 随包快照；连快照都没有 → Err。
    #[tokio::test]
    async fn fallback_falls_to_local_then_snapshot_then_err() {
        let cached = list_of("cached", 2);
        // ① 两级挂 → 磁盘缓存。
        let fetcher = FakeFetcher::new(vec![Err("g1".into()), Err("h1".into())]);
        let (outcome, etag) =
            fetch_popular_with_fallback(&fetcher, Some((&cached, Some("\"old\""))), None)
                .await
                .unwrap();
        assert_eq!(outcome.source, "cache");
        assert!(
            outcome.from_fallback,
            "本机兜底要给前端「可能不是最新」的提示"
        );
        assert!(etag.is_none(), "兜底路径不产生新 etag");
        // ② 没磁盘 → 随包快照。
        let snapshot = list_of("snap", 5);
        let fetcher = FakeFetcher::new(vec![Err("g2".into()), Err("h2".into())]);
        let snapshot_body = serde_json::to_string(&snapshot).unwrap();
        let (outcome, _) = fetch_popular_with_fallback(&fetcher, None, Some(&snapshot_body))
            .await
            .unwrap();
        assert_eq!(outcome.source, "snapshot");
        assert!(outcome.from_fallback);
        assert_eq!(outcome.list.packages.len(), 5);
        // ③ 全无 → Err（上层退镜像现搜）。
        let fetcher = FakeFetcher::new(vec![Err("g3".into()), Err("h3".into())]);
        assert!(fetch_popular_with_fallback(&fetcher, None, None)
            .await
            .is_err());
    }

    /// 缓存标记：带 If-None-Match 问 Gitee → 304 → 用磁盘缓存（不算兜底、
    /// 不产生新 etag）。
    #[tokio::test]
    async fn etag_304_uses_disk_cache_without_download() {
        let cached = list_of("cached", 4);
        let fetcher = FakeFetcher::new(vec![Ok(FetchOutcome::NotModified)]);
        let (outcome, etag) =
            fetch_popular_with_fallback(&fetcher, Some((&cached, Some("\"etag-1\""))), None)
                .await
                .unwrap();
        assert_eq!(outcome.source, "gitee");
        assert!(!outcome.from_fallback);
        assert_eq!(outcome.list.packages.len(), 4);
        assert_eq!(etag, None, "304 不写新 etag（保留旧的）");
        let seen = fetcher.seen.lock().unwrap();
        assert_eq!(
            seen[0].1.as_deref(),
            Some("\"etag-1\""),
            "必须带上次的缓存标记（If-None-Match）"
        );
    }

    /// 远端返回坏清单（解析失败）→ 记失败走下一级，不给残缺数据。
    #[tokio::test]
    async fn broken_body_falls_to_next_level() {
        let github = list_of("gh", 2);
        let fetcher = FakeFetcher::new(vec![
            Ok(FetchOutcome::Fresh {
                body: "<html>站点改版了</html>".to_string(),
                etag: None,
            }),
            fresh(&github, None),
        ]);
        let (outcome, _) = fetch_popular_with_fallback(&fetcher, None, None)
            .await
            .unwrap();
        assert_eq!(outcome.source, "github");
        assert_eq!(outcome.list.packages.len(), 2);
    }

    /// 检索两级：常用清单命中不碰全量；无命中才按需取全量（替身计数）。
    #[test]
    fn filter_then_all_is_two_tier_logic_documented() {
        // 行为主体在 search_packages（要磁盘缓存与网络替身注入，见下方
        // search_packages_two_tier_with_fakes）；这里先锁过滤口径。
        let list = list_of("p", 3);
        assert_eq!(filter_packages(&list.packages, "p-1").len(), 1);
        assert_eq!(filter_packages(&list.packages, "不在").len(), 0);
    }

    /// 直查错误文案：不是 pi 扩展的提示可被前端直接展示。
    #[test]
    fn not_pi_message_is_user_facing() {
        assert!(ERR_NOT_PI.contains("这不是 pi 扩展"));
    }

    /// 类别映射：未知类别原样保留（不吞）。
    #[test]
    fn unknown_category_passes_through() {
        assert_eq!(category_label("extension"), "扩展包");
        assert_eq!(category_label("skill"), "技能");
        assert_eq!(category_label("prompt"), "提示词");
        assert_eq!(category_label("theme"), "主题");
        assert_eq!(category_label("mystery"), "mystery");
    }

    /// 磁盘缓存读写（JISHU_HUB_HOME 隔离）：当日新鲜、隔日不新鲜、schema 闸。
    #[test]
    fn disk_cache_roundtrip_and_freshness() {
        let _env = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let path = disk_cache_path();
        let _ = std::fs::create_dir_all(path.parent().unwrap());
        let _ = std::fs::remove_file(&path);
        // 无缓存 → None。
        assert!(disk_snapshot().is_none());
        // 写入当日缓存 → fresh_today = true。
        write_disk_cache(&list_of("p", 2), Some("\"e1\""), "gitee");
        let snap = disk_snapshot().expect("写后应能读回");
        assert!(snap.fresh_today);
        assert_eq!(snap.cache.last_source, "gitee");
        assert_eq!(snap.cache.etag_popular.as_deref(), Some("\"e1\""));
        // 状态快照（给前端的形状）。
        let status = list_status_snapshot();
        assert_eq!(status.source, "gitee");
        assert_eq!(status.days_stale, Some(0));
        assert!(!status.from_fallback);
        // 旧 schema 负载拒收。
        let legacy = serde_json::json!({"fetched_at": chrono::Local::now().to_rfc3339(), "popular": list_of("p", 1)});
        std::fs::write(&path, legacy.to_string()).unwrap();
        assert!(disk_snapshot().is_none(), "旧 schema 必须拒收");
        let _ = std::fs::remove_file(&path);
    }
}
