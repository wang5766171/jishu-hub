/** 开发日志中心卡（v0.10.1 需求1 B4-2：从 plugins-page.tsx 拆出来，只搬位置、不改行为）。 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Bug as BugIcon } from "lucide-react";
import { invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";
import { Badge } from "@/components/ui/badge";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { cn } from "@/lib/utils";
import { IDENTITY_BADGE } from "./model";
/**
 * v0.9.4 需求12：开发日志中心卡（用户裁决：入口放插件中心「核心引擎」分类，
 * 默认关闭、手动开启）——开关写 ~/.jishu-hub/settings.json 的 devLogForced
 *（后端权威持久化，跨启动保持），开启后生产构建同样显示会话区日志中心。
 */
export function DevLogCard() {
  const { t } = useTranslation();
  // 第三轮评审修复：开关失败显性化（修前只 console.warn——点开关无反应
  // 像按钮失灵）。hook 需渲染自身 dialogNode（e89bfe7 同款坑）。
  const { alert: alertDialog, dialogNode: alertNode } = useConfirmDialog();
  const [forced, setForced] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    invokeCommand<boolean>("get_dev_log_forced")
      .then(setForced)
      .catch(() => setForced(false));
  }, []);

  const toggle = async () => {
    if (busy || forced === null) return;
    setBusy(true);
    try {
      await invokeCommand("set_dev_log_forced", { enabled: !forced });
      setForced(!forced);
    } catch (e) {
      devLog("panel", "[dev-log] 切换失败:", e);
      void alertDialog({
        title: t("plugins.actionFailed", { defaultValue: "操作失败" }),
        description: String(e),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-l2 bg-background p-3 transition-colors hover:border-border">
      <div className="flex items-center gap-2">
        <div className="flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md bg-muted/50 text-muted-foreground">
          <BugIcon className="h-4 w-4" />
        </div>
        <span id="plugins-dev-log-card-name" className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
          {t("plugins.devLogName", { defaultValue: "开发日志中心" })}
        </span>
        {/* 开关的名字就是这张卡的名字（读屏读得出它管的是哪一项） */}
        <button
          type="button"
          role="switch"
          aria-checked={forced === true}
          aria-labelledby="plugins-dev-log-card-name"
          disabled={forced === null || busy}
          onClick={() => void toggle()}
          className={
            "relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:opacity-50 " +
            (forced ? "bg-primary" : "bg-muted-foreground/30")
          }
        >
          <span
            className={
              "absolute top-0.5 h-4 w-4 rounded-full bg-background shadow transition-all " +
              (forced ? "left-[18px]" : "left-0.5")
            }
          />
        </button>
      </div>
      {/* 徽章行（十七轮样式对齐；二十轮用户裁决：日志中心归侧边栏面板
          形态——加形态徽章，参与形态筛选联动）。 */}
      <div className="flex min-h-[16px] flex-wrap items-center gap-1">
        <Badge variant="outline" className={cn("px-1 py-0 text-2xs", IDENTITY_BADGE.core.cls)}>
          {t("plugins.coreBadge", "核心引擎")}
        </Badge>
        <Badge variant="outline" className="border-l2 px-1 py-0 text-2xs text-muted-foreground">
          {t("plugins.formSidebarPanel", "侧边栏面板")}
        </Badge>
        <span className="text-2xs text-muted-foreground">
          {t("plugins.devLogKind", { defaultValue: "调试能力" })}
        </span>
      </div>
      {/* 说明只显示两行，被截断时全文在 title 里 */}
      <p
        className="line-clamp-2 min-h-[26px] text-2xs leading-[13px] text-muted-foreground/80"
        title={t("plugins.devLogDesc", { defaultValue: "开启后显示会话区日志中心入口（含生产构建），全流程会话流转/时序日志可复制导出，便于问题排查。默认关闭。" })}
      >
        {t("plugins.devLogDesc", { defaultValue: "开启后显示会话区日志中心入口（含生产构建），全流程会话流转/时序日志可复制导出，便于问题排查。默认关闭。" })}
      </p>
      {alertNode}
    </div>
  );
}
