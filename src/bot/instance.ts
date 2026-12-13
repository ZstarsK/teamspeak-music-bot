import { EventEmitter } from "node:events";
import {
  TS3Client,
  type TS3ClientOptions,
  type TS3TextMessage,
  type TS3VoiceData,
} from "../ts-protocol/client.js";
import { AudioPlayer } from "../audio/player.js";
import { PlayQueue, PlayMode, type QueuedSong } from "../audio/queue.js";
import type { MusicProvider } from "../music/provider.js";
import type { SpotifyProvider } from "../music/spotify.js";
import { SpotifyPlaybackEngine, type SpotifyPlaybackBackend } from "../music/spotify-playback.js";
import { SoloistPlaybackEngine } from "../music/soloist-playback.js";
import {
  parseCommand,
  isAdminCommand,
  type ParsedCommand,
} from "./commands.js";
import type { Logger } from "../logger.js";
import type { BotDatabase, ProfileConfig } from "../data/database.js";
import {
  DuckingDetector,
  clampThresholdDb,
  type DuckingDetectionResult,
} from "../audio/ducking-detector.js";
import {
  DUCKING_RECOVERY_MS_MAX,
  DUCKING_RECOVERY_MS_MIN,
  DUCKING_THRESHOLD_DB_MAX,
  DUCKING_THRESHOLD_DB_MIN,
  DUCKING_VOLUME_PERCENT_MAX,
  DUCKING_VOLUME_PERCENT_MIN,
  getConfiguredMaxVolume,
  getConfiguredSpotifyPlaybackBackend,
  getDefaultDuckingSettings,
  type BotConfig,
  type DuckingSettings,
} from "../data/config.js";
import { BotProfileManager } from "./profile.js";

const DUCKING_RELEASE_MS = 450;
const DUCKING_POLL_INTERVAL_MS = 100;
const DUCKING_ACTIVITY_EMIT_INTERVAL_MS = 250;
const TRACK_END_GRACE_SECONDS = 1.5;
const TRACK_END_STALL_MS = 2000;
const SPOTIFY_TRACK_END_GRACE_SECONDS = 0.35;
const SPOTIFY_TRACK_END_STALL_MS = 15_000;
const SPOTIFY_PROFILE_FIRST_FRAME_WAIT_MS = 15_000;

/** Backoff between automatic reconnect attempts; the last value repeats forever. */
export const RECONNECT_DELAYS_MS = [2_000, 5_000, 10_000, 20_000, 30_000];
const RECONNECT_ATTEMPT_TIMEOUT_MS = 20_000;
/** Rewind a little on resume: the last seconds before the drop never reached listeners. */
const RESUME_REWIND_SECONDS = 2;
/** If the song was this close to its end, resume with the next song instead. */
const RESUME_NEAR_END_SECONDS = 3;

export function getReconnectDelayMs(attempt: number): number {
  const last = RECONNECT_DELAYS_MS.length - 1;
  const index = Number.isFinite(attempt) ? Math.max(0, Math.min(last, Math.floor(attempt))) : last;
  return RECONNECT_DELAYS_MS[index]!;
}

export interface ResumePlan {
  songId: string;
  platform: string;
  /** Where to restart the song, in seconds. */
  positionSeconds: number;
  /** The song was about to end: start the next one instead. */
  advance: boolean;
}

/** Decide what to resume after an unexpected disconnect. Only active playback is resumed. */
export function planResume(params: {
  playerState: "idle" | "playing" | "paused";
  song: { id: string; platform: string; duration: number } | null;
  elapsed: number;
}): ResumePlan | null {
  if (params.playerState !== "playing" || !params.song) return null;
  const elapsed = Number.isFinite(params.elapsed) && params.elapsed > 0 ? params.elapsed : 0;
  const duration = params.song.duration;
  const nearEnd =
    Number.isFinite(duration) && duration > 0 && elapsed >= duration - RESUME_NEAR_END_SECONDS;
  return {
    songId: params.song.id,
    platform: params.song.platform,
    positionSeconds: nearEnd ? 0 : Math.max(0, elapsed - RESUME_REWIND_SECONDS),
    advance: nearEnd,
  };
}

export function shouldForceTrackAdvance(params: {
  playerState: "idle" | "playing" | "paused";
  platform?: string;
  duration: number;
  elapsed: number;
  msSinceLastFrame: number;
}): boolean {
  if (params.playerState !== "playing") return false;
  if (!Number.isFinite(params.duration) || params.duration <= 0) return false;
  if (!Number.isFinite(params.elapsed) || params.elapsed < 0) return false;
  const stallMs = params.platform === "spotify" ? SPOTIFY_TRACK_END_STALL_MS : TRACK_END_STALL_MS;
  const graceSeconds = params.platform === "spotify" ? SPOTIFY_TRACK_END_GRACE_SECONDS : TRACK_END_GRACE_SECONDS;
  if (!Number.isFinite(params.msSinceLastFrame) || params.msSinceLastFrame < stallMs) {
    return false;
  }
  return params.elapsed >= Math.max(0, params.duration - graceSeconds);
}

export function chooseInitialQueueIndex(params: {
  mode: PlayMode;
  queueSize: number;
  startIndex?: number;
}): number | null {
  const { mode, queueSize, startIndex } = params;
  if (!Number.isInteger(queueSize) || queueSize <= 0) return null;
  if (startIndex !== undefined) {
    if (!Number.isInteger(startIndex) || startIndex < 0 || startIndex >= queueSize) {
      return null;
    }
    return startIndex;
  }
  if (mode === PlayMode.Random || mode === PlayMode.RandomLoop) {
    return Math.floor(Math.random() * queueSize);
  }
  return 0;
}

export interface BotInstanceOptions {
  id: string;
  name: string;
  tsOptions: TS3ClientOptions;
  neteaseProvider: MusicProvider;
  qqProvider: MusicProvider;
  bilibiliProvider: MusicProvider;
  youtubeProvider: MusicProvider;
  spotifyProvider?: SpotifyProvider;
  spotifyCacheDir?: string;
  database: BotDatabase;
  config: BotConfig;
  logger: Logger;
  duckingSettings?: DuckingSettings;
}

export interface BotStatus {
  id: string;
  name: string;
  connected: boolean;
  playing: boolean;
  paused: boolean;
  currentSong: QueuedSong | null;
  queueSize: number;
  volume: number;
  playMode: PlayMode;
  elapsed: number; // ground truth elapsed seconds from frame count
  duckingEnabled: boolean;
  duckingVolumePercent: number;
  duckingRecoveryMs: number;
  duckingThresholdDb: number;
  duckingActive: boolean;
  duckingActivity: DuckingActivityStatus | null;
  /** True while an automatic reconnect is pending or in progress. */
  reconnecting: boolean;
}

export interface DuckingActivityStatus {
  clientId: number;
  codec: number;
  packetBytes: number;
  sampledAt: number;
  levelDb: number | null;
  thresholdDb: number;
  overThreshold: boolean;
  consecutiveLoudFrames: number;
  requiredConsecutiveFrames: number;
  triggered: boolean;
  decodeError: boolean;
  reason: string;
  active: boolean;
}

export class BotInstance extends EventEmitter {
  readonly id: string;
  name: string;

  private tsClient: TS3Client;
  private player: AudioPlayer;
  private queue: PlayQueue;
  private neteaseProvider: MusicProvider;
  private qqProvider: MusicProvider;
  private bilibiliProvider: MusicProvider;
  private youtubeProvider: MusicProvider;
  private spotifyProvider: SpotifyProvider | null = null;
  private spotifyPlayback: SpotifyPlaybackBackend | null = null;
  private database: BotDatabase;
  private config: BotConfig;
  private logger: Logger;
  private connected = false;
  private disconnectEmitted = false;
  private voteSkipUsers = new Set<string>();
  private isAdvancing = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private channelUserCount = 0;
  private profileManager: BotProfileManager;
  private duckingTimer: ReturnType<typeof setInterval> | null = null;
  private lastVoicePacketAt = 0;
  private lastDuckingActivity: DuckingActivityStatus | null = null;
  private lastDuckingActivityEmitAt = 0;
  private duckingActive = false;
  private forcedAdvanceToken: string | null = null;
  private duckingSettings: DuckingSettings;
  private duckingDetector: DuckingDetector;
  private profileUpdateToken = 0;
  // Auto-reconnect: armed after a successful connect, disarmed by an explicit
  // disconnect() or when the server kicks/bans the bot.
  private autoReconnectArmed = false;
  private removedByServer = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectInFlight = false;
  private reconnectAttempt = 0;
  private pendingResume: ResumePlan | null = null;
  private idlePollerGeneration = 0;

  constructor(options: BotInstanceOptions) {
    super();
    this.id = options.id;
    this.name = options.name;
    this.neteaseProvider = options.neteaseProvider;
    this.qqProvider = options.qqProvider;
    this.bilibiliProvider = options.bilibiliProvider;
    this.youtubeProvider = options.youtubeProvider;
    this.spotifyProvider = options.spotifyProvider ?? null;
    this.database = options.database;
    this.config = options.config;
    this.logger = options.logger.child({ botId: this.id });
    this.duckingSettings = { ...(options.duckingSettings ?? getDefaultDuckingSettings()) };
    this.duckingSettings.thresholdDb = clampThresholdDb(this.duckingSettings.thresholdDb);

    this.tsClient = new TS3Client(options.tsOptions, this.logger);
    this.duckingDetector = new DuckingDetector({ logger: this.logger });
    this.player = new AudioPlayer(this.logger, {
      maxVolume: getConfiguredMaxVolume(this.config),
      packetLossPercent: this.config.voicePacketLossPercent,
      voiceBitrateKbps: this.config.voiceBitrateKbps,
    });
    if (this.spotifyProvider && getConfiguredSpotifyPlaybackBackend(this.config) === "soloist") {
      const spotifyProvider = this.spotifyProvider;
      this.spotifyPlayback = new SoloistPlaybackEngine(
        (songId) => spotifyProvider.getTrackUri(songId),
        this.config,
        this.logger,
      );
    } else if (this.spotifyProvider && options.spotifyCacheDir) {
      this.spotifyPlayback = new SpotifyPlaybackEngine(
        this.spotifyProvider,
        this.config,
        this.logger,
        this.id,
        options.spotifyCacheDir,
      );
    }
    this.syncDuckingConfig();
    this.queue = new PlayQueue();

    const profileConfig = this.database.getProfileConfig(this.id);
    this.profileManager = new BotProfileManager(
      this.tsClient,
      this.logger,
      profileConfig,
      options.tsOptions.nickname,
    );

    this.setupPlayerEvents();
    this.setupTsEvents();
  }

  private setupPlayerEvents(): void {
    this.player.on("frame", (opusFrame: Buffer) => {
      this.tsClient.sendVoiceData(opusFrame);
    });

    this.player.on("speechEnd", () => {
      this.tsClient.sendVoiceEnd();
    });

    this.player.on("trackEnd", () => {
      this.logger.debug("Track ended, advancing queue");
      this.playNext().catch((err) => {
        this.logger.error({ err }, "playNext failed after trackEnd");
      });
    });

    this.player.on("error", (err: Error) => {
      this.logger.error({ err }, "Player error");
      this.playNext().catch((err2) => {
        this.logger.error({ err: err2 }, "playNext failed after player error");
      });
    });
  }

  private setupTsEvents(): void {
    this.tsClient.on("textMessage", (msg: TS3TextMessage) => {
      this.handleTextMessage(msg).catch((err) => {
        this.logger.error({ err }, "Unhandled error in text message handler");
      });
    });

    this.tsClient.on("disconnected", () => {
      // Remember what was playing before the cleanup below stops the
      // player, so an automatic reconnect can pick the song back up.
      if (this.shouldAutoReconnect()) {
        const plan = planResume({
          playerState: this.player.getState(),
          song: this.queue.current(),
          elapsed: this.player.getElapsed(),
        });
        // Keep an earlier plan when a failed reconnect attempt disconnects
        // again (the player is already idle by then).
        if (plan) this.pendingResume = plan;
      }
      // Always reset local state — covers the case where connect() never
      // completed (hanging handshake → 60s library idle timeout) and
      // this.connected was never flipped to true. Previously this handler
      // short-circuited on !this.connected, leaving player stuck as "playing".
      this.connected = false;
      this.stopDuckingMonitor();
      this.lastVoicePacketAt = 0;
      this.resetDuckingActivity();
      this.duckingDetector.reset();
      this.player.setDuckingActive(false);
      this.player.stop();
      this.spotifyPlayback?.shutdown();
      // Only emit externally once per lifecycle so clients don't see a
      // duplicate "disconnected" after an explicit disconnect() call.
      if (!this.disconnectEmitted) {
        this.disconnectEmitted = true;
        this.emit("disconnected");
      }
      // A reconnect attempt in flight schedules its own retry.
      if (!this.reconnectInFlight) {
        this.scheduleReconnect("connection lost");
      }
    });

    this.tsClient.on("removedByServer", (info: { reasonID: number; reasonMsg: string }) => {
      // Kicked from the server or banned: respect the admin and stay offline
      // until someone starts the bot again.
      this.removedByServer = true;
      this.pendingResume = null;
      this.clearReconnectTimer();
      this.logger.warn(info, "Removed from server by an admin; auto-reconnect disabled until manual start");
    });

    this.tsClient.on("connected", () => {
      this._startIdlePoller();
      this.startDuckingMonitor();
      this.lastVoicePacketAt = 0;
      this.resetDuckingActivity();
      this.duckingDetector.reset();
      this.player.setDuckingActive(false);
    });

    this.tsClient.on("voiceData", (packet: TS3VoiceData) => {
      this.handleDuckingVoicePacket(packet);
    });
  }

  async connect(): Promise<void> {
    this.disconnectEmitted = false;
    // A manual start clears an earlier kick/ban; reconnect attempts never
    // get here once removedByServer is set.
    this.removedByServer = false;
    await this.tsClient.connect();
    // Race guard: if disconnect() was called while the handshake was
    // awaiting, don't flip connected back to true — that would leave the
    // bot in an inconsistent state (externally "connected" but the tsClient
    // has already been torn down).
    if (this.disconnectEmitted) {
      throw new Error("Connect aborted by concurrent disconnect");
    }
    this.connected = true;
    this.autoReconnectArmed = true;
    this.profileManager.onConnect();
    this.emit("connected");
  }

  /**
   * Keep trying to connect in the background, e.g. when the initial
   * auto-start failed because the network or TS server wasn't up yet.
   */
  armAutoReconnect(reason: string): void {
    if (this.connected) return;
    this.autoReconnectArmed = true;
    this.scheduleReconnect(reason);
  }

  isReconnecting(): boolean {
    return this.reconnectTimer !== null || this.reconnectInFlight;
  }

  private shouldAutoReconnect(): boolean {
    return this.autoReconnectArmed && this.config.autoReconnect !== false && !this.removedByServer;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(reason: string): void {
    if (this.reconnectTimer || this.connected || !this.shouldAutoReconnect()) return;
    const delayMs = getReconnectDelayMs(this.reconnectAttempt);
    this.logger.warn(
      {
        reason,
        attempt: this.reconnectAttempt + 1,
        delayMs,
        resumeSongId: this.pendingResume?.songId,
        resumeAt: this.pendingResume?.positionSeconds,
      },
      "Scheduling TeamSpeak reconnect",
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.attemptReconnect();
    }, delayMs);
    this.emit("stateChange");
  }

  private async attemptReconnect(): Promise<void> {
    if (this.connected || this.reconnectInFlight || !this.shouldAutoReconnect()) return;
    this.reconnectInFlight = true;
    this.reconnectAttempt++;
    const attempt = this.reconnectAttempt;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`reconnect timeout after ${RECONNECT_ATTEMPT_TIMEOUT_MS}ms`)),
          RECONNECT_ATTEMPT_TIMEOUT_MS,
        );
      });
      await Promise.race([this.connect(), timeout]);
    } catch (err) {
      if (timer) clearTimeout(timer);
      this.reconnectInFlight = false;
      if (!this.shouldAutoReconnect()) return; // stopped or kicked meanwhile
      this.logger.warn({ err, attempt }, "TeamSpeak reconnect attempt failed");
      // Drop the half-open session so the next attempt starts clean.
      this.tsClient.disconnect();
      this.scheduleReconnect("reconnect attempt failed");
      return;
    }
    if (timer) clearTimeout(timer);
    this.reconnectInFlight = false;
    this.reconnectAttempt = 0;
    this.logger.info({ attempt }, "Reconnected to TeamSpeak");
    try {
      await this.resumeAfterReconnect();
    } catch (err) {
      this.logger.error({ err }, "Failed to resume playback after reconnect");
    }
  }

  private async resumeAfterReconnect(): Promise<void> {
    const plan = this.pendingResume;
    this.pendingResume = null;
    if (!plan || !this.connected) return;
    const current = this.queue.current();
    if (!current || current.id !== plan.songId || current.platform !== plan.platform) {
      this.logger.info({ plan }, "Queue changed while disconnected; not resuming");
      return;
    }
    if (this.player.getState() !== "idle" || this.isAdvancing) return; // already playing again
    if (plan.advance) {
      this.logger.info({ songId: plan.songId }, "Song was ending when the connection dropped; playing next");
      await this.playNext();
      return;
    }
    this.logger.info(
      { songId: current.id, name: current.name, positionSeconds: plan.positionSeconds },
      "Resuming playback after reconnect",
    );
    const started = await this.resolveAndPlay(current, {
      startAtSeconds: plan.positionSeconds,
      resumed: true,
    });
    if (!started && this.connected) {
      await this.playNext();
    }
  }

  disconnect(): void {
    // Explicit stop: no auto-reconnect until the next successful connect().
    this.autoReconnectArmed = false;
    this.clearReconnectTimer();
    this.pendingResume = null;
    this.reconnectAttempt = 0;
    this._cancelIdleTimer();
    this.stopDuckingMonitor();
    this.lastVoicePacketAt = 0;
    this.resetDuckingActivity();
    this.duckingDetector.reset();
    this.player.setDuckingActive(false);
    this.player.stop();
    this.spotifyPlayback?.shutdown();
    this.connected = false;
    if (!this.disconnectEmitted) {
      this.disconnectEmitted = true;
      this.emit("disconnected");
    }
    this.tsClient.disconnect();
  }

  /** 外部更新 idleTimeoutMinutes（由 API 保存时调用） */
  updateIdleTimeout(minutes: number): void {
    this.config.idleTimeoutMinutes = minutes;
    if (minutes === 0) this._cancelIdleTimer();
  }

  private _startIdlePoller(): void {
    // 每 30 秒检查一次频道人数。重连后会再次调用，用 generation 让旧的轮询退出，
    // 避免每次重连都多出一个轮询循环。
    const generation = ++this.idlePollerGeneration;
    const poll = async () => {
      if (!this.connected || generation !== this.idlePollerGeneration) return;
      try {
        const clients = await this.tsClient.getClientsInChannel();
        const userCount = clients.length - 1; // 排除 bot 自身
        if (userCount <= 0) {
          this._scheduleIdleCheck();
        } else {
          this._cancelIdleTimer();
        }
      } catch { /* ignore */ }
      setTimeout(poll, 30_000);
    };
    setTimeout(poll, 30_000);
  }

  private _scheduleIdleCheck(): void {
    if (this.idleTimer !== null) return; // 已经在倒计时，不重复创建
    const minutes = this.config.idleTimeoutMinutes ?? 0;
    if (!this.connected || minutes <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (!this.connected) return;
      this.logger.info({ idleMinutes: minutes }, "Channel empty, disconnecting due to idle timeout");
      this.disconnect();
    }, minutes * 60 * 1000);
  }

  private _cancelIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private startDuckingMonitor(): void {
    if (this.duckingTimer) return;
    this.duckingTimer = setInterval(() => {
      if (!this.connected) return;
      this.syncDuckingConfig();
      const releaseMs = Math.max(DUCKING_RELEASE_MS, this.duckingSettings.recoveryMs);
      const active =
        this.duckingSettings.enabled &&
        Date.now() - this.lastVoicePacketAt < releaseMs;
      this.setDuckingActive(active);
      this.checkPlaybackStall();
    }, DUCKING_POLL_INTERVAL_MS);
  }

  private handleDuckingVoicePacket(packet: TS3VoiceData): void {
    if (!this.duckingSettings.enabled) return;
    if (this.player.getState() !== "playing") return;
    if (packet.clientId === this.tsClient.getClientId()) return;
    const result = this.duckingDetector.analyzePacket(packet, this.duckingSettings);
    this.recordDuckingDetection(result);
    if (!result.triggered) return;
    this.lastVoicePacketAt = Date.now();
  }

  private stopDuckingMonitor(): void {
    if (!this.duckingTimer) return;
    clearInterval(this.duckingTimer);
    this.duckingTimer = null;
  }

  syncDuckingConfig(): void {
    this.player.setDuckingConfig(this.duckingSettings);
  }

  private setDuckingActive(active: boolean): void {
    if (this.duckingActive !== active) {
      this.duckingActive = active;
      if (this.lastDuckingActivity) {
        this.lastDuckingActivity = {
          ...this.lastDuckingActivity,
          active,
        };
      }
      this.emit("duckingActivity", this.getDuckingActivity());
    }
    this.player.setDuckingActive(active);
  }

  private recordDuckingDetection(result: DuckingDetectionResult): void {
    if (!result.sampled && result.reason !== "unsupported-codec") return;
    const sampledAt = result.sampledAt ?? Date.now();
    this.lastDuckingActivity = {
      clientId: result.clientId,
      codec: result.codec,
      packetBytes: result.packetBytes,
      sampledAt,
      levelDb: result.levelDb,
      thresholdDb: result.thresholdDb,
      overThreshold: result.overThreshold,
      consecutiveLoudFrames: result.consecutiveLoudFrames,
      requiredConsecutiveFrames: result.requiredConsecutiveFrames,
      triggered: result.triggered,
      decodeError: result.decodeError,
      reason: result.reason,
      active: this.duckingActive,
    };

    if (
      result.triggered ||
      result.decodeError ||
      result.reason === "unsupported-codec" ||
      sampledAt - this.lastDuckingActivityEmitAt >= DUCKING_ACTIVITY_EMIT_INTERVAL_MS
    ) {
      this.lastDuckingActivityEmitAt = sampledAt;
      this.emit("duckingActivity", this.getDuckingActivity());
    }
  }

  private resetDuckingActivity(): void {
    this.duckingActive = false;
    this.lastDuckingActivity = null;
    this.lastDuckingActivityEmitAt = 0;
  }

  getDuckingActivity(): DuckingActivityStatus | null {
    return this.lastDuckingActivity ? { ...this.lastDuckingActivity } : null;
  }

  getDuckingSettings(): DuckingSettings {
    return { ...this.duckingSettings };
  }

  updateDuckingSettings(partial: Partial<DuckingSettings>, persist = true): DuckingSettings {
    this.duckingSettings = {
      ...this.duckingSettings,
      ...partial,
    };
    this.duckingSettings.thresholdDb = clampThresholdDb(this.duckingSettings.thresholdDb);
    this.syncDuckingConfig();
    if (persist) {
      const saved = this.database.getBotInstances().find((instance) => instance.id === this.id);
      if (saved) {
        this.database.saveBotInstance({
          ...saved,
          duckingEnabled: this.duckingSettings.enabled,
          duckingVolumePercent: this.duckingSettings.volumePercent,
          duckingRecoveryMs: this.duckingSettings.recoveryMs,
          duckingThresholdDb: this.duckingSettings.thresholdDb,
        });
      }
    }
    return this.getDuckingSettings();
  }

  private checkPlaybackStall(): void {
    const current = this.queue.current();
    if (!current) {
      this.forcedAdvanceToken = null;
      return;
    }

    const token = `${current.platform}:${current.id}:${this.queue.getCurrentIndex()}`;
    const lastFrameAt = this.player.getLastFrameAt();
    const msSinceLastFrame = lastFrameAt > 0 ? Date.now() - lastFrameAt : Number.POSITIVE_INFINITY;
    const shouldAdvance = shouldForceTrackAdvance({
      playerState: this.player.getState(),
      platform: current.platform,
      duration: current.duration,
      elapsed: this.player.getElapsed(),
      msSinceLastFrame,
    });

    if (!shouldAdvance) {
      if (this.forcedAdvanceToken === token && this.player.getState() !== "playing") {
        this.forcedAdvanceToken = null;
      } else if (this.forcedAdvanceToken !== token) {
        this.forcedAdvanceToken = null;
      }
      return;
    }

    if (this.forcedAdvanceToken === token || this.isAdvancing) return;
    this.forcedAdvanceToken = token;
    this.logger.warn(
      {
        songId: current.id,
        name: current.name,
        elapsed: this.player.getElapsed(),
        duration: current.duration,
        msSinceLastFrame,
      },
      "Playback stalled near track end, forcing advance",
    );
    this.playNext().catch((err) => {
      this.logger.error({ err, songId: current.id }, "Forced playNext failed after playback stall");
      this.forcedAdvanceToken = null;
    });
  }

  private async handleTextMessage(msg: TS3TextMessage): Promise<void> {
    const parsed = parseCommand(
      msg.message,
      this.config.commandPrefix,
      this.config.commandAliases
    );
    if (!parsed) return;

    if (isAdminCommand(parsed.name)) {
      // TODO: Check if invoker is in adminGroups
    }

    this.logger.info(
      { command: parsed.name, args: parsed.args, invoker: msg.invokerName },
      "Command received"
    );

    try {
      const response = await this.executeCommand(parsed, msg);
      if (response) {
        await this.tsClient.sendTextMessage(response);
      }
    } catch (err) {
      this.logger.error({ err, command: parsed.name }, "Command execution error");
      try {
        await this.tsClient.sendTextMessage(
          `Error: ${(err as Error).message}`
        );
      } catch (sendErr) {
        this.logger.error({ err: sendErr }, "Failed to send error message to chat");
      }
    }
  }

  async executeCommand(
    cmd: ParsedCommand,
    msg?: TS3TextMessage
  ): Promise<string | null> {
    // Reject commands that would push audio when the bot isn't connected:
    // otherwise ffmpeg spawns and voice goes to a half-initialized or
    // torn-down TS client, leaving player.state="playing" on a disconnected
    // bot. Config-only commands (vol, mode, clear, stop, queue, now) are
    // still allowed so the UI stays usable while the bot is offline.
    const AUDIO_COMMANDS = new Set([
      "play",
      "add",
      "next",
      "skip",
      "prev",
      "playlist",
      "album",
      "fm",
    ]);
    if (!this.connected && AUDIO_COMMANDS.has(cmd.name)) {
      throw new Error("Bot is not connected to TeamSpeak");
    }
    switch (cmd.name) {
      case "play":
        return this.cmdPlay(cmd);
      case "add":
        return this.cmdAdd(cmd);
      case "pause":
        return this.cmdPause();
      case "resume":
        return this.cmdResume();
      case "stop":
        return this.cmdStop();
      case "next":
      case "skip":
        return this.cmdNext();
      case "prev":
        return this.cmdPrev();
      case "vol":
        return this.cmdVol(cmd);
      case "now":
        return this.cmdNow();
      case "queue":
      case "list":
        return this.cmdQueue();
      case "clear":
        return this.cmdClear();
      case "remove":
        return this.cmdRemove(cmd);
      case "mode":
        return this.cmdMode(cmd);
      case "duck":
        return this.cmdDuck(cmd);
      case "playlist":
        return this.cmdPlaylist(cmd);
      case "album":
        return this.cmdAlbum(cmd);
      case "fm":
        return this.cmdFm();
      case "vote":
        return this.cmdVote(msg);
      case "lyrics":
        return this.cmdLyrics();
      case "move":
        return this.cmdMove(cmd);
      case "follow":
        return this.cmdFollow(msg);
      case "help":
        return this.cmdHelp();
      default:
        return `Unknown command: ${cmd.name}. Type ${this.config.commandPrefix}help for help.`;
    }
  }

  getProviderFor(platform: "netease" | "qq" | "bilibili" | "youtube" | "spotify"): MusicProvider {
    if (platform === "spotify" && this.spotifyProvider) return this.spotifyProvider;
    if (platform === "bilibili") return this.bilibiliProvider;
    if (platform === "youtube") return this.youtubeProvider;
    return platform === "qq" ? this.qqProvider : this.neteaseProvider;
  }

  private getProvider(flags: Set<string>): MusicProvider {
    if (flags.has("s") && this.spotifyProvider) return this.spotifyProvider;
    if (flags.has("b")) return this.bilibiliProvider;
    if (flags.has("q")) return this.qqProvider;
    if (flags.has("y")) return this.youtubeProvider;
    return this.spotifyProvider?.hasAccount() ? this.spotifyProvider : this.neteaseProvider;
  }

  /** Resolve URL for a song and start playing it. Skips to next if URL fails. */
  async resolveAndPlay(
    song: QueuedSong,
    options: { startAtSeconds?: number; resumed?: boolean } = {},
  ): Promise<boolean> {
    if (!this.connected) {
      this.logger.warn({ songId: song.id, name: song.name }, "resolveAndPlay called on disconnected bot — skipping");
      return false;
    }
    const startAtSeconds =
      Number.isFinite(options.startAtSeconds) && (options.startAtSeconds ?? 0) > 0
        ? options.startAtSeconds!
        : 0;
    // Clear any accumulated skip votes — every fresh track starts with a
    // clean slate, regardless of which code path loaded it (cmdPlay,
    // cmdPlaylist, cmdAlbum, cmdFm, trackEnd auto-advance, etc.).
    this.voteSkipUsers.clear();
    const provider = this.getProviderFor(song.platform);
    try {
      if (song.platform === "spotify") {
        if (!this.spotifyPlayback || !this.spotifyProvider) {
          throw new Error("Spotify playback is not configured");
        }
        await this.spotifyPlayback.play(song, this.player, () => {
          this.logger.debug("Spotify track ended, advancing queue");
          return this.playNext();
        });
        if (startAtSeconds > 1) {
          try {
            await this.spotifyPlayback.seek(startAtSeconds);
          } catch (err) {
            // Playing from the start beats not playing at all.
            this.logger.warn({ err, songId: song.id, startAtSeconds }, "Spotify resume seek failed; playing from start");
          }
        }
        if (!options.resumed) {
          this.database.addPlayHistory({
            botId: this.id,
            songId: song.id,
            songName: song.name,
            artist: song.artist,
            album: song.album,
            platform: song.platform,
            coverUrl: song.coverUrl,
          });
        }
        this.scheduleSpotifyProfileUpdateAfterAudioStarts(song);
        this.emit("stateChange");
        return true;
      }
      const url = await provider.getSongUrl(song.id, undefined, song);
      if (!url) {
        this.logger.warn({ songId: song.id, name: song.name }, "No URL available, skipping");
        return false;
      }
      // Re-check connection state AFTER the network round-trip — the URL
      // resolve can take multiple seconds and the user may have called stop
      // during that window. Without this, we'd spawn ffmpeg on a
      // disconnected bot and land back in the same "connected=false but
      // playing=true" inconsistency that Bug C was about.
      if (!this.connected) {
        this.logger.warn(
          { songId: song.id, name: song.name },
          "bot disconnected during URL resolve — aborting playback",
        );
        return false;
      }
      song.url = url;
      this.player.play(url, startAtSeconds);
      if (!options.resumed) {
        this.database.addPlayHistory({
          botId: this.id,
          songId: song.id,
          songName: song.name,
          artist: song.artist,
          album: song.album,
          platform: song.platform,
          coverUrl: song.coverUrl,
        });
      }
      // Update bot presence (fire-and-forget — never blocks playback)
      this.profileUpdateToken++;
      this.profileManager.onSongChange(song).catch((err) => {
        this.logger.warn({ err }, "Profile update failed after song change");
      });
      this.emit("stateChange");
      return true;
    } catch (err) {
      this.logger.error({ err, songId: song.id }, "Failed to resolve URL");
      return false;
    }
  }

  private scheduleSpotifyProfileUpdateAfterAudioStarts(song: QueuedSong): void {
    const token = ++this.profileUpdateToken;
    const requestedAt = Date.now();
    this.player.waitForNextFrame(SPOTIFY_PROFILE_FIRST_FRAME_WAIT_MS)
      .then((gotFrame) => {
        const current = this.queue.current();
        if (
          token !== this.profileUpdateToken ||
          !current ||
          current.platform !== "spotify" ||
          current.id !== song.id
        ) {
          this.logger.debug(
            { songId: song.id, currentSongId: current?.id, token, activeToken: this.profileUpdateToken },
            "Skipping stale delayed Spotify profile update",
          );
          return;
        }
        this.logger.info(
          { songId: song.id, waitedMs: Date.now() - requestedAt, gotFrame },
          "Starting Spotify profile update after audio start wait",
        );
        return this.profileManager.onSongChange(song);
      })
      .catch((err) => {
        this.logger.warn({ err, songId: song.id }, "Profile update failed after Spotify song change");
      });
  }

  private async cmdPlay(cmd: ParsedCommand): Promise<string> {
    if (!cmd.args) return "Usage: !play <song name or URL>";
    const provider = this.getProvider(cmd.flags);
    const result = await provider.search(cmd.args, 1);
    if (result.songs.length === 0)
      return `No results found for: ${cmd.args}`;

    const song = result.songs[0];
    this.queue.clear();
    this.queue.add({ ...song, platform: provider.platform });
    this.queue.play();

    // Reset failure counter on user-initiated play
    this.player.resetFailures();
    const ok = await this.resolveAndPlay(this.queue.current()!);
    if (!ok) return `Cannot play: ${song.name}`;
    return `Now playing: ${song.name} - ${song.artist}`;
  }

  private async cmdAdd(cmd: ParsedCommand): Promise<string> {
    if (!cmd.args) return "Usage: !add <song name>";
    const provider = this.getProvider(cmd.flags);
    const result = await provider.search(cmd.args, 1);
    if (result.songs.length === 0)
      return `No results found for: ${cmd.args}`;

    const song = result.songs[0];
    const wasIdle = this.player.getState() === "idle";
    this.queue.add({ ...song, platform: provider.platform });

    // If nothing was playing, start this newly-added song immediately.
    // Matches /api/player/:id/add-by-id behavior so both add paths feel
    // the same to the user (add to idle bot → plays now).
    if (wasIdle) {
      this.queue.playAt(this.queue.size() - 1);
      this.player.resetFailures();
      await this.resolveAndPlay(this.queue.current()!);
      this.emit("stateChange");
      return `Now playing: ${song.name} - ${song.artist}`;
    }

    this.emit("stateChange");
    return `Added to queue: ${song.name} - ${song.artist} (position ${this.queue.size()})`;
  }

  private cmdPause(): string {
    this.player.pause();
    if (this.queue.current()?.platform === "spotify") {
      this.spotifyPlayback?.pause().catch((err) => {
        this.logger.warn({ err }, "Failed to pause Spotify playback");
      });
    }
    this.emit("stateChange");
    return "Paused";
  }

  private async cmdResume(): Promise<string> {
    // Nothing loaded (fresh start with a restored queue, or the last track
    // failed): start the queue's current song instead of resuming silence.
    const current = this.queue.current();
    if (this.player.getState() === "idle" && current) {
      await this.resolveAndPlay(current);
      this.emit("stateChange");
      return `Now playing: ${current.name} - ${current.artist}`;
    }
    this.player.resume();
    if (this.queue.current()?.platform === "spotify") {
      this.spotifyPlayback?.resume().catch((err) => {
        this.logger.warn({ err }, "Failed to resume Spotify playback");
      });
    }
    this.emit("stateChange");
    return "Resumed";
  }

  private cmdStop(): string {
    this.player.stop();
    this.queue.clear();
    this.profileManager.onSongChange(null).catch((err) => {
      this.logger.warn({ err }, "Profile restore failed on stop");
    });
    this.emit("stateChange");
    return "Stopped and queue cleared";
  }

  private async cmdNext(): Promise<string> {
    await this.playNext();
    const current = this.queue.current();
    if (current)
      return `Now playing: ${current.name} - ${current.artist}`;
    return "Queue is empty";
  }

  private async cmdPrev(): Promise<string> {
    const prev = this.queue.prev();
    if (prev) {
      const ok = await this.resolveAndPlay(prev);
      if (!ok) return "Cannot play previous song";
      return `Now playing: ${prev.name} - ${prev.artist}`;
    }
    return "No previous song";
  }

  private cmdVol(cmd: ParsedCommand): string {
    const maxVolume = getConfiguredMaxVolume(this.config);
    const vol = parseInt(cmd.args, 10);
    if (isNaN(vol) || vol < 0 || vol > maxVolume) return `Usage: !vol <0-${maxVolume}>`;
    this.player.setVolume(vol);
    this.emit("stateChange");
    return `Volume set to ${vol}%`;
  }

  private cmdNow(): string {
    const song = this.queue.current();
    if (!song) return "Nothing is playing";
    return `Now playing: ${song.name} - ${song.artist} [${song.album}] (${song.platform})`;
  }

  private cmdQueue(): string {
    const songs = this.queue.list();
    if (songs.length === 0) return "Queue is empty";
    const currentIdx = this.queue.getCurrentIndex();
    const lines = songs.map((s, i) => {
      const marker = i === currentIdx ? "▶ " : "  ";
      return `${marker}${i + 1}. ${s.name} - ${s.artist}`;
    });
    return `Queue (${songs.length} songs, mode: ${this.queue.getMode()}):\n${lines.join("\n")}`;
  }

  private cmdClear(): string {
    this.player.stop();
    this.queue.clear();
    this.profileManager.onSongChange(null).catch((err) => {
      this.logger.warn({ err }, "Profile restore failed on clear");
    });
    this.emit("stateChange");
    return "Queue cleared";
  }

  private cmdRemove(cmd: ParsedCommand): string {
    const index = parseInt(cmd.args, 10) - 1;
    if (isNaN(index) || index < 0) return "Usage: !remove <number>";
    const removed = this.queue.remove(index);
    if (!removed) return "Invalid position";
    this.emit("stateChange");
    return `Removed: ${removed.name}`;
  }

  private cmdMode(cmd: ParsedCommand): string {
    const modeMap: Record<string, PlayMode> = {
      seq: PlayMode.Sequential,
      loop: PlayMode.Loop,
      random: PlayMode.Random,
      rloop: PlayMode.RandomLoop,
    };
    const mode = modeMap[cmd.args];
    if (mode === undefined) return "Usage: !mode <seq|loop|random|rloop>";
    this.queue.setMode(mode);
    this.emit("stateChange");
    return `Play mode set to: ${cmd.args}`;
  }

  private formatDuckingSettings(settings: DuckingSettings = this.duckingSettings): string {
    return `Ducking: ${settings.enabled ? "on" : "off"}, level ${settings.volumePercent}%, recovery ${settings.recoveryMs}ms, threshold ${settings.thresholdDb}dB`;
  }

  private cmdDuck(cmd: ParsedCommand): string {
    const [actionRaw, valueRaw] = cmd.rawArgs;
    if (!actionRaw) {
      return this.formatDuckingSettings();
    }

    const action = actionRaw.toLowerCase();
    if (action === "on" || action === "enable") {
      this.updateDuckingSettings({ enabled: true });
    } else if (action === "off" || action === "disable") {
      this.updateDuckingSettings({ enabled: false });
    } else if (action === "percent" || action === "level" || action === "volume") {
      const value = Number.parseInt(valueRaw ?? "", 10);
      if (
        !Number.isFinite(value) ||
        value < DUCKING_VOLUME_PERCENT_MIN ||
        value > DUCKING_VOLUME_PERCENT_MAX
      ) {
        return `Usage: !duck percent <${DUCKING_VOLUME_PERCENT_MIN}-${DUCKING_VOLUME_PERCENT_MAX}>`;
      }
      this.updateDuckingSettings({ volumePercent: value });
    } else if (action === "release" || action === "recovery") {
      const value = Number.parseInt(valueRaw ?? "", 10);
      if (
        !Number.isFinite(value) ||
        value < DUCKING_RECOVERY_MS_MIN ||
        value > DUCKING_RECOVERY_MS_MAX
      ) {
        return `Usage: !duck release <${DUCKING_RECOVERY_MS_MIN}-${DUCKING_RECOVERY_MS_MAX}>`;
      }
      this.updateDuckingSettings({ recoveryMs: value });
    } else if (action === "threshold" || action === "threshold-db") {
      const value = Number.parseInt(valueRaw ?? "", 10);
      if (
        !Number.isFinite(value) ||
        value < DUCKING_THRESHOLD_DB_MIN ||
        value > DUCKING_THRESHOLD_DB_MAX
      ) {
        return `Usage: !duck threshold <${DUCKING_THRESHOLD_DB_MIN}-${DUCKING_THRESHOLD_DB_MAX}>`;
      }
      this.updateDuckingSettings({ thresholdDb: value });
    } else if (action === "status") {
      return this.formatDuckingSettings();
    } else {
      return [
        "Usage:",
        "!duck",
        "!duck <on|off>",
        `!duck percent <${DUCKING_VOLUME_PERCENT_MIN}-${DUCKING_VOLUME_PERCENT_MAX}>`,
        `!duck release <${DUCKING_RECOVERY_MS_MIN}-${DUCKING_RECOVERY_MS_MAX}>`,
        `!duck threshold <${DUCKING_THRESHOLD_DB_MIN}-${DUCKING_THRESHOLD_DB_MAX}>`,
      ].join("\n");
    }

    return this.formatDuckingSettings();
  }

  private async cmdPlaylist(cmd: ParsedCommand): Promise<string> {
    if (!cmd.args) return "Usage: !playlist <playlist ID or URL>";
    const provider = this.getProvider(cmd.flags);
    const id = this.extractId(cmd.args);
    const songs = await provider.getPlaylistSongs(id);
    if (songs.length === 0) return "Playlist is empty or not found";

    this.queue.clear();
    for (const song of songs) {
      this.queue.add({ ...song, platform: provider.platform });
    }
    const startIndex = chooseInitialQueueIndex({
      mode: this.queue.getMode(),
      queueSize: this.queue.size(),
    });
    const first = startIndex === null ? null : this.queue.playAt(startIndex);
    if (first) await this.resolveAndPlay(first);
    this.emit("stateChange");
    return `Loaded ${songs.length} songs. Now playing: ${first?.name ?? "unknown"}`;
  }

  private async cmdAlbum(cmd: ParsedCommand): Promise<string> {
    if (!cmd.args) return "Usage: !album <album ID>";
    const provider = this.getProvider(cmd.flags);
    const songs = await provider.getAlbumSongs(cmd.args);
    if (songs.length === 0) return "Album is empty or not found";

    this.queue.clear();
    for (const song of songs) {
      this.queue.add({ ...song, platform: provider.platform });
    }
    const startIndex = chooseInitialQueueIndex({
      mode: this.queue.getMode(),
      queueSize: this.queue.size(),
    });
    const first = startIndex === null ? null : this.queue.playAt(startIndex);
    if (first) await this.resolveAndPlay(first);
    this.emit("stateChange");
    return `Loaded ${songs.length} songs. Now playing: ${first?.name ?? "unknown"}`;
  }

  private async cmdFm(): Promise<string> {
    if (!this.neteaseProvider.getPersonalFm) {
      return "Personal FM is only available for NetEase Cloud Music";
    }
    const songs = await this.neteaseProvider.getPersonalFm();
    if (songs.length === 0)
      return "No FM songs available (need to login first)";

    this.queue.clear();
    for (const song of songs) {
      this.queue.add({ ...song, platform: "netease" });
    }
    const startIndex = chooseInitialQueueIndex({
      mode: this.queue.getMode(),
      queueSize: this.queue.size(),
    });
    const first = startIndex === null ? null : this.queue.playAt(startIndex);
    if (first) await this.resolveAndPlay(first);
    this.emit("stateChange");
    return `Personal FM started: ${first?.name ?? "unknown"} - ${first?.artist ?? ""}`;
  }

  private async cmdVote(msg?: TS3TextMessage): Promise<string> {
    if (!msg) return "Vote can only be used in TeamSpeak";
    this.voteSkipUsers.add(msg.invokerUid);
    const clients = await this.tsClient.getClientsInChannel();
    const totalUsers = clients.length - 1; // exclude the bot itself
    // At least 1 vote is always required — otherwise a single voter in an
    // otherwise empty channel (or a transient clients.length=1 race) could
    // unanimously "win" with needed=0.
    const needed = Math.max(1, Math.ceil(totalUsers / 2));
    const votes = this.voteSkipUsers.size;

    if (votes >= needed) {
      this.voteSkipUsers.clear();
      this.playNext().catch((err) => {
        this.logger.error({ err }, "playNext failed after vote skip");
      });
      return `Vote passed (${votes}/${needed}). Skipping to next song.`;
    }
    return `Vote to skip: ${votes}/${needed} (need ${needed - votes} more)`;
  }

  private async cmdLyrics(): Promise<string> {
    const song = this.queue.current();
    if (!song) return "Nothing is playing";
    const provider = this.getProviderFor(song.platform);
    const lyrics = await provider.getLyrics(song.id);
    if (lyrics.length === 0) return "No lyrics available";
    const lines = lyrics.slice(0, 10).map((l) => l.text);
    return `Lyrics for ${song.name}:\n${lines.join("\n")}`;
  }

  private async cmdMove(cmd: ParsedCommand): Promise<string> {
    if (!cmd.args) return "Usage: !move <channel name or ID>";
    await this.tsClient.joinChannel(cmd.args);
    return `Moved to channel: ${cmd.args}`;
  }

  private async cmdFollow(msg?: TS3TextMessage): Promise<string> {
    if (!msg) return "Follow can only be used in TeamSpeak";
    return "Following you to your channel";
  }

  private cmdHelp(): string {
    const p = this.config.commandPrefix;
    const maxVolume = getConfiguredMaxVolume(this.config);
    return [
      "TSMusicBot Commands:",
      `${p}play <song>  — Search and play`,
      `${p}play -q <song> — Search from QQ Music`,
      `${p}play -b <song> — Search from BiliBili`,
      `${p}play -y <song> — Search from YouTube (yt-dlp)`,
      `${p}play -s <song> — Search from Spotify`,
      `${p}add <song>   — Add to queue`,
      `${p}pause/resume — Pause/resume`,
      `${p}next/prev    — Next/previous`,
      `${p}stop         — Stop and clear queue`,
      `${p}vol <0-${maxVolume}>  — Set volume`,
      `${p}duck [on|off|percent|release] — Ducking settings`,
      `${p}queue        — Show queue`,
      `${p}mode <seq|loop|random|rloop> — Play mode`,
      `${p}playlist <id> — Load playlist`,
      `${p}album <id>   — Load album`,
      `${p}fm           — Personal FM (NetEase)`,
      `${p}vote         — Vote to skip`,
      `${p}lyrics       — Show lyrics`,
      `${p}now          — Current song info`,
      `${p}help         — This help message`,
    ].join("\n");
  }

  private async playNext(): Promise<void> {
    if (this.isAdvancing || !this.connected) return;
    this.isAdvancing = true;
    try {
      this.forcedAdvanceToken = null;
      this.voteSkipUsers.clear();
      const next = this.queue.next();
      if (next) {
        let started = await this.resolveAndPlay(next);
        if (!started) {
          // Skip to next if URL resolve fails (up to 3 retries)
          for (let i = 0; i < 3 && this.connected; i++) {
            const retry = this.queue.next();
            if (!retry) break;
            if (await this.resolveAndPlay(retry)) {
              started = true;
              break;
            }
          }
        }
        if (!started) {
          this.player.stop();
          this.profileManager.onSongChange(null).catch(() => {});
        }
      } else {
        this.player.stop();
        this.profileManager.onSongChange(null).catch(() => {});
      }
      this.emit("stateChange");
    } finally {
      this.isAdvancing = false;
    }
  }

  private extractId(input: string): string {
    const match = input.match(/[?&]id=(\d+)/);
    if (match) return match[1];
    const pathMatch = input.match(/\/(\d+)/);
    if (pathMatch) return pathMatch[1];
    return input;
  }

  getStatus(): BotStatus {
    return {
      id: this.id,
      name: this.name,
      connected: this.connected,
      playing: this.player.getState() === "playing",
      paused: this.player.getState() === "paused",
      currentSong: this.queue.current(),
      queueSize: this.queue.size(),
      volume: this.player.getVolume(),
      playMode: this.queue.getMode(),
      elapsed: this.player.getElapsed(),
      duckingEnabled: this.duckingSettings.enabled,
      duckingVolumePercent: this.duckingSettings.volumePercent,
      duckingRecoveryMs: this.duckingSettings.recoveryMs,
      duckingThresholdDb: this.duckingSettings.thresholdDb,
      duckingActive: this.duckingActive,
      duckingActivity: this.getDuckingActivity(),
      reconnecting: this.isReconnecting(),
    };
  }

  getQueue(): QueuedSong[] {
    return this.queue.list();
  }

  getPlayer(): AudioPlayer {
    return this.player;
  }

  async seek(seconds: number): Promise<void> {
    const current = this.queue.current();
    if (current?.platform === "spotify") {
      await this.spotifyPlayback?.seek(seconds);
      this.emit("stateChange");
      return;
    }
    this.player.seek(seconds);
    this.emit("stateChange");
  }

  getQueueManager(): PlayQueue {
    return this.queue;
  }

  isConnected(): boolean {
    return this.connected;
  }

  getProfileManager(): BotProfileManager {
    return this.profileManager;
  }

  getIdentityExport(): string | undefined {
    return this.tsClient.getIdentityExport();
  }
}
