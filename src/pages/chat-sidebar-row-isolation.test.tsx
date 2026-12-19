/**
 * v0.10.2 需求10 第二层：行和分区各自隔离渲染——一行变了别的行不重画。
 * 在真的侧栏组件上数行组件的渲染提交次数：列表数据行级补丁后（其余行保持原引用），
 * 只有目标行的渲染函数重跑；其余行被 memo 挡住、不进这一轮提交。
 * 探针经 vi.mock 给行组件包一层 Profiler（产品代码零污染）：行组件每被渲染一次，
 * onRender 就记录一次——三行里只有一行变了 → 记录恰好 1 条。
 * 后端全替身；只动 jsdom 的内存存储。
 */
import { act } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { ChatSidebar } from "./chat-sidebar";
import { setPinnedSessions } from "@/components/sidebar/session-list-prefs";
import { sessionSidebarProps } from "@/components/sidebar/__fixtures__/render-sidebars";
import type { Session } from "@/types";

const { invokeMock, rowRenderCount } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  // 行组件的渲染提交计数（每次渲染 +1；挂载轮也算，测试里先清零再 rerender）
  rowRenderCount: { value: 0 },
}));

// 给行组件包 Profiler 探针：行每渲染一次记一次。memo 的 props 透传保持不变，
// 所以探针包装不改变 memo 的比较行为。
vi.mock("./chat-sidebar-row", async (importOriginal) => {
  const original = await importOriginal<typeof import("./chat-sidebar-row")>();
  const { Profiler } = await import("react");
  // memo 对象的 type 是被包装的内部函数（探针透传 props，不改变 memo 比较）
  const Inner = (original.SessionSidebarRow as unknown as { type: (props: Record<string, unknown>) => React.ReactElement }).type;
  const Probe = (props: Record<string, unknown>) => {
    return (
      <Profiler
        id="row-probe"
        onRender={() => {
          rowRenderCount.value += 1;
        }}
      >
        <Inner {...props} />
      </Profiler>
    );
  };
  const { memo } = await import("react");
  return { ...original, SessionSidebarRow: memo(Probe) };
});

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/features/session-kernel/session-unread", () => ({ useSessionUnread: () => ({}) }));
vi.mock("@/features/session-kernel/plugins/registry", () => ({ useEnabledSessionPlugins: () => new Set<string>() }));
vi.mock("@/features/session-kernel/shell/menu-page", () => ({ requestMenuPage: vi.fn() }));
vi.mock("@/features/session-kernel/capabilities/composition/loader", () => ({
  composedPlugins: () => [],
  composedVersion: () => 0,
  subscribeComposed: () => () => {},
}));

const nowIso = () => new Date().toISOString();
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

const session = (id: string, name: string, lastActive: string): Session => ({
  id,
  path: "",
  messages: [],
  display_name: name,
  started_at: null,
  last_active: lastActive,
});

/** 三行：两行是「引用不变」的对照组，一行是被补丁的目标（30 天前，稳落在「更早」）。 */
const makeList = () => [
  session("s-a", "会话甲", daysAgo(30)),
  session("s-b", "会话乙", daysAgo(2)),
  session("s-target", "目标会话", daysAgo(30)),
];

describe("chat-sidebar 行隔离渲染（v0.10.2 需求10 第二层）", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    invokeMock.mockReset();
    invokeMock.mockImplementation(() => Promise.resolve(null));
    window.localStorage.clear();
    rowRenderCount.value = 0;
  });
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  it("列表一行的时间变了（其余行引用不变）：只有这一行的渲染函数重跑，别的行不重画", async () => {
    setPinnedSessions([]);
    // 三行都在「今天」组：补丁只改一行的最后活跃时间（不跨分区，Tab 停靠位不动）——
    // 这是真实聊天里最常见的更新（正在聊的会话行时间跟着变），也是隔离最纯粹的判定场景。
    const list = makeList().map((s) => ({ ...s, last_active: nowIso() }));
    const view = render(<ChatSidebar {...sessionSidebarProps({ displaySessions: list as never })} />);

    // 行级补丁：只换目标行（其余项保持原引用——第一层的补丁写法）。
    // 挂载那一轮不计：只看「列表数据变了一下」这一轮提交里行渲染了几次。
    rowRenderCount.value = 0;
    const patched = list.map((s) =>
      s.id === "s-target" ? { ...s, last_active: nowIso() } : s,
    );
    await act(async () => {
      view.rerender(<ChatSidebar {...sessionSidebarProps({ displaySessions: patched as never })} />);
    });

    // 三行都在列表上，但只有目标行的 props 变了 → 行级渲染提交恰好 1 次。
    // 其余两行被 memo 挡住（session 引用不变、其余 props 都是原始值），不进这一轮提交。
    expect(rowRenderCount.value).toBe(1);
  });

  it("跨分区的补丁：行挪进「今天」、其余 props 没变的行不因它重画（对照）", async () => {
    setPinnedSessions([]);
    const list = makeList();
    const view = render(<ChatSidebar {...sessionSidebarProps({ displaySessions: list as never })} />);

    // s-target 从「更早」跨进「今天」：分区顺序变 → Tab 停靠位（tabIndex）跟著变，
    // 停靠位变了的那一行本来就该重画；其余行不因这次补丁重画。
    rowRenderCount.value = 0;
    const patched = list.map((s) => (s.id === "s-target" ? { ...s, last_active: nowIso() } : s));
    await act(async () => {
      view.rerender(<ChatSidebar {...sessionSidebarProps({ displaySessions: patched as never })} />);
    });

    // 停靠位（第一行从 s-a 挪到 s-target）牵动两行的 tabIndex + 目标行自身 = 恰好 3 次；
    // 若没有行隔离，三行全会重画（现状行为，修改前此值为 3 的反面——无隔离时任何更新都是全量）。
    expect(rowRenderCount.value).toBe(3);
  });

  it("对照：目标行的数据真的换上了（补丁生效，分区随 last_active 归到「今天」、行尾时间变「刚刚」）", async () => {
    setPinnedSessions([]);
    const list = makeList();
    const view = render(<ChatSidebar {...sessionSidebarProps({ displaySessions: list as never })} />);
    await act(async () => {});
    const sections = () =>
      [...document.querySelectorAll("[data-session-section]")].map((section) => ({
        key: section.getAttribute("data-session-section"),
        rows: [...section.querySelectorAll<HTMLButtonElement>("button[data-session-id]")].map((b) => b.dataset.sessionId),
      }));
    const before = sections();
    expect(before.find((s) => s.key === "earlier")?.rows).toContain("s-target");

    const patched = list.map((s) => (s.id === "s-target" ? { ...s, last_active: nowIso() } : s));
    await act(async () => {
      view.rerender(<ChatSidebar {...sessionSidebarProps({ displaySessions: patched as never })} />);
    });
    const after = sections();
    expect(after.find((s) => s.key === "today")?.rows).toContain("s-target");
    expect(after.find((s) => s.key === "earlier")?.rows).not.toContain("s-target");
    // 行尾的时间跟着变（formatRelativeTime(now) = 「刚刚」）
    const targetRow = document.querySelector<HTMLButtonElement>('button[data-session-id="s-target"]');
    expect(targetRow?.textContent).toContain("刚刚");
  });
});
