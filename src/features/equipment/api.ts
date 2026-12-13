// v0.9.8 需求5（合并版）：装备推荐——类型与数据访问。
// 装备统一 ref 语法：curated:<id> / skillhub:<slug> / pi:<source>。
// 官方件档案真源 = curated.json（market_list_curated）；第三方件 = equipment.db
// equipment_tags 表（货架）；前端 catalog = 两者合并视图（现场交叉算已装态）。
// v0.10.1 需求5：新增项目画像（project_profiles）的读写与货架的「见过即入库」；
// 配置读不到时按「关」回退（默认关闭，可手动打开）。

import { invokeCommand } from "@/hooks/use-invoke";

/** equipment_tags 行（第三方件标签库）。 */
export interface EquipmentTagRow {
  ref: string;
  title: string;
  tags: string[];
  stars: number;
  stars_basis: string;
  source: string;
  installed_at: number | null;
  /** 一句话说明（见过即入库时记下的；没有说明的不进推荐）。 */
  description: string;
  /** 星级依据的原始数字（技能市场评分 / GitHub 星数 / 周下载量）。 */
  stars_note: string;
  /** 技能市场的总下载量；没取到、旧行是 null（不拿评分顶替）。 */
  downloads: number | null;
  /** downloads 的取值时间（毫秒时间戳）。 */
  downloads_at: number | null;
}

/** 任务画像（L2 产出；v0.10.1 起不再参与自动推荐，市场页的用法暂时保留）。 */
export interface TaskProfile {
  session_id: string;
  scene: string;
  keywords: string[];
  updated_at: number;
}

/** 来源台账行（反馈信号）。 */
export interface EquipOriginRow {
  ref: string;
  via: string;
  at: number;
}

/** 装备推荐配置（六键；默认值 hub.rs 单源）。 */
export interface EquipConfig {
  enabled: boolean;
  session_card: boolean;
  session_limit: number;
  input_bar: boolean;
  market_zone: boolean;
  third_party: boolean;
}

/** 读不到配置时的回退值：总开关关（v0.10.1 需求5 默认关闭），其余开——与后端
 *  的默认构造同一套（hub.rs EquipRecommendConfig::default）。 */
export const DEFAULT_EQUIP_CONFIG: Readonly<EquipConfig> = Object.freeze({
  enabled: false,
  session_card: true,
  session_limit: 1,
  input_bar: true,
  market_zone: true,
  third_party: true,
});

/** 安装链 meta（via=推荐链路来源；title=第三方件友好名；tags=agent 理由标签）。 */
export interface InstallMeta {
  via?: string;
  title?: string;
  tags?: string[];
}

/** 合并目录条目（catalog：官方 curated + 第三方标签库）。 */
export interface CatalogEntry {
  ref: string;
  title: string;
  tags: string[];
  stars: number;
  /** curated 件的 kind（组合件/pi 包/官方智能体…）；第三方件 undefined。 */
  kind?: string;
  description?: string;
  /** curated 件的场景归属（programming/office/…）。 */
  scenes?: string[];
  /** 第三方件的质量信号原始数字（评分 / 周下载 / star）。 */
  score?: number;
  /** 第三方件的星级依据代码与原始数字（口径小字用）。 */
  stars_basis?: string;
  stars_note?: string;
  /** 技能市场的总下载量（口径小字显示它；旧行是 null）。 */
  downloads?: number | null;
  /** downloads 的取值时间（毫秒时间戳）。 */
  downloads_at?: number | null;
}

/** 工作区场景分析结果（顶层文件标记零推理；无定论 null）。 */
export interface WorkspaceScene {
  scene: string;
  basis: string[];
}

/** 一条项目标签：标签 + 来源（file 文件识别 / agent 智能体 / manual 手工）+ 时间。 */
export interface ProjectTag {
  tag: string;
  source: string;
  at: number;
}

/** 一个项目的画像（v0.10.1 需求5）。 */
export interface ProjectProfile {
  /** 项目键（规范化后的绝对路径）。 */
  project_path: string;
  /** 给人看的项目路径。 */
  display_path: string;
  tags: ProjectTag[];
  /** 用户手工删掉的标签（不再当作依据；能在这里再加回来）。 */
  removed: string[];
  updated_at: number;
}

/** 清单里的一行（管理页选项目用）。 */
export interface ProjectProfileListItem {
  project_path: string;
  display_path: string;
  tags: ProjectTag[];
  updated_at: number;
}

// ── 命令封装（薄层：失败回空/默认，不炸调用方） ──

export async function fetchEquipmentTags(): Promise<EquipmentTagRow[]> {
  try {
    const rows = await invokeCommand<EquipmentTagRow[]>("equipment_tags_list");
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

/** 见过即入库：市场里打开一件第三方件的详情时调用（写入或更新货架行）。 */
export async function noteSeen(entry: {
  ref: string;
  title?: string;
  tags?: string[];
  stars?: number;
  starsBasis?: string;
  starsNote?: string;
  description?: string;
  /** 技能市场的总下载量（取不到就不传）。 */
  downloads?: number;
}): Promise<void> {
  try {
    await invokeCommand("equip_note_seen", {
      ref: entry.ref,
      title: entry.title ?? null,
      tags: entry.tags ?? null,
      stars: entry.stars ?? null,
      starsBasis: entry.starsBasis ?? null,
      starsNote: entry.starsNote ?? null,
      description: entry.description ?? null,
      downloads: entry.downloads ?? null,
    });
  } catch {
    // 货架是旁路资产——失败静默（下次事件再补）。
  }
}

export async function fetchLatestProfile(): Promise<TaskProfile | null> {
  try {
    return (await invokeCommand<TaskProfile | null>("task_profile_latest")) ?? null;
  } catch {
    return null;
  }
}

export async function saveProfile(sessionId: string, scene: string, keywords: string[]): Promise<void> {
  try {
    await invokeCommand("task_profile_upsert", { sessionId, scene, keywords });
  } catch {
    // 画像落盘失败静默——推荐卡仍可渲染。
  }
}

export async function fetchRecommended(sessionId: string): Promise<string[]> {
  try {
    const rows = await invokeCommand<string[]>("equip_recommended_list", { sessionId });
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

export async function fetchRecommendedCount(sessionId: string): Promise<number> {
  try {
    return (await invokeCommand<number>("equip_recommended_count", { sessionId })) ?? 0;
  } catch {
    return 0;
  }
}

export async function recordRecommended(sessionId: string, refs: string[]): Promise<void> {
  try {
    await invokeCommand("equip_recommended_add", { sessionId, refs });
  } catch {
    // 已推记忆失败静默（限次/防重是体验闸，非数据闸）。
  }
}

export async function fetchOrigins(): Promise<EquipOriginRow[]> {
  try {
    const rows = await invokeCommand<EquipOriginRow[]>("equip_origins_list");
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

/** 读不到配置（后端没回、回的形状不对、命令报错）一律按「关」回退。 */
export async function fetchEquipConfig(): Promise<EquipConfig> {
  try {
    const config = await invokeCommand<Partial<EquipConfig> | null>("equip_config_get");
    if (!config || typeof config !== "object") return { ...DEFAULT_EQUIP_CONFIG };
    return {
      enabled: config.enabled === true,
      session_card: config.session_card !== false,
      input_bar: config.input_bar !== false,
      market_zone: config.market_zone !== false,
      third_party: config.third_party !== false,
      session_limit:
        typeof config.session_limit === "number" && config.session_limit > 0
          ? config.session_limit
          : DEFAULT_EQUIP_CONFIG.session_limit,
    };
  } catch {
    return { ...DEFAULT_EQUIP_CONFIG };
  }
}

export async function setEquipConfig(patch: Partial<EquipConfig>): Promise<void> {
  await invokeCommand("equip_config_set", {
    enabled: patch.enabled ?? null,
    sessionCard: patch.session_card ?? null,
    sessionLimit: patch.session_limit ?? null,
    inputBar: patch.input_bar ?? null,
    marketZone: patch.market_zone ?? null,
    thirdParty: patch.third_party ?? null,
  });
}

/** 工作区场景分析（v0.10.1 起只服务市场页的回落，不再进建议条）。 */
export async function fetchWorkspaceScene(projectPath: string): Promise<WorkspaceScene | null> {
  try {
    return (await invokeCommand<WorkspaceScene | null>("workspace_scene", { projectPath })) ?? null;
  } catch {
    return null;
  }
}

// ── 项目画像（v0.10.1 需求5） ──

/** 读一个项目的画像：后端先按文件重算一遍，再返回合并后的标签。读不到 → null。 */
export async function fetchProjectProfile(projectPath: string): Promise<ProjectProfile | null> {
  try {
    return (await invokeCommand<ProjectProfile>("project_profile_get", { projectPath })) ?? null;
  } catch {
    return null;
  }
}

/** 存着的画像清单（有过标签的项目）。 */
export async function fetchProjectProfiles(): Promise<ProjectProfileListItem[]> {
  try {
    const rows = await invokeCommand<ProjectProfileListItem[]>("project_profile_list");
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

/** 用户给项目加一个标签；返回合并后的画像。抛错 = 没加上（原因可直接显示）。 */
export async function addProjectTag(projectPath: string, tag: string): Promise<ProjectProfile> {
  return invokeCommand<ProjectProfile>("project_profile_add_tag", { projectPath, tag });
}

/** 用户删一个项目的标签；返回合并后的画像。 */
export async function removeProjectTag(projectPath: string, tag: string): Promise<ProjectProfile> {
  return invokeCommand<ProjectProfile>("project_profile_remove_tag", { projectPath, tag });
}
