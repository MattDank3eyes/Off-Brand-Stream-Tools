//! Link clang's Darwin runtime on macOS.
//!
//! ONNX Runtime's CoreML objects call `___isPlatformVersionAtLeast`. Rust's
//! standard library also defines that symbol, which is enough for debug links.
//! Release builds enable LTO, and LTO drops the std definition when only native
//! code references it. compiler-rt's `libclang_rt.osx.a` still provides the
//! symbol, so the macOS link line has to include it.

use std::env;
use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=src/webkit_preload.rs");
    println!("cargo:rerun-if-env-changed=CC");
    println!("cargo:rerun-if-env-changed=DEVELOPER_DIR");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("linux") {
        build_webkit_preload();
    }
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let runtime = find_clang_rt_osx().unwrap_or_else(|err| {
        panic!("macOS link needs libclang_rt.osx.a for ___isPlatformVersionAtLeast: {err}");
    });
    let dir = runtime
        .parent()
        .expect("libclang_rt.osx.a has a parent directory");
    println!("cargo:rustc-link-search=native={}", dir.display());
    println!("cargo:rustc-link-lib=static=clang_rt.osx");
}

fn build_webkit_preload() {
    let out = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let dest = out.join("libobst_webkit_preload.so");
    let status = Command::new("rustc")
        .args([
            "--crate-type",
            "cdylib",
            "--edition",
            "2021",
            "-C",
            "opt-level=2",
            "-o",
        ])
        .arg(&dest)
        .arg("src/webkit_preload.rs")
        .status()
        .expect("rustc for the WebKit spawn preload");
    if !status.success() {
        panic!("could not build libobst_webkit_preload.so");
    }
    let profile = out
        .ancestors()
        .nth(3)
        .expect("profile directory")
        .join("libobst_webkit_preload.so");
    std::fs::copy(&dest, &profile).expect("copy WebKit spawn preload");
}

fn find_clang_rt_osx() -> Result<PathBuf, String> {
    let clang = clang_path()?;
    if let Some(path) = runtime_from_resource_dir(&clang) {
        return Ok(path);
    }
    if let Some(path) = runtime_from_search_dirs(&clang) {
        return Ok(path);
    }
    Err(format!(
        "{} did not report a compiler-rt directory containing libclang_rt.osx.a",
        clang.display()
    ))
}

fn clang_path() -> Result<PathBuf, String> {
    if let Ok(cc) = env::var("CC") {
        if !cc.is_empty() {
            return Ok(PathBuf::from(cc));
        }
    }
    if Command::new("clang")
        .arg("--version")
        .output()
        .map(|out| out.status.success())
        .unwrap_or(false)
    {
        return Ok(PathBuf::from("clang"));
    }
    let output = Command::new("xcrun")
        .args(["-f", "clang"])
        .output()
        .map_err(|err| format!("xcrun -f clang failed: {err}"))?;
    if !output.status.success() {
        return Err("clang is not available".into());
    }
    let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if path.is_empty() {
        return Err("xcrun -f clang returned an empty path".into());
    }
    Ok(PathBuf::from(path))
}

fn runtime_from_resource_dir(clang: &Path) -> Option<PathBuf> {
    let output = Command::new(clang)
        .arg("--print-resource-dir")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let dir = String::from_utf8_lossy(&output.stdout).trim().to_string();
    existing_runtime(Path::new(&dir).join("lib/darwin/libclang_rt.osx.a"))
}

fn runtime_from_search_dirs(clang: &Path) -> Option<PathBuf> {
    let output = Command::new(clang)
        .arg("--print-search-dirs")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let base = stdout
        .lines()
        .find_map(|line| line.strip_prefix("libraries: ="))?;
    existing_runtime(Path::new(base).join("lib/darwin/libclang_rt.osx.a"))
}

fn existing_runtime(path: PathBuf) -> Option<PathBuf> {
    path.is_file().then_some(path)
}
