//! agent::plugin 子模块（拆分自 plugin.rs：零逻辑变更纯移动，
//! 来源与拆分说明见 plugin.rs 文件头处置说明）。

use super::*;

/// 内置组合式插件清单（v0.9.3 需求13 C1）：随包分发的 session-composed
/// manifest，启动幂等部署到 ~/.jishu-hub/plugins/<id>/plugin.toml（系统语义：
/// 重部署覆盖，用户改造需经新建组合插件另存）。
const BUILTIN_COMPOSED_MANIFESTS: &[(&str, &str)] = &[
    (
        "session.mermaid-render",
        include_str!("../../../resources/composed-plugins/mermaid-render.toml"),
    ),
    (
        "session.phase-divider",
        include_str!("../../../resources/composed-plugins/phase-divider.toml"),
    ),
    (
        "session.tool-stats",
        include_str!("../../../resources/composed-plugins/tool-stats.toml"),
    ),
    (
        "session.outline",
        include_str!("../../../resources/composed-plugins/outline.toml"),
    ),
    (
        "session.navigation",
        include_str!("../../../resources/composed-plugins/navigation.toml"),
    ),
    (
        "session.desktop-notify",
        include_str!("../../../resources/composed-plugins/desktop-notify.toml"),
    ),
    // v0.9.3 需求13 C4：pipeline 型样例（编排定义可视化）。
    (
        "session.video-maker",
        include_str!("../../../resources/composed-plugins/video-maker.toml"),
    ),
    // （任务看板 session.task-board 已随现有任务实现清除——回收见
    // RETIRED_BUILTIN_COMPOSED。）
    // 需求14 M5 批1：html/interaction 自 TS 内置件组合化（mermaid 先例——
    // 组件经渲染键注册，描述符/挂载由本清单承载）。
    (
        "session.html-render",
        include_str!("../../../resources/composed-plugins/html-render.toml"),
    ),
    (
        "session.interaction-render",
        include_str!("../../../resources/composed-plugins/interaction-render.toml"),
    ),
    // v0.9.5 需求5 T9：识图路由（纯配置载体组合插件——无挂载无动作，
    // 承载图片委派话术/识图工具/识图模型三项配置，chat.rs 消费；系统
    // 语义随包分发，禁用 = 注入内置兜底话术）。
    (
        "session.image-dispatch",
        include_str!("../../../resources/composed-plugins/image-dispatch.toml"),
    ),
];

fn composed_plugins_root() -> PathBuf {
    crate::agent::manifest::hub_home().join("plugins")
}

/// 组合式插件根目录（v0.9.5 需求1（原需求26）1b：CLI 统一寻址——get/update/remove
/// 需直达 plugins/<id>/plugin.toml）。
pub fn composed_plugins_dir() -> PathBuf {
    composed_plugins_root()
}

/// 内置（随包）组合插件判定（1b：CLI remove 的内置保护——卸载是无操作，
/// 与 agents/ 分支的 is_system_plugin 同纪律）。
pub fn is_builtin_composed(id: &str) -> bool {
    BUILTIN_COMPOSED_MANIFESTS.iter().any(|(bid, _)| *bid == id)
        || BUILTIN_THEME_PLUGINS.iter().any(|(bid, _, _)| *bid == id)
}

/// 装 / 另存自制组合件时拦住「和内置会话插件重名」（v0.10.1 需求1 C-3「同装去重」的另一半）。
///
/// 同 id 的自制件交给前端装配时内置登记优先（见 `composed_manifests_for_frontend`），用户写的内容
/// 不会出现——在装的那一下就说清楚（fail loud），别让人装完找不到。
/// 随包的组合件（内置组合件）和内置 TS 清单同 id 是既有设计，不受此限。
/// **只在安装 / 另存时查**：启用链不走这里——机器上还留着旧的同名样例时，内置那一件的开关要照常能拨。
pub fn reject_builtin_session_id_collision(id: &str) -> Result<(), String> {
    if !is_builtin_composed(id) && super::is_builtin_session_plugin(id) {
        return Err(format!(
            "id「{id}」和内置插件重名——装了也会按内置的算，你写的内容不会出现。请换一个 id（比如在后面加 -demo）"
        ));
    }
    Ok(())
}

/// 内置主题插件（官方示范——「内置 = 注册表默认条目」
/// 的主题形态样例；内置三档基座保留在 index.css，不在主题里重复定义）。
/// 三元组 = (id, plugin.toml, theme.css)——部署时两文件成对落盘。
const BUILTIN_THEME_PLUGINS: &[(&str, &str, &str)] = &[(
    "session.theme-midnight",
    include_str!("../../../resources/composed-plugins/theme-midnight.toml"),
    include_str!("../../../resources/composed-plugins/theme-midnight.css"),
)];

/// 已退役的内置组合插件 id（v0.10.0，幂等回收用）：`session.task-board`
/// 任务看板——task 源，数据来自已清除的任务图，渲染键 render.task-board 也
/// 随之退役。它曾是 curated required 件，每台机器上都物化过；清单与市场
/// 条目移除后必须回收用户侧目录，否则残留清单会以用户插件形态继续装载，
/// 指向已不存在的数据源与渲染件。
const RETIRED_BUILTIN_COMPOSED: &[&str] = &["session.task-board"];

/// 幂等部署内置组合清单（lib.rs 启动调用）。
/// v0.9.7 需求3 C3：**只物化 curated required 集**（默认安装集中的
/// composed 形态）——非必需件不落盘 = 不在 plugin_list = 市场可见可装；
/// 用户已物化的非必需件**不覆盖**（尊重改造）、不删除；必需件保留覆写
/// 自愈（系统语义）。phase-divider 随需求2 去阶段化退出默认集（已物化
/// 用户侧残留不删——市场不再提供，重启后由 plugin_list 照常呈现）。
/// v0.10.0：先回收 [`RETIRED_BUILTIN_COMPOSED`]——整目录删除。内置件是
/// 系统语义（必需件每次启动覆写重部署，用户改造须经「另存为」新插件），
/// 该目录里没有需要保留的用户数据。
pub fn ensure_builtin_composed_manifests() {
    for retired in RETIRED_BUILTIN_COMPOSED {
        let dir = composed_plugins_root().join(retired);
        if !dir.exists() {
            continue;
        }
        match crate::safe_delete::remove_under(
            &dir,
            &[composed_plugins_root()],
            crate::safe_delete::DeleteOrigin::system("回收退役内置插件"),
        ) {
            Ok(_) => {
                log::info!("[composition] retired builtin composed plugin removed: {retired}")
            }
            Err(e) => {
                log::warn!("[composition] cannot remove retired builtin composed {retired}: {e}")
            }
        }
    }
    let required = market::required_composed_ids();
    for (id, toml) in BUILTIN_COMPOSED_MANIFESTS {
        let dir = composed_plugins_root().join(id);
        let target = dir.join("plugin.toml");
        // 非必需件 → 跳过（不落盘、已物化的原样保留不覆盖不删除——尊重
        // 用户改造）；required 件保留覆写自愈（系统语义）。
        // （评审 P2：原「!is_required && !target.is_file() 先 continue」分支
        // 被下方无条件 continue 完全覆盖，属死代码，删除。）
        let is_required = required.contains(id);
        if !is_required {
            continue;
        }
        let _ = std::fs::create_dir_all(&dir);
        if let Ok(existing) = std::fs::read_to_string(&target) {
            if existing == *toml {
                continue;
            }
        }
        if let Err(e) = crate::util::atomic_write(&target, toml.as_bytes()) {
            log::warn!("[composition] deploy {id} failed: {e}");
        }
    }
    // 内置主题插件：清单 + theme.css 成对部署（幂等同判；同样按 required
    // 收敛——午夜蓝主题 v0.9.7 起进市场，默认不物化）。
    for (id, toml, css) in BUILTIN_THEME_PLUGINS {
        let dir = composed_plugins_root().join(id);
        let target = dir.join("plugin.toml");
        let is_required = required.contains(id);
        if !is_required {
            continue;
        }
        let _ = std::fs::create_dir_all(&dir);
        let needs_toml = match std::fs::read_to_string(&target) {
            Ok(existing) => existing != *toml,
            Err(_) => true,
        };
        if needs_toml {
            if let Err(e) = crate::util::atomic_write(&target, toml.as_bytes()) {
                log::warn!("[composition] deploy {id} failed: {e}");
            }
        }
        let css_target = dir.join("theme.css");
        let needs_css = match std::fs::read_to_string(&css_target) {
            Ok(existing) => existing != *css,
            Err(_) => true,
        };
        if needs_css {
            if let Err(e) = crate::util::atomic_write(&css_target, css.as_bytes()) {
                log::warn!("[composition] deploy {id} theme.css failed: {e}");
            }
        }
    }
}

/// v0.9.7 需求3 C2-①：市场安装——从内置清单物化单件（composed/composed-theme）。
pub fn materialize_builtin_composed(id: &str) -> Result<(), String> {
    if let Some((_, toml)) = BUILTIN_COMPOSED_MANIFESTS
        .iter()
        .find(|(bid, _)| *bid == id)
    {
        let dir = composed_plugins_root().join(id);
        std::fs::create_dir_all(&dir).map_err(|e| format!("create {id}: {e}"))?;
        crate::util::atomic_write(&dir.join("plugin.toml"), toml.as_bytes())
            .map_err(|e| format!("write {id}: {e}"))?;
        return Ok(());
    }
    if let Some((_, toml, css)) = BUILTIN_THEME_PLUGINS.iter().find(|(bid, _, _)| *bid == id) {
        let dir = composed_plugins_root().join(id);
        std::fs::create_dir_all(&dir).map_err(|e| format!("create {id}: {e}"))?;
        crate::util::atomic_write(&dir.join("plugin.toml"), toml.as_bytes())
            .map_err(|e| format!("write {id}: {e}"))?;
        crate::util::atomic_write(&dir.join("theme.css"), css.as_bytes())
            .map_err(|e| format!("write {id} theme.css: {e}"))?;
        return Ok(());
    }
    Err(format!("builtin composed manifest not found: {id}"))
}

/// 扫描组合式清单（kind=session-composed），toml → JSON 透传（前端引擎装配）。
/// v0.9.3 需求25：附带 `_files`（目录内文件 → 内容指纹，@file: 代码组件的
/// 存在性校验与热更指纹）与 `_dir`（绝对路径，前端构建 asset 加载 URL）。
pub fn composed_session_manifests() -> Vec<(String, serde_json::Value)> {
    let root = composed_plugins_root();
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(&root) else {
        return out;
    };
    for entry in entries.flatten() {
        let toml_path = entry.path().join("plugin.toml");
        let Ok(content) = std::fs::read_to_string(&toml_path) else {
            continue;
        };
        let Ok(value) = content.parse::<toml::Value>() else {
            log::warn!("[composition] invalid toml: {}", toml_path.display());
            continue;
        };
        if value.get("plugin").and_then(|p| p.get("id")).is_none() {
            continue;
        }
        let id = value
            .get("plugin")
            .and_then(|p| p.get("id"))
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let mut json = serde_json::to_value(&value).unwrap_or(serde_json::Value::Null);
        attach_plugin_files(&mut json, &entry.path());
        out.push((id, json));
    }
    // 「用户插件 > 内置」遮蔽：用户件排前、内置组合件
    // 殿后（同组内仍按 id）。前端 matchBlockRenderer 首命中语义下，用户
    // 插件由此遮蔽同语言的内置渲染（mermaid 可被自建渲染器接管）；组合族
    // 与内置 TS 件之间的排序由前端 BlockRenderersProvider 按 source 分区
    // 完成（use-block-renderers.tsx），两配合成完整遮蔽链。
    out.sort_by(|a, b| {
        let a_builtin = is_builtin_composed(&a.0);
        let b_builtin = is_builtin_composed(&b.0);
        a_builtin.cmp(&b_builtin).then_with(|| a.0.cmp(&b.0))
    });
    out
}

/// 插件目录元信息注入（`_files`/`_dir`）：_files 取目录内常规文件（浅层）的
/// sha256 前 8 位（热更指纹）；@file: 引用的文件缺失时注入 `_file_error`
/// ——前端校验据此拒绝（错误信息带文件名）。
fn attach_plugin_files(json: &mut serde_json::Value, dir: &std::path::Path) {
    use sha2::{Digest, Sha256};
    let mut files = serde_json::Map::new();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            let name = match entry.file_name().into_string() {
                Ok(n) => n,
                Err(_) => continue,
            };
            let Ok(bytes) = std::fs::read(entry.path()) else {
                continue;
            };
            let digest = Sha256::digest(&bytes);
            files.insert(
                name,
                digest
                    .iter()
                    .take(4)
                    .map(|b| format!("{b:02x}"))
                    .collect::<String>()
                    .into(),
            );
        }
    }
    if let Some(obj) = json.as_object_mut() {
        // @file: 引用存在性（需求14 M2 泛化：render.component（混合代码件）
        // 与 theme.css（主题件）都查——缺失注入 _file_error 供前端装载期拒绝）。
        let file_refs = ["component", "css"]
            .iter()
            .filter_map(|key| {
                let section = if *key == "css" { "theme" } else { "render" };
                obj.get(section)
                    .and_then(|s| s.get(*key))
                    .and_then(|v| v.as_str())
                    .and_then(|s| s.strip_prefix("@file:"))
                    .map(str::to_string)
            })
            .collect::<Vec<_>>();
        for rel in file_refs {
            if !files.contains_key(&rel) {
                obj.insert(
                    "_file_error".into(),
                    format!("代码文件不存在: {rel}").into(),
                );
            }
        }
        obj.insert("_dir".into(), dir.to_string_lossy().to_string().into());
        obj.insert("_files".into(), serde_json::Value::Object(files));
    }
}

/// 混合插件安装待确认项（需求25 P2 安全阀）：CLI `plugins add-hybrid` 落盘
/// 的 `.pending-confirm` 标记内容。字段形状与 CLI 写入端（camelCase JSON，
/// cli/commands/plugins.rs add_hybrid）逐字对齐——serde rename_all 保证
/// 反序列化读标记 / 序列化回前端确认卡（TS PendingHybridPlugin 接口）同形。
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingHybridPlugin {
    pub id: String,
    pub name: String,
    pub mount: String,
    pub code_lines: u64,
    pub dir: String,
    /// 资产文件清单（名/字节数/sha256 前
    /// 8 位）——echarts.min.js 这类随插件分发的库对用户可见可核对。
    #[serde(default)]
    pub assets: Vec<PendingAssetInfo>,
    /// 能力接管范围摘要（如「将接管 echarts, chart 语言代码块渲染」）；
    /// 非渲染接管型插件为 None。
    #[serde(default)]
    pub takeover: Option<String>,
    /// 桥插件携带的可执行体清单（bridge.js 等
    /// ——确认卡**最高警示级**：启用即随插件启动第三方可执行体）。
    #[serde(default)]
    pub bridges: Vec<String>,
}

/// 待确认标记的资产条目（浅层常规文件；.pending-confirm 自身排除）。
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingAssetInfo {
    pub name: String,
    pub size: u64,
    pub sha8: String,
}

/// 标记增强数据（需求14 M1）：插件目录资产清单 + 语言接管摘要——CLI
/// finalize 与 GUI hybrid_plugin_save 两写入端共用，保证确认卡同形。
pub fn pending_confirm_extras(
    dir: &std::path::Path,
    manifest: &toml::Value,
) -> (Vec<PendingAssetInfo>, Option<String>) {
    use sha2::{Digest, Sha256};
    let mut assets = Vec::new();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            let name = match entry.file_name().into_string() {
                Ok(n) => n,
                Err(_) => continue,
            };
            if name == ".pending-confirm" || name == "plugin.toml" {
                continue;
            }
            let Ok(bytes) = std::fs::read(entry.path()) else {
                continue;
            };
            let sha8 = Sha256::digest(&bytes)
                .iter()
                .take(4)
                .map(|b| format!("{b:02x}"))
                .collect::<String>();
            assets.push(PendingAssetInfo {
                name,
                size: bytes.len() as u64,
                sha8,
            });
        }
    }
    assets.sort_by(|a, b| a.name.cmp(&b.name));
    let source = manifest.get("source");
    let is_code_block = source
        .and_then(|s| s.get("type"))
        .and_then(|v| v.as_str())
        .is_some_and(|t| t == "code-block");
    let takeover = if is_code_block {
        let langs: Vec<String> = source
            .and_then(|s| s.get("languages"))
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|l| l.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        if langs.is_empty() {
            None
        } else {
            Some(format!("将接管 {} 语言代码块渲染", langs.join(", ")))
        }
    } else if manifest.get("theme").is_some() {
        // 需求14 M2：主题插件确认卡摘要（外观是全局接管——警示级别同代码件）。
        Some("将应用全局外观主题".to_string())
    } else {
        None
    };
    (assets, takeover)
}

/// 扫描 `~/.jishu-hub/plugins/*/.pending-confirm`（确认卡轮询数据源；CLI 是
/// 独立进程发不了 plugins-changed 广播，标记文件即跨进程信箱）。单个标记
/// 损坏/缺字段 → log warn 跳过（与 manifest 装载同纪律：局部失败不拖垮整表）。
pub fn pending_confirm_list() -> Vec<PendingHybridPlugin> {
    let root = composed_plugins_root();
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(&root) else {
        return out;
    };
    for entry in entries.flatten() {
        let marker = entry.path().join(".pending-confirm");
        let Ok(content) = std::fs::read_to_string(&marker) else {
            continue;
        };
        match serde_json::from_str::<PendingHybridPlugin>(&content) {
            Ok(p) => out.push(p),
            Err(e) => log::warn!(
                "[plugin] invalid pending-confirm marker {}: {e}",
                marker.display()
            ),
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

/// 清除混合插件安装待确认标记（确认卡「启用/暂不」动作收尾；幂等，不存在
/// 则无操作）。确认动作复用 plugin_set_enabled——本函数在其成功路径调用。
pub fn clear_pending_confirm_marker(id: &str) {
    let marker = composed_plugins_root().join(id).join(".pending-confirm");
    if marker.is_file() {
        let _ = std::fs::remove_file(&marker);
    }
}

/// 组合件安装/保存共用的三段守卫（评审 P1-19：抽取自
/// save_composed_manifest，守卫逻辑零改动仅搬家）——CLI add-hybrid 浅拷贝
/// 写盘前与 save 同闸，失败给中文错误（fail loud，exit 2）：
/// ①[menu] 段校验（label/prompt 非空 + 启用菜单插件 ≤5）；
/// ②[[agent-tool]] 名全局唯一；
/// ③code-block 语言接管冲突（用户插件之间语言集不得相交）。
/// 读取单个组合插件的清单（v0.9.7 第三轮评审修复 P1-2：启用链守卫用）。
/// 非组合件（无 plugins/<id>/plugin.toml）返回 None——守卫只对组合件生效。
pub fn composed_manifest_value(id: &str) -> Option<toml::Value> {
    let content =
        std::fs::read_to_string(composed_plugins_root().join(id).join("plugin.toml")).ok()?;
    content.parse::<toml::Value>().ok()
}

pub fn validate_composed_guards(id: &str, value: &toml::Value) -> Result<(), String> {
    // 需求7 修1d：[menu] 段校验——label/prompt 非空 + 启用菜单插件总数 ≤5
    //（保存期 fail loud；页面不提示上限，超额报错即用户要求的交互）。
    if let Some(menu) = value.get("menu") {
        let label = menu.get("label").and_then(|v| v.as_str()).unwrap_or("");
        let prompt = menu.get("prompt").and_then(|v| v.as_str()).unwrap_or("");
        if label.trim().is_empty() || prompt.trim().is_empty() {
            return Err("[menu] 段的 label 与 prompt 均不能为空".to_string());
        }
        let disabled = load_plugin_config().disabled;
        let others = composed_session_manifests()
            .into_iter()
            .filter(|(other_id, m)| {
                other_id != id && !disabled.contains(other_id) && m.get("menu").is_some()
            })
            .count();
        if others + 1 > 5 {
            return Err(format!(
                "菜单形式插件最多启用 5 个（当前已启用 {others} 个）——请先停用或移除其它菜单插件"
            ));
        }
    }
    // 第四轮评审 P2（R4 生产实测）：[render].mount 白名单——修前 Rust 装
    // 校不查 mount，mount="none" 等值可装上而内核装载校验拒绝（types.ts
    // MOUNT_SOURCE_MATRIX），产出「可装不可用」半死件。仅 [pipeline] 无
    // [render] 的流水线件不受限。
    //
    // 第五轮评审 P2-4：镜像升级为**行集**（键 + 该挂载位接受的源类型），
    // 与 types.ts MOUNT_SOURCE_MATRIX 同源镜像，改动必须双侧同步——修前
    // 只对键集，「合法挂载位 + 非法配对」「有 [source]/[theme] 无 [render]」
    // 仍装得上、装载期才死（SKILL 承诺「非法组合安装即拒」兑现不了）。
    // 内核侧附加裁决一并镜像：无源挂载（app-theme/app-overlay）不得带源；
    // app-theme 必须带 [theme]；[theme] 必须配 app-theme。
    // v0.10.0：task 源（数据来自任务图）随现有任务实现清除，三个挂载位的
    // 合法源同步摘除——内核矩阵已无该源，留着会让 task 源件装得上、装载即死。
    const COMPOSED_MOUNT_SOURCES: &[(&str, &[&str])] = &[
        ("block-renderer", &["code-block", "block-type"]),
        ("rail-widget", &["messages", "turns", "stream-state"]),
        ("dock-panel", &["messages", "turns", "stream-state"]),
        ("sidebar-panel", &["messages", "turns", "stream-state"]),
        ("menu", &["messages", "turns", "stream-state"]),
        ("composer-trailing", &["messages", "turns", "stream-state"]),
        ("event-hook", &["signal"]),
        ("tool-output", &["tool-result"]),
        ("app-theme", &[]),
        ("app-overlay", &[]),
    ];
    // 渲染臂完整性：声明了 [source]/[theme] 而无 [render]——内核装载按
    // 渲染臂校验（mount undefined 拒绝），安装期同拒。
    if value.get("render").is_none()
        && (value.get("source").is_some() || value.get("theme").is_some())
    {
        return Err(
            "[source]/[theme] 声明须配 [render] 段（挂载与源配对见 jishu-plugin-authoring SKILL 配对矩阵）"
                .to_string(),
        );
    }
    if let Some(render) = value.get("render") {
        let mount = match render.get("mount").and_then(|v| v.as_str()) {
            Some(m) => m,
            None => return Err(
                "[render] 段必须声明 mount（源×挂载配对见 jishu-plugin-authoring SKILL 配对矩阵）"
                    .to_string(),
            ),
        };
        let allowed_sources = match COMPOSED_MOUNT_SOURCES.iter().find(|(m, _)| *m == mount) {
            Some((_, srcs)) => *srcs,
            None => {
                let values: Vec<&str> = COMPOSED_MOUNT_SOURCES.iter().map(|(m, _)| *m).collect();
                return Err(format!(
                    "[render] mount 无效：{mount:?}（合法：{}——与内核装载配对矩阵同集）",
                    values.join("/")
                ));
            }
        };
        let source_type = value
            .get("source")
            .and_then(|s| s.get("type"))
            .and_then(|v| v.as_str());
        let sourceless = allowed_sources.is_empty();
        if sourceless {
            if let Some(st) = source_type {
                return Err(format!(
                    "[render] mount {mount} 为无源挂载，不接受数据面源 {st:?}"
                ));
            }
            if mount == "app-theme" && value.get("theme").is_none() {
                return Err("[render] app-theme 挂载须声明 [theme] 段".to_string());
            }
        } else if source_type.is_none() {
            return Err(format!(
                "[source] 段缺失（mount {mount} 需数据面源——源×挂载配对见 SKILL 矩阵）"
            ));
        }
        if let Some(st) = source_type {
            if !sourceless && !allowed_sources.contains(&st) {
                return Err(format!(
                    "[render] mount {mount} 不接受源类型 {st}（合法：{}）",
                    allowed_sources.join("/")
                ));
            }
        }
        if value.get("theme").is_some() && mount != "app-theme" {
            return Err("[theme] 主题声明须配 [render] mount = \"app-theme\"".to_string());
        }
    }
    // 6c：[[agent-tool]] 名全局唯一（agent 工具名撞名会让 agent 无从
    // 分辨——安装/保存期拒绝，与既有插件 id 冲突检查同纪律）。
    let tool_names: Vec<String> = value
        .get("agent-tool")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|t| t.get("name").and_then(|n| n.as_str()).map(String::from))
                .collect()
        })
        .unwrap_or_default();
    if !tool_names.is_empty() {
        ensure_agent_tool_names_free(id, &tool_names)?;
    }
    // code-block 语言接管冲突守卫——用户插件之间的
    // 语言集不得相交（先装先得，装第二个时 fail loud 指认接管者）；与内置
    // 组合件相交 = 遮蔽（用户>内置），不受此限。只对启用集校验（对方已
    // 禁用则不占语言位，禁用/移除对方即可化解冲突）。
    let source_type = value
        .get("source")
        .and_then(|s| s.get("type"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if source_type == "code-block" {
        let languages: Vec<String> = value
            .get("source")
            .and_then(|s| s.get("languages"))
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|l| l.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        if !languages.is_empty() {
            let disabled = load_plugin_config().disabled;
            for (other_id, other) in composed_session_manifests() {
                if other_id == id || is_builtin_composed(&other_id) || disabled.contains(&other_id)
                {
                    continue;
                }
                let other_langs: Vec<String> = other
                    .get("source")
                    .and_then(|s| s.get("languages"))
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|l| l.as_str().map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                if let Some(hit) = languages.iter().find(|l| other_langs.contains(l)) {
                    return Err(format!(
                        "语言接管冲突：语言「{hit}」已由插件 {other_id} 接管——请改语言集，或先禁用/移除对方（用户插件之间不允许同语言并存；遮蔽内置渲染不受限）"
                    ));
                }
            }
        }
    }
    // 需求4 D4-8（2026-11-21）：[[adapt]] 段形态校验——插件↔扩展 M:N 关系
    // 声明（每条：extension 非空、可选 tools 字符串数组）。装校 fail loud
    // 防脏关系进登记簿（rebuild 全量重算的源头）。
    if let Some(adapt) = value.get("adapt") {
        let Some(arr) = adapt.as_array() else {
            return Err("[[adapt]] 须为数组段（每条声明一个被适配的扩展）".to_string());
        };
        for item in arr {
            let ext = item.get("extension").and_then(|v| v.as_str()).unwrap_or("");
            if ext.trim().is_empty() {
                return Err(
                    "[[adapt]] 每条须声明非空 extension（如 \"npm:pi-smart-fetch\"，不带版本）"
                        .to_string(),
                );
            }
            if let Some(tools) = item.get("tools") {
                let ok = tools.as_array().is_some_and(|t| {
                    t.iter()
                        .all(|x| x.as_str().is_some_and(|s| !s.trim().is_empty()))
                });
                if !ok {
                    return Err(
                        "[[adapt]] tools 须为非空字符串数组（省略 = 适配整个扩展）".to_string()
                    );
                }
            }
        }
    }
    Ok(())
}

/// 需求4 D4-8：全量组合件的 [[adapt]] 声明（extensions.db 关系表重建的
/// 真源输入）。返回 (plugin_id, [(extension, tools)])——tools None=整扩展。
pub fn adapt_declarations() -> Vec<(String, Vec<(String, Option<Vec<String>>)>)> {
    let mut out = Vec::new();
    for (id, manifest) in composed_session_manifests() {
        let Some(arr) = manifest.get("adapt").and_then(|v| v.as_array()) else {
            continue;
        };
        let mut sections = Vec::new();
        for item in arr {
            let Some(ext) = item.get("extension").and_then(|v| v.as_str()) else {
                continue;
            };
            let tools = item.get("tools").and_then(|v| v.as_array()).map(|t| {
                t.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect::<Vec<_>>()
            });
            sections.push((ext.to_string(), tools));
        }
        if !sections.is_empty() {
            out.push((id, sections));
        }
    }
    out
}

/// 用户组合清单保存（需求13 C3 向导落点）：校验可解析 + id 一致 + 非内置 +
/// 三段守卫（见 [`validate_composed_guards`]），原子写
/// ~/.jishu-hub/plugins/<id>/plugin.toml。
pub fn save_composed_manifest(id: &str, toml: &str) -> Result<(), String> {
    if id.trim().is_empty() || !id.starts_with("session.") {
        return Err("组合插件 id 须以 session. 开头".to_string());
    }
    reject_builtin_session_id_collision(id)?;
    // v0.9.7 需求3 C3.2：覆盖拒绝仅对 curated required 内置件保留；
    // 非必需内置件（如午夜蓝主题）允许被用户另存覆盖（市场可还原）。
    if is_builtin_composed(id) && market::is_required_plugin(id) {
        return Err(format!("内置组合插件 {id} 不可覆盖（可另存新 id）"));
    }
    let value: toml::Value = toml.parse().map_err(|e| format!("TOML 解析失败: {e}"))?;
    let decl_id = value
        .get("plugin")
        .and_then(|p| p.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if decl_id != id {
        return Err(format!("清单 id ({decl_id:?}) 与目标 id ({id:?}) 不一致"));
    }
    // v0.9.7 第三轮评审修复：组合家族 [plugin].form 白名单校验——与 A 家族
    // fail loud 同口径（修前拼错值如 "dockpanel" 静默落盘，展示侧走推导
    // 永不命中形态筛选，用户以为筛选坏了）。旧三值随全集放行（保存兼容）。
    if let Some(form) = value
        .get("plugin")
        .and_then(|p| p.get("form"))
        .and_then(|v| v.as_str())
    {
        if !crate::agent::manifest::schema::PLUGIN_FORM_VALUES.contains(&form) {
            return Err(format!(
                "plugin.form 无效：{form:?}（合法：{}；旧值 session/sidebar/floating 仅保存兼容，新插件请用挂载位形态）",
                crate::agent::manifest::schema::PLUGIN_FORM_VALUES[..12].join("/")
            ));
        }
    }
    validate_composed_guards(id, &value)?;
    let dir = composed_plugins_root().join(id);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    crate::util::atomic_write(&dir.join("plugin.toml"), toml.as_bytes())
        .map_err(|e| format!("写入清单失败: {e}"))
}

/// 删除用户组合插件；目录整体移除（启停记录随 plugins.json 清理由既有
/// rebuild 语义覆盖）。
/// v0.9.7 需求3 C3.2：守卫放宽——curated required 内置件拒绝删除（默认
/// 安装集不可拆）；**非必需内置件允许删除**（= 还原未部署态，市场恢复
/// 「安装」），并 forget 启停记录。
pub fn delete_composed_plugin(id: &str) -> Result<(), String> {
    if is_builtin_composed(id) && market::is_required_plugin(id) {
        return Err(format!(
            "内置组合插件 {id} 为系统内置，不可删除（可在市场查看）"
        ));
    }
    let dir = composed_plugins_root().join(id);
    if !dir.join("plugin.toml").is_file() {
        return Err(format!("组合插件 {id} 不存在"));
    }
    // 删目录只走 safe_delete（根 = 组合插件根；去向回收站）
    crate::safe_delete::remove_under(
        &dir,
        &[composed_plugins_root()],
        crate::safe_delete::DeleteOrigin::user("删除组合插件"),
    )?;
    forget_plugin_disabled(id);
    Ok(())
}

// ── 声明驱动阶段流水线（v0.9.3 需求13 C4-slice2） ──────────────────────────
// 模板展开与前端 capabilities/pipeline/contracts.ts 的 STAGE_TEMPLATES/
// resolveStages 同义（两处小而稳定，改模板时同步）。
// v0.9.7 需求2 砍除#8：内置 phase.* 阶段模板随三阶段概念退役——引用即报错
//（存量 pipeline 插件的自定义 prompt 段不受影响）。

/// manifest 阶段声明展开 → 阶段数组（运行时统一形状）。
pub fn resolve_pipeline_stages(
    manifest: &serde_json::Value,
) -> Result<Vec<serde_json::Value>, String> {
    let stages = manifest
        .get("pipeline")
        .and_then(|p| p.get("stages"))
        .and_then(|s| s.as_array())
        .ok_or("清单缺少 [pipeline].stages（非 pipeline 型插件）")?;
    if stages.is_empty() {
        return Err("[pipeline] 至少需要一个阶段".into());
    }
    let mut out = Vec::with_capacity(stages.len());
    for (index, stage) in stages.iter().enumerate() {
        if let Some(key) = stage.get("template").and_then(|v| v.as_str()) {
            return Err(format!(
                "阶段 {} 引用了已退役的阶段模板 {key}（v0.9.7 任务模式去阶段化）——请改为自定义 prompt 段",
                index + 1
            ));
        }
        let key = stage
            .get("key")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| format!("stage-{}", index + 1));
        let name = stage
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| format!("阶段 {}", index + 1));
        let prompt = stage
            .get("prompt")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let pick_list = |field: &str| -> Option<Vec<serde_json::Value>> {
            stage
                .get(field)
                .and_then(|v| v.as_array())
                .filter(|values| !values.is_empty())
                .map(|values| values.clone())
        };
        let stage_json = serde_json::json!({
            "key": key,
            "name": name,
            "prompt": prompt,
            "skills": pick_list("skills").unwrap_or_default(),
            "tools": pick_list("tools").unwrap_or_default(),
            "gate": stage
                .get("gate")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| "none".into()),
            "outputs": pick_list("outputs").unwrap_or_default(),
        });
        out.push(stage_json);
    }
    Ok(out)
}

/// 按插件 id 取展开后的流水线（经 hub_invoke 的 `composed_plugin_pipeline`
/// 命令消费——pi 扩展按插件 id 同步取阶段声明）。
pub fn composed_pipeline_by_id(id: &str) -> Result<serde_json::Value, String> {
    let manifest = composed_session_manifests()
        .into_iter()
        .find(|(mid, _)| mid == id)
        .map(|(_, value)| value)
        .ok_or_else(|| format!("组合插件不存在: {id}"))?;
    let name = manifest
        .get("plugin")
        .and_then(|p| p.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or(id)
        .to_string();
    let stages = resolve_pipeline_stages(&manifest)?;
    Ok(serde_json::json!({ "pluginId": id, "name": name, "stages": stages }))
}

/// 组合式插件的描述符（plugin_list 合并；启停沿 plugins.json 统一禁用集合）。
pub fn composed_session_plugin_specs(disabled: &HashSet<String>) -> Vec<PluginDescriptor> {
    composed_session_manifests()
        .into_iter()
        .map(|(id, manifest)| {
            let plugin_sec = manifest.get("plugin");
            let get_str = |key: &str| {
                plugin_sec
                    .and_then(|p| p.get(key))
                    .and_then(|v| v.as_str())
                    .map(String::from)
            };
            PluginDescriptor {
                display_name: get_str("name").unwrap_or_else(|| id.clone()),
                description: get_str("description"),
                id: id.clone(),
                kind: PluginKind::Session,
                // 需求14 M4（B9）：版本透出 [plugin].version 声明值——此前恒为
                // hub 版本（CARGO_PKG_VERSION），用户件「看版本」是假数据；
                // 未声明为 None（卡片 tooltip 不再显示误导版本）。
                version: get_str("version"),
                // 需求14 M4：source_path = 插件目录（详情「打开所在位置」与
                // 源码视图寻址；此前 None，目录信息无处可看）。
                source_path: Some(
                    composed_plugins_root()
                        .join(&id)
                        .to_string_lossy()
                        .to_string(),
                ),
                core: false,
                enabled: !disabled.contains(&id),
                has_mcp: false,
                has_panel: false,
                has_skill: false,
                has_pi_extension: false,
                panel: None,
                system: is_builtin_composed(&id),
                // icon 透传 [plugin].icon——此前
                // 硬编码空串，新插件在管理面/能力中心一律回退同一图标。
                icon: get_str("icon").unwrap_or_default(),
                // 需求14 M4（G9 连带修复）：composed 此前恒 false——前端
                // 卸载按钮的 `plugin.composed` 分支是死代码（用户组合件在
                // GUI 一直删不了，只能 CLI）。置 true 后走 composed_plugin_
                // delete（内置守卫不变）。
                composed: true,
                // 1d：声明 [[pipeline.stages]] 的组合式插件归「流水线」分类
                //（video-maker 等编排形态；pipeline+render 共存型同样以流水线
                // 为主导形态分派）。
                has_pipeline: manifest.get("pipeline").is_some(),
                // 需求14 M4（G10 分类显式化）：显式声明优先于前端推断链。
                category: get_str("category"),
                // v0.9.7 需求3：组合家族 [plugin].form 形态声明（与 A 家族
                // [info].form 同语义；未声明前端按挂载位推导）。
                form: get_str("form"),
                i18n: None,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::manifest::env_test_lock;

    fn lock_env() -> std::sync::MutexGuard<'static, ()> {
        env_test_lock().lock().unwrap_or_else(|e| e.into_inner())
    }

    /// v0.10.1 需求1 C-3「同装去重」：装 / 另存时拦住和内置会话插件重名的 id——
    /// 同名的自制件装了也会被内置的挡住，在装的那一下就说清楚。
    /// 随包的组合件（和内置 TS 清单同 id 是既有设计）和普通 id 不受影响。
    #[test]
    fn builtin_session_id_collision_is_rejected_at_install_time() {
        let err = reject_builtin_session_id_collision("session.turn-cost")
            .expect_err("和内置的回合花销重名，装的时候要拦住");
        assert!(err.contains("重名"), "要说清是重名：{err}");
        assert!(err.contains("session.turn-cost"), "要指明是哪个 id：{err}");
        assert!(err.contains("换一个 id"), "要告诉怎么办：{err}");
        reject_builtin_session_id_collision("session.context-ring").expect_err("别的内置件同样拦");
        reject_builtin_session_id_collision("session.mermaid-render")
            .expect("随包的组合件和内置 TS 清单同 id 是既有设计，不拦");
        reject_builtin_session_id_collision("session.turn-cost-demo").expect("普通 id 不拦");
    }

    /// v0.10.1 需求1 C-3「同装去重」不能伤到自己人：随包的每一个组合件都要照交给前端。
    /// 它们的描述符由组合清单承载、启停登记在内置 TS 清单上，两边同 id 是既有设计，不是「同装」。
    ///（第一版的去重没留这个口子，session.mermaid-render 被滤掉了。）
    #[test]
    fn every_bundled_composed_plugin_is_still_handed_to_the_frontend() {
        let mut ids: Vec<&str> = BUILTIN_COMPOSED_MANIFESTS
            .iter()
            .map(|(id, _)| *id)
            .collect();
        ids.extend(BUILTIN_THEME_PLUGINS.iter().map(|(id, _, _)| *id));
        assert!(ids.len() >= 8, "随包组合件的数量级不对：{}", ids.len());
        for id in ids {
            let kept = super::super::composed_manifests_for_frontend(vec![(
                id.to_string(),
                serde_json::json!({}),
            )]);
            assert_eq!(kept.len(), 1, "随包的组合件 {id} 被去重滤掉了");
        }
    }

    fn code_block_toml(id: &str, languages: &[&str]) -> String {
        let langs = languages
            .iter()
            .map(|l| format!("\"{l}\""))
            .collect::<Vec<_>>()
            .join(", ");
        format!(
            r#"[plugin]
id = "{id}"
name = "{id}"
kind = "session-composed"

[source]
type = "code-block"
languages = [{langs}]

[render]
component = "@file:component.js"
mount = "block-renderer"
"#
        )
    }

    /// v0.10.0：已退役内置组合件（任务看板）的物化残留——启动部署时整目录
    /// 回收；同目录下的用户插件不受影响；必需内置件照常物化；重复执行无副作用。
    #[test]
    fn ensure_retires_materialized_task_board_residue() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let root = composed_plugins_root();
        let retired = root.join("session.task-board");
        std::fs::create_dir_all(&retired).unwrap();
        std::fs::write(
            retired.join("plugin.toml"),
            "[plugin]\nid = \"session.task-board\"\n",
        )
        .unwrap();
        save_composed_manifest(
            "session.user-keep",
            &code_block_toml("session.user-keep", &["k1"]),
        )
        .unwrap();

        ensure_builtin_composed_manifests();

        assert!(!retired.exists(), "退役内置件的物化目录未被回收");
        assert!(
            root.join("session.user-keep").is_dir(),
            "用户插件不得被误删"
        );
        assert!(
            root.join("session.mermaid-render")
                .join("plugin.toml")
                .is_file(),
            "必需内置件应照常物化"
        );
        ensure_builtin_composed_manifests();
        assert!(!retired.exists());
        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// v0.10.0 守卫：内置组合清单不得再声明 task 源（数据来自已清除的任务
    /// 图）与阶段模板（已退役，阶段一律显式声明）——task 源件没有后端数据
    /// 可喂，模板件在 Rust 侧本就被 resolve_pipeline_stages 拒绝。
    #[test]
    fn builtin_composed_manifests_carry_no_task_source_or_retired_template() {
        for (id, toml_src) in BUILTIN_COMPOSED_MANIFESTS {
            let value: toml::Value = toml_src.parse().unwrap();
            let source_type = value
                .get("source")
                .and_then(|s| s.get("type"))
                .and_then(|t| t.as_str());
            assert_ne!(source_type, Some("task"), "{id} 仍声明 task 源");
            let stages = value
                .get("pipeline")
                .and_then(|p| p.get("stages"))
                .and_then(|s| s.as_array())
                .map(|s| s.as_slice())
                .unwrap_or(&[]);
            for (index, stage) in stages.iter().enumerate() {
                assert!(
                    stage.get("template").is_none(),
                    "{id} 阶段 {} 仍引用已退役的阶段模板",
                    index + 1
                );
            }
            if !stages.is_empty() {
                resolve_pipeline_stages(&serde_json::to_value(&value).unwrap())
                    .unwrap_or_else(|e| panic!("{id} 流水线须可展开: {e}"));
            }
        }
    }

    /// 用户插件之间同语言互斥（fail loud 指认先装者）；
    /// 与内置组合件相交 = 遮蔽，不受限；对方已禁用则不占语言位。
    #[test]
    fn save_composed_manifest_language_conflict_guard() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());

        // 先装 A（echarts）→ 成功。
        save_composed_manifest(
            "session.a-charts",
            &code_block_toml("session.a-charts", &["echarts"]),
        )
        .expect("first install ok");

        // B 同语言 → 拒绝并指认 A。
        let err = save_composed_manifest(
            "session.b-charts",
            &code_block_toml("session.b-charts", &["echarts", "chart"]),
        )
        .expect_err("overlap must be rejected");
        assert!(err.contains("语言接管冲突"), "got: {err}");
        assert!(err.contains("session.a-charts"), "got: {err}");

        // B 改不相交语言 → 成功。
        save_composed_manifest(
            "session.b-charts",
            &code_block_toml("session.b-charts", &["chart"]),
        )
        .expect("disjoint languages ok");

        // 与内置组合件（mermaid）相交 = 遮蔽，允许。
        std::fs::create_dir_all(composed_plugins_root().join("session.mermaid-render")).unwrap();
        std::fs::write(
            composed_plugins_root()
                .join("session.mermaid-render")
                .join("plugin.toml"),
            code_block_toml("session.mermaid-render", &["mermaid", "mmd"])
                .replace("@file:component.js", "render.mermaid"),
        )
        .unwrap();
        save_composed_manifest(
            "session.my-mermaid",
            &code_block_toml("session.my-mermaid", &["mermaid"]),
        )
        .expect("shadowing builtin must be allowed");

        // 对方禁用后不占语言位：禁用 a-charts，c-charts 用 echarts → 成功。
        let mut cfg = load_plugin_config();
        cfg.disabled.push("session.a-charts".to_string());
        save_plugin_config(&cfg).unwrap();
        save_composed_manifest(
            "session.c-charts",
            &code_block_toml("session.c-charts", &["echarts"]),
        )
        .expect("disabled holder frees the language");

        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// 第三轮评审修复：组合家族 [plugin].form 白名单——拼错值 fail loud，
    /// 旧三值（保存兼容）与十类挂载位新值（含 menu）放行。
    #[test]
    fn save_composed_manifest_form_whitelist() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());

        let base = r#"[plugin]
id = "session.form-check"
name = "form 白名单"
kind = "session-composed"

[source]
type = "messages"

[render]
component = "render.list"
mount = "sidebar-panel"
"#;
        let with_form = |f: &str| {
            base.replacen(
                "kind = \"session-composed\"",
                &format!(
                    "kind = \"session-composed\"
form = \"{f}\""
                ),
                1,
            )
        };
        for ok in ["dock-panel", "sidebar-panel", "session", "theme", "none"] {
            save_composed_manifest("session.form-check", &with_form(ok))
                .unwrap_or_else(|e| panic!("合法 form {ok} 被拒: {e}"));
        }
        let err = save_composed_manifest("session.form-check", &with_form("dockpanel"))
            .expect_err("拼错 form 必须拒绝");
        assert!(err.contains("plugin.form 无效"), "got: {err}");

        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// 第四轮评审 P2（R4 生产实测）：[render].mount 白名单——装/存链与
    /// 内核装载矩阵（types.ts MOUNT_SOURCE_MATRIX）同集；修前 mount="none"
    /// 可装上而内核装载拒绝，产出「可装不可用」半死件。
    #[test]
    fn mount_whitelist_rejects_invalid_values() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let with_mount = |m: &str| {
            r#"[plugin]
id = "session.mount-check"
name = "挂载校验"
kind = "session-composed"
[source]
type = "messages"
[render]
component = "render.list"
mount = "sidebar-panel"
"#
            .replacen("sidebar-panel", m, 1)
        };
        // 合法挂载位放行（含二十轮 menu——menu×messages 配对合法）。
        for ok in ["dock-panel", "menu"] {
            save_composed_manifest("session.mount-check", &with_mount(ok))
                .unwrap_or_else(|e| panic!("合法 mount {ok} 被拒: {e}"));
        }
        // 旧值/拼错拒绝：none 是 form 兜底词汇不是挂载位，混写即拦。
        for bad in ["none", "session", "floating"] {
            let err = save_composed_manifest("session.mount-check", &with_mount(bad))
                .expect_err("非法 mount 必须拒绝");
            assert!(err.contains("mount 无效"), "got: {err}");
        }
        // [render] 缺 mount 拒绝（与内核装载校验口径一致）。
        let no_mount = r#"[plugin]
id = "session.mount-check"
name = "挂载校验"
kind = "session-composed"
[source]
type = "messages"
[render]
component = "render.list"
"#;
        let err = save_composed_manifest("session.mount-check", no_mount)
            .expect_err("[render] 缺 mount 必须拒绝");
        assert!(err.contains("必须声明 mount"), "got: {err}");

        // 第五轮评审 P2-4：配对镜像与渲染臂完整性——「可装不可用」的
        // 其余通道（合法键 + 非法配对 / 声明源无渲染段 / 无源挂载带源 /
        // app-theme 缺主题段 / 主题段配非 app-theme）全部安装期拒绝。
        let with_pair = |mount: &str, source: &str| {
            format!(
                r#"[plugin]
id = "session.mount-check"
name = "挂载校验"
kind = "session-composed"
[source]
type = "{source}"
[render]
component = "render.list"
mount = "{mount}"
"#
            )
        };
        // event-hook 只吃 signal——messages 配对拒绝。
        let err =
            save_composed_manifest("session.mount-check", &with_pair("event-hook", "messages"))
                .expect_err("非法配对必须拒绝");
        assert!(err.contains("不接受源类型"), "got: {err}");
        // 数据面挂载缺 [source] 拒绝。
        let no_source = r#"[plugin]
id = "session.mount-check"
name = "挂载校验"
kind = "session-composed"
[render]
component = "render.list"
mount = "dock-panel"
"#;
        let err = save_composed_manifest("session.mount-check", no_source)
            .expect_err("数据面挂载缺源必须拒绝");
        assert!(err.contains("[source] 段缺失"), "got: {err}");
        // 有 [source] 无 [render] 拒绝（内核按渲染臂校验 mount，装上即死件）。
        let src_only = r#"[plugin]
id = "session.mount-check"
name = "挂载校验"
kind = "session-composed"
[source]
type = "messages"
"#;
        let err = save_composed_manifest("session.mount-check", src_only)
            .expect_err("裸 [source] 必须拒绝");
        assert!(err.contains("须配 [render]"), "got: {err}");
        // 无源挂载 app-overlay 不吃数据面源；app-theme 缺 [theme] 拒绝。
        let err =
            save_composed_manifest("session.mount-check", &with_pair("app-overlay", "messages"))
                .expect_err("app-overlay 带源必须拒绝");
        assert!(err.contains("无源挂载"), "got: {err}");
        let themeless = r#"[plugin]
id = "session.mount-check"
name = "挂载校验"
kind = "session-composed"
[render]
mount = "app-theme"
"#;
        let err = save_composed_manifest("session.mount-check", themeless)
            .expect_err("app-theme 缺主题段必须拒绝");
        assert!(err.contains("须声明 [theme]"), "got: {err}");
        // [theme] 配非 app-theme 挂载拒绝。
        let theme_mismatch = r#"[plugin]
id = "session.mount-check"
name = "挂载校验"
kind = "session-composed"
[source]
type = "messages"
[render]
component = "render.list"
mount = "dock-panel"
[theme]
css = "@file:theme.css"
"#;
        let err = save_composed_manifest("session.mount-check", theme_mismatch)
            .expect_err("[theme] 配非 app-theme 必须拒绝");
        assert!(err.contains("app-theme"), "got: {err}");
        // 反例放行：app-overlay 无源挂载（不带源不带主题）合法。
        let overlay_ok = r#"[plugin]
id = "session.mount-check"
name = "挂载校验"
kind = "session-composed"
[render]
component = "render.list"
mount = "app-overlay"
"#;
        save_composed_manifest("session.mount-check", overlay_ok)
            .unwrap_or_else(|e| panic!("app-overlay 无源挂载被误拒: {e}"));

        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// v0.9.7 第三轮评审修复 P1-2：启用链语言互斥——装 A（默认禁用不占
    /// 语言位）→ 装 B（同语言，A 未启用故放行）→ 启用 A → 启用 B 应拒
    /// （fail loud 指认 A）；禁用 A 释放语言位后 B 可启用。
    #[test]
    fn enable_rejects_language_conflict() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());

        // 直接落盘 + 显式禁用，模拟 add-hybrid 安装语义（装完即默认禁用，
        // 绕过 save 链守卫——它对启用集校验，B 落盘时 A 未启用不会提前拦，
        // 正是要测的启用窗口）。不显式禁用则配置口径视为已启用，守卫在
        // 装 B 那一刻就该拦（那是安装期语义，不是本用例的启用窗口）。
        for id in ["session.a-charts", "session.b-charts"] {
            let dir = composed_plugins_root().join(id);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("plugin.toml"), code_block_toml(id, &["echarts"])).unwrap();
            super::set_plugin_enabled(id, false).unwrap();
        }
        // 启用 A → 成功（首占语言位）。
        super::set_plugin_enabled("session.a-charts", true).expect("enable A ok");
        // 启用 B（同语言 echarts）→ 拒绝并指认 A。
        let err = super::set_plugin_enabled("session.b-charts", true)
            .expect_err("enable conflict must be rejected");
        assert!(
            err.contains("session.a-charts"),
            "should name the first holder, got: {err}"
        );
        // 禁用 A 释放语言位 → 启用 B 成功。
        super::set_plugin_enabled("session.a-charts", false).unwrap();
        super::set_plugin_enabled("session.b-charts", true).expect("freed after disable");

        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// 遮蔽链后端半边：组合清单排序 = 用户件在前
    ///（按 id）、内置组合件殿后——前端 matchBlockRenderer 首命中语义下
    /// 用户件由此遮蔽同语言内置渲染。
    #[test]
    fn composed_manifests_user_before_builtin_ordering() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());

        for (id, component) in [
            ("session.mermaid-render", "render.mermaid"),
            ("session.a-user", "@file:component.js"),
            ("session.z-user", "@file:component.js"),
        ] {
            let dir = composed_plugins_root().join(id);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(
                dir.join("plugin.toml"),
                code_block_toml(id, &["x"]).replace("@file:component.js", component),
            )
            .unwrap();
        }

        let order: Vec<String> = composed_session_manifests()
            .into_iter()
            .map(|(id, _)| id)
            .collect();
        assert_eq!(
            order,
            vec![
                "session.a-user".to_string(),
                "session.z-user".to_string(),
                "session.mermaid-render".to_string(),
            ],
            "用户件须排在内置组合件之前（同组内按 id）"
        );

        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// 确认卡资产清单（浅层、排除清单/标记）+
    /// 语言接管摘要。
    #[test]
    fn pending_confirm_extras_assets_and_takeover() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("session.echarts-render");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("plugin.toml"),
            code_block_toml("session.echarts-render", &["echarts", "chart"]),
        )
        .unwrap();
        std::fs::write(dir.join("component.js"), "JishuPlugin.register(...)").unwrap();
        std::fs::write(dir.join("echarts.min.js"), "fake-lib-bytes").unwrap();
        std::fs::write(dir.join(".pending-confirm"), "{}").unwrap();

        let manifest: toml::Value =
            code_block_toml("session.echarts-render", &["echarts", "chart"])
                .parse()
                .unwrap();
        let (assets, takeover) = pending_confirm_extras(&dir, &manifest);
        let names: Vec<&str> = assets.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(names, vec!["component.js", "echarts.min.js"]);
        assert!(assets.iter().all(|a| a.sha8.len() == 8 && a.size > 0));
        assert_eq!(
            takeover.as_deref(),
            Some("将接管 echarts, chart 语言代码块渲染")
        );

        // 非渲染接管型（messages 面板）→ 无接管摘要。
        let panel = r#"[plugin]
id = "session.panel"
name = "p"
kind = "session-composed"
[source]
type = "messages"
[render]
component = "render.list"
mount = "dock-panel"
"#;
        let (_, takeover_none) =
            pending_confirm_extras(&dir, &panel.parse::<toml::Value>().unwrap());
        assert!(takeover_none.is_none());
    }
}

/// 需求14 M4：plugin_read_file（G9 源码视图 IPC）——双落点寻址、浅层白名单
/// 与越界拒绝；CLI edit --field 定点编辑（R9）。
#[cfg(test)]
mod read_and_edit_tests {
    use super::*;

    fn lock_env() -> std::sync::MutexGuard<'static, ()> {
        crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    #[test]
    fn plugin_read_file_dual_location_and_traversal_guard() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        // 目录形态组合件：plugins/<id>/plugin.toml + component.js。
        save_composed_manifest(
            "session.read-hy",
            &format!(
                "[plugin]\nid = \"session.read-hy\"\nname = \"r\"\nkind = \"session-composed\"\n[source]\ntype = \"messages\"\n[render]\ncomponent = \"@file:component.js\"\nmount = \"dock-panel\"\n{}", 
                ""
            ),
        )
        .unwrap();
        let dir = composed_plugins_root().join("session.read-hy");
        std::fs::write(dir.join("component.js"), "JishuPlugin.register(...)\n").unwrap();
        // 单文件形态：agents/<id>.toml（虚拟名 plugin.toml）。
        std::fs::create_dir_all(crate::agent::manifest::manifest_dir()).unwrap();
        std::fs::write(
            crate::agent::manifest::manifest_dir().join("read-tool.toml"),
            "schema = 1\nkind = \"tool\"\n[info]\nid = \"read-tool\"\ndisplay_name = \"rt\"\n[tool]\nusage = \"x\"\ndescription = \"d\"\n",
        )
        .unwrap();

        let toml = crate::commands::plugins::plugin_read_file(
            "session.read-hy".to_string(),
            "plugin.toml".to_string(),
        )
        .expect("dir-form toml");
        assert!(toml.content.contains("session-composed"));
        assert!(toml.path.ends_with("plugin.toml"));

        let js = crate::commands::plugins::plugin_read_file(
            "session.read-hy".to_string(),
            "component.js".to_string(),
        )
        .expect("dir-form js");
        assert!(js.content.contains("JishuPlugin.register"));

        let single = crate::commands::plugins::plugin_read_file(
            "read-tool".to_string(),
            "plugin.toml".to_string(),
        )
        .expect("single-form virtual name");
        assert!(single.path.ends_with("read-tool.toml"));

        // 越界/非法名拒绝：路径分隔、父目录段、点开头、不存在的单文件形态名。
        for bad in ["../x.toml", "sub/a.js", ".pending-confirm", "a/b"] {
            let err = crate::commands::plugins::plugin_read_file(
                "session.read-hy".to_string(),
                bad.to_string(),
            )
            .expect_err(bad);
            assert!(
                err.contains("非法文件名") || err.contains("文件不存在"),
                "{bad}: {err}"
            );
        }
        let err = crate::commands::plugins::plugin_read_file(
            "read-tool".to_string(),
            "component.js".to_string(),
        )
        .expect_err("single-form rejects non-manifest");
        assert!(err.contains("文件不存在"));

        std::env::remove_var("JISHU_HUB_HOME");
    }
}

/// 需求14 M2：[theme].css 的 @file: 存在性检查进 _file_error 链。
#[cfg(test)]
mod theme_tests {
    use super::*;

    fn lock_env() -> std::sync::MutexGuard<'static, ()> {
        crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    #[test]
    fn theme_css_missing_yields_file_error() {
        let _guard = lock_env();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        save_composed_manifest(
            "session.theme-missing",
            r#"[plugin]
id = "session.theme-missing"
name = "t"
kind = "session-composed"
[theme]
css = "@file:theme.css"
base = "dark"
[render]
mount = "app-theme"
"#,
        )
        .unwrap();
        // 未落 theme.css → _file_error 注入（前端装载期拒绝并提示文件名）。
        let (_, manifest) = composed_session_manifests()
            .into_iter()
            .find(|(id, _)| id == "session.theme-missing")
            .expect("manifest present");
        assert_eq!(
            manifest.get("_file_error").and_then(|v| v.as_str()),
            Some("代码文件不存在: theme.css")
        );
        // 落盘后消除。
        std::fs::write(
            composed_plugins_root()
                .join("session.theme-missing")
                .join("theme.css"),
            "[data-jishu-theme=\"session.theme-missing\"]{}",
        )
        .unwrap();
        let (_, manifest) = composed_session_manifests()
            .into_iter()
            .find(|(id, _)| id == "session.theme-missing")
            .expect("manifest present");
        assert!(manifest.get("_file_error").is_none());
        std::env::remove_var("JISHU_HUB_HOME");
    }
}
