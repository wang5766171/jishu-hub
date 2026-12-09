/**
 * 文案守卫（v0.10.0 需求1）：
 * 1. 页面赖以做自动化与无障碍访问的名字必须是约定好的那几个中文串（按钮 / 菜单项 /
 *    徽标标题 / 分组名 / 单选项）——改名会让 GUI 用例（MG-1…MG-15）与读屏器同时失效；
 * 2. memory 命名空间 zh / en 键集合一致、插值变量一致、没有空值；
 * 3. 用户可见文案里不出现内部代号。
 */
import { describe, expect, it } from "vitest";
import zh from "@/i18n/zh.json";
import en from "@/i18n/en.json";

type Dict = Record<string, Record<string, string>>;
const ZH = zh as unknown as Dict;
const EN = en as unknown as Dict;

/** 约定好的可访问名字（自动化用例与读屏器都靠它）。 */
const REQUIRED_ZH: Record<string, string> = {
  // 按钮
  "memory.save": "保存",
  "memory.delete": "删除",
  "memory.add": "添加",
  "memory.import": "导入",
  "memory.export": "导出",
  "memory.cleanup": "清理",
  "memory.history": "历史",
  "memory.rollback": "回滚",
  "memory.copy": "复制",
  "memory.addManually": "＋手动添加",
  "memory.remove": "移除",
  "memory.toProject": "转为项目记忆",
  "memory.backToSession": "返回会话",
  "memory.manageAll": "管理全部",
  // 右键菜单项
  "memory.pinSelection": "钉入对话记忆",
  "memory.pinMessage": "钉入整条消息",
  // 徽标标题
  "memory.badgeMemory": "记忆",
  "memory.badgePinned": "钉住内容",
  // 分组与菜单
  // 分组名：v0.10.1 需求1 E-1 改成「指令与记忆」（键也换了，原来是 manage.groupMemory「记忆与指令」）
  "manage.groupInstructionsMemory": "指令与记忆",
  "manage.menuMemoryInstruction": "个性化指令",
  "manage.menuMemoryEvolve": "记忆与进化",
  // 折叠区
  "memory.mechanism": "机制设置",
  "memory.injectLog": "注入记录",
  // 单选项
  "memory.modeFirstOnly": "仅首轮",
  "memory.modeThreshold": "首轮 + 达到阈值时补发",
  "memory.modeOverwrite": "覆盖",
  "memory.modeMerge": "合并",
  // 标题与副文案
  "memory.instructionTitle": "个性化指令",
  "memory.evolveTitle": "记忆与进化",
  "memory.pinnedTitle": "钉住内容",
  "memory.projectTitle": "项目记忆",
  "memory.switchHint": "关闭后 AI 不再遵守以下规则",
  "memory.thresholdTradeoff": "调小记忆更可靠、调大更省 token",
  "memory.waterPolicyFamily": "同族水位策略",
  "memory.waterUnavailable": "水位源不可用",
  // 轻提示与警告条
  "memory.noticePinned": "已钉入",
  "memory.noticeDuplicate": "已在钉住内容中",
  "memory.noticeTransient": "会话尚未就绪，稍后再试",
  "memory.overBudget": "钉住内容较多，会占用每次对话的可用篇幅",
  "memory.defaultFileName": "未命名.md",
};

function lookup(dict: Dict, key: string): string | undefined {
  const [ns, name] = key.split(".");
  return dict[ns]?.[name];
}

function variables(text: string): string[] {
  return [...text.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]).sort();
}

describe("记忆与指令体系文案", () => {
  it("约定的可访问名字逐字不变，且英文都有对应词条", () => {
    for (const [key, text] of Object.entries(REQUIRED_ZH)) {
      expect(lookup(ZH, key), key).toBe(text);
      const english = lookup(EN, key);
      expect(english, `${key} 缺英文`).toBeTruthy();
      expect(english).not.toMatch(/[\u3400-\u9fff]/);
    }
  });

  it("memory 命名空间 zh / en 键集合一致、插值变量一致、没有空值", () => {
    const zk = Object.keys(ZH.memory).sort();
    const ek = Object.keys(EN.memory).sort();
    expect(ek).toEqual(zk);
    expect(zk.length).toBeGreaterThan(150);
    for (const key of zk) {
      expect(ZH.memory[key], key).toBeTruthy();
      expect(EN.memory[key], key).toBeTruthy();
      expect(variables(EN.memory[key]), `${key} 插值变量不一致`).toEqual(variables(ZH.memory[key]));
    }
  });

  it("manage 的三个键在两种语言里都有", () => {
    for (const key of ["groupInstructionsMemory", "menuMemoryInstruction", "menuMemoryEvolve"]) {
      expect(ZH.manage[key], key).toBeTruthy();
      expect(EN.manage[key], key).toBeTruthy();
    }
  });

  it("用户可见文案不暴露内部代号，也不叙述内部过程", () => {
    const forbidden = /session-pinned|memo_|MEMO_|PIN_[A-Z]|inject_mode|first_only|overview\.md|instructions\.md|memory-settings|jishu-self|pi\b/i;
    for (const [key, text] of Object.entries(ZH.memory)) {
      expect(text, `${key}: ${text}`).not.toMatch(forbidden);
    }
    for (const [key, text] of Object.entries(EN.memory)) {
      expect(text, `${key}: ${text}`).not.toMatch(forbidden);
    }
  });
});
