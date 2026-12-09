/**
 * 插件中心的扩展包详情弹窗（v0.10.1 需求1 B4-2：从 PluginsPage 拆出来，只搬位置、不改行为）。
 * 已装扩展卡上的「详情」：包名、说明（来自 piindex 目录）、分类；有详情地址的给「查看来源」。
 * 原来是页面 JSX 里的一段；要显示的那一条、关掉它的函数和翻译函数从这里显式传进去（deps）。
 */
import type { Dispatch, SetStateAction } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ExternalLink, Package } from "lucide-react";
import { invokeCommand } from "@/hooks/use-invoke";
import type { ExtDetailMeta } from "./model";

/** 详情弹窗要用到的：翻译函数、要显示的那一条、关掉它的函数。 */
export interface ExtDetailDialogDeps {
  tr: (key: string, fallback: string) => string;
  extDetailMeta: ExtDetailMeta | null;
  setExtDetailMeta: Dispatch<SetStateAction<ExtDetailMeta | null>>;
}

export function renderExtDetailDialog(deps: ExtDetailDialogDeps) {
  const { tr, extDetailMeta, setExtDetailMeta } = deps;
  return (
    <>
      {/* v0.9.7 需求3：扩展包详情弹窗（已装卡叹号——说明+查看来源）。 */}
      <Dialog open={!!extDetailMeta} onOpenChange={(open) => !open && setExtDetailMeta(null)}>
        <DialogContent className="max-w-md">
          {extDetailMeta ? (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-start gap-2">
                  <Package className="mt-0.5 h-4 w-4 shrink-0 text-primary-ink/70" />
                  <span className="min-w-0 break-all">{extDetailMeta.name}</span>
                </DialogTitle>
              </DialogHeader>
              <div className="space-y-3 text-sm">
                <p className="leading-relaxed text-muted-foreground">{extDetailMeta.description || "-"}</p>
                {extDetailMeta.category && (
                  <div className="flex flex-wrap gap-1.5 text-2xs">
                    <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground">{extDetailMeta.category}</span>
                  </div>
                )}
                {extDetailMeta.detail_url && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() => void invokeCommand("open_url", { url: extDetailMeta.detail_url })}
                  >
                    <ExternalLink className="h-3 w-3" />
                    <span className="ml-1">{tr("market.viewSource", "查看来源")}</span>
                  </Button>
                )}
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
