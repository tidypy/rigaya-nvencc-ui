export const SUPPORTED_VIDEO_EXTENSIONS = [
  "mp4",
  "mkv",
  "mov",
  "ts",
  "m2ts",
  "webm",
  "m4v",
  "avi",
  "flv",
  "wmv",
];

export function isSupportedVideoPath(filePath: string): boolean {
  const dotIdx = filePath.lastIndexOf(".");
  if (dotIdx === -1) return false;
  const ext = filePath.slice(dotIdx + 1).toLowerCase();
  return SUPPORTED_VIDEO_EXTENSIONS.includes(ext);
}

export function deriveDefaultOutputPath(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (!trimmed) return "";
  const lastSep = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  const lastDot = trimmed.lastIndexOf(".");
  if (lastDot > lastSep) {
    return `${trimmed.slice(0, lastDot)}_rtx_av1.mkv`;
  }
  return `${trimmed}_rtx_av1.mkv`;
}

export function formatDuration(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) {
    return "00:00";
  }
  const whole = Math.floor(totalSeconds);
  const hrs = Math.floor(whole / 3600);
  const mins = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const pad = (n: number) => n.toString().padStart(2, "0");
  if (hrs > 0) {
    return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}

export function formatMb(mb: number): string {
  if (!Number.isFinite(mb) || mb < 0) return "0.00 MB";
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(2)} GB (${mb.toFixed(0)} MB)`;
  }
  return `${mb.toFixed(2)} MB`;
}
