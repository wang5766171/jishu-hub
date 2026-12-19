/**
 * 主会话页的「Worktree」徽标（v0.10.2 需求16 第一步 1.8）：任务开了 Worktree 模式才有；
 * 点开说明集成分支和每一步的树（备好了写树名，还没备写「树还没备好」）。
 */
import i18n from "@/i18n";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import { LeadWorktreeBadge } from "./lead-worktree-badge";
import { makeDetail, makeStep } from "../__fixtures__/test-data";

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

describe("LeadWorktreeBadge", () => {
  it("任务没开 Worktree 模式时不画", () => {
    const { container } = render(<LeadWorktreeBadge detail={makeDetail()} />);
    expect(container.querySelector("[data-lead-worktree-badge]")).toBeNull();
  });

  it("开着：徽标在，点开写集成分支和每一步的树", () => {
    const detail = makeDetail({
      task: makeDetail().task,
      steps: [
        makeStep({
          id: "task-1-s1",
          title: "写验证码组件",
          position: 1,
          worktree_branch: "1a2b3c4d-s1",
          worktree_path: "D:\\work\\jishu-hub\\.jishu-hub\\worktrees\\1a2b3c4d-s1",
        }),
        makeStep({
          id: "task-1-s2",
          title: "接入登录页",
          position: 2,
          worktree_branch: "1a2b3c4d-ui",
          worktree_path: null,
        }),
      ],
    });
    detail.task.worktree_mode = true;
    detail.task.integration_branch = "main";
    render(<LeadWorktreeBadge detail={detail} />);
    fireEvent.click(screen.getByRole("button", { name: "Worktree" }));
    const panel = document.querySelector("[data-lead-worktree-popover]") as HTMLElement;
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain("集成分支 main");
    expect(panel.textContent).toContain("1a2b3c4d-s1");
    expect(panel.textContent).toContain("1a2b3c4d-ui");
    expect(panel.textContent).toContain("树还没备好");
  });
});
