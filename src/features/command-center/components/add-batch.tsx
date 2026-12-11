/**
 * 安排下一批（v0.10.0 任务批次（原「需求3」））：任务详情「步骤」区标题下面的一行输入框。
 *
 * 任务走完（已完成 / 需要处理 / 已取消）后才出现：写一句这一批要做什么，点「安排」，
 * 分派者会接着前面所有批次的结果拆出这一批的步骤（之后和建任务一样过方案确认）。
 * 空内容不提交，在输入框下面提示一句；提交之后的进行中 / 失败由外层（任务详情）那一块
 * 提示，这里只管输入。当前批次还有没结束的步骤时（只可能是「需要你处理」下等答复的
 * 那类）在输入框下面提示一句：安排下一批会先停下它们。
 */
import { useRef, useState, type FormEvent } from "react";import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { InlineNotice } from "./inline-notice";

export interface AddBatchProps {
  taskId: string;
  /** 当前批次里还没结束的步骤数（>0 时给出提示）。 */
  liveCount: number;
  busy: boolean;
  /** 提交（已去掉首尾空格、保证非空）。返回是否成功。 */
  onSubmit: (instruction: string) => Promise<boolean>;
  className?: string;
}

export function AddBatch({ taskId, liveCount, busy, onSubmit, className }: AddBatchProps) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const [emptyTried, setEmptyTried] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const instruction = text.trim();
    if (!instruction) {
      setEmptyTried(true);
      inputRef.current?.focus();
      return;
    }
    void onSubmit(instruction).then((ok) => {
      if (ok) setText("");
    });
  };

  return (
    <div className={cn("flex flex-col gap-1.5", className)} data-add-batch={taskId}>
      <form className="flex items-center gap-1.5" onSubmit={submit} noValidate>
        <Input
          ref={inputRef}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            if (emptyTried && e.target.value.trim() !== "") setEmptyTried(false);
          }}
          placeholder={t("commandCenter.batch.placeholder")}
          aria-label={t("commandCenter.batch.add")}
          aria-invalid={emptyTried || undefined}
          className="h-(--control-h-md) flex-1 text-sm"
          disabled={busy}
          data-add-batch-input
        />
        <Button type="submit" size="sm" disabled={busy} data-add-batch-submit>
          {t("commandCenter.batch.send")}
        </Button>
      </form>
      {emptyTried && (
        <div data-add-batch-empty>
          <InlineNotice tone="error">{t("commandCenter.batch.empty")}</InlineNotice>
        </div>
      )}
      {liveCount > 0 && (
        <p className="text-xs text-muted-foreground" data-add-batch-live={liveCount}>
          {t("commandCenter.batch.hintLive", { count: liveCount })}
        </p>
      )}
    </div>
  );
}
