// v0.10.1 需求1 C-8：审批请求醒目化——哪个会话里有事等用户回答，登记一处、几处可见。
// 这里测登记本身（算、合、变没变不通知）、会话头的标记、点标记以后的定位、标签条两头的灯谁要紧。
// 行首黄点在 pages/chat-sidebar.test.tsx；灯色在 titlebar/project-tabs.test.tsx。
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import i18n from "@/i18n";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { stripEdgesOf } from "@/components/titlebar/project-tabs";
import { SessionWaitingPill, locateWaitingPanel } from "@/components/sessions/session-waiting-pill";
import {
  mergeWaiting,
  sessionWaitingSnapshot,
  usePublishSessionWaiting,
  useSessionWaiting,
  waitingFromQueues,
  waitingSessionCount,
  waitingTotal,
} from "./session-waiting";

type WaitingMap = ReturnType<typeof waitingFromQueues>;

const approvals = (...ids: string[]) => ids.map((sessionId) => ({ sessionId }));
const interactions = (...ids: string[]) => ids.map((sessionId) => ({ sessionId }));

/** 一个「会话页」：把自己的两张队列登记进去。 */
function Source({ map }: { map: WaitingMap }) {
  usePublishSessionWaiting(map);
  return null;
}

function Mirror() {
  return <span data-mirror="">{JSON.stringify(useSessionWaiting())}</span>;
}

const mirror = (): WaitingMap => JSON.parse(document.querySelector("[data-mirror]")!.textContent!) as WaitingMap;
const pill = () => document.querySelector("[data-session-waiting]");

describe("waitingFromQueues / waitingSessionCount / mergeWaiting（纯计算）", () => {
  it("两张队列按会话归并：权限审批和提问各记各的数", () => {
    expect(waitingFromQueues(approvals("a", "a", "b"), interactions("a", "c"))).toEqual({
      a: { approvals: 2, interactions: 1 },
      b: { approvals: 1, interactions: 0 },
      c: { approvals: 0, interactions: 1 },
    });
  });

  it("两张队列都空 → 空表；有事等你的会话数按会话数、不按事项数", () => {
    expect(waitingFromQueues([], [])).toEqual({});
    expect(waitingSessionCount(waitingFromQueues(approvals("a", "a"), interactions("a", "c")))).toBe(2);
    expect(waitingSessionCount({})).toBe(0);
  });

  it("mergeWaiting：同一个会话的数相加，合计为 0 的不进结果", () => {
    expect(
      mergeWaiting([
        { a: { approvals: 1, interactions: 0 } },
        {
          a: { approvals: 0, interactions: 2 },
          b: { approvals: 1, interactions: 0 },
          z: { approvals: 0, interactions: 0 },
        },
      ]),
    ).toEqual({ a: { approvals: 1, interactions: 2 }, b: { approvals: 1, interactions: 0 } });
  });

  it("waitingTotal：没有登记算 0", () => {
    expect(waitingTotal(undefined)).toBe(0);
    expect(waitingTotal(null)).toBe(0);
    expect(waitingTotal({ approvals: 2, interactions: 3 })).toBe(5);
  });
});

describe("登记处：几份合成一份，内容没变不通知，撤掉就消失", () => {
  afterEach(cleanup);

  it("登记变化 → 订阅方跟着变；撤掉以后回到空", () => {
    const { rerender } = render(
      <>
        <Source map={{}} />
        <Mirror />
      </>,
    );
    expect(mirror()).toEqual({});
    act(() => {
      rerender(
        <>
          <Source map={{ a: { approvals: 0, interactions: 1 } }} />
          <Mirror />
        </>,
      );
    });
    expect(mirror()).toEqual({ a: { approvals: 0, interactions: 1 } });
    act(() => {
      rerender(<Mirror />);
    });
    expect(mirror()).toEqual({});
  });

  it("同时挂着两个会话页：各登各的，合成一份；一个撤了只少它那一份", () => {
    const { rerender } = render(
      <>
        <Source map={{ a: { approvals: 1, interactions: 0 } }} />
        <Source map={{ a: { approvals: 1, interactions: 2 }, b: { approvals: 0, interactions: 1 } }} />
        <Mirror />
      </>,
    );
    expect(mirror()).toEqual({ a: { approvals: 2, interactions: 2 }, b: { approvals: 0, interactions: 1 } });
    rerender(
      <>
        <Source map={{ a: { approvals: 1, interactions: 0 } }} />
        <Mirror />
      </>,
    );
    expect(mirror()).toEqual({ a: { approvals: 1, interactions: 0 } });
  });

  it("内容没变：快照还是原来那个对象（订阅方不重渲染）", () => {
    const { rerender } = render(
      <>
        <Source map={{ a: { approvals: 0, interactions: 1 } }} />
        <Mirror />
      </>,
    );
    const before = sessionWaitingSnapshot();
    act(() => {
      rerender(
        <>
          <Source map={{ a: { approvals: 0, interactions: 1 } }} />
          <Mirror />
        </>,
      );
    });
    expect(sessionWaitingSnapshot()).toBe(before);
  });

  it("登记变了：订阅方只收到一次（中间不先空一下再回来）", () => {
    const seen: WaitingMap[] = [];
    const Probe = () => {
      seen.push(useSessionWaiting());
      return null;
    };
    const { rerender } = render(
      <>
        <Source map={{ a: { approvals: 0, interactions: 1 } }} />
        <Probe />
      </>,
    );
    seen.length = 0;
    act(() => {
      rerender(
        <>
          <Source map={{ a: { approvals: 0, interactions: 2 } }} />
          <Probe />
        </>,
      );
    });
    // 重渲染那一帧先看到旧值，登记处通知后看到新值；中间不该出现「空」
    expect(seen.map((m) => m.a?.interactions)).toEqual([1, 2]);
  });
});

describe("会话头的「等你处理」标记", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });
  afterEach(cleanup);

  it("这个会话里有事等你回答：标记在，写「等你处理 · 2」；别处登记的会话不影响它", () => {
    render(
      <>
        <Source map={{ a: { approvals: 0, interactions: 2 }, b: { approvals: 1, interactions: 0 } }} />
        <SessionWaitingPill sessionId="a" onLocate={vi.fn()} />
        <SessionWaitingPill sessionId="c" onLocate={vi.fn()} />
      </>,
    );
    const marks = document.querySelectorAll("[data-session-waiting]");
    expect(marks).toHaveLength(1);
    expect(marks[0].textContent).toBe("等你处理 · 2");
    expect(marks[0].getAttribute("data-session-waiting")).toBe("2");
  });

  it("标记跟着登记走：答了就消失", () => {
    const { rerender } = render(
      <>
        <Source map={{ a: { approvals: 0, interactions: 1 } }} />
        <SessionWaitingPill sessionId="a" onLocate={vi.fn()} />
      </>,
    );
    expect(pill()).not.toBeNull();
    act(() => {
      rerender(
        <>
          <Source map={{}} />
          <SessionWaitingPill sessionId="a" onLocate={vi.fn()} />
        </>,
      );
    });
    expect(pill()).toBeNull();
  });

  it("点标记：调用定位", () => {
    const onLocate = vi.fn();
    render(
      <>
        <Source map={{ a: { approvals: 0, interactions: 1 } }} />
        <SessionWaitingPill sessionId="a" onLocate={onLocate} />
      </>,
    );
    fireEvent.click(pill()!);
    expect(onLocate).toHaveBeenCalledTimes(1);
  });

  it("英文界面下是英文", async () => {
    await act(async () => {
      await i18n.changeLanguage("en");
    });
    try {
      render(
        <>
          <Source map={{ a: { approvals: 0, interactions: 1 } }} />
          <SessionWaitingPill sessionId="a" onLocate={vi.fn()} />
        </>,
      );
      expect(pill()!.textContent).toBe("Waiting for you · 1");
    } finally {
      await act(async () => {
        await i18n.changeLanguage("zh");
      });
    }
  });

  it("悬浮提示里写明有几件：有数字，没有露出 {{count}}（v0.10.1 评审 ⑬：以前没把数传给词典）", () => {
    render(
      <>
        <Source map={{ a: { approvals: 1, interactions: 1 } }} />
        <SessionWaitingPill sessionId="a" onLocate={vi.fn()} />
      </>,
    );
    expect(pill()!.getAttribute("title")).toBe("这个会话里有 2 件事等你回答，点一下定位");
    expect(pill()!.getAttribute("title")).toMatch(/\d/);
    expect(pill()!.getAttribute("title")).not.toContain("{{");
  });

  it("英文的悬浮提示带着数，单复数也对（不再是「1 item(s)」）", async () => {
    await act(async () => {
      await i18n.changeLanguage("en");
    });
    try {
      const view = render(
        <>
          <Source map={{ a: { approvals: 0, interactions: 1 } }} />
          <SessionWaitingPill sessionId="a" onLocate={vi.fn()} />
        </>,
      );
      expect(pill()!.getAttribute("title")).toBe("1 item in this session is waiting for your answer. Click to jump to it");
      view.unmount();
      render(
        <>
          <Source map={{ a: { approvals: 0, interactions: 3 } }} />
          <SessionWaitingPill sessionId="a" onLocate={vi.fn()} />
        </>,
      );
      expect(pill()!.getAttribute("title")).toBe("3 items in this session are waiting for your answer. Click to jump to them");
    } finally {
      await act(async () => {
        await i18n.changeLanguage("zh");
      });
    }
  });

  it("标记的颜色读「等你处理」的令牌（--attention-waiting），不写死色板的黄", () => {
    render(
      <>
        <Source map={{ a: { approvals: 0, interactions: 1 } }} />
        <SessionWaitingPill sessionId="a" onLocate={vi.fn()} />
      </>,
    );
    const classes = (el: Element) => (el.getAttribute("class") ?? "").split(/\s+/);
    expect(classes(pill()!)).toEqual(expect.arrayContaining(["border-(--attention-waiting)/45", "bg-(--attention-waiting)/10", "hover:bg-(--attention-waiting)/20"]));
    expect(classes(pill()!.querySelector("span")!)).toContain("bg-(--attention-waiting)");
    for (const el of [pill()!, pill()!.querySelector("span")!]) {
      for (const name of classes(el)) expect(name, name).not.toMatch(/^(bg|text|border|hover:bg)-(amber|yellow|orange)-\d+/);
    }
  });
});

describe("点标记以后的定位：输入区里的提问卡滚进视野，光标落到第一个能操作的地方", () => {
  afterEach(() => {
    cleanup();
    document.body.querySelectorAll("[data-interaction-composer]").forEach((el) => el.remove());
  });

  it("有提问卡：滚进视野，光标落在它第一个没灰的按钮上", () => {
    document.body.insertAdjacentHTML(
      "beforeend",
      '<div data-interaction-composer=""><button disabled>a</button><button id="opt">A</button></div>',
    );
    const panel = document.querySelector<HTMLElement>("[data-interaction-composer]")!;
    const scrollIntoView = vi.fn();
    panel.scrollIntoView = scrollIntoView;
    expect(locateWaitingPanel()).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(document.activeElement?.id).toBe("opt");
  });

  it("只有自由填写的提问卡：光标落在输入框里", () => {
    document.body.insertAdjacentHTML(
      "beforeend",
      '<div data-interaction-composer=""><textarea id="custom"></textarea></div>',
    );
    expect(locateWaitingPanel()).toBe(true);
    expect(document.activeElement?.id).toBe("custom");
  });

  it("没有提问卡（比如只剩权限审批的弹窗）：返回 false，不报错", () => {
    expect(locateWaitingPanel()).toBe(false);
  });
});

describe("标签条两头：挤出视野的标签里，「等你处理」的黄点最要紧", () => {
  it("右边藏着失败红点和等你处理黄点 → 那一头点黄点", () => {
    const edges = stripEdgesOf(
      { scrollLeft: 0, clientWidth: 100, scrollWidth: 400 },
      [
        { left: -50, width: 40, light: "failed" },
        { left: 300, width: 40, light: "failed" },
        { left: 350, width: 40, light: "waiting" },
      ],
    );
    expect(edges.lightLeft).toBe("failed");
    expect(edges.lightRight).toBe("waiting");
  });
});
