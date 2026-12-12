// v0.10.1 需求5 S4：推荐块的分段——流式占位与写坏的块。
import { describe, expect, it, vi } from "vitest";

const devLog = vi.fn();
vi.mock("@/lib/dev-log", () => ({ devLog: (...args: unknown[]) => devLog(...args) }));

import { extractEquipSegments } from "./equip-segments";
import { blockSearchText } from "./session-search-text";

const OPEN = "<JISHU-EQUIP-RECOMMEND>";
const CLOSE = "</JISHU-EQUIP-RECOMMEND>";

describe("extractEquipSegments（组套协议块解析）", () => {
  it("纯文本无块 → 单文本段", () => {
    const segs = extractEquipSegments("普通回复");
    expect(segs).toHaveLength(1);
    expect(segs[0].type).toBe("text");
  });

  it("完整块 → 文本 + 推荐 + 文本三段，payload 解析无损", () => {
    const payload = {
      items: [{ ref: "curated:pi-lens", reason: "你要做代码体检" }],
      profile: { scene: "programming", keywords: ["体检"] },
    };
    const segs = extractEquipSegments(`开头说明\n\n${OPEN}${JSON.stringify(payload)}${CLOSE}\n\n结尾`);
    expect(segs).toHaveLength(3);
    expect(segs[0]).toEqual({ type: "text", content: "开头说明" });
    expect(segs[1]).toEqual({ type: "recommend", payload });
    expect(segs[2]).toEqual({ type: "text", content: "结尾" });
  });

  it("流式半写（有起始标记、没有闭合标记）→ 收进占位，不画原文", () => {
    const segs = extractEquipSegments('说明\n' + OPEN + '{"items":[{"ref":"curated:p');
    expect(segs).toEqual([{ type: "text", content: "说明" }, { type: "recommend-pending" }]);
    // 刚起了个头、还没写正文，也是占位。
    expect(extractEquipSegments("说明\n" + OPEN)).toEqual([
      { type: "text", content: "说明" },
      { type: "recommend-pending" },
    ]);
    expect(extractEquipSegments(OPEN)).toEqual([{ type: "recommend-pending" }]);
    // 写完的下一帧：换成推荐段。
    const done = extractEquipSegments('说明\n' + OPEN + '{"items":[{"ref":"curated:pi-lens","reason":"r"}]}' + CLOSE);
    expect(done[1].type).toBe("recommend");
  });

  it("正文里提到标记本身（不像推荐块）→ 仍按文本处理", () => {
    const text = `输出 ${OPEN}…${CLOSE} 这样的块就可以`;
    const segs = extractEquipSegments(text);
    expect(segs.every((s) => s.type === "text")).toBe(true);
  });

  it("块内 JSON 非法 → 不画这块只留文本，并在开发日志里记一条", () => {
    devLog.mockClear();
    const segs = extractEquipSegments(OPEN + "不是JSON" + CLOSE + "后续文本");
    expect(segs).toEqual([{ type: "text", content: "后续文本" }]);
    expect(devLog).toHaveBeenCalledTimes(1);
    expect(String(devLog.mock.calls[0][1])).toContain("写坏");
  });

  it("块里没有条目 → 不渲染，也记一条", () => {
    devLog.mockClear();
    expect(extractEquipSegments(OPEN + '{"items":[]}' + CLOSE)).toEqual([]);
    expect(devLog).toHaveBeenCalledTimes(1);
  });
});

describe("标记名写短了也认（真机上模型两次写成 JISHU-EQUIP-RECOMM）", () => {
  const payload = { items: [{ ref: "skillhub:e2e-validation", reason: "贴合这条任务" }] };
  const SHORT_OPEN = "<JISHU-EQUIP-RECOMM>";
  const SHORT_CLOSE = "</JISHU-EQUIP-RECOMM>";

  it("前后都写短了、前后一致 → 照常出卡，前后的文字都在", () => {
    const segs = extractEquipSegments(`顺带推荐给你\n${SHORT_OPEN}${JSON.stringify(payload)}${SHORT_CLOSE}\n装不装都行`);
    expect(segs).toEqual([
      { type: "text", content: "顺带推荐给你" },
      { type: "recommend", payload },
      { type: "text", content: "装不装都行" },
    ]);
  });

  it("起始写短了、结束写全了（前后不一致）→ 也出卡", () => {
    const segs = extractEquipSegments(`${SHORT_OPEN}${JSON.stringify(payload)}${CLOSE}`);
    expect(segs).toEqual([{ type: "recommend", payload }]);
  });

  it("写短了、还没写完 → 占位，不画原文", () => {
    expect(extractEquipSegments(`说明\n${SHORT_OPEN}{"items":[{"ref":"curated:se`)).toEqual([
      { type: "text", content: "说明" },
      { type: "recommend-pending" },
    ]);
    expect(extractEquipSegments(SHORT_OPEN)).toEqual([{ type: "recommend-pending" }]);
  });

  it("写短了的块里 JSON 写坏了 → 和写对的名字一样：不画这块、记一条", () => {
    devLog.mockClear();
    expect(extractEquipSegments(`${SHORT_OPEN}不是JSON${SHORT_CLOSE}后续文本`)).toEqual([{ type: "text", content: "后续文本" }]);
    expect(devLog).toHaveBeenCalledTimes(1);
    expect(String(devLog.mock.calls[0][1])).toContain("写坏");
  });

  it("别的内部标记不当推荐块（只认 JISHU-EQUIP-RECOMM 开头的）", () => {
    const text = `<JISHU-EQUIP-REPLY>${JSON.stringify(payload)}</JISHU-EQUIP-REPLY>`;
    expect(extractEquipSegments(text)).toEqual([{ type: "text", content: text }]);
    // 小写的不认：标记的规矩是大写。
    expect(extractEquipSegments(`<jishu-equip-recommend>${JSON.stringify(payload)}</jishu-equip-recommend>`)[0].type).toBe("text");
  });

  it("搜索文本：写短了的块也不进去", () => {
    const text = blockSearchText(
      { type: "text", text: `说明\n${SHORT_OPEN}{"items":[{"ref":"curated:secret-ref","reason":"不显示的理由"}]}${SHORT_CLOSE}` },
      "assistant",
    );
    expect(text).toContain("说明");
    expect(text).not.toContain("secret-ref");
    expect(text).not.toContain("不显示的理由");
    expect(text).not.toContain("JISHU-EQUIP-RECOMM");
  });
});

describe("搜索文本（与渲染同一个分段）", () => {
  it("推荐块与占位都不进搜索文本；占位那一段没有原文可被搜到", () => {
    const partial = "先看一下\n" + OPEN + '{"items":[{"ref":"curated:secret-ref","reason":"不显示的理由"';
    const text = blockSearchText({ type: "text", text: partial }, "assistant");
    expect(text).toContain("先看一下");
    expect(text).not.toContain("secret-ref");
    expect(text).not.toContain("不显示的理由");
    expect(text).not.toContain("JISHU-EQUIP-RECOMMEND");
  });
});
