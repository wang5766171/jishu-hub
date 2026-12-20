//! 检索的相关度规则，以及「拿哪个词去市场查」（v0.10.1 需求5）。
//!
//! 技能市场是模糊匹配：拿 `react` 去查会带回 reactor-*，拿 `ci` 去查会带回 cinematic-*；
//! 按下载量排在前面的，又多是只在说明里提了一嘴这个标签的大杂烩。所以查回来以后
//! 要分档看「这个标签出现在这件东西的哪里」，再拿项目里的别的标签交叉一遍。
//!
//! - **档位**：名字里有（slug / 名称）[`LEVEL_NAME`]；说明的开头 [`LEVEL_HEAD`]；说明的
//!   后文 [`LEVEL_REST`]；哪儿都没有 = 0（不返回）。
//! - **交叉**：同时对上项目里几个别的标签（[`Relevance`]）。先比档位，再比交叉，再比下载量。
//! - **换词 / 不查 / 只认技术分类**：下边三张表——2026-12-13 拿规则表认得的 72 个标签
//!   各查一页实测定的；改表前先重跑一遍量测。
//!
//! 这里只有规则与常量，不带 IO；怎么查、怎么汇总在 [`super::equip_search`]。

use super::equip_match::term_hits;

/// 说明的「开头」取前几个字符。
const HEAD_CHARS: usize = 120;

/// 标签出现在名字里（slug / 名称）：这件东西就是干这个的。
pub const LEVEL_NAME: u8 = 3;
/// 标签出现在说明的开头：一开口就提到。
pub const LEVEL_HEAD: u8 = 2;
/// 标签只在说明的后文出现：顺带提一嘴。
pub const LEVEL_REST: u8 = 1;

/// 每个关键词每个数据源最多留几件。
pub const KEEP_PER_KEYWORD: usize = 3;

/// 标签本身是普通英文词，换一个更具体的说法去市场查。校验与本地匹配照旧按标签本身
/// （同组缩写认得新说法）。实测（按下载量取 100 件，名字对口的件数）：`go` 0 → 95，
/// `next` 10 → 64，`make` 4（只有 1 件是对的）→ 9，`express` 22（只有 1 件是对的）→ 2。
pub const MARKET_KEYWORDS: &[(&str, &str)] = &[
    ("go", "golang"),
    ("next", "nextjs"),
    ("make", "makefile"),
    ("express", "express.js"),
];

/// 标签是普通英文词，查回来的全是别的东西（回显小工具、化纤采购、选股策略），也没有
/// 更具体的说法可换：不查。
pub const NEVER_SEARCHED: &[&str] = &["echo", "fiber", "rocket"];

/// 标签是普通英文词，市场里同名的还有星座运势、电子显微镜、展会海报、标书工具、安全护栏：
/// 只认归在技术分类（[`TECHNICAL_CATEGORIES`]）下的件。
pub const COMMON_WORD_TAGS: &[&str] = &["astro", "electron", "expo", "rails", "swift"];

/// 市场分类 key 里算技术的几个。
pub const TECHNICAL_CATEGORIES: &[&str] = &["ai-agent", "dev-programming", "it-ops-security"];

/// 拿去市场查用哪个词（没登记的就是标签本身）。
pub fn market_keyword(keyword: &str) -> &str {
    MARKET_KEYWORDS
        .iter()
        .find(|(tag, _)| *tag == keyword)
        .map(|(_, word)| *word)
        .unwrap_or(keyword)
}

/// 这个关键词不拿去市场查。
pub fn is_never_searched(keyword: &str) -> bool {
    NEVER_SEARCHED.contains(&keyword)
}

/// 这个关键词是普通英文词：只认技术分类下的件。
pub fn needs_technical_category(keyword: &str) -> bool {
    COMMON_WORD_TAGS.contains(&keyword)
}

pub fn is_technical_category(category: &str) -> bool {
    TECHNICAL_CATEGORIES.contains(&category)
}

/// 一件东西对一个关键词有多对得上：先比档位，再比交叉（同数目的别的关键词也命中）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Relevance {
    pub level: u8,
    pub cross: u8,
}

/// 文本的开头一段（按字符数取，不切坏汉字）。
fn head(text: &str) -> &str {
    match text.char_indices().nth(HEAD_CHARS) {
        Some((at, _)) => &text[..at],
        None => text,
    }
}

/// 一个词出现在哪一档。`name_lower` / `description_lower` 必须已经转小写。
pub fn level_of(term: &str, name_lower: &str, description_lower: &str) -> u8 {
    if term_hits(name_lower, term) {
        LEVEL_NAME
    } else if term_hits(head(description_lower), term) {
        LEVEL_HEAD
    } else if term_hits(description_lower, term) {
        LEVEL_REST
    } else {
        0
    }
}

/// [`level_of`] 算出来一件东西的 [`Relevance`]：对 `keyword` 的档位，加上 `keywords` 里
/// 别的词也命中的个数。
pub fn relevance_of(
    keyword: &str,
    keywords: &[String],
    name_lower: &str,
    description_lower: &str,
) -> Relevance {
    let level = level_of(keyword, name_lower, description_lower);
    let cross = keywords
        .iter()
        .filter(|other| other.as_str() != keyword)
        .filter(|other| level_of(other, name_lower, description_lower) > 0)
        .count() as u8;
    Relevance { level, cross }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn level(term: &str, name: &str, description: &str) -> u8 {
        level_of(term, &name.to_lowercase(), &description.to_lowercase())
    }

    fn relevance(keyword: &str, keywords: &[String], name: &str, description: &str) -> Relevance {
        relevance_of(
            keyword,
            keywords,
            &name.to_lowercase(),
            &description.to_lowercase(),
        )
    }

    /// 三档：名字里、说明的开头、说明的后文；哪儿都没有是 0。市场端模糊匹配带回来的
    /// 不算（reactor 里没有 react、cinematic 里没有 ci）。
    #[test]
    fn a_term_is_placed_by_where_it_shows_up() {
        assert_eq!(
            level("tauri", "Tauri 2 Windows 脚手架", "Tauri 2 脚手架"),
            LEVEL_NAME
        );
        assert_eq!(
            level("tauri", "桌面脚手架", "给 Tauri 2 用，Rust 编写"),
            LEVEL_HEAD
        );
        let long = format!("{} tauri", "很长的说明".repeat(40));
        assert_eq!(level("tauri", "桌面脚手架", &long), LEVEL_REST);
        assert_eq!(level("tauri", "桌面脚手架", "跨平台桌面应用"), 0);
        assert_eq!(
            level("react", "reactor-vessel-procurement-radar", "反应釜商机"),
            0
        );
        assert_eq!(level("ci", "cinematic-comic", "电影级漫画生成"), 0);
        // 名字是汉字、英文标签只在 slug 里：算名字里。
        assert_eq!(level("cic", "cic", "全国电子印章互认平台"), LEVEL_NAME);
    }

    /// 交叉：对得上查的这个词之外，还对得上同批的几个词；档次高的不会因为交叉少而排到
    /// 「只提了一嘴」的后面（先比档位）。
    #[test]
    fn cross_counts_the_other_keywords_and_never_outranks_the_level() {
        let keywords: Vec<String> = ["tailwind", "react", "typescript"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let dedicated = relevance(
            "tailwind",
            &keywords,
            "tailwind-design-system",
            "tailwind 组件",
        );
        let generalist = relevance(
            "tailwind",
            &keywords,
            "web-development",
            "React、Tailwind、TypeScript 全栈",
        );
        assert_eq!(
            dedicated,
            Relevance {
                level: LEVEL_NAME,
                cross: 0
            }
        );
        assert_eq!(
            generalist,
            Relevance {
                level: LEVEL_HEAD,
                cross: 2
            }
        );
        assert!(
            dedicated > generalist,
            "对口的在前，哪怕大杂烩交叉到两个标签"
        );
        let both = relevance(
            "tailwind",
            &keywords,
            "react-vite-tailwind-kit",
            "React 与 Tailwind",
        );
        assert_eq!(
            both,
            Relevance {
                level: LEVEL_NAME,
                cross: 1
            }
        );
    }

    /// 说明的开头按字符数算：第 120 个字符以内算开头，之外算后文。
    #[test]
    fn the_head_is_the_first_120_characters() {
        let inside = format!("{} tauri", "字".repeat(114)); // tauri 的最后一个字符正是第 120 个
        assert_eq!(level("tauri", "x", &inside), LEVEL_HEAD);
        let outside = format!("{} tauri", "字".repeat(115)); // 最后一个字符落在第 121 个
        assert_eq!(level("tauri", "x", &outside), LEVEL_REST);
    }

    /// 三张表和技术分类的清单由这条用例整份钉住：改表（换词 / 不查 / 只认技术分类）必须
    /// 同时改这里——表是 2026-12-13 拿 72 个标签量出来的，不是随手填的。没登记的标签照旧。
    #[test]
    fn the_hint_tables_decide_what_to_ask_and_what_to_trust() {
        assert_eq!(
            MARKET_KEYWORDS,
            [
                ("go", "golang"),
                ("next", "nextjs"),
                ("make", "makefile"),
                ("express", "express.js"),
            ]
        );
        assert_eq!(NEVER_SEARCHED, ["echo", "fiber", "rocket"]);
        assert_eq!(
            COMMON_WORD_TAGS,
            ["astro", "electron", "expo", "rails", "swift"]
        );
        assert_eq!(
            TECHNICAL_CATEGORIES,
            ["ai-agent", "dev-programming", "it-ops-security"]
        );
        assert_eq!(market_keyword("go"), "golang");
        assert_eq!(market_keyword("rust"), "rust", "没登记的是标签本身");
        assert!(is_never_searched("fiber"));
        assert!(!is_never_searched("rust"));
        assert!(needs_technical_category("astro"));
        assert!(!needs_technical_category("tauri"));
        assert!(is_technical_category("dev-programming"));
        assert!(!is_technical_category("life-service"));
        assert!(!is_technical_category(""));
    }
}
