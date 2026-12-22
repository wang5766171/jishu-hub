/**
 * 扩展包页签的卡片（v0.10.1 需求1 B4-2：从 PluginsPage 的 renderExtCards 拆出来，只搬位置、不改行为）。
 * 原来是组件里的闭包；它要用到的页面状态、动作和设置函数从这里显式传进来（deps）。
 */
import type { Dispatch, SetStateAction } from "react";
import type { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import type { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { Download, Info, Loader2, Package, RefreshCw, Trash2 } from "lucide-react";
import { invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";
import { buildGuiAdaptDraft } from "@/components/market/gui-adapt-draft";
import { fetchInstalledExtensionSources, packageKeyOf } from "@/features/equipment/installed";
// 二轮评审 R3（P2-2a）：「卸载更新 / 还原钉版」走统一出口的重装入口与撞名确认卡。
import { askConflictDialog, type PiConflictView, reinstallRef } from "@/features/equipment/install";
import { InstallProgressLine } from "@/features/equipment/install-progress-line";
import { userFacingError } from "@/lib/user-facing-error";
import { type useMarketUpdates, type ExtensionUpdateStatus } from "../plugin-market-updates";
import { type ExtDetailMeta, type ExtGuiEntry, type PiindexMeta, NPM_SOURCE_RE } from "./model";

/** 扩展包卡的渲染要用到的页面状态、动作和设置函数。 */
export interface ExtCardsDeps {
  t: ReturnType<typeof useTranslation>["t"];
  tr: (key: string, fallback: string) => string;
  onLaunchDescribe?: (text: string) => void;
  adapterNameOf: (id: string) => string;
  jumpToPlugin: (id: string) => void;
  alertDialog: ReturnType<typeof useConfirmDialog>["alert"];
  confirmDialog: ReturnType<typeof useConfirmDialog>["confirm"];
  batchUpdates: ReturnType<typeof useMarketUpdates>;
  extGui: Map<string, ExtGuiEntry>;
  extPins: Array<{ source: string; package: string; version: string }>;
  extUpdates: ExtensionUpdateStatus[] | null;
  extVersions: Record<string, string>;
  piindexMeta: PiindexMeta[] | null;
  checkingUpdates: boolean;
  updateBusy: string | null;
  mergeExtUpdate: (status: ExtensionUpdateStatus) => void;
  refresh: () => Promise<void>;
  refreshExtGui: () => void;
  setExtDetailMeta: Dispatch<SetStateAction<ExtDetailMeta | null>>;
  setExtInstalled: Dispatch<SetStateAction<string[]>>;
  setExtInstalledUnreadable: Dispatch<SetStateAction<boolean>>;
  setExtUpdates: Dispatch<SetStateAction<ExtensionUpdateStatus[] | null>>;
  setExtVersions: Dispatch<SetStateAction<Record<string, string>>>;
  setUpdateBusy: Dispatch<SetStateAction<string | null>>;
  /** v0.10.3 需求9（确认40）：刚拨过开关的卡提示「下一句生效」（包名，null = 无）。 */
  extToggleNotice: string | null;
  setExtToggleNotice: Dispatch<SetStateAction<string | null>>;
}

export function renderExtCards(sources: string[], deps: ExtCardsDeps) {
  const {
    t, tr, onLaunchDescribe, adapterNameOf, jumpToPlugin, alertDialog, confirmDialog, batchUpdates,
    extGui, extPins, extUpdates, extVersions, piindexMeta, checkingUpdates, updateBusy,
    mergeExtUpdate, refresh, refreshExtGui,
    setExtDetailMeta, setExtInstalled, setExtInstalledUnreadable, setExtUpdates, setExtVersions, setUpdateBusy,
    extToggleNotice, setExtToggleNotice,
  } = deps;
  if (sources.length === 0) {
    return (
      <p className="col-span-full py-8 text-center text-sm text-muted-foreground">
        {tr("plugins.extEmpty", "暂无扩展包——可在插件市场「扩展生态」安装")}
      </p>
    );
  }
  return sources.map((src) => {
    // 第三轮评审修复：正则单源（NPM_SOURCE_RE）——与 pkgOfSource 同款
    // 内联拷贝删除，改解析只改一处。
    const m = src.match(NPM_SOURCE_RE);
    // v0.10.3 需求9（确认41）：关着的卡也要有名字——关闭是一种状态，不是消失。
    // 登记簿的源串拆不出包名（剥掉 npm: 后为空）时按整条源串补查：钉版清单存的
    // 是安装时的完整注册串，对上就用它的包名；还不行用登记簿条目（pkg_key 恒为
    // npm:<目录名>，关的那一下落账时算好）。拆得出包名的照旧用包名。
    const parsedPkg = m?.[1] ?? src.replace(/^npm:/, "");
    const entryBySource = parsedPkg ? undefined : [...extGui.values()].find((e) => e.source === src);
    const pinBySource = parsedPkg ? undefined : extPins.find((p) => p.source === src);
    const pkg = parsedPkg || pinBySource?.package || entryBySource?.pkg_key.replace(/^npm:/, "") || "";
    // 登记簿条目：按包名关系键查，拆不出包名时按源串补查（同一张卡的状态/徽章不丢）。
    const entry = (pkg && extGui.get(`npm:${pkg}`)) || entryBySource;
    const pin = pinBySource ?? extPins.find((p) => p.package === pkg);
    // 十七轮⑧：版本三级兜底——实装目录（真源）→ 源串 @version 钉定
    //（浮动安装无此后缀）→ 钉版快照（还原锚点）。
    const ver = extVersions[pkg] ?? m?.[2] ?? pin?.version ?? "";
    const meta = piindexMeta?.find((e) => e.npm_package === pkg);
    const upd = extUpdates?.find((u) => u.package === pkg);
    const busyCard = updateBusy === pkg || batchUpdates.extensionRunning;
    /** 这张卡上的名字：包名；拆不出包名且登记簿/钉版都对不上时用登记簿存的展示名。 */
    const name = pkg || entry?.display || "";
    // 十七轮⑧：版本三级兜底——实装目录（真源）→ 源串 @version 钉定
    //（浮动安装无此后缀）→ 钉版快照（还原锚点）。
    /** 这张卡的开关态（v0.10.0 需求6 补修）：登记簿说停用才是关。被别的扩展替代而
     *  停用的（替代者还在）不能从这里打开——开关留着但不可点，提示先卸载替代者。 */
    const extOn = entry?.state !== "disabled";
    const stoppedBy = (entry?.replaced_by ?? "").trim();
    const replacedByOther = !extOn && stoppedBy !== "" && !stoppedBy.startsWith("runtime:");
    /** 这张卡上的动作收尾：重读已装源（读不到时保留原清单并标出失败）、实装版本；
     *  旧的更新态只清不补。 */
    const refreshAfterAction = async () => {
      // 动作做完：清掉这张卡旧的更新态，把清单和实装版本读新——卡上显示的就是当前
      // 版本，**不自动检查更新**（v0.10.0 需求13 用户裁决：「我又没点检查更新，不需要
      // 自动检查更新，卸载完成后只需要显示当前的版本就行了，我需要更新的话自己点检查
      // 更新就是了」）。修前这里会自动复查一次，复查拿回旧结果就一直挂着「可更新」。
      setExtUpdates((prev) => (prev ? prev.filter((u) => u.package !== pkg) : prev));
      const sources = await fetchInstalledExtensionSources();
      setExtInstalledUnreadable(sources === null);
      if (sources) setExtInstalled(sources);
      // 十七轮⑧：实装版本同步刷新（安装/更新/还原后版本随之变化）。
      const versions = await invokeCommand<Record<string, string>>("pi_package_installed_versions").catch(() => ({}) as Record<string, string>);
      setExtVersions(versions ?? {});
    };
    /** 这张卡上的动作：置忙 → 执行 → 失败弹「操作失败」（原因经清洗）→ 解忙。 */
    const withPkgBusy = (action: () => Promise<void>) => void (async () => {
      setUpdateBusy(pkg);
      try {
        await action();
      } catch (e) {
        devLog("plugin", "ext action failed:", e);
        void alertDialog({ title: tr("plugins.actionFailed", "操作失败"), description: userFacingError(e) });
      } finally {
        setUpdateBusy((prev) => (prev === pkg ? null : prev));
      }
    })();
    const runPkg = (action: () => Promise<unknown>, refreshSources = true) =>
      withPkgBusy(async () => {
        await action();
        if (refreshSources) await refreshAfterAction();
      });
    // 单卡检查：结果并入全局更新状态（与全部检查联动）。
    const checkOne = () =>
      runPkg(
        () => invokeCommand<ExtensionUpdateStatus>("extension_check_update", { package: pkg }).then(mergeExtUpdate),
        false,
      );
    /** 卡上的开关（v0.10.0 需求6 补修）：有界面插件依赖它时先把后果说清；关 / 开都
     *  走后端同一个开关，做完重读清单、登记簿与插件清单（闸门卡、依赖它的界面跟着变）。
     *  开关不先翻面——显示的一直是登记簿里的真实状态，失败时弹原因、显示不会走样。 */
    const toggleExt = (checked: boolean) => void (async () => {
      if (!checked) {
        const dependents = (entry?.adapters ?? []).filter((a) => a.enabled).map((a) => a.plugin_id);
        if (dependents.length > 0) {
          const ok = await confirmDialog({
            title: t("plugins.disableRiskTitle", { name: pkg }),
            description: t("plugins.disableExtDepsWarn", {
              defaultValue: "该扩展被 {{n}} 个界面插件使用：{{names}}——关掉后这些界面也会停用，重新打开时一并恢复",
              n: dependents.length,
              names: dependents.map(adapterNameOf).join("、"),
            }),
            confirmText: t("plugins.disableRiskConfirm"),
          });
          if (!ok) return;
        }
      }
      await runPkg(() => invokeCommand("pi_package_set_enabled", { package: pkg, enabled: checked }), false);
      await refresh();
      refreshExtGui();
      // v0.10.3 需求9（确认40）：卡上写「下一句生效」——关 / 开只改磁盘登记与预热
      // 池，正在跑的会话不打断；后端日志记状态变化，这里给界面留一句提示（几秒后收）。
      devLog("plugin", `ext ${pkg} ${checked ? "enabled" : "disabled"}; running sessions pick up on next message`);
      setExtToggleNotice(pkg);
      window.setTimeout(() => {
        setExtToggleNotice((cur) => (cur === pkg ? null : cur));
      }, 8000);
    })();
    return (
      <div key={src} data-ext-card={pkg} className="flex flex-col gap-1.5 rounded-lg border border-l2 bg-background p-3">
        <div className="flex items-center gap-2">
          <Package className="h-4 w-4 shrink-0 text-primary-ink/70" />
          <span className="min-w-0 flex-1 truncate font-mono text-[13px] font-medium" title={name}>{name}</span>
          {pin ? (
            <Badge variant="secondary" className="shrink-0 px-1 py-0 text-2xs">{tr("plugins.identityBuiltin", "内置")}</Badge>
          ) : (
            <Badge variant="outline" className="shrink-0 border-primary/40 px-1 py-0 text-2xs text-primary-ink">
              {tr("plugins.badgeMarket", "市场安装")}
            </Badge>
          )}
          <span className="shrink-0 font-mono text-2xs text-muted-foreground">{ver ? `v${ver}` : ""}</span>
          {!extOn && (
            <Badge variant="outline" className="shrink-0 px-1 py-0 text-2xs text-muted-foreground">
              {tr("plugins.disabledBadge", "已禁用")}
            </Badge>
          )}
          {/* 开关只给 npm 包：后端的启停走登记簿与启停闸门，git 源不在那套体系里，
              给了也只是个点了没反应的开关（评审 F4）。 */}
          {m && (
            <Switch
              checked={extOn}
              disabled={busyCard || replacedByOther}
              onCheckedChange={(checked) => void toggleExt(checked)}
              aria-label={tr("plugins.toggle", "启用/禁用")}
              title={
                replacedByOther
                  ? t("market.overrideHint", {
                      defaultValue: "已停用：被 {{name}} 替代（卸载该扩展时自动恢复）",
                      name: packageKeyOf(stoppedBy).replace(/^npm:/, ""),
                    })
                  : undefined
              }
            />
          )}
        </div>
        {/* v0.10.3 需求9（确认40）：刚拨过开关的卡提示——正在跑的会话不打断，下一句生效。 */}
        {extToggleNotice === pkg && (
          <p className="text-2xs leading-snug text-(--state-warn-ink)" data-ext-toggle-notice="">
            {tr("plugins.extToggleNotice", "正在跑的会话不打断，下一句生效")}
          </p>
        )}
        {meta?.description ? (
          <p className="line-clamp-2 min-h-[26px] text-2xs leading-[13px] text-muted-foreground/80" title={meta.description}>
            {meta.description}
          </p>
        ) : (
          <div className="min-h-[26px]" />
        )}
        {/* 需求4 D4-8b：界面行（登记簿驱动，四态；空态守卫=无记录不露行）。
            适配/新增适配=D4-6 持久入口（与市场引导卡同一预填草稿链）。 */}
        {(() => {
          if (!entry || entry.state === "disabled") return null;
          const launch = () =>
            onLaunchDescribe?.(buildGuiAdaptDraft(t, { title: entry.display, packageName: `npm:${pkg}` }));
          return (
            <div className="flex min-h-[18px] flex-wrap items-center gap-1 text-2xs text-muted-foreground/80">
              <span className="shrink-0">{tr("market.extGuiLabel", "界面")}</span>
              {entry.adapters.length > 0 ? (
                <>
                  {entry.adapters.map((a) => (
                    <button
                      key={a.plugin_id}
                      type="button"
                      className="max-w-[130px] truncate underline decoration-dotted underline-offset-2 hover:text-foreground"
                      title={a.plugin_id}
                      onClick={() => jumpToPlugin(a.plugin_id)}
                    >
                      {a.plugin_id}
                    </button>
                  ))}
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-4 px-1.5 text-2xs"
                    onClick={launch}
                  >
                    {tr("market.addAdaptAction", "新增适配")}
                  </Button>
                </>
              ) : entry.gui_verdict === "noneeded" || entry.gui_verdict === "session" ? (
                <span className="flex items-center gap-1" title={entry.verdict_note ?? undefined}>
                  {entry.gui_verdict === "session"
                    ? tr("market.extGuiSession", "会话内呈现")
                    : tr("market.extGuiNotNeeded", "后台能力（无独立界面）")}
                  <button
                    type="button"
                    className="underline decoration-dotted underline-offset-2 hover:text-foreground"
                    onClick={() => {
                      void invokeCommand("extension_gui_verdict_set", {
                        pkgKey: entry.pkg_key,
                        verdict: "pending",
                      })
                        .catch(() => null)
                        .then(() => refreshExtGui());
                    }}
                  >
                    {tr("market.extGuiReset", "重新判定")}
                  </button>
                </span>
              ) : (
                <>
                  <span>{tr("market.extGuiNone", "未适配")}</span>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-4 px-1.5 text-2xs"
                    onClick={launch}
                  >
                    {tr("market.adaptAction", "适配")}
                  </Button>
                </>
              )}
            </div>
          );
        })()}
        <div className="mt-auto flex flex-wrap items-center gap-1 pt-0.5 text-2xs text-muted-foreground/70">
          {/* 关着的卡不显示更新态、也不出更新类动作（EF-9）：关着的包没有注册，「更新」点了后端
              什么都不做；「卸载更新」会把它按内置版本重新装回去并重新注册——卡上写着关着，引擎却在装载。 */}
          {extOn &&
            (upd?.has_update ? (
              <span className="shrink-0 text-(--state-warn-ink)">→ v{upd.latest}</span>
            ) : upd ? (
              <span>{tr("market.upToDate", "最新")}</span>
            ) : null)}
          <span className="flex-1" />
          {meta && (
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              aria-label={tr("plugins.viewDetails", "详情")}
              title={tr("plugins.viewDetails", "详情")}
              onClick={() => setExtDetailMeta(meta)}
            >
              <Info className="h-3 w-3" />
            </Button>
          )}
          {extOn && upd?.has_update && (
            <Button
              size="sm"
              className="h-6 px-2 text-2xs"
              disabled={busyCard}
              onClick={() => runPkg(() => invokeCommand("extension_update", { packages: [pkg] }))}
            >
              {busyCard ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
              <span className="ml-0.5">{tr("market.updateOne", "更新")}</span>
            </Button>
          )}
          {extOn && (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-2xs"
              disabled={busyCard || checkingUpdates}
              onClick={checkOne}
            >
              {busyCard || checkingUpdates ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
              <span className="ml-0.5">{tr("market.checkUpdate", "检查更新")}</span>
            </Button>
          )}
          {/* 垃圾桶统一（十五轮裁决；十七轮⑦文案分流）：内置件=卸载更新
              （还原钉版原生版本），市场件=卸载——悬停提示各自如实。内置件关着的时候
              不出这个钮（见上）；实装已经是内置版本时也不出——已经卸载过更新了，
              再点等于原样重装一遍（v0.10.0 需求13 用户裁决：「已经卸载了更新，卸载
              更新的按钮就不应该显示了」）。 */}
          {extOn && (!pin || ver !== pin.version) && (
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6 shrink-0 text-(--state-err-ink) hover:text-(--state-err-ink)"
              disabled={busyCard}
              aria-label={pin ? tr("plugins.uninstallUpdate", "卸载更新") : tr("plugins.remove", "卸载")}
              title={pin ? tr("plugins.uninstallUpdate", "卸载更新") : tr("plugins.remove", "卸载")}
              onClick={() => {
                if (pin) {
                  // 二轮评审 P2-2a：还原钉版 =「已装的件按指定版本重装」，走统一出口的
                  // 重装入口——与安装同一个结果判读：撞名弹确认卡，取消不算成功。
                  // 修前直接调安装命令、返回值被丢掉：撞名时后端回滚并返回待确认，
                  // 界面当成功、不报错，卡上版本也没变。
                  // 不走 installRef：件本来就在已装清单里，「已装就不装」会把还原拦下。
                  withPkgBusy(async () => {
                    const result = await reinstallRef(`pi:${pin.source}`, undefined, (display: string, conflicts: PiConflictView[]) =>
                      askConflictDialog(confirmDialog, t, display, conflicts),
                    );
                    // 取消 = 什么都没发生，不刷新
                    if (result.kind !== "declined") await refreshAfterAction();
                  });
                  return;
                }
                // 需求4 D4-8b④（R2-T5 实测抓到的缺口收口）：卸载被适配件
                // 使用的扩展前先确认（界面将停用）——与市场已装卡同款。
                void (async () => {
                  const entry = extGui.get(`npm:${pkg}`);
                  if (entry && entry.adapters.length > 0) {
                    const ok = await confirmDialog({
                      title: tr("plugins.remove", "卸载"),
                      description: t("market.uninstallExtDepsWarn", {
                        defaultValue: "该扩展被 {{n}} 个界面插件使用：{{names}}——卸载后这些界面将停用",
                        n: entry.adapters.length,
                        names: entry.adapters.map((a) => a.plugin_id).join("、"),
                      }),
                      confirmText: tr("plugins.remove", "卸载"),
                      variant: "destructive",
                    });
                    if (!ok) return;
                  }
                  void runPkg(() => invokeCommand("pi_package_uninstall_online", { source: pkg }));
                })();
              }}
            >
              <Trash2 className="h-3 w-3" />
            </Button>
          )}
        </div>
        {/* 需求14：还原钉版（重装）也是共用出口——装中这里显示进度（无在途时渲染 null）。 */}
        <InstallProgressLine ref={`pi:${src}`} className="text-2xs leading-snug text-muted-foreground" />
      </div>
    );
  });
}
