/**
 * 输入历史与会话草稿小仓库（内存缓存 + 后端权威）的测试。
 * 后端经替身 `@/hooks/use-invoke` 的 invokeCommand 假装；localStorage 只在
 * 一次性搬迁的用例里用到（jsdom 的内存存储，不碰真实用户数据）。
 */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));

import {
  carrySessionAttachments,
  carrySessionDraft,
  flushSessionDrafts,
  getSessionAttachments,
  getInputHistory,
  getSessionDraft,
  loadInputHistory,
  loadSessionDraft,
  migrateComposerState,
  pushInputHistory,
  resetComposerStateForTest,
  setSessionAttachments,
  setSessionDraft,
  useInputHistory,
  useSessionAttachments,
  useSessionDraft,
  type AttachedFile,
} from "./input-history";

/** 写链与加载都走 Promise，把微任务队列抽干让它们走完。 */
const drain = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const callsOf = (cmd: string) => invokeCommand.mock.calls.filter(([name]) => name === cmd);

beforeEach(() => {
  invokeCommand.mockReset();
  invokeCommand.mockResolvedValue(undefined);
  localStorage.clear();
  resetComposerStateForTest();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("输入历史（内存缓存 + composer_history_*）", () => {
  it("未加载返回空表；加载后读到后端清单", async () => {
    expect(getInputHistory("p1")).toEqual([]);
    invokeCommand.mockResolvedValueOnce(["a", "b"]);
    await loadInputHistory("p1");
    expect(invokeCommand).toHaveBeenCalledWith("composer_history_get", { projectKey: "p1" });
    expect(getInputHistory("p1")).toEqual(["a", "b"]);
  });

  it("后端返回异常形状按空表处理（含非字符串项）", async () => {
    invokeCommand.mockResolvedValueOnce({ nope: true });
    await loadInputHistory("p1");
    expect(getInputHistory("p1")).toEqual([]);
    invokeCommand.mockResolvedValueOnce(["a", 1, null, "b"]);
    await loadInputHistory("p1");
    expect(getInputHistory("p1")).toEqual(["a", "b"]);
  });

  it("读失败不清空已有缓存（后端是权威，但不能因为失败就把界面读空）", async () => {
    invokeCommand.mockResolvedValueOnce(["a"]);
    await loadInputHistory("p1");
    expect(getInputHistory("p1")).toEqual(["a"]);
    invokeCommand.mockRejectedValueOnce(new Error("boom"));
    await loadInputHistory("p1");
    expect(getInputHistory("p1")).toEqual(["a"]);
  });

  it("push 先改缓存（同步可见）再落后端；空内容与空项目不入列", async () => {
    pushInputHistory("p1", "第一条");
    expect(getInputHistory("p1")).toEqual(["第一条"]);
    pushInputHistory("p1", "  第二条  "); // trim 后入列
    pushInputHistory("p1", "   "); // 空白不入列
    pushInputHistory(null, "孤儿"); // 空项目不入列
    expect(getInputHistory("p1")).toEqual(["第二条", "第一条"]);
    expect(getInputHistory(null)).toEqual([]);
    await drain();
    expect(callsOf("composer_history_push").map(([, args]) => args.text)).toEqual([
      "第一条",
      "第二条",
    ]);
  });

  it("去重（重复的移到最前）与上限 100", () => {
    pushInputHistory("p1", "第一条");
    pushInputHistory("p1", "第二条");
    pushInputHistory("p1", "第一条");
    expect(getInputHistory("p1")).toEqual(["第一条", "第二条"]);
    for (let i = 0; i < 120; i++) pushInputHistory("p1", `消息-${i}`);
    const list = getInputHistory("p1");
    expect(list).toHaveLength(100);
    expect(list[0]).toBe("消息-119");
    expect(list[99]).toBe("消息-20");
  });

  it("同一键的写排队按先后执行；不同键互不等待", async () => {
    const resolvers: Array<() => void> = [];
    invokeCommand.mockImplementation(
      () => new Promise<void>((resolve) => resolvers.push(resolve)),
    );
    pushInputHistory("p1", "第一条");
    pushInputHistory("p1", "第二条");
    await drain();
    // 第一笔没落库前，第二笔不发出（顺序由队列保证）
    expect(invokeCommand).toHaveBeenCalledTimes(1);
    expect(invokeCommand.mock.calls[0]).toEqual([
      "composer_history_push",
      { projectKey: "p1", text: "第一条" },
    ]);
    resolvers[0]();
    await drain();
    expect(invokeCommand).toHaveBeenCalledTimes(2);
    expect(invokeCommand.mock.calls[1]).toEqual([
      "composer_history_push",
      { projectKey: "p1", text: "第二条" },
    ]);
    // 不同键互不等待：p1 还在飞，p2 立刻发出
    pushInputHistory("p2", "别的项目");
    await drain();
    expect(invokeCommand).toHaveBeenCalledTimes(3);
    resolvers.forEach((resolve) => resolve());
    await drain();
  });

  it("后端写失败只记日志，缓存不回滚", async () => {
    invokeCommand.mockImplementation((cmd: string) =>
      cmd === "composer_history_push" ? Promise.reject(new Error("boom")) : Promise.resolve([]),
    );
    pushInputHistory("p1", "第一条");
    expect(getInputHistory("p1")).toEqual(["第一条"]);
    await drain();
    expect(getInputHistory("p1")).toEqual(["第一条"]);
  });
});

describe("会话草稿（内存缓存 + composer_draft_*）", () => {
  it("未加载返回空串；加载后读到后端草稿（无记录 null → 空串）", async () => {
    expect(getSessionDraft("p1:s1")).toBe("");
    invokeCommand.mockResolvedValueOnce("草稿内容");
    await loadSessionDraft("p1:s1");
    expect(invokeCommand).toHaveBeenCalledWith("composer_draft_get", { draftKey: "p1:s1" });
    expect(getSessionDraft("p1:s1")).toBe("草稿内容");
    invokeCommand.mockResolvedValueOnce(null);
    await loadSessionDraft("p1:s1");
    expect(getSessionDraft("p1:s1")).toBe("");
    invokeCommand.mockRejectedValueOnce(new Error("boom"));
    await loadSessionDraft("p1:s1");
    expect(getSessionDraft("p1:s1")).toBe("");
  });

  it("写做 400ms 防抖：窗口内连打只落最后一次的值", async () => {
    vi.useFakeTimers();
    setSessionDraft("p1:s1", "第一版");
    expect(getSessionDraft("p1:s1")).toBe("第一版"); // 缓存同步可见
    expect(invokeCommand).not.toHaveBeenCalled();
    setSessionDraft("p1:s1", "第二版");
    await vi.advanceTimersByTimeAsync(399);
    expect(invokeCommand).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(invokeCommand).toHaveBeenCalledTimes(1);
    expect(invokeCommand).toHaveBeenCalledWith("composer_draft_set", {
      draftKey: "p1:s1",
      text: "第二版",
    });
    // 同值重复写不触发新的落库
    setSessionDraft("p1:s1", "第二版");
    await vi.advanceTimersByTimeAsync(1000);
    expect(invokeCommand).toHaveBeenCalledTimes(1);
  });

  it("flushSessionDrafts 立刻写完且之后不重复落库", async () => {
    vi.useFakeTimers();
    setSessionDraft("p1:s2", "还没写出去的");
    expect(invokeCommand).not.toHaveBeenCalled();
    flushSessionDrafts();
    await vi.advanceTimersByTimeAsync(0);
    expect(invokeCommand).toHaveBeenCalledWith("composer_draft_set", {
      draftKey: "p1:s2",
      text: "还没写出去的",
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(invokeCommand).toHaveBeenCalledTimes(1);
  });

  it("打完字 400ms 内输入框卸下又装回（读回来的是后端的旧值）：不盖掉刚打的字；写完以后再读照常", async () => {
    vi.useFakeTimers();
    setSessionDraft("p1:s3", "刚打的字"); // 还在防抖窗口里，后端那一份是空的
    await act(async () => {
      await loadSessionDraft("p1:s3"); // 钩子挂载时发起的读：本地有没写完的，根本不去读
    });
    expect(getSessionDraft("p1:s3")).toBe("刚打的字");
    expect(callsOf("composer_draft_get")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(400);
    expect(invokeCommand).toHaveBeenCalledWith("composer_draft_set", { draftKey: "p1:s3", text: "刚打的字" });
    // 写完以后：后端是权威，读回来什么就是什么
    invokeCommand.mockResolvedValueOnce("别处改过的");
    await act(async () => {
      await loadSessionDraft("p1:s3");
    });
    expect(getSessionDraft("p1:s3")).toBe("别处改过的");
  });

  it("读后端的这一会儿本地改了：读回来的旧值不盖", async () => {
    let resolveLoad!: (value: unknown) => void;
    invokeCommand.mockImplementationOnce(() => new Promise((resolve) => {
      resolveLoad = resolve;
    }));
    const loading = loadSessionDraft("p1:s4");
    setSessionDraft("p1:s4", "读的过程里打的");
    resolveLoad("后端里的旧值");
    await act(async () => {
      await loading;
    });
    expect(getSessionDraft("p1:s4")).toBe("读的过程里打的");
  });

  it("写没成功（后端报错）：这一笔一直算没写完，读回来的旧值不盖", async () => {
    vi.useFakeTimers();
    setSessionDraft("p1:s5", "没写成的字");
    invokeCommand.mockRejectedValueOnce(new Error("boom"));
    await vi.advanceTimersByTimeAsync(400);
    invokeCommand.mockResolvedValueOnce("上一回存的");
    await act(async () => {
      await loadSessionDraft("p1:s5");
    });
    expect(getSessionDraft("p1:s5")).toBe("没写成的字");
  });

  it("前一笔还挂着没回来时又改了：前一笔写完不算数，要等后一笔写完才让读回来的值盖", async () => {
    vi.useFakeTimers();
    let resolveFirst!: () => void;
    invokeCommand.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveFirst = resolve;
    }));
    setSessionDraft("p1:s6", "第一版");
    await vi.advanceTimersByTimeAsync(400); // 第一笔写发出去了，挂着
    setSessionDraft("p1:s6", "第二版"); // 这一会儿又改了，第二笔排队着
    await vi.advanceTimersByTimeAsync(400);
    resolveFirst(); // 第一笔回来：后端收下的只是第一版
    invokeCommand.mockResolvedValueOnce("第一版");
    await act(async () => {
      await loadSessionDraft("p1:s6");
    });
    expect(getSessionDraft("p1:s6")).toBe("第二版"); // 第二笔还没写完：不盖
    invokeCommand.mockResolvedValueOnce("第二版");
    await act(async () => {
      await drain();
      await loadSessionDraft("p1:s6");
    });
    expect(getSessionDraft("p1:s6")).toBe("第二版");
    invokeCommand.mockResolvedValueOnce("写完以后别处改的");
    await act(async () => {
      await loadSessionDraft("p1:s6");
    });
    expect(getSessionDraft("p1:s6")).toBe("写完以后别处改的");
  });
});

describe("一次性搬迁（localStorage 旧键 → 后端，逐键独立）", () => {
  const HISTORY_KEY = "jishu-hub:input-history:p1";
  const DRAFT_KEY = "jishu-hub:draft:p1:s1";

  it("后端为空才写入：历史按旧列表反序搬（后端插最前），搬完删键", async () => {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(["新一条", "旧一条"]));
    localStorage.setItem(DRAFT_KEY, "未发送草稿");
    localStorage.setItem("jishu-hub:input-history:", "空项目键"); // 项目名为空：跳过不删
    invokeCommand.mockImplementation(async (cmd: string) => {
      if (cmd === "composer_history_get") return [];
      if (cmd === "composer_draft_get") return null;
      return undefined;
    });
    await migrateComposerState();
    // 旧列表最新在前；后端 push 是「插到最前」，所以最旧的先发，搬完顺序不变
    expect(callsOf("composer_history_push").map(([, args]) => args)).toEqual([
      { projectKey: "p1", text: "旧一条" },
      { projectKey: "p1", text: "新一条" },
    ]);
    expect(invokeCommand).toHaveBeenCalledWith("composer_draft_set", {
      draftKey: "p1:s1",
      text: "未发送草稿",
    });
    expect(localStorage.getItem(HISTORY_KEY)).toBeNull();
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
    expect(localStorage.getItem("jishu-hub:input-history:")).toBe("空项目键");
  });

  it("后端已有：不覆盖（后端是权威），本地旧键照删", async () => {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(["本地旧历史"]));
    localStorage.setItem(DRAFT_KEY, "本地旧草稿");
    invokeCommand.mockImplementation(async (cmd: string) => {
      if (cmd === "composer_history_get") return ["后端已有"];
      if (cmd === "composer_draft_get") return "后端已有草稿";
      return undefined;
    });
    await migrateComposerState();
    expect(callsOf("composer_history_push")).toHaveLength(0);
    expect(callsOf("composer_draft_set")).toHaveLength(0);
    expect(localStorage.getItem(HISTORY_KEY)).toBeNull();
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
  });

  it("中途失败：失败的键留在本地下次再试，其余键照搬", async () => {
    localStorage.setItem("jishu-hub:input-history:pFail", JSON.stringify(["甲", "乙"]));
    localStorage.setItem("jishu-hub:input-history:pOk", JSON.stringify(["丙"]));
    invokeCommand.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "composer_history_get") return [];
      if (cmd === "composer_history_push") {
        if (args?.projectKey === "pFail") throw new Error("boom");
        return undefined;
      }
      return undefined;
    });
    await migrateComposerState();
    expect(localStorage.getItem("jishu-hub:input-history:pFail")).toBe(JSON.stringify(["甲", "乙"]));
    expect(localStorage.getItem("jishu-hub:input-history:pOk")).toBeNull();
    // pFail 搬到一半（乙）才失败：已写入的部分留在后端，键不删
    expect(
      callsOf("composer_history_push")
        .filter(([, args]) => args.projectKey === "pFail")
        .map(([, args]) => args.text),
    ).toEqual(["乙"]);
  });

  it("草稿写失败：键留下次再试", async () => {
    localStorage.setItem(DRAFT_KEY, "草稿");
    invokeCommand.mockImplementation(async (cmd: string) => {
      if (cmd === "composer_draft_get") return null;
      if (cmd === "composer_draft_set") throw new Error("boom");
      return undefined;
    });
    await migrateComposerState();
    expect(localStorage.getItem(DRAFT_KEY)).toBe("草稿");
  });

  it("读后端失败：键留下次再试", async () => {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(["一条"]));
    invokeCommand.mockRejectedValue(new Error("boom"));
    await migrateComposerState();
    expect(localStorage.getItem(HISTORY_KEY)).toBe(JSON.stringify(["一条"]));
  });

  it("超长旧草稿不搬（后端不收超长，写了等于丢）：不写也不删", async () => {
    const long = "字".repeat(200_001);
    localStorage.setItem(DRAFT_KEY, long);
    invokeCommand.mockImplementation(async (cmd: string) =>
      cmd === "composer_draft_get" ? null : undefined,
    );
    await migrateComposerState();
    expect(callsOf("composer_draft_set")).toHaveLength(0);
    expect(localStorage.getItem(DRAFT_KEY)).toBe(long);
  });

  it("同一次启动只搬一轮", async () => {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(["一条"]));
    invokeCommand.mockImplementation(async (cmd: string) =>
      cmd === "composer_history_get" ? [] : undefined,
    );
    await migrateComposerState();
    await migrateComposerState();
    expect(callsOf("composer_history_get")).toHaveLength(1);
  });
});

describe("钩子（useSyncExternalStore + 挂载加载）", () => {
  it("useInputHistory：未加载先给空表，读到后更新；push 经缓存即时可见", async () => {
    invokeCommand.mockImplementation(async (cmd: string) =>
      cmd === "composer_history_get" ? ["a"] : undefined,
    );
    const { result } = renderHook(() => useInputHistory("p1"));
    expect(result.current).toEqual([]);
    await act(async () => {
      await drain();
    });
    expect(result.current).toEqual(["a"]);
    act(() => {
      pushInputHistory("p1", "b");
    });
    expect(result.current).toEqual(["b", "a"]);
  });

  it("useSessionDraft：draft 随加载到达；setDraft 写缓存并防抖落库", async () => {
    invokeCommand.mockImplementation(async (cmd: string) =>
      cmd === "composer_draft_get" ? "后端草稿" : undefined,
    );
    const { result } = renderHook(() => useSessionDraft("p1:s9"));
    expect(result.current.draft).toBe("");
    await act(async () => {
      await drain();
    });
    expect(result.current.draft).toBe("后端草稿");
    act(() => {
      result.current.setDraft("新输入");
    });
    expect(result.current.draft).toBe("新输入");
    expect(getSessionDraft("p1:s9")).toBe("新输入");
    act(() => {
      flushSessionDrafts();
    });
    await act(async () => {
      await drain();
    });
    expect(invokeCommand).toHaveBeenCalledWith("composer_draft_set", {
      draftKey: "p1:s9",
      text: "新输入",
    });
  });
});

describe("草稿跟着会话号走（新对话的第一句发出去以后会话号才出来）", () => {
  it("在途里接着打的字挪到新会话号名下，「新会话」那把键下清空", () => {
    setSessionDraft("p:new", "第二句");
    carrySessionDraft("p:real-1", "p:new", "第二句");
    expect(getSessionDraft("p:real-1")).toBe("第二句");
    expect(getSessionDraft("p:new")).toBe("");
  });

  it("挪过去以后紧跟着的那一次异步读（后端那一份还是空的）不盖掉它；等这一笔写完后端，下一次读照常", async () => {
    vi.useFakeTimers();
    let resolveLoad!: (value: unknown) => void;
    invokeCommand.mockImplementationOnce(() => new Promise((resolve) => {
      resolveLoad = resolve;
    }));
    let loading!: Promise<void>;
    act(() => {
      loading = loadSessionDraft("p:real-1"); // 会话号换了：钩子发起的那一次读，还没回来
    });
    carrySessionDraft("p:real-1", "p:new", "第二句");
    resolveLoad(null); // 后端：这个会话号下还没有草稿
    await act(async () => {
      await loading;
    });
    expect(getSessionDraft("p:real-1")).toBe("第二句");
    // 这一笔还在 400ms 防抖里、没写完后端：这时候再读，后端那一份还是旧的，照样不盖
    invokeCommand.mockResolvedValueOnce("不该出现的旧值");
    await act(async () => {
      await loadSessionDraft("p:real-1");
    });
    expect(getSessionDraft("p:real-1")).toBe("第二句");
    await vi.advanceTimersByTimeAsync(400); // 写完后端
    expect(invokeCommand).toHaveBeenCalledWith("composer_draft_set", { draftKey: "p:real-1", text: "第二句" });
    invokeCommand.mockResolvedValueOnce("后来存的");
    await act(async () => {
      await loadSessionDraft("p:real-1");
    });
    expect(getSessionDraft("p:real-1")).toBe("后来存的");
  });
});

describe("会话附件草稿（与文字同一把键，内存缓存不落盘——需求28）", () => {
  const img = (id: string): AttachedFile => ({
    id,
    data: "QUJD",
    filename: `${id}.png`,
    label: `图片${id}`,
    isImage: true,
  });

  it("R28-1 文字 + 图片同一把键各自存取互不覆盖；updater 写法可用", () => {
    expect(getSessionAttachments("p1:s1")).toEqual([]);
    setSessionAttachments("p1:s1", [img("a")]);
    expect(getSessionAttachments("p1:s1").map((f) => f.id)).toEqual(["a"]);
    setSessionDraft("p1:s1", "同一把键的文字");
    expect(getSessionDraft("p1:s1")).toBe("同一把键的文字");
    expect(getSessionAttachments("p1:s1")).toHaveLength(1);
    setSessionAttachments("p1:s1", (prev) => [...prev, img("b")]);
    expect(getSessionAttachments("p1:s1").map((f) => f.id)).toEqual(["a", "b"]);
    expect(getSessionDraft("p1:s1")).toBe("同一把键的文字");
    // 附件存取全程不发出任何后端调用（内存缓存不落盘，E(需求28)-1）；
    // 上面的文字写只是排了防抖计时器，此刻也没发出调用。
    expect(invokeCommand).not.toHaveBeenCalled();
  });

  it("R28-1 写空数组删键；键空 no-op；空快照引用稳定（useSyncExternalStore 不抖）", () => {
    setSessionAttachments("p1:s2", [img("a")]);
    setSessionAttachments("p1:s2", []);
    expect(getSessionAttachments("p1:s2")).toEqual([]);
    setSessionAttachments(null, [img("a")]);
    setSessionAttachments(undefined, (prev) => prev);
    expect(getSessionAttachments(null)).toEqual([]);
    expect(getSessionAttachments("键甲")).toBe(getSessionAttachments("键乙"));
  });

  it("R28-1 carrySessionAttachments：保序随迁、from 清空、重入幂等、to 已有时接在后面", () => {
    setSessionAttachments("p1:new", [img("a"), img("b")]);
    carrySessionAttachments("p1:s1", "p1:new");
    expect(getSessionAttachments("p1:s1").map((f) => f.id)).toEqual(["a", "b"]);
    expect(getSessionAttachments("p1:new")).toEqual([]);
    carrySessionAttachments("p1:s1", "p1:new"); // 重入：from 已空，不重复
    expect(getSessionAttachments("p1:s1")).toHaveLength(2);
    carrySessionAttachments("p1:s1", "p1:s1"); // 同键：不动
    carrySessionAttachments("p1:s2", null); // from 空：不动
    expect(getSessionAttachments("p1:s2")).toEqual([]);
    setSessionAttachments("p1:s3", [img("z")]);
    setSessionAttachments("p1:new3", [img("y")]);
    carrySessionAttachments("p1:s3", "p1:new3");
    expect(getSessionAttachments("p1:s3").map((f) => f.id)).toEqual(["z", "y"]);
    expect(getSessionAttachments("p1:new3")).toEqual([]);
  });

  it("R28-1 钩子：键变化快照跟着走（切会话隔离）；写经钩子同步可见；键空 no-op", () => {
    setSessionAttachments("p1:s1", [img("a")]);
    const { result, rerender } = renderHook(({ key }) => useSessionAttachments(key), {
      initialProps: { key: "p1:s1" as string | null },
    });
    expect(result.current.files.map((f) => f.id)).toEqual(["a"]);
    rerender({ key: "p1:s2" });
    expect(result.current.files).toEqual([]); // B 的框里没有 A 的附件
    act(() => {
      result.current.setFiles((prev) => [...prev, img("b")]);
    });
    expect(result.current.files.map((f) => f.id)).toEqual(["b"]);
    expect(getSessionAttachments("p1:s2").map((f) => f.id)).toEqual(["b"]);
    expect(getSessionAttachments("p1:s1")).toHaveLength(1); // A 的那份原样
    rerender({ key: "p1:s1" });
    expect(result.current.files.map((f) => f.id)).toEqual(["a"]); // 切回原样
    rerender({ key: null });
    expect(result.current.files).toEqual([]);
    act(() => {
      result.current.setFiles([img("x")]);
    });
    expect(getSessionAttachments("p1:s1")).toHaveLength(1); // 键空不写入
  });
});
