/**
 * 主智能体给引擎的动作块（v0.10.0 公司实测反馈轮装包后第二轮）——会话里的代码块渲染件，
 * 会话插件 `session.command-center-action-note` 的内容件（内核里只放描述符，同方案卡片）。
 *
 * 接管代码块语言 `jishu-action`（`rust:command_center/talk.rs` 的 `ACTION_BLOCK_LANGUAGE`）：主智能体
 * （分派者）回答人时，要引擎做事就在末尾附一个这种代码块，内容是一个 JSON 对象，四选一：
 *
 *   { type: "instruct", step, text } / { type: "replan", instruction } / { type: "add_batch", instruction }
 *   / { type: "plan", acceptance }（在会话里发起的任务：定下验收标准、交给引擎去出方案）
 *
 * 给人看的是一行「它的决定」，不摊开 JSON。
 */
import { useTranslation } from "react-i18next";

interface LeadActionDoc {
  type?: unknown;
  step?: unknown;
  text?: unknown;
  instruction?: unknown;
  acceptance?: unknown;
}

/** 主智能体给引擎的动作块（```jishu-action）：按类型写成一句话。 */
export function LeadActionNote({ code }: { code: string }) {
  const { t } = useTranslation();
  let parsed: LeadActionDoc | null = null;
  try {
    parsed = JSON.parse(code) as LeadActionDoc;
  } catch {
    parsed = null;
  }
  const rawType = typeof parsed?.type === "string" ? parsed.type : "";
  const type = ["instruct", "replan", "add_batch", "plan"].includes(rawType) ? rawType : "";
  const step = typeof parsed?.step === "string" || typeof parsed?.step === "number" ? String(parsed.step) : "";
  const text = typeof parsed?.text === "string" ? parsed.text : "";
  const instruction = typeof parsed?.instruction === "string" ? parsed.instruction : "";
  const acceptance = typeof parsed?.acceptance === "string" ? parsed.acceptance.trim() : "";
  const line =
    type === "instruct" && step
      ? t("sessions.leadAction.instruct", { step, text })
      : type === "replan" && instruction
        ? t("sessions.leadAction.replan", { instruction })
        : type === "add_batch" && instruction
          ? t("sessions.leadAction.addBatch", { instruction })
          : type === "plan"
            ? acceptance
              ? t("sessions.leadAction.plan", { acceptance })
              : t("sessions.leadAction.planBlank")
            : t("sessions.leadAction.unknown");
  return (
    <p className="my-1 rounded-md border border-border/60 bg-muted/40 px-2 py-1 text-xs text-muted-foreground" data-lead-action={type || "unknown"} data-lead-action-raw={rawType || undefined}>
      {line}
    </p>
  );
}
