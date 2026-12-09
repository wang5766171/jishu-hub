// v0.10.1 需求5 G1：「我的场景」——安装引导步骤②选的场景，在这里也能改。
// 场景只服务人在操作的地方：插件市场的推荐行按它排序、没有项目时按场景回落；
// 重开安装引导时场景卡回填。自动推荐（建议条 / 推荐卡）不看场景。

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invokeCommand } from "@/hooks/use-invoke";
import { userFacingError } from "@/lib/user-facing-error";
import { PLUGIN_SCENES } from "@/lib/plugin-scenes";
import { cn } from "@/lib/utils";

export function MyScenesBlock() {
  const { t } = useTranslation();
  const [selected, setSelected] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const scenes = PLUGIN_SCENES.filter((s) => s.id !== "custom");

  useEffect(() => {
    let cancelled = false;
    void invokeCommand<string[] | null>("get_onboarding_scenes")
      .then((scenes) => {
        if (!cancelled) setSelected(Array.isArray(scenes) ? scenes : []);
      })
      .catch(() => {
        if (!cancelled) setSelected([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const toggle = async (id: string) => {
    if (selected === null) return;
    const next = selected.includes(id) ? selected.filter((s) => s !== id) : [...selected, id];
    setSelected(next);
    setError(null);
    try {
      await invokeCommand("set_onboarding_scenes", { scenes: next });
    } catch (e) {
      setSelected(selected);
      setError(userFacingError(e));
    }
  };

  return (
    <section className="space-y-2 rounded-lg border border-l2 p-3" data-my-scenes="">
      <div>
        <h4 className="text-xs font-medium text-foreground">{t("equip.myScenesTitle", "我的场景")}</h4>
        <p className="mt-0.5 text-2xs leading-snug text-muted-foreground">
          {t("equip.myScenesDesc", "插件市场的推荐行按它排序，没有项目时按场景给推荐；重开安装引导时回填")}
        </p>
      </div>
      {selected !== null && (
        <div className="flex flex-wrap items-center gap-1.5">
          {scenes.map((scene) => {
            const active = selected.includes(scene.id);
            return (
              <button
                key={scene.id}
                type="button"
                aria-pressed={active}
                data-my-scene={scene.id}
                data-active={active ? "" : undefined}
                onClick={() => void toggle(scene.id)}
                className={cn(
                  "rounded-full border px-2.5 py-0.5 text-xs transition-colors",
                  active
                    ? "border-primary/60 bg-primary/10 text-foreground"
                    : "border-l2 text-muted-foreground hover:border-primary/40 hover:text-foreground",
                )}
              >
                {t(scene.nameKey)}
              </button>
            );
          })}
        </div>
      )}
      {error && (
        <p role="alert" className="break-all text-2xs text-(--state-err-ink)">
          {error}
        </p>
      )}
    </section>
  );
}
