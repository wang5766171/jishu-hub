//! chat 子模块（文件规模拆分 F2，自 chat.rs 纯移出、零逻辑变更）：
//! 图片识图路由提示的组装——路由解析（插件启停、plugins-config.json、
//! mcp 识图工具短名补全、subagent 识图模型优先级）与话术合成
//!（自定义话术 / resources/prompts/image-dispatch.md 默认模板）。
//! 调用边界：chat.rs 的 `append_image_dispatch_hint` 判定要不要注入，
//! 经 [`resolve_image_dispatch_route`] + [`compose_image_dispatch_hint`]
//! 取话术；会话回合命令与引擎进程簿记仍在主文件。

use crate::agent;

/// T9：识图路由解析结果（话术合成输入）。
pub(crate) struct ImageDispatchRoute {
    /// 自定义话术（插件启用且用户配置非空时）。
    pub custom_prompt: Option<String>,
    /// 解析后的 mcp 识图工具全名（插件id__工具名；空 = 未指定且未声明）。
    pub mcp_tools: Vec<String>,
    /// subagent 识图模型（优先级列表首个可用；None = 无可见识图模型）。
    pub subagent_model: Option<String>,
}

/// 识图路由插件 id（内置组合插件，plugin.rs BUILTIN_COMPOSED_MANIFESTS）。
const IMAGE_DISPATCH_PLUGIN_ID: &str = "session.image-dispatch";

/// T9：路由解析——插件启停（禁用 = 内置兜底话术，自定义配置失效）、
/// 配置值（plugins-config.json）、mcp 工具解析（短名补全/声明自动发现）、
/// subagent 模型优先级校验（全不命中回落自动）。
pub(super) fn resolve_image_dispatch_route() -> ImageDispatchRoute {
    let disabled = agent::plugin::load_plugin_config().disabled;
    let plugin_enabled = !disabled.iter().any(|d| d == IMAGE_DISPATCH_PLUGIN_ID);
    let config = if plugin_enabled {
        agent::plugin_options::load_all()
            .get(IMAGE_DISPATCH_PLUGIN_ID)
            .cloned()
            .unwrap_or_default()
    } else {
        Default::default()
    };
    let cfg_str = |key: &str| -> String {
        config
            .get(key)
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .trim()
            .to_string()
    };
    let declared = collect_declared_vision_tools(&disabled);
    ImageDispatchRoute {
        custom_prompt: {
            let p = cfg_str("prompt");
            if p.is_empty() {
                None
            } else {
                Some(p)
            }
        },
        mcp_tools: resolve_mcp_vision_tools(&cfg_str("mcp_tools"), &declared),
        subagent_model: resolve_subagent_vision_model(&cfg_str("subagent_models")),
    }
}

/// 扫描已启用的 [mcp] 插件声明的识图工具（manifest vision_tools 字段，
/// 排除禁用插件），产出 (插件 id, 工具名列表)。仅作用户显式配置
/// 「mcp 识图工具」时的短名补全字典——不用于默认点名（用户裁决
/// 2026-09-30：默认发现交给 agent 经 hub_mcp_list 自选）。
fn collect_declared_vision_tools(disabled: &[String]) -> Vec<(String, Vec<String>)> {
    let (_agents, tools, _errors) = agent::manifest::load_manifests(&[]);
    tools
        .into_iter()
        .filter(|(file, _)| !disabled.contains(&file.info.id))
        .filter_map(|(file, _)| {
            let vision = file
                .mcp
                .as_ref()?
                .vision_tools
                .as_ref()?
                .iter()
                .filter(|t| !t.trim().is_empty())
                .map(|t| t.trim().to_string())
                .collect::<Vec<_>>();
            if vision.is_empty() {
                None
            } else {
                Some((file.info.id.clone(), vision))
            }
        })
        .collect()
}

/// T9 纯函数：mcp 识图工具解析——**配置为空 → 空集（不点名）**（用户裁决
/// 2026-09-30：识图工具不写死，声明自动点名 = 隐性绑定——其他用户未必用
/// 同一个识图插件；发现交给 agent 经 mcp 搜索 / hub_mcp_list 列表自选）。
/// 非空 → 逐项短名补全（在声明里按 `id__工具` 或工具名匹配；补不上保留
/// 原文交模型试）。declared 仅作显式配置的短名补全字典。
pub(crate) fn resolve_mcp_vision_tools(
    configured: &str,
    declared: &[(String, Vec<String>)],
) -> Vec<String> {
    let parse = |raw: &str| -> Vec<String> {
        raw.split(',')
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(str::to_string)
            .collect()
    };
    if configured.is_empty() {
        return Vec::new();
    }
    parse(configured)
        .into_iter()
        .map(|entry| {
            if entry.contains("__") {
                return entry;
            }
            for (id, tools) in declared {
                if tools.contains(&entry) {
                    return format!("{id}__{entry}");
                }
            }
            entry
        })
        .collect()
}

/// T9 纯函数：subagent 识图模型解析——优先级列表逐项校验 models.json 取
/// 首个命中；空/全不命中回落自动（首个可见识图模型）。
fn resolve_subagent_vision_model(configured: &str) -> Option<String> {
    let candidates: Vec<String> = configured
        .split(',')
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .map(str::to_string)
        .collect();
    for qualified in &candidates {
        if model_exists(qualified) {
            return Some(qualified.clone());
        }
    }
    first_visible_vision_model()
}

/// provider/model 在 models.json 中存在。
fn model_exists(qualified: &str) -> bool {
    let Some((provider_id, model_id)) = qualified.split_once('/') else {
        return false;
    };
    agent::jishu_self::pi_models_config::get_provider(provider_id)
        .ok()
        .flatten()
        .and_then(|p| p.models.map(|ms| ms.iter().any(|m| m.id == model_id)))
        .unwrap_or(false)
}

/// T9：话术合成——自定义话术（支持 {{mcp_tools}}/{{subagent_model}} 占位符）
/// 或内置默认（resources/prompts/image-dispatch.md 模板，场景路由 + 互为
/// 兜底 + 双败如实告知；模板占位符 {{mcp_clause}}/{{subagent_model_note}}
/// 在此填充）。
/// 生产入口：schema 查询走 mcp_server 的进程内缓存（短截止 + 降级）。
pub(crate) fn compose_image_dispatch_hint(route: &ImageDispatchRoute) -> String {
    compose_image_dispatch_hint_with(route, &agent::mcp_server::cached_tool_input_schema)
}

/// 话术合成（schema 查询器可注入——单测用假查询器，不 spawn 真实后端）。
/// v0.9.5 解析器能力对齐直连（用户裁决 2026-09-30）：点名工具给 **pi 可见
/// 名**（hub 规范名 pi 不识别，实测 Tool not found），并**内联参数 schema**
///——直连时模型在工具清单里即可见 schema，经解析器点名调用同样要给到，
/// 免去 describe 一跳与参数猜测；schema 查不到则降级为 list 指引（模型
/// 自愈路径不变）。
/// v0.9.5 需求11（pi 1.1.0）：adapter 退役切 pi 原生 MCP——可见名规律
/// `mcp__jishu_hub__插件id__工具`（与其余三家一致），话术中的发现/调用
/// 指引同步改为原生方式（hub_mcp_list 直调，无 mcp 代理工具/describe）。
pub(crate) fn compose_image_dispatch_hint_with(
    route: &ImageDispatchRoute,
    schema_of: &dyn Fn(&str) -> Option<serde_json::Value>,
) -> String {
    // 点名/占位符统一用 pi 可见名（模型可直接调用的名字）。
    let mcp_tools_text = if route.mcp_tools.is_empty() {
        "（未指定——请自行搜索选择识图工具）".to_string()
    } else {
        route
            .mcp_tools
            .iter()
            .map(|t| agent::mcp_server::pi_visible_tool_name(t))
            .collect::<Vec<_>>()
            .join(" / ")
    };
    let model_text = route.subagent_model.clone().unwrap_or_default();
    if let Some(custom) = &route.custom_prompt {
        return custom
            .replace("{{mcp_tools}}", &mcp_tools_text)
            .replace("{{subagent_model}}", &model_text);
    }
    // 默认（未配置工具）不点名任何具体 MCP 服务——识图工具的发现与选择
    // 交给模型自身（用户裁决 2026-09-27：具体工具因人而异，点名即绑定）；
    // 显式配置 mcp_tools 时才钉定直呼其名。
    let mcp_clause = if route.mcp_tools.is_empty() {
        "先自行发现识图工具——调 hub_mcp_list（mcp__jishu_hub__hub_mcp_list）实时列出全部可用工具与参数说明，从中挑一个能分析图片的，把上方附件行「图片N（批次 …）」中的图片磁盘路径按其参数说明传入；若确实没有识图类工具，本条跳过、直接走第二条".to_string()
    } else {
        let mut clause = format!(
            "调用工具 {mcp_tools_text}，把上方附件行「图片N（批次 …）」中的图片磁盘路径传入"
        );
        let mut schemas = String::new();
        for tool in &route.mcp_tools {
            // 查询用 hub 规范名（插件id__工具）——缓存与声明按插件 id 索引。
            if let Some(schema) = schema_of(tool) {
                let params = render_schema_params(&schema);
                if !params.is_empty() {
                    schemas.push_str(&format!(
                        "\n{} 的参数：\n{}\n",
                        agent::mcp_server::pi_visible_tool_name(tool),
                        params
                    ));
                }
            }
        }
        if schemas.is_empty() {
            clause.push_str("；参数以 hub_mcp_list 返回的参数说明为准");
        } else {
            clause.push_str("；参数如下（按各参数说明直接传入）：\n");
            clause.push_str(schemas.trim_end());
        }
        clause
    };
    let model_note = match &route.subagent_model {
        Some(m) => format!("，model 参数填 {m}（识图模型）"),
        None => String::new(),
    };
    agent::internal_prompts::PROMPT_IMAGE_DISPATCH
        .body()
        .replace("{{mcp_clause}}", &mcp_clause)
        .replace("{{subagent_model_note}}", &model_note)
}

/// inputSchema → 参数说明行（`- 名（类型，必填/可选）：说明`）。MCP 工具
/// 参数为第一层扁平对象；无 properties → 空串（调用方视为无 schema 降级）。
fn render_schema_params(schema: &serde_json::Value) -> String {
    let Some(props) = schema.get("properties").and_then(|v| v.as_object()) else {
        return String::new();
    };
    let required: Vec<&str> = schema
        .get("required")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str()).collect())
        .unwrap_or_default();
    let mut lines = Vec::new();
    for (name, spec) in props {
        let ty = spec.get("type").and_then(|v| v.as_str()).unwrap_or("any");
        let req = if required.contains(&name.as_str()) {
            "必填"
        } else {
            "可选"
        };
        match spec.get("description").and_then(|v| v.as_str()) {
            Some(desc) if !desc.is_empty() => {
                lines.push(format!("- {name}（{ty}，{req}）：{desc}"));
            }
            _ => lines.push(format!("- {name}（{ty}，{req}）")),
        }
    }
    lines.join("\n")
}

/** 首个可见识图模型（provider/model，v0.9.5 需求5 复刻旧 jishu-subagent
 *  autoSelectVisionModel 语义）：models.json 顺序扫描 input 含 image 的
 *  模型，经渠道可见性（jishu-self）过滤；无可见项 → None（提示词退化为
 *  不指定模型，由模型自行决策）。 */
fn first_visible_vision_model() -> Option<String> {
    let config = crate::agent::jishu_self::pi_models_config::load().ok()?;
    let visible = crate::channel_models_store::visible_models_env_value("jishu-self")
        .map(|v| v.split(',').map(str::to_string).collect::<Vec<String>>());
    for (provider, pconf) in &config.providers {
        for model in pconf.models.iter().flatten() {
            if !model.input.iter().any(|i| i == "image") {
                continue;
            }
            let qualified = format!("{provider}/{}", model.id);
            let ok = match &visible {
                Some(list) => list.iter().any(|v| v == &qualified),
                None => true, // 无可见性记录 = 全可见（向后兼容）
            };
            if ok {
                return Some(qualified);
            }
        }
    }
    None
}
