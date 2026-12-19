/**
 * v0.10.2 需求8（确认31）：配置模版应用完，所选模型即默认——补填弹窗里勾的模型
 * （勾多个时取版本最新的一个）直接写成全局默认，不用再去激活一次；渠道 upsert
 * 与行为键级合并照旧。
 */
import i18n from "@/i18n";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** invoke 调用记录：cmd → args[]。 */
const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
const last = <T,>(arr: T[]): T | undefined => arr[arr.length - 1];
const invokeCommandMock = vi.fn(async (cmd: string, args: Record<string, unknown>) => {
  calls.push({ cmd, args });
  switch (cmd) {
    case "get_models_config":
      return { providers: {} };
    case "list_config_templates":
      return [
        {
          id: "jishu-daily-dev",
          name: "日常开发",
          description: "日常编码与迭代的均衡配置",
          requires_fill: true,
          model_store_patch: { providers: {} },
          config: { compaction: { enabled: true } },
        },
      ];
    case "list_presets":
      return [];
    case "load_config":
      return {};
    default:
      return null;
  }
});
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (...args: unknown[]) => invokeCommandMock(...(args as [string, Record<string, unknown>])),
  useInvoke: (cmd: string) => ({
    data:
      cmd === "list_config_templates"
        ? [
            {
              id: "jishu-daily-dev",
              name: "日常开发",
              description: "日常编码与迭代的均衡配置",
              requires_fill: true,
              model_store_patch: { providers: {} },
              config: { compaction: { enabled: true } },
            },
          ]
        : cmd === "list_presets"
          ? []
          : {},
    loading: false,
    error: null,
    refetch: () => {},
  }),
}));

vi.mock("@/agents", () => ({
  useAgent: () => ({
    manageAgentId: "jishu-self",
    manageAgent: { id: "jishu-self", display_name: "Jishu" },
  }),
}));

const commandNames = () => calls.map((c) => c.cmd);
const callsOf = (cmd: string) => calls.filter((c) => c.cmd === cmd);

async function renderManager() {
  const { TemplateManager } = await import("./template-manager");
  render(<TemplateManager onApplied={() => {}} />);
}

describe("配置模版应用完，所选模型即默认（v0.10.2 需求8）", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });
  beforeEach(() => {
    calls.length = 0;
  });

  it("补填弹窗确认应用：渠道照旧合并写盘，所选里版本最新的一个直接写成默认", async () => {
    await renderManager();
    // 系统模版卡上点「应用」→ 弹补填框。
    fireEvent.click(screen.getByRole("button", { name: "应用" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(dialog).getByText("填写配置信息")).toBeTruthy());

    // 选服务商（智谱 AI），密钥随便贴一个；模型勾选不动（默认全勾）。
    const presetSelect = within(dialog).getByRole("combobox");
    fireEvent.change(presetSelect, { target: { value: "zhipu" } });
    const keyInput = dialog.querySelector<HTMLInputElement>('input[type="password"]');
    if (!keyInput) throw new Error("密钥输入框没渲染");
    fireEvent.change(keyInput, { target: { value: "sk-template-test" } });

    // 确认应用。
    fireEvent.click(within(dialog).getByRole("button", { name: "应用" }));

    await waitFor(() => {
      expect(commandNames()).toContain("save_config");
    });
    // 渠道 upsert 照旧：所选预设的渠道进 models.json（含密钥与勾选的模型）。
    expect(commandNames()).toContain("set_models_config");
    const persisted = last(callsOf("set_models_config"))?.args.config as {
      providers: Record<string, { apiKey?: string; models?: Array<{ id: string }> }>;
    };
    expect(persisted.providers.zhipu.apiKey).toBe("sk-template-test");
    expect((persisted.providers.zhipu.models ?? []).map((m) => m.id)).toContain("glm-5.3");
    // 应用完即默认：勾多个时取版本最新的一个（glm-5.3），不用再去激活。
    await waitFor(() => {
      expect(commandNames()).toContain("set_active");
    });
    expect(last(callsOf("set_active"))?.args.active).toEqual({
      provider: "zhipu",
      model: "glm-5.3",
    });
  });
});
