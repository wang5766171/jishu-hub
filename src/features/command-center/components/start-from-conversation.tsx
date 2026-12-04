/**
 * 在会话里直接发起任务（v0.10.0 需求2 装包后第七轮反馈第 1 条，用户原话：「进入任务控制台，默认改为进入
 * 会话tab，可以通过会话直接发起任务」；裁决：「是取默认值，只是现在任务发起有做什么和验收标准，如果用户的
 * 会话中提炼不出验收标准，agent需要问一下用户，用户可以让选择不填」）。
 *
 * 「会话」页签里没选任务时显示：一句话输入框。发出去 = 按新建任务的默认值建一个任务（`useCreateTaskDefaults`），
 * 那句话同时是任务目标和主智能体会话的第一句；接着页面落到这个任务的会话上——主智能体先和用户确认
 * 验收标准（提炼不出来就问一次，用户可以不填），再出方案。想要项目范围之类的可选项，走下面的「填写表单」。
 */
import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUp, ClipboardList } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useActionState } from "../use-action-state";
import { useCommandCenter } from "../use-command-center";
import { useCreateTaskDefaults } from "../use-create-task-defaults";
import { InlineNotice } from "./inline-notice";

/** 输入框的写法和会话页的输入框同一套类名（多行、回车发送、Shift+回车换行）。 */
const TEXTAREA_CLASS =
  "max-h-40 min-h-[2.75rem] w-full resize-none bg-transparent px-1 py-2 text-sm outline-none placeholder:text-muted-foreground disabled:opacity-50";

export function StartFromConversation() {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const action = useActionState();
  const { ready, noUsableAgent, defaults } = useCreateTaskDefaults();
  const [text, setText] = useState("");
  const busy = action.pending !== null;
  const canSend = ready && defaults !== null && text.trim() !== "" && !busy;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSend || defaults === null) return;
    const goal = text.trim();
    void action.run("start", async () => {
      await cc.startTaskFromConversation({ ...defaults, goal, acceptance: null });
    });
  };

  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-5 px-6 py-10" data-command-center-start="">
      <div className="w-full max-w-2xl">
        <h2 className="text-lg font-semibold text-foreground">{t("commandCenter.start.title")}</h2>
        <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">{t("commandCenter.start.hint")}</p>
      </div>
      <form
        onSubmit={submit}
        noValidate
        className="flex w-full max-w-2xl flex-col gap-2 rounded-xl border border-border bg-card p-2 shadow-xs"
        data-command-center-start-form=""
      >
        <textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            // 回车发送、Shift+回车换行；输入法组合中的回车不算。
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
          placeholder={t("commandCenter.start.placeholder")}
          aria-label={t("commandCenter.start.aria")}
          rows={3}
          autoFocus
          className={TEXTAREA_CLASS}
          data-command-center-start-input=""
        />
        <div className="flex items-center justify-between gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-muted-foreground"
            onClick={() => cc.startCreating()}
          >
            <ClipboardList className="h-3.5 w-3.5" />
            {t("commandCenter.start.viaForm")}
          </Button>
          <Button type="submit" size="icon-sm" disabled={!canSend} aria-label={t("commandCenter.start.send")} data-command-center-start-send="">
            <ArrowUp className="h-4 w-4" />
          </Button>
        </div>
      </form>
      {noUsableAgent && <InlineNotice tone="info">{t("commandCenter.start.noAgent")}</InlineNotice>}
      {action.error !== null && <InlineNotice tone="error">{action.error}</InlineNotice>}
    </div>
  );
}
