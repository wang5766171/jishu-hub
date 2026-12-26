/**
 * 守卫：自绘浮层的关闭只能经 useDismiss（v0.10.1 需求1 A2-2：「浮层和表单一律 Esc 可关」）。
 *
 * 规矩落成一条能机械检查的事：**不许再手写「document / window 上挂 mousedown / pointerdown + contains」
 * 的外部点击监听**。那种写法只有点外部才收，按 Esc 没反应，而且每处各管各的——走查报的
 * 「Esc 关不掉」全是它。要用外部点击关浮层，就用 `useDismiss`（它把「点外面」和「按 Esc」绑在一起）。
 *
 * 允许在 document / window 上挂这种监听的非测试文件**只有登记过的**，每一条都写明是哪一类、为什么：
 * - 钩子自己；
 * - 自带 Esc 的（右键菜单那种 pointerdown + 自己的 Esc 的写法）——登记在 OWN_ESCAPE；
 * - 委托方：外部点击留在这里、Esc 由另一个文件处理——登记在 DELEGATES，守卫去那个文件核对。
 *
 * 豁免不靠「文件里有没有 Escape 字样」这种模式判断：输入区的老代码同时有一个关输入建议的 Esc
 * 和一个只管点外面的监听，按字样判会被放行，而它的菜单恰恰关不掉。所以每条豁免都得是
 * 「读过那段代码、写明理由」，不是「看一眼觉得是」。2026-12-06 就差点漏一处：会话页的模型菜单
 * 手写着这种监听，只因那个文件里同时有 Radix 的引入，第一遍人工分类时被当成「Radix 弹层」划掉了。
 *
 * 登记了却已不再命中的条目会报错——免得登记表变成旧账。
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const srcRoot = join(__dirname);

/** 钩子自己：唯一允许写这种监听、又不需要登记理由的地方。 */
const HOOK_FILE = "hooks/use-dismiss.ts";

/** 自己处理了 Esc、所以可以自己写外部点击监听的文件：路径 → 理由（写的是代码实际怎么做的那一步）。 */
const OWN_ESCAPE: Record<string, string> = {
  "components/selection-context-menu.tsx":
    "划词右键菜单：window 上的 keydown 里按 Esc（或滚动键）关菜单；点外面用的是捕获阶段的 pointerdown，和 Esc 在同一个效果里注册",
  "features/session-kernel/plugins/mounts/widget-context-menu.tsx":
    "挂件右键菜单：同一个效果里，window 上的 pointerdown 和 keydown（Esc）调的是同一个 close()，不跨文件；它没有 ref，靠阻断菜单自身的冒泡防自关",
  "features/command-center/components/inline-rename-input.tsx":
    "任务 / 分组改名的行内输入框：同一个组件里 keydown 认 Esc（取消）、document 捕获阶段的 pointerdown 认「点别处」（提交或放弃恢复原名）——两条收尾路分开是 2026-12-26 修复轮 P-8 的修法：点别处不认 blur（Radix 菜单收起的焦点还原会抢焦点，blur 被误当点别处，编辑框闪现即收），这不是浮层、没有「Esc 关不掉」问题（Esc 本来就是它的取消键）",
};

/** 委托方：路径 → Esc 由哪个文件处理 + 理由。 */
const DELEGATES: Record<string, { escIn: string; why: string }> = {
  "features/command-center/components/right-sidebar.tsx": {
    escIn: "features/session-kernel/plugins/mounts/capability-hub-popover.tsx",
    why: "看板的能力中心：清单是共用组件，Esc 在清单里；这里的外部点击监听还管收起右侧栏",
  },
  "features/session-kernel/plugins/mounts/session-panel-layer.tsx": {
    escIn: "features/session-kernel/plugins/mounts/capability-hub-popover.tsx",
    why: "会话页的能力中心：同上；这里的外部点击监听还管把停靠面板缩成胶囊",
  },
};

/** 手写外部点击监听的痕迹。 */
const OUTSIDE_LISTENER = /(?:document|window)\.addEventListener\(\s*["'](mousedown|pointerdown)["']/g;
/** 「这个文件处理了 Esc」：自己写了 Esc，或者接了 useDismiss（Esc 在钩子里）。 */
const HANDLES_ESCAPE = /["']Escape["']|\buseDismiss\(/;

/** 一段源码里手写的外部点击监听：所在行号。 */
export function findHandWrittenOutsideListeners(text: string): number[] {
  const lines: number[] = [];
  for (const m of text.matchAll(OUTSIDE_LISTENER)) lines.push(text.slice(0, m.index).split("\n").length);
  return lines;
}

export interface DismissRuleTables {
  hookFile: string;
  ownEscape: Record<string, string>;
  delegates: Record<string, { escIn: string; why: string }>;
}

/**
 * 一个文件按规矩算不算违规。`corpus` 是「相对路径 → 源码」，用来核对委托目标。
 * 登记表里的条目不在这里核对（那是另一条用例的事）。
 */
export function outsideListenerOffenders(file: string, text: string, corpus: Map<string, string>, tables: DismissRuleTables): number[] {
  const hits = findHandWrittenOutsideListeners(text);
  if (hits.length === 0 || file === tables.hookFile || file in tables.ownEscape) return [];
  const delegate = tables.delegates[file];
  if (delegate) {
    const target = corpus.get(delegate.escIn);
    if (target && HANDLES_ESCAPE.test(target)) return [];
  }
  return hits;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (["__stubs__", "__mocks__", "__fixtures__", "node_modules"].includes(entry)) continue;
      out.push(...sourceFiles(full));
      continue;
    }
    if (!/\.tsx?$/.test(entry) || /\.test\.tsx?$/.test(entry) || /\.d\.ts$/.test(entry)) continue;
    out.push(full);
  }
  return out;
}

const TABLES: DismissRuleTables = { hookFile: HOOK_FILE, ownEscape: OWN_ESCAPE, delegates: DELEGATES };

describe("浮层的关闭只能经 useDismiss（v0.10.1 需求1 A2-2）", () => {
  const rel = (full: string) => relative(srcRoot, full).split(sep).join("/");
  const texts = new Map(sourceFiles(srcRoot).map((full) => [rel(full), readFileSync(full, "utf8")]));

  it("没有登记之外的手写外部点击监听", () => {
    const offenders: string[] = [];
    for (const [file, text] of texts) {
      for (const line of outsideListenerOffenders(file, text, texts, TABLES)) offenders.push(`${file}:${line}`);
    }
    expect(offenders).toEqual([]);
  });

  it("登记表每一条都是真实的：文件存在、确实手写了监听、理由不是空的；委托目标存在且处理了 Esc", () => {
    const check = (file: string, why: string) => {
      const text = texts.get(file);
      expect(text, `${file} 不存在了，登记表里这一条要删`).toBeDefined();
      expect(findHandWrittenOutsideListeners(text as string), `${file} 已经不手写外部点击监听了，登记表里这一条要删`).not.toEqual([]);
      expect(why.length, `${file} 的理由太短，写清是什么、为什么可以`).toBeGreaterThan(10);
    };
    for (const [file, why] of Object.entries(OWN_ESCAPE)) {
      check(file, why);
      expect(HANDLES_ESCAPE.test(texts.get(file) as string), `${file} 登记为「自带 Esc」，但里面没有 Esc 处理`).toBe(true);
    }
    for (const [file, delegate] of Object.entries(DELEGATES)) {
      check(file, delegate.why);
      const target = texts.get(delegate.escIn);
      expect(target, `${file} 委托给的 ${delegate.escIn} 不存在`).toBeDefined();
      expect(HANDLES_ESCAPE.test(target as string), `${delegate.escIn} 里没有 Esc 处理，${file} 的浮层按 Esc 关不掉`).toBe(true);
    }
    // 钩子自己确实在
    expect(texts.get(HOOK_FILE)).toBeDefined();
  });

  it("钩子自己确实两种都做了：点外面 + Esc（规矩的两半都在）", () => {
    const hook = texts.get(HOOK_FILE) as string;
    expect(hook).toMatch(/addEventListener\(\s*"mousedown"/);
    expect(hook).toMatch(/addEventListener\(\s*"keydown"/);
    expect(HANDLES_ESCAPE.test(hook)).toBe(true);
  });

  it("用了 useDismiss 的文件不再另外手写外部点击监听（接了钩子又留着老监听 = 重复关）", () => {
    const both: string[] = [];
    for (const [file, text] of texts) {
      if (file === HOOK_FILE) continue;
      if (/\buseDismiss\(/.test(text) && findHandWrittenOutsideListeners(text).length > 0) both.push(file);
    }
    expect(both).toEqual([]);
  });

  it("src/ 下的源码确实被扫到了", () => {
    expect(texts.size).toBeGreaterThan(300);
    expect(texts.has(HOOK_FILE)).toBe(true);
    expect(texts.has("pages/chat-page.tsx")).toBe(true);
  });
});

describe("守卫自检：判定和痕迹都认得，不是空转", () => {
  const BARE = 'useEffect(() => {\n  document.addEventListener("mousedown", onDown);\n  return () => document.removeEventListener("mousedown", onDown);\n}, [open]);';
  const none = new Map<string, string>();
  const tables: DismissRuleTables = {
    hookFile: "hooks/use-dismiss.ts",
    ownEscape: { "menu.tsx": "自带 Esc 的右键菜单" },
    delegates: { "layer.tsx": { escIn: "shared.tsx", why: "清单是共用组件" } },
  };

  it("老写法——光秃秃的外部点击监听、没有 Esc：违规，行号也报对", () => {
    expect(outsideListenerOffenders("pages/chat-page.tsx", BARE, none, tables)).toEqual([2]);
  });

  it("2026-12-06 差点漏掉的形状：文件里有 Radix 的引入，同时手写着只管点外面的监听——照样违规", () => {
    const chatPageShape = [
      'import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";',
      "const [modelMenuOpen, setModelMenuOpen] = useState(false);",
      "useEffect(() => {",
      "  const handlePointerDown = (event: MouseEvent) => {",
      "    if (modelMenuRef.current?.contains(event.target as Node)) return;",
      "    setModelMenuOpen(false);",
      "  };",
      '  document.addEventListener("mousedown", handlePointerDown);',
      "}, []);",
    ].join("\n");
    expect(findHandWrittenOutsideListeners(chatPageShape)).toEqual([8]);
    expect(outsideListenerOffenders("pages/chat-page.tsx", chatPageShape, none, tables)).toEqual([8]);
  });

  it("「文件里别处有一个 Esc」不算自己处理了：输入区老代码的形状（关输入建议的 Esc + 只管点外面的监听）必须违规", () => {
    const oldChatInput = [
      'document.addEventListener("mousedown", handler);',
      "…",
      'if (e.key === "Escape") {',
      "  e.preventDefault();",
      "  closeSuggestions();",
      "}",
    ].join("\n");
    expect(HANDLES_ESCAPE.test(oldChatInput)).toBe(true);
    expect(outsideListenerOffenders("components/sessions/chat-input.tsx", oldChatInput, none, tables)).toEqual([1]);
  });

  it("登记为自带 Esc 的、钩子自己：不违规；没登记的哪怕带 Esc 也违规", () => {
    expect(outsideListenerOffenders("menu.tsx", BARE, none, tables)).toEqual([]);
    expect(outsideListenerOffenders("hooks/use-dismiss.ts", BARE, none, tables)).toEqual([]);
    expect(outsideListenerOffenders("other-menu.tsx", BARE + '\nif (e.key === "Escape") close();', none, tables)).toEqual([2]);
  });

  it("委托：目标里有 Esc 才算数；目标没了、或目标把 Esc 去掉了，委托方就违规", () => {
    expect(outsideListenerOffenders("layer.tsx", BARE, new Map([["shared.tsx", 'if (e.key === "Escape") close();']]), tables)).toEqual([]);
    expect(outsideListenerOffenders("layer.tsx", BARE, new Map([["shared.tsx", "onKeydown() { /* Esc 处理被改掉了 */ }"]]), tables)).toEqual([2]);
    expect(outsideListenerOffenders("layer.tsx", BARE, none, tables)).toEqual([2]);
  });

  it("委托的目标接了 useDismiss 也算处理了 Esc（Esc 在钩子里）；只是提到这个词、没真接上不算", () => {
    expect(outsideListenerOffenders("layer.tsx", BARE, new Map([["shared.tsx", "useDismiss(rootRef, true, onClose, { outside: false });"]]), tables)).toEqual([]);
    // 注释里说了「Esc」两个字不算（字面量要带引号）；原样调用一个同名的别的函数也不算
    expect(outsideListenerOffenders("layer.tsx", BARE, new Map([["shared.tsx", "// 按 Esc 关\nconst close = () => {};\nmaybeUseDismiss();"]]), tables)).toEqual([2]);
  });

  it("痕迹：pointerdown、挂在 window 上、单引号、换行带空格都认；别的监听、挂在元素上的、移除监听都不算", () => {
    const one = findHandWrittenOutsideListeners;
    expect(one('document.addEventListener("pointerdown", h);')).toHaveLength(1);
    expect(one("window.addEventListener('mousedown', h);").length).toBe(1);
    expect(one('window.addEventListener(  "mousedown", h);')).toHaveLength(1);
    expect(one('document.addEventListener("keydown", h);')).toEqual([]);
    expect(one('ref.current.addEventListener("mousedown", h);')).toEqual([]);
    expect(one('el.addEventListener("click", h);')).toEqual([]);
    expect(one('document.removeEventListener("mousedown", h);')).toEqual([]);
  });
});
