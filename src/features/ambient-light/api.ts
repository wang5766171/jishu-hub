/**
 * v0.10.1 需求1 A4-3：氛围光开关的后端调用。命令名与参数名以后端
 * `src-tauri/src/commands/settings.rs` 为准（守卫 src/features/ambient-light/ambient-light.test.tsx 两头对）。
 */
import { invokeCommand } from "@/hooks/use-invoke";

/** 氛围光开没开。没设置过 = 关。 */
export function getAmbientLight(): Promise<boolean> {
  return invokeCommand<boolean>("get_ambient_light");
}

/** 打开 / 关掉氛围光；返回存下来之后的值。 */
export function setAmbientLight(value: boolean): Promise<boolean> {
  return invokeCommand<boolean>("set_ambient_light", { value });
}
