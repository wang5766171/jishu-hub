/**
 * 行内改名输入框（任务改名 v0.10.3 需求20 / 分组改名 v0.10.3 需求19 共用一件；2026-12-26
 * 集中测试修复轮 B P-8 起独立成文件——task-list.tsx 与 task-groups.tsx 各自那一份是同一个
 * 组件抄两遍，修一处漏一处）。
 *
 * 交互：回车保存、Esc 取消、点别处也算保存；空名字、只有空格的名字存不了——回车时留着
 * 让人接着写，点别处时放弃恢复原名。挂上就聚焦并全选，一次。名字没变（点开又点别处）
 * 不调命令，只收起（E(需求20)-3 的省调用规矩，调用方自己判）。
 *
 * 「点别处」**不靠 blur 判**（2026-12-26 集中测试 P-8，真机 6 条 × 2 遍复现：右键「重命名」
 * 后编辑框从不出现）。根因：Radix 菜单收起时会把焦点还原给菜单打开前的那个元素，这个还原
 * 挂在 FocusScope 的卸载清理里、还带着一层 setTimeout(0)（@radix-ui/react-focus-scope
 * dist/index.js 的 unmount 分支），而菜单收起有出场动画、卸载因此晚一拍——恰好把刚聚焦的
 * 输入框的焦点抢走，那一刻的 blur 被当成「点别处」提交上去（名字没变 → 编辑框原地收起，
 * 真机上闪一下就没了）。2026-12-23 的 setTimeout(0) 聚焦修法只防得住「还原先到」的时序，
 * 防不住「还原晚到」的这一拍（出场动画把它推后了）。
 *
 * 改成两条互相独立的收尾路，不跟还原抢时序：
 * - **真指针动作**（document 捕获阶段听 pointerdown）：按下点在输入框外才算「点别处」，
 *   提交；Radix 的焦点还原没有指针动作，永远不会走这条路。
 * - **失焦**：只认键盘 Tab 走人（提交）；其余失焦（焦点还原、窗口失活这类没有指针也没有
 *   按键的）把焦点领回来接着编辑——领回不重新全选，草稿与光标位置不动。连续几次都领不回
 *   （上限防御）就不再抢，编辑框留在原地，人可以自己点进去。
 */
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

/** 名字的上限：与建任务时一致——取目标第一行截 40 个字（确认88；v0.10.3 需求20）。 */
export const TASK_TITLE_MAX_CHARS = 40;

/**
 * 重命名的名字截断：超过 40 个字时截到 39 个字 + 省略号，与建任务时的初始标题同一条口径
 * （后端 `truncate_chars`；两边一致，方案落地的「改过没有」判断也按同一条口径重算）。
 * 按字（码点）截，不切坏多字节字符。
 */
export function truncateTaskTitle(text: string, maxChars = TASK_TITLE_MAX_CHARS): string {
  let total = 0;
  for (const _ of text) {
    total += 1;
    if (total > maxChars) break;
  }
  if (total <= maxChars) return text;
  const chars: string[] = [];
  let index = 0;
  for (const ch of text) {
    if (index >= maxChars - 1) break;
    chars.push(ch);
    index += 1;
  }
  return chars.join("") + "…";
}

/** 焦点领不回来时最多再试几次（上限防御：不跟不知来历的抢焦点方打无限架）。 */
const REFOCUS_MAX_ATTEMPTS = 5;

export function InlineRenameInput({
  initial,
  onCommit,
  onCancel,
  ariaLabel,
  title,
  maxLength,
  className,
  dataAttr,
}: {
  initial: string;
  /** 提交改名；返回 false = 空白存不了，编辑框留着（点别处时由本组件收起恢复原名）。 */
  onCommit: (draft: string) => boolean;
  onCancel: () => void;
  ariaLabel: string;
  /** 悬浮提示（回车保存 / Esc 取消 / 点别处保存那一句）。 */
  title?: string;
  maxLength?: number;
  className?: string;
  /** data-* 标记原样透传（data-task-rename-input / data-task-group-rename-input）。 */
  dataAttr?: Record<string, string>;
}) {
  const [draft, setDraft] = useState(initial);
  const inputRef = useRef<HTMLInputElement | null>(null);
  /** 最新草稿与回调的镜像：document 级监听注册一次，提交时读镜像（不用过期的闭包值）。 */
  const draftRef = useRef(initial);
  const commitRef = useRef(onCommit);
  const cancelRef = useRef(onCancel);
  useEffect(() => {
    draftRef.current = draft;
    commitRef.current = onCommit;
    cancelRef.current = onCancel;
  });
  /** 收尾只做一次的记号：提交 / 取消过之后，同一拍里再来的失焦、指针事件都不再收尾。 */
  const closedRef = useRef(false);
  /** 刚按过的键（失焦用它分「键盘 Tab 走人」和「被抢走焦点」——前一种要照旧提交）。 */
  const lastKeyRef = useRef("");
  /** 焦点领回的尝试次数（真拿到焦点时清零）。 */
  const refocusAttemptsRef = useRef(0);
  useEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    // Radix 关菜单时会把焦点还原给触发行（还原晚到时抢得过同步聚焦）：挂上等一拍先聚焦一次，
    // 被抢走的由失焦那头的「领回」补（blur 不再当「点别处」，见 onBlur）。
    const timer = window.setTimeout(() => {
      node.focus();
      node.select();
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);
  // 点别处（真指针按下在输入框外）：提交；空白（存不了的那类）放弃恢复原名。
  useEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (closedRef.current) return;
      if (target instanceof Node && node.contains(target)) return;
      closedRef.current = true;
      if (!commitRef.current(draftRef.current)) cancelRef.current();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, []);
  return (
    <input
      {...dataAttr}
      ref={inputRef}
      value={draft}
      maxLength={maxLength}
      title={title}
      aria-label={ariaLabel}
      onChange={(event) => setDraft(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onFocus={() => {
        refocusAttemptsRef.current = 0;
      }}
      onKeyDown={(event) => {
        lastKeyRef.current = event.key;
        if (event.key === "Enter") {
          event.preventDefault();
          // 回车保存；空白存不了（返回 false）时编辑框留着让人接着写。
          if (closedRef.current || onCommit(draft)) closedRef.current = true;
        } else if (event.key === "Escape") {
          // 取消：不存，恢复显示原来的名字。
          event.preventDefault();
          closedRef.current = true;
          onCancel();
        }
        // Tab 走人的收尾在 onBlur（真失焦才算数）。
      }}
      onBlur={() => {
        // 失焦分三种：真「点别处」已在 pointerdown 收尾（closedRef 挡住重复）；键盘 Tab 走人
        // 在这里提交（键盘把焦点挪去别处，与旧口径一致——不然键盘用户会被领回死锁在编辑框里）；
        // 其余失焦——Radix 菜单收起的焦点还原、窗口失活这类没有指针也没有按键的——把焦点
        // 领回来接着编辑（P-8：这一拍抢走焦点不该当成「点别处」提交）。
        if (closedRef.current) return;
        if (lastKeyRef.current === "Tab") {
          closedRef.current = true;
          if (!onCommit(draft)) onCancel();
          return;
        }
        if (refocusAttemptsRef.current < REFOCUS_MAX_ATTEMPTS) {
          refocusAttemptsRef.current += 1;
          window.setTimeout(() => {
            const current = inputRef.current;
            if (!current || closedRef.current) return;
            if (document.activeElement === current) return;
            // 领回不 select()：编辑中的草稿与光标位置不动（重新全选会把人写了一半的字覆盖掉）。
            current.focus();
          }, 0);
          return;
        }
        // 连续几次都领不回来：不再抢，留着编辑框让人自己点进去（不提交、不取消）。
      }}
      className={cn("bg-transparent text-left outline-none", className)}
    />
  );
}
