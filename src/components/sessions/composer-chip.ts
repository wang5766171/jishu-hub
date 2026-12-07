/**
 * 输入区工具条上的钮和胶囊（v0.10.1 需求1 B2-3，风格「紧凑工作台」）。
 *
 * 一律 28px 高（小一档控件的高度）、圆角与列表里的行一致。行宽不到 560px 时文字藏起来、只剩图标
 * （各胶囊自己的 `@max-[559px]:hidden`），胶囊收成正方——输入区被右侧栏挤到 225px 宽时整行也排得下，
 * 不会折成三四行。容器查询认的是 ChatInput 底部那一行声明的 @container。
 */
export const COMPOSER_CHIP_HEIGHT_CLASS = "h-(--control-h-sm)";

/** 只剩图标时：宽度等于高度，不要左右内边距，图标居中。 */
export const COMPOSER_CHIP_ICON_ONLY_CLASS = "@max-[559px]:w-(--control-h-sm) @max-[559px]:justify-center @max-[559px]:px-0";
