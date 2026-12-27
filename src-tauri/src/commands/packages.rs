use std::sync::Mutex;

use tauri::Emitter;

use crate::{agent, with_app_state, AppState};

/// v0.9.7 需求3 补充：Pi Index 在线目录检索（awesome-pi 清单，本地过滤）。
#[tauri::command]
pub(crate) async fn piindex_search(
    keyword: Option<String>,
) -> Result<Vec<agent::piindex::PiindexEntry>, String> {
    agent::piindex::piindex_search(keyword.as_deref()).await
}

/// 扩展包检测更新（settings.json 钉定版本 vs npm latest）。
#[tauri::command]
pub(crate) async fn extension_check_updates(
) -> Result<Vec<agent::piindex::ExtensionUpdateStatus>, String> {
    agent::piindex::extension_check_updates().await
}

/// 扩展包批量更新（空=全部有更新的；改写钉定版本，pi 启动自装）。
/// 评审 P2：返回 {updated, failed} 双列报告——partial failure 仍完成可
/// 完成的项，失败项带原因如实上报（跨端契约字段名冻结 updated/failed）。
#[tauri::command]
pub(crate) async fn extension_update(
    packages: Option<Vec<String>>,
) -> Result<agent::piindex::BatchUpdateReport, String> {
    agent::piindex::extension_update(packages).await
}

/// Pi Index 强制刷新（「更新清单」按钮——清两级缓存重拉写盘）。
#[tauri::command]
pub(crate) async fn piindex_refresh() -> Result<Vec<agent::piindex::PiindexEntry>, String> {
    agent::piindex::piindex_refresh().await
}

/// v0.10.3 需求15：清单状态（给前端「顶上写提示」）——来源、是不是本次
/// 靠本机兜底拿到的、清单数据多少天没变。
#[tauri::command]
pub(crate) async fn registry_list_status(
) -> Result<agent::registry_list::RegistryListStatus, String> {
    Ok(agent::registry_list::list_status_snapshot())
}

/// v0.10.3 需求15：完整包名直查 npm 国内镜像（确认67）——清单里
/// 没有的包名，是 pi 扩展就返回市场卡条目（可装），不是就 Err（「这不是
/// pi 扩展」的提示文案由后端给，前端直接展示）。
#[tauri::command]
pub(crate) async fn pi_package_lookup(
    package: String,
) -> Result<agent::piindex::PiindexEntry, String> {
    agent::registry_list::lookup_package(&package).await
}

/// 单包/单技能检测更新（已安装页卡片独立检查）。
#[tauri::command]
pub(crate) async fn extension_check_update(
    package: String,
) -> Result<agent::piindex::ExtensionUpdateStatus, String> {
    agent::piindex::extension_check_update(&package).await
}

/// C2-② 扩展生态：pi npm 扩展包目录（首批 = 钉版 5 包静态清单；在线
/// registry 检索二期评估）。
#[derive(serde::Serialize)]
pub(crate) struct PiPackageEntry {
    pub plugin_id: String,
    pub name: String,
    pub source: String,
    pub version: String,
    pub description: String,
    pub installed: bool,
    /// 是否内置 pi 扩展包（PI_PACKAGE_PLUGIN_MAP 全集）。界面据此不出「卸载」
    /// ——内置包不可卸载（v0.10.0 用户装包反馈：curated 的 required 是另一张
    /// 名单，pi-lens 非 required 却在内置集，市场目录卡曾因此给出能点且点了
    /// 真能卸掉的「卸载」）。
    pub builtin: bool,
}

#[tauri::command]
pub(crate) fn pi_package_catalog() -> Result<Vec<PiPackageEntry>, String> {
    fn describe(pkg: &str) -> &'static str {
        match pkg {
            "pi-subagents" => "子代理委派工具的底层包（subagent/bg_wait）",
            "@juicesharp/rpiv-ask-user-question" => "选项式提问工具包（ask_user_question）",
            "@juicesharp/rpiv-todo" => "待办清单工具包（todo）",
            "pi-lens" => "写后诊断工具包（lens_diagnostics/ast_grep 等 13 工具）",
            "pi-web-access" => "联网搜索抓取工具包（web_search/fetch_content 等）",
            _ => "pi 扩展包",
        }
    }
    let base = agent::jishu_self::pi_config_dir()
        .map(|d| std::path::PathBuf::from(d).join("npm").join("node_modules"))
        .unwrap_or_default();
    let mut out = Vec::new();
    for (plugin_id, pkg) in agent::plugin::PI_PACKAGE_PLUGIN_MAP {
        let Some(source) = agent::jishu_self::JishuSelfAgent::pinned_source_for_package(pkg) else {
            continue;
        };
        let version = source.rsplit('@').next().unwrap_or_default().to_string();
        out.push(PiPackageEntry {
            plugin_id: plugin_id.to_string(),
            name: pkg.to_string(),
            source: source.to_string(),
            version,
            description: describe(pkg).to_string(),
            installed: base.join(pkg).is_dir(),
            builtin: true,
        });
    }
    Ok(out)
}

// ── 需求7 修1a：扩展生态在线库（pi.dev 画廊同源约定 = npm registry
//    `keywords:pi-package` 检索；安装走 pi install npm:<spec> 通道）──

#[derive(serde::Serialize)]
pub(crate) struct PiOnlinePackage {
    pub name: String,
    pub version: String,
    pub description: String,
    pub publisher: String,
    pub date: String,
}

/// npm 检索 pi 扩展包（keyword 为空 = 按 pi-package 词全量查相关度）。
/// v0.10.3 需求15：现搜改走 **npm 国内镜像**（清单三级回落全空
/// 时才退到这里，每条由前端标明「按关键词从 npm 搜的」；此前连国外官方
/// 源）。镜像不认 `keywords:` 筛选语法，纯文本搜完后仍按包自己的 keywords
/// 双保险筛一遍（只留 pi 扩展相关的）。
#[tauri::command]
pub(crate) async fn pi_package_search(
    keyword: Option<String>,
) -> Result<Vec<PiOnlinePackage>, String> {
    let text = match keyword.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
        Some(kw) => format!("pi-package {kw}"),
        None => "pi-package".to_string(),
    };
    let url = format!(
        "https://registry.npmmirror.com/-/v1/search?text={}&size=30",
        urlencode(&text)
    );
    let response = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .user_agent("jishu-hub/0.9.7")
        .build()
        .map_err(|e| e.to_string())?
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("网络不可用: {e}"))?;
    let body: serde_json::Value = response
        .json()
        .await
        .map_err(|e| format!("响应解析失败: {e}"))?;
    let objects = body
        .get("objects")
        .and_then(|v| v.as_array())
        .ok_or("npm registry 响应结构异常")?;
    let mut out = Vec::new();
    for obj in objects {
        let pkg = match obj.get("package") {
            Some(p) => p,
            None => continue,
        };
        // 双保险：部分包描述词不全，只在 keywords 含 pi-package 时入选。
        let keywords = pkg
            .get("keywords")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|k| k.as_str().map(str::to_string))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        if !keywords.iter().any(|k| k == "pi-package") {
            continue;
        }
        out.push(PiOnlinePackage {
            name: pkg
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            version: pkg
                .get("version")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            description: pkg
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .chars()
                .take(120)
                .collect(),
            publisher: pkg
                .get("publisher")
                .and_then(|p| p.get("username"))
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            date: obj
                .get("date")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .chars()
                .take(10)
                .collect(),
        });
    }
    out.sort_by(|a, b| b.date.cmp(&a.date));
    Ok(out)
}

fn urlencode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// 已装在线扩展的**实装版本**（v0.9.7 需求3 十七轮⑧：市场件版本号显示
/// 真源）——读 npm 装载目录 node_modules/<pkg>/package.json 的 version。
/// settings.json packages 的 `@version` 后缀是安装意图快照：浮动安装
///（pi install npm:pkg 不带版本）无后缀、更新后不回写——均显示不出
/// 真实版本；实装目录才是权威。读不到返回空表（前端兜底走源解析）。
#[tauri::command]
pub(crate) async fn pi_package_installed_versions(
) -> Result<std::collections::HashMap<String, String>, String> {
    // 第三轮评审修复：同步命令在主线程遍历全 node_modules（实测 218 包，
    // 含传递依赖）逐包读文件+解析 JSON——包多时可感知卡顿。下沉
    // spawn_blocking（对齐 piindex_search 等重 IO 命令的分层惯例）。
    tauri::async_runtime::spawn_blocking(|| {
        let Ok(agent_dir) = agent::jishu_self::paths::agent_dir() else {
            return Ok(std::collections::HashMap::new());
        };
        let modules_dir = agent_dir.join("npm").join("node_modules");
        let mut out = std::collections::HashMap::new();
        let Ok(entries) = std::fs::read_dir(&modules_dir) else {
            return Ok(out);
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            // scoped 包（@scope/pkg）在两级子目录——scope 目录本身无清单。
            let dirs: Vec<std::path::PathBuf> = if name.starts_with('@') {
                std::fs::read_dir(entry.path())
                    .map(|sub| sub.flatten().map(|e| e.path()).collect())
                    .unwrap_or_default()
            } else {
                vec![entry.path()]
            };
            for dir in dirs {
                let manifest = dir.join("package.json");
                let Ok(content) = std::fs::read_to_string(&manifest) else {
                    continue;
                };
                let Ok(pkg) = serde_json::from_str::<serde_json::Value>(&content) else {
                    continue;
                };
                let (Some(name), Some(version)) = (
                    pkg.get("name").and_then(|v| v.as_str()),
                    pkg.get("version").and_then(|v| v.as_str()),
                ) else {
                    continue;
                };
                if !version.is_empty() {
                    out.insert(name.to_string(), version.to_string());
                }
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| format!("scan node_modules failed: {e}"))?
}

/// v0.10.3 需求33：内置扩展的健康快照（横幅数据源）——最近一次核对没过的断言
/// （装着 == 意图版本 / 宿主 exports × 子代理预检）+ 判为不兼容的内置包。全过 = 两张空表；
/// 还没核过 = `checked_at_ms` 为空。只读记录文件，不起引擎、不装包。
#[tauri::command]
pub(crate) fn pi_builtin_extensions_health() -> Result<serde_json::Value, String> {
    let health = agent::jishu_self::integrity_assertions::health_snapshot();
    serde_json::to_value(&health).map_err(|e| format!("序列化健康快照失败: {e}"))
}

/// 当前 settings.json packages 数组（在线包「已安装」判定真源）。
///
/// v0.9.8 评审修复轮 R2：读不到、或读出来不是合法 JSON → Err。此前这两种
/// 情况都返回空数组，「读不到」和「真没装」调用方区分不出——前端拿到空会
/// 把「已装」判成「全未装」，照常推荐、照常安装。
///
/// 调用方都在前端：`features/equipment/installed.ts` 的 `fetchInstalledLedgers`
/// 对 Err 的处理是「已装态不明：不推荐、不安装」；`pages/plugins-page.tsx`
/// 另有三处 `.catch(() => [])`，读失败仍按「全未装」走——那三处不在后端
/// 管辖内，处理见评审修复轮 R2 的转出项。
#[tauri::command]
pub(crate) fn pi_package_installed_sources() -> Result<Vec<String>, String> {
    let agent_dir = agent::jishu_self::paths::agent_dir()
        .map_err(|e| format!("无法定位智能体数据目录：{e}"))?;
    parse_registered_packages(std::fs::read_to_string(agent_dir.join("settings.json")))
}

/// v0.10.0 需求6 补修：已安装页「扩展包」页签卡上的开关。
/// 关 = 登记簿记停用（没有替代者）+ 级联停用依赖它的界面插件与启停闸门 + 从引擎
/// 配置注销（文件保留）；开 = 被替代而停用的拒绝，其余注册回来 + 级联精确反启。
/// 收尾与插件开关走同一条通道（注册对齐、登记簿对账、广播、预连接池联动）。
/// v0.10.3 需求9：① 已装扩展包启用集已进启动签名（jishu_self 的
/// `packages_enabled_tag`）——旧进程含预热池在下次发送时按漂移回收重拉；
/// ② 预热池里的空闲进程**当场回收**（`on_packages_changed`），正在跑的会话
/// 不打断、下一句生效；⑤(c) 对齐结果照「插件」开关同口径：没对齐清单非空
/// → 报错带原因，不再悄悄当成成功。
#[tauri::command]
pub(crate) fn pi_package_set_enabled(
    app: tauri::AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    package: String,
    enabled: bool,
) -> Result<(), String> {
    agent::jishu_self::pi_registry::set_user_enabled(&package, enabled)?;
    let unsynced = super::plugins::rebuild_registry(&app, &state);
    let _ = with_app_state(&state, |s| {
        crate::preconnect::on_packages_changed(&s.registry, "extension package toggled")
    });
    log::info!(
        "[pi-registry] extension package {package} {} by user; prewarmed idle processes recycled, running sessions pick up on next message",
        if enabled { "enabled" } else { "disabled" }
    );
    set_enabled_finish(unsynced, &package)
}

/// 开关收尾的对齐结果（v0.10.3 需求9 (c)，`pi_package_set_enabled` 专测的芯）——
/// 与「插件」开关同口径（`plugin_set_enabled`）：随包扩展没对齐的清单非空 → 每条打
/// warn、命令报错带原因；空 → 成功。账已记、注册表已重建，报错只是把后端的原因
/// 原样给界面。
fn set_enabled_finish(unsynced: Vec<String>, package: &str) -> Result<(), String> {
    if unsynced.is_empty() {
        return Ok(());
    }
    for reason in &unsynced {
        log::warn!("[pi-registry] extension package {package} 启停后随包扩展没对齐：{reason}");
    }
    Err(unsynced.join("；"))
}

/// settings.json 的读取结果 → 已注册的在线包源。读失败、不是合法 JSON →
/// Err；文件在但没有 `packages` 键（或不是数组）→ 空清单——这才是「一个都
/// 没装」。非字符串项跳过。
pub(crate) fn parse_registered_packages(
    content: Result<String, std::io::Error>,
) -> Result<Vec<String>, String> {
    let content = content.map_err(|e| format!("读取引擎配置失败：{e}"))?;
    let settings = serde_json::from_str::<serde_json::Value>(&content)
        .map_err(|e| format!("引擎配置不是合法的 JSON：{e}"))?;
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

/// 内置 pi 扩展钉版清单（v0.9.7 需求3 已安装统一页）：hub 分发时的版本
/// 快照——「还原系统原生版本」的锚点（编译期常量随包走，升级即新快照）。
/// 第三轮评审修复：删 rename_all="camelCase"（跨端序列化一律
/// snake_case——三字段恰为单词无实际影响，但声明给后续加多词字段埋雷）。
#[derive(serde::Serialize)]
pub(crate) struct BuiltinPin {
    pub source: String,
    pub package: String,
    pub version: String,
}

#[tauri::command]
pub(crate) fn pi_package_builtin_pins() -> Result<Vec<BuiltinPin>, String> {
    Ok(agent::jishu_self::builtin_extensions()
        .iter()
        .map(|(source, _dir, _display)| {
            // 第三轮评审修复：换 parse_npm_source（rsplit 对 scoped 无版本
            // 源会解出空包名 + 乱码版本——还原锚点失真）。
            let (package, version) = agent::jishu_self::parse_npm_source(source);
            BuiltinPin {
                source: source.to_string(),
                package,
                version,
            }
        })
        .collect())
}

/// 在线包安装/卸载（npm/git 源直达；不走 curated 插件闸门——装的是 pi
/// 扩展包本体，非 hub 插件条目）。git 源形如 git:github.com/owner/repo
/// （piindex 目录 GitHub 直装卡）。
/// 需求15 方案 A：单条冲突信息（确认卡呈现）。
#[derive(serde::Serialize)]
pub(crate) struct PiConflictInfo {
    /// 冲突工具名（如 web_search）。
    pub tool: String,
    /// 对手完整注册串（如 npm:pi-web-access@0.32.0；停用/恢复按此寻址）。
    pub opponent_source: String,
    /// 对手展示名（内置→中文名；用户装→包名）。
    pub opponent_display: String,
    /// 对手是否内置包（内置只能停用不可删除；卡上显示替代提示）。
    pub opponent_builtin: bool,
}

/// 需求15 方案 A：在线安装结果（结构化——前端据 status 分流：冲突弹
/// 确认卡，用户「停用并安装」后调 pi_package_install_confirmed）。
#[derive(serde::Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(crate) enum PiInstallOutcome {
    /// 安装成功且引擎健康。
    Installed,
    /// 工具名冲突——已自动卸载回滚，等用户决断（取消=保持未装；继续=
    /// confirmed 命令重装并停用对手）。
    Conflict { conflicts: Vec<PiConflictInfo> },
}

/// 从冲突对组装对手信息（方向过滤：非目标包的一方=对手；对手注册串经
/// pi settings 反查；展示名：内置→固定映射，用户装→包目录名）。
fn conflict_infos_from_pairs(
    pairs: Vec<agent::jishu_self::ConflictPair>,
    target_pkg: &str,
) -> Vec<PiConflictInfo> {
    pairs
        .into_iter()
        .filter_map(|p| {
            let opponent_pkg = if p.self_pkg == target_pkg {
                p.opponent_pkg
            } else if p.opponent_pkg == target_pkg {
                p.self_pkg
            } else {
                return None;
            };
            let builtin =
                agent::jishu_self::pi_registry::builtin_pi_display_name(&opponent_pkg).is_some();
            let opponent_source =
                agent::jishu_self::pi_registry::registered_source_of(&opponent_pkg)
                    .unwrap_or_else(|| format!("npm:{opponent_pkg}"));
            let opponent_display =
                agent::jishu_self::pi_registry::builtin_pi_display_name(&opponent_pkg)
                    .unwrap_or_else(|| opponent_pkg.clone());
            Some(PiConflictInfo {
                tool: p.tool,
                opponent_source,
                opponent_display,
                opponent_builtin: builtin,
            })
        })
        .collect()
}

/// 需求14：安装链进度——把链路分段（下载 / 试装载 / 登记 / 下载并登记 /
/// 自检 / 停用冲突项）实时推给界面，事件 `pi-install-progress` 载荷
/// `{source, stage}`。只读显示：不改安装行为本身。同时打 `[pi-install]`
/// 时序日志：安装链每一步的开始 / 完成 / 失败都带耗时——此前整链一行
/// 日志都没有，「哪一步慢」只能靠猜。
///
/// stage 与前端文案的映射在 install-progress.ts（download 下载 / probe
/// 试装载 / register 登记 / install 下载并登记 / selfcheck 自检 / disable
/// 停用冲突项）。
pub(crate) struct InstallProgress {
    app: tauri::AppHandle,
    source: String,
}

impl InstallProgress {
    fn new(app: tauri::AppHandle, source: &str) -> Self {
        Self {
            app,
            source: source.to_string(),
        }
    }

    /// 进入一个步骤：发事件 + 起始日志；返回 `Instant` 供调用方在步骤结束
    /// 时用 [`Self::step_done`] 记耗时。
    fn step(&self, stage: &str) -> std::time::Instant {
        log::info!("[pi-install] 「{}」开始 {stage}", self.source);
        let _ = self.app.emit(
            "pi-install-progress",
            serde_json::json!({ "source": self.source, "stage": stage }),
        );
        std::time::Instant::now()
    }

    /// 步骤结束：耗时日志（成败各一句话）。
    fn step_done(&self, stage: &str, started: std::time::Instant, ok: bool, note: &str) {
        let tail = if note.is_empty() {
            String::new()
        } else {
            format!("（{note}）")
        };
        if ok {
            log::info!(
                "[pi-install] 「{}」{stage}完成，耗时 {}ms{tail}",
                self.source,
                started.elapsed().as_millis()
            );
        } else {
            log::warn!(
                "[pi-install] 「{}」{stage}失败，耗时 {}ms{tail}",
                self.source,
                started.elapsed().as_millis()
            );
        }
    }
}
#[tauri::command]
pub(crate) async fn pi_package_install_online(
    app: tauri::AppHandle,
    source: String,
    meta: Option<agent::equipment_db::InstallMeta>,
) -> Result<PiInstallOutcome, String> {
    let source = source.trim().to_string();
    if !(source.starts_with("npm:") || source.starts_with("git:")) {
        return Err("仅支持 npm:/git: 前缀源（如 npm:pi-fireworks@0.1.2）".to_string());
    }
    // v0.10.3 需求9 (D1-b)：登记簿里「已登记但关着」的扩展包拒绝安装——安装入口
    // 不绕过启停开关（修前只写引擎注册不写登记簿，关掉的包被悄悄装载回去：
    // 市场说已装、插件中心说关着，三处说法矛盾）。
    install_disabled_guard(&source)?;
    // v0.10.3 需求33：内置包换版本的闸门——目标版本必须在允许范围 [钉版, max) 内
    //（低于钉版会被自愈装回、不低于上界是 hub 没适配的形态），超出范围不装、说清楚。
    builtin_update_guard(&source)?;
    let progress = InstallProgress::new(app, &source);
    // 需求15 方案 A v2（用户裁决：「装的时候判断工具是否已存在，而不是
    // 判断报错」）——npm 源走**注册前预检**：npm 装文件到池（settings
    // 全程不动）→ `pi -e <入口>` 装载试运行（装载器权威判定冲突）→
    // 无冲突才 pi install 补注册；有冲突返回结构化清单（环境零残留）。
    if let Some((pkg, spec)) = agent::jishu_self::npm_precheck_spec(&source) {
        // 需求14：预检内部两步（装池 / 试装载）经回调发进度——jishu_self
        // 不引入 tauri 依赖，事件由这一层注入。
        let on_stage = |stage: &str| {
            progress.step(stage);
        };
        return match agent::jishu_self::JishuSelfAgent::precheck_extension(
            &pkg,
            &spec,
            Some(&on_stage),
        )
        .await
        {
            Err(e) => Err(e),
            Ok(None) => {
                // 预检通过（文件已在池）——补注册 + 终验兜底。
                let t = progress.step("register");
                let reg =
                    agent::jishu_self::JishuSelfAgent::run_pi_package_command("install", &source)
                        .await;
                match &reg {
                    Ok(_) => progress.step_done("register", t, true, ""),
                    Err(e) => progress.step_done("register", t, false, e),
                }
                reg.map_err(|e| format!("安装失败：{e}"))?;
                let t = progress.step("selfcheck");
                match agent::jishu_self::JishuSelfAgent::verify_engine_boot().await {
                    Ok(()) => {
                        progress.step_done("selfcheck", t, true, "");
                        record_pi_install(&source, &meta);
                        Ok(PiInstallOutcome::Installed)
                    }
                    Err(f) => {
                        progress.step_done("selfcheck", t, false, &f.reason);
                        // v0.10.2 需求3：报装载失败 → 先修一次
                        //（认得出的坏包装回它自己的版本，含刚装的这个）；修好并
                        // 复核通过 → 这条安装路算成功。修不好才按原路回滚。
                        if agent::jishu_self::integrity::repair_on_probe_failure(&f).await {
                            progress.step_done("selfcheck", t, true, "修复后通过");
                            record_pi_install(&source, &meta);
                            return Ok(PiInstallOutcome::Installed);
                        }
                        agent::jishu_self::JishuSelfAgent::run_pi_package_command(
                            "remove", &source,
                        )
                        .await
                        .ok();
                        agent::jishu_self::JishuSelfAgent::rollback_npm_files(&pkg).await;
                        Err(format!(
                            "「{source}」安装后自检未通过（{}），已回滚。可换版本重试或反馈给插件作者。",
                            f.reason
                        ))
                    }
                }
            }
            Ok(Some(pairs)) => {
                let conflicts = conflict_infos_from_pairs(pairs, &pkg);
                if conflicts.is_empty() {
                    agent::jishu_self::JishuSelfAgent::rollback_npm_files(&pkg).await;
                    return Err("预检异常：冲突未指向本包，已回滚。".to_string());
                }
                // 冲突：文件保留（确认流复用；取消时前端无法清理——由
                // confirmed/下次预检幂等覆盖；settings 未动 = 引擎健康）。
                Ok(PiInstallOutcome::Conflict { conflicts })
            }
        };
    }
    // git 源：无独立文件层可预装（pi install 装载+注册一体）——回落装后
    // 探针流（冲突解析同语义，检出即回滚转确认）。这一步同时含下载，
    // 进度如实标「下载并登记」（前端 stage=install）。
    let t = progress.step("install");
    let reg = agent::jishu_self::JishuSelfAgent::run_pi_package_command("install", &source).await;
    match &reg {
        Ok(_) => progress.step_done("install", t, true, ""),
        Err(e) => progress.step_done("install", t, false, e),
    }
    reg.map_err(|e| format!("安装失败：{e}"))?;
    let t = progress.step("selfcheck");
    match agent::jishu_self::JishuSelfAgent::verify_engine_boot().await {
        Ok(()) => {
            progress.step_done("selfcheck", t, true, "");
            record_pi_install(&source, &meta);
            Ok(PiInstallOutcome::Installed)
        }
        Err(failure) => {
            progress.step_done("selfcheck", t, false, &failure.reason);
            let pkg = source.replace("git:", "");
            let conflicts = conflict_infos_from_pairs(
                agent::jishu_self::extract_conflict_pairs(&failure.stderr_tail),
                &pkg,
            );
            let rollback =
                agent::jishu_self::JishuSelfAgent::run_pi_package_command("remove", &source).await;
            if !conflicts.is_empty() {
                return Ok(PiInstallOutcome::Conflict { conflicts });
            }
            // v0.10.2 需求3：非冲突的装载失败先修一次（认得出
            // 的坏包装回它自己的版本）；修好并复核通过 → 这条安装路算成功。
            if agent::jishu_self::integrity::repair_on_probe_failure(&failure).await {
                progress.step_done("selfcheck", t, true, "修复后通过");
                record_pi_install(&source, &meta);
                return Ok(PiInstallOutcome::Installed);
            }
            let rollback_note = match rollback {
                Ok(_) => "已自动卸载".to_string(),
                Err(_) => "自动卸载未成功，请到插件市场手动卸载".to_string(),
            };
            Err(format!(
                "「{source}」与当前运行环境不兼容（{}），{rollback_note}。可换版本重试或反馈给插件作者。",
                failure.reason
            ))
        }
    }
}

/// 安装入口的停用闸（v0.10.3 需求9 D1-b，`pi_package_install_online` 的芯）：
/// 登记簿里「已登记但关着」的包拒绝安装并报清楚原因——安装不绕过启停开关。
/// 按停用原因给不同的话（用户关的 / 装载失败自动停用的 / 被替代而停用的），
/// 与插件中心打开入口的拒绝口径一致。git 源解不出包关系键 → 不在登记簿
/// 停用体系里，放行（与前端开关只给 npm 包同口径）。
fn install_disabled_guard(source: &str) -> Result<(), String> {
    let Some(pkg_key) = agent::extensions_db::pkg_key_of(source) else {
        return Ok(());
    };
    let Some(entry) = agent::extensions_db::disabled_entry_by_pkg(&pkg_key)? else {
        return Ok(());
    };
    log::info!(
        "[pi-registry] install of {source} rejected: ledger has it disabled (replaced_by={})",
        entry.replaced_by
    );
    let replacer = entry.replaced_by.trim();
    Err(if replacer.starts_with("runtime:") {
        format!(
            "「{}」装载失败已自动停用——请先在插件中心「已安装 → 扩展包」处理（更新或修复后可打开）再安装",
            entry.display
        )
    } else if replacer.is_empty() {
        format!(
            "「{}」已在插件中心关掉——安装不绕过开关；要启用请到插件中心「已安装 → 扩展包」打开它",
            entry.display
        )
    } else {
        format!(
            "「{}」已被替代而停用——如需启用，请先卸载替代者（卸载时自动恢复）",
            entry.display
        )
    })
}

/// 需求5（合并版）：pi 扩展安装成功收尾挂 equipment.db（来源台账+标签
/// 固化；ref 用 `pi:<去版本 source>` 归一——同包升级不堆行）。
///
/// v0.9.8 评审修复轮 R2：这是在线扩展「装成功了」之后登记来源台账与标签的
/// **唯一一处**——两条安装命令（直接安装、冲突确认后的「停用并安装」）的
/// 每个成功出口都经它。此前只有直接安装调：用户在确认卡里选了「停用并
/// 安装」并且装成了的扩展，从来没进过标签库和来源台账（装是装上了，
/// 推荐方却仍把它当「没装过」）。
pub(super) fn record_pi_install(source: &str, meta: &Option<agent::equipment_db::InstallMeta>) {
    let meta = meta.clone().unwrap_or_default();
    let _ = agent::equipment_db::record_install(
        &pi_install_ledger_ref(source),
        meta.via_or_manual(),
        meta.title.as_deref(),
        meta.tags.as_deref(),
    );
    // v0.10.3 需求33：装成功的是内置包 → 记成手动更新（意图版本从此是它，自愈不降级）；
    // 批次04（D8）：装回的是钉版本身 = 插件中心「卸载更新」→ 撤销手动记录、意图回钉版。
    if source.starts_with("npm:") {
        let (pkg, ver) = agent::jishu_self::parse_npm_source(source);
        if !ver.is_empty() {
            agent::jishu_self::settle_builtin_version_after_install(&pkg, &ver);
        }
    }
}

/// v0.10.3 需求33：市场安装 / 冲突确认安装内置包时的版本范围闸门（与市场「更新」同一道：[`agent::jishu_self::builtin_update_refusal`]）。非内置包、非 npm 源不拦。
fn builtin_update_guard(source: &str) -> Result<(), String> {
    let Some(body) = source.strip_prefix("npm:") else {
        return Ok(());
    };
    let (pkg, ver) = agent::jishu_self::parse_npm_source(body);
    if ver.is_empty() {
        return Ok(());
    }
    agent::jishu_self::builtin_update_refusal(&pkg, &ver)
}

/// 安装源 → 来源台账里的装备 ref：npm 源去版本（`npm:pkg@1.2` →
/// `pi:npm:pkg`，与 equipment ref 语法一致，同包升级不堆行）；其它源（git:）
/// 原样。npm 源的版本切分走 `parse_npm_source`——scoped 包的首 @ 是名字的
/// 一部分，整体 rsplit 会把 `npm:@scope/pkg` 切成 `npm:`。
pub(crate) fn pi_install_ledger_ref(source: &str) -> String {
    match source.strip_prefix("npm:") {
        Some(_) => format!("pi:npm:{}", agent::jishu_self::parse_npm_source(source).0),
        None => format!("pi:{source}"),
    }
}

/// 冲突确认安装的成功收口（[`pi_package_install_confirmed`] 里唯一的成功
/// 出口）：先与直接安装走同一处登记，再产出返回值。登记和「装成功了」绑在
/// 同一个函数里，成功出口不再各自记得调。
pub(super) fn confirmed_install_succeeded(
    source: &str,
    meta: &Option<agent::equipment_db::InstallMeta>,
    disabled: Vec<PiConflictInfo>,
) -> PiInstallConfirmed {
    record_pi_install(source, meta);
    PiInstallConfirmed { disabled }
}

/// 需求15 方案 A：冲突确认后的「停用并安装」。流程（服务端自证，不信任
/// 前端传参）：确保文件在池（预检保留/复装）→ 停用全部对手（仅移 pi
/// 注册不删文件 + 台账）→ pi install 补注册 → 终验探针 → 仍失败则全
/// 回滚（恢复对手注册与台账 + 卸载新装）。成功返回被停用清单。
///
/// v0.9.8 评审修复轮 R2：成功出口只有一个，且与直接安装走同一处登记
/// （[`record_pi_install`]）。`meta` 是安装链元数据（与
/// `pi_package_install_online` 同形，可选）；调用方没带就按手动安装登记。
#[derive(serde::Serialize)]
pub(crate) struct PiInstallConfirmed {
    pub disabled: Vec<PiConflictInfo>,
}

#[tauri::command]
pub(crate) async fn pi_package_install_confirmed(
    app: tauri::AppHandle,
    source: String,
    meta: Option<agent::equipment_db::InstallMeta>,
) -> Result<PiInstallConfirmed, String> {
    let source = source.trim().to_string();
    // 需求14：确认安装走同一条进度链（文件保障复装 → 登记 → 自检 →
    // 停用冲突项 → 自检）。
    // v0.10.3 需求33：内置包版本范围闸门与直接安装同一道（确认流可能是前端留着旧源进来的）。
    builtin_update_guard(&source)?;
    let progress = InstallProgress::new(app, &source);
    let (pkg, spec) = agent::jishu_self::npm_precheck_spec(&source)
        .map(|(pkg, spec)| (Some(pkg), Some(spec)))
        .unwrap_or((None, None));
    // 文件保障：预检可能因取消被回滚（或从未预检）——复装（幂等）。
    if let (Some(pkg), Some(spec)) = (&pkg, &spec) {
        let Some(agent_dir) = agent::jishu_self::pi_config_dir() else {
            return Err("无法定位 pi 运行数据目录".to_string());
        };
        let pkg_dir = std::path::Path::new(&agent_dir)
            .join("npm")
            .join("node_modules")
            .join(pkg);
        if !pkg_dir.exists() {
            let on_stage = |stage: &str| {
                progress.step(stage);
            };
            if let Err(e) =
                agent::jishu_self::JishuSelfAgent::precheck_extension(pkg, spec, Some(&on_stage))
                    .await
            {
                return Err(e);
            }
        }
    }
    // 注册 + 终验（先探针后停用？不——冲突仍在必失败。顺序：装载探测
    // 冲突对手（服务端自证）→ 停用 → 终验）。
    let t = progress.step("register");
    let reg = agent::jishu_self::JishuSelfAgent::run_pi_package_command("install", &source).await;
    match &reg {
        Ok(_) => progress.step_done("register", t, true, ""),
        Err(e) => progress.step_done("register", t, false, e),
    }
    reg.map_err(|e| format!("安装失败：{e}"))?;
    let target_pkg = pkg.clone().unwrap_or_else(|| source.replace("git:", ""));
    let t = progress.step("selfcheck");
    let conflicts = match agent::jishu_self::JishuSelfAgent::verify_engine_boot().await {
        // 对手已被用户先行处置（如手动卸载）——无冲突，直接成功。
        Ok(()) => {
            progress.step_done("selfcheck", t, true, "");
            Vec::new()
        }
        Err(f) => {
            progress.step_done("selfcheck", t, false, &f.reason);
            let list = conflict_infos_from_pairs(
                agent::jishu_self::extract_conflict_pairs(&f.stderr_tail),
                &target_pkg,
            );
            if list.is_empty() {
                // v0.10.2 需求3：非冲突的装载失败先修一次（认得出
                // 的坏包装回它自己的版本，不写注册）；修好并复核通过 → 成功。
                if agent::jishu_self::integrity::repair_on_probe_failure(&f).await {
                    progress.step_done("selfcheck", t, true, "修复后通过");
                    return Ok(confirmed_install_succeeded(&source, &meta, Vec::new()));
                }
                agent::jishu_self::JishuSelfAgent::run_pi_package_command("remove", &source)
                    .await
                    .ok();
                if let Some(p) = &pkg {
                    agent::jishu_self::JishuSelfAgent::rollback_npm_files(p).await;
                }
                return Err(format!(
                    "「{source}」安装后自检失败（{}），已回滚。可反馈给插件作者。",
                    f.reason
                ));
            }
            list
        }
    };
    if !conflicts.is_empty() {
        // 停用全部对手（移注册不删文件）。
        let t = progress.step("disable");
        for c in &conflicts {
            if let Err(e) = agent::jishu_self::pi_registry::disable_extension(
                &c.opponent_source,
                &c.opponent_display,
                &source,
            ) {
                log::warn!("[pi-registry] 停用 {} 失败: {e}", c.opponent_source);
            }
        }
        progress.step_done("disable", t, true, "");
        // 终验：引擎应健康（冲突对手已下线）。
        let t = progress.step("selfcheck");
        if let Err(f2) = agent::jishu_self::JishuSelfAgent::verify_engine_boot().await {
            progress.step_done("selfcheck", t, false, &f2.reason);
            // 全回滚：恢复对手注册/台账，卸载新装——任何落盘状态必须健康。
            for c in &conflicts {
                let opponent = agent::jishu_self::pi_registry::package_dir_of(&c.opponent_source)
                    .unwrap_or_else(|| c.opponent_source.clone());
                let _ = agent::jishu_self::pi_registry::enable_extension(&opponent);
            }
            agent::jishu_self::JishuSelfAgent::run_pi_package_command("remove", &source)
                .await
                .ok();
            if let Some(p) = &pkg {
                agent::jishu_self::JishuSelfAgent::rollback_npm_files(p).await;
            }
            return Err(format!(
                "「{source}」停用冲突项后自检仍未通过（{}），已全部回滚。",
                f2.reason
            ));
        }
    }
    Ok(confirmed_install_succeeded(&source, &meta, conflicts))
}

/// 需求15 方案 A：停用台账查询（市场卡呈现「已停用（被 XX 替代）」）。
#[tauri::command]
pub(crate) fn pi_extension_overrides_list() -> Vec<agent::jishu_self::pi_registry::PiOverrideEntry>
{
    agent::jishu_self::pi_registry::load_overrides()
}

// ── 需求4 D4-8/D4-8b：扩展统一登记簿查询与判定落档 ──

/// 全量扩展清单（含 adapters 反查）——已装页「扩展包」tab 与市场已装卡
/// 的「界面」行消费（gui_verdict=adapted 为派生值）。
#[tauri::command]
pub(crate) fn extension_registry_list(
) -> Result<Vec<agent::extensions_db::ExtensionEntryView>, String> {
    agent::extensions_db::ensure_schema()?;
    agent::extensions_db::registry_list()
}

/// 插件依赖视图——适配件「基于」行消费（plugin_id → deps）。
#[tauri::command]
pub(crate) fn plugin_extension_deps() -> Result<Vec<agent::extensions_db::PluginDepView>, String> {
    agent::extensions_db::ensure_schema()?;
    agent::extensions_db::plugin_deps()
}

/// D4-7 第 0 步判定结果落档（pending|noneeded；adapted 为派生不落库）。
/// 与 CLI `jishu-cli extensions verdict` 共用实现——agent 在会话中经 CLI
/// 直写登记簿，GUI 即时可见。
#[tauri::command]
pub(crate) fn extension_gui_verdict_set(
    pkg_key: String,
    verdict: String,
    note: Option<String>,
) -> Result<(), String> {
    agent::extensions_db::set_verdict(&pkg_key, &verdict, note.as_deref())
}

/// 在线包卸载源归一（评审追加·「在线扩展补卸载」后端半边）：签名统一接受
/// `source`（npm:pkg / git:github.com/... 形态，与安装源同源）；兼容既有
/// 裸包名调用（npm 兜底——历史前端传 {name}）。返回 (归一 source, npm 包名)。
fn normalize_uninstall_source(source: &str) -> (String, Option<String>) {
    let trimmed = source.trim();
    if trimmed.starts_with("npm:") {
        // 去版本尾段取包名（scoped 包 @org/name 的首 @ 不受 rsplit 影响）。
        let name = trimmed
            .strip_prefix("npm:")
            .and_then(|rest| match rest.rsplit_once('@') {
                Some((n, v)) if !n.is_empty() && !v.is_empty() => Some(n.to_string()),
                _ => Some(rest.to_string()),
            })
            .filter(|n| !n.is_empty());
        (trimmed.to_string(), name)
    } else if trimmed.starts_with("git:") {
        (trimmed.to_string(), None) // git 源无 npm 包名
    } else {
        (format!("npm:{trimmed}"), Some(trimmed.to_string()))
    }
}

/// 卸载守卫：pi_package_catalog 内置 5 包（PI_PACKAGE_PLUGIN_MAP 全集）与
/// curated required（默认安装集）pi-package 件拒绝卸载——默认安装集不可
/// 拆，误卸会破坏开箱能力（用户裁决「在线扩展补卸载」的边界）。
fn guard_uninstall_target(pkg: Option<&str>) -> Result<(), String> {
    let Some(pkg) = pkg else {
        return Ok(()); // git 源不在内置/required 名单语义内
    };
    if agent::plugin::PI_PACKAGE_PLUGIN_MAP
        .iter()
        .any(|(_, p)| *p == pkg)
    {
        return Err("系统内置/必装扩展不可卸载".to_string());
    }
    // curated required 名单件按插件 id 比对（历史调用可能传 id 形态）。
    if agent::plugin::market::required_pi_package_ids()
        .iter()
        .any(|id| *id == pkg)
    {
        return Err("系统内置/必装扩展不可卸载".to_string());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn pi_package_uninstall_online(
    app: tauri::AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    source: String,
) -> Result<String, String> {
    let (source, pkg) = normalize_uninstall_source(&source);
    guard_uninstall_target(pkg.as_deref())?;
    agent::jishu_self::JishuSelfAgent::run_pi_package_command("remove", &source).await?;
    // 需求15 方案 A 恢复链：
    // ①被停用者自身删除 → 清台账条目；
    // ②替代者卸载 → 自动恢复被它顶掉的扩展（注册加回，零网络——文件
    //   未删）。恢复后探针验证引擎健康；不健康（理论不该发生）则回退
    //   恢复并如实记日志，不阻塞卸载结果。
    if let Some(pkg_dir) = pkg.as_deref() {
        agent::jishu_self::pi_registry::forget_disabled(pkg_dir)?;
    }
    let restored = agent::jishu_self::pi_registry::restore_replaced_by(&source);
    // 需求4 D4-8b（R2-T2 实测抓到的卸载级联缺口）：扩展卸载后依赖它的
    // 适配件**联动停用**（数据来源没了不该半死不活地跑——与停用路径同
    // 语义；台账记行，扩展重装后经 reconcile 恢复）。
    let cascaded = pkg
        .as_deref()
        .and_then(|dir| agent::extensions_db::pkg_key_of(dir))
        .map(|pkg_key| agent::extensions_db::cascade_disable_adapters(&pkg_key))
        .unwrap_or_default();
    let mut note = format!("{source} 已卸载");
    if !cascaded.is_empty() {
        note.push_str(&format!("；已停用界面插件 {}", cascaded.join("、")));
    }
    if !restored.is_empty() {
        if agent::jishu_self::JishuSelfAgent::verify_engine_boot()
            .await
            .is_ok()
        {
            let names: Vec<&str> = restored.iter().map(|e| e.display.as_str()).collect();
            note.push_str(&format!("；已恢复 {}", names.join("、")));
            // 恢复只改了落盘的启停状态和注册；插件中心读的是内存里那份清单（上次重建注册表时装的）。
            // 这里不让它重读（重建注册表并广播），被恢复的那张卡就一直显示关着，要点「重新加载」或重启才对。
            // 和其它改了启停状态的命令（启停、卸载、重载）走同一条生效通道。
            let unsynced = super::plugins::rebuild_registry(&app, &state);
            for reason in &unsynced {
                log::warn!("[pi-registry] 恢复 {} 之后随包扩展没对齐：{reason}", source);
            }
        } else {
            // 恢复后引擎不健康——回退恢复（注册再移回+台账补记）保健康态。
            for e in &restored {
                if let Some(dir) = agent::jishu_self::pi_registry::package_dir_of(&e.source) {
                    let _ = agent::jishu_self::pi_registry::disable_extension(
                        &e.source, &e.display, &source,
                    );
                    log::warn!("[pi-registry] 恢复 {} 后自检未通过，已回退停用", dir);
                }
            }
        }
    }
    Ok(note)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 卸载替代扩展之后，被恢复的内置扩展在插件中心还显示关着（要点「重新加载」或重启才对）：
    /// 恢复只改了落盘的启停状态和注册，插件中心读的是内存里那份清单。卸载命令恢复成功之后
    /// 必须让清单重读一次（重建注册表并广播）。找的几句都拼出来——这个文件连着这段测试一起读，
    /// 整句写在这儿会被它自己匹配上。
    #[test]
    fn uninstalling_the_replacement_makes_the_plugin_list_reread() {
        let src = include_str!("packages.rs");
        let signature = ["pub(crate) async fn pi_package_uninstall_", "online("].concat();
        let body = src
            .split(&signature)
            .nth(1)
            .expect("找不到卸载扩展包的命令")
            .split("\n}\n")
            .next()
            .expect("找到命令体");
        // 重建注册表要应用句柄和应用状态：命令的参数里得有这两样
        for needle in [
            ["app: tauri::App", "Handle"].concat(),
            ["state: tauri::State<'_, Mutex<App", "State>>"].concat(),
        ] {
            assert!(body.contains(&needle), "卸载命令的参数里缺 `{needle}`");
        }
        // 自检通过的那一支里要重建注册表（自检没过会回退停用，那一步不用重读）
        let passed = body
            .split(&["verify_", "engine_boot()"].concat())
            .nth(1)
            .expect("恢复之后要自检引擎")
            .split("} else {")
            .next()
            .expect("自检没过要有回退分支");
        let reread = ["rebuild_", "registry(&app, &state)"].concat();
        assert!(
            passed.contains(&reread),
            "恢复成功之后没有让插件清单重读（{reread}）——被恢复的那张卡会一直显示关着"
        );
    }

    /// 评审追加：卸载源归一——npm:/git: 原样透传（npm 带版本取包名），
    /// 裸包名 npm 兜底（历史前端传 {name}）。
    #[test]
    fn normalize_uninstall_source_forms() {
        let (src, pkg) = normalize_uninstall_source("npm:pi-fireworks@0.1.2");
        assert_eq!(src, "npm:pi-fireworks@0.1.2");
        assert_eq!(pkg.as_deref(), Some("pi-fireworks"));
        let (_, pkg) = normalize_uninstall_source("npm:@scope/pkg@1.0.0");
        assert_eq!(pkg.as_deref(), Some("@scope/pkg"));
        let (src, pkg) = normalize_uninstall_source("some-pkg");
        assert_eq!(src, "npm:some-pkg");
        assert_eq!(pkg.as_deref(), Some("some-pkg"));
        // git 源无 npm 包名。
        let (src, pkg) = normalize_uninstall_source("git:github.com/owner/repo");
        assert_eq!(src, "git:github.com/owner/repo");
        assert_eq!(pkg, None);
    }

    /// 评审追加：卸载守卫——内置 5 包与 curated required 名单件拒绝，
    /// 普通在线包/git 源放行。
    #[test]
    fn guard_uninstall_target_rejects_builtin_and_required() {
        // 内置 5 包（PI_PACKAGE_PLUGIN_MAP 全集抽两样代表：裸名与 scoped）。
        for builtin in ["pi-lens", "pi-web-access", "@juicesharp/rpiv-todo"] {
            let err = guard_uninstall_target(Some(builtin)).unwrap_err();
            assert!(
                err.contains("系统内置/必装扩展不可卸载"),
                "{builtin} → {err}"
            );
        }
        // curated required 名单件按 id 形态（如历史传 id）同样拒绝。
        assert!(guard_uninstall_target(Some("jishu-subagent")).is_err());
        // 普通在线包与 git 源放行。
        assert!(guard_uninstall_target(Some("pi-fireworks")).is_ok());
        assert!(guard_uninstall_target(Some("npm:any-pkg@2.0")).is_ok());
        assert!(guard_uninstall_target(None).is_ok());
    }

    /// v0.10.3 需求9 (c)：拨「扩展包」开关与「插件」开关同口径——随包扩展没对齐
    /// 时命令报错带原因，不再悄悄当成成功（修前 `let _ = rebuild_registry(...)`
    /// 丢了返回值）。抽掉 `set_enabled_finish` 的报错分支，这条会红。
    #[test]
    fn set_enabled_reports_unsynced_bundled_extensions() {
        let err = set_enabled_finish(
            vec![
                "「写后诊断」已记录关闭，但部署到智能体扩展目录的文件没删掉".to_string(),
                "第二条原因".to_string(),
            ],
            "pi-lens",
        )
        .expect_err("没对齐清单非空必须报错");
        assert!(
            err.contains("没删掉") && err.contains('；'),
            "原因清单原样拼给界面：{err}"
        );
        set_enabled_finish(Vec::new(), "pi-lens").expect("对齐齐了就是成功");
    }

    /// v0.10.3 需求9 (D1-b)：安装入口对「已登记但关着」的扩展包拒绝并报清楚原因；
    /// 登记簿没记的照常放行；git 源不在停用体系里放行。撤掉 `install_disabled_guard`
    /// 的拒绝分支，这条会红。
    #[test]
    fn install_rejects_packages_disabled_in_the_ledger() {
        let _lock = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_EXTENSIONS_DB", tmp.path().join("extensions.db"));
        std::env::set_var("JISHU_HUB_HOME", tmp.path().join("hub"));
        // 登记簿里记着「用户关掉」的 pi-lens → 拒装，报错写明去插件中心打开。
        agent::extensions_db::ensure_schema().unwrap();
        agent::extensions_db::set_extension_disabled("npm:pi-lens@4.3.0", "写后诊断", "").unwrap();
        let err = install_disabled_guard("npm:pi-lens@4.3.0").unwrap_err();
        assert!(err.contains("关掉"), "{err}");
        assert!(err.contains("插件中心"), "{err}");
        // 登记簿没记 → 放行（正常安装不受闸影响）。
        install_disabled_guard("npm:pi-fireworks@0.1.2").expect("没登记停用的照常装");
        // 装载失败自动停用的：报错写明这条原因。
        agent::extensions_db::set_extension_disabled("npm:bad-ext@1.0.0", "坏件", "runtime:probe")
            .unwrap();
        let err = install_disabled_guard("npm:bad-ext@1.0.0").unwrap_err();
        assert!(err.contains("装载失败"), "{err}");
        // git 源解不出包关系键：不在停用体系里，放行。
        install_disabled_guard("git:github.com/owner/repo").expect("git 源不在闸内");
        std::env::remove_var("JISHU_EXTENSIONS_DB");
        std::env::remove_var("JISHU_HUB_HOME");
    }
}
