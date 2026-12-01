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

export function deriveDefaultOutputPath(
  inputPath: string,
  customOutputDir?: string,
  existingExt?: string,
): string {
  const trimmed = inputPath.trim();
  if (!trimmed) return "";

  const lastSep = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  const fileName = lastSep >= 0 ? trimmed.slice(lastSep + 1) : trimmed;
  const sourceDir = lastSep >= 0 ? trimmed.slice(0, lastSep) : "";

  const lastDot = fileName.lastIndexOf(".");
  const stem = lastDot > 0 ? fileName.slice(0, lastDot) : fileName;
  const ext = existingExt || "mkv";

  const targetDir = (customOutputDir?.trim() || sourceDir).replace(/[\\/]+$/, "");
  if (targetDir) {
    return `${targetDir}\\${stem}_rtx_av1.${ext}`;
  }
  return `${stem}_rtx_av1.${ext}`;
}

export function extractOutputExtension(outputPath: string): string {
  const trimmed = outputPath.trim();
  const lastSep = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  const lastDot = trimmed.lastIndexOf(".");
  if (lastDot > lastSep + 1) {
    return trimmed.slice(lastDot + 1).toLowerCase();
  }
  return "mkv";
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
