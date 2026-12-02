use crate::models::{
    CliPreviewResponse, EncodeConfig, FrameGenBackend, RateControlMode, SharpenFilter, VsrMode,
};

/// 1 MiB = 1,048,576 bytes = 8,388,608 bits = 8,388.608 decimal kilobits (1 kbps = 1,000 bits/s).
pub const KILOBITS_PER_MIB: f64 = 8_388.608;
pub const BYTES_PER_MIB: f64 = 1_048_576.0;
pub const DEFAULT_SAMPLE_FRAMES: u32 = 120;
pub const MIN_VIDEO_BITRATE_KBPS: f64 = 100.0;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SampleSpec {
    pub seek_secs: f64,
    pub frames: u32,
    pub short_gop: bool,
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
        // Portrait / vertical source video -> flip reference bounding box
        (base_h, base_w)
    } else {
        (base_w, base_h)
    };

    // Legacy 16:9 clips like 854x480 or 924x520 have <=0.2% rounding offset from exact 16:9
    // due to even-integer pixel rounding; snap cleanly to standard tier dimensions when within 0.35%.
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

/// Computes exact target video bitrate (in kbps) for Mode A (2-pass full VBR)
/// given a desired total output size in MiB, clip duration in seconds, and audio bitrate in kbps.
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

/// Calculates the midpoint seek timestamp and effective input duration covered by `--frames 120`.
pub fn compute_sample_window(
    duration_secs: f64,
    source_fps: f64,
    requested_frames: u32,
) -> (f64, u32, f64) {
    let fps = if source_fps.is_finite() && source_fps > 0.0 {
        source_fps
    } else {
        24.0
    };
    let frames = requested_frames.max(1);
    let nominal_window_secs = (frames as f64) / fps;

    if !duration_secs.is_finite() || duration_secs <= nominal_window_secs {
        let clamped_duration = duration_secs.max(0.1);
        return (0.0, frames, clamped_duration);
    }

    let seek_secs = ((duration_secs / 2.0) - (nominal_window_secs / 2.0)).max(0.0);
    let remaining_secs = (duration_secs - seek_secs).max(0.1);
    let actual_sample_secs = nominal_window_secs.min(remaining_secs);

    (seek_secs, frames, actual_sample_secs)
}

/// Extrapolates a temporary hardware sample encode's byte size to the full clip duration,
/// adding lossless audio stream copy overhead when applicable.
pub fn extrapolate_estimated_size(
    sample_size_bytes: u64,
    sample_duration_secs: f64,
    full_duration_secs: f64,
    audio_bitrate_kbps: f64,
) -> Result<(f64, f64, f64, f64), String> {
    if sample_duration_secs <= 0.0 || !sample_duration_secs.is_finite() {
        return Err("Sample duration must be positive for extrapolation.".to_string());
    }
    if full_duration_secs <= 0.0 || !full_duration_secs.is_finite() {
        return Err("Full clip duration must be positive for extrapolation.".to_string());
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
    let estimated_video_kbps = ((sample_size_bytes as f64) * 8.0 / 1_000.0) / sample_duration_secs;

    Ok((
        projected_video_mb,
        projected_audio_mb,
        projected_total_mb,
        estimated_video_kbps,
    ))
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
/// Returns `(args, computed_video_kbps)`.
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

    // 1. Hardware NVDEC decoding (strictly zero-copy GPU VRAM pipeline)
    args.push("--avhw".to_string());

    // 2. Optional sample / preview window (`estimate_size` or `render_preview`)
    if let Some(sample) = sample_spec {
        if sample.seek_secs > 0.0 {
            args.push("--seek".to_string());
            args.push(format!("{:.2}", sample.seek_secs));
        }
        args.push("--frames".to_string());
        args.push(sample.frames.to_string());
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
            // For short interactive preview slices, 1-pass VBR avoids doubling preview wait time
            if sample_spec.map(|s| s.short_gop).unwrap_or(false) {
                // 1-pass VBR at exact target kbps for fast interactive preview
            } else {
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

    // 7. VPP Stage 1: Duplicate / frozen stream-buffering frame decimation
    if config.mpdecimate_enabled {
        args.push("--vpp-mpdecimate".to_string());
    }

    // 8. VPP Stage 2: Motion-compensated CUDA temporal degrain
    if config.degrain_enabled {
        args.push("--vpp-degrain".to_string());
    }

    // 9. VPP Stage 3: RTX VSR Artifact Cleanup & Aspect-Locked Output Resolution (zero black bars)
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
        // Default 1x Native Improve & Passthrough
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

    match build_nvencc_args(&preview_cfg, None) {
        Ok((args, computed_video_kbps)) => CliPreviewResponse {
            command_line: format_cli_preview(&args),
            args,
            computed_video_kbps,
            output_width: dims.map(|d| d.0),
            output_height: dims.map(|d| d.1),
            validation_error: None,
        },
        Err(err) => CliPreviewResponse {
            args: Vec::new(),
            command_line: String::new(),
            computed_video_kbps: None,
            output_width: dims.map(|d| d.0),
            output_height: dims.map(|d| d.1),
            validation_error: Some(err),
        },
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
    fn test_aspect_locked_even_dimensions_for_cropped_ultrawide_and_vertical() {
        // 520p 16:9 -> 1080p & 1440p
        assert_eq!(compute_aspect_locked_dimensions(924, 520, 1080), (1920, 1080));
        assert_eq!(compute_aspect_locked_dimensions(924, 520, 1440), (2560, 1440));

        // Cropped 1724x1440 shrunk to 1080p for phone -> 1294x1080 (zero black bars, even width)
        assert_eq!(compute_aspect_locked_dimensions(1724, 1440, 1080), (1294, 1080));

        // Ultrawide cropped 1920x800 -> 1440p -> 2560x1066 (zero black bars)
        assert_eq!(compute_aspect_locked_dimensions(1920, 800, 1440), (2560, 1066));

        // Vertical portrait 720x1280 -> 1080p -> 1080x1920
        assert_eq!(compute_aspect_locked_dimensions(720, 1280, 1080), (1080, 1920));

        // 1080p downscaled to 720p -> 1280x720
        assert_eq!(compute_aspect_locked_dimensions(1920, 1080, 720), (1280, 720));
    }

    #[test]
    fn test_resize_uses_ngx_vsr_when_enabled_and_spline36_when_vsr_off() {
        let mut cfg = sample_base_config();
        cfg.resize_enabled = true;
        cfg.target_res_tier = 720;
        cfg.vsr_enabled = true;

        let (args_vsr, _) = build_nvencc_args(&cfg, None).unwrap();
        assert!(args_vsr
            .windows(2)
            .any(|w| w == ["--vpp-resize", "algo=ngx-vsr,vsr-quality=4"]));
        assert!(args_vsr.windows(2).any(|w| w == ["--output-res", "1280x720"]));

        // Turn off VSR while keeping resize -> falls back cleanly to spline36
        cfg.vsr_enabled = false;
        let (args_spline, _) = build_nvencc_args(&cfg, None).unwrap();
        assert!(args_spline
            .windows(2)
            .any(|w| w == ["--vpp-resize", "algo=spline36"]));
        assert!(args_spline
            .windows(2)
            .any(|w| w == ["--output-res", "1280x720"]));
    }

    #[test]
    fn test_1x_native_rtx_vsr_passthrough_by_default() {
        let mut cfg = sample_base_config();
        cfg.vsr_enabled = true;
        cfg.resize_enabled = false;

        let (args, _) = build_nvencc_args(&cfg, None).unwrap();
        assert!(args
            .windows(2)
            .any(|w| w == ["--vpp-resize", "algo=ngx-vsr,vsr-quality=4"]));
        assert!(args.windows(2).any(|w| w == ["--output-res", "1920x1080"]));
    }

    #[test]
    fn test_mpdecimate_degrain_sharpen_and_organic_grain_ordering() {
        let mut cfg = sample_base_config();
        cfg.mpdecimate_enabled = true;
        cfg.degrain_enabled = true;
        cfg.vsr_enabled = true;
        cfg.sharpen_enabled = true;
        cfg.sharpen_filter = SharpenFilter::DetailSharpen;
        cfg.frame_doubling_enabled = true;
        cfg.frame_gen_backend = FrameGenBackend::OfaFruc;
        cfg.organic_grain_enabled = true;
        cfg.grain_dither_strength = 18;

        let (args, _) = build_nvencc_args(&cfg, None).unwrap();
        assert!(args.contains(&"--aq".to_string()));
        let mp_idx = args.iter().position(|a| a == "--vpp-mpdecimate").unwrap();
        let fruc_idx = args.iter().position(|a| a == "--vpp-fruc").unwrap();
        let deband_idx = args.iter().position(|a| a == "--vpp-deband").unwrap();

        assert!(mp_idx < fruc_idx);
        assert!(fruc_idx < deband_idx);
        assert_eq!(args[deband_idx + 1], "dither=18,rand_each_frame=true");
    }

    #[test]
    fn test_sample_mode_and_bitrate_math() {
        let kbps = compute_target_video_bitrate_kbps(50.0, 120.0, 192.0).unwrap();
        assert_eq!(kbps, 3303);

        let cfg = sample_base_config();
        let (seek, frames, _) = compute_sample_window(120.0, 24.0, DEFAULT_SAMPLE_FRAMES);
        let (args, _) = build_nvencc_args(
            &cfg,
            Some(SampleSpec {
                seek_secs: seek,
                frames,
                short_gop: false,
            }),
        )
        .unwrap();
        assert!(args.windows(2).any(|w| w == ["--seek", "57.50"]));
        assert!(!args.contains(&"--audio-copy".to_string()));
    }
}
