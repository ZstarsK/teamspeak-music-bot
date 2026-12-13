import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import {
  BotInstance,
  type BotInstanceOptions,
} from "./instance.js";
import type { MusicProvider } from "../music/provider.js";
import type { SpotifyProvider } from "../music/spotify.js";
import { YouTubeProvider } from "../music/youtube.js";
import type { BotDatabase } from "../data/database.js";
import type { QueueStore } from "../data/queue-store.js";
import { getDefaultDuckingSettings, type BotConfig, type DuckingSettings } from "../data/config.js";
import type { Logger } from "../logger.js";

import type { ServerProtocol } from "../ts-protocol/client.js";

/**
 * Run bot.connect() with a hard deadline. If the handshake hangs (e.g. the
 * server silently drops the connection after initivexpand2), we tear the
 * instance down instead of waiting for the library's 60s idle timeout, so
 * the HTTP /start call returns promptly and the UI doesn't lock up.
 */
async function connectWithTimeout(
  bot: BotInstance,
  ms: number,
  logger: Logger
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`connect timeout after ${ms}ms`)),
      ms
    );
  });
  try {
    await Promise.race([bot.connect(), timeout]);
  } catch (err) {
    logger.warn(
      { err, botId: bot.id },
      "Connect failed or timed out — tearing down instance"
    );
    try {
      bot.disconnect();
    } catch {
      // ignore teardown errors
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface CreateBotParams {
  name: string;
  serverAddress: string;
  serverPort: number;
  queryPort?: number;
  nickname: string;
  defaultChannel?: string;
  channelPassword?: string;
  autoStart?: boolean;
  /** Force TS3 or TS6 protocol; omit or "unknown" for auto-detect. */
  serverProtocol?: ServerProtocol;
  /** API key for TS6 HTTP Query (port 10080/10443). */
  ts6ApiKey?: string;
  /** Password required to join the TS server. */
  serverPassword?: string;
  duckingEnabled?: boolean;
  duckingVolumePercent?: number;
  duckingRecoveryMs?: number;
  duckingThresholdDb?: number;
}

export class BotManager extends EventEmitter {
  private bots = new Map<string, BotInstance>();
  private neteaseProvider: MusicProvider;
  private qqProvider: MusicProvider;
  private bilibiliProvider: MusicProvider;
  private youtubeProvider: MusicProvider;
  private spotifyProvider: SpotifyProvider | null;
  private spotifyCacheDir: string | undefined;
  private database: BotDatabase;
  private config: BotConfig;
  private logger: Logger;

  constructor(
    neteaseProvider: MusicProvider,
    qqProvider: MusicProvider,
    bilibiliProvider: MusicProvider,
    database: BotDatabase,
    config: BotConfig,
    logger: Logger,
    spotifyProvider?: SpotifyProvider,
    spotifyCacheDir?: string,
    private readonly queueStore: QueueStore | null = null,
  ) {
    super();
    this.neteaseProvider = neteaseProvider;
    this.qqProvider = qqProvider;
    this.bilibiliProvider = bilibiliProvider;
    this.youtubeProvider = new YouTubeProvider();
    this.spotifyProvider = spotifyProvider ?? null;
    this.spotifyCacheDir = spotifyCacheDir;
    this.database = database;
    this.config = config;
    this.logger = logger;
  }

  async createBot(params: CreateBotParams): Promise<BotInstance> {
    const id = crypto.randomUUID();
    const defaultDucking = getDefaultDuckingSettings();
    const duckingSettings: DuckingSettings = {
      enabled: params.duckingEnabled ?? defaultDucking.enabled,
      volumePercent: params.duckingVolumePercent ?? defaultDucking.volumePercent,
      recoveryMs: params.duckingRecoveryMs ?? defaultDucking.recoveryMs,
      thresholdDb: params.duckingThresholdDb ?? defaultDucking.thresholdDb,
    };

    const bot = new BotInstance({
      id,
      name: params.name,
      tsOptions: {
        host: params.serverAddress,
        port: params.serverPort,
        queryPort: params.queryPort ?? 10011,
        nickname: params.nickname,
        defaultChannel: params.defaultChannel,
        channelPassword: params.channelPassword,
        serverPassword: params.serverPassword,
        serverProtocol: params.serverProtocol,
        ts6ApiKey: params.ts6ApiKey,
      },
      neteaseProvider: this.neteaseProvider,
      qqProvider: this.qqProvider,
      bilibiliProvider: this.bilibiliProvider,
      youtubeProvider: this.youtubeProvider,
      ...(this.spotifyProvider ? { spotifyProvider: this.spotifyProvider } : {}),
      ...(this.spotifyCacheDir ? { spotifyCacheDir: this.spotifyCacheDir } : {}),
      database: this.database,
      config: this.config,
      logger: this.logger,
      duckingSettings,
    });

    this.bots.set(id, bot);
    this.emit("botInstance", bot);

    this.database.saveBotInstance({
      id,
      name: params.name,
      serverAddress: params.serverAddress,
      serverPort: params.serverPort,
      nickname: params.nickname,
      defaultChannel: params.defaultChannel ?? "",
      channelPassword: params.channelPassword ?? "",
      autoStart: params.autoStart ?? false,
      serverProtocol: params.serverProtocol ?? "",
      ts6ApiKey: params.ts6ApiKey ?? "",
      serverPassword: params.serverPassword ?? "",
      duckingEnabled: duckingSettings.enabled,
      duckingVolumePercent: duckingSettings.volumePercent,
      duckingRecoveryMs: duckingSettings.recoveryMs,
      duckingThresholdDb: duckingSettings.thresholdDb,
    });

    this.logger.info({ botId: id, name: params.name }, "Bot instance created");
    return bot;
  }

  async removeBot(id: string): Promise<void> {
    const bot = this.bots.get(id);
    if (bot) {
      bot.disconnect();
      this.bots.delete(id);
    }
    this.database.deleteBotInstance(id);
    this.emit("botInstanceRemoved", id);
    this.logger.info({ botId: id }, "Bot instance removed");
  }

  updateBot(id: string, params: Partial<CreateBotParams>): void {
    const instances = this.database.getBotInstances();
    const existing = instances.find((i) => i.id === id);
    if (!existing) throw new Error(`Bot ${id} not found`);

    this.database.saveBotInstance({
      ...existing,
      name: params.name ?? existing.name,
      serverAddress: params.serverAddress ?? existing.serverAddress,
      serverPort: params.serverPort ?? existing.serverPort,
      nickname: params.nickname ?? existing.nickname,
      defaultChannel: params.defaultChannel ?? existing.defaultChannel,
      channelPassword: params.channelPassword ?? existing.channelPassword,
      serverProtocol: params.serverProtocol ?? existing.serverProtocol,
      ts6ApiKey: params.ts6ApiKey ?? existing.ts6ApiKey,
      serverPassword: params.serverPassword ?? existing.serverPassword,
      duckingEnabled: params.duckingEnabled ?? existing.duckingEnabled,
      duckingVolumePercent: params.duckingVolumePercent ?? existing.duckingVolumePercent,
      duckingRecoveryMs: params.duckingRecoveryMs ?? existing.duckingRecoveryMs,
      duckingThresholdDb: params.duckingThresholdDb ?? existing.duckingThresholdDb,
    });
    // Update in-memory name immediately (other fields need reconnect)
    const bot = this.bots.get(id);
    if (bot && params.name) {
      bot.name = params.name;
    }
    if (
      bot &&
      (
        params.duckingEnabled !== undefined ||
        params.duckingVolumePercent !== undefined ||
        params.duckingRecoveryMs !== undefined ||
        params.duckingThresholdDb !== undefined
      )
    ) {
      bot.updateDuckingSettings(
        {
          ...(params.duckingEnabled !== undefined ? { enabled: params.duckingEnabled } : {}),
          ...(params.duckingVolumePercent !== undefined ? { volumePercent: params.duckingVolumePercent } : {}),
          ...(params.duckingRecoveryMs !== undefined ? { recoveryMs: params.duckingRecoveryMs } : {}),
          ...(params.duckingThresholdDb !== undefined ? { thresholdDb: params.duckingThresholdDb } : {}),
        },
        false,
      );
    }
    this.logger.info({ botId: id }, "Bot instance config updated (connection changes need restart)");
  }

  getBotConfig(id: string): import("../data/database.js").BotInstance | undefined {
    return this.database.getBotInstances().find((i) => i.id === id);
  }

  getBot(id: string): BotInstance | undefined {
    return this.bots.get(id);
  }

  getAllBots(): BotInstance[] {
    return Array.from(this.bots.values());
  }

  async startBot(id: string): Promise<void> {
    const oldBot = this.bots.get(id);
    if (!oldBot) throw new Error(`Bot ${id} not found`);

    // Always tear down the outgoing instance before creating a replacement.
    // Covers three cases:
    //   1. oldBot is fully connected (manual restart)
    //   2. oldBot is mid-handshake from a prior rapid start (isConnected()
    //      still returns false but the library client is live and will leak
    //      a TS session if we abandon it)
    //   3. oldBot was just created by createBot but never connected — the
    //      disconnect call is a cheap no-op here.
    // Calling disconnect() is idempotent (disconnectEmitted guards event
    // emission), so this is safe in all states.
    const queueSnapshot = oldBot.getQueueManager().snapshot();
    oldBot.disconnect();

    // Reload config from database so updated settings (channel, nickname, etc.) take effect
    const saved = this.database.getBotInstances().find((i) => i.id === id);
    if (saved) {
      const proto = saved.serverProtocol as "ts3" | "ts6" | "" | undefined;
      const bot = new BotInstance({
        id: saved.id,
        name: saved.name,
        tsOptions: {
          host: saved.serverAddress,
          port: saved.serverPort,
          queryPort: proto === "ts6" ? 10080 : 10011,
          nickname: saved.nickname,
          // Reuse the stored identity so server groups assigned to this bot
          // survive restarts — without this the TS server sees a new UID
          // each connect and strips all previously granted groups.
          identity: saved.identity || undefined,
          defaultChannel: saved.defaultChannel || undefined,
          channelPassword: saved.channelPassword || undefined,
          serverPassword: saved.serverPassword || undefined,
          serverProtocol: proto === "ts3" || proto === "ts6" ? proto : undefined,
          ts6ApiKey: saved.ts6ApiKey || undefined,
        },
        neteaseProvider: this.neteaseProvider,
        qqProvider: this.qqProvider,
        bilibiliProvider: this.bilibiliProvider,
        youtubeProvider: this.youtubeProvider,
        ...(this.spotifyProvider ? { spotifyProvider: this.spotifyProvider } : {}),
        ...(this.spotifyCacheDir ? { spotifyCacheDir: this.spotifyCacheDir } : {}),
        database: this.database,
        config: this.config,
        logger: this.logger,
        duckingSettings: {
          enabled: saved.duckingEnabled,
          volumePercent: saved.duckingVolumePercent,
          recoveryMs: saved.duckingRecoveryMs,
          thresholdDb: saved.duckingThresholdDb,
        },
      });
      // A restart from the web UI keeps the queue the old instance had.
      bot.getQueueManager().restore(queueSnapshot);
      this.bots.set(id, bot);
      this.emit("botInstance", bot);
      await connectWithTimeout(bot, 15_000, this.logger);
      // Mark as autoStart so it reconnects on Docker restart, and persist identity
      this.database.saveBotInstance({ ...saved, autoStart: true });
      this.persistBotIdentity(saved, bot);
    } else {
      await connectWithTimeout(oldBot, 15_000, this.logger);
    }
  }

  stopBot(id: string): void {
    const bot = this.bots.get(id);
    if (!bot) throw new Error(`Bot ${id} not found`);
    bot.disconnect();

    // Mark as not autoStart so it stays stopped on Docker restart
    const saved = this.database.getBotInstances().find((i) => i.id === id);
    if (saved) {
      this.database.saveBotInstance({ ...saved, autoStart: false });
    }
  }

  async loadSavedBots(): Promise<void> {
    const savedInstances = this.database.getBotInstances();
    for (const saved of savedInstances) {
      const proto = saved.serverProtocol as "ts3" | "ts6" | "" | undefined;
      const bot = new BotInstance({
        id: saved.id,
        name: saved.name,
        tsOptions: {
          host: saved.serverAddress,
          port: saved.serverPort,
          queryPort: proto === "ts6" ? 10080 : 10011,
          nickname: saved.nickname,
          identity: saved.identity || undefined,
          defaultChannel: saved.defaultChannel || undefined,
          channelPassword: saved.channelPassword || undefined,
          serverPassword: saved.serverPassword || undefined,
          serverProtocol: proto === "ts3" || proto === "ts6" ? proto : undefined,
          ts6ApiKey: saved.ts6ApiKey || undefined,
        },
        neteaseProvider: this.neteaseProvider,
        qqProvider: this.qqProvider,
        bilibiliProvider: this.bilibiliProvider,
        youtubeProvider: this.youtubeProvider,
        ...(this.spotifyProvider ? { spotifyProvider: this.spotifyProvider } : {}),
        ...(this.spotifyCacheDir ? { spotifyCacheDir: this.spotifyCacheDir } : {}),
        database: this.database,
        config: this.config,
        logger: this.logger,
        duckingSettings: {
          enabled: saved.duckingEnabled,
          volumePercent: saved.duckingVolumePercent,
          recoveryMs: saved.duckingRecoveryMs,
          thresholdDb: saved.duckingThresholdDb,
        },
      });
      this.restoreSavedQueue(bot);

      this.bots.set(saved.id, bot);
      this.emit("botInstance", bot);

      // Only auto-connect bots that have autoStart enabled
      if (saved.autoStart) {
        bot.connect().then(() => {
          // Persist identity after successful connection for future restarts
          this.persistBotIdentity(saved, bot);
          this.logger.info(
            { botId: saved.id, name: saved.name },
            "Auto-connected saved bot"
          );
        }).catch((err) => {
          // Keep retrying in the background (network or TS server may not be
          // up yet after a reboot) unless the bot was stopped or replaced
          // while this attempt was running.
          const stillWanted =
            this.bots.get(saved.id) === bot &&
            this.database.getBotInstances().find((i) => i.id === saved.id)?.autoStart;
          this.logger.error(
            { err, botId: saved.id, name: saved.name, willRetry: Boolean(stillWanted) },
            "Failed to auto-connect bot",
          );
          if (stillWanted) bot.armAutoReconnect("initial auto-connect failed");
        });

        // Stagger connections to avoid overwhelming the TS server
        await new Promise((resolve) => setTimeout(resolve, 1000));
      } else {
        this.logger.info(
          { botId: saved.id, name: saved.name },
          "Loaded bot (autoStart disabled, not connecting)"
        );
      }
    }

    this.logger.info(
      { count: savedInstances.length },
      "Loaded saved bot instances"
    );
  }

  private persistBotIdentity(saved: import("../data/database.js").BotInstance, bot: BotInstance): void {
    const identity = bot.getIdentityExport();
    if (identity && identity !== saved.identity) {
      this.database.saveBotInstance({ ...saved, identity });
    }
  }

  /** Put back the queue saved at the last shutdown, without starting playback. */
  private restoreSavedQueue(bot: BotInstance): void {
    const saved = this.queueStore?.load(bot.id);
    if (!saved) return;
    const count = bot.getQueueManager().restore(saved);
    if (count > 0) {
      this.logger.info({ botId: bot.id, songs: count }, "Restored saved play queue");
    }
  }

  shutdown(): void {
    for (const bot of this.bots.values()) {
      this.queueStore?.save(bot.id, bot.getQueueManager().snapshot());
      bot.disconnect();
    }
    this.bots.clear();
  }
}
