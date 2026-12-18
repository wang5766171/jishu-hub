import { describe, expect, it } from "vitest";
import { deriveAttentionItems, dispatcherNoteOf } from "./attention-items";
import zh from "@/i18n/zh.json";
import en from "@/i18n/en.json";
import {
  ALL_LABEL_KEYS,
  DISPATCHER_TURN_KIND_LABEL_KEY,
  isSamePath,
  minutesSince,
  modelDisplayLabel,
  modelOptionLabel,
  parseSuggestion,
  pickDefaultAgent,
  projectNameOf,
  readRequestOptions,
  readRequestView,
  resolveAgentLabel,
  suggestionLabel,
} from "./labels";
import { makeDetail, makeRequest, makeStep } from "./__fixtures__/test-data";

const MINUTE = 60_000;

describe("labels：显示名（界面上不暴露智能体的内部标识）", () => {
  const chatAgents = [
    { id: "jishu-self", label: "Jishu Agent" },
    { id: "claude_code", label: "Claude Code" },
  ];

  it("智能体名：先取聊天页智能体清单（与切换器同一来源），再取指挥台候选清单；都不给标识", () => {
    expect(resolveAgentLabel("jishu-self", chatAgents, [])).toBe("Jishu Agent");
    // 聊天清单里没有：用指挥台候选清单里的（同一个字段的副本）。
    expect(resolveAgentLabel("codex", chatAgents, [{ id: "codex", label: "Codex" }])).toBe("Codex");
    // 聊天清单优先。
    expect(resolveAgentLabel("claude_code", chatAgents, [{ id: "claude_code", label: "别的名字" }])).toBe("Claude Code");
    // 候选清单给的 label 就是原始 id：当作没有，不给人看。
    expect(resolveAgentLabel("codex", chatAgents, [{ id: "codex", label: "codex" }, { id: "x", label: "  " }])).toBeNull();
    expect(resolveAgentLabel("nobody", chatAgents, [])).toBeNull();
    expect(resolveAgentLabel(null, chatAgents, [])).toBeNull();
    expect(resolveAgentLabel("", chatAgents, [])).toBeNull();
  });

  it("模型名：取模型选择器里那一项的显示名；找不到或只记了模型名时只显示模型名；没有模型为 null", () => {
    const options = [
      { value: "zhipu/glm-5.4", label: "智谱 AI · glm-5.4" },
      { value: "zhipu/flash", label: "智谱 AI · flash" },
    ];
    expect(modelOptionLabel(options, "zhipu", "glm-5.4")).toBe("智谱 AI · glm-5.4");
    expect(modelDisplayLabel(options, "zhipu", "glm-5.4")).toBe("智谱 AI · glm-5.4");
    // 候选里没有这一项：只显示模型名，不把「服务商/模型」拼给人看。
    expect(modelOptionLabel(options, "zhipu", "glm-9.9")).toBeNull();
    expect(modelDisplayLabel(options, "zhipu", "glm-9.9")).toBe("glm-9.9");
    // 只记了模型、没记服务商。
    expect(modelDisplayLabel(options, null, "flash")).toBe("flash");
    expect(modelOptionLabel([{ value: "flash", label: "Flash" }], null, "flash")).toBe("Flash");
    // 没有模型。
    expect(modelDisplayLabel(options, "zhipu", null)).toBeNull();
    expect(modelDisplayLabel(options, null, null)).toBeNull();
  });
});

describe("labels：路径与时间", () => {
  it("项目名取路径最后一段（反斜杠 / 正斜杠 / 末尾斜杠都认），空路径为 null", () => {
    expect(projectNameOf("D:\\work\\jishu-hub")).toBe("jishu-hub");
    expect(projectNameOf("/home/me/alpha/")).toBe("alpha");
    expect(projectNameOf("")).toBeNull();
    expect(projectNameOf(null)).toBeNull();
  });

  it("isSamePath：斜杠与末尾斜杠归一、大小写不敏感；任一为空即不同", () => {
    expect(isSamePath("D:\\work\\A", "d:/work/a/")).toBe(true);
    expect(isSamePath("/home/me/a", "/home/me/b")).toBe(false);
    expect(isSamePath(null, "/x")).toBe(false);
  });

  it("minutesSince：不足一分钟按一分钟，缺失或未来时刻为 null", () => {
    const now = 100 * MINUTE;
    expect(minutesSince(now - 1_000, now)).toBe(1);
    expect(minutesSince(now - 12 * MINUTE - 1, now)).toBe(12);
    expect(minutesSince(null, now)).toBeNull();
    expect(minutesSince(now + MINUTE, now)).toBeNull();
    expect(minutesSince(0, now)).toBeNull();
  });
});

describe("labels：分派者的建议", () => {
  it("按 approve / deny / option:<id> / text:<内容> 解析，整句当作自由答复", () => {
    expect(parseSuggestion("approve")).toEqual({ kind: "approve" });
    expect(parseSuggestion("Deny")).toEqual({ kind: "deny" });
    expect(parseSuggestion("option:opt-2")).toEqual({ kind: "option", id: "opt-2" });
    expect(parseSuggestion("text:先写测试")).toEqual({ kind: "text", text: "先写测试" });
    expect(parseSuggestion("先确认依赖版本")).toEqual({ kind: "text", text: "先确认依赖版本" });
    expect(parseSuggestion("  ")).toBeNull();
    expect(parseSuggestion(null)).toBeNull();
  });

  it("建议文案键：选项换成它的标签", () => {
    const options = [{ id: "a", label: "方案甲" }, { id: "b", label: "方案乙" }];
    expect(suggestionLabel({ kind: "approve" }, options).key).toBe("commandCenter.attention.suggestionApprove");
    expect(suggestionLabel({ kind: "deny" }, options).key).toBe("commandCenter.attention.suggestionDeny");
    expect(suggestionLabel({ kind: "option", id: "b" }, options)).toEqual({
      key: "commandCenter.attention.suggestionOption",
      params: { label: "方案乙" },
    });
    // 选项里找不到（或没有标签）：不把选项 id 给人看，只说建议另选一项。
    expect(suggestionLabel({ kind: "option", id: "zzz" }, options)).toEqual({
      key: "commandCenter.attention.suggestionOptionUnknown",
    });
    expect(suggestionLabel({ kind: "option", id: "c" }, [...options, { id: "c", label: "" }])).toEqual({
      key: "commandCenter.attention.suggestionOptionUnknown",
    });
    expect(suggestionLabel({ kind: "text", text: "继续" }, options)).toEqual({
      key: "commandCenter.attention.suggestionText",
      params: { text: "继续" },
    });
  });

  it("键映射都是 commandCenter.* 下的键", () => {
    expect(ALL_LABEL_KEYS.length).toBeGreaterThan(20);
    for (const key of ALL_LABEL_KEYS) expect(key).toMatch(/^commandCenter\.[A-Za-z.]+$/);
  });
});

describe("labels：读取执行者请求（容错）", () => {
  it("按契约形状读取提问的说明与选项", () => {
    const view = readRequestView(makeRequest({
      dispatcher_summary: "要不要顺带升级依赖？",
      payload: {
        prompt: "升级依赖吗",
        options: [{ id: "yes", label: "升级", description: "升到最新" }, { id: "no", label: "不升级" }],
        allow_multiple: false,
        allow_custom_text: true,
      },
    }));
    // 分派者的转述优先。
    expect(view.text).toBe("要不要顺带升级依赖？");
    expect(view.options).toEqual([
      { id: "yes", label: "升级", description: "升到最新" },
      { id: "no", label: "不升级", description: null },
    ]);
    expect(view.allowCustomText).toBe(true);
  });

  it("没有转述时退回请求自带的说明；审批请求取 summary / tool，且不带选项", () => {
    expect(readRequestView(makeRequest({ kind: "approval", payload: { summary: "删除 dist" } })).text).toBe("删除 dist");
    expect(readRequestView(makeRequest({ kind: "approval", payload: { tool: "rm" } })).text).toBe("rm");
    const view = readRequestView(makeRequest({ kind: "approval", payload: { options: [{ id: "x", label: "x" }] } }));
    expect(view.options).toEqual([]);
  });

  it("后端少给字段时降级：说明为 null、选项为空、是否可自由填写未知", () => {
    const view = readRequestView(makeRequest({ payload: null }));
    expect(view).toEqual({ kind: "interaction", text: null, options: [], allowCustomText: null });
  });

  it("选项读取：option_id 也认，没有 id 的项丢弃，非数组当没有；没有标签的项标签留空（不拿 id 顶替）", () => {
    expect(
      readRequestOptions({
        options: [
          { option_id: "a", label: "甲" },
          { label: "无 id" },
          "junk",
          { id: "b" },
        ] as never,
      }),
    ).toEqual([
      { id: "a", label: "甲", description: null },
      { id: "b", label: "", description: null },
    ]);
    expect(readRequestOptions({ options: "nope" as never })).toEqual([]);
    expect(readRequestOptions(null)).toEqual([]);
  });
});

describe("deriveAttentionItems：从详情算出需要你处理的清单", () => {
  it("没有注意标记、没有待答复请求时为空", () => {
    expect(deriveAttentionItems(makeDetail(), Date.now())).toEqual([]);
  });

  it("疑似卡住的步骤出一张卡并带分钟数；等答复的请求出请求卡，不再重复出步骤卡", () => {
    const now = 100 * MINUTE;
    const stuck = makeStep({
      id: "s-stuck",
      position: 2,
      status: "running",
      attention: "stuck",
      suspected_stuck: true,
      stuck_since: now - 30 * MINUTE,
      last_progress_at: now - 12 * MINUTE,
    });
    const waiting = makeStep({ id: "s-wait", position: 3, status: "running", attention: "manual_review" });
    const request = makeRequest({ id: "req-wait", step_id: "s-wait" });
    const items = deriveAttentionItems(makeDetail({ steps: [makeStep(), stuck, waiting], open_requests: [request] }), now);

    expect(items.map((item) => item.key)).toEqual(["step:s-stuck", "request:req-wait"]);
    const stepItem = items[0];
    expect(stepItem.type).toBe("step");
    if (stepItem.type === "step") {
      expect(stepItem.minutesStuck).toBe(12);
      expect(stepItem.relaying).toBe(false);
    }
    const requestItem = items[1];
    expect(requestItem.type).toBe("request");
    if (requestItem.type === "request") {
      expect(requestItem.step?.id).toBe("s-wait");
    }
  });

  it("需你答复但请求已答复（转达中）：只留一条说明卡并标成转达中", () => {
    const items = deriveAttentionItems(
      makeDetail({
        steps: [makeStep({ attention: "manual_review" })],
        open_requests: [makeRequest({ state: "answered" })],
      }),
      Date.now(),
    );
    expect(items).toHaveLength(1);
    const item = items[0];
    expect(item.type).toBe("step");
    if (item.type === "step") expect(item.relaying).toBe(true);
  });

  it("步骤卡带「分派者的判断」：读步骤上的「停下的说明」（v0.10.2 需求15 批次02）——主会话请你定的那一句（by = lead）；你停的 / 系统停的 / 没有说明都不带", () => {
    const blocked = makeStep({
      id: "s-blocked",
      status: "blocked",
      attention: "blocked",
      stop_note: { kind: "lead_escalated", text: "  认为需要你来决定：先等一步  ", suggestion: "等步骤 5 走完再重试", by: "lead", at: 3 },
    });
    const detail = makeDetail({
      steps: [blocked],
      events: [
        { seq: 1, task_id: blocked.task_id, step_id: blocked.id, at: 1, kind: "step_blocked", text: "受阻" },
        { seq: 2, task_id: blocked.task_id, step_id: blocked.id, at: 2, kind: "step_auto_instruct", text: "分派者替你推进了" },
      ],
    });
    expect(dispatcherNoteOf(blocked)).toBe("认为需要你来决定：先等一步");
    const items = deriveAttentionItems(detail, Date.now());
    const item = items[0];
    expect(item.type).toBe("step");
    if (item.type === "step") expect(item.dispatcherNote).toBe("认为需要你来决定：先等一步");
    // 没有说明（旧档案 / 主会话没接过手）→ 不带；时间线里残留的处置事件不再当判断用。
    expect(dispatcherNoteOf(makeStep())).toBeNull();
    const plain = deriveAttentionItems(makeDetail({ steps: [makeStep({ id: "s-plain", status: "blocked", attention: "blocked" })] }), Date.now())[0];
    if (plain.type === "step") expect(plain.dispatcherNote).toBeNull();
    // 你停的 / 系统停的：说明在（面板上写「为什么停」那两行），但不进「分派者的判断」。
    const mine = makeStep({
      id: "s-user",
      status: "interrupted",
      attention: "none",
      stop_note: { kind: "user_interrupt", text: "你打断了这一步。", suggestion: null, by: "user", at: 4 },
    });
    expect(dispatcherNoteOf(mine)).toBeNull();
  });

  it("分派者对话里「处置」一轮有名字（中英都有）", () => {
    const dig = (dict: unknown, key: string): unknown =>
      key.split(".").reduce((node, part) => (node as Record<string, unknown> | undefined)?.[part], dict);
    expect(dig(zh, DISPATCHER_TURN_KIND_LABEL_KEY.handle)).toBe("处置状况");
    expect(String(dig(en, DISPATCHER_TURN_KIND_LABEL_KEY.handle))).toBe("Handle a stuck step");
  });

  it("只有已转述 / 处理失败的请求才算等用户答复", () => {
    const items = deriveAttentionItems(
      makeDetail({ open_requests: [makeRequest({ state: "held" }), makeRequest({ id: "r-f", state: "failed" })] }),
      Date.now(),
    );
    expect(items.map((item) => item.key)).toEqual(["request:r-f"]);
  });
});


describe("pickDefaultAgent：在会话里发起任务时「取默认值」（v0.10.0 需求2 装包后第七轮反馈第 1 条，ST-G7）", () => {
  const agents = [
    { id: "claude_code", builtin: false, label: "Claude Code", usable: true, unusable_reason: null },
    { id: "jishu-self", builtin: true, label: "Jishu Agent", usable: true, unusable_reason: null },
  ];

  it("上次选的还在可用清单里 → 取上次选的；否则取内置智能体；没有内置的取第一个可用的", () => {
    expect(pickDefaultAgent(null, "claude_code", agents)).toBe("claude_code");
    expect(pickDefaultAgent(null, null, agents)).toBe("jishu-self");
    expect(pickDefaultAgent(null, "gone", agents)).toBe("jishu-self");
    expect(pickDefaultAgent(null, "claude_code", [agents[1]])).toBe("jishu-self");
    expect(pickDefaultAgent(null, undefined, [{ ...agents[0], builtin: false }])).toBe("claude_code");
    // 一个能用的都没有 → null（界面提示「还没有能用于任务的智能体」）。
    expect(pickDefaultAgent(null, "claude_code", [])).toBeNull();
  });

  it("人已经选过（previous）以人为准，不被上次记的和内置的改掉", () => {
    expect(pickDefaultAgent("claude_code", null, agents)).toBe("claude_code");
    expect(pickDefaultAgent("claude_code", "jishu-self", agents)).toBe("claude_code");
  });
});
