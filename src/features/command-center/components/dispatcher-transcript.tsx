/**
 * 分派者对话（v0.10.0 需求2）：只读时间线——分派者每次被调用的一轮
 * （拆分步骤 / 调整方案 / 复核 / 审核请求 / 转述与转达）的输入与输出。
 * 折叠着不读，展开才取（见 use-command-center 的 transcript）。
 */
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { DISPATCHER_TURN_KIND_LABEL_KEY, formatClock } from "../labels";
import { useCommandCenter } from "../use-command-center";
import type { DispatcherTurn } from "../types";

function TurnEntry({ turn }: { turn: DispatcherTurn }) {
  const { t } = useTranslation();
  // 认不出的种类给一个中性名字，不把内部的种类标识给人看。
  const kindKey = DISPATCHER_TURN_KIND_LABEL_KEY[turn.kind] ?? "commandCenter.unknown.kind";
  return (
    <li className="rounded-lg bg-muted/50 p-2.5">
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
        <Badge variant="secondary">{t(kindKey)}</Badge>
        <span className="tabular-nums">{formatClock(turn.at)}</span>
        {!turn.ok && <span className="text-destructive">{t("commandCenter.transcript.failed")}</span>}
      </div>
      <details className="mt-1.5">
        <summary className="cursor-pointer select-none text-xs text-muted-foreground hover:text-foreground">
          {t("commandCenter.transcript.input")}
        </summary>
        <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-background p-2 font-mono text-[11px] leading-relaxed text-foreground/90">
          {turn.prompt}
        </pre>
      </details>
      {turn.output !== null && (
        <div className="mt-1.5">
          <div className="text-xs text-muted-foreground">{t("commandCenter.transcript.output")}</div>
          <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-background p-2 font-mono text-[11px] leading-relaxed text-foreground/90">
            {turn.output}
          </pre>
        </div>
      )}
    </li>
  );
}

export function DispatcherTranscript({ className }: { className?: string }) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const turns = [...cc.transcript].sort((a, b) => a.at - b.at);

  return (
    <Collapsible
      open={cc.transcriptOpen}
      onOpenChange={cc.setTranscriptOpen}
      className={cn("rounded-xl border border-border bg-card", className)}
    >
      <div className="flex items-center justify-between px-2 py-1.5">
        <CollapsibleTrigger asChild>
          <Button variant="ghost" size="sm" aria-expanded={cc.transcriptOpen}>
            {cc.transcriptOpen ? t("commandCenter.detail.hideTranscript") : t("commandCenter.detail.viewTranscript")}
          </Button>
        </CollapsibleTrigger>
        {cc.transcriptOpen && turns.length > 0 && (
          <span className="text-xs text-muted-foreground">{turns.length}</span>
        )}
      </div>
      <CollapsibleContent className="border-t border-border px-3 py-2">
        {turns.length === 0 ? (
          <p className="py-1 text-xs text-muted-foreground">
            {cc.transcriptLoading ? t("commandCenter.loading") : t("commandCenter.transcript.empty")}
          </p>
        ) : (
          <ol className="space-y-2">
            {turns.map((turn, index) => (
              <TurnEntry key={`${turn.at}-${index}`} turn={turn} />
            ))}
          </ol>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}
