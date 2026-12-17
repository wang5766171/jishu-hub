// v0.10.2 需求13：header-action 宿主的可见性过滤——挂载点声明 visible(ctx)
// 时宿主按它过滤（确认43：另外三家的会话上「导出会话文件」「打开会话原始
// 目录」不显示）；没声明的照旧恒显示。
import { describe, expect, it } from "vitest";
import { FolderDown, FolderSearch } from "lucide-react";
import type {
  HeaderActionMount,
  SessionKernelContext,
  SessionPluginDescriptor,
} from "../types";
import { visibleHeaderActions } from "./session-plugin-actions";

function ctxFor(agentId: string | null): SessionKernelContext {
  return {
    sessionMeta: {
      agentId,
      agentName: null,
      model: null,
      thinkingLevel: null,
      contextUsed: null,
      contextTotal: null,
      projectPath: null,
      projectEncodedName: null,
    },
  } as unknown as SessionKernelContext;
}

const action = (label: string, visible?: (ctx: SessionKernelContext) => boolean): HeaderActionMount => ({
  kind: "header-action",
  labelKey: "k",
  labelFallback: label,
  icon: visible === undefined ? FolderDown : FolderSearch,
  onClick: () => {},
  ...(visible === undefined ? {} : { visible }),
});

const plugin = (id: string, mounts: HeaderActionMount[]): SessionPluginDescriptor => ({
  id,
  displayNameKey: id,
  displayNameFallback: id,
  contractVersion: 1,
  source: "builtin",
  permissions: [],
  mounts,
});

const enabledPlugin = plugin("session.export", [
  action("导出会话"),
  action("导出会话文件", (ctx) => ctx.sessionMeta.agentId === "jishu-self"),
]);
const otherPlugin = plugin("session.other", [action("别的动作")]);

const ids = (ctx: SessionKernelContext, enabled = new Set(["session.export", "session.other"])) =>
  visibleHeaderActions([enabledPlugin, otherPlugin], enabled, ctx).map((a) => a.mount.labelFallback);

describe("SessionPluginActions 的可见性过滤（v0.10.2 需求13）", () => {
  it("jishu-agent（jishu-self）会话：声明的动作全部渲染", () => {
    expect(ids(ctxFor("jishu-self"))).toEqual(["导出会话", "导出会话文件", "别的动作"]);
  });

  it("另外三家（claude-code/codex/opencode）会话：visible=false 的动作不渲染", () => {
    expect(ids(ctxFor("claude-code"))).toEqual(["导出会话", "别的动作"]);
    expect(ids(ctxFor("codex"))).toEqual(["导出会话", "别的动作"]);
    expect(ids(ctxFor("opencode"))).toEqual(["导出会话", "别的动作"]);
  });

  it("没有 agentId（新会话）时同样不渲染", () => {
    expect(ids(ctxFor(null))).toEqual(["导出会话", "别的动作"]);
  });

  it("enabled 过滤照旧生效；无 visible 的挂载不受影响", () => {
    const onlyOther = new Set(["session.other"]);
    expect(ids(ctxFor("jishu-self"), onlyOther)).toEqual(["别的动作"]);
  });
});
