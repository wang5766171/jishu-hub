/**
 * 插件中心的声明式面板（v0.10.1 需求1 B4-2：从 PluginsPage 拆出来，只搬位置、不改行为）。
 * 需求8（v0.9.0）：声明了面板的插件，卡上有「面板」按钮；弹窗里逐条执行声明的命令、把输出显示在下面。
 * 原来是组件里的三份状态、一个执行函数和一段 JSX：状态和执行函数在 usePluginPanel 里（页面只调它一次），
 * 弹窗渲染要用到的翻译函数和这份状态显式传进去。
 */
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { invokeCommand } from "@/hooks/use-invoke";
import type { PluginDescriptor } from "./model";

/** 声明式面板的状态：弹窗开着的是哪件、每条的输出、正在执行哪一条，和执行函数。 */
export function usePluginPanel() {
  const { t } = useTranslation();
  // v0.9.0 需求8：声明式面板 Dialog 状态。
  const [panelTarget, setPanelTarget] = useState<PluginDescriptor | null>(null);
  const [panelOutputs, setPanelOutputs] = useState<Record<number, string>>({});
  const [panelRunning, setPanelRunning] = useState<number | null>(null);
  const runPanelItem = useCallback(async (pluginId: string, index: number) => {
    setPanelRunning(index);
    setPanelOutputs((prev) => ({ ...prev, [index]: "…" }));
    try {
      const r = await invokeCommand<{ label: string; output: string; ok: boolean }>(
        "plugin_panel_run",
        { pluginId, itemIndex: index },
      );
      setPanelOutputs((prev) => ({
        ...prev,
        [index]: `${r.output.trim() || t("plugins.panelNoOutput", "(无输出)")}${r.ok ? "" : `\n${t("plugins.panelNonZeroExit", "[退出码非零]")}`}`,
      }));
    } catch (err) {
      setPanelOutputs((prev) => ({ ...prev, [index]: t("plugins.panelRunFailed", "执行失败：{{err}}", { err: String(err) }) }));
    } finally {
      setPanelRunning(null);
    }
  }, [t]);
  return { panelTarget, setPanelTarget, panelOutputs, setPanelOutputs, panelRunning, runPanelItem };
}

/** 面板弹窗要用到的：翻译函数和 usePluginPanel 给的那份状态。 */
export interface PluginPanelDialogDeps {
  tr: (key: string, fallback: string) => string;
  panel: ReturnType<typeof usePluginPanel>;
}

export function renderPluginPanelDialog(deps: PluginPanelDialogDeps) {
  const { tr, panel } = deps;
  const { panelTarget, setPanelTarget, panelOutputs, panelRunning, runPanelItem } = panel;
  return (
    <>
      {/* v0.9.0 需求8：声明式面板（list 只读模板）——逐项执行声明命令并展示输出。 */}
      <Dialog open={!!panelTarget} onOpenChange={(open) => { if (!open) setPanelTarget(null); }}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{panelTarget?.panel?.title ?? panelTarget?.display_name}</DialogTitle>
            <DialogDescription>
              {tr("plugins.panelDescription", "插件声明的只读命令面板，点击执行查看输出。")}
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[60vh] space-y-3 overflow-y-auto">
            {(panelTarget?.panel?.items ?? []).map((item, index) => (
              <div key={index} className="rounded-md border border-l2 p-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium truncate">{item.label}</span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={panelRunning !== null}
                    onClick={() => runPanelItem(panelTarget!.id, index)}
                  >
                    {panelRunning === index ? tr("plugins.panelRunning", "执行中…") : tr("plugins.panelRun", "执行")}
                  </Button>
                </div>
                <p className="mt-1 truncate text-2xs text-muted-foreground" title={item.command}>
                  <code>{item.command}</code>
                </p>
                {panelOutputs[index] && (
                  <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-muted/60 p-2 text-2xs">
                    {panelOutputs[index]}
                  </pre>
                )}
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
