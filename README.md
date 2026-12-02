# rigaya-nvencc-ui

Standalone **Tauri v2 (Rust + React/TypeScript/Tailwind)** desktop GUI wrapper for [rigaya's NVEncC64](https://github.com/rigaya/NVEnc) (v9.43+) and `ffprobe`, engineered for high-speed, zero-copy NVIDIA GPU video restoration, optical-flow frame-rate doubling, and exact output-size control on Windows 11 x64.

---

## Why This Exists

Traditional AI video enhancement stacks (Topaz, VapourSynth, ChaiNNer, PyTorch RIFE/Real-ESRGAN) suffer from heavy CPU↔VRAM memory round-trips and slow render speeds, while mainstream GUIs like HandBrake lack output file-size prediction, true hardware optical-flow frame doubling, and granular NVIDIA SDK filter toggles.

**rigaya-nvencc-ui** keeps the entire processing pipeline—**NVDEC hardware decoding &rarr; CUDA / Tensor-Core RTX VSR artifact cleanup &rarr; Optical Flow Accelerator (OFA) frame interpolation &rarr; 10-bit AV1 NVENC encoding**—strictly inside GPU VRAM at **100–300+ fps** on RTX 40-series hardware without Python virtual environments, VapourSynth, or CPU-bound frame pipelines.

---

## Key Features

- **Exact Target File Size (MB) — Mode A**: Enter a desired output file size in MB and automatically compute an exact two-pass full VBR video bitrate (`--vbr <kbps> --multipass 2pass-full`) accounting for clip duration and lossless audio stream bitrate.
- **Instant Constant-Quality Size Estimator — Mode B**: Preview projected total output MB for any `--qvbr` quality target (default `48`) via an automated 5-second mid-clip hardware sample (`--seek`, `--frames 120`, audio omitted) into an OS temporary file before committing to a full render.
- **1× Native Improve or Aspect-Locked Resize (720p / 1080p / 1440p / 4K)**: Strips MPEG macroblocking, ringing, and low-bitrate compression artifacts using NVIDIA RTX Video Super Resolution (`--vpp-resize algo=ngx-vsr`, Quality 4 & VFX SDK 1.3 Streaming Ultra). Defaults to pure 1× native passthrough, or check **Upscale** to reveal a 4-stop slider (`720p · 1080p · 1440p · 2160p 4K`) supporting both upscaling and supersampled downscaling with even-pixel aspect-ratio lock and zero black bars on cropped, ultrawide, or vertical clips.
- **Interactive 5s / 10s Before / After Wipe-Slider Preview**: Render a fast 5s or 10s slice from any timestamp in your video and inspect it inside an interactive split-screen wipe comparer (with frame-by-frame scrubbing, synchronized playback, and one-click **Open in Video Player**) before committing to a full encode.
- **Hardware 2× Optical-Flow FPS (24 &rarr; 48 fps)**: Doubles frame rates at dedicated hardware ASIC speeds using NVIDIA's Optical Flow Accelerator (`--vpp-fruc double`) or Ada Lovelace AI VFX Frame Generation (`--vpp-nvvfx-framegen multiplier=2,autoshotchange=true`).
- **Stream Buffering Cleanup**: Automatically drops frozen duplicate stream-buffering frames (`--vpp-mpdecimate`) strictly prior to interpolation.
- **Perceptual Detail, Denoise & Anti-Waxy AV1 Grain**: Independent GPU controls for motion-compensated temporal degraining (`--vpp-degrain`), adaptive edge/texture sharpening (`--vpp-cas`, `--vpp-detailsharpen`), and **Organic Film Grain & Anti-Banding** (`--vpp-deband dither=<0..31>,rand_each_frame=true` + `--aq --aq-strength 8`) to eliminate AV1's plastic/waxy smoothing.
- **Output Folder Picker & Post-Render KPI Summary**: Choose a custom output destination folder, hover plain-English `?` tooltips on every option, and view a post-render KPI summary card (original vs. output MB, compression %, render seconds, real-time speed multiplier, average FPS, applied pipeline upgrades, and one-click **Show in Folder**).
- **10-Bit AV1 NVENC Output & Process Safety**: Hardware-decoded (`--avhw`), 10-bit AV1 (`--codec av1 --output-depth 10 --preset p7`) with automatic color metadata passthrough, lossless audio stream copy (`--audio-copy`), live stderr FPS/ETA telemetry, collapsible read-only CLI command preview, and clean child-process termination (`cancel_encode` + window-close cleanup) so orphaned `NVEncC64` processes never lock GPU VRAM.
- **Dark / Light Mode & Studio Themes**: Instant Light/Dark toggle plus 5 persisted studio palettes (**RTX Midnight**, **Daylight Studio**, **Ada Cyan**, **Warm Paper**, and **Broadcast Amber**).

---

## Hardware & Software Prerequisites

- **OS**: Windows 11 (64-bit, `x86_64-pc-windows-msvc`)
- **GPU**: NVIDIA RTX 40-series or newer (required for 10-bit AV1 NVENC, Optical Flow Accelerator FRUC, and RTX VSR / VFX SDK 1.3; NVIDIA Driver `550.58+` recommended)
- **Build Toolchain (Dev Only)**:
  - [Rust / Cargo](https://rustup.rs/) (stable MSVC toolchain)
  - [Node.js](https://nodejs.org/) (v20+ LTS or newer) & `npm`
  - Microsoft Visual Studio C++ Build Tools & Windows WebView2 Runtime (preinstalled on Windows 11)

---

## Sidecar Setup (Required Before Building Release)

Because third-party executables and proprietary NVIDIA SDK libraries are not redistributed in this repository, download the latest Windows x64 releases and place them into [`src-tauri/binaries/`](src-tauri/binaries/CHECKLIST.md) prior to building:

1. **Download `NVEncC` (v9.43 or newer)** from [rigaya/NVEnc Releases](https://github.com/rigaya/NVEnc/releases) (`NVEncC_9.43_x64.7z`):
   - Extract `NVEncC64.exe` into `src-tauri/binaries/` and rename it with the Windows target-triple suffix:
     ```text
     src-tauri/binaries/NVEncC64-x86_64-pc-windows-msvc.exe
     ```
   - Extract **all bundled `.dll` files** from the `NVEncC_9.43_x64.7z` archive directly into `src-tauri/binaries/` **without** renaming them (including `NVEncNVSDKNGX.dll`, `NVEncNVOFFRUC.dll`, `NvOFFRUC.dll`, `NVEncLibPlacebo.dll`, and `avcodec-*.dll` / `avformat-*.dll` / `avutil-*.dll` / `swresample-*.dll` companion libraries).

2. **Download a static Windows x64 `ffprobe` build** (e.g., from [gyan.dev](https://www.gyan.dev/ffmpeg/builds/) or [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds/releases)):
   - Place `ffprobe.exe` into `src-tauri/binaries/` with the Windows target-triple suffix:
     ```text
     src-tauri/binaries/ffprobe-x86_64-pc-windows-msvc.exe
     ```

### Expected `src-tauri/binaries/` Layout

```text
src-tauri/binaries/
├── CHECKLIST.md
├── NVEncC64-x86_64-pc-windows-msvc.exe
├── ffprobe-x86_64-pc-windows-msvc.exe
├── NVEncNVSDKNGX.dll
├── NVEncNVOFFRUC.dll
├── NvOFFRUC.dll
├── NVEncLibPlacebo.dll
├── avcodec-*.dll
├── avformat-*.dll
├── avutil-*.dll
├── avfilter-*.dll
└── swresample-*.dll
```

> **How Companion DLL Bundling Works:**
> `src-tauri/tauri.conf.json` maps `"binaries/*.dll": ""` under `bundle.resources`, flattening every companion `.dll` directly beside the stripped `NVEncC64.exe` executable inside the packaged application root. During development builds, `src-tauri/build.rs` also mirrors all `binaries/*.dll` files into `src-tauri/target/<profile>/` and enforces non-empty sidecar + DLL presence before allowing `tauri build --release` to succeed.

---

## Development, Testing & Standalone Release Build

```powershell
# 1. Install frontend & Tauri CLI dependencies
npm install

# 2. Run Rust backend unit tests (CLI flag matrix, bitrate math, ffprobe & stderr parsers)
cd src-tauri
cargo test
cd ..

# 3. Run strict TypeScript typecheck & production frontend bundle check
npm run build

# 4. Launch Tauri v2 desktop app in hot-reload development mode
npm run tauri dev

# 5. Build standalone Windows x64 release executable & installers (requires real binaries in src-tauri/binaries/)
npm run tauri build
```

### Standalone Release Artifacts (`npm run tauri build`)

Once `npm run tauri build` completes, Tauri outputs standalone Windows x64 artifacts under `src-tauri/target/release/`:

- **Portable Executable Directory** (keep companion `.exe` and `.dll` files together):
  - `src-tauri/target/release/rigaya-nvencc-ui.exe` (alongside `NVEncC64.exe`, `ffprobe.exe`, `NVEncNVSDKNGX.dll`, `NVEncNVOFFRUC.dll`, and companion DLLs)
- **Standalone Windows Installers**:
  - NSIS Setup Installer: `src-tauri/target/release/bundle/nsis/rigaya-nvencc-ui_0.1.0_x64-setup.exe`
  - Windows MSI Package: `src-tauri/target/release/bundle/msi/rigaya-nvencc-ui_0.1.0_x64_en-US.msi`

---

## Workflow Overview

1. **Drop Video**: Drag and drop any `.mp4`, `.mkv`, `.mov`, `.ts`, or `.webm` clip into the window (or click **Select Video...**) to inspect resolution, frame rate, duration, codec, audio bitrate, and original size via `ffprobe`.
2. **Select Enhancements**: Toggle 1× native or 1440p RTX VSR cleanup (`Quality 4` or `VFX 1.3 Streaming Ultra`), duplicate buffer-frame removal (`--vpp-mpdecimate`), 2× optical-flow FPS (`--vpp-fruc double` or `--vpp-nvvfx-framegen`), and perceptual degrain/sharpening (`--vpp-degrain` + `--vpp-cas` / `--vpp-detailsharpen`).
3. **Lock Size or Estimate Quality**: Choose either an exact target MB limit (**Mode A · 2-Pass Full VBR**) or set a `--qvbr` quality value (**Mode B**) and click **Estimate Output Size** for a fast 5-second mid-clip hardware projection.
4. **Render**: Inspect or copy the live generated `NVEncC64.exe` command string if desired, click **Start Hardware Render**, and monitor real-time GPU FPS, frame count, bitrate, and ETA until completion.

---

## Credits & Licensing

This project is an independent GUI wrapper and does not redistribute NVIDIA proprietary SDKs or rigaya's binaries. All underlying hardware encoding and filtering capabilities are powered by [rigaya/NVEnc](https://github.com/rigaya/NVEnc) and [FFmpeg / ffprobe](https://ffmpeg.org/).
