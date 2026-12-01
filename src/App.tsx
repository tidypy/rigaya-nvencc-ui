import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Cpu,
  FileVideo,
  Film,
  FolderOpen,
  Gauge,
  HardDrive,
  Layers,
  Loader2,
  Moon,
  Palette,
  Play,
  RefreshCw,
  Scissors,
  Sparkles,
  Square,
  Sun,
  Terminal,
  Wand2,
  Zap,
} from "lucide-react";
import {
  deriveDefaultOutputPath,
  formatDuration,
  formatMb,
  isSupportedVideoPath,
  SUPPORTED_VIDEO_EXTENSIONS,
} from "./lib/format";
import {
  applyThemeToDom,
  getInitialTheme,
  THEMES,
  type ThemeId,
} from "./lib/themes";
import type {
  CliPreviewResponse,
  EncodeConfig,
  EncodeFinishedEvent,
  EncodeLogEvent,
  EncodeProgressEvent,
  FrameGenBackend,
  JobKind,
  RateControlMode,
  SharpenFilter,
  SidecarStatus,
  SizeEstimateResult,
  VideoMetadata,
  VsrMode,
} from "./types";

const KILOBITS_PER_MIB = 8_388.608;

export default function App() {
  // Theme state (persisted in localStorage, supports Dark/Light quick toggle + 5 presets)
  const [themeId, setThemeId] = useState<ThemeId>(() => getInitialTheme());
  const [lastDarkTheme, setLastDarkTheme] = useState<ThemeId>("rtx-dark");
  const [lastLightTheme, setLastLightTheme] = useState<ThemeId>("daylight-light");
  const [themeMenuOpen, setThemeMenuOpen] = useState<boolean>(false);

  const activeTheme = useMemo(
    () => THEMES.find((t) => t.id === themeId) ?? THEMES[0],
    [themeId],
  );

  useEffect(() => {
    applyThemeToDom(themeId);
    const def = THEMES.find((t) => t.id === themeId);
    if (def?.scheme === "dark") {
      setLastDarkTheme(def.id);
    } else if (def?.scheme === "light") {
      setLastLightTheme(def.id);
    }
  }, [themeId]);

  const handleToggleColorScheme = () => {
    if (activeTheme.scheme === "dark") {
      setThemeId(lastLightTheme);
    } else {
      setThemeId(lastDarkTheme);
    }
  };

  // Media intake & metadata state
  const [metadata, setMetadata] = useState<VideoMetadata | null>(null);
  const [inputPath, setInputPath] = useState<string>("");
  const [outputPath, setOutputPath] = useState<string>("");
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [isProbing, setIsProbing] = useState<boolean>(false);

  // Enhancement checkboxes (mapped to NVEncC v9.43+ flags)
  const [vsrEnabled, setVsrEnabled] = useState<boolean>(true);
  const [vsrMode, setVsrMode] = useState<VsrMode>("quality4");
  const [vsrStrength, setVsrStrength] = useState<number>(0.85);
  const [upscale1440p, setUpscale1440p] = useState<boolean>(false);
  const [mpdecimateEnabled, setMpdecimateEnabled] = useState<boolean>(false);
  const [frameDoublingEnabled, setFrameDoublingEnabled] = useState<boolean>(false);
  const [frameGenBackend, setFrameGenBackend] = useState<FrameGenBackend>("ofa_fruc");
  const [texturizeEnabled, setTexturizeEnabled] = useState<boolean>(false);
  const [sharpenFilter, setSharpenFilter] = useState<SharpenFilter>("cas");

  // Rate control & estimator state
  const [rateMode, setRateMode] = useState<RateControlMode>("qvbr");
  const [targetSizeMb, setTargetSizeMb] = useState<number>(50);
  const [qvbrQuality, setQvbrQuality] = useState<number>(48);
  const [estimateResult, setEstimateResult] = useState<SizeEstimateResult | null>(null);

  // CLI preview & UI collapsible drawers
  const [cliPreview, setCliPreview] = useState<CliPreviewResponse>({
    args: [],
    commandLine: "",
    computedVideoKbps: null,
    validationError: null,
  });
  const [cliExpanded, setCliExpanded] = useState<boolean>(true);
  const [copiedCli, setCopiedCli] = useState<boolean>(false);
  const [logsExpanded, setLogsExpanded] = useState<boolean>(false);

  // Active execution & live telemetry state
  const [activeJob, setActiveJob] = useState<JobKind | null>(null);
  const [progress, setProgress] = useState<EncodeProgressEvent | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [statusBanner, setStatusBanner] = useState<{
    tone: "success" | "error" | "info";
    text: string;
  } | null>(null);
  const [sidecarStatus, setSidecarStatus] = useState<SidecarStatus | null>(null);

  const logEndRef = useRef<HTMLDivElement | null>(null);
  const themeDropdownRef = useRef<HTMLDivElement | null>(null);

  // Close theme menu on outside click
  useEffect(() => {
    if (!themeMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        themeDropdownRef.current &&
        !themeDropdownRef.current.contains(e.target as Node)
      ) {
        setThemeMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [themeMenuOpen]);

  const encodeConfig: EncodeConfig = useMemo(
    () => ({
      inputPath,
      outputPath,
      sourceWidth: metadata?.width ?? null,
      sourceHeight: metadata?.height ?? null,
      sourceDurationSecs: metadata?.durationSecs ?? null,
      sourceFps: metadata?.fps ?? null,
      sourceAudioKbps: metadata?.audioBitrateKbps ?? null,
      hasAudio: metadata?.hasAudio ?? true,
      rateMode,
      targetSizeMb,
      qvbrQuality,
      vsrEnabled,
      vsrMode,
      vsrStrength,
      upscale1440p,
      mpdecimateEnabled,
      frameDoublingEnabled,
      frameGenBackend,
      texturizeEnabled,
      sharpenFilter,
    }),
    [
      inputPath,
      outputPath,
      metadata,
      rateMode,
      targetSizeMb,
      qvbrQuality,
      vsrEnabled,
      vsrMode,
      vsrStrength,
      upscale1440p,
      mpdecimateEnabled,
      frameDoublingEnabled,
      frameGenBackend,
      texturizeEnabled,
      sharpenFilter,
    ],
  );

  // Clear stale size estimate whenever filters, resolution, clip, or QVBR value change
  useEffect(() => {
    setEstimateResult(null);
  }, [
    inputPath,
    qvbrQuality,
    vsrEnabled,
    vsrMode,
    vsrStrength,
    upscale1440p,
    mpdecimateEnabled,
    frameDoublingEnabled,
    frameGenBackend,
    texturizeEnabled,
    sharpenFilter,
  ]);

  const refreshSidecarStatus = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const status = await invoke<SidecarStatus>("check_sidecars");
      setSidecarStatus(status);
    } catch {
      // Ignore outside Tauri runtime
    }
  }, []);

  useEffect(() => {
    void refreshSidecarStatus();
  }, [refreshSidecarStatus]);

  // Real-time CLI Command Preview synchronized with Rust's pure builder
  useEffect(() => {
    let cancelled = false;
    async function syncPreview() {
      if (!isTauri()) {
        setCliPreview({
          args: [],
          commandLine:
            'NVEncC64.exe --avhw -i "<input.mp4>" --codec av1 --output-depth 10 --preset p7 --qvbr 48 --colormatrix auto --colorprim auto --transfer auto --colorrange auto --vpp-resize algo=ngx-vsr,vsr-quality=4 --audio-copy -o "<output_av1.mkv>"',
          computedVideoKbps: null,
          validationError: null,
        });
        return;
      }
      try {
        const res = await invoke<CliPreviewResponse>("preview_cli", {
          config: encodeConfig,
        });
        if (!cancelled) {
          setCliPreview(res);
        }
      } catch (err) {
        if (!cancelled) {
          setCliPreview({
            args: [],
            commandLine: "",
            computedVideoKbps: null,
            validationError: String(err),
          });
        }
      }
    }
    void syncPreview();
    return () => {
      cancelled = true;
    };
  }, [encodeConfig]);

  // Load and probe a selected or dropped video file
  const loadVideoFile = useCallback(async (selectedPath: string) => {
    const clean = selectedPath.trim();
    if (!clean) return;

    setInputPath(clean);
    setOutputPath(deriveDefaultOutputPath(clean));
    setStatusBanner(null);
    setEstimateResult(null);
    setProgress(null);

    if (!isTauri()) return;

    setIsProbing(true);
    try {
      const info = await invoke<VideoMetadata>("probe_video", {
        filePath: clean,
      });
      setMetadata(info);
      if (info.fileSizeMb > 0) {
        const defaultTarget = Math.max(5, Math.round(info.fileSizeMb * 0.5 * 10) / 10);
        setTargetSizeMb(defaultTarget);
      }
    } catch (err) {
      setMetadata(null);
      setStatusBanner({
        tone: "error",
        text: String(err),
      });
    } finally {
      setIsProbing(false);
    }
  }, []);

  // Subscribe to Tauri native OS drag-and-drop & live NVEncC64 telemetry events
  useEffect(() => {
    if (!isTauri()) return;

    let disposed = false;
    let unlistenDrop: (() => void) | undefined;
    let unlistenProgress: (() => void) | undefined;
    let unlistenLog: (() => void) | undefined;
    let unlistenFinished: (() => void) | undefined;

    async function registerListeners() {
      const dropFn = await getCurrentWebviewWindow().onDragDropEvent((event) => {
        const payload = event.payload;
        if (payload.type === "enter" || payload.type === "over") {
          setIsDragging(true);
        } else if (payload.type === "leave") {
          setIsDragging(false);
        } else if (payload.type === "drop") {
          setIsDragging(false);
          const firstVideo = payload.paths.find(isSupportedVideoPath) ?? payload.paths[0];
          if (firstVideo) {
            void loadVideoFile(firstVideo);
          }
        }
      });
      if (disposed) {
        dropFn();
        return;
      }
      unlistenDrop = dropFn;

      const progressFn = await listen<EncodeProgressEvent>("encode-progress", (event) => {
        setProgress(event.payload);
      });
      if (disposed) {
        progressFn();
        return;
      }
      unlistenProgress = progressFn;

      const logFn = await listen<EncodeLogEvent>("encode-log", (event) => {
        setLogs((prev) => {
          const next = [...prev, event.payload.line];
          return next.length > 80 ? next.slice(next.length - 80) : next;
        });
      });
      if (disposed) {
        logFn();
        return;
      }
      unlistenLog = logFn;

      const finishedFn = await listen<EncodeFinishedEvent>("encode-finished", (event) => {
        const fin = event.payload;
        if (fin.status === "cancelled") {
          setStatusBanner({ tone: "info", text: fin.message });
        } else if (fin.status === "completed" && fin.jobKind === "encode") {
          setStatusBanner({ tone: "success", text: fin.message });
        }
      });
      if (disposed) {
        finishedFn();
        return;
      }
      unlistenFinished = finishedFn;
    }

    void registerListeners();

    return () => {
      disposed = true;
      if (unlistenDrop) unlistenDrop();
      if (unlistenProgress) unlistenProgress();
      if (unlistenLog) unlistenLog();
      if (unlistenFinished) unlistenFinished();
    };
  }, [loadVideoFile]);

  useEffect(() => {
    if (logsExpanded && logEndRef.current) {
      logEndRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [logs, logsExpanded]);

  const handleBrowseInput = async () => {
    if (!isTauri() || activeJob) return;
    const selected = await open({
      multiple: false,
      title: "Select Source Video Clip",
      filters: [
        {
          name: "Video Media",
          extensions: SUPPORTED_VIDEO_EXTENSIONS,
        },
      ],
    });
    if (typeof selected === "string" && selected) {
      await loadVideoFile(selected);
    }
  };

  const handleBrowseOutput = async () => {
    if (!isTauri() || activeJob) return;
    const chosen = await save({
      title: "Choose Encoded Output Path",
      defaultPath: outputPath || "output_rtx_av1.mkv",
      filters: [
        { name: "Matroska Video (.mkv)", extensions: ["mkv"] },
        { name: "MPEG-4 Video (.mp4)", extensions: ["mp4"] },
      ],
    });
    if (chosen) {
      setOutputPath(chosen);
    }
  };

  const handleCopyCli = async () => {
    if (!cliPreview.commandLine) return;
    try {
      await navigator.clipboard.writeText(cliPreview.commandLine);
      setCopiedCli(true);
      setTimeout(() => setCopiedCli(false), 1800);
    } catch {
      // Clipboard fallback ignored
    }
  };

  const handleEstimateSize = async () => {
    if (!isTauri() || activeJob) return;
    if (!inputPath || !metadata) {
      setStatusBanner({
        tone: "error",
        text: "Drop or select a valid source video clip before estimating output size.",
      });
      return;
    }

    setStatusBanner(null);
    setLogs([]);
    setProgress(null);
    setActiveJob("estimate");

    try {
      const result = await invoke<SizeEstimateResult>("estimate_size", {
        config: encodeConfig,
      });
      setEstimateResult(result);
      setStatusBanner({
        tone: "success",
        text: `5s mid-clip hardware sample complete — projected output size: ${result.projectedTotalMb.toFixed(2)} MB.`,
      });
    } catch (err) {
      const msg = String(err);
      if (!msg.toLowerCase().includes("cancelled")) {
        setStatusBanner({ tone: "error", text: msg });
      }
    } finally {
      setActiveJob(null);
    }
  };

  const handleStartEncode = async () => {
    if (!isTauri() || activeJob) return;
    if (!inputPath.trim() || !outputPath.trim()) {
      setStatusBanner({
        tone: "error",
        text: "Select both an input video file and an output destination path.",
      });
      return;
    }
    if (cliPreview.validationError) {
      setStatusBanner({
        tone: "error",
        text: cliPreview.validationError,
      });
      return;
    }

    setStatusBanner(null);
    setLogs([]);
    setProgress(null);
    setActiveJob("encode");

    try {
      await invoke<EncodeFinishedEvent>("run_encode", {
        config: encodeConfig,
      });
    } catch (err) {
      const msg = String(err);
      if (!msg.toLowerCase().includes("cancelled")) {
        setStatusBanner({ tone: "error", text: msg });
      }
    } finally {
      setActiveJob(null);
    }
  };

  const handleCancelJob = async () => {
    if (!isTauri() || !activeJob) return;
    try {
      await invoke<boolean>("cancel_encode");
    } catch (err) {
      setStatusBanner({ tone: "error", text: String(err) });
    }
  };

  // Computed audio budget helper for Mode A display
  const audioBudgetMb = useMemo(() => {
    if (!metadata || !metadata.hasAudio || metadata.durationSecs <= 0) return 0;
    return (metadata.audioBitrateKbps * metadata.durationSecs) / KILOBITS_PER_MIB;
  }, [metadata]);

  const outputFpsPreview = useMemo(() => {
    if (!metadata) return null;
    const out = frameDoublingEnabled ? metadata.fps * 2 : metadata.fps;
    return Math.abs(out - Math.round(out)) < 0.01 ? `${Math.round(out)} fps` : `${out.toFixed(3)} fps`;
  }, [metadata, frameDoublingEnabled]);

  const isBusy = activeJob !== null;
  const canStartEncode =
    Boolean(inputPath.trim()) &&
    Boolean(outputPath.trim()) &&
    !isBusy &&
    !isProbing &&
    !cliPreview.validationError;

  const isLight = activeTheme.scheme === "light";

  return (
    <div className="min-h-screen theme-app flex flex-col relative">
      {/* Full-window native OS Drag-and-Drop overlay */}
      {isDragging && (
        <div className="fixed inset-0 z-50 backdrop-blur-sm border-2 border-dashed theme-accent-box m-3 rounded-2xl flex flex-col items-center justify-center pointer-events-none">
          <div className="w-16 h-16 rounded-2xl border theme-accent-pill flex items-center justify-center mb-4">
            <FileVideo className="w-8 h-8 theme-accent-icon" />
          </div>
          <p className="text-lg font-semibold theme-accent-text">
            Drop Video Clip into Hardware Pipeline
          </p>
          <p className="text-xs theme-text-secondary mt-1">
            Supports .mp4, .mkv, .mov, .ts, .webm — instantly inspected via ffprobe
          </p>
        </div>
      )}

      {/* Top Header Bar */}
      <header className="border-b theme-header backdrop-blur px-5 py-3 flex flex-wrap items-center justify-between gap-3 sticky top-0 z-30">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl border theme-accent-pill flex items-center justify-center shadow-xs">
            <Cpu className="w-5 h-5 theme-accent-icon" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-sm font-bold tracking-tight theme-text-primary">
                rigaya-nvencc-ui
              </h1>
              <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded border theme-accent-pill">
                NVEncC v9.43+ VRAM Pipeline
              </span>
            </div>
            <p className="text-[11px] theme-text-secondary">
              Zero-Copy NVDEC &rarr; CUDA / RTX NGX VSR / OFA VPP &rarr; 10-Bit AV1 NVENC
            </p>
          </div>
        </div>

        {/* Right Header Controls: Sidecar Pills + Light/Dark Toggle + Theme Picker */}
        <div className="flex items-center gap-2 flex-wrap">
          {sidecarStatus && (
            <div
              className="flex items-center gap-1.5 flex-wrap mr-1"
              title={`Sidecar runtime path: ${sidecarStatus.searchDirectory}`}
            >
              <StatusPill label="NVEncC64" ok={sidecarStatus.nvenccReady} />
              <StatusPill label="ffprobe" ok={sidecarStatus.ffprobeReady} />
              <StatusPill label="NGX SDK" ok={sidecarStatus.ngxDllPresent} />
              <StatusPill label="OFA FRUC" ok={sidecarStatus.frucDllPresent} />
              <button
                type="button"
                onClick={() => void refreshSidecarStatus()}
                className="p-1.5 rounded-lg border theme-control transition-colors cursor-pointer"
                title="Re-scan sidecar binaries & companion DLLs"
              >
                <RefreshCw className="w-3.5 h-3.5 theme-text-secondary" />
              </button>
            </div>
          )}

          {/* Quick Light / Dark Mode Switch */}
          <button
            type="button"
            onClick={handleToggleColorScheme}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border theme-control transition-colors cursor-pointer"
            title={isLight ? "Switch to Dark Mode" : "Switch to Light Mode"}
          >
            {isLight ? (
              <>
                <Moon className="w-3.5 h-3.5 theme-accent-icon" />
                <span>Dark</span>
              </>
            ) : (
              <>
                <Sun className="w-3.5 h-3.5 theme-accent-icon" />
                <span>Light</span>
              </>
            )}
          </button>

          {/* Multi-Theme Studio Palette Selector */}
          <div className="relative" ref={themeDropdownRef}>
            <button
              type="button"
              onClick={() => setThemeMenuOpen((v) => !v)}
              className="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs font-medium border theme-control transition-colors cursor-pointer"
              title="Choose UI color theme"
            >
              <Palette className="w-3.5 h-3.5 theme-accent-icon" />
              <span>{activeTheme.label}</span>
              <ChevronDown className="w-3 h-3 theme-text-muted" />
            </button>

            {themeMenuOpen && (
              <div className="absolute right-0 mt-1.5 w-52 rounded-xl border theme-panel shadow-xl p-1.5 z-40 backdrop-blur-md">
                <div className="px-2 py-1 text-[10px] font-mono uppercase tracking-wider theme-text-muted">
                  Select Studio Theme
                </div>
                {THEMES.map((t) => {
                  const selected = t.id === themeId;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => {
                        setThemeId(t.id);
                        setThemeMenuOpen(false);
                      }}
                      className={`w-full px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                        selected ? "border theme-accent-pill font-semibold" : "hover:opacity-85 theme-text-primary"
                      }`}
                    >
                      <span className="flex items-center gap-2">
                        <span
                          className="w-3.5 h-3.5 rounded-full border border-black/20 inline-flex items-center justify-center"
                          style={{ backgroundColor: t.surfaceSwatch }}
                        >
                          <span
                            className="w-1.5 h-1.5 rounded-full"
                            style={{ backgroundColor: t.swatch }}
                          />
                        </span>
                        <span>{t.label}</span>
                      </span>
                      <span className="text-[10px] font-mono uppercase opacity-70">
                        {t.scheme}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Main Single-Screen Dashboard Grid */}
      <main className="flex-1 max-w-[1440px] w-full mx-auto px-5 py-4 flex flex-col gap-4">
        {/* Sidecar warning callout if running dev build before dropping binaries */}
        {sidecarStatus && (!sidecarStatus.nvenccReady || !sidecarStatus.ffprobeReady) && (
          <div
            className={`rounded-xl border px-4 py-2.5 flex items-start gap-3 text-xs ${
              isLight
                ? "border-amber-600/35 bg-amber-500/10 text-amber-950"
                : "border-amber-500/30 bg-amber-500/10 text-amber-200"
            }`}
          >
            <AlertTriangle
              className={`w-4 h-4 shrink-0 mt-0.5 ${
                isLight ? "text-amber-600" : "text-amber-400"
              }`}
            />
            <div className="leading-relaxed">
              <span className="font-semibold">Sidecar Binaries Not Detected Yet:</span>{" "}
              Drop <code className="font-mono font-semibold">NVEncC64-x86_64-pc-windows-msvc.exe</code>,{" "}
              <code className="font-mono font-semibold">ffprobe-x86_64-pc-windows-msvc.exe</code>, and
              companion NVIDIA SDK <code className="font-mono font-semibold">.dll</code> files into{" "}
              <code className="font-mono font-semibold">src-tauri/binaries/</code> per{" "}
              <code className="font-mono font-semibold">CHECKLIST.md</code>.
            </div>
          </div>
        )}

        {/* Status Banner */}
        {statusBanner && (
          <div
            className={`rounded-xl border px-4 py-2.5 flex items-center justify-between gap-3 text-xs ${
              statusBanner.tone === "error"
                ? isLight
                  ? "border-rose-600/35 bg-rose-500/10 text-rose-900"
                  : "border-rose-500/40 bg-rose-500/10 text-rose-200"
                : statusBanner.tone === "success"
                  ? "theme-accent-box theme-text-primary"
                  : isLight
                    ? "border-sky-600/35 bg-sky-500/10 text-sky-900"
                    : "border-sky-500/40 bg-sky-500/10 text-sky-200"
            }`}
          >
            <div className="flex items-center gap-2.5">
              {statusBanner.tone === "error" ? (
                <AlertTriangle
                  className={`w-4 h-4 shrink-0 ${isLight ? "text-rose-600" : "text-rose-400"}`}
                />
              ) : (
                <CheckCircle2 className="w-4 h-4 theme-accent-icon shrink-0" />
              )}
              <span>{statusBanner.text}</span>
            </div>
            <button
              type="button"
              onClick={() => setStatusBanner(null)}
              className="text-[11px] opacity-75 hover:opacity-100 underline shrink-0 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Top Row: Source Media Intake + Metadata | Rate Control & Size Estimator */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Left Column (7 cols): Source Intake + Enhancements */}
          <div className="lg:col-span-7 flex flex-col gap-4">
            {/* 1. Media Intake & Probed Source Specs */}
            <section className="rounded-2xl border theme-panel p-4 flex flex-col gap-3.5 shadow-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Film className="w-4 h-4 theme-accent-icon" />
                  <h2 className="text-xs font-semibold uppercase tracking-wider theme-text-secondary">
                    Source Media &amp; Inspection
                  </h2>
                </div>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleBrowseInput()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border theme-control disabled:opacity-50 transition-colors cursor-pointer"
                >
                  <FolderOpen className="w-3.5 h-3.5 theme-accent-icon" />
                  Select Video...
                </button>
              </div>

              {/* Drop Target / File Paths */}
              {!inputPath ? (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleBrowseInput()}
                  className="w-full rounded-xl border border-dashed theme-inset hover:opacity-95 py-6 px-4 flex flex-col items-center justify-center gap-1.5 transition-all cursor-pointer group"
                >
                  <FileVideo className="w-7 h-7 theme-text-muted group-hover:scale-105 transition-transform" />
                  <span className="text-xs font-medium theme-text-primary">
                    Drag &amp; Drop Video Clip Anywhere or Click to Browse
                  </span>
                  <span className="text-[11px] theme-text-muted">
                    .mp4 · .mkv · .mov · .ts · .webm — Auto-inspected with ffprobe
                  </span>
                </button>
              ) : (
                <div className="flex flex-col gap-2 theme-inset rounded-xl p-3 border">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <span className="text-[10px] uppercase tracking-wider theme-text-muted block">
                        Input Clip
                      </span>
                      <p className="text-xs font-mono theme-text-primary truncate" title={inputPath}>
                        {inputPath}
                      </p>
                    </div>
                    {isProbing && (
                      <span className="inline-flex items-center gap-1.5 text-[11px] theme-accent-text shrink-0">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        Probing...
                      </span>
                    )}
                  </div>

                  <div className="pt-2 border-t border-[var(--border-subtle)] flex items-center gap-2">
                    <div className="flex-1 min-w-0">
                      <label className="text-[10px] uppercase tracking-wider theme-text-muted block mb-0.5">
                        Output Destination (.mkv / .mp4)
                      </label>
                      <input
                        type="text"
                        value={outputPath}
                        disabled={isBusy}
                        onChange={(e) => setOutputPath(e.target.value)}
                        className="w-full theme-control border rounded-lg px-2.5 py-1 text-xs font-mono focus:outline-none"
                      />
                    </div>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleBrowseOutput()}
                      className="mt-4 px-2.5 py-1 rounded-lg text-xs border theme-control shrink-0 cursor-pointer"
                    >
                      Save As...
                    </button>
                  </div>
                </div>
              )}

              {/* 6-Cell Source Metadata Grid */}
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                <SpecCard
                  label="Resolution"
                  value={
                    metadata
                      ? upscale1440p
                        ? `${metadata.width}×${metadata.height} → 1440p`
                        : `${metadata.width}×${metadata.height}`
                      : "—"
                  }
                  sub={metadata?.pixelFormat ?? "Awaiting clip"}
                />
                <SpecCard
                  label="Frame Rate"
                  value={metadata ? metadata.fpsDisplay : "—"}
                  sub={
                    metadata && frameDoublingEnabled && outputFpsPreview
                      ? `2× Out: ${outputFpsPreview}`
                      : "Native cadence"
                  }
                  highlightSub={frameDoublingEnabled && Boolean(metadata)}
                />
                <SpecCard
                  label="Duration"
                  value={metadata ? formatDuration(metadata.durationSecs) : "—"}
                  sub={metadata ? `${metadata.durationSecs.toFixed(1)}s total` : "—"}
                />
                <SpecCard
                  label="Video Codec"
                  value={metadata ? metadata.videoCodec : "—"}
                  sub={metadata?.colorSpace ? `Color: ${metadata.colorSpace}` : "NVDEC --avhw"}
                />
                <SpecCard
                  label="Audio Stream"
                  value={
                    metadata
                      ? metadata.hasAudio
                        ? `${metadata.audioBitrateKbps.toFixed(0)} kbps`
                        : "None"
                      : "—"
                  }
                  sub={
                    metadata
                      ? metadata.hasAudio
                        ? `${metadata.audioCodec ?? "Audio"} · Stream Copy`
                        : "Video-only container"
                      : "—"
                  }
                />
                <SpecCard
                  label="Original Size"
                  value={metadata ? formatMb(metadata.fileSizeMb) : "—"}
                  sub={metadata ? `${metadata.fileSizeBytes.toLocaleString()} bytes` : "—"}
                />
              </div>
            </section>

            {/* 2. GPU VRAM Enhancement Checkboxes (NVEncC v9.43+) */}
            <section className="rounded-2xl border theme-panel p-4 flex flex-col gap-3 shadow-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Sparkles className="w-4 h-4 theme-accent-icon" />
                  <h2 className="text-xs font-semibold uppercase tracking-wider theme-text-secondary">
                    RTX Hardware VPP Enhancements
                  </h2>
                </div>
                <span className="text-[11px] theme-text-muted font-mono">
                  10-Bit AV1 · --preset p7
                </span>
              </div>

              <div className="flex flex-col gap-2.5">
                {/* Enhancement 1: RTX VSR Artifact Cleanup */}
                <div
                  className={`rounded-xl border p-3 transition-colors ${
                    vsrEnabled ? "theme-accent-box" : "theme-inset"
                  }`}
                >
                  <label className="flex items-start justify-between gap-3 cursor-pointer">
                    <div className="flex items-start gap-2.5">
                      <input
                        type="checkbox"
                        checked={vsrEnabled}
                        disabled={isBusy}
                        onChange={(e) => setVsrEnabled(e.target.checked)}
                        className="mt-0.5 w-4 h-4 rounded cursor-pointer"
                      />
                      <div>
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs font-semibold theme-text-primary">
                            RTX VSR Artifact Cleanup
                          </span>
                          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border theme-accent-pill">
                            {upscale1440p ? "Upscaled 2560×1440" : "1× Native Passthrough"}
                          </span>
                        </div>
                        <p className="text-[11px] theme-text-secondary mt-0.5">
                          Tensor-Core MPEG macroblock &amp; ringing removal via{" "}
                          <code className="font-mono theme-text-primary">--vpp-resize algo=ngx-vsr</code>
                        </p>
                      </div>
                    </div>
                  </label>

                  {vsrEnabled && (
                    <div className="mt-2.5 pt-2.5 border-t border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-3 pl-6">
                      <div className="inline-flex rounded-lg theme-inset p-0.5 border">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setVsrMode("quality4")}
                          className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                            vsrMode === "quality4"
                              ? "border theme-accent-pill"
                              : "theme-text-secondary hover:opacity-90"
                          }`}
                        >
                          Quality 4 (vsr-quality=4)
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setVsrMode("streaming_ultra")}
                          className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                            vsrMode === "streaming_ultra"
                              ? "border theme-accent-pill"
                              : "theme-text-secondary hover:opacity-90"
                          }`}
                        >
                          VFX 1.3 Streaming Ultra (Mode 23)
                        </button>
                      </div>

                      {vsrMode === "streaming_ultra" && (
                        <div className="flex items-center gap-2">
                          <span className="text-[11px] theme-text-secondary font-mono">
                            vsr-strength: {vsrStrength.toFixed(2)}
                          </span>
                          <input
                            type="range"
                            min={0.1}
                            max={1.0}
                            step={0.05}
                            disabled={isBusy}
                            value={vsrStrength}
                            onChange={(e) => setVsrStrength(Number(e.target.value))}
                            className="w-24 cursor-pointer"
                          />
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Enhancement 2: Upscale to 2560x1440 */}
                <ToggleRow
                  checked={upscale1440p}
                  disabled={isBusy}
                  onChange={setUpscale1440p}
                  icon={<Layers className="w-3.5 h-3.5 theme-accent-icon" />}
                  title="Upscale to 2560×1440 (QHD)"
                  badge="--output-res 2560x1440"
                  description="Scales within 2560×1440 bounding box while strictly preserving source aspect ratio."
                />

                {/* Enhancement 3: Remove Buffering / Duplicate Frames */}
                <ToggleRow
                  checked={mpdecimateEnabled}
                  disabled={isBusy}
                  onChange={setMpdecimateEnabled}
                  icon={<Scissors className="w-3.5 h-3.5 theme-accent-icon" />}
                  title="Remove Buffering / Duplicate Frames"
                  badge="--vpp-mpdecimate"
                  description="Drops frozen duplicate stream-buffering holds strictly prior to frame interpolation."
                />

                {/* Enhancement 4: 2x Hardware Optical-Flow Frame Rate */}
                <div
                  className={`rounded-xl border p-3 transition-colors ${
                    frameDoublingEnabled ? "theme-accent-box" : "theme-inset"
                  }`}
                >
                  <label className="flex items-start gap-2.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={frameDoublingEnabled}
                      disabled={isBusy}
                      onChange={(e) => setFrameDoublingEnabled(e.target.checked)}
                      className="mt-0.5 w-4 h-4 rounded cursor-pointer"
                    />
                    <div className="flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <Zap className="w-3.5 h-3.5 theme-accent-icon" />
                        <span className="text-xs font-semibold theme-text-primary">
                          2× Hardware Optical-Flow Frame Rate (24 &rarr; 48 fps)
                        </span>
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border theme-accent-pill">
                          {frameGenBackend === "ofa_fruc"
                            ? "--vpp-fruc double"
                            : "--vpp-nvvfx-framegen"}
                        </span>
                      </div>
                      <p className="text-[11px] theme-text-secondary mt-0.5">
                        Doubles frame cadence inside VRAM using dedicated RTX Optical Flow ASIC or Ada VFX AI.
                      </p>
                    </div>
                  </label>

                  {frameDoublingEnabled && (
                    <div className="mt-2.5 pt-2.5 border-t border-[var(--border-subtle)] pl-6 flex items-center gap-2 flex-wrap">
                      <span className="text-[11px] theme-text-secondary">Engine:</span>
                      <div className="inline-flex rounded-lg theme-inset p-0.5 border">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setFrameGenBackend("ofa_fruc")}
                          className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                            frameGenBackend === "ofa_fruc"
                              ? "border theme-accent-pill"
                              : "theme-text-secondary hover:opacity-90"
                          }`}
                        >
                          OFA ASIC (--vpp-fruc double)
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setFrameGenBackend("nvvfx_framegen")}
                          className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                            frameGenBackend === "nvvfx_framegen"
                              ? "border theme-accent-pill"
                              : "theme-text-secondary hover:opacity-90"
                          }`}
                        >
                          VFX FrameGen (--vpp-nvvfx-framegen)
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Enhancement 5: Texturize, Deblock & Edge Detail */}
                <div
                  className={`rounded-xl border p-3 transition-colors ${
                    texturizeEnabled ? "theme-accent-box" : "theme-inset"
                  }`}
                >
                  <label className="flex items-start gap-2.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={texturizeEnabled}
                      disabled={isBusy}
                      onChange={(e) => setTexturizeEnabled(e.target.checked)}
                      className="mt-0.5 w-4 h-4 rounded cursor-pointer"
                    />
                    <div className="flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <Wand2 className="w-3.5 h-3.5 theme-accent-icon" />
                        <span className="text-xs font-semibold theme-text-primary">
                          Texturize, Deblock &amp; Edge Detail
                        </span>
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border theme-accent-pill">
                          --vpp-degrain + {sharpenFilter === "cas" ? "--vpp-cas" : "--vpp-detailsharpen"}
                        </span>
                      </div>
                      <p className="text-[11px] theme-text-secondary mt-0.5">
                        Motion-compensated CUDA temporal degrain paired with adaptive edge/texture sharpening.
                      </p>
                    </div>
                  </label>

                  {texturizeEnabled && (
                    <div className="mt-2.5 pt-2.5 border-t border-[var(--border-subtle)] pl-6 flex items-center gap-2 flex-wrap">
                      <span className="text-[11px] theme-text-secondary">Sharpen Stage:</span>
                      <div className="inline-flex rounded-lg theme-inset p-0.5 border">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setSharpenFilter("cas")}
                          className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                            sharpenFilter === "cas"
                              ? "border theme-accent-pill"
                              : "theme-text-secondary hover:opacity-90"
                          }`}
                        >
                          Contrast Adaptive (--vpp-cas)
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setSharpenFilter("detail_sharpen")}
                          className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                            sharpenFilter === "detail_sharpen"
                              ? "border theme-accent-pill"
                              : "theme-text-secondary hover:opacity-90"
                          }`}
                        >
                          Detail Sharpen (--vpp-detailsharpen)
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </section>
          </div>

          {/* Right Column (5 cols): Rate Control, Size Estimator & Live Telemetry */}
          <div className="lg:col-span-5 flex flex-col gap-4">
            {/* 3. Rate Control & Size Prediction Engine */}
            <section className="rounded-2xl border theme-panel p-4 flex flex-col gap-3.5 shadow-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <HardDrive className="w-4 h-4 theme-accent-icon" />
                  <h2 className="text-xs font-semibold uppercase tracking-wider theme-text-secondary">
                    Rate Control &amp; Size Engine
                  </h2>
                </div>
              </div>

              {/* Mode Selector Tabs */}
              <div className="grid grid-cols-2 gap-1.5 theme-inset p-1 rounded-xl border">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => setRateMode("qvbr")}
                  className={`py-2 px-3 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                    rateMode === "qvbr"
                      ? "border theme-accent-pill shadow-xs"
                      : "theme-text-secondary hover:opacity-90"
                  }`}
                >
                  Mode B · Constant Quality (--qvbr)
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => setRateMode("target_size")}
                  className={`py-2 px-3 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                    rateMode === "target_size"
                      ? "border theme-accent-pill shadow-xs"
                      : "theme-text-secondary hover:opacity-90"
                  }`}
                >
                  Mode A · Target File Size (MB)
                </button>
              </div>

              {rateMode === "qvbr" ? (
                <div className="flex flex-col gap-3 theme-inset rounded-xl p-3.5 border">
                  <div className="flex items-center justify-between">
                    <div>
                      <span className="text-xs font-semibold theme-text-primary">
                        Constant Quality Target (--qvbr)
                      </span>
                      <p className="text-[11px] theme-text-secondary">
                        Lower = higher bitrate/detail · Default 48 for compact 10-bit AV1
                      </p>
                    </div>
                    <input
                      type="number"
                      min={1}
                      max={63}
                      step={0.5}
                      disabled={isBusy}
                      value={qvbrQuality}
                      onChange={(e) => setQvbrQuality(Number(e.target.value) || 0)}
                      className="w-20 theme-control border rounded-lg px-2.5 py-1 text-right text-sm font-mono font-bold theme-accent-text focus:outline-none"
                    />
                  </div>

                  <input
                    type="range"
                    min={12}
                    max={55}
                    step={1}
                    disabled={isBusy}
                    value={qvbrQuality}
                    onChange={(e) => setQvbrQuality(Number(e.target.value))}
                    className="w-full cursor-pointer"
                  />

                  <div className="flex justify-between text-[10px] font-mono theme-text-muted">
                    <span>18 (Archival)</span>
                    <span>32 (Balanced)</span>
                    <span>48 (Default Compact)</span>
                  </div>

                  {/* Instant 5-Second Hardware Sample Estimator */}
                  <div className="pt-2.5 border-t border-[var(--border-subtle)] flex flex-col gap-2.5">
                    <button
                      type="button"
                      disabled={!metadata || isBusy || isProbing}
                      onClick={() => void handleEstimateSize()}
                      className="w-full py-2 px-3 rounded-xl text-xs font-semibold border theme-control disabled:opacity-45 flex items-center justify-center gap-2 transition-all cursor-pointer"
                    >
                      {activeJob === "estimate" ? (
                        <>
                          <Loader2 className="w-4 h-4 theme-accent-icon animate-spin" />
                          Sampling 120 Mid-Clip Frames on GPU...
                        </>
                      ) : (
                        <>
                          <Gauge className="w-4 h-4 theme-accent-icon" />
                          Estimate Output Size (5s Mid-Clip Sample)
                        </>
                      )}
                    </button>

                    {estimateResult && (
                      <div className="rounded-xl border theme-accent-box p-3 flex flex-col gap-1.5">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="text-[11px] uppercase tracking-wider theme-accent-text font-semibold">
                            Predicted Full Output
                          </span>
                          <span className="text-lg font-mono font-bold theme-accent-text">
                            {formatMb(estimateResult.projectedTotalMb)}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center justify-between text-[11px] theme-text-secondary font-mono gap-1">
                          <span>
                            Video: {estimateResult.projectedVideoMb.toFixed(2)} MB (~
                            {estimateResult.estimatedVideoKbps.toFixed(0)} kbps)
                          </span>
                          <span>Audio Copy: {estimateResult.projectedAudioMb.toFixed(2)} MB</span>
                        </div>
                        {metadata && metadata.fileSizeMb > 0 && (
                          <div className="flex items-center justify-between pt-1.5 border-t border-[var(--accent-border)] text-[11px]">
                            <span className="theme-text-secondary">
                              vs. Original ({metadata.fileSizeMb.toFixed(2)} MB):{" "}
                              <strong className="theme-accent-text">
                                {(
                                  ((estimateResult.projectedTotalMb - metadata.fileSizeMb) /
                                    metadata.fileSizeMb) *
                                  100
                                ).toFixed(1)}
                                %
                              </strong>
                            </span>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => {
                                setTargetSizeMb(
                                  Math.max(1, Math.round(estimateResult.projectedTotalMb * 10) / 10),
                                );
                                setRateMode("target_size");
                              }}
                              className="theme-accent-text hover:opacity-80 underline font-medium cursor-pointer"
                            >
                              Lock as 2-Pass Target &rarr;
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div className="flex flex-col gap-3 theme-inset rounded-xl p-3.5 border">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <span className="text-xs font-semibold theme-text-primary">
                        Exact Target File Size (MB)
                      </span>
                      <p className="text-[11px] theme-text-secondary">
                        Drives <code className="font-mono theme-text-primary">--vbr</code> with{" "}
                        <code className="font-mono theme-text-primary">--multipass 2pass-full</code>
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        min={1}
                        step={1}
                        disabled={isBusy}
                        value={targetSizeMb}
                        onChange={(e) => setTargetSizeMb(Math.max(0, Number(e.target.value)))}
                        className="w-24 theme-control border rounded-lg px-2.5 py-1 text-right text-sm font-mono font-bold theme-accent-text focus:outline-none"
                      />
                      <span className="text-xs font-mono theme-text-secondary">MB</span>
                    </div>
                  </div>

                  {/* Quick Target Presets */}
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {[10, 25, 50, 100, 250].map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        disabled={isBusy}
                        onClick={() => setTargetSizeMb(preset)}
                        className={`px-2 py-1 rounded-md text-[11px] font-mono border transition-colors cursor-pointer ${
                          targetSizeMb === preset
                            ? "theme-accent-pill font-semibold"
                            : "theme-control"
                        }`}
                      >
                        {preset} MB
                      </button>
                    ))}
                    {metadata && metadata.fileSizeMb > 0 && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() =>
                          setTargetSizeMb(Math.max(1, Math.round(metadata.fileSizeMb * 0.5 * 10) / 10))
                        }
                        className="px-2 py-1 rounded-md text-[11px] font-mono border theme-control cursor-pointer"
                      >
                        50% Source ({(metadata.fileSizeMb * 0.5).toFixed(1)} MB)
                      </button>
                    )}
                  </div>

                  {/* Computed Bitrate Budget Card */}
                  <div className="rounded-xl border theme-panel p-3 flex flex-col gap-1.5 text-xs">
                    {cliPreview.validationError ? (
                      <p
                        className={`text-[11px] leading-relaxed ${
                          isLight ? "text-rose-700" : "text-rose-300"
                        }`}
                      >
                        {cliPreview.validationError}
                      </p>
                    ) : cliPreview.computedVideoKbps !== null ? (
                      <>
                        <div className="flex items-center justify-between">
                          <span className="theme-text-secondary">Computed Video Bitrate:</span>
                          <span className="font-mono font-bold theme-accent-text">
                            {cliPreview.computedVideoKbps.toLocaleString()} kbps
                          </span>
                        </div>
                        <div className="flex items-center justify-between text-[11px] theme-text-secondary font-mono">
                          <span>Audio Copy Deduction:</span>
                          <span>
                            {audioBudgetMb.toFixed(2)} MB (
                            {metadata?.hasAudio ? `${metadata.audioBitrateKbps.toFixed(0)} kbps` : "0 kbps"}
                            )
                          </span>
                        </div>
                      </>
                    ) : (
                      <p className="theme-text-muted text-[11px]">
                        Drop a video clip so duration and audio bitrate can be factored into 2-pass VBR math.
                      </p>
                    )}
                  </div>
                </div>
              )}
            </section>

            {/* 4. Live GPU Telemetry & Start / Cancel Controls */}
            <section className="rounded-2xl border theme-panel p-4 flex flex-col gap-3.5 flex-1 justify-between shadow-xs">
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Activity className="w-4 h-4 theme-accent-icon" />
                    <h2 className="text-xs font-semibold uppercase tracking-wider theme-text-secondary">
                      Hardware Telemetry &amp; Execution
                    </h2>
                  </div>
                  <span className="text-[11px] font-mono theme-text-muted">
                    {activeJob === "encode"
                      ? "ENCODING ON NVENC"
                      : activeJob === "estimate"
                        ? "SAMPLING MIDPOINT"
                        : "IDLE · READY"}
                  </span>
                </div>

                {/* Progress Bar */}
                <div className="theme-inset rounded-xl p-3.5 border flex flex-col gap-2.5">
                  <div className="flex items-baseline justify-between">
                    <span className="text-2xl font-mono font-bold theme-text-primary">
                      {progress ? `${progress.percent.toFixed(1)}%` : "0.0%"}
                    </span>
                    <div className="flex items-baseline gap-3 font-mono">
                      <span className="text-sm font-bold theme-accent-text">
                        {progress ? `${progress.fps.toFixed(1)} fps` : "— fps"}
                      </span>
                      <span className="text-xs theme-text-secondary">
                        ETA {progress?.eta ?? "—:—"}
                      </span>
                    </div>
                  </div>

                  <div className="w-full h-2.5 rounded-full theme-control overflow-hidden border">
                    <div
                      className="h-full theme-progress-bar transition-all duration-200"
                      style={{
                        width: `${Math.min(100, Math.max(0, progress?.percent ?? 0))}%`,
                      }}
                    />
                  </div>

                  <div className="flex items-center justify-between text-[11px] font-mono theme-text-secondary">
                    <span>
                      Frames:{" "}
                      {progress
                        ? progress.totalFrames
                          ? `${progress.framesDone.toLocaleString()} / ${progress.totalFrames.toLocaleString()}`
                          : progress.framesDone.toLocaleString()
                        : "0 / 0"}
                    </span>
                    <span>
                      Stream:{" "}
                      {progress?.bitrateKbps
                        ? `${progress.bitrateKbps.toFixed(0)} kbps`
                        : "— kbps"}
                    </span>
                  </div>
                </div>

                {/* Collapsible Live Stderr Console */}
                <div className="rounded-xl border theme-inset overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setLogsExpanded((v) => !v)}
                    className="w-full px-3 py-2 flex items-center justify-between text-[11px] theme-text-secondary hover:opacity-90 cursor-pointer"
                  >
                    <span className="inline-flex items-center gap-1.5 font-mono">
                      <Terminal className="w-3.5 h-3.5 theme-text-muted" />
                      NVEncC64 Stderr Log ({logs.length} lines)
                    </span>
                    {logsExpanded ? (
                      <ChevronUp className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5" />
                    )}
                  </button>
                  {logsExpanded && (
                    <div className="max-h-36 overflow-y-auto px-3 pb-2.5 font-mono text-[11px] theme-terminal space-y-0.5 border-t pt-2">
                      {logs.length === 0 ? (
                        <p className="opacity-60 italic">No NVEncC64 log output yet.</p>
                      ) : (
                        logs.map((line, i) => (
                          <div key={`${i}-${line.slice(0, 16)}`} className="break-all leading-snug">
                            {line}
                          </div>
                        ))
                      )}
                      <div ref={logEndRef} />
                    </div>
                  )}
                </div>
              </div>

              {/* Primary Action Controls: Start Hardware Render & Cancel */}
              <div className="flex items-center gap-2.5 pt-1">
                <button
                  type="button"
                  disabled={!canStartEncode}
                  onClick={() => void handleStartEncode()}
                  className="flex-1 py-3 px-4 rounded-xl text-sm font-bold theme-cta shadow-md disabled:shadow-none flex items-center justify-center gap-2 transition-all cursor-pointer disabled:cursor-not-allowed"
                >
                  {activeJob === "encode" ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Hardware Render Running...
                    </>
                  ) : (
                    <>
                      <Play className="w-4 h-4 fill-current" />
                      Start Hardware Render
                    </>
                  )}
                </button>

                <button
                  type="button"
                  disabled={!isBusy}
                  onClick={() => void handleCancelJob()}
                  className={`py-3 px-4 rounded-xl text-sm font-semibold border flex items-center justify-center gap-1.5 transition-all cursor-pointer disabled:cursor-not-allowed ${
                    isBusy
                      ? isLight
                        ? "bg-rose-500/15 hover:bg-rose-500/25 text-rose-700 border-rose-500/40"
                        : "bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border-rose-500/40"
                      : "theme-control opacity-45"
                  }`}
                  title="Terminate active NVEncC64 child process and release VRAM"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                  Cancel
                </button>
              </div>
            </section>
          </div>
        </div>

        {/* Bottom Collapsible Read-Only CLI Command Preview Bar */}
        <section className="rounded-2xl border theme-panel overflow-hidden shadow-xs">
          <div className="px-4 py-2.5 flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={() => setCliExpanded((v) => !v)}
              className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider theme-text-secondary hover:opacity-90 cursor-pointer"
            >
              <Terminal className="w-4 h-4 theme-accent-icon" />
              <span>Exact NVEncC64 CLI Command Preview</span>
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border theme-control normal-case">
                {cliPreview.args.length} args
              </span>
              {cliExpanded ? (
                <ChevronUp className="w-3.5 h-3.5 theme-text-muted" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5 theme-text-muted" />
              )}
            </button>

            <button
              type="button"
              disabled={!cliPreview.commandLine}
              onClick={() => void handleCopyCli()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-medium border theme-control disabled:opacity-40 transition-colors cursor-pointer"
            >
              {copiedCli ? (
                <>
                  <Check className="w-3.5 h-3.5 theme-accent-icon" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5 theme-text-secondary" />
                  Copy Command
                </>
              )}
            </button>
          </div>

          {cliExpanded && (
            <div className="px-4 pb-3.5 pt-2 border-t border-[var(--border-subtle)]">
              <pre className="w-full theme-terminal border rounded-xl p-3 text-xs font-mono overflow-x-auto whitespace-pre-wrap break-all select-all">
                {cliPreview.commandLine ||
                  cliPreview.validationError ||
                  "Configure target parameters above to generate NVEncC64 command..."}
              </pre>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}

function StatusPill({ label, ok }: { label: string; ok: boolean }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-lg text-[11px] font-mono border ${
        ok ? "theme-accent-pill" : "theme-control opacity-75"
      }`}
    >
      <span
        className="w-1.5 h-1.5 rounded-full"
        style={{
          backgroundColor: ok ? "var(--accent)" : "var(--text-muted)",
        }}
      />
      {label}
    </span>
  );
}

function SpecCard({
  label,
  value,
  sub,
  highlightSub = false,
}: {
  label: string;
  value: string;
  sub: string;
  highlightSub?: boolean;
}) {
  return (
    <div className="rounded-xl theme-inset border px-3 py-2">
      <span className="text-[10px] uppercase tracking-wider theme-text-muted block">
        {label}
      </span>
      <span className="text-xs font-mono font-bold theme-text-primary block truncate mt-0.5">
        {value}
      </span>
      <span
        className={`text-[10px] font-mono block truncate mt-0.5 ${
          highlightSub ? "theme-accent-text font-semibold" : "theme-text-muted"
        }`}
      >
        {sub}
      </span>
    </div>
  );
}

function ToggleRow({
  checked,
  disabled,
  onChange,
  icon,
  title,
  badge,
  description,
}: {
  checked: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
  icon: React.ReactNode;
  title: string;
  badge: string;
  description: string;
}) {
  return (
    <label
      className={`rounded-xl border p-3 flex items-start gap-2.5 transition-colors cursor-pointer ${
        checked ? "theme-accent-box" : "theme-inset hover:opacity-95"
      }`}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 w-4 h-4 rounded cursor-pointer"
      />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          {icon}
          <span className="text-xs font-semibold theme-text-primary">{title}</span>
          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border theme-accent-pill">
            {badge}
          </span>
        </div>
        <p className="text-[11px] theme-text-secondary mt-0.5">{description}</p>
      </div>
    </label>
  );
}
