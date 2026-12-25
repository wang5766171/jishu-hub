/**
 * 插件中心里四条页签级提示（v0.10.1 需求1 B4-2：从 PluginsPage 拆出来，只搬位置、不改行为）。
 * 三条「读不到」：插件清单读不到 / 已装扩展清单读不到 / 技能台账读不到——提示归提示、卡片归卡片，都带一个「重试」。
 * 一条「还没读到」（D9 丙，2026-12-08 加的）：已装扩展清单进页面后头一两秒还没读回来，不带「重试」。
 * 原来是组件里的两个闭包；它们要用到的翻译函数和「重试」触发的重读从这里显式传进去（deps）。
 */
import { Button } from "@/components/ui/button";
import { SkeletonCards } from "@/components/ui/skeleton-blocks";

/** 提示要用的：翻译函数和「重试」按钮触发的重读（「还没读到」那条只用翻译函数）。 */
export interface TabNoticeDeps {
  tr: (key: string, fallback: string) => string;
  refresh: () => Promise<void>;
}

/** 「读不到」那条提示的壳：一行字 + 一颗「重试」。 */
function UnreadableNotice({
  marker,
  text,
  retryLabel,
  onRetry,
}: {
  marker: string;
  text: string;
  retryLabel: string;
  onRetry: () => void;
}) {
  return (
    <div
      role="alert"
      {...{ [marker]: "" }}
      className="col-span-full flex flex-wrap items-center justify-center gap-2 py-4 text-sm text-muted-foreground"
    >
      <span>{text}</span>
      <Button variant="outline" size="sm" className="h-(--control-h-sm) px-2.5 text-xs" onClick={onRetry}>
        {retryLabel}
      </Button>
    </div>
  );
}

/** 插件清单（plugin_list）读不到的提示（v0.10.1 评审 P2-1）。修前失败只打日志：卡片区一直写「正在读取插件清单…」，
 *  只有顶上的「重新加载」能救。和已装扩展清单那条是同一个做法：说出来、给重试；页签计数照旧是「–」。 */
export function renderPluginListUnreadable(deps: TabNoticeDeps) {
  const { tr, refresh } = deps;
  return (
    <UnreadableNotice
      marker="data-plugin-list-unreadable"
      text={tr("plugins.listUnreadable", "插件清单读取失败")}
      retryLabel={tr("plugins.extListRetry", "重试")}
      onRetry={() => void refresh()}
    />
  );
}

/** 已装扩展清单读不到的提示——页签级，独立于清单长度（二轮评审 P2-1）。
 *  修前写在 renderExtCards 里：第一次加载就失败时清单是空的，那个函数根本
 *  不被调用，页签落「暂无插件」；之前读到过时又是提示把卡片整个换掉、页签
 *  计数却还是上一次的数量。现在提示归提示、卡片归卡片。 */
export function renderExtUnreadable(deps: TabNoticeDeps) {
  const { tr, refresh } = deps;
  return (
    <UnreadableNotice
      marker="data-ext-list-unreadable"
      text={tr("plugins.extListUnreadable", "已安装的扩展清单读取失败")}
      retryLabel={tr("plugins.extListRetry", "重试")}
      onRetry={() => void refresh()}
    />
  );
}

/** 已装扩展清单还没读到的提示（v0.10.1 需求1 D9 丙）：进页面后那一轮读取还没回来时，扩展包页签的
 *  卡片区（和跨分类搜索）空着——这时候不写「暂无插件」「无匹配插件」，那是在说「一个都没装」/「没搜到」，
 *  其实还不知道。读到之后自然换成卡片或空态。 */
export function renderExtLoading(_deps: Pick<TabNoticeDeps, "tr">) {
  // 需求27 批次03：清单读取期画卡片骨架（对齐已装扩展卡形状），不再写「正在读取…」文字。
  // 参数保留调用面兼容（tr 不再用）。
  return (
    <div data-ext-list-loading="" className="col-span-full">
      <SkeletonCards cards={6} />
    </div>
  );
}

/** 技能台账读不到的提示（技能页签级）。后端读不了或解析不了台账文件会报错，
 *  这里不再把它吞成「一个技能都没装」——卡上的已装与可更新状态在那一刻不下结论。 */
export function renderSkillUnreadable(deps: TabNoticeDeps) {
  const { tr, refresh } = deps;
  return (
    <UnreadableNotice
      marker="data-skill-ledger-unreadable"
      text={tr("plugins.skillLedgerUnreadable", "已安装技能的清单读取失败")}
      retryLabel={tr("plugins.extListRetry", "重试")}
      onRetry={() => void refresh()}
    />
  );
}
