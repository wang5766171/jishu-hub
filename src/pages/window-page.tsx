/**
 * 「窗口」设置页（v0.10.1 需求1 E-1）：「关闭窗口时」三选一。
 * 原来是外观页底部的一组（v0.10.0 需求7 先放在那里），这次提出来和外观平级——它管的是窗口怎么关，
 * 和长什么样不是一回事。设置项自己还是那一个组件（features/window-lifecycle），这里只是给它一页。
 */
import { useTranslation } from "react-i18next";
import { CloseBehaviorSetting } from "@/features/window-lifecycle/close-behavior-setting";

export function WindowPage() {
  const { t } = useTranslation();
  return (
    <div className="max-w-(--settings-content-max-w) space-y-6 p-6" data-window-page="">
      <div>
        {/* 页面标题比二级标题再大一档（18 对 16 像素），和外观页同一档 */}
        <h2 className="text-lg font-semibold">{t("manage.menuWindow")}</h2>
        <p className="mt-1 text-xs text-muted-foreground">{t("manage.pageDescWindow")}</p>
      </div>
      <CloseBehaviorSetting showGroupTitle={false} />
    </div>
  );
}
