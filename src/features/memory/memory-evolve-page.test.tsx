/**
 * 记忆与进化页（v0.10.0 需求1，MG-2/3/4/5/7/8）：列表、添加、就地编辑联动、两段式
 * 删除、失效行清理、机制设置、导入导出、未保存保护。后端用 __fixtures__/memory-backend 的内存
 * 替身——保存之后条目真的在列表里，删除之后真的消失。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryEvolvePage } from "@/pages/memory-evolve-page";
import { LARGE_MEMORY_BYTES } from "./memory-editor";
import { clearAllDrafts } from "./drafts";
import { MemoryBackend, makeInjectLog } from "./__fixtures__/memory-backend";
import { peekMemoryScope, requestMemoryScope, resetMemoryScopeForTests } from "./memory-scope-request";
import type { Project } from "@/types";

const openStepSessionMock = vi.fn();
vi.mock("@/lib/command-center-nav", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/command-center-nav")>();
  return { ...actual, openStepSession: (...args: unknown[]) => openStepSessionMock(...args) };
});

const invokeMock = vi.fn();
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (...args: unknown[]) => invokeMock(...args),
}));

const saveDialog = vi.fn();
const openDialog = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: (...args: unknown[]) => saveDialog(...args),
  open: (...args: unknown[]) => openDialog(...args),
}));

function install(backend: MemoryBackend) {
  invokeMock.mockReset();
  invokeMock.mockImplementation((command: string, args?: Record<string, unknown>) => {
    try {
      return Promise.resolve(backend.respond(command, args));
    } catch (err) {
      return Promise.reject(err instanceof Error ? err.message : String(err));
    }
  });
}

function typeInto(element: HTMLElement, value: string) {
  fireEvent.change(element, { target: { value } });
}

describe("MemoryEvolvePage", () => {
  let backend: MemoryBackend;

  beforeEach(() => {
    clearAllDrafts();
    backend = new MemoryBackend();
    backend.seedEntry("用户画像.md", "Java 后端开发者，偏好 Spring。", { tags: ["事实"] });
    backend.seedEntry("客户信息.md", "主要客户张总。");
    install(backend);
    saveDialog.mockReset().mockResolvedValue("D:/out/jishu-memory.zip");
    openDialog.mockReset().mockResolvedValue("D:/in/pack.zip");
  });

  it("列表渲染条目（文件名 / 摘要 / 分级徽标 / 相对时间）与计数，打开时先对账", async () => {
    render(<MemoryEvolvePage />);
    const row = await screen.findByRole("option", { name: /用户画像\.md/ });
    expect(row).toHaveTextContent("用户画像.md");
    expect(row).toHaveTextContent("关于用户画像.md的摘要");
    expect(row).toHaveTextContent("正式");
    expect(screen.getByTestId("memory-count")).toHaveTextContent("共 2 条");
    expect(backend.lastCall("memory_check")).toEqual({ scope: "global" });
    expect(backend.lastCall("memory_list")).toEqual({ scope: "global" });
    // 没选中时右侧是说明，不是编辑器
    expect(screen.getByText("在左侧选择或添加记忆")).toBeInTheDocument();
    expect(screen.queryByLabelText("文件名")).toBeNull();
  });

  it("清单还没读回来：计数写「–」，不写「共 0 条」；读到之后才是真实数量（D10 乙）", async () => {
    // 让「读清单」那一步悬着：读回来之前列表框里是占位条，底下的计数不许先下「一条都没有」的结论
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      const result = await base(command, args);
      if (command === "memory_list") await gate;
      return result;
    });
    render(<MemoryEvolvePage />);
    const count = screen.getByTestId("memory-count");
    expect(count).toHaveTextContent("–");
    expect(count).not.toHaveTextContent("共 0 条");
    expect(count).toHaveAttribute("aria-busy", "true");
    release();
    await waitFor(() => expect(screen.getByTestId("memory-count")).toHaveTextContent("共 2 条"));
    expect(screen.getByTestId("memory-count")).toHaveAttribute("aria-busy", "false");
  });

  // v0.10.1 评审 P2-2（D9 丙的通例：没读到 / 读不到就是不知道）：第一次读失败时计数写着「共 0 条」、
  // 列表区落空态引导，都是在下「一条都没有」的结论；失败也没有重试入口（那个「关闭」钮点了其实是重读）。
  it("清单读失败：计数写「–」不写「共 0 条」，列表区不写空态引导；说出原因并给「重试」，点了重新读", async () => {
    let failing = true;
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      const result = await base(command, args);
      if (command === "memory_list" && failing) throw new Error("清单读不出来");
      return result;
    });
    render(<MemoryEvolvePage />);
    const retry = await screen.findByRole("button", { name: "重试" });
    const count = screen.getByTestId("memory-count");
    expect(count, "读失败也是「不知道」").toHaveTextContent("–");
    expect(count).not.toHaveTextContent("共 0 条");
    expect(count).toHaveAttribute("aria-busy", "false");
    expect(screen.getByRole("alert")).toHaveTextContent("读取失败：清单读不出来");
    // 列表区不下结论：既不是空态引导（「添加第一条记忆」），也不是「没有匹配的记忆」
    expect(screen.queryByText("让 AI 记住你：添加第一条记忆")).toBeNull();
    expect(screen.queryByText("添加第一条记忆")).toBeNull();
    expect(screen.queryByText("没有匹配的记忆")).toBeNull();

    failing = false;
    const callsBefore = backend.callCount("memory_list");
    fireEvent.click(retry);
    await waitFor(() => expect(backend.callCount("memory_list")).toBeGreaterThan(callsBefore));
    await waitFor(() => expect(screen.getByTestId("memory-count")).toHaveTextContent("共 2 条"));
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(await screen.findByRole("option", { name: /用户画像\.md/ })).toBeInTheDocument();
  });

  it("对账发现不在清单里的记忆：自动补行并给轻提示", async () => {
    backend.seedEntry("新文件.md", "正文", { missing_row: true });
    render(<MemoryEvolvePage />);
    expect(await screen.findByTestId("memory-check-notice")).toHaveTextContent("有 1 条记忆不在清单里，已补上");
    expect(backend.state.topics.get("global||新文件.md")?.entry.missing_row).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByTestId("memory-check-notice")).toBeNull());
  });

  it("添加：新建行 + 编辑区，保存后 memory_add 带全部字段，列表即时出现新条目", async () => {
    render(<MemoryEvolvePage />);
    await screen.findByRole("option", { name: /用户画像\.md/ });

    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    expect(screen.getByRole("option", { name: "新建记忆" })).toHaveAttribute("aria-selected", "true");
    const file = screen.getByLabelText("文件名");
    expect(file).toHaveValue("未命名.md");
    const save = screen.getByRole("button", { name: "保存" });
    expect(save).toBeDisabled();

    typeInto(file, "部署流程");
    typeInto(screen.getByLabelText("摘要"), "生产环境发布步骤");
    typeInto(screen.getByLabelText("标签"), "运维，发布 · 规范");
    typeInto(screen.getByLabelText("内容"), "先跑回归，再灰度。");
    expect(save).toBeEnabled();
    fireEvent.click(save);

    await waitFor(() =>
      expect(backend.lastCall("memory_add")).toEqual({
        scope: "global",
        file: "部署流程",
        summary: "生产环境发布步骤",
        tags: ["运维", "发布", "规范"],
        content: "先跑回归，再灰度。",
        source: "manual",
        force: false,
      }),
    );
    expect(await screen.findByRole("option", { name: /部署流程\.md/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("memory-count")).toHaveTextContent("共 3 条");
    expect(screen.getByTestId("memory-action-notice")).toHaveTextContent("已保存");
  });

  it("同名记忆：行内红字，不落文件", async () => {
    render(<MemoryEvolvePage />);
    await screen.findByRole("option", { name: /用户画像\.md/ });
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    typeInto(screen.getByLabelText("文件名"), "用户画像.md");
    typeInto(screen.getByLabelText("内容"), "另一份画像");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("已有同名的记忆，请换一个文件名")).toBeInTheDocument();
    expect(backend.state.topics.size).toBe(2);
  });

  it("就地编辑：改摘要 / 标签 / 内容 → memory_update 只带改动的字段；改名带 newFile", async () => {
    render(<MemoryEvolvePage />);
    fireEvent.click(await screen.findByRole("option", { name: /用户画像\.md/ }));
    const content = await screen.findByLabelText("内容");
    await waitFor(() => expect(content).toHaveValue("Java 后端开发者，偏好 Spring。"));

    typeInto(screen.getByLabelText("摘要"), "Java 后端开发者");
    typeInto(screen.getByLabelText("标签"), "事实·偏好");
    typeInto(content, "Java 后端开发者。");
    typeInto(screen.getByLabelText("文件名"), "个人画像");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() =>
      expect(backend.lastCall("memory_update")).toEqual({
        scope: "global",
        file: "用户画像.md",
        summary: "Java 后端开发者",
        tags: ["事实", "偏好"],
        content: "Java 后端开发者。",
        newFile: "个人画像",
      }),
    );
    // 改名后选中的是新文件名，旧文件名不在了
    expect(await screen.findByRole("option", { name: /个人画像\.md/ })).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(screen.queryByRole("option", { name: /用户画像\.md/ })).toBeNull());
    expect(screen.getByLabelText("文件名")).toHaveValue("个人画像.md");
  });

  it("Ctrl+S 保存（焦点在正文里）", async () => {
    render(<MemoryEvolvePage />);
    fireEvent.click(await screen.findByRole("option", { name: /客户信息\.md/ }));
    const content = await screen.findByLabelText("内容");
    await waitFor(() => expect(content).toHaveValue("主要客户张总。"));
    typeInto(content, "主要客户张总，周五回访。");
    fireEvent.keyDown(content, { key: "s", ctrlKey: true });
    await waitFor(() => expect(backend.lastCall("memory_update")).toMatchObject({ file: "客户信息.md", content: "主要客户张总，周五回访。" }));
  });

  it("删除是两段式：第一次只变红确认，第二次才删除；文件与清单条目都消失", async () => {
    render(<MemoryEvolvePage />);
    fireEvent.click(await screen.findByRole("option", { name: /客户信息\.md/ }));
    await screen.findByLabelText("内容");

    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(backend.callCount("memory_delete")).toBe(0);
    expect(screen.queryByTestId("memory-action-notice")).toBeNull();
    const confirm = screen.getByRole("button", { name: "再点一次确认删除" });
    expect(confirm).toHaveAttribute("data-armed", "true");

    fireEvent.click(confirm);
    await waitFor(() => expect(backend.lastCall("memory_delete")).toEqual({ scope: "global", file: "客户信息.md" }));
    await waitFor(() => expect(screen.queryByRole("option", { name: /客户信息\.md/ })).toBeNull());
    expect(screen.getByTestId("memory-count")).toHaveTextContent("共 1 条");
    expect(screen.getByTestId("memory-action-notice")).toHaveTextContent("已删除「客户信息.md」");
    expect(document.querySelector("[role='dialog']")).toBeNull();
  });

  it("失效行置灰不可选，「清理」两段式后 memory_delete", async () => {
    backend.seedStale("旧记忆.md");
    render(<MemoryEvolvePage />);
    const stale = await screen.findByRole("option", { name: /旧记忆\.md/ });
    expect(stale).toBeDisabled();
    expect(stale).toHaveTextContent("已失效");
    expect(screen.getByTestId("memory-count")).toHaveTextContent("共 2 条，另有 1 条已失效");

    fireEvent.click(screen.getByRole("button", { name: "清理" }));
    expect(backend.callCount("memory_delete")).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "再点一次确认清理" }));
    await waitFor(() => expect(backend.lastCall("memory_delete")).toEqual({ scope: "global", file: "旧记忆.md" }));
    await waitFor(() => expect(screen.queryByRole("option", { name: /旧记忆\.md/ })).toBeNull());
    expect(screen.getByTestId("memory-action-notice")).toHaveTextContent("已清理「旧记忆.md」");
  });

  it("搜索：文件名 / 摘要 / 标签在本机过滤，只在正文里命中的条目经全文检索补进来", async () => {
    backend.seedEntry("技术栈.md", "后端用 Java 21 与 Spring Boot。", { summary: "技术栈" });
    render(<MemoryEvolvePage />);
    await screen.findByRole("option", { name: /技术栈\.md/ });

    // 「技术栈」只在文件名 / 摘要里 → 本机过滤直接命中，不问后端
    typeInto(screen.getByLabelText("搜索"), "技术栈");
    expect(screen.queryByRole("option", { name: /客户信息\.md/ })).toBeNull();
    expect(screen.getByRole("option", { name: /技术栈\.md/ })).toBeInTheDocument();
    expect(backend.callCount("memory_search")).toBe(0);

    // 「张总」只在客户信息的正文里 → 本机没有命中，全文检索补进来
    typeInto(screen.getByLabelText("搜索"), "张总");
    expect(screen.queryByRole("option", { name: /技术栈\.md/ })).toBeNull();
    expect(await screen.findByRole("option", { name: /客户信息\.md/ })).toBeInTheDocument();
    expect(backend.lastCall("memory_search")).toEqual({ scope: "global", keyword: "张总" });
  });

  it("标签筛选与状态筛选", async () => {
    backend.seedStale("旧记忆.md");
    render(<MemoryEvolvePage />);
    await screen.findByRole("option", { name: /用户画像\.md/ });
    // 「全部」里失效行照常列出
    expect(screen.getByRole("option", { name: /旧记忆\.md/ })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("标签筛选"), { target: { value: "事实" } });
    expect(screen.queryByRole("option", { name: /客户信息\.md/ })).toBeNull();
    expect(screen.getByRole("option", { name: /用户画像\.md/ })).toBeInTheDocument();

    // 筛选条件是「且」的关系：先放开标签，再看状态筛选
    fireEvent.change(screen.getByLabelText("标签筛选"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("状态筛选"), { target: { value: "stale" } });
    expect(screen.queryByRole("option", { name: /用户画像\.md/ })).toBeNull();
    expect(screen.getByRole("option", { name: /旧记忆\.md/ })).toBeInTheDocument();
  });

  it("切换条目时未保存的修改不丢：轻提示 + 回来还在", async () => {
    render(<MemoryEvolvePage />);
    fireEvent.click(await screen.findByRole("option", { name: /用户画像\.md/ }));
    const content = await screen.findByLabelText("内容");
    await waitFor(() => expect(content).toHaveValue("Java 后端开发者，偏好 Spring。"));
    typeInto(content, "改了但没保存");
    expect(screen.getByTestId("memory-unsaved")).toHaveTextContent("有未保存的修改");

    fireEvent.click(screen.getByRole("option", { name: /客户信息\.md/ }));
    expect(screen.getByTestId("memory-draft-notice")).toHaveTextContent("「用户画像.md」有未保存的修改，已暂存为草稿");
    expect(backend.callCount("memory_update")).toBe(0);

    fireEvent.click(screen.getByRole("option", { name: /用户画像\.md/ }));
    await waitFor(() => expect(screen.getByLabelText("内容")).toHaveValue("改了但没保存"));
    expect(screen.getByRole("button", { name: "保存" })).toBeEnabled();
    // 放弃修改 → 回到磁盘现状
    fireEvent.click(screen.getByRole("button", { name: "放弃修改" }));
    await waitFor(() => expect(screen.getByLabelText("内容")).toHaveValue("Java 后端开发者，偏好 Spring。"));
  });

  it("正文过大时出黄色警告条，但不阻止保存", async () => {
    render(<MemoryEvolvePage />);
    fireEvent.click(await screen.findByRole("option", { name: /客户信息\.md/ }));
    const content = await screen.findByLabelText("内容");
    await waitFor(() => expect(content).toHaveValue("主要客户张总。"));
    typeInto(content, "大".repeat(LARGE_MEMORY_BYTES + 1));
    expect(screen.getByTestId("memory-size-warning")).toHaveTextContent("建议按主题拆分");
    expect(screen.getByRole("button", { name: "保存" })).toBeEnabled();
  });

  describe("机制设置", () => {
    async function open() {
      render(<MemoryEvolvePage />);
      await screen.findByRole("option", { name: /用户画像\.md/ });
      fireEvent.click(screen.getByRole("button", { name: "机制设置" }));
      await screen.findByLabelText("注入阈值");
    }

    it("注入时机默认「首轮 + 达到阈值时补发」；切「仅首轮」即时落盘并给出警示", async () => {
      await open();
      expect(screen.getByLabelText("首轮 + 达到阈值时补发")).toBeChecked();
      expect(screen.queryByTestId("memory-first-only-warning")).toBeNull();

      fireEvent.click(screen.getByLabelText("仅首轮"));
      await waitFor(() => expect(backend.lastCall("memory_settings_set")?.settings).toMatchObject({ inject_mode: "first_only" }));
      expect(await screen.findByTestId("memory-first-only-warning")).toHaveTextContent("长对话里，AI 可能忘记最初提供的记忆");
      expect(screen.getByLabelText("注入阈值")).toBeDisabled();

      fireEvent.click(screen.getByLabelText("首轮 + 达到阈值时补发"));
      await waitFor(() => expect(backend.lastCall("memory_settings_set")?.settings).toMatchObject({ inject_mode: "threshold" }));
      await waitFor(() => expect(screen.queryByTestId("memory-first-only-warning")).toBeNull());
    });

    it("拖动阈值滑杆到 30% 即时落盘；权衡文案与自动压缩阈值并列", async () => {
      await open();
      expect(screen.getByText("调小记忆更可靠、调大更省 token")).toBeInTheDocument();
      expect(screen.getByText("自动压缩阈值")).toBeInTheDocument();
      expect(screen.getByText("同族水位策略")).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText("注入阈值"), { target: { value: "30" } });
      await waitFor(() => expect(backend.lastCall("memory_settings_set")?.settings).toMatchObject({ inject_threshold_percent: 30 }));
      expect(screen.getByTestId("memory-threshold-value")).toHaveTextContent("30%");
    });

    it("后端拒绝越界值：显示原因并退回上一次生效的值", async () => {
      let reject = true;
      backend.overrides.memory_settings_set = (args) => {
        if (reject) {
          reject = false;
          throw new Error("注入阈值须在 10–70 之间，当前为 80");
        }
        return new MemoryBackend().memory_settings_set(args);
      };
      await open();
      fireEvent.change(screen.getByLabelText("注入阈值"), { target: { value: "80" } });
      expect(await screen.findByTestId("memory-settings-error")).toHaveTextContent("注入阈值须在 10–70 之间");
      await waitFor(() => expect(screen.getByTestId("memory-threshold-value")).toHaveTextContent("50%"));
    });

    it("钉住预算：非法值行内提示，合法值落盘", async () => {
      await open();
      const budget = screen.getByLabelText("钉住预算");
      typeInto(budget, "-5");
      fireEvent.blur(budget);
      expect(await screen.findByText("预算需为正整数")).toBeInTheDocument();
      expect(backend.callCount("memory_settings_set")).toBe(0);
      typeInto(budget, "6000");
      fireEvent.blur(budget);
      await waitFor(() => expect(backend.lastCall("memory_settings_set")?.settings).toMatchObject({ pinned_budget_tokens: 6000 }));
    });

    it("「注入记录」可开合，列出每条记录的时间 / 时机 / 水位 / 体积与块内条目", async () => {
      backend.state.settingsView.inject_log = [
        makeInjectLog(),
        makeInjectLog({ timing: "threshold", water_percent: 62, water_source: "usage", at: Date.now() - 60_000, entries: ["项目 · 部署.md · 发布步骤"], pinned_count: 2 }),
      ];
      await open();
      fireEvent.click(screen.getByRole("button", { name: "注入记录" }));
      const log = await screen.findByTestId("memory-inject-log");
      expect(log).toHaveTextContent("首轮");
      expect(log).toHaveTextContent("水位源不可用");
      expect(log).toHaveTextContent("过线补发");
      expect(log).toHaveTextContent("水位 62%");
      expect(log).toHaveTextContent("全局 · 用户画像.md · Java 后端开发者");
      expect(log).toHaveTextContent("钉住 2 条");
    });

    it("v0.10.3 需求12：每行补「哪个会话」——标题从会话索引解析，点一下经 openStepSession 进那个会话", async () => {
      backend.state.settingsView.inject_log = [
        makeInjectLog({ session_id: "sess-1", project_path: "D:/proj-a" }),
      ];
      backend.seedSessionsIndex([
        { id: "sess-1", title: "修登录页", agent_id: "jishu-self", project_path: "D:/proj-a" },
      ]);
      await open();
      fireEvent.click(screen.getByRole("button", { name: "注入记录" }));
      const log = await screen.findByTestId("memory-inject-log");
      const row = log.querySelector("[data-memory-inject-row]");
      expect(row).not.toBeNull();
      expect(row).toHaveTextContent("会话 修登录页");
      // 会话钮带记录里的会话号（端到端用例按它找「这个会话的那一行」：标题是模型起的，不能按标题文本找）
      expect(within(row as HTMLElement).getByTestId("memory-inject-session")).toHaveAttribute(
        "data-memory-inject-session-id",
        "sess-1",
      );

      fireEvent.click(within(row as HTMLElement).getByTestId("memory-inject-session"));
      expect(openStepSessionMock).toHaveBeenCalledWith({
        projectPath: "D:/proj-a",
        sessionId: "sess-1",
        agentId: "jishu-self",
      });
    });

    it("v0.10.3 需求12：老记录查不到会话索引但带着项目路径——短号兜底仍可点；索引与记录都没有项目路径的不可点", async () => {
      backend.state.settingsView.inject_log = [
        makeInjectLog({ session_id: "old-one-not-in-index", project_path: "D:/proj-b" }),
        makeInjectLog({ session_id: "ancient", project_path: null, at: 1_700_000_000_000 - 5000 }),
      ];
      await open();
      fireEvent.click(screen.getByRole("button", { name: "注入记录" }));
      const log = await screen.findByTestId("memory-inject-log");
      const rows = log.querySelectorAll("[data-memory-inject-row]");
      expect(rows).toHaveLength(2);
      // 索引里没有，但记录带项目路径：短号兜底、可点（用记录里的 project_path）
      const clickable = within(rows[0] as HTMLElement).queryByTestId("memory-inject-session");
      expect(rows[0]).toHaveTextContent("old-one-");
      expect(clickable).not.toBeNull();
      fireEvent.click(clickable!);
      expect(openStepSessionMock).toHaveBeenCalledWith({
        projectPath: "D:/proj-b",
        sessionId: "old-one-not-in-index",
        agentId: "jishu",
      });
      // 项目路径与索引都没有：只显示未知会话，不可点
      expect(within(rows[1] as HTMLElement).queryByTestId("memory-inject-session")).toBeNull();
      expect(rows[1]).toHaveTextContent("未知会话");
    });
  });

  it("编辑区元信息：分级 / 命中 / 创建时间 / 上次注入", async () => {
    backend.state.topics.get("global||用户画像.md")!.entry.meta.hit_count = 3;
    backend.state.settingsView.inject_log = [makeInjectLog()];
    render(<MemoryEvolvePage />);
    fireEvent.click(await screen.findByRole("option", { name: /用户画像\.md/ }));
    await screen.findByLabelText("内容");
    const meta = document.body.textContent ?? "";
    expect(meta).toContain("命中 3 次");
    expect(meta).toContain("上次注入");
    expect(meta).toContain("首轮");
  });

  it("导出：选路径后 memory_export", async () => {
    render(<MemoryEvolvePage />);
    await screen.findByRole("option", { name: /用户画像\.md/ });
    fireEvent.click(screen.getByRole("button", { name: "导出" }));
    await waitFor(() => expect(backend.lastCall("memory_export")).toEqual({ path: "D:/out/jishu-memory.zip" }));
    expect(await screen.findByTestId("memory-transfer-notice")).toHaveTextContent("已导出");
  });

  it("导出时取消对话框：什么都不做", async () => {
    saveDialog.mockResolvedValue(null);
    render(<MemoryEvolvePage />);
    await screen.findByRole("option", { name: /用户画像\.md/ });
    fireEvent.click(screen.getByRole("button", { name: "导出" }));
    await waitFor(() => expect(saveDialog).toHaveBeenCalled());
    expect(backend.callCount("memory_export")).toBe(0);
  });

  it("导入：预览表 + 冲突标记 + 模式单选；覆盖模式两段式开始后 memory_import_apply", async () => {
    render(<MemoryEvolvePage />);
    await screen.findByRole("option", { name: /用户画像\.md/ });
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    const panel = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-memory-import-panel]");
      if (!found) throw new Error("导入面板没有出现");
      return found;
    });
    expect(within(panel).getByText("冲突")).toBeInTheDocument();
    expect(within(panel).getByText("含机制设置")).toBeInTheDocument();
    expect(within(panel).getByText("含个性化指令")).toBeInTheDocument();
    expect(screen.getByLabelText("合并")).toBeChecked();

    fireEvent.click(screen.getByLabelText("覆盖"));
    fireEvent.click(screen.getByRole("button", { name: "开始导入" }));
    expect(backend.callCount("memory_import_apply")).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "再点一次开始导入" }));
    await waitFor(() => expect(backend.lastCall("memory_import_apply")).toEqual({ path: "D:/in/pack.zip", mode: "overwrite", keepExisting: [] }));
    expect(await screen.findByTestId("memory-transfer-notice")).toHaveTextContent("已导入 2 条，跳过 0 条");
    await waitFor(() => expect(document.querySelector("[data-memory-import-panel]")).toBeNull());
  });

  it("导入面板的「取消」是描边按钮；点了关面板、不导入（v0.10.1 需求1 A2-3）", async () => {
    render(<MemoryEvolvePage />);
    await screen.findByRole("option", { name: /用户画像\.md/ });
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    const panel = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-memory-import-panel]");
      if (!found) throw new Error("导入面板没有出现");
      return found;
    });
    const cancel = within(panel).getByRole("button", { name: "取消" });
    expect(cancel).toHaveAttribute("data-variant", "outline");

    fireEvent.click(cancel);
    await waitFor(() => expect(document.querySelector("[data-memory-import-panel]")).toBeNull());
    expect(backend.callCount("memory_import_apply")).toBe(0);
  });

  it("合并导入：冲突逐条选择保留现有 / 使用导入", async () => {
    render(<MemoryEvolvePage />);
    await screen.findByRole("option", { name: /用户画像\.md/ });
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    await screen.findByText("含机制设置");
    expect(screen.getByLabelText("保留现有")).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "开始导入" }));
    fireEvent.click(screen.getByRole("button", { name: "再点一次开始导入" }));
    await waitFor(() => expect(backend.lastCall("memory_import_apply")).toEqual({ path: "D:/in/pack.zip", mode: "merge", keepExisting: ["用户画像.md"] }));
  });

  it("合并导入选择「使用导入」：冲突条目不在 keepExisting 里", async () => {
    render(<MemoryEvolvePage />);
    await screen.findByRole("option", { name: /用户画像\.md/ });
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    await screen.findByText("含机制设置");
    fireEvent.click(screen.getByLabelText("使用导入"));
    fireEvent.click(screen.getByRole("button", { name: "开始导入" }));
    fireEvent.click(screen.getByRole("button", { name: "再点一次开始导入" }));
    await waitFor(() => expect(backend.lastCall("memory_import_apply")).toEqual({ path: "D:/in/pack.zip", mode: "merge", keepExisting: [] }));
  });
});

describe("MemoryEvolvePage：全局 / 项目切换（公司实测反馈轮第 2 条）", () => {
  let backend: MemoryBackend;
  // 路径里有反斜杠：CSS 选择器会把它当转义，按属性值逐个比对。
  const rowFor = (path: string) =>
    Array.from(document.querySelectorAll("[data-memory-project-row]")).find((el) => el.getAttribute("data-memory-project-row") === path) ?? null;
  const projects = [
    { name: "p", path: "D:\\p", encoded_name: "p" },
    { name: "q", path: "D:\\q", encoded_name: "q" },
  ] as unknown as Project[];

  beforeEach(() => {
    clearAllDrafts();
    resetMemoryScopeForTests();
    backend = new MemoryBackend();
    backend.seedEntry("用户画像.md", "Java 后端开发者。");
    backend.seedEntry("部署流程.md", "先灰度再全量。", {}, { scope: "project", projectPath: "D:\\p" });
    install(backend);
  });

  it("默认全局（导入 / 导出照旧）→ 点「项目记忆」→ 只列有记忆的项目（问后端各项目条数）→ 点开看条目、顶部有生效范围说明、没有导入 / 导出 → 退回清单重问条数", async () => {
    render(<MemoryEvolvePage projects={projects} projectMetas={null} />);
    expect(await screen.findByRole("button", { name: "导出" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "项目记忆" })).toHaveAttribute("aria-selected", "false");

    fireEvent.click(screen.getByRole("tab", { name: "项目记忆" }));
    await waitFor(() => expect(rowFor("D:\\p")).not.toBeNull());
    const row = rowFor("D:\\p") as HTMLElement;
    expect(row).toHaveTextContent("p");
    expect(row).toHaveTextContent("1 条");
    expect(backend.lastCall("memory_project_counts")).toEqual({ projectPaths: ["D:\\p", "D:\\q"] });
    expect(rowFor("D:\\q")).toBeNull();
    expect(screen.getByText(/项目记忆对所有智能体生效/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "导出" })).toBeNull();

    fireEvent.click(row);
    await waitFor(() => expect(backend.lastCall("memory_list")).toEqual({ scope: "project", projectPath: "D:\\p" }));
    expect(screen.getByRole("heading", { name: "p" })).toBeInTheDocument();
    expect(screen.getByText(/项目记忆对所有智能体生效/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "导出" })).toBeNull();

    const asked = backend.callCount("memory_project_counts");
    fireEvent.click(screen.getByRole("button", { name: /所有项目/ }));
    await waitFor(() => expect(backend.callCount("memory_project_counts")).toBe(asked + 1));
    await waitFor(() => expect(rowFor("D:\\p")).not.toBeNull());
  });

  it("哪个项目都没有记忆 → 空态一句；「进入记忆菜单」的请求：带项目 → 进来就停在它的项目记忆上；不带 → 停在全局", async () => {
    backend = new MemoryBackend();
    install(backend);
    render(<MemoryEvolvePage projects={projects} projectMetas={null} />);
    fireEvent.click(screen.getByRole("tab", { name: "项目记忆" }));
    expect(await screen.findByText("还没有哪个项目有项目记忆。")).toBeInTheDocument();
    expect(peekMemoryScope()).toBeNull();

    cleanup();
    requestMemoryScope("D:\\p");
    backend.seedEntry("部署流程.md", "先灰度再全量。", {}, { scope: "project", projectPath: "D:\\p" });
    render(<MemoryEvolvePage projects={projects} projectMetas={null} />);
    await waitFor(() => expect(backend.lastCall("memory_list")).toEqual({ scope: "project", projectPath: "D:\\p" }));
    expect(screen.getByRole("heading", { name: "p" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "项目记忆" })).toHaveAttribute("aria-selected", "true");
    expect(peekMemoryScope()).toBeNull();

    cleanup();
    requestMemoryScope(null);
    render(<MemoryEvolvePage projects={projects} projectMetas={null} />);
    expect(await screen.findByRole("button", { name: "导出" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "全局记忆" })).toHaveAttribute("aria-selected", "true");
  });
});

describe("MemoryEvolvePage：项目记忆页签的「添加项目记忆」（v0.10.2 需求9）", () => {
  let backend: MemoryBackend;
  // 路径里有反斜杠：CSS 选择器会把它当转义，按属性值逐个比对。
  const rowFor = (path: string) =>
    Array.from(document.querySelectorAll("[data-memory-project-row]")).find((el) => el.getAttribute("data-memory-project-row") === path) ?? null;
  const pickFor = (path: string) =>
    Array.from(document.querySelectorAll("[data-memory-project-pick]")).find((el) => el.getAttribute("data-memory-project-pick") === path) ?? null;
  const projects = [
    { name: "p", path: "D:\\p", encoded_name: "p" },
    { name: "q", path: "D:\\q", encoded_name: "q" },
  ] as unknown as Project[];

  beforeEach(() => {
    clearAllDrafts();
    resetMemoryScopeForTests();
    backend = new MemoryBackend();
    backend.seedEntry("用户画像.md", "Java 后端开发者。");
    backend.seedEntry("部署流程.md", "先灰度再全量。", {}, { scope: "project", projectPath: "D:\\p" });
    install(backend);
  });

  /** 进到「项目记忆」页签的清单视图（等条数问回来）。strict = 套 StrictMode 渲染（开发实例开着它，effect 会重放一遍）。 */
  async function openProjectTab({ strict = false }: { strict?: boolean } = {}) {
    render(strict ? <StrictMode><MemoryEvolvePage projects={projects} projectMetas={null} /></StrictMode> : <MemoryEvolvePage projects={projects} projectMetas={null} />);
    await screen.findByRole("option", { name: /用户画像\.md/ });
    fireEvent.click(screen.getByRole("tab", { name: "项目记忆" }));
    await waitFor(() => expect(backend.lastCall("memory_project_counts")).toEqual({ projectPaths: ["D:\\p", "D:\\q"] }));
  }

  it("「项目记忆」页签里有「添加项目记忆」入口：点开先选项目，全部已有项目都在（含还没记忆的），不能在这里新建项目", async () => {
    await openProjectTab();
    // 现状钉住：q（还没有记忆）不在清单里；改造前这里没有「添加项目记忆」按钮（用例红）
    expect(rowFor("D:\\q")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "添加项目记忆" }));

    // 选项目：全部已有项目都列出，含还没有记忆的 q；已知的各带条数，没记忆的写「还没有记忆」
    expect(pickFor("D:\\p")).not.toBeNull();
    expect(pickFor("D:\\q")).not.toBeNull();
    expect(pickFor("D:\\p")).toHaveTextContent("1 条");
    expect(pickFor("D:\\q")).toHaveTextContent("还没有记忆");
    // 「已有的项目」= 机枢认识的全部项目，只有这两个；不能在这里新建项目
    expect(document.querySelectorAll("[data-memory-project-pick]")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /新建项目/ })).toBeNull();
  });

  it("选一个还没记忆的项目 → 直接进新建态 → 保存落到那个项目名下 → 退回清单它带着条数出现", async () => {
    await openProjectTab();
    fireEvent.click(screen.getByRole("button", { name: "添加项目记忆" }));
    fireEvent.click(pickFor("D:\\q")!);

    // 直接进新建态：不用再点「添加」
    await waitFor(() => expect(backend.lastCall("memory_list")).toEqual({ scope: "project", projectPath: "D:\\q" }));
    expect(screen.getByRole("heading", { name: "q" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "新建记忆" })).toHaveAttribute("aria-selected", "true");

    typeInto(screen.getByLabelText("文件名"), "客户偏好");
    typeInto(screen.getByLabelText("内容"), "客户偏好周五回访。");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() =>
      expect(backend.lastCall("memory_add")).toEqual({
        scope: "project",
        projectPath: "D:\\q",
        file: "客户偏好",
        summary: "",
        tags: [],
        content: "客户偏好周五回访。",
        source: "manual",
        force: false,
      }),
    );
    expect(await screen.findByRole("option", { name: /客户偏好\.md/ })).toHaveAttribute("aria-selected", "true");

    // 退回清单：条数重新问，q 带着条数出现在清单里，和 p 放在一起
    const asked = backend.callCount("memory_project_counts");
    fireEvent.click(screen.getByRole("button", { name: /所有项目/ }));
    await waitFor(() => expect(backend.callCount("memory_project_counts")).toBeGreaterThan(asked));
    await waitFor(() => {
      const qRow = rowFor("D:\\q");
      if (!qRow) throw new Error("q 的行还没出现");
      expect(qRow).toHaveTextContent("1 条");
    });
    expect(rowFor("D:\\p")).not.toBeNull();
  });

  it("选项目能取消，回到原清单；谁都没记忆时空态引导、入口照常可用", async () => {
    backend = new MemoryBackend();
    backend.seedEntry("用户画像.md", "Java 后端开发者。");
    install(backend);
    await openProjectTab();
    await screen.findByText("还没有哪个项目有项目记忆。");
    expect(document.querySelector("[data-memory-project-empty]")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "添加项目记忆" }));
    expect(pickFor("D:\\p")).not.toBeNull();
    expect(pickFor("D:\\q")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    // 回到原清单：空态还在，q（还没有记忆）仍然不在清单里
    expect(document.querySelector("[data-memory-project-empty]")).not.toBeNull();
    expect(rowFor("D:\\q")).toBeNull();
  });

  it("从清单点进项目（原有路径）不自动进新建态", async () => {
    await openProjectTab();
    fireEvent.click(rowFor("D:\\p")!);
    await waitFor(() => expect(backend.lastCall("memory_list")).toEqual({ scope: "project", projectPath: "D:\\p" }));
    await screen.findByRole("option", { name: /部署流程\.md/ });
    expect(screen.queryByRole("option", { name: "新建记忆" })).toBeNull();
  });

  it("StrictMode 下（开发实例开着它，挂载后的 effect 重放一遍）选完项目照样直接进新建态", async () => {
    await openProjectTab({ strict: true });
    fireEvent.click(screen.getByRole("button", { name: "添加项目记忆" }));
    fireEvent.click(pickFor("D:\\q")!);
    await waitFor(() => expect(backend.lastCall("memory_list")).toEqual({ scope: "project", projectPath: "D:\\q" }));
    // 重放会把「换层清空」再跑一遍、把选中抹掉；落新建态的那一笔不能被守卫接住不补——修前这里红在新建态没了
    await waitFor(() => expect(screen.getByRole("option", { name: "新建记忆" })).toHaveAttribute("aria-selected", "true"));
  });
  // ── v0.10.2 需求9 批次02：进视图重读清单、视图开着时清单变了、搜索、页边距 ──

  it("进选项目视图时让应用层重读一次项目清单；视图开着时清单变了，多出来的项目自己出现", async () => {
    const refetchProjects = vi.fn(async () => projects);
    function Host() {
      const [list, setList] = useState<Project[]>(projects);
      return (
        <>
          <button type="button" onClick={() => setList([...projects, { name: "r", path: "D:\\r", encoded_name: "r" } as unknown as Project])}>
            模拟清单变了
          </button>
          <MemoryEvolvePage projects={list} projectMetas={null} refetchProjects={refetchProjects} />
        </>
      );
    }
    render(<Host />);
    await screen.findByRole("option", { name: /用户画像\.md/ });
    expect(refetchProjects).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: "项目记忆" }));
    fireEvent.click(screen.getByRole("button", { name: "添加项目记忆" }));
    await waitFor(() => expect(refetchProjects).toHaveBeenCalledTimes(1));
    expect(pickFor("D:\\p")).not.toBeNull();
    expect(pickFor("D:\\r")).toBeNull();

    // 视图开着，应用层的清单多了一个（命令行登记 / 别处登记后的事件到了）：那一行自己出现
    fireEvent.click(screen.getByRole("button", { name: "模拟清单变了" }));
    await waitFor(() => expect(pickFor("D:\\r")).not.toBeNull());

    // 取消再进：再重读一次
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.click(screen.getByRole("button", { name: "添加项目记忆" }));
    await waitFor(() => expect(refetchProjects).toHaveBeenCalledTimes(2));
  });

  it("选项目视图能搜：按名称或路径匹配、不区分大小写；搜不到有一句说明；清空回全部；取消照常", async () => {
    await openProjectTab();
    fireEvent.click(screen.getByRole("button", { name: "添加项目记忆" }));
    const search = screen.getByRole("searchbox", { name: "搜索项目（名称或路径）" });
    // 进视图就能直接打字
    expect(document.activeElement).toBe(search);
    expect(document.querySelectorAll("[data-memory-project-pick]")).toHaveLength(2);

    typeInto(search, "q");
    expect(pickFor("D:\\q")).not.toBeNull();
    expect(pickFor("D:\\p")).toBeNull();

    // 路径的一段，大写写法也认
    typeInto(search, "D:\\P");
    expect(pickFor("D:\\p")).not.toBeNull();
    expect(pickFor("D:\\q")).toBeNull();

    typeInto(search, "zzz");
    expect(screen.getByText("没有匹配的项目")).toBeInTheDocument();
    expect(document.querySelectorAll("[data-memory-project-pick]")).toHaveLength(0);

    typeInto(search, "");
    expect(screen.queryByText("没有匹配的项目")).toBeNull();
    expect(document.querySelectorAll("[data-memory-project-pick]")).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByRole("button", { name: "添加项目记忆" })).toBeInTheDocument();
    expect(screen.queryByRole("searchbox", { name: "搜索项目（名称或路径）" })).toBeNull();
  });

  it("根容器带页边距：说明、按钮、清单不贴内容区的边（两个页签共用一个根容器）", () => {
    render(<MemoryEvolvePage projects={projects} projectMetas={null} />);
    const root = document.querySelector("[data-memory-evolve-page]") as HTMLElement;
    expect(root.className.split(/\s+/)).toContain("p-6");
  });
});
