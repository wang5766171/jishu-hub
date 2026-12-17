/**
 * 轮级三段式重组器（v0.9.5 需求4 P2）——回放侧 assistant 组的渲染条目
 * 从「块序平铺」重组为三段：
 *   ① workItems（已工作）：工具组/交互卡/思考块/阶段分隔——轮首折叠区；
 *   ② textItems（正文）：非思考 text 块——独立直出；
 *   ③ fileChanges（文件改动概览）：本轮 edit/write/delete 类工具的
 *      路径 + 增删行统计——轮尾概览卡。
 *
 * 架构定位：本模块是 view-model 层的纯函数重组（内核
 * 职责——布局归宿主）；分类卡与概览卡的渲染件走 renderers 注册表与
 * block-renderer 认领的插件接缝（后续插件可定制）。
 */
import type { RenderItem } from "@/components/sessions/message-view";
import type { ToolCall } from "@/components/observability/tool-call-card/types";
import i18n from "@/i18n";
// v0.10.2 需求12：改动清单行上的「审查」要开预览面板的变更页——diff 与工具卡
// 头部同一份算子（页面装配层的动作用它；本层只负责把算出来带在条目上）。
import { buildDiffPreview, type DiffPreview } from "@/lib/text-preview";

/** 文件改动条目（轮尾概览数据）。 */
export interface FileChangeEntry {
  path: string;
  op: "edit" | "write" | "delete";
  added: number;
  removed: number;
  /** v0.10.2 需求12：这一行「审查」（看这次改动）用的 diff——与工具卡头部同一
   *  份算子（buildDiffPreview），edit/write 可得、delete 没有。同 op:path 聚合
   *  时保留最后一次调用的 diff（最新状态；完整历史仍在折叠区工具卡里）。 */
  diff: DiffPreview | null;
}

/** 三段式轮单元。 */
export interface TurnSegments {
  /** ① 已工作（折叠区内容：工具组/交互/思考/分隔）。 */
  workItems: RenderItem[];
  /** 工作项计数（工具调用数 + 思考块数 + 交互数）。 */
  workCount: number;
  /** ② 正文块（直出）。 */
  textItems: RenderItem[];
  /** ③ 文件改动概览（无改动时为空数组）。 */
  fileChanges: FileChangeEntry[];
}

/** 判断渲染条目是否「工作内容」（归折叠区）。 */
function isWorkItem(item: RenderItem): boolean {
  if (item.kind === "tool-group" || item.kind === "interaction") return true;
  if (item.kind === "block") {
    const t = item.block.type;
    if (t === "phase_divider") {
      // v0.9.6 需求1 完善修复③（用户实测回归）：compaction / error 分隔线
      // 归正文区直出——三段式重组（v0.9.5 需求4 P2）曾把它归折叠区，而折叠
      // 区默认收起：实时链走流式气泡可见、回放链走 MessageView 被折叠吞掉
      // =「当次能看到、重启后消失」的完整根因。其余分隔线（引擎/扩展自定义的
      // 阶段块）保持折叠区。
      const phase = (item.block as { phase?: string }).phase ?? "";
      return !(phase === "compaction" || phase === "error");
    }
    return t === "thinking" || t === "tool_result";
  }
  return false;
}

/** 从工具卡提取文件改动（edit/write/delete 类 + diff 统计）。 */
function extractFileChange(call: ToolCall): FileChangeEntry | null {
  if (call.kind !== "file_edit" && call.kind !== "file_write" && call.kind !== "file_delete") {
    return null;
  }
  const op: FileChangeEntry["op"] =
    call.kind === "file_edit" ? "edit" : call.kind === "file_write" ? "write" : "delete";
  const path =
    (call.input["file_path"] as string) ??
    (call.input["path"] as string) ??
    (call.input["filePath"] as string) ??
    "";
  if (!path) return null;
  const stats = call.view as { changesStat?: { added: number; removed: number } } | undefined;
  return {
    path,
    op,
    added: stats?.changesStat?.added ?? countDiffLines(call, "+"),
    removed: stats?.changesStat?.removed ?? countDiffLines(call, "-"),
    // 与工具卡头部同口径：只有 edit/write 构造 diff（delete 没有可比对的改动）。
    diff:
      call.kind === "file_edit" || call.kind === "file_write" ? buildDiffPreview(call.input) : null,
  };
}

/** 从 output 的 diff 文本兜底统计增删行（view 未带 changesStat 时）。 */
function countDiffLines(call: ToolCall, sign: "+" | "-"): number {
  const output = call.output ?? "";
  let n = 0;
  for (const line of output.split("\n")) {
    if (line.startsWith(sign) && !line.startsWith(sign + sign)) n += 1;
  }
  return n;
}

/** 重组：平铺 items → 三段。正文保持原相对顺序。 */
export function buildTurnSegments(items: RenderItem[]): TurnSegments {
  const workItems: RenderItem[] = [];
  const textItems: RenderItem[] = [];
  const changeMap = new Map<string, FileChangeEntry>();

  for (const item of items) {
    if (isWorkItem(item)) {
      workItems.push(item);
      if (item.kind === "tool-group") {
        for (const call of item.calls) {
          const change = extractFileChange(call);
          if (!change) continue;
          const key = `${change.op}:${change.path}`;
          const prev = changeMap.get(key);
          if (prev) {
            prev.added += change.added;
            prev.removed += change.removed;
            // 需求12：diff 保留最新一次调用的（行上的「审查」看的是文件现在的改动）。
            prev.diff = change.diff;
          } else {
            changeMap.set(key, { ...change });
          }
        }
      }
    } else {
      textItems.push(item);
    }
  }

  let workCount = 0;
  for (const item of workItems) {
    if (item.kind === "tool-group") workCount += item.calls.length;
    else workCount += 1;
  }

  return { workItems, workCount, textItems, fileChanges: [...changeMap.values()] };
}

/** 概览行摘要（N 个文件 · +a/−r）。三轮评审 P1-6：文案走 i18n（非组件
 * 语境用实例直取）。 */
export function fileChangesSummary(changes: FileChangeEntry[]): string {
  if (changes.length === 0) return "";
  let added = 0;
  let removed = 0;
  for (const c of changes) {
    added += c.added;
    removed += c.removed;
  }
  const parts = [i18n.t("turnGroup.fileCount", { count: changes.length, defaultValue: "" })];
  if (added || removed) parts.push(`+${added}/−${removed}`);
  return parts.join(" · ");
}
