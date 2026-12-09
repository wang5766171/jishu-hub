// v0.10.1 需求5 F1：装后引导卡的全局出口。
//
// 「装完有下文」——装了什么 / 要不要配置 / 怎么用——从建议条、推荐卡、市场的
// 推荐组合与单品安装、安装引导装完，走的都是同一个出口：`showInstallGuide`。
// 卡片的宿主挂在应用层，一处；一次一张，后来的追加到同一张（不叠卡）。
// 此前显示逻辑写在市场页里，只有「市场页单品安装」会触发——跟着推荐装的四条路
// 装完只有一句「安装完成」。
//
// 只知道 ref 的调用方（执行器收尾、插件中心「怎么用」）用 `collectGuideInfo` 把
// ref 解成卡片要的信息：官方件取市场清单，技能补取一次详情，扩展取扩展库说明。

import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { invokeCommand } from "@/hooks/use-invoke";
import i18n from "@/i18n";
import {
  InstallGuideCard,
  type GuideKind,
  type InstallGuideInfo,
} from "@/components/market/install-guide-card";
import { buildGuiAdaptDraft } from "@/components/market/gui-adapt-draft";
import { packageKeyOf } from "./installed";

let current: InstallGuideInfo[] = [];
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): InstallGuideInfo[] {
  return current;
}

/**
 * 装完的出口：每件一行，追加到当前这一张卡上（同一件同一类型重复出现时替换
 * 旧行，不摆两行）。空数组什么都不做。
 */
export function showInstallGuide(infos: InstallGuideInfo[]): void {
  if (infos.length === 0) return;
  const next = [...current];
  for (const info of infos) {
    const at = next.findIndex((row) => row.title === info.title && row.kind === info.kind);
    if (at >= 0) next[at] = info;
    else next.push(info);
  }
  current = next;
  emit();
}

/** 关掉这张卡（插件中心回看「怎么用」也走它再开一张）。 */
export function dismissInstallGuide(): void {
  if (current.length === 0) return;
  current = [];
  emit();
}

/** 当前这张卡上的各行（没卡 = 空数组，引用稳定）。 */
export function useInstallGuide(): InstallGuideInfo[] {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** 当前这张卡上的各行（不走钩子的读法；测试与场景包用）。 */
export function peekInstallGuide(): readonly InstallGuideInfo[] {
  return current;
}

/** 宿主要用的两个跳转：到配置位、GUI 适配到会话。由应用层登记（引导页期间
 *  主界面还没挂载，登记不上——那时的「去配置」记成一次待办，主界面挂上后补跳）。 */
export interface InstallGuideActions {
  navigateConfig: () => void;
  guiAdapt: (text: string) => void;
}

const actions: { current: InstallGuideActions | null } = { current: null };
let pendingNavigateConfig = false;

export function setInstallGuideActions(next: InstallGuideActions | null): void {
  actions.current = next;
}

/** 引导页期间点了「去配置」：主界面还没挂上，记成一次待办，挂上后由应用层取走并跳转。 */
export function requestNavigateConfigLater(): void {
  pendingNavigateConfig = true;
}

/** 引导页期间点了「去配置」：主界面挂上后由应用层取走并跳转（一次性）。 */
export function takePendingNavigateConfig(): boolean {
  const pending = pendingNavigateConfig;
  pendingNavigateConfig = false;
  return pending;
}

/** 卡片的宿主：应用层挂一处。 */
export function InstallGuideHost() {
  const { t } = useTranslation();
  const infos = useInstallGuide();
  if (infos.length === 0) return null;
  return (
    <InstallGuideCard
      infos={infos}
      onNavigateConfig={() => {
        if (actions.current) actions.current.navigateConfig();
        else requestNavigateConfigLater();
      }}
      onGuiAdapt={(info) => actions.current?.guiAdapt(buildGuiAdaptDraft(t, info))}
      onClose={dismissInstallGuide}
    />
  );
}

/** 只知道 ref 时给的一点线索（执行器手里有的那些）。 */
export interface GuideHint {
  ref: string;
  title?: string;
  description?: string;
  requiresApiKey?: boolean;
  usageHint?: string;
}

interface CuratedLike {
  id: string;
  kind: string;
  title: string;
  description: string;
  usage_hint?: string;
}

interface SkillhubLike {
  slug: string;
  name: string;
  description: string;
  requires_api_key: boolean;
}

interface PiindexLike {
  name: string;
  description: string;
  npm_package: string | null;
  install_command: string;
}

interface ExtGuiLike {
  pkg_key: string;
  adapters: Array<{ plugin_id: string }>;
  gui_verdict: string;
}

function kindOfCurated(kind: string): GuideKind {
  if (kind === "pi-package") return "extension";
  if (kind === "composed" || kind === "composed-theme") return "composed";
  return "plugin";
}

function firstSentence(text: string): string {
  return text.split(/[。．!？！?\n]/)[0]?.trim() || text.slice(0, 24);
}

/** 只知道 ref：把它解成卡片要的一行。任何一步读不到都用线索兜住，不抛错。 */
export async function collectGuideInfo(hints: GuideHint[]): Promise<InstallGuideInfo[]> {
  const t = i18n.t.bind(i18n);
  const needsCurated = hints.some((h) => h.ref.startsWith("curated:"));
  const needsPi = hints.some((h) => h.ref.startsWith("pi:"));
  const [curated, piindex, extGui] = await Promise.all([
    needsCurated
      ? invokeCommand<CuratedLike[]>("market_list_curated", { scene: null }).catch(() => [] as CuratedLike[])
      : Promise.resolve([] as CuratedLike[]),
    needsPi
      ? invokeCommand<PiindexLike[]>("piindex_search", { keyword: null }).catch(() => [] as PiindexLike[])
      : Promise.resolve([] as PiindexLike[]),
    needsPi
      ? invokeCommand<ExtGuiLike[]>("extension_registry_list").catch(() => [] as ExtGuiLike[])
      : Promise.resolve([] as ExtGuiLike[]),
  ]);
  const rows: InstallGuideInfo[] = [];
  for (const hint of hints) {
    if (hint.ref.startsWith("curated:")) {
      const entry = curated.find((c) => `curated:${c.id}` === hint.ref);
      rows.push({
        title: entry?.title ?? hint.title ?? hint.ref.slice("curated:".length),
        kind: entry ? kindOfCurated(entry.kind) : "plugin",
        description: entry?.description ?? hint.description ?? "",
        usageHint: entry?.usage_hint ?? hint.usageHint,
      });
      continue;
    }
    if (hint.ref.startsWith("skillhub:")) {
      let skill: SkillhubLike | null = null;
      // 手里没有说明与要不要配置：补取一次详情。
      if (!hint.description || hint.requiresApiKey === undefined) {
        skill = await invokeCommand<SkillhubLike>("skillhub_detail", {
          slug: hint.ref.slice("skillhub:".length),
        }).catch(() => null);
      }
      const description = hint.description ?? skill?.description ?? "";
      const name = hint.title ?? skill?.name ?? hint.ref.slice("skillhub:".length);
      rows.push({
        title: name,
        kind: "skill",
        description,
        requiresApiKey: hint.requiresApiKey ?? skill?.requires_api_key ?? false,
        usageHint: hint.usageHint ?? (description ? t("market.skillFirstUse", { defaultValue: "在会话里说：使用「{{name}}」完成对应任务", name: firstSentence(description) }) : undefined),
      });
      continue;
    }
    if (hint.ref.startsWith("pi:")) {
      const source = hint.ref.slice("pi:".length);
      const key = packageKeyOf(source);
      const entry = piindex.find(
        (e) =>
          (e.npm_package && packageKeyOf(e.npm_package) === key) ||
          (e.install_command || "").replace(/^pi install\s+/, "").trim() === source,
      );
      const gui = extGui.find((e) => e.pkg_key === key);
      const providedBy = gui && gui.adapters.length > 0 ? gui.adapters[0].plugin_id : undefined;
      const noneeded = gui?.gui_verdict === "noneeded";
      rows.push({
        title: hint.title ?? entry?.name ?? source.replace(/^npm:/, ""),
        kind: "extension",
        description:
          hint.description ??
          entry?.description ??
          t("market.guideExtensionDesc", "具备后台能力，装后经 GUI 适配生成界面插件"),
        packageName: source,
        guiAdaptable: !providedBy && !noneeded,
        providedBy,
      });
      continue;
    }
    rows.push({ title: hint.title ?? hint.ref, kind: "plugin", description: hint.description ?? "" });
  }
  // 什么资料都没读到的（没有说明、没有「怎么用」）不出这一行——一张只有名字的
  // 行什么也没告诉用户。
  return rows.filter((row) => row.description.trim() !== "" || (row.usageHint ?? "").trim() !== "");
}

/** 装完一批之后调用：把装成的 ref 解成卡片行并追加到当前这张卡上。 */
export async function showGuideForRefs(hints: GuideHint[]): Promise<void> {
  try {
    showInstallGuide(await collectGuideInfo(hints));
  } catch {
    // 引导卡是装完的后续说明，读不到资料就不出——不影响已经装好的东西。
  }
}
