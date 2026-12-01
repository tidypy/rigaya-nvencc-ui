# Sidecar & Runtime DLL Drop-In Checklist (`src-tauri/binaries/`)

Third-party executables and proprietary NVIDIA SDK libraries are excluded from Git tracking via `.gitignore`. Before running `npm run tauri dev` or `npm run tauri build`, place the required Windows x64 binaries and companion DLLs into this directory (`src-tauri/binaries/`).

---

## 1. Required Sidecar Executables (Renamed with Target-Triple Suffix)

Tauri v2's `externalBin` bundler requires target-triple suffixes on sidecar `.exe` files at build time and automatically strips the suffix in the packaged output:

- [ ] **`NVEncC64-x86_64-pc-windows-msvc.exe`**
  - Source: Download **`NVEncC_9.43_x64.7z`** (v9.43 or newer) from [rigaya/NVEnc Releases](https://github.com/rigaya/NVEnc/releases).
  - Rename `NVEncC64.exe` -> `NVEncC64-x86_64-pc-windows-msvc.exe`.

- [ ] **`ffprobe-x86_64-pc-windows-msvc.exe`**
  - Source: Download a static Windows x64 FFmpeg release (e.g., [gyan.dev ffmpeg-release-essentials](https://www.gyan.dev/ffmpeg/builds/) or [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds/releases)).
  - Extract `ffprobe.exe` and rename -> `ffprobe-x86_64-pc-windows-msvc.exe`.

---

## 2. Required Companion Runtime DLLs (Keep Original Filenames)

`NVEncC64` dynamically loads FFmpeg demuxer/audio libraries and NVIDIA NGX, Optical Flow (OFA), and VFX SDK 1.3 modules from its execution directory. Extract **all `.dll` files** from `NVEncC_9.43_x64.7z` directly into `src-tauri/binaries/` **without** renaming them:

- [ ] **`NVEncNVSDKNGX.dll`** — NVIDIA NGX / RTX Video Super Resolution (`ngx-vsr` Q4 & Mode 23 Streaming Ultra) and VFX SDK 1.3 Frame Generation (`--vpp-nvvfx-framegen`) bridge
- [ ] **`NVEncNVOFFRUC.dll`** — NVIDIA Optical Flow Accelerator FRUC (`--vpp-fruc double`) bridge
- [ ] **`NvOFFRUC.dll`** *(if bundled in archive)* — NVIDIA Optical Flow FRUC runtime library
- [ ] **`NVEncLibPlacebo.dll`** *(if bundled in archive)* — Tone-mapping / shader helper library
- [ ] **`avcodec-*.dll`**, **`avformat-*.dll`**, **`avutil-*.dll`**, **`avfilter-*.dll`**, **`avdevice-*.dll`**, **`swresample-*.dll`**, **`swscale-*.dll`** — Hardware demuxing (`--avhw`) and lossless audio stream copy (`--audio-copy`) libraries shipped in rigaya's archive
- [ ] Any additional `.dll` files included in the `NVEncC_9.43_x64.7z` root folder (e.g., `cudart64_*.dll`, `libass-*.dll`, `nvngx_*.dll`)

> **How Bundling Works:**
> - `tauri.conf.json` maps `"binaries/*.dll": ""` under `bundle.resources`, flattening every `.dll` directly into the root application directory right beside `NVEncC64.exe` in NSIS/MSI release builds.
> - `src-tauri/build.rs` also mirrors all `binaries/*.dll` (and any optional SDK model subdirectories) into `target/debug/` and `target/release/` so `tauri dev` and standalone binaries never encounter missing-DLL or null-pointer SDK initialization errors.

---

## 3. Expected Directory Layout Before Building

```text
src-tauri/binaries/
├── CHECKLIST.md
├── NVEncC64-x86_64-pc-windows-msvc.exe
├── ffprobe-x86_64-pc-windows-msvc.exe
├── NVEncNVSDKNGX.dll
├── NVEncNVOFFRUC.dll
├── NvOFFRUC.dll
├── NVEncLibPlacebo.dll
├── avcodec-61.dll          (version numbers vary by NVEncC release)
├── avformat-61.dll
├── avutil-59.dll
├── avfilter-10.dll
├── swresample-5.dll
└── ... (all remaining .dll files from NVEncC_9.43_x64.7z)
```
