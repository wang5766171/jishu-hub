import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { emit as emitTauri } from "@tauri-apps/api/event";
import { invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";
import { userFacingError } from "@/lib/user-facing-error";
import { useDensityPreference } from "@/hooks/use-density";
import { useFontSizePreference } from "@/hooks/use-font-size";

/** 内置基座三档（data-theme 属性 / 标题栏外观入口 / 外观页系统配色的范围）。 */
export type BuiltinTheme = "light" | "colorful" | "dark";

/** 主题值：内置三档 **或** 主题插件 id（激活记忆走 state.theme 值域扩展——后端 hub state 单值字段
 *  天然互斥且启动早装载；localStorage 镜像同步）。字面量联合之外的 string 用于插件 id（非穷举），
 *  消费侧用 isBuiltinTheme 收窄。 */
export type Theme = BuiltinTheme | (string & {});

/**
 * 没设置过主题时用哪一档。前后端是同一个值：后端 `load_theme` 缺省给它（commands/settings.rs，
 * 守卫在 src/hooks/use-theme.test.tsx），前端启动快照缺省、主题插件回落时的兜底也用它。
 * v0.10.1 需求1 D-6 之前两头不一致（后端 colorful、前端 dark）：启动那一瞬是暗色、读完设置又跳成彩色，
 * 主题插件缺失时回落到暗色、删掉以后新建又回到彩色。
 */
export const DEFAULT_THEME: BuiltinTheme = "colorful";

const STORAGE_KEY = "jishu-hub-theme";

/** 基座档快照的键：实际生效的**基座档**（light/colorful/dark）——主窗口每次把基座属性落到根元素时
 *  同步写一份，给悬浮窗（独立 Tauri 窗口）的 index.html 内联脚本用：窗口开出来的第一帧、bundle
 *  还没加载时就得是主题底色，不先闪一下浅色（v0.10.3 需求21）。主题插件（自己存的配色）的样式
 *  表要到装载器跑完才注入，但它的**基座**（decl.base）在这里已知——快照记基座档，悬浮窗按基座
 *  打底，bundle 里装载器接管后再精确到插件色。存储守卫：显示层缓存（见 scripts/guard 基线）。 */
const BASE_THEME_STORAGE_KEY = "jishu-hub-theme-base";

const BUILTIN_THEMES: BuiltinTheme[] = ["light", "colorful", "dark"];

export function isBuiltinTheme(t: string): t is BuiltinTheme {
  return (BUILTIN_THEMES as string[]).includes(t);
}

/** 主题插件没生效、回落到内置档的原因。 */
export type ThemeFallbackReason = "disabled" | "missing" | "load-failed";

/** 装载器对一个插件主题的判定。 */
export type ThemeResolution =
  | { state: "loading" }
  | { state: "ready" }
  | { state: "fallback"; reason: ThemeFallbackReason; to: BuiltinTheme };

/** 对外的三态：loading 还在装载 / ready 生效的就是用户选的 / fallback 用户选的没生效，当前回落到某一档。 */
export type ThemeStatus =
  | { state: "loading" }
  | { state: "ready" }
  | { state: "fallback"; reason: ThemeFallbackReason; to: BuiltinTheme };

interface ThemeContextType {
  /** 实际生效的（可派生、不持久化）：内置档，或装载成功的主题插件 id。回落时是回落到的那一档。 */
  theme: Theme;
  /** 用户选的（持久化，唯一真源）。回落不改它——所以外观页能告诉人「你的主题被禁用了」，还能一键启用。 */
  preference: Theme;
  status: ThemeStatus;
  setTheme: (theme: Theme) => void;
  /** 最近一次没存上的原因（给人看的那一句）；存上了、还没试过是 null。 */
  saveError: string | null;
  /** 装载器回报：它替哪个偏好判出了什么。不是当前偏好的回报丢弃（切走以后才回来的旧结果不算数）。
   *  只给 plugin-theme.tsx 用。 */
  reportResolution: (forPreference: Theme, resolution: ThemeResolution) => void;
}

const ThemeContext = createContext<ThemeContextType | undefined>(undefined);

function applyTheme(theme: Theme) {
  // 内置档：直接设基座属性；插件主题：基座属性与 data-jishu-theme 由
  // plugin-theme 装载器管理（css 依赖插件目录文件，须异步装载）。
  if (isBuiltinTheme(theme)) {
    document.documentElement.setAttribute("data-theme", theme);
    writeBaseThemeSnapshot(theme);
  }
}

/** 基座档快照（悬浮窗 index.html 内联脚本读的那份）。失败静默：存储被禁用时悬浮窗退回样式表默认。 */
export function writeBaseThemeSnapshot(theme: BuiltinTheme): void {
  try {
    localStorage.setItem(BASE_THEME_STORAGE_KEY, theme);
  } catch {
    // 存不进去：悬浮窗退回样式表默认（浅色），主窗口自身不受影响
  }
}

function readSnapshot(): Theme {
  const stored = localStorage.getItem(STORAGE_KEY);
  // 内置三档 or 主题插件 id（启动快照；插件缺失 / 禁用由装载器判定，这里不猜）
  return stored && stored.trim() ? stored : DEFAULT_THEME;
}

/** 刚选了一个主题：内置档立刻就是生效的；插件主题等装载器回报。 */
function initialResolution(preference: Theme): ThemeResolution {
  return isBuiltinTheme(preference) ? { state: "ready" } : { state: "loading" };
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreferenceState] = useState<Theme>(readSnapshot);
  const [resolution, setResolution] = useState<ThemeResolution>(() => initialResolution(preference));
  const [saveError, setSaveError] = useState<string | null>(null);
  /** 当前选择的同步副本：回报的归属判断、没存上时的回退都要读「此刻」的值——
   *  状态要等下一次渲染才更新，保存失败往往在下一次渲染之前就回来了。只在 adopt 里改。 */
  const preferenceRef = useRef(preference);
  // 读后端那一份之前人已经自己选过了：晚到的旧值不覆盖
  const choseBeforeLoadRef = useRef(false);

  const status = useMemo<ThemeStatus>(() => {
    if (isBuiltinTheme(preference)) return { state: "ready" };
    if (resolution.state === "fallback") return { state: "fallback", reason: resolution.reason, to: resolution.to };
    if (resolution.state === "ready") return { state: "ready" };
    return { state: "loading" };
  }, [preference, resolution]);
  // 实际生效的：内置档就是它；插件主题装载中先按用户选的算（标题栏挑标志图这一类消费方要一个值），
  // 回落时是回落到的那一档
  const resolved = useMemo<Theme>(() => (status.state === "fallback" ? status.to : preference), [status, preference]);

  // 画第一帧之前就把基座属性设好：晚一步会先闪一下样式表的默认（浅色）
  useLayoutEffect(() => {
    applyTheme(resolved);
  }, [resolved]);

  /** 只换内存与本地快照（不写后端）。 */
  const adopt = useCallback((next: Theme) => {
    const changed = preferenceRef.current !== next;
    preferenceRef.current = next;
    setPreferenceState(next);
    // 只有选择真的变了才重置判定。同一个值再采纳一次（启动时后端读回来的、点了一下已经选中的卡）
    // 不重置：装载器不会为同一个选择再跑一遍，重置了就永远停在「装载中」——启动时后端那一份比装载器的
    // 回报晚到，就会把已经回报的结果冲掉。
    if (changed) setResolution(initialResolution(next));
    localStorage.setItem(STORAGE_KEY, next);
  }, []);

  // 启动：读后端存的那一份（唯一真源）
  useEffect(() => {
    invokeCommand<string>("load_theme")
      .then((stored) => {
        if (stored && stored.trim() && !choseBeforeLoadRef.current) adopt(stored);
      })
      .catch((e) => {
        devLog("capability", "theme preference load failed; using local snapshot", { error: String(e).slice(0, 120) });
      });
  }, [adopt]);

  const setTheme = useCallback(
    (next: Theme) => {
      const previous = preferenceRef.current;
      choseBeforeLoadRef.current = true;
      setSaveError(null);
      adopt(next);
      invokeCommand("save_theme", { theme: next }).catch((e) => {
        // 没存上：退回原样，原因留给外观页显示。不退的话重启以后又是另一个主题，人不知道为什么。
        if (preferenceRef.current === next) adopt(previous);
        setSaveError(userFacingError(e));
      });
      // v0.10.3 需求21：切主题告诉开着的悬浮窗（独立 Tauri 窗口，localStorage 的 storage 事件
      // 跨 webview 进程不可靠）——它收到后走同一条 setTheme 链路：装载器、基座属性全自动跟上。
      // 全窗广播，主窗口自己也会收到，但主窗口不监听这个事件（它就是源头，已经 adopt 过了）。
      emitTauri("theme-changed", { theme: next }).catch(() => {
        // 非 Tauri 环境（vitest/jsdom）没有桥：通知发不出去就算了，不影响本窗口
      });
    },
    [adopt],
  );

  const reportResolution = useCallback((forPreference: Theme, next: ThemeResolution) => {
    if (forPreference !== preferenceRef.current) return;
    setResolution(next);
  }, []);

  const value = useMemo<ThemeContextType>(
    () => ({ theme: resolved, preference, status, setTheme, saveError, reportResolution }),
    [resolved, preference, status, setTheme, saveError, reportResolution],
  );

  return (
    <ThemeContext.Provider value={value}>
      {/* 全局外观偏好（不随主题走）在这里落到根元素：字号（D-6）、密度（D-7）。引导页、兜底页期间也一样生效。 */}
      <AppearancePreferences />
      {children}
    </ThemeContext.Provider>
  );
}

function AppearancePreferences() {
  useFontSizePreference();
  useDensityPreference();
  return null;
}

export function useTheme() {
  const context = useContext(ThemeContext);
  if (context === undefined) {
    throw new Error("useTheme must be used within a ThemeProvider");
  }
  return context;
}
