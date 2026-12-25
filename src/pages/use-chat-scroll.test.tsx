/**
 * 会话滚动系统单测——对应用例 S23-U19：
 * 搜索态下不启动贴底跟随；续 S24-U15/U17/U19/U21。
 *
 * v0.9.8 评审修复轮 R2（用例编号沿用该轮界面用例清单的编号）：
 * O1-U6/U7（指令与遮蔽的会话归属、落到底部当场更新标记）、O2-U1/U2（旧放回循环）、
 * O3-U1/U4/U5/U6（遮蔽保险）、O4-U1～U3（「用户动过」的口径）。
 *
 * jsdom 不排版：滚动容器的尺寸用属性替身，逐帧回调（requestAnimationFrame）
 * 收进数组里手动执行；遮蔽保险的定时器收进手写的队列里手动拨时间。
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Message } from "@/types";
import { useChatScroll, type ScrollAction } from "./use-chat-scroll";
import type { SearchLensInput } from "./use-search-lens";

const message: Message = { role: "user", timestamp: null, content: [{ type: "text", text: "你好" }] };

const frames: FrameRequestCallback[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  frames.length = 0;
});

/** 执行当前排队的帧（每个只跑一次；跑的过程中新排的帧留到下一轮）。 */
function runFrames() {
  const queued = frames.splice(0, frames.length);
  for (const frame of queued) frame(0);
}

/**
 * 遮蔽保险用的定时器：收进队列，时间由 clock 说了算（只接管 window.setTimeout——
 * 滚动系统调的就是它；React 调度器在模块加载时已经拿走了原函数，不受影响）。
 */
function manualTimers(clock: { now: number }) {
  let seq = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  vi.spyOn(window, "setTimeout").mockImplementation(((fn: () => void, ms = 0) => {
    pending.set(++seq, { at: clock.now + ms, fn });
    return seq;
  }) as unknown as typeof window.setTimeout);
  vi.spyOn(window, "clearTimeout").mockImplementation(((id?: number) => {
    if (id !== undefined) pending.delete(id);
  }) as unknown as typeof window.clearTimeout);
  return {
    /** 时间走过 ms：中途到点的定时器按到点先后依次执行。 */
    elapse(ms: number) {
      const until = clock.now + ms;
      for (;;) {
        const due = [...pending].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        clock.now = due[1].at;
        pending.delete(due[0]);
        due[1].fn();
      }
      clock.now = until;
    },
  };
}

function mount(beforeRender?: (el: HTMLDivElement, size: { scrollHeight: number; clientHeight: number }) => void) {
  const el = document.createElement("div");
  const size = { scrollHeight: 1000, clientHeight: 500 };
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => size.scrollHeight });
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => size.clientHeight });
  // jsdom 给 scrollTop 赋值不会压到可滚动范围内；浏览器会——按浏览器的规矩来
  let top = 0;
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (v: number) => {
      top = Math.max(0, Math.min(v, size.scrollHeight - size.clientHeight));
    },
  });
  const searchLensInputRef: { current: SearchLensInput } = {
    current: { query: "", selectedSession: "s1", hitSessionIds: new Set() },
  };
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.push(cb);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  beforeRender?.(el, size);
  const view = renderHook(
    (props: { messages: Message[]; selectedSession: string }) =>
      useChatScroll({
        messageAreaRef: { current: el },
        sessionMessages: props.messages,
        selectedSession: props.selectedSession,
        searchLensInputRef,
      }),
    { initialProps: { messages: [] as Message[], selectedSession: "s1" } },
  );
  /** 投「到底」指令并让消息到达（指令在消息到达的那一帧被消费）。 */
  const openAtBottom = () => {
    view.result.current.scrollAction.current = { type: "bottom", sessionId: "s1" };
    view.rerender({ messages: [message], selectedSession: "s1" });
  };
  return {
    el,
    size,
    searchLensInputRef,
    result: view.result,
    rerender: (messages: Message[], selectedSession = "s1") => view.rerender({ messages, selectedSession }),
    openAtBottom,
  };
}

/** 打开一个有滚动记忆的会话：首帧内容还没撑到最终高度，最多只能滚到 280。 */
function openClamped(h: ReturnType<typeof mount>, top = 300) {
  h.size.scrollHeight = 780;
  h.result.current.scrollAction.current = { type: "restore", top, sessionId: "s1" } satisfies ScrollAction;
  h.rerender([message]);
  expect(h.el.scrollTop).toBe(280);
}

describe("useChatScroll · 反馈#7：用户上滚立刻停住贴底拉回", () => {
  /** 滚动事件落地并跑完这一帧的 rAF。 */
  const scrollAndSettle = async (h: ReturnType<typeof mount>) => {
    await act(async () => {
      h.el.dispatchEvent(new Event("scroll"));
      runFrames();
    });
  };

  it("情形一（小幅上滚 <100px）：滚轮向上那一刻标记就为真——不等滚动事件、不吃 100px 死区", async () => {
    const { el, result, openAtBottom } = mount();
    openAtBottom();
    expect(el.scrollTop).toBe(500);
    // 用户往上滚 50px（不足离底判定的 100px）
    act(() => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -50 }));
      el.scrollTop = 470;
    });
    // 同步就为真：流式输出每个增量都会问这个标记，rAF 一帧的延迟都等不了
    expect(result.current.isAwayFromBottomRef.current).toBe(true);
    // 滚动事件落地、位置判定跑完：依然为真（50px 在旧口径下会被翻回假）
    await scrollAndSettle({ el, result } as ReturnType<typeof mount>);
    expect(result.current.isAwayFromBottomRef.current).toBe(true);
  });

  it("情形二（滚的是思考块内层，外层不产生滚动事件）：滚轮向上事件冒泡到外层，标记同步为真", () => {
    const { el, result, openAtBottom } = mount();
    openAtBottom();
    // 内层滚动容器的滚动不带动外层：外层 scrollTop 不变、也不派发 scroll 事件
    act(() => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
    });
    expect(result.current.isAwayFromBottomRef.current).toBe(true);
  });

  it("情形三（rAF 与增量同帧竞争）：滚动事件还没被 rAF 处理，标记已经为真", () => {
    const { el, result, openAtBottom } = mount();
    openAtBottom();
    // 用户一下滚上去 400px；scroll 事件已派发但本帧的 rAF 判定还没跑
    act(() => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -400 }));
      el.scrollTop = 100;
      el.dispatchEvent(new Event("scroll"));
    });
    // 不跑帧：此刻到来的流式增量必须已经看到「不在底部」
    expect(result.current.isAwayFromBottomRef.current).toBe(true);
  });

  it("滚回底部附近（向下滚）才恢复跟随：标记翻回假", async () => {
    const { el, result, openAtBottom } = mount();
    openAtBottom();
    act(() => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -50 }));
      el.scrollTop = 470;
    });
    expect(result.current.isAwayFromBottomRef.current).toBe(true);
    // 真浏览器里上滚的滚动事件会落地（方向锚点随事件更新到 470）
    await scrollAndSettle({ el, result } as ReturnType<typeof mount>);
    expect(result.current.isAwayFromBottomRef.current).toBe(true);
    // 用户向下滚回底部附近（离底 5px）
    act(() => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: 60 }));
      el.scrollTop = 495;
    });
    await scrollAndSettle({ el, result } as ReturnType<typeof mount>);
    expect(result.current.isAwayFromBottomRef.current).toBe(false);
  });

  it("贴底跟随不坏（回归）：在底部时向下滚、程序性到底都保持标记为假", async () => {
    const { el, result, openAtBottom } = mount();
    openAtBottom();
    runFrames();
    // 在底部往下滚滚轮（触底反弹的常见噪声）
    act(() => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: 120 }));
    });
    await scrollAndSettle({ el, result } as ReturnType<typeof mount>);
    expect(result.current.isAwayFromBottomRef.current).toBe(false);
    // 程序性到底（打开会话投「到底」指令）后标记同样为假（贴底消费点当场清意图）
    act(() => {
      result.current.scrollAction.current = { type: "bottom", sessionId: "s1" };
    });
    openAtBottom();
    expect(result.current.isAwayFromBottomRef.current).toBe(false);
  });
});

describe("useChatScroll · 贴底跟随与搜索态", () => {
  it("非搜索态：「到底」指令滚到底并启动贴底跟随——视图离开底部后被拉回", () => {
    const { el, result, openAtBottom } = mount();
    openAtBottom();
    expect(el.scrollTop).toBe(500); // 到底 = 可滚动范围的末端（1000 - 500）
    // 贴底跟随在跑：内容变高后的下一帧把视图拉回新的底部
    runFrames();
    act(() => {
      el.scrollTop = 300;
    });
    runFrames();
    expect(el.scrollTop).toBeGreaterThan(300);
    expect(result.current.scrollAction.current).toBeNull();
  });

  it("搜索态：「到底」指令照常滚到底，但不启动贴底跟随", () => {
    const { el, searchLensInputRef, openAtBottom } = mount();
    searchLensInputRef.current.query = "关键词";
    openAtBottom();
    expect(el.scrollTop).toBe(500); // 到底 = 可滚动范围的末端
    // 消费这一次排的帧里没有「跟随」帧：跑完一轮没有新帧（跟随帧每轮会再排一帧）
    runFrames();
    expect(frames).toHaveLength(0);
    act(() => {
      el.scrollTop = 300;
    });
    runFrames();
    expect(el.scrollTop).toBe(300);
  });

  it("贴底跟随中进入搜索态：调用停止后不再把视图拉回底部", () => {
    const { el, result, openAtBottom } = mount();
    openAtBottom();
    runFrames();
    act(() => {
      result.current.stopBottomFollow();
      el.scrollTop = 300;
    });
    runFrames();
    expect(el.scrollTop).toBe(300);
    expect(frames).toHaveLength(0);
  });

  it("解除遮蔽：武装后调用解除，滚动容器恢复可见", () => {
    const { el, result } = mount();
    act(() => {
      result.current.armScroll("s1");
    });
    expect(el.style.visibility).toBe("hidden");
    act(() => {
      result.current.disarmScroll();
    });
    expect(el.style.visibility).toBe("");
  });
});

describe("useChatScroll · 指令与遮蔽都属于投给它们的那个会话（v0.9.8 评审修复轮 R2）", () => {
  it("读盘期间去了「新对话」这种不经打开函数的地方：旧指令作废、遮蔽解除——O1-U6", () => {
    const h = mount();
    act(() => {
      h.result.current.armScroll("s1");
    });
    h.result.current.scrollAction.current = { type: "bottom", sessionId: "s1" };
    // 用户点了「新对话」：页面的效果把选中态改成占位、消息清空——没有人再替这条指令收尾
    h.rerender([], "new");
    expect(h.result.current.scrollAction.current).toBeNull();
    expect(h.el.style.visibility).toBe("");
    // 之后显示出来的消息不会被这条旧指令按到底
    h.rerender([message], "new");
    expect(h.el.scrollTop).toBe(0);
  });

  it("遮蔽属于的会话不再显示（搜索跳转的打开没有指令）：同样解除——O1-U6", () => {
    const h = mount();
    act(() => {
      h.result.current.armScroll("s1");
    });
    h.rerender([], "s2");
    expect(h.el.style.visibility).toBe("");
  });

  it("还显示着投给它的那个会话：指令与遮蔽都留着（对照）——O1-U6", () => {
    const h = mount();
    act(() => {
      h.result.current.armScroll("s1");
    });
    h.result.current.scrollAction.current = { type: "bottom", sessionId: "s1" };
    h.rerender([]);
    expect(h.result.current.scrollAction.current).toEqual({ type: "bottom", sessionId: "s1" });
    expect(h.el.style.visibility).toBe("hidden");
  });

  it("从往上翻着的会话切到别的会话：消费「到底」指令后标记当场为假，贴底首轮解除遮蔽，内容长高跟到底——O1-U7", () => {
    const h = mount();
    // 上一个会话：按记忆恢复到中间——「离开底部」标记为真（用户是往上翻着离开的）
    h.result.current.scrollAction.current = { type: "restore", top: 200, sessionId: "s1" };
    h.rerender([message]);
    expect(h.result.current.isAwayFromBottomRef.current).toBe(true);

    // 打开另一个会话（有缓存：消息就绪的同一轮提交里消费）
    act(() => {
      h.result.current.armScroll("s1");
    });
    h.result.current.scrollAction.current = { type: "bottom", sessionId: "s1" };
    h.rerender([message, message]);
    expect(h.el.scrollTop).toBe(500);
    expect(h.result.current.isAwayFromBottomRef.current).toBe(false);
    expect(h.el.style.visibility).toBe("hidden"); // 遮蔽到贴底首轮才解除
    runFrames();
    expect(h.el.style.visibility).toBe("");

    // 内容继续撑高（图片、图表后置加载）：跟到新的底部
    h.size.scrollHeight = 1300;
    runFrames();
    expect(h.el.scrollTop).toBe(800);
  });
});

describe("useChatScroll · 上一个会话的放回循环不碰新会话（v0.9.8 评审修复轮 R2）", () => {
  let clock: { now: number };

  beforeEach(() => {
    // 放回循环的等待按时间算——测试里时间由这里说了算
    clock = { now: 0 };
    vi.spyOn(performance, "now").mockImplementation(() => clock.now);
  });

  /** 时间走过 n 帧（每帧 16 毫秒），帧回调照常执行。 */
  const runFramesFor = (n: number) => {
    for (let i = 0; i < n; i++) {
      clock.now += 16;
      runFrames();
    }
  };

  it("上一个会话的放回循环没停就打开了新会话：不动新会话的等待保护、不解除它的遮蔽——O2-U1", () => {
    const h = mount();
    act(() => {
      h.result.current.armScroll("s1");
    });
    // 上一个会话：按记忆恢复、首帧被压低，放回循环已经排帧
    openClamped(h);
    // 打开新会话（有缓存，同一轮提交里消费）：同样被压低——标记为真、遮蔽重新武装
    act(() => {
      h.result.current.armScroll("s1");
    });
    h.result.current.scrollAction.current = { type: "restore", top: 600, sessionId: "s1" };
    h.rerender([message, message]);
    expect(h.el.scrollTop).toBe(280);
    expect(h.result.current.isAwayFromBottomRef.current).toBe(true);
    expect(h.el.style.visibility).toBe("hidden");

    // 旧会话的循环跑到（也已过了旧武装的保险时长）：新会话的标记与遮蔽原样不动
    runFramesFor(8);
    expect(h.result.current.isAwayFromBottomRef.current).toBe(true);
    expect(h.el.style.visibility).toBe("hidden");

    // 新会话的内容长出来：放回它自己的位置，才解除遮蔽
    h.size.scrollHeight = 1200;
    runFramesFor(4);
    expect(h.el.scrollTop).toBe(600);
    expect(h.el.style.visibility).toBe("");
  });

  it("新指令已投、还没消费时旧循环跑到：同样什么都不动——O2-U2", () => {
    const h = mount();
    openClamped(h);
    // 用户打开了另一个要走磁盘的会话：指令已投、遮蔽已武装，消息还没到（不消费）
    act(() => {
      h.result.current.armScroll("s2");
    });
    h.result.current.scrollAction.current = { type: "bottom", sessionId: "s2" };
    h.rerender([], "s2");
    runFramesFor(8);
    expect(h.result.current.scrollAction.current).toEqual({ type: "bottom", sessionId: "s2" });
    expect(h.result.current.isAwayFromBottomRef.current).toBe(true);
    expect(h.el.style.visibility).toBe("hidden");
  });
});

describe("useChatScroll · 遮蔽保险（v0.9.8 评审修复轮 R2）", () => {
  let clock: { now: number };

  beforeEach(() => {
    clock = { now: 0 };
    vi.spyOn(performance, "now").mockImplementation(() => clock.now);
  });

  /** 走 n 帧（每帧 16 毫秒）：拨一格时间，再执行这一帧的回调。 */
  const runFramesFor = (n: number, timers: { elapse: (ms: number) => void }) => {
    for (let i = 0; i < n; i++) {
      timers.elapse(16);
      runFrames();
    }
  };

  it("恢复位置的等待期比保险时长长：等待期间保险续期，不露出半路位置——O3-U1", () => {
    const h = mount();
    const timers = manualTimers(clock);
    act(() => {
      h.result.current.armScroll("s1");
    });
    openClamped(h);
    // 等待循环逐帧在跑；时间走过 896 毫秒（保险时长 800 毫秒）
    runFramesFor(56, timers);
    expect(clock.now).toBe(896);
    expect(h.el.scrollTop).toBe(280);
    expect(h.el.style.visibility).toBe("hidden");
    // 一路等到 2 秒内容才长出来：放回原位之后才上屏
    runFramesFor(69, timers);
    expect(clock.now).toBe(2000);
    expect(h.el.style.visibility).toBe("hidden");
    h.size.scrollHeight = 1000;
    runFramesFor(4, timers);
    expect(h.el.scrollTop).toBe(300);
    expect(h.el.style.visibility).toBe("");
  });

  it("没有明确解除点时保险仍在：到点解除——O3-U4", () => {
    const h = mount();
    const timers = manualTimers(clock);
    act(() => {
      h.result.current.armScroll("s1");
    });
    expect(h.el.style.visibility).toBe("hidden");
    timers.elapse(799);
    expect(h.el.style.visibility).toBe("hidden");
    timers.elapse(1);
    expect(h.el.style.visibility).toBe("");
  });

  it("解除函数只解除它那一次武装：之后又被重新武装过，解除不生效——O3-U5", () => {
    const h = mount();
    const timers = manualTimers(clock);
    let release = () => {};
    act(() => {
      release = h.result.current.armScroll("s1");
    });
    act(() => {
      h.result.current.armScroll("s1");
    });
    act(() => {
      release();
    });
    expect(h.el.style.visibility).toBe("hidden"); // 新的那次武装不受影响
    // 真正解除它自己那一次武装：立刻可见
    let releaseAgain = () => {};
    act(() => {
      releaseAgain = h.result.current.armScroll("s1");
    });
    act(() => {
      releaseAgain();
    });
    expect(h.el.style.visibility).toBe("");
    timers.elapse(1000);
    expect(h.el.style.visibility).toBe("");
  });

  it("等不到（超过约 3 秒内容还不长）：停手并解除遮蔽，标记回到按实际位置算——O3-U6 / S24-U17", () => {
    const h = mount();
    const timers = manualTimers(clock);
    act(() => {
      h.result.current.armScroll("s1");
    });
    openClamped(h);
    expect(h.result.current.isAwayFromBottomRef.current).toBe(true);
    clock.now = 4000;
    runFrames();
    runFrames();
    expect(frames).toHaveLength(0);
    expect(h.el.style.visibility).toBe("");
    // 停手之后视图就停在当前内容的底部——标记如实为假
    expect(h.result.current.isAwayFromBottomRef.current).toBe(false);
    h.size.scrollHeight = 1000;
    runFrames();
    expect(h.el.scrollTop).toBe(280);
    timers.elapse(5000);
    expect(h.el.style.visibility).toBe("");
  });
});

describe("useChatScroll · 「用户动过」的口径（v0.9.8 评审修复轮 R2）", () => {
  let clock: { now: number };

  beforeEach(() => {
    clock = { now: 0 };
    vi.spyOn(performance, "now").mockImplementation(() => clock.now);
  });

  /** jsdom 没有实现元素的 scrollTo：替身直接落到目标位置。 */
  const stubScrollTo = (h: ReturnType<typeof mount>) => {
    h.el.scrollTo = ((options: ScrollToOptions) => {
      h.el.scrollTop = options.top ?? h.el.scrollTop;
    }) as typeof h.el.scrollTo;
  };

  it("恢复等待期点横杠跳转：算用户动过，停手不拽回——O4-U1", () => {
    const h = mount();
    // 两轮会话：点的不是最后一轮（最后一轮自 v0.10.3 需求8 走「滚到底」同一条路，
    // 会带着自己的复核循环；这条用例验的是恢复等待循环让位，与那件事无关）
    h.size.scrollHeight = 780;
    h.result.current.scrollAction.current = { type: "restore", top: 300, sessionId: "s1" } satisfies ScrollAction;
    h.rerender([message, message]);
    expect(h.el.scrollTop).toBe(280);
    stubScrollTo(h);
    clock.now += 16; // 点击发生在恢复之后
    act(() => {
      h.result.current.handleJumpToTurn(0);
    });
    // 跳转之后用户又停在了别处
    h.el.scrollTop = 50;
    h.size.scrollHeight = 1000;
    for (let i = 0; i < 4; i++) {
      clock.now += 16;
      runFrames();
    }
    expect(h.el.scrollTop).toBe(50);
  });

  it("恢复等待期点「滚到底」按钮：同样停手——O4-U2", () => {
    const h = mount();
    openClamped(h);
    stubScrollTo(h);
    clock.now += 16; // 点击发生在恢复之后
    act(() => {
      h.result.current.handleScrollToBottom();
    });
    // 用户随后自己停在别处（真实的用户滚动带事件与时间——v0.10.3 需求8 起滚到底
    // 还带着自己的复核循环，用户动过它同样让位）
    clock.now += 16;
    act(() => {
      h.el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
    });
    h.el.scrollTop = 50;
    h.size.scrollHeight = 1000;
    for (let i = 0; i < 4; i++) {
      clock.now += 16;
      runFrames();
    }
    expect(h.el.scrollTop).toBe(50);
  });

  it("横向触控板轻扫（只有横向位移）不算用户动过：位置被挪了仍放回原位——O4-U3", () => {
    const h = mount();
    openClamped(h);
    // 时间往前走一点：这次轻扫发生在恢复之后
    clock.now += 16;
    h.el.dispatchEvent(new WheelEvent("wheel", { deltaX: 120, deltaY: 0 }));
    h.el.scrollTop = 250;
    h.size.scrollHeight = 1000;
    for (let i = 0; i < 4; i++) {
      clock.now += 16;
      runFrames();
    }
    expect(h.el.scrollTop).toBe(300);
  });

  it("对照：竖向滚轮算用户动过——O4-U4 / S24-U15", () => {
    const h = mount();
    openClamped(h);
    clock.now += 16;
    h.el.dispatchEvent(new WheelEvent("wheel", { deltaY: -200 }));
    h.el.scrollTop = 100;
    h.size.scrollHeight = 1000;
    for (let i = 0; i < 4; i++) {
      clock.now += 16;
      runFrames();
    }
    expect(h.el.scrollTop).toBe(100);
  });
});

describe("useChatScroll · 恢复位置首帧被压低（v0.9.8 需求24 续）", () => {
  it("只被压低十几像素：内容长出来后也放回原位——S24-U15", () => {
    const h = mount();
    openClamped(h);
    h.size.scrollHeight = 1000;
    runFrames();
    runFrames();
    expect(h.el.scrollTop).toBe(300);
    expect(h.el.style.visibility).toBe("");
  });
  it("没被压低、直接落到中间位置：标记同样当场为真——S24-U19", () => {
    const h = mount();
    h.result.current.scrollAction.current = { type: "restore", top: 200, sessionId: "s1" };
    h.rerender([message]);
    expect(h.el.scrollTop).toBe(200);
    expect(h.result.current.isAwayFromBottomRef.current).toBe(true);
  });

  it("等布局的这几帧里用户自己滚了：停手，不再把视图拽回去——S24-U15", () => {
    const h = mount();
    openClamped(h);
    h.size.scrollHeight = 1000;
    // 真实用户的滚动：滚轮事件 + 位置变化
    h.el.dispatchEvent(new WheelEvent("wheel", { deltaY: -200 }));
    h.el.scrollTop = 100;
    runFrames();
    runFrames();
    expect(h.el.scrollTop).toBe(100);
    expect(h.el.style.visibility).toBe("");
  });

  it("位置被浏览器自己挪了（视口上方的内容撑高，滚动锚定补偿）：不算用户操作，仍放回原位——S24-U21", () => {
    const h = mount();
    openClamped(h);
    // 没有滚轮 / 触摸事件，位置却变了——滚动锚定
    h.el.scrollTop = 250;
    h.size.scrollHeight = 1000;
    runFrames();
    runFrames();
    expect(h.el.scrollTop).toBe(300);
  });

  it("等待期间换了会话（消息变了）：停手，不把上一个会话的位置按到新会话上，标记按实际位置算——S24-U21", () => {
    const h = mount();
    openClamped(h);
    expect(h.result.current.isAwayFromBottomRef.current).toBe(true);
    // 换了会话：消息数组变了，没有新的定位指令
    h.rerender([message, message]);
    runFrames();
    runFrames();
    expect(h.el.scrollTop).toBe(280);
    // 停手之后按停手那一刻的实际位置算：280 在 780 高的内容里就是底部
    expect(h.result.current.isAwayFromBottomRef.current).toBe(false);
    expect(h.el.style.visibility).toBe("");
    expect(frames).toHaveLength(0);
    // 内容随后长到 1000：等待已经停了，不会再把视图按到 300
    h.size.scrollHeight = 1000;
    runFrames();
    expect(h.el.scrollTop).toBe(280);
  });
});

describe("useChatScroll · 恢复位置：内容过了一会儿才长出来（v0.9.8 需求24 续）", () => {
  let clock: { now: number };

  beforeEach(() => {
    // 重试窗口按时间算——测试里时间由这里说了算
    clock = { now: 0 };
    vi.spyOn(performance, "now").mockImplementation(() => clock.now);
  });

  it("内容长出来之前已经过了几十帧（约一秒）：仍在等，长出来就放回原位——S24-U17", () => {
    const h = mount();
    openClamped(h);
    // 带任务图的任务：执行卡要等任务图加载完才出现（约 0.8 秒）
    for (let i = 0; i < 60; i++) {
      clock.now += 16;
      runFrames();
    }
    expect(h.el.scrollTop).toBe(280);
    h.size.scrollHeight = 1000;
    runFrames();
    runFrames();
    expect(h.el.scrollTop).toBe(300);
    expect(h.el.style.visibility).toBe("");
  });

  it("恢复位置落在中间：「离开底部」的标记当场为真，不等滚动事件——S24-U19", () => {
    const h = mount();
    openClamped(h);
    h.size.scrollHeight = 1000;
    runFrames();
    runFrames();
    expect(h.el.scrollTop).toBe(300);
    // 标记是别处判断「用户在不在底部」的依据（任务执行流的贴底跟随）；它由滚动事件更新、慢两三帧，
    // 程序性恢复位置的那一刻就得对——否则在这几帧里触发的「贴底」会把刚恢复的位置盖掉
    expect(h.result.current.isAwayFromBottomRef.current).toBe(true);
  });

  it("恢复还没放到位（内容没撑到目标高度、正在逐帧等）：标记即为真——视图在半路上，不算在底部——S24-U19", () => {
    const h = mount();
    openClamped(h);
    expect(h.result.current.isAwayFromBottomRef.current).toBe(true);
    for (let i = 0; i < 20; i++) {
      clock.now += 16;
      runFrames();
    }
    expect(h.el.scrollTop).toBe(280);
    expect(h.result.current.isAwayFromBottomRef.current).toBe(true);
  });

  it("超过约 3 秒内容还不长：停手，标记回到按实际位置算——S24-U17", () => {
    const h = mount();
    openClamped(h);
    clock.now = 4000;
    runFrames();
    runFrames();
    expect(frames).toHaveLength(0);
    expect(h.result.current.isAwayFromBottomRef.current).toBe(false);
    h.size.scrollHeight = 1000;
    runFrames();
    expect(h.el.scrollTop).toBe(280);
  });
});

// ── v0.10.1 需求1 A4：滚动时找「当前轮次」────────────────────────────────
// 滚动的每一帧都要回答「视口顶及以上的最后一轮是第几轮」（横杠导航轨的高亮）。
// 以前每帧都把主会话列表整个找一遍、把每一行的位置都读一遍，行越多越慢；
// 现在行清单只在行增减时重新找，帧里从后往前找、碰到第一条就停。下面的用例把
//「结果不变」和「做的事变少」两件事都钉住。
/** 搭一个主会话列表：count 轮，每轮一条用户行（带轮次序号，从 firstIndex 数起）后面跟一条助手行。
 *  jsdom 不排版：容器的顶当作 0；行的纵坐标按「列表顶 200 + 第几轮 × 300 − 滚动位置」现算
 *  （滚动位置从 scrollSource 读——列表可以先搭在别处、再整块放进滚动容器），
 *  并数一共被读了几次位置。列表底下再留 200：滚到底时最后一行也在视口顶以上。 */
const LIST_TOP = 200;
const ROW_HEIGHT = 300;
function plantTurnRows(parent: HTMLDivElement, count: number, firstIndex = 0, scrollSource?: HTMLDivElement) {
  const scope = document.createElement("div");
  scope.setAttribute("data-turn-scope", "main");
  const list = document.createElement("div");
  scope.appendChild(list);
  parent.appendChild(scope);
  parent.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
  const scrolled = scrollSource ?? parent;
  const reads = { count: 0 };
  const rows = new Map<number, HTMLElement>();
  const assistants: HTMLElement[] = [];
  const makeRow = (index: number) => {
    const row = document.createElement("div");
    row.setAttribute("data-turn-index", String(index));
    row.getBoundingClientRect = () => {
      reads.count++;
      const top = LIST_TOP + (index - firstIndex) * ROW_HEIGHT - scrolled.scrollTop;
      return { top, bottom: top + ROW_HEIGHT, height: ROW_HEIGHT, width: 600, left: 0, right: 600, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    };
    rows.set(index, row);
    return row;
  };
  for (let i = 0; i < count; i++) {
    list.appendChild(makeRow(firstIndex + i));
    const assistant = document.createElement("div");
    assistants.push(assistant);
    list.appendChild(assistant);
  }
  return { scope, list, reads, rows, makeRow, assistants };
}

/** 挂上滚动系统并搭好轮次行；可滚动的高度跟着列表走；行在挂载前就在页面上。 */
function mountTurns(count: number, firstIndex = 0, scrollTop = 0) {
  let planted!: ReturnType<typeof plantTurnRows>;
  const h = mount((el, size) => {
    planted = plantTurnRows(el, count, firstIndex);
    size.scrollHeight = LIST_TOP + count * ROW_HEIGHT + 200;
    el.scrollTop = scrollTop;
  });
  return { ...h, ...planted, firstIndex };
}

/** 滚到某个位置并跑完这一帧。 */
async function scrollTo(h: { el: HTMLDivElement }, top: number) {
  await act(async () => {
    h.el.scrollTop = top;
    h.el.dispatchEvent(new Event("scroll"));
  });
  await act(async () => {
    runFrames();
  });
}

/** 原公式（逐行全算）：视口顶及以上的最后一轮。 */
function expectedTurn(h: ReturnType<typeof mountTurns>, indexes: number[] = [...h.rows.keys()]) {
  let active = 0;
  for (const index of indexes) {
    if (LIST_TOP + (index - h.firstIndex) * ROW_HEIGHT - h.el.scrollTop < 1) active = Math.max(active, index);
  }
  return active;
}

describe("useChatScroll · 滚动时找「当前轮次」（v0.10.1 需求1 A4）", () => {
  it("滚到各个位置：点亮的是视口顶及以上的最后一轮——与逐行全算的一致", async () => {
    const h = mountTurns(12);
    const max = h.el.scrollHeight - h.el.clientHeight;
    for (let top = 0; top <= max; top += 137) {
      await scrollTo(h, top);
      expect(h.result.current.activeTurnIndex, `滚动位置 ${top}`).toBe(expectedTurn(h));
    }
    await scrollTo(h, max);
    expect(h.result.current.activeTurnIndex).toBe(11);
  });

  it("边界：行顶压着容器顶（不到 1 像素）算到了顶；正好 1 像素不算", async () => {
    const h = mountTurns(3, 5); // 序号从 5 数起：没算到顶时是 0，看得出区别
    await scrollTo(h, LIST_TOP + 0.5); // 行顶在容器顶以上 0.5 像素
    expect(h.result.current.activeTurnIndex).toBe(5);
    await scrollTo(h, LIST_TOP - 0.5); // 行顶压着容器顶，还差 0.5 像素才到
    expect(h.result.current.activeTurnIndex).toBe(5);
    await scrollTo(h, LIST_TOP - 1); // 正好 1 像素
    expect(h.result.current.activeTurnIndex).toBe(0);
  });

  it("主会话列表之外的轮次行不参与（任务投影 / 流式气泡）", async () => {
    const h = mountTurns(4);
    const outside = h.makeRow(99);
    outside.getBoundingClientRect = () => ({ top: -50 }) as DOMRect;
    h.el.appendChild(outside);
    await scrollTo(h, LIST_TOP + 2 * ROW_HEIGHT + 10);
    expect(h.result.current.activeTurnIndex).toBe(2);
  });

  it("滚到底跑一帧：不再找行，只读最后一行的位置", async () => {
    const h = mountTurns(60);
    const findRows = vi.spyOn(h.el, "querySelectorAll");
    await scrollTo(h, h.el.scrollHeight - h.el.clientHeight);
    findRows.mockClear();
    h.reads.count = 0;
    await scrollTo(h, h.el.scrollTop - 0.5); // 离底不到 1 像素，再跑一帧
    const finds = findRows.mock.calls.filter(([selector]) => String(selector).includes("data-turn-index")).length;
    expect(finds, "这一帧里找轮次行的次数").toBe(0);
    expect(h.reads.count, "这一帧里读行位置的次数").toBe(1);
    expect(h.result.current.activeTurnIndex).toBe(59);
  });

  it("一帧读位置的次数 = 视口顶以下的行数 + 命中的那一行——不再全部读一遍", async () => {
    const h = mountTurns(40);
    const max = h.el.scrollHeight - h.el.clientHeight;
    for (let top = 0; top <= max; top += 2777) {
      await scrollTo(h, top);
      h.reads.count = 0;
      await scrollTo(h, top); // 同一位置再跑一帧
      const below = [...h.rows.keys()].filter((index) => LIST_TOP + index * ROW_HEIGHT - h.el.scrollTop >= 1).length;
      expect(h.reads.count, `滚动位置 ${top}`).toBe(below + (below < 40 ? 1 : 0));
    }
  });

  it("搜索态折行（消息没变）：下一帧按剩下的行算", async () => {
    const h = mountTurns(20);
    await scrollTo(h, 0);
    for (const [index, row] of h.rows) if (index % 5 !== 0) row.remove();
    await act(async () => {}); // 让页面把「行少了」报给滚动系统
    await scrollTo(h, LIST_TOP + 16 * ROW_HEIGHT);
    expect(h.result.current.activeTurnIndex).toBe(15);
  });

  it("往上面加了行（加载更早，消息没变）：下一帧认得新行", async () => {
    const h = mountTurns(10, 10); // 只渲染了第 10～19 轮
    await scrollTo(h, 0);
    const anchor = h.rows.get(10);
    if (!anchor) throw new Error("没搭出第 10 轮的行");
    for (let index = 0; index <= 9; index++) h.list.insertBefore(h.makeRow(index), anchor);
    await act(async () => {});
    await scrollTo(h, 100);
    expect(h.result.current.activeTurnIndex).toBe(9);
  });

  it("行在挂载前就在页面上：第一帧就按它们算", async () => {
    const h = mountTurns(8, 0, LIST_TOP + 3 * ROW_HEIGHT + 40);
    await act(async () => {
      runFrames();
    });
    expect(h.result.current.activeTurnIndex).toBe(3);
  });

  it("流式输出往气泡里加加减减（消息没变）：不算行增减，不重新找行", async () => {
    const h = mountTurns(6);
    const findRows = vi.spyOn(h.el, "querySelectorAll");
    await scrollTo(h, 0);
    findRows.mockClear();
    const bubble = h.assistants[0];
    const span = document.createElement("span");
    bubble.appendChild(span);
    span.remove();
    await act(async () => {});
    await scrollTo(h, LIST_TOP + ROW_HEIGHT);
    const finds = findRows.mock.calls.filter(([selector]) => String(selector).includes("data-turn-index")).length;
    expect(finds, "这一帧里找轮次行的次数").toBe(0);
    expect(h.result.current.activeTurnIndex).toBe(1);
  });

  it("列表连壳被整块换掉（消息没变）：下一帧按新列表算", async () => {
    const h = mountTurns(6);
    await scrollTo(h, 0);
    const holder = document.createElement("div"); // 新的一块先在滚动容器外面搭好：第 40～43 轮
    const fresh = plantTurnRows(holder, 4, 40, h.el);
    h.scope.replaceWith(fresh.scope); // 连壳一起换进去：页面上看到的是「少了一整块、多了一整块」
    await act(async () => {});
    await scrollTo(h, LIST_TOP + 2 * ROW_HEIGHT);
    expect(h.result.current.activeTurnIndex).toBe(42);
  });
});

// ── v0.10.3 需求8：量高定位、复核补滚、贴底跟随、亮条口径 ─────────────────────
// 长会话只画最近 120 行、更早的行按 200px 占位（确认36 不动）：定位与滚到底按当时的
// 高度算一次就完，途中占位行被换成真行、落点就偏。这一组用例钉四件事：
// ① 跳转落点按真实高度量（量前先把路径行排版——withRenderedRows，与搜索跳转同一套）；
// ② 滚完复核补滚（最多三次）；③「滚到底」（按钮 / 导航条最底下那根）复核到位后接
// 逐帧贴底跟随（确认37）；④ 跳转不再「先记住你点的」，亮条由侦测按视口顶那一行算。
describe("useChatScroll · 需求8：量高定位、复核补滚、贴底跟随、亮条口径", () => {
  let clock: { now: number };

  beforeEach(() => {
    clock = { now: 0 };
    vi.spyOn(performance, "now").mockImplementation(() => clock.now);
  });

  /** 记录 scrollTo 调用但不落位——模拟 smooth 动画在测试里不自己推进。 */
  const recordScrollTo = (h: ReturnType<typeof mount>) => {
    const calls: number[] = [];
    h.el.scrollTo = ((options: ScrollToOptions) => {
      calls.push(options.top ?? h.el.scrollTop);
    }) as typeof h.el.scrollTo;
    return calls;
  };

  /** scrollTo 记录调用并当场落位（clamp 到可滚动范围，按浏览器的规矩）。 */
  const recordAndLandScrollTo = (h: ReturnType<typeof mount>) => {
    const calls: number[] = [];
    h.el.scrollTo = ((options: ScrollToOptions) => {
      const top = options.top ?? h.el.scrollTop;
      calls.push(top);
      h.el.scrollTop = Math.max(0, Math.min(top, h.el.scrollHeight - h.el.clientHeight));
    }) as typeof h.el.scrollTo;
    return calls;
  };

  /** 把第 index 行改成「排版前后位置不同」：没排版按 200px 占位估的位置（偏下 250），
   *  content-visibility 为 visible（withRenderedRows 量高期间）才是真实位置。 */
  const makeRowOffsetByPlaceholder = (h: ReturnType<typeof mountTurns>, index: number) => {
    const row = h.rows.get(index);
    if (!row) throw new Error(`没搭出第 ${index} 轮的行`);
    const realTop = () => LIST_TOP + index * ROW_HEIGHT - h.el.scrollTop;
    row.getBoundingClientRect = () => {
      const rendered = row.style.getPropertyValue("content-visibility") === "visible";
      const top = rendered ? realTop() : realTop() + 250;
      return { top, bottom: top + ROW_HEIGHT, height: ROW_HEIGHT, width: 600, left: 0, right: 600, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    };
    return row;
  };

  it("④ 跳转落点按真实高度量：量之前先把路径行排版，按 200px 占位估的落点不作数", () => {
    const h = mountTurns(4);
    h.rerender([message, message, message, message]); // 4 轮：点的不是最后一轮
    const target = makeRowOffsetByPlaceholder(h, 1);
    const calls = recordScrollTo(h);
    act(() => {
      h.result.current.handleJumpToTurn(1);
    });
    expect(calls).toHaveLength(1);
    // 排版后第 1 轮行顶在 LIST_TOP + 300 = 500；按占位估会量出偏下 250 的 750
    expect(calls[0]).toBe(LIST_TOP + ROW_HEIGHT);
    // 量完还原：行上不残留 withRenderedRows 的临时排版标记
    expect(target.style.getPropertyValue("content-visibility")).toBe("");
  });

  it("⑤ 滚完复核补滚：smooth 没把视图送到落点，稳了再量再补；到了就收", () => {
    const h = mountTurns(4);
    h.rerender([message, message, message, message]);
    makeRowOffsetByPlaceholder(h, 1);
    const calls = recordScrollTo(h);
    act(() => {
      h.result.current.handleJumpToTurn(1);
    });
    expect(calls).toHaveLength(1); // 首滚 top = 500
    // smooth 途中（stub 不推进）：稳定后复核量出还差 500，补一次
    for (let i = 0; i < 4; i++) { clock.now += 16; runFrames(); }
    expect(calls).toHaveLength(2);
    // 这回 smooth 真的到了（手动推进模拟动画完成）：复核量出差 0，收尾不再补
    act(() => { h.el.scrollTop = LIST_TOP + ROW_HEIGHT; });
    for (let i = 0; i < 6; i++) { clock.now += 16; runFrames(); }
    expect(calls).toHaveLength(2);
    expect(frames).toHaveLength(0); // 复核循环已收尾
  });

  it("⑤ 复核最多补三次：怎么都到不了位时停手，不无限滚", () => {
    const h = mountTurns(4);
    h.rerender([message, message, message, message]);
    makeRowOffsetByPlaceholder(h, 1);
    const calls = recordScrollTo(h);
    act(() => {
      h.result.current.handleJumpToTurn(1);
    });
    for (let i = 0; i < 40; i++) { clock.now += 16; runFrames(); }
    // 首滚 + 3 次补滚；之后帧再跑不再补
    expect(calls).toHaveLength(4);
    for (let i = 0; i < 10; i++) { clock.now += 16; runFrames(); }
    expect(calls).toHaveLength(4);
  });

  it("⑤ 复核途中用户自己动了：让位停手，不跟用户抢滚动", () => {
    const h = mountTurns(4);
    h.rerender([message, message, message, message]);
    makeRowOffsetByPlaceholder(h, 1);
    const calls = recordScrollTo(h);
    act(() => {
      h.result.current.handleJumpToTurn(1);
    });
    expect(calls).toHaveLength(1);
    // 用户随后滚了（真实的用户滚动带事件与时间）
    clock.now += 16;
    act(() => {
      h.el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
    });
    for (let i = 0; i < 8; i++) { clock.now += 16; runFrames(); }
    expect(calls).toHaveLength(1); // 没有补滚
  });

  it("⑥ 滚到底复核到位后接贴底跟随：内容再长高，视图跟着走；上翻即刻解除", () => {
    const h = mountTurns(3);
    recordAndLandScrollTo(h);
    act(() => {
      h.result.current.handleScrollToBottom();
    });
    expect(h.el.scrollTop).toBe(h.el.scrollHeight - h.el.clientHeight); // 首滚到位
    for (let i = 0; i < 4; i++) { clock.now += 16; runFrames(); } // 复核：差 0，收尾并开启跟随
    // 内容随后长高（流式回答撑高）
    act(() => { h.size.scrollHeight = 2300; });
    runFrames();
    expect(h.el.scrollTop).toBe(1800); // 跟到新底
    // 用户上翻即刻解除（与回答中自动跟到底同一条循环的同一规矩）
    act(() => {
      h.el.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
      h.el.scrollTop = 300;
    });
    runFrames();
    expect(h.el.scrollTop).toBe(300);
  });

  it("⑥ 滚到底 smooth 被途中的高度增长甩下：复核量出新文档底，补滚到位", () => {
    const h = mountTurns(3);
    const calls = recordAndLandScrollTo(h);
    act(() => {
      h.result.current.handleScrollToBottom();
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe(1300); // 首滚按当时的文档底（1300）发
    // smooth 途中文档长高、动画被甩在半路（停在 700）
    act(() => {
      h.size.scrollHeight = 2000;
      h.el.scrollTop = 700;
    });
    for (let i = 0; i < 5; i++) { clock.now += 16; runFrames(); }
    // 复核量出离新文档底还有 800，补滚到 1500
    expect(calls).toHaveLength(2);
    expect(calls[1]).toBe(1500);
    // 文档又长了：复核再补（此时次数还没满），到位后收尾开启跟随，跟着走
    act(() => { h.size.scrollHeight = 2500; });
    for (let i = 0; i < 6; i++) { clock.now += 16; runFrames(); }
    expect(h.el.scrollTop).toBe(2000);
  });

  // 走查修复轮 F2：复核收尾原先按 1px 口径重算离底标记——补满三次仍未到位（内容长得
  // 比补滚快）时标记为真，跟随循环第一帧自停，「补满也开跟随」落空。修后开跟随前清标记，
  // 最后一段交给逐帧循环拉满，流式增量也照常跟。
  it("⑥ 滚到底复核补满仍未到位：贴底跟随照样开启跟走（修复轮 F2）", () => {
    const h = mountTurns(3);
    const calls = recordScrollTo(h); // 只记不落位——smooth 一直没把视图送到位
    act(() => {
      h.result.current.handleScrollToBottom();
    });
    // 三次补滚都发了、视图纹丝没动（补满收尾）
    for (let i = 0; i < 40; i++) { clock.now += 16; runFrames(); }
    expect(calls).toHaveLength(4); // 首滚 + 补满三次，收尾
    // 收尾开启跟随：循环第一帧把视图拉到底（修前标记按 1px 口径算真、第一帧自停不拉）
    runFrames();
    expect(h.el.scrollTop).toBe(h.el.scrollHeight - h.el.clientHeight);
    // 内容再长高，视图跟着走（跟随真的开着，不是只拉了一帧）
    act(() => { h.size.scrollHeight = 2300; });
    runFrames();
    expect(h.el.scrollTop).toBe(1800);
  });

  it("⑥ 导航条最底下那根走「滚到底」同一条路：到文档底并接贴底跟随；非最后一轮走行定位（对照）", () => {
    const h = mountTurns(3);
    h.rerender([message, message, message]); // 3 轮：第 2 轮是最底下那根
    const calls = recordAndLandScrollTo(h);
    act(() => {
      h.result.current.handleJumpToTurn(2); // 最底下那根
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe(h.el.scrollHeight); // 走的是滚到底（文档底），不是行定位
    for (let i = 0; i < 4; i++) { clock.now += 16; runFrames(); }
    act(() => { h.size.scrollHeight = 2300; });
    runFrames();
    expect(h.el.scrollTop).toBe(1800); // 复核到位后贴底跟随在跟

    // 对照：非最后一轮走行定位（落点 = 目标行顶对齐视口顶，不是文档底）
    const jumpCalls = recordAndLandScrollTo(h);
    act(() => {
      h.result.current.handleJumpToTurn(1);
    });
    expect(jumpCalls).toHaveLength(1);
    expect(jumpCalls[0]).not.toBe(h.el.scrollHeight);
    expect(jumpCalls[0]).toBe(LIST_TOP + ROW_HEIGHT); // 行 1 顶在 500，视口停在 0 时落点就是 500
  });

  it("⑦ 跳转不再先记住你点的：亮条保持侦测口径（视口顶那一行），滚过去后侦测接管", async () => {
    const h = mountTurns(4);
    h.rerender([message, message, message, message]);
    await scrollTo(h, LIST_TOP + 2 * ROW_HEIGHT + 10); // 侦测：视口顶上是第 2 轮
    expect(h.result.current.activeTurnIndex).toBe(2);
    const calls = recordScrollTo(h);
    act(() => {
      h.result.current.handleJumpToTurn(0); // 点第 0 轮（非最后一轮）
    });
    // 旧做法此刻已把亮条置成 0；现在亮条仍按视口顶那一行算（还没滚过去，仍是 2）
    expect(h.result.current.activeTurnIndex).toBe(2);
    expect(calls[0]).toBe(LIST_TOP); // 滚动指令照发（落点 = 第 0 轮行顶 200）
    // 滚过去之后侦测接管：亮的是第 0 轮
    await scrollTo(h, LIST_TOP);
    expect(h.result.current.activeTurnIndex).toBe(0);
  });

  // ── v0.10.3 需求8 批次04：贴底时导航条照样能定位 ────────────────
  // 用户反馈（原话记批次 01）：贴底时点导航条定位不到中间，往上滚一下再点才行，
  // 只有完全滚到最底才有。探针实测（vite + Playwright 本机 Edge）两条根因：
  // ① 贴底跟随循环（「滚到底」/ 打开会话恢复到底之后 10 秒内逐帧在跑）每帧把
  //   离底 >1px 的视图拉回底、当场掊掉刚起步的 smooth 滚动——scrollTo 发了四次，
  //   scrollTop 一帧都没动；② 窗口外目标扩窗后只等单个双 rAF，长会话整表重
  //   渲染赶不上就静默放弃——scrollTo 一次都没发。跳转（非最后一根）是明确的
  //   离底意图：先把循环停掉、按「用户上翻」口径翻意图标记再起步；定位后不再
  //   被拉回（用户再回底部自己滚 / 点「滚到底」，那条路会重新开循环）。
  it("⑧ 贴底跟随开着时点导航条：循环立刻停，定位不被拉回底（跳转是离底意图）", () => {
    const h = mountTurns(3);
    h.rerender([message, message, message]);
    recordAndLandScrollTo(h);
    act(() => {
      h.result.current.handleScrollToBottom(); // 到底：首滚 + 复核收尾接贴底跟随
    });
    expect(h.el.scrollTop).toBe(h.el.scrollHeight - h.el.clientHeight); // 800，在底
    for (let i = 0; i < 4; i++) {
      clock.now += 16;
      runFrames();
    }
    expect(frames.length).toBeGreaterThan(0); // 贴底跟随循环还有帧在排队（10s 窗口内）
    // 点中间那根（第 1 轮，非最后一根）——修复前这一帧会把视图拉回底
    const jumpCalls = recordAndLandScrollTo(h);
    act(() => {
      h.result.current.handleJumpToTurn(1);
    });
    expect(jumpCalls).toHaveLength(1); // 定位指令发出（落点 = 行 1 顶对齐视口顶）
    expect(h.el.scrollTop).toBe(LIST_TOP + ROW_HEIGHT); // 当场落到目标 500
    runFrames(); // 跳转前排队的跟随帧跑完
    expect(h.el.scrollTop).toBe(LIST_TOP + ROW_HEIGHT); // 不被拉回底
    for (let i = 0; i < 6; i++) {
      clock.now += 16;
      runFrames();
    }
    expect(h.el.scrollTop).toBe(LIST_TOP + ROW_HEIGHT); // 复核收尾后仍停在目标
    // 跳转按「用户上翻」口径翻意图标记：此刻离底判定为真（流式增量的拉底也停手）
    expect(h.result.current.isAwayFromBottomRef.current).toBe(true);
  });

  it("⑨ 窗口外目标扩窗后行没赶上双 rAF：逐帧再找，行上树才定位；等不到就停，不无限找", () => {
    const h = mountTurns(3);
    h.rerender([message, message, message]);
    // 目标行不在页面上（长会话渲染窗口外）：先把第 1 轮的行摘掉
    const row1 = h.rows.get(1);
    if (!row1) throw new Error("没搭出第 1 轮的行");
    row1.remove();
    const calls = recordAndLandScrollTo(h); // 落地式：首跳的复核量出差 0 就收，不留补滚尾巴
    act(() => {
      h.result.current.handleJumpToTurn(1);
    });
    expect(h.result.current.messageExpandSignal).toBe(1); // 扩窗信号已发
    runFrames();
    runFrames();
    expect(calls).toHaveLength(0); // 双 rAF 时行还没上树（旧写法在这里静默放弃）
    // 行随后才上树（React 提交完）——逐帧再找的下一帧把它接住
    act(() => {
      h.list.appendChild(row1);
    });
    runFrames();
    expect(calls).toHaveLength(1); // 修复前这里永远是 0：一次都不滚
    expect(calls[0]).toBe(LIST_TOP + ROW_HEIGHT); // 落点 = 行 1 顶对齐视口顶
    // 等不到的兜底：行一直不上树，找不到最多等 1.5s 就停，不无限找
    const row0 = h.rows.get(0);
    if (!row0) throw new Error("没搭出第 0 轮的行");
    row0.remove();
    act(() => {
      h.result.current.handleJumpToTurn(0);
    });
    const afterFirstJump = calls.length; // 首跳之后（复核补滚会按不落位的 smooth 补满三次）
    for (let i = 0; i < 100; i++) {
      clock.now += 16;
      runFrames();
    }
    expect(frames).toHaveLength(0); // 1600ms > 1500ms：寻找循环已收场，帧排空
    expect(calls.length).toBe(afterFirstJump); // 没找到就不硬拉
  });
});
