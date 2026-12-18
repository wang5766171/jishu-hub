/**
 * 任务指挥台文案守卫（v0.10.0 需求2）。
 *
 * 静态扫描（src/i18n/i18n-coverage.test.ts）只认 `t("…")` 里的字面量；状态 /
 * 档位 / 建议这些走键映射的动态键它看不到，所以这里逐个核对。顺带守住两条
 * 纪律：文案里不出现内部代号；关键入口的中文名逐字固定（人与自动化测试都靠它们）。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import zh from "@/i18n/zh.json";
import en from "@/i18n/en.json";
import { ALL_LABEL_KEYS, ALL_SUGGESTION_KEYS } from "./labels";

type Dict = Record<string, unknown>;

const FEATURE_DIR = __dirname;
const OUTSIDE_FILES = [
  join(FEATURE_DIR, "..", "..", "pages", "command-center-page.tsx"),
  join(FEATURE_DIR, "..", "session-kernel", "plugins", "builtin", "command-center-step-panel.tsx"),
  join(FEATURE_DIR, "..", "..", "app.tsx"),
];

function leafKeys(obj: unknown, prefix = ""): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(obj as Dict)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object") out.push(...leafKeys(value, full));
    else out.push(full);
  }
  return out.sort();
}

function dig(obj: unknown, key: string): unknown {
  return key.split(".").reduce<unknown>((cur, part) => (cur as Dict | undefined)?.[part], obj);
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "__fixtures__" || name.includes(".test.")) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.tsx?$/.test(name) && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

/** 源码里出现过的全部 commandCenter 文案键（t("…")、描述符的 *Key、标题键）。 */
function usedKeys(): Set<string> {
  const used = new Set<string>();
  const pattern = /["'`](commandCenter\.[A-Za-z0-9_.-]+)["'`]/g;
  for (const file of [...sourceFiles(FEATURE_DIR), ...OUTSIDE_FILES]) {
    const text = readFileSync(file, "utf-8");
    for (const match of text.matchAll(pattern)) used.add(match[1]);
  }
  return used;
}

/** 关键中文名逐字固定：自动化测试按这些名字找入口。 */
const REQUIRED_ZH: Record<string, string> = {
  "commandCenter.title": "任务指挥台",
  "commandCenter.sidebarTitle": "任务指挥台",
  "commandCenter.sessionWorkspace": "会话工作区",
  "commandCenter.newTask": "新建任务",
  "commandCenter.confirmAgain": "再点一次确认",
  "commandCenter.create.start": "开始任务",
  "commandCenter.create.goal": "要做成什么",
  "commandCenter.create.acceptance": "验收标准",
  "commandCenter.create.scope": "项目范围",
  "commandCenter.create.tier": "审批方式",
  "commandCenter.create.role.dispatcher": "分派者",
  "commandCenter.create.role.executor": "执行者",
  "commandCenter.detail.replan": "重新分派",
  "commandCenter.detail.cancelTask": "取消任务",
  "commandCenter.taskBar.board": "看板",
  "commandCenter.taskBar.chat": "会话",
  "commandCenter.artifacts.title": "产物",
  "commandCenter.artifacts.openFolder": "打开文件夹",
  "commandCenter.step.enterSession": "进入会话",
  "commandCenter.step.interrupt": "打断",
  "commandCenter.step.advance": "推进",
  "commandCenter.step.retry": "重试",
  "commandCenter.step.skip": "跳过",
  "commandCenter.attention.title": "需要你处理",
  "commandCenter.attention.request": "执行者询问",
  "commandCenter.attention.approve": "同意",
  "commandCenter.attention.deny": "不同意",
  "commandCenter.attention.answer": "答复",
  "commandCenter.stepSessionPanel.openBoard": "进入任务看板",
  "commandCenter.timeline.title": "动态",
  // v0.10.2 需求15：直接调整方案与「已暂缓」的入口（自动化按这些名字找）。
  "commandCenter.stepAdjust.append": "＋ 追加步骤",
  "commandCenter.stepAdjust.edit": "编辑",
  "commandCenter.stepAdjust.moveUp": "上移",
  "commandCenter.stepAdjust.moveDown": "下移",
  "commandCenter.stepAdjust.insertAfter": "在后面插入",
  "commandCenter.stepAdjust.remove": "删除",
  "commandCenter.stepAdjust.hold": "暂缓",
  "commandCenter.stepAdjust.release": "取消暂缓",
  // 任务状态
  "commandCenter.status.task.pending": "待分派",
  "commandCenter.status.task.dispatching": "分派中",
  "commandCenter.status.task.active": "进行中",
  "commandCenter.status.task.attention": "需要你处理",
  "commandCenter.status.task.done": "已完成",
  "commandCenter.status.task.cancelled": "已取消",
  // 步骤状态
  "commandCenter.status.step.queued": "排队中",
  "commandCenter.status.step.ready": "就绪",
  "commandCenter.status.step.running": "进行中",
  "commandCenter.status.step.completed": "已完成",
  "commandCenter.status.step.failed": "失败",
  "commandCenter.status.step.interrupted": "已打断",
  "commandCenter.status.step.blocked": "受阻",
  "commandCenter.status.step.skipped": "已跳过",
  "commandCenter.status.step.cancelled": "已取消",
  // v0.10.2 需求15 批次01：步骤的新状态「已暂缓」。
  "commandCenter.status.step.paused": "已暂缓",
  // 审批档 / 请求种类
  "commandCenter.tier.fullAuto": "全托管",
  "commandCenter.tier.smartReview": "智能审核",
  "commandCenter.tier.manualReview": "人工审核",
  "commandCenter.requestKind.approval": "工具确认",
  "commandCenter.requestKind.interaction": "提问",
};

const zhCc = (zh as Dict).commandCenter;
const enCc = (en as Dict).commandCenter;

describe("任务指挥台文案：zh / en 双覆盖", () => {
  it("commandCenter 命名空间的叶子键在 zh / en 完全一致", () => {
    expect(zhCc).toBeDefined();
    expect(enCc).toBeDefined();
    expect(leafKeys(zhCc)).toEqual(leafKeys(enCc));
    expect(leafKeys(zhCc).length).toBeGreaterThan(100);
  });

  it("源码里出现的每个 commandCenter 文案键，zh / en 都有非空翻译", () => {
    const used = usedKeys();
    expect(used.size).toBeGreaterThan(50);
    const missing: string[] = [];
    for (const key of used) {
      for (const [lang, dict] of [["zh", zh], ["en", en]] as const) {
        const value = dig(dict, key);
        if (typeof value !== "string" || value.trim() === "") missing.push(`${key} (${lang})`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("动态文案键（状态 / 档位 / 种类 / 建议）zh / en 都有", () => {
    const missing: string[] = [];
    for (const key of [...ALL_LABEL_KEYS, ...ALL_SUGGESTION_KEYS]) {
      for (const [lang, dict] of [["zh", zh], ["en", en]] as const) {
        const value = dig(dict, key);
        if (typeof value !== "string" || value.trim() === "") missing.push(`${key} (${lang})`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("文案里不出现内部代号（pi / RPC / orchestrator / lease / hub_invoke / dispatcher session）", () => {
    // lease 整词匹配：防的是步骤租约那个代号，不是英文「Please」里的字母（出方案改成一段的
    // firstMessage 文案是「Please set up this task.」开头，子串匹配会误伤）。
    const banned = [/\bpi\b/i, /\bRPC\b/, /orchestrator/i, /\blease\b/i, /hub_invoke/i, /dispatcher session/i];
    const offenders: string[] = [];
    for (const [lang, dict] of [["zh", zhCc], ["en", enCc]] as const) {
      for (const key of leafKeys(dict)) {
        const value = dig(dict, key);
        if (typeof value !== "string") continue;
        for (const rule of banned) {
          if (rule.test(value)) offenders.push(`${lang} ${key}: ${value}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("关键中文名逐字固定（页面标题、按钮、状态、档位）", () => {
    for (const [key, expected] of Object.entries(REQUIRED_ZH)) {
      expect(dig(zh, key), key).toBe(expected);
      expect(dig(en, key), `${key} (en)`).toEqual(expect.any(String));
    }
    // 全部都真的被源码用到（防：词表里有、界面用的是另一份）。
    const used = usedKeys();
    const unused = Object.keys(REQUIRED_ZH).filter(
      (key) => !used.has(key) && !ALL_LABEL_KEYS.includes(key) && !ALL_SUGGESTION_KEYS.includes(key),
    );
    expect(unused).toEqual([]);
  });

  it("文案片段与临时装载器已清除（并入主词表后不留第二份）", () => {
    expect(existsSync(join(FEATURE_DIR, "i18n.fragment.json"))).toBe(false);
    expect(existsSync(join(FEATURE_DIR, "i18n.fragment.en.json"))).toBe(false);
    expect(existsSync(join(FEATURE_DIR, "test-i18n.ts"))).toBe(false);
  });

  it("英文里带步骤数的四句话：数量是 1 的时候不写成复数（v0.10.1 需求1 A2-3，走查 UI-P1-7）", () => {
    const keys = ["commandCenter.batch.stepCount", "commandCenter.plan.summaryCount", "commandCenter.plan.summary", "commandCenter.batch.hintLive"];
    for (const key of keys) {
      const text = dig(en, key);
      expect(typeof text, key).toBe("string");
      const one = (text as string).replace(/\{\{count\}\}/g, "1").replace(/\{\{n\}\}/g, "1");
      // 「1 steps」「1 … are」这两种写法都不许出现
      expect(one, key).not.toMatch(/\b1 steps\b/);
      expect(one, key).not.toMatch(/\b1\b[^]*?\bare\b/);
    }
    // 中文不分单复数，这四句不动
    expect(dig(zh, "commandCenter.batch.stepCount")).toBe("{{count}} 步");
    expect(dig(zh, "commandCenter.plan.summaryCount")).toBe("共 {{n}} 步");
    expect(dig(zh, "commandCenter.plan.summary")).toBe("共 {{n}} 步，确认后才会开始执行");
    expect(dig(zh, "commandCenter.batch.hintLive")).toBe("当前批次还有 {{count}} 步没结束，安排下一批会先停下它们");
  });
});
