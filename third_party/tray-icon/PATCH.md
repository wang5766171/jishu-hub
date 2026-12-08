# third_party/tray-icon —— 改动记录

这里是 crates.io 上 `tray-icon` **0.23.1** 的原样源码，外加一处修补（四行）。它替换掉 Tauri 依赖的那一份
（`src-tauri/Cargo.toml` 末尾的 `[patch.crates-io]`）。

## 来历

- 取自本机 cargo 仓库里的发布包：`tray-icon-0.23.1`，发布时的提交号见 `.cargo_vcs_info.json`
  （`56ac494617f0d4805389c06c3be9e68c7ede9941`）。`Cargo.lock` 和 `.cargo-ok` 没带过来；其余文件和发布包逐字节一致
  （`Cargo.toml` 是 cargo 规范化过的那一份，`Cargo.toml.orig` 是作者原来写的）。
- 许可证照旧（MIT / Apache-2.0，两个许可文件都在），版权归 Tauri Programme。

## 改了什么

`src/platform_impl/windows/mod.rs` 里四处构造 `NOTIFYICONDATAW` 的地方，各加一行：

```rust
cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32,
```

| 位置 | 调用 | 加在哪 |
|---|---|---|
| `TrayIcon::set_icon` | `NIM_MODIFY` 换图标 | 结构体字面量的第一个字段 |
| `TrayIcon::set_tooltip` | `NIM_MODIFY` 改悬停提示 | 同上 |
| `register_tray_icon` | `NIM_ADD` 建图标 | 同上 |
| `remove_tray_icon` | `NIM_DELETE` 删图标 | 同上 |

别的平台（gtk / macos）和其余代码一个字没动。

## 为什么

发布出去的 0.23.1 在 Windows 上调 `Shell_NotifyIconW` 时**没有填 `cbSize`**（结构体用 `..zeroed()` 补齐，所以是 0）。
Windows 遇到 0 就按最老的那一版结构来读——那一版的悬停提示只有 64 个字符的位置。结果：

- 托盘提示超过 64 个 UTF-16 单元就被截断，而且是从中间硬切、没有省略号；
- 登记时（`NIM_ADD`）和事后修改时（`NIM_MODIFY`）都一样。

这是 2026-12-09 做 v0.10.1 需求1 C-5（托盘上的「需要你处理」提示：应用名 / 条数 / 标题三行）时在真机上撞到的。
当时用探针直接调系统接口量过（字符按 UTF-16 单元数）：`cbSize` 填 0 时，70 个和 99 个字符的三行提示都只显示前 64 个；
填对大小，110 个字符的单行提示、70 个和 99 个字符的三行提示都完整显示。

## 上游修了没有

修了：上游 `dev` 分支的同一处，每个 `NOTIFYICONDATAW` 都写了 `cbSize`。但 0.23 系列只发过 0.23.0 和 0.23.1，
修复在后来的版本里；Tauri 2.11.2 依赖的是 `tray-icon = "0.23"`，Tauri 2.13.0 依赖的是 `^0.27`。
所以**哪天升 Tauri 到 2.12 及以上，这份源码和 `[patch.crates-io]` 那一段一起删掉**。

## 怎么核对这份源码没被动过

- 守卫用例：`src-tauri/src/window_lifecycle.rs` 的 `vendored_tray_icon_sets_the_struct_size_on_windows`
  ——读仓库里这份 `windows/mod.rs`，四处 `NOTIFYICONDATAW` 字面量里都必须有 `cbSize`；少一处用例就红。
- 和发布包比：拿同版本的发布包和这个目录做 `diff`，应当只差那四行（外加一个 `.gitattributes`，它只是让这里的文件
  行尾保持 LF）。
- 真机：托盘提示超过 64 个字符时完整显示（场景包 `tray` 会读系统里那枚图标真实显示的提示）。

## 规矩

- 改这里的代码之前先看上游有没有更新版本；只有上游修不了、或者升不了 Tauri 的时候才在这里改，并且**改一行记一行**。
- 这里只放和发布包逐字节一致的东西加上明确记录过的修补，不做别的本地化改动。
