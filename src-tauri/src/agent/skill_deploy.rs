//! Skill 分发服务（v0.9.0 需求20，对标 mcp_inject 的总控模式；v0.9.1
//! 需求9 扩展多 skill）。
//!
//! 启用插件的 skill 声明 → 渲染 SKILL.md 部署到各 agent 的 skill 目录
//!（claude-code `~/.claude/skills/`、jishu-self `<agent_dir>/skills/` 等），
//! 禁用/卸载/skill-resolver 关闭 → 回收。分发目标表驱动 + manifest 智能
//! 体声明的 [skills].dir。
//!
//! v0.9.1 需求9（对标 MCP 的发现式语义：agent → skill 解析器 → 目录里
//! 多个 skill → 按名调用）：
//! - 声明源扩为三种：`[skill]` 单数（存量，目录名 = 插件 id）、`[[skill]]`
//!   数组（一插件多 skill，目录名 `<pid>__<name>`）、目录形式源
//!   `plugins/<id>/skills/<name>/SKILL.md`（文件即权威，新增/更新即同步）；
//! - 归属/回收粒度从插件改为 skill 目录名（单数形态与旧记录零迁移兼容）。
//!
//! 归属保护：hub 分发过的 (agent, skill 目录名) 记录于
//! `~/.jishu-hub/skill-deploy.json`——回收只删记录内的目录，同名用户
//! 自建目录不碰（对标 MCP 条目同名保护）。幂等：内容一致跳过写。
//! 触发点：lib.rs 启动 + rebuild_registry（启停/卸载/编辑保存，与 mcp sync
//! 同钩子）。
//!
//! v0.10.3 需求22（确认90，归属登记只认机枢自己写的）：登记表升一版
//!（v2）每条带「谁写的」——`hub` = 分发时真写了的目录（首部署时目录还不
//! 存在、机枢建起来的），禁用 / 卸载照旧删；`preexisting` = 启用插件前
//! 就在的目录（含首见即同内容的手工副本），照旧同步内容、不回收不删
//!（宁可留旧副本，不删用户文件）。v1（纯 key 数组）读到即迁移：能对上
//! 「当前已装插件里目录形式源」的条目按 `preexisting` 处理（文件夹做成的
//! 技能插件，其副本多半是用户 / 同步脚本放的），其余保留 `hub`。
//!
//! v0.9.5 需求9（新者胜，废除母本单向镜像）：目录形式源的分发不再是
//! 「母本覆盖目标」——目标侧（agent/用户改了分发副本）较新时**回写母本**
//! 并传播到其余目标；目标侧独有文件按**方向判定**处置（追加裁决）：目标
//! 侧较新 → 收编入母本，母本较新（用户编辑插件删内容等）→ 视为旧版残留
//! 随母本删除，删除可传播。用户裁决：不允许旧母本静默吞掉任何一侧的新
//! 内容，要么新者胜、要么交用户裁决（GUI 冲突选择为后续演进，见
//! v0.9.5 需求9）。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

/// 分发目标（agent_id, skill 根目录）。四家全量（v0.9.0 需求20 第四轮：
/// codex `~/.codex/skills` / opencode `~/.config/opencode/skills` 均为
/// SKILL.md 标准目录——openai/codex#5291 与 opencode 官方文档确认），
/// 外加 manifest 智能体声明的 [skills].dir（`<dir>/<skill名>/SKILL.md`）。
pub fn skill_targets() -> Vec<(String, PathBuf)> {
    let mut targets = Vec::new();
    if let Ok(claude) = crate::config::claude_dir() {
        targets.push(("claude-code".to_string(), claude.join("skills")));
    }
    if let Some(home) = dirs::home_dir() {
        targets.push(("codex".to_string(), home.join(".codex").join("skills")));
        targets.push((
            "opencode".to_string(),
            home.join(".config").join("opencode").join("skills"),
        ));
    }
    if let Ok(agent_dir) = crate::agent::jishu_self::paths::agent_dir() {
        targets.push(("jishu-self".to_string(), agent_dir.join("skills")));
    }
    targets.extend(manifest_skill_targets());
    targets
}

/// manifest 智能体声明的 skill 根目录（纯投影，测试可注入）。
pub fn manifest_skill_targets_from(
    manifests: &[super::manifest::schema::AgentManifestFile],
) -> Vec<(String, PathBuf)> {
    manifests
        .iter()
        .filter(|m| m.skills.is_some())
        .filter_map(|m| {
            let dir = m.skills.as_ref()?;
            (!dir.dir.trim().is_empty()).then(|| {
                (
                    m.info.id.clone(),
                    super::manifest::schema::expand_tilde(&dir.dir),
                )
            })
        })
        .collect()
}

fn manifest_skill_targets() -> Vec<(String, PathBuf)> {
    let (agents, _tools, _errors) = super::manifest::load_manifests(&[]);
    let files: Vec<_> = agents.into_iter().map(|(f, _)| f).collect();
    manifest_skill_targets_from(&files)
}

/// SKILL.md 渲染（Agent Skills 规范：frontmatter name+description + 正文）。
/// skill 名 = 插件 id（分发目录名即命名空间，对标 MCP 的 <plugin_id>__<tool>）。
pub fn render_skill_md(id: &str, description: &str, body: &str) -> String {
    format!("---\nname: {id}\ndescription: {description}\n---\n\n{body}\n")
}

/// 归属记录 key：`<agent_id>:<plugin_id>`。
/// 多 skill / 目录源声明的部署目录名：`<pid>__<name>`；skill 名与插件 id
/// 相同时直接用 skill 名（`x__x` 重复无信息量——单 skill 插件目录名 = id
/// 的既有语义自然对齐）。frontmatter name 保持声明原值不变。回填还原
///（plugin_get 的 strip_prefix unwrap_or 兜底）与此规则互逆。
pub fn skill_dir_name(pid: &str, name: &str) -> String {
    if name == pid {
        pid.to_string()
    } else {
        format!("{pid}__{name}")
    }
}

fn own_key(agent_id: &str, plugin_id: &str) -> String {
    format!("{agent_id}:{plugin_id}")
}

/// 回收路径里登记的技能目录名能不能信（走查修复 O1）：目录名来自归属登记
/// 文件的 key，登记文件损坏 / 被改过的话可能带着 `..`、分隔符、盘符——join
/// 之前拦一道，不过就只清记录不删目录（宁可留一个孤记录，不把别的目录整棵
/// 删掉）。真实目录名由 [`skill_dir_name`] 拼出（`<pid>__<name>`，name 来自
/// SKILL.md frontmatter、可以是中文），所以**不限字符集**，只拒能让 join
/// 跳出 root 或指到别处的东西：分隔符、冒号（盘符）、`.` / `..` 段。
fn is_safe_skill_dir_name(name: &str) -> bool {
    !name.is_empty()
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains(':')
        && name != "."
        && name != ".."
}

fn deploy_registry_path() -> PathBuf {
    super::manifest::hub_home().join("skill-deploy.json")
}

/// 这条归属记录是谁写的（v0.10.3 需求22 确认90）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DeployWho {
    /// 机枢分发时真写了的目录（首部署时目录不存在、机枢建起来的）：回收可删。
    Hub,
    /// 启用插件前就在的目录（含首见即同内容的手工副本）：照旧同步内容，
    /// 禁用 / 卸载不删（宁可留旧副本，不删用户文件）。
    Preexisting,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct DeployRegistryEntry {
    key: String,
    who: DeployWho,
}

#[derive(Debug, Default, serde::Serialize, serde::Deserialize)]
struct DeployRegistryFile {
    version: u32,
    entries: Vec<DeployRegistryEntry>,
}

/// 读归属登记表（key → 谁写的）。v1（纯 key 数组，v0.9.0~v0.10.2 形态）
/// 读到即迁移：能对上当前已装插件里目录形式源的条目按 `preexisting` 处理
///（文件夹做成的技能插件），其余保留 `hub`；迁移后立即回写 v2 文件。
/// 迁移是升版、不可逆（老程序打不开 v2）——动手前按版本惯例提醒备份。
fn load_deploy_registry() -> HashMap<String, DeployWho> {
    let Ok(content) = std::fs::read_to_string(deploy_registry_path()) else {
        return HashMap::new();
    };
    if let Ok(file) = serde_json::from_str::<DeployRegistryFile>(&content) {
        return file
            .entries
            .into_iter()
            .filter(|e| !e.key.is_empty())
            .map(|e| (e.key, e.who))
            .collect();
    }
    let Ok(keys) = serde_json::from_str::<Vec<String>>(&content) else {
        log::warn!("[skill-deploy] invalid skill-deploy.json, ignoring");
        return HashMap::new();
    };
    let folder_form = folder_form_skill_dir_names();
    let mut migrated: HashMap<String, DeployWho> = HashMap::new();
    let mut preexisting = 0usize;
    for key in keys {
        if key.is_empty() || migrated.contains_key(&key) {
            continue;
        }
        let skill_dir = key.split_once(':').map(|(_, d)| d).unwrap_or("");
        let who = if folder_form.contains(skill_dir) {
            preexisting += 1;
            DeployWho::Preexisting
        } else {
            DeployWho::Hub
        };
        migrated.insert(key, who);
    }
    log::info!(
        "[skill-deploy] 归属登记表升版 v1→v2：{} 条（目录形式源按「启用前就在」{} 条，不回收；其余记 hub）",
        migrated.len(),
        preexisting
    );
    save_deploy_registry(&migrated);
    migrated
}

fn save_deploy_registry(set: &HashMap<String, DeployWho>) {
    let path = deploy_registry_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut entries: Vec<DeployRegistryEntry> = set
        .iter()
        .map(|(key, who)| DeployRegistryEntry {
            key: key.clone(),
            who: *who,
        })
        .collect();
    entries.sort_by(|a, b| a.key.cmp(&b.key));
    let file = DeployRegistryFile {
        version: 2,
        entries,
    };
    if let Ok(content) = serde_json::to_string_pretty(&file) {
        if let Err(e) = crate::util::atomic_write(&path, content.as_bytes()) {
            log::warn!("[skill-deploy] cannot save skill-deploy.json: {e}");
        }
    }
}

/// 当前已装插件（含停用的）里目录形式源的 skill 部署目录名集合——v1→v2
/// 迁移时认定「文件夹做成的技能插件」的边界（开工核查定稿，见批次 02）：
/// 能对上目录形式源 = 文件夹做成的（副本多半是用户 / 同步脚本放的，按
/// 「启用前就在」处理）；对不上的（toml 内联源、内置源）保留 hub——那些
/// 内容确实是机枢渲染写出的；插件已卸载的残留条目保持 hub，其目录早已
/// 被当时的回收清掉，失联自洁路径会清记录。
pub(crate) fn folder_form_skill_dir_names() -> HashSet<String> {
    let disabled: HashSet<String> = crate::agent::plugin::load_plugin_config()
        .disabled
        .into_iter()
        .collect();
    let mut out = HashSet::new();
    for plugin in crate::agent::tool_plugin::load_tool_plugins(&disabled) {
        let pid = plugin.id().to_string();
        if let Some(root) = plugin
            .source_path
            .parent()
            .filter(|p| p.file_name().is_some_and(|n| n == pid.as_str()))
        {
            for entry in dir_source_skills(root, &pid) {
                out.insert(entry.dir_name);
            }
        }
    }
    out
}

/// 启用插件的 skill 声明展开（v0.9.1 需求9 多形态）：`dir_name` = 部署
/// 目录名（单数 [skill] = 插件 id；[[skill]] 数组与目录源 =
/// `<plugin_id>__<name>`，对标 MCP 工具命名）；`content` = 完整 SKILL.md
/// 内容（toml 源经 render_skill_md 渲染，目录源文件即权威原文）。
/// v0.9.4 需求3：目录源附带 `source_dir`——分发侧同步整个 skill 目录
///（references/scripts 等附属文件一并落地，v0.9.5 需求9 改双向新者胜），
/// 不再只写 SKILL.md 单文件。
#[derive(Debug, Clone)]
pub struct SkillDeclEntry {
    pub dir_name: String,
    pub description: String,
    pub content: String,
    /// 目录形式源的 skill 目录（None = toml 内联/内置源，单文件分发）。
    pub source_dir: Option<PathBuf>,
    /// 需求4 F1（v0.9.8）：内置源的**伴生文件**（文件名 → 内容）——与
    /// SKILL.md 同目录部署（如 jishu-plugin-authoring 的 API.md/挂载位
    /// 文档）。取证教训：SKILL.md 指引「同目录 API.md 唯一权威」而部署
    /// 链只拷单文件 → 伴生文件断链，agent 被迫绕路（会话 01a1fbd8）。
    /// 内容一致跳过（同 SKILL.md 语义）；文件清单只增不删（回收按目录）。
    pub extra_files: Vec<(String, String)>,
}

/// 目录形式源：`plugins/<id>/skills/<name>/SKILL.md`——自带 frontmatter，
/// 部署原文照抄。新增 skill = 加子目录，更新 skill = 改文件（任一侧，含
/// agent 目录里的分发副本——v0.9.5 需求9 新者胜），rebuild（启动/启停/
/// 编辑保存）时自动同步——对标 MCP 的动态发现语义。
/// SKILL.md frontmatter 的 description 解析（单源权威）：普通标量取值剥
/// 双/单引号；块标量（`|`/`|-`/`>`/`>-`）取后续更深缩进行**空格折叠**为
/// 单行——描述供技能卡展示与注入文本消费，单行散文是目标形态。块内空行
/// 视为内容结束（YAML 段落语义的实用近似）。skillhub manifest 生成与本
/// 目录源展开两链共用（评审 P2：双实现口径漂移合一）。
pub(crate) fn frontmatter_description(content: &str) -> String {
    let lines: Vec<&str> = content
        .lines()
        .skip_while(|l| !l.starts_with("---"))
        .skip(1)
        .take_while(|l| !l.starts_with("---"))
        .collect();
    let idx = lines
        .iter()
        .position(|l| l.trim_start().starts_with("description:"));
    let Some(i) = idx else {
        return String::new();
    };
    let key_indent = lines[i].len() - lines[i].trim_start().len();
    let raw = lines[i]
        .splitn(2, "description:")
        .nth(1)
        .unwrap_or("")
        .trim();
    if !matches!(raw, "|" | "|-" | ">" | ">-") {
        return raw.trim_matches('"').trim_matches('\'').to_string();
    }
    // 块标量：收集后续比键行缩进更深的非空行，空格折叠。
    lines[i + 1..]
        .iter()
        .take_while(|l| {
            let t = l.trim();
            !t.is_empty() && (l.len() - l.trim_start().len()) > key_indent
        })
        .map(|l| l.trim())
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) fn dir_source_skills(plugin_root: &Path, plugin_id: &str) -> Vec<SkillDeclEntry> {
    let skills_dir = plugin_root.join("skills");
    let Ok(entries) = std::fs::read_dir(&skills_dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path().join("SKILL.md");
        if !path.is_file() {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        // frontmatter description（status/提示展示用；缺失不阻断部署）。
        let description = frontmatter_description(&content);
        out.push(SkillDeclEntry {
            dir_name: skill_dir_name(plugin_id, &name),
            description,
            content,
            source_dir: Some(entry.path()),
            extra_files: Vec::new(),
        });
    }
    out.sort_by(|a, b| a.dir_name.cmp(&b.dir_name));
    out
}

/// 启用的 [skill] 声明（单/双形态）+ 目录形式源统一展开。
pub fn load_skill_decls() -> Vec<SkillDeclEntry> {
    let disabled: HashSet<String> = crate::agent::plugin::load_plugin_config()
        .disabled
        .into_iter()
        .collect();
    let mut out = Vec::new();
    for plugin in crate::agent::tool_plugin::load_tool_plugins(&disabled)
        .into_iter()
        .filter(|p| p.enabled)
    {
        let pid = plugin.id().to_string();
        if let Some(decl) = plugin.file.skill.as_ref() {
            for (name, description, body) in decl.entries() {
                let dir_name = name
                    .map(|n| skill_dir_name(&pid, n))
                    .unwrap_or_else(|| pid.clone());
                out.push(SkillDeclEntry {
                    dir_name,
                    description: description.to_string(),
                    content: render_skill_md(name.unwrap_or(&pid), description, body),
                    source_dir: None,
                    extra_files: Vec::new(),
                });
            }
        }
        // 目录源仅认目录形式插件（plugins/<id>/plugin.toml，根目录名 = id）。
        if let Some(root) = plugin
            .source_path
            .parent()
            .filter(|p| p.file_name().is_some_and(|n| n == pid.as_str()))
        {
            out.extend(dir_source_skills(root, &pid));
        }
    }
    out.extend(builtin_skill_decls());
    out
}

/// 内置常驻 skill：Jishu Hub 会话能力指南（v0.9.3 需求9）。
///
/// 背景：会话界面可原生渲染 ```mermaid / ```html 代码块、preview_html 可预览
/// HTML 交付文件、MCP 工具走 `插件id__` 前缀——这些能力 agent 此前无从知晓
/// （实测：用户点名要 mermaid 图，agent 仍写了内嵌 mermaid 的 HTML 文件走
/// preview_html）。改为 skill 形态渐进披露：系统提示词只占 name+description
/// 两行路由信息，agent 按需 read 全文，正文按「会话渲染 / 文件预览 / MCP /
/// skill」分节（用户要求的分层语义）。不走插件勾选——hub 内置能力常驻，
/// 但仍受 skill-resolver 总开关治理（关闭即随全量回收）。
pub fn builtin_skill_decls() -> Vec<SkillDeclEntry> {
    let content = include_str!("../../resources/skills/jishu-hub-capabilities/SKILL.md");
    let authoring = include_str!("../../resources/skills/jishu-plugin-authoring/SKILL.md");
    vec![
        SkillDeclEntry {
            dir_name: BUILTIN_CAPABILITY_SKILL_DIR.to_string(),
            description: BUILTIN_CAPABILITY_SKILL_DESC.to_string(),
            content: content.to_string(),
            source_dir: None,
            extra_files: Vec::new(),
        },
        // v0.9.5 需求1（原需求26）4a：插件创作四层指南（判断/模板/API/陷阱）
        //——「对话即创建」的路由层：agent 读后能产出正确形态的插件并经
        // CLI 安装（add 统一寻址 / validate / add-hybrid）。
        // 需求4 F1（v0.9.8）：伴生文件随包部署——API.md（能力参考唯一
        // 权威，SKILL.md:41 指引的同目录文件）+ hub-page-capabilities.md
        //（挂载位九类权威摘录）。此前部署链只拷 SKILL.md 单文件，伴生
        // 文件必然 ENOENT（取证：会话 01a1fbd8 agent 按指引读 API.md 断链）。
        SkillDeclEntry {
            dir_name: PLUGIN_AUTHORING_SKILL_DIR.to_string(),
            description: PLUGIN_AUTHORING_SKILL_DESC.to_string(),
            content: authoring.to_string(),
            source_dir: None,
            extra_files: vec![
                (
                    "API.md".to_string(),
                    include_str!("../../resources/skills/jishu-plugin-authoring/API.md")
                        .to_string(),
                ),
                (
                    "hub-page-capabilities.md".to_string(),
                    include_str!("../../resources/hub-page-capabilities.md").to_string(),
                ),
            ],
        },
    ]
}

/// 内置能力 skill 的目录名（= frontmatter name，部署与回收的归属粒度）。
pub const BUILTIN_CAPABILITY_SKILL_DIR: &str = "jishu-hub-capabilities";

/// 路由描述（与 SKILL.md frontmatter 的 description 保持一致；此处单点
/// 供测试校验两者同步）。
pub const BUILTIN_CAPABILITY_SKILL_DESC: &str = "在 Jishu Hub 会话中向用户呈现内容前必读——图表/流程图/框架/关系图直接输出 mermaid 代码块、网页/原型输出 html 代码块（会话界面原生渲染，无需生成文件）；HTML 交付文件预览用 preview_html 工具；MCP 工具与 skill 的调用指引。";

/// 插件创作 skill 目录名（v0.9.5 需求1（原需求26）4a）。
pub const PLUGIN_AUTHORING_SKILL_DIR: &str = "jishu-plugin-authoring";

/// 路由描述（与 SKILL.md frontmatter 同步；单点供测试校验）。
pub const PLUGIN_AUTHORING_SKILL_DESC: &str = "创建/安装 Jishu Hub 插件前必读——四层指南：①判断指南（用户想要什么 → 该造哪种插件：智能体工具/会话界面组合式/混合代码/流水线/自建智能体/MCP/Skill）；②六形态可复制模板（plugin.toml + component.js 完整示例）；③混合插件 component.js API 参考（JishuPlugin.register/h/useState/props 形状）；④陷阱与最佳实践。配套 CLI：plugins add（统一寻址）/ validate / add-hybrid。用户说\"加一个插件/让 AI 能 X/在会话里显示 X\"时按本指南产出并安装。";

#[derive(Debug, Default, serde::Serialize)]
pub struct SkillSyncReport {
    /// 逐项动作行（`claude-code/code-review: Deployed` 等），日志与 CLI status 用。
    pub actions: Vec<String>,
}

impl SkillSyncReport {
    fn push(&mut self, agent_id: &str, skill_dir: &str, action: &str) {
        self.actions
            .push(format!("{agent_id}/{skill_dir}: {action}"));
    }
}

/// 整目录双向同步（取代早期的母本单向镜像）：
/// 逐文件内容一致跳过；不一致时 **mtime 新者胜**——目标侧较新（agent/
/// 用户改了分发副本；同刻视为目标侧编辑，覆盖保时间戳的手工拷贝形态）
/// → 回写源并保留目标 mtime，同轮后续目标经源自然收敛；源侧较新 → 正常
/// 下发。目标侧独有文件按锚点方向判定（`anchor_target_newer`）：目标新
/// → 收编入源；母本新 → 随母本删除（删除传播）。返回 "Skipped" /
/// "Deployed" / "Adopted" / "Deployed+Adopted"。复制用 fs::copy（skill
/// 附件均为小文本/脚本）。
fn sync_skill_folder(src: &Path, dst: &Path) -> Result<&'static str, String> {
    std::fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    let mut deployed = false;
    let mut adopted = false;
    walk_merge(src, dst, "", &mut deployed, &mut adopted)?;
    let target_newer = anchor_target_newer(src, dst);
    resolve_extras(dst, src, target_newer, &mut deployed, &mut adopted)?;
    Ok(if deployed && adopted {
        "Deployed+Adopted"
    } else if adopted {
        "Adopted"
    } else if deployed {
        "Deployed"
    } else {
        "Skipped"
    })
}

/// 目标侧独有文件的方向判定锚点：SKILL.md 的 mtime 双侧比对（内容比对
/// 不参与——逐文件归 walk_merge）。目标锚点较新（含同刻，宁可收编不丢
/// 数据）→ 目标侧是保留版，独有文件收编；母本锚点较新（如用户编辑插件
/// 重写文件、删除了内容）→ 独有文件视为旧版残留，随母本删除。目标缺
/// 锚点（首部署/空目录）按母本新。已知边界：删除是唯一改动且未触碰任何
/// 留存文件时，锚点无法感知（删除不留时间戳）——编辑器保存须 touch
/// SKILL.md 或记删除墓碑（用户直接编辑插件文件不被同步覆盖的前提）。
fn anchor_target_newer(src: &Path, dst: &Path) -> bool {
    let s = src.join("SKILL.md");
    let d = dst.join("SKILL.md");
    let (Ok(sm), Ok(dm)) = (std::fs::metadata(&s), std::fs::metadata(&d)) else {
        // 目标缺锚点（首部署/空目录）按母本新；母本缺锚点属异常形态，
        // 保守按目标新（宁可收编不丢数据）。
        return std::fs::metadata(&d).is_ok();
    };
    mtime_secs_from(&dm) >= mtime_secs_from(&sm)
}

fn mtime_secs_from(m: &std::fs::Metadata) -> u64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// mtime 秒级截断——跨文件系统/拷贝工具的亚秒精度不可靠，同秒即视为
/// 同刻（目标侧胜）。
fn mtime_secs(path: &Path) -> u64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 拷贝并把 from 侧的 mtime 带到 to——回写/收编专用：若让 fs::copy 把
/// 源刷成当前时刻，同轮后续目标会误判「源更新」而错误覆盖（多目标顺序
/// 处理需收敛到全局最新，mtime 必须如实保留）。
fn copy_preserving_mtime(from: &Path, to: &Path) -> Result<(), String> {
    let mtime = std::fs::metadata(from)
        .and_then(|m| m.modified())
        .map(filetime::FileTime::from)
        .map_err(|e| e.to_string())?;
    std::fs::copy(from, to).map_err(|e| e.to_string())?;
    filetime::set_file_mtime(to, mtime).map_err(|e| e.to_string())
}

/// src 侧为准逐文件与 dst 比对：内容一致跳过；不一致 mtime 新者胜
/// （同刻目标胜）；dst 缺失 → 下发。
fn walk_merge(
    src: &Path,
    dst: &Path,
    prefix: &str,
    deployed: &mut bool,
    adopted: &mut bool,
) -> Result<(), String> {
    for entry in std::fs::read_dir(src).map_err(|e| e.to_string())?.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let rel = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        let s = entry.path();
        let d = dst.join(&name);
        if std::fs::metadata(&s).map(|m| m.is_dir()).unwrap_or(false) {
            std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
            walk_merge(&s, &d, &rel, deployed, adopted)?;
            continue;
        }
        let s_bytes = std::fs::read(&s).map_err(|e| format!("read {rel}: {e}"))?;
        match std::fs::read(&d) {
            Ok(d_bytes) if d_bytes == s_bytes => {}
            Ok(_) => {
                if mtime_secs(&d) >= mtime_secs(&s) {
                    copy_preserving_mtime(&d, &s).map_err(|e| format!("adopt {rel}: {e}"))?;
                    *adopted = true;
                    log::warn!("[skill-deploy] {rel}: 目标侧较新，已回写母本（新者胜）");
                } else {
                    if let Some(parent) = d.parent() {
                        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                    }
                    std::fs::copy(&s, &d).map_err(|e| format!("copy {rel}: {e}"))?;
                    *deployed = true;
                }
            }
            Err(_) => {
                if let Some(parent) = d.parent() {
                    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                std::fs::copy(&s, &d).map_err(|e| format!("copy {rel}: {e}"))?;
                *deployed = true;
            }
        }
    }
    Ok(())
}

/// dst 侧独有文件按方向处置（需求9 追加裁决：不能一律收编）：目标侧较
/// 新 → 收编入 src 并传播；母本较新（用户编辑插件删内容等）→ 视为旧版
/// 残留删除，让删除能随母本传播。空目录清理保留。
fn resolve_extras(
    dst: &Path,
    src: &Path,
    target_newer: bool,
    deployed: &mut bool,
    adopted: &mut bool,
) -> Result<(), String> {
    let Ok(entries) = std::fs::read_dir(dst) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let d = entry.path();
        let s = src.join(&name);
        if std::fs::metadata(&d).map(|m| m.is_dir()).unwrap_or(false) {
            resolve_extras(&d, &s, target_newer, deployed, adopted)?;
            if std::fs::read_dir(&d)
                .map_err(|e| e.to_string())?
                .next()
                .is_none()
            {
                let _ = std::fs::remove_dir(&d);
            }
        } else if !s.exists() {
            if target_newer {
                if let Some(parent) = s.parent() {
                    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                copy_preserving_mtime(&d, &s).map_err(|e| format!("adopt extra {name}: {e}"))?;
                *adopted = true;
                log::warn!("[skill-deploy] {name}: 目标侧较新，独有文件收编入母本");
            } else {
                std::fs::remove_file(&d).map_err(|e| format!("remove extra {name}: {e}"))?;
                *deployed = true;
                log::warn!(
                    "[skill-deploy] {name}: 母本较新，目标侧独有文件视为旧版残留，随母本删除"
                );
            }
        }
    }
    Ok(())
}

/// 同步入口（条件语义）：skill-resolver（系统插件，默认启用）开 → 分发启用
/// 清单并回收失联项；关 → 回收全部自家。`force` = 显式命令（CLI deploy），
/// 忽略门控强制分发（显式命令 = 显式意图，对标 mcp inject）。
pub fn sync_skill_deployments(force: bool) -> SkillSyncReport {
    let resolver_on = force || crate::agent::plugin::is_skill_resolver_enabled();
    let decls = if resolver_on {
        load_skill_decls()
    } else {
        Vec::new()
    };
    sync_with(decls, &skill_targets(), resolver_on)
}

/// 纯度足够的同步核心（测试注入 decls 与 targets；真实路径走文件系统，
/// 经 JISHU_HUB_HOME + 真实 home 的 tempdir 不隔离——tests 仅用临时 targets）。
/// v0.9.1 需求9：decl 以 skill 目录名为粒度（多 skill 插件按项管理）；
/// content 为最终 SKILL.md 全文（toml 源已渲染 / 目录源原文）。归属 key
/// `<agent>:<skill目录名>`——单数 [skill] 目录名 = 插件 id，与 v0.9.0 旧
/// 记录天然兼容，零迁移。
fn sync_with(
    decls: Vec<SkillDeclEntry>,
    targets: &[(String, PathBuf)],
    _resolver_on: bool,
) -> SkillSyncReport {
    let mut report = SkillSyncReport::default();
    let mut owned: HashMap<String, DeployWho> = load_deploy_registry();
    let decl_ids: HashSet<&str> = decls.iter().map(|d| d.dir_name.as_str()).collect();

    // 1. 分发/更新启用清单。
    for (agent_id, root) in targets {
        for decl in &decls {
            let dir = root.join(&decl.dir_name);
            // 需求22 确认90：这个目录是不是「启用插件前就在」的——同步
            // 写盘之前先看（机枢建过它的话登记表里早有记录，不在这里）。
            let dir_preexisting = dir.exists();
            // v0.9.5 需求9：目录形式源 → 整目录双向同步（新者胜：目标侧
            // 较新回写母本并传播；目标独有文件收编；内容全一致才 Skipped）。
            let action = match &decl.source_dir {
                Some(src) => match sync_skill_folder(src, &dir) {
                    Ok(a) => a,
                    Err(e) => {
                        report.push(agent_id, &decl.dir_name, &format!("Error: {e}"));
                        continue;
                    }
                },
                None => {
                    let target = dir.join("SKILL.md");
                    match std::fs::read_to_string(&target) {
                        Ok(existing) if existing == decl.content => "Skipped",
                        _ => {
                            let _ = std::fs::create_dir_all(&dir);
                            match crate::util::atomic_write(&target, decl.content.as_bytes()) {
                                Ok(()) => "Deployed",
                                Err(e) => {
                                    report.push(agent_id, &decl.dir_name, &format!("Error: {e}"));
                                    continue;
                                }
                            }
                        }
                    }
                }
            };
            // 需求4 F1（v0.9.8）：内置源伴生文件——与 SKILL.md 同目录、
            // 内容一致跳过（同款语义）；失败记 Error 行不阻断其余分发。
            if decl.source_dir.is_none() && !decl.extra_files.is_empty() {
                let _ = std::fs::create_dir_all(&dir);
                for (name, content) in &decl.extra_files {
                    let target = dir.join(name);
                    match std::fs::read_to_string(&target) {
                        Ok(existing) if existing == *content => {}
                        _ => {
                            if let Err(e) = crate::util::atomic_write(&target, content.as_bytes()) {
                                report.push(
                                    agent_id,
                                    &decl.dir_name,
                                    &format!("Error: {e} ({name})"),
                                );
                            }
                        }
                    }
                }
            }
            // 需求22 确认90：归属登记只认机枢自己写的——记录里没有时，
            // 目录不存在且这次真写了（Deployed*，目录不存在则必写）才记
            // hub；目录已在（首见即同内容的手工副本 / 启用前就在的副本）
            // 按「启用前就在」登记，禁用 / 卸载不删。已有记录（hub 或
            // preexisting）不随每次同步翻转。
            let key = own_key(agent_id, &decl.dir_name);
            let already_owned = owned.contains_key(&key);
            let report_action = match owned.get(&key) {
                Some(_) => action.to_string(),
                None => {
                    let who = if dir_preexisting {
                        DeployWho::Preexisting
                    } else {
                        DeployWho::Hub
                    };
                    owned.insert(key, who);
                    if who == DeployWho::Preexisting {
                        "Preexisting".to_string()
                    } else {
                        action.to_string()
                    }
                }
            };
            // 上报口径与老代码一致：非 Skipped 必报；已登记的 Skipped 也报
            //（幂等回归证据）；新登记 preexisting 报 Preexisting（非 Skipped 必报）。
            if report_action != "Skipped" || already_owned {
                report.push(agent_id, &decl.dir_name, &report_action);
            }
        }
    }

    // 2. 回收：归属记录内已不在启用清单的项（skill 目录名粒度）。需求22
    // 确认90：preexisting（启用前就在 / 文件夹做成的技能插件的老登记）不删
    // 目录、记录保留（技能卡「副本是你自己放的」的数据源；目录被用户自己
    // 删掉了才清记录）；只有 hub（机枢真写了的）照旧整目录删。
    let to_remove: Vec<(String, Option<DeployWho>)> = owned
        .iter()
        .filter(|(k, _)| match k.split_once(':') {
            Some((agent_id, skill_dir)) => {
                // 保留目标 agent 仍在表中且 skill 仍启用的项。
                !targets
                    .iter()
                    .any(|(a, _)| a.as_str() == agent_id && decl_ids.contains(skill_dir))
            }
            None => true, // 非法记录：清除
        })
        .map(|(k, who)| (k.clone(), Some(*who)))
        .collect();
    for (key, who) in to_remove {
        let Some((agent_id, skill_dir)) = key.split_once(':') else {
            owned.remove(&key); // 非法记录：仅清
            continue;
        };
        let Some((_, root)) = targets.iter().find(|(a, _)| a.as_str() == agent_id) else {
            owned.remove(&key); // 目标 agent 已不在表中：仅清记录
            continue;
        };
        // 走查修复 O1：登记的目录名先过一道防穿越校验——登记文件损坏 / 被改过
        // 时（key 里带 `..`、分隔符、盘符），只清记录不删目录，别把别的目录
        // 整棵删掉。
        if !is_safe_skill_dir_name(skill_dir) {
            log::warn!(
                "[skill-deploy] 归属记录的技能目录名不可信（{skill_dir:?}），只清记录不删目录"
            );
            owned.remove(&key);
            report.push(agent_id, skill_dir, "InvalidName");
            continue;
        }
        let dir = root.join(skill_dir);
        if who == Some(DeployWho::Preexisting) {
            if !dir.exists() {
                // 用户自己删了副本：记录失联，自洁清掉。
                owned.remove(&key);
            }
            continue; // 启用前就在的：不删目录、记录保留
        }
        if dir.exists() {
            let roots = [root.clone()];
            match crate::safe_delete::remove_under(
                &dir,
                &roots,
                crate::safe_delete::DeleteOrigin::system("技能分发同步"),
            ) {
                Ok(_) => report.push(agent_id, skill_dir, "Removed"),
                Err(e) => {
                    report.push(agent_id, skill_dir, &format!("Error: {e}"));
                    continue;
                }
            }
        }
        owned.remove(&key);
    }

    save_deploy_registry(&owned);
    if !report.actions.is_empty() {
        log::info!("[skill-deploy] {}", report.actions.join("; "));
    }
    report
}

/// 回收全部自家（CLI `skill remove` / resolver 关闭路径复用）。
pub fn remove_all_deployed() -> SkillSyncReport {
    sync_with(Vec::new(), &skill_targets(), false)
}

/// 「启用前就在」的副本分布（需求22 确认90 技能卡提示的数据源）：
/// `(skill 目录名, [agent id])`，agent 排序去重。前端按
/// `<pid>` / `<pid>__<name>` 前缀对号到插件卡。
pub(crate) fn preexisting_copies() -> Vec<(String, Vec<String>)> {
    let mut grouped: HashMap<String, Vec<String>> = HashMap::new();
    for (key, who) in load_deploy_registry() {
        if who != DeployWho::Preexisting {
            continue;
        }
        if let Some((agent_id, skill_dir)) = key.split_once(':') {
            grouped
                .entry(skill_dir.to_string())
                .or_default()
                .push(agent_id.to_string());
        }
    }
    let mut out: Vec<(String, Vec<String>)> = grouped
        .into_iter()
        .map(|(dir, mut agents)| {
            agents.sort();
            agents.dedup();
            (dir, agents)
        })
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::manifest::env_test_lock;

    /// 测试用固定时间基（未来时刻，保证显式抬高的 mtime 恒大于部署写入
    /// 产生的真实当前时刻——秒级同刻会走「目标胜」分支）。
    const MTIME_BASE: u64 = 1_800_000_000;

    /// 走查修复 O1：归属登记的目录名带穿越（`..`、分隔符）时，回收只清记录
    /// 不删目录——登记文件损坏 / 被改过时，别把别的目录整棵删掉。
    #[test]
    fn reclaim_rejects_unsafe_skill_dir_names_without_deleting() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let dst_root = tempfile::tempdir().unwrap();
        let skills = dst_root.path().join("skills");
        std::fs::create_dir_all(&skills).unwrap();
        // 「别的目录」：穿越术的猎物——`..` 跳到 dst_root、`../treasure` 指到它。
        let treasure = dst_root.path().join("treasure");
        std::fs::create_dir_all(&treasure).unwrap();
        std::fs::write(treasure.join("keep.txt"), "别删我").unwrap();
        // 预置归属登记（v2 形态）：两条 key 的目录名带穿越，模拟登记文件被改坏。
        let registry = tmp.path().join("skill-deploy.json");
        let file = serde_json::json!({
            "version": 2,
            "entries": [
                {"key": "test-agent:..", "who": "hub"},
                {"key": "test-agent:../treasure", "who": "hub"},
                {"key": "test-agent:C:\\evil", "who": "hub"}
            ]
        });
        std::fs::write(&registry, serde_json::to_string(&file).unwrap()).unwrap();

        let targets = vec![("test-agent".to_string(), skills.clone())];
        let report = sync_with(Vec::new(), &targets, false);

        // 三条坏记录都只清记录；目标树与「别的目录」原样。
        let after = load_deploy_registry();
        assert!(
            after.is_empty(),
            "不可信的目录名只清记录：{:?}",
            after.keys().collect::<Vec<_>>()
        );
        assert!(
            treasure.join("keep.txt").is_file(),
            "`..` 穿越不得删到别的目录"
        );
        assert!(skills.is_dir(), "技能根目录本身不得被动");
        assert_eq!(
            report
                .actions
                .iter()
                .filter(|a| a.contains("InvalidName"))
                .count(),
            3,
            "上报口径：{}",
            report.actions.join("; ")
        );
    }

    /// 走查修复 O1 防误伤对照：合法目录名（含中文——`skill_dir_name` 允许）
    /// 照旧整目录删、记录清掉；校验只拒穿越不拒字符。
    #[test]
    fn reclaim_still_removes_hub_owned_dirs_with_unicode_names() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let dst_root = tempfile::tempdir().unwrap();
        let skills = dst_root.path().join("skills");
        let dir = skills.join("p1__周报助手");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("SKILL.md"), "---\nname: 周报助手\n---\nbody").unwrap();
        let registry = tmp.path().join("skill-deploy.json");
        let file = serde_json::json!({
            "version": 2,
            "entries": [{"key": "test-agent:p1__周报助手", "who": "hub"}]
        });
        std::fs::write(&registry, serde_json::to_string(&file).unwrap()).unwrap();

        let targets = vec![("test-agent".to_string(), skills.clone())];
        let report = sync_with(Vec::new(), &targets, false);

        assert!(!dir.exists(), "hub 写的合法目录照常回收");
        assert!(load_deploy_registry().is_empty());
        assert!(
            report.actions.iter().any(|a| a.contains("Removed")),
            "{}",
            report.actions.join("; ")
        );
    }

    fn set_mtime(path: &Path, secs: u64) {
        filetime::set_file_mtime(path, filetime::FileTime::from_unix_time(secs as i64, 0)).unwrap();
    }

    /// 目录形式源整目录同步——首部署/增量跳过/更新传播/独有文件收编四态
    ///（v0.9.4 需求3 原为「镜像删除」，v0.9.5 需求9 改新者胜双向同步）。
    /// 附属文件（references/scripts）与 SKILL.md 一并落地。
    #[test]
    fn dir_source_folder_sync_full_lifecycle() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let src = tempfile::tempdir().unwrap();
        let skill = src.path().join("my-skill");
        std::fs::create_dir_all(skill.join("references")).unwrap();
        std::fs::create_dir_all(skill.join("scripts")).unwrap();
        std::fs::write(
            skill.join("SKILL.md"),
            "---
name: my-skill
description: d
---
body",
        )
        .unwrap();
        std::fs::write(skill.join("references/guide.md"), "guide-v1").unwrap();
        std::fs::write(skill.join("scripts/tool.mjs"), "tool-v1").unwrap();

        let dst_root = tempfile::tempdir().unwrap();
        let targets = vec![("test-agent".to_string(), dst_root.path().join("skills"))];
        let dst = dst_root.path().join("skills/p1__my-skill");

        let decl = SkillDeclEntry {
            dir_name: "p1__my-skill".to_string(),
            description: "d".to_string(),
            content: std::fs::read_to_string(skill.join("SKILL.md")).unwrap(),
            source_dir: Some(skill.clone()),
            extra_files: Vec::new(),
        };

        // 1. 首部署：SKILL.md + 附属文件全落地。
        let report = sync_with(vec![decl.clone()], &targets, true);
        assert!(report.actions.iter().any(|a| a.contains("Deployed")));
        assert_eq!(
            std::fs::read_to_string(dst.join("references/guide.md")).unwrap(),
            "guide-v1"
        );
        assert_eq!(
            std::fs::read_to_string(dst.join("scripts/tool.mjs")).unwrap(),
            "tool-v1"
        );
        assert!(dst.join("SKILL.md").is_file());

        // 2. 增量：无变化 → Skipped。
        let report = sync_with(vec![decl.clone()], &targets, true);
        assert!(report.actions.iter().any(|a| a.contains("Skipped")));
        assert!(!report.actions.iter().any(|a| a.contains("Deployed")));

        // 3. 更新传播：源侧改 references/guide.md + 新增 scripts/sub/deep.txt
        //（源侧显式抬高 mtime——部署写入的目标文件 mtime=当下，秒级同刻
        // 会落入「目标胜」分支）。
        std::fs::write(skill.join("references/guide.md"), "guide-v2").unwrap();
        set_mtime(&skill.join("references/guide.md"), MTIME_BASE + 10);
        std::fs::create_dir_all(skill.join("scripts/sub")).unwrap();
        std::fs::write(skill.join("scripts/sub/deep.txt"), "deep").unwrap();
        set_mtime(&skill.join("scripts/sub/deep.txt"), MTIME_BASE + 10);
        let report = sync_with(vec![decl.clone()], &targets, true);
        assert!(report.actions.iter().any(|a| a.contains("Deployed")));
        assert_eq!(
            std::fs::read_to_string(dst.join("references/guide.md")).unwrap(),
            "guide-v2"
        );
        assert_eq!(
            std::fs::read_to_string(dst.join("scripts/sub/deep.txt")).unwrap(),
            "deep"
        );

        // 4. v0.9.5 需求9：目标侧较新（部署刷新过目标锚点 mtime）→
        //    源侧删掉的文件不被镜像删除，改收编回源。
        std::fs::remove_file(skill.join("scripts/tool.mjs")).unwrap();
        let report = sync_with(vec![decl.clone()], &targets, true);
        assert!(report.actions.iter().any(|a| a.contains("Adopted")));
        assert!(
            dst.join("scripts/tool.mjs").exists(),
            "目标侧文件保留（不再镜像删除）"
        );
        assert!(skill.join("scripts/tool.mjs").exists(), "独有文件收编回源");
        assert!(dst.join("SKILL.md").is_file());

        // 5. 需求9 追加裁决：母本锚点较新（模拟未来用户编辑插件删内容
        //    ——编辑重写母本文件抬高 mtime）→ 目标侧独有文件视为旧版
        //    残留删除，删除随母本传播。
        std::fs::write(dst.join("references/leftover.md"), "stale").unwrap();
        set_mtime(&skill.join("SKILL.md"), MTIME_BASE + 300);
        let report = sync_with(vec![decl], &targets, true);
        assert!(report.actions.iter().any(|a| a.contains("Deployed")));
        assert!(
            !dst.join("references/leftover.md").exists(),
            "母本较新：独有文件随母本删除（删除可传播）"
        );
        assert!(dst.join("SKILL.md").is_file());

        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// v0.9.5 需求9（新者胜）：目标侧编辑（agent/用户改分发副本）→ 回写
    /// 母本并同轮传播其余目标；同刻不同内容（保时间戳手工拷贝形态）→
    /// 目标胜；全量一致后收敛 Skipped。事故场景回归：旧母本不再覆盖新编辑。
    #[test]
    fn target_edit_adopts_back_and_propagates() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let src = tempfile::tempdir().unwrap();
        let skill = src.path().join("s9");
        std::fs::create_dir_all(skill.join("references")).unwrap();
        std::fs::write(
            skill.join("SKILL.md"),
            "---\nname: s9\ndescription: d\n---\nv1",
        )
        .unwrap();
        std::fs::write(skill.join("references/guide.md"), "guide-v1").unwrap();
        set_mtime(&skill.join("SKILL.md"), MTIME_BASE);
        set_mtime(&skill.join("references/guide.md"), MTIME_BASE);

        let t1 = tempfile::tempdir().unwrap();
        let t2 = tempfile::tempdir().unwrap();
        let targets = vec![
            ("a1".to_string(), t1.path().join("skills")),
            ("a2".to_string(), t2.path().join("skills")),
        ];
        let decl = SkillDeclEntry {
            dir_name: "s9".to_string(),
            description: "d".to_string(),
            content: std::fs::read_to_string(skill.join("SKILL.md")).unwrap(),
            source_dir: Some(skill.clone()),
            extra_files: Vec::new(),
        };

        // 1. 首部署两目标。
        sync_with(vec![decl.clone()], &targets, true);
        let d1 = t1.path().join("skills/s9");
        let d2 = t2.path().join("skills/s9");
        assert!(d1.join("SKILL.md").is_file() && d2.join("SKILL.md").is_file());

        // 2. 目标侧编辑（较新）→ 回写母本 + 同轮传播另一目标。
        std::fs::write(d1.join("references/guide.md"), "guide-v2-by-target").unwrap();
        set_mtime(&d1.join("references/guide.md"), MTIME_BASE + 100);
        let report = sync_with(vec![decl.clone()], &targets, true);
        assert!(report.actions.iter().any(|a| a.contains("Adopted")));
        assert_eq!(
            std::fs::read_to_string(skill.join("references/guide.md")).unwrap(),
            "guide-v2-by-target",
            "目标侧较新回写母本（不再被旧母本覆盖）"
        );
        assert_eq!(
            std::fs::read_to_string(d2.join("references/guide.md")).unwrap(),
            "guide-v2-by-target",
            "同轮传播其余目标"
        );

        // 3. 同刻不同内容（保时间戳手工拷贝形态）→ 目标胜。
        std::fs::write(
            d2.join("SKILL.md"),
            "---\nname: s9\ndescription: d\n---\nv2-tie",
        )
        .unwrap();
        set_mtime(&d2.join("SKILL.md"), MTIME_BASE + 200);
        set_mtime(&skill.join("SKILL.md"), MTIME_BASE + 200);
        let report = sync_with(vec![decl.clone()], &targets, true);
        assert!(report.actions.iter().any(|a| a.contains("Adopted")));
        assert_eq!(
            std::fs::read_to_string(skill.join("SKILL.md")).unwrap(),
            "---\nname: s9\ndescription: d\n---\nv2-tie",
            "同刻目标胜（手工拷贝视为目标侧编辑）"
        );

        // 4. 收敛：第一轮把 v2-tie 补发到仍为 v1 的 a1（a1 在 a2 之前
        //    处理、未见到 a2 采纳的新内容），第二轮全量一致。
        sync_with(vec![decl.clone()], &targets, true);
        assert_eq!(
            std::fs::read_to_string(d1.join("SKILL.md")).unwrap(),
            "---\nname: s9\ndescription: d\n---\nv2-tie"
        );
        let report = sync_with(vec![decl], &targets, true);
        assert!(report.actions.iter().any(|a| a.contains("Skipped")));
        assert!(!report.actions.iter().any(|a| a.contains("Deployed")));
        assert!(!report.actions.iter().any(|a| a.contains("Error")));

        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// v0.9.4 需求3：回收粒度 = 整 skill 目录（含附属文件）——decl 失联后
    /// 目录级删除（既有行为回归确认，附件场景）。
    #[test]
    fn recycle_removes_folder_with_assets() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let src = tempfile::tempdir().unwrap();
        let skill = src.path().join("gone-skill");
        std::fs::create_dir_all(skill.join("references")).unwrap();
        std::fs::write(skill.join("SKILL.md"), "x").unwrap();
        std::fs::write(skill.join("references/a.md"), "a").unwrap();

        let dst_root = tempfile::tempdir().unwrap();
        let decl = SkillDeclEntry {
            dir_name: "p2__gone-skill".to_string(),
            description: String::new(),
            content: "x".to_string(),
            source_dir: Some(skill),
            extra_files: Vec::new(),
        };
        let targets = vec![("test-agent".to_string(), dst_root.path().join("skills"))];
        sync_with(vec![decl], &targets, true);
        assert!(dst_root
            .path()
            .join("skills/p2__gone-skill/references/a.md")
            .is_file());

        // 空清单 → 回收整个目录。
        sync_with(Vec::new(), &targets, true);
        assert!(!dst_root.path().join("skills/p2__gone-skill").exists());

        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// 修复回归（目录形式骨架校验缺口）：plugin.toml 剥离 [skill] 段的
    /// 骨架插件经 load_manifests 放行后，load_skill_decls 展开目录源
    /// decl——修复前插件加载失败 → decl 失联 → sync_with 回收已分发
    /// skill 目录（用户 skill “莫名消失”的真正机制）。
    #[test]
    fn bare_skeleton_plugin_expands_dir_source_decls() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());

        let plugin_root = tmp.path().join("plugins").join("pack9");
        let skill_dir = plugin_root.join("skills").join("demo");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: demo\ndescription: 描述\n---\n正文",
        )
        .unwrap();
        std::fs::write(
            plugin_root.join("plugin.toml"),
            "schema = 1\nkind = \"tool\"\n\n[info]\nid = \"pack9\"\ndisplay_name = \"Pack 9\"\n",
        )
        .unwrap();

        let decls = load_skill_decls();
        let entry = decls
            .iter()
            .find(|d| d.dir_name == "pack9__demo")
            .expect("skeleton dir-source plugin expands to decl");
        assert!(entry.content.contains("正文"));
        assert_eq!(entry.source_dir.as_deref(), Some(skill_dir.as_path()));

        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// skill 名与插件 id 相同时部署目录名去重（`x__x` 无意义，直接用
    /// skill 名）；并验证旧重复名目录经归属记录自动迁移（失联回收 +
    /// 新名分发），无需手工迁移。
    #[test]
    fn dir_name_dedupes_when_skill_name_equals_plugin_id() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        assert_eq!(skill_dir_name("vm", "setup"), "vm__setup");
        assert_eq!(skill_dir_name("vm", "vm"), "vm");

        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let src = tempfile::tempdir().unwrap();
        let skill = src.path().join("vm");
        std::fs::create_dir_all(&skill).unwrap();
        std::fs::write(
            skill.join("SKILL.md"),
            "---\nname: vm\ndescription: d\n---\nb",
        )
        .unwrap();
        let decl = SkillDeclEntry {
            dir_name: skill_dir_name("vm", "vm"),
            description: "d".to_string(),
            content: std::fs::read_to_string(skill.join("SKILL.md")).unwrap(),
            source_dir: Some(skill),
            extra_files: Vec::new(),
        };
        assert_eq!(decl.dir_name, "vm");

        let root = tempfile::tempdir().unwrap();
        let targets = vec![("test-agent".to_string(), root.path().join("skills"))];
        // 预置旧重复名目录 + 归属记录（存量用户环境形态；直接写 v1 纯 key
        // 数组——老程序落盘的就是这个形态）。
        let legacy = root.path().join("skills/vm__vm");
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join("SKILL.md"), "old").unwrap();
        std::fs::write(
            deploy_registry_path(),
            "[\"test-agent:vm__vm\",\"test-agent:other\"]",
        )
        .unwrap();

        sync_with(vec![decl], &targets, true);
        assert!(root.path().join("skills/vm/SKILL.md").is_file(), "新名分发");
        assert!(!legacy.exists(), "旧重复名目录失联回收（自动迁移）");
        let owned = load_deploy_registry();
        assert_eq!(owned.get("test-agent:vm"), Some(&DeployWho::Hub));
        assert!(!owned.contains_key("test-agent:vm__vm"));

        std::env::remove_var("JISHU_HUB_HOME");
    }

    #[test]
    fn render_skill_md_matches_spec() {
        let md = render_skill_md("code-review", "自查清单", "第一步：通读 diff。");
        assert!(md.starts_with("---\n"));
        assert!(md.contains("name: code-review"));
        assert!(md.contains("description: 自查清单"));
        assert!(md.contains("\n第一步：通读 diff。\n"));
    }

    #[test]
    fn own_key_roundtrip() {
        let k = own_key("jishu-self", "my-skill");
        assert_eq!(k, "jishu-self:my-skill");
        assert_eq!(k.split_once(':'), Some(("jishu-self", "my-skill")));
    }

    /// 内置能力 skill 的内容自洽断言。v0.9.8 评审修复轮 R2：断言不依赖换行符
    /// ——内嵌资源随工作区换行符走（仓库没有 .gitattributes，Windows 上
    /// autocrlf 检出即 CRLF，全新克隆上原断言 `starts_with("---\n")` 必红）。
    /// 比较前把 CRLF 归一成 LF；守的东西不变：frontmatter 与常量同步（description
    /// 是系统提示词里的路由层）、分层核心内容在位。
    fn assert_builtin_capability_skill_content(raw: &str) {
        let content = raw.replace("\r\n", "\n");
        assert!(content.starts_with("---\n"));
        assert!(content.contains(&format!("name: {BUILTIN_CAPABILITY_SKILL_DIR}\n")));
        assert!(content.contains(&format!("description: {BUILTIN_CAPABILITY_SKILL_DESC}")));
        // 分层核心内容在位：mermaid 默认通道 + preview_html 反向指引 + MCP 前缀规则。
        assert!(content.contains("```mermaid"));
        assert!(content.contains("不适用：纯图表展示"));
        assert!(content.contains("插件id__"));
    }

    /// v0.9.3 需求9：内置能力 skill——内容自洽（frontmatter 与常量同步、
    /// 含分层决策表与 preview_html 反向指引）、随清单分发且幂等。
    #[test]
    fn builtin_capability_skill_content_and_deploy() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let root = tempfile::tempdir().unwrap();
        let targets = vec![("test-agent".to_string(), root.path().join("skills"))];

        let decls = builtin_skill_decls();
        assert_eq!(decls.len(), 2); // capabilities + plugin-authoring（4a）
        let content = &decls[0].content;

        assert_builtin_capability_skill_content(content);
        // 换行符无关：同一份内容换成 CRLF 也必须通过（模拟 autocrlf 检出）。
        let as_crlf = content.replace("\r\n", "\n").replace('\n', "\r\n");
        assert_builtin_capability_skill_content(&as_crlf);

        // 部署 + 幂等（内容一致 → Skipped）。
        let report = sync_with(decls.clone(), &targets, true);
        assert!(report.actions.iter().any(|a| a.contains(&format!(
            "test-agent/{BUILTIN_CAPABILITY_SKILL_DIR}: Deployed"
        ))));
        let deployed = std::fs::read_to_string(
            root.path()
                .join("skills")
                .join(BUILTIN_CAPABILITY_SKILL_DIR)
                .join("SKILL.md"),
        )
        .unwrap();
        assert_eq!(deployed, *content);
        let report = sync_with(decls, &targets, true);
        assert!(report.actions.iter().any(|a| a.contains(&format!(
            "test-agent/{BUILTIN_CAPABILITY_SKILL_DIR}: Skipped"
        ))));

        std::env::remove_var("JISHU_HUB_HOME");
    }

    #[test]
    fn sync_deploys_skips_and_removes() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let root = tempfile::tempdir().unwrap();
        let targets = vec![("test-agent".to_string(), root.path().join("skills"))];
        let decl = |dir: &str, content: &str| SkillDeclEntry {
            dir_name: dir.to_string(),
            description: String::new(),
            content: content.to_string(),
            source_dir: None,
            extra_files: Vec::new(),
        };

        // 1) 首次分发 → Deployed + 归属记录。
        let report = sync_with(vec![decl("s1", "content-v1")], &targets, true);
        assert!(report
            .actions
            .iter()
            .any(|a| a.contains("test-agent/s1: Deployed")));
        let md = std::fs::read_to_string(root.path().join("skills/s1/SKILL.md")).unwrap();
        assert_eq!(md, "content-v1");
        assert_eq!(
            load_deploy_registry().get("test-agent:s1"),
            Some(&DeployWho::Hub),
            "首部署目录不存在、机枢真写了：记 hub"
        );

        // 2) 内容一致 → Skipped。
        let report = sync_with(vec![decl("s1", "content-v1")], &targets, true);
        assert!(report
            .actions
            .iter()
            .any(|a| a.contains("test-agent/s1: Skipped")));

        // 3) 内容变化 → 覆盖更新。
        let report = sync_with(vec![decl("s1", "content-v2")], &targets, true);
        assert!(report.actions.iter().any(|a| a.contains("Deployed")));
        assert_eq!(
            std::fs::read_to_string(root.path().join("skills/s1/SKILL.md")).unwrap(),
            "content-v2"
        );

        // 4) 同名用户自建目录（不在归属记录）→ 不被回收。
        let user_dir = root.path().join("skills/my-skill");
        std::fs::create_dir_all(&user_dir).unwrap();
        std::fs::write(user_dir.join("SKILL.md"), "user own").unwrap();
        let report = sync_with(Vec::new(), &targets, false); // 清空清单 = 回收自家
        assert!(report
            .actions
            .iter()
            .any(|a| a.contains("test-agent/s1: Removed")));
        assert!(user_dir.exists(), "用户自建同名目录不受影响");
        assert!(load_deploy_registry().is_empty());

        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// v0.9.1 需求9：多 skill 插件按 `<pid>__<name>` 部署，回收按 skill
    /// 目录名粒度（删一个不牵连同插件其他 skill）。
    #[test]
    fn multi_skill_deploys_and_recycles_per_skill() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let root = tempfile::tempdir().unwrap();
        let targets = vec![("test-agent".to_string(), root.path().join("skills"))];
        let decl = |dir: &str, content: &str| SkillDeclEntry {
            dir_name: dir.to_string(),
            description: String::new(),
            content: content.to_string(),
            source_dir: None,
            extra_files: Vec::new(),
        };

        let report = sync_with(
            vec![decl("p1__a", "a-content"), decl("p1__b", "b-content")],
            &targets,
            true,
        );
        assert!(report
            .actions
            .iter()
            .any(|a| a.contains("test-agent/p1__a: Deployed")));
        assert!(root.path().join("skills/p1__a/SKILL.md").is_file());
        assert!(root.path().join("skills/p1__b/SKILL.md").is_file());

        // 清单仅剩 p1__b → 只回收 p1__a。
        let report = sync_with(vec![decl("p1__b", "b-content")], &targets, true);
        assert!(report
            .actions
            .iter()
            .any(|a| a.contains("test-agent/p1__a: Removed")));
        assert!(!root.path().join("skills/p1__a").exists());
        assert!(root.path().join("skills/p1__b/SKILL.md").is_file());

        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// v0.9.1 需求9：目录形式源 `plugins/<id>/skills/<name>/SKILL.md`
    /// 文件即权威（原文部署，frontmatter description 供 status 展示）。
    #[test]
    fn dir_source_skills_read_verbatim() {
        let root = tempfile::tempdir().unwrap();
        let foo = root.path().join("skills").join("foo");
        std::fs::create_dir_all(&foo).unwrap();
        std::fs::write(
            foo.join("SKILL.md"),
            "---\nname: foo\ndescription: 目录源示例\n---\n\n正文。\n",
        )
        .unwrap();
        // 非 SKILL.md 子目录与缺文件子目录被忽略。
        std::fs::create_dir_all(root.path().join("skills").join("empty")).unwrap();

        let decls = dir_source_skills(root.path(), "p1");
        assert_eq!(decls.len(), 1);
        assert_eq!(decls[0].dir_name, "p1__foo");
        assert_eq!(decls[0].description, "目录源示例");
        assert!(decls[0].content.starts_with("---\nname: foo\n"));
    }

    /// 评审 P2-15：SKILL.md frontmatter 的 YAML 块标量 description（`|-`）
    /// 取后续缩进行空格折叠（单源 frontmatter_description——skillhub 与目录
    /// 源两链共用；此前把记号「|-」当值显示在技能卡上）。
    #[test]
    fn dir_source_skills_block_scalar_description() {
        let root = tempfile::tempdir().unwrap();
        let foo = root.path().join("skills").join("foo");
        std::fs::create_dir_all(&foo).unwrap();
        std::fs::write(
            foo.join("SKILL.md"),
            "---\nname: foo\ndescription: |-\n  第一行说明。\n  第二行说明。\nversion: \"1.0\"\n---\n\n正文。\n",
        )
        .unwrap();
        let decls = dir_source_skills(root.path(), "p1");
        assert_eq!(decls.len(), 1);
        assert_eq!(decls[0].description, "第一行说明。 第二行说明。");
    }

    /// 单源解析补充形态：引号值剥除 / 折叠块（>）与字面块（|）同折叠 /
    /// 块内空行终止收集。
    #[test]
    fn frontmatter_description_edge_shapes() {
        use super::frontmatter_description;
        assert_eq!(
            frontmatter_description("---\nname: a\ndescription: \"引号说明\"\n---\n"),
            "引号说明"
        );
        assert_eq!(
            frontmatter_description("---\nname: b\ndescription: >\n  甲\n  乙\n---\n"),
            "甲 乙"
        );
        // 块内空行后缩进内容不并入（段落近似）。
        assert_eq!(
            frontmatter_description("---\nname: c\ndescription: |-\n  首段\n\n  次段\n---\n"),
            "首段"
        );
        assert_eq!(frontmatter_description("---\nname: d\n---\n"), "");
    }

    #[test]
    fn manifest_skill_targets_projection() {
        // v0.9.0 需求20 第四轮：manifest 智能体 [skills].dir → 分发目标投影。
        use crate::agent::manifest::schema as ms;
        let mk = |id: &str, dir: Option<&str>| ms::AgentManifestFile {
            schema: 1,
            kind: Default::default(),
            info: ms::InfoSection {
                id: id.to_string(),
                display_name: id.to_string(),
                icon: String::new(),
                install_hint: None,
                category: None,
                description: None,
                form: None,
            },
            probe: None,
            transport: Some(ms::TransportSection {
                kind: ms::TransportKind::Cli,
                chat_command: Some(vec!["x".into(), "{prompt}".into()]),
                acp_command: None,
                cwd: None,
                pipe_stdin: false,
                abort_bytes: None,
            }),
            config: None,
            session: None,
            capabilities: None,
            pi_extension: None,
            mcp: None,
            panel: None,
            skill: None,
            skills: dir.map(|d| ms::SkillsDirSection { dir: d.to_string() }),
            tool: None,
        };
        let targets = manifest_skill_targets_from(&[
            mk("gemini", Some("~/.gemini/skills")),
            mk("no-decl", None),
            mk("empty-dir", Some("  ")),
        ]);
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].0, "gemini");
        assert!(targets[0].1.to_string_lossy().contains(".gemini"));
    }

    #[test]
    fn registry_corrupt_falls_back_empty() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        std::fs::write(deploy_registry_path(), "{not json").unwrap();
        assert!(load_deploy_registry().is_empty());
        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// 在临时 hub_home 下装一个目录形式源插件（plugins/<id>/plugin.toml +
    /// skills/<name>/SKILL.md），供迁移边界测试认「文件夹做成的技能插件」。
    fn install_dir_form_plugin(hub_home: &Path, pid: &str, skill_name: &str) {
        let root = hub_home.join("plugins").join(pid);
        let skill = root.join("skills").join(skill_name);
        std::fs::create_dir_all(&skill).unwrap();
        std::fs::write(
            skill.join("SKILL.md"),
            format!("---\nname: {skill_name}\ndescription: d\n---\nb"),
        )
        .unwrap();
        std::fs::write(
            root.join("plugin.toml"),
            format!(
                "schema = 1\nkind = \"tool\"\n\n[info]\nid = \"{pid}\"\ndisplay_name = \"{pid}\"\n"
            ),
        )
        .unwrap();
    }

    /// 需求22 确认90（登记表升版迁移）：v1 纯 key 数组读到即迁移——能对上
    /// 当前已装插件目录形式源的条目按「启用前就在」处理（不回收、不删目录），
    /// 其余保留 hub；迁移后 v2 文件立即落盘（带 version 与 who）。
    #[test]
    fn v1_registry_migration_marks_folder_form_plugins_as_preexisting() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        install_dir_form_plugin(tmp.path(), "p9", "demo");

        std::fs::write(
            deploy_registry_path(),
            "[\"test-agent:p9__demo\",\"test-agent:toml_skill\",\"test-agent:gone\"]",
        )
        .unwrap();

        let owned = load_deploy_registry();
        assert_eq!(
            owned.get("test-agent:p9__demo"),
            Some(&DeployWho::Preexisting),
            "文件夹做成的技能插件：老登记按「启用前就在」处理"
        );
        assert_eq!(
            owned.get("test-agent:toml_skill"),
            Some(&DeployWho::Hub),
            "toml 内联源的内容是机枢渲染写出的：保留 hub"
        );
        assert_eq!(
            owned.get("test-agent:gone"),
            Some(&DeployWho::Hub),
            "认不出目录形式源的（已卸载）保留 hub，靠失联自洁清记录"
        );
        // v2 文件已落盘：版本字段与 who 字段在。
        let raw = std::fs::read_to_string(deploy_registry_path()).unwrap();
        assert!(raw.contains("\"version\": 2"), "{raw}");
        assert!(raw.contains("preexisting"), "{raw}");
        assert_eq!(
            load_deploy_registry(),
            owned,
            "二次读取走 v2 路径，不再重跑迁移（幂等）"
        );

        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// 需求22 确认90（验收 4）：启用插件前就在的副本——首见即同内容登记
    /// preexisting（不报成机枢写的）、禁用（清单清空）不删、重新启用内容
    /// 照旧同步且归属不变；技能卡数据（preexisting_copies）读得到分布。
    /// 顺带覆盖：机枢真写的（首部署时目录不存在）禁用照旧删（验收 5）。
    #[test]
    fn preexisting_copies_survive_recycle_and_stay_registered() {
        let _guard = env_test_lock().lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let root = tempfile::tempdir().unwrap();
        let targets = vec![("test-agent".to_string(), root.path().join("skills"))];
        let decl = |dir: &str, content: &str| SkillDeclEntry {
            dir_name: dir.to_string(),
            description: String::new(),
            content: content.to_string(),
            source_dir: None,
            extra_files: Vec::new(),
        };

        // 启用插件前就在的副本（用户手工预置，内容与首版声明一致）。
        let mine = root.path().join("skills/mine");
        std::fs::create_dir_all(&mine).unwrap();
        std::fs::write(mine.join("SKILL.md"), "mine-v1").unwrap();

        let report = sync_with(vec![decl("mine", "mine-v1")], &targets, true);
        assert!(
            report
                .actions
                .iter()
                .any(|a| a.contains("test-agent/mine: Preexisting")),
            "首见即同内容：按「启用前就在」登记，不报成机枢写的：{:?}",
            report.actions
        );
        assert_eq!(
            load_deploy_registry().get("test-agent:mine"),
            Some(&DeployWho::Preexisting)
        );
        assert_eq!(
            preexisting_copies(),
            vec![("mine".to_string(), vec!["test-agent".to_string()])],
            "技能卡的数据源读得到分布"
        );

        // 禁用（清单清空）→ preexisting 不删；机枢真写的 s1 照旧删。
        let hub_written = sync_with(
            vec![decl("mine", "mine-v1"), decl("s1", "hub-v1")],
            &targets,
            true,
        );
        assert!(hub_written
            .actions
            .iter()
            .any(|a| a.contains("test-agent/s1: Deployed")));
        let report = sync_with(Vec::new(), &targets, true);
        assert!(report
            .actions
            .iter()
            .any(|a| a.contains("test-agent/s1: Removed")));
        assert!(mine.exists(), "启用前就在的副本禁用后还在");
        assert_eq!(
            std::fs::read_to_string(mine.join("SKILL.md")).unwrap(),
            "mine-v1",
            "内容停在禁用那一刻"
        );
        assert_eq!(
            load_deploy_registry().get("test-agent:mine"),
            Some(&DeployWho::Preexisting),
            "记录保留（技能卡提示还在）"
        );
        assert!(!load_deploy_registry().contains_key("test-agent:s1"));

        // 重新启用 → 内容照旧同步（这里源侧改了，目标被更新），归属仍是 preexisting。
        let report = sync_with(vec![decl("mine", "mine-v2")], &targets, true);
        assert!(report
            .actions
            .iter()
            .any(|a| a.contains("test-agent/mine: Deployed")));
        assert_eq!(
            std::fs::read_to_string(mine.join("SKILL.md")).unwrap(),
            "mine-v2",
            "取消禁用后又跟着同步"
        );
        assert_eq!(
            load_deploy_registry().get("test-agent:mine"),
            Some(&DeployWho::Preexisting),
            "同步过内容但不翻转归属"
        );

        // 用户自己删了副本 → 回收时记录失联自洁（不再报「副本是你自己放的」）。
        std::fs::remove_dir_all(&mine).unwrap();
        sync_with(Vec::new(), &targets, true);
        assert!(!load_deploy_registry().contains_key("test-agent:mine"));
        assert!(preexisting_copies().is_empty());

        std::env::remove_var("JISHU_HUB_HOME");
    }
}
