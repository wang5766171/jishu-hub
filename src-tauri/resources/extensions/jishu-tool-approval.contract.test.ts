/**
 * jishu-tool-approval 契约：逐次工具审批按 Pi settings.json 的 toolApproval
 * 档位行事——off 不弹确认直接放行；smart / ask_always（未知值回落 smart）
 * 每次工具调用弹一次确认，标题带 "[jishu-tool-approval]<mode>|<tool>" 标记
 * （hub 侧据此把审批型 confirm 路由到策略链）；用户拒绝则阻塞并返回结构化
 * 原因。档位每次评估读盘，hub 保存即时生效。
 *
 * v0.10.0：按会话的「不询问」（每轮经 hubInvoke 查 hub 的任务登记）随现有
 * 任务实现清除——本扩展不再发起任何 hubInvoke 调用，这里锁定。
 *
 * 环境隔离：扩展在模块加载时按 `PI_CODING_AGENT_DIR` 定位 settings.json，
 * 所以先把它指到临时目录、重置模块缓存，再动态加载。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

const TITLE_PREFIX = "[jishu-tool-approval]";
const BASH = { toolName: "bash", input: { command: "npm test" } };

let agentRoot = "";
let handlers: Map<string, unknown>;

function writeSettings(content: string) {
  writeFileSync(join(agentRoot, "agent", "settings.json"), content);
}

function writeToolApproval(mode: unknown) {
  writeSettings(JSON.stringify({ toolApproval: mode }));
}

async function loadExtension(mode: unknown) {
  agentRoot = mkdtempSync(join(tmpdir(), "jishu-approval-ext-"));
  mkdirSync(join(agentRoot, "agent"));
  writeToolApproval(mode);
  process.env.PI_CODING_AGENT_DIR = agentRoot;
  vi.resetModules();
  const factory = (await import("./jishu-tool-approval")).default;
  handlers = new Map();
  factory({
    on: (event: string, handler: unknown) => handlers.set(event, handler),
  } as never);
}

/** 假 ctx：记录确认请求的 (标题, 正文) 与 select 调用；confirm 固定返回 answer。 */
function makeCtx(answer: boolean) {
  const confirms: Array<[string, string]> = [];
  const selects: string[] = [];
  return {
    confirms,
    selects,
    ui: {
      select: async (title: string) => {
        selects.push(title);
        return null;
      },
      confirm: async (title: string, message: string) => {
        confirms.push([title, message]);
        return answer;
      },
    },
  };
}

async function toolCall(ctx: ReturnType<typeof makeCtx>, event: unknown = BASH) {
  return (handlers.get("tool_call") as Handler)(event, ctx);
}

describe("jishu-tool-approval 逐次工具审批", () => {
  afterEach(() => {
    delete process.env.PI_CODING_AGENT_DIR;
    if (agentRoot) rmSync(agentRoot, { recursive: true, force: true });
  });

  it("只注册 tool_call 一个钩子——没有按轮向 hub 查询的前置钩子", async () => {
    await loadExtension("smart");
    expect([...handlers.keys()]).toEqual(["tool_call"]);
  });

  it("smart：每次工具调用弹一次确认，标题带标记与档位，正文取命令摘要；不经 hubInvoke", async () => {
    await loadExtension("smart");
    const ctx = makeCtx(true);
    expect(await toolCall(ctx)).toBeUndefined();
    expect(await toolCall(ctx)).toBeUndefined();
    expect(ctx.confirms).toEqual([
      [`${TITLE_PREFIX}smart|bash`, "npm test"],
      [`${TITLE_PREFIX}smart|bash`, "npm test"],
    ]);
    expect(ctx.selects).toEqual([]);
  });

  it("ask_always：照常逐次确认", async () => {
    await loadExtension("ask_always");
    const ctx = makeCtx(true);
    await toolCall(ctx);
    expect(ctx.confirms.map(([title]) => title)).toEqual([
      `${TITLE_PREFIX}ask_always|bash`,
    ]);
  });

  it("未知档位回落 smart", async () => {
    await loadExtension("whatever");
    const ctx = makeCtx(true);
    await toolCall(ctx);
    expect(ctx.confirms.map(([title]) => title)).toEqual([`${TITLE_PREFIX}smart|bash`]);
  });

  it("off：不弹确认直接放行", async () => {
    await loadExtension("off");
    const ctx = makeCtx(false);
    expect(await toolCall(ctx)).toBeUndefined();
    expect(ctx.confirms).toEqual([]);
  });

  it("用户拒绝：阻塞并返回结构化原因", async () => {
    await loadExtension("smart");
    expect(await toolCall(makeCtx(false))).toEqual({
      block: true,
      reason: "用户拒绝了此操作（工具 bash）",
    });
  });

  it("入参没有可摘要的字段时，正文回落「执行工具 <工具名>」", async () => {
    await loadExtension("smart");
    const ctx = makeCtx(true);
    await toolCall(ctx, { toolName: "write", input: { content: "x" } });
    expect(ctx.confirms).toEqual([[`${TITLE_PREFIX}smart|write`, "执行工具 write"]]);
  });

  it("档位每次评估读盘：运行中改 settings.json 即时生效", async () => {
    await loadExtension("smart");
    const asked = makeCtx(true);
    await toolCall(asked);
    expect(asked.confirms).toHaveLength(1);

    writeToolApproval("off");
    const silent = makeCtx(true);
    await toolCall(silent);
    expect(silent.confirms).toHaveLength(0);
  });

  it("settings.json 损坏：回默认 smart，照常确认", async () => {
    await loadExtension("off");
    writeSettings("not a json");
    const ctx = makeCtx(true);
    await toolCall(ctx);
    expect(ctx.confirms.map(([title]) => title)).toEqual([`${TITLE_PREFIX}smart|bash`]);
  });
});
