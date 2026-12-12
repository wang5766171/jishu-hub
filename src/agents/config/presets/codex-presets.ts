// v0.7.5 需求7：codex 中转服务商预设注册表（中转模版补填弹窗数据源，
// 与 claude 的 claude-presets.ts 同层——「预设是前端注册表」的既定模式）。
//
// 端点依据（2026-08-18 官方文档核对）：
// - DeepSeek：官方原生支持 Responses API（api-docs.deepseek.com「接入 Codex」）
// - 智谱：GLM Coding Plan 官方 Codex 接入文档
//   （docs.bigmodel.cn/cn/coding-plan/tool/codex，base_url=/api/v1）
// - 自定义：任意 Responses 兼容端点（Chat Completions 兼容 ≠ Responses 兼容）

import { useEffect, useSyncExternalStore } from "react";
import { invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";

export interface CodexProxyPreset {
  id: string;
  /** i18n key（复用 config.preset.*.name 文案体系） */
  labelKey: string;
  /** Responses/Chat 端点（custom 为空 = 手填） */
  baseUrl: string;
  /** 默认模型（custom 为空 = 手填） */
  model: string;
  /** 渠道可用模型候选（v0.7.6 需求2：模型下拉按渠道预置） */
  models: string[];
  /** 密钥环境变量名（写入 model_providers.<id>.env_key） */
  envKey: string;
  /** codex wire_api：responses（OpenAI Responses）或 chat（chat
   *  completions 兼容端点，如百炼/KIMI；v0.7.6 需求3）。默认 responses。 */
  wireApi?: "chat" | "responses";
  /** 「获取密钥」官方外链（v0.7.6 需求3） */
  apiKeyUrl?: string;
}

export const CODEX_PROXY_PRESETS: CodexProxyPreset[] = [
  {
    id: "zhipu",
    labelKey: "config.preset.zhipu.name",
    baseUrl: "https://open.bigmodel.cn/api/v1",
    model: "glm-5.3",
    models: ["glm-5.3", "glm-5.2", "glm-5.2[1m]"],
    envKey: "ZHIPU_API_KEY",
    apiKeyUrl: "https://open.bigmodel.cn/usercenter/apikeys",
  },
  {
    // v0.7.6 需求3：百炼 Token Plan（个人版/团队版）订阅专用 Responses
    // 端点（help.aliyun.com/zh/model-studio/codex，2026-08-20 核对）——新版
    // codex 走 wire_api="responses"；密钥为 Token Plan 专属，与按量计费
    // 互不相通。Coding Plan 的 chat 端点已被新版 codex 废弃，不预置。
    id: "dashscope",
    labelKey: "config.preset.dashscope.name",
    baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    model: "qwen3.8-max",
    models: ["qwen3.8-max", "qwen3.7-plus", "qwen3.7-max"],
    envKey: "DASHSCOPE_API_KEY",
    apiKeyUrl: "https://bailian.console.aliyun.com/?apiKey=1",
  },
  {
    // v0.7.6 需求3：KIMI OpenAI 兼容端点（chat completions → wire_api=chat）。
    id: "moonshot",
    labelKey: "config.preset.moonshot.name",
    baseUrl: "https://api.moonshot.cn/v1",
    model: "kimi-k2-0905-preview",
    models: ["kimi-k2-0905-preview", "kimi-k2-turbo-preview"],
    envKey: "MOONSHOT_API_KEY",
    wireApi: "chat",
    apiKeyUrl: "https://platform.moonshot.cn/console/api-keys",
  },
  {
    id: "deepseek",
    labelKey: "config.preset.deepseek.name",
    baseUrl: "https://api.deepseek.com/",
    model: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
    envKey: "DEEPSEEK_API_KEY",
    apiKeyUrl: "https://platform.deepseek.com/api_keys",
  },
  {
    id: "custom",
    labelKey: "config.preset.custom.name",
    baseUrl: "",
    model: "",
    models: [],
    envKey: "CUSTOM_API_KEY",
  },
];

// ── 自定义模型记忆（v0.10.1：localStorage → 后端 channel_custom_models 库：
//    用户实质数据落 Hub 的 SQLite，浏览器本地存储只作显示层缓存）──
// agentId 固定 "codex"，channelKey = 渠道 id（"direct" = 直连态）。模型 ID 不落
// codex 原生配置——列表是纯前端候选补充，避免污染 config.toml；渠道切换后
// 各自记忆互不串扰。小仓库模式（同 command-expand-state.ts）：内存一份
// Map<渠道id, 清单> + 订阅；组件经 useCodexCustomModels 订阅——先按空列表
// 画、读到以后重画；增删即时改内存再异步整组落库，后端不可用时降级为空
// 列表、不抛到界面。

/** channel_custom_models 库的条目形状（条目至少有 id；set 是整组覆盖）。 */
interface CustomModelEntry {
  id: string;
}

const CODEX_AGENT_ID = "codex";
const EMPTY_MODELS: string[] = [];

/** 内存仓库：渠道 id → 模型 id 清单（渠道首查后端填充；增删即时生效）。 */
const customModels = new Map<string, string[]>();
/** 在途的渠道首查（防重复发读命令）。 */
const loadingChannels = new Set<string>();
/** 每渠道的本地写版本：首查在途时发生过本地写（增删/搬迁写入），读到的
 *  旧快照就不作数——内存与后端都已是更新的真相。 */
const localRev = new Map<string, number>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* 单个监听者异常不扩散 */
    }
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 后端返回的条目数组 → 模型 id 清单（非对象/无 id 的条目丢弃）。 */
function toIds(entries: unknown): string[] {
  if (!Array.isArray(entries)) return [];
  return entries
    .map((e) => (typeof e === "object" && e !== null ? (e as CustomModelEntry).id : ""))
    .filter((id) => id.length > 0);
}

/** 改内存并通知订阅者（每次本地写推进该渠道的版本号）。 */
function applyLocalList(providerId: string, ids: string[]): void {
  customModels.set(providerId, ids);
  localRev.set(providerId, (localRev.get(providerId) ?? 0) + 1);
  emit();
}

/** 首次用到某渠道时拉一次后端清单；读失败不记缓存（快照持续按空列表
 *  降级），下次挂载重试。 */
function ensureChannelLoaded(providerId: string): void {
  if (!providerId || customModels.has(providerId) || loadingChannels.has(providerId)) return;
  void migrateLegacyCustomModels();
  loadingChannels.add(providerId);
  const revAtLoad = localRev.get(providerId) ?? 0;
  invokeCommand<CustomModelEntry[] | null>("channel_custom_models_get", {
    agentId: CODEX_AGENT_ID,
    channelKey: providerId,
  })
    .then((entries) => {
      loadingChannels.delete(providerId);
      // 在途期间发生过本地写：这份按发出时刻算的旧快照丢弃（null 也不把
      // 内存覆盖成空——本地写入可能就是首查还没追上的那批）。
      if ((localRev.get(providerId) ?? 0) !== revAtLoad) return;
      if (entries !== null) customModels.set(providerId, toIds(entries));
      else customModels.set(providerId, []);
      emit();
    })
    .catch(() => {
      // 后端不可用：降级为空列表、不抛到界面；不记缓存，下次挂载重试。
      loadingChannels.delete(providerId);
    });
}

// ── 一次性搬迁：老版本把清单存在 localStorage 的 jishu-hub:codex-custom-models
//    （{ 渠道id → 模型id数组 }）。模块第一次被用到时搬一次：后端没有记录
//    （get 返回 null）的渠道才写入；全部处理完才删掉这个键；任何一步失败
//    就留着键，下次启动（模块重新加载）再试。搬完之后这个键不再读写。

const LEGACY_STORAGE_KEY = "jishu-hub:codex-custom-models";

let legacyMigration: Promise<void> | null = null;

/** 解析老键的内容（缺键/坏 JSON/形状不对都按「没有老数据」处理）。 */
function parseLegacyMap(raw: string | null): Record<string, string[]> {
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed as Record<string, unknown>)
      .filter(([, v]) => Array.isArray(v))
      .map(([k, v]) => [k, (v as unknown[]).filter((m): m is string => typeof m === "string")]),
  );
}

function migrateLegacyCustomModels(): Promise<void> {
  if (legacyMigration) return legacyMigration;
  legacyMigration = (async () => {
    let legacy: Record<string, string[]>;
    try {
      legacy = parseLegacyMap(localStorage.getItem(LEGACY_STORAGE_KEY));
    } catch {
      return; // localStorage 不可用（隐私模式等）：没有老数据可搬
    }
    for (const [channelKey, ids] of Object.entries(legacy)) {
      const existing = await invokeCommand<CustomModelEntry[] | null>(
        "channel_custom_models_get",
        { agentId: CODEX_AGENT_ID, channelKey },
      );
      if (existing !== null) continue; // 后端已有记录：不覆盖
      await invokeCommand("channel_custom_models_set", {
        agentId: CODEX_AGENT_ID,
        channelKey,
        models: ids.map((id) => ({ id })),
      });
      applyLocalList(channelKey, [...ids]);
    }
    localStorage.removeItem(LEGACY_STORAGE_KEY); // 全部处理完才删键
  })().catch(() => {
    // 中途失败：留着键下次再试（同会话里再次触发也重试）。
    legacyMigration = null;
  });
  return legacyMigration;
}

/** 渠道的自定义模型清单（先按空列表画、读到以后重画；后端不可用降级为空）。 */
export function useCodexCustomModels(providerId: string): string[] {
  useEffect(() => {
    ensureChannelLoaded(providerId);
  }, [providerId]);
  return useSyncExternalStore(
    subscribe,
    () => customModels.get(providerId) ?? EMPTY_MODELS,
    () => EMPTY_MODELS,
  );
}

/** 追加渠道自定义模型（去重、保持插入序；即时生效再异步落库，失败只记日志）。 */
export function rememberCodexCustomModel(providerId: string, model: string): void {
  const id = model.trim();
  if (!providerId || !id) return;
  const list = customModels.get(providerId) ?? EMPTY_MODELS;
  if (list.includes(id)) return;
  persistCustomModels(providerId, [...list, id]);
}

/** 删除渠道自定义模型（v0.7.6 需求3 迭代六：渠道模型列表的删除入口）。 */
export function removeCodexCustomModel(providerId: string, model: string): void {
  if (!providerId) return;
  const list = customModels.get(providerId);
  if (!list?.includes(model)) return;
  persistCustomModels(providerId, list.filter((m) => m !== model));
}

/** 整组落库（set 是覆盖语义，条目至少带 id）；失败不回滚内存、不抛到界面。 */
function persistCustomModels(providerId: string, ids: string[]): void {
  applyLocalList(providerId, ids);
  void invokeCommand("channel_custom_models_set", {
    agentId: CODEX_AGENT_ID,
    channelKey: providerId,
    models: ids.map((id) => ({ id })),
  }).catch((e) => devLog("ipc", "channel_custom_models_set failed:", e));
}

/** 测试用：清空内存仓库与搬迁状态（不碰 localStorage——由用例自管）。 */
export function resetCodexCustomModelsForTest(): void {
  customModels.clear();
  loadingChannels.clear();
  localRev.clear();
  legacyMigration = null;
  emit();
}
