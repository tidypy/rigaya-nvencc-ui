use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

use crate::cli_builder::{
    build_nvencc_args, build_preview_response, compute_sample_window, extrapolate_estimated_size,
     SampleSpec, BYTES_PER_MIB, DEFAULT_SAMPLE_FRAMES,
};
use crate::models::{
    CliPreviewResponse, EncodeConfig, EncodeFinishedEvent, EncodeLogEvent, JobKind,
    RateControlMode, SidecarStatus, SizeEstimateResult, VideoMetadata,
};
use crate::telemetry::{parse_ffprobe_json, parse_nvencc_progress_line, split_stderr_lines};

static NEXT_JOB_ID: AtomicU64 = AtomicU64::new(1);

struct ActiveJob {
    job_id: u64,
    job_kind: JobKind,
    cancelled: Arc<AtomicBool>,
    child: Option<CommandChild>,
}

/// Thread-safe active child process tracker ensuring clean cancellation and
/// zero orphaned `NVEncC64` GPU processes on cancel or window exit.
#[derive(Default, Clone)]
pub struct ProcessManager {
    active: Arc<Mutex<Option<ActiveJob>>>,
}

impl ProcessManager {
    pub fn register(
        &self,
        job_kind: JobKind,
        child: CommandChild,
    ) -> Result<(u64, Arc<AtomicBool>), (CommandChild, String)> {
        let mut guard = match self.active.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };

        if guard.is_some() {
            return Err((
                child,
                "Another NVEncC64 hardware job is already running. Cancel it before starting a new one."
                    .to_string(),
            ));
        }

        let job_id = NEXT_JOB_ID.fetch_add(1, Ordering::SeqCst);
        let cancelled = Arc::new(AtomicBool::new(false));
        *guard = Some(ActiveJob {
            job_id,
            job_kind,
            cancelled: Arc::clone(&cancelled),
            child: Some(child),
        });

        Ok((job_id, cancelled))
    }

    pub fn clear_if_matches(&self, job_id: u64) {
        let mut guard = match self.active.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if guard.as_ref().map(|j| j.job_id) == Some(job_id) {
            *guard = None;
        }
    }

    pub fn cancel_current(&self) -> Result<Option<JobKind>, String> {
        let taken = {
            let mut guard = match self.active.lock() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            guard.take()
        };

        if let Some(mut job) = taken {
            job.cancelled.store(true, Ordering::SeqCst);
            if let Some(child) = job.child.take() {
                child
                    .kill()
                    .map_err(|e| format!("Failed to terminate NVEncC64 process: {e}"))?;
            }
            Ok(Some(job.job_kind))
        } else {
            Ok(None)
        }
    }
}

/// RAII temporary file guard that deletes the estimation sample file on scope exit.
struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.0.exists() {
            let _ = fs::remove_file(&self.0);
        }
    }
}

fn resolve_execution_dirs(app: &AppHandle) -> (Option<PathBuf>, String) {
    let exe_dir = env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let resource_dir = app.path().resource_dir().ok();

    let mut path_entries: Vec<String> = Vec::new();
    if let Some(ref dir) = exe_dir {
        path_entries.push(dir.to_string_lossy().to_string());
    }
    if let Some(ref rdir) = resource_dir {
        let r_str = rdir.to_string_lossy().to_string();
        if !path_entries.contains(&r_str) {
            path_entries.push(r_str);
        }
    }
    if let Ok(existing_path) = env::var("PATH") {
        path_entries.push(existing_path);
    }

    (exe_dir, path_entries.join(";"))
}

fn find_sidecar_file_size(exe_dir: Option<&Path>, stem: &str) -> Option<u64> {
    let dir = exe_dir?;
    let candidates = [
        format!("{stem}.exe"),
        format!("{stem}-x86_64-pc-windows-msvc.exe"),
    ];
    for name in candidates {
        let candidate = dir.join(name);
        if let Ok(meta) = candidate.metadata() {
            return Some(meta.len());
        }
    }
    None
}

fn verify_sidecar_not_stub(exe_dir: Option<&Path>, stem: &str) -> Result<(), String> {
    if let Some(size) = find_sidecar_file_size(exe_dir, stem) {
        if size == 0 {
            return Err(format!(
                "`{stem}` sidecar is currently a 0-byte dev stub. Place the real Windows x64 `{stem}` \
                 executable and companion NVIDIA SDK DLLs into `src-tauri/binaries/` (see `src-tauri/binaries/CHECKLIST.md`) \
                 and restart the app."
            ));
        }
    }
    Ok(())
}

fn paths_refer_to_same_file(a: &str, b: &str) -> bool {
    let pa = Path::new(a.trim());
    let pb = Path::new(b.trim());
    if let (Ok(ca), Ok(cb)) = (fs::canonicalize(pa), fs::canonicalize(pb)) {
        return ca == cb;
    }
    a.trim().eq_ignore_ascii_case(b.trim())
}

#[tauri::command]
pub fn check_sidecars(app: AppHandle) -> SidecarStatus {
    let (exe_dir, _) = resolve_execution_dirs(&app);
    let search_directory = exe_dir
        .as_ref()
        .map(|d| d.to_string_lossy().to_string())
        .unwrap_or_default();

    let nvencc_ready = find_sidecar_file_size(exe_dir.as_deref(), "NVEncC64")
        .map(|len| len > 0)
        .unwrap_or(false);
    let ffprobe_ready = find_sidecar_file_size(exe_dir.as_deref(), "ffprobe")
        .map(|len| len > 0)
        .unwrap_or(false);

    let check_dll = |dll_name: &str| -> bool {
        exe_dir
            .as_ref()
            .map(|d| {
                d.join(dll_name)
                    .metadata()
                    .map(|m| m.len() > 0)
                    .unwrap_or(false)
            })
            .unwrap_or(false)
    };

    SidecarStatus {
        nvencc_ready,
        ffprobe_ready,
        ngx_dll_present: check_dll("NVEncNVSDKNGX.dll"),
        fruc_dll_present: check_dll("NVEncNVOFFRUC.dll"),
        search_directory,
    }
}

#[tauri::command]
pub fn preview_cli(config: EncodeConfig) -> CliPreviewResponse {
    build_preview_response(&config)
}

#[tauri::command]
pub async fn probe_video(app: AppHandle, file_path: String) -> Result<VideoMetadata, String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err("No video file path provided.".to_string());
    }

    let path_obj = Path::new(trimmed);
    if !path_obj.exists() {
        return Err(format!("Selected file does not exist: {trimmed}"));
    }

    let fallback_size = path_obj.metadata().ok().map(|m| m.len());
    let (exe_dir, augmented_path) = resolve_execution_dirs(&app);
    verify_sidecar_not_stub(exe_dir.as_deref(), "ffprobe")?;

    let mut cmd = app
        .shell()
        .sidecar("ffprobe")
        .map_err(|e| format!("Failed to resolve ffprobe sidecar: {e}"))?
        .args([
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            trimmed,
        ])
        .env("PATH", augmented_path);

    if let Some(dir) = exe_dir {
        cmd = cmd.current_dir(dir);
    }

    let output = cmd
        .output()
        .await
        .map_err(|e| format!("Failed to execute ffprobe sidecar: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "ffprobe exited with error (code {:?}): {}",
            output.status.code(),
            stderr.trim()
        ));
    }

    let stdout_json = String::from_utf8_lossy(&output.stdout);
    parse_ffprobe_json(trimmed, fallback_size, &stdout_json)
}

async fn execute_nvencc_pipeline(
    app: &AppHandle,
    manager: &ProcessManager,
    args: Vec<String>,
    job_kind: JobKind,
    expected_total_frames: Option<u64>,
) -> Result<(bool, Vec<String>), String> {
    let (exe_dir, augmented_path) = resolve_execution_dirs(app);
    verify_sidecar_not_stub(exe_dir.as_deref(), "NVEncC64")?;

    let mut sidecar = app
        .shell()
        .sidecar("NVEncC64")
        .map_err(|e| format!("Failed to resolve NVEncC64 sidecar: {e}"))?
        .args(&args)
        .env("PATH", augmented_path);

    if let Some(dir) = exe_dir {
        sidecar = sidecar.current_dir(dir);
    }

    let (mut rx, child) = sidecar
        .spawn()
        .map_err(|e| format!("Failed to launch NVEncC64 sidecar: {e}"))?;

    let (job_id, cancelled_flag) = match manager.register(job_kind, child) {
        Ok(pair) => pair,
        Err((orphan, msg)) => {
            let _ = orphan.kill();
            return Err(msg);
        }
    };

    let mut recent_logs: Vec<String> = Vec::with_capacity(24);
    let mut exit_code: Option<i32> = None;
    let mut stream_error: Option<String> = None;

    while let Some(event) = rx.recv().await {
        match event {
            CommandEvent::Stderr(bytes) | CommandEvent::Stdout(bytes) => {
                for line in split_stderr_lines(&bytes) {
                    if let Some(progress) =
                        parse_nvencc_progress_line(&line, job_kind, expected_total_frames)
                    {
                        let _ = app.emit("encode-progress", &progress);
                    } else {
                        let _ = app.emit(
                            "encode-log",
                            &EncodeLogEvent {
                                job_kind,
                                line: line.clone(),
                            },
                        );
                        if recent_logs.len() >= 20 {
                            recent_logs.remove(0);
                        }
                        recent_logs.push(line);
                    }
                }
            }
            CommandEvent::Error(err) => {
                stream_error = Some(err);
            }
            CommandEvent::Terminated(payload) => {
                exit_code = payload.code;
                break;
            }
            _ => {}
        }
    }

    manager.clear_if_matches(job_id);

    if cancelled_flag.load(Ordering::SeqCst) {
        return Ok((true, recent_logs));
    }

    if let Some(err) = stream_error {
        return Err(format!("NVEncC64 process stream error: {err}"));
    }

    match exit_code {
        Some(0) => Ok((false, recent_logs)),
        other => {
            let tail = if recent_logs.is_empty() {
                "No stderr details captured.".to_string()
            } else {
                recent_logs
                    .iter()
                    .rev()
                    .take(5)
                    .cloned()
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<Vec<_>>()
                    .join(" | ")
            };
            Err(format!("NVEncC64 exited with code {other:?}: {tail}"))
        }
    }
}

#[tauri::command]
pub async fn estimate_size(
    app: AppHandle,
    state: State<'_, ProcessManager>,
    config: EncodeConfig,
) -> Result<SizeEstimateResult, String> {
    let duration = config.source_duration_secs.unwrap_or(0.0);
    if duration <= 0.0 {
        return Err("Probe a valid video clip before running size estimation.".to_string());
    }
    let source_fps = config.source_fps.unwrap_or(24.0);
    let (seek_secs, sample_frames, actual_sample_secs) =
        compute_sample_window(duration, source_fps, DEFAULT_SAMPLE_FRAMES);

    let unique_id = NEXT_JOB_ID.fetch_add(1, Ordering::SeqCst);
    let temp_path = env::temp_dir().join(format!(
        "rigaya_nvencc_sample_{}_{}.mkv",
        std::process::id(),
        unique_id
    ));
    let _temp_guard = TempFileGuard(temp_path.clone());

    let mut sample_cfg = config.clone();
    sample_cfg.rate_mode = RateControlMode::Qvbr;
    sample_cfg.output_path = temp_path.to_string_lossy().to_string();

    let (args, _) = build_nvencc_args(
        &sample_cfg,
        Some(SampleSpec {
            seek_secs,
            frames: sample_frames,
        }),
    )?;

    let expected_out_frames = if sample_cfg.frame_doubling_enabled {
        Some((sample_frames as u64) * 2)
    } else {
        Some(sample_frames as u64)
    };

    let manager = state.inner().clone();
    let (was_cancelled, _) =
        execute_nvencc_pipeline(&app, &manager, args, JobKind::Estimate, expected_out_frames)
            .await?;

    if was_cancelled {
        let _ = app.emit(
            "encode-finished",
            &EncodeFinishedEvent {
                job_kind: JobKind::Estimate,
                status: "cancelled".to_string(),
                output_path: None,
                output_size_mb: None,
                message: "Size estimation sample cancelled.".to_string(),
            },
        );
        return Err("Size estimation cancelled by user.".to_string());
    }

    let sample_size_bytes = temp_path
        .metadata()
        .map_err(|e| format!("Failed to read temporary sample output size: {e}"))?
        .len();

    if sample_size_bytes == 0 {
        return Err("Temporary sample encode produced a 0-byte file.".to_string());
    }

    let audio_kbps = if config.has_audio {
        config.source_audio_kbps.unwrap_or(0.0)
    } else {
        0.0
    };

    let (vid_mb, aud_mb, total_mb, est_kbps) = extrapolate_estimated_size(
        sample_size_bytes,
        actual_sample_secs,
        duration,
        audio_kbps,
    )?;

    let result = SizeEstimateResult {
        projected_total_mb: (total_mb * 100.0).round() / 100.0,
        projected_video_mb: (vid_mb * 100.0).round() / 100.0,
        projected_audio_mb: (aud_mb * 100.0).round() / 100.0,
        sample_size_bytes,
        sample_duration_secs: (actual_sample_secs * 100.0).round() / 100.0,
        seek_midpoint_secs: (seek_secs * 100.0).round() / 100.0,
        sample_frames,
        estimated_video_kbps: (est_kbps * 10.0).round() / 10.0,
    };

    let _ = app.emit(
        "encode-finished",
        &EncodeFinishedEvent {
            job_kind: JobKind::Estimate,
            status: "completed".to_string(),
            output_path: None,
            output_size_mb: Some(result.projected_total_mb),
            message: format!("Estimated output size: {:.2} MB", result.projected_total_mb),
        },
    );

    Ok(result)
}

#[tauri::command]
pub async fn run_encode(
    app: AppHandle,
    state: State<'_, ProcessManager>,
    config: EncodeConfig,
) -> Result<EncodeFinishedEvent, String> {
    if paths_refer_to_same_file(&config.input_path, &config.output_path) {
        return Err(
            "Output file path must be different from the input source file path.".to_string(),
        );
    }

    let (args, _) = build_nvencc_args(&config, None)?;

    let expected_total_frames = match (config.source_duration_secs, config.source_fps) {
        (Some(d), Some(fps)) if d > 0.0 && fps > 0.0 => {
            let base = (d * fps).round() as u64;
            if config.frame_doubling_enabled {
                Some(base * 2)
            } else {
                Some(base)
            }
        }
        _ => None,
    };

    let manager = state.inner().clone();
    match execute_nvencc_pipeline(&app, &manager, args, JobKind::Encode, expected_total_frames)
        .await
    {
        Ok((true, _)) => {
            // Remove incomplete output file on user cancellation
            let out_path = Path::new(config.output_path.trim());
            if out_path.exists() {
                let _ = fs::remove_file(out_path);
            }
            let finished = EncodeFinishedEvent {
                job_kind: JobKind::Encode,
                status: "cancelled".to_string(),
                output_path: None,
                output_size_mb: None,
                message: "Hardware encode cancelled; GPU resources released.".to_string(),
            };
            let _ = app.emit("encode-finished", &finished);
            Ok(finished)
        }
        Ok((false, _)) => {
            let out_path = Path::new(config.output_path.trim());
            let out_mb = out_path
                .metadata()
                .ok()
                .map(|m| ((m.len() as f64) / BYTES_PER_MIB * 100.0).round() / 100.0);

            let finished = EncodeFinishedEvent {
                job_kind: JobKind::Encode,
                status: "completed".to_string(),
                output_path: Some(config.output_path.clone()),
                output_size_mb: out_mb,
                message: match out_mb {
                    Some(mb) => format!("Hardware render complete ({mb:.2} MB)."),
                    None => "Hardware render complete.".to_string(),
                },
            };
            let _ = app.emit("encode-finished", &finished);
            Ok(finished)
        }
        Err(err) => {
            let finished = EncodeFinishedEvent {
                job_kind: JobKind::Encode,
                status: "error".to_string(),
                output_path: None,
                output_size_mb: None,
                message: err.clone(),
            };
            let _ = app.emit("encode-finished", &finished);
            Err(err)
        }
    }
}

#[tauri::command]
pub fn cancel_encode(state: State<'_, ProcessManager>) -> Result<bool, String> {
    let cancelled_kind = state.cancel_current()?;
    Ok(cancelled_kind.is_some())
}
