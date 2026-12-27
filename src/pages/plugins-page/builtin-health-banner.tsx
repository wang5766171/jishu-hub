/**
 * 内置扩展健康横幅（v0.10.3 需求33）：插件中心「已装」视图顶部。
 *
 * 后端每次装完核对 / 启动核对会核两条断言——「装着 == 意图版本」（意图 = 手动更新记录否则
 * 清单钉版）与「宿主 exports × 子代理预检」（pi-subagents 对引擎的 `resolveHostPeerAliases`
 * 缺别名 = 后台派单起不来）。有没过的、或有判为不兼容的内置包时，这里说清楚：**哪个内置
 * 扩展、哪条断言不过、怎么处理**。此前这类问题只有应用日志（D5：装着 0.72.0 × 宿主
 * 1.8.0-15 不兼容，界面上什么都不显示，后台派单静默全灭）。
 *
 * 数据只读后端的核对记录（命令 `pi_builtin_extensions_health`），不起引擎、不装包；全过
 * 不渲染。文案在前端按结构化字段拼（后端 `detail` 是给日志的中文），走 i18n。
 */
import { useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { invokeCommand } from "@/hooks/use-invoke";

/** 一条没过的断言（后端 `integrity::AssertionItem` 的形状）。 */
export interface BuiltinAssertionItem {
  dir: string;
  kind: "version" | "host_compat";
  detail: string;
  missing?: string[];
  intent?: string | null;
  installed?: string | null;
  manual?: boolean;
}

/** 判为「与宿主不兼容」的内置包（后端 `integrity::IncompatibleVerdict` 的形状）。 */
export interface BuiltinIncompatibleVerdict {
  version: string;
  missing: string[];
  host_version: string;
  since_ms: number;
  fell_back_to?: string | null;
}

/** 后端 `pi_builtin_extensions_health` 的返回体。 */
export interface BuiltinExtensionsHealth {
  checked_at_ms: number | null;
  failed: BuiltinAssertionItem[];
  incompatible: [string, BuiltinIncompatibleVerdict][];
  names: Record<string, string>;
}

/** 横幅要给横幅文案的三个字段拼好后交出去（纯函数，用例直接测）。 */
export function describeBuiltinHealth(
  health: BuiltinExtensionsHealth | null | undefined,
  tr: (key: string, fallback: string, opts?: Record<string, unknown>) => string,
): Array<{ dir: string; kind: string; text: string }> {
  if (!health) return [];
  const nameOf = (dir: string) => health.names?.[dir] ?? dir;
  const rows: Array<{ dir: string; kind: string; text: string }> = [];
  for (const item of health.failed ?? []) {
    const name = nameOf(item.dir);
    if (item.kind === "version") {
      rows.push({
        dir: item.dir,
        kind: item.kind,
        text: `${name}：${tr("plugins.builtinHealth.version", "装着 {{installed}}，该装 {{intent}}（{{source}}）", {
          installed: item.installed ?? "?",
          intent: item.intent ?? "?",
          source: item.manual
            ? tr("plugins.builtinHealth.sourceManual", "你手动更新到的版本")
            : tr("plugins.builtinHealth.sourcePin", "随包钉定的版本"),
        })}`,
      });
    } else {
      rows.push({
        dir: item.dir,
        kind: item.kind,
        text: `${name}：${tr("plugins.builtinHealth.hostCompat", "与当前引擎不兼容——后台派单预检缺 {{missing}}", {
          missing: (item.missing ?? []).join(", ") || "?",
        })}`,
      });
    }
  }
  for (const [dir, verdict] of health.incompatible ?? []) {
    rows.push({
      dir,
      kind: "incompatible",
      text: `${nameOf(dir)}：${tr(
        "plugins.builtinHealth.incompatible",
        "{{version}} 已判定与引擎 {{host}} 不兼容{{fellBack}}；同一引擎不再自动重装",
        {
          version: verdict.version,
          host: verdict.host_version,
          fellBack: verdict.fell_back_to
            ? tr("plugins.builtinHealth.fellBack", "，已放回能用的 {{version}}", { version: verdict.fell_back_to })
            : "",
        },
      )}`,
    });
  }
  return rows;
}

/**
 * 横幅本体。`refreshKey` 按引用变了就重读一次（页面每回重读清单都是一份新对象，把它
 * 传进来即可）。没有没过的断言、没有不兼容判定 → 不渲染。
 */
export function BuiltinHealthBanner({ refreshKey }: { refreshKey?: unknown }) {
  const { t } = useTranslation();
  const [data, setData] = useState<BuiltinExtensionsHealth | null>(null);
  useEffect(() => {
    let cancelled = false;
    // 读不到（老后端 / 命令没注册）按「没问题」处理：横幅只在确知有没过的断言时出现。
    invokeCommand<BuiltinExtensionsHealth>("pi_builtin_extensions_health")
      .then((health) => {
        if (!cancelled) setData(health ?? null);
      })
      .catch(() => {
        if (!cancelled) setData(null);
      });
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);
  const rows = describeBuiltinHealth(data, t);
  if (rows.length === 0) return null;
  const dirs = Array.from(new Set(rows.map((r) => r.dir)));
  return (
    <div
      role="alert"
      data-builtin-ext-health=""
      data-builtin-ext-dirs={dirs.join(",")}
      className="rounded-md border border-(--state-warn)/40 bg-(--state-warn)/5 p-3 text-sm"
    >
      <div className="flex items-center gap-2 font-medium text-(--state-warn-ink)">
        <AlertTriangle className="h-4 w-4" />
        {t("plugins.builtinHealth.title", "内置扩展需要处理")}
      </div>
      <ul className="mt-2 space-y-1" data-builtin-ext-rows="">
        {rows.map((row) => (
          <li
            key={`${row.kind}:${row.dir}`}
            className="break-all"
            data-builtin-ext-dir={row.dir}
            data-builtin-ext-kind={row.kind}
          >
            {row.text}
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs text-muted-foreground">
        {t(
          "plugins.builtinHealth.howTo",
          "处理：到插件市场「扩展包」页签对它点「更新」或重装到允许范围；引擎升级后机枢会自动重试。机枢不会把它换成 latest。",
        )}
      </p>
    </div>
  );
}
