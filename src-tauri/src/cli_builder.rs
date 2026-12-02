use crate::models::{
    CliPreviewResponse, EncodeConfig, FrameGenBackend, ProjectedKpis, RateControlMode,
    SharpenFilter, VsrMode,
};

/// 1 MiB = 1,048,576 bytes = 8,388,608 bits = 8,388.608 decimal kilobits (1 kbps = 1,000 bits/s).
pub const KILOBITS_PER_MIB: f64 = 8_388.608;
pub const BYTES_PER_MIB: f64 = 1_048_576.0;
pub const DEFAULT_SAMPLE_SECS: f64 = 5.0;
pub const MIN_VIDEO_BITRATE_KBPS: f64 = 100.0;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum SliceWindow {
    /// Frame-exact `--trim start_frame:end_frame` (never fails on sparse/single-keyframe clips)
    Trim { start_frame: u32, end_frame: u32 },
    /// Fast demuxer `--seek` + `--frames` for deep seeks into long videos
    Seek { seek_secs: f64, frames: u32 },
    /// No slicing (used on Stage 2 after Stage 1 already sliced the window)
    FullInput,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SampleSpec {
    pub window: SliceWindow,
    pub short_gop: bool,
}

/// Returns true when `--vpp-mpdecimate` and `--vpp-nvvfx-framegen` are both selected,
/// requiring an automatic 2-stage sequential GPU workflow because NVEncC forbids combining
/// two frame-count-altering VPP filters in one pass when using `nvvfx-framegen`.
pub fn requires_two_stage_dedup(config: &EncodeConfig) -> bool {
    config.mpdecimate_enabled
        && config.frame_doubling_enabled
        && config.frame_gen_backend == FrameGenBackend::NvvfxFramegen
}

/// Computes smart, clamped slice parameters `(safe_seek_secs, actual_slice_secs, start_frame, end_frame, frame_count)`
/// that never overflow total clip duration even when the user selects 10s at the very end of a video.
pub fn compute_clamped_slice(
    total_duration_secs: f64,
    source_fps: f64,
    requested_seek_secs: f64,
    requested_slice_secs: f64,
) -> (f64, f64, u32, u32, u32) {
    let fps = if source_fps.is_finite() && source_fps > 0.0 {
        source_fps
    } else {
        24.0
    };
    let safe_total = total_duration_secs.max(0.2);
    let actual_secs = requested_slice_secs.clamp(0.5, safe_total).min(safe_total);
    let max_seek = (safe_total - actual_secs).max(0.0);
    let safe_seek = requested_seek_secs.clamp(0.0, max_seek);

    let total_frames = ((safe_total * fps).round() as u32).max(1);
    let frame_count = ((actual_secs * fps).round() as u32)
        .max(1)
        .min(total_frames);
    let start_frame = ((safe_seek * fps).round() as u32)
        .min(total_frames.saturating_sub(frame_count));
    let end_frame = (start_frame + frame_count).saturating_sub(1);

    (safe_seek, actual_secs, start_frame, end_frame, frame_count)
}

/// Builds the default `SliceWindow`: uses frame-exact `--trim` for seeks `< 30s` (preventing
/// keyframe EOF errors on short clips) and fast `--seek` for deep jumps into long clips.
pub fn select_slice_window(
    safe_seek_secs: f64,
    start_frame: u32,
    end_frame: u32,
    frame_count: u32,
    force_trim: bool,
) -> SliceWindow {
    if force_trim || safe_seek_secs < 30.0 {
        SliceWindow::Trim {
            start_frame,
            end_frame,
        }
    } else {
        SliceWindow::Seek {
            seek_secs: safe_seek_secs,
            frames: frame_count,
        }
    }
}

pub fn push_slice_args(args: &mut Vec<String>, window: SliceWindow) {
    match window {
        SliceWindow::Trim {
            start_frame,
            end_frame,
        } => {
            args.push("--trim".to_string());
            args.push(format!("{start_frame}:{end_frame}"));
        }
        SliceWindow::Seek { seek_secs, frames } => {
            if seek_secs > 0.0 {
                args.push("--seek".to_string());
                args.push(format!("{seek_secs:.2}"));
            }
            args.push("--frames".to_string());
            args.push(frames.to_string());
        }
        SliceWindow::FullInput => {}
    }
}

/// Returns the standard 16:9 reference bounding box `(width, height)` for a resolution tier.
pub fn tier_bounding_box(tier: u32) -> (u32, u32) {
    match tier {
        720 => (1280, 720),
        1080 => (1920, 1080),
        1440 => (2560, 1440),
        2160 => (3840, 2160),
        _ => (2560, 1440),
    }
}

/// Computes exact aspect-ratio-preserving even pixel dimensions (`divisible by 2`)
/// with zero black-bar padding across standard, cropped ultrawide, cropped 4:3, and vertical clips.
pub fn compute_aspect_locked_dimensions(src_w: u32, src_h: u32, tier: u32) -> (u32, u32) {
    if src_w == 0 || src_h == 0 {
        return tier_bounding_box(tier);
    }

    let (base_w, base_h) = tier_bounding_box(tier);
    let (box_w, box_h) = if src_h > src_w {
        (base_h, base_w)
    } else {
        (base_w, base_h)
    };

    let src_ar = (src_w as f64) / (src_h as f64);
    let box_ar = (box_w as f64) / (box_h as f64);
    if ((src_ar - box_ar).abs() / box_ar) <= 0.0035 {
        return (box_w, box_h);
    }

    let scale_w = (box_w as f64) / (src_w as f64);
    let scale_h = (box_h as f64) / (src_h as f64);
    let scale = scale_w.min(scale_h);

    let out_w = ((((src_w as f64) * scale) / 2.0).round() as u32 * 2).max(2);
    let out_h = ((((src_h as f64) * scale) / 2.0).round() as u32 * 2).max(2);

    (out_w, out_h)
}

/// Resolves the effective `(output_width, output_height)` for a configuration if source dimensions exist.
pub fn resolve_output_dimensions(config: &EncodeConfig) -> Option<(u32, u32)> {
    let (w, h) = (config.source_width?, config.source_height?);
    if w == 0 || h == 0 {
        return None;
    }
    if config.resize_enabled {
        Some(compute_aspect_locked_dimensions(w, h, config.target_res_tier))
    } else {
        Some((w, h))
    }
}

/// Computes exact target video bitrate (in kbps) for Mode A (2-pass full VBR).
pub fn compute_target_video_bitrate_kbps(
    target_size_mb: f64,
    duration_secs: f64,
    audio_bitrate_kbps: f64,
) -> Result<u32, String> {
    if !target_size_mb.is_finite() || target_size_mb <= 0.0 {
        return Err("Target file size must be greater than 0 MB.".to_string());
    }
    if !duration_secs.is_finite() || duration_secs <= 0.0 {
        return Err("Source clip duration must be greater than 0 seconds to compute target bitrate.".to_string());
    }

    let safe_audio_kbps = if audio_bitrate_kbps.is_finite() && audio_bitrate_kbps > 0.0 {
        audio_bitrate_kbps
    } else {
        0.0
    };

    let total_bitrate_kbps = (target_size_mb * KILOBITS_PER_MIB) / duration_secs;
    let video_bitrate_kbps = total_bitrate_kbps - safe_audio_kbps;

    if video_bitrate_kbps < MIN_VIDEO_BITRATE_KBPS {
        let audio_mb = (safe_audio_kbps * duration_secs) / KILOBITS_PER_MIB;
        let min_total_mb = ((safe_audio_kbps + MIN_VIDEO_BITRATE_KBPS) * duration_secs) / KILOBITS_PER_MIB;
        return Err(format!(
            "Target size ({target_size_mb:.1} MB) is too small: lossless audio copy alone requires {audio_mb:.2} MB \
             (minimum viable target: {min_total_mb:.1} MB)."
        ));
    }

    Ok(video_bitrate_kbps.round() as u32)
}

/// Extrapolates a sample encode's byte size and measured GPU throughput into full-clip `ProjectedKpis`.
pub fn compute_projected_kpis(
    sample_size_bytes: u64,
    sample_duration_secs: f64,
    full_duration_secs: f64,
    audio_bitrate_kbps: f64,
    measured_sample_fps: f64,
    source_fps: f64,
    frame_doubling_enabled: bool,
    two_pass_full_encode: bool,
    two_stage_dedup: bool,
) -> Result<ProjectedKpis, String> {
    if sample_duration_secs <= 0.0 || !sample_duration_secs.is_finite() {
        return Err("Sample duration must be positive for KPI projection.".to_string());
    }
    if full_duration_secs <= 0.0 || !full_duration_secs.is_finite() {
        return Err("Full clip duration must be positive for KPI projection.".to_string());
    }

    let sample_mb = (sample_size_bytes as f64) / BYTES_PER_MIB;
    let scale = full_duration_secs / sample_duration_secs;
    let projected_video_mb = sample_mb * scale;

    let safe_audio_kbps = if audio_bitrate_kbps.is_finite() && audio_bitrate_kbps > 0.0 {
        audio_bitrate_kbps
    } else {
        0.0
    };
    let projected_audio_mb = (safe_audio_kbps * full_duration_secs) / KILOBITS_PER_MIB;
    let projected_total_mb = projected_video_mb + projected_audio_mb;
    let avg_video_kbps = ((sample_size_bytes as f64) * 8.0 / 1_000.0) / sample_duration_secs;

    let safe_src_fps = if source_fps.is_finite() && source_fps > 0.0 {
        source_fps
    } else {
        24.0
    };
    let safe_measured_fps = if measured_sample_fps.is_finite() && measured_sample_fps > 0.5 {
        measured_sample_fps
    } else {
        60.0
    };

    let base_source_frames = full_duration_secs * safe_src_fps;
    let total_out_frames = if frame_doubling_enabled {
        base_source_frames * 2.0
    } else {
        base_source_frames
    };

    let mut eta_secs = total_out_frames / safe_measured_fps;
    if two_pass_full_encode {
        eta_secs *= 1.85;
    }
    if two_stage_dedup {
        // Fast Stage 1 HEVC p1 mpdecimate pass typically runs ~150-300 fps
        eta_secs += base_source_frames / 180.0;
    }

    Ok(ProjectedKpis {
        avg_video_kbps: (avg_video_kbps * 10.0).round() / 10.0,
        projected_total_mb: (projected_total_mb * 100.0).round() / 100.0,
        projected_video_mb: (projected_video_mb * 100.0).round() / 100.0,
        projected_audio_mb: (projected_audio_mb * 100.0).round() / 100.0,
        estimated_eta_secs: (eta_secs.max(0.5) * 10.0).round() / 10.0,
        sample_fps: (safe_measured_fps * 10.0).round() / 10.0,
    })
}

fn format_number(val: f64) -> String {
    let rounded = (val * 100.0).round() / 100.0;
    if (rounded - rounded.round()).abs() < 1e-6 {
        format!("{}", rounded.round() as i64)
    } else {
        let s = format!("{rounded:.2}");
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

/// Builds Stage 1 deduplication arguments when combining `--vpp-mpdecimate` with `--vpp-nvvfx-framegen`.
pub fn build_stage1_dedup_args(
    input_path: &str,
    stage1_output_path: &str,
    slice: SliceWindow,
    copy_audio: bool,
) -> Vec<String> {
    let mut args = Vec::with_capacity(22);
    args.push("--avhw".to_string());
    push_slice_args(&mut args, slice);
    args.push("-i".to_string());
    args.push(input_path.trim().to_string());
    args.push("--codec".to_string());
    args.push("hevc".to_string());
    args.push("--output-depth".to_string());
    args.push("10".to_string());
    args.push("--preset".to_string());
    args.push("p1".to_string());
    args.push("--qvbr".to_string());
    args.push("12".to_string());
    args.push("--colormatrix".to_string());
    args.push("auto".to_string());
    args.push("--colorprim".to_string());
    args.push("auto".to_string());
    args.push("--transfer".to_string());
    args.push("auto".to_string());
    args.push("--colorrange".to_string());
    args.push("auto".to_string());
    args.push("--vpp-mpdecimate".to_string());
    if copy_audio {
        args.push("--audio-copy".to_string());
    }
    args.push("-o".to_string());
    args.push(stage1_output_path.trim().to_string());
    args
}

/// Summarizes active hardware enhancements into plain-English uplift badges for the post-render KPI card.
pub fn summarize_applied_upgrades(config: &EncodeConfig) -> Vec<String> {
    let mut badges: Vec<String> = Vec::new();

    if config.resize_enabled {
        if let (Some(w), Some(h)) = (config.source_width, config.source_height) {
            let (out_w, out_h) = compute_aspect_locked_dimensions(w, h, config.target_res_tier);
            let dir = if out_w * out_h >= w * h {
                "Upscale"
            } else {
                "Downscale"
            };
            badges.push(format!("{w}×{h} → {out_w}×{out_h} {dir}"));
        } else {
            badges.push(format!("{}p Resize", config.target_res_tier));
        }
    } else if config.vsr_enabled {
        badges.push("1× Native Improve".to_string());
    }

    if config.vsr_enabled {
        match config.vsr_mode {
            VsrMode::Quality4 => badges.push("RTX VSR Quality 4".to_string()),
            VsrMode::StreamingUltra => badges.push(format!(
                "RTX VSR Streaming Ultra ({:.2})",
                config.vsr_strength.clamp(0.0, 1.0)
            )),
        }
    } else if config.resize_enabled {
        badges.push("Spline36 Resize".to_string());
    }

    if config.mpdecimate_enabled {
        badges.push("Duplicate Frame Cleanup".to_string());
    }

    if config.frame_doubling_enabled {
        let fps_note = if let Some(fps) = config.source_fps {
            let out_fps = (fps * 2.0).round() as u32;
            format!("2× FPS ({:.0} → {out_fps} fps)", fps.round())
        } else {
            "2× Frame Rate".to_string()
        };
        match config.frame_gen_backend {
            FrameGenBackend::OfaFruc => badges.push(format!("{fps_note} · OFA")),
            FrameGenBackend::NvvfxFramegen => badges.push(format!("{fps_note} · VFX AI")),
        }
    }

    if config.degrain_enabled {
        badges.push("Temporal Degrain".to_string());
    }

    if config.sharpen_enabled {
        match config.sharpen_filter {
            SharpenFilter::Cas => badges.push("CAS Edge Sharpen".to_string()),
            SharpenFilter::DetailSharpen => badges.push("Detail Texture Sharpen".to_string()),
        }
    }

    if config.organic_grain_enabled {
        let dither = config.grain_dither_strength.clamp(1, 31);
        badges.push(format!("Organic Grain & Deband (dither={dither}) + AQ"));
    }

    badges.push("10-Bit AV1 NVENC".to_string());
    badges
}

/// Pure function assembling the exact NVEncC64 v9.43+ zero-copy VRAM pipeline CLI arguments.
pub fn build_nvencc_args(
    config: &EncodeConfig,
    sample_spec: Option<SampleSpec>,
) -> Result<(Vec<String>, Option<u32>), String> {
    let input = config.input_path.trim();
    let output = config.output_path.trim();
    if input.is_empty() {
        return Err("Input video path is required.".to_string());
    }
    if output.is_empty() {
        return Err("Output video path is required.".to_string());
    }

    let mut args: Vec<String> = Vec::with_capacity(40);

    // 1. Hardware NVDEC decoding
    args.push("--avhw".to_string());

    // 2. Optional sample / preview window
    if let Some(sample) = sample_spec {
        push_slice_args(&mut args, sample.window);
    }

    // 3. Input source
    args.push("-i".to_string());
    args.push(input.to_string());

    // 4. Base 10-bit AV1 NVENC output configuration
    args.push("--codec".to_string());
    args.push("av1".to_string());
    args.push("--output-depth".to_string());
    args.push("10".to_string());
    args.push("--preset".to_string());
    args.push("p7".to_string());

    if let Some(sample) = sample_spec {
        if sample.short_gop {
            args.push("--gop-len".to_string());
            args.push("12".to_string());
        }
    }

    // 5. Rate Control
    let computed_kbps = match config.rate_mode {
        RateControlMode::TargetSize => {
            let duration = config.source_duration_secs.unwrap_or(0.0);
            let audio_kbps = if config.has_audio {
                config.source_audio_kbps.unwrap_or(0.0)
            } else {
                0.0
            };
            let kbps = compute_target_video_bitrate_kbps(config.target_size_mb, duration, audio_kbps)?;
            args.push("--vbr".to_string());
            args.push(kbps.to_string());
            if !sample_spec.map(|s| s.short_gop).unwrap_or(false) {
                args.push("--multipass".to_string());
                args.push("2pass-full".to_string());
            }
            Some(kbps)
        }
        RateControlMode::Qvbr => {
            let q = config.qvbr_quality.clamp(0.0, 63.0);
            args.push("--qvbr".to_string());
            args.push(format_number(q));
            None
        }
    };

    if config.organic_grain_enabled {
        args.push("--aq".to_string());
        args.push("--aq-strength".to_string());
        args.push("8".to_string());
    }

    // 6. Automatic color metadata passthrough
    args.push("--colormatrix".to_string());
    args.push("auto".to_string());
    args.push("--colorprim".to_string());
    args.push("auto".to_string());
    args.push("--transfer".to_string());
    args.push("auto".to_string());
    args.push("--colorrange".to_string());
    args.push("auto".to_string());

    // 7. VPP Stage 1: Duplicate frame decimation (when NOT already handled by a Stage 1 dedup pass)
    if config.mpdecimate_enabled && !requires_two_stage_dedup(config) {
        args.push("--vpp-mpdecimate".to_string());
    }

    // 8. VPP Stage 2: Motion-compensated CUDA temporal degrain
    if config.degrain_enabled {
        args.push("--vpp-degrain".to_string());
    }

    // 9. VPP Stage 3: RTX VSR Artifact Cleanup & Aspect-Locked Output Resolution
    if config.vsr_enabled {
        let resize_arg = match config.vsr_mode {
            VsrMode::Quality4 => "algo=ngx-vsr,vsr-quality=4".to_string(),
            VsrMode::StreamingUltra => {
                let strength = config.vsr_strength.clamp(0.0, 1.0);
                format!("algo=ngx-vsr,vsr-quality=23,vsr-strength={strength:.2}")
            }
        };
        args.push("--vpp-resize".to_string());
        args.push(resize_arg);
    } else if config.resize_enabled {
        args.push("--vpp-resize".to_string());
        args.push("algo=spline36".to_string());
    }

    if config.resize_enabled {
        if let (Some(w), Some(h)) = (config.source_width, config.source_height) {
            if w > 0 && h > 0 {
                let (out_w, out_h) = compute_aspect_locked_dimensions(w, h, config.target_res_tier);
                args.push("--output-res".to_string());
                args.push(format!("{out_w}x{out_h}"));
            } else {
                let (bw, bh) = tier_bounding_box(config.target_res_tier);
                args.push("--output-res".to_string());
                args.push(format!("{bw}x{bh},preserve_aspect_ratio=decrease"));
            }
        } else {
            let (bw, bh) = tier_bounding_box(config.target_res_tier);
            args.push("--output-res".to_string());
            args.push(format!("{bw}x{bh},preserve_aspect_ratio=decrease"));
        }
    } else if config.vsr_enabled {
        if let (Some(w), Some(h)) = (config.source_width, config.source_height) {
            if w > 0 && h > 0 {
                args.push("--output-res".to_string());
                args.push(format!("{w}x{h}"));
            }
        }
    }

    // 10. VPP Stage 4: Adaptive Edge / Texture Sharpening
    if config.sharpen_enabled {
        match config.sharpen_filter {
            SharpenFilter::Cas => args.push("--vpp-cas".to_string()),
            SharpenFilter::DetailSharpen => args.push("--vpp-detailsharpen".to_string()),
        }
    }

    // 11. VPP Stage 5: 2x Hardware Optical-Flow Frame Rate
    if config.frame_doubling_enabled {
        match config.frame_gen_backend {
            FrameGenBackend::OfaFruc => {
                args.push("--vpp-fruc".to_string());
                args.push("double".to_string());
            }
            FrameGenBackend::NvvfxFramegen => {
                args.push("--vpp-nvvfx-framegen".to_string());
                args.push("multiplier=2,autoshotchange=true".to_string());
            }
        }
    }

    // 12. VPP Stage 6: Anti-Waxy Organic Grain & Debanding
    if config.organic_grain_enabled {
        let dither = config.grain_dither_strength.clamp(0, 31);
        args.push("--vpp-deband".to_string());
        args.push(format!("dither={dither},rand_each_frame=true"));
    }

    // 13. Lossless audio stream copy (omitted during estimation / preview samples)
    if sample_spec.is_none() && config.has_audio {
        args.push("--audio-copy".to_string());
    }

    // 14. Output destination
    args.push("-o".to_string());
    args.push(output.to_string());

    Ok((args, computed_kbps))
}

/// Formats the CLI argument slice into a clean, shell-safe command preview string.
pub fn format_cli_preview(args: &[String]) -> String {
    let mut parts = Vec::with_capacity(args.len() + 1);
    parts.push("NVEncC64.exe".to_string());

    for arg in args {
        if arg.is_empty() || arg.contains([' ', '\t', '"', '\'', '&', '(', ')']) {
            let escaped = arg.replace('"', "\\\"");
            parts.push(format!("\"{escaped}\""));
        } else {
            parts.push(arg.clone());
        }
    }

    parts.join(" ")
}

/// Builds a non-throwing `CliPreviewResponse` for real-time UI command preview updates.
pub fn build_preview_response(config: &EncodeConfig) -> CliPreviewResponse {
    let mut preview_cfg = config.clone();
    if preview_cfg.input_path.trim().is_empty() {
        preview_cfg.input_path = "<input.mp4>".to_string();
    }
    if preview_cfg.output_path.trim().is_empty() {
        preview_cfg.output_path = "<output_av1.mkv>".to_string();
    }

    let dims = resolve_output_dimensions(&preview_cfg);
    let two_stage = requires_two_stage_dedup(&preview_cfg);

    if two_stage {
        let temp_stage1 = "%TEMP%\\rigaya_stage1_dedup.mkv";
        let stage1_args = build_stage1_dedup_args(
            &preview_cfg.input_path,
            temp_stage1,
            SliceWindow::FullInput,
            preview_cfg.has_audio,
        );
        let mut stage2_cfg = preview_cfg.clone();
        stage2_cfg.input_path = temp_stage1.to_string();
        stage2_cfg.mpdecimate_enabled = false;

        match build_nvencc_args(&stage2_cfg, None) {
            Ok((stage2_args, computed_video_kbps)) => {
                let cmd = format!(
                    "# Stage 1 (Auto Strip Duplicate Frames)\n{}\n# Stage 2 (Enhance + VFX AI FrameGen)\n{}",
                    format_cli_preview(&stage1_args),
                    format_cli_preview(&stage2_args)
                );
                let mut combined = stage1_args;
                combined.extend(stage2_args);
                CliPreviewResponse {
                    args: combined,
                    command_line: cmd,
                    computed_video_kbps,
                    output_width: dims.map(|d| d.0),
                    output_height: dims.map(|d| d.1),
                    two_stage_dedup: true,
                    validation_error: None,
                }
            }
            Err(err) => CliPreviewResponse {
                args: Vec::new(),
                command_line: String::new(),
                computed_video_kbps: None,
                output_width: dims.map(|d| d.0),
                output_height: dims.map(|d| d.1),
                two_stage_dedup: true,
                validation_error: Some(err),
            },
        }
    } else {
        match build_nvencc_args(&preview_cfg, None) {
            Ok((args, computed_video_kbps)) => CliPreviewResponse {
                command_line: format_cli_preview(&args),
                args,
                computed_video_kbps,
                output_width: dims.map(|d| d.0),
                output_height: dims.map(|d| d.1),
                two_stage_dedup: false,
                validation_error: None,
            },
            Err(err) => CliPreviewResponse {
                args: Vec::new(),
                command_line: String::new(),
                computed_video_kbps: None,
                output_width: dims.map(|d| d.0),
                output_height: dims.map(|d| d.1),
                two_stage_dedup: false,
                validation_error: Some(err),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_base_config() -> EncodeConfig {
        EncodeConfig {
            input_path: "C:\\Videos\\source clip.mp4".to_string(),
            output_path: "C:\\Videos\\source clip_rtx_av1.mkv".to_string(),
            source_width: Some(1920),
            source_height: Some(1080),
            source_duration_secs: Some(120.0),
            source_fps: Some(24.0),
            source_audio_kbps: Some(192.0),
            source_size_mb: Some(70.0),
            has_audio: true,
            rate_mode: RateControlMode::Qvbr,
            target_size_mb: 50.0,
            qvbr_quality: 48.0,
            vsr_enabled: false,
            vsr_mode: VsrMode::Quality4,
            vsr_strength: 1.0,
            resize_enabled: false,
            target_res_tier: 1440,
            mpdecimate_enabled: false,
            frame_doubling_enabled: false,
            frame_gen_backend: FrameGenBackend::OfaFruc,
            degrain_enabled: false,
            sharpen_enabled: false,
            sharpen_filter: SharpenFilter::Cas,
            organic_grain_enabled: false,
            grain_dither_strength: 14,
        }
    }

    #[test]
    fn test_clamped_slice_handles_end_of_video_10s_and_trim_window() {
        // 10.0s total clip, slider dragged all the way to 10.0s, user picks 10.0s preview ->
        // smartly clamps seek back to 0.0s and trims frames 0..=239 without error!
        let (seek, actual, start_f, end_f, count) = compute_clamped_slice(10.0, 24.0, 10.0, 10.0);
        assert_eq!(seek, 0.0);
        assert_eq!(actual, 10.0);
        assert_eq!(start_f, 0);
        assert_eq!(end_f, 239);
        assert_eq!(count, 240);

        // 60.0s clip, slider at 58.0s, user picks 10.0s -> clamps seek to 50.0s (last 10 seconds!)
        let (seek2, actual2, _, _, _) = compute_clamped_slice(60.0, 24.0, 58.0, 10.0);
        assert_eq!(seek2, 50.0);
        assert_eq!(actual2, 10.0);

        // Short seeks (< 30s) use frame-exact --trim
        let win = select_slice_window(5.0, 120, 239, 120, false);
        assert_eq!(
            win,
            SliceWindow::Trim {
                start_frame: 120,
                end_frame: 239
            }
        );
    }

    #[test]
    fn test_two_stage_dedup_triggered_only_for_mpdecimate_plus_nvvfx() {
        let mut cfg = sample_base_config();
        cfg.mpdecimate_enabled = true;
        cfg.frame_doubling_enabled = true;
        cfg.frame_gen_backend = FrameGenBackend::OfaFruc;
        assert!(!requires_two_stage_dedup(&cfg));

        cfg.frame_gen_backend = FrameGenBackend::NvvfxFramegen;
        assert!(requires_two_stage_dedup(&cfg));

        let preview = build_preview_response(&cfg);
        assert!(preview.two_stage_dedup);
        assert!(preview.command_line.contains("Stage 1"));
        assert!(preview.command_line.contains("--vpp-mpdecimate"));
        assert!(preview.command_line.contains("--vpp-nvvfx-framegen"));
    }

    #[test]
    fn test_aspect_locked_even_dimensions_for_cropped_ultrawide_and_vertical() {
        assert_eq!(compute_aspect_locked_dimensions(924, 520, 1080), (1920, 1080));
        assert_eq!(compute_aspect_locked_dimensions(924, 520, 1440), (2560, 1440));
        assert_eq!(compute_aspect_locked_dimensions(1724, 1440, 1080), (1294, 1080));
        assert_eq!(compute_aspect_locked_dimensions(1920, 800, 1440), (2560, 1066));
        assert_eq!(compute_aspect_locked_dimensions(720, 1280, 1080), (1080, 1920));
    }

    #[test]
    fn test_projected_kpis_computation() {
        // 1 MiB for 5s sample over 100s total clip at 100 fps (24fps source -> 2400 frames)
        let kpis = compute_projected_kpis(
            1_048_576,
            5.0,
            100.0,
            128.0,
            100.0,
            24.0,
            false,
            false,
            false,
        )
        .unwrap();
        assert!((kpis.projected_video_mb - 20.0).abs() < 0.05);
        assert!(kpis.projected_total_mb > 21.4 && kpis.projected_total_mb < 21.6);
        assert!((kpis.estimated_eta_secs - 24.0).abs() < 0.2);
    }
}
