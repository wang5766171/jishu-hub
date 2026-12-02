/**
 * 会话页重新挂载时的「回合对账」判定（v0.8.0 需求7 起有；v0.10.0 流式消息消失修复（原「需求4」） 抽成纯函数并
 * 改了口径——公司实测反馈「流式输出阶段用户消息消失」的入口之一）。
 *
 * 为什么要有：会话页卸载期间（人去了管理页或任务指挥台）结束的回合收不到 turn_complete，
 * streamStore 会永远停在 isStreaming（气泡冻结、列表动效常转）。所以重新挂载时逐个对话
 * 问后端「这个回合还在跑吗」，不在的就丢掉流式状态。
 *
 * 口径按**对话的身份**判，不按单个键。同一个对话在生命周期里会换 id（临时键 → 真实
 * 会话号），流式状态可能落在其中任意一个键下。此前是拿到哪个键就对哪个键问、哪个键答
 * 「不在」就删整条流——进程被回收后重拉，进程表里只剩真实会话号，对临时键问就得到
 * 「不在」，于是回合明明还在跑，流却被删了：输入框发送时记的用户消息草稿随之消失，
 * 要刷新才回来。现在：这个对话的全部身份键都问一遍，只要有一个还在跑就不动它；
 * 全都不在才删。
 */
export interface ReconcileStreamingOptions {
  /** 此刻还在流式的键（`streamStore.getStreamingIds()`：键与别名混在一起）。 */
  streamingIds: readonly string[];
  /** 一个对话的全部身份键；第一个是流式状态所在的那个键（`streamStore.identityKeys`）。 */
  identityKeysOf: (id: string) => string[];
  /** 问后端：这个键的回合还在跑吗。 */
  turnActive: (id: string) => Promise<boolean>;
  /** 这个对话确实没有回合在跑了。参数是流式状态所在的那个键。 */
  onIdle: (key: string) => void;
}

export async function reconcileStreamingSessions(options: ReconcileStreamingOptions): Promise<void> {
  const canonicals = new Set<string>();
  for (const id of options.streamingIds) {
    canonicals.add(options.identityKeysOf(id)[0] ?? id);
  }
  await Promise.all([...canonicals].map(async (key) => {
    // 查询失败（后端未就绪等）按「还在跑」处理：宁可有重复渲染，也不中断仍在进行的直播。
    const actives = await Promise.all(
      [...new Set(options.identityKeysOf(key))].map((id) =>
        options.turnActive(id).catch(() => true),
      ),
    );
    if (!actives.some(Boolean)) options.onIdle(key);
  }));
}
