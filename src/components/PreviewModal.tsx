import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Columns2,
  ExternalLink,
  Pause,
  Play,
  X,
} from "lucide-react";
import { formatDuration, formatMb } from "../lib/format";
import type { PreviewRenderResult } from "../types";

interface PreviewModalProps {
  info: PreviewRenderResult;
  beforeUrl: string;
  afterUrl: string;
  onClose: () => void;
  onOpenExternal: () => void;
}

export default function PreviewModal({
  info,
  beforeUrl,
  afterUrl,
  onClose,
  onOpenExternal,
}: PreviewModalProps) {
  const beforeRef = useRef<HTMLVideoElement | null>(null);
  const afterRef = useRef<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  const [splitPct, setSplitPct] = useState<number>(50);
  const [isDraggingSplit, setIsDraggingSplit] = useState<boolean>(false);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [duration, setDuration] = useState<number>(info.durationSecs || 5);

  const effectiveFps = Math.max(1, info.afterFps || info.beforeFps || 24);
  const frameStep = 1 / effectiveFps;
  const totalFrames = Math.max(1, Math.round(duration * effectiveFps));
  const currentFrame = Math.min(
    totalFrames,
    Math.max(1, Math.floor(currentTime * effectiveFps) + 1),
  );

  const syncBeforeToAfter = useCallback((targetTime: number) => {
    const b = beforeRef.current;
    if (!b) return;
    if (Math.abs(b.currentTime - targetTime) > 0.03) {
      b.currentTime = Math.min(b.duration || targetTime, targetTime);
    }
  }, []);

  const seekBoth = useCallback(
    (nextTime: number) => {
      const a = afterRef.current;
      const b = beforeRef.current;
      if (!a || !b) return;
      const maxDur = a.duration && Number.isFinite(a.duration) ? a.duration : duration;
      const clamped = Math.max(0, Math.min(maxDur, nextTime));
      a.pause();
      b.pause();
      setIsPlaying(false);
      a.currentTime = clamped;
      b.currentTime = Math.min(
        b.duration && Number.isFinite(b.duration) ? b.duration : clamped,
        clamped,
      );
      setCurrentTime(clamped);
    },
    [duration],
  );

  const togglePlay = useCallback(async () => {
    const a = afterRef.current;
    const b = beforeRef.current;
    if (!a || !b) return;

    if (isPlaying) {
      a.pause();
      b.pause();
      setIsPlaying(false);
    } else {
      if (a.ended || a.currentTime >= (a.duration || duration) - 0.02) {
        a.currentTime = 0;
        b.currentTime = 0;
      } else {
        b.currentTime = a.currentTime;
      }
      try {
        await Promise.all([a.play(), b.play()]);
        setIsPlaying(true);
      } catch {
        setIsPlaying(false);
      }
    }
  }, [isPlaying, duration]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === " ") {
        e.preventDefault();
        void togglePlay();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        seekBoth(currentTime - frameStep);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        seekBoth(currentTime + frameStep);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, togglePlay, seekBoth, currentTime, frameStep]);

  const updateSplitFromClientX = (clientX: number) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    setSplitPct(Math.max(0, Math.min(100, pct)));
  };

  const etaDisplay =
    info.kpis.estimatedEtaSecs < 60
      ? `~${info.kpis.estimatedEtaSecs.toFixed(1)}s`
      : `~${formatDuration(info.kpis.estimatedEtaSecs)}`;

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4">
      <div
        className="w-full max-w-6xl rounded-2xl border theme-panel shadow-2xl flex flex-col overflow-hidden max-h-[95vh]"
        style={{ backgroundColor: "var(--bg-app)" }}
      >
        {/* Modal Header with Green Projected Full-Render KPIs above Resolution KPIs */}
        <div className="px-4 py-3 border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <Columns2 className="w-4 h-4 theme-accent-icon mt-1 shrink-0" />
            <div className="flex flex-col gap-0.5">
              {/* Green Projected Full-Render KPI Bar directly above resolution line */}
              <div className="text-xs font-mono font-bold theme-accent-text flex flex-wrap items-center gap-x-3 gap-y-0.5">
                <span>Est. Full File Size: {formatMb(info.kpis.projectedTotalMb)}</span>
                <span>&middot;</span>
                <span>Avg Bitrate: {info.kpis.avgVideoKbps.toFixed(0)} kbps</span>
                <span>&middot;</span>
                <span>
                  Est. Full Render ETA: {etaDisplay} ({info.kpis.sampleFps.toFixed(1)} fps)
                </span>
              </div>

              {/* Existing Slice & Resolution Details below */}
              <p className="text-[11px] theme-text-secondary font-mono">
                Slice {formatDuration(info.seekSecs)} &rarr;{" "}
                {formatDuration(info.seekSecs + info.durationSecs)} ({info.durationSecs.toFixed(0)}s)
                {"  |  "}Before: {info.beforeWidth}×{info.beforeHeight} (
                {info.beforeFps.toFixed(1)} fps) &rarr; After: {info.afterWidth}×{info.afterHeight} (
                {info.afterFps.toFixed(1)} fps · Slice {info.afterSizeMb.toFixed(2)} MB)
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onOpenExternal}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border theme-accent-pill hover:opacity-90 cursor-pointer"
              title="Open the rendered After MP4 sample in your default Windows video player"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              Open in Video Player
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg border theme-control cursor-pointer"
              title="Close Preview (Esc) — Projected KPIs stay visible in Hardware Telemetry"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Interactive Split-Screen Video Stage */}
        <div className="flex-1 bg-black/95 flex items-center justify-center p-3 overflow-hidden select-none">
          <div
            ref={stageRef}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              setIsDraggingSplit(true);
              updateSplitFromClientX(e.clientX);
            }}
            onPointerMove={(e) => {
              if (isDraggingSplit) {
                updateSplitFromClientX(e.clientX);
              }
            }}
            onPointerUp={(e) => {
              if (isDraggingSplit) {
                e.currentTarget.releasePointerCapture(e.pointerId);
                setIsDraggingSplit(false);
              }
            }}
            style={{
              aspectRatio: `${info.afterWidth || 16} / ${info.afterHeight || 9}`,
            }}
            className="relative max-h-[62vh] max-w-full w-auto h-auto mx-auto cursor-ew-resize overflow-hidden rounded-lg border border-zinc-800"
          >
            {/* Invisible sizing spacer */}
            <video
              src={afterUrl}
              muted
              playsInline
              className="opacity-0 pointer-events-none max-h-[62vh] max-w-full w-auto h-auto block"
            />

            {/* Bottom Full Layer: AFTER (RTX Enhanced) */}
            <video
              ref={afterRef}
              src={afterUrl}
              muted
              loop
              playsInline
              preload="auto"
              onLoadedMetadata={(e) => {
                const d = e.currentTarget.duration;
                if (d && Number.isFinite(d)) setDuration(d);
              }}
              onTimeUpdate={(e) => {
                const t = e.currentTarget.currentTime;
                setCurrentTime(t);
                if (isPlaying) {
                  syncBeforeToAfter(t);
                }
              }}
              onEnded={() => setIsPlaying(false)}
              className="absolute inset-0 w-full h-full object-contain pointer-events-none"
            />

            {/* Top Clipped Layer: BEFORE (Original Source) */}
            <video
              ref={beforeRef}
              src={beforeUrl}
              muted
              loop
              playsInline
              preload="auto"
              style={{
                clipPath: `inset(0 ${100 - splitPct}% 0 0)`,
              }}
              className="absolute inset-0 w-full h-full object-contain pointer-events-none"
            />

            {/* Corner Labels */}
            <div className="absolute top-3 left-3 px-2.5 py-1 rounded-md bg-black/75 border border-white/15 text-[11px] font-mono text-zinc-200 pointer-events-none">
              BEFORE · {info.beforeWidth}×{info.beforeHeight}
            </div>
            <div className="absolute top-3 right-3 px-2.5 py-1 rounded-md bg-black/75 border border-emerald-400/40 text-[11px] font-mono text-emerald-300 pointer-events-none">
              AFTER · {info.afterWidth}×{info.afterHeight}
            </div>

            {/* Vertical Draggable Wipe Divider */}
            <div
              style={{ left: `${splitPct}%` }}
              className="absolute inset-y-0 -translate-x-1/2 w-0.5 bg-white shadow-[0_0_10px_rgba(0,0,0,0.9)] pointer-events-none flex items-center justify-center"
            >
              <div className="w-7 h-7 rounded-full bg-white text-zinc-950 shadow-lg flex items-center justify-center font-bold text-xs">
                &#8596;
              </div>
            </div>
          </div>
        </div>

        {/* Bottom Frame-by-Frame Scrub & Playback Controls */}
        <div className="px-4 py-3 border-t border-[var(--border-subtle)] flex flex-col gap-2">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => void togglePlay()}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold theme-cta inline-flex items-center gap-1.5 cursor-pointer shrink-0"
              title="Play / Pause synchronized comparison (Space)"
            >
              {isPlaying ? (
                <>
                  <Pause className="w-3.5 h-3.5 fill-current" />
                  Pause
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5 fill-current" />
                  Play
                </>
              )}
            </button>

            <div className="inline-flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => seekBoth(currentTime - frameStep)}
                className="px-2 py-1.5 rounded-lg text-xs border theme-control inline-flex items-center gap-0.5 cursor-pointer"
                title="Previous frame (Left Arrow)"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                -1f
              </button>
              <button
                type="button"
                onClick={() => seekBoth(currentTime + frameStep)}
                className="px-2 py-1.5 rounded-lg text-xs border theme-control inline-flex items-center gap-0.5 cursor-pointer"
                title="Next frame (Right Arrow)"
              >
                +1f
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>

            <input
              type="range"
              min={0}
              max={duration}
              step={frameStep}
              value={Math.min(duration, currentTime)}
              onChange={(e) => seekBoth(Number(e.target.value))}
              className="flex-1 cursor-pointer"
            />

            <span className="text-xs font-mono theme-text-secondary shrink-0 min-w-[165px] text-right">
              Frame {currentFrame}/{totalFrames} · {currentTime.toFixed(2)}s / {duration.toFixed(2)}s
            </span>
          </div>

          <div className="flex items-center justify-between text-[11px] theme-text-muted">
            <span>
              Drag left/right anywhere on the video to wipe Before vs. After · Drag bottom slider (or ← / → keys) to inspect frame-by-frame.
            </span>
            <span className="font-mono">Wipe: {splitPct.toFixed(0)}%</span>
          </div>
        </div>
      </div>
    </div>
  );
}
