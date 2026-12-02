export type RateControlMode = "target_size" | "qvbr";
export type VsrMode = "quality4" | "streaming_ultra";
export type FrameGenBackend = "ofa_fruc" | "nvvfx_framegen";
export type SharpenFilter = "cas" | "detail_sharpen";
export type JobKind = "encode" | "estimate" | "preview";
export type ResTier = 720 | 1080 | 1440 | 2160;

export interface VideoMetadata {
  filePath: string;
  fileName: string;
  width: number;
  height: number;
  fps: number;
  fpsDisplay: string;
  durationSecs: number;
  videoCodec: string;
  pixelFormat: string | null;
  colorSpace: string | null;
  audioCodec: string | null;
  audioBitrateKbps: number;
  hasAudio: boolean;
  fileSizeBytes: number;
  fileSizeMb: number;
  previewStreamUrl: string | null;
}

export interface EncodeConfig {
  inputPath: string;
  outputPath: string;
  sourceWidth: number | null;
  sourceHeight: number | null;
  sourceDurationSecs: number | null;
  sourceFps: number | null;
  sourceAudioKbps: number | null;
  sourceSizeMb: number | null;
  hasAudio: boolean;
  rateMode: RateControlMode;
  targetSizeMb: number;
  qvbrQuality: number;
  vsrEnabled: boolean;
  vsrMode: VsrMode;
  vsrStrength: number;
  resizeEnabled: boolean;
  targetResTier: ResTier;
  mpdecimateEnabled: boolean;
  frameDoublingEnabled: boolean;
  frameGenBackend: FrameGenBackend;
  degrainEnabled: boolean;
  sharpenEnabled: boolean;
  sharpenFilter: SharpenFilter;
  organicGrainEnabled: boolean;
  grainDitherStrength: number;
}

export interface CliPreviewResponse {
  args: string[];
  commandLine: string;
  computedVideoKbps: number | null;
  outputWidth: number | null;
  outputHeight: number | null;
  twoStageDedup: boolean;
  validationError: string | null;
}

export interface ProjectedKpis {
  avgVideoKbps: number;
  projectedTotalMb: number;
  projectedVideoMb: number;
  projectedAudioMb: number;
  estimatedEtaSecs: number;
  sampleFps: number;
}

export interface SizeEstimateResult {
  kpis: ProjectedKpis;
  sampleSizeBytes: number;
  sampleDurationSecs: number;
  seekMidpointSecs: number;
  sampleFrames: number;
}

export interface PreviewRenderResult {
  seekSecs: number;
  durationSecs: number;
  beforeWidth: number;
  beforeHeight: number;
  beforeFps: number;
  afterWidth: number;
  afterHeight: number;
  afterFps: number;
  afterSizeMb: number;
  afterPath: string;
  kpis: ProjectedKpis;
}

export interface EncodeProgressEvent {
  jobKind: JobKind;
  percent: number;
  framesDone: number;
  totalFrames: number | null;
  fps: number;
  bitrateKbps: number | null;
  eta: string | null;
  stageLabel: string | null;
  rawLine: string;
}

export interface EncodeLogEvent {
  jobKind: JobKind;
  line: string;
}

export interface EncodeFinishedEvent {
  jobKind: JobKind;
  status: "completed" | "cancelled" | "error" | string;
  outputPath: string | null;
  sourceSizeMb: number | null;
  outputSizeMb: number | null;
  compressionRatioPct: number | null;
  elapsedSecs: number | null;
  avgFps: number | null;
  encodedFrames: number | null;
  realtimeSpeedX: number | null;
  appliedUpgrades: string[];
  message: string;
}

export interface SidecarStatus {
  nvenccReady: boolean;
  ffprobeReady: boolean;
  ngxDllPresent: boolean;
  frucDllPresent: boolean;
  searchDirectory: string;
}
