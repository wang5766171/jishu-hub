/** v0.10.2 需求8：模型设置页「应用」一条龙 + 从零减步。
 *
 * 钉住验收（批次01 03 验收标准 #1、#6、#7）：
 * - 从零（空 models.json、无默认）走「点供应商 → 贴密钥 → 应用」，探测到的模型
 *   直接进清单，没有默认时把清单里最新的一个记为默认——中间不点「保存」「启用」
 *   「设为激活」任何一下；
 * - 页面不再有「当前模型」卡、「启用此渠道」「设为激活」按钮。
 *
 * 本文件随需求8 第 1 步先红（现状：保存只写渠道字段、探测结果只落缓存库、
 * 默认要人点一下才写）；第 3 步落地后转绿。
 */
import i18n from "@/i18n";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/agents", () => ({
  useAgent: () => ({ manageAgentId: "jishu-self", manageAgent: { id: "jishu-self" } }),
}));

/** invoke 调用记录：cmd → args[]。 */
const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
const invokeCommandMock = vi.fn(async (cmd: string, args: Record<string, unknown>) => {
  calls.push({ cmd, args });
  switch (cmd) {
    case "get_models_config":
      return { providers: {} };
    case "get_active":
      return null;
    case "set_models_config":
      return null;
    case "set_active":
      return null;
    case "channel_models_stored":
      return null;
    case "model_visibility_list":
      return {};
    case "channel_custom_models_get":
      return null;
    case "channel_models_probe_and_store":
      return {
        supported: true,
        models: ["glm-5.2", "glm-5.3"],
        endpoint: "https://open.bigmodel.cn/api/anthropic/models",
        error: null,
      };
    default:
      return null;
  }
});
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (...args: unknown[]) => invokeCommandMock(...(args as [string, Record<string, unknown>])),
}));

vi.mock("@/components/ui/confirm-dialog", () => ({
  useConfirmDialog: () => ({ confirm: async () => true, dialogNode: null }),
}));

/** 页头按钮的替身：ModelManager 把提交函数注册上来，这里替用户点它。 */
let headerApply: (() => void) | null = null;
const registerSave = (fn: (() => void) | null) => {
  headerApply = fn;
};

async function renderManager() {
  const { ModelManager } = await import("./model-manager");
  render(
    <ModelManager
      onChanged={() => {}}
      onActiveModelChange={() => {}}
      onSaveStateChange={() => {}}
      registerSave={registerSave}
    />,
  );
}

const commandNames = () => calls.map((c) => c.cmd);
const callsOf = (cmd: string) => calls.filter((c) => c.cmd === cmd);
const last = <T,>(arr: T[]): T | undefined => arr[arr.length - 1];

/** 渲染完、左栏渠道列表读出来（loading 结束）再往下走。 */
async function renderAndLoad() {
  await renderManager();
  await waitFor(() => expect(screen.getByRole("button", { name: /智谱 AI/ })).toBeTruthy());
}

describe("模型设置页「应用」一条龙（v0.10.2 需求8）", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });
  beforeEach(() => {
    calls.length = 0;
    headerApply = null;
  });

  it("从零：点供应商 → 贴密钥 → 点应用，探测转正进清单、无默认时把最新的一个记为默认", async () => {
    await renderAndLoad();
    // 1 击：左栏点预置供应商（骨架，地址协议已预填）。
    fireEvent.click(screen.getByRole("button", { name: /智谱 AI/ }));
    // 贴密钥。
    fireEvent.change(screen.getByLabelText("API 密钥"), { target: { value: "sk-test-key" } });
    // 页头按钮出现（dirty 上抛）。
    await waitFor(() => expect(headerApply).toBeTruthy());
    // 1 击：应用。
    await headerApply?.();

    // 应用一条龙：渠道字段写盘 → 探测 → 探测到的直接进清单 → 无默认时记默认。
    await waitFor(() => {
      expect(commandNames()).toContain("channel_models_probe_and_store");
    });
    const persisted = callsOf("set_models_config").map((c) => c.args.config as {
      providers: Record<string, { apiKey?: string; models?: Array<{ id: string }> }>;
    });
    const zhipu = last(persisted)?.providers.zhipu;
    expect(zhipu?.apiKey).toBe("sk-test-key");
    expect(
      (zhipu?.models ?? []).map((m) => m.id).sort(),
      "探测到的模型要直接进清单，不用点一下转正",
    ).toEqual(["glm-5.2", "glm-5.3"]);
    // 还没有默认：清单里版本最新的一个（glm-5.3）记为默认——发消息前不需要再点任何一下。
    await waitFor(() => {
      expect(commandNames()).toContain("set_active");
    });
    expect(last(callsOf("set_active"))?.args.active).toEqual({
      provider: "zhipu",
      model: "glm-5.3",
    });
  });

  it("页面上没有「当前模型」卡，没有「启用此渠道」「设为激活」按钮", async () => {
    await renderAndLoad();
    fireEvent.click(screen.getByRole("button", { name: /智谱 AI/ }));
    fireEvent.change(screen.getByLabelText("API 密钥"), { target: { value: "sk-test-key" } });
    await waitFor(() => expect(headerApply).toBeTruthy());
    await headerApply?.();
    await waitFor(() => expect(commandNames()).toContain("channel_models_probe_and_store"));

    expect(screen.queryByText("当前模型")).toBeNull();
    expect(screen.queryByRole("button", { name: "启用此渠道" })).toBeNull();
    expect(screen.queryByTitle("设为激活")).toBeNull();
  });
});
