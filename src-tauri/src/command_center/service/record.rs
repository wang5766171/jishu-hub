//! 记录工具交来的结果：分派者经 `jishu_action` 工具交来的动作（`record_lead_tool_action`）、
//! 执行者经 `jishu_step_result` 工具报的步骤结果（`record_step_tool_result`）。按会话号认，
//! 认下的记在那条追踪上，回合结束时随现场交给收场的那一段去执行。
//!
//! 从 `service.rs` 搬过来的，函数体原样（收尾项 D20，纯重构）。状态还在原来的结构体里
//! （在册会话 `Tracked` 上的记录）。

use super::*;

impl CommandCenterService {
    /// 分派者经 `jishu_action` 工具交来一个动作（随包扩展 `jishu-lead-action.ts` → hub_invoke 桥的 `lead_action`）。
    /// 按**会话号**认：不是在追踪的分派者会话 → 说明原因（工具结果原样
    /// 回给它）；动作认不出 → 给它一句它好改的话。记在这个会话上，这一轮结束时随回复一起交给
    /// [`Self::finish_lead_reply`] 逐个执行。返回给它的回执。
    ///
    /// 回「已交给引擎」得是真的（v0.10.0 终审 Z-P1-5）：这个动作回合结束时有人来取，只在**人在和它说话的那一轮**
    /// （[`Runtime::lead_turns`] 里有这个任务）。引擎自己问它的轮次（出方案 / 复核 / 处置，回答是整段 JSON）
    /// 里调了这个工具，以前照收照回执、回合一结束就被清掉——回了「已交给引擎」却什么都没做。现在认出
    /// 「引擎正在问它」就回绝并告诉它这一轮该怎么答，什么都不记；没有人在和它说话的那一轮同理。
    ///
    /// 同一轮里交多次（用户一句话要两件事）：按调用先后逐个执行（v0.10.0 终审 Z-P1-6，以前只做最后一个）。
    /// `plan` 例外——它只对「还没有方案」的任务有意义，同一轮里交两次只能是改了主意，以后一次为准。
    /// 带了**完整方案**的 plan（v0.10.1「出方案改成一段」第一段）不在这里记：校验落地要读写档案库
    /// （异步），同步的守卫（会话、轮次）在这里过掉之后交给调用方起独立任务去做，回执由落地的
    /// 结果决定（[`LeadToolReceipt::HandedPlan`]）。落了地之后（[`crate::command_center::launcher::Tracked::plan_landed`]）
    /// 再交 plan——验收标准或方案都一样——当场回绝：这个任务已经有方案了。
    pub fn record_lead_tool_action(
        &self,
        session_id: &str,
        action: serde_json::Value,
    ) -> Result<crate::command_center::talk::LeadToolReceipt, String> {
        let parsed = crate::command_center::talk::parse_lead_tool_action(&action)?;
        let mut rt = self.lock_rt();
        let key = rt.canonical_key(session_id).ok_or_else(|| {
            "这个会话不是任务的主智能体会话：jishu_action 只在任务指挥台里主智能体（分派者）的会话中有用".to_string()
        })?;
        let task_id = rt
            .sessions
            .get(&key)
            .filter(|tracked| tracked.role == Role::Dispatcher)
            .map(|tracked| tracked.task_id.clone())
            .ok_or_else(|| "这个会话不是主智能体（分派者）的会话，动作没有交上".to_string())?;
        if rt.pending_dispatch.contains_key(&task_id) {
            return Err(
                "引擎正在问你：这一轮直接按本轮要求的格式回答，不要调用 jishu_action（它只在人和你商量时用），动作没有交上"
                    .to_string(),
            );
        }
        if !rt.lead_turns.contains_key(&task_id) {
            return Err(
                "现在没有人在和你商量，动作没有交上：jishu_action 只在人在会话里和你说话的那一轮有用".to_string(),
            );
        }
        let tracked = rt
            .sessions
            .get_mut(&key)
            .ok_or_else(|| "这个会话不是主智能体（分派者）的会话，动作没有交上".to_string())?;
        if matches!(parsed, crate::command_center::talk::TalkAction::Plan { .. }) {
            // 这个任务已经有方案了（对话里交上来的已经落了地）：回它原因，不记录。
            if tracked.plan_landed {
                return Err(
                    "这个任务已经有方案了，这次没有改；要调整请交 replan（调整还没开始的步骤）"
                        .to_string(),
                );
            }
            if matches!(
                parsed,
                crate::command_center::talk::TalkAction::Plan { plan: Some(_), .. }
            ) {
                // 完整方案不记动作：会话与轮次的守卫上面已经过了，校验落地交给调用方
                // 起独立任务做（它要读写档案库，连接循环里不做档案库操作）。
                // 就在这一刻（不等落地结果）把这一轮之前记下的 plan 动作作废、记「落地进行中」：
                // 交完方案这一轮可能马上就结束（它收个尾，或者人点了停止），回合结束的收尾
                // 若还拿着旧的「只带验收标准」动作去请分派者出方案，落地那头会被比较后再写
                // 挡掉、整个流程退回两段（第二段 0(a)）。
                tracked.plan_landing = true;
                tracked.tool_actions.retain(|kept| {
                    !matches!(kept, crate::command_center::talk::TalkAction::Plan { .. })
                });
                return Ok(crate::command_center::talk::LeadToolReceipt::HandedPlan {
                    task_id,
                    action: parsed,
                });
            }
            // 只带验收标准：照旧记录，这一轮结束走「请分派者出方案」（兜底）。
            let mut receipt = crate::command_center::talk::describe_lead_action(&parsed);
            let replaced = tracked.tool_actions.iter().any(|earlier| {
                matches!(
                    earlier,
                    crate::command_center::talk::TalkAction::Plan { .. }
                )
            });
            tracked.tool_actions.retain(|earlier| {
                !matches!(
                    earlier,
                    crate::command_center::talk::TalkAction::Plan { .. }
                )
            });
            if replaced {
                receipt.push_str("（这一轮之前交的验收标准作废，以这次为准）");
            }
            tracked.tool_actions.push(parsed);
            return Ok(crate::command_center::talk::LeadToolReceipt::Done(receipt));
        }
        // 「给某一步补一句话」当场就做、回执照实际结果说（2026-12-14 公司体验反馈第 7 条）：不进
        // `tool_actions`，交给调用方起独立任务去做（同带完整方案的 plan——要读写档案库、起一轮，连接循环里不等）。
        // 以前先回「已交给引擎」、这一轮结束才去做：那一步已经做完时做不成，原因只进任务的时间线，主智能体
        // 看不到，接着说「已经转给执行者了」。同一轮里同一句交了两遍只做一次：第二遍照回「交上了」。
        if let crate::command_center::talk::TalkAction::Instruct { step, text } = &parsed {
            let again = tracked
                .tool_instructs
                .iter()
                .any(|(earlier_step, earlier_text)| earlier_step == step && earlier_text == text);
            if !again {
                tracked.tool_instructs.push((step.clone(), text.clone()));
            }
            return Ok(if again {
                crate::command_center::talk::LeadToolReceipt::Done(
                    crate::command_center::talk::describe_lead_action(&parsed),
                )
            } else {
                crate::command_center::talk::LeadToolReceipt::HandedInstruct {
                    task_id,
                    action: parsed,
                }
            });
        }
        // 九个调度动作（v0.10.2 需求15 批次02）同样当场就做（`land_handed_scheduling_tool`），
        // 不进 `tool_actions`；同一轮里同一个动作交了两遍只做一次（同「补一句话」）。
        if let crate::command_center::talk::TalkAction::Scheduling(action) = &parsed {
            let again = tracked.tool_schedulings.contains(action);
            if !again {
                tracked.tool_schedulings.push(action.clone());
            }
            return Ok(if again {
                crate::command_center::talk::LeadToolReceipt::Done(
                    crate::command_center::talk::describe_lead_action(&parsed),
                )
            } else {
                crate::command_center::talk::LeadToolReceipt::HandedScheduling {
                    task_id,
                    action: action.clone(),
                }
            });
        }
        // 安排下一批（v0.10.3 需求2，02 文末「补充」）：受理时先判前置（它只给走完的任务用）——
        // 查任务状态要读档案库（异步），不在这里做；不记动作，交给调用方起独立任务
        // （[`Self::land_handed_add_batch_tool`]），回执由前置判断的结果决定。
        if let crate::command_center::talk::TalkAction::AddBatch { .. } = &parsed {
            return Ok(
                crate::command_center::talk::LeadToolReceipt::HandedAddBatch {
                    task_id,
                    session_id: session_id.to_string(),
                    action: parsed,
                },
            );
        }
        let receipt = crate::command_center::talk::describe_lead_action(&parsed);
        tracked.tool_actions.push(parsed);
        Ok(crate::command_center::talk::LeadToolReceipt::Done(receipt))
    }

    /// 执行者经 `jishu_step_result` 工具上报步骤结果（随包扩展 `jishu-step-result.ts` → hub_invoke 桥的
    /// `step_result`；2026-12-10 反馈第 5 条：只有内置 jishu agent 用工具上报，其它智能体照旧明文）。
    /// 按**会话号**认。内置 jishu agent 在项目里的普通对话也看得到这个工具（标记按进程给，分不出哪条
    /// 会话是步骤）：不是在追踪的执行者会话时**不按报错处理**，回一句「不需要上报」——按报错处理的话，
    /// 模型会去重试、甚至照指令里的收尾办法把明文标记写进普通对话。那一轮已经收场的，说明原因并回绝
    /// （工具结果原样回给它，它等下一轮指令再报，步骤不会挂死）。认下的记在这个会话上，回合结束时随
    /// 现场交给 [`crate::command_center::engine`]，按它收场（优先于回复文字里的明文标记）。同一轮上报多次：以后一次为准。
    /// 返回给它的回执。
    pub fn record_step_tool_result(
        &self,
        session_id: &str,
        result: serde_json::Value,
    ) -> Result<String, String> {
        let mut rt = self.lock_rt();
        let Some(key) = rt.canonical_key(session_id) else {
            return Ok(Self::STEP_RESULT_NOT_A_STEP.to_string());
        };
        let is_step = rt
            .sessions
            .get(&key)
            .is_some_and(|tracked| tracked.role == Role::Executor && tracked.step_id.is_some());
        if !is_step {
            return Ok(Self::STEP_RESULT_NOT_A_STEP.to_string());
        }
        let status = result
            .get("status")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or("jishu_step_result 参数缺 status：填 done（已完成）或 blocked（受阻）")?
            .to_lowercase();
        let reason = result
            .get("reason")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();
        let (done, reason) = match status.as_str() {
            "done" => (true, String::new()),
            "blocked" => (false, reason),
            other => {
                return Err(format!(
                    "status 认不出（{other}）：填 done（已完成）或 blocked（受阻）"
                ));
            }
        };
        let Some(tracked) = rt.sessions.get_mut(&key) else {
            return Ok(Self::STEP_RESULT_NOT_A_STEP.to_string());
        };
        if !(tracked.turn.active && tracked.turn.end.is_none()) {
            return Err("这一轮已经收场，上报没有交上：等引擎的下一轮指令再报".to_string());
        }
        let replaced = tracked.step_result_tool.is_some();
        tracked.step_result_tool =
            Some(crate::command_center::engine::StepToolResult { done, reason });
        Ok(if done {
            "已上报：本步骤已完成。".to_string()
        } else {
            "已上报：受阻，原因会带给任务分派者。".to_string()
        } + if replaced {
            "（这一轮之前上报的结果作废，以这次为准）"
        } else {
            ""
        })
    }

    /// 不是任务步骤的会话调了上报工具时的回话：不叫它重试，也不叫它写任何标记。
    pub(crate) const STEP_RESULT_NOT_A_STEP: &'static str =
        "不需要上报：这个会话不是任务步骤的会话。不用重试，也不用在回复里写任何标记，照常回答用户就好。";
}
