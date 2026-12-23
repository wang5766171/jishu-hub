/**
 * 插件中心的数据面（v0.10.1 需求1 B4-2：从 PluginsPage 里拆出来，只搬位置、不改行为）——
 * 插件清单、MCP 健康、已装扩展 / 实装版本 / 钉版 / 技能台账 / 目录元数据、扩展登记簿，
 * 连同「读一遍」（refresh）和「插件变了就重读」的监听。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";
import { type ExtGuiDep, type ExtGuiEntry, type PiindexMeta, type PluginListResult } from "./model";
import { fetchInstalledExtensionSources, fetchInstalledSkillLedger, packageKeyOf } from "@/features/equipment/installed";

export function usePluginCenterData() {

  const [result, setResult] = useState<PluginListResult | null>(null);
  const [loading, setLoading] = useState(false);
  // 插件清单读不到（plugin_list 失败，v0.10.1 评审 P2-1）：页面说出来、给重试。修前失败只打日志，卡片区
  // 一直写「正在读取插件清单…」。之前读到过的话清单留着上一次读到的，同时标出这一轮没读到——「读不到」不是「没有」。
  const [listUnreadable, setListUnreadable] = useState(false);
  // 需求8 修复B-T2：MCP 插件连接健康徽标（数据源 = 聚合 server 健康快照；
  // 无快照/会话未跑过 → 空表不显示徽标——安装态与运行态不再错位）。
  const [mcpHealth, setMcpHealth] = useState<Record<string, { status: string; error: string | null }>>({});

  // v0.9.7 需求3 已安装统一页（2026-11-14 裁决）：扩展包/市场技能的更新
  // 与还原数据面（市场「已安装」子页并入本页）。
  const [extInstalled, setExtInstalled] = useState<string[]>([]);
  // 已装扩展清单读不到（扩展设置文件读不到或不是合法 JSON）：清单保留上一次读到的，
  // 页签里标出读取失败——「读不到」不等于「一个都没装」。
  const [extInstalledUnreadable, setExtInstalledUnreadable] = useState(false);
  // 已装扩展清单读到过没有（v0.10.1 需求1 D9 丙）：进页面后头一两秒，那一轮读取还没回来（最慢的是读实装版本，
  // 要跑 npm）——读回来之前清单是空的，页签计数和卡片区都不下「一个都没装」的结论。之后重读时它一直是 true，
  // 显示的是上一次读到的。
  const [extInstalledLoaded, setExtInstalledLoaded] = useState(false);
  // 十七轮⑧：已装扩展实装版本（node_modules package.json——浮动安装/更新
  // 后的真实版本；settings 源串 @version 是意图快照会陈旧/缺失）。
  const [extVersions, setExtVersions] = useState<Record<string, string>>({});
  const [extPins, setExtPins] = useState<Array<{ source: string; package: string; version: string }>>([]);
  const [skillLedger, setSkillLedger] = useState<Record<string, string>>({});
  // 需求22 确认90：「启用前就在」的技能副本分布（技能卡「副本是你自己放的，
  // 禁用后还在」提示）。读不到 → 空表（提示不露，不阻塞清单）。
  const [skillPreexisting, setSkillPreexisting] = useState<Array<{ dir_name: string; agents: string[] }>>([]);
  // 技能台账读不到（台账文件读不了或不是合法 JSON）：保留上一次读到的，技能页签里
  // 标出读取失败——后端读失败会报错，不再吞成「一个都没装」。
  const [skillLedgerUnreadable, setSkillLedgerUnreadable] = useState(false);
  const [piindexMeta, setPiindexMeta] = useState<PiindexMeta[] | null>(null);

  // ── 需求4 D4-8b（v0.9.8）：扩展统一登记簿消费面 ──
  // 扩展条目「界面」行（adapters 反查）+ 适配件「基于」行 + 级联停用呈现。
  const [extGui, setExtGui] = useState<Map<string, ExtGuiEntry>>(new Map());
  const [pluginDeps, setPluginDeps] = useState<Map<string, ExtGuiDep[]>>(new Map());
  const refreshExtGui = useCallback(() => {
    void (async () => {
      try {
        const [entries, deps] = await Promise.all([
          invokeCommand<ExtGuiEntry[]>("extension_registry_list").catch(() => [] as ExtGuiEntry[]),
          invokeCommand<Array<{ plugin_id: string; deps: ExtGuiDep[] }>>("plugin_extension_deps").catch(() => []),
        ]);
        setExtGui(new Map((entries ?? []).map((e) => [e.pkg_key, e])));
        setPluginDeps(new Map((deps ?? []).map((d) => [d.plugin_id, d.deps])));
      } catch {
        // 索引层：失败静默（两行整体隐藏，不阻塞清单）。
      }
    })();
  }, []);
  useEffect(() => { refreshExtGui(); }, [refreshExtGui]);
  // v0.10.0 需求6 补修：扩展包页签的清单 = 引擎配置里注册着的 ∪ 登记簿里记着「已停用」的。
  // 关掉的包要留在清单里（开关显示关），否则一关就没地方再打开。按包去重：注册着的
  // 条目在前、优先。登记簿比清单晚到时，关着的卡在它到了之后出现。
  const extSources = useMemo(() => {
    const out = [...extInstalled];
    const listed = new Set(extInstalled.map(packageKeyOf));
    for (const entry of extGui.values()) {
      if (entry.state !== "disabled" || !entry.source.startsWith("npm:")) continue;
      if (listed.has(entry.pkg_key)) continue;
      out.push(entry.source);
    }
    return out;
  }, [extInstalled, extGui]);

  const refresh = useCallback(async () => {
    setLoading(true);
    // 这一轮重新读：上一次的「读不到」先收起来，读着的那一会儿页面回到「正在读取」
    setListUnreadable(false);
    try {
      setResult(await invokeCommand<PluginListResult>("plugin_list"));
    } catch (err) {
      devLog("plugin", "Failed to list plugins:", err);
      setListUnreadable(true);
    } finally {
      setLoading(false);
    }
    try {
      const h = await invokeCommand<{
        available?: boolean;
        plugins?: { plugin: string; status: string; error: string | null }[];
      }>("mcp_plugin_health");
      const map: Record<string, { status: string; error: string | null }> = {};
      for (const p of h?.plugins ?? []) map[p.plugin] = { status: p.status, error: p.error };
      setMcpHealth(map);
    } catch {
      setMcpHealth({}); // 只读展示位：失败静默（不显徽标）
    }
    // 扩展包（pi 生态件）/技能台账/钉版快照/目录元数据（失败静默——
    // 各自独立展示位，不阻塞插件清单）。
    const [sources, versions, pins, ledger, piindex, preexisting] = await Promise.all([
      fetchInstalledExtensionSources(),
      invokeCommand<Record<string, string>>("pi_package_installed_versions").catch(() => ({}) as Record<string, string>),
      invokeCommand<Array<{ source: string; package: string; version: string }>>("pi_package_builtin_pins").catch(() => []),
      fetchInstalledSkillLedger(),
      invokeCommand<Array<{
        name: string; description: string; npm_package: string | null; install_command: string;
        detail_url: string | null; category: string;
      }>>("piindex_search", { keyword: null }).catch(() => null),
      invokeCommand<Array<{ dir_name: string; agents: string[] }>>("skill_preexisting_copies").catch(() => []),
    ]);
    setExtInstalledUnreadable(sources === null);
    if (sources) setExtInstalled(sources);
    setExtVersions(versions ?? {});
    setExtPins(pins ?? []);
    setSkillLedgerUnreadable(ledger === null);
    if (ledger) setSkillLedger(ledger);
    setSkillPreexisting(Array.isArray(preexisting) ? preexisting : []);
    setPiindexMeta(piindex ?? []);
    setExtInstalledLoaded(true);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 需求25：混合插件加载失败自动回滚 → plugins-changed 广播 → 插件中心
  // 需要刷新才能反映回滚后的开关状态（否则用户手动开启后 loader 延迟
  // 回滚，但开关显示停在开——竞态：手动 refresh 在 auto-disable 之前）。
  // 需求4 D4-8b（R2-T2 实测抓到的刷新缺口）：确认卡启用适配件后
  // plugins-changed 也会触发——登记簿（界面/基于行）必须一并刷新，
  // 否则扩展包 tab 停留在启用前的旧适配态。
  useEffect(() => {
    const unlistenPromise = import("@tauri-apps/api/event").then(({ listen }) =>
      listen("plugins-changed", () => {
        void refresh();
        refreshExtGui();
      }),
    );
    return () => {
      void unlistenPromise.then((fn) => fn());
    };
  }, [refresh, refreshExtGui]);

  return {
    result,
    loading,
    setLoading,
    listUnreadable,
    mcpHealth,
    extInstalled,
    setExtInstalled,
    extInstalledUnreadable,
    setExtInstalledUnreadable,
    extInstalledLoaded,
    extVersions,
    setExtVersions,
    extPins,
    skillLedger,
    setSkillLedger,
    skillLedgerUnreadable,
    setSkillLedgerUnreadable,
    skillPreexisting,
    piindexMeta,
    extGui,
    pluginDeps,
    refresh,
    refreshExtGui,
    extSources,
  };
}
