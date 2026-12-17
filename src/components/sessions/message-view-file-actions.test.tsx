/**
 * 需求12 · 文件改动清单每一行的操作——v0.10.2。
 *
 * 一轮结束的「文件改动」卡（轮组三段式的第三段），修前每一行只是展示、
 * 没有任何按钮（本文件修前先红）。修后每行有：
 *   审查（看这次改动 → 预览面板「变更」页）
 *   打开（用默认应用打开）、定位（在资源管理器中选中）
 *   复制绝对路径、复制相对路径
 * 路径带空格、带中文都对；文件已经被删了或挪走了，如实提示（和产物中心
 * 一致——展示后端真实错误），不静默吞掉。
 */
import i18n from "@/i18n";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/types";
import { MessageView } from "./message-view";

const invokeCommand = vi.hoisted(() => vi.fn());
const openViewer = vi.hoisted(() => vi.fn());
const devLogSpy = vi.hoisted(() => vi.fn());

vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));
vi.mock("@/components/file-viewer", () => ({
  useFileViewer: () => ({ openViewer }),
}));
vi.mock("@/lib/dev-log", () => ({ devLog: devLogSpy }));
// MessageView 挂载会取工具目录（用户消息 pill）——测试用替身，不走后端（仓库既有模式）。
vi.mock("@/lib/tool-catalog", async () => await import("./__stubs__/tool-catalog"));

const writeText = vi.fn().mockResolvedValue(undefined);
Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

const PROJECT = "D:/demo-proj";
/** 带空格、带中文的相对路径——补全项目根、复制相对路径都要原样保住这些字符。 */
const REL_PATH = "src/a b/中文文件.ts";
const ABS_PATH = "D:/elsewhere/外部 文件.md";

const toolMessage = (id: string, kind: "file_edit" | "file_delete", path: string): Message => ({
  role: "assistant",
  timestamp: null,
  content: [
    {
      type: "tool_use",
      id,
      name: kind === "file_edit" ? "edit" : "rm",
      view: { kind },
      input:
        kind === "file_edit"
          ? { file_path: path, old_string: "旧的一行\n", new_string: "新的一行\n" }
          : { file_path: path },
    },
    { type: "tool_result", tool_use_id: id, content: "ok" },
    { type: "text", text: "改好了。" },
  ],
});

const expandChangesCard = () => {
  fireEvent.click(screen.getByRole("button", { name: /文件改动/ }));
};

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

beforeEach(() => {
  invokeCommand.mockReset();
  openViewer.mockClear();
  devLogSpy.mockClear();
  writeText.mockClear();
});

describe("文件改动清单每一行的操作", () => {
  it("每一行有：审查 / 打开 / 定位 / 复制绝对路径 / 复制相对路径", () => {
    render(<MessageView messages={[toolMessage("t1", "file_edit", REL_PATH)]} flat projectPath={PROJECT} />);
    expandChangesCard();
    expect(screen.getByRole("button", { name: "审查" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "打开" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "定位" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制绝对路径" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制相对路径" })).toBeTruthy();
  });

  it("打开：用默认应用打开，相对路径先按项目根补全（带空格带中文不丢字符）", async () => {
    invokeCommand.mockResolvedValue(null);
    render(<MessageView messages={[toolMessage("t1", "file_edit", REL_PATH)]} flat projectPath={PROJECT} />);
    expandChangesCard();
    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    await waitFor(() =>
      expect(invokeCommand).toHaveBeenCalledWith("open_with_default_app", { path: `${PROJECT}/${REL_PATH}` }),
    );
  });

  it("定位：在资源管理器里选中它（同样先补全项目根）", async () => {
    invokeCommand.mockResolvedValue(null);
    render(<MessageView messages={[toolMessage("t1", "file_edit", REL_PATH)]} flat projectPath={PROJECT} />);
    expandChangesCard();
    fireEvent.click(screen.getByRole("button", { name: "定位" }));
    await waitFor(() =>
      expect(invokeCommand).toHaveBeenCalledWith("reveal_in_file_manager", { path: `${PROJECT}/${REL_PATH}` }),
    );
  });

  it("审查：把现成的「看这次改动」搬到这一行——开预览面板的「变更」页（带 diff）", () => {
    render(<MessageView messages={[toolMessage("t1", "file_edit", REL_PATH)]} flat projectPath={PROJECT} />);
    expandChangesCard();
    fireEvent.click(screen.getByRole("button", { name: "审查" }));
    expect(openViewer).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "diff", path: REL_PATH, diff: expect.anything() }),
    );
  });

  it("复制绝对路径 = 项目根补全后的完整路径；复制相对路径 = 清单行上显示的原始路径", async () => {
    render(<MessageView messages={[toolMessage("t1", "file_edit", REL_PATH)]} flat projectPath={PROJECT} />);
    expandChangesCard();
    fireEvent.click(screen.getByRole("button", { name: "复制绝对路径" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${PROJECT}/${REL_PATH}`));
    fireEvent.click(screen.getByRole("button", { name: "复制相对路径" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(REL_PATH));
  });

  it("绝对路径在项目外：复制绝对路径原样；复制相对路径不强扭（原样给出）", async () => {
    render(<MessageView messages={[toolMessage("t1", "file_edit", ABS_PATH)]} flat projectPath={PROJECT} />);
    expandChangesCard();
    fireEvent.click(screen.getByRole("button", { name: "复制绝对路径" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(ABS_PATH));
    fireEvent.click(screen.getByRole("button", { name: "复制相对路径" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(ABS_PATH));
  });

  it("删除行的「这次改动」没有 diff：不出现审查（打开/定位照旧）", () => {
    render(<MessageView messages={[toolMessage("t1", "file_delete", REL_PATH)]} flat projectPath={PROJECT} />);
    expandChangesCard();
    expect(screen.queryByRole("button", { name: "审查" })).toBeNull();
    expect(screen.getByRole("button", { name: "打开" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "定位" })).toBeTruthy();
  });

  it("文件已经被删了或挪走了：如实提示（后端真实错误看得见），不静默吞掉", async () => {
    invokeCommand.mockRejectedValue("系统找不到指定的文件 (os error 2)");
    render(<MessageView messages={[toolMessage("t1", "file_edit", REL_PATH)]} flat projectPath={PROJECT} />);
    expandChangesCard();
    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    await waitFor(() => expect(screen.getByText(/系统找不到指定的文件/)).toBeTruthy());
  });
});
