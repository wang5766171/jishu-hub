//! 插件推荐的命中与打分规则（hub 侧，v0.10.1 需求5）。
//!
//! 产品语义（用户裁决 2026-12-05）：自动推荐（新对话的建议条、会话里的推荐卡）
//! 是纯自动的，只认两件事——当前项目的标签、用户正在输入 / 刚发出的内容。两者
//! 都对不上的一律不推，没有兜底（宁缺毋滥）。
//!
//! 规则与前端 `src/features/equipment/match.ts` 是同一套：规则表与样例是同一份
//! 文件（`match-rules.json` / `match-samples.json`——Rust 编译期内嵌，前端直接
//! import），两端的单测跑同一组样例。改规则先改样例，两端一起红。
//!
//! 候选资格（四条都要满足）：有依据（至少一个项目标签、或输入里的一个词，出现
//! 在这件东西的标签 / 名称 / 说明里——技能市场件的名称算上 slug）；没装过；有质量
//! 信号（官方件有星级，第三方件有标题与一句话说明、评分不低于同批中位数——标签
//! 可能为空：货架标签是市场真实分类，不是必须有的属性）；不在排除里。
//!
//! 打分：输入命中 2 分；具体的项目标签 1 分；泛标签（开发、编程……）0.5 分；
//! 同分按质量信号排，再按 ref 排序保证两端同序。

use std::collections::HashSet;

use serde::Deserialize;

pub const RULES_JSON: &str = include_str!("../../../src/features/equipment/match-rules.json");
/// 共用样例（只在两端的单测里跑）。
#[cfg(test)]
pub(crate) const SAMPLES_JSON: &str =
    include_str!("../../../src/features/equipment/match-samples.json");

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MatchRules {
    /// 文件头的说明（给人看的；结构守卫照常认它这一项）。
    _comment: serde_json::Value,
    /// 泛标签：匹配时权重减半。
    pub generic_tags: Vec<String>,
    /// 常见缩写对照：同组的词算同一个词。
    pub aliases: Vec<(String, String)>,
    /// 这些形态的件不进任何推荐面（主题）。
    pub theme_kinds: Vec<String>,
    /// 输入里的英文词中不算依据的停用词。
    pub input_stop_words: Vec<String>,
    /// 只看输入开头这一段（长消息 / 粘贴的日志后半截不参与匹配）。
    pub input_window_chars: usize,
    /// 输入里的英文词至少这么长才拿去对名称与说明（单字母的词只走「标签在输入里」那一路）。
    pub min_input_word_chars: usize,
    /// 各处的上限。hub 侧只用「候选目录」那一个，其余三个是前端建议条的——
    /// 写在同一份规则表里，两端看得到同一组数。
    pub limits: Limits,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
#[allow(dead_code)] // 建议条的三个上限由前端读（同一份规则表）
pub struct Limits {
    /// 建议条最多几件可安装。
    pub suggest_install: usize,
    /// 建议条最多几个已装技能。
    pub suggest_mounted: usize,
    /// 已装技能「更多」里最多列几个。
    pub mounted_more: usize,
    /// 给智能体的候选目录最多几件。
    pub catalog: usize,
}

/// 出厂规则表（编译期内嵌）按声明的结构解析。解析失败返回 Err 不 panic
///（评审修复 C21：真坏了不该在 async 命令里 panic，那条发送会挂住）。
fn parse_rules(json: &str) -> Result<MatchRules, String> {
    serde_json::from_str(json).map_err(|e| {
        format!("match-rules.json 结构非法（插件推荐匹配规则表解析失败，检查字段拼写）: {e}")
    })
}

/// 规则表解析失败时的兜底：上限全 0、没有任何别名 / 泛标签——推荐明确地
/// 「一件都不出」（宁缺毋滥），而不是拿半套规则硬猜。
fn broken_rules_fallback() -> MatchRules {
    MatchRules {
        _comment: serde_json::Value::Null,
        generic_tags: Vec::new(),
        aliases: Vec::new(),
        theme_kinds: Vec::new(),
        input_stop_words: Vec::new(),
        input_window_chars: 0,
        min_input_word_chars: 1,
        limits: Limits {
            suggest_install: 0,
            suggest_mounted: 0,
            mounted_more: 0,
            catalog: 0,
        },
    }
}

pub fn rules() -> &'static MatchRules {
    static RULES: std::sync::OnceLock<MatchRules> = std::sync::OnceLock::new();
    RULES.get_or_init(|| match parse_rules(RULES_JSON) {
        Ok(rules) => rules,
        Err(e) => {
            // 出厂那份是编译期内嵌的，运行时没有别的路会改它；到这一步说明
            // 构建产物坏了。按「一件都不推」处理并记日志（评审修复 C21）。
            log::error!("[equip-match] {e}；本版本插件推荐按「匹配不出」处理");
            broken_rules_fallback()
        }
    })
}

fn is_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric()
}

/// 文本比较前统一转小写（两端同一个口径）。
pub fn fold(text: &str) -> String {
    text.to_lowercase()
}

/// 纯英文 / 数字词（可含连字符、下划线、点）：按整词命中；带汉字或其它字符的
/// 按子串命中。
fn is_plain_word(term: &str) -> bool {
    !term.is_empty()
        && term
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '_' | '.'))
}

/// 整词出现：命中处的前后一个字符都不是英文字母 / 数字（首尾算边界——汉字也
/// 不算词内字符）。
fn whole_word(haystack: &str, word: &str) -> bool {
    let mut from = 0;
    while let Some(at) = haystack[from..].find(word) {
        let start = from + at;
        let end = start + word.len();
        let boundary = |c: Option<char>| !c.is_some_and(is_word_char);
        if boundary(haystack[..start].chars().next_back())
            && boundary(haystack[end..].chars().next())
        {
            return true;
        }
        from = end;
    }
    false
}

/// 一个词与它在缩写对照表里的同组词（都转小写）。空词只有它自己。
pub fn term_variants(term: &str) -> Vec<String> {
    let term = fold(term.trim());
    let mut out = vec![term.clone()];
    if term.is_empty() {
        return out;
    }
    for (a, b) in &rules().aliases {
        let (a, b) = (fold(a), fold(b));
        if a == term && !out.contains(&b) {
            out.push(b);
        } else if b == term && !out.contains(&a) {
            out.push(a);
        }
    }
    out
}

/// 词的归一键：同组缩写算同一个词（取组里最长的那个当代表）——用来去重。
pub fn group_key(term: &str) -> String {
    let term = fold(term.trim());
    for (a, b) in &rules().aliases {
        let (a, b) = (fold(a), fold(b));
        if a == term || b == term {
            return if a.len() >= b.len() { a } else { b };
        }
    }
    term
}

/// 命中规则：`haystack` 必须已经转小写。
/// - 中文词（以及任何带非 ASCII 字符的词）：子串命中——「分镜」命中「视频分镜脚本」；
/// - 英文 / 数字词：整词命中，不分大小写，连字符、下划线、点算词边界——
///   `rust` 命中 `rust-backend`，不命中 `trust`；
/// - 常见缩写按对照表算同一个词：`ts` 命中 `typescript`。
pub fn term_hits(haystack_lower: &str, term: &str) -> bool {
    // 空词不算命中（空串是任何文本的子串）。
    if term.trim().is_empty() {
        return false;
    }
    term_variants(term).into_iter().any(|v| {
        if is_plain_word(&v) {
            whole_word(haystack_lower, &v)
        } else {
            haystack_lower.contains(&v)
        }
    })
}

/// 技能市场件的 slug（`skillhub:<slug>` 后面那一段）：本地匹配把它算进名称——这类件的
/// 名字可能全是汉字，英文标签只在 slug 里（2026-12-13 实测：名字对口的件里 17% 是这样，
/// 不算 slug 的话检索认得、进了货架却再也匹配不上）。别的件没有。
pub fn slug_of(r#ref: &str) -> Option<&str> {
    r#ref.strip_prefix("skillhub:")
}

/// 泛标签（开发、编程……）：匹配时权重减半。
pub fn is_generic_tag(tag: &str) -> bool {
    rules().generic_tags.iter().any(|g| g == tag)
}

/// 文本里的英文 / 数字词（已转小写的文本；去重，按首次出现的顺序）。
pub fn ascii_words(text_lower: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    for c in text_lower.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            cur.push(c);
        } else if !cur.is_empty() {
            if !out.contains(&cur) {
                out.push(cur.clone());
            }
            cur.clear();
        }
    }
    if !cur.is_empty() && !out.contains(&cur) {
        out.push(cur);
    }
    out
}

/// 输入开头那一段里，拿去对名称与说明的英文词（够长、不是停用词）。
fn input_words(input: &str) -> Vec<String> {
    let window: String = fold(input)
        .chars()
        .take(rules().input_window_chars)
        .collect();
    ascii_words(&window)
        .into_iter()
        .filter(|w| {
            w.chars().count() >= rules().min_input_word_chars
                && !rules().input_stop_words.iter().any(|s| s == w)
        })
        .collect()
}

/// 输入参与匹配的那一段（转小写）。
fn input_window(input: &str) -> String {
    fold(input)
        .chars()
        .take(rules().input_window_chars)
        .collect()
}

/// 依据来自哪边：输入命中排前，其次项目标签。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Basis {
    Input,
    Project,
}

/// 一件可被推荐的东西（官方件或第三方件）。
#[derive(Debug, Clone)]
pub struct Target<'a> {
    pub r#ref: &'a str,
    pub tags: &'a [String],
    pub title: &'a str,
    pub description: &'a str,
    /// 1~5 星。
    pub stars: u8,
    /// 质量信号：官方件是星级，第三方件是评分（没有就用星级）。
    pub quality: f64,
    pub kind: Option<&'a str>,
}

impl Target<'_> {
    pub fn is_official(&self) -> bool {
        self.r#ref.starts_with("curated:")
    }
}

/// 打完分的一件。
#[derive(Debug, Clone)]
pub struct Hit {
    pub r#ref: String,
    pub score: f64,
    pub quality: f64,
    /// 依据来自哪边（hub 侧拼目录时不分先后；前端建议条的标题靠它）。
    #[allow(dead_code)]
    pub basis: Basis,
}

/// 排序与上限之前的一次命中（质量线要在整批上算）。
struct Scored {
    hit: Hit,
    official: bool,
}

fn median(values: &mut [f64]) -> f64 {
    values.sort_by(f64::total_cmp);
    let n = values.len();
    if n % 2 == 1 {
        values[n / 2]
    } else {
        (values[n / 2 - 1] + values[n / 2]) / 2.0
    }
}

/// 打分排序：返回至多 `limit` 件，分数从高到低。
///
/// - `installed_refs`：已装的跳过（建议条与候选目录都不推已装的；给「已装技能
///   胶囊」用时传空集、`targets` 换成已装的件）；
/// - `official_only`：只认官方件；
/// - `exclude_refs`：明确不进的（这个会话推过 / 看过的）。
/// 候选是 0 就返回空——没有兜底。
pub fn rank(
    targets: &[Target<'_>],
    project_tags: &[String],
    input: &str,
    installed_refs: &HashSet<String>,
    official_only: bool,
    exclude_refs: &HashSet<String>,
    limit: usize,
) -> Vec<Hit> {
    let rules = rules();
    // 项目标签去重（同一个标签只算一次）。
    let mut tags_seen: Vec<String> = Vec::new();
    for tag in project_tags {
        let tag = fold(tag.trim());
        if !tag.is_empty() && !tags_seen.contains(&tag) {
            tags_seen.push(tag);
        }
    }
    let text = input_window(input);
    let words = input_words(input);
    let mut scored: Vec<Scored> = Vec::new();
    for target in targets {
        if installed_refs.contains(target.r#ref) || exclude_refs.contains(target.r#ref) {
            continue;
        }
        let official = target.is_official();
        if official_only && !official {
            continue;
        }
        // 主题不进任何推荐面。
        if target
            .kind
            .is_some_and(|k| rules.theme_kinds.iter().any(|t| t == k))
        {
            continue;
        }
        if target.stars < 3 {
            continue;
        }
        // 官方件的规则不动：标签为空不进候选（官方件的标签是 curated 档案给的）。
        // 第三方件不再要求有标签——货架标签现在是市场真实分类，扩展库与没有
        // 分类的技能市场件可能没有，但标题 / 说明是好的；改看「标题或说明为空
        // 就排除」（v0.10.1 需求5 改动2 的资格线）。
        if official && target.tags.is_empty() {
            continue;
        }
        if !official && (target.title.trim().is_empty() || target.description.trim().is_empty()) {
            continue;
        }
        let mut parts: Vec<&str> = target.tags.iter().map(String::as_str).collect();
        parts.push(target.title);
        parts.push(target.description);
        parts.extend(slug_of(target.r#ref));
        let haystack = fold(&parts.join("\n"));
        let mut score = 0.0;
        for tag in &tags_seen {
            if term_hits(&haystack, tag) {
                score += if is_generic_tag(tag) { 0.5 } else { 1.0 };
            }
        }
        // 输入：件自己的标签出现在输入里；输入里的英文词出现在件的标签 / 名称 /
        // 说明里。两条路找到的同一个词只算一次。
        let mut terms: Vec<String> = Vec::new();
        let mut note = |key: String| {
            if !terms.contains(&key) {
                terms.push(key);
            }
        };
        for tag in target.tags {
            if term_hits(&text, tag) {
                note(group_key(tag));
            }
        }
        for word in &words {
            if term_hits(&haystack, word) {
                note(group_key(word));
            }
        }
        score += 2.0 * terms.len() as f64;
        if score <= 0.0 {
            continue;
        }
        scored.push(Scored {
            hit: Hit {
                r#ref: target.r#ref.to_string(),
                score,
                quality: target.quality,
                basis: if terms.is_empty() {
                    Basis::Project
                } else {
                    Basis::Input
                },
            },
            official,
        });
    }
    // 第三方件的质量线之二：评分不低于同批第三方里位数的才留（官方件不参与）。
    let third: Vec<f64> = scored
        .iter()
        .filter(|s| !s.official)
        .map(|s| s.hit.quality)
        .collect();
    if third.len() >= 2 {
        let median = median(&mut third.clone());
        scored.retain(|s| s.official || s.hit.quality >= median);
    }
    scored.sort_by(|a, b| {
        b.hit
            .score
            .total_cmp(&a.hit.score)
            .then(b.hit.quality.total_cmp(&a.hit.quality))
            .then(a.hit.r#ref.cmp(&b.hit.r#ref))
    });
    scored.into_iter().take(limit).map(|s| s.hit).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, Deserialize)]
    struct SampleEntry {
        r#ref: String,
        #[serde(default)]
        kind: Option<String>,
        #[serde(default)]
        title: String,
        #[serde(default)]
        tags: Vec<String>,
        #[serde(default = "default_sample_stars")]
        stars: u8,
        #[serde(default)]
        description: String,
        #[serde(default)]
        score: Option<f64>,
    }

    fn default_sample_stars() -> u8 {
        3
    }

    #[derive(Debug, Deserialize)]
    struct RankCase {
        name: String,
        catalog: Vec<SampleEntry>,
        #[serde(default)]
        project_tags: Vec<String>,
        #[serde(default)]
        input: String,
        #[serde(default)]
        installed: Vec<String>,
        #[serde(default)]
        official_only: bool,
        #[serde(default)]
        exclude: Vec<String>,
        #[serde(default)]
        limit: Option<usize>,
        expected: Vec<String>,
    }

    #[derive(Debug, Deserialize)]
    struct Samples {
        term_cases: Vec<TermCase>,
        generic_cases: Vec<GenericCase>,
        rank_cases: Vec<RankCase>,
    }

    #[derive(Debug, Deserialize)]
    struct TermCase {
        term: String,
        haystack: String,
        hit: bool,
    }

    #[derive(Debug, Deserialize)]
    struct GenericCase {
        tag: String,
        generic: bool,
    }

    fn samples() -> Samples {
        serde_json::from_str(SAMPLES_JSON).expect("match-samples.json 结构非法")
    }

    /// 命中规则（B01-CU-4）：与前端跑同一组样例。
    #[test]
    fn term_cases_match_the_shared_samples() {
        for case in samples().term_cases {
            let got = term_hits(&fold(&case.haystack), &case.term);
            assert_eq!(
                got, case.hit,
                "词 {:?} 对 {:?}：期望 {}，实际 {}",
                case.term, case.haystack, case.hit, got
            );
        }
    }

    #[test]
    fn generic_tags_match_the_shared_samples() {
        for case in samples().generic_cases {
            assert_eq!(
                is_generic_tag(&case.tag),
                case.generic,
                "标签 {:?}",
                case.tag
            );
        }
    }

    /// 打分与上限（B01-CU-5 / CU-6 / CU-7）：与前端跑同一组样例，结果逐条相同。
    #[test]
    fn rank_cases_match_the_shared_samples() {
        let cases = samples().rank_cases;
        assert!(cases.len() >= 10, "样例太少，守卫没意义：{}", cases.len());
        for case in &cases {
            let targets: Vec<Target<'_>> = case
                .catalog
                .iter()
                .map(|e| Target {
                    r#ref: &e.r#ref,
                    tags: &e.tags,
                    title: &e.title,
                    description: &e.description,
                    stars: e.stars,
                    quality: e.score.unwrap_or(e.stars as f64),
                    kind: e.kind.as_deref(),
                })
                .collect();
            let installed: HashSet<String> = case.installed.iter().cloned().collect();
            let exclude: HashSet<String> = case.exclude.iter().cloned().collect();
            let limit = case.limit.unwrap_or(rules().limits.catalog);
            let got: Vec<String> = rank(
                &targets,
                &case.project_tags,
                &case.input,
                &installed,
                case.official_only,
                &exclude,
                limit,
            )
            .into_iter()
            .map(|h| h.r#ref)
            .collect();
            assert_eq!(got, case.expected, "样例 {}", case.name);
        }
    }

    /// 守卫（C21）：出厂内嵌的规则表能按声明的结构解析，条目数大于 0——这份
    /// 表运行时没有别的路会改它，能不能解析在这里说死。
    #[test]
    fn shipped_rules_parse_and_carry_entries() {
        let parsed = parse_rules(RULES_JSON).expect("出厂规则表必须能解析");
        assert!(!parsed.generic_tags.is_empty(), "泛标签清单不能是空的");
        assert!(!parsed.aliases.is_empty(), "缩写对照不能是空的");
        assert!(parsed.limits.catalog > 0, "候选目录上限得大于 0");
        assert!(parsed.limits.suggest_install > 0);
    }

    /// 守卫（C21）：规则表真坏了时走「明确状态」——解析返回 Err、兜底规则一件
    /// 都不推——而不是在 async 命令里 panic。
    #[test]
    fn broken_rules_give_a_clear_no_recommendation_state() {
        assert!(parse_rules("{ 坏掉的 json").is_err(), "解析失败返回 Err");
        assert!(
            parse_rules(r#"{"generic_tags": [] }"#).is_err(),
            "缺了必填字段（deny_unknown_fields 之外的必填项）也算解析失败"
        );
        let broken = broken_rules_fallback();
        assert_eq!(
            broken.limits.catalog, 0,
            "兜底规则候选目录上限 0：一件都不推"
        );
        // 兜底规则喂给 rank：任何输入都出不了件。
        let tags = ["rust".to_string()];
        let targets = [Target {
            r#ref: "skillhub:any",
            tags: &tags,
            title: "任意件",
            description: "说明",
            stars: 5,
            quality: 5.0,
            kind: None,
        }];
        assert!(rank(
            &targets,
            &tags,
            "rust",
            &HashSet::new(),
            false,
            &HashSet::new(),
            broken.limits.catalog
        )
        .is_empty());
    }
}
