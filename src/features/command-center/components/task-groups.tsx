/**
 * 任务分组的两个小件（v0.10.3 需求19）。单独成文件只是为了让 `task-list.tsx` 不再长个：
 * - [`TaskGroupCreateDialog`]：右键「加入分组」→「新建分组…」弹的起名框（回车建、Esc / 点遮罩取消）。
 * - [`GroupNameInput`]：分组标题条的行内改名输入框（回车保存、Esc 取消、点别处保存；空白存不了——
 *   与任务改名「重命名」是同一套交互，需求20 的规矩）。
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { InlineRenameInput } from "./inline-rename-input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/** 新建分组的起名框。提交的名字是原样（trim / 截断由后端口径管，前端失败时把话浮到列表顶上）。
 *  由调用方按需挂载（要开才挂）：草稿从挂载那一刻的空字符串起，卸载即丢。 */
export function TaskGroupCreateDialog({
  busy,
  onCancel,
  onSubmit,
}: {
  /** 建分组的那一下在途（后端回来之前按钮不重复点）。 */
  busy: boolean;
  onCancel: () => void;
  /** 回车 / 点「创建」：把输入的名字原样交出去。 */
  onSubmit: (name: string) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  // 挂上就聚焦（等一拍：弹层还在进出场时聚焦会被抢走）。
  useEffect(() => {
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, []);
  const submit = () => {
    const name = draft.trim();
    if (!name || busy) return;
    onSubmit(name);
  };
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <DialogContent className="sm:max-w-sm" data-task-group-create-dialog>
        <DialogHeader>
          <DialogTitle>{t("commandCenter.list.newGroupTitle")}</DialogTitle>
          <DialogDescription>{t("commandCenter.list.newGroupHint")}</DialogDescription>
        </DialogHeader>
        <Input
          data-task-group-name-input
          ref={inputRef}
          value={draft}
          maxLength={60}
          placeholder={t("commandCenter.list.groupNamePlaceholder")}
          aria-label={t("commandCenter.list.groupNameInputAria")}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              submit();
            }
          }}
        />
        <DialogFooter>
          {/* 「取消 / 关闭」是同一种次级按钮：描边（取消钮守卫的规矩，variant 必须显式 outline）。 */}
          <Button variant="outline" onClick={onCancel} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button onClick={submit} disabled={busy || draft.trim() === ""}>
            {t("commandCenter.list.newGroupGo")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * 分组标题条的行内改名输入框：回车保存、Esc 取消、点别处（真指针按下在框外）也算保存；空白的名字存不了——
 * 回车时留着让人接着写，点别处时放弃恢复原名。挂上就聚焦并全选，一次。名字没变（点开又点别处）
 * 不调命令，只收起（与任务改名同一省调用，E(需求20)-3 的规矩）。
 *
 * 收尾规则与任务改名是同一份（2026-12-26 修复轮 P-8 起直接用共用件 InlineRenameInput——「点别处」
 * 不靠 blur 判的根因与修法见 inline-rename-input.tsx 文件头；此前这里各自抄了一份，任务那份真机复现了
 * 焦点还原把 blur 当提交、编辑框闪现即收，这份同构、同病）。名字长度不在这里截（与原实现一致，归后端口径）。
 */
export function GroupNameInput({
  initial,
  onCommit,
  onCancel,
}: {
  initial: string;
  /** 提交改名；返回 false = 空白存不了，编辑框留着（点别处时由调用方收起恢复原名）。 */
  onCommit: (draft: string) => boolean;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  return (
    <InlineRenameInput
      initial={initial}
      onCommit={onCommit}
      onCancel={onCancel}
      title={t("commandCenter.list.groupNameHint")}
      ariaLabel={t("commandCenter.list.groupNameInputAria")}
      className="min-w-0 max-w-48 flex-1 text-2xs font-medium text-foreground"
      dataAttr={{ "data-task-group-rename-input": "" }}
    />
  );
}
