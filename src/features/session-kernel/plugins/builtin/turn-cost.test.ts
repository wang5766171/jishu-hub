/**
 * 回合花销的登记对齐（v0.10.1 需求1 C-3）：内置会话插件要在三处登记——前端注册表、后端内置清单、随包目录。
 * 少一处就出事：后端没登记 → 插件页没有开关、启用过滤会把它摘掉；目录没登记 → 插件中心不出这张卡。
 * 另外两件：它在注册表里排在水位环前面（同一行里落在环的左边，「环 | 模型 | 思考档」不变）；
 * 后端把同名的已装件挡在前端装配之外（同装去重）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { turnCostPlugin } from "./turn-cost";

const ROOT = join(__dirname, "..", "..", "..", "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf-8");
const dig = (obj: unknown, key: string): unknown =>
  key.split(".").reduce<unknown>((cur, part) => (cur as Record<string, unknown> | undefined)?.[part], obj);

describe("回合花销：内置会话插件的登记对齐", () => {
  it("RG-1 描述符：内置件，挂在输入区尾部，中英都有名字和说明", () => {
    expect(turnCostPlugin.id).toBe("session.turn-cost");
    expect(turnCostPlugin.source).toBe("builtin");
    expect(turnCostPlugin.mounts.map((mount) => mount.kind)).toEqual(["composer-trailing"]);
    const zh = JSON.parse(read("src/i18n/zh.json"));
    const en = JSON.parse(read("src/i18n/en.json"));
    for (const lang of [zh, en]) {
      expect(dig(lang, String(turnCostPlugin.displayNameKey))).toBeTruthy();
      expect(dig(lang, String(turnCostPlugin.descriptionKey))).toBeTruthy();
    }
  });

  it("RG-2 后端内置清单里有它（不然插件页没有开关、启用过滤会把它摘掉）", () => {
    expect(read("src-tauri/src/agent/plugin.rs")).toMatch(/\("session\.turn-cost", "回合花销"\)/);
  });

  it("RG-3 随包目录里有它、在默认安装集里（不然插件中心不出这张卡、不是默认装）", () => {
    const curated = JSON.parse(read("src-tauri/resources/plugin-market/curated.json")) as {
      entries: Array<{ id: string; kind: string; required?: boolean }>;
    };
    const entry = curated.entries.find((item) => item.id === "session.turn-cost");
    expect(entry?.kind).toBe("builtin-ts");
    expect(entry?.required).toBe(true);
  });

  it("RG-4 注册表里排在水位环前面（同一行里落在环的左边）", () => {
    const registry = read("src/features/session-kernel/plugins/registry.ts");
    const list = registry.slice(registry.indexOf("const BUILTIN_SESSION_PLUGINS"));
    const cost = list.indexOf("turnCostPlugin,");
    expect(cost).toBeGreaterThan(0);
    expect(cost).toBeLessThan(list.indexOf("contextRingPlugin,"));
  });

  it("RG-5 后端把同名的已装件挡在前端装配之外（同装去重：内置登记优先）", () => {
    expect(read("src-tauri/src/commands/plugins.rs")).toMatch(
      /composed_manifests_for_frontend\(agent::plugin::composed_session_manifests\(\)\)/,
    );
  });
});
