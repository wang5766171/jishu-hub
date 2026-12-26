// 需求31 页面跳转规范化 B3（R31-7）：指挥台主区的读取期骨架按页签给——
// ① 清单期不再画 <div /> 空主区（闪一块白），画当前页签的目标页骨架；
// ② 「会话」页签的详情/会话信息读取期画会话骨架（与 LeadConversation 读取期同一件 LeadConversationSkeleton），
//    不再画看板骨架（两副骨架的交接就是一次「跳」）；看板页签保留看板骨架。
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import "@/i18n";
import { CommandCenterContext, type CommandCenterState } from "../use-command-center";
import { resetCenterViewForTests, setViewMode } from "../command-center-view";
import { resetLeadFirstMessageForTests } from "../lead-first-message";
import { CommandCenterMain } from "./main";

afterEach(() => {
  cleanup();
  resetCenterViewForTests();
  resetLeadFirstMessageForTests();
});

/** 最小上下文：只要主区分支用的几样（选中 / 清单态 / 详情 / 错误）；`partial` 由调用方盖在默认值上。 */
function stateOf(partial: Partial<CommandCenterState>): CommandCenterState {
  return {
    selectedTaskId: null,
    listLoading: false,
    listError: null,
    detail: null,
    detailError: null,
    closeCreateForm: () => {},
    tasks: [],
    groups: [],
    refresh: async () => {},
    ...partial,
  } as unknown as CommandCenterState;
}

function mount(partial: Partial<CommandCenterState>) {
  return render(
    <CommandCenterContext.Provider value={stateOf(partial)}>
      <CommandCenterMain onOpenSession={async () => {}} />
    </CommandCenterContext.Provider>,
  );
}

describe("指挥台主区骨架按页签给（需求31 B3）", () => {
  it("R31-7 · 清单期主区不画空 <div/>：会话页签画会话骨架（同一副 LeadConversationSkeleton），aria-busy 在", () => {
    const view = mount({ listLoading: true });
    const skeleton = view.container.querySelector("[data-lead-session-skeleton]") as HTMLElement | null;
    expect(skeleton).not.toBeNull();
    expect(skeleton!.getAttribute("aria-busy")).toBe("true");
    expect(skeleton!.querySelector("[data-session-header-skeleton]")).toBeTruthy();
    expect(skeleton!.querySelector("[data-session-messages-skeleton]")).toBeTruthy();
  });

  it("R31-7 · 清单期在看板页签画看板骨架（TaskDetailSkeleton 形状，不是会话骨架）", () => {
    setViewMode("board");
    const view = mount({ listLoading: true });
    expect(view.container.querySelector("[data-task-detail-skeleton]")).toBeTruthy();
    expect(view.container.querySelector("[data-lead-session-skeleton]")).toBeNull();
  });

  it("R31-7 · 选中任务、详情还在读：会话页签画会话骨架（与 LeadConversation 读取期同一件），不再画看板骨架", () => {
    const view = mount({ selectedTaskId: "task-1", listLoading: false, detail: null });
    const skeleton = view.container.querySelector("[data-lead-session-skeleton]") as HTMLElement | null;
    expect(skeleton).not.toBeNull();
    expect(skeleton!.querySelector("[data-session-header-skeleton]")).toBeTruthy();
    expect(view.container.querySelector("[data-task-detail-skeleton]")).toBeNull();
  });
});
