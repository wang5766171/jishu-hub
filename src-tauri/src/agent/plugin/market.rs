//! v0.9.7 需求3 C2-①/C3：精选插件市场（curated.json 单一真源）与
//! 默认安装集收敛的权威模块。
//!
//! - `curated.json`（include_str 内嵌）同时驱动：市场精选列表、required
//!   20 件默认安装集（`ensure_*` 收敛的物化范围；v0.10.0 需求6-B 起不再是
//!   「拒绝禁用名单」——默认安装集里的件也能在插件中心关掉，只有核心引擎不可关）、
//!   需求4 首启场景推荐（`scenes[]`）。
//! - 安装/卸载按 kind 分派：composed（+theme）/ agent（agents 清单形态）/
//!   pi-package（toml + npm 包）/ builtin-ts（编译内置，启停即装卸）。
//! - 「不落盘 = 不装」：非必需件默认不物化——不出现在 plugin_list，市场
//!   可见可装；已物化的非必需件升级不覆盖（尊重用户改造）。

use super::*;

const CURATED_JSON: &str = include_str!("../../../resources/plugin-market/curated.json");

/// 评审 P2：结构守卫——deny_unknown_fields 把 curated.json 拼写漂移（字段
/// 改名/required 拼错/多出未知字段）从「静默按默认值吞掉」变成启动/首次
/// 调用期 fail loud（市场是单一真源，静默漂移会连锁破坏默认安装集与场景
/// 推荐——如 required 拼错即该件退出默认安装集且无任何征兆）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MarketEntry {
    pub id: String,
    /// agent | pi-package | composed | composed-theme | builtin-ts
    pub kind: String,
    pub title: String,
    pub description: String,
    pub category: String,
    #[serde(default)]
    pub scenes: Vec<String>,
    pub required: bool,
    /// v0.9.8 需求4：装后引导卡「首次使用」示例 prompt（可选，逐条补充；
    /// 技能源无此字段——前端以描述首句兜底）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_hint: Option<String>,
    /// v0.9.8 需求5（合并版）：能力标签（装备档案官方固化层，L0 本地
    /// 匹配与 agent 目录注入共用；中文短语，子串即命中）。
    #[serde(default)]
    pub tags: Vec<String>,
    /// v0.9.8 需求5（合并版）：星级 2~5（5=hub 自产 / 4=官方钉版实测
    /// 通过；★2 不进推荐）。默认 3=信号良好。
    #[serde(default = "default_stars")]
    pub stars: u8,
}

fn default_stars() -> u8 {
    3
}

/// v0.9.8 需求5：场景套装条目——`ref` 引用而非复制（单一真源）：
/// `curated:<entry-id>`（entries 内 id）或 `skillhub:<slug>`（SkillHub 技能，
/// 安装时解析，下架则该项标不可用）。`required` 项套装详情锁定勾选。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MarketBundleItem {
    pub r#ref: String,
    #[serde(default)]
    pub required: bool,
}

/// 场景套装（六场景官方套装卡；清单经用户审定《套装清单-待勾选》后固化，
/// 未审定场景暂不进 bundles 段）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MarketBundle {
    pub id: String,
    /// 场景 id（与 plugin-scenes.ts 共用；all 不合法）。
    pub scene: String,
    pub title: String,
    pub description: String,
    pub items: Vec<MarketBundleItem>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CuratedFile {
    #[serde(default)]
    _meta: serde_json::Value,
    entries: Vec<MarketEntry>,
    #[serde(default)]
    bundles: Vec<MarketBundle>,
}

fn curated() -> &'static Vec<MarketEntry> {
    static CURATED: std::sync::OnceLock<Vec<MarketEntry>> = std::sync::OnceLock::new();
    CURATED.get_or_init(|| {
        serde_json::from_str::<CuratedFile>(CURATED_JSON)
            .unwrap_or_else(|e| {
                panic!(
                "curated.json 结构非法（市场单一真源解析失败，检查 _meta/entries/bundles 字段拼写）: {e}"
            )
            })
            .entries
    })
}

fn bundles() -> &'static Vec<MarketBundle> {
    static BUNDLES: std::sync::OnceLock<Vec<MarketBundle>> = std::sync::OnceLock::new();
    BUNDLES.get_or_init(|| {
        serde_json::from_str::<CuratedFile>(CURATED_JSON)
            .unwrap_or_else(|e| panic!("curated.json 结构非法（bundles 段解析失败）: {e}"))
            .bundles
    })
}

/// v0.9.8 需求5：场景套装清单（curated: 引用已校验存在于 entries——启动期
/// fail loud 防拼写漂移；skillhub: 引用安装期解析）。
pub fn market_list_bundles() -> Vec<MarketBundle> {
    let entries = curated();
    for b in bundles() {
        for item in &b.items {
            if let Some(id) = item.r#ref.strip_prefix("curated:") {
                if !entries.iter().any(|e| e.id == id) {
                    panic!("curated.json bundles 段引用不存在的 entry: {}", item.r#ref);
                }
            }
        }
    }
    bundles().clone()
}

/// 主题类官方件：不进任何推荐面（用户裁决 Z3=A）——市场「全部」里照常可装可卸。
pub fn is_theme_entry(entry: &MarketEntry) -> bool {
    entry.kind == "composed-theme" || entry.category == "theme"
}

/// 通用官方件：没指定场景的非必需件（主题不算）。它们按「通用」进所有场景
///（安装引导步骤③、市场的场景筛选——用户裁决 Z3=A：人在操作的地方不缺候选）。
/// 必需件不算：它们恒装，不需要「进场景」。
pub fn is_generic_entry(entry: &MarketEntry) -> bool {
    !entry.required && entry.scenes.is_empty() && !is_theme_entry(entry)
}

/// 按场景过滤（None = 全量；场景 id 与前端 plugin-scenes.ts 共用）。指定场景时
/// 结果 = 该场景的件 + 通用件（主题不出现在任何场景的结果里）。
pub fn market_list_curated(scene: Option<&str>) -> Vec<MarketEntry> {
    match scene {
        None | Some("custom") => curated().clone(),
        Some(scene) => curated()
            .iter()
            .filter(|e| e.scenes.iter().any(|s| s == scene) || is_generic_entry(e))
            .cloned()
            .collect(),
    }
}

/// required 插件判定（plugin_set_enabled 拒绝禁用 / 收敛物化范围的单一真源）。
pub fn is_required_plugin(id: &str) -> bool {
    curated().iter().any(|e| e.required && e.id == id)
}

fn entry(id: &str) -> Result<&'static MarketEntry, String> {
    curated()
        .iter()
        .find(|e| e.id == id)
        .ok_or_else(|| format!("market entry not found: {id}"))
}

// ── 收敛物化（C3：ensure_* 的取材范围）──

/// curated required 且形态为 composed 的 id 集（ensure_builtin_composed_manifests
/// 只物化这些 + 已存在的非必需件不动）。
pub fn required_composed_ids() -> Vec<&'static str> {
    curated()
        .iter()
        .filter(|e| e.required && (e.kind == "composed" || e.kind == "composed-theme"))
        .map(|e| e.id.as_str())
        .collect()
}

/// curated required 且 agents 清单形态的 id 集（ensure_builtin_adaptive_plugins
/// 只物化这些；pi-lens 等推荐件默认不落盘）。
pub fn required_agent_ids() -> Vec<&'static str> {
    curated()
        .iter()
        .filter(|e| e.required && e.kind == "agent")
        .map(|e| e.id.as_str())
        .collect()
}

/// pi-package 形态的 required id 集（toml 物化范围；npm 包安装仍由启动
/// 自愈按钉版清单执行——包在而闸门不在 = 能力不注入，语义等价未装）。
pub fn required_pi_package_ids() -> Vec<&'static str> {
    curated()
        .iter()
        .filter(|e| e.required && e.kind == "pi-package")
        .map(|e| e.id.as_str())
        .collect()
}

// ── 安装 / 卸载（市场执行面）──

/// 安装精选条目（幂等）。pi-package 形态含 npm 包安装（异步）。
pub async fn market_install(id: &str) -> Result<String, String> {
    let e = entry(id)?;
    match e.kind.as_str() {
        "composed" | "composed-theme" => {
            composed::materialize_builtin_composed(id)?;
            forget_plugin_disabled(id);
            Ok(format!("{id} installed"))
        }
        "agent" => {
            materialize_agent_toml(id)?;
            forget_plugin_disabled(id);
            Ok(format!("{id} installed"))
        }
        "pi-package" => {
            // v0.9.8 评审修复轮 R1-0：重装内置扩展包 = 让它重新生效，同启用
            // 守卫（被替代且替代者还在时装回去即工具撞名）。先于一切盘面
            // 动作核对，不留半装态。
            super::ensure_not_replaced_by_conflict(id)?;
            materialize_agent_toml(id)?;
            forget_plugin_disabled(id);
            // npm 包安装走 pi 侧钉版命令（失败回滚 toml——包不在时闸门
            // 指向不存在的工具，宁可整体失败）。
            if let Some(source) = pinned_source_for_plugin(id) {
                if let Err(err) = super::super::jishu_self::JishuSelfAgent::run_pi_package_command(
                    "install", &source,
                )
                .await
                {
                    let _ = remove_agent_toml(id);
                    return Err(err);
                }
                // v0.10.2 需求3：市场安装装完也试装载一次；
                // 报装载失败 → 认包、修一次；修不好按原失败处理（回滚 toml）。
                if let Err(err) = super::super::jishu_self::integrity::verify_after_install().await
                {
                    let _ = remove_agent_toml(id);
                    return Err(err);
                }
            }
            Ok(format!("{id} installed"))
        }
        "builtin-ts" => {
            // 编译内置件：安装 = 启用（卸载 = 禁用），无盘面动作。
            set_plugin_enabled(id, true)?;
            Ok(format!("{id} enabled"))
        }
        other => Err(format!("unsupported market kind: {other}")),
    }
}

/// 卸载精选条目（还原未部署态）。required 件拒绝。
pub async fn market_uninstall(id: &str) -> Result<String, String> {
    let e = entry(id)?;
    if e.required {
        return Err(format!("{id} 为系统内置插件，不可卸载"));
    }
    // v0.10.0（用户装包反馈收口）：内置 pi 扩展包的启停闸门插件同样不可卸载。
    // curated 的 required 与 PI_PACKAGE_PLUGIN_MAP 全集是两张名单——pi-lens
    // 非 required 却在内置集，此前从这里漏了过去（pi_package_uninstall_online
    // 的卸载守卫拦得住，这个入口没拦）。同一个规则，两个卸载入口都要拦。
    if super::is_pi_package_plugin(id) {
        return Err(format!(
            "{id} 为系统内置/必装扩展不可卸载（要彻底不装载，在插件中心把它关掉）"
        ));
    }
    match e.kind.as_str() {
        "composed" | "composed-theme" => {
            let dir = composed::composed_plugins_dir().join(id);
            if dir.exists() {
                crate::safe_delete::remove_under(
                    &dir,
                    &[composed::composed_plugins_dir()],
                    crate::safe_delete::DeleteOrigin::user("市场卸载插件"),
                )
                .map_err(|err| format!("remove {id}: {err}"))?;
            }
            forget_plugin_disabled(id);
            Ok(format!("{id} uninstalled"))
        }
        "agent" => {
            remove_agent_toml(id)?;
            forget_plugin_disabled(id);
            Ok(format!("{id} uninstalled"))
        }
        "pi-package" => {
            // 先禁用（同步摘 settings.json packages 条目），再撤 toml；
            // npm 包保留（重装秒回，且不破坏其余依赖盘面）。
            set_plugin_enabled(id, false)?;
            remove_agent_toml(id)?;
            forget_plugin_disabled(id);
            Ok(format!("{id} uninstalled（npm 包保留，重装即用）"))
        }
        "builtin-ts" => {
            set_plugin_enabled(id, false)?;
            Ok(format!("{id} disabled"))
        }
        other => Err(format!("unsupported market kind: {other}")),
    }
}

// ── 内部助手 ──

fn agent_toml_source(id: &str) -> Option<&'static str> {
    builtin_adaptive_plugins()
        .into_iter()
        .find(|(bid, _)| *bid == id)
        .map(|(_, t)| t)
}

pub(crate) fn materialize_agent_toml(id: &str) -> Result<(), String> {
    let toml =
        agent_toml_source(id).ok_or_else(|| format!("builtin manifest not found for {id}"))?;
    let dir = crate::agent::manifest::manifest_dir();
    let _ = std::fs::create_dir_all(&dir);
    std::fs::write(dir.join(format!("{id}.toml")), toml)
        .map_err(|e| format!("deploy {id}.toml: {e}"))
}

fn remove_agent_toml(id: &str) -> Result<(), String> {
    let target = crate::agent::manifest::manifest_dir().join(format!("{id}.toml"));
    if target.exists() {
        std::fs::remove_file(&target).map_err(|e| format!("remove {id}.toml: {e}"))?;
    }
    Ok(())
}

/// 插件 id → 钉版 npm 源（PI_PACKAGE_PLUGIN_MAP + jishu_self 钉版表）。
fn pinned_source_for_plugin(id: &str) -> Option<String> {
    let (_, pkg) = PI_PACKAGE_PLUGIN_MAP.iter().find(|(pid, _)| *pid == id)?;
    super::super::jishu_self::JishuSelfAgent::pinned_source_for_package(pkg).map(|s| s.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 内嵌真源必须可解析（deny_unknown_fields 闸常开——发布前兜底）。
    #[test]
    fn embedded_curated_json_parses_strict() {
        let file: CuratedFile = serde_json::from_str(CURATED_JSON).expect("curated.json 结构非法");
        assert!(!file.entries.is_empty());
        assert!(
            file.entries.iter().filter(|e| e.required).count() >= 1,
            "required 默认安装集不能为空"
        );
    }

    /// v0.10.0 用户装包反馈：内置 pi 扩展包（含非 required 的 pi-lens）不可经
    /// 插件市场卸载——与 pi_package_uninstall_online 的卸载守卫同一条规则，
    /// 两个入口都要拦。守卫在任何落盘动作之前，测试无需隔离环境。
    #[tokio::test]
    async fn market_uninstall_rejects_builtin_pi_package_gates() {
        // pi-lens：curated 里非 required，但在 PI_PACKAGE_PLUGIN_MAP 全集里。
        let err = market_uninstall("pi-lens")
            .await
            .expect_err("内置扩展包的闸门插件必须拒绝卸载");
        assert!(err.contains("不可卸载"), "got: {err}");
        // required 的闸门件同样拦（先撞 required 那条，也是拒绝）。
        assert!(market_uninstall("pi-web-access").await.is_err());
        // 判据是 id 在内置闸门名单里，不是「恰好叫 pi-lens」。
        assert!(super::is_pi_package_plugin("pi-lens"));
        assert!(!super::is_pi_package_plugin("html-preview"));
    }

    /// 评审 P2：结构守卫——正常负载过、多未知字段拒、required 拼错拒。
    #[test]
    fn curated_strict_parse_guards() {
        let normal = r#"{
            "_meta": {"comment": "x"},
            "entries": [
                {"id": "a", "kind": "agent", "title": "A", "description": "d",
                 "category": "c", "scenes": ["programming"], "required": true}
            ]
        }"#;
        assert!(serde_json::from_str::<CuratedFile>(normal).is_ok());

        // 条目多未知字段 → 拒（拼写漂移不再静默吞默认值）。
        let unknown_field = r#"{
            "entries": [
                {"id": "a", "kind": "agent", "title": "A", "description": "d",
                 "category": "c", "required": true, "requiredd": false}
            ]
        }"#;
        let err = serde_json::from_str::<CuratedFile>(unknown_field).expect_err("未知字段必须拒绝");
        assert!(err.to_string().contains("unknown field"), "got: {err}");

        // required 拼错 → 同样拒（该字段必填，缺失/改名都会在解析期暴露）。
        let typo_required = r#"{
            "entries": [
                {"id": "a", "kind": "agent", "title": "A", "description": "d",
                 "category": "c", "reqired": true}
            ]
        }"#;
        assert!(serde_json::from_str::<CuratedFile>(typo_required).is_err());

        // 顶层未知字段 → 拒。
        let top_unknown = r#"{"entires": []}"#;
        assert!(serde_json::from_str::<CuratedFile>(top_unknown).is_err());
    }

    /// 通用件规则（v0.10.1 需求5 H2 / B01-CU-13）：六个场景各取官方件，通用件
    /// 出现在每一个场景的结果里（安装引导与市场场景筛选由此不再有空场景）；
    /// 主题类不出现在任何场景的结果里；必需件不算通用件。
    #[test]
    fn generic_entries_join_every_scene_and_themes_join_none() {
        let generics: Vec<&str> = curated()
            .iter()
            .filter(|e| is_generic_entry(e))
            .map(|e| e.id.as_str())
            .collect();
        assert!(
            generics.contains(&"session.desktop-notify") && generics.contains(&"session.outline"),
            "通用件：{generics:?}"
        );
        for scene in [
            "programming",
            "office",
            "education",
            "video",
            "data",
            "content",
        ] {
            let entries = market_list_curated(Some(scene));
            let ids: Vec<&str> = entries.iter().map(|e| e.id.as_str()).collect();
            for id in &generics {
                assert!(ids.contains(id), "场景 {scene} 缺通用件 {id}：{ids:?}");
            }
            assert!(
                !ids.contains(&"session.theme-midnight"),
                "主题进了场景 {scene}"
            );
            assert!(
                !ids.iter()
                    .any(|id| curated().iter().any(|e| e.id == *id && e.required)),
                "必需件不该进场景筛选：{ids:?}"
            );
        }
        // 场景自己的件还在；「全部」里主题照常可装可卸。
        assert!(market_list_curated(Some("programming"))
            .iter()
            .any(|e| e.id == "pi-lens"));
        assert!(market_list_curated(Some("video"))
            .iter()
            .any(|e| e.id == "session.video-maker"));
        assert!(market_list_curated(None)
            .iter()
            .any(|e| e.id == "session.theme-midnight"));
    }

    /// 官方件标签（v0.10.1 需求5 H1）：写后诊断带泛标签「开发」——开发类项目
    /// 才对得上它；主题类不靠标签进推荐（标签只为市场搜索保留）。
    #[test]
    fn official_tags_carry_the_words_users_say() {
        let lens = curated()
            .iter()
            .find(|e| e.id == "pi-lens")
            .expect("pi-lens");
        assert!(
            lens.tags.iter().any(|t| t == "开发"),
            "写后诊断缺「开发」：{:?}",
            lens.tags
        );
        let notify = curated()
            .iter()
            .find(|e| e.id == "session.desktop-notify")
            .expect("desktop-notify");
        assert!(
            notify.tags.iter().any(|t| t == "提醒我"),
            "桌面通知缺「提醒我」：{:?}",
            notify.tags
        );
    }
}
