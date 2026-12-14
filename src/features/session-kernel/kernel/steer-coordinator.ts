/**
 * v0.9.4 需求7 测试期重构：steer 会话状态机（单一真源）。
 *
 * 重构前病灶（补丁四轮仍出双条/消失）：
 *  - 队列 / live 占位 / 暂存重发三份状态散落（event-pipeline 局部 + chat-page
 *    state + ref），清理靠各提交路径手工配对，漏配对即双条或消失；
 *  - 占位是独立 React state，与队列同步靠约定；
 *  - 停止链路时序：abort_chat 快速返回 → onAbort 先于 TurnComplete(Aborted)，
 *    任何抢先 drop 流都会让晚到的终结者被 pushTracked 拒绝 → 收口（重发）死。
 *
 * 重构后规则：
 *  1. queue（含占位元数据）是唯一真源；占位渲染 = queue 派生（slice 已注入数），
 *     独立占位 state 删除；
 *  2. 本类纯逻辑（无 React 依赖），变更后 bump 版本号通知渲染层订阅；
 *  3. turn_complete 是唯一回合终结者：consume（注入消费）/ takeResend（取走
 *     pi 作废的重发份）/ reset（Abort 清零）；onAbort 只做乐观提交 + 标记，
 *     不碰本状态机的终局语义。
 *
 * @invariant queue.length === placeholders 派生长度（占位即 queue 投影）
 */

/**
 * v0.9.8 需求3（用户裁决）：会话发送上下文——背景发送（turn_complete 自动
 * 发送/补发）的唯一权威数据，**跟会话走，与界面停留项目无关**。
 * 入队时刻捕获（用户正看该会话，无歧义）；发送时消费条目自带值。
 * 此前背景发送现场读「当前界面项目/智能体」（projectPathRef/activeIdRef），
 * 双项目并行时 A 会话的暂存消息按 B 目录执行、并在 B 下建会话（数据级
 * 串台）。会话的项目归属是会话自身属性，不应每次发送从 UI 状态推导。
 */
export interface SessionSendContext {
  /** 会话所属项目根路径（决定 pi 进程 cwd 与会话文件归属）。 */
  projectPath: string;
  /** 会话绑定的智能体 id。 */
  agentId: string;
}

export interface SteerQueueItem {
  /** 引导文本（用户原文，未展开——pi 侧展开差异由 reconcile 兜底吸收）。 */
  text: string;
  /** v0.9.0 需求3 方案 C：用户消息气泡的插件 pill 元数据。 */
  toolIds?: string[];
  /** v0.9.8 需求3：入队时捕获的会话发送上下文（背景补发按此投递）。 */
  context: SessionSendContext;
  /**
   * 需求9：这条引导是否已经交给了引擎（steer_chat 发出 = true）。
   * 队首闸门据此区分「已在 pi 队列里等注入」（不再投，防双发）和
   * 「仅登记在前端队列」（回合结束时由闸门补投）——此前按「本回合是否
   * 有注入（steerTexts）」粗判，第一条被注入后第二条就再也轮不到投递。
   */
  sentToEngine?: boolean;
}

interface SteerSessionState {
  queue: SteerQueueItem[];
  /** 被 pi clear_queue 作废、等待 Abort 终结重发的条目（保持到达序）。
   * v0.9.8 需求3：文本→条目（携带会话发送上下文，Abort 合并重发跟会话走）。 */
  pendingResend: SteerQueueItem[];
}

type Listener = () => void;

export class SteerCoordinator {
  private sessions = new Map<string, SteerSessionState>();
  /**
   * v0.9.8 评审修复轮 R2：每个会话最近一次入队的发送上下文——独立于队列
   * 记（不随队列清空而丢）。清队事件带回的 steering 文本要重发时，地址
   * 从这里取（会话的项目归属恒定，最近一次即当前）。此前它挂在会话状态
   * 上，引导一旦全部注入、状态整条删除，地址就跟着没了。
   */
  private contexts = new Map<string, SessionSendContext>();
  private listeners = new Set<Listener>();
  private version = 0;

  /** 渲染层订阅（useSyncExternalStore / 手动 bump 均可）。 */
  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getVersion = (): number => this.version;

  private notify(): void {
    this.version += 1;
    for (const l of this.listeners) l();
  }

  private stateOf(key: string): SteerSessionState {
    let s = this.sessions.get(key);
    if (!s) {
      s = { queue: [], pendingResend: [] };
      this.sessions.set(key, s);
    }
    return s;
  }

  /** 登记一条引导（onGuideStaged：steer_chat 发出后调用）。context 为入队
   * 时刻的会话发送上下文（需求3：跟会话走）。sentToEngine：本次是否已
   * 直发引擎（队首直发 = true；被闸门拦下仅登记 = false）。 */
  stage(key: string, text: string, toolIds: string[] | undefined, context: SessionSendContext, sentToEngine = false): void {
    devLog("steer", "stage", { key, text: text.slice(0, 60), toolIds, context, sentToEngine });
    this.contexts.set(key, context);
    const s = this.stateOf(key);
    s.queue.push({ text, toolIds, context, sentToEngine });
    this.notify();
  }

  /**
   * 需求9：标记队首已交给引擎（闸门补投 steer_chat 时同步登记，异步发出
   * 前就占住——与暂存领取的 exactly-once 同一手法）。队列空时无事发生。
   */
  markQueuedHeadSent(key: string): void {
    const s = this.sessions.get(key);
    const head = s?.queue[0];
    if (!s || !head || head.sentToEngine) return;
    s.queue[0] = { ...head, sentToEngine: true };
    this.notify();
  }

  /**
   * 注入兑现（steer_injected 到达）：pi 已把该条从队转 turn 消息——按文本
   * 移除（匹配队首优先）。占位随队列投影消失，与流内 steerTexts 的「已注入
   * 隐藏」双保险。文本对不上时只兜底「最旧且已交给引擎」的那条（pi 入队前
   * 做 skill/模板展开，回传文本可能与原文不等）；没交给过引擎的队首绝不能
   * 吃——被运行时改作新消息的引导，其回显到达时这条早已在 turn_complete 的
   * leftover 分支提交并消费，此刻队首是等着下一轮投递的下一条引导，把它吃
   * 掉它就永远没人投（改发引导后面还排着引导时必现）。
   */
  consumeInjected(key: string, text: string): void {
    devLog("steer", "consumeInjected", { key, text: text.slice(0, 60) });
    const s = this.sessions.get(key);
    if (!s || s.queue.length === 0) return;
    const idx = s.queue.findIndex((q) => q.text === text);
    if (idx >= 0) {
      s.queue.splice(idx, 1);
    } else if (s.queue[0].sentToEngine) {
      // 展开变形兜底：这条注入的出处是「已交给引擎」的最旧条目。
      s.queue.splice(0, 1);
    } else {
      // 认领不了也无处可归（改发引导的迟到回显）：不动队列。
      return;
    }
    if (s.queue.length === 0 && s.pendingResend.length === 0) {
      this.sessions.delete(key);
    }
    this.notify();
  }

  /** 快照（渲染层派生占位用；勿持有引用后修改）。 */
  queueOf(key: string): readonly SteerQueueItem[] {
    return this.sessions.get(key)?.queue ?? [];
  }

  /** 文本快照（提交路径用）。只读——不为没登记过的会话建状态。 */
  textsOf(key: string): string[] {
    return this.sessions.get(key)?.queue.map((i) => i.text) ?? [];
  }

  /**
   * 消费前 `count` 条（已注入/已提交——mid-turn 交错与 FIFO 提交后调用）。
   * 队列与占位同源，不存在漏配对。
   */
  consume(key: string, count: number): void {
    if (count <= 0) return;
    const s = this.sessions.get(key);
    if (!s) return;
    s.queue = s.queue.slice(count);
    if (s.queue.length === 0 && s.pendingResend.length === 0) {
      this.sessions.delete(key);
    }
    this.notify();
  }

  /**
   * pi clear_queue 作废对账（steer_queue_cleared 事件）。
   * 返回分组结果；副作用：匹配移除的进 pendingResend（Abort 终结时经
   * takeResend 取走重发），followUp 交回调用方回填输入框。
   *
   * 兜底（测试期教训）：pi 入队前做 skill/模板展开，回传文本可能与原文
   * 不等 → 精确匹配失败。此时按事件条数移除最旧条目（占位即 queue 投影，
   * 自动消失，无僵尸）；事件条数 ≥ 队列长时全清。
   *
   * v0.9.8 评审修复轮 R2：重发条目的地址只取**这个会话真实入队过的**上下文。
   * 这个会话一次都没有入队过（事件带回的 steering 不是从这里发出去的），
   * 就没有地址可投——不构造空地址的条目（发出去也是一条发不出去的消息），
   * 这些文本列在 `undeliverable` 里交回调用方，由调用方回填输入框。
   */
  reconcileCleared(
    key: string,
    texts: string[],
    followUpTexts: string[],
  ): { steering: string[]; followUps: string[]; undeliverable: string[] } {
    devLog("steer", "reconcileCleared", { key, texts: texts.length, followUps: followUpTexts.length });
    const steering = texts.filter((t) => !followUpTexts.includes(t));
    const s = this.sessions.get(key);
    if (!s || s.queue.length === 0) {
      // 队列已空（如 steer 已注入）：事件里的 steering 仍需重发登记。
      if (steering.length > 0) {
        const ctx = this.contexts.get(key);
        if (ctx) {
          this.stateOf(key).pendingResend.push(...steering.map((t) => ({ text: t, context: ctx })));
          this.notify();
        } else {
          return { steering, followUps: followUpTexts, undeliverable: steering };
        }
      }
      return { steering, followUps: followUpTexts, undeliverable: [] };
    }
    const toRemove = [...texts];
    // 被移除的条目：它们就是事件里这些 steering 的来源，重发地址取它们的。
    const dropped: SteerQueueItem[] = [];
    const remaining = s.queue.filter((q) => {
      const i = toRemove.indexOf(q.text);
      if (i >= 0) {
        toRemove.splice(i, 1);
        dropped.push(q);
        return false;
      }
      return true;
    });
    const removed = s.queue.length - remaining.length;
    if (removed < texts.length) {
      // 匹配不全（展开变形）：按事件条数移除最旧条目，事件文本进重发。
      const shortfall = Math.min(texts.length - removed, remaining.length);
      dropped.push(...remaining.splice(0, shortfall));
    }
    s.queue = remaining;
    let undeliverable: string[] = [];
    if (texts.length > 0) {
      // 需求3：条目化——重发地址 = 被移除条目入队时捕获的上下文（跟会话走）。
      const ctx = dropped[0]?.context ?? this.contexts.get(key);
      if (ctx) {
        s.pendingResend.push(...steering.map((t) => ({ text: t, context: ctx })));
      } else {
        undeliverable = steering;
      }
    }
    if (s.queue.length === 0 && s.pendingResend.length === 0) {
      this.sessions.delete(key);
    }
    this.notify();
    return { steering, followUps: followUpTexts, undeliverable };
  }

  /**
   * 取走暂存重发（turn_complete(Aborted) 终结收口调用，一次性）。
   * 与队列残留（事件丢失兜底）由调用方合并处理。
   */
  takeResend(key: string): SteerQueueItem[] {
    devLog("steer", "takeResend", { key });
    const s = this.sessions.get(key);
    if (!s || s.pendingResend.length === 0) return [];
    const out = s.pendingResend;
    s.pendingResend = [];
    if (s.queue.length === 0) this.sessions.delete(key);
    this.notify();
    return out;
  }

  /**
   * Abort 回合终结清零：pi 队列已被 clear_queue 作废。v0.10.1 需求9 起本方法
   * 只做「清零」一件事——调用方（事件管线 Abort 收口 / 本地终结路径）必须
   * 先把要重发的残留（takeResend + queueOf）收走并入重发集合，否则队列里的
   * 引导会被这里直接丢掉。正常完成**不得**调用（多条引导第 2+ 条等 pi
   * follow-up turn）。
   */
  resetAborted(key: string): void {
    devLog("steer", "resetAborted", { key });
    const s = this.sessions.get(key);
    if (!s) return;
    // pendingResend 保留：takeResend 与 reset 的调用顺序是「先取走再清零」，
    // 若收口路径异常未取走，保留待下回合（防御；正常路径已取空）。
    s.queue = [];
    if (s.pendingResend.length === 0) this.sessions.delete(key);
    this.notify();
  }

  isEmpty(key: string): boolean {
    const s = this.sessions.get(key);
    return !s || (s.queue.length === 0 && s.pendingResend.length === 0);
  }

  /** 会话 id 解析后的键迁移（pending → real id，事件管线 realId 分支）。 */
  moveKey(from: string, to: string): void {
    devLog("steer", "moveKey", { from, to });
    if (from === to) return;
    // 发送上下文随对话换键（地址属于对话，不属于某一个 id）。
    const context = this.contexts.get(from);
    if (context) {
      this.contexts.set(to, context);
      this.contexts.delete(from);
    }
    const s = this.sessions.get(from);
    if (!s) return;
    const existing = this.sessions.get(to);
    if (existing) {
      existing.queue.push(...s.queue);
      existing.pendingResend.push(...s.pendingResend);
    } else {
      this.sessions.set(to, s);
    }
    this.sessions.delete(from);
    this.notify();
  }

  /** 会话没了：它的引导队列、待重发条目、发送上下文一并清掉（会话删除时调用）。 */
  forgetSession(key: string): void {
    const had = this.sessions.has(key) || this.contexts.has(key);
    this.sessions.delete(key);
    this.contexts.delete(key);
    if (had) this.notify();
  }

  /** 测试辅助：清空全部状态。 */
  clearAll(): void {
    this.sessions.clear();
    this.contexts.clear();
    this.notify();
  }
}

import { devLog } from "@/lib/dev-log";

/** 全局单例（与 streamStore 同生命周期模式）。 */
export const steerCoordinator = new SteerCoordinator();
