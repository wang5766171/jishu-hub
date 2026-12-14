/**
 * 「发起任务的第一句话」的投影（v0.10.1 需求4，2026-12-10 第四个测试包反馈第 4 条）：
 * 气泡与直播的用户消息同源（同一个组件——渲染单源）；外层带个标记给用例和场景包认。
 *
 * 这句话是引擎替人发的，直播里没有它的用户气泡。从按下回车到页面从磁盘读到它，一直都是同一个组件、
 * 画在**消息列表第一行的位置**（同一条宽度规则）：
 * 1. 刚按回车、任务还没建出来：发起页当场换成会话页的样子（`ChatPage` 的 `launchPending`），它画在第一行；
 * 2. 任务建出来了、主智能体还没有会话号：主智能体会话那一栏照同一个样子画（也是 `launchPending`）；
 * 3. 会话页挂上来之后：页面从磁盘读到这句话的那一拍原位换成读到的那一份，这句话不会上下跳。
 */
import { useTranslation } from "react-i18next";
import { UserBubble } from "@/components/sessions/streaming-message";

export function LeadFirstMessageEcho({ text, inList = false }: { text: string; inList?: boolean }) {
  const bubble = (
    <div data-lead-first-message="">
      <UserBubble text={text} />
    </div>
  );
  if (inList) return bubble;
  return <div className="mx-auto w-full max-w-[var(--message-content-max-width)] px-4 py-3">{bubble}</div>;
}

/**
 * 主智能体的会话还没建出来那一小会儿，画在消息列第一行的东西（v0.10.1 需求4，2026-12-14 公司体验反馈
 * 第 6 条，用户：「就应该和普通会话一样，一发送直接就进入第三张图的效果」）：那句话的用户气泡，下面一行
 * 「某某 正在赶来...」——和会话建起来以后直播的等待状态是同一句话。
 */
export function LeadLaunchLeading({ text, agentName }: { text: string; agentName: string | null }) {
  const { t } = useTranslation();
  return (
    <div className="space-y-(--space-3)" data-lead-launch-pending="">
      <LeadFirstMessageEcho text={text} inList />
      <p className="text-xs text-muted-foreground" data-lead-launch-waiting="">
        {agentName
          ? t("sessions.agentOnTheWay", { name: agentName })
          : t("sessions.agentOnTheWayGeneric")}
      </p>
    </div>
  );
}
