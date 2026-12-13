import { spawn, execSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { accessSync, chmodSync, constants } from "node:fs";
import { createOpusEncoder, PCM_FRAME_BYTES, type Encoder } from "./encoder.js";
import {
  DEFAULT_MAX_VOLUME,
  getConfiguredMaxVolume,
  getDefaultDuckingSettings,
  type DuckingSettings,
} from "../data/config.js";
import type { Logger } from "../logger.js";

// ffmpeg-static is a CJS module that exports the path to the bundled ffmpeg binary.
const require = createRequire(import.meta.url);
const ffmpegPath: string | null = require("ffmpeg-static");

/** Ensure the given binary has execute permission. */
function isExecutable(binPath: string): boolean {
  try {
    accessSync(binPath, constants.X_OK);
    return true;
  } catch {
    try {
      chmodSync(binPath, 0o755);
      accessSync(binPath, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
}

/** Test if an ffmpeg binary actually works by running -version. */
function ffmpegWorks(bin: string): boolean {
  try {
    execSync(`"${bin}" -version`, { timeout: 5000, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolved once at module load.
 *
 * Priority: system FFmpeg → bundled ffmpeg-static.
 *
 * System-installed FFmpeg is always compatible with the running OS/container,
 * while the pre-compiled binary from ffmpeg-static can SIGSEGV in Docker
 * (passes `ffmpeg -version` but crashes during actual audio processing due to
 * incompatible glibc or missing shared libraries).
 */
const resolvedFfmpeg: string = (() => {
  // 1. Prefer system-installed FFmpeg (always compatible with the runtime)
  if (ffmpegWorks("ffmpeg")) {
    return "ffmpeg";
  }

  // 2. Fall back to bundled ffmpeg-static binary
  // On Windows, ffmpeg-static may return a path with backslashes; on Linux/macOS
  // it may return a Windows .exe path if node_modules was copied cross-platform.
  const isWinPath = ffmpegPath ? /\\/.test(ffmpegPath) || ffmpegPath.endsWith(".exe") : false;
  const onWindows = process.platform === "win32";

  if (ffmpegPath && (onWindows === isWinPath)) {
    if (isExecutable(ffmpegPath) && ffmpegWorks(ffmpegPath)) {
      return ffmpegPath;
    }
  }

  // Last resort: always use "ffmpeg" so spawn error is clear, never use a cross-platform path
  return "ffmpeg";
})();

/** Resolve ffmpeg binary: prefer system PATH, fall back to bundled ffmpeg-static. */
function getFfmpegCommand(): string {
  return resolvedFfmpeg;
}

export interface PlayerEvents {
  frame: (opusFrame: Buffer) => void;
  /** A run of frames ended: paused, flushed, out of audio or stopped. */
  speechEnd: () => void;
  trackEnd: () => void;
  error: (err: Error) => void;
}

export type PlayerState = "idle" | "playing" | "paused";
export type ExternallyControlledSourceCloseReason = "closed" | "no-data" | "stalled";

export interface ExternallyControlledSourceCloseEvent {
  source: string;
  input: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  gotData: boolean;
  framesPlayed: number;
  elapsed: number;
  reason: ExternallyControlledSourceCloseReason;
}

const FRAME_DURATION_MS = 20;
const DEFAULT_VOLUME = 8;
const DUCKING_FADE_OUT_MS = 160;
const PCM_SAMPLE_BLOCK_BYTES = 4; // 16-bit stereo
const ENCODED_STREAM_INITIAL_BUFFER_BYTES = PCM_FRAME_BYTES * 50; // 1s of decoded 48kHz stereo PCM
const ENCODED_STREAM_REBUFFER_BYTES = PCM_FRAME_BYTES * 75; // 1.5s of decoded 48kHz stereo PCM
/**
 * Held before sending from a live PCM source. The Soloist capture arrives in
 * 20 ms blocks up to ~25 ms late (45 ms at worst in a 3-minute run); with
 * only one block on hand, a late one leaves a frame with nothing to send.
 * 80 ms kept at least a frame in reserve throughout that run.
 */
const LIVE_PCM_JITTER_BUFFER_BYTES = PCM_FRAME_BYTES * 4; // 80ms
/** Gains this close to 1 pass the PCM through unscaled. */
const UNITY_GAIN = 0.999;
const ENCODED_STREAM_NO_DATA_TIMEOUT_MS = 15_000;
const PCM_STREAM_NO_DATA_TIMEOUT_MS = 10_000;
const EXTERNAL_STREAM_STALL_TIMEOUT_MS = 6_000;
const EXTERNAL_STREAM_STALL_CHECK_INTERVAL_MS = 500;
const FFMPEG_FORCE_KILL_TIMEOUT_MS = 1_500;

/** Raw PCM the encoder takes as-is: 48 kHz, 16-bit little-endian, stereo. */
export const NATIVE_PCM_SAMPLE_RATE = 48_000;

/**
 * Where one playback session's 48 kHz s16le stereo PCM comes from: an ffmpeg
 * process that decodes/resamples, or a caller's stream that already carries
 * PCM in that format and is read directly.
 */
interface PcmSource {
  readonly kind: "ffmpeg" | "direct";
  readonly output: NodeJS.ReadableStream;
  /** Stop producing audio. The source still reports its close once. */
  terminate(reason: string): void;
}

interface PcmSourceHandlers {
  onClose(code: number | null, signal: NodeJS.Signals | null): void;
  onError(err: Error): void;
}

interface PlaybackSessionOptions {
  source: string;
  display: string;
  currentUrl: string;
  seekSeconds: number;
  cleanup?: () => void | Promise<void>;
  initialBufferBytes?: number;
  rebufferBytes?: number;
  /**
   * The source runs in real time on its own clock (a PulseAudio capture). It
   * is never paused: its producer would pile the audio up on its side instead
   * (parec aborts at 96 MB). Audio that arrives while the player is paused is
   * dropped, and after every flush the buffer refills to rebufferBytes before
   * frames go out again.
   */
  live?: boolean;
  suppressTrackEnd?: boolean;
  onSourceClosed?: (event: ExternallyControlledSourceCloseEvent) => void | Promise<void>;
  onSourceFailure?: (err: Error) => void | Promise<void>;
}

/** Read a caller's PCM stream straight into the player, without ffmpeg. */
function createDirectPcmSource(
  input: NodeJS.ReadableStream,
  handlers: PcmSourceHandlers,
  logger: Logger,
): PcmSource {
  let closed = false;
  const finish = (): void => {
    if (closed) return;
    closed = true;
    input.removeListener("end", finish);
    input.removeListener("close", finish);
    handlers.onClose(null, null);
  };
  (input as { unpipe?: () => void }).unpipe?.();
  // Kept for the stream's lifetime: an unhandled 'error' would crash the process.
  input.on("error", (err: Error) => {
    logger.warn({ err }, "PCM input stream error");
    finish();
  });
  input.on("end", finish);
  input.on("close", finish);
  const readable = input as { readableEnded?: boolean; destroyed?: boolean };
  if (readable.readableEnded || readable.destroyed) queueMicrotask(finish);
  return {
    kind: "direct",
    output: input,
    terminate: () => {
      // The stream belongs to the caller, who stops it in its cleanup.
      input.pause();
      queueMicrotask(finish);
    },
  };
}

function clampSample(value: number): number {
  const sample = Math.round(value);
  return sample > 32767 ? 32767 : sample < -32768 ? -32768 : sample;
}

/** Check whether playback depends on a caller-owned streaming source */
function isExternallyControlledAudioSource(source: string): boolean {
  return source === "encoded-stream" || source === "pcm-stream" || source === "pcm-pipe";
}

export interface AudioPlayerOptions {
  maxVolume?: number;
  /** Expected packet loss to the TS server (0-100); tunes the Opus encoder. */
  packetLossPercent?: number;
  /** Opus CBR bitrate in kbps (0 = libopus automatic VBR). */
  voiceBitrateKbps?: number;
}

export class AudioPlayer extends EventEmitter {
  private source: PcmSource | null = null;
  private detachSourceOutput: (() => void) | null = null;
  private ffmpegProcesses = new Set<ChildProcess>();
  private ffmpegKillTimers = new Map<ChildProcess, ReturnType<typeof setTimeout>>();
  private encoder: Encoder;
  private state: PlayerState = "idle";
  private volume = DEFAULT_VOLUME;
  private pcmBuffer: Buffer = Buffer.alloc(0);
  private logger: Logger;
  private frameLoopRunning = false;
  private nextFrameTime = 0;
  private currentUrl = "";
  private seekOffset = 0;
  private framesPlayed = 0; // ground truth: number of 20ms frames sent
  private sessionId = 0;
  private static readonly BUFFER_HIGH_WATER = 960 * 1024; // ~5s of PCM at 48kHz stereo
  private static readonly BUFFER_LOW_WATER = 480 * 1024;  // ~2.5s
  private sourcePaused = false;
  private spawnFailed = false; // true if ffmpeg spawn errored (prevent trackEnd cascade)
  private consecutiveFailures = 0;
  private static readonly MAX_CONSECUTIVE_FAILURES = 3;
  private duckingActive = false;
  private duckingFactor = 1;
  private lastFrameAt = 0;
  private duckingConfig: DuckingSettings = getDefaultDuckingSettings();
  private readonly maxVolume: number;
  private cleanupCurrentSource: (() => void | Promise<void>) | null = null;
  private discardingAudio = false;
  private initialBuffering = false;
  private initialBufferTargetBytes = 0;
  private rebuffering = false;
  private rebufferTargetBytes = 0;
  private liveSource = false;
  private suppressTrackEnd = false;
  /** Frames went out since the last speechEnd. */
  private talking = false;
  /** Gain at the end of the last frame, where the next frame's ramp starts. */
  private lastGain: number | null = null;

  constructor(logger: Logger, options: AudioPlayerOptions = {}) {
    super();
    const encoder = createOpusEncoder({
      packetLossPercent: options.packetLossPercent,
      voiceBitrateKbps: options.voiceBitrateKbps,
    });
    this.encoder = encoder;
    this.logger = logger;
    this.logger.info(
      { bitrate: encoder.bitrate, constantBitrate: encoder.constantBitrate },
      "Opus encoder configured",
    );
    this.maxVolume = getConfiguredMaxVolume({ maxVolume: options.maxVolume ?? DEFAULT_MAX_VOLUME });
    this.volume = Math.min(DEFAULT_VOLUME, this.maxVolume);
  }

  play(url: string, seekSeconds = 0): void {
    const args: string[] = [];

    // BiliBili CDN requires Referer header for audio playback
    if (url.includes("bilivideo") || url.includes("bilibili")) {
      args.push(
        "-headers",
        "Referer: https://www.bilibili.com\r\nUser-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36\r\n"
      );
    }

    args.push(
      "-reconnect", "1",
      "-reconnect_streamed", "1",
      "-reconnect_delay_max", "5",
    );
    if (seekSeconds > 0) {
      args.push("-ss", String(seekSeconds));
    }
    args.push(
      "-i", url,
      "-f", "s16le",
      "-ar", "48000",
      "-ac", "2",
      "-acodec", "pcm_s16le",
      "-",
    );

    this.playWithFfmpegArgs(args, {
      source: "url",
      display: url.slice(0, 80),
      currentUrl: url,
      seekSeconds,
    });
  }

  playPcmPipe(
    pipePath: string,
    options: {
      inputSampleRate?: number;
      seekSeconds?: number;
      cleanup?: () => void | Promise<void>;
    } = {},
  ): void {
    const seekSeconds = options.seekSeconds ?? 0;
    const args: string[] = [];
    if (seekSeconds > 0) {
      args.push("-ss", String(seekSeconds));
    }
    args.push(
      "-f", "s16le",
      "-ar", String(options.inputSampleRate ?? 44100),
      "-ac", "2",
      "-i", pipePath,
      "-f", "s16le",
      "-ar", "48000",
      "-ac", "2",
      "-acodec", "pcm_s16le",
      "-",
    );

    this.playWithFfmpegArgs(args, {
      source: "pcm-pipe",
      display: pipePath,
      currentUrl: `pipe:${pipePath}`,
      seekSeconds,
      cleanup: options.cleanup,
    });
  }

  playPcmStream(
    input: NodeJS.ReadableStream,
    options: {
      inputSampleRate?: number;
      seekSeconds?: number;
      suppressTrackEnd?: boolean;
      onSourceClosed?: (event: ExternallyControlledSourceCloseEvent) => void | Promise<void>;
      onSourceFailure?: (err: Error) => void | Promise<void>;
      cleanup?: () => void | Promise<void>;
    } = {},
  ): void {
    const seekSeconds = options.seekSeconds ?? 0;
    const inputSampleRate = options.inputSampleRate ?? 44100;
    const session: PlaybackSessionOptions = {
      source: "pcm-stream",
      display: "stdin",
      currentUrl: "pipe:stdin",
      seekSeconds,
      cleanup: options.cleanup,
      suppressTrackEnd: options.suppressTrackEnd,
      onSourceClosed: options.onSourceClosed,
      onSourceFailure: options.onSourceFailure,
    };
    // Already in the encoder's format: no decode or resample step needed.
    if (inputSampleRate === NATIVE_PCM_SAMPLE_RATE && seekSeconds <= 0) {
      // Live audio comes in bursts at its own pace; nothing else smooths it.
      this.startSession(
        {
          ...session,
          initialBufferBytes: LIVE_PCM_JITTER_BUFFER_BYTES,
          rebufferBytes: LIVE_PCM_JITTER_BUFFER_BYTES,
          live: true,
        },
        (handlers) => createDirectPcmSource(input, handlers, this.logger),
      );
      return;
    }
    const args: string[] = [];
    if (seekSeconds > 0) {
      args.push("-ss", String(seekSeconds));
    }
    args.push(
      "-f", "s16le",
      "-ar", String(inputSampleRate),
      "-ac", "2",
      "-i", "pipe:0",
      "-f", "s16le",
      "-ar", "48000",
      "-ac", "2",
      "-acodec", "pcm_s16le",
      "-",
    );

    this.playWithFfmpegArgs(args, { ...session, stdin: input });
  }

  playEncodedStream(
    input: NodeJS.ReadableStream,
    options: {
      inputFormat?: string;
      seekSeconds?: number;
      initialBufferBytes?: number;
      rebufferBytes?: number;
      suppressTrackEnd?: boolean;
      onSourceClosed?: (event: ExternallyControlledSourceCloseEvent) => void | Promise<void>;
      onSourceFailure?: (err: Error) => void | Promise<void>;
      cleanup?: () => void | Promise<void>;
    } = {},
  ): void {
    const seekSeconds = options.seekSeconds ?? 0;
    const args: string[] = [];
    if (seekSeconds > 0) {
      args.push("-ss", String(seekSeconds));
    }
    if (options.inputFormat) {
      args.push("-f", options.inputFormat);
    }
    args.push(
      "-i", "pipe:0",
      "-f", "s16le",
      "-ar", "48000",
      "-ac", "2",
      "-acodec", "pcm_s16le",
      "-",
    );

    this.playWithFfmpegArgs(args, {
      source: "encoded-stream",
      display: options.inputFormat ? `stdin:${options.inputFormat}` : "stdin:auto",
      currentUrl: "pipe:stdin",
      seekSeconds,
      cleanup: options.cleanup,
      stdin: input,
      initialBufferBytes: options.initialBufferBytes ?? ENCODED_STREAM_INITIAL_BUFFER_BYTES,
      rebufferBytes: options.rebufferBytes ?? ENCODED_STREAM_REBUFFER_BYTES,
      suppressTrackEnd: options.suppressTrackEnd,
      onSourceClosed: options.onSourceClosed,
      onSourceFailure: options.onSourceFailure,
    });
  }

  private playWithFfmpegArgs(
    args: string[],
    options: PlaybackSessionOptions & { stdin?: NodeJS.ReadableStream },
  ): void {
    // Prevent rapid-fire spawn attempts when ffmpeg is broken
    if (this.consecutiveFailures >= AudioPlayer.MAX_CONSECUTIVE_FAILURES) {
      this.stop();
      this.logger.error(
        { failures: this.consecutiveFailures, ffmpeg: getFfmpegCommand() },
        "Too many consecutive ffmpeg failures — ffmpeg binary may be missing or broken. Stopping playback."
      );
      // The caller's source never got played: let it release what it holds.
      const cleanup = options.cleanup;
      if (cleanup) {
        Promise.resolve()
          .then(() => cleanup())
          .catch((err) => this.logger.warn({ err }, "Playback source cleanup failed"));
      }
      this.emit("error", new Error("ffmpeg unavailable after repeated failures"));
      return;
    }

    this.startSession(options, (handlers) => {
      const ffmpegBin = getFfmpegCommand();
      this.logger.info({ ffmpeg: ffmpegBin }, "Using ffmpeg binary");
      const ffmpeg = spawn(ffmpegBin, args, { stdio: [options.stdin ? "pipe" : "ignore", "pipe", "pipe"] });
      // Prevent stream errors from crashing the process
      if (options.stdin && ffmpeg.stdin) {
        const ffmpegStdin = ffmpeg.stdin;
        (options.stdin as { unpipe?: () => void }).unpipe?.();
        options.stdin.on("error", (err) => {
          this.logger.warn({ err }, "PCM input stream error");
        });
        ffmpegStdin.on("error", (err) => {
          this.logger.warn({ err }, "FFmpeg stdin error");
        });
        options.stdin.pipe(ffmpegStdin);
      }
      return this.wrapFfmpegProcess(ffmpeg, handlers);
    });
  }

  /** Track an ffmpeg process as this session's PCM source. */
  private wrapFfmpegProcess(ffmpeg: ChildProcess, handlers: PcmSourceHandlers): PcmSource {
    this.ffmpegProcesses.add(ffmpeg);
    ffmpeg.stdout!.on("error", (err) => {
      this.logger.warn({ err }, "FFmpeg stdout error");
    });
    ffmpeg.stderr!.on("error", (err) => {
      this.logger.warn({ err }, "FFmpeg stderr error");
    });
    // Log FFmpeg stderr at info level for debugging playback issues
    ffmpeg.stderr!.on("data", (data: Buffer) => {
      const msg = data.toString().trimEnd();
      if (msg.includes("Error") || msg.includes("error") || msg.includes("HTTP") || msg.includes("Opening") || msg.includes("Stream")) {
        this.logger.info({ ffmpegStderr: msg }, "FFmpeg stderr");
      } else {
        this.logger.debug({ stderr: msg }, "FFmpeg stderr");
      }
    });
    ffmpeg.on("close", (code, signal) => {
      this.forgetFfmpegProcess(ffmpeg);
      handlers.onClose(code, signal);
    });
    ffmpeg.on("error", (err) => {
      this.logger.error({ err }, "FFmpeg error");
      this.forgetFfmpegProcess(ffmpeg);
      handlers.onError(err);
    });
    return {
      kind: "ffmpeg",
      output: ffmpeg.stdout!,
      terminate: (reason) => this.terminateFfmpegProcess(ffmpeg, reason),
    };
  }

  /**
   * Run one playback session: buffer the source's PCM for the frame loop and
   * watch it for missing data, stalls and its end, whatever the source is.
   */
  private startSession(
    options: PlaybackSessionOptions,
    createSource: (handlers: PcmSourceHandlers) => PcmSource,
  ): void {
    this.stop();
    this.sessionId++;
    const playSessionId = this.sessionId;
    this.currentUrl = options.currentUrl;
    this.seekOffset = options.seekSeconds;
    this.framesPlayed = 0;
    this.lastFrameAt = 0;
    this.sourcePaused = false;
    this.spawnFailed = false;
    this.cleanupCurrentSource = options.cleanup ?? null;
    this.initialBufferTargetBytes = Math.max(0, options.initialBufferBytes ?? 0);
    this.initialBuffering = this.initialBufferTargetBytes > 0;
    this.rebufferTargetBytes = Math.max(0, options.rebufferBytes ?? 0);
    this.rebuffering = false;
    this.liveSource = options.live === true;
    this.suppressTrackEnd = options.suppressTrackEnd === true;
    let sourceFailureReported = false;
    let sourceCloseReported = false;
    let lastPcmDataAt = 0;
    let gotFirstData = false;
    let source: PcmSource | null = null;
    const isCurrent = (): boolean => this.sessionId === playSessionId && source !== null && this.source === source;
    const closeEvent = (
      reason: ExternallyControlledSourceCloseReason,
      code: number | null = null,
      signal: NodeJS.Signals | null = null,
    ): ExternallyControlledSourceCloseEvent => ({
      source: options.source,
      input: options.display,
      code,
      signal,
      gotData: gotFirstData,
      framesPlayed: this.framesPlayed,
      elapsed: this.getElapsed(),
      reason,
    });
    const reportSuppressedSourceFailure = (err: Error): void => {
      if (sourceFailureReported) return;
      sourceFailureReported = true;
      Promise.resolve()
        .then(() => options.onSourceFailure?.(err))
        .catch((callbackErr) => this.logger.warn({ err: callbackErr }, "Playback source failure callback failed"));
    };
    const reportSuppressedSourceClose = (event: ExternallyControlledSourceCloseEvent): void => {
      if (sourceCloseReported) return;
      sourceCloseReported = true;
      Promise.resolve()
        .then(() => options.onSourceClosed?.(event))
        .catch((callbackErr) => this.logger.warn({ err: callbackErr }, "Playback source close callback failed"));
    };

    this.logger.info(
      { source: options.source, input: options.display, seek: options.seekSeconds },
      "Starting playback",
    );

    const noDataTimeoutMs =
      options.source === "encoded-stream"
        ? ENCODED_STREAM_NO_DATA_TIMEOUT_MS
        : options.source === "pcm-stream" || options.source === "pcm-pipe"
          ? PCM_STREAM_NO_DATA_TIMEOUT_MS
          : 0;
    const noDataTimer = noDataTimeoutMs > 0
      ? setTimeout(() => {
        if (this.sessionId !== playSessionId || gotFirstData || this.state !== "playing") return;
        const err = new Error(`No PCM data received from ${options.source}`);
        this.logger.warn({ source: options.source, input: options.display }, "No PCM data received after playback start");
        this.spawnFailed = true;
        source?.terminate("no-data");
        if (this.suppressTrackEnd) {
          this.logger.warn({ source: options.source }, "Suppressing no-data error for externally controlled playback source");
          reportSuppressedSourceClose(closeEvent("no-data"));
          reportSuppressedSourceFailure(err);
          return;
        }
        this.emit("error", err);
      }, noDataTimeoutMs)
      : null;
    let streamStallTimer: ReturnType<typeof setInterval> | null = null;
    let streamStallReported = false;
    if (isExternallyControlledAudioSource(options.source)) {
      streamStallTimer = setInterval(() => {
        if (this.sessionId !== playSessionId) {
          if (streamStallTimer) clearInterval(streamStallTimer);
          return;
        }
        if (
          streamStallReported ||
          this.state !== "playing" ||
          !isCurrent() ||
          !gotFirstData ||
          lastPcmDataAt <= 0 ||
          this.discardingAudio
        ) {
          return;
        }
        const bufferedBytes = this.getBufferedAudioBytes();
        // Only treat silence as a stall once local playback has drained its playable PCM buffer.
        const waitingForPcm = this.initialBuffering || this.rebuffering || bufferedBytes < PCM_FRAME_BYTES;
        if (!waitingForPcm) return;
        const stalledMs = Date.now() - lastPcmDataAt;
        if (stalledMs < EXTERNAL_STREAM_STALL_TIMEOUT_MS) return;
        streamStallReported = true;
        if (streamStallTimer) clearInterval(streamStallTimer);
        const err = new Error(`No PCM data received from ${options.source} after playback buffer drained`);
        this.logger.warn(
          {
            source: options.source,
            input: options.display,
            stalledMs,
            bufferedBytes,
            initialBuffering: this.initialBuffering,
            rebuffering: this.rebuffering,
            initialTargetBytes: this.initialBufferTargetBytes,
            rebufferTargetBytes: this.rebufferTargetBytes,
            elapsed: this.getElapsed(),
          },
          "Playback stream stalled while waiting for PCM data",
        );
        this.spawnFailed = true;
        if (this.suppressTrackEnd) {
          reportSuppressedSourceClose(closeEvent("stalled"));
          reportSuppressedSourceFailure(err);
        } else {
          this.emit("error", err);
        }
        source?.terminate("stream-stall");
      }, EXTERNAL_STREAM_STALL_CHECK_INTERVAL_MS);
      streamStallTimer.unref?.();
    }

    const handlers: PcmSourceHandlers = {
      onClose: (code, signal) => {
        if (noDataTimer) clearTimeout(noDataTimer);
        if (streamStallTimer) clearInterval(streamStallTimer);
        this.logger.info(
          { source: source?.kind, exitCode: code, signal, gotData: gotFirstData, framesPlayed: this.framesPlayed },
          "Playback source closed",
        );
        if (this.sessionId !== playSessionId) return;
        if (this.suppressTrackEnd) {
          reportSuppressedSourceClose(closeEvent("closed", code, signal));
          reportSuppressedSourceFailure(
            new Error(`Externally controlled source stopped before audio completed (code=${code ?? "null"}, signal=${signal ?? "null"}, gotData=${gotFirstData})`),
          );
        }
        // Signal the frame loop that no more data is coming
        if (this.source === source) this.source = null;
      },
      onError: (err) => {
        if (this.sessionId !== playSessionId) return;
        this.spawnFailed = true;
        this.consecutiveFailures++;
        if (this.source === source) this.source = null;
        this.emit("error", err);
      },
    };

    const current = createSource(handlers);
    source = current;
    this.source = current;
    const onData = (chunk: Buffer): void => {
      if (!isCurrent()) return;
      lastPcmDataAt = Date.now();
      if (!gotFirstData) {
        gotFirstData = true;
        if (noDataTimer) clearTimeout(noDataTimer);
        this.logger.info({ source: current.kind, bytes: chunk.length }, "First PCM data received");
      }
      // A paused live source keeps producing; what it sends meanwhile is stale.
      if (this.discardingAudio || (this.liveSource && this.state === "paused")) {
        this.discardPcmChunk(chunk);
        return;
      }
      this.pcmBuffer = this.pcmBuffer.length > 0 ? Buffer.concat([this.pcmBuffer, chunk]) : chunk;
      if (this.initialBuffering && this.pcmBuffer.length >= this.initialBufferTargetBytes) {
        this.initialBuffering = false;
        this.nextFrameTime = performance.now();
        this.logger.info(
          { bufferedBytes: this.pcmBuffer.length, targetBytes: this.initialBufferTargetBytes },
          "Initial playback buffer filled",
        );
      }
      if (this.rebuffering && this.pcmBuffer.length >= this.rebufferTargetBytes) {
        this.rebuffering = false;
        this.nextFrameTime = performance.now();
        this.logger.info(
          { bufferedBytes: this.pcmBuffer.length, targetBytes: this.rebufferTargetBytes },
          "Playback buffer refilled",
        );
      }
      // Backpressure: stop reading the source while the buffer is too large
      if (this.pcmBuffer.length > AudioPlayer.BUFFER_HIGH_WATER && !this.sourcePaused) {
        if (this.liveSource) {
          // Far behind a source that cannot wait: drop the oldest audio instead.
          const excess = this.pcmBuffer.length - AudioPlayer.BUFFER_LOW_WATER;
          const dropBytes = excess - (excess % PCM_SAMPLE_BLOCK_BYTES);
          this.pcmBuffer = this.pcmBuffer.subarray(dropBytes);
          this.logger.warn({ dropBytes }, "Playback fell behind the live PCM source; dropped the oldest audio");
        } else {
          current.output.pause();
          this.sourcePaused = true;
        }
      }
    };
    current.output.on("data", onData);
    this.detachSourceOutput = () => current.output.removeListener("data", onData);

    this.state = "playing";
    this.startFrameLoop();
  }

  private startFrameLoop(): void {
    if (this.frameLoopRunning) return;
    this.frameLoopRunning = true;
    this.nextFrameTime = performance.now();
    this.scheduleNextFrame();
  }

  private scheduleNextFrame(): void {
    if (!this.frameLoopRunning) return;

    const loopSessionId = this.sessionId;

    this.nextFrameTime += FRAME_DURATION_MS;
    const now = performance.now();
    const delay = Math.max(0, this.nextFrameTime - now);

    setTimeout(() => {
      // Discard callback from a stale play session
      if (loopSessionId !== this.sessionId) return;
      if (!this.frameLoopRunning) return;

      let sent = false;
      if (this.state === "playing") {
        if ((this.initialBuffering || this.rebuffering) && !this.source) {
          // Nothing more is coming: play out what is left instead of waiting.
          this.initialBuffering = false;
          this.rebuffering = false;
        }
        if (this.initialBuffering || this.rebuffering) {
          this.nextFrameTime = performance.now();
        } else if (this.pcmBuffer.length < PCM_FRAME_BYTES && this.source && this.rebufferTargetBytes > 0) {
          this.rebuffering = true;
          this.nextFrameTime = performance.now();
          this.logger.warn(
            { bufferedBytes: this.pcmBuffer.length, targetBytes: this.rebufferTargetBytes },
            "Playback buffer underrun, rebuffering",
          );
        } else {
          sent = this.sendNextFrame();
        }
      } else if (this.state === "paused") {
        this.nextFrameTime = performance.now();
      }
      if (!sent) this.endSpeech();

      if (!this.source && this.pcmBuffer.length < PCM_FRAME_BYTES) {
        this.frameLoopRunning = false;
        this.endSpeech();
        if (this.state !== "idle") {
          this.state = "idle";
          // Don't emit trackEnd if the source failed — prevents infinite retry cascade
          if (this.spawnFailed) {
            this.logger.warn("Suppressing trackEnd due to playback source failure");
          } else if (this.suppressTrackEnd) {
            this.logger.warn("Suppressing trackEnd for externally controlled playback source");
          } else {
            this.consecutiveFailures = 0; // Reset on successful track completion
            this.emit("trackEnd");
          }
        }
        return;
      }

      this.scheduleNextFrame();
    }, delay);
  }

  /** Send one frame from the buffer. True if a frame went out. */
  private sendNextFrame(): boolean {
    if (this.pcmBuffer.length < PCM_FRAME_BYTES) return false;

    const pcmFrame = this.pcmBuffer.subarray(0, PCM_FRAME_BYTES);
    this.pcmBuffer = this.pcmBuffer.subarray(PCM_FRAME_BYTES);

    // Backpressure: read the source again once the buffer drains below low-water mark
    if (this.pcmBuffer.length < AudioPlayer.BUFFER_LOW_WATER) {
      this.resumeSourceOutput();
    }

    try {
      const adjusted = this.applyVolume(pcmFrame);
      const opusFrame = this.encoder.encode(adjusted);
      this.talking = true;
      this.emit("frame", opusFrame);
      this.framesPlayed++;
      this.lastFrameAt = Date.now();

      if (this.framesPlayed === 1) {
        this.logger.info({ opusBytes: opusFrame.length }, "First audio frame encoded and emitted");
      }
      // Log every ~10 seconds (500 frames * 20ms = 10s)
      if (this.framesPlayed % 500 === 0) {
        this.logger.debug({ framesPlayed: this.framesPlayed, elapsed: this.getElapsed() }, "Playback progress");
      }
      return true;
    } catch (err) {
      this.logger.error({ err }, "Error encoding/sending audio frame");
      this.emit("error", err as Error);
      return false;
    }
  }

  /** Tell listeners the frames stopped, once per run of frames. */
  private endSpeech(): void {
    if (!this.talking) return;
    this.talking = false;
    this.emit("speechEnd");
  }

  /**
   * Scale one frame by volume × ducking. The gain moves linearly across the
   * frame from where the last frame ended, so volume and ducking changes
   * glide instead of stepping every 20 ms (an audible click or zipper).
   */
  private applyVolume(pcm: Buffer): Buffer {
    const target = this.getVolumeFactor();
    const start = this.lastGain ?? target;
    this.lastGain = target;
    // Encoded synchronously and never written to afterwards: no copy needed.
    if (start >= UNITY_GAIN && target >= UNITY_GAIN) return pcm;
    const out = Buffer.alloc(pcm.length);
    const sampleFrames = Math.floor(pcm.length / PCM_SAMPLE_BLOCK_BYTES);
    const step = sampleFrames > 0 ? (target - start) / sampleFrames : 0;
    let gain = start;
    for (let i = 0; i + PCM_SAMPLE_BLOCK_BYTES <= pcm.length; i += PCM_SAMPLE_BLOCK_BYTES) {
      gain += step;
      out.writeInt16LE(clampSample(pcm.readInt16LE(i) * gain), i);
      out.writeInt16LE(clampSample(pcm.readInt16LE(i + 2) * gain), i + 2);
    }
    return out;
  }

  private getVolumeFactor(): number {
    const targetDuckingFactor =
      this.duckingConfig.enabled && this.duckingActive
        ? this.duckingConfig.volumePercent / 100
        : 1;
    if (this.duckingFactor !== targetDuckingFactor) {
      const fadeMs =
        this.duckingConfig.enabled && this.duckingActive
          ? DUCKING_FADE_OUT_MS
          : Math.max(1, this.duckingConfig.recoveryMs);
      const maxStep = FRAME_DURATION_MS / fadeMs;
      if (this.duckingFactor < targetDuckingFactor) {
        this.duckingFactor = Math.min(targetDuckingFactor, this.duckingFactor + maxStep);
      } else {
        this.duckingFactor = Math.max(targetDuckingFactor, this.duckingFactor - maxStep);
      }
    }
    return (this.volume / 100) * this.duckingFactor;
  }

  /** Actual elapsed time in seconds (ground truth from frame count) */
  getElapsed(): number {
    return this.seekOffset + (this.framesPlayed * FRAME_DURATION_MS) / 1000;
  }

  seek(seconds: number): void {
    if (!this.currentUrl) return;
    // Reject NaN/Infinity/negative — the HTTP layer validates too, but a
    // bad value here would poison seekOffset and leave getElapsed()
    // returning NaN until the track ends.
    if (!Number.isFinite(seconds) || seconds < 0) {
      this.logger.warn({ seek: seconds }, "Ignoring invalid seek position");
      return;
    }
    this.logger.info({ seek: seconds }, "Seeking");
    this.play(this.currentUrl, seconds);
  }

  markSeek(seconds: number): void {
    if (!Number.isFinite(seconds) || seconds < 0) {
      this.logger.warn({ seek: seconds }, "Ignoring invalid seek position");
      return;
    }
    this.seekOffset = seconds;
    this.framesPlayed = 0;
    this.nextFrameTime = performance.now();
  }

  flushBufferedAudio(): void {
    const remainder = this.pcmBuffer.length % PCM_SAMPLE_BLOCK_BYTES;
    this.pcmBuffer = remainder === 0
      ? Buffer.alloc(0)
      : this.pcmBuffer.subarray(this.pcmBuffer.length - remainder);
    this.resumeSourceOutput();
    this.nextFrameTime = performance.now();
    this.refillIfLive();
  }

  /** A live source starts again from an empty buffer: refill before sending. */
  private refillIfLive(): void {
    if (this.liveSource && this.source && this.pcmBuffer.length < this.rebufferTargetBytes) {
      this.rebuffering = true;
    }
  }

  private resumeSourceOutput(): void {
    if (this.sourcePaused && this.source) {
      this.source.output.resume();
    }
    this.sourcePaused = false;
  }

  private discardPcmChunk(chunk: Buffer): void {
    const merged = this.pcmBuffer.length > 0
      ? Buffer.concat([this.pcmBuffer, chunk])
      : chunk;
    const remainder = merged.length % PCM_SAMPLE_BLOCK_BYTES;
    this.pcmBuffer = remainder === 0
      ? Buffer.alloc(0)
      : merged.subarray(merged.length - remainder);
    this.resumeSourceOutput();
    this.nextFrameTime = performance.now();
  }

  setDiscardingAudio(discarding: boolean): void {
    if (this.discardingAudio === discarding) return;
    this.discardingAudio = discarding;
    if (discarding) {
      this.flushBufferedAudio();
      this.logger.info("Discarding PCM output");
    } else {
      this.nextFrameTime = performance.now();
      this.refillIfLive();
      this.logger.info("Resuming PCM output");
    }
  }

  getSeekOffset(): number {
    return this.seekOffset;
  }

  getBufferedAudioBytes(): number {
    return this.pcmBuffer.length - (this.pcmBuffer.length % PCM_SAMPLE_BLOCK_BYTES);
  }

  pause(): void {
    if (this.state === "playing") {
      this.state = "paused";
      this.logger.debug("Playback paused");
    }
  }

  resume(): void {
    if (this.state === "paused") {
      this.state = "playing";
      this.nextFrameTime = performance.now();
      this.refillIfLive();
      this.logger.debug("Playback resumed");
    }
  }

  stop(options: { skipCleanup?: boolean } = {}): void {
    this.sessionId++;
    this.frameLoopRunning = false;
    this.endSpeech();
    this.detachSourceOutput?.();
    this.detachSourceOutput = null;
    if (this.source) {
      this.source.terminate("stop");
      this.source = null;
    }
    const cleanup = options.skipCleanup ? null : this.cleanupCurrentSource;
    this.cleanupCurrentSource = null;
    if (cleanup) {
      Promise.resolve()
        .then(() => cleanup())
        .catch((err) => this.logger.warn({ err }, "Playback source cleanup failed"));
    }
    this.pcmBuffer = Buffer.alloc(0);
    this.sourcePaused = false;
    this.spawnFailed = false;
    this.state = "idle";
    this.currentUrl = "";
    this.seekOffset = 0;
    this.framesPlayed = 0;
    this.lastFrameAt = 0;
    this.duckingFactor = 1;
    this.discardingAudio = false;
    this.initialBuffering = false;
    this.initialBufferTargetBytes = 0;
    this.rebuffering = false;
    this.rebufferTargetBytes = 0;
    this.liveSource = false;
    this.suppressTrackEnd = false;
    this.lastGain = null;
  }

  private terminateFfmpegProcess(process: ChildProcess, reason: string): void {
    if (!this.ffmpegProcesses.has(process)) return;

    // Close all stdio streams first so pipe-based ffmpeg inputs can observe EOF.
    process.stdin?.destroy();
    process.stdout?.destroy();
    process.stderr?.destroy();

    if (process.exitCode === null && process.signalCode === null && !process.killed) {
      process.kill("SIGTERM");
    }

    if (!this.ffmpegKillTimers.has(process)) {
      const timer = setTimeout(() => {
        if (!this.ffmpegProcesses.has(process)) return;
        if (process.exitCode === null && process.signalCode === null) {
          this.logger.warn({ pid: process.pid, reason }, "Force killing stuck FFmpeg process");
          process.kill("SIGKILL");
        }
      }, FFMPEG_FORCE_KILL_TIMEOUT_MS);
      timer.unref?.();
      this.ffmpegKillTimers.set(process, timer);
    }
  }

  private forgetFfmpegProcess(process: ChildProcess): void {
    this.ffmpegProcesses.delete(process);
    const timer = this.ffmpegKillTimers.get(process);
    if (timer) clearTimeout(timer);
    this.ffmpegKillTimers.delete(process);
  }

  /** Reset the consecutive failure counter (e.g. after user action) */
  resetFailures(): void {
    this.consecutiveFailures = 0;
  }

  setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(this.maxVolume, vol));
  }

  setDuckingActive(active: boolean): void {
    this.duckingActive = active;
  }

  setDuckingConfig(config: DuckingSettings): void {
    this.duckingConfig = { ...config };
    if (!config.enabled) {
      this.duckingActive = false;
    }
  }

  getVolume(): number {
    return this.volume;
  }

  getState(): PlayerState {
    return this.state;
  }

  getLastFrameAt(): number {
    return this.lastFrameAt;
  }

  waitForNextFrame(timeoutMs: number): Promise<boolean> {
    const startedFrameAt = this.lastFrameAt;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    return new Promise((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const finish = (result: boolean): void => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        this.off("frame", onFrame);
        resolve(result);
      };

      const poll = (): void => {
        if (this.lastFrameAt > startedFrameAt) {
          finish(true);
          return;
        }
        if (Date.now() >= deadline) {
          finish(false);
          return;
        }
        timer = setTimeout(poll, Math.min(50, deadline - Date.now()));
      };

      const onFrame = (): void => finish(true);
      this.on("frame", onFrame);
      poll();
    });
  }
}
