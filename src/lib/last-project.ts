/**
 * 「上次打开的项目」唯一的写入点（v0.10.0 评审 R4-bis ②）。
 *
 * 这个值决定下次启动落在哪个项目，所以只反映人自己挑的项目：管理页里进入一个
 * 项目（含手动添加之后进入）、标题栏项目标签的切换与关闭、首次启动落到默认
 * 空间。其余切换当前项目的路径都是临时切换，不写这里——打开某个步骤的会话
 * （任务指挥台「进入会话」）、悬浮窗恢复、点系统通知跳会话：它们是去看某个
 * 会话，顺手切了项目，不该连带改写下次启动的位置。
 *
 * 新增「写上次打开的项目」的需求时，先问这是不是人自己挑的项目；是就调这里，
 * 不是就只切当前项目。守卫见 src/features/command-center/last-project-write-point.test.tsx。
 */
import { invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";

export function persistLastProjectChoice(encodedName: string): Promise<void> {
  return invokeCommand<void>("save_last_project", { encodedName }).catch((e: unknown) => {
    devLog("ipc", "[last-project] save failed", { error: String(e) });
  });
}
