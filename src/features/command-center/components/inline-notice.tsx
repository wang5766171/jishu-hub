/**
 * 页面内提示（v0.10.0 需求2）：指挥台零弹窗，动作结果与错误都在触它的那一块
 * 里用一行文字说明。
 */
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export type InlineNoticeTone = "error" | "info" | "success";

export function InlineNotice({
  tone,
  children,
  className,
}: {
  tone: InlineNoticeTone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <p
      role={tone === "error" ? "alert" : "status"}
      className={cn(
        "text-xs leading-snug",
        tone === "error" ? "text-(--state-err-ink)" : "text-muted-foreground",
        className,
      )}
    >
      {children}
    </p>
  );
}
