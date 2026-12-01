use std::env;
use std::fs;
use std::path::{Path, PathBuf};

const REQUIRED_SIDECARS: &[&str] = &[
    "NVEncC64-x86_64-pc-windows-msvc.exe",
    "ffprobe-x86_64-pc-windows-msvc.exe",
];

const DEV_PLACEHOLDER_DLL: &str = "_dev_placeholder.dll";

fn has_real_dlls(binaries_dir: &Path) -> bool {
    let Ok(entries) = fs::read_dir(binaries_dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        let path = entry.path();
        let is_dll = path
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.eq_ignore_ascii_case("dll"))
            .unwrap_or(false);
        let is_placeholder = path
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n == DEV_PLACEHOLDER_DLL)
            .unwrap_or(false);
        is_dll && !is_placeholder && path.metadata().map(|m| m.len() > 0).unwrap_or(false)
    })
}

fn ensure_sidecar_staging(manifest_dir: &Path, profile: &str) {
    let binaries_dir = manifest_dir.join("binaries");
    let _ = fs::create_dir_all(&binaries_dir);

    let is_release = profile == "release";

    if is_release {
        let placeholder_dll = binaries_dir.join(DEV_PLACEHOLDER_DLL);
        if placeholder_dll.exists() {
            let _ = fs::remove_file(&placeholder_dll);
        }

        for sidecar in REQUIRED_SIDECARS {
            let path = binaries_dir.join(sidecar);
            let valid = path.metadata().map(|m| m.len() > 0).unwrap_or(false);
            if !valid {
                if path.exists() {
                    let _ = fs::remove_file(&path);
                }
                panic!(
                    "Release bundle aborted: required sidecar `src-tauri/binaries/{sidecar}` is missing or empty. \
                     Follow `src-tauri/binaries/CHECKLIST.md` to place NVEncC64 (v9.43+), companion NVIDIA SDK DLLs, \
                     and ffprobe before running `npm run tauri build`."
                );
            }
        }

        if !has_real_dlls(&binaries_dir) {
            panic!(
                "Release bundle aborted: no companion `.dll` files (such as NVEncNVSDKNGX.dll and NVEncNVOFFRUC.dll) \
                 found in `src-tauri/binaries/`. Extract all DLLs from NVEncC_9.43_x64.7z into `src-tauri/binaries/` \
                 per `src-tauri/binaries/CHECKLIST.md`."
            );
        }
    } else {
        let verbose = env::var("RIGAYA_VERBOSE_BUILD").is_ok();
        for sidecar in REQUIRED_SIDECARS {
            let path = binaries_dir.join(sidecar);
            if !path.exists() {
                if verbose {
                    println!(
                        "cargo:warning=Dev build: `binaries/{sidecar}` not found; creating 0-byte untracked stub."
                    );
                }
                let _ = fs::write(&path, b"");
            }
        }

        if !has_real_dlls(&binaries_dir) {
            let placeholder_dll = binaries_dir.join(DEV_PLACEHOLDER_DLL);
            if !placeholder_dll.exists() {
                let _ = fs::write(&placeholder_dll, b"");
            }
        } else {
            let placeholder_dll = binaries_dir.join(DEV_PLACEHOLDER_DLL);
            if placeholder_dll.exists() {
                let _ = fs::remove_file(&placeholder_dll);
            }
        }
    }
}

fn copy_companion_dlls_to_profile_dir(manifest_dir: &Path, out_dir: &Path) {
    let Some(profile_dir) = out_dir.ancestors().nth(3) else {
        return;
    };

    let binaries_dir = manifest_dir.join("binaries");
    let Ok(entries) = fs::read_dir(&binaries_dir) else {
        return;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() {
            let is_dll = path
                .extension()
                .and_then(|ext| ext.to_str())
                .map(|ext| ext.eq_ignore_ascii_case("dll"))
                .unwrap_or(false);
            let is_placeholder = path
                .file_name()
                .and_then(|n| n.to_str())
                .map(|n| n == DEV_PLACEHOLDER_DLL)
                .unwrap_or(false);
            if is_dll && !is_placeholder {
                if let Some(file_name) = path.file_name() {
                    let dest = profile_dir.join(file_name);
                    let _ = fs::copy(&path, &dest);
                }
            }
        } else if path.is_dir() {
            if let Some(dir_name) = path.file_name() {
                let dest_dir = profile_dir.join(dir_name);
                copy_dir_recursive(&path, &dest_dir);
            }
        }
    }
}

fn copy_dir_recursive(src: &Path, dst: &Path) {
    let _ = fs::create_dir_all(dst);
    let Ok(entries) = fs::read_dir(src) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name() else {
            continue;
        };
        let target = dst.join(name);
        if path.is_dir() {
            copy_dir_recursive(&path, &target);
        } else if path.is_file() {
            let _ = fs::copy(&path, &target);
        }
    }
}

fn main() {
    println!("cargo:rerun-if-changed=binaries");

    if let Ok(manifest) = env::var("CARGO_MANIFEST_DIR") {
        let manifest_path = PathBuf::from(&manifest);
        let profile = env::var("PROFILE").unwrap_or_else(|_| "debug".to_string());
        ensure_sidecar_staging(&manifest_path, &profile);

        if let Ok(out) = env::var("OUT_DIR") {
            copy_companion_dlls_to_profile_dir(&manifest_path, &PathBuf::from(out));
        }
    }

    tauri_build::build()
}
