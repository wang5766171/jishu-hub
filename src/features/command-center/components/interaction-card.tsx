/**
 * 往来卡片（v0.10.3 需求2 前半）——主智能体和执行者的每一次往来在对话流里的样子。
 * 会话插件 `session.command-center-interaction` 的内容件（内核里只放描述符，同方案卡片）。
 *
 * 接管代码块语言 `jishu-interaction`（`rust:command_center/interaction_cards.rs`）：读会话时引擎把
 * 往来记录（方向 / 类型 / 哪一步 / 对方 / 内容全文照实）按「相邻同向同类」合成一组，写成一条只有
 * 这种代码块的助手消息——卡片在这里画出来。
 *
 * - **默认折叠**：只显示折叠行（后端合成好的那一句，「给 codex 发送了 3 条消息（第 3 步）」），
 *   灰底小字（确认19）。
 * - **「展开 / 收起」固定在卡片右上角、字样醒目**（确认19 / 你圈的截图的教训：不再跟在正文末尾）。
 * - 展开后每一条的行头与全文放在**限高的框里滚动**；调度动作的卡片带最终结果——成了显示结果，
 *   没成显示原因（调度动作带结果的口径），受理中的如实写受理中。
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { CircleDashed, Inbox, Send } from "lucide-react";
import { cn } from "@/lib/utils";

/** 卡片 JSON 里的一条往来（后端 `interaction_cards.rs` 的 CardEntry，camelCase 对前端）。 */
interface CardEntry {
  id?: number;
  at?: number;
  detail?: unknown;
  summary?: unknown;
  content?: unknown;
  resultState?: unknown;
  resultNote?: unknown;
}

/** 卡片 JSON（后端 `interaction_cards.rs` 的 CardDoc）。 */
interface CardDoc {
  v?: unknown;
  direction?: unknown;
  kind?: unknown;
  title?: unknown;
  entries?: unknown;
}

const RESULT_STATES = new Set(["pending", "ok", "failed"]);

/**
 * 方向图标（批次03 反馈）：发送 / 接收 / 中性三向映射——`to_executor` 主会话给执行者
 * 发送 / 派活 / 带话用发送类（Send）、`from_executor` 收到执行者的结果上报用接收类
 * （Inbox）、`none`（复核、调度动作等主智能体自己的事）用中性（CircleDashed）；未知
 * direction 落中性。lucide-react 现有依赖，尺寸按需求16 图标规矩（h-3.5 w-3.5），
 * 带可访问名（role="img" + aria-label）。占位 E(需求2)-15。
 *
 * 对齐（批次04 反馈）：三枚图标的墨迹在 24×24 视口里质心不同（Send 航线偏上 y≈10.1、
 * Inbox 托盘沉底 y≈13.9、CircleDashed 居中 y=12.0，描边长度加权实测），而图标盒子在
 * items-start 行里顶对齐——14px 盒中心比首行行盒中心（text-xs 16 / 16.5px）系统性
 * 偏高 ≈1.25px，叠上墨迹偏差就成了「有的偏高、有的偏低、三向各不一样」。修法：
 * 统一套一套首行高对齐容器（h-4 ≈ 行盒，容器内 items-center 垂直居中到首行中心，
 * 行容器保持 items-start——标题可换行 / 条目多行，图标贴首行）；Send / Inbox 按墨迹
 * 质心各补 1px 光学位移（`optical`，有证据才补、集中在下表）。占位 E(需求2)-16 ~ E(需求2)-17。
 */
const DIRECTION_SPECS = {
  // Send 墨迹质心 y≈10.1（视口中心 12）→ 偏上 ≈1.1px @14px，往下压 1px。
  to_executor: {
    icon: Send,
    labelKey: "commandCenter.interactionCard.dirToExecutor",
    optical: "translate-y-[1px]",
  },
  // Inbox 托盘沉底（质心 y≈13.9）→ 偏下 ≈1.1px，往上提 1px。
  from_executor: {
    icon: Inbox,
    labelKey: "commandCenter.interactionCard.dirFromExecutor",
    optical: "-translate-y-[1px]",
  },
  // CircleDashed 八段等分圆弧，质心居中，不补位移。
  none: { icon: CircleDashed, labelKey: "commandCenter.interactionCard.dirInternal", optical: "" },
} as const;

function DirectionIcon({ direction }: { direction: unknown }) {
  const { t } = useTranslation();
  const spec =
    (typeof direction === "string" && DIRECTION_SPECS[direction as keyof typeof DIRECTION_SPECS]) ||
    DIRECTION_SPECS.none;
  const Icon = spec.icon;
  return (
    <span data-interaction-direction-icon="" className="flex h-4 w-3.5 shrink-0 items-center">
      <Icon
        role="img"
        aria-label={t(spec.labelKey)}
        className={cn("h-3.5 w-3.5 text-muted-foreground/70", spec.optical)}
      />
    </span>
  );
}

/** 解卡片 JSON；不是一张卡（认不出 direction / title）返回 null。 */
export function parseInteractionCard(code: string): CardDoc | null {
  try {
    const doc = JSON.parse(code) as CardDoc;
    if (
      typeof doc?.direction === "string" &&
      typeof doc?.title === "string" &&
      Array.isArray(doc?.entries)
    ) {
      return doc;
    }
    return null;
  } catch {
    return null;
  }
}

/** 一条往来的结果行：成了带结果一句，没成带原因，受理中如实写（调度动作带结果的口径）。 */
function EntryResult({ state, note }: { state: string; note?: string }) {
  const { t } = useTranslation();
  const trimmed = (note ?? "").trim();
  if (state === "pending") {
    return (
      <p data-interaction-result="pending" className="mt-0.5 text-2xs text-muted-foreground/80">
        {t("commandCenter.interactionCard.resultPending")}
      </p>
    );
  }
  if (state === "ok") {
    return (
      <p
        data-interaction-result="ok"
        className="mt-0.5 text-2xs text-(--state-ok-ink,--success-ink)"
      >
        {trimmed
          ? t("commandCenter.interactionCard.resultOk", { note: trimmed })
          : t("commandCenter.interactionCard.resultOkPlain")}
      </p>
    );
  }
  return (
    <p
      data-interaction-result="failed"
      className="mt-0.5 text-2xs text-(--state-error-ink,--destructive-ink)"
    >
      {t("commandCenter.interactionCard.resultFailed", { note: trimmed || "没有说明原因" })}
    </p>
  );
}

/**
 * 往来卡片：折叠一行灰底小字，右上角「展开 / 收起」，展开后限高框滚动。
 *
 * `reserveCopyZone`（批次03 反馈）：会话里卡片外面套代码块外壳（`CodeBlockShell`，
 * v0.10.2 需求12）——右下角钉一颗 absolute 复制按钮；折叠后只剩一行的卡片，那颗按钮
 * （z-10）正好盖在贴行右缘的「展开」上、还先吃点击。开启后头行让出复制按钮的占位
 * （pr-8 > 按钮 24px + 右缩进 6px），两颗都可见可点，不藏任何一颗。只在会话插件的
 * 挂载件上开（回放与直播同经外壳，两路同构）；看板动态 / 步骤卡直挂组件、外面没有
 * 外壳，不缩进、像素不动。占位 E(需求2)-14。
 */
export function InteractionCard({ code, reserveCopyZone = false }: { code: string; reserveCopyZone?: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const doc = parseInteractionCard(code);
  if (!doc || typeof doc.title !== "string") {
    // 认不出的内容不画（照普通代码块显示，由外层决定）；不能画成一张空卡。
    return null;
  }
  const entries = (doc.entries as CardEntry[]).filter(
    (entry) => typeof entry?.summary === "string" || typeof entry?.content === "string",
  );
  return (
    <div
      data-interaction-card={doc.direction}
      data-interaction-kind={doc.kind}
      className="my-1 rounded-md border border-l2 bg-fill px-2.5 py-1.5 text-xs text-muted-foreground"
    >
      {/* 折叠行 + 右上角的「展开 / 收起」：固定在卡片右上角（确认19），字样醒目、好点；
          行首方向图标（批次03 反馈，折叠行就能看出这组往来是发给谁 / 收自谁）。 */}
      <div className={cn("flex items-start justify-between gap-2", reserveCopyZone && "pr-8")}>
        <div className="flex min-w-0 flex-1 items-start gap-1.5">
          <DirectionIcon direction={doc.direction} />
          <p className="min-w-0 flex-1 break-words leading-snug" data-interaction-title="">
            {doc.title}
          </p>
        </div>
        {entries.length > 0 && (
          <button
            type="button"
            data-interaction-expand=""
            aria-expanded={open}
            className="shrink-0 rounded px-1 font-medium text-foreground/90 underline underline-offset-2 transition-fast hover:text-foreground"
            onClick={() => setOpen((value) => !value)}
          >
            {t(open ? "commandCenter.interactionCard.collapse" : "commandCenter.interactionCard.expand")}
          </button>
        )}
      </div>
      {open && (
        <div
          data-interaction-entries=""
          className="mt-1.5 max-h-60 space-y-2 overflow-y-auto border-t border-l2 pt-1.5"
        >
          {entries.map((entry, index) => {
            const summary = typeof entry.summary === "string" ? entry.summary : "";
            const content = typeof entry.content === "string" ? entry.content : "";
            const state = typeof entry.resultState === "string" && RESULT_STATES.has(entry.resultState)
              ? entry.resultState
              : null;
            const note = typeof entry.resultNote === "string" ? entry.resultNote : undefined;
            return (
              <div
                key={typeof entry.id === "number" ? entry.id : index}
                data-interaction-entry={typeof entry.detail === "string" ? entry.detail : "unknown"}
              >
                {/* 条目行首同款方向图标（批次03 反馈：展开后的组内条目也看得出方向）。 */}
                <div className="flex items-start gap-1.5">
                  <DirectionIcon direction={doc.direction} />
                  <div className="min-w-0 flex-1">
                    {summary && <p className="font-medium text-foreground/80">{summary}</p>}
                    {content && (
                      <p className="mt-0.5 whitespace-pre-wrap break-words leading-snug">{content}</p>
                    )}
                    {state && <EntryResult state={state} note={note} />}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** 判断一段代码块内容是不是往来卡片（描述符的 detect 用）。 */
export function isInteractionCardCode(code: string): boolean {
  return parseInteractionCard(code) !== null;
}

export const interactionCardClasses = cn;
