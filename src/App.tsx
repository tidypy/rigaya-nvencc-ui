import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  Activity,
  AlertTriangle,
  Award,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Columns2,
  Copy,
  Cpu,
  ExternalLink,
  Eye,
  FileVideo,
  Film,
  FolderInput,
  FolderOpen,
  Gauge,
  HardDrive,
  HelpCircle,
  Layers,
  Loader2,
  Moon,
  Palette,
  Play,
  RefreshCw,
  RotateCcw,
  Scissors,
  Sliders,
  Sparkles,
  Square,
  Sun,
  Terminal,
  Wand2,
  Zap,
} from "lucide-react";
import PreviewModal from "./components/PreviewModal";
import {
  deriveDefaultOutputPath,
  extractOutputExtension,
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
  PreviewRenderResult,
  ProjectedKpis,
  RateControlMode,
  ResTier,
  SharpenFilter,
  SidecarStatus,
  SizeEstimateResult,
  VideoMetadata,
  VsrMode,
} from "./types";

const KILOBITS_PER_MIB = 8_388.608;

const RES_TIERS: { tier: ResTier; label: string; sub: string }[] = [
  { tier: 720, label: "720p", sub: "HD / Phone" },
  { tier: 1080, label: "1080p", sub: "Full HD" },
  { tier: 1440, label: "1440p", sub: "QHD Default" },
  { tier: 2160, label: "2160p", sub: "4K UHD" },
];

const GRAIN_PRESETS: { label: string; value: number; hint: string }[] = [
  { label: "Subtle (8)", value: 8, hint: "Stops dark-scene color banding with nearly invisible dither." },
  { label: "Natural (14)", value: 14, hint: "Cures AV1's waxy/plush skin look with balanced organic texture." },
  { label: "Cinema (22)", value: 22, hint: "Adds crisp 35mm-style animated film grain across flat surfaces." },
];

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

  // Media intake, output folder & metadata state
  const [metadata, setMetadata] = useState<VideoMetadata | null>(null);
  const [inputPath, setInputPath] = useState<string>("");
  const [customOutputFolder, setCustomOutputFolder] = useState<string>("");
  const [outputPath, setOutputPath] = useState<string>("");
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [isProbing, setIsProbing] = useState<boolean>(false);

  // Enhancement checkboxes (mapped to NVEncC v9.43+ flags)
  const [vsrEnabled, setVsrEnabled] = useState<boolean>(true);
  const [vsrMode, setVsrMode] = useState<VsrMode>("quality4");
  const [vsrStrength, setVsrStrength] = useState<number>(0.85);

  // Resolution control: Unchecked = 1x Native Improve & Passthrough by default; Checked = 4-stop slider (defaults to 1440p)
  const [resizeEnabled, setResizeEnabled] = useState<boolean>(false);
  const [targetResTier, setTargetResTier] = useState<ResTier>(1440);

  const [mpdecimateEnabled, setMpdecimateEnabled] = useState<boolean>(false);
  const [frameDoublingEnabled, setFrameDoublingEnabled] = useState<boolean>(false);
  const [frameGenBackend, setFrameGenBackend] = useState<FrameGenBackend>("ofa_fruc");

  // Split Denoise, Sharpening & Organic Grain/Deband controls
  const [degrainEnabled, setDegrainEnabled] = useState<boolean>(false);
  const [sharpenEnabled, setSharpenEnabled] = useState<boolean>(false);
  const [sharpenFilter, setSharpenFilter] = useState<SharpenFilter>("cas");
  const [organicGrainEnabled, setOrganicGrainEnabled] = useState<boolean>(false);
  const [grainDitherStrength, setGrainDitherStrength] = useState<number>(14);

  // Rate control & unified Projected KPIs state (shared by Estimate Size & Preview!)
  const [rateMode, setRateMode] = useState<RateControlMode>("qvbr");
  const [targetSizeMb, setTargetSizeMb] = useState<number>(50);
  const [qvbrQuality, setQvbrQuality] = useState<number>(48);
  const [projectedKpis, setProjectedKpis] = useState<ProjectedKpis | null>(null);

  // Before / After 5-10s Interactive Preview & Live Scene Thumbnail state
  const [previewDuration, setPreviewDuration] = useState<5 | 10>(5);
  const [previewSeekSecs, setPreviewSeekSecs] = useState<number>(0);
  const [thumbVideoError, setThumbVideoError] = useState<boolean>(false);
  const [previewInfo, setPreviewInfo] = useState<PreviewRenderResult | null>(null);
  const [previewBeforeUrl, setPreviewBeforeUrl] = useState<string | null>(null);
  const [previewAfterUrl, setPreviewAfterUrl] = useState<string | null>(null);
  const [previewModalOpen, setPreviewModalOpen] = useState<boolean>(false);

  // CLI preview & UI collapsible drawers
  const [cliPreview, setCliPreview] = useState<CliPreviewResponse>({
    args: [],
    commandLine: "",
    computedVideoKbps: null,
    outputWidth: null,
    outputHeight: null,
    twoStageDedup: false,
    validationError: null,
  });
  const [cliExpanded, setCliExpanded] = useState<boolean>(true);
  const [copiedCli, setCopiedCli] = useState<boolean>(false);
  const [logsExpanded, setLogsExpanded] = useState<boolean>(false);

  // Active execution, live telemetry & post-render KPI summary state
  const [activeJob, setActiveJob] = useState<JobKind | null>(null);
  const [progress, setProgress] = useState<EncodeProgressEvent | null>(null);
  const [completedKpi, setCompletedKpi] = useState<EncodeFinishedEvent | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [statusBanner, setStatusBanner] = useState<{
    tone: "success" | "error" | "info";
    text: string;
  } | null>(null);
  const [sidecarStatus, setSidecarStatus] = useState<SidecarStatus | null>(null);

  const logEndRef = useRef<HTMLDivElement | null>(null);
  const themeDropdownRef = useRef<HTMLDivElement | null>(null);
  const thumbVideoRef = useRef<HTMLVideoElement | null>(null);
  const customOutputFolderRef = useRef<string>("");
  customOutputFolderRef.current = customOutputFolder;

  const revokePreviewBlobs = useCallback(() => {
    setPreviewBeforeUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setPreviewAfterUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setPreviewInfo(null);
  }, []);

  useEffect(() => {
    return () => {
      revokePreviewBlobs();
    };
  }, [revokePreviewBlobs]);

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
      sourceSizeMb: metadata?.fileSizeMb ?? null,
      hasAudio: metadata?.hasAudio ?? true,
      rateMode,
      targetSizeMb,
      qvbrQuality,
      vsrEnabled,
      vsrMode,
      vsrStrength,
      resizeEnabled,
      targetResTier,
      mpdecimateEnabled,
      frameDoublingEnabled,
      frameGenBackend,
      degrainEnabled,
      sharpenEnabled,
      sharpenFilter,
      organicGrainEnabled,
      grainDitherStrength,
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
      resizeEnabled,
      targetResTier,
      mpdecimateEnabled,
      frameDoublingEnabled,
      frameGenBackend,
      degrainEnabled,
      sharpenEnabled,
      sharpenFilter,
      organicGrainEnabled,
      grainDitherStrength,
    ],
  );

  // Clear stale projected KPIs & stale preview blobs whenever settings change
  useEffect(() => {
    setProjectedKpis(null);
    revokePreviewBlobs();
  }, [
    inputPath,
    rateMode,
    targetSizeMb,
    qvbrQuality,
    vsrEnabled,
    vsrMode,
    vsrStrength,
    resizeEnabled,
    targetResTier,
    mpdecimateEnabled,
    frameDoublingEnabled,
    frameGenBackend,
    degrainEnabled,
    sharpenEnabled,
    sharpenFilter,
    organicGrainEnabled,
    grainDitherStrength,
    revokePreviewBlobs,
  ]);

  // Smartly compute the clamped preview window so dragging slider to the very end + choosing 10s
  // automatically previews the last 10 seconds without ever throwing an error
  const effectivePreviewWindow = useMemo(() => {
    if (!metadata || metadata.durationSecs <= 0) {
      return { start: 0, end: previewDuration, len: previewDuration, clampedAtEnd: false };
    }
    const actualLen = Math.min(previewDuration, metadata.durationSecs);
    const maxStart = Math.max(0, metadata.durationSecs - actualLen);
    const start = Math.max(0, Math.min(previewSeekSecs, maxStart));
    const end = Math.min(metadata.durationSecs, start + actualLen);
    const clampedAtEnd = previewSeekSecs > maxStart + 0.1;
    return { start, end, len: actualLen, clampedAtEnd };
  }, [metadata, previewDuration, previewSeekSecs]);

  // Sync live scene thumbnail `<video>` to the slider position in real time
  useEffect(() => {
    const vid = thumbVideoRef.current;
    if (!vid || !metadata?.previewStreamUrl || thumbVideoError) return;
    const target = Math.min(
      Math.max(0, previewSeekSecs),
      Math.max(0, (metadata.durationSecs || 0) - 0.05),
    );
    if (Number.isFinite(target) && Math.abs(vid.currentTime - target) > 0.04) {
      try {
        vid.currentTime = target;
      } catch {
        // Ignore until metadata loads
      }
    }
  }, [previewSeekSecs, metadata, thumbVideoError]);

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
          outputWidth: null,
          outputHeight: null,
          twoStageDedup: false,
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
            outputWidth: null,
            outputHeight: null,
            twoStageDedup: false,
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
    setOutputPath((prev) =>
      deriveDefaultOutputPath(
        clean,
        customOutputFolderRef.current,
        prev ? extractOutputExtension(prev) : "mkv",
      ),
    );
    setStatusBanner(null);
    setProjectedKpis(null);
    setCompletedKpi(null);
    setProgress(null);
    setThumbVideoError(false);

    if (!isTauri()) return;

    setIsProbing(true);
    try {
      const info = await invoke<VideoMetadata>("probe_video", {
        filePath: clean,
      });
      setMetadata(info);
      const mid = Math.max(0, Math.round((info.durationSecs / 2 - 2.5) * 10) / 10);
      setPreviewSeekSecs(mid);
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
          setCompletedKpi(fin);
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

  // 1-Click Scenario Recipe Presets to eliminate beginner guesswork
  const applyRecipe = (recipe: "clean_1x" | "rescue_lowres" | "smooth_stutter" | "tame_over_ai") => {
    if (isBusy) return;
    if (recipe === "clean_1x") {
      setVsrEnabled(true);
      setVsrMode("quality4");
      setResizeEnabled(false);
      setMpdecimateEnabled(false);
      setFrameDoublingEnabled(false);
      setDegrainEnabled(false);
      setSharpenEnabled(false);
      setOrganicGrainEnabled(true);
      setGrainDitherStrength(8);
      setRateMode("qvbr");
      setQvbrQuality(36);
    } else if (recipe === "rescue_lowres") {
      setVsrEnabled(true);
      setVsrMode("streaming_ultra");
      setVsrStrength(0.8);
      setResizeEnabled(true);
      setTargetResTier(1440);
      setDegrainEnabled(false);
      setSharpenEnabled(true);
      setSharpenFilter("cas");
      setOrganicGrainEnabled(true);
      setGrainDitherStrength(14);
      setRateMode("qvbr");
      setQvbrQuality(36);
    } else if (recipe === "smooth_stutter") {
      setVsrEnabled(true);
      setVsrMode("quality4");
      setMpdecimateEnabled(true);
      setFrameDoublingEnabled(true);
      setFrameGenBackend("ofa_fruc");
      setOrganicGrainEnabled(false);
      setRateMode("qvbr");
      setQvbrQuality(38);
    } else if (recipe === "tame_over_ai") {
      setVsrEnabled(true);
      setVsrMode("quality4");
      setResizeEnabled(true);
      setTargetResTier(1080);
      setDegrainEnabled(false);
      setSharpenEnabled(false);
      setOrganicGrainEnabled(true);
      setGrainDitherStrength(16);
      setRateMode("qvbr");
      setQvbrQuality(32);
    }
  };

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

  const handleChooseOutputFolder = async () => {
    if (!isTauri() || activeJob) return;
    const selectedDir = await open({
      directory: true,
      multiple: false,
      title: "Select Default Output Folder",
      defaultPath: customOutputFolder || undefined,
    });
    if (typeof selectedDir === "string" && selectedDir) {
      setCustomOutputFolder(selectedDir);
      if (inputPath) {
        setOutputPath((prev) =>
          deriveDefaultOutputPath(inputPath, selectedDir, extractOutputExtension(prev)),
        );
      }
    }
  };

  const handleResetOutputFolderToSource = () => {
    setCustomOutputFolder("");
    if (inputPath) {
      setOutputPath((prev) =>
        deriveDefaultOutputPath(inputPath, "", extractOutputExtension(prev)),
      );
    }
  };

  const handleBrowseOutputFile = async () => {
    if (!isTauri() || activeJob) return;
    const chosen = await save({
      title: "Choose Encoded Output File",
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

  const handleRevealInExplorer = async (target: string | null) => {
    if (!isTauri() || !target) return;
    try {
      await invoke("reveal_in_explorer", { targetPath: target });
    } catch (err) {
      setStatusBanner({ tone: "error", text: String(err) });
    }
  };

  const handleOpenPreviewExternal = async () => {
    if (!isTauri()) return;
    try {
      await invoke("open_in_default_player");
    } catch (err) {
      setStatusBanner({ tone: "error", text: String(err) });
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

  const handleRenderPreview = async () => {
    if (!isTauri() || activeJob) return;
    if (!inputPath || !metadata) {
      setStatusBanner({
        tone: "error",
        text: "Drop or select a valid video clip before rendering a Before/After preview.",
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
    setActiveJob("preview");

    try {
      const info = await invoke<PreviewRenderResult>("render_preview", {
        config: encodeConfig,
        seekSecs: effectivePreviewWindow.start,
        durationSecs: previewDuration,
      });

      const [beforeBuf, afterBuf] = await Promise.all([
        invoke<ArrayBuffer>("read_preview_video", { slot: "before" }),
        invoke<ArrayBuffer>("read_preview_video", { slot: "after" }),
      ]);

      const bUrl = URL.createObjectURL(new Blob([beforeBuf], { type: "video/mp4" }));
      const aUrl = URL.createObjectURL(new Blob([afterBuf], { type: "video/mp4" }));

      setPreviewBeforeUrl((old) => {
        if (old) URL.revokeObjectURL(old);
        return bUrl;
      });
      setPreviewAfterUrl((old) => {
        if (old) URL.revokeObjectURL(old);
        return aUrl;
      });
      setPreviewInfo(info);
      setProjectedKpis(info.kpis);
      setPreviewModalOpen(true);
    } catch (err) {
      const msg = String(err);
      if (!msg.toLowerCase().includes("cancelled")) {
        setStatusBanner({ tone: "error", text: msg });
      }
    } finally {
      setActiveJob(null);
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
      setProjectedKpis(result.kpis);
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
    setCompletedKpi(null);
    setLogs([]);
    setProgress(null);
    setActiveJob("encode");

    try {
      const fin = await invoke<EncodeFinishedEvent>("run_encode", {
        config: encodeConfig,
      });
      if (fin.status === "completed") {
        setCompletedKpi(fin);
      }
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

  const audioBudgetMb = useMemo(() => {
    if (!metadata || !metadata.hasAudio || metadata.durationSecs <= 0) return 0;
    return (metadata.audioBitrateKbps * metadata.durationSecs) / KILOBITS_PER_MIB;
  }, [metadata]);

  const outputFpsPreview = useMemo(() => {
    if (!metadata) return null;
    const out = frameDoublingEnabled ? metadata.fps * 2 : metadata.fps;
    return Math.abs(out - Math.round(out)) < 0.01 ? `${Math.round(out)} fps` : `${out.toFixed(3)} fps`;
  }, [metadata, frameDoublingEnabled]);

  const resSliderIdx = useMemo(() => {
    const idx = RES_TIERS.findIndex((t) => t.tier === targetResTier);
    return idx >= 0 ? idx : 2;
  }, [targetResTier]);

  const projectedEtaText = useMemo(() => {
    if (!projectedKpis) return "";
    return projectedKpis.estimatedEtaSecs < 60
      ? `~${projectedKpis.estimatedEtaSecs.toFixed(1)}s`
      : `~${formatDuration(projectedKpis.estimatedEtaSecs)}`;
  }, [projectedKpis]);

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
      {/* Interactive 5-10s Before / After Split Wipe Modal */}
      {previewModalOpen && previewInfo && previewBeforeUrl && previewAfterUrl && (
        <PreviewModal
          info={previewInfo}
          beforeUrl={previewBeforeUrl}
          afterUrl={previewAfterUrl}
          onClose={() => setPreviewModalOpen(false)}
          onOpenExternal={() => void handleOpenPreviewExternal()}
        />
      )}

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
        {/* Sidecar warning callout */}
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

        {/* Top Row: Source Media + Enhancements | Rate Control + Preview + Telemetry + KPI Card */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Left Column (7 cols): Source Intake + Output Folder + Enhancements */}
          <div className="lg:col-span-7 flex flex-col gap-4">
            {/* 1. Media Intake, Output Folder & Probed Source Specs */}
            <section className="rounded-2xl border theme-panel p-4 flex flex-col gap-3.5 shadow-xs">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2">
                  <Film className="w-4 h-4 theme-accent-icon" />
                  <h2 className="text-xs font-semibold uppercase tracking-wider theme-text-secondary">
                    Source Media &amp; Output Destination
                  </h2>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleChooseOutputFolder()}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border theme-control disabled:opacity-50 transition-colors cursor-pointer"
                    title="Choose a target folder where all rendered videos will be saved"
                  >
                    <FolderInput className="w-3.5 h-3.5 theme-accent-icon" />
                    Choose Output Folder...
                  </button>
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
              </div>

              {/* Output Folder Indicator Strip */}
              <div className="rounded-xl theme-inset border px-3 py-2 flex items-center justify-between gap-2 text-xs">
                <div className="min-w-0 flex items-center gap-2">
                  <span className="text-[10px] uppercase tracking-wider theme-text-muted shrink-0">
                    Output Folder:
                  </span>
                  <span
                    className="font-mono truncate theme-text-primary"
                    title={customOutputFolder || "Saves beside the source video file"}
                  >
                    {customOutputFolder || "Same folder as source clip"}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {customOutputFolder && (
                    <>
                      <button
                        type="button"
                        onClick={() => void handleRevealInExplorer(customOutputFolder)}
                        className="px-2 py-0.5 rounded-md text-[11px] border theme-control cursor-pointer"
                        title="Open this output folder in Windows Explorer"
                      >
                        Open
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={handleResetOutputFolderToSource}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] border theme-control cursor-pointer"
                        title="Reset back to saving in the same folder as each source video"
                      >
                        <RotateCcw className="w-3 h-3" />
                        Same as Source
                      </button>
                    </>
                  )}
                </div>
              </div>

              {/* Drop Target / File Paths */}
              {!inputPath ? (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleBrowseInput()}
                  className="w-full rounded-xl border border-dashed theme-inset hover:opacity-95 py-5 px-4 flex flex-col items-center justify-center gap-1.5 transition-all cursor-pointer group"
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
                        Output File Path (.mkv / .mp4)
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
                      onClick={() => void handleBrowseOutputFile()}
                      className="mt-4 px-2.5 py-1 rounded-lg text-xs border theme-control shrink-0 cursor-pointer"
                      title="Pick a custom output file name or switch between .mkv and .mp4"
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
                      ? resizeEnabled && cliPreview.outputWidth && cliPreview.outputHeight
                        ? `${metadata.width}×${metadata.height} → ${cliPreview.outputWidth}×${cliPreview.outputHeight}`
                        : `${metadata.width}×${metadata.height}`
                      : "—"
                  }
                  sub={
                    metadata
                      ? resizeEnabled
                        ? "Aspect-locked · No black bars"
                        : `${metadata.pixelFormat ?? "Native"} · 1× Passthrough`
                      : "Awaiting clip"
                  }
                  highlightSub={resizeEnabled && Boolean(metadata)}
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
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2">
                  <Sparkles className="w-4 h-4 theme-accent-icon" />
                  <h2 className="text-xs font-semibold uppercase tracking-wider theme-text-secondary">
                    RTX Hardware VPP Enhancements
                  </h2>
                  <InfoTip text="Rule of thumb: Less is more! Start with one Quick Recipe below (or just RTX VSR + --qvbr 32–38), run a 5s Preview, and only add Denoise or Sharpen if the preview still needs it." />
                </div>
                <span className="text-[11px] theme-text-muted font-mono">
                  10-Bit AV1 · --preset p7
                </span>
              </div>

              {/* 1-Click Plain-English Quick Recipes */}
              <div className="flex items-center gap-1.5 flex-wrap pb-1 border-b border-[var(--border-subtle)]">
                <span className="text-[10px] uppercase tracking-wider theme-text-muted mr-1">
                  Quick Recipes:
                </span>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => applyRecipe("clean_1x")}
                  title="Sets: VSR Quality 4 + 1x Original Size + Subtle Grain (8) + QVBR 36. Great for cleaning blocky 720p/1080p web clips."
                  className="px-2 py-1 rounded-md text-[11px] border theme-control cursor-pointer"
                >
                  Clean 1× Web Clip
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => applyRecipe("rescue_lowres")}
                  title="Sets: VSR Streaming Ultra (0.80) + 1440p Upscale + CAS Sharpen + Natural Grain (14) + QVBR 36. Built for crushed 480p/520p videos."
                  className="px-2 py-1 rounded-md text-[11px] border theme-control cursor-pointer"
                >
                  Rescue 520p &rarr; 1440p
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => applyRecipe("smooth_stutter")}
                  title="Sets: Remove Duplicate Frames + 2x OFA Motion Smoothing + VSR Quality 4 + QVBR 38. Fixes lagging streams."
                  className="px-2 py-1 rounded-md text-[11px] border theme-control cursor-pointer"
                >
                  Fix Stutter + 2× Smooth
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => applyRecipe("tame_over_ai")}
                  title="Sets: VSR Quality 4 + Downscale to 1080p + Organic Grain (16) + Crisp QVBR 32 (Denoise & Sharpen OFF). Tames plastic over-AI-upscaled videos."
                  className="px-2 py-1 rounded-md text-[11px] border theme-control cursor-pointer"
                >
                  Tame Waxy Over-AI Video
                </button>
              </div>

              <div className="flex flex-col gap-2.5">
                {/* Enhancement 1: RTX VSR Artifact Cleanup (Separate Row 1) */}
                <div
                  className={`rounded-xl border p-3 transition-colors ${
                    vsrEnabled ? "theme-accent-box" : "theme-inset"
                  }`}
                >
                  <div className="flex items-start gap-2.5">
                    <input
                      type="checkbox"
                      checked={vsrEnabled}
                      disabled={isBusy}
                      onChange={(e) => setVsrEnabled(e.target.checked)}
                      className="mt-0.5 w-4 h-4 rounded cursor-pointer"
                    />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span
                          onClick={() => !isBusy && setVsrEnabled((v) => !v)}
                          className="text-xs font-semibold theme-text-primary cursor-pointer"
                        >
                          RTX VSR Artifact Cleanup
                        </span>
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border theme-accent-pill">
                          {vsrMode === "quality4" ? "Quality 4" : `Mode 23 Ultra (${vsrStrength.toFixed(2)})`}
                        </span>
                        <InfoTip text="Cleans blocky MP4 compression squares and mosquito ringing. Works in tandem with the Upscale slider below! Pairing Tip: Usually leave Temporal Denoise OFF when VSR is ON—if details still look soft, lower --qvbr toward 28–34 instead." />
                      </div>
                      <p className="text-[11px] theme-text-secondary mt-0.5">
                        NVIDIA Tensor-Core blockiness &amp; ringing cleanup (<code className="font-mono">--vpp-resize algo=ngx-vsr</code>).
                      </p>
                    </div>
                  </div>

                  {vsrEnabled && (
                    <div className="mt-2.5 pt-2.5 border-t border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-3 pl-6">
                      <div className="flex items-center gap-1.5 flex-wrap">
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
                        <InfoTip
                          text={
                            vsrMode === "quality4"
                              ? "Quality 4: Best everyday cleaner for 720p/1080p clips and YouTube rips. Pair with --qvbr 32–38 for natural detail."
                              : "Streaming Ultra (Mode 23): Heavy-duty cleaner for destroyed 480p/520p streams. Dial vsr-strength to 0.65–0.80 + turn ON Organic Grain below so faces never look plastic."
                          }
                        />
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

                {/* Enhancement 2: Upscale / Resize Checkbox + 4-Stop Slider (Separate Row 2) */}
                <div
                  className={`rounded-xl border p-3 transition-colors ${
                    resizeEnabled ? "theme-accent-box" : "theme-inset"
                  }`}
                >
                  <div className="flex items-start gap-2.5">
                    <input
                      type="checkbox"
                      checked={resizeEnabled}
                      disabled={isBusy}
                      onChange={(e) => setResizeEnabled(e.target.checked)}
                      className="mt-0.5 w-4 h-4 rounded cursor-pointer"
                    />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <Layers className="w-3.5 h-3.5 theme-accent-icon" />
                        <span
                          onClick={() => !isBusy && setResizeEnabled((v) => !v)}
                          className="text-xs font-semibold theme-text-primary cursor-pointer"
                        >
                          Upscale: 1× Native Improve and Passthrough by Default
                        </span>
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border theme-accent-pill">
                          {resizeEnabled
                            ? cliPreview.outputWidth && cliPreview.outputHeight
                              ? `${cliPreview.outputWidth}×${cliPreview.outputHeight}`
                              : `${targetResTier}p`
                            : "1× Native"}
                        </span>
                        <InfoTip text="Works directly in tandem with RTX VSR Artifact Cleanup above! Leave unchecked to keep exact 1× original dimensions. Check to upscale low-res clips (e.g. 520p → 1440p) OR shrink bloated 1440p clips to 1080p/720p for phones—with zero black bars on cropped videos." />
                      </div>
                      {!resizeEnabled && (
                        <p className="text-[11px] theme-text-secondary mt-0.5">
                          Pure 1× native cleanup &amp; passthrough at original dimensions—works in tandem with Artifact Cleanup above.
                        </p>
                      )}
                    </div>
                  </div>

                  {resizeEnabled && (
                    <div className="mt-3 pt-2.5 border-t border-[var(--border-subtle)] pl-6 flex flex-col gap-2">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="theme-text-secondary">
                          Select Output Resolution Tier (aspect-locked, even pixels, zero black bars):
                        </span>
                        <span className="font-mono font-semibold theme-accent-text">
                          {cliPreview.outputWidth && cliPreview.outputHeight
                            ? `${cliPreview.outputWidth}×${cliPreview.outputHeight}`
                            : `${targetResTier}p`}
                        </span>
                      </div>

                      <input
                        type="range"
                        min={0}
                        max={RES_TIERS.length - 1}
                        step={1}
                        disabled={isBusy}
                        value={resSliderIdx}
                        onChange={(e) => {
                          const chosen = RES_TIERS[Number(e.target.value)];
                          if (chosen) setTargetResTier(chosen.tier);
                        }}
                        className="w-full cursor-pointer"
                      />

                      <div className="grid grid-cols-4 gap-1.5">
                        {RES_TIERS.map((item) => {
                          const active = item.tier === targetResTier;
                          return (
                            <button
                              key={item.tier}
                              type="button"
                              disabled={isBusy}
                              onClick={() => setTargetResTier(item.tier)}
                              className={`py-1 px-2 rounded-lg border text-center transition-colors cursor-pointer ${
                                active ? "theme-accent-pill font-semibold" : "theme-control"
                              }`}
                            >
                              <span className="text-xs font-mono block">{item.label}</span>
                              <span className="text-[10px] opacity-75 block">{item.sub}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

                {/* Enhancement 3: Remove Buffering / Duplicate Frames */}
                <ToggleRow
                  checked={mpdecimateEnabled}
                  disabled={isBusy}
                  onChange={setMpdecimateEnabled}
                  icon={<Scissors className="w-3.5 h-3.5 theme-accent-icon" />}
                  title="Remove Buffering / Duplicate Frames"
                  badge={cliPreview.twoStageDedup ? "Auto Stage 1 Dedup" : "--vpp-mpdecimate"}
                  tooltip="Use ONLY on recorded streams/captures with frozen 'buffering' holds. Can be combined freely with BOTH 2× Motion Smoothing engines below (automatically runs a fast deduplication stage first when paired with VFX AI FrameGen)."
                  description="Drops frozen duplicate stream-buffering holds prior to motion smoothing."
                />

                {/* Enhancement 4: 2x Hardware Optical-Flow Frame Rate */}
                <div
                  className={`rounded-xl border p-3 transition-colors ${
                    frameDoublingEnabled ? "theme-accent-box" : "theme-inset"
                  }`}
                >
                  <div className="flex items-start gap-2.5">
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
                        <span
                          onClick={() => !isBusy && setFrameDoublingEnabled((v) => !v)}
                          className="text-xs font-semibold theme-text-primary cursor-pointer"
                        >
                          2× Motion Smoothing (24 &rarr; 48 / 30 &rarr; 60 fps)
                        </span>
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border theme-accent-pill">
                          {frameGenBackend === "ofa_fruc"
                            ? "--vpp-fruc double"
                            : cliPreview.twoStageDedup
                              ? "Auto 2-Stage + VFX AI"
                              : "--vpp-nvvfx-framegen"}
                        </span>
                        <InfoTip text="Generates brand-new in-between motion frames (not simple frame-copying!) to turn 24/30 fps into fluid 48/60 fps. When combined with Remove Buffering + VFX AI, the app automatically removes duplicates first and smooths motion second in one workflow." />
                      </div>
                      <p className="text-[11px] theme-text-secondary mt-0.5">
                        Synthesizes true intermediate motion frames inside GPU VRAM.
                      </p>
                    </div>
                  </div>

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
                          OFA Hardware ASIC (Fastest)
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
                          NVIDIA VFX AI FrameGen
                        </button>
                      </div>
                      <InfoTip
                        text={
                          frameGenBackend === "ofa_fruc"
                            ? "OFA ASIC (--vpp-fruc double): Best default! Runs in a single ultra-fast GPU pass even when Remove Buffering is checked."
                            : "VFX AI FrameGen (--vpp-nvvfx-framegen): Neural RTX 40-series interpolation with scene-cut protection. Automatically chains after duplicate-frame removal if both are checked."
                        }
                      />
                    </div>
                  )}
                </div>

                {/* Enhancement 5: Denoise / Degrain */}
                <ToggleRow
                  checked={degrainEnabled}
                  disabled={isBusy}
                  onChange={setDegrainEnabled}
                  icon={<Sliders className="w-3.5 h-3.5 theme-accent-icon" />}
                  title="Temporal Denoise / Degrain"
                  badge="--vpp-degrain"
                  tooltip="Pairing Tip: Do NOT combine this with RTX VSR Streaming Ultra unless your clip has heavy static/VHS snow—stacking both will make faces look waxy! If a normal video looks blocky or soft, leave this OFF and slide --qvbr down to 28–34 instead."
                  description="Motion-compensated CUDA temporal noise reduction across adjacent frames."
                />

                {/* Enhancement 6: Edge & Detail Sharpening */}
                <div
                  className={`rounded-xl border p-3 transition-colors ${
                    sharpenEnabled ? "theme-accent-box" : "theme-inset"
                  }`}
                >
                  <div className="flex items-start gap-2.5">
                    <input
                      type="checkbox"
                      checked={sharpenEnabled}
                      disabled={isBusy}
                      onChange={(e) => setSharpenEnabled(e.target.checked)}
                      className="mt-0.5 w-4 h-4 rounded cursor-pointer"
                    />
                    <div className="flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <Wand2 className="w-3.5 h-3.5 theme-accent-icon" />
                        <span
                          onClick={() => !isBusy && setSharpenEnabled((v) => !v)}
                          className="text-xs font-semibold theme-text-primary cursor-pointer"
                        >
                          Edge &amp; Micro-Detail Sharpening
                        </span>
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border theme-accent-pill">
                          {sharpenFilter === "cas" ? "--vpp-cas" : "--vpp-detailsharpen"}
                        </span>
                        <InfoTip text="Great after upscaling 520p/720p to 1440p. Leave OFF if fixing a video that someone already over-sharpened with AI!" />
                      </div>
                      <p className="text-[11px] theme-text-secondary mt-0.5">
                        Restores crisp edges or fine micro-textures after VSR cleanup/upscaling.
                      </p>
                    </div>
                  </div>

                  {sharpenEnabled && (
                    <div className="mt-2.5 pt-2.5 border-t border-[var(--border-subtle)] pl-6 flex items-center gap-2 flex-wrap">
                      <span className="text-[11px] theme-text-secondary">Mode:</span>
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
                          Fine Texture (--vpp-detailsharpen)
                        </button>
                      </div>
                      <InfoTip
                        text={
                          sharpenFilter === "cas"
                            ? "CAS (--vpp-cas): Best general sharpener—sharpens soft areas without adding white halo outlines."
                            : "Detail Sharpen (--vpp-detailsharpen): Enhances fine textures (pores, fabric, foliage) without thickening dark lines."
                        }
                      />
                    </div>
                  )}
                </div>

                {/* Enhancement 7: Organic Film Grain & Anti-Banding */}
                <div
                  className={`rounded-xl border p-3 transition-colors ${
                    organicGrainEnabled ? "theme-accent-box" : "theme-inset"
                  }`}
                >
                  <div className="flex items-start gap-2.5">
                    <input
                      type="checkbox"
                      checked={organicGrainEnabled}
                      disabled={isBusy}
                      onChange={(e) => setOrganicGrainEnabled(e.target.checked)}
                      className="mt-0.5 w-4 h-4 rounded cursor-pointer"
                    />
                    <div className="flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <Sparkles className="w-3.5 h-3.5 theme-accent-icon" />
                        <span
                          onClick={() => !isBusy && setOrganicGrainEnabled((v) => !v)}
                          className="text-xs font-semibold theme-text-primary cursor-pointer"
                        >
                          Add Organic Grain &amp; Anti-Banding (Anti-Waxy AV1)
                        </span>
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border theme-accent-pill">
                          dither={grainDitherStrength},rand_each_frame + --aq
                        </span>
                        <InfoTip text="Essential when rescuing over-AI-upscaled videos or encoding AV1 at higher QVBR! Injects subtle animated per-frame grain in 16-bit VRAM + Spatial AQ so skin and dark walls look natural instead of plastic." />
                      </div>
                      <p className="text-[11px] theme-text-secondary mt-0.5">
                        Injects animated per-frame CUDA dither (<code className="font-mono">--vpp-deband</code>) + Spatial AQ to cure plastic AV1 smoothing.
                      </p>
                    </div>
                  </div>

                  {organicGrainEnabled && (
                    <div className="mt-2.5 pt-2.5 border-t border-[var(--border-subtle)] pl-6 flex flex-col gap-2">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {GRAIN_PRESETS.map((p) => (
                            <button
                              key={p.value}
                              type="button"
                              disabled={isBusy}
                              onClick={() => setGrainDitherStrength(p.value)}
                              title={p.hint}
                              className={`px-2.5 py-1 rounded-md text-[11px] font-medium border transition-colors cursor-pointer ${
                                grainDitherStrength === p.value
                                  ? "theme-accent-pill font-semibold"
                                  : "theme-control"
                              }`}
                            >
                              {p.label}
                            </button>
                          ))}
                        </div>

                        <div className="flex items-center gap-2">
                          <span className="text-[11px] font-mono theme-text-secondary">
                            dither: {grainDitherStrength}/31
                          </span>
                          <input
                            type="range"
                            min={1}
                            max={31}
                            step={1}
                            disabled={isBusy}
                            value={grainDitherStrength}
                            onChange={(e) => setGrainDitherStrength(Number(e.target.value))}
                            className="w-24 cursor-pointer"
                          />
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </section>
          </div>

          {/* Right Column (5 cols): Rate Control, Before/After Preview + Live Thumbnail, KPI Summary & Hardware Telemetry */}
          <div className="lg:col-span-5 flex flex-col gap-4">
            {/* 3. Rate Control & Size Prediction Engine */}
            <section className="rounded-2xl border theme-panel p-4 flex flex-col gap-3.5 shadow-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <HardDrive className="w-4 h-4 theme-accent-icon" />
                  <h2 className="text-xs font-semibold uppercase tracking-wider theme-text-secondary">
                    Rate Control &amp; Size Engine
                  </h2>
                  <InfoTip text="Mode B (--qvbr) adjusts quality directly—lower number = crisper & bigger file. Mode A hits an exact MB size cap using two full passes." />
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
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-semibold theme-text-primary">
                          Constant Quality Target (--qvbr)
                        </span>
                        <InfoTip text="Pairing Tip: If your preview looks soft or smudged, slide --qvbr DOWN to 28–34 BEFORE turning on extra Denoise/Sharpen filters! 48 is ultra-compact; 32–38 is crisp everyday sweet spot." />
                      </div>
                      <p className="text-[11px] theme-text-secondary">
                        Lower = higher detail &amp; bitrate · 28–38 crisp · 48 compact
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
                    <span>28 (High Detail)</span>
                    <span>36 (Balanced Sweet Spot)</span>
                    <span>48 (Compact Default)</span>
                  </div>

                  {/* Quick Estimate Action (Populates Unified KPIs in Hardware Telemetry below) */}
                  <div className="pt-2 border-t border-[var(--border-subtle)]">
                    <button
                      type="button"
                      disabled={!metadata || isBusy || isProbing}
                      onClick={() => void handleEstimateSize()}
                      className="w-full py-2 px-3 rounded-xl text-xs font-semibold border theme-control disabled:opacity-45 flex items-center justify-center gap-2 transition-all cursor-pointer"
                    >
                      {activeJob === "estimate" ? (
                        <>
                          <Loader2 className="w-4 h-4 theme-accent-icon animate-spin" />
                          Estimating Size, Bitrate &amp; ETA...
                        </>
                      ) : (
                        <>
                          <Gauge className="w-4 h-4 theme-accent-icon" />
                          Estimate Output Size, Kbps &amp; ETA
                        </>
                      )}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col gap-3 theme-inset rounded-xl p-3.5 border">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-semibold theme-text-primary">
                          Exact Target File Size (MB)
                        </span>
                        <InfoTip text="Automatically subtracts lossless audio size and runs two full GPU passes (2pass-full) so your final video lands right on your target MB." />
                      </div>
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

            {/* 4. Interactive 5s / 10s Before / After Preview Card with Live Scene Thumbnail */}
            <section className="rounded-2xl border theme-panel p-4 flex flex-col gap-3 shadow-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Columns2 className="w-4 h-4 theme-accent-icon" />
                  <h2 className="text-xs font-semibold uppercase tracking-wider theme-text-secondary">
                    Before / After Wipe Preview
                  </h2>
                  <InfoTip text="Slide to any scene (live thumbnail updates as you drag!), pick 5s or 10s, and preview Before vs. After. Even if you slide to the very end, it smartly previews the last 5–10 seconds without error." />
                </div>

                <div className="inline-flex rounded-lg theme-inset p-0.5 border">
                  {([5, 10] as const).map((sec) => (
                    <button
                      key={sec}
                      type="button"
                      disabled={isBusy}
                      onClick={() => setPreviewDuration(sec)}
                      className={`px-2 py-0.5 rounded-md text-[11px] font-mono cursor-pointer ${
                        previewDuration === sec
                          ? "border theme-accent-pill font-semibold"
                          : "theme-text-secondary"
                      }`}
                    >
                      {sec}s
                    </button>
                  ))}
                </div>
              </div>

              {metadata && (
                <div className="flex items-center gap-3 theme-inset border rounded-xl p-2.5">
                  {/* Live Scene Thumbnail Scrubber Frame */}
                  <div className="w-28 aspect-video rounded-lg bg-black overflow-hidden border border-zinc-800 shrink-0 relative flex items-center justify-center">
                    {metadata.previewStreamUrl && !thumbVideoError ? (
                      <video
                        ref={thumbVideoRef}
                        src={metadata.previewStreamUrl}
                        muted
                        playsInline
                        preload="metadata"
                        onLoadedMetadata={(e) => {
                          try {
                            e.currentTarget.currentTime = effectivePreviewWindow.start;
                          } catch {
                            // Ignore
                          }
                        }}
                        onError={() => setThumbVideoError(true)}
                        className="w-full h-full object-contain"
                      />
                    ) : (
                      <span className="text-[10px] font-mono text-zinc-400">
                        {formatDuration(effectivePreviewWindow.start)}
                      </span>
                    )}
                  </div>

                  {/* Scene Position Slider + Smart Clamped Window Readout */}
                  <div className="flex-1 min-w-0 flex flex-col gap-1.5">
                    <div className="flex items-center justify-between text-[11px] font-mono">
                      <span className="theme-text-secondary">Scene Window:</span>
                      <span className="theme-accent-text font-semibold">
                        {formatDuration(effectivePreviewWindow.start)} &rarr;{" "}
                        {formatDuration(effectivePreviewWindow.end)}
                        {effectivePreviewWindow.clampedAtEnd ? ` (Last ${effectivePreviewWindow.len.toFixed(0)}s)` : ""}
                      </span>
                    </div>

                    <input
                      type="range"
                      min={0}
                      max={Math.max(0.1, metadata.durationSecs)}
                      step={0.1}
                      disabled={isBusy || metadata.durationSecs <= previewDuration}
                      value={Math.min(metadata.durationSecs, previewSeekSecs)}
                      onChange={(e) => setPreviewSeekSecs(Number(e.target.value))}
                      className="w-full cursor-pointer"
                    />

                    <div className="flex justify-between text-[10px] font-mono theme-text-muted">
                      <span>00:00</span>
                      <span>
                        {metadata.durationSecs <= previewDuration
                          ? "Full Clip Selected"
                          : "Drag to scrub thumbnail"}
                      </span>
                      <span>{formatDuration(metadata.durationSecs)}</span>
                    </div>
                  </div>
                </div>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={!metadata || isBusy || isProbing || Boolean(cliPreview.validationError)}
                  onClick={() => void handleRenderPreview()}
                  className="flex-1 py-2 px-3 rounded-xl text-xs font-semibold border theme-control disabled:opacity-45 flex items-center justify-center gap-2 transition-all cursor-pointer"
                >
                  {activeJob === "preview" ? (
                    <>
                      <Loader2 className="w-4 h-4 theme-accent-icon animate-spin" />
                      Rendering {previewDuration}s Before/After...
                    </>
                  ) : (
                    <>
                      <Eye className="w-4 h-4 theme-accent-icon" />
                      Preview {previewDuration}s Before / After
                    </>
                  )}
                </button>

                {previewInfo && previewBeforeUrl && previewAfterUrl && !isBusy && (
                  <button
                    type="button"
                    onClick={() => setPreviewModalOpen(true)}
                    className="py-2 px-3 rounded-xl text-xs font-semibold border theme-accent-pill cursor-pointer"
                    title="Re-open the last rendered Before/After comparison slider"
                  >
                    Re-open
                  </button>
                )}
              </div>
            </section>

            {/* 5. Post-Render Completion KPI Summary Card */}
            {completedKpi && (
              <section className="rounded-2xl border theme-accent-box p-4 flex flex-col gap-3 shadow-sm">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Award className="w-4 h-4 theme-accent-icon" />
                    <h2 className="text-xs font-bold uppercase tracking-wider theme-accent-text">
                      Render Complete · KPI Summary
                    </h2>
                  </div>
                  {completedKpi.outputPath && (
                    <button
                      type="button"
                      onClick={() => void handleRevealInExplorer(completedKpi.outputPath)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold border theme-accent-pill hover:opacity-90 cursor-pointer"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      Show in Folder
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-3 gap-2">
                  <div className="rounded-xl theme-panel border p-2.5">
                    <span className="text-[10px] uppercase tracking-wider theme-text-muted block">
                      Size Outcome
                    </span>
                    <span className="text-xs font-mono font-bold theme-text-primary block mt-0.5">
                      {completedKpi.sourceSizeMb !== null
                        ? `${completedKpi.sourceSizeMb.toFixed(2)} → `
                        : ""}
                      {completedKpi.outputSizeMb !== null
                        ? `${completedKpi.outputSizeMb.toFixed(2)} MB`
                        : "Done"}
                    </span>
                    {completedKpi.compressionRatioPct !== null && (
                      <span className="text-[11px] font-mono font-semibold theme-accent-text block mt-0.5">
                        {completedKpi.compressionRatioPct <= 100
                          ? `Compressed to ${completedKpi.compressionRatioPct.toFixed(0)}%`
                          : `${completedKpi.compressionRatioPct.toFixed(0)}% (Upscaled Bitrate)`}
                      </span>
                    )}
                  </div>

                  <div className="rounded-xl theme-panel border p-2.5">
                    <span className="text-[10px] uppercase tracking-wider theme-text-muted block">
                      Render Time
                    </span>
                    <span className="text-xs font-mono font-bold theme-text-primary block mt-0.5">
                      {completedKpi.elapsedSecs !== null
                        ? `${completedKpi.elapsedSecs.toFixed(1)}s`
                        : "—"}
                    </span>
                    <span className="text-[11px] font-mono theme-accent-text font-semibold block mt-0.5">
                      {completedKpi.realtimeSpeedX !== null
                        ? `${completedKpi.realtimeSpeedX.toFixed(1)}× Real-Time`
                        : "Zero-Copy GPU"}
                    </span>
                  </div>

                  <div className="rounded-xl theme-panel border p-2.5">
                    <span className="text-[10px] uppercase tracking-wider theme-text-muted block">
                      Avg Throughput
                    </span>
                    <span className="text-xs font-mono font-bold theme-text-primary block mt-0.5">
                      {completedKpi.avgFps !== null
                        ? `${completedKpi.avgFps.toFixed(1)} fps`
                        : "— fps"}
                    </span>
                    <span className="text-[11px] font-mono theme-text-secondary block mt-0.5">
                      {completedKpi.encodedFrames !== null
                        ? `${completedKpi.encodedFrames.toLocaleString()} frames`
                        : "NVENC AV1"}
                    </span>
                  </div>
                </div>

                {completedKpi.appliedUpgrades.length > 0 && (
                  <div className="flex items-center gap-1.5 flex-wrap pt-1">
                    {completedKpi.appliedUpgrades.map((badge) => (
                      <span
                        key={badge}
                        className="text-[10px] font-mono px-2 py-0.5 rounded-md border theme-panel theme-text-primary"
                      >
                        ✓ {badge}
                      </span>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* 6. Live GPU Telemetry, Projected Full-Render KPIs & Start / Cancel Controls */}
            <section className="rounded-2xl border theme-panel p-4 flex flex-col gap-3.5 flex-1 justify-between shadow-xs">
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Activity className="w-4 h-4 theme-accent-icon" />
                    <h2 className="text-xs font-semibold uppercase tracking-wider theme-text-secondary">
                      Hardware Telemetry &amp; Execution
                    </h2>
                  </div>
                  <span className="text-[11px] font-mono theme-text-muted truncate">
                    {progress?.stageLabel
                      ? progress.stageLabel
                      : activeJob === "encode"
                        ? "ENCODING ON NVENC"
                        : activeJob === "preview"
                          ? "RENDERING PREVIEW"
                          : activeJob === "estimate"
                            ? "ESTIMATING KPIs"
                            : "IDLE · READY"}
                  </span>
                </div>

                {/* Projected Full-Render KPIs (Persisted after Preview or Estimate Size) */}
                {projectedKpis && (
                  <div className="rounded-xl border theme-accent-box p-3 flex flex-col gap-2">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-bold uppercase tracking-wider theme-accent-text">
                        Projected Full-Render KPIs
                      </span>
                      {rateMode === "qvbr" && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => {
                            setTargetSizeMb(
                              Math.max(1, Math.round(projectedKpis.projectedTotalMb * 10) / 10),
                            );
                            setRateMode("target_size");
                          }}
                          className="text-[11px] font-medium theme-accent-text underline hover:opacity-80 cursor-pointer"
                        >
                          Lock as 2-Pass Target &rarr;
                        </button>
                      )}
                    </div>

                    <div className="grid grid-cols-3 gap-2">
                      <div className="rounded-lg theme-panel border px-2.5 py-1.5">
                        <span className="text-[10px] uppercase theme-text-muted block">
                          Est. Total Size
                        </span>
                        <span className="text-xs font-mono font-bold theme-accent-text block">
                          {formatMb(projectedKpis.projectedTotalMb)}
                        </span>
                      </div>

                      <div className="rounded-lg theme-panel border px-2.5 py-1.5">
                        <span className="text-[10px] uppercase theme-text-muted block">
                          Avg Bitrate
                        </span>
                        <span className="text-xs font-mono font-bold theme-accent-text block">
                          {projectedKpis.avgVideoKbps.toFixed(0)} kbps
                        </span>
                      </div>

                      <div className="rounded-lg theme-panel border px-2.5 py-1.5">
                        <span className="text-[10px] uppercase theme-text-muted block">
                          Est. Full ETA
                        </span>
                        <span className="text-xs font-mono font-bold theme-accent-text block">
                          {projectedEtaText}
                        </span>
                      </div>
                    </div>
                  </div>
                )}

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
                {cliPreview.twoStageDedup ? "2-Stage Chain" : `${cliPreview.args.length} args`}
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

/** Instant plain-English hover popover tooltip */
function InfoTip({ text }: { text: string }) {
  return (
    <span className="relative inline-flex items-center group">
      <HelpCircle
        tabIndex={0}
        className="w-3.5 h-3.5 theme-text-muted group-hover:opacity-100 opacity-75 cursor-help focus:outline-none"
      />
      <span
        style={{ backgroundColor: "var(--bg-app)", borderColor: "var(--border-strong)" }}
        className="pointer-events-none invisible opacity-0 group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100 transition-opacity duration-150 absolute bottom-full left-1/2 -translate-x-1/2 mb-2 w-72 rounded-xl border shadow-2xl px-3 py-2 text-[11px] font-normal normal-case leading-relaxed theme-text-primary z-50"
      >
        {text}
      </span>
    </span>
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
  tooltip,
  description,
}: {
  checked: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
  icon: React.ReactNode;
  title: string;
  badge: string;
  tooltip: string;
  description: string;
}) {
  return (
    <div
      className={`rounded-xl border p-3 flex items-start gap-2.5 transition-colors ${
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
          <span
            onClick={() => !disabled && onChange(!checked)}
            className="text-xs font-semibold theme-text-primary cursor-pointer"
          >
            {title}
          </span>
          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border theme-accent-pill">
            {badge}
          </span>
          <InfoTip text={tooltip} />
        </div>
        <p className="text-[11px] theme-text-secondary mt-0.5">{description}</p>
      </div>
    </div>
  );
}
