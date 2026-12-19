//! 内置引擎可执行文件的名字与落盘形态（v0.10.1 需求3：引擎进程防误杀）。
//!
//! Hub 的智能体引擎 = 便携 Node 跑 pi 的 `cli.js --mode rpc`。改名前这份 Node 就叫
//! `node.exe`，于是「结束电脑上所有 node 进程」这类命令会把 Hub 自己的引擎一起结束
//! （v0.10.0 公司机上出过一次，两个正在执行的步骤的引擎被一起结束）。现在：
//! - **随包的运行时压缩包不动**，里面仍叫 `bin/node.exe`；解包安装时写成新名字
//!   `bin/jishu-engine.exe`（[`remap_runtime_entry`]）。Node 不在乎自己的文件名：
//!   `process.execPath` 指向新名字，引擎用 `process.execPath` 派生的子进程也叫新名字；
//! - **解析**新名字优先，改名前留下的 `node` 只给还没自愈的老安装兜底
//!   （[`find_embedded`]，调用方在 `pi_runtime`）；
//! - **升级**时把可能被进程占着的两份都改名挪开（[`park_running`]），装完清扫
//!   （[`sweep_parked`]）——改名前留下的 `node` 在这次升级里清掉；
//! - **老安装**首次启动自愈：只有 `node` 时复制一份成新名字并校验
//!   （[`copy_legacy_into_engine`]）。
//!
//! 名字只在这个模块定义，安装、自愈、解析都从这里取。没有内置运行时、用 PATH 上
//! node 的机器不在这套里：照旧是 `node`，不在防误杀的范围内。
//!
//! **已知限制**：随包的子代理扩展（pi-subagents）按可执行文件名认 Node——
//! `process.execPath` 不叫 node / node.exe 时，它改按裸名字 `node` 去 PATH 上找。
//! 引擎改名后，它分离运行的后台子代理与检查器动作要靠机器自己装的 Node，PATH 上
//! 没有 node 的机器上这两条起不来；前台子代理走 `process.execPath` + cli.js，不受影响。

use std::io::Read;
use std::path::{Path, PathBuf};

use crate::agent::jishu_self::paths;

/// 运行时目录下放引擎可执行文件的子目录。
const BIN_DIR: &str = "bin";

/// 引擎可执行文件的名字（Windows 带 `.exe`）。进程表里显示的就是它。
/// 不能叫 `pi.exe`：随包的子代理扩展按这个名字把可执行文件当成 pi 本体，不带 cli.js 就去启动。
pub(crate) const ENGINE_FILE_NAME: &str = if cfg!(windows) {
    "jishu-engine.exe"
} else {
    "jishu-engine"
};
/// 改名前的名字（v0.10.0 及更早安装的引擎叫它）：只给还没自愈的老安装兜底，升级时清掉。
pub(crate) const LEGACY_ENGINE_FILE_NAME: &str = if cfg!(windows) { "node.exe" } else { "node" };
/// 改名挪开的旧文件：`<名字>.old-<uuid>`。
const PARKED_SUFFIX: &str = ".old-";
/// 自愈复制先写到临时名 `<名字>.new-<uuid>`，校验通过才换成正式名字；中途被打断留下的由清扫收走。
const STAGING_SUFFIX: &str = ".new-";
/// 清扫时半截文件的宽限期：复制 90 MB 只要一两秒，改动时间在这之内的多半是别的实例正在写，不动它。
const STAGING_GRACE: std::time::Duration = std::time::Duration::from_secs(10 * 60);
/// 逐字节比对时一次读多少。
const VERIFY_CHUNK: usize = 1 << 20;

/// 运行时压缩包里的条目 → 落盘时的相对路径：`bin/node(.exe)` 写成 `bin/jishu-engine(.exe)`，
/// 其余条目原样。压缩包是打包产物，不为改名重打；改名发生在解包这一步。
pub(crate) fn remap_runtime_entry(relative: &Path) -> PathBuf {
    if relative == Path::new(BIN_DIR).join(LEGACY_ENGINE_FILE_NAME) {
        Path::new(BIN_DIR).join(ENGINE_FILE_NAME)
    } else {
        relative.to_path_buf()
    }
}

/// 在几处运行时目录（各自的 `bin/` 下）里找内嵌的引擎可执行文件。新名字优先：每一处都
/// 找过新名字，才回头看改名前留下的 `node`。
pub(crate) fn find_embedded<G>(roots: &[PathBuf], file_exists: &G) -> Option<PathBuf>
where
    G: Fn(&Path) -> bool,
{
    for name in [ENGINE_FILE_NAME, LEGACY_ENGINE_FILE_NAME] {
        for root in roots {
            let candidate = root.join(BIN_DIR).join(name);
            if file_exists(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

/// 一份被改名挪开的引擎文件。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Parked {
    /// 挪开后的位置：`bin/<原名>.old-<uuid>`。
    pub(crate) path: PathBuf,
    /// 原来的文件名。
    pub(crate) original: String,
}

/// 安装 / 升级前，把 `bin/` 下可能被进程占着的引擎文件改名挪开。
///
/// Windows 不许覆盖运行中的 exe 映像，但可以改名（目录项能改，映射的节不动）：挪开之后
/// 再放新文件，预热池 / 会话 / 残留进程占着它时安装照样能成。两份都挪：
/// - 新名字那一份（正在运行的引擎）。挪不开算错——这种占用下直接覆盖同样会败；
/// - 改名前留下的 `node`：这次升级把它清掉。还在用它的进程不能打断，所以同样是挪开、
///   等它退了再删；挪不开只记日志，照常安装（它不在解析的首位，留着只是占地方）。
///
/// 非 Windows 上运行中的可执行文件可以直接覆盖，什么都不做（改名前留下的 `node` 也留着）。
/// 挪开的文件由 [`unpark`]（安装失败回滚）或 [`sweep_parked`]（清扫）收尾。
pub(crate) fn park_running(agent_root: &Path) -> Result<Vec<Parked>, String> {
    #[cfg(not(target_os = "windows"))]
    {
        let _ = agent_root;
        Ok(Vec::new())
    }
    #[cfg(target_os = "windows")]
    {
        let bin = agent_root.join(BIN_DIR);
        paths::assert_write_stays_in_test_home(&bin);
        let mut parked = Vec::new();
        let engine = bin.join(ENGINE_FILE_NAME);
        if engine.is_file() {
            parked.push(rename_aside(&engine).map_err(|error| {
                format!(
                    "Failed to move the running {} out of the way: {error}",
                    engine.display()
                )
            })?);
        }
        let legacy = bin.join(LEGACY_ENGINE_FILE_NAME);
        if legacy.is_file() {
            match rename_aside(&legacy) {
                Ok(file) => parked.push(file),
                Err(error) => log::warn!(
                    "[engine-bin] legacy {} left in place (swept on a later install): {error}",
                    legacy.display()
                ),
            }
        }
        Ok(parked)
    }
}

/// Windows 的 ERROR_SHARING_VIOLATION：文件被别的句柄占着（正在装载的进程
/// 映像、杀毒扫描之类）时改名/读写被拒。
#[cfg(target_os = "windows")]
const ERROR_SHARING_VIOLATION: i32 = 32;

/// 改名挪开对共享冲突的短重试：**刚起的进程还在装载映像的窗口里（实测十几
/// 毫秒），Windows 会以共享冲突拒一次改名**；进程加载完成后改名本就允许
/// （这正是「旧引擎运行中也能升级」的设计前提）。与复制步骤对杀毒/索引器
/// 瞬时占用的重试（`agent_runtime_init` 的 INSTALL_ATTEMPTS）同一类现象，
/// 同款处置：有界重试，超了按原样报错。
#[cfg(target_os = "windows")]
const RENAME_ATTEMPTS: u32 = 8;
#[cfg(target_os = "windows")]
const RENAME_RETRY_DELAY: std::time::Duration = std::time::Duration::from_millis(250);

#[cfg(target_os = "windows")]
fn rename_aside(file: &Path) -> std::io::Result<Parked> {
    let original = file
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();
    let path = file.with_file_name(format!("{original}{PARKED_SUFFIX}{}", uuid::Uuid::new_v4()));
    for attempt in 0..RENAME_ATTEMPTS {
        match std::fs::rename(file, &path) {
            Ok(()) => return Ok(Parked { path, original }),
            Err(e)
                if attempt + 1 < RENAME_ATTEMPTS
                    && e.raw_os_error() == Some(ERROR_SHARING_VIOLATION) =>
            {
                std::thread::sleep(RENAME_RETRY_DELAY);
            }
            Err(e) => return Err(e),
        }
    }
    unreachable!("rename_aside retry loop returns on its last attempt");
}

/// 安装失败回滚：把挪开的文件放回原名（复制可能已经在原名上写了新文件，rename 直接盖掉）。尽力而为。
pub(crate) fn unpark(parked: Vec<Parked>) {
    for file in parked {
        let back = file.path.with_file_name(&file.original);
        if let Err(error) = std::fs::rename(&file.path, &back) {
            log::warn!(
                "[engine-bin] could not put {} back as {}: {error}",
                file.path.display(),
                back.display()
            );
        }
    }
}

/// 清扫 `bin/` 下的遗留文件：改名挪开的旧引擎（`jishu-engine.exe.old-*`）、改名前那一版
/// 自己挪开的旧文件（`node.exe.old-*`，这一类跟着再清一轮）、自愈复制中途被打断的半截
/// 文件（`jishu-engine.exe.new-*`）。用它的进程还活着就删不掉——忽略，下次启动 / 安装再扫；
/// 退出后即删。返回删掉的个数。
pub(crate) fn sweep_parked(agent_root: &Path) -> usize {
    let bin = agent_root.join(BIN_DIR);
    let Ok(entries) = std::fs::read_dir(&bin) else {
        return 0;
    };
    let aside =
        [ENGINE_FILE_NAME, LEGACY_ENGINE_FILE_NAME].map(|name| format!("{name}{PARKED_SUFFIX}"));
    let staging = format!("{ENGINE_FILE_NAME}{STAGING_SUFFIX}");
    let mut removed = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        let is_staging = name.starts_with(staging.as_str());
        let is_aside = aside.iter().any(|prefix| name.starts_with(prefix));
        if !(is_staging || is_aside) || !path.is_file() {
            continue;
        }
        // 另一个同时启动的实例（安装版和开发实例共用同一份运行时）可能正往半截文件里写：
        // 刚改动过的先留着，过了宽限期再收。
        if is_staging && modified_within(&path, STAGING_GRACE) {
            continue;
        }
        paths::assert_write_stays_in_test_home(&path);
        if std::fs::remove_file(&path).is_ok() {
            removed += 1;
            log::info!("[engine-bin] removed leftover {}", path.display());
        }
    }
    removed
}

/// 文件的修改时间是否在 `within` 之内（读不到修改时间按「不是」算——照常收走）。
fn modified_within(path: &Path, within: std::time::Duration) -> bool {
    std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|modified| modified.elapsed().ok())
        .is_some_and(|age| age < within)
}

/// 老安装自愈的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LegacyCopy {
    /// 新名字那一份已经在，不用做什么。
    Present,
    /// 复制出来了，校验通过。
    Copied,
    /// 没有可复制的：`bin/` 下既没有新名字也没有改名前的那一份（走 PATH 的机器，或还没装）。
    NoLegacy,
}

/// 老安装自愈：`bin/` 下只有改名前的 `node`、没有新名字那一份时，复制一份成新名字。
///
/// 运行中的文件可以复制，还在用旧文件的进程不打扰；旧文件留着，下次升级再清。
/// 复制后两份逐字节比对——对不上就删掉刚复制的那份并报错，不把坏文件当成可用；
/// 下次启动（或在环境检测页手动更新）再来。正式名字上只会出现校验通过的整份文件
/// （先写临时名，通过了才改名过去）。
pub(crate) fn copy_legacy_into_engine(agent_root: &Path) -> Result<LegacyCopy, String> {
    copy_legacy_into_engine_with(agent_root, |from, to| std::fs::copy(from, to))
}

fn copy_legacy_into_engine_with<F>(agent_root: &Path, copy: F) -> Result<LegacyCopy, String>
where
    F: Fn(&Path, &Path) -> std::io::Result<u64>,
{
    let bin = agent_root.join(BIN_DIR);
    let engine = bin.join(ENGINE_FILE_NAME);
    if engine.is_file() {
        return Ok(LegacyCopy::Present);
    }
    let legacy = bin.join(LEGACY_ENGINE_FILE_NAME);
    if !legacy.is_file() {
        return Ok(LegacyCopy::NoLegacy);
    }
    paths::assert_write_stays_in_test_home(&engine);
    let staging = bin.join(format!(
        "{ENGINE_FILE_NAME}{STAGING_SUFFIX}{}",
        uuid::Uuid::new_v4()
    ));
    let copied = copy(&legacy, &staging).and_then(|_| verify_same_file(&legacy, &staging));
    let placed = match copied {
        Ok(()) => std::fs::rename(&staging, &engine),
        Err(error) => Err(error),
    };
    if let Err(error) = placed {
        let _ = std::fs::remove_file(&staging);
        return Err(format!(
            "copy {} to {}: {error}",
            legacy.display(),
            engine.display()
        ));
    }
    Ok(LegacyCopy::Copied)
}

/// 两份文件逐字节相同才算复制对（先比大小，再比内容；分块读，不把整个文件读进内存）。
fn verify_same_file(expected: &Path, actual: &Path) -> std::io::Result<()> {
    let differs = |what: &str| std::io::Error::new(std::io::ErrorKind::InvalidData, what);
    let mut left = std::fs::File::open(expected)?;
    let mut right = std::fs::File::open(actual)?;
    if left.metadata()?.len() != right.metadata()?.len() {
        return Err(differs("the two files differ in size"));
    }
    let (mut a, mut b) = (vec![0u8; VERIFY_CHUNK], vec![0u8; VERIFY_CHUNK]);
    loop {
        let (n, m) = (
            read_chunk(&mut left, &mut a)?,
            read_chunk(&mut right, &mut b)?,
        );
        if n != m || a[..n] != b[..n] {
            return Err(differs("the two files differ in content"));
        }
        if n == 0 {
            return Ok(());
        }
    }
}

/// 读到缓冲区满或文件尾，返回读到的字节数（最后一轮返回 0 即已到尾）。
fn read_chunk(reader: &mut impl Read, buffer: &mut [u8]) -> std::io::Result<usize> {
    let mut filled = 0;
    while filled < buffer.len() {
        match reader.read(&mut buffer[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(filled)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bin(root: &Path) -> PathBuf {
        root.join(BIN_DIR)
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut list: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        list.sort();
        list
    }

    // ── B01-CU-2 解包写入新名字 ──

    /// 压缩包里引擎那一条（bin/node.exe）落盘时换成新名字；别的条目原样——包括名字开头
    /// 相像的（bin/node.exe.bak、bin/node_modules/…）和不在 bin 下的。
    #[test]
    fn only_the_engine_entry_is_renamed_on_extract() {
        let entry = Path::new("bin").join(LEGACY_ENGINE_FILE_NAME);
        assert_eq!(
            remap_runtime_entry(&entry),
            Path::new("bin").join(ENGINE_FILE_NAME)
        );
        for untouched in [
            "packages/coding-agent/dist/bundle/cli.js",
            "bin/node.exe.bak",
            "bin/node_modules/npm/bin/npm-cli.js",
            "node_modules/.bin/foo.cmd",
            "bin",
        ] {
            assert_eq!(
                remap_runtime_entry(Path::new(untouched)),
                Path::new(untouched),
                "{untouched}"
            );
        }
    }

    // ── B01-CU-1 解析顺序（内嵌那一段）──

    #[test]
    fn embedded_engine_prefers_the_new_name_and_falls_back_to_the_legacy_one() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(bin(root.path())).unwrap();
        let engine = bin(root.path()).join(ENGINE_FILE_NAME);
        let legacy = bin(root.path()).join(LEGACY_ENGINE_FILE_NAME);
        let roots = [root.path().to_path_buf()];
        let exists = |path: &Path| path.is_file();

        assert_eq!(find_embedded(&roots, &exists), None, "都没有");

        std::fs::write(&engine, b"engine").unwrap();
        assert_eq!(
            find_embedded(&roots, &exists),
            Some(engine.clone()),
            "只有新名字"
        );

        std::fs::write(&legacy, b"legacy").unwrap();
        assert_eq!(
            find_embedded(&roots, &exists),
            Some(engine.clone()),
            "两个都有 → 新名字"
        );

        std::fs::remove_file(&engine).unwrap();
        assert_eq!(
            find_embedded(&roots, &exists),
            Some(legacy.clone()),
            "只有旧名字"
        );
    }

    /// 新名字优先于「位置」：前一处运行时目录里只有旧名字、后一处有新名字 → 用后一处的新名字。
    #[test]
    fn the_new_name_wins_over_an_earlier_directory_holding_only_the_legacy_one() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(bin(first.path())).unwrap();
        std::fs::create_dir_all(bin(second.path())).unwrap();
        std::fs::write(bin(first.path()).join(LEGACY_ENGINE_FILE_NAME), b"legacy").unwrap();
        std::fs::write(bin(second.path()).join(ENGINE_FILE_NAME), b"engine").unwrap();
        let roots = [first.path().to_path_buf(), second.path().to_path_buf()];
        assert_eq!(
            find_embedded(&roots, &|path: &Path| path.is_file()),
            Some(bin(second.path()).join(ENGINE_FILE_NAME))
        );
    }

    // ── B01-CU-4 旧文件清理 ──

    /// 两类挪开的旧文件都被清扫；自愈复制留下的半截文件过了宽限期也收走，刚写的那个留着
    /// （另一个同时启动的实例可能正在写）；正式的引擎、改名前留下的 `node`（升级前它还能用）
    /// 和别的文件不动。
    #[test]
    fn sweep_removes_both_parked_classes_and_stale_staging_leftovers() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(bin(root.path())).unwrap();
        for name in [
            format!("{ENGINE_FILE_NAME}{PARKED_SUFFIX}1"),
            format!("{LEGACY_ENGINE_FILE_NAME}{PARKED_SUFFIX}2"),
            ENGINE_FILE_NAME.to_string(),
            LEGACY_ENGINE_FILE_NAME.to_string(),
            "readme.txt".to_string(),
        ] {
            std::fs::write(bin(root.path()).join(name), b"x").unwrap();
        }
        let stale = format!("{ENGINE_FILE_NAME}{STAGING_SUFFIX}3");
        let fresh = format!("{ENGINE_FILE_NAME}{STAGING_SUFFIX}4");
        std::fs::write(bin(root.path()).join(&stale), b"half").unwrap();
        std::fs::write(bin(root.path()).join(&fresh), b"half").unwrap();
        backdate(
            &bin(root.path()).join(&stale),
            STAGING_GRACE + std::time::Duration::from_secs(60),
        );

        assert_eq!(sweep_parked(root.path()), 3);
        assert_eq!(
            names(&bin(root.path())),
            sorted([
                ENGINE_FILE_NAME,
                LEGACY_ENGINE_FILE_NAME,
                "readme.txt",
                fresh.as_str(),
            ])
        );
        assert_eq!(
            sweep_parked(root.path()),
            0,
            "刚写的半截文件还在宽限期内：再清扫没有可删的"
        );

        backdate(&bin(root.path()).join(&fresh), STAGING_GRACE * 2);
        assert_eq!(sweep_parked(root.path()), 1, "过了宽限期才收走");
        assert_eq!(
            names(&bin(root.path())),
            sorted([ENGINE_FILE_NAME, LEGACY_ENGINE_FILE_NAME, "readme.txt"])
        );
    }

    /// 没有 bin 目录时清扫什么都不做。
    #[test]
    fn sweep_without_a_bin_directory_is_a_noop() {
        let root = tempfile::tempdir().unwrap();
        assert_eq!(sweep_parked(root.path()), 0);
    }

    // ── B01-CU-5 老安装自愈 ──

    /// `bin/` 下只有改名前的 `node` → 复制出内容一致的新名字那一份，旧文件仍在；再来一次
    /// 什么都不做（新名字已经在）。
    #[test]
    fn legacy_only_install_gets_a_byte_identical_engine_copy() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(bin(root.path())).unwrap();
        let legacy = bin(root.path()).join(LEGACY_ENGINE_FILE_NAME);
        let engine = bin(root.path()).join(ENGINE_FILE_NAME);
        let body: Vec<u8> = (0..(VERIFY_CHUNK as u32 * 2 + 37))
            .map(|i| (i % 251) as u8)
            .collect();
        std::fs::write(&legacy, &body).unwrap();

        assert_eq!(
            copy_legacy_into_engine(root.path()).unwrap(),
            LegacyCopy::Copied
        );
        assert_eq!(
            std::fs::read(&engine).unwrap(),
            body,
            "复制出来的应当逐字节一致"
        );
        assert_eq!(std::fs::read(&legacy).unwrap(), body, "旧文件应当原样留着");
        assert_eq!(
            names(&bin(root.path())),
            sorted([ENGINE_FILE_NAME, LEGACY_ENGINE_FILE_NAME]),
            "不留临时文件"
        );

        assert_eq!(
            copy_legacy_into_engine(root.path()).unwrap(),
            LegacyCopy::Present
        );
    }

    /// 新名字已经在 → 什么都不做；两份都没有（走 PATH 的机器）→ 也没有可复制的。
    #[test]
    fn heal_does_nothing_when_the_engine_is_present_or_there_is_nothing_to_copy() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(bin(root.path())).unwrap();
        assert_eq!(
            copy_legacy_into_engine(root.path()).unwrap(),
            LegacyCopy::NoLegacy
        );
        assert!(!bin(root.path()).join(ENGINE_FILE_NAME).exists());

        std::fs::write(bin(root.path()).join(ENGINE_FILE_NAME), b"engine").unwrap();
        std::fs::write(bin(root.path()).join(LEGACY_ENGINE_FILE_NAME), b"other").unwrap();
        assert_eq!(
            copy_legacy_into_engine(root.path()).unwrap(),
            LegacyCopy::Present
        );
        assert_eq!(
            std::fs::read(bin(root.path()).join(ENGINE_FILE_NAME)).unwrap(),
            b"engine"
        );
    }

    // ── B01-CU-6 自愈校验 ──

    /// 复制出来的和原文件对不上 → 报错、刚复制的那份不留、正式名字上不出现坏文件；
    /// 下一次（复制正常了）再来就能成。
    #[test]
    fn a_copy_that_does_not_match_is_discarded_and_retried_next_time() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(bin(root.path())).unwrap();
        let legacy = bin(root.path()).join(LEGACY_ENGINE_FILE_NAME);
        std::fs::write(&legacy, b"the whole engine").unwrap();

        let short = |_: &Path, to: &Path| std::fs::write(to, b"the whole").map(|_| 9);
        let error = copy_legacy_into_engine_with(root.path(), short).unwrap_err();
        assert!(error.contains("differ"), "{error}");
        assert_eq!(
            names(&bin(root.path())),
            [LEGACY_ENGINE_FILE_NAME.to_string()],
            "坏文件和临时文件都不该留: {:?}",
            names(&bin(root.path()))
        );

        let same_size = |_: &Path, to: &Path| std::fs::write(to, b"the whole enGine").map(|_| 16);
        let error = copy_legacy_into_engine_with(root.path(), same_size).unwrap_err();
        assert!(error.contains("differ"), "{error}");
        assert!(!bin(root.path()).join(ENGINE_FILE_NAME).exists());

        assert_eq!(
            copy_legacy_into_engine(root.path()).unwrap(),
            LegacyCopy::Copied
        );
        assert_eq!(
            std::fs::read(bin(root.path()).join(ENGINE_FILE_NAME)).unwrap(),
            b"the whole engine"
        );
    }

    /// 复制这一步自己失败（写不进去）→ 报错，不留半截文件。
    #[test]
    fn a_failed_copy_reports_and_leaves_nothing_behind() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(bin(root.path())).unwrap();
        let legacy = bin(root.path()).join(LEGACY_ENGINE_FILE_NAME);
        std::fs::write(&legacy, b"engine").unwrap();

        let broken = |_: &Path, _: &Path| Err(std::io::Error::other("disk full"));
        assert_eq!(
            copy_legacy_into_engine_with(root.path(), broken).unwrap_err(),
            format!(
                "copy {} to {}: disk full",
                legacy.display(),
                bin(root.path()).join(ENGINE_FILE_NAME).display()
            )
        );
        assert_eq!(
            names(&bin(root.path())),
            [LEGACY_ENGINE_FILE_NAME.to_string()]
        );
    }

    #[test]
    fn same_file_check_covers_equal_size_mismatch_and_content_mismatch() {
        let root = tempfile::tempdir().unwrap();
        let (a, b) = (root.path().join("a"), root.path().join("b"));
        std::fs::write(&a, b"same").unwrap();
        std::fs::write(&b, b"same").unwrap();
        assert!(verify_same_file(&a, &b).is_ok());

        std::fs::write(&b, b"short").unwrap();
        assert!(verify_same_file(&a, &b)
            .unwrap_err()
            .to_string()
            .contains("size"));

        std::fs::write(&b, b"SAME").unwrap();
        assert!(verify_same_file(&a, &b)
            .unwrap_err()
            .to_string()
            .contains("content"));

        std::fs::write(&a, b"").unwrap();
        std::fs::write(&b, b"").unwrap();
        assert!(verify_same_file(&a, &b).is_ok(), "两个空文件也算相同");
    }

    /// 写之前的闸门：测试换上了临时 home、自愈却要写到它外面 → 停在写之前（隔离被绕开时不往用户目录写）。
    #[test]
    fn healing_outside_the_temp_home_is_refused_before_writing() {
        let _home = paths::use_temp_home_for_test();
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(bin(root.path())).unwrap();
        std::fs::write(bin(root.path()).join(LEGACY_ENGINE_FILE_NAME), b"engine").unwrap();
        let refused = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = copy_legacy_into_engine(root.path());
        }))
        .is_err();
        assert!(refused, "要往临时 home 外面写的没有被拦住");
        assert!(
            !bin(root.path()).join(ENGINE_FILE_NAME).exists(),
            "拦住之后不该写出文件"
        );
    }

    /// 守卫：按引擎名字找进程的地方要跟着这个名字走。安装器清进程的脚本不认新名字的话，升级安装时
    /// 结束不掉正在跑的引擎，文件被占着装不上（v0.9.5 需求10 那一类）；名字还得带通配——从「改名
    /// 挪开」的文件（`*.old-<uuid>`）上跑起来的进程，名字是整个文件名（评审 C13 实测：Windows 不去
    /// 扩展名，`Get-Process -Name node,jishu-engine` 两个都对不上）；e2e 找引擎进程的积木不认的话，
    /// 测试找不到引擎。哪天再改名字、这几处漏改，这里先红。
    #[test]
    fn places_that_find_the_engine_by_name_know_the_current_name() {
        let stem = ENGINE_FILE_NAME.trim_end_matches(".exe");
        let installer = include_str!("../../../nsis/installer.nsh");
        assert!(
            installer.contains(&format!("-Name node*,{stem}*")),
            "安装器清进程的脚本要带通配认改名前的 node、现在的 {stem}，以及改名挪开的 *.old-* 文件上跑的进程"
        );
        let block_dir = format!("{}/../scripts/e2e/blocks", env!("CARGO_MANIFEST_DIR"));
        let read_block = |name: &str| {
            std::fs::read_to_string(format!("{block_dir}/{name}"))
                .unwrap_or_else(|error| panic!("read scripts/e2e/blocks/{name}: {error}"))
        };
        let snapshot = read_block("closeout-live.mjs");
        assert!(
            snapshot.contains(&format!("'{ENGINE_FILE_NAME}'")),
            "closeout-live 的引擎进程快照要认 {ENGINE_FILE_NAME}"
        );
        let named = read_block("engine-name.mjs");
        assert!(
            named.contains(&format!("const ENGINE_NAME = \"{ENGINE_FILE_NAME}\";")),
            "engine-name 积木里的引擎名字要和这里的一致"
        );
    }

    fn sorted<const N: usize>(items: [&str; N]) -> Vec<String> {
        let mut list: Vec<String> = items.iter().map(|s| s.to_string()).collect();
        list.sort();
        list
    }

    /// 把文件的修改时间拨回去（造「早就留下的半截文件」）。
    fn backdate(file: &Path, ago: std::time::Duration) {
        let handle = std::fs::OpenOptions::new().write(true).open(file).unwrap();
        handle
            .set_modified(std::time::SystemTime::now() - ago)
            .unwrap();
    }
}
