// 需求14：安装进度（模块级 store + hook）。
//
// 设计要点：进度挂在「这一次安装」上（模块级），不挂在组件上——市场卡、
// 会话推荐卡、新手引导、输入框建议条共用一个出口（installRef 的在途互斥，
// 同键），安装中途离开页面再回来，还在装的那张卡照样显示「安装中」（验收
// 标准 4；此前 busyIds 是组件级 state，换节点 / 重进页面就丢，只剩后端在
// 默默装）。已用时在本模块起算（点击同一拍就有），走到哪一步由后端
// `pi-install-progress` 事件驱动（payload {source, stage}，键归一与在途
// 互斥同规则：piRefOf 去版本）。
//
// 本模块只存状态与秒数，不做任何安装行为；不做百分比（下载拿不到可靠的
// 百分比）、不做取消（用户裁决 确认45）。
import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { piRefOf } from "./installed";

/** 后端进度事件的 stage 键 → 前端文案（i18n 键在两份词表都有，覆盖守卫管着）。 */
const STAGE_LABELS: Record<string, { key: string; fallback: string }> = {
  download: { key: "equip.installStageDownload", fallback: "下载" },
  probe: { key: "equip.installStageProbe", fallback: "试装载" },
  register: { key: "equip.installStageRegister", fallback: "登记" },
  install: { key: "equip.installStageInstall", fallback: "下载并登记" },
  selfcheck: { key: "equip.installStageSelfcheck", fallback: "自检" },
  disable: { key: "equip.installStageDisable", fallback: "停用冲突项" },
};

export interface InstallProgressState {
  /** 本次安装的起点（前端计时——点击即起算，不等后端事件）。 */
  startedAt: number;
  /** 当前步骤键（后端事件；未收到前是 null——显示「安装中」没有分步）。 */
  stage: string | null;
  /** 当前步骤的进入时刻。 */
  stageAt: number;
}

const progressByKey = new Map<string, InstallProgressState>();
const listeners = new Set<() => void>();

/** 与 install.ts 在途互斥同一个键（同一件的不同写法算同一件）。 */
export function installKeyOf(ref: string): string {
  return ref.startsWith("pi:") ? piRefOf(ref.slice("pi:".length)) : ref;
}

function notify(): void {
  for (const fn of [...listeners]) fn();
}

let subscribed = false;

/** 懒订阅后端进度事件（第一次安装时才挂；测试环境没有 Tauri 桥——静默
 *  失败并允许下次再试，不能让未处理的 Promise 拒绝污染 vitest 退出码）。 */
function ensureListener(): void {
  if (subscribed) return;
  subscribed = true;
  void listen<{ source: string; stage: string }>("pi-install-progress", (event) => {
    const key = installKeyOf(`pi:${event.payload.source}`);
    const cur = progressByKey.get(key);
    if (!cur) return; // 不是本会话发起的安装（重启后的迟到事件等）
    if (cur.stage === event.payload.stage) return;
    progressByKey.set(key, { ...cur, stage: event.payload.stage, stageAt: Date.now() });
    notify();
  }).catch(() => {
    subscribed = false;
  });
}

/** 安装发起（oneAtATime 起新任务）时调：同步落条目——点击同一拍就有
 *  「安装中」，同一拍内 React 重渲染。 */
export function beginInstallProgress(key: string): void {
  ensureListener();
  progressByKey.set(key, { startedAt: Date.now(), stage: null, stageAt: Date.now() });
  notify();
}

/** 安装落定（装成 / 撞名取消 / 失败都算）：清条目。 */
export function endInstallProgress(key: string): void {
  if (progressByKey.delete(key)) notify();
}

/** 测试用：读当前在途快照（不触发订阅）。 */
export function installProgressOf(key: string): InstallProgressState | null {
  return progressByKey.get(key) ?? null;
}

/** 测试用：清空全部在途（用例之间互不串）。 */
export function resetInstallProgressForTest(): void {
  progressByKey.clear();
  notify();
}

/** 步骤键 → 文案（未知键如实显示键名——后端新增步骤时前端不至于空白）。 */
export function stageLabelOf(stage: string, t: (key: string, fallback: string) => string): string {
  const hit = STAGE_LABELS[stage];
  return hit ? t(hit.key, hit.fallback) : stage;
}

/**
 * 读一件的在途进度。active 时每秒重渲染一次（已用时跳动）；stage 变化由
 * store 通知驱动。seconds 从点击起算。
 */
export function useInstallProgress(ref: string | null): {
  active: boolean;
  stage: string | null;
  stageSeconds: number;
  seconds: number;
} {
  const key = ref ? installKeyOf(ref) : null;
  const [, setVersion] = useState(0);
  const [, setTick] = useState(0);
  useEffect(() => {
    const bump = () => setVersion((v) => v + 1);
    listeners.add(bump);
    return () => {
      listeners.delete(bump);
    };
  }, []);
  const state = key ? progressByKey.get(key) ?? null : null;
  const active = state !== null;
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setTick((v) => v + 1), 1000);
    return () => clearInterval(timer);
  }, [active]);
  const now = Date.now();
  return {
    active,
    stage: state?.stage ?? null,
    stageSeconds: state ? Math.max(0, Math.floor((now - state.stageAt) / 1000)) : 0,
    seconds: state ? Math.max(0, Math.floor((now - state.startedAt) / 1000)) : 0,
  };
}
