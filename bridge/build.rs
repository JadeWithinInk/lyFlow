use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=LYFLOW_NATIVE_SDK");
    let sdk = std::env::var_os("LYFLOW_NATIVE_SDK")
        .map(PathBuf::from)
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../build/native-sdk"));
    let bin = sdk.join("bin");
    let windows = std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows");
    let core = if windows {
        "lyflow_core.dll"
    } else {
        "liblyflow_core.so"
    };
    assert!(
        sdk.is_absolute() && bin.join(core).is_file(),
        "找不到原生 SDK：{}。运行 pnpm sdk:restore，或把 LYFLOW_NATIVE_SDK 设为包含 bin/{core} 的 SDK 绝对路径",
        sdk.display()
    );
    println!("cargo:rustc-env=LYFLOW_CORE_FILENAME={core}");
    println!("cargo:rerun-if-changed={}", bin.display());
    let target = target_profile_dir();
    for dest in [&target, &target.join("deps")] {
        stage_runtime(&bin, dest, windows, false).expect("暂存 SDK 运行库失败");
    }
    let examples = sdk.join("examples");
    println!(
        "cargo:rerun-if-changed={}",
        examples.join("gallery.json").display()
    );
    stage_examples(&examples, &target.join(EXAMPLES_DIR)).expect("暂存示例失败");
    #[cfg(feature = "desktop")]
    {
        let bundle = Path::new(env!("CARGO_MANIFEST_DIR")).join("../target/bundle-core");
        stage_runtime(&bin, &bundle, windows, true).expect("暂存桌面运行库失败");
        stage_examples(&examples, &bundle.join(EXAMPLES_DIR)).expect("暂存桌面示例失败");
    }
    utf8_manifest_step(&sdk.join("examples/lyflow-utf8.manifest"));
    if std::env::var_os("CARGO_FEATURE_MCP").is_some() {
        pack_readmes_step().expect("列出算子包 README 失败");
    }
    tauri_step();
}

/// MCP 的 `lyflow://packs/<name>/readme`：`packs/*/README.md` 在构建时嵌入，运行时不找仓库根。
fn pack_readmes_step() -> io::Result<()> {
    let packs = Path::new(env!("CARGO_MANIFEST_DIR")).join("../packs");
    println!("cargo:rerun-if-changed={}", packs.display());
    let mut names = Vec::new();
    for entry in fs::read_dir(&packs)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() && entry.path().join("README.md").is_file() {
            names.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
    names.sort();
    let mut code = String::from("&[\n");
    for name in names {
        let readme = packs.join(&name).join("README.md");
        code.push_str(&format!(
            "    ({name:?}, include_str!({:?})),\n",
            readme.to_string_lossy()
        ));
    }
    code.push(']');
    let out = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    fs::write(out.join("pack_readmes.rs"), code)
}

const EXAMPLES_DIR: &str = "flow-examples";

/// python/ 总是与 SDK 对齐，删掉 SDK 里已经没有的文件；
/// `exclusive` 的目录（bundle-core）整个归这里管，顶层多出来的 DLL 也删掉，
/// 但示例目录归 stage_examples：删了再拷会刷新它的时间，而 tauri_build 对 resources
/// 登记了 rerun-if-changed，每次构建都会因此重跑构建脚本、重编 lyflow-app。
/// 其余目录里还有 cargo 自己的产物，只增不删。
fn stage_runtime(bin: &Path, destination: &Path, windows: bool, exclusive: bool) -> io::Result<()> {
    fs::create_dir_all(destination)?;
    let mut staged = HashSet::from([OsString::from("python"), OsString::from(EXAMPLES_DIR)]);
    for entry in fs::read_dir(bin)? {
        let entry = entry?;
        let path = entry.path();
        let name = entry.file_name();
        let shared = if windows {
            path.extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("dll"))
        } else {
            let file = name.to_string_lossy();
            file.ends_with(".so") || file.contains(".so.")
        };
        if shared {
            sync_file(&path, &destination.join(&name))?;
            staged.insert(name);
        }
    }
    if exclusive {
        prune(destination, &staged)?;
    }
    sync_python(&bin.join("python"), &destination.join("python"))
}

/// 编辑器「示例」面板用的文件：清单 gallery.json 和它列出的图与数据，目录整个归这里管。
/// SDK 没有清单时目录留空，编辑器就不显示示例。
fn stage_examples(source: &Path, destination: &Path) -> io::Result<()> {
    fs::create_dir_all(destination)?;
    let mut staged = HashSet::new();
    let gallery = source.join("gallery.json");
    if gallery.is_file() {
        let parsed: serde_json::Value = serde_json::from_slice(&fs::read(&gallery)?)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        let mut names = vec!["gallery.json".to_owned()];
        for entry in parsed["examples"].as_array().into_iter().flatten() {
            names.extend(entry["graph"].as_str().map(str::to_owned));
            names.extend(
                entry["files"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|f| f.as_str().map(str::to_owned)),
            );
        }
        for name in names {
            println!("cargo:rerun-if-changed={}", source.join(&name).display());
            sync_file(&source.join(&name), &destination.join(&name))?;
            staged.insert(OsString::from(name));
        }
    }
    prune(destination, &staged)
}

fn sync_python(source: &Path, destination: &Path) -> io::Result<()> {
    fs::create_dir_all(destination)?;
    let mut staged = HashSet::new();
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let path = entry.path();
        if entry.file_name() == "__pycache__" || entry.file_name() == "tests" {
            continue;
        }
        if entry.file_type()?.is_dir() {
            sync_python(&path, &destination.join(entry.file_name()))?;
        } else if path
            .extension()
            .is_some_and(|ext| ext == "py" || ext == "md" || ext == "toml")
        {
            sync_file(&path, &destination.join(entry.file_name()))?;
        } else {
            continue;
        }
        staged.insert(entry.file_name());
    }
    prune(destination, &staged)
}

fn sync_file(source: &Path, destination: &Path) -> io::Result<()> {
    let from = fs::metadata(source)?;
    let modified = from.modified()?;
    if let Ok(to) = fs::metadata(destination)
        && to.is_file()
        && to.len() == from.len()
        && to.modified()? == modified
        && fs::read(source)? == fs::read(destination)?
    {
        return Ok(());
    }
    fs::copy(source, destination)?;
    fs::File::options()
        .write(true)
        .open(destination)?
        .set_modified(modified)
}

fn prune(directory: &Path, keep: &HashSet<OsString>) -> io::Result<()> {
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        if keep.contains(&entry.file_name()) {
            continue;
        }
        if entry.file_type()?.is_dir() {
            fs::remove_dir_all(entry.path())?;
        } else {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

fn utf8_manifest_step(manifest: &Path) {
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc") {
        return;
    }
    println!("cargo:rerun-if-changed={}", manifest.display());
    println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
    println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
    let app_manifest = app_manifest_path();
    println!("cargo:rerun-if-changed={}", app_manifest.display());
    println!(
        "cargo:rustc-link-arg-tests=/MANIFESTINPUT:{}",
        app_manifest.display()
    );
}

fn app_manifest_path() -> PathBuf {
    PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"))
        .join("lyflow-app.manifest")
}

/// lyflow-app 在 UTF-8 那份之外再合并 lyflow-app.manifest（Common-Controls v6）。
/// Tauri 自己的资源清单必须关掉（new_without_app_manifest）：一是 link.exe 已经
/// 生成了清单资源，再来一份会撞资源 ID；二是 tauri_build 把清单内联进 .rc 交给
/// rc.exe，按系统 ANSI 代码页转码，936 的机器上中文注释被转坏，exe 报 14001 起不来。
#[cfg(feature = "desktop")]
fn tauri_step() {
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!(
            "cargo:rustc-link-arg-bin=lyflow-app=/MANIFESTINPUT:{}",
            app_manifest_path().display()
        );
    }
    let windows = tauri_build::WindowsAttributes::new_without_app_manifest();
    tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))
        .expect("tauri_build 失败");
}

/// 关掉 desktop feature 时只构建 CLI，Tauri 一行都不碰（F6）。
#[cfg(not(feature = "desktop"))]
fn tauri_step() {}

fn target_profile_dir() -> PathBuf {
    let out = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    out.ancestors()
        .nth(3)
        .expect("OUT_DIR 层级异常")
        .to_path_buf()
}
