/**
 * 右侧栏的面板是谁弹开的（v0.10.1 需求1 B1-4）。
 *
 * 产物中心换归属（切会话 / 看板上换任务）时，新归属没有产物就把侧栏收掉——修复22 是为了「A 会话 preview_html
 * 自动展开的侧栏不跟进新会话」。可面板分不清是谁弹开的：人自己点开的产物中心，在看板上切到没产物的任务、
 * 在会话页切会话，也照样被收掉。现在壳层记一个「是不是插件自己请求弹开的」（session-sidebar 的 requested）：
 * 插件请求（ctx.openPanel）和「每个新会话自动展开」两条路记 true；人从能力中心点开记 false。
 * 这里用产物中心的真实声明（内容件换成探针）走这三条路。
 */
import { fireEvent, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionKernelContext } from "../types";

vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: vi.fn(async () => null) }));
vi.mock("@/components/dev/dev-log-center", () => ({ DevLogPanel: () => null }));

const plugins = vi.hoisted(() => [] as unknown[]);
vi.mock("../registry", () => ({
  listSessionPlugins: () => plugins,
  useEnabledSessionPlugins: () => new Set((plugins as Array<{ id: string }>).map((p) => p.id)),
}));

import { SessionPanelLayer } from "./session-panel-layer";
import { artifactsPlugin, ARTIFACTS_PLUGIN_ID } from "../builtin/artifacts";
import { requestPanelActivation } from "../../shell/panel-activation";
import { getSessionSidebarState, resetSessionSidebarForTest } from "../../shell/session-sidebar";
import { setPluginConfigForTest } from "../config-plane";

function Probe() {
  return <div data-testid="probe" />;
}

plugins.push({ ...artifactsPlugin, mounts: [{ ...artifactsPlugin.mounts[0] }, { ...artifactsPlugin.mounts[1], Component: Probe }] });

const ctxWith = (sessionId: string | null = "s1"): SessionKernelContext =>
  ({
    sessionId,
    messages: [],
    turns: [],
    activeTurnIndex: 0,
    subscribe: { messages: () => () => {} },
  }) as unknown as SessionKernelContext;

const hubButton = () => document.querySelector("[data-session-hub-button]") as HTMLElement;
const hubEntry = () => document.querySelector(`[data-session-hub-entry="${ARTIFACTS_PLUGIN_ID}"]`) as HTMLElement | null;

describe("右侧栏的面板是谁弹开的（v0.10.1 需求1 B1-4）", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetSessionSidebarForTest();
    setPluginConfigForTest({}, ARTIFACTS_PLUGIN_ID);
  });

  it("插件请求展开（preview_html 走的就是这条）：记成「自己弹开的」", async () => {
    render(<SessionPanelLayer ctx={ctxWith("s1")} />);
    requestPanelActivation(ARTIFACTS_PLUGIN_ID);
    await waitFor(() => expect(getSessionSidebarState().openId).toBe(ARTIFACTS_PLUGIN_ID));
    expect(getSessionSidebarState().requested).toBe(true);
  });

  it("「每个新会话自动展开」的也算「自己弹开的」", async () => {
    setPluginConfigForTest({ "ui.autoOpen": "every-session" }, ARTIFACTS_PLUGIN_ID);
    render(<SessionPanelLayer ctx={ctxWith("s1")} />);
    await waitFor(() => expect(getSessionSidebarState().openId).toBe(ARTIFACTS_PLUGIN_ID));
    expect(getSessionSidebarState().requested).toBe(true);
  });

  it("人从能力中心点开：记成「人打开的」——哪怕它上一刻是自己弹开的", async () => {
    render(<SessionPanelLayer ctx={ctxWith("s1")} />);
    requestPanelActivation(ARTIFACTS_PLUGIN_ID);
    await waitFor(() => expect(getSessionSidebarState().openId).toBe(ARTIFACTS_PLUGIN_ID));
    expect(getSessionSidebarState().requested).toBe(true);
    // 右侧栏展开着时点能力中心按钮 = 收起为胶囊；胶囊态再点 = 弹清单
    fireEvent.click(hubButton());
    await waitFor(() => expect(getSessionSidebarState().collapsed).toBe(true));
    fireEvent.click(hubButton());
    await waitFor(() => expect(hubEntry()).toBeTruthy());
    fireEvent.click(hubEntry()!);
    await waitFor(() => expect(getSessionSidebarState().requested).toBe(false));
    expect(getSessionSidebarState()).toMatchObject({ openId: ARTIFACTS_PLUGIN_ID, collapsed: false });
  });
});
