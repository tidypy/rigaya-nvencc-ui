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

    if config.upscale_1440p {
        if let (Some(w), Some(h)) = (config.source_width, config.source_height) {
            badges.push(format!("{w}×{h} → 1440p Upscale"));
        } else {
            badges.push("2560×1440 Upscale".to_string());
        }
    } else if config.vsr_enabled {
        badges.push("1× Native Res Passthrough".to_string());
    }

    if config.vsr_enabled {
        match config.vsr_mode {
            VsrMode::Quality4 => badges.push("RTX VSR Quality 4".to_string()),
            VsrMode::StreamingUltra => badges.push(format!(
                "RTX VSR Streaming Ultra ({:.2})",
                config.vsr_strength.clamp(0.0, 1.0)
            )),
        }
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

    let mut args: Vec<String> = Vec::with_capacity(38);

    // 1. Hardware NVDEC decoding (strictly zero-copy GPU VRAM pipeline)
    args.push("--avhw".to_string());

    // 2. Optional 5-second mid-clip sample window (`estimate_size`)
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
            args.push("--multipass".to_string());
            args.push("2pass-full".to_string());
            Some(kbps)
        }
        RateControlMode::Qvbr => {
            let q = config.qvbr_quality.clamp(0.0, 63.0);
            args.push("--qvbr".to_string());
            args.push(format_number(q));
            None
        }
    };

    // Enable spatial Adaptive Quantization when organic grain/deband is active so NVENC
    // preserves subtle dark gradients and fine dither instead of smoothing them into waxy blocks.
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

    // 7. VPP Stage 1: Duplicate / frozen stream-buffering frame decimation (strictly prior to interpolation)
    if config.mpdecimate_enabled {
        args.push("--vpp-mpdecimate".to_string());
    }

    // 8. VPP Stage 2: Motion-compensated CUDA temporal degrain (independent toggle)
    if config.degrain_enabled {
        args.push("--vpp-degrain".to_string());
    }

    // 9. VPP Stage 3: RTX VSR Artifact Cleanup (1x Native Passthrough or 2560x1440 Upscaled)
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
    }

    if config.upscale_1440p {
        args.push("--output-res".to_string());
        args.push("2560x1440,preserve_aspect_ratio=decrease".to_string());
    } else if config.vsr_enabled {
        if let (Some(w), Some(h)) = (config.source_width, config.source_height) {
            if w > 0 && h > 0 {
                args.push("--output-res".to_string());
                args.push(format!("{w}x{h}"));
            }
        }
    }

    // 10. VPP Stage 4: Adaptive Edge / Texture Sharpening (CAS or DetailSharpen)
    if config.sharpen_enabled {
        match config.sharpen_filter {
            SharpenFilter::Cas => args.push("--vpp-cas".to_string()),
            SharpenFilter::DetailSharpen => args.push("--vpp-detailsharpen".to_string()),
        }
    }

    // 11. VPP Stage 5: 2x Hardware Optical-Flow Frame Rate (OFA FRUC or VFX Frame Generation)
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

    // 12. VPP Stage 6: Anti-Waxy Organic Grain & Debanding (`--vpp-deband dither=<0..31>,rand_each_frame=true`)
    // Placed at the end of the VPP chain so animated per-frame grain is not smoothed away by VSR/degrain.
    if config.organic_grain_enabled {
        let dither = config.grain_dither_strength.clamp(0, 31);
        args.push("--vpp-deband".to_string());
        args.push(format!("dither={dither},rand_each_frame=true"));
    }

    // 13. Lossless audio stream copy (omitted during 5-second estimation sample)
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

    match build_nvencc_args(&preview_cfg, None) {
        Ok((args, computed_video_kbps)) => CliPreviewResponse {
            command_line: format_cli_preview(&args),
            args,
            computed_video_kbps,
            validation_error: None,
        },
        Err(err) => CliPreviewResponse {
            args: Vec::new(),
            command_line: String::new(),
            computed_video_kbps: None,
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
            upscale_1440p: false,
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
    fn test_base_qvbr_defaults_and_color_passthrough() {
        let cfg = sample_base_config();
        let (args, kbps) = build_nvencc_args(&cfg, None).expect("base args should build");
        assert!(kbps.is_none());

        let expected = vec![
            "--avhw",
            "-i",
            "C:\\Videos\\source clip.mp4",
            "--codec",
            "av1",
            "--output-depth",
            "10",
            "--preset",
            "p7",
            "--qvbr",
            "48",
            "--colormatrix",
            "auto",
            "--colorprim",
            "auto",
            "--transfer",
            "auto",
            "--colorrange",
            "auto",
            "--audio-copy",
            "-o",
            "C:\\Videos\\source clip_rtx_av1.mkv",
        ];
        assert_eq!(args, expected);
    }

    #[test]
    fn test_target_size_vbr_two_pass_bitrate_math() {
        let kbps = compute_target_video_bitrate_kbps(50.0, 120.0, 192.0).unwrap();
        assert_eq!(kbps, 3303);

        let mut cfg = sample_base_config();
        cfg.rate_mode = RateControlMode::TargetSize;
        cfg.target_size_mb = 50.0;

        let (args, computed) = build_nvencc_args(&cfg, None).unwrap();
        assert_eq!(computed, Some(3303));
        assert!(args.windows(2).any(|w| w == ["--vbr", "3303"]));
        assert!(args.windows(2).any(|w| w == ["--multipass", "2pass-full"]));
        assert!(!args.contains(&"--qvbr".to_string()));
    }

    #[test]
    fn test_target_size_rejects_budget_smaller_than_audio_stream() {
        let err = compute_target_video_bitrate_kbps(5.0, 600.0, 192.0).unwrap_err();
        assert!(err.contains("too small"));
    }

    #[test]
    fn test_1x_native_rtx_vsr_passthrough_quality4_and_streaming_ultra() {
        let mut cfg = sample_base_config();
        cfg.vsr_enabled = true;
        cfg.vsr_mode = VsrMode::Quality4;
        cfg.upscale_1440p = false;

        let (args_q4, _) = build_nvencc_args(&cfg, None).unwrap();
        assert!(args_q4
            .windows(2)
            .any(|w| w == ["--vpp-resize", "algo=ngx-vsr,vsr-quality=4"]));
        assert!(args_q4.windows(2).any(|w| w == ["--output-res", "1920x1080"]));

        cfg.vsr_mode = VsrMode::StreamingUltra;
        cfg.vsr_strength = 0.75;
        let (args_ultra, _) = build_nvencc_args(&cfg, None).unwrap();
        assert!(args_ultra
            .windows(2)
            .any(|w| w == ["--vpp-resize", "algo=ngx-vsr,vsr-quality=23,vsr-strength=0.75"]));
        assert!(args_ultra
            .windows(2)
            .any(|w| w == ["--output-res", "1920x1080"]));
    }

    #[test]
    fn test_upscale_1440p_overrides_native_output_res_with_aspect_ratio_preservation() {
        let mut cfg = sample_base_config();
        cfg.vsr_enabled = true;
        cfg.vsr_mode = VsrMode::Quality4;
        cfg.upscale_1440p = true;

        let (args, _) = build_nvencc_args(&cfg, None).unwrap();
        assert!(args
            .windows(2)
            .any(|w| w == ["--output-res", "2560x1440,preserve_aspect_ratio=decrease"]));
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
        assert!(args.windows(2).any(|w| w == ["--aq-strength", "8"]));

        let mp_idx = args.iter().position(|a| a == "--vpp-mpdecimate").unwrap();
        let degrain_idx = args.iter().position(|a| a == "--vpp-degrain").unwrap();
        let vsr_idx = args.iter().position(|a| a == "--vpp-resize").unwrap();
        let sharp_idx = args.iter().position(|a| a == "--vpp-detailsharpen").unwrap();
        let fruc_idx = args.iter().position(|a| a == "--vpp-fruc").unwrap();
        let deband_idx = args.iter().position(|a| a == "--vpp-deband").unwrap();

        assert!(mp_idx < fruc_idx);
        assert!(degrain_idx < vsr_idx);
        assert!(vsr_idx < sharp_idx);
        assert!(fruc_idx < deband_idx, "organic grain/deband must run at end of VPP chain");
        assert_eq!(args[deband_idx + 1], "dither=18,rand_each_frame=true");
    }

    #[test]
    fn test_sample_mode_injects_seek_frames_and_omits_audio_copy() {
        let cfg = sample_base_config();
        let (seek, frames, actual_secs) = compute_sample_window(120.0, 24.0, DEFAULT_SAMPLE_FRAMES);
        let (args, _) = build_nvencc_args(
            &cfg,
            Some(SampleSpec {
                seek_secs: seek,
                frames,
            }),
        )
        .unwrap();

        assert!(args.windows(2).any(|w| w == ["--seek", "57.50"]));
        assert!(args.windows(2).any(|w| w == ["--frames", "120"]));
        assert!(!args.contains(&"--audio-copy".to_string()));

        let sample_bytes = 2 * 1_048_576;
        let (vid_mb, aud_mb, total_mb, _) =
            extrapolate_estimated_size(sample_bytes, actual_secs, 120.0, 192.0).unwrap();
        assert!((vid_mb - 48.0).abs() < 1e-6);
        assert!((total_mb - (vid_mb + aud_mb)).abs() < 1e-6);
    }

    #[test]
    fn test_audioless_clip_and_short_clip_sample_clamping() {
        let mut cfg = sample_base_config();
        cfg.has_audio = false;
        cfg.source_audio_kbps = None;
        cfg.rate_mode = RateControlMode::TargetSize;
        cfg.target_size_mb = 10.0;
        cfg.source_duration_secs = Some(20.0);

        let (args, kbps) = build_nvencc_args(&cfg, None).unwrap();
        assert!(!args.contains(&"--audio-copy".to_string()));
        assert_eq!(kbps, Some(4194));

        let (seek, frames, actual_secs) = compute_sample_window(3.0, 30.0, DEFAULT_SAMPLE_FRAMES);
        assert_eq!(seek, 0.0);
        assert_eq!(frames, 120);
        assert!((actual_secs - 3.0).abs() < 1e-6);
    }
}
