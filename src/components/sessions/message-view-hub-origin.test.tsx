/**
 * 机枢落的话的视觉区分（v0.10.3 需求2 前半，01 核查 3，v0.10.2 批次11 留的那一句一起收）：
 * hub 替人落在主会话里的消息（任务简报、停下转告，`origin = "hub"`）的气泡角标写「机枢」，
 * 不再写「你」——不让机枢落的话看起来像人自己打的；自己打的照旧是「你」。
 */
import i18n from "@/i18n";
import { render } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import type { Message } from "@/types";
import { MessageView } from "./message-view";

const user = (text: string, origin?: string): Message => ({
  role: "user",
  timestamp: null,
  content: [{ type: "text", text }],
  ...(origin ? { origin } : {}),
});

describe("MessageView：机枢落的话的角标", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });

  it("origin = hub 的用户气泡角标写「机枢」，不写「用户」", () => {
    const { container } = render(
      <MessageView
        flat
        messages={[
          user("【任务简报】任务「示例」已完成：\n\n- 步骤 1「搭页面」· 已完成", "hub"),
        ]}
      />,
    );
    const label = container.querySelector("[data-user-label='hub']");
    expect(label).not.toBeNull();
    expect(label).toHaveTextContent("机枢");
    expect(container.querySelector("[data-user-label='user']")).toBeNull();
  });

  it("自己打的话照旧写「用户」", () => {
    const { container } = render(
      <MessageView flat messages={[user("帮我看看第 3 步")]} />,
    );
    expect(container.querySelector("[data-user-label='user']")).toHaveTextContent("用户");
    expect(container.querySelector("[data-user-label='hub']")).toBeNull();
  });
});
