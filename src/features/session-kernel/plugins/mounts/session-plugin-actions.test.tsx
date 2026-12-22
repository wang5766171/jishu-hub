// v0.10.2 需求13：header-action 宿主的可见性过滤——挂载点声明 visible(ctx)
// 时宿主按它过滤（确认43：另外三家的会话上「导出会话文件」「打开会话原始
// 目录」不显示）；没声明的照旧恒显示。
// v0.10.3 需求6：「…」菜单第二组的数据源 hook（useSessionPluginMenuItems）——
// 同一份可见性过滤喂给菜单，确认框节点随 hook 返回（菜单关了也要挂在树里）。
import { renderHook, act } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FolderDown, FolderSearch } from "lucide-react";
import type {
  HeaderActionMount,
  SessionKernelContext,
  SessionPluginDescriptor,
} from "../types";
import { useSessionPluginMenuItems, visibleHeaderActions } from "./session-plugin-actions";

// hook 从注册表取插件：替身换成测试件（visibleHeaderActions 的用例直接传清单，不受影响）。
const { registryPlugins } = vi.hoisted(() => ({
  registryPlugins: { current: [] as SessionPluginDescriptor[] },
}));
vi.mock("../registry", () => ({
  listSessionPlugins: () => registryPlugins.current,
}));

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

describe("header-action 的可见性过滤 visibleHeaderActions（v0.10.2 需求13）", () => {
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

describe("useSessionPluginMenuItems：「…」菜单第二组的数据源（v0.10.3 需求6）", () => {
  const clickA = vi.fn();
  const clickB = vi.fn();

  beforeEach(() => {
    clickA.mockClear();
    clickB.mockClear();
    registryPlugins.current = [
      plugin("session.alpha", [{ ...action("动作甲"), onClick: clickA }]),
      plugin("session.beta", [
        { ...action("动作乙", (ctx) => ctx.sessionMeta.agentId === "jishu-self"), onClick: clickB },
      ]),
    ];
  });

  it("可见动作一一映成菜单项：键、文字、图标同源，run 调挂载点的 onClick", () => {
    const { result } = renderHook(() =>
      useSessionPluginMenuItems(ctxFor("jishu-self"), new Set(["session.alpha", "session.beta"])),
    );
    expect(result.current.items.map((i) => i.key)).toEqual(["session.alpha:0", "session.beta:1"]);
    expect(result.current.items.map((i) => i.label)).toEqual(["动作甲", "动作乙"]);
    expect(result.current.items[0].icon).toBe(FolderDown);
    expect(result.current.items[1].icon).toBe(FolderSearch);
    // 确认框节点必须随 hook 返回（useConfirmDialog 契约）：菜单项点下去先关菜单再弹确认框。
    expect(result.current.confirmNode).toBeTruthy();
    act(() => {
      result.current.items[0].run();
      result.current.items[1].run();
    });
    expect(clickA).toHaveBeenCalledTimes(1);
    expect(clickB).toHaveBeenCalledTimes(1);
  });

  it("visible 不过的动作不进菜单：另一家的会话上只有「动作甲」", () => {
    const { result } = renderHook(() =>
      useSessionPluginMenuItems(ctxFor("claude-code"), new Set(["session.alpha", "session.beta"])),
    );
    expect(result.current.items.map((i) => i.key)).toEqual(["session.alpha:0"]);
    act(() => {
      result.current.items[0]?.run();
    });
    expect(clickA).toHaveBeenCalledTimes(1);
    expect(clickB).not.toHaveBeenCalled();
  });
});
