/**
 * 指挥台顶部的「档案被占用」提示（v0.10.2 需求16 第一步 1.8）：另一个机枢进程占着档案时出现，
 * 解除后消失；问不到（命令报错）不画——「读不到」不等于「被占用」。
 */
import i18n from "@/i18n";
import { render, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ArchiveHeldBanner } from "./archive-held-banner";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

beforeEach(() => {
  invokeMock.mockReset();
});

describe("ArchiveHeldBanner", () => {
  it("被别的实例占着：顶部一行说明", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "command_center_archive_held") return "另一个实例";
      return null;
    });
    render(<ArchiveHeldBanner />);
    await screen.findByText(/正被另一个机枢进程使用/);
  });

  it("没被占着不画；问不到也不画", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "command_center_archive_held") return null;
      return null;
    });
    const { container, unmount } = render(<ArchiveHeldBanner />);
    await waitFor(() => expect(invokeMock).toHaveBeenCalled());
    expect(container.querySelector("[data-archive-held]")).toBeNull();
    unmount();

    invokeMock.mockRejectedValue(new Error("档案库打不开"));
    const again = render(<ArchiveHeldBanner />);
    await waitFor(() => expect(invokeMock).toHaveBeenCalled());
    expect(again.container.querySelector("[data-archive-held]")).toBeNull();
  });
});
