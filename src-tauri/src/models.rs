use serde::{Deserialize, Serialize};

/// Probed source media metadata returned by `probe_video` via ffprobe.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VideoMetadata {
    pub file_path: String,
    pub file_name: String,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub fps_display: String,
    pub duration_secs: f64,
    pub video_codec: String,
    pub pixel_format: Option<String>,
    pub color_space: Option<String>,
    pub audio_codec: Option<String>,
    pub audio_bitrate_kbps: f64,
    pub has_audio: bool,
    pub file_size_bytes: u64,
    pub file_size_mb: f64,
    pub preview_stream_url: Option<String>,
}

/// Rate control strategy selected in the UI.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RateControlMode {
    /// Mode A: Exact Target File Size (MB) -> `--vbr <kbps> --multipass 2pass-full`
    TargetSize,
    /// Mode B: Constant Quality -> `--qvbr <quality>` (default 48)
    Qvbr,
}

/// NVIDIA RTX Video Super Resolution (`ngx-vsr`) operating mode.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum VsrMode {
    /// Standard RTX VSR Quality 4 (`vsr-quality=4`)
    Quality4,
    /// VFX SDK 1.3 Streaming Ultra (`vsr-quality=23,vsr-strength=<0.0..1.0>`)
    StreamingUltra,
}

/// 2x Hardware frame interpolation engine.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FrameGenBackend {
    /// Dedicated Optical Flow Accelerator ASIC (`--vpp-fruc double`)
    OfaFruc,
    /// NVIDIA VFX SDK 1.3 AI Frame Generation (`--vpp-nvvfx-framegen multiplier=2,autoshotchange=true`)
    NvvfxFramegen,
}

/// Perceptual sharpening filter.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SharpenFilter {
    /// Contrast Adaptive Sharpening (`--vpp-cas`)
    Cas,
    /// Fine texture detail sharpening (`--vpp-detailsharpen`)
    DetailSharpen,
}

/// Full hardware pipeline configuration sent from the React UI to Rust.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EncodeConfig {
    pub input_path: String,
    pub output_path: String,

    /// Optional probed source metadata for 1x native VSR passthrough, aspect-locked resize & KPIs
    pub source_width: Option<u32>,
    pub source_height: Option<u32>,
    pub source_duration_secs: Option<f64>,
    pub source_fps: Option<f64>,
    pub source_audio_kbps: Option<f64>,
    pub source_size_mb: Option<f64>,
    pub has_audio: bool,

    /// Rate control
    pub rate_mode: RateControlMode,
    pub target_size_mb: f64,
    pub qvbr_quality: f64,

    /// Enhancement toggles (NVEncC v9.43+)
    pub vsr_enabled: bool,
    pub vsr_mode: VsrMode,
    pub vsr_strength: f64,

    /// Resolution resize: false = 1x Native Improve & Passthrough (default),
    /// true = resize to `target_res_tier` (720, 1080, 1440, 2160) with aspect-locked even dimensions
    pub resize_enabled: bool,
    pub target_res_tier: u32,

    pub mpdecimate_enabled: bool,

    pub frame_doubling_enabled: bool,
    pub frame_gen_backend: FrameGenBackend,

    /// Split texture / noise / grain controls
    pub degrain_enabled: bool,
    pub sharpen_enabled: bool,
    pub sharpen_filter: SharpenFilter,
    pub organic_grain_enabled: bool,
    pub grain_dither_strength: u8,
}

/// CLI preview response returned to the UI so the frontend always displays
/// the exact Rust-assembled NVEncC64 command string, computed video bitrate, and output dimensions.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CliPreviewResponse {
    pub args: Vec<String>,
    pub command_line: String,
    pub computed_video_kbps: Option<u32>,
    pub output_width: Option<u32>,
    pub output_height: Option<u32>,
    pub two_stage_dedup: bool,
    pub validation_error: Option<String>,
}

/// Unified pre-render KPI projections produced by both `estimate_size` and `render_preview`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectedKpis {
    pub avg_video_kbps: f64,
    pub projected_total_mb: f64,
    pub projected_video_mb: f64,
    pub projected_audio_mb: f64,
    pub estimated_eta_secs: f64,
    pub sample_fps: f64,
}

/// Result of running the 5-second mid-clip Constant Quality size estimator.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SizeEstimateResult {
    pub kpis: ProjectedKpis,
    pub sample_size_bytes: u64,
    pub sample_duration_secs: f64,
    pub seek_midpoint_secs: f64,
    pub sample_frames: u32,
}

/// Metadata returned when a 5–10s Before/After comparison preview render completes.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PreviewRenderResult {
    pub seek_secs: f64,
    pub duration_secs: f64,
    pub before_width: u32,
    pub before_height: u32,
    pub before_fps: f64,
    pub after_width: u32,
    pub after_height: u32,
    pub after_fps: f64,
    pub after_size_mb: f64,
    pub after_path: String,
    pub kpis: ProjectedKpis,
}

/// Kind of active NVEncC64 job for UI telemetry routing.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum JobKind {
    Encode,
    Estimate,
    Preview,
}

/// Live stderr telemetry emitted on `"encode-progress"`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EncodeProgressEvent {
    pub job_kind: JobKind,
    pub percent: f64,
    pub frames_done: u64,
    pub total_frames: Option<u64>,
    pub fps: f64,
    pub bitrate_kbps: Option<f64>,
    pub eta: Option<String>,
    pub stage_label: Option<String>,
    pub raw_line: String,
}

/// Diagnostic log line emitted on `"encode-log"`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EncodeLogEvent {
    pub job_kind: JobKind,
    pub line: String,
}

/// Completion notification and post-render KPI summary emitted on `"encode-finished"`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EncodeFinishedEvent {
    pub job_kind: JobKind,
    pub status: String,
    pub output_path: Option<String>,
    pub source_size_mb: Option<f64>,
    pub output_size_mb: Option<f64>,
    pub compression_ratio_pct: Option<f64>,
    pub elapsed_secs: Option<f64>,
    pub avg_fps: Option<f64>,
    pub encoded_frames: Option<u64>,
    pub realtime_speed_x: Option<f64>,
    pub applied_upgrades: Vec<String>,
    pub message: String,
}

/// Binary readiness report so the UI can surface missing sidecar/DLL status proactively.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SidecarStatus {
    pub nvencc_ready: bool,
    pub ffprobe_ready: bool,
    pub ngx_dll_present: bool,
    pub fruc_dll_present: bool,
    pub search_directory: String,
}
