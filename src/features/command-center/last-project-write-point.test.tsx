/**
 * 「上次打开的项目」的写入点（v0.10.0 评审 R4-bis ②）。
 *
 * 守卫：整个前端只有一处会写它（src/lib/last-project.ts），调用它的只有两处：App 里人自己挑
 * 项目的地方（进入项目、切标签），和启动时第一次落到项目上就是默认空间（hooks/use-landing-project.ts）；
 * 打开步骤会话、悬浮窗恢复、点通知跳会话都不写。
 * 钩子：打开一个步骤的会话之后，不得出现任何写「上次打开的项目」的调用。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/types";
import { useOpenStepSession } from "./use-open-step-session";
import * as panelActivation from "@/features/session-kernel/shell/panel-activation";
import { COMMAND_CENTER_STEP_PANEL_PLUGIN_ID } from "@/features/session-kernel/plugins/builtin/command-center-step-panel";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));

const SRC_ROOT = join(__dirname, "..", "..");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...sourceFiles(full));
      continue;
    }
    if (/\.tsx?$/.test(name) && !name.includes(".test.") && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

describe("守卫：「上次打开的项目」只有一个写入点", () => {
  it("整个前端源码里，只有 src/lib/last-project.ts 调用 save_last_project", () => {
    const offenders = sourceFiles(SRC_ROOT)
      .filter((file) => readFileSync(file, "utf-8").includes('"save_last_project"'))
      .map((file) => relative(SRC_ROOT, file).split("\\").join("/"));
    expect(offenders).toEqual(["lib/last-project.ts"]);
  });

  it("只在人自己挑项目的地方写：进入项目、切标签（app.tsx），和启动时第一次落到项目上就是默认空间（use-landing-project.ts）", () => {
    const app = readFileSync(join(SRC_ROOT, "app.tsx"), "utf-8");
    const landing = readFileSync(join(SRC_ROOT, "hooks", "use-landing-project.ts"), "utf-8");
    expect(app.match(/persistLastProjectChoice\(/g) ?? []).toHaveLength(2);
    // 落到默认空间那一处只在「启动以后第一次落到项目上」时写；之后当前项目没了再落回去不写（那一回不是人挑的）
    expect(landing.match(/persistLastProjectChoice\(/g) ?? []).toHaveLength(1);
    expect(landing).toContain("if (!everHadProjectRef.current) void persistLastProjectChoice(");
    // 调用「写上次打开的项目」的只有这两个文件（定义处除外）
    const callers = sourceFiles(SRC_ROOT)
      .filter((file) => readFileSync(file, "utf-8").includes("persistLastProjectChoice("))
      .map((file) => relative(SRC_ROOT, file).split("\\").join("/"))
      .filter((file) => file !== "lib/last-project.ts")
      .sort();
    expect(callers).toEqual(["app.tsx", "hooks/use-landing-project.ts"]);
    // App 自己不再直接拼写入命令，也不在打开步骤会话的路径上写。
    expect(app).not.toContain("save_last_project");
    expect(app).toContain("useOpenStepSession(");
    // 打开步骤会话时传给钩子的依赖里没有任何「写上次打开的项目」的东西。
    const hookCall = app.slice(app.indexOf("useOpenStepSession({"));
    const hookBlock = hookCall.slice(0, hookCall.indexOf("});"));
    expect(hookBlock).not.toContain("persistLastProjectChoice");
    expect(hookBlock).not.toContain("save_last_project");
  });
});

describe("useOpenStepSession：打开步骤的会话", () => {
  const project = (path: string, encoded_name: string): Project => ({
    name: path.split(/[\\/]/).pop() ?? path,
    path,
    encoded_name,
    session_count: 0,
    last_active: null,
    has_claude_md: false,
    initialized: true,
  });

  function setup(projects: Project[], chatAgentId = "jishu-self") {
    const deps = {
      projects,
      chatAgentId,
      setCurrentProject: vi.fn(),
      setChatAgent: vi.fn(),
      setCurrentPage: vi.fn(),
      openSession: vi.fn(),
      refetchProjects: vi.fn(async () => projects),
    };
    const { result } = renderHook(() => useOpenStepSession(deps));
    return { deps, open: result.current };
  }

  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(null);
  });

  it("项目在清单里：切智能体、临时切项目、换页、打开会话；不写「上次打开的项目」", async () => {
    const { deps, open } = setup([project("D:\\work\\alpha", "a")]);
    await act(async () => {
      await open("D:\\work\\alpha", "sess-1", "claude_code");
    });

    expect(deps.setChatAgent).toHaveBeenCalledWith("claude_code");
    expect(deps.setCurrentProject).toHaveBeenCalledWith(expect.objectContaining({ path: "D:\\work\\alpha" }));
    expect(deps.setCurrentPage).toHaveBeenCalledTimes(1);
    expect(deps.openSession).toHaveBeenCalledWith("sess-1");
    // 步骤没单独指定智能体时不切换。
    expect(deps.refetchProjects).not.toHaveBeenCalled();
    // 没有任何一条写入「上次打开的项目」的调用。
    const commands = invokeMock.mock.calls.map((call) => call[0]);
    expect(commands).not.toContain("save_last_project");
    expect(commands).toEqual([]);
  });

  it("步骤的智能体就是当前智能体：不切换", async () => {
    const { deps, open } = setup([project("D:\\work\\alpha", "a")]);
    await act(async () => {
      await open("D:\\work\\alpha", "sess-1", "jishu-self");
    });
    expect(deps.setChatAgent).not.toHaveBeenCalled();
  });

  it("项目不在清单里：按「添加项目」的流程加进来（用步骤的智能体），再打开；同样不写「上次打开的项目」", async () => {
    const added = project("D:\\work\\new", "n");
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "add_project" ? added : null));
    const { deps, open } = setup([project("D:\\work\\alpha", "a")], "jishu-self");
    await act(async () => {
      await open("D:\\work\\new", "sess-9", "claude_code");
    });

    expect(invokeMock.mock.calls).toEqual([["add_project", { agentId: "claude_code", path: "D:\\work\\new" }]]);
    expect(deps.refetchProjects).toHaveBeenCalledTimes(1);
    expect(deps.setCurrentProject).toHaveBeenCalledWith(added);
    expect(deps.openSession).toHaveBeenCalledWith("sess-9");
    expect(invokeMock.mock.calls.map((call) => call[0])).not.toContain("save_last_project");
  });

  it("请求展开侧边任务面板（激活请求由面板宿主挂载时消费）", async () => {
    const spy = vi.spyOn(panelActivation, "requestPanelActivation").mockImplementation(() => undefined);
    const { open } = setup([project("D:\\work\\alpha", "a")]);
    await act(async () => {
      await open("D:\\work\\alpha", "sess-1", "jishu-self");
    });
    expect(spy).toHaveBeenCalledWith(COMMAND_CENTER_STEP_PANEL_PLUGIN_ID);
    spy.mockRestore();
  });

  it("添加项目失败：错误向上抛（由步骤卡片页面内提示），不换页、不打开会话", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "add_project") throw "No project directory found at: D:\\\\work\\\\gone";
      return null;
    });
    const { deps, open } = setup([], "jishu-self");
    await expect(open("D:\\work\\gone", "sess-2", "jishu-self")).rejects.toBe(
      "No project directory found at: D:\\\\work\\\\gone",
    );
    expect(deps.setCurrentProject).not.toHaveBeenCalled();
    expect(deps.setCurrentPage).not.toHaveBeenCalled();
    expect(deps.openSession).not.toHaveBeenCalled();
  });
});
