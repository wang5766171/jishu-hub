/**
 * 快捷键清单页（v0.10.1 需求1 E-4）：界面上的键盘操作列在一页，只列不改——这里不改任何快捷键。
 *
 * 清单是手工维护的：哪一处的按键行为改了，这一页要跟着改（守卫见 shortcuts-page.test.tsx，
 * 钉着几条最容易漂的：发送、换行、命令面板、保存的判定在源码里还在）。
 * 按键写法跟着界面：两个键一起按用「+」，二选一用「/」。
 */
import { useTranslation } from "react-i18next";
import { SectionTitle } from "@/components/ui/section-title";

interface ShortcutEntry {
  /** 依次按住的键（每一格一个键帽）；`joiner` 是两格之间画什么。 */
  keys: readonly string[];
  joiner: "+" | "/";
  descKey: string;
}

interface ShortcutGroup {
  titleKey: string;
  entries: readonly ShortcutEntry[];
}

const SHORTCUTS: readonly ShortcutGroup[] = [
  {
    titleKey: "shortcuts.listGroup",
    entries: [
      { keys: ["↑", "↓"], joiner: "/", descKey: "shortcuts.listMove" },
      // 会话列表里 Home / End 到两头（session-list-sections 的键盘；v0.10.1 评审 ㉑：清单漏了这两条）
      { keys: ["Home", "End"], joiner: "/", descKey: "shortcuts.listEdges" },
      { keys: ["Enter"], joiner: "+", descKey: "shortcuts.listOpen" },
    ],
  },
  {
    titleKey: "shortcuts.composerGroup",
    entries: [
      { keys: ["Enter"], joiner: "+", descKey: "shortcuts.send" },
      { keys: ["Shift", "Enter"], joiner: "+", descKey: "shortcuts.newline" },
      { keys: ["↑", "↓"], joiner: "/", descKey: "shortcuts.history" },
    ],
  },
  {
    titleKey: "shortcuts.suggestGroup",
    entries: [
      { keys: ["↑", "↓"], joiner: "/", descKey: "shortcuts.suggestMove" },
      { keys: ["Tab", "Enter"], joiner: "/", descKey: "shortcuts.suggestAccept" },
      { keys: ["Esc"], joiner: "+", descKey: "shortcuts.suggestClose" },
    ],
  },
  {
    titleKey: "shortcuts.globalGroup",
    entries: [
      { keys: ["Tab", "Shift + Tab"], joiner: "/", descKey: "shortcuts.tab" },
      { keys: ["Tab", "Enter"], joiner: "/", descKey: "shortcuts.skip" },
      { keys: ["Ctrl", "K"], joiner: "+", descKey: "shortcuts.commandPalette" },
      { keys: ["Ctrl", "S"], joiner: "+", descKey: "shortcuts.save" },
      { keys: ["Esc"], joiner: "+", descKey: "shortcuts.escape" },
    ],
  },
];

function KeyCap({ label }: { label: string }) {
  return (
    <kbd className="inline-flex h-6 min-w-6 items-center justify-center rounded border border-l2 bg-fill px-1.5 text-xs font-medium text-foreground">
      {label}
    </kbd>
  );
}

export function ShortcutsPage() {
  const { t } = useTranslation();
  return (
    <div className="max-w-(--settings-content-max-w) space-y-8 p-6" data-shortcuts-page="">
      <div>
        <h2 className="text-lg font-semibold">{t("manage.menuShortcuts")}</h2>
        <p className="mt-1 text-xs text-muted-foreground">{t("manage.pageDescShortcuts")}</p>
      </div>
      {SHORTCUTS.map((group) => (
        <section key={group.titleKey}>
          <SectionTitle>{t(group.titleKey)}</SectionTitle>
          <ul className="divide-y divide-l1" aria-label={t(group.titleKey)}>
            {group.entries.map((entry) => (
              <li key={entry.descKey} className="flex min-h-(--row-h) items-center gap-4 py-1.5" data-shortcut-entry="">
                <span className="flex w-48 shrink-0 flex-wrap items-center gap-1">
                  {entry.keys.map((key, index) => (
                    <span key={`${entry.descKey}-${key}-${index}`} className="flex items-center gap-1">
                      {index > 0 && <span className="text-muted-foreground">{entry.joiner}</span>}
                      <KeyCap label={key} />
                    </span>
                  ))}
                </span>
                <span className="min-w-0 flex-1 text-sm text-foreground">{t(entry.descKey)}</span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
