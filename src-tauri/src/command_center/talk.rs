//! 用户和分派者说话（v0.10.0 公司实测反馈轮第 6 条：看板 / 会话两种模式）。
//!
//! 主智能体（分派者）是每个任务一个的会话，有完整历史。人在指挥台的「会话」模式里说的每一句话
//! 都进这个会话（和它拆方案、复核、处置是同一份历史），所以它记得全部来龙去脉。
//!
//! 分工不变：分派者（模型）负责理解人的意思并给出一个 JSON 回答——`reply` 是给人看的话，
//! `action` 是它想做的四件事之一；引擎（确定性代码）负责执行与预算：
//! - 不动（只是商量、问进度）；
//! - 给某一步补一句话 = 引擎替它点「推进」（`advance_step`）；
//! - 调整方案 = 走「重新分派」，照旧过方案校验与确认门（后台跑）；
//! - 安排下一批 = 走「安排下一批」，照旧过确认门（后台跑）。用户裁决原话「我这的子任务就是指的
//!   在当前任务控制台增加一个批次任务，通过会话不需要支持创建一个新任务」：会话里说的「子任务」
//!   就是下一批，**不**另起新任务。
//!
//! 分派者正忙（出方案 / 复核 / 处置）时，这句话排在它那一轮后面（`ask_dispatcher` 的每任务一把锁），
//! 排到了才读现状（`ask_dispatcher_prepared`）：它看到的是那一轮做完之后的状态，不是排队前的旧快照。
//! 对话记录（`dispatcher_turns`）里 talk 那一轮的 prompt 就是用户原话、output 就是给用户看的回答。

use std::sync::Arc;

use serde::Deserialize;

use super::engine::step_event;
use super::launcher::AskTurn;
use super::model::*;
use super::prompts;
use super::service::CommandCenterService;

/// 分派者想做的一件事。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TalkAction {
    /// 只是回答。
    None,
    /// 给某一步补一句话（`step` 是人写的步骤序号 / 方案里的 id）。
    Instruct { step: String, text: String },
    /// 调整还没开始的步骤。
    Replan { instruction: String },
    /// 给当前任务安排下一批。
    AddBatch { instruction: String },
}

/// 解析出来的回答。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TalkDecision {
    /// 给用户看的话。
    pub reply: String,
    pub action: TalkAction,
}

#[derive(Deserialize, Default)]
struct TalkDoc {
    #[serde(default)]
    reply: String,
    #[serde(default)]
    action: Option<ActionDoc>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ActionDoc {
    None,
    Instruct {
        /// 序号（数字）或方案里的 id / 完整 id（字符串）。
        #[serde(default)]
        step: serde_json::Value,
        #[serde(default)]
        text: String,
    },
    Replan {
        #[serde(default)]
        instruction: String,
    },
    AddBatch {
        #[serde(default)]
        instruction: String,
    },
}

fn step_ref(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::String(s) => Some(s.trim().to_string()),
        serde_json::Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

/// 从分派者的回答里解析出 `reply` 与 `action`。`reply` 为空、action 类型不认、instruct 没指明步骤
/// 或没带话、replan / add_batch 没带要求 → `None`。
pub(crate) fn parse_talk(text: &str) -> Option<TalkDecision> {
    let doc: TalkDoc = prompts::parse_json(text)?;
    let reply = doc.reply.trim().to_string();
    if reply.is_empty() {
        return None;
    }
    let action = match doc.action {
        None | Some(ActionDoc::None) => TalkAction::None,
        Some(ActionDoc::Instruct { step, text }) => {
            let step = step_ref(&step).filter(|s| !s.is_empty())?;
            let text = text.trim().to_string();
            if text.is_empty() {
                return None;
            }
            TalkAction::Instruct { step, text }
        }
        Some(ActionDoc::Replan { instruction }) => {
            let instruction = instruction.trim().to_string();
            if instruction.is_empty() {
                return None;
            }
            TalkAction::Replan { instruction }
        }
        Some(ActionDoc::AddBatch { instruction }) => {
            let instruction = instruction.trim().to_string();
            if instruction.is_empty() {
                return None;
            }
            TalkAction::AddBatch { instruction }
        }
    };
    Some(TalkDecision { reply, action })
}

/// 给分派者看的现场：目标、现在的方案（每一步的序号 / 标题 / 状态）、用户的话、能做的四件事。
pub(crate) fn talk_prompt(
    task: &Task,
    steps: &[Step],
    message: &str,
    corrective: Option<&str>,
) -> String {
    let mut out = String::from(
        "你是任务分派者。现在用户在和你商量这个任务：你可以回答、替他给某一步补一句话、调整方案，或者安排下一批。你不执行任何步骤。\n",
    );
    out.push_str(prompts::JSON_ONLY);
    out.push_str("\n\n");
    out.push_str(&prompts::goal_block(&task.goal, task.acceptance.as_deref()));
    out.push_str("【任务现状】");
    out.push_str(match task.status {
        TaskStatus::Pending => "还没有方案",
        TaskStatus::Dispatching => "正在出方案",
        TaskStatus::Confirming => "方案已出，等用户点「开始执行」，还没开始做",
        TaskStatus::Active => "正在执行",
        TaskStatus::Attention => "有需要人决定的事",
        TaskStatus::Done => "已完成",
        TaskStatus::Cancelled => "已取消",
    });
    out.push('\n');
    out.push_str("【现在的方案】\n");
    if steps.is_empty() {
        out.push_str("（还没有步骤）\n");
    }
    let done = steps
        .iter()
        .filter(|s| s.status == StepStatus::Completed)
        .count();
    let running = steps
        .iter()
        .filter(|s| s.status == StepStatus::Running)
        .count();
    if !steps.is_empty() {
        out.push_str(&format!(
            "（共 {} 步：已完成 {done}、执行中 {running}）\n",
            steps.len()
        ));
    }
    for step in steps {
        out.push_str(&format!(
            "{}. 「{}」— {}",
            step.position,
            step.title,
            step.status.label()
        ));
        if step.attention != Attention::None {
            out.push_str(&format!("（{}）", step.attention.label()));
        }
        out.push('\n');
    }
    out.push_str("\n【用户这次说的话】\n");
    out.push_str(truncate_chars(message.trim(), 4000).trim());
    out.push('\n');
    out.push_str(
        "\n【你可以做的】（只输出其中一个对象。reply 是给用户看的话：用用户的语言，简短说清你做了什么、为什么；action 是你要引擎替你做的事）\n\
{\"reply\": \"给用户看的话\", \"action\": null}\n\
{\"reply\": \"给用户看的话\", \"action\": {\"type\": \"instruct\", \"step\": 2, \"text\": \"给这一步的执行者补的一句话\"}}\n\
{\"reply\": \"给用户看的话\", \"action\": {\"type\": \"replan\", \"instruction\": \"怎么调整还没开始的步骤、依赖怎么改\"}}\n\
{\"reply\": \"给用户看的话\", \"action\": {\"type\": \"add_batch\", \"instruction\": \"这一批要做什么\"}}\n",
    );
    out.push_str(
        "\n【规则】\n\
- 只是商量、问进度、要你解释：action 为 null，在 reply 里回答。\n\
- 用户想给正在做或已经停下的某一步交代一句：instruct，step 写这一步的序号。\n\
- 用户想改还没开始的步骤、增删步骤、改依赖：replan（任务已完成或已取消时不能调整方案，在 reply 里说明）。\n\
- 用户说「新开一个子任务」「再加一批」「接着做下一批」：add_batch——在这个任务里加一批，不要另起新任务。\n\
- 需要用户提供凭据、花钱、删数据、改项目外的内容：在 reply 里问清楚，action 为 null。\n",
    );
    if let Some(note) = corrective {
        out.push_str(&format!("\n（{note}）"));
    }
    out
}

/// 命令返回给界面的东西。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct TalkReply {
    /// 给用户看的话（引擎执行动作时的说明附在后面）。
    pub reply: String,
    /// 引擎替它做了什么（给界面的一句短语）；没做 → `None`。
    #[serde(rename = "done")]
    pub done: Option<String>,
}

impl CommandCenterService {
    /// 用户在「会话」模式里发了一句话。规则见模块说明。
    pub async fn talk_to_dispatcher(
        self: &Arc<Self>,
        task_id: &str,
        message: &str,
    ) -> Result<TalkReply, String> {
        let message = message.trim();
        if message.is_empty() {
            return Err("要写一句话".to_string());
        }
        let wanted = task_id.to_string();
        let task = self.db(move |s| s.get_task(&wanted)).await?;
        if task.status == TaskStatus::Cancelled {
            return Err(
                "任务已取消，分派者不再参与；要在这个任务上继续做，请安排下一批".to_string(),
            );
        }
        let started = self.now();
        self.push_event(NewEvent::new(
            &task.id,
            None,
            "user_talked",
            format!("你对分派者说：{}", truncate_chars(message, 300)),
            None,
            started,
        ))
        .await?;

        let mut decision = None;
        let mut failure = String::new();
        let mut corrective: Option<String> = None;
        for _ in 0..2u32 {
            // 现状在排到之后现读（`ask_dispatcher_prepared`）：分派者若正忙着出方案，这句话
            // 看到的是出完之后的方案，不是排队前的「还没有步骤」。
            let correction = corrective.clone();
            let asked = self
                .ask_dispatcher_prepared(
                    &task.id,
                    DispatcherTurn::TALK,
                    None,
                    move |task, steps| AskTurn {
                        prompt: talk_prompt(task, steps, message, correction.as_deref()),
                        recorded_prompt: Some(message.to_string()),
                    },
                )
                .await;
            match asked {
                Ok(text) => match parse_talk(&text) {
                    Some(parsed) => {
                        decision = Some(parsed);
                        break;
                    }
                    None => {
                        failure = "分派者的回答无法识别".to_string();
                        corrective = Some(
                            "上一次回复不是要求的 JSON 对象（要有非空的 reply；action 只能是 null 或 instruct / replan / add_batch 之一，instruct 要带 step 与 text，replan 与 add_batch 要带 instruction），请只输出一个 JSON 对象。".to_string(),
                        );
                    }
                },
                Err(e) => {
                    failure = e;
                    break;
                }
            }
        }
        let Some(decision) = decision else {
            let _ = self
                .push_event(NewEvent::new(
                    &task.id,
                    None,
                    "talk_failed",
                    format!("分派者没能回答（{}）", truncate_chars(failure.trim(), 300)),
                    None,
                    self.now(),
                ))
                .await;
            return Err(format!(
                "分派者没能回答：{}",
                truncate_chars(failure.trim(), 300)
            ));
        };

        // 动作按回答之后的最新状态做（它想话的这一轮里，步骤可能又往前走了）。
        let wanted = task.id.clone();
        let latest = self.db(move |s| s.get_task_with_steps(&wanted)).await?;
        let Some((task, steps)) = latest else {
            // 回答期间任务被删了：没什么可做的，回答照给。
            return Ok(TalkReply {
                reply: decision.reply,
                done: None,
            });
        };

        // 执行动作。发不出去、找不到步骤、规则不允许：不当成失败，附在回答后面告诉人。
        let now = self.now();
        let mut notes: Vec<String> = Vec::new();
        let mut done = None;
        match &decision.action {
            TalkAction::None => {}
            TalkAction::Instruct { step, text } => {
                let target = steps.iter().find(|s| {
                    s.id == *step
                        || s.position.to_string() == *step
                        || s.id.ends_with(&format!("-{step}"))
                });
                match target {
                    Some(target) => match self.advance_step(&target.id, text).await {
                        Ok(next) => {
                            let event = step_event(
                                &next,
                                "step_talk_instructed",
                                format!(
                                    "{}分派者按你的意思补了一句话：{}",
                                    next.label(),
                                    truncate_chars(text.trim(), 300)
                                ),
                                now,
                            );
                            let _ = self.push_event(event).await;
                            done = Some(format!("已给步骤 {} 补了一句话", target.position));
                        }
                        Err(e) => notes.push(format!(
                            "（想给步骤 {} 补话，但没发出去：{}）",
                            target.position,
                            truncate_chars(e.trim(), 200)
                        )),
                    },
                    None => notes.push(format!("（没找到第 {step} 步，没有补话）")),
                }
            }
            TalkAction::Replan { instruction } => {
                if task.status == TaskStatus::Done {
                    notes.push("（任务已完成，不能再调整方案；要在这个任务上继续做，可以说「再安排一批」）".to_string());
                } else {
                    self.push_event(NewEvent::new(
                        &task.id,
                        None,
                        "talk_replan_requested",
                        format!(
                            "分派者按你的意思调整方案：{}",
                            truncate_chars(instruction.trim(), 300)
                        ),
                        None,
                        now,
                    ))
                    .await?;
                    let me = Arc::clone(self);
                    let (id, instruction) = (task.id.clone(), instruction.clone());
                    self.spawn_job(async move {
                        if let Err(e) = me.replan_task(&id, &instruction).await {
                            let now = me.now();
                            let _ = me
                                .push_event(NewEvent::new(
                                    &id,
                                    None,
                                    "talk_action_failed",
                                    format!(
                                        "没能按你的意思调整方案：{}",
                                        truncate_chars(e.trim(), 300)
                                    ),
                                    None,
                                    now,
                                ))
                                .await;
                        }
                    });
                    done = Some("已要求调整方案，新方案出来会显示在看板里".to_string());
                }
            }
            TalkAction::AddBatch { instruction } => {
                self.push_event(NewEvent::new(
                    &task.id,
                    None,
                    "talk_batch_requested",
                    format!(
                        "分派者按你的意思安排下一批：{}",
                        truncate_chars(instruction.trim(), 300)
                    ),
                    None,
                    now,
                ))
                .await?;
                let me = Arc::clone(self);
                let (id, instruction) = (task.id.clone(), instruction.clone());
                self.spawn_job(async move {
                    if let Err(e) = me.add_batch(&id, &instruction).await {
                        let now = me.now();
                        let _ = me
                            .push_event(NewEvent::new(
                                &id,
                                None,
                                "talk_action_failed",
                                format!(
                                    "没能按你的意思安排下一批：{}",
                                    truncate_chars(e.trim(), 300)
                                ),
                                None,
                                now,
                            ))
                            .await;
                    }
                });
                done = Some("已安排下一批，方案出来会显示在看板里".to_string());
            }
        }
        let mut reply = decision.reply.clone();
        for note in &notes {
            reply.push(' ');
            reply.push_str(note);
        }
        // 对话记录里这一轮给用户看的回答 + 时间线一条。
        let recorded = self
            .db({
                let (task_id, reply) = (task.id.clone(), reply.clone());
                move |s| s.rewrite_last_dispatcher_turn_output(&task_id, &reply)
            })
            .await;
        if !matches!(recorded, Ok(true)) {
            self.record_error("没能把分派者的回答写进对话记录");
        }
        let _ = self
            .push_event(NewEvent::new(
                &task.id,
                None,
                "dispatcher_replied",
                format!("分派者回答：{}", truncate_chars(&reply, 400)),
                None,
                self.now(),
            ))
            .await;
        Ok(TalkReply { reply, done })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_talk_accepts_the_four_actions() {
        let plain = parse_talk(r#"{"reply": "现在在做第 1 步", "action": null}"#).unwrap();
        assert_eq!(
            plain,
            TalkDecision {
                reply: "现在在做第 1 步".into(),
                action: TalkAction::None
            }
        );
        let none = parse_talk(r#"{"reply": "好", "action": {"type": "none"}}"#).unwrap();
        assert_eq!(none.action, TalkAction::None);
        let instruct = parse_talk(
            "```json\n{\"reply\": \"已交代\", \"action\": {\"type\": \"instruct\", \"step\": 2, \"text\": \"用示例配置\"}}\n```",
        )
        .unwrap();
        assert_eq!(
            instruct.action,
            TalkAction::Instruct {
                step: "2".into(),
                text: "用示例配置".into()
            }
        );
        let replan = parse_talk(
            r#"{"reply": "好", "action": {"type": "replan", "instruction": "去掉依赖"}}"#,
        )
        .unwrap();
        assert_eq!(
            replan.action,
            TalkAction::Replan {
                instruction: "去掉依赖".into()
            }
        );
        let batch =
            parse_talk(r#"我的回答：{"reply": "好", "action": {"type": "add_batch", "instruction": "再加两步"}} 以上。"#).unwrap();
        assert_eq!(
            batch.action,
            TalkAction::AddBatch {
                instruction: "再加两步".into()
            }
        );
        let by_id = parse_talk(
            r#"{"reply": "好", "action": {"type": "instruct", "step": "s1", "text": "继续"}}"#,
        )
        .unwrap();
        assert_eq!(
            by_id.action,
            TalkAction::Instruct {
                step: "s1".into(),
                text: "继续".into()
            }
        );
    }

    #[test]
    fn parse_talk_rejects_incomplete_answers() {
        assert_eq!(
            parse_talk(r#"{"reply": "", "action": null}"#),
            None,
            "回答为空"
        );
        assert_eq!(parse_talk(r#"{"action": null}"#), None);
        assert_eq!(
            parse_talk(r#"{"reply": "x", "action": {"type": "abort"}}"#),
            None,
            "类型不认"
        );
        assert_eq!(
            parse_talk(r#"{"reply": "x", "action": {"type": "instruct", "text": "继续"}}"#),
            None,
            "没指明步骤"
        );
        assert_eq!(
            parse_talk(
                r#"{"reply": "x", "action": {"type": "instruct", "step": 1, "text": "  "}}"#
            ),
            None
        );
        assert_eq!(
            parse_talk(r#"{"reply": "x", "action": {"type": "replan", "instruction": ""}}"#),
            None
        );
        assert_eq!(
            parse_talk(r#"{"reply": "x", "action": {"type": "add_batch"}}"#),
            None
        );
        assert_eq!(parse_talk("好的，我这就去办"), None);
    }
}
