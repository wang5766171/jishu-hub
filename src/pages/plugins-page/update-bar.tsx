/**
 * 技能 / 扩展包页签顶上的更新检查条（v0.10.1 需求1 B4-2：从 PluginsPage 拆出来，只搬位置、不改行为）。
 * 原来是页面 JSX 里的一个立即执行块；它要用到的页面状态、设置函数和重读函数从这里显式传进去（deps）。
 */
import type { Dispatch, SetStateAction } from "react";
import { Button } from "@/components/ui/button";
import { Download, Loader2, RefreshCw } from "lucide-react";
import { invokeCommand } from "@/hooks/use-invoke";
import { fetchInstalledSkillLedger } from "@/features/equipment/installed";
import type { useConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  marketUpdateFailures,
  startExtensionUpdateAll,
  startSkillUpdateAll,
  updatesPending,
  type ExtensionUpdateStatus,
  type SkillUpdateStatus,
  type useMarketUpdates,
} from "../plugin-market-updates";
import type { ExtGuiEntry, PluginCategory, PluginListResult } from "./model";

/** 更新检查条要用到的页面状态、设置函数和重读函数。 */
export interface UpdateBarDeps {
  tr: (key: string, fallback: string) => string;
  alertDialog: ReturnType<typeof useConfirmDialog>["alert"];
  activeTab: PluginCategory;
  result: PluginListResult | null;
  /** 已装技能台账（技能 id → 版本）。 */
  skillLedger: Record<string, string>;
  extSources: string[];
  extGui: Map<string, ExtGuiEntry>;
  skillUpdates: SkillUpdateStatus[] | null;
  extUpdates: ExtensionUpdateStatus[] | null;
  batchUpdates: ReturnType<typeof useMarketUpdates>;
  checkingUpdates: boolean;
  refresh: () => Promise<void>;
  setCheckingUpdates: Dispatch<SetStateAction<boolean>>;
  setSkillUpdates: Dispatch<SetStateAction<SkillUpdateStatus[] | null>>;
  setExtUpdates: Dispatch<SetStateAction<ExtensionUpdateStatus[] | null>>;
  setExtVersions: Dispatch<SetStateAction<Record<string, string>>>;
  setSkillLedger: Dispatch<SetStateAction<Record<string, string>>>;
  setSkillLedgerUnreadable: Dispatch<SetStateAction<boolean>>;
}

export function renderUpdateBar(deps: UpdateBarDeps) {
  const {
    tr, alertDialog, activeTab, result, skillLedger, extSources, extGui, skillUpdates, extUpdates,
    batchUpdates, checkingUpdates, refresh, setCheckingUpdates, setSkillUpdates, setExtUpdates,
    setExtVersions, setSkillLedger, setSkillLedgerUnreadable,
  } = deps;
  const updatableCount =
    activeTab === "skill"
      ? (result?.plugins ?? []).filter((p) => skillLedger[p.id]).length
      : activeTab === "extension"
        ? extSources.length
        : 0;
  if (updatableCount === 0) return null;
  const isSkillTab = activeTab === "skill";
  // 扩展包只算开着的：关着的卡不显示更新态，顶上的「全部更新」也不为它出现
  const anyUpdate = isSkillTab
    ? !!skillUpdates?.some((u) => u.has_update)
    : !!extUpdates?.some((u) => u.has_update && extGui.get(`npm:${u.package}`)?.state !== "disabled");
  const batchRunning = isSkillTab ? batchUpdates.skillRunning : batchUpdates.extensionRunning;
  const showUpdateAll = anyUpdate || batchRunning;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant="outline"
        size="sm"
        className="h-7 px-2.5 text-xs"
        disabled={checkingUpdates || batchRunning}
        onClick={() =>
          void (async () => {
            setCheckingUpdates(true);
            try {
              if (isSkillTab) {
                const skill = await invokeCommand<SkillUpdateStatus[]>("skillhub_check_updates").catch(() => null);
                setSkillUpdates(skill);
              } else {
                const ext = await invokeCommand<ExtensionUpdateStatus[]>("extension_check_updates").catch(() => null);
                setExtUpdates(ext);
              }
            } finally {
              setCheckingUpdates(false);
            }
          })()
        }
      >
        {checkingUpdates ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
        <span className="ml-1">{tr("market.checkUpdates", "检查更新")}</span>
      </Button>
      {showUpdateAll && (
        <Button
          size="sm"
          className="h-7 px-2.5 text-xs"
          disabled={batchRunning}
          onClick={() => {
            if (isSkillTab) startSkillUpdateAll();
            else startExtensionUpdateAll();
            // 批量完成后刷新本页数据（全局 store 离开不打断）。
            void (async () => {
              while (updatesPending()) await new Promise((r) => setTimeout(r, 800));
              try {
                if (isSkillTab) {
                  const [skillsLatest, ledger] = await Promise.all([
                    invokeCommand<SkillUpdateStatus[]>("skillhub_check_updates").catch(() => null),
                    fetchInstalledSkillLedger(),
                  ]);
                  if (skillsLatest) setSkillUpdates(skillsLatest);
                  setSkillLedgerUnreadable(ledger === null);
                  if (ledger) setSkillLedger(ledger);
                } else {
                  // 已装扩展清单不在这里重读：紧接着的 refresh() 会按「读不到
                  // 保留原清单并标出失败」的口径重读一遍。
                  const [latest, versions] = await Promise.all([
                    invokeCommand<ExtensionUpdateStatus[]>("extension_check_updates").catch(() => null),
                    // 十七轮⑧：批量更新后实装版本同步刷新。
                    invokeCommand<Record<string, string>>("pi_package_installed_versions").catch(() => ({}) as Record<string, string>),
                  ]);
                  setExtVersions(versions ?? {});
                  if (latest) setExtUpdates(latest);
                }
                await refresh();
                // 批量失败项如实呈现（评审修复轮关切：failed 不能无前端消费）。
                const failures = marketUpdateFailures();
                if (failures.length > 0) {
                  void alertDialog({
                    title: tr("env.updateFailed", "更新失败"),
                    description: tr("market.updateFailedItems", "以下项更新失败：{{names}}").replace(
                      "{{names}}",
                      failures.join("、"),
                    ),
                  });
                }
              } catch { /* 完成刷新失败静默 */ }
            })();
          }}
        >
          {batchRunning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
          <span className="ml-1">
            {batchRunning
              ? tr("market.updatingProgress", "更新中 {{d}}/{{n}}")
                  .replace("{{d}}", String(isSkillTab ? batchUpdates.skillDone : batchUpdates.extensionDone))
                  .replace("{{n}}", String(isSkillTab ? batchUpdates.skillTotal : batchUpdates.extensionTotal))
              : tr("market.updateAll", "全部更新")}
          </span>
        </Button>
      )}
    </div>
  );
}
