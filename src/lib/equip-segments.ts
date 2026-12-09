// 助手文本里的装备推荐块 → 段分割（纯函数）。
//
// 智能体在回复里输出 <JISHU-EQUIP-RECOMMEND>{json}</JISHU-EQUIP-RECOMMEND> 块（组套协议，
// 目录注入见 equip-catalog.md）。放在最底层是因为三处都要用同一个分段：消息视图按它把
// 块渲染成推荐卡；搜索文本按它只取看得见的文字段（二轮评审 R3 P2-11：块里的 JSON 不显示，
// 不能进搜索文本——此前「标题栏 2 处、页面只黄 1 处」）；推荐卡自己带 data-no-search
//（卡上的标题与理由是异步取回的另一份文字，不属于这条消息的正文）。
//
// v0.10.1 需求5 S4：
// - 流式输出时块还没写完 → 收进一个「整理中」的占位段，不把写了一半的原文画出来
//   （修前：没写完的块按普通文字显示，写完才变成卡片，中间闪一段 JSON 原文）；
// - 块里 JSON 写坏了 → 不画卡，但在开发日志里记一条（修前：无声消失，查不到）。

import { devLog } from "@/lib/dev-log";

const OPEN = "<JISHU-EQUIP-RECOMMEND>";
const CLOSE = "</JISHU-EQUIP-RECOMMEND>";

export interface EquipRecommendItem {
  ref: string;
  reason: string;
}

export interface EquipRecommendPayload {
  items: EquipRecommendItem[];
  profile?: { scene?: string; keywords?: string[] };
}

export type EquipSegment =
  | { type: "text"; content: string }
  | { type: "recommend"; payload: EquipRecommendPayload }
  /** 推荐块还没写完（流式输出中）：画占位，不画原文。 */
  | { type: "recommend-pending" };

/** 写了一半的块身像不像一个推荐块的开头（`{` 起，或者还什么都没写）。
 *  不像的（比如正文里提到了这个标记本身）不算块，按文本处理。 */
function looksLikeRecommendBody(partial: string): boolean {
  return partial === "" || partial.startsWith("{");
}

/**
 * 文本 → 段分割（推荐块 + 普通文本）。
 * 块内 JSON 非法 / 缺 items 时当普通文本；没写完的块（有起始标记、没有闭合标记）
 * 收进占位段。
 */
export function extractEquipSegments(text: string): EquipSegment[] {
  if (!text.includes(OPEN)) return [{ type: "text", content: text }];
  const segments: EquipSegment[] = [];
  let rest = text;
  for (;;) {
    const start = rest.indexOf(OPEN);
    if (start < 0) break;
    const end = rest.indexOf(CLOSE, start + OPEN.length);
    if (end < 0) {
      // 半写：块还没写完。像推荐块的就收进占位（从起始标记到文本末尾都是它）。
      if (looksLikeRecommendBody(rest.slice(start + OPEN.length).trim())) {
        const before = rest.slice(0, start);
        if (before.trim()) segments.push({ type: "text", content: before.trimEnd() });
        segments.push({ type: "recommend-pending" });
        return segments;
      }
      break;
    }
    const before = rest.slice(0, start);
    if (before.trim()) segments.push({ type: "text", content: before.trimEnd() });
    const body = rest.slice(start + OPEN.length, end).trim();
    try {
      const payload = JSON.parse(body) as EquipRecommendPayload;
      if (Array.isArray(payload.items) && payload.items.length > 0) {
        segments.push({ type: "recommend", payload });
      } else {
        devLog("capability", "equip-recommend：推荐块里没有条目，这块不渲染", { body: body.slice(0, 120) });
      }
    } catch {
      // JSON 非法：不渲染这块、不打扰用户——记一条开发日志，查得到。
      devLog("capability", "equip-recommend：推荐块 JSON 写坏了，这块不渲染", { body: body.slice(0, 120) });
    }
    rest = rest.slice(end + CLOSE.length).replace(/^\r?\n[\r\n]*/, "");
  }
  if (rest.trim()) segments.push({ type: "text", content: rest.trimEnd() });
  return segments;
}
