// v0.10.1 需求5 F3：「最近安装来源」——每件是从哪里装上的（只读）。
// 数据是现成的来源台账（equip_origins）：会话推荐卡 / 输入框建议条 / 市场推荐区 /
// 安装引导 / 手动安装。推荐有没有用，界面上看得到，不必去查数据库。

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invokeCommand } from "@/hooks/use-invoke";
import { fetchEquipmentTags, fetchOrigins, type EquipOriginRow } from "@/features/equipment/api";

/** 来源代码 → i18n 键（后端台账里的 via）。 */
const VIA_KEY: Record<string, { key: string; fallback: string }> = {
  "recommend-card": { key: "equip.viaRecommendCard", fallback: "会话推荐卡" },
  "input-bar": { key: "equip.viaInputBar", fallback: "输入框建议条" },
  "market-zone": { key: "equip.viaMarketZone", fallback: "市场推荐区" },
  onboarding: { key: "equip.viaOnboarding", fallback: "安装引导" },
  manual: { key: "equip.viaManual", fallback: "手动安装" },
};

/** 最多列几行。 */
const MAX_ROWS = 8;

function displayRef(ref: string, titles: Map<string, string>): string {
  return titles.get(ref) ?? ref.replace(/^(curated:|skillhub:|pi:)/, "");
}

export function OriginsBlock() {
  const { t } = useTranslation();
  const [rows, setRows] = useState<EquipOriginRow[] | null>(null);
  const [titles, setTitles] = useState<Map<string, string>>(new Map());

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      // 来源台账是旁路数据：读不到就空着（写明「还没有安装记录」），不炸这一页。
      try {
        const [origins, tags, curated] = await Promise.all([
          fetchOrigins(),
          fetchEquipmentTags(),
          invokeCommand<Array<{ id: string; title: string }>>("market_list_curated", { scene: null }).catch(() => []),
        ]);
        if (cancelled) return;
        const map = new Map<string, string>();
        for (const entry of curated ?? []) map.set(`curated:${entry.id}`, entry.title);
        for (const row of Array.isArray(tags) ? tags : []) map.set(row.ref, row.title);
        setTitles(map);
        setRows(Array.isArray(origins) ? origins : []);
      } catch {
        // 旁路数据：读不到就空着。
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <section className="space-y-2 rounded-lg border border-l2 p-3" data-equip-origins="">
      <div>
        <h4 className="text-xs font-medium text-foreground">{t("equip.originsTitle", "最近安装来源")}</h4>
        <p className="mt-0.5 text-2xs leading-snug text-muted-foreground">
          {t("equip.originsDesc", "每件是从哪里装上的")}
        </p>
      </div>
      {rows !== null && rows.length === 0 && (
        <p className="text-2xs text-muted-foreground" data-equip-origins-empty="">
          {t("equip.originsEmpty", "还没有安装记录")}
        </p>
      )}
      {rows !== null && rows.length > 0 && (
        <ul className="space-y-1">
          {rows.slice(0, MAX_ROWS).map((row) => {
            const via = VIA_KEY[row.via];
            return (
              <li key={row.ref} data-equip-origin={row.via} className="flex items-center gap-2 text-xs">
                <span className="min-w-0 flex-1 truncate text-foreground/85" title={row.ref}>
                  {displayRef(row.ref, titles)}
                </span>
                <span className="shrink-0 rounded bg-muted px-1.5 py-px text-2xs text-muted-foreground">
                  {via ? t(via.key, via.fallback) : row.via}
                </span>
                <span className="shrink-0 text-2xs text-muted-foreground/70">
                  {new Date(row.at).toLocaleString()}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
