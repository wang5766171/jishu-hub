/**
 * 插件中心「已装」视图顶部的内置扩展健康横幅（v0.10.3 需求33）。
 *
 * D5 的教训：pi-subagents 0.72.0 与宿主不兼容时装得齐、起得来，界面上什么都不显示，后台派单
 * 静默全灭。现在装完 / 启动核对的两条断言没过、或判了不兼容，横幅要说清楚：哪个内置扩展、
 * 哪条断言不过、怎么处理；全过不渲染。
 *
 * 后端命令 `pi_builtin_extensions_health` 走替身（只读核对记录，不起引擎）。
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

/** `invokeCommand` 的替身：交出用例设定的核对记录。 */
const invokeState = vi.hoisted(() => ({ data: null as unknown, calls: [] as string[] }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (command: string) => {
    invokeState.calls.push(command);
    return Promise.resolve(invokeState.data);
  },
}));

import { BuiltinHealthBanner, describeBuiltinHealth, type BuiltinExtensionsHealth } from "./plugins-page/builtin-health-banner";

const health = (over: Partial<BuiltinExtensionsHealth> = {}): BuiltinExtensionsHealth => ({
  checked_at_ms: 1_700_000_000_000,
  failed: [],
  incompatible: [],
  names: { "pi-subagents": "子代理", "pi-lens": "写后诊断" },
  ...over,
});

afterEach(() => {
  cleanup();
  invokeState.data = null;
  invokeState.calls = [];
});

describe("BuiltinHealthBanner", () => {
  it("全过不渲染；读不到也当没问题", async () => {
    invokeState.data = health();
    const { container } = render(<BuiltinHealthBanner />);
    await waitFor(() => expect(invokeState.calls).toEqual(["pi_builtin_extensions_health"]));
    expect(container.querySelector("[data-builtin-ext-health]")).toBeNull();
    invokeState.data = null;
    const again = render(<BuiltinHealthBanner refreshKey={{}} />);
    await waitFor(() => expect(invokeState.calls.length).toBe(2));
    expect(again.container.querySelector("[data-builtin-ext-health]")).toBeNull();
    expect(describeBuiltinHealth(null, (k) => k)).toEqual([]);
    expect(describeBuiltinHealth(health(), (k) => k)).toEqual([]);
  });

  it("装着 ≠ 意图：说清是手动更新记录还是钉版", async () => {
    invokeState.data =
      health({
        failed: [
          {
            dir: "pi-lens",
            kind: "version",
            detail: "装着 4.3.0，该装 4.5.3（手动更新记录）",
            intent: "4.5.3",
            installed: "4.3.0",
            manual: true,
          },
          {
            dir: "pi-web-access",
            kind: "version",
            detail: "装着 0.31.0，该装 0.32.0（清单钉版）",
            intent: "0.32.0",
            installed: "0.31.0",
            manual: false,
          },
        ],
      });
    render(<BuiltinHealthBanner />);
    const alert = await screen.findByRole("alert");
    expect(alert.getAttribute("data-builtin-ext-dirs")).toBe("pi-lens,pi-web-access");
    expect(alert.textContent).toContain("写后诊断：装着 4.3.0，该装 4.5.3（你手动更新到的版本）");
    expect(alert.textContent).toContain("pi-web-access：装着 0.31.0，该装 0.32.0（随包钉定的版本）");
    expect(alert.textContent).toContain("内置扩展需要处理");
    expect(alert.textContent).toContain("机枢不会把它换成 latest");
    const rows = alert.querySelectorAll("[data-builtin-ext-dir]");
    expect(rows.length).toBe(2);
    expect(rows[0].getAttribute("data-builtin-ext-kind")).toBe("version");
  });

  it("宿主不兼容：预检缺的别名、放回了哪版、同一引擎不再重装", async () => {
    invokeState.data =
      health({
        failed: [
          {
            dir: "pi-subagents",
            kind: "host_compat",
            detail: "与当前引擎不兼容：后台派单预检缺 @earendil-works/pi-agent-core/node",
            missing: ["@earendil-works/pi-agent-core/node"],
            installed: "0.72.0",
          },
        ],
        incompatible: [
          [
            "pi-subagents",
            {
              version: "0.90.0",
              missing: ["@earendil-works/pi-agent-core/node"],
              host_version: "1.8.0-15",
              since_ms: 1_700_000_000_000,
              fell_back_to: "0.72.0",
            },
          ],
        ],
      });
    render(<BuiltinHealthBanner />);
    const alert = await screen.findByRole("alert");
    expect(alert.getAttribute("data-builtin-ext-dirs")).toBe("pi-subagents");
    expect(alert.textContent).toContain(
      "子代理：与当前引擎不兼容——后台派单预检缺 @earendil-works/pi-agent-core/node",
    );
    expect(alert.textContent).toContain(
      "子代理：0.90.0 已判定与引擎 1.8.0-15 不兼容，已放回能用的 0.72.0；同一引擎不再自动重装",
    );
    const kinds = Array.from(alert.querySelectorAll("[data-builtin-ext-kind]")).map((n) => n.getAttribute("data-builtin-ext-kind"));
    expect(kinds).toEqual(["host_compat", "incompatible"]);
  });
});
