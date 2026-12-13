import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import type { AudioPlayer, ExternallyControlledSourceCloseEvent } from "../audio/player.js";
import type { BotConfig } from "../data/config.js";
import type { Logger } from "../logger.js";
import type { Song } from "./provider.js";
import type { SpotifyPlaybackBackend } from "./spotify-playback.js";

/**
 * Spotify playback through Spotify Soloist, the official headless Connect
 * client. Soloist runs as its own service, renders into a PulseAudio null
 * sink, and is driven over its local WebSocket API. This engine captures the
 * sink's monitor with `parec` and feeds the PCM to the bot's AudioPlayer.
 *
 * Soloist has no end-of-track event and always continues with autoplay, so a
 * track counts as finished when Soloist moves to another item or goes idle;
 * the bot then pauses Soloist and advances its own queue.
 */

export const SOLOIST_SAMPLE_RATE = 48_000;
export const SOLOIST_DEFAULT_WS_URL = "ws://127.0.0.1:9090";
export const SOLOIST_DEFAULT_PULSE_SERVER = "unix:/run/tsbot-pulse/native";
export const SOLOIST_DEFAULT_PULSE_SOURCE = "soloist_sink.monitor";

const CONNECT_TIMEOUT_MS = 4_000;
const COMMAND_TIMEOUT_MS = 4_000;
const START_CONFIRM_MS = 1_500;
const START_TIMEOUT_MS = 12_000;
const SEEK_CONFIRM_MS = 3_000;
const RESUME_CONFIRM_MS = 4_000;
const SEEK_TOLERANCE_MS = 1_500;
const PAUSED_NEAR_END_MS = 2_000;
const MAX_CAPTURE_RESTARTS = 3;
// Soloist restarts in a few seconds; give it this long before skipping the track.
const RECOVERY_GIVE_UP_MS = 45_000;
const RECONNECT_DELAY_MS = 2_000;
const PLAYBACK_VOLUME = 100;
/**
 * PulseAudio latency asked for by the capture; the null sink then renders in
 * blocks this size. 20 ms blocks arrive within ~25 ms of each other (p99 27,
 * max 45 over 3 minutes), so the player's 80 ms live buffer never ran dry.
 * Soloist writes about 1 s ahead into its stream, so it is never starved.
 */
export const SOLOIST_CAPTURE_LATENCY_MS = 20;

export type SoloistPlaybackStatus = "idle" | "playing" | "paused" | "buffering";

export interface SoloistPosition {
  position_ms: number;
  timestamp_ms: number;
  speed: number;
}

export interface SoloistSnapshot {
  loggedIn: boolean;
  isActive: boolean;
  status: SoloistPlaybackStatus;
  itemUri: string | null;
  durationMs: number;
  position: SoloistPosition | null;
  volume: number | null;
}

export type SoloistEvent = { type: string } & Record<string, unknown>;

export function createSoloistSnapshot(): SoloistSnapshot {
  return {
    loggedIn: false,
    isActive: false,
    status: "idle",
    itemUri: null,
    durationMs: 0,
    position: null,
    volume: null,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function parseStatus(value: unknown): SoloistPlaybackStatus | null {
  return value === "idle" || value === "playing" || value === "paused" || value === "buffering"
    ? value
    : null;
}

function parsePosition(value: unknown): SoloistPosition | null {
  const record = asRecord(value);
  if (!record) return null;
  const position = Number(record.position_ms);
  const timestamp = Number(record.timestamp_ms);
  const speed = Number(record.speed);
  if (!Number.isFinite(position) || !Number.isFinite(timestamp)) return null;
  return { position_ms: position, timestamp_ms: timestamp, speed: Number.isFinite(speed) ? speed : 0 };
}

function parseItem(value: unknown): { uri: string | null; durationMs: number } {
  const item = asRecord(value);
  const uri = typeof item?.uri === "string" && item.uri ? item.uri : null;
  const playback = asRecord(asRecord(item?.decorations)?.playback);
  const duration = Number(playback?.duration_ms);
  return { uri, durationMs: Number.isFinite(duration) && duration > 0 ? duration : 0 };
}

/** Fold one Soloist WebSocket event into the playback snapshot. */
export function applySoloistEvent(snapshot: SoloistSnapshot, event: SoloistEvent): SoloistSnapshot {
  const next = { ...snapshot };
  switch (event.type) {
    case "auth_state":
      next.loggedIn = event.logged_in === true;
      next.isActive = event.is_active === true;
      break;
    case "device_changed":
      next.isActive = event.is_active === true;
      break;
    case "playback_state": {
      next.status = parseStatus(event.status) ?? next.status;
      const item = parseItem(event.item);
      next.itemUri = item.uri;
      next.durationMs = item.durationMs;
      next.position = parsePosition(event.position) ?? next.position;
      if (typeof event.is_active === "boolean") next.isActive = event.is_active;
      if (typeof event.volume === "number") next.volume = event.volume;
      // A playback snapshot is only sent to a logged-in client.
      next.loggedIn = true;
      break;
    }
    case "playback_changed":
      next.status = parseStatus(event.status) ?? next.status;
      break;
    case "track_changed": {
      const item = parseItem(event.item);
      next.itemUri = item.uri;
      next.durationMs = item.durationMs;
      break;
    }
    case "position_sync":
      next.position = parsePosition(event.position) ?? next.position;
      break;
    case "volume_changed":
      if (typeof event.volume === "number") next.volume = event.volume;
      break;
    default:
      break;
  }
  return next;
}

/** Current playback position extrapolated from Soloist's last position anchor. */
export function estimateSoloistPositionMs(position: SoloistPosition | null, nowMs: number): number {
  if (!position) return 0;
  const drift = position.speed > 0 ? Math.max(0, nowMs - position.timestamp_ms) * position.speed : 0;
  return Math.max(0, position.position_ms + drift);
}

export type SoloistTrackDecision = "continue" | "end" | "taken-over";

/**
 * Decide whether the bot's current Spotify track is over, given Soloist's
 * state before and after an event.
 */
export function decideSoloistTrackProgress(params: {
  trackUri: string;
  durationMs: number;
  previous: SoloistSnapshot;
  next: SoloistSnapshot;
  pausedByBot: boolean;
  nowMs: number;
}): SoloistTrackDecision {
  const { trackUri, durationMs, previous, next, pausedByBot, nowMs } = params;
  // Another Spotify client took playback over: hand control back, don't skip.
  if (previous.isActive && !next.isActive) return "taken-over";
  if (next.itemUri && next.itemUri !== trackUri) return "end";
  // Status rules fire only on the transition, so a later unrelated event
  // (say, the ack of a resume) can't re-judge a pause that was fine.
  if (next.status === "idle" && previous.status !== "idle") return "end";
  if (next.status === "paused" && previous.status !== "paused" && !pausedByBot && durationMs > 0) {
    const remaining = durationMs - estimateSoloistPositionMs(next.position, nowMs);
    if (remaining <= PAUSED_NEAR_END_MS) return "end";
  }
  return "continue";
}

export interface SoloistSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  on(event: "open", listener: () => void): unknown;
  on(event: "message", listener: (data: unknown) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
}

const SOCKET_OPEN = 1;

/** Connection to Soloist's local WebSocket API with a live state snapshot. */
export class SoloistControlClient extends EventEmitter {
  private socket: SoloistSocketLike | null = null;
  private connecting: Promise<void> | null = null;
  private commandChain: Promise<unknown> = Promise.resolve();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private keepConnected = false;
  private hasConnected = false;
  private closed = false;
  snapshot: SoloistSnapshot = createSoloistSnapshot();

  constructor(
    private readonly url: string,
    private readonly logger: Logger,
    private readonly createSocket: (url: string) => SoloistSocketLike,
  ) {
    super();
  }

  isConnected(): boolean {
    return this.socket?.readyState === SOCKET_OPEN;
  }

  /** Connect (if needed) and wait for Soloist's initial auth snapshot. */
  async ensureConnected(): Promise<void> {
    this.closed = false;
    this.keepConnected = true;
    if (this.isConnected()) return;
    if (!this.connecting) {
      this.connecting = this.openSocket().finally(() => {
        this.connecting = null;
      });
    }
    await this.connecting;
  }

  /** Whether a connection was lost and has not come back yet. */
  isReconnecting(): boolean {
    return this.keepConnected && !this.closed && !this.isConnected();
  }

  private openSocket(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const socket = this.createSocket(this.url);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.close();
        reject(new Error(`Timed out connecting to Soloist at ${this.url}`));
      }, CONNECT_TIMEOUT_MS);
      const settle = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      let opened = false;
      socket.on("message", (data) => {
        const event = this.parseMessage(data);
        if (!event) return;
        this.handleEvent(event);
        if (event.type === "auth_state" && !settled) {
          opened = true;
          settle();
          if (this.hasConnected) this.emit("reconnected");
          this.hasConnected = true;
        }
      });
      socket.on("error", (err) => {
        this.logger.debug({ err }, "Soloist socket error");
        settle(err);
      });
      socket.on("close", () => {
        if (this.socket === socket) {
          this.socket = null;
          // A failed attempt is retried by whoever made it; only a live
          // connection that dropped counts as a disconnect.
          if (opened) {
            this.snapshot = { ...this.snapshot, isActive: false };
            this.emit("disconnected");
            this.scheduleReconnect();
          }
        }
        settle(new Error("Soloist socket closed"));
      });
      this.socket = socket;
    });
  }

  private scheduleReconnect(): void {
    if (this.closed || !this.keepConnected || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed || this.isConnected()) return;
      this.ensureConnected().then(
        () => this.logger.info("Reconnected to Soloist"),
        (err) => {
          this.logger.debug({ err }, "Soloist reconnect failed");
          this.scheduleReconnect();
        },
      );
    }, RECONNECT_DELAY_MS);
    this.reconnectTimer.unref?.();
  }

  private parseMessage(data: unknown): SoloistEvent | null {
    try {
      const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
      const parsed = JSON.parse(text) as unknown;
      const record = asRecord(parsed);
      return record && typeof record.type === "string" ? (record as SoloistEvent) : null;
    } catch (err) {
      this.logger.debug({ err }, "Ignoring unparseable Soloist message");
      return null;
    }
  }

  private handleEvent(event: SoloistEvent): void {
    const previous = this.snapshot;
    this.snapshot = applySoloistEvent(previous, event);
    this.emit("event", event, previous, this.snapshot);
  }

  /**
   * Send a command and wait for Soloist to accept it. Soloist's replies carry
   * no request id, so commands are sent one at a time.
   */
  command(command: string, fields: Record<string, unknown> = {}): Promise<void> {
    const run = this.commandChain.then(() => this.sendAndAwait(command, fields));
    this.commandChain = run.catch(() => undefined);
    return run;
  }

  private sendAndAwait(command: string, fields: Record<string, unknown>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const socket = this.socket;
      if (!socket || socket.readyState !== SOCKET_OPEN) {
        reject(new Error(`Soloist is not connected (command ${command})`));
        return;
      }
      const cleanup = (): void => {
        clearTimeout(timer);
        this.off("event", onEvent);
        this.off("disconnected", onDisconnected);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Soloist did not acknowledge ${command}`));
      }, COMMAND_TIMEOUT_MS);
      const onEvent = (event: SoloistEvent): void => {
        if (event.type === "command_result" && event.command === command) {
          cleanup();
          resolve();
        } else if (event.type === "error") {
          cleanup();
          reject(new Error(`Soloist rejected ${command}: ${String(event.message ?? "unknown error")}`));
        }
      };
      const onDisconnected = (): void => {
        cleanup();
        reject(new Error(`Soloist disconnected during ${command}`));
      };
      this.on("event", onEvent);
      this.on("disconnected", onDisconnected);
      socket.send(JSON.stringify({ type: "command", command, ...fields }));
    });
  }

  /** Fire-and-forget send, for when there is no time to wait for an ack. */
  sendNow(command: string, fields: Record<string, unknown> = {}): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== SOCKET_OPEN) return false;
    try {
      socket.send(JSON.stringify({ type: "command", command, ...fields }));
      return true;
    } catch (err) {
      this.logger.debug({ err, command }, "Failed to send Soloist command");
      return false;
    }
  }

  /** Resolve true once `predicate` holds for the snapshot, false on timeout. */
  waitFor(predicate: (snapshot: SoloistSnapshot) => boolean, timeoutMs: number): Promise<boolean> {
    if (predicate(this.snapshot)) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const finish = (result: boolean): void => {
        clearTimeout(timer);
        this.off("event", onEvent);
        resolve(result);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      const onEvent = (): void => {
        if (predicate(this.snapshot)) finish(true);
      };
      this.on("event", onEvent);
    });
  }

  close(): void {
    this.closed = true;
    this.keepConnected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }
}

export interface SoloistCapture {
  stream: NodeJS.ReadableStream;
  stop(): void;
}

export interface SoloistPlaybackDeps {
  createSocket?: (url: string) => SoloistSocketLike;
  spawnCapture?: () => SoloistCapture;
  now?: () => number;
}

interface ActiveTrack {
  commandId: number;
  trackUri: string;
  song: Song;
  player: AudioPlayer;
  onEnd: () => void | Promise<void>;
  capture: SoloistCapture | null;
  state: "starting" | "playing" | "ended";
  durationMs: number;
  pausedByBot: boolean;
  takenOver: boolean;
  detached: boolean;
  captureRestarts: number;
  /** Where the track was when Soloist dropped away; null when not interrupted. */
  interruptedAtMs: number | null;
  recoveryTimer: ReturnType<typeof setTimeout> | null;
}

function spawnParecCapture(config: BotConfig, logger: Logger): SoloistCapture {
  const bin = config.spotifySoloistParecPath || "parec";
  const child = spawn(
    bin,
    [
      "-d", config.spotifySoloistPulseSource || SOLOIST_DEFAULT_PULSE_SOURCE,
      "--format=s16le",
      `--rate=${SOLOIST_SAMPLE_RATE}`,
      "--channels=2",
      "--raw",
      `--latency-msec=${SOLOIST_CAPTURE_LATENCY_MS}`,
    ],
    {
      env: { ...process.env, PULSE_SERVER: config.spotifySoloistPulseServer || SOLOIST_DEFAULT_PULSE_SERVER },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.on("error", (err) => logger.error({ err, bin }, "Soloist audio capture failed to start"));
  child.stderr?.on("data", (data: Buffer) => {
    logger.warn({ stderr: data.toString().trim().slice(0, 300) }, "Soloist audio capture stderr");
  });
  child.on("close", (code, signal) => logger.debug({ code, signal }, "Soloist audio capture exited"));
  return {
    stream: child.stdout!,
    stop: () => {
      if (child.exitCode === null && child.signalCode === null && !child.killed) {
        child.kill("SIGTERM");
      }
    },
  };
}

export class SoloistPlaybackEngine implements SpotifyPlaybackBackend {
  private readonly client: SoloistControlClient;
  private readonly logger: Logger;
  private readonly spawnCapture: () => SoloistCapture;
  private readonly now: () => number;
  private commandId = 0;
  private active: ActiveTrack | null = null;

  constructor(
    private readonly getTrackUri: (songId: string) => string,
    config: BotConfig,
    logger: Logger,
    deps: SoloistPlaybackDeps = {},
  ) {
    this.logger = logger.child({ component: "soloist-playback" });
    const createSocket = deps.createSocket ?? ((url: string) => new WebSocket(url) as unknown as SoloistSocketLike);
    this.client = new SoloistControlClient(
      config.spotifySoloistWsUrl || SOLOIST_DEFAULT_WS_URL,
      this.logger,
      createSocket,
    );
    this.spawnCapture = deps.spawnCapture ?? (() => spawnParecCapture(config, this.logger));
    this.now = deps.now ?? Date.now;
    this.client.on("event", (event: SoloistEvent, previous: SoloistSnapshot, next: SoloistSnapshot) => {
      this.handleEvent(event, previous, next);
    });
    this.client.on("disconnected", () => this.handleDisconnected());
    this.client.on("reconnected", () => {
      this.recoverInterruptedTrack().catch((err) => {
        this.logger.error({ err }, "Soloist playback recovery failed");
      });
    });
  }

  async play(song: Song, player: AudioPlayer, onEnd: () => void | Promise<void>): Promise<void> {
    const commandId = ++this.commandId;
    const trackUri = this.getTrackUri(song.id);
    const startedAt = this.now();
    this.logger.info({ commandId, trackUri }, "Soloist playback command started");

    await this.client.ensureConnected();
    if (this.isStale(commandId)) return;
    if (!this.client.snapshot.loggedIn) {
      throw new Error("Soloist is not logged in to Spotify; pair the Soloist device first");
    }

    const active: ActiveTrack = {
      commandId,
      trackUri,
      song,
      player,
      onEnd,
      capture: null,
      state: "starting",
      durationMs: song.duration > 0 ? song.duration * 1000 : 0,
      pausedByBot: false,
      takenOver: false,
      detached: false,
      captureRestarts: 0,
      interruptedAtMs: null,
      recoveryTimer: null,
    };
    // Set before attaching: attaching stops the player, whose cleanup for the
    // previous track must see that it was superseded and not pause Soloist.
    this.active = active;
    this.attachCapture(active);
    player.setDiscardingAudio(true);

    // Spotify may relink the requested track to another release of it, so the
    // item Soloist switches to after our play command is the one to follow.
    let loadedUri: string | null = null;
    const onTrackChanged = (event: SoloistEvent, _previous: SoloistSnapshot, next: SoloistSnapshot): void => {
      if (event.type === "track_changed" && next.itemUri) loadedUri = next.itemUri;
    };
    const isPlayingTarget = (s: SoloistSnapshot): boolean =>
      s.status === "playing" && s.itemUri !== null && (s.itemUri === trackUri || s.itemUri === loadedUri);
    try {
      if (!this.client.snapshot.isActive) {
        await this.client.command("activate");
      }
      if (this.client.snapshot.volume !== PLAYBACK_VOLUME) {
        await this.client.command("set_volume", { volume: PLAYBACK_VOLUME });
      }
      this.client.on("event", onTrackChanged);
      await this.client.command("play", { uri: trackUri });
      if (this.isStale(commandId)) return;
      let started = await this.client.waitFor(isPlayingTarget, START_CONFIRM_MS);
      if (this.isStale(commandId)) return;
      if (!started) {
        // Soloist sometimes loads the URI paused; a bare play resumes it.
        await this.client.command("play");
        started = await this.client.waitFor(isPlayingTarget, START_TIMEOUT_MS);
        if (this.isStale(commandId)) return;
      }
      if (!started) {
        throw new Error(`Soloist did not start ${trackUri}`);
      }
    } catch (err) {
      if (this.isStale(commandId)) return;
      this.abandonActive(active);
      throw err;
    } finally {
      this.client.off("event", onTrackChanged);
    }

    active.state = "playing";
    const playingUri = this.client.snapshot.itemUri;
    if (playingUri && playingUri !== trackUri) {
      this.logger.info({ requested: trackUri, playing: playingUri }, "Spotify relinked the requested track");
      active.trackUri = playingUri;
    }
    if (this.client.snapshot.durationMs > 0) active.durationMs = this.client.snapshot.durationMs;
    this.syncPlayerPosition(active);
    player.setDiscardingAudio(false);
    this.logger.info(
      { commandId, trackUri, durationMs: active.durationMs, elapsedMs: this.now() - startedAt },
      "Soloist playback started",
    );
  }

  async pause(): Promise<void> {
    const active = this.active;
    if (!active) return;
    active.pausedByBot = true;
    await this.client.command("pause");
  }

  async resume(): Promise<void> {
    const active = this.active;
    if (!active || active.state !== "playing") return;
    const commandId = active.commandId;
    // Drop silence buffered while paused so the music comes back immediately.
    active.player.flushBufferedAudio();
    active.pausedByBot = false;
    if (active.interruptedAtMs !== null) {
      await this.client.ensureConnected();
      return;
    }
    await this.client.ensureConnected();
    if (active.takenOver || !this.client.snapshot.isActive) {
      await this.client.command("activate");
      active.takenOver = false;
    }
    await this.client.command("play");
    const resumed = await this.client.waitFor(
      (s) => s.itemUri === active.trackUri && s.status === "playing",
      RESUME_CONFIRM_MS,
    );
    if (resumed && !this.isStale(commandId)) this.syncPlayerPosition(active);
  }

  async seek(seconds: number): Promise<void> {
    const active = this.active;
    if (!active || active.state !== "playing") return;
    const commandId = active.commandId;
    const targetMs = Math.max(0, Math.round(seconds * 1000));
    active.player.setDiscardingAudio(true);
    try {
      await this.client.command("seek", { position_ms: targetMs });
      await this.client.waitFor(
        (s) => Math.abs(estimateSoloistPositionMs(s.position, this.now()) - targetMs) <= SEEK_TOLERANCE_MS,
        SEEK_CONFIRM_MS,
      );
    } finally {
      if (!this.isStale(commandId) && this.active === active) {
        this.syncPlayerPosition(active);
        active.player.setDiscardingAudio(false);
      }
    }
  }

  shutdown(): void {
    this.commandId++;
    const active = this.active;
    this.active = null;
    if (active) {
      active.state = "ended";
      this.clearRecovery(active);
      active.capture?.stop();
      // Sent directly: the socket closes right below, before a queued command would run.
      this.client.sendNow("pause");
    }
    this.client.close();
  }

  private isStale(commandId: number): boolean {
    return commandId !== this.commandId;
  }

  private clearRecovery(active: ActiveTrack): void {
    if (active.recoveryTimer) clearTimeout(active.recoveryTimer);
    active.recoveryTimer = null;
    active.interruptedAtMs = null;
  }

  private attachCapture(active: ActiveTrack): void {
    const capture = this.spawnCapture();
    active.capture = capture;
    active.player.playPcmStream(capture.stream, {
      inputSampleRate: SOLOIST_SAMPLE_RATE,
      suppressTrackEnd: true,
      cleanup: () => this.handleCleanup(active, capture),
      onSourceClosed: (event) => this.handleSourceClosed(active, capture, event),
    });
  }

  /** The player dropped our capture: it stopped, or switched to another source. */
  private handleCleanup(active: ActiveTrack, capture: SoloistCapture): void {
    capture.stop();
    if (active.capture !== capture) return; // replaced by a capture restart
    active.detached = true;
    this.clearRecovery(active);
    if (this.active !== active) return; // superseded by a newer Spotify play
    this.active = null;
    if (active.state !== "ended") {
      active.state = "ended";
      this.client.command("pause").catch((err) => {
        this.logger.warn({ err }, "Failed to pause Soloist after playback stopped");
      });
    }
  }

  private handleSourceClosed(
    active: ActiveTrack,
    capture: SoloistCapture,
    event: ExternallyControlledSourceCloseEvent,
  ): void {
    if (this.active !== active || active.capture !== capture || active.state === "ended") return;
    if (active.captureRestarts >= MAX_CAPTURE_RESTARTS) {
      this.logger.error({ event, trackUri: active.trackUri }, "Soloist audio capture keeps failing; skipping track");
      this.endTrack(active, "capture-failed");
      return;
    }
    active.captureRestarts++;
    this.logger.warn(
      { reason: event.reason, attempt: active.captureRestarts, trackUri: active.trackUri },
      "Soloist audio capture closed; restarting it",
    );
    // A new capture starts a new player session, which plays: put a pause back.
    const wasPaused = active.player.getState() === "paused" || active.pausedByBot || active.takenOver;
    this.attachCapture(active);
    if (active.state === "playing") {
      this.syncPlayerPosition(active);
    } else {
      active.player.setDiscardingAudio(true);
    }
    if (wasPaused) active.player.pause();
  }

  private handleEvent(event: SoloistEvent, previous: SoloistSnapshot, next: SoloistSnapshot): void {
    const active = this.active;
    if (!active || active.state !== "playing") return;
    if (event.type === "command_result" || event.type === "error") return;
    const decision = decideSoloistTrackProgress({
      trackUri: active.trackUri,
      durationMs: active.durationMs,
      previous,
      next,
      pausedByBot: active.pausedByBot,
      nowMs: this.now(),
    });
    if (decision === "end") {
      this.endTrack(active, event.type === "track_changed" ? "track-changed" : String(next.status));
    } else if (decision === "taken-over" && !active.takenOver) {
      active.takenOver = true;
      this.logger.warn({ trackUri: active.trackUri }, "Another Spotify client took over playback; pausing the bot");
      active.player.pause();
    }
  }

  /**
   * Soloist went away mid-track (crash, restart, update). Mute the capture so
   * the channel hears silence rather than garbage, remember where the track
   * was, and pick it up again once Soloist is back.
   */
  private handleDisconnected(): void {
    const active = this.active;
    if (!active || active.state !== "playing" || active.interruptedAtMs !== null) return;
    active.interruptedAtMs = estimateSoloistPositionMs(this.client.snapshot.position, this.now());
    active.player.setDiscardingAudio(true);
    this.logger.warn(
      { trackUri: active.trackUri, positionMs: Math.round(active.interruptedAtMs) },
      "Lost connection to Soloist during playback; will resume when it is back",
    );
    if (active.recoveryTimer) clearTimeout(active.recoveryTimer);
    active.recoveryTimer = setTimeout(() => {
      active.recoveryTimer = null;
      if (this.active === active && active.interruptedAtMs !== null && this.client.isReconnecting()) {
        this.logger.error({ trackUri: active.trackUri }, "Soloist did not come back; skipping track");
        this.endTrack(active, "soloist-unavailable");
      }
    }, RECOVERY_GIVE_UP_MS);
    active.recoveryTimer.unref?.();
  }

  private async recoverInterruptedTrack(): Promise<void> {
    const active = this.active;
    if (!active || active.state !== "playing" || active.interruptedAtMs === null) return;
    const resumeAtMs = active.interruptedAtMs;
    const commandId = active.commandId;
    if (this.isStale(commandId)) return;
    if (active.recoveryTimer) {
      clearTimeout(active.recoveryTimer);
      active.recoveryTimer = null;
    }
    // Events during recovery must not be read as the track ending.
    active.state = "starting";
    try {
      if (!this.client.snapshot.loggedIn) throw new Error("Soloist is not logged in after reconnecting");
      if (!this.client.snapshot.isActive) await this.client.command("activate");
      if (this.client.snapshot.volume !== PLAYBACK_VOLUME) {
        await this.client.command("set_volume", { volume: PLAYBACK_VOLUME });
      }
      await this.client.command("play", { uri: active.trackUri });
      const isPlaying = (s: SoloistSnapshot): boolean => s.itemUri === active.trackUri && s.status === "playing";
      if (!(await this.client.waitFor(isPlaying, START_CONFIRM_MS))) {
        if (this.isStale(commandId)) return;
        await this.client.command("play");
        if (!(await this.client.waitFor(isPlaying, START_TIMEOUT_MS))) throw new Error("track did not restart");
      }
      if (this.isStale(commandId)) return;
      if (resumeAtMs > 1_000) {
        await this.client.command("seek", { position_ms: Math.round(resumeAtMs) });
        await this.client.waitFor(
          (s) => Math.abs(estimateSoloistPositionMs(s.position, this.now()) - resumeAtMs) <= SEEK_TOLERANCE_MS,
          SEEK_CONFIRM_MS,
        );
      }
      // Paused from the web UI while Soloist was away: stay paused.
      if (active.pausedByBot) await this.client.command("pause");
    } catch (err) {
      if (this.isStale(commandId) || this.active !== active) return;
      active.state = "playing";
      active.interruptedAtMs = null;
      this.logger.error({ err, trackUri: active.trackUri }, "Could not resume after Soloist came back; skipping track");
      this.endTrack(active, "recovery-failed");
      return;
    }
    if (this.isStale(commandId) || this.active !== active) return;
    active.state = "playing";
    active.interruptedAtMs = null;
    this.syncPlayerPosition(active);
    active.player.setDiscardingAudio(false);
    this.logger.info(
      { trackUri: active.trackUri, positionMs: Math.round(resumeAtMs) },
      "Resumed playback after Soloist came back",
    );
  }

  private endTrack(active: ActiveTrack, reason: string): void {
    if (this.active !== active || active.state !== "playing") return;
    active.state = "ended";
    this.clearRecovery(active);
    // Stop forwarding audio at once so autoplay's next track never reaches TS.
    active.player.setDiscardingAudio(true);
    this.client.command("pause").catch((err) => {
      this.logger.warn({ err }, "Failed to pause Soloist at track end");
    });
    this.logger.info({ trackUri: active.trackUri, reason }, "Soloist track ended");
    Promise.resolve()
      .then(() => active.onEnd())
      .catch((err) => this.logger.error({ err }, "Spotify track end handler failed"))
      .finally(() => {
        // Nothing new took over the player (e.g. the queue could not advance).
        if (this.active === active && !active.detached) {
          active.player.stop();
        }
      });
  }

  private abandonActive(active: ActiveTrack): void {
    active.state = "ended";
    if (this.active === active) this.active = null;
    active.player.setDiscardingAudio(false);
    active.player.stop({ skipCleanup: true });
    active.capture?.stop();
    if (this.client.isConnected()) {
      this.client.command("pause").catch(() => undefined);
    }
  }

  private syncPlayerPosition(active: ActiveTrack): void {
    const positionMs = estimateSoloistPositionMs(this.client.snapshot.position, this.now());
    active.player.flushBufferedAudio();
    active.player.markSeek(positionMs / 1000);
  }
}
