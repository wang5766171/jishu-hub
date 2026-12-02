/**
 * v0.10.0 需求7：首次关闭弹窗（全局挂载在 app 根部，引导页期间也在）。
 * 用户原话：「首次关闭，支持最小化到托盘，默认支持记住此操作，可以取消勾选，设置中支持调整此设置」
 *
 * 后端把关闭事件拦下后发 `close-requested`；这里弹「最小化到托盘 / 直接退出」+「记住我的选择」
 * （默认勾上），把选择交回后端（`resolve_close_request`）。点「取消」= 窗口留着不动。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { userFacingError } from "@/lib/user-facing-error";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { resolveCloseRequest } from "./api";

interface CloseRequestedPayload {
  trayUnavailable?: boolean;
}

export function WindowLifecycleGuard() {
  const { t } = useTranslation();
  const [request, setRequest] = useState<{ trayUnavailable: boolean } | null>(null);
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // StrictMode 安全的订阅写法（与 app.tsx 的 desktop-notify-click 同款）
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    listen<CloseRequestedPayload | null>("close-requested", (event) => {
      if (cancelled) return;
      setRemember(true);
      setError(null);
      setRequest({ trayUnavailable: event.payload?.trayUnavailable === true });
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const submit = async (choice: "tray" | "quit") => {
    setBusy(true);
    setError(null);
    try {
      await resolveCloseRequest(choice, remember);
      setRequest(null);
    } catch (err) {
      setError(userFacingError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) setRequest(null);
      }}
    >
      <DialogContent showCloseButton={false} data-close-dialog="">
        <DialogHeader>
          <DialogTitle>{t("window.closeTitle")}</DialogTitle>
          <DialogDescription>{t("window.closeDesc")}</DialogDescription>
        </DialogHeader>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            data-close-remember=""
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
          />
          {t("window.closeRemember")}
        </label>
        <p className="text-xs text-muted-foreground">{t("window.closeRememberHint")}</p>
        {request?.trayUnavailable && (
          <p className="text-xs text-destructive">{t("window.trayUnavailable")}</p>
        )}
        {error && <p className="text-xs text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={() => setRequest(null)}>
            {t("common.cancel")}
          </Button>
          <Button type="button" variant="outline" data-close-choice="quit" disabled={busy} onClick={() => void submit("quit")}>
            {t("window.closeQuit")}
          </Button>
          <Button
            type="button"
            data-close-choice="tray"
            disabled={busy || request?.trayUnavailable === true}
            onClick={() => void submit("tray")}
          >
            {t("window.closeTray")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
