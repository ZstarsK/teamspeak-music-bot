import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BotManager } from "./manager.js";
import { PlayMode } from "../audio/queue.js";
import { createDatabase, type BotDatabase } from "../data/database.js";
import { createQueueStore } from "../data/queue-store.js";
import { getDefaultConfig } from "../data/config.js";
import type { Logger } from "../logger.js";

const logger = {
  child() {
    return this;
  },
  debug() {},
  info() {},
  warn() {},
  error() {},
} as unknown as Logger;

const provider = {} as any;

describe("BotManager ducking config", () => {
  let database: BotDatabase;
  let manager: BotManager;

  beforeEach(() => {
    database = createDatabase(":memory:");
    manager = new BotManager(
      provider,
      provider,
      provider,
      database,
      getDefaultConfig(),
      logger,
    );
  });

  afterEach(() => {
    database.close();
  });

  it("persists and returns the ducking threshold", async () => {
    const bot = await manager.createBot({
      name: "Music Bot",
      serverAddress: "localhost",
      serverPort: 9987,
      nickname: "MusicBot",
      autoStart: false,
    });

    manager.updateBot(bot.id, {
      duckingRecoveryMs: 350,
      duckingThresholdDb: -20,
    });

    expect(manager.getBotConfig(bot.id)).toMatchObject({
      duckingRecoveryMs: 350,
      duckingThresholdDb: -20,
    });
    expect(bot.getStatus()).toMatchObject({
      duckingRecoveryMs: 350,
      duckingThresholdDb: -20,
    });
  });
});

describe("BotManager queue persistence", () => {
  let database: BotDatabase;
  let dir: string;

  beforeEach(() => {
    database = createDatabase(":memory:");
    dir = mkdtempSync(join(tmpdir(), "tsbot-queues-"));
  });

  afterEach(() => {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const song = (id: string) => ({
    id,
    name: `Song ${id}`,
    artist: "Artist",
    album: "Album",
    platform: "spotify" as const,
    coverUrl: "",
    duration: 180,
    url: "https://expired.example/stream",
  });

  it("saves the queue on shutdown and restores it, idle, on the next start", async () => {
    const first = new BotManager(provider, provider, provider, database, getDefaultConfig(), logger, undefined, undefined, createQueueStore(dir, logger));
    const bot = await first.createBot({
      name: "Music Bot",
      serverAddress: "localhost",
      serverPort: 9987,
      nickname: "MusicBot",
      autoStart: false,
    });
    const queue = bot.getQueueManager();
    queue.addMany([song("a"), song("b"), song("c")]);
    queue.setMode(PlayMode.Loop);
    queue.playAt(1);
    first.shutdown();

    const second = new BotManager(provider, provider, provider, database, getDefaultConfig(), logger, undefined, undefined, createQueueStore(dir, logger));
    await second.loadSavedBots();
    const restored = second.getBot(bot.id)!;
    const restoredQueue = restored.getQueueManager();
    expect(restoredQueue.list().map((s) => s.id)).toEqual(["a", "b", "c"]);
    expect(restoredQueue.current()?.id).toBe("b");
    expect(restoredQueue.getMode()).toBe(PlayMode.Loop);
    // Stream URLs expire, so they are resolved again at play time.
    expect(restoredQueue.list()[0]!.url).toBeUndefined();
    expect(restored.getPlayer().getState()).toBe("idle");
    second.shutdown();
  });

  it("starts empty when there is no saved queue", async () => {
    const manager = new BotManager(provider, provider, provider, database, getDefaultConfig(), logger, undefined, undefined, createQueueStore(dir, logger));
    const bot = await manager.createBot({
      name: "Music Bot",
      serverAddress: "localhost",
      serverPort: 9987,
      nickname: "MusicBot",
      autoStart: false,
    });
    manager.shutdown();
    writeFileSync(join(dir, `${bot.id}.json`), "{not json");

    const next = new BotManager(provider, provider, provider, database, getDefaultConfig(), logger, undefined, undefined, createQueueStore(dir, logger));
    await next.loadSavedBots();
    expect(next.getBot(bot.id)!.getQueueManager().size()).toBe(0);
    next.shutdown();
  });
});
