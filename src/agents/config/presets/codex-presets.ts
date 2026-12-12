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
// agentId 固定 "codex"，channelKey = `codex:<渠道id>`（"codex:direct" = 直连态）
// ——与渠道面板「手动模型」（ThirdPartyChannelPanel，键由 codex-providers.tsx
// 经 codexChannelStorageKey 构造）共用同一个键：下拉加的模型渠道面板看得到，
// 反之亦然。面板写的是完整 PiModelEntry，下拉这边增删一律「读后端当前清单 →
// 只动目标那一条 → 整组写回」，面板逐条配的字段不丢；同一渠道的读—改—写
// （增、删、首查旧键合并、一次性搬迁）过每渠道队列串行——交错会用旧清单盖掉
// 刚写进去的。老版本下拉记忆存在裸渠道 id 键下，渠道对账时一次性并进新键再
// 清掉（见 syncChannelCustomModels）。模型 ID 不落 codex 原生配置——列表是
// 纯前端候选补充，避免污染 config.toml；渠道切换后各自记忆互不串扰。小仓库
// 模式（同 command-expand-state.ts）：内存一份 Map<渠道id, 清单> + 订阅；组件
// 经 useCodexCustomModels 订阅——先画内存缓存（没有就空列表），挂载时后台对
// 一次账、读到新的重画；增删乐观改内存，写完按版本号拿后端真相校准，读/写
// 失败按版本号回滚并记 devLog，后端不可用时降级、不抛到界面。

/** channel_custom_models 库的条目形状（条目至少有 id；set 是整组覆盖）。
 *  渠道面板写的是完整 PiModelEntry（name/baseUrl/cost 等用户逐条配的），这里
 *  按不透明条目透传——不 import 面板的类型、不解释字段，只保证读出来是什么
 *  样、写回去还是什么样。 */
type CustomModelEntry = { id: string } & Record<string, unknown>;

const CODEX_AGENT_ID = "codex";
const EMPTY_MODELS: string[] = [];

/** 渠道 id → channel_custom_models 的存储键（`codex:<渠道id>`）。与渠道面板
 *  「手动模型」的键同源——两边共用一份清单，键格式只在这里定义一份。 */
export function codexChannelStorageKey(providerId: string): string {
  return `${CODEX_AGENT_ID}:${providerId}`;
}

/** 内存仓库：渠道 id → 模型 id 清单（渠道对账后端填充；增删即时生效）。 */
const customModels = new Map<string, string[]>();
/** 在途的渠道对账（防重复发读命令）。 */
const loadingChannels = new Set<string>();
/** 每渠道的本地写版本：读写在途时发生过更新的本地写（增删/搬迁写入），按
 *  旧时刻算的校准/回滚就不作数——内存与后端都已是更新的真相。 */
const localRev = new Map<string, number>();
/** 每渠道的写队列：所有往共用键的「读—改—写」（增、删、首查旧键合并、一次
 *  性搬迁）串行过队——两次任务交错，后一次会用读到的旧清单盖掉前一次刚写
 *  进去的。 */
const channelTasks = new Map<string, Promise<unknown>>();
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

/** 每渠道写队列的入队：前一个任务落定（成败都算）才跑下一个。 */
function enqueueChannelTask(providerId: string, task: () => Promise<void>): void {
  const prev = channelTasks.get(providerId) ?? Promise.resolve();
  channelTasks.set(providerId, prev.then(task, task).catch(() => {}));
}

/** 组件挂载用到某渠道时对一次账：先照旧画内存缓存的清单，后台读后端校准
 *  （读到新的重画）；在途的对账用 loadingChannels 去重，不重复发读。渠道
 *  面板那边后来增删过的模型，下拉不用重启就跟着变。 */
function ensureChannelLoaded(providerId: string): void {
  if (!providerId || loadingChannels.has(providerId)) return;
  loadingChannels.add(providerId);
  // 先等一次性搬迁（localStorage → 新键）收尾再对账：两者都写新键，交错时
  // 搬迁刚写的清单会被对账的旧快照盖掉、或搬迁把对账已并好的新键当「无记录」。
  void migrateLegacyCustomModels().then(() =>
    enqueueChannelTask(providerId, () => syncChannelCustomModels(providerId)),
  );
}

/** 渠道对账（写队列任务）：读新键（codex:<id>，与渠道面板共用）校准内存；
 *  老版本下拉记忆存在裸渠道 id 旧键下——旧键有数据就并进新键（新键条目在
 *  前、原样保留，旧键按 id 去重追加），再把旧键清成空数组（后端无删除命令，
 *  空记录 = 清掉）。新旧两键都在任务里现读，不用排队之前的旧快照去写。合并
 *  写与最终校准按版本号守卫：对账在途发生过本地写就放弃——写了会用旧快照
 *  盖掉用户刚落库的数据。读失败内存保持原样（首查继续按空列表降级），记一
 *  条 devLog、不抛到界面，下次挂载重试。 */
async function syncChannelCustomModels(providerId: string): Promise<void> {
  const revAtSync = localRev.get(providerId) ?? 0;
  try {
    const entries = await invokeCommand<CustomModelEntry[] | null>("channel_custom_models_get", {
      agentId: CODEX_AGENT_ID,
      channelKey: codexChannelStorageKey(providerId),
    });
    const legacyEntries = await invokeCommand<CustomModelEntry[] | null>(
      "channel_custom_models_get",
      { agentId: CODEX_AGENT_ID, channelKey: providerId },
    );
    let ids = toIds(entries);
    if (toIds(legacyEntries).length > 0 && (localRev.get(providerId) ?? 0) === revAtSync) {
      const base = Array.isArray(entries) ? entries : [];
      const baseIds = new Set(toIds(base));
      const merged = [
        ...base,
        ...(Array.isArray(legacyEntries) ? legacyEntries : []).filter(
          (e) => typeof e === "object" && e !== null && !baseIds.has((e as CustomModelEntry).id),
        ),
      ];
      ids = toIds(merged);
      // 先写新键再清旧键：清旧键失败时下次挂载重并，结果不变（按 id 去重）。
      await invokeCommand("channel_custom_models_set", {
        agentId: CODEX_AGENT_ID,
        channelKey: codexChannelStorageKey(providerId),
        models: merged,
      });
      await invokeCommand("channel_custom_models_set", {
        agentId: CODEX_AGENT_ID,
        channelKey: providerId,
        models: [],
      });
    }
    // 对账在途发生过本地写：这份按发出时刻算的旧快照丢弃（null 也不把内存
    // 覆盖成空——本地写入可能就是对账还没追上的那批）。
    if ((localRev.get(providerId) ?? 0) !== revAtSync) return;
    customModels.set(providerId, ids);
    emit();
  } catch (e) {
    devLog("ipc", "channel_custom_models_get failed:", e);
  } finally {
    loadingChannels.delete(providerId);
  }
}

/** 增删落库（写队列任务）：读共用键当前清单 → apply 只动目标那一条（其余
 *  条目连同字段原样保留）→ 整组写回；apply 返回 null = 后端清单已就位（删时
 *  没这个 id / 加时已有这个 id），不发写命令。成功按版本号把内存校准到写后
 *  的后端真相；读或写失败按版本号把内存退回这次改动之前的清单（prevIds），
 *  记一条 devLog、不抛到界面。 */
async function rewriteChannelCustomModels(
  providerId: string,
  prevIds: string[],
  revAtChange: number,
  apply: (entries: CustomModelEntry[]) => CustomModelEntry[] | null,
): Promise<void> {
  const channelKey = codexChannelStorageKey(providerId);
  try {
    const entries = await invokeCommand<CustomModelEntry[] | null>("channel_custom_models_get", {
      agentId: CODEX_AGENT_ID,
      channelKey,
    });
    const current = Array.isArray(entries) ? entries : [];
    const next = apply(current);
    if (next !== null) {
      await invokeCommand("channel_custom_models_set", {
        agentId: CODEX_AGENT_ID,
        channelKey,
        models: next,
      });
    }
    // 在途期间又有本地写：校准让位给那次写自己的任务。
    if ((localRev.get(providerId) ?? 0) !== revAtChange) return;
    customModels.set(providerId, toIds(next ?? current));
    emit();
  } catch (e) {
    devLog("ipc", "channel_custom_models rewrite failed:", e);
    if ((localRev.get(providerId) ?? 0) !== revAtChange) return;
    customModels.set(providerId, prevIds);
    emit();
  }
}

// ── 一次性搬迁：老版本把清单存在 localStorage 的 jishu-hub:codex-custom-models
//    （{ 渠道id → 模型id数组 }）。模块第一次被用到时搬一次：新键（codex:<id>，
//    面板/下拉共用）没有记录（get 返回 null）的渠道才写入，直接落新键；全部
//    处理完才删掉这个键；任何一步失败就留着键，下次启动（模块重新加载）再试。
//    搬完之后这个键不再读写。裸渠道 id 旧键里的数据不走这里——由
//    syncChannelCustomModels 在渠道对账时合并。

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
        { agentId: CODEX_AGENT_ID, channelKey: codexChannelStorageKey(channelKey) },
      );
      if (existing !== null) continue; // 新键已有记录（面板/下拉已写过）：不覆盖
      await invokeCommand("channel_custom_models_set", {
        agentId: CODEX_AGENT_ID,
        channelKey: codexChannelStorageKey(channelKey),
        models: ids.map((id) => ({ id })),
      });
      // 该渠道内存里已有清单（乐观写入抢在搬迁前）就不覆盖——覆盖会把乐观
      // 条目从界面上抹掉，后端这份搬迁结果由在途的读—改—写任务对齐。
      if (!customModels.has(channelKey)) applyLocalList(channelKey, [...ids]);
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

/** 追加渠道自定义模型（去重、保持插入序）：乐观改内存，再入队「读—改—写」
 *  ——后端清单里已有这个 id 就不发写命令（面板先配的字段原样保留），没有就
 *  把新条目追加在最后，其余条目原样。任务里先等一次性搬迁收尾（搬迁也写新
 *  键），版本号在动作时刻取样：排队在途又发生新的本地写，这次任务的校准/
 *  回滚让位给那次。 */
export function rememberCodexCustomModel(providerId: string, model: string): void {
  const id = model.trim();
  if (!providerId || !id) return;
  const list = customModels.get(providerId) ?? EMPTY_MODELS;
  if (list.includes(id)) return;
  applyLocalList(providerId, [...list, id]);
  const revAtChange = localRev.get(providerId) ?? 0;
  enqueueChannelTask(providerId, async () => {
    await migrateLegacyCustomModels();
    await rewriteChannelCustomModels(providerId, list, revAtChange, (entries) =>
      entries.some((e) => e.id === id) ? null : [...entries, { id }],
    );
  });
}

/** 删除渠道自定义模型（v0.7.6 需求3 迭代六：渠道模型列表的删除入口）：乐观
 *  改内存，再入队「读—改—写」——后端清单里没有这个 id 就不发写命令，有就
 *  只滤掉那一条，其余条目连同字段原样。 */
export function removeCodexCustomModel(providerId: string, model: string): void {
  if (!providerId) return;
  const list = customModels.get(providerId);
  if (!list?.includes(model)) return;
  applyLocalList(providerId, list.filter((m) => m !== model));
  const revAtChange = localRev.get(providerId) ?? 0;
  enqueueChannelTask(providerId, async () => {
    await migrateLegacyCustomModels();
    await rewriteChannelCustomModels(providerId, list, revAtChange, (entries) =>
      entries.some((e) => e.id === model) ? entries.filter((e) => e.id !== model) : null,
    );
  });
}

/** 测试用：清空内存仓库与搬迁状态（不碰 localStorage——由用例自管）。 */
export function resetCodexCustomModelsForTest(): void {
  customModels.clear();
  loadingChannels.clear();
  localRev.clear();
  channelTasks.clear();
  legacyMigration = null;
  emit();
}
