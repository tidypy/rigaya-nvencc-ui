use std::path::Path;
use std::sync::OnceLock;

use regex::Regex;
use serde::Deserialize;

use crate::cli_builder::BYTES_PER_MIB;
use crate::models::{EncodeProgressEvent, JobKind, VideoMetadata};

#[derive(Debug, Deserialize)]
struct FfprobeOutput {
    #[serde(default)]
    streams: Vec<FfprobeStream>,
    format: Option<FfprobeFormat>,
}

#[derive(Debug, Deserialize)]
struct FfprobeStream {
    codec_type: Option<String>,
    codec_name: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    pix_fmt: Option<String>,
    color_space: Option<String>,
    avg_frame_rate: Option<String>,
    r_frame_rate: Option<String>,
    duration: Option<String>,
    bit_rate: Option<String>,
    channels: Option<u32>,
    tags: Option<FfprobeTags>,
}

#[derive(Debug, Deserialize)]
struct FfprobeTags {
    #[serde(rename = "BPS")]
    bps: Option<String>,
    #[serde(rename = "BPS-eng")]
    bps_eng: Option<String>,
    #[serde(rename = "DURATION")]
    duration: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FfprobeFormat {
    duration: Option<String>,
    size: Option<String>,
    bit_rate: Option<String>,
}

/// Parses rational framerate strings such as `"24000/1001"` or `"30/1"` into `(fps_f64, display)`.
pub fn parse_rational_fps(raw: &str) -> Option<(f64, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "0/0" {
        return None;
    }
    if let Some((num_s, den_s)) = trimmed.split_once('/') {
        let num: f64 = num_s.trim().parse().ok()?;
        let den: f64 = den_s.trim().parse().ok()?;
        if den <= 0.0 || num <= 0.0 {
            return None;
        }
        let fps = num / den;
        let display = if (fps - fps.round()).abs() < 0.005 {
            format!("{:.0} fps", fps.round())
        } else {
            format!("{fps:.3} fps")
        };
        Some((fps, display))
    } else {
        let fps: f64 = trimmed.parse().ok()?;
        if fps <= 0.0 {
            return None;
        }
        Some((fps, format!("{fps:.3} fps")))
    }
}

fn parse_hms_duration(raw: &str) -> Option<f64> {
    // Parses MKV tag durations like "00:02:15.123000000"
    let parts: Vec<&str> = raw.trim().split(':').collect();
    if parts.len() != 3 {
        return None;
    }
    let hours: f64 = parts[0].parse().ok()?;
    let mins: f64 = parts[1].parse().ok()?;
    let secs: f64 = parts[2].parse().ok()?;
    Some(hours * 3600.0 + mins * 60.0 + secs)
}

fn extract_stream_bps(stream: &FfprobeStream) -> Option<f64> {
    if let Some(br) = stream.bit_rate.as_deref().and_then(|s| s.parse::<f64>().ok()) {
        if br > 0.0 {
            return Some(br);
        }
    }
    if let Some(tags) = &stream.tags {
        for candidate in [&tags.bps, &tags.bps_eng] {
            if let Some(bps) = candidate.as_deref().and_then(|s| s.parse::<f64>().ok()) {
                if bps > 0.0 {
                    return Some(bps);
                }
            }
        }
    }
    None
}

/// Parses `ffprobe -v quiet -print_format json -show_format -show_streams` JSON output
/// into `VideoMetadata`.
pub fn parse_ffprobe_json(
    file_path: &str,
    fallback_file_size_bytes: Option<u64>,
    json_str: &str,
) -> Result<VideoMetadata, String> {
    let parsed: FfprobeOutput = serde_json::from_str(json_str)
        .map_err(|e| format!("Failed to parse ffprobe JSON output: {e}"))?;

    let video_stream = parsed
        .streams
        .iter()
        .find(|s| s.codec_type.as_deref() == Some("video"))
        .ok_or_else(|| "No decodable video stream found in the selected file.".to_string())?;

    let width = video_stream.width.unwrap_or(0);
    let height = video_stream.height.unwrap_or(0);
    if width == 0 || height == 0 {
        return Err("ffprobe reported invalid video dimensions (0x0).".to_string());
    }

    let (fps, fps_display) = video_stream
        .avg_frame_rate
        .as_deref()
        .and_then(parse_rational_fps)
        .or_else(|| video_stream.r_frame_rate.as_deref().and_then(parse_rational_fps))
        .unwrap_or((24.0, "24 fps".to_string()));

    let duration_secs = parsed
        .format
        .as_ref()
        .and_then(|f| f.duration.as_deref())
        .and_then(|d| d.parse::<f64>().ok())
        .or_else(|| {
            video_stream
                .duration
                .as_deref()
                .and_then(|d| d.parse::<f64>().ok())
        })
        .or_else(|| {
            video_stream
                .tags
                .as_ref()
                .and_then(|t| t.duration.as_deref())
                .and_then(parse_hms_duration)
        })
        .unwrap_or(0.0);

    let file_size_bytes = parsed
        .format
        .as_ref()
        .and_then(|f| f.size.as_deref())
        .and_then(|s| s.parse::<u64>().ok())
        .or(fallback_file_size_bytes)
        .unwrap_or(0);

    let file_size_mb = (file_size_bytes as f64) / BYTES_PER_MIB;

    let audio_streams: Vec<&FfprobeStream> = parsed
        .streams
        .iter()
        .filter(|s| s.codec_type.as_deref() == Some("audio"))
        .collect();

    let has_audio = !audio_streams.is_empty();
    let audio_codec = audio_streams
        .first()
        .and_then(|s| s.codec_name.clone())
        .map(|c| c.to_uppercase());

    let mut total_audio_bps = 0.0;
    for a_stream in &audio_streams {
        if let Some(bps) = extract_stream_bps(a_stream) {
            total_audio_bps += bps;
        } else {
            // Conservative channel-aware fallback when MKV/WebM container omits audio stream BPS tags
            let channels = a_stream.channels.unwrap_or(2).max(1);
            total_audio_bps += (channels as f64) * 96_000.0;
        }
    }

    // Also cap fallback audio bitrate against container format bit_rate if available
    if let Some(fmt_bps) = parsed
        .format
        .as_ref()
        .and_then(|f| f.bit_rate.as_deref())
        .and_then(|b| b.parse::<f64>().ok())
    {
        if let Some(vid_bps) = extract_stream_bps(video_stream) {
            if total_audio_bps == 0.0 && has_audio && fmt_bps > vid_bps {
                total_audio_bps = fmt_bps - vid_bps;
            }
        }
    }

    let audio_bitrate_kbps = if has_audio {
        (total_audio_bps / 1_000.0 * 10.0).round() / 10.0
    } else {
        0.0
    };

    let file_name = Path::new(file_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(file_path)
        .to_string();

    Ok(VideoMetadata {
        file_path: file_path.to_string(),
        file_name,
        width,
        height,
        fps,
        fps_display,
        duration_secs,
        video_codec: video_stream
            .codec_name
            .clone()
            .unwrap_or_else(|| "unknown".to_string())
            .to_uppercase(),
        pixel_format: video_stream.pix_fmt.clone(),
        color_space: video_stream.color_space.clone(),
        audio_codec,
        audio_bitrate_kbps,
        has_audio,
        file_size_bytes,
        file_size_mb: (file_size_mb * 100.0).round() / 100.0,
        preview_stream_url: None,
    })
}

/// Splits raw stderr byte chunks on both `\r` and `\n` since NVEncC64 overwrites
/// live progress lines using `\r`.
pub fn split_stderr_lines(chunk: &[u8]) -> Vec<String> {
    let text = String::from_utf8_lossy(chunk);
    text.split(['\r', '\n'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect()
}

fn progress_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:^\[\s*(?P<pct>\d+(?:\.\d+)?)%\s*\]\s*)?(?P<done>\d+)(?:/(?P<total>\d+))?\s*frames[:\s,]+(?P<fps>\d+(?:\.\d+)?)\s*fps(?:,\s*(?P<kbps>\d+(?:\.\d+)?)\s*kb(?:p|/)?s)?(?:.*?(?:remain(?:ing)?)\s+(?P<eta>\d+:\d{2}:\d{2}|\d+:\d{2}))?",
        )
        .expect("valid NVEncC progress regex")
    })
}

fn summary_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^encoded\s+(?P<frames>\d+)\s+frames,\s*(?P<fps>\d+(?:\.\d+)?)\s*fps")
            .expect("valid NVEncC summary regex")
    })
}

/// Parses NVEncC64's concluding summary line (`encoded 60 frames, 184.50 fps, ...`)
/// into `(encoded_frames, avg_fps)`.
pub fn parse_nvencc_summary_line(line: &str) -> Option<(u64, f64)> {
    let caps = summary_regex().captures(line.trim())?;
    let frames: u64 = caps.name("frames")?.as_str().parse().ok()?;
    let fps: f64 = caps.name("fps")?.as_str().parse().ok()?;
    Some((frames, fps))
}

/// Parses a single NVEncC64 stderr status line into `EncodeProgressEvent` if it contains
/// live frame/FPS telemetry.
pub fn parse_nvencc_progress_line(
    line: &str,
    job_kind: JobKind,
    fallback_total_frames: Option<u64>,
) -> Option<EncodeProgressEvent> {
    let caps = progress_regex().captures(line.trim())?;

    let frames_done: u64 = caps.name("done")?.as_str().parse().ok()?;
    let total_frames: Option<u64> = caps
        .name("total")
        .and_then(|m| m.as_str().parse().ok())
        .or(fallback_total_frames);

    let fps: f64 = caps.name("fps")?.as_str().parse().ok()?;
    let bitrate_kbps: Option<f64> = caps.name("kbps").and_then(|m| m.as_str().parse().ok());
    let eta: Option<String> = caps.name("eta").map(|m| m.as_str().to_string());

    let percent = if let Some(pct_m) = caps.name("pct") {
        pct_m.as_str().parse::<f64>().unwrap_or(0.0).clamp(0.0, 100.0)
    } else if let Some(total) = total_frames {
        if total > 0 {
            ((frames_done as f64) / (total as f64) * 100.0).clamp(0.0, 100.0)
        } else {
            0.0
        }
    } else {
        0.0
    };

    Some(EncodeProgressEvent {
        job_kind,
        percent,
        frames_done,
        total_frames,
        fps,
        bitrate_kbps,
        eta,
        stage_label: None,
        raw_line: line.trim().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_ffprobe_json_extracts_streams_and_rational_fps() {
        let sample_json = r#"{
            "streams": [
                {
                    "codec_type": "video",
                    "codec_name": "h264",
                    "width": 1920,
                    "height": 1080,
                    "pix_fmt": "yuv420p",
                    "color_space": "bt709",
                    "avg_frame_rate": "24000/1001",
                    "r_frame_rate": "24000/1001",
                    "bit_rate": "4500000"
                },
                {
                    "codec_type": "audio",
                    "codec_name": "aac",
                    "channels": 2,
                    "bit_rate": "192000"
                }
            ],
            "format": {
                "duration": "125.500000",
                "size": "73400320",
                "bit_rate": "4692000"
            }
        }"#;

        let meta = parse_ffprobe_json("C:\\Movies\\clip.mp4", None, sample_json).unwrap();
        assert_eq!(meta.file_name, "clip.mp4");
        assert_eq!(meta.width, 1920);
        assert_eq!(meta.height, 1080);
        assert!((meta.fps - 23.976).abs() < 0.001);
        assert_eq!(meta.fps_display, "23.976 fps");
        assert!((meta.duration_secs - 125.5).abs() < 1e-6);
        assert_eq!(meta.video_codec, "H264");
        assert_eq!(meta.audio_codec.as_deref(), Some("AAC"));
        assert!((meta.audio_bitrate_kbps - 192.0).abs() < 1e-3);
        assert!(meta.has_audio);
        assert!((meta.file_size_mb - 70.0).abs() < 1e-3);
    }

    #[test]
    fn test_parse_nvencc_progress_variants_and_cr_splitting() {
        let raw = b"[12.4%] 1200/9850 frames: 245.32 fps, 4512 kbps, remain 0:00:35, est out size 123.4MB\r[25.0%] 2462/9850 frames, 261.10 fps, 4490.20 kbps, remaining 0:00:28\r\n";
        let lines = split_stderr_lines(raw);
        assert_eq!(lines.len(), 2);

        let p1 = parse_nvencc_progress_line(&lines[0], JobKind::Encode, None).unwrap();
        assert!((p1.percent - 12.4).abs() < 1e-6);
        assert_eq!(p1.frames_done, 1200);
        assert_eq!(p1.total_frames, Some(9850));
        assert!((p1.fps - 245.32).abs() < 1e-6);
        assert_eq!(p1.bitrate_kbps, Some(4512.0));
        assert_eq!(p1.eta.as_deref(), Some("0:00:35"));

        let p2 = parse_nvencc_progress_line(&lines[1], JobKind::Encode, None).unwrap();
        assert!((p2.percent - 25.0).abs() < 1e-6);
        assert_eq!(p2.frames_done, 2462);
        assert!((p2.fps - 261.10).abs() < 1e-6);
        assert_eq!(p2.eta.as_deref(), Some("0:00:28"));

        // VFR / mpdecimate line without explicit [XX%] uses fallback total frames
        let vfr_line = "600 frames: 188.50 fps, 3210 kbps";
        let p3 = parse_nvencc_progress_line(vfr_line, JobKind::Estimate, Some(1200)).unwrap();
        assert!((p3.percent - 50.0).abs() < 1e-6);
        assert_eq!(p3.frames_done, 600);
        assert!((p3.fps - 188.50).abs() < 1e-6);
    }
}
