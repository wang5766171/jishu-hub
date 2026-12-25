/**
 * 架构守卫：会话内核的依赖方向（判据：四层单向依赖）。
 *
 * 四层只能上层依赖下层：页面装配 → 内核（事件管线 / 视图模型 / 布局）→ 插件 → 能力基座。
 * 在本守卫之前四个方向都有反向依赖、且没有守卫；当时的整改口径是存量可留，
 * 新增代码不得加重任一处。这个测试补的就是这个缺口的第一段：
 *
 * - **内建插件不引用内核的内部实现**（事件管线 / 视图模型 / 布局）——一条都不许有。插件只经受控
 *   上下文取数、发命令；宿主知道的布局状态由宿主当入参交给面板，面板不自己去读壳层。
 *   （v0.10.1 评审 P1：产物中心为了拿一个布尔值去订阅壳层的右侧栏状态，是以前没有过的种类。）
 * - **内核不引用页面目录**（`src/components`、`src/pages`、别的特性目录、`src/types`），**内建插件引用
 *   页面目录的只有登记过的存量**：每一条写明是哪个文件 → 哪个文件、为什么还留着；登记了却不再命中的
 *   会报错，免得登记表变成旧账。要加重存量，先想能不能反过来（内容件搬进内核能引用的位置、由上层注入）。
 *
 * 怎么判：把源码解析成语法树，取每一条 import / re-export / 动态 import 的模块说明符，按 `@/` 别名和
 * 相对路径解析到文件，再看两头的层。不对源码文本做匹配——换个写法（多行 import、`import type`、
 * 经 `export … from` 转一手）都认得。
 *
 * 这一版守到的范围：**内建插件**（`plugins/builtin`）和**内核**（`kernel` / `view-model` / `shell`）往外引用的方向。
 * 下面这些是还没守住的已知存量反向依赖：挂载宿主引用布局层内部与页面目录的基础件、能力基座引用插件
 * （组合引擎之外）、插件层的描述符 / 受控上下文引用内核的类型。守法一样，要守的时候把它们加进下面的规则表。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const srcRoot = join(__dirname, "..", "..");
/** 被查的那一层树：会话内核目录。 */
const KERNEL = "features/session-kernel/";

export type Layer =
  | "builtin" // plugins/builtin：内建插件
  | "mounts" // plugins/mounts：挂载宿主
  | "plugins" // plugins 的其余部分：描述符、受控上下文、注册表
  | "core" // kernel / view-model / shell：内核
  | "kernel-root"
  | "capabilities"
  | "infra" // lib / hooks / i18n：谁都可以用的横切件
  | "outside"; // 页面目录：components、pages、别的特性目录、types、app

/** 一个文件属于哪一层。入参是相对 `src/` 的路径（正斜杠）。 */
export function layerOf(file: string): Layer {
  if (/^(lib|hooks|i18n)\//.test(file)) return "infra";
  if (!file.startsWith(KERNEL)) return "outside";
  const rest = file.slice(KERNEL.length);
  if (rest.startsWith("plugins/builtin/")) return "builtin";
  if (rest.startsWith("plugins/mounts/")) return "mounts";
  if (rest.startsWith("plugins/")) return "plugins";
  if (/^(kernel|view-model|shell)\//.test(rest)) return "core";
  if (rest.startsWith("capabilities/")) return "capabilities";
  return "kernel-root";
}

export interface ImportSpec {
  /** 模块说明符，源码里怎么写就怎么是。 */
  spec: string;
  line: number;
  /** 纯类型引用：`import type`、每个命名导入都带 `type`、`export type … from`。 */
  typeOnly: boolean;
}

/** 一个文件里的全部模块引用：import、`export … from`、`import("…")`。 */
export function importsOf(file: string, text: string): ImportSpec[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: ImportSpec[] = [];
  const lineOf = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      let typeOnly = clause?.isTypeOnly === true;
      // 默认导入、命名空间导入都是值引用；只有「没有默认导入、每个命名导入都带 type」才算纯类型
      if (clause && !clause.isTypeOnly && clause.name === undefined && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        const elements = clause.namedBindings.elements;
        typeOnly = elements.length > 0 && elements.every((element) => element.isTypeOnly);
      }
      out.push({ spec: node.moduleSpecifier.text, line: lineOf(node), typeOnly });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      out.push({ spec: node.moduleSpecifier.text, line: lineOf(node), typeOnly: node.isTypeOnly });
    } else if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length === 1
      && ts.isStringLiteral(node.arguments[0])
    ) {
      out.push({ spec: node.arguments[0].text, line: lineOf(node), typeOnly: false });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/**
 * 模块说明符 → 相对 `src/` 的源码路径。只认 `@/` 别名和相对路径；解析不到源码文件的（npm 包、样式表、
 * 图片、JSON）返回 null。`exists` 判断一个路径在不在这一份语料里（真实语料是磁盘上的文件表，自检用内存里的小语料）。
 */
export function resolveSpecifier(fromFile: string, spec: string, exists: (file: string) => boolean): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = spec.slice(2);
  else if (spec.startsWith(".")) {
    const parts = fromFile.split("/").slice(0, -1);
    for (const segment of spec.split("/")) {
      if (segment === "." || segment === "") continue;
      if (segment === "..") parts.pop();
      else parts.push(segment);
    }
    base = parts.join("/");
  } else return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

export interface ImportEdge {
  from: string;
  to: string;
  line: number;
  typeOnly: boolean;
}

/** 算源码的文件：.ts / .tsx，不算测试和类型声明。 */
const isSourceFile = (file: string): boolean =>
  (file.endsWith(".ts") || file.endsWith(".tsx")) && !file.includes(".test.") && !file.endsWith(".d.ts");

/** 语料：相对 `src/` 的路径 → 源码。返回内核目录下每个非测试文件往外引的每一条边。 */
export function collectEdges(corpus: Map<string, string>): ImportEdge[] {
  const edges: ImportEdge[] = [];
  for (const [file, text] of corpus) {
    if (!file.startsWith(KERNEL) || !isSourceFile(file)) continue;
    for (const ref of importsOf(file, text)) {
      const to = resolveSpecifier(file, ref.spec, (candidate) => corpus.has(candidate));
      if (to === null || to === file) continue;
      edges.push({ from: file, to, line: ref.line, typeOnly: ref.typeOnly });
    }
  }
  return edges.sort((a, b) => (a.from === b.from ? a.line - b.line : a.from < b.from ? -1 : 1));
}

/** 一条规矩：哪一层不许引用哪一层；`stock` 是还留着的存量（「文件 → 文件」→ 理由），没有就是一条都不许有。 */
export interface DirectionRule {
  from: Layer;
  to: Layer;
  what: string;
  stock?: Record<string, string>;
}

const edgeKey = (edge: { from: string; to: string }) => `${edge.from} -> ${edge.to}`;

/** 按规则表判一遍。违规 = 规则方向上没登记的边；旧账 = 登记了却不再命中的条目。 */
export function judge(edges: ImportEdge[], rules: DirectionRule[]): { violations: string[]; stale: string[] } {
  const violations: string[] = [];
  const stale: string[] = [];
  for (const rule of rules) {
    const stock = rule.stock ?? {};
    const hit = new Set<string>();
    for (const edge of edges) {
      if (layerOf(edge.from) !== rule.from || layerOf(edge.to) !== rule.to) continue;
      const key = edgeKey(edge);
      if (key in stock) {
        hit.add(key);
        continue;
      }
      violations.push(`${key}（${edge.typeOnly ? "类型" : "值"}，第 ${edge.line} 行）—— ${rule.what}`);
    }
    for (const key of Object.keys(stock)) if (!hit.has(key)) stale.push(`${key} —— ${rule.what}`);
  }
  return { violations, stale };
}

/** 内建插件不引用内核的内部实现。一条都不许有（存量也是 0）。 */
export const BUILTIN_NOT_CORE: DirectionRule = {
  from: "builtin",
  to: "core",
  what: "内建插件只经受控上下文取数、发命令，不引用内核的事件管线 / 视图模型 / 布局",
};

export const BUILTIN_NOT_KERNEL_ROOT: DirectionRule = {
  ...BUILTIN_NOT_CORE,
  to: "kernel-root",
};

/** 内建插件引用页面目录：只有登记过的存量。 */
export const BUILTIN_TO_OUTSIDE: DirectionRule = {
  from: "builtin",
  to: "outside",
  what: "内建插件不引用页面目录（components / pages / 别的特性目录 / types）；要用内容件就搬进插件自己的目录",
  stock: {
    "features/session-kernel/plugins/builtin/context-ring.tsx -> components/sessions/context-ring.tsx":
      "水位环：描述符登记在内建插件里，内容件还在页面目录（既有做法）。整改时内容件整体搬进插件目录，同时删掉这一条",
    "features/session-kernel/plugins/builtin/dev-log-center.tsx -> components/dev/dev-log-center.tsx":
      "日志中心：同水位环，内容件还在 components/dev。整改时一并搬进插件目录",
    "features/session-kernel/plugins/builtin/command-center-step-panel.tsx -> features/command-center/components/step-session-panel.tsx":
      "指挥台的步骤面板：内核里只放描述符，内容件在指挥台自己的特性目录（内核不引页面目录的登记存量，守卫允许）",
    "features/session-kernel/plugins/builtin/command-center-plan-card.tsx -> features/command-center/components/plan-card.tsx":
      "指挥台的方案卡：同上",
    "features/session-kernel/plugins/builtin/command-center-action-note.tsx -> features/command-center/components/lead-action-note.tsx":
      "指挥台的引导说明卡：同上",
    "features/session-kernel/plugins/builtin/command-center-interaction-card.tsx -> features/command-center/components/interaction-card.tsx":
      "往来卡片（v0.10.3 需求2 前半）：同上——内核里只放描述符，内容件在指挥台自己的特性目录",
    "features/session-kernel/plugins/builtin/dialog-memory.tsx -> features/memory/dialog-memory-panel.tsx":
      "对话记忆面板：内容件在记忆特性目录（同上，登记存量）",
    "features/session-kernel/plugins/builtin/subagent-transcript-view.tsx -> components/sessions/message-view.tsx":
      "子代理过程视图（v0.10.3 需求13 批次03 建于 todo-board-subagent.tsx，批次05 搬成独立模块——指挥台的任务步骤侧栏也用它）：确认61 定的「用常规会话页那套消息的画法、不自画一套」——渲染器就是页面目录的 MessageView 本体，不是另画的一套；按既有先例登记存量，整改时若把 MessageView 搬进内核可引用的位置一并删掉这一条",
    "features/session-kernel/plugins/builtin/subagent-transcript-view.tsx -> types/index.ts":
      "同上那条的配套纯类型：子会话正文用 get_session_messages 同形的 Message[]（后端 session::Message 的序列化形状），视图把它原样交给 MessageView；纯类型，不担值引用",
    "features/session-kernel/plugins/builtin/todo-board-subagent.tsx -> features/command-center/todo-task-steps.tsx":
      "待办面板的任务步骤面（v0.10.3 需求13 批次05）：任务指挥台的步骤执行者是引擎拉起的常规会话、消息流里认不出，面板经指挥台按步骤列——内核零任务语义，任务数据、选中态、行与侧栏的画法都在指挥台特性目录，待办插件只挂载（与侧边任务面板同一先例）；整改时若任务数据面搬进内核可引用的位置一并删掉这一条",
    "features/session-kernel/plugins/builtin/todo-board-subagent.tsx -> types/index.ts":
      "待办子代理面的配套纯类型（批次03）：子会话正文用 get_session_messages 同形的 Message[]（childTodoState 吃它），纯类型，不担值引用；过程视图本身批次05 搬去 subagent-transcript-view.tsx（见上两条）",
  },
};

/** 内核引用页面目录：只有登记过的存量（行 / 轮次的核心类型还定义在页面层）。 */
export const CORE_TO_OUTSIDE: DirectionRule = {
  from: "core",
  to: "outside",
  what: "内核不引用页面目录；行 / 轮次的核心类型权威应在视图模型层，整改时把类型搬下来、删掉这一条",
  stock: {
    "features/session-kernel/kernel/event-pipeline.ts -> types/index.ts":
      "事件管线引用页面层的基础类型（纯类型）",
    "features/session-kernel/kernel/event-pipeline.ts -> components/sessions/chat-input.tsx":
      "事件管线引用输入区句柄的类型（纯类型）",
    "features/session-kernel/kernel/event-pipeline.ts -> components/sessions/message-staging.tsx":
      "事件管线引用消息暂存的类型（纯类型）",
    "features/session-kernel/kernel/event-pipeline.ts -> pages/chat-page-utils.tsx":
      "事件管线引用页面装配层的工具函数（值引用；代码注释自认「历史错位」）",
    "features/session-kernel/kernel/session-cache.ts -> types/index.ts":
      "会话缓存引用页面层的基础类型（纯类型）",
    "features/session-kernel/shell/turn-group-view.tsx -> components/sessions/message-view.tsx":
      "轮组视图引用消息行的类型（纯类型）",
    "features/session-kernel/view-model/build-session-rows.ts -> types/index.ts":
      "视图模型引用页面层的基础类型（纯类型）",
    "features/session-kernel/view-model/build-turn-segments.ts -> components/sessions/message-view.tsx":
      "视图模型引用消息行的类型（纯类型）",
    "features/session-kernel/view-model/build-turn-segments.ts -> components/observability/tool-call-card/types.ts":
      "视图模型引用工具调用的类型（纯类型）",
  },
};

const RULES: DirectionRule[] = [BUILTIN_NOT_CORE, BUILTIN_NOT_KERNEL_ROOT, BUILTIN_TO_OUTSIDE, CORE_TO_OUTSIDE];

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (["__stubs__", "__mocks__", "__fixtures__", "node_modules"].includes(name)) continue;
      sourceFiles(full, out);
    } else if (isSourceFile(name)) out.push(full);
  }
  return out;
}

describe("会话内核的依赖方向（四层单向依赖）", () => {
  const corpus = new Map(
    sourceFiles(srcRoot).map((full) => [full.slice(srcRoot.length + 1).split("\\").join("/"), readFileSync(full, "utf8")]),
  );
  const edges = collectEdges(corpus);
  const { violations, stale } = judge(edges, RULES);

  it("src/ 下的源码确实被扫到了，内核往外引的边也取到了（不是空转）", () => {
    expect(corpus.size).toBeGreaterThan(300);
    expect(corpus.has("features/session-kernel/plugins/builtin/artifacts.tsx")).toBe(true);
    // 依赖自身的边（内核 → 内核、插件 → 能力基座）不在规矩里，但要确实取到，说明解析是通的
    expect(edges.some((e) => e.from === "features/session-kernel/plugins/builtin/artifacts.tsx" && e.to === "features/session-kernel/capabilities/sources/artifact-index.ts")).toBe(true);
  });

  it("内建插件不引用内核的内部实现（事件管线 / 视图模型 / 布局）：一条都没有", () => {
    expect(violations.filter((v) => v.includes(BUILTIN_NOT_CORE.what) || v.includes(BUILTIN_NOT_KERNEL_ROOT.what))).toEqual([]);
  });

  it("内核不引用页面目录，内建插件引用页面目录的只有登记过的存量", () => {
    expect(violations).toEqual([]);
  });

  it("登记表里每一条都还命中（没有旧账）", () => {
    expect(stale).toEqual([]);
  });
});

describe("守卫自检：解析、分层、登记表都认得，不是空转", () => {
  /** 一份小语料：只放用得到的那几个文件。 */
  const tiny = (files: Record<string, string>) => collectEdges(new Map(Object.entries(files)));
  const one = (edges: ImportEdge[]) => edges.map((e) => `${e.from} -> ${e.to}${e.typeOnly ? " [类型]" : " [值]"}:${e.line}`);

  it("import 的各种写法都取到，行号对；纯类型和值引用分得开", () => {
    const K = "features/session-kernel/plugins/builtin/x.tsx";
    const edges = tiny({
      [K]: [
        'import { useThing } from "../../shell/session-sidebar";',
        'import type { RenderItem } from "@/components/sessions/message-view";',
        'import { a, type B } from "@/lib/thing";',
        'export { helper } from "@/pages/chat-page-utils";',
        'export type { Shape } from "@/types";',
        'const lazy = () => import("../registry");',
        'import "./x.css";',
        'import fs from "node:fs";',
      ].join("\n"),
      "features/session-kernel/shell/session-sidebar.ts": "export const useThing = 1;",
      "components/sessions/message-view.tsx": "export type RenderItem = { id: string };",
      "lib/thing.ts": "export const a = 1; export type B = string;",
      "pages/chat-page-utils.tsx": "export const helper = 1;",
      "types/index.ts": "export type Shape = string;",
      "features/session-kernel/plugins/registry.ts": "export const r = 1;",
    });
    expect(one(edges)).toEqual([
      `${K} -> features/session-kernel/shell/session-sidebar.ts [值]:1`,
      `${K} -> components/sessions/message-view.tsx [类型]:2`,
      // 有一个命名导入是值（a）：整条按值引用算
      `${K} -> lib/thing.ts [值]:3`,
      `${K} -> pages/chat-page-utils.tsx [值]:4`,
      `${K} -> types/index.ts [类型]:5`,
      `${K} -> features/session-kernel/plugins/registry.ts [值]:6`,
    ]);
  });

  it("解析：`@/` 别名、相对路径、省略的后缀、index；npm 包和样式表不算", () => {
    const exists = (file: string) => ["a/b.ts", "a/dir/index.ts", "c.ts"].includes(file);
    expect(resolveSpecifier("x/y.ts", "@/a/b", exists)).toBe("a/b.ts");
    expect(resolveSpecifier("x/y.ts", "../a/b", exists)).toBe("a/b.ts");
    // 目录下没有同名文件、有 index.ts：解析到 index
    expect(resolveSpecifier("x/y/z.ts", "../../a/dir", exists)).toBe("a/dir/index.ts");
    expect(resolveSpecifier("x/y.ts", "./c.tsx", exists)).toBeNull();
    expect(resolveSpecifier("x/y.ts", "@/c", exists)).toBe("c.ts");
    expect(resolveSpecifier("x/y.ts", "react", exists)).toBeNull();
    expect(resolveSpecifier("x/y.ts", "./style.css", exists)).toBeNull();
  });

  it("分层：内核三个目录是内核、内建插件 / 挂载宿主 / 其余插件分开，lib / hooks / i18n 是横切件，其余是页面目录", () => {
    expect(layerOf("features/session-kernel/shell/dock-layout.ts")).toBe("core");
    expect(layerOf("features/session-kernel/view-model/build-turn-segments.ts")).toBe("core");
    expect(layerOf("features/session-kernel/kernel/event-pipeline.ts")).toBe("core");
    expect(layerOf("features/session-kernel/plugins/builtin/artifacts.tsx")).toBe("builtin");
    expect(layerOf("features/session-kernel/plugins/mounts/session-panel-layer.tsx")).toBe("mounts");
    expect(layerOf("features/session-kernel/plugins/types.ts")).toBe("plugins");
    expect(layerOf("features/session-kernel/capabilities/types.ts")).toBe("capabilities");
    expect(layerOf("features/session-kernel/signals.ts")).toBe("kernel-root");
    expect(layerOf("lib/utils.ts")).toBe("infra");
    expect(layerOf("hooks/use-dismiss.ts")).toBe("infra");
    expect(layerOf("i18n/index.ts")).toBe("infra");
    expect(layerOf("components/ui/button.tsx")).toBe("outside");
    expect(layerOf("components/observability/tool-call-card/status-dot.tsx")).toBe("outside");
    expect(layerOf("pages/chat-page.tsx")).toBe("outside");
    expect(layerOf("features/command-center/components/right-sidebar.tsx")).toBe("outside");
    expect(layerOf("types/index.ts")).toBe("outside");
    expect(layerOf("app.tsx")).toBe("outside");
  });

  it("内建插件 import 壳层布局（值或类型都算）是违规；依赖能力基座、横切件、别的插件不算", () => {
    const K = "features/session-kernel/plugins/builtin/x.tsx";
    const edges = tiny({
      [K]: [
        'import { useSessionSidebar } from "../../shell/session-sidebar";',
        'import type { DockSlot } from "../../shell/dock-layout";',
        'import { extract } from "../../capabilities/sources/artifact-index";',
        'import { cn } from "@/lib/utils";',
        'import { SESSION_PLUGIN_CONTRACT_VERSION } from "../types";',
      ].join("\n"),
      "features/session-kernel/shell/session-sidebar.ts": "",
      "features/session-kernel/shell/dock-layout.ts": "",
      "features/session-kernel/capabilities/sources/artifact-index.ts": "",
      "lib/utils.ts": "",
      "features/session-kernel/plugins/types.ts": "",
    });
    expect(judge(edges, [BUILTIN_NOT_CORE]).violations).toHaveLength(2);
    expect(judge(edges, [BUILTIN_NOT_CORE]).violations[0]).toContain("x.tsx -> features/session-kernel/shell/session-sidebar.ts（值，第 1 行）");
    expect(judge(edges, [BUILTIN_NOT_CORE]).violations[1]).toContain("（类型，第 2 行）");
  });

  it("页面方向：没登记的边是违规，登记过的放过；登记了却不再命中的报成旧账", () => {
    const K = "features/session-kernel/shell/turn-group-view.tsx";
    const VIEW = "components/sessions/message-view.tsx";
    const DOT = "components/observability/tool-call-card/status-dot.tsx";
    const ledgered = `${K} -> ${VIEW}`;
    expect(ledgered in (CORE_TO_OUTSIDE.stock ?? {})).toBe(true);
    const stockCount = Object.keys(CORE_TO_OUTSIDE.stock ?? {}).length;

    // 只有登记过的那一条：不违规；登记表里其余几条这一份小语料里没有，各报成旧账
    const onlyLedgered = tiny({ [K]: `import type { RenderItem } from "@/${VIEW}";`, [VIEW]: "" });
    expect(judge(onlyLedgered, [CORE_TO_OUTSIDE]).violations).toEqual([]);
    expect(judge(onlyLedgered, [CORE_TO_OUTSIDE]).stale).toHaveLength(stockCount - 1);
    expect(judge(onlyLedgered, [CORE_TO_OUTSIDE]).stale.some((s) => s.startsWith(ledgered))).toBe(false);

    // 多一条没登记的（值引用）：违规，行号和「值 / 类型」都报出来
    const withUnledgered = tiny({
      [K]: `import { ToolStatusDot } from "@/${DOT}";\nimport type { RenderItem } from "@/${VIEW}";`,
      [DOT]: "",
      [VIEW]: "",
    });
    expect(judge(withUnledgered, [CORE_TO_OUTSIDE]).violations).toEqual([
      `${K} -> ${DOT}（值，第 1 行）—— ${CORE_TO_OUTSIDE.what}`,
    ]);

    // 方向反过来（页面引用内核）不在规矩里（登记表是按真实源码写的，这份小语料里只看违不违规）
    const reversed = tiny({
      [VIEW]: `import { TurnGroupView } from "@/${K}";`,
      [K]: "",
    });
    expect(judge(reversed, RULES).violations).toEqual([]);
  });
});
