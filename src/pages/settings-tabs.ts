/**
 * 设置页（管理页）的分组表（v0.10.1 需求1 E-1）——哪些页归哪一组、各组叫什么、先后如何，只在这里定。
 *
 * 一级分组 + 组内页签。原来 13 个页签一个不少，只是重新归成五组；页签的 id 一个没改，
 * 所以别处跳进来的深链（openManagePage("plugins")、「前往配置」、标题栏的「外观」……）照旧落得对。
 * 新加的三页都在表里：「排版」（字号从主题向导迁出来，D-6；页面内容在 typography-page.tsx）、
 * 「窗口」（「关闭窗口时」从外观页底部提出来，和外观平级）、「快捷键」（E-4 的清单页）。
 *
 * 02 §八 写的是「归 6 组」，逐组列出来是五组（项目与插件 / 模型与渠道 / 指令与记忆 / 外观与排版 / 高级）——
 * 按列出来的五组落；分组数对不上这件事已代定（决策清单 E207）。
 */
import {
  Blocks,
  Brain,
  DatabaseBackup,
  FolderOpen,
  Keyboard,
  LayoutTemplate,
  Palette,
  ScrollText,
  Settings2,
  ShieldCheck,
  Sparkles,
  Type,
  Activity,
  AppWindow,
  Box,
  Rocket,
  type LucideIcon,
} from "lucide-react";
import type { AgentConfigSection, ManageTab } from "@/types";

export interface SettingsTabDef {
  id: ManageTab;
  icon: LucideIcon;
  labelKey: string;
  /** 词表里还没有这个词时显示什么。 */
  fallback: string;
}

export interface SettingsGroupDef {
  /** 分组的标识（自动化测试的锚点）。 */
  id: string;
  titleKey: string;
  titleFallback: string;
  tabs: readonly SettingsTabDef[];
}

export const SETTINGS_GROUPS: readonly SettingsGroupDef[] = [
  {
    id: "projects-plugins",
    titleKey: "manage.groupProjectsPlugins",
    titleFallback: "项目与插件",
    tabs: [
      { id: "projects", icon: FolderOpen, labelKey: "manage.menuProjects", fallback: "项目管理" },
      { id: "plugins", icon: Blocks, labelKey: "manage.menuPlugins", fallback: "插件中心" },
      // v0.9.8 需求5（合并版）：装备推荐设置（六开关 + 重置记忆）。
      { id: "recommend", icon: Sparkles, labelKey: "manage.menuRecommend", fallback: "插件推荐" },
      { id: "commands", icon: Rocket, labelKey: "manage.menuCommands", fallback: "快捷命令" },
    ],
  },
  {
    id: "models-channels",
    titleKey: "manage.groupModelsChannels",
    titleFallback: "模型与渠道",
    tabs: [
      { id: "agent-models", icon: Box, labelKey: "manage.menuModels", fallback: "模型设置" },
      { id: "agent-behavior", icon: ShieldCheck, labelKey: "manage.menuBehavior", fallback: "行为与权限" },
      { id: "agent-templates", icon: LayoutTemplate, labelKey: "manage.menuTemplates", fallback: "配置模版" },
      { id: "agent-backups", icon: DatabaseBackup, labelKey: "manage.menuBackups", fallback: "配置备份" },
    ],
  },
  {
    // v0.10.0 需求1：两个子页各自是独立页面，页面内直接编辑。原来叫「记忆与指令」，这次按 02 §八 改叫「指令与记忆」。
    id: "instructions-memory",
    titleKey: "manage.groupInstructionsMemory",
    titleFallback: "指令与记忆",
    tabs: [
      { id: "memory-instruction", icon: ScrollText, labelKey: "manage.menuMemoryInstruction", fallback: "个性化指令" },
      { id: "memory-evolve", icon: Brain, labelKey: "manage.menuMemoryEvolve", fallback: "记忆与进化" },
    ],
  },
  {
    id: "appearance-typography",
    titleKey: "manage.groupAppearanceTypography",
    titleFallback: "外观与排版",
    tabs: [
      { id: "appearance", icon: Palette, labelKey: "manage.menuAppearance", fallback: "外观" },
      // v0.10.1 需求1 D-6：字号迁出主题向导，单独一页。菜单名和这一页的标题是同一个词（都取 typography.title）
      { id: "typography", icon: Type, labelKey: "typography.title", fallback: "排版" },
      // v0.10.1 需求1 E-1：「关闭窗口时」提为和外观平级的一页。
      { id: "window", icon: AppWindow, labelKey: "manage.menuWindow", fallback: "窗口" },
    ],
  },
  {
    id: "advanced",
    titleKey: "manage.groupAdvanced",
    titleFallback: "高级",
    tabs: [
      { id: "agent-advanced", icon: Settings2, labelKey: "manage.menuAdvanced", fallback: "高级设置" },
      // 需求4 反馈裁决（2026-11-12）：环境检测页退役——入口改为「安装引导」
      //（重新打开引导页：引擎 / 环境就绪态查看 + 重装 / 补装 + 重走流程）。
      { id: "env", icon: Activity, labelKey: "manage.menuOnboarding", fallback: "安装引导" },
      // v0.10.1 需求1 E-4：快捷键清单（只列不改）。
      { id: "shortcuts", icon: Keyboard, labelKey: "manage.menuShortcuts", fallback: "快捷键" },
    ],
  },
];

/** 全部页签的 id，按菜单里的先后。 */
export const SETTINGS_TAB_IDS: readonly ManageTab[] = SETTINGS_GROUPS.flatMap((group) => group.tabs.map((tab) => tab.id));

/** 是不是这张表里的页签（深链带来的 id 认不出来时不去切页）。 */
export function isManageTab(value: unknown): value is ManageTab {
  return typeof value === "string" && (SETTINGS_TAB_IDS as readonly string[]).includes(value);
}

/** 智能体设置子页 tab → ConfigPage 的 configTab。 */
export const AGENT_TAB_SECTION: Partial<Record<ManageTab, AgentConfigSection>> = {
  "agent-models": "models",
  "agent-behavior": "behavior",
  "agent-templates": "templates",
  "agent-backups": "backups",
  "agent-advanced": "advanced",
};

/** 反查：AgentConfigSection → 侧边栏 tab id（v0.7.6 需求2：配置页内部跳转子页，如模型页 env 块「前往高级设置修改」）。 */
export const AGENT_SECTION_TAB: Partial<Record<AgentConfigSection, ManageTab>> = {
  models: "agent-models",
  behavior: "agent-behavior",
  templates: "agent-templates",
  backups: "agent-backups",
  advanced: "agent-advanced",
};
