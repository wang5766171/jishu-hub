//! 命令行 ↔ 界面之间「项目可能变了」的信号（v0.10.2 需求9 批次02）。
//!
//! 命令行在一个项目里跑完回合，那个项目可能才刚被机枢认识（会话记录落在它名下）。界面手里那份项目清单
//! 只在重读时更新，此前只有指挥台自动登记目录那一条路会通知界面重读。这里补上命令行这一条：命令行发
//! 一行信号，正在运行的界面收到后发界面事件 `projects-changed`（接入在 `commands::project_signals`）。
//!
//! 信号落在数据目录里的一份文件（[`signal_file`]）：命令行往里追加一行（[`send`]）；界面起一个线程每隔一秒
//! 看一眼这份文件有没有新行，有就一条条交给接入层（[`serve`]）。
//! - 为什么是文件：两个进程之间要一个谁都不用等谁的通知。标准库在这个工具链上没有命名管道；开本机端口
//!   会触发系统防火墙的放行提示。文件两个进程都够得着、跨平台、没有不安全代码，这份记录还能留着排查
//!   （哪一次命令行往哪个项目发过话）。
//! - 界面没在跑：命令行照样追加，没人读，没有副作用。界面起来时从文件末尾接着看——启动那一次本来就会
//!   全量读项目清单，之前的不补。
//! - 文件只留最近的：超过上限由读的那一头清空（读完才清）。
//! - 本模块不认识 Tauri：文件在哪、怎么读写、怎么解析一行信号都在这里。
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// 信号名（一行信号的第一段）。
pub(crate) const PROJECTS_CHANGED: &str = "projects-changed";
/// 信号文件的名字（在数据目录下）。
const SIGNAL_FILE: &str = "project-signals.log";
/// 信号文件超过这个大小就清空（读完之后清）：一行几十到几百字节，这个量级够留很长的排查记录。
const MAX_FILE_BYTES: u64 = 256 * 1024;
/// 界面看文件的间隔。
const POLL_INTERVAL: Duration = Duration::from_secs(1);

/// 一次信号。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ProjectSignal {
    /// 项目清单可能变了；`path` = 可能新登记的那个项目（规范路径），没有 = 不确定是哪个。
    ProjectsChanged { path: Option<String> },
}

/// 信号怎么写成一行：`<信号名>\t<项目路径>`。
pub(crate) fn format_signal(signal: &ProjectSignal) -> String {
    match signal {
        ProjectSignal::ProjectsChanged { path: None } => PROJECTS_CHANGED.to_string(),
        ProjectSignal::ProjectsChanged { path: Some(path) } => {
            format!("{PROJECTS_CHANGED}\t{path}")
        }
    }
}

/// 一行信号翻成结构：不认识的、空的 → `None`。
pub(crate) fn parse_signal(line: &str) -> Option<ProjectSignal> {
    let line = line.trim_end_matches(['\r', '\n']);
    let (name, rest) = match line.split_once('\t') {
        Some((name, rest)) => (name, rest),
        None => (line, ""),
    };
    if name != PROJECTS_CHANGED {
        return None;
    }
    let path = rest.trim();
    Some(ProjectSignal::ProjectsChanged {
        path: (!path.is_empty()).then(|| path.to_string()),
    })
}

/// 某个数据目录下信号文件的位置。
pub(crate) fn signal_file_in(hub_home: &Path) -> PathBuf {
    hub_home.join(SIGNAL_FILE)
}

/// 本实例的信号文件（开发实例和安装版的数据目录不同，文件也就不同）。
pub(crate) fn signal_file() -> PathBuf {
    signal_file_in(&crate::agent::manifest::hub_home())
}

/// 命令行这一头：往信号文件追加一行。写不进去（目录只读之类）→ `Err`，调用方不当回事。
pub(crate) fn send(line: &str) -> Result<(), String> {
    let file = signal_file();
    crate::agent::jishu_self::paths::assert_write_stays_in_test_home(&file);
    append_to(&file, line)
}

/// 往指定的信号文件追加一行（文件不在就建）。
pub(crate) fn append_to(file: &Path, line: &str) -> Result<(), String> {
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("建信号文件的目录失败：{error}"))?;
    }
    let mut bytes = line.as_bytes().to_vec();
    bytes.push(b'\n');
    let mut handle = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(file)
        .map_err(|error| format!("打开信号文件失败：{error}"))?;
    handle
        .write_all(&bytes)
        .map_err(|error| format!("写信号文件失败：{error}"))
}

/// 界面这一头：起一个线程看本实例的信号文件，每读到一行新信号交给 `on_signal`。起线程失败 → `Err`。
pub(crate) fn serve<F>(on_signal: F) -> Result<(), String>
where
    F: Fn(ProjectSignal) + Send + 'static,
{
    watch(signal_file(), on_signal)
}

/// 看指定的信号文件。线程起来之前文件里已有的行算旧的（不读）；之后追加的每一行都会交出去。
pub(crate) fn watch<F>(file: PathBuf, on_signal: F) -> Result<(), String>
where
    F: Fn(ProjectSignal) + Send + 'static,
{
    let pos = ReadPos::at_end(&file);
    std::thread::Builder::new()
        .name("project-signals".to_string())
        .spawn(move || watch_loop(file, pos, Arc::new(on_signal)))
        .map_err(|error| format!("起看信号文件的线程失败：{error}"))?;
    Ok(())
}

fn watch_loop<F>(file: PathBuf, pos: ReadPos, on_signal: Arc<F>)
where
    F: Fn(ProjectSignal),
{
    let mut pos = pos;
    // 读不了的同一个原因只记一次，免得刷屏
    let mut last_error: Option<String> = None;
    loop {
        std::thread::sleep(POLL_INTERVAL);
        match read_new_lines(&file, &mut pos) {
            Ok(lines) => {
                last_error = None;
                for line in lines {
                    match parse_signal(&line) {
                        Some(signal) => {
                            log::info!("[project-signals] 收到命令行的信号：{signal:?}");
                            on_signal(signal);
                        }
                        None => log::warn!(
                            "[project-signals] 信号文件里有一行不认识，丢掉（{} 字节）",
                            line.len()
                        ),
                    }
                }
            }
            Err(error) => {
                if last_error.as_deref() != Some(error.as_str()) {
                    log::warn!("[project-signals] 读信号文件失败，下一秒再看：{error}");
                    last_error = Some(error);
                }
            }
        }
    }
}

/// 读到哪儿了：文件里的位置，加上上一次看到文件被改写的时间。两样都对得上才是「没有新的」——只看长度的话，
/// 清空之后恰好又追加了一样多的内容是发现不了的。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct ReadPos {
    offset: u64,
    modified: Option<std::time::SystemTime>,
}

impl ReadPos {
    /// 从文件现有的末尾接着看（文件里已有的算旧的）；文件不在 → 从头看。
    fn at_end(file: &Path) -> ReadPos {
        match std::fs::metadata(file) {
            Ok(meta) => ReadPos {
                offset: meta.len(),
                modified: meta.modified().ok(),
            },
            Err(_) => ReadPos::default(),
        }
    }
}

/// 读出上次之后新增的整行，读位置推到这些行的末尾。文件还不存在 → 没有。变短了、或者长度没变但文件被
/// 改写过（清空之后恰好又追加了一样多的内容）→ 从头读。最后一行可能还没写完：只认以换行结束的，剩下的
/// 留到下一遍。读完超过上限就清空。
fn read_new_lines(file: &Path, pos: &mut ReadPos) -> Result<Vec<String>, String> {
    let meta = match std::fs::metadata(file) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
    };
    let len = meta.len();
    let modified = meta.modified().ok();
    if len == pos.offset && modified == pos.modified {
        return Ok(Vec::new());
    }
    if len < pos.offset || (len == pos.offset && modified != pos.modified) {
        pos.offset = 0;
    }
    let mut handle = std::fs::File::open(file).map_err(|error| error.to_string())?;
    handle
        .seek(SeekFrom::Start(pos.offset))
        .map_err(|error| error.to_string())?;
    let mut bytes = Vec::new();
    handle
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    let complete = bytes
        .iter()
        .rposition(|byte| *byte == b'\n')
        .map_or(0, |at| at + 1);
    pos.offset += complete as u64;
    pos.modified = modified;
    let lines = String::from_utf8_lossy(&bytes[..complete])
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(str::to_string)
        .collect();
    if len > MAX_FILE_BYTES {
        // 这一遍新增的都读完了才清：清完从头看（读位置按清完之后的样子记，不然下一遍会把「变了」再报一次）
        match std::fs::File::create(file) {
            Ok(_) => *pos = ReadPos::at_end(file),
            Err(error) => {
                log::warn!("[project-signals] 信号文件超过上限但清不掉（下次再清）：{error}")
            }
        }
    }
    Ok(lines)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signal_line_round_trips() {
        let with_path = ProjectSignal::ProjectsChanged {
            path: Some("D:\\p".to_string()),
        };
        assert_eq!(format_signal(&with_path), "projects-changed\tD:\\p");
        assert_eq!(parse_signal(&format_signal(&with_path)), Some(with_path));
        let without_path = ProjectSignal::ProjectsChanged { path: None };
        assert_eq!(format_signal(&without_path), "projects-changed");
        assert_eq!(parse_signal("projects-changed\r\n"), Some(without_path));
    }

    #[test]
    fn unknown_or_empty_lines_are_not_signals() {
        assert_eq!(parse_signal(""), None);
        assert_eq!(parse_signal("\n"), None);
        assert_eq!(parse_signal("hello"), None);
        assert_eq!(parse_signal("projects-changed-extra\tD:\\p"), None);
    }

    #[test]
    fn signal_file_lives_in_the_data_dir() {
        assert_eq!(
            signal_file_in(Path::new(r"C:\Users\x\.jishu-hub")),
            PathBuf::from(r"C:\Users\x\.jishu-hub\project-signals.log")
        );
        // 开发实例和安装版的数据目录不同，文件就不同
        assert_ne!(
            signal_file_in(Path::new(r"C:\x\.jishu-hub")),
            signal_file_in(Path::new(r"C:\x\.jishu-hub-dev"))
        );
    }

    /// 测试用的信号文件：系统临时目录下带进程号的一个，不碰数据目录。
    fn temp_signal_file(tag: &str) -> PathBuf {
        let file = std::env::temp_dir().join(format!(
            "jishu-project-signals-test-{}-{tag}.log",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&file);
        file
    }

    #[test]
    fn appended_lines_are_read_once_and_only_the_new_ones() {
        let file = temp_signal_file("read");
        append_to(&file, "projects-changed\tD:\\old").expect("写第一行");
        // 起之前已有的算旧的
        let mut pos = ReadPos::at_end(&file);
        assert!(read_new_lines(&file, &mut pos).unwrap().is_empty());

        append_to(&file, "projects-changed\tD:\\a").unwrap();
        append_to(&file, "projects-changed\tD:\\b").unwrap();
        let lines = read_new_lines(&file, &mut pos).unwrap();
        assert_eq!(
            lines,
            vec!["projects-changed\tD:\\a", "projects-changed\tD:\\b"]
        );
        // 再读一遍：没有新的
        assert!(read_new_lines(&file, &mut pos).unwrap().is_empty());
        let _ = std::fs::remove_file(&file);
    }

    #[test]
    fn missing_file_is_not_an_error_and_a_cleared_file_is_read_from_the_start() {
        let file = temp_signal_file("missing");
        let _ = std::fs::remove_file(&file);
        let mut pos = ReadPos::default();
        assert!(read_new_lines(&file, &mut pos).unwrap().is_empty());

        append_to(&file, "projects-changed\tD:\\a").unwrap();
        assert_eq!(read_new_lines(&file, &mut pos).unwrap().len(), 1);
        // 文件被清空（截成 0 字节，和读的那一头清上限时一样）之后又有新行：从头读
        drop(std::fs::File::create(&file).unwrap());
        append_to(&file, "projects-changed\tD:\\b").unwrap();
        assert_eq!(
            read_new_lines(&file, &mut pos).unwrap(),
            vec!["projects-changed\tD:\\b"]
        );
        let _ = std::fs::remove_file(&file);
    }

    #[test]
    fn a_half_written_last_line_waits_for_its_newline() {
        let file = temp_signal_file("half");
        std::fs::write(&file, "projects-changed\tD:\\a\nprojects-changed\tD:\\b").unwrap();
        let mut pos = ReadPos::default();
        assert_eq!(
            read_new_lines(&file, &mut pos).unwrap(),
            vec!["projects-changed\tD:\\a"]
        );
        // 补上换行，第二行这时才算写完
        append_to(&file, "").unwrap();
        assert_eq!(
            read_new_lines(&file, &mut pos).unwrap(),
            vec!["projects-changed\tD:\\b"]
        );
        let _ = std::fs::remove_file(&file);
    }

    /// 真的走一遍：命令行那一头追加，界面那一头的线程读到同一个结构。
    #[test]
    fn a_line_appended_is_received() {
        let file = temp_signal_file("watch");
        let (tx, rx) = std::sync::mpsc::channel();
        watch(file.clone(), move |signal| {
            let _ = tx.send(signal);
        })
        .expect("起看信号文件的线程");
        let signal = ProjectSignal::ProjectsChanged {
            path: Some("D:\\p".to_string()),
        };
        append_to(&file, &format_signal(&signal)).expect("追加信号");
        let mut got = None;
        for _ in 0..40 {
            if let Ok(received) = rx.recv_timeout(Duration::from_millis(100)) {
                got = Some(received);
                break;
            }
        }
        assert_eq!(got, Some(signal));
        let _ = std::fs::remove_file(&file);
    }
}
