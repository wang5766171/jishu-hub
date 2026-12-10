/**
 * 「发起任务的第一句话」的投影（v0.10.1 需求4，2026-12-10 第四个测试包反馈第 4 条）：
 * 气泡与直播的用户消息同源（同一个组件——渲染单源）；外层带个标记给用例和场景包认。
 *
 * 这句话是引擎替人发的，直播里没有它的用户气泡。它按发起的先后画在三个位置，一直都是同一个组件：
 * 1. 发起页（任务还没建出来）：那句话一按回车就画出来，顶替原来那行标题——不用等后端把任务建出来；
 * 2. 任务的会话页还没挂上来（主智能体还没有会话号）：壳自己撑一列画在最上面；
 * 3. 会话页挂上来之后：画在**消息列表第一行的位置**（同一条宽度规则）——页面从磁盘读到这句话的那一拍
 *    原位换成读到的那一份，这句话不会上下跳。
 */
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
