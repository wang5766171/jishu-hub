//! 启动后按项目预取（v0.10.1 需求5，用户裁决 D48）。
//!
//! 技能市场有 26.8 万件，不同步目录。第三方件进推荐靠的是「按项目标签去市场搜」。以前只在新对话发出
//! 第一句话、本地候选又不足 3 件时才搜——刚打开新对话还没打字时，建议条只翻货架，货架上没有就没有，
//! 新装的机器几乎看不到技能市场的件。现在每天第一次启动以后在后台把这件事提前做掉：从最近活跃的项目
//! 问起，结果进货架（连下载量），之后打开新对话就有可推的。
//!
//! 约束：可以慢，不能让软件或电脑卡；关了插件推荐就不做。一轮**只卡时间、不卡条目**：按给的先后（最近
//! 活跃在前）一个一个问，到时间上限就收工、今天不再跑，问多少算多少。

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use chrono::NaiveDate;

use super::equip_match::is_generic_tag;
use super::equip_relevance::is_never_searched;
use super::{equip_search, equipment_db};

/// 每个项目最多拿几个具体标签去问（和首条消息的预检索同一个上限）。
pub const MAX_TAGS_PER_PROJECT: usize = super::equip_catalog::PRE_SEARCH_MAX_TAGS;
/// 开始以前先等多久：避开启动最忙的那一阵。
pub const START_DELAY: Duration = Duration::from_secs(30);
/// 两个项目之间歇多久：别一口气把请求都发出去。
pub const PAUSE_BETWEEN_PROJECTS: Duration = Duration::from_secs(2);
/// 整轮最多用多久：到点就不再开新的项目，今天就算做过了（只卡时间、不卡条目，问多少算多少）。
pub const TIME_BUDGET: Duration = Duration::from_secs(180);
/// 连着几个项目都问不到就停（多半是断网或市场不通）。
pub const MAX_FAILED_PROJECTS_IN_A_ROW: usize = 3;

/// 界面传进来的一个项目：路径 + 存着的标签（只要存着的，不按文件重算）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecentProject {
    pub path: String,
    pub tags: Vec<String>,
}

/// 挑要问的项目：按给的先后（最近活跃在前），跳过没有能拿去问的标签的，每个项目最多拿几个。
/// 泛标签（开发 / 工具）不算依据；拿去市场查不准的标签（fiber / rocket / echo）也不算。
pub fn plan(projects: &[RecentProject]) -> Vec<RecentProject> {
    let mut out = Vec::new();
    for project in projects {
        let tags: Vec<String> = project
            .tags
            .iter()
            .filter(|tag| !is_generic_tag(tag) && !is_never_searched(tag))
            .take(MAX_TAGS_PER_PROJECT)
            .cloned()
            .collect();
        if tags.is_empty() {
            continue;
        }
        out.push(RecentProject {
            path: project.path.clone(),
            tags,
        });
    }
    out
}

/// 一个项目问一趟的结果。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProjectOutcome {
    /// 带回几件。
    pub items: usize,
    /// 哪些标签没问成（断网、市场不通、超时）。问成了但一件都没有不算。
    pub failed_tags: Vec<String>,
}

/// 一个项目问一趟（联网、写货架；在后台线程上跑）：这个项目的标签放在同一次检索里
/// 查，彼此做交叉。给测试换假的市场。
pub trait ProjectSearcher {
    fn search(&mut self, tags: &[String]) -> ProjectOutcome;
}

/// 一轮的约束（测试会改小）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// 整轮最多用多久。
    pub budget: Duration,
    /// 两个项目之间歇多久。
    pub pause: Duration,
    /// 连着几个项目都问不到就停。
    pub max_failed_in_a_row: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            budget: TIME_BUDGET,
            pause: PAUSE_BETWEEN_PROJECTS,
            max_failed_in_a_row: MAX_FAILED_PROJECTS_IN_A_ROW,
        }
    }
}

/// 一轮的结果。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Outcome {
    /// 问了几个项目。
    pub projects_asked: usize,
    /// 问了几个标签。
    pub tags_asked: usize,
    /// 有标签没问成的项目数。
    pub projects_failed: usize,
    /// 连着问不到，中途停了（剩下的留到下次启动）。
    pub gave_up: bool,
    /// 到了整轮的时限，不再开新的项目（今天就算做过了）。
    pub out_of_time: bool,
}

/// 一轮：对着挑好的项目一个一个问。至少问第一个项目，之后每开一个新项目之前看一眼时限。
pub fn run_with<S: ProjectSearcher>(
    searcher: &mut S,
    plan: &[RecentProject],
    limits: Limits,
) -> Outcome {
    let started = Instant::now();
    let mut outcome = Outcome::default();
    let mut failed_in_a_row = 0usize;
    for (index, project) in plan.iter().enumerate() {
        if index > 0 {
            if started.elapsed() >= limits.budget {
                outcome.out_of_time = true;
                break;
            }
            std::thread::sleep(limits.pause);
        }
        outcome.projects_asked += 1;
        outcome.tags_asked += project.tags.len();
        let found = searcher.search(&project.tags);
        if !found.failed_tags.is_empty() {
            outcome.projects_failed += 1;
        }
        // 这个项目的标签一个都没问成才算「问不到」（多半是断网或市场不通）；
        // 问成了一部分，就当这一趟是通的，接着问下一个。
        if found.failed_tags.len() == project.tags.len() {
            failed_in_a_row += 1;
            if failed_in_a_row >= limits.max_failed_in_a_row {
                outcome.gave_up = true;
                break;
            }
        } else {
            failed_in_a_row = 0;
        }
    }
    outcome
}

/// 插件推荐的总开关和三个会用到货架的面：一个面都没开就不必问。
pub fn switch_allows(
    enabled: bool,
    input_bar: bool,
    session_card: bool,
    market_zone: bool,
) -> bool {
    enabled && (input_bar || session_card || market_zone)
}

/// 今天做过没有：没做过、或者上次是别的日子才做。
pub fn should_run(last_done: Option<NaiveDate>, today: NaiveDate) -> bool {
    last_done != Some(today)
}

fn state_path() -> PathBuf {
    crate::agent::manifest::hub_home().join("equip-prefetch.json")
}

/// 上次做完是哪一天（本地日历日）。文件在、读得出来才有的；写坏的当作没做过。
pub fn read_last_done() -> Option<NaiveDate> {
    let text = std::fs::read_to_string(state_path()).ok()?;
    NaiveDate::parse_from_str(text.trim(), "%Y-%m-%d").ok()
}

/// 记下「今天做完了」。
pub fn write_last_done(today: NaiveDate) {
    if let Some(parent) = state_path().parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = crate::util::atomic_write(
        &state_path(),
        today.format("%Y-%m-%d").to_string().as_bytes(),
    );
}

/// 真的去问：和首条消息的预检索同一条路（同一个标签 10 分钟内用缓存；刚失败过的短时间里不再联网；
/// 查到的写进货架）。
struct MarketSearch {
    installed: equip_search::InstalledSet,
}

impl MarketSearch {
    fn collect() -> Self {
        let skillhub = super::skillhub::skillhub_installed()
            .map(|list| list.keys().cloned().collect())
            .unwrap_or_default();
        MarketSearch {
            installed: equip_search::InstalledSet {
                curated: HashSet::new(),
                skillhub,
                pi: super::equip_catalog::installed_pi_refs(),
            },
        }
    }
}

impl ProjectSearcher for MarketSearch {
    fn search(&mut self, tags: &[String]) -> ProjectOutcome {
        let negative_key = |tag: &str| format!("{}{tag}", equipment_db::SEARCH_NEGATIVE_KEY_PREFIX);
        // 刚失败过的标签短时间里不再联网（和首条消息那一路同一份负缓存）：当作没问成。
        let remembered: Vec<String> = tags
            .iter()
            .filter(|tag| equipment_db::search_negative_get(&negative_key(tag)))
            .cloned()
            .collect();
        let live: Vec<String> = tags
            .iter()
            .filter(|tag| !remembered.contains(tag))
            .cloned()
            .collect();
        let mut outcome = ProjectOutcome {
            items: 0,
            failed_tags: remembered,
        };
        if live.is_empty() {
            return outcome;
        }
        let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        else {
            outcome.failed_tags.extend(live);
            return outcome;
        };
        let installed = &self.installed;
        runtime.block_on(async {
            let backend = equip_search::RealBackend;
            let ports = equip_search::db_ports(&backend);
            let cached = equip_search::CachedBackend::new(&backend, &ports);
            let report = equip_search::search(
                &live,
                equip_search::Source::All,
                super::equip_catalog::PRE_SEARCH_LIMIT,
                installed,
                &equip_search::db_ports(&cached),
            )
            .await;
            for tag in &report.failed_keywords {
                equipment_db::search_negative_put(&negative_key(tag));
            }
            outcome.items = report.items.len();
            outcome
                .failed_tags
                .extend(report.failed_keywords.iter().cloned());
        });
        outcome
    }
}

/// 同一时刻只跑一轮：一轮从排上到跑完最长几分钟，这期间界面再叫一次不该再起一轮。
static IN_FLIGHT: AtomicBool = AtomicBool::new(false);

/// 一轮的「正在做」守卫（评审遗留第 9 条，照 `window_lifecycle` 托盘刷新闸的写法）：
/// `spawn` 排上一轮时把守卫交给任务持有，任务正常收场或内部 panic（栈展开）离开作用域
/// 都会把标记放掉。以前复位写在任务最后一行：任务崩了标记永远占着，这次运行里预取不再
/// 排轮，要重启应用才恢复。
struct RoundGuard;

impl RoundGuard {
    /// 排上一轮：标记被占着（上一轮还没完）返回 `None`。
    fn acquire() -> Option<Self> {
        (!IN_FLIGHT.swap(true, Ordering::SeqCst)).then_some(RoundGuard)
    }
}

impl Drop for RoundGuard {
    fn drop(&mut self) {
        IN_FLIGHT.store(false, Ordering::SeqCst);
    }
}

/// 界面加载完项目清单以后调用：传最近活跃的项目路径（最近活跃在前）。要不要做在这里判，
/// 做也在后台做——这个函数立刻返回「有没有排上一轮」。读每个项目的标签也放在后台：清单有多长，
/// 调用线程上都不做数据库查询。
pub fn spawn(paths: Vec<String>) -> bool {
    let cfg = crate::hub::equip_recommend_config();
    if !switch_allows(
        cfg.enabled,
        cfg.input_bar,
        cfg.session_card,
        cfg.market_zone,
    ) {
        log::info!("[equip-prefetch] 推荐关着，不问");
        return false;
    }
    let today = chrono::Local::now().date_naive();
    if !should_run(read_last_done(), today) {
        return false;
    }
    let Some(round) = RoundGuard::acquire() else {
        log::info!("[equip-prefetch] 上一轮没完，不另起");
        return false;
    };
    tauri::async_runtime::spawn(async move {
        let _round = round;
        run_round(paths, today).await;
    });
    true
}

/// 一轮：等启动那阵过去 → 再看一眼开关 → 读标签、挑出可问的 → 一个一个问 → 记日子。
async fn run_round(paths: Vec<String>, today: NaiveDate) {
    tokio::time::sleep(START_DELAY).await;
    // 这一会儿里用户可能把推荐关了：开始以前再看一眼
    let cfg = crate::hub::equip_recommend_config();
    if !switch_allows(
        cfg.enabled,
        cfg.input_bar,
        cfg.session_card,
        cfg.market_zone,
    ) {
        log::info!("[equip-prefetch] 推荐关着，不问");
        return;
    }
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        // 标签只要存着的：启动后不再把每个项目的目录扫一遍
        let projects: Vec<RecentProject> = paths
            .iter()
            .map(|path| RecentProject {
                path: path.clone(),
                tags: super::project_profile::profile_tags_stored(path),
            })
            .collect();
        let plan = plan(&projects);
        if plan.is_empty() {
            // 不记日子：这一轮什么都没问（清单还没读出来、或者一处标签都读不到），下次启动再试。
            // 记了的话，一次没问成会把一整天都挡掉——2026-12-14 第十六个测试包上就是这样：
            // 读标签时拿错了钥匙，一件都读不到，却把当天记成了「做过了」。
            return None;
        }
        log::info!("[equip-prefetch] 后台问 {} 个项目", plan.len());
        let mut search = MarketSearch::collect();
        Some(run_with(&mut search, &plan, Limits::default()))
    })
    .await
    .unwrap_or(None);
    let Some(outcome) = outcome else {
        log::info!("[equip-prefetch] 没有可问的项目");
        return;
    };
    if outcome.gave_up {
        // 不记日子：下次启动再试
        log::info!("[equip-prefetch] 连着问不到，停下");
        return;
    }
    write_last_done(today);
    log::info!(
        "[equip-prefetch] 项目 {} 标签 {} 没问全 {}",
        outcome.projects_asked,
        outcome.tags_asked,
        outcome.projects_failed
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(path: &str, tags: &[&str]) -> RecentProject {
        RecentProject {
            path: path.to_string(),
            tags: tags.iter().map(|t| t.to_string()).collect(),
        }
    }

    /// 假的市场：记住被问到的标签；名字以 bad 开头的标签算没问成。
    struct FakeMarket {
        asked: Vec<String>,
    }
    impl ProjectSearcher for FakeMarket {
        fn search(&mut self, tags: &[String]) -> ProjectOutcome {
            self.asked.extend(tags.iter().cloned());
            ProjectOutcome {
                items: tags.iter().filter(|tag| !tag.starts_with("bad")).count(),
                failed_tags: tags
                    .iter()
                    .filter(|tag| tag.starts_with("bad"))
                    .cloned()
                    .collect(),
            }
        }
    }

    /// 测试里临时改过的环境变量，离开作用域时原样放回（断言失败 panic 也放得回）。
    struct Restore(Option<std::ffi::OsString>);
    impl Drop for Restore {
        fn drop(&mut self) {
            match &self.0 {
                Some(v) => std::env::set_var("JISHU_HUB_HOME", v),
                None => std::env::remove_var("JISHU_HUB_HOME"),
            }
        }
    }

    /// 把 hub 目录指到一个临时目录（记日子的文件落在那里，不碰用户的）。
    fn temp_hub() -> (
        std::sync::MutexGuard<'static, ()>,
        tempfile::TempDir,
        Restore,
    ) {
        let guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let restore = Restore(std::env::var_os("JISHU_HUB_HOME"));
        std::env::set_var("JISHU_HUB_HOME", dir.path());
        (guard, dir, restore)
    }

    /// 评审遗留第 9 条：拿着「正在做」标记的那一轮半路 panic，标记也要放掉——守卫随
    /// panic 展开被丢下，Drop 把它复位，下一次还能排轮。修复前复位写在任务最后一行：
    /// 崩了之后这次运行里预取永远排不上轮。这条是唯一动 IN_FLIGHT 的用例，收尾放干净。
    #[test]
    fn the_in_flight_flag_resets_even_when_the_round_panics() {
        let round = RoundGuard::acquire().expect("没有别的轮在跑，拿得到");
        assert!(RoundGuard::acquire().is_none(), "一轮在跑：再排只当没排上");
        // 模拟排出去的那一轮内部 panic：守卫随展开被丢下。
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let _round = round;
            panic!("这一轮内部崩了");
        }));
        assert!(panicked.is_err(), "模拟的 panic 要真的炸出来");
        assert!(
            !IN_FLIGHT.load(Ordering::SeqCst),
            "panic 之后标记已复位（修复前永远占着）"
        );
        assert!(RoundGuard::acquire().is_some(), "能再起一轮");
    }

    #[test]
    fn picks_projects_in_the_given_order_and_only_those_with_a_specific_tag() {
        let projects = [
            project("a", &["开发", "react", "rust", "ci", "tailwind"]),
            project("b", &[]),
            project("c", &["开发", "工具"]),
            project("d", &["python"]),
            project("e", &["go"]),
            // 只有拿去市场查不准的标签：整个项目不问
            project("f", &["fiber"]),
            project("g", &["echo", "tauri"]),
        ];
        // 泛标签（开发 / 工具）不算依据；一个项目最多拿 5 个具体标签，多的不带；先后照给的来，不卡条数
        let picked = plan(&projects);
        assert_eq!(
            picked,
            vec![
                project("a", &["react", "rust", "ci", "tailwind"]),
                project("d", &["python"]),
                project("e", &["go"]),
                project("g", &["tauri"]),
            ],
            "f 整个跳过；g 只带查得准的那一个"
        );
        // 超过 5 个具体标签：只带前 5 个
        let many = project("m", &["a", "b", "c", "d", "e", "f", "g"]);
        assert_eq!(plan(&[many])[0].tags, vec!["a", "b", "c", "d", "e"]);
    }

    /// 只卡时间、不卡条目：时间够就一个不落地问完，项目再多也不截断。
    #[test]
    fn asks_every_project_when_time_allows() {
        let plan: Vec<RecentProject> = (0..40)
            .map(|n| project(&format!("p{n}"), &["rust"]))
            .collect();
        let mut market = FakeMarket { asked: Vec::new() };
        let outcome = run_with(
            &mut market,
            &plan,
            Limits {
                pause: Duration::ZERO,
                ..Limits::default()
            },
        );
        assert_eq!(outcome.projects_asked, 40);
        assert!(!outcome.out_of_time);
    }

    /// 一轮的时间上限是 3 分钟（只卡时间、不卡条目：到点收工，今天就算做过了）。
    #[test]
    fn the_time_budget_is_three_minutes() {
        assert_eq!(TIME_BUDGET, Duration::from_secs(180));
    }

    /// 一个项目的标签放在同一次检索里问（彼此做交叉）；只问成一部分不算「问不到」。
    #[test]
    fn asks_project_by_project_and_counts_what_failed() {
        let plan = vec![
            project("a", &["react", "bad-network"]),
            project("b", &["rust"]),
        ];
        let mut market = FakeMarket { asked: Vec::new() };
        let outcome = run_with(
            &mut market,
            &plan,
            Limits {
                pause: Duration::ZERO,
                ..Limits::default()
            },
        );
        assert_eq!(market.asked, vec!["react", "bad-network", "rust"]);
        assert_eq!(
            outcome,
            Outcome {
                projects_asked: 2,
                tags_asked: 3,
                projects_failed: 1,
                gave_up: false,
                out_of_time: false
            }
        );
    }

    /// 一个项目里只问成一部分标签，不算「问不到」：连着三个这样的项目也不停。
    #[test]
    fn a_project_with_only_some_tags_asked_does_not_count_as_unreachable() {
        let plan = vec![
            project("a", &["bad-1", "react"]),
            project("b", &["bad-2", "vue"]),
            project("c", &["bad-3", "rust"]),
            project("d", &["go"]),
        ];
        let mut market = FakeMarket { asked: Vec::new() };
        let outcome = run_with(
            &mut market,
            &plan,
            Limits {
                pause: Duration::ZERO,
                ..Limits::default()
            },
        );
        assert!(!outcome.gave_up, "每个项目都问成了一部分，不算断网");
        assert_eq!(
            market.asked,
            vec!["bad-1", "react", "bad-2", "vue", "bad-3", "rust", "go"]
        );
        assert_eq!(outcome.projects_asked, 4);
        assert_eq!(outcome.projects_failed, 3, "三个项目都有标签没问成");
    }

    #[test]
    fn gives_up_after_three_projects_in_a_row_that_could_not_be_asked() {
        let plan = vec![
            project("a", &["bad-1"]),
            project("b", &["bad-2"]),
            project("c", &["bad-3"]),
            project("d", &["bad-4"]),
            project("e", &["rust"]),
        ];
        let mut market = FakeMarket { asked: Vec::new() };
        let outcome = run_with(
            &mut market,
            &plan,
            Limits {
                pause: Duration::ZERO,
                ..Limits::default()
            },
        );
        assert_eq!(
            market.asked,
            vec!["bad-1", "bad-2", "bad-3"],
            "第四个不再问"
        );
        assert_eq!(
            outcome,
            Outcome {
                projects_asked: 3,
                tags_asked: 3,
                projects_failed: 3,
                gave_up: true,
                out_of_time: false
            }
        );
    }

    /// 中间有一个问成了，「连着」就从头数。
    #[test]
    fn a_good_project_in_between_restarts_the_counting() {
        let plan = vec![
            project("a", &["bad-1"]),
            project("b", &["bad-2"]),
            project("c", &["rust"]),
            project("d", &["bad-3"]),
            project("e", &["bad-4"]),
            project("f", &["bad-5"]),
            project("g", &["bad-6"]),
        ];
        let mut market = FakeMarket { asked: Vec::new() };
        let outcome = run_with(
            &mut market,
            &plan,
            Limits {
                pause: Duration::ZERO,
                ..Limits::default()
            },
        );
        assert_eq!(
            market.asked,
            vec!["bad-1", "bad-2", "rust", "bad-3", "bad-4", "bad-5"],
            "c 问成了，之后连着三个才停"
        );
        assert!(outcome.gave_up);
        assert_eq!(outcome.projects_failed, 5);
    }

    #[test]
    fn stops_starting_new_projects_once_the_time_is_up() {
        let plan = vec![
            project("a", &["react"]),
            project("b", &["rust"]),
            project("c", &["go"]),
        ];
        let mut market = FakeMarket { asked: Vec::new() };
        // 时限是 0：至少问第一个，之后不再开新的项目
        let outcome = run_with(
            &mut market,
            &plan,
            Limits {
                budget: Duration::ZERO,
                pause: Duration::ZERO,
                ..Limits::default()
            },
        );
        assert_eq!(market.asked, vec!["react"]);
        assert_eq!(
            outcome,
            Outcome {
                projects_asked: 1,
                tags_asked: 1,
                projects_failed: 0,
                gave_up: false,
                out_of_time: true
            }
        );
    }

    #[test]
    fn the_switch_decides_whether_to_ask_at_all() {
        assert!(!switch_allows(false, true, true, true), "总开关关着：不问");
        assert!(
            !switch_allows(true, false, false, false),
            "三个面都关着：货架上的件哪儿也不显示，不问"
        );
        assert!(switch_allows(true, true, false, false));
        assert!(switch_allows(true, false, true, false));
        assert!(switch_allows(true, false, false, true));
    }

    #[test]
    fn once_a_day_and_the_day_is_remembered_in_a_file() {
        let (_guard, _dir, _restore) = temp_hub();
        let today = NaiveDate::from_ymd_opt(2026, 12, 13).unwrap();
        let yesterday = NaiveDate::from_ymd_opt(2026, 12, 12).unwrap();
        assert!(should_run(read_last_done(), today), "还没做过");
        write_last_done(today);
        assert_eq!(read_last_done(), Some(today));
        assert!(!should_run(read_last_done(), today), "今天做过了：不再做");
        assert!(
            should_run(Some(yesterday), today),
            "上次是别的日子做的：今天要做"
        );
    }

    #[test]
    fn a_damaged_note_counts_as_not_done() {
        let (_guard, dir, _restore) = temp_hub();
        std::fs::write(dir.path().join("equip-prefetch.json"), "not a date").unwrap();
        assert_eq!(read_last_done(), None);
    }
}
