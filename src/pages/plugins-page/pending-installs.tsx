/**
 * 插件中心上方的「待确认安装」分区（v0.10.1 需求1 B4-2：从 PluginsPage 拆出来，只搬位置、不改行为）。
 * 需求14 M4（R7）：装好了还没确认的件在这里看清是哪件、挂在哪、带了几个文件，「启用」「暂不」直达。
 * 原来是页面 JSX 里的一段；它要用到的待确认清单、翻译函数、重读函数和提示卡从这里显式传进去（deps）。
 */
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ShieldAlert } from "lucide-react";
import { invokeCommand } from "@/hooks/use-invoke";
import type { useConfirmDialog } from "@/components/ui/confirm-dialog";
import type { PendingInstall } from "./model";

/** 「待确认安装」分区要用到的待确认清单、翻译函数、重读函数和提示卡。 */
export interface PendingInstallsDeps {
  pendingInstalls: PendingInstall[];
  tr: (key: string, fallback: string) => string;
  refresh: () => Promise<void>;
  alertDialog: ReturnType<typeof useConfirmDialog>["alert"];
}

export function renderPendingInstalls(deps: PendingInstallsDeps) {
  const { pendingInstalls, tr, refresh, alertDialog } = deps;
  return (
    <>
      {/* 需求14 M4（R7）：待确认安装页内一等分区——红色角标引导，动作直达
          （与 app 级确认模态共存：模态轮询兜底跨页发现，本区管「在这里看清」）。 */}
      {pendingInstalls.length > 0 && (
        <div className="rounded-md border border-amber-500/50 bg-amber-500/5 p-3">
          <div className="flex items-center gap-2 text-sm font-medium text-amber-600">
            <ShieldAlert className="h-4 w-4" />
            {tr("plugins.pendingSectionTitle", "待确认安装")}
            <Badge variant="outline" className="border-amber-500/50 px-1.5 py-0 text-2xs text-amber-600">
              {pendingInstalls.length}
            </Badge>
          </div>
          <ul className="mt-2 space-y-1.5">
            {pendingInstalls.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                <span className="font-medium text-foreground">{p.name}</span>
                <span className="font-mono text-2xs text-muted-foreground/70">{p.id}</span>
                <span className="text-muted-foreground">
                  {p.mount} · {(p.assets ?? []).length > 0
                    ? `${(p.assets ?? []).length} ${tr("plugins.pendingAssetUnit", "个文件")}`
                    : tr("plugins.pendingNoAssets", "纯清单")}
                </span>
                {p.takeover ? <span className="text-amber-600">{p.takeover}</span> : null}
                <span className="flex-1" />
                <Button
                  size="sm"
                  className="h-6 px-2 text-2xs"
                  onClick={() => void (async () => {
                    try {
                      await invokeCommand("plugin_set_enabled", { pluginId: p.id, enabled: true });
                      await refresh();
                    } catch (e) {
                      void alertDialog({ title: tr("plugins.actionFailed", "操作失败"), description: String(e) });
                    }
                  })()}
                >
                  {tr("plugins.pendingEnable", "启用")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-6 px-2 text-2xs"
                  onClick={() => void (async () => {
                    try {
                      await invokeCommand("plugin_set_enabled", { pluginId: p.id, enabled: false });
                      await refresh();
                    } catch (e) {
                      void alertDialog({ title: tr("plugins.actionFailed", "操作失败"), description: String(e) });
                    }
                  })()}
                >
                  {tr("plugins.pendingDismiss", "暂不")}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
