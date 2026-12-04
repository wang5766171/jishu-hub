/**
 * 任务产物的计算（v0.10.0 公司实测反馈轮第 13 条，用户：「任务指挥台增加产物查询，分批次呈现产物
 * 内容」）。
 *
 * 规则只有会话页产物中心那一份，这里不另抄：
 * - `extractArtifactPathsFromRawMessages`——哪些工具调用算产物（写文件类才算，浏览 / 引用类不算）、
 *   相对路径按项目根补全、同一个文件只留一个；
 * - `buildPathLedger`——智能体用 mv / cp 挪过的话，显示最终落位。
 * 后端（`command_center_artifacts`）只给「每个步骤会话里的工具调用」；这里把它喂给上面两个算子，
 * 再按「批次 → 步骤」归组。
 */
import { extractArtifactPathsFromRawMessages, resolveAgainstProject } from "@/features/session-kernel/capabilities/sources/artifact-index";
import { buildPathLedger, resolveLedgerPath } from "@/features/session-kernel/plugins/builtin/artifacts-ledger";
import { artifactKind, type ArtifactKind } from "@/features/session-kernel/plugins/builtin/artifact-preview";
import type { CommandCenterStep, StepToolCall, StepToolCalls, TaskDetail } from "./types";

/** 一个产物文件（落在某一步名下）。 */
export interface TaskArtifact {
  /** 最终位置（正斜杠；相对路径已按项目根补全）。 */
  file: string;
  /** 给人看的路径：在项目根下写相对路径，否则写全路径。 */
  rel: string;
  name: string;
  kind: ArtifactKind;
  stepId: string;
  projectPath: string;
}

/** 一步的产物；会话读不到时 `unreadable` 带原因。 */
export interface ArtifactStep {
  step: CommandCenterStep;
  files: TaskArtifact[];
  unreadable: string | null;
}

/** 一批的产物。 */
export interface ArtifactBatch {
  no: number;
  /** 人对这一批的要求；第 1 批为 null。 */
  instruction: string | null;
  steps: ArtifactStep[];
}

/** 在项目根下就写相对路径，否则写全路径。 */
export function displayPath(file: string, projectPath: string): string {
  const root = projectPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const full = file.replace(/\\/g, "/");
  if (root && full.toLowerCase().startsWith(`${root.toLowerCase()}/`)) return full.slice(root.length + 1);
  return full;
}

function blocksOf(calls: StepToolCall[]): Array<{ type: string; name: string; input: unknown }> {
  return calls.map((call) => ({ type: "tool_use", name: call.name, input: call.input }));
}

const ABSOLUTE = /^([a-zA-Z]:[\\/]|\\\\|\/)/;

/** 一步会话里产出的文件（会话读不到 → 空）。 */
export function filesOfStep(step: CommandCenterStep, calls: StepToolCalls): TaskArtifact[] {
  if (calls.error !== null) return [];
  const blocks = blocksOf(calls.calls);
  // 台账带上项目根：智能体常按项目根写相对路径（write docs/a.md、mv docs/a.md docs/b.md），台账和
  // 产物清单才在同一个位置口径上，移动规则追得到、也不会被「同名最后写入」改写回相对的。
  const ledger = buildPathLedger([{ blocks }], step.project_path);
  const seen = new Set<string>();
  const out: TaskArtifact[] = [];
  for (const raw of extractArtifactPathsFromRawMessages([{ content: blocks }], step.project_path)) {
    const moved = resolveLedgerPath(raw, ledger) ?? raw;
    const file = ABSOLUTE.test(moved) ? moved : resolveAgainstProject(moved, step.project_path);
    const key = file.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      file,
      rel: displayPath(file, step.project_path),
      name: file.split("/").pop() ?? file,
      kind: artifactKind(file),
      stepId: step.id,
      projectPath: step.project_path,
    });
  }
  return out;
}

/**
 * 按「批次 → 步骤」归组。没会话的步骤（还没开跑）与没有产物的步骤不出；会话读不到的步骤留着、
 * 带原因。后端多给的不属于这个任务的步骤号丢掉。
 */
export function groupArtifacts(detail: TaskDetail, calls: StepToolCalls[]): ArtifactBatch[] {
  const byStep = new Map(calls.map((entry) => [entry.step_id, entry]));
  const picked: ArtifactStep[] = [];
  for (const step of [...detail.steps].sort((a, b) => a.position - b.position)) {
    const own = byStep.get(step.id);
    if (!own) continue;
    if (own.error !== null) {
      picked.push({ step, files: [], unreadable: own.error });
      continue;
    }
    const files = filesOfStep(step, own);
    if (files.length === 0) continue;
    picked.push({ step, files, unreadable: null });
  }
  const byBatch = new Map<number, ArtifactStep[]>();
  for (const entry of picked) {
    const list = byBatch.get(entry.step.batch_no) ?? [];
    list.push(entry);
    byBatch.set(entry.step.batch_no, list);
  }
  return [...byBatch.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([no, steps]) => ({
      no,
      instruction: detail.batches.find((batch) => batch.no === no)?.instruction ?? null,
      steps,
    }));
}
