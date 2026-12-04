/** 修复20：产物路径台账——mv/Move-Item 解析、目录前缀改写、多跳、同名兜底。 */
import { describe, expect, it } from "vitest";
import { buildPathLedger, parseMoveCommand, resolveLedgerPath } from "./artifacts-ledger";
import type { PathLedger } from "./artifacts-ledger";
import { extractSessionArtifacts } from "../../capabilities/sources/artifact-index";
import type { PluginMessage } from "../types";

const use = (name: string, input: Record<string, unknown>) => ({ type: "tool_use", name, input });


/** 测试便捷：由 lastWrites 推导 writesByFile（每条记录位置都视为被写过）。 */
function buildWrites(last: Map<string, { path: string }>): Map<string, Set<string>> {
  const m = new Map<string, Set<string>>();
  for (const [k, v] of last) m.set(k, new Set([v.path]));
  return m;
}

describe("parseMoveCommand", () => {
  it("parses mv / git mv / Move-Item with quotes (keeps original casing)", () => {
    expect(parseMoveCommand("mv A/B C")).toEqual([
      { from: "a/b", to: "c", fromDisplay: "A/B", toDisplay: "C" },
    ]);
    expect(parseMoveCommand('git mv "src/old name.ts" src/new.ts')).toEqual([
      { from: "src/old name.ts", to: "src/new.ts", fromDisplay: "src/old name.ts", toDisplay: "src/new.ts" },
    ]);
    expect(parseMoveCommand("Move-Item -Force a.ps1 ./scripts/a.ps1")).toMatchObject([
      { from: "a.ps1", to: "./scripts/a.ps1" },
    ]);
  });

  it("handles multi-source into dir", () => {
    expect(parseMoveCommand("mv a.txt b.txt docs").map((r) => [r.from, r.to])).toEqual([
      ["a.txt", "docs/a.txt"],
      ["b.txt", "docs/b.txt"],
    ]);
  });

  it("ignores non-move commands", () => {
    expect(parseMoveCommand("ls -la")).toEqual([]);
    expect(parseMoveCommand("echo mv x y")).toEqual([]);
  });

  it("recognizes mv inside && chains (user scenario: mkdir && mv && ls)", () => {
    const rules = parseMoveCommand(
      'mkdir -p "E:/JishuTest/小说" && mv "E:/JishuTest/声音的颜色.md" "E:/JishuTest/小说/声音的颜色.md" && ls -R "E:/JishuTest"',
    );
    expect(rules.map((r) => [r.from, r.to, r.toDisplay])).toEqual([
      ["e:/jishutest/声音的颜色.md", "e:/jishutest/小说/声音的颜色.md", "E:/JishuTest/小说/声音的颜色.md"],
    ]);
  });

  it("recognizes mv in semicolon / || separated segments", () => {
    expect(parseMoveCommand("cd /tmp; mv a b || echo failed").map((r) => [r.from, r.to])).toEqual([["a", "b"]]);
  });
});

describe("resolveLedgerPath", () => {
  const ledger: PathLedger = {
    moves: [{ from: "e:/proj/b", to: "e:/proj/c", fromDisplay: "E:/proj/B", toDisplay: "E:/proj/C" }],
    lastWrites: new Map([["foo.java", { path: "e:/proj/backend/foo.java", display: "E:/proj/backend/Foo.java" }]]),
writesByFile: buildWrites(new Map([["foo.java", { path: "e:/proj/backend/foo.java", display: "E:/proj/backend/Foo.java" }]])),
  };

  it("rewrites stale paths under a moved directory, keeping original casing", () => {
    expect(resolveLedgerPath("E:\\proj\\B\\src\\Foo.java", ledger)).toBe("E:/proj/C/src/Foo.java");
  });

  it("follows chained moves (B→C then C→D)", () => {
    const chained: PathLedger = {
      moves: [
        { from: "e:/proj/b", to: "e:/proj/c", fromDisplay: "e:/proj/b", toDisplay: "e:/proj/c" },
        { from: "e:/proj/c", to: "e:/proj/d", fromDisplay: "e:/proj/c", toDisplay: "e:/proj/d" },
      ],
      lastWrites: new Map(),
      writesByFile: new Map(),
    };
    expect(resolveLedgerPath("E:/proj/B/x.java", chained)).toBe("e:/proj/d/x.java");
  });

  it("falls back to same-name last write (display casing) when no move rule matches", () => {
    expect(resolveLedgerPath("E:/proj/src/Foo.java", ledger)).toBe("E:/proj/backend/Foo.java");
  });

  it("does NOT rewrite an already-resolved path back to the pre-move write location (user regression)", () => {
    // 用户场景：write 到旧位 → mv 旧位→新位；对**新位**再解析（显示层已
    // 换算后动作前二次解析）不得被 lastWrites 反向改写回旧位。
    const regressed: PathLedger = {
      moves: [
        { from: "e:/jishutest/声音的颜色.md", to: "e:/jishutest/小说/声音的颜色.md", fromDisplay: "E:/JishuTest/声音的颜色.md", toDisplay: "E:/JishuTest/小说/声音的颜色.md" },
      ],
      lastWrites: new Map([["声音的颜色.md", { path: "e:/jishutest/声音的颜色.md", display: "E:/JishuTest/声音的颜色.md" }]]),
writesByFile: buildWrites(new Map([["声音的颜色.md", { path: "e:/jishutest/声音的颜色.md", display: "E:/JishuTest/声音的颜色.md" }]])),
    };
    expect(resolveLedgerPath("E:/JishuTest/小说/声音的颜色.md", regressed)).toBeNull();
    // 旧位解析仍应命中移动规则得到新位。
    expect(resolveLedgerPath("E:/JishuTest/声音的颜色.md", regressed)).toBe("E:/JishuTest/小说/声音的颜色.md");
  });

  it("returns null when nothing applies", () => {
    expect(resolveLedgerPath("E:/other/Bar.java", ledger)).toBeNull();
  });
});

describe("buildPathLedger", () => {
  it("collects moves from bash/powershell and last writes from write/edit", () => {
    const ledger = buildPathLedger([
      { blocks: [use("bash", { command: "mv B C" })] },
      { blocks: [use("write", { path: "C/app.java", content: "x" })] },
      { content: [{ type: "tool_use", name: "powershell", input: { command: "Move-Item x.yml C/x.yml" } }] },
    ]);
    expect(ledger.moves).toHaveLength(2);
    expect(ledger.lastWrites.get("app.java")).toEqual({ path: "c/app.java", display: "C/app.java" });
  });
});

// 需求7 复现：跨目录同名文件碰撞——产物在仓库 docs，会话中曾 read 过
// Obsidian 文档库的同名文件，lastWrites 兜底不得把产物路径改写到另一处。
describe("同名跨目录碰撞（需求7）", () => {
  it("read 过另一目录的同名文件，resolve 不改写产物路径", () => {
    const ledger = buildPathLedger([
      {
        content: [
          { type: "tool_use", name: "write", input: { path: "D:/MyCodes/jishu-hub/docs/v0.9.5/需求1-插件体系深度完善/06-呈现与挂载统一设计.md" } },
          { type: "tool_use", name: "read", input: { path: "D:/Obsidian/graphify/个人项目/Jishu Hub/docs/v0.9.5/需求1-插件体系统一设计/06-呈现与挂载统一设计.md" } },
        ],
      },
    ]);
    const resolved = resolveLedgerPath(
      "D:/MyCodes/jishu-hub/docs/v0.9.5/需求1-插件体系深度完善/06-呈现与挂载统一设计.md",
      ledger,
    );
    // 需求7：原路径有写入记录（权威）→ 不得被同名 read 污染改写到 Obsidian
    expect(resolved).toBeNull();
  });
});

// 需求9：台账和产物清单得用同一个「位置口径」。智能体常按项目根写相对路径（write docs/page.html）：清单里的
// 路径已经按项目根补全，台账却照原样记——两边对不上，「同名最后写入」的兜底就把补全过的路径改写回相对的，
// 预览打不开（实测：系统找不到指定的文件 os error 2）。
describe("台账按项目根记位置（需求9）", () => {
  const PROJECT = "C:\\Users\\me\\proj";
  const toolUse = (text: string, input: Record<string, unknown>, id: string): PluginMessage => ({
    role: "assistant",
    blocks: [{ type: "tool_use", text, id, input }],
  });
  const writes = (paths: string[]): PluginMessage[] => [
    {
      role: "assistant",
      blocks: paths.map((path, i) => ({ type: "tool_use", text: "write", id: `t${i}`, input: { path, content: "x" } })),
    },
  ];

  it("相对路径写的文件：清单里的位置原样可用，不再被改写回相对路径", () => {
    const messages = writes(["docs/page.html", "demo-01.txt"]);
    const files = extractSessionArtifacts(messages, PROJECT);
    const ledger = buildPathLedger(messages, PROJECT);
    expect(files).toEqual(["C:/Users/me/proj/docs/page.html", "C:/Users/me/proj/demo-01.txt"]);
    expect(ledger.lastWrites.get("page.html")).toEqual({
      path: "c:/users/me/proj/docs/page.html",
      display: "C:/Users/me/proj/docs/page.html",
    });
    expect(files.map((file) => resolveLedgerPath(file, ledger))).toEqual([null, null]);
  });

  it("相对路径的 mv 追得到最终位置：写 docs/page.html，再 mv 到 docs/other.html", () => {
    const messages = [
      ...writes(["docs/page.html"]),
      toolUse("bash", { command: "mv docs/page.html docs/other.html" }, "b1"),
    ];
    const files = extractSessionArtifacts(messages, PROJECT);
    const ledger = buildPathLedger(messages, PROJECT);
    expect(files).toEqual(["C:/Users/me/proj/docs/page.html"]);
    expect(resolveLedgerPath(files[0], ledger)).toBe("C:/Users/me/proj/docs/other.html");
  });

  it("绝对路径照旧；没给项目根时照原样记", () => {
    const rooted = buildPathLedger(writes(["D:\\elsewhere\\a.txt"]), PROJECT);
    expect(rooted.lastWrites.get("a.txt")).toEqual({ path: "d:/elsewhere/a.txt", display: "D:/elsewhere/a.txt" });
    const bare = buildPathLedger(writes(["docs/page.html"]));
    expect(bare.lastWrites.get("page.html")).toEqual({ path: "docs/page.html", display: "docs/page.html" });
  });
});
