//! 插件市场「扩展生态」的目录与扩展/技能更新（v0.10.3 需求15 改造）。
//!
//! 数据源：自有清单源 **jishu-registry**（GitHub + Gitee 两仓库，每天由
//! 那边的定时任务生成 npm 全部 pi 扩展的清单）——取用三级回落（Gitee 带
//! 缓存标记 → GitHub → 本机磁盘缓存 → 随包快照）、每天最多取一次、「清单
//! N 天没更新」的口径全部集中在 [`super::registry_list`]。不再抓
//! piindex.dev 的网页：站点换了首页后清单断供（01-根因分析），解析网页的
//! 旧路整段已删，磁盘上旧缓存（piindex-cache.json）也不再读。
//!
//! 本文件保留两块：
//! - [`PiindexEntry`]：市场卡条目的跨端冻结形状——registry_list 把新清单
//!   条目转换成本形状（类别英→中、npm 页面地址自拼），市场页 / 插件中心 /
//!   装后引导卡 / 插件推荐预检索的消费端不用改形状；
//! - 扩展与技能的检测 / 批量更新（扩展「检查更新」v0.10.3 需求15 改查
//!   npm 国内镜像的单个包信息——此前查国外官方源）。

use std::collections::BTreeMap;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::Emitter;

/// 评审八（camelCase→snake_case 统一）：全仓 JSON 字段口径收敛为
/// snake_case——多词字段源码名本就是 snake_case，仅删 rename 属性即随
/// serde 默认（字段名原样）序列化。磁盘缓存负载随之变 snake（旧 camel
/// 负载由 CACHE_SCHEMA 版本闸整体拒收重拉，见下方注释）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PiindexEntry {
    pub name: String,
    /// 中文说明（piindex 中文页，176/192 有；缺失为空串——前端兜底英文）。
    pub description: String,
    pub npm_package: Option<String>,
    pub github_url: Option<String>,
    /// 完整安装命令原文（`pi install npm:<pkg>` / `pi install git:github.com/…`）；
    /// git 源卡无 npm 包名，前端安装按钮直接取命令尾段作安装源。
    pub install_command: String,
    /// 中文分类（resource-tag data-label；多分类以「/」连接）。
    pub category: String,
    /// 资源类型中文名（扩展包/主题等）。
    pub kind_label: String,
    /// piindex 页面链接：详情页 /zh/packages/<slug>/（仅少数卡有）→
    /// 站内检索页 /zh/?q=<name>（站点 JS 读 ?q= 参数，全卡可定位）。
    pub detail_url: Option<String>,
    pub stars: Option<u64>,
    pub weekly_downloads: Option<u64>,
    /// 周下载量涨跌（站点预拼文本，如「▼30%」/「▲1%」；部分卡缺）。
    pub download_trend: Option<String>,
    /// 站点预拼接的中英文检索全文（data-search）。
    #[serde(default)]
    pub search_text: String,
}

// ── 清单的取与检索（委托 registry_list——三级回落 / 缓存 / 每日一次都在那边）──

fn http() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        // v0.9.8 需求8 D8-2-3：20s→12s——缩短弱网首判等待（8s 慢载提示出现
        // 后不久即可转入 npm 兜底，重试钮可点时机同步提前）。
        .timeout(Duration::from_secs(12))
        .user_agent("jishu-hub")
        .build()
        .map_err(|e| e.to_string())
}

/// 清单条目 → 市场卡条目（保序——上游已按周下载量排好）。
fn entries_of(packages: Vec<super::registry_list::RegistryPackage>) -> Vec<PiindexEntry> {
    packages
        .iter()
        .map(super::registry_list::entry_from_package)
        .collect()
}

/// 检索：关键词命中名称/说明（大小写不敏感；空关键词返回常用清单全量）。
/// 常用清单搜不到再去全量（按需下载，registry_list 内部两级）。清单本身
/// 取不到（三级回落全空）才 Err——前端据此退 npm 国内镜像现搜。
/// v0.10.1 需求5：中文说明也参与——「中文说明里有这个词」的卡此前搜不到。
pub async fn piindex_search(keyword: Option<&str>) -> Result<Vec<PiindexEntry>, String> {
    Ok(entries_of(
        super::registry_list::search_packages(keyword).await?,
    ))
}

/// 手动触发刷新（「更新清单」按钮）：绕过两级缓存强制网络拉取 → 写盘。
pub async fn piindex_refresh() -> Result<Vec<PiindexEntry>, String> {
    Ok(entries_of(super::registry_list::refresh_packages().await?))
}

/// 整份常用清单（内存缓存 → 当日磁盘缓存命中就不联网；都没有才三级回落）。
/// 给检索函数（v0.10.1 需求5 `equip search` 与首条消息的预检索）用：那边
/// 按自己的命中规则在清单上筛，不走上面的子串检索。
pub async fn piindex_entries() -> Result<Vec<PiindexEntry>, String> {
    let outcome = super::registry_list::popular_list(false).await?;
    Ok(entries_of(outcome.list.packages))
}

// ── v0.9.8 需求8 A1：启动后台预拉取（每日对齐从「首次打开市场」提前到
//    「应用启动」——弱网首开市场直接渲染缓存）──────────────────────────

/// v0.10.3 需求15：预拉取改走 registry_list（当日磁盘缓存命中即零网络，
/// 「每天最多取一次」由磁盘缓存保证；变化判定按清单条目数据比）。
async fn prefetch_once() -> Result<bool, String> {
    super::registry_list::prefetch_once().await
}

/// 预拉取跳过判定（纯委托）：当日缓存已对齐 → true（零网络）。
fn prefetch_should_skip() -> bool {
    super::registry_list::prefetch_should_skip()
}

/// 启动后台预拉取（lib.rs setup 延后 ~10s 调用，避开启动高峰）：
/// 1. 无磁盘缓存（首装）→ 三级回落取一次写盘；
/// 2. 有缓存且非当日 → 对齐；
/// 3. 当日已对齐 → 跳过（零网络）；
/// 4. 失败静默重试一次（30s 退避），再失败放弃（下次启动再来）——启动
///    预拉取失败不弹任何 UI。
/// 数据有变化 → emit `piindex-updated`（市场页若开着增量刷新）。
pub async fn piindex_prefetch(app: tauri::AppHandle) {
    if prefetch_should_skip() {
        log::info!("[piindex] prefetch skip: 当日缓存已对齐");
        return;
    }
    let (changed, first_err) = match prefetch_once().await {
        Ok(changed) => (changed, None),
        Err(e) => {
            log::warn!("[piindex] prefetch 首次失败，30s 后静默重试: {e}");
            tokio::time::sleep(Duration::from_secs(30)).await;
            match prefetch_once().await {
                Ok(changed) => (changed, Some(e)),
                Err(e2) => {
                    log::warn!("[piindex] prefetch 重试仍失败，放弃（下次启动再来）: {e2}");
                    return;
                }
            }
        }
    };
    if let Some(e) = first_err {
        log::info!("[piindex] prefetch 重试成功（首次失败: {e}）");
    }
    if changed {
        log::info!("[piindex] prefetch: 清单数据有更新，emit piindex-updated");
        let _ = app.emit("piindex-updated", ());
    } else {
        log::info!("[piindex] prefetch: 清单数据无变化（当日已对齐）");
    }
}

// ── 扩展（pi packages）检测/批量更新 ──

/// 评审八：字段口径随全仓统一为 snake_case（has_update 等），删 rename 属性。
#[derive(Debug, Clone, Serialize)]
pub struct ExtensionUpdateStatus {
    pub package: String,
    pub installed: String,
    pub latest: String,
    pub has_update: bool,
}

fn agent_settings_path() -> Result<std::path::PathBuf, String> {
    crate::agent::jishu_self::paths::agent_dir()
        .map(|d| d.join("settings.json"))
        .map_err(|e| e.to_string())
}

fn read_packages() -> Result<Vec<String>, String> {
    let path = agent_settings_path()?;
    let content = std::fs::read_to_string(&path).unwrap_or_else(|_| "{}".to_string());
    let settings: serde_json::Value =
        serde_json::from_str(&content).map_err(|e| format!("pi settings.json 损坏: {e}"))?;
    Ok(settings
        .get("packages")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default())
}

async fn npm_index(pkg: &str) -> Result<NpmIndex, String> {
    // v0.10.3 需求15：「检查更新」改查 npm 国内镜像的单个包信息（此前查
    // 国外官方源 registry.npmjs.org，国内不保证一直稳；镜像同一
    // 份 npm 数据，dist-tags.latest 相同）。
    let value: serde_json::Value = http()?
        .get(format!("https://registry.npmmirror.com/{pkg}"))
        .send()
        .await
        .map_err(|e| format!("npm 镜像不可达: {e}"))?
        .error_for_status()
        .map_err(|e| format!("npm 镜像查询失败（{pkg}）: {e}"))?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    let latest = value
        .get("dist-tags")
        .and_then(|t| t.get("latest"))
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .ok_or_else(|| format!("npm 无 latest 标签（{pkg}）"))?;
    // 需求33 批次03：内置包的可更新目标要从全量版本列表里挑「允许范围内的最新
    // 正式版」，latest 只是 dist-tags——同一份响应里就有 versions 全集，不多发请求。
    let versions = value
        .get("versions")
        .and_then(|v| v.as_object())
        .map(|m| m.keys().cloned().collect::<Vec<String>>())
        .unwrap_or_default();
    Ok(NpmIndex { latest, versions })
}

/// 镜像单包索引：dist-tags.latest + 全量版本列表（需求33 批次03 加 versions）。
struct NpmIndex {
    latest: String,
    versions: Vec<String>,
}

/// 需求33 批次03：可更新目标 = **允许范围内的最新正式版**，三处（检查更新命令 /
/// 市场卡 / 插件中心卡）同一口径：内置包走 [`jishu_self::builtin_update_target_of`]，
/// 非内置包照旧 npm latest。latest 被范围排除时记一行日志（包名 / latest / 上界 /
/// 目标），只进日志与文档，不面向用户（用户裁决：与已是最新版完全同态，不加注释）。
fn resolve_update_target(pkg: &str, idx: &NpmIndex) -> String {
    match super::jishu_self::builtin_update_target_of(pkg, &idx.versions) {
        Some(target) => {
            if target != idx.latest {
                let max = super::jishu_self::builtin_max_version_of(pkg);
                log::info!(
                    "[piindex] {pkg}: latest {latest} 超范围 max={max:?}，目标 {target}",
                    latest = idx.latest
                );
            }
            target
        }
        None => idx.latest.clone(),
    }
}

fn split_package(entry: &str) -> Option<(&str, &str)> {
    let pkg = entry.strip_prefix("npm:")?;
    pkg.rsplit_once('@').filter(|(name, _)| !name.is_empty())
}

/// 版本不等判定（评审 P2：替代字符串不等，对齐项目既有 byVersionDesc 风格
/// ——按 `.` 分段数值比较，段缺失补 0；任一段非数字则回退字符串不等）。
/// 修复两误报："1.0" vs "1.0.0"（字符串不等 → 误报有更新）、
/// "1.2.10" vs "1.2.9"（字符串比较 10 < 9 → 误报无更新）。
fn version_ne(a: &str, b: &str) -> bool {
    let segs_a: Vec<&str> = a.trim().split('.').collect();
    let segs_b: Vec<&str> = b.trim().split('.').collect();
    let parsed = |segs: &[&str]| -> Option<Vec<u64>> {
        segs.iter().map(|s| s.parse::<u64>().ok()).collect()
    };
    match (parsed(&segs_a), parsed(&segs_b)) {
        (Some(va), Some(vb)) => {
            let len = va.len().max(vb.len());
            (0..len).any(|i| va.get(i).copied().unwrap_or(0) != vb.get(i).copied().unwrap_or(0))
        }
        // 非数字段（预发布后缀/元数据）无法数值化——回退字符串不等。
        _ => a != b,
    }
}

/// 批量更新报告（评审 P2：partial failure 可见——前端按字段渲染；跨端
/// 契约字段名冻结 updated/failed/name/error。partial failure 仍完成可完成
/// 的项，失败项带原因出现在 failed，不再整批 Err / 静默丢失）。
#[derive(Debug, Serialize)]
pub struct BatchUpdateReport {
    /// 成功更新的包名/slug 列表。
    pub updated: Vec<String>,
    /// 失败项（name + 原因）。
    pub failed: Vec<BatchUpdateFailure>,
}

/// 单个失败项（字段名跨端冻结：name/error）。
#[derive(Debug, Serialize)]
pub struct BatchUpdateFailure {
    pub name: String,
    pub error: String,
}

/// 逐项结果 → 报告（纯函数可单测；保序）。
fn batch_report(results: Vec<(String, Result<String, String>)>) -> BatchUpdateReport {
    let mut updated = Vec::new();
    let mut failed = Vec::new();
    for (name, outcome) in results {
        match outcome {
            Ok(_) => updated.push(name),
            Err(error) => failed.push(BatchUpdateFailure { name, error }),
        }
    }
    BatchUpdateReport { updated, failed }
}

/// 单个包的更新状态（纯函数）。`installed_in_pool` 是**实际装着的版本**——登记串
/// 上的版本只是安装当时的快照，会陈旧；实装目录读不到时才用登记串上的。
///
/// v0.10.0 需求13（2026-12-06 用户装包反馈）：修前拿登记串上的版本比。内置包手动
/// 更新后登记被改回钉定版本（实装 4.5.3、登记 4.3.0），于是永远报「可更新」，
/// 卡上的版本号却已经是 4.5.3。
fn update_status(
    package: &str,
    installed_in_pool: Option<String>,
    registered: &str,
    latest: &str,
) -> ExtensionUpdateStatus {
    let installed = installed_in_pool.unwrap_or_else(|| registered.to_string());
    ExtensionUpdateStatus {
        package: package.to_string(),
        has_update: version_ne(latest, &installed),
        latest: latest.to_string(),
        installed,
    }
}

/// 检测更新：实装版本（读不到时用登记版本）vs npm latest（并发）。
pub async fn extension_check_updates() -> Result<Vec<ExtensionUpdateStatus>, String> {
    let packages = read_packages()?;
    let futures: Vec<_> = packages
        .iter()
        .filter_map(|entry| {
            let (pkg, ver) = split_package(entry)?;
            let installed_in_pool = super::jishu_self::installed_package_version(pkg);
            Some(async move {
                match npm_index(pkg).await {
                    Ok(idx) => {
                        // 需求33 批次03：可更新目标 = 允许范围内最新正式版（不再直接拿 latest）。
                        let target = resolve_update_target(pkg, &idx);
                        update_status(pkg, installed_in_pool, ver, &target)
                    }
                    Err(e) => {
                        log::warn!("[piindex] {e}");
                        let installed = installed_in_pool.unwrap_or_else(|| ver.to_string());
                        ExtensionUpdateStatus {
                            package: pkg.to_string(),
                            latest: installed.clone(),
                            installed,
                            has_update: false,
                        }
                    }
                }
            })
        })
        .collect();
    Ok(futures_util::future::join_all(futures).await)
}

/// 批量更新：把给定包（空=全部有更新的）钉到 npm latest，原子写回
/// settings.json。pi 进程下次启动按新钉定版本自装；运行中的旧进程由
/// 签名漂移/新会话自然换代。评审 P2：返回 {updated, failed} 双列报告——
/// partial failure 仍完成可完成的项，失败项不再整批 Err 或静默丢失。
pub async fn extension_update(packages: Option<Vec<String>>) -> Result<BatchUpdateReport, String> {
    let statuses = extension_check_updates().await?;
    let targets: Vec<_> = statuses
        .iter()
        .filter(|s| match &packages {
            Some(list) => list
                .iter()
                .any(|p| p == &s.package || p == &format!("npm:{}@{}", s.package, s.installed)),
            None => true,
        })
        .filter(|s| s.has_update)
        .collect();
    if targets.is_empty() {
        return Ok(BatchUpdateReport {
            updated: Vec::new(),
            failed: Vec::new(),
        });
    }
    // 走 pi 包管理器安装到新版本（npm 装载 + settings.json 钉定注册一步
    // 完成——与安装链 pi_package_install_online 同机制，比我方手改
    // settings.json 更可靠：pi 的 managed install 同步维护 npm/package.json）。
    // 单包失败记 warn 继续（批量语义），失败随 failed 列如实上报。
    let mut results: Vec<(String, Result<String, String>)> = Vec::new();
    for status in &targets {
        let source = format!("npm:{}@{}", status.package, status.latest);
        // v0.10.3 需求33：内置包的允许范围上界——npm latest 落在 [钉版, max) 外的（如
        // pi-subagents 0.91.0 九工具 breaking 形态）不装，如实报失败；用户换版本的意图
        // （手动更新记录）只认装成功的。
        if let Err(e) =
            super::jishu_self::builtin_update_refusal(status.package.as_str(), &status.latest)
        {
            log::warn!("[piindex] 扩展更新 {} 不装：{e}", status.package);
            results.push((status.package.clone(), Err(e)));
            continue;
        }
        let outcome =
            crate::agent::jishu_self::JishuSelfAgent::run_pi_package_command("install", &source)
                .await
                .map(|_| status.latest.clone());
        if outcome.is_ok() {
            // 装完核对据此判「装了仍对不上」才记 install_missed。
            crate::agent::jishu_self::integrity::note_install_attempted(&status.package, &source);
        }
        if let Err(e) = &outcome {
            log::warn!("[piindex] 扩展更新失败 {}: {e}", status.package);
        }
        results.push((status.package.clone(), outcome));
    }
    // v0.10.2 需求3：更新装完也试装载一次；报装载失败
    // → 认包、修一次（核对自身失败只告警——不挡这条路的返回）。
    if results.iter().any(|(_, r)| r.is_ok()) {
        if let Err(e) = crate::agent::jishu_self::integrity::verify_after_install().await {
            log::warn!("[piindex] 更新后核对未通过: {e}");
        }
    }
    // v0.10.3 需求33：更新成功的内置包记成手动更新记录（之后自愈按它装回、不降级）；
    // 批次04：记账入口单一（装回钉版 = 撤销），市场更新只会装到比钉版新的版本，走的是记那支。
    for (pkg, result) in &results {
        if let Ok(version) = result {
            crate::agent::jishu_self::settle_builtin_version_after_install(pkg, version);
        }
    }
    Ok(batch_report(results))
}

// ── 技能（SkillHub）检测/批量更新 ──

/// 评审八：字段口径随全仓统一为 snake_case（has_update 等），删 rename 属性。
#[derive(Debug, Clone, Serialize)]
pub struct SkillUpdateStatus {
    pub slug: String,
    pub installed: String,
    pub latest: String,
    pub has_update: bool,
}

pub async fn skillhub_check_updates() -> Result<Vec<SkillUpdateStatus>, String> {
    // 台账读不出来是「不知道装了什么」，不是「什么都没装」（评审修复轮 R3）。
    let installed: BTreeMap<String, String> =
        super::skillhub::skillhub_installed().map_err(|e| format!("无法检查技能更新：{e}"))?;
    let futures: Vec<_> = installed
        .iter()
        .map(|(slug, ver)| {
            let slug = slug.clone();
            let ver = ver.clone();
            async move {
                let latest = match super::skillhub::skillhub_detail(&slug).await {
                    Ok(d) if !d.version.is_empty() => d.version,
                    _ => {
                        return SkillUpdateStatus {
                            slug: slug.clone(),
                            installed: ver.clone(),
                            latest: ver.clone(),
                            has_update: false,
                        }
                    }
                };
                SkillUpdateStatus {
                    slug,
                    has_update: version_ne(&latest, &ver),
                    installed: ver,
                    latest,
                }
            }
        })
        .collect();
    Ok(futures_util::future::join_all(futures).await)
}

/// 批量更新：逐项覆盖安装（skillhub_install 幂等——重下 zip 覆盖落盘 +
/// 台账刷新版本）。空=全部有更新的。评审 P2：与 extension_update 同形状
/// 返回 {updated, failed}；partial failure 仍完成可完成的项。
pub async fn skillhub_update(slugs: Option<Vec<String>>) -> Result<BatchUpdateReport, String> {
    let statuses = skillhub_check_updates().await?;
    let mut results: Vec<(String, Result<String, String>)> = Vec::new();
    for status in statuses {
        if !status.has_update {
            continue;
        }
        if let Some(list) = &slugs {
            if !list.contains(&status.slug) {
                continue;
            }
        }
        let outcome = super::skillhub::skillhub_install(&status.slug).await;
        if let Err(e) = &outcome {
            log::warn!("[piindex] skill 更新失败 {}: {e}", status.slug);
        }
        results.push((status.slug, outcome));
    }
    Ok(batch_report(results))
}

/// 单包检测更新（已安装页卡片独立检查）。
pub async fn extension_check_update(package: &str) -> Result<ExtensionUpdateStatus, String> {
    let packages = read_packages()?;
    let entry = packages
        .iter()
        .find(|e| split_package(e).is_some_and(|(pkg, _)| pkg == package))
        .ok_or_else(|| format!("未安装: {package}"))?;
    let (pkg, ver) = split_package(entry).unwrap();
    let idx = npm_index(pkg).await?;
    let target = resolve_update_target(pkg, &idx);
    Ok(update_status(
        pkg,
        super::jishu_self::installed_package_version(pkg),
        ver,
        &target,
    ))
}

/// 单技能检测更新（已安装页卡片独立检查）。
pub async fn skillhub_check_update(slug: &str) -> Result<SkillUpdateStatus, String> {
    let installed =
        super::skillhub::skillhub_installed().map_err(|e| format!("无法检查技能更新：{e}"))?;
    let ver = installed
        .get(slug)
        .ok_or_else(|| format!("未安装: {slug}"))?
        .clone();
    let latest = super::skillhub::skillhub_detail(slug)
        .await
        .map_err(|e| format!("市场查询失败: {e}"))?
        .version;
    if latest.is_empty() {
        return Ok(SkillUpdateStatus {
            slug: slug.to_string(),
            installed: ver.clone(),
            latest: ver,
            has_update: false,
        });
    }
    Ok(SkillUpdateStatus {
        slug: slug.to_string(),
        has_update: version_ne(&latest, &ver),
        installed: ver,
        latest,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    /// settings.json 条目拆分（npm:pkg@ver）。
    #[test]
    fn splits_pinned_packages() {
        assert_eq!(
            split_package("npm:@juicesharp/rpiv-todo@2.11.0"),
            Some(("@juicesharp/rpiv-todo", "2.11.0"))
        );
        assert_eq!(
            split_package("npm:pi-lens@4.3.0"),
            Some(("pi-lens", "4.3.0"))
        );
        assert_eq!(split_package("git:https://x"), None);
    }

    /// 字符串不等。
    #[test]
    fn version_ne_numeric_segment_compare() {
        // 等价版本不误报（字符串不等曾误报的两类）。
        assert!(!version_ne("1.0", "1.0.0"));
        assert!(!version_ne("4.3", "4.3.0.0"));
        assert!(!version_ne("1.2.10", "1.2.10"));
        // 真实差异不漏报（含数值序：字符串比较 10 < 9 的反例）。
        assert!(version_ne("1.2.10", "1.2.9"));
        assert!(version_ne("1.2.9", "1.2.10"));
        assert!(version_ne("2.0.0", "1.9.9"));
        // 非数字段（预发布/元数据）回退字符串不等。
        assert!(version_ne("1.0.0-beta", "1.0.0"));
        assert!(version_ne("abc", "abd"));
        assert!(!version_ne("abc", "abc"));
    }

    /// 版本号不作数（内置包手动更新后登记被改回钉定版本的现场）。
    #[test]
    fn update_status_goes_by_the_version_actually_installed() {
        // 实装已是最新、登记还是旧版本号 → 不报可更新，installed 报实装版本。
        let s = update_status("pi-lens", Some("4.5.3".to_string()), "4.3.0", "4.5.3");
        assert!(!s.has_update, "实装已是最新，不报可更新");
        assert_eq!(s.installed, "4.5.3");
        assert_eq!(s.latest, "4.5.3");
        // 实装是旧版：照常报。
        let s = update_status("pi-lens", Some("4.3.0".to_string()), "4.5.3", "4.5.3");
        assert!(s.has_update, "实装是旧版，报可更新");
        assert_eq!(s.installed, "4.3.0");
        // 实装目录读不到：回落登记串上的版本。
        let s = update_status("pi-lens", None, "4.3.0", "4.5.3");
        assert!(s.has_update);
        assert_eq!(s.installed, "4.3.0");
        let s = update_status("pi-lens", None, "4.5.3", "4.5.3");
        assert!(!s.has_update);
    }

    /// 需求33 批次03：检查更新命令的目标口径——内置包取允许范围内最新正式版，
    /// 不再出现 npm latest；非内置包照旧 latest。这份用例锁的就是三处共用
    /// （检查更新 / 市场卡 / 插件中心卡都消费同一 ExtensionUpdateStatus）的那个源头。
    #[test]
    fn resolve_update_target_keeps_update_inside_allowed_range() {
        let idx = |latest: &str, versions: &[&str]| NpmIndex {
            latest: latest.to_string(),
            versions: versions.iter().map(|s| s.to_string()).collect(),
        };
        // 现场复现（截图）：已装 0.90.0、npm latest 0.91.0、max 0.91.0 →
        // 目标是范围内最新 0.90.7，不再端 0.91.0。
        let target = resolve_update_target(
            "pi-subagents",
            &idx("0.91.0", &["0.72.0", "0.90.0", "0.90.7", "0.91.0"]),
        );
        assert_eq!(target, "0.90.7");
        // 已装 == 目标：与现有「已是最新版」同一判定（version_ne 不报）。
        let s = update_status(
            "pi-subagents",
            Some("0.90.7".to_string()),
            "0.90.0",
            &target,
        );
        assert!(!s.has_update, "已装在范围内已是最新 → 不报可更新");
        // 已装在范围内但落后于目标：按钮指向范围内那版。
        let s = update_status(
            "pi-subagents",
            Some("0.90.0".to_string()),
            "0.90.0",
            &target,
        );
        assert!(s.has_update);
        assert_eq!(s.latest, "0.90.7", "按钮只指向范围内那版，不出现 0.91.0");
        // 非内置包照旧 latest，不受清单管。
        assert_eq!(
            resolve_update_target("left-pad", &idx("9.9.9", &["1.0.0", "9.9.9"])),
            "9.9.9"
        );
    }

    /// partial failure 不丢失败项也不拦成功项。
    #[test]
    fn batch_report_splits_updated_and_failed() {
        let results = vec![
            ("a".to_string(), Ok("1.0".to_string())),
            ("b".to_string(), Err("boom".to_string())),
            ("c".to_string(), Ok("2.0".to_string())),
            ("d".to_string(), Err("slow".to_string())),
        ];
        let report = batch_report(results);
        assert_eq!(report.updated, vec!["a".to_string(), "c".to_string()]);
        assert_eq!(report.failed.len(), 2);
        assert_eq!(report.failed[0].name, "b");
        assert_eq!(report.failed[0].error, "boom");
        assert_eq!(report.failed[1].name, "d");
        assert_eq!(report.failed[1].error, "slow");
        // 全成功 / 全失败两极。
        let all_ok = batch_report(vec![("x".to_string(), Ok(String::new()))]);
        assert!(all_ok.failed.is_empty() && all_ok.updated == vec!["x".to_string()]);
        let all_bad = batch_report(vec![("y".to_string(), Err("e".to_string()))]);
        assert!(all_bad.updated.is_empty() && all_bad.failed.len() == 1);
        assert_eq!(batch_report(Vec::new()).updated.len(), 0);
    }
}
