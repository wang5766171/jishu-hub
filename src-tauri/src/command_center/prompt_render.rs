//! 指挥台「引擎请模型做事」话术的统一渲染（一个实现，别处只构造槽位）。
//!
//! 模板正文存 `resources/prompts/task-*.md`（登记见 `agent::internal_prompts`），
//! 代码侧只做两件事：
//! - **裁剪片段** `{{#name}}…{{/name}}`：按情形才保留的整段固定文字，不成立时整段去掉；
//! - **占位符** `{{name}}`：填动态内容，值可以是子模板渲染出来的整段（公共段复用）。
//!
//! 顺序固定**先裁剪、后填充**：片段的「内容是否以换行收尾」要在模板原文上看（占位符的
//! 值那时还没进来），填充阶段不再回头改裁剪；反过来先填充会把值里的换行算进片段边界。
//! 填充是一次从左到右的扫描：值里就算出现 `{{` 也不会被再替换（不重扫），登记表外的
//! `{{` 序列（JSON 样例里没有连续双花括号，但值里可能有）原样放行——有没有漏填由
//! 对照测试断言「渲染结果不含 `{{`」钉住。
//!
//! 整卷模板**不做尾随空白裁剪**：每段固定话术的段尾换行是语义（快照对照逐字节钉着），
//! `VersionedPrompt::body()` 的 `trim_end()` 会把它们吃掉，所以这里走不裁剪的
//! [`VersionedPrompt::body_raw`]，只做 CRLF 归一（跨平台 checkout 差异在读取时抹平）。

/// 渲染一份登记在册的模板：先按 `clips` 裁片段（名字 → 留不留，声明顺序即裁剪顺序），
/// 再按 `fills` 填占位符（名字 → 值，值可为子模板渲染出来的整段）。
pub(crate) fn render(
    prompt: &'static crate::agent::internal_prompts::VersionedPrompt,
    clips: &[(&str, bool)],
    fills: &[(&str, &str)],
) -> String {
    let mut text = prompt.body_raw();
    for (name, keep) in clips {
        text = clip_section(&text, name, *keep);
    }
    fill_placeholders(&text, fills)
}

/// 从左到右把登记过的占位符换成值；值不重扫，登记表外的 `{{` 原样放行。
fn fill_placeholders(template: &str, fills: &[(&str, &str)]) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        match after
            .find("}}")
            .filter(|end| fills.iter().any(|(name, _)| &after[..*end] == *name))
        {
            Some(end) => {
                let (_, value) = fills
                    .iter()
                    .find(|(name, _)| &after[..end] == *name)
                    .expect("上面的 filter 已确认在册");
                out.push_str(value);
                rest = &after[end + 2..];
            }
            None => {
                // 不是登记过的占位符（值里带的 `{{`、写坏的标记）：原样保留。
                out.push_str("{{");
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// 裁剪片段：`{{#name}}…{{/name}}` 的两个标记去掉；起始标记后面紧跟的那个换行归起始标记（一起去掉）；
/// 闭合标记后面紧跟的那个换行——去掉了片段就一起拿走（不留空行），保留片段时它是这一段和下一段之间的间隔，
/// 但片段内容自己已经以换行收尾的，这一个就是多余的。同名片段可以嵌套（按同名标记的深度配对）。
///
/// **跨段的这一套在全仓只有这一份实现**：`session_handoff::prompt` 与这里的指挥台模板同一套语义
/// 约定、共用本函数。另有一套**行内**裁剪（`memory_inject::clip_span`，记忆引导话术用）：标记写法
/// 相同、语义不同——只在单行内裁、不处理换行归属、未闭合的片段去掉到行尾。写记忆引导的话术
/// 时按那一套的语义写，不要照这里的换行规则套。
pub(crate) fn clip_section(template: &str, name: &str, keep: bool) -> String {
    let open = format!("{{{{#{name}}}}}");
    let close = format!("{{{{/{name}}}}}");
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(start) = rest.find(&open) {
        let inner_start = start + open.len();
        // 配对的闭合标记：同名片段嵌套时按深度找。
        let mut depth = 1usize;
        let mut cursor = inner_start;
        let close_at = loop {
            let next_open = rest[cursor..].find(&open).map(|at| cursor + at);
            let next_close = rest[cursor..].find(&close).map(|at| cursor + at);
            match (next_open, next_close) {
                // 没有闭合（话术写坏了）：到末尾都算片段内容。
                (_, None) => break rest.len(),
                (Some(at), Some(close_at)) if at < close_at => {
                    depth += 1;
                    cursor = at + open.len();
                }
                (_, Some(close_at)) => {
                    depth -= 1;
                    if depth == 0 {
                        break close_at;
                    }
                    cursor = close_at + close.len();
                }
            }
        };
        out.push_str(&rest[..start]);
        let mut inner_ends_with_newline = false;
        if keep {
            let inner = &rest[inner_start..close_at];
            let inner = inner.strip_prefix('\n').unwrap_or(inner);
            inner_ends_with_newline = inner.ends_with('\n');
            // 片段里还有同名片段：接着裁（按深度配对的那一个已经在上面找过了）。
            out.push_str(&clip_section(inner, name, keep));
        }
        // 闭合标记后面紧跟的那个换行：去掉了片段就一起拿走（不留空行）；保留片段时它是段与段之间的间隔，
        // 但片段内容已经以换行收尾的，这一个就是多余的（见函数说明）。
        let after = rest.get(close_at + close.len()..).unwrap_or_default();
        rest = if keep && !inner_ends_with_newline {
            after
        } else {
            after.strip_prefix('\n').unwrap_or(after)
        };
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clip_section_handles_keep_and_drop_newlines() {
        // 保留：起始标记后的换行归标记；内容已以换行收尾时，闭合标记后的换行也不留。
        let kept = clip_section("a\n{{#x}}\nb\n{{/x}}\nc", "x", true);
        assert_eq!(kept, "a\nb\nc");
        // 内容不以换行收尾：闭合标记后的换行是段与段之间的间隔，保留。
        let kept = clip_section("a\n{{#x}}\nb{{/x}}\nc", "x", true);
        assert_eq!(kept, "a\nb\nc");
        // 去掉：整段（含标记后紧跟的换行）一起拿走。
        let dropped = clip_section("a\n{{#x}}\nb\n{{/x}}\nc", "x", false);
        assert_eq!(dropped, "a\nc");
        // 相邻两个片段，只留一个。
        let pair = clip_section("h\n{{#a}}\nA\n{{/a}}{{#b}}\nB\n{{/b}}\nt", "a", false);
        let pair = clip_section(&pair, "b", true);
        assert_eq!(pair, "h\nB\nt");
        // 同名嵌套按深度配对。
        let nested = clip_section("{{#x}}1{{#x}}2{{/x}}3{{/x}}", "x", true);
        assert_eq!(nested, "123");
    }

    #[test]
    fn fill_placeholders_replaces_only_known_names_without_rescanning() {
        let filled = fill_placeholders(
            "a{{x}}b{{y}}c",
            &[("x", "值里带 {{y}} 不算数"), ("y", "乙")],
        );
        assert_eq!(filled, "a值里带 {{y}} 不算数b乙c");
        // 登记表外的双花括号原样放行（不吞 JSON、不吞值里的字面花括号）。
        let passthrough = fill_placeholders("{{unknown}} {{x}}", &[("x", "X")]);
        assert_eq!(passthrough, "{{unknown}} X");
    }
}
