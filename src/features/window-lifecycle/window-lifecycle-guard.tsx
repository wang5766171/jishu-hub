/**
 * v0.10.0 需求7：关闭窗口 / 退出的确认弹窗（全局挂载在 app 根部，引导页期间也在）。
 *
 * 首次关闭——用户原话：「首次关闭，支持最小化到托盘，默认支持记住此操作，可以取消勾选，设置中支持调整此设置」
 *   后端把关闭事件拦下后发 `close-requested`；这里弹「最小化到托盘 / 直接退出」+「记住我的选择」
 *   （默认勾上），把选择交回后端（`resolve_close_request`）。点「取消」= 窗口留着不动。
 * 退出保护——用户原话：「在退出的时候判断当前有没有正在执行的任务，如果有的话弹窗提醒」
 *   后端汇总「正在执行」的清单（指挥台里执行中的步骤 + 有回合在跑的会话），非空就发
 *   `quit-confirm-requested`；这里列出来让人选「继续等待 / 仍然退出」，带上一次性令牌交回后端。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { userFacingError } from "@/lib/user-facing-error";
import { devLog } from "@/lib/dev-log";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cancelQuit, confirmQuit, resolveCloseRequest, type QuitConfirmRequest } from "./api";

interface CloseRequestedPayload {
  trayUnavailable?: boolean;
}

interface QuitConfirmPayload {
  token?: string;
  items?: QuitConfirmRequest["items"];
  stepsAutoResume?: boolean;
}

/** StrictMode 安全的事件订阅（与 app.tsx 的 desktop-notify-click 同款）。 */
function useAppEvent<T>(name: string, onEvent: (payload: T) => void) {
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    listen<T>(name, (event) => {
      if (!cancelled) onEvent(event.payload);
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
    // 订阅只按事件名建一次；回调换成了也不重订（回调里只读 ref 安全）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name]);
}

export function WindowLifecycleGuard() {
  const { t } = useTranslation();
  const [closeRequest, setCloseRequest] = useState<{ trayUnavailable: boolean } | null>(null);
  const [remember, setRemember] = useState(true);
  const [closeBusy, setCloseBusy] = useState(false);
  const [closeError, setCloseError] = useState<string | null>(null);
  const [quitRequest, setQuitRequest] = useState<QuitConfirmRequest | null>(null);
  const [quitBusy, setQuitBusy] = useState(false);
  const [quitError, setQuitError] = useState<string | null>(null);

  useAppEvent<CloseRequestedPayload | null>("close-requested", (payload) => {
    setRemember(true);
    setCloseError(null);
    setCloseRequest({ trayUnavailable: payload?.trayUnavailable === true });
  });

  useAppEvent<QuitConfirmPayload | null>("quit-confirm-requested", (payload) => {
    if (!payload?.token) return;
    setQuitError(null);
    setQuitRequest({
      token: payload.token,
      items: payload.items ?? [],
      stepsAutoResume: payload.stepsAutoResume === true,
    });
  });

  const submitClose = async (choice: "tray" | "quit") => {
    setCloseBusy(true);
    setCloseError(null);
    try {
      await resolveCloseRequest(choice, remember);
      setCloseRequest(null);
    } catch (err) {
      setCloseError(userFacingError(err));
    } finally {
      setCloseBusy(false);
    }
  };

  const keepWaiting = async () => {
    const token = quitRequest?.token;
    setQuitRequest(null);
    if (!token) return;
    try {
      await cancelQuit(token);
    } catch (err) {
      devLog("ipc", "Failed to cancel quit:", err);
    }
  };

  const quitAnyway = async () => {
    if (!quitRequest) return;
    setQuitBusy(true);
    setQuitError(null);
    try {
      await confirmQuit(quitRequest.token);
      setQuitRequest(null);
    } catch (err) {
      setQuitError(userFacingError(err));
    } finally {
      setQuitBusy(false);
    }
  };

  return (
    <>
      <Dialog
        open={closeRequest !== null}
        onOpenChange={(open) => {
          if (!open) setCloseRequest(null);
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
          {closeRequest?.trayUnavailable && (
            <p className="text-xs text-(--state-err-ink)">{t("window.trayUnavailable")}</p>
          )}
          {closeError && <p className="text-xs text-(--state-err-ink)">{closeError}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={closeBusy} onClick={() => setCloseRequest(null)}>
              {t("common.cancel")}
            </Button>
            <Button type="button" variant="outline" data-close-choice="quit" disabled={closeBusy} onClick={() => void submitClose("quit")}>
              {t("window.closeQuit")}
            </Button>
            <Button
              type="button"
              data-close-choice="tray"
              disabled={closeBusy || closeRequest?.trayUnavailable === true}
              onClick={() => void submitClose("tray")}
            >
              {t("window.closeTray")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={quitRequest !== null}
        onOpenChange={(open) => {
          if (!open) void keepWaiting();
        }}
      >
        <DialogContent showCloseButton={false} data-quit-dialog="">
          <DialogHeader>
            <DialogTitle>{t("window.quitTitle")}</DialogTitle>
            {/* 清单里的任务步骤下次启动会自动接着跑（指挥台「重启后自动重试」开着）时换一种说法：
                默认那句说的是「不会自动接着跑」，对不上（v0.10.0 一页纸批注第 7 条）。 */}
            <DialogDescription data-quit-desc="">
              {t(quitRequest?.stepsAutoResume ? "window.quitDescStepsResume" : "window.quitDesc")}
            </DialogDescription>
          </DialogHeader>
          <ul className="max-h-48 list-disc space-y-1 overflow-y-auto pl-5 text-sm" data-quit-items="">
            {(quitRequest?.items ?? []).map((item, index) => (
              <li key={`${item.kind}-${index}`}>
                <span className="font-medium">{item.title}</span>
                <span className="text-muted-foreground"> — {item.detail}</span>
              </li>
            ))}
          </ul>
          {quitError && <p className="text-xs text-(--state-err-ink)">{quitError}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={quitBusy} onClick={() => void keepWaiting()}>
              {t("window.quitWait")}
            </Button>
            <Button type="button" variant="destructive" data-quit-confirm="" disabled={quitBusy} onClick={() => void quitAnyway()}>
              {t("window.quitAnyway")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
