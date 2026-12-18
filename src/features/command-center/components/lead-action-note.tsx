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
 *
 * 「调整方案」「安排下一批」这两种的文字可能整段很长（v0.10.2 需求15 第 1 条，决策 E4）：超过两行或
 * 160 字默认折叠——只留第一句（到第一个句号或分号，最多 60 字）和一个「展开」；展开在原地看全文、
 * 保留换行，再点一下收起。短的不折，和以前完全一样。话术里也要求交「调整方案」时只写要点、不把整份
 * 方案抄进去（完整方案本来就该在重出方案时输出）——折叠是兜底，不是替代。
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";

interface LeadActionDoc {
  type?: unknown;
  step?: unknown;
  text?: unknown;
  instruction?: unknown;
  acceptance?: unknown;
}

/** 折叠的门槛：超过两行或 160 字（决策 E4）。 */
export const LEAD_ACTION_FOLD_CHARS = 160;
/** 「两行」按换行数：两个换行就是三行。 */
export const LEAD_ACTION_FOLD_LINES = 2;
/** 折起来时最多留多少字。 */
export const LEAD_ACTION_HEAD_CHARS = 60;

/** 这段文字要不要默认折叠。 */
export function leadActionFoldable(text: string): boolean {
  return text.length > LEAD_ACTION_FOLD_CHARS || text.split("\n").length > LEAD_ACTION_FOLD_LINES;
}

/**
 * 折起来时留的那一句：到第一个句号 / 分号为止（换行也算一句的界——多行的文字只留第一行），
 * 最多 60 字。截在半句上时末尾补省略号；整句收完（。/；）就不补。
 */
export function leadActionHead(text: string): string {
  const boundary = text.search(/[。；\n]/);
  const cut = boundary >= 0 && boundary < LEAD_ACTION_HEAD_CHARS ? text.slice(0, boundary + 1) : text.slice(0, LEAD_ACTION_HEAD_CHARS);
  const head = cut.replace(/\n+$/, "").trimEnd();
  return /[。；]$/.test(head) ? head : `${head}…`;
}

/** 主智能体给引擎的动作块（```jishu-action）：按类型写成一句话；「调整方案」「安排下一批」超长默认折叠。 */
export function LeadActionNote({ code }: { code: string }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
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
  // 只有「调整方案」「安排下一批」这两种折（第 1 条第 1 点）；「第 N 步这样做」是人交代的话，照旧整行。
  const folds = (type === "replan" || type === "add_batch") && leadActionFoldable(instruction);
  const shownInstruction = folds && !expanded ? leadActionHead(instruction) : instruction;
  const line =
    type === "instruct" && step
      ? t("sessions.leadAction.instruct", { step, text })
      : type === "replan" && instruction
        ? t("sessions.leadAction.replan", { instruction: shownInstruction })
        : type === "add_batch" && instruction
          ? t("sessions.leadAction.addBatch", { instruction: shownInstruction })
          : type === "plan"
            ? acceptance
              ? t("sessions.leadAction.plan", { acceptance })
              : t("sessions.leadAction.planBlank")
            : t("sessions.leadAction.unknown");
  return (
    <p
      className={cn("my-1 rounded-md bg-fill px-2 py-1 text-xs text-muted-foreground", folds && expanded && "whitespace-pre-wrap")}
      data-lead-action={type || "unknown"}
      data-lead-action-raw={rawType || undefined}
      data-lead-action-folded={folds && !expanded ? "true" : undefined}
    >
      {line}
      {folds && (
        <button
          type="button"
          className="ml-1 shrink-0 text-xs text-muted-foreground underline underline-offset-2 transition-fast hover:text-foreground"
          data-lead-action-fold=""
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          {t(expanded ? "sessions.leadAction.collapse" : "sessions.leadAction.expand")}
        </button>
      )}
    </p>
  );
}
