/**
 * 跳转指令 → 打开会话（v0.10.3 需求5 ②「先列表、后正文」）。
 *
 * 跳转指令从外面来（app 层的 jumpToSession 通道）：点项目标签带回的那个会话、悬浮窗「恢复」、
 * 通知点击跨标签、指挥台「进入会话」。此前这里拿到指令**当场打开**——正文不等清单：清单还是
 * 上一个项目的、读到一半，正文就先画了（谁先回来谁先画，和列表抢主线程），这就是「点标签
 * 标签先变、内容先出来、列表最后才换」的来历。
 *
 * 这里改成：指令先记下（pending），等「现在这个项目」的清单**落定**再打开——读成（手里清单
 * 就是当前项目的）或读失败（不再等，失败时按旧样子当场打开，免得永远打不开）都算落定。
 * 清单在读的项目不一样时，读的快慢只影响正文晚几帧，列表照旧一到就换（keepStale）。
 *
 * 等待期人自己去了别处（点了别的会话、进了新对话）就不替他做主：挂起那一刻记下选中态，
 * 清单到了选中还是它才打开，否则丢弃挂起（新指令覆盖旧指令，人最后点的算数）。
 * 上层约 500ms 后会把跳转指令撤掉（下一次跳同一个会话时指令才算「变了」），所以挂起的
 * 会话号要自己记着——同款做法见 use-remembered-navigation（那边核「记着的会话还在不在」，
 * 这里管「什么时候打开」；清单到了以后这里先打开、那边紧接着核，同一轮提交里先后完成）。
 *
 * 需求27 批次02（切回会话区闪发起屏反馈）：挂起在的整段时间就是「恢复期」——挂起写进
 * 加载态单一来源 store（use-session-selection 的 setSessionRecovery，与 messagesLoading
 * 同一份订阅集合）：挂起在 → 置位；打开 / 丢弃 / 无挂起 / 卸载 → 复位。指令撤掉后、
 * 清单落定打开前这段窗口，画面靠它续住骨架（恢复期不算「空会话」，发起屏只留给真空会话）。
 */
import { useEffect, useRef, type RefObject } from "react";
import { devLog } from "@/lib/dev-log";
import { setSessionRecovery } from "./use-session-selection";

export interface DeferredSessionOpenDeps {
  /** 这次要跳去的会话（没有跳转时是 null）。 */
  target: string | null;
  /** 手里的清单是不是按现在这个项目的参数读回来的（成功读取才算）。 */
  listIsCurrent: boolean;
  /** 这次清单读取落定了没有：读成（listIsCurrent）或读失败（不再等）都算落定。 */
  listSettled: boolean;
  /** 现在选中的会话（挂起那一刻记一份，清单到了对一眼：人没去过别处才替他打开）。 */
  selectedSessionRef: RefObject<string | null>;
  /** 打开会话（handleSelectSessionRef.current——改选中态、读消息、挂定位指令都在那里面）。 */
  openSession: (sessionId: string) => void;
}

export function useDeferredSessionOpen(deps: DeferredSessionOpenDeps): void {
  const { target, listIsCurrent, listSettled, selectedSessionRef, openSession } = deps;
  const openRef = useRef(openSession);
  openRef.current = openSession;
  /** 清单还没落定、等着打开的那一个会话号。跳转指令过一会儿会被撤掉，所以要自己记着。 */
  const pendingRef = useRef<string | null>(null);
  /** 挂起那一刻的选中态（undefined = 没有挂起）。清单到了选中还是它，人就没去过别处。 */
  const armedSelectionRef = useRef<string | null | undefined>(undefined);
  /** 上一条指令的值：只在指令真的变化时记挂起（等待期重渲染不能把「人去了别处」的基线抹掉）。 */
  const lastTargetRef = useRef<string | null>(null);

  useEffect(() => {
    if (target !== lastTargetRef.current) {
      lastTargetRef.current = target;
      if (target) {
        // 新指令覆盖旧指令；挂起那一刻的选中态一并记下
        pendingRef.current = target;
        armedSelectionRef.current = selectedSessionRef.current;
      }
    }
    const pending = pendingRef.current;
    if (pending === null) {
      // 需求27 批次02：没有挂起的打开——恢复期结束（指令撤掉后的等待期挂起还在，不会走到这里）
      setSessionRecovery(false);
      return;
    }
    // 需求27 批次02：挂起还在——恢复期进行中。跳转指令可能已被上层撤掉（约 500ms），画面靠这个
    // 状态续住骨架（加载态单一来源，见 use-session-selection）：没选中会话的恢复期不算「空会话」、
    // 不闪发起屏；打开 / 丢弃（下面两个出口）即出恢复期，选中态与「消息在读」接管画面。
    // 每次重算（含 StrictMode 双跑）都按挂起现状置位，不残留中间态。
    setSessionRecovery(true);
    // 清单还在读（或还没开始读）：等着，落定了再开（先列表、后正文）
    if (!listSettled) return;
    const pendingSession = pending;
    const armedSelection = armedSelectionRef.current;
    pendingRef.current = null;
    armedSelectionRef.current = undefined;
    // 清单到了，人却在等待期自己去了别处（点了别的会话 / 新对话）：不替他做主，丢弃挂起
    if (armedSelection !== undefined && selectedSessionRef.current !== armedSelection) {
      devLog("session", "跳转挂起期间人已去了别处，不再打开指令带来的会话", {
        pending: pendingSession,
        nowAt: selectedSessionRef.current,
      });
      // 恢复期随之结束：人已自己选定，画面以人选的为准
      setSessionRecovery(false);
      return;
    }
    // 打开即出恢复期：缓存命中内容直出；走读盘的话打开函数紧接着置位「消息在读」——
    // 两段骨架无缝衔接（恢复期 → 消息在读），画面不闪断。
    setSessionRecovery(false);
    // 读失败的兜底（listIsCurrent=false 但已落定）也走到这里：按旧样子当场打开，
    // 落点核验交给既有链（凭记忆核验 / 缓存直出）。走的是读成还是读失败，记进日志（量数对数用）。
    devLog("session", "清单落定，打开跳转指令带来的会话（先列表后正文）", {
      session: pendingSession,
      listIsCurrent,
    });
    openRef.current(pendingSession);
  }, [target, listIsCurrent, listSettled, selectedSessionRef]);

  // 需求27 批次02：卸载（切指挥台 / 管理页，ChatPage 整棵拔掉）恢复期随之结束——状态是模块级
  // 单例、不随组件自动清，不清的话下一次挂上来会残留骨架；挂起本身也随实例一起没了
  //（回到会话区时上层会重新发跳转指令，走完整的挂起链）。
  useEffect(() => () => setSessionRecovery(false), []);
}
