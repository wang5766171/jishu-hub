//! 场景：任务的产物查询（v0.10.0 公司实测反馈轮第 13 条）。

use std::sync::Mutex;

use serde_json::json;

use super::support::*;
use crate::command_center::artifacts::{
    collect_step_calls, tool_calls_of, ToolCall, MAX_INPUT_STRING,
};
use crate::command_center::model::*;
use crate::project::encode_project_path;
use crate::session::{ContentBlock, Message};

fn message(block: ContentBlock) -> Message {
    Message {
        role: "assistant".to_string(),
        content: vec![block],
        timestamp: None,
        unsent: None,
        provider: None,
        model: None,
        origin: None,
    }
}

fn tool_use(name: &str, input: serde_json::Value) -> Message {
    message(ContentBlock::ToolUse {
        id: "call-1".to_string(),
        name: name.to_string(),
        input,
        view: None,
    })
}

#[test]
fn only_tool_calls_survive_and_inputs_keep_short_strings() {
    let long: String = "很".repeat(MAX_INPUT_STRING + 900);
    let messages = vec![
        message(ContentBlock::Text {
            text: "写好了".to_string(),
            tool_ids: Vec::new(),
        }),
        tool_use(
            "write",
            json!({
                "path": "notes/a.md",
                "content": long,
                "count": 3,
                "overwrite": true,
                "nested": {"x": 1},
                "tags": ["a", "b"],
            }),
        ),
        message(ContentBlock::ToolResult {
            tool_use_id: "call-1".to_string(),
            content: json!("ok"),
            is_error: false,
            details: None,
        }),
        tool_use("not_an_object", json!("just a string")),
    ];
    let calls = tool_calls_of(&messages);
    assert_eq!(calls.len(), 2, "文本与工具结果都不算：{calls:?}");
    let input = calls[0].input.as_object().expect("入参是对象");
    let mut keys: Vec<&str> = input.keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(keys, vec!["content", "path"], "只留字符串项");
    assert_eq!(input["path"], json!("notes/a.md"));
    assert_eq!(
        input["content"].as_str().map(|s| s.chars().count()),
        Some(MAX_INPUT_STRING),
        "长串截到上限"
    );
    assert_eq!(calls[1].input, json!({}), "入参不是对象 → 空对象");
}

#[test]
fn a_task_sums_up_its_step_sessions() {
    let task = sample_task("t1", TaskStatus::Active);
    let mut no_session = sample_step("s1", "t1", StepStatus::Completed);
    no_session.session_id = None;
    let mut read_ok = sample_step("s2", "t1", StepStatus::Running);
    read_ok.session_id = Some("sess-2".to_string());
    read_ok.agent_id = None;
    let mut read_fail = sample_step("s3", "t1", StepStatus::Failed);
    read_fail.session_id = Some("sess-3".to_string());
    read_fail.project_path = PROJECT_B.to_string();
    read_fail.agent_id = Some("other-agent".to_string());
    let steps = vec![no_session, read_ok, read_fail];

    let seen: Mutex<Vec<(String, String, String)>> = Mutex::new(Vec::new());
    let out = collect_step_calls(&task, &steps, |agent, encoded, session| {
        seen.lock()
            .unwrap()
            .push((agent.to_string(), encoded.to_string(), session.to_string()));
        match session {
            "sess-2" => Ok(vec![tool_use("write", json!({ "path": "out.txt" }))]),
            _ => Err("会话文件不在了".to_string()),
        }
    });

    assert_eq!(out.len(), 2, "没会话号的步骤不出");
    let seen = seen.into_inner().unwrap();
    assert_eq!(
        seen,
        vec![
            (
                EXECUTOR.to_string(),
                encode_project_path(PROJECT_A),
                "sess-2".to_string()
            ),
            (
                "other-agent".to_string(),
                encode_project_path(PROJECT_B),
                "sess-3".to_string()
            ),
        ],
        "步骤没指定智能体就用任务的默认执行者；编码名按这一步自己的项目路径换算"
    );
    assert_eq!(out[0].step_id, "s2");
    assert_eq!(out[0].project_path, PROJECT_A);
    assert_eq!(out[0].session_id, "sess-2");
    assert_eq!(out[0].error, None);
    assert_eq!(
        out[0].calls,
        vec![ToolCall {
            name: "write".to_string(),
            input: json!({ "path": "out.txt" })
        }]
    );
    assert_eq!(out[1].error.as_deref(), Some("会话文件不在了"));
    assert!(out[1].calls.is_empty(), "读不到就没有调用");

    // 回给界面的形状：下划线字段名（指挥台的约定；真实路径上驼峰 / 下划线对不上号时列表是空的）。
    let wire = serde_json::to_value(&out[0]).unwrap();
    let keys: Vec<&str> = wire
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys,
        vec![
            "agent_id",
            "calls",
            "error",
            "project_path",
            "session_id",
            "step_id"
        ],
        "字段名用下划线"
    );
    assert_eq!(wire["calls"][0]["name"], json!("write"));
    assert_eq!(wire["calls"][0]["input"]["path"], json!("out.txt"));
}
