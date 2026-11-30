//! 任务的产物查询（v0.10.0 公司实测反馈轮第 13 条：产物按批次呈现、侧边栏预览、
//! 打开资源管理器）。
//!
//! 分工：这里只做数据——把任务里每个有会话号的步骤的会话读出来，收成「工具调用的名字 +
//! 入参里的字符串项」。「哪些工具调用算产物」的规则只有会话页产物中心那一份
//! （`session-kernel/capabilities/sources/artifact-index.ts`，前端复用），这里不另抄一套。
//!
//! 入参只留字符串项是有意的：写文件工具的入参里带着整个文件内容，原样回给界面又大又没用；
//! 产物规则只看得到路径类的字符串项（路径 / 命令），长串截到 [`MAX_INPUT_STRING`] 个字。

use serde::Serialize;

use super::engine::executor_agent;
use super::model::{Step, Task};
use crate::session::{ContentBlock, Message};

/// 入参里一个字符串项最多回多少个字。
pub const MAX_INPUT_STRING: usize = 4096;

/// 一次工具调用里界面用得着的部分。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ToolCall {
    pub name: String,
    /// 入参里的字符串项（每个截到 [`MAX_INPUT_STRING`] 个字）；非字符串项不带。
    pub input: serde_json::Value,
}

/// 一个步骤会话的工具调用。字段名照指挥台的约定用下划线（界面 `types.ts` 的 `StepToolCalls`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StepToolCalls {
    pub step_id: String,
    /// 跑这一步的智能体。
    pub agent_id: String,
    pub project_path: String,
    pub session_id: String,
    /// 会话读不到时的原因；读到了为空。
    pub error: Option<String>,
    pub calls: Vec<ToolCall>,
}

/// 入参只留字符串项、长串截断；不是对象就当空对象。
pub(crate) fn trim_input(input: &serde_json::Value) -> serde_json::Value {
    let serde_json::Value::Object(map) = input else {
        return serde_json::Value::Object(serde_json::Map::new());
    };
    let mut out = serde_json::Map::new();
    for (key, value) in map {
        if let serde_json::Value::String(text) = value {
            let kept: String = text.chars().take(MAX_INPUT_STRING).collect();
            out.insert(key.clone(), serde_json::Value::String(kept));
        }
    }
    serde_json::Value::Object(out)
}

/// 一个会话里的工具调用（文本、工具结果都不算）。
pub(crate) fn tool_calls_of(messages: &[Message]) -> Vec<ToolCall> {
    messages
        .iter()
        .flat_map(|message| message.content.iter())
        .filter_map(|block| match block {
            ContentBlock::ToolUse { name, input, .. } => Some(ToolCall {
                name: name.clone(),
                input: trim_input(input),
            }),
            _ => None,
        })
        .collect()
}

/// 按任务汇总各步骤会话的工具调用。没会话号的步骤不出；`read` 读一个会话
/// （跑这一步的智能体、按步骤项目路径换算的编码名、会话号），读不到的那一步带着原因。
pub(crate) fn collect_step_calls<F>(task: &Task, steps: &[Step], mut read: F) -> Vec<StepToolCalls>
where
    F: FnMut(&str, &str, &str) -> Result<Vec<Message>, String>,
{
    steps
        .iter()
        .filter(|step| step.session_id.is_some())
        .map(|step| {
            let session_id = step.session_id.clone().unwrap_or_default();
            let agent_id = executor_agent(step, task);
            let encoded = crate::project::encode_project_path(&step.project_path);
            let mut out = StepToolCalls {
                step_id: step.id.clone(),
                agent_id,
                project_path: step.project_path.clone(),
                session_id,
                error: None,
                calls: Vec::new(),
            };
            match read(&out.agent_id, &encoded, &out.session_id) {
                Ok(messages) => out.calls = tool_calls_of(&messages),
                Err(e) => out.error = Some(e),
            }
            out
        })
        .collect()
}
