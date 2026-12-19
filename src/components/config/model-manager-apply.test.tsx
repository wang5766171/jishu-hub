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
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/agents", () => ({
  useAgent: () => ({ manageAgentId: "jishu-self", manageAgent: { id: "jishu-self" } }),
}));

/** invoke 调用记录：cmd → args[]。 */
const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
/** 本轮盘上种子（个别用例改写；默认与「从零」一致）。 */
let modelsSeed: Record<string, unknown> = { providers: {} };
let activeSeed: Record<string, unknown> | null = null;
/** 本轮的探测应答：设了就等它（造「探测在途、晚回」）；没设立即回。 */
let probeAnswer: Promise<Record<string, unknown>> | null = null;
const invokeCommandMock = vi.fn(async (cmd: string, args: Record<string, unknown>) => {
  calls.push({ cmd, args });
  switch (cmd) {
    case "get_models_config":
      return modelsSeed;
    case "get_active":
      return activeSeed;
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
      return (
        probeAnswer ?? {
          supported: true,
          models: ["glm-5.2", "glm-5.3"],
          endpoint: "https://open.bigmodel.cn/api/anthropic/models",
          error: null,
        }
      );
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
    modelsSeed = { providers: {} };
    activeSeed = null;
    probeAnswer = null;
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

  it("探测列表里同一个模型 id 出现两次，转正只留一条", async () => {
    // 真机调blk4 见过：端点把同一模型列两遍，转正后渠道清单里就有两行同 id，
    // 会话页的模型菜单跟着出现两个同名项（点谁都会 strict 冲突）。
    probeAnswer = Promise.resolve({
      supported: true,
      models: ["glm-5.2", "glm-5.2", "glm-5.3"],
      endpoint: "https://open.bigmodel.cn/api/anthropic/models",
      error: null,
    });
    await renderAndLoad();
    fireEvent.click(screen.getByRole("button", { name: /智谱 AI/ }));
    fireEvent.change(screen.getByLabelText("API 密钥"), { target: { value: "sk-test-key" } });
    await waitFor(() => expect(headerApply).toBeTruthy());
    await headerApply?.();
    await waitFor(() => expect(commandNames()).toContain("set_models_config"));
    const persisted = callsOf("set_models_config").map(
      (c) => c.args.config as {
        providers: Record<string, { models?: Array<{ id: string }> }>;
      },
    );
    expect(last(persisted)?.providers.zhipu?.models?.map((m) => m.id)).toEqual([
      "glm-5.2",
      "glm-5.3",
    ]);
  });
});

describe("应用一条龙的异步时序（真机 model-defaults-live MD-1 钉红）", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });
  beforeEach(() => {
    calls.length = 0;
    headerApply = null;
    modelsSeed = { providers: {} };
    activeSeed = null;
    probeAnswer = null;
  });

  /** 真机现场：智谱详情页的首次自动探测还在途，用户点了「添加自定义渠道」贴好
   *  地址密钥（页头应用亮起）；晚回的探测带了个新模型要转正——转正必须合并进
   *  「现在」的渠道清单，不能拿发起时的旧快照整个替换，把没落盘的骨架冲掉
   * （冲掉 = 面板弹回原渠道、草稿清空、页头应用灭掉，真机上应用钮再也点不动）。 */
  it("自动探测晚回不能冲掉正在编辑的自定义渠道骨架", async () => {
    modelsSeed = {
      providers: {
        zhipu: {
          name: "智谱 AI",
          baseUrl: "https://open.bigmodel.cn/api/anthropic",
          api: "anthropic-messages",
          apiKey: "sk-saved",
          models: [{ id: "glm-5.3" }],
        },
      },
    };
    activeSeed = { provider: "zhipu", model: "glm-5.3" };
    let releaseProbe: ((v: Record<string, unknown>) => void) | undefined;
    probeAnswer = new Promise((res) => {
      releaseProbe = res;
    });

    await renderAndLoad();
    // 打开智谱详情：已存密钥 + 库里没有已存列表 → 首次进详情自动探测（挂在途）。
    fireEvent.click(screen.getByRole("button", { name: /智谱 AI/ }));
    await waitFor(() => expect(commandNames()).toContain("channel_models_probe_and_store"));

    // 探测在途时，像真机一样点「添加自定义渠道」并把地址密钥贴好（本地草稿，未落盘）。
    fireEvent.click(screen.getByRole("button", { name: "添加自定义渠道" }));
    fireEvent.change(screen.getByLabelText("API 地址"), {
      target: { value: "https://open.bigmodel.cn/api/anthropic" },
    });
    fireEvent.change(screen.getByLabelText("API 密钥"), { target: { value: "sk-copy" } });
    await waitFor(() => expect(headerApply).toBeTruthy());

    // 晚回的探测带了一个新模型（glm-5.4）。
    await act(async () => {
      releaseProbe?.({ supported: true, models: ["glm-5.4"], endpoint: "x", error: null });
      // 微任务排空：让晚回的转正链走完（真机上是几秒的网络往返）。
      for (let i = 0; i < 16; i++) await Promise.resolve();
    });

    expect(screen.getByLabelText("API 密钥"), "自定义渠道的草稿要原样").toHaveValue("sk-copy");
    expect(headerApply, "草稿没丢：页头应用保持注册").toBeTruthy();
    for (const c of callsOf("set_models_config")) {
      const keys = Object.keys(
        (c.args.config as { providers: Record<string, unknown> }).providers,
      );
      expect(
        keys.some((k) => k.startsWith("custom-")),
        "任何落盘都不能丢掉未保存的自定义渠道骨架",
      ).toBe(true);
    }
  });
});
