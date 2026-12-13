import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueuedSong } from "../audio/queue.js";
import { getDefaultConfig, type BotConfig } from "../data/config.js";
import type { Logger } from "../logger.js";

// --- Fakes for the TS client and the ffmpeg-backed player -----------------

vi.mock("../ts-protocol/client.js", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeTS3Client extends EventEmitter {
    static instances: FakeTS3Client[] = [];
    /** Outcomes for upcoming connect() calls; empty = succeed. */
    static connectResults: Array<"ok" | "fail" | "hang"> = [];
    alive = false;
    connectCalls = 0;
    disconnectCalls = 0;
    constructor() {
      super();
      FakeTS3Client.instances.push(this);
    }
    async connect(): Promise<void> {
      this.connectCalls++;
      const outcome = FakeTS3Client.connectResults.shift() ?? "ok";
      if (outcome === "hang") return new Promise<void>(() => {});
      if (outcome === "fail") throw new Error("handshake failed");
      this.alive = true;
      this.emit("connected");
    }
    /** Simulate the library closing the session (idle timeout, network loss). */
    drop(): void {
      this.alive = false;
      this.emit("disconnected");
    }
    disconnect(): void {
      this.disconnectCalls++;
      if (!this.alive) return;
      this.alive = false;
      setImmediate(() => this.emit("disconnected"));
    }
    getClientId(): number {
      return this.alive ? 42 : 0;
    }
    getIdentityExport(): string {
      return "identity";
    }
    async getClientsInChannel(): Promise<unknown[]> {
      return [];
    }
    async sendTextMessage(): Promise<void> {}
    async joinChannel(): Promise<void> {}
    async execCommand(): Promise<void> {}
    async sendCommandNoWait(): Promise<void> {}
    sendVoiceData(): void {}
    sendVoiceEnd(): void {}
    getChannelId(): bigint {
      return 1n;
    }
    getHost(): string {
      return "localhost";
    }
    getHttpQuery(): null {
      return null;
    }
  }
  return { TS3Client: FakeTS3Client };
});

vi.mock("../audio/player.js", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeAudioPlayer extends EventEmitter {
    static instances: FakeAudioPlayer[] = [];
    state: "idle" | "playing" | "paused" = "idle";
    elapsed = 0;
    plays: Array<{ url: string; seek: number }> = [];
    constructor() {
      super();
      FakeAudioPlayer.instances.push(this);
    }
    play(url: string, seek = 0): void {
      this.state = "playing";
      this.elapsed = seek;
      this.plays.push({ url, seek });
    }
    stop(): void {
      this.state = "idle";
      this.elapsed = 0;
    }
    getState() {
      return this.state;
    }
    getElapsed(): number {
      return this.elapsed;
    }
    getLastFrameAt(): number {
      return Date.now();
    }
    getVolume(): number {
      return 8;
    }
    pause(): void {
      this.state = "paused";
    }
    resume(): void {
      this.state = "playing";
    }
    seek(seconds: number): void {
      this.elapsed = seconds;
    }
    setDuckingActive(): void {}
    setDuckingConfig(): void {}
    setVolume(): void {}
    resetFailures(): void {}
    waitForNextFrame(): Promise<boolean> {
      return Promise.resolve(true);
    }
  }
  return { AudioPlayer: FakeAudioPlayer };
});

const { BotInstance, RECONNECT_DELAYS_MS } = await import("./instance.js");
const { TS3Client } = await import("../ts-protocol/client.js");
const { AudioPlayer } = await import("../audio/player.js");

interface FakeClient {
  alive: boolean;
  connectCalls: number;
  disconnectCalls: number;
  drop(): void;
  emit(event: string, ...args: unknown[]): boolean;
}
interface FakePlayer {
  state: "idle" | "playing" | "paused";
  elapsed: number;
  plays: Array<{ url: string; seek: number }>;
}
const FakeClientClass = TS3Client as unknown as {
  instances: FakeClient[];
  connectResults: Array<"ok" | "fail" | "hang">;
};
const FakePlayerClass = AudioPlayer as unknown as { instances: FakePlayer[] };

// --- Helpers ---------------------------------------------------------------

const logger = {
  child() {
    return this;
  },
  debug() {},
  info() {},
  warn() {},
  error() {},
} as unknown as Logger;

const song: QueuedSong = {
  id: "song-1",
  name: "Song One",
  artist: "Artist",
  album: "Album",
  platform: "netease",
  coverUrl: "",
  duration: 240,
};
const nextSong: QueuedSong = { ...song, id: "song-2", name: "Song Two" };

function makeBot(configOverrides: Partial<BotConfig> = {}) {
  const getSongUrl = vi.fn(async (id: string) => `https://cdn.example/${id}.mp3`);
  const provider = { getSongUrl } as any;
  const database = {
    getProfileConfig: () => ({
      avatarEnabled: false,
      descriptionEnabled: false,
      nicknameEnabled: false,
      awayStatusEnabled: false,
      channelDescEnabled: false,
      nowPlayingMsgEnabled: false,
    }),
    addPlayHistory: vi.fn(),
    getBotInstances: () => [],
    saveBotInstance: vi.fn(),
  } as any;
  const bot = new BotInstance({
    id: "bot-1",
    name: "Bot",
    tsOptions: { host: "ts.example", port: 9987, queryPort: 10011, nickname: "MusicBot" },
    neteaseProvider: provider,
    qqProvider: provider,
    bilibiliProvider: provider,
    youtubeProvider: provider,
    database,
    config: { ...getDefaultConfig(), ...configOverrides },
    logger,
  });
  const client = FakeClientClass.instances.at(-1)!;
  const player = FakePlayerClass.instances.at(-1)!;
  return { bot, client, player, getSongUrl, database };
}

async function startPlaying(bot: InstanceType<typeof BotInstance>, player: FakePlayer, at: number) {
  await bot.connect();
  bot.getQueueManager().add(song);
  bot.getQueueManager().add(nextSong);
  const first = bot.getQueueManager().next()!;
  expect(await bot.resolveAndPlay(first)).toBe(true);
  player.elapsed = at;
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeClientClass.instances.length = 0;
  FakeClientClass.connectResults.length = 0;
  FakePlayerClass.instances.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// --- Tests -------------------------------------------------------------------

describe("BotInstance auto-reconnect", () => {
  it("reconnects after a dropped connection and resumes the song near where it stopped", async () => {
    const { bot, client, player, database } = makeBot();
    await startPlaying(bot, player, 100);
    expect(database.addPlayHistory).toHaveBeenCalledTimes(1);

    client.drop();
    expect(bot.isConnected()).toBe(false);
    expect(bot.isReconnecting()).toBe(true);
    expect(player.state).toBe("idle");

    await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]!);

    expect(bot.isConnected()).toBe(true);
    expect(bot.isReconnecting()).toBe(false);
    expect(client.connectCalls).toBe(2);
    expect(player.plays.at(-1)).toEqual({ url: "https://cdn.example/song-1.mp3", seek: 98 });
    expect(bot.getQueueManager().current()?.id).toBe("song-1");
    // Resuming is not a new play: no duplicate history entry.
    expect(database.addPlayHistory).toHaveBeenCalledTimes(1);
  });

  it("keeps retrying with backoff until the server is reachable again", async () => {
    const { bot, client, player } = makeBot();
    await startPlaying(bot, player, 30);
    FakeClientClass.connectResults.push("fail", "fail");

    client.drop();
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]!); // attempt 1 fails
    expect(bot.isConnected()).toBe(false);
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[1]!); // attempt 2 fails
    expect(bot.isConnected()).toBe(false);
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[2]!); // attempt 3 succeeds

    expect(bot.isConnected()).toBe(true);
    expect(client.connectCalls).toBe(4);
    expect(player.plays.at(-1)?.seek).toBe(28);
  });

  it("gives up on a hung handshake and tries again", async () => {
    const { bot, client, player } = makeBot();
    await startPlaying(bot, player, 50);
    FakeClientClass.connectResults.push("hang");

    client.drop();
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]!); // attempt 1 hangs
    expect(bot.isConnected()).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000); // attempt timeout
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[1]!); // attempt 2 succeeds

    expect(bot.isConnected()).toBe(true);
    expect(player.plays.at(-1)?.seek).toBe(48);
  });

  it("plays the next song when the drop happened right at the end of a song", async () => {
    const { bot, client, player } = makeBot();
    await startPlaying(bot, player, 239);

    client.drop();
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]!);

    expect(bot.getQueueManager().current()?.id).toBe("song-2");
    expect(player.plays.at(-1)).toEqual({ url: "https://cdn.example/song-2.mp3", seek: 0 });
  });

  it("reconnects without starting music when nothing was playing", async () => {
    const { bot, client, player } = makeBot();
    await bot.connect();

    client.drop();
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]!);

    expect(bot.isConnected()).toBe(true);
    expect(player.plays).toEqual([]);
  });

  it("skips to the next song if the interrupted one can no longer be resolved", async () => {
    const { bot, client, player, getSongUrl } = makeBot();
    await startPlaying(bot, player, 60);
    getSongUrl.mockImplementationOnce(async () => null as unknown as string);

    client.drop();
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]!);

    expect(bot.getQueueManager().current()?.id).toBe("song-2");
    expect(player.plays.at(-1)?.url).toBe("https://cdn.example/song-2.mp3");
  });

  it("does not reconnect after an explicit disconnect", async () => {
    const { bot, client, player } = makeBot();
    await startPlaying(bot, player, 10);

    bot.disconnect();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(bot.isConnected()).toBe(false);
    expect(bot.isReconnecting()).toBe(false);
    expect(client.connectCalls).toBe(1);
  });

  it("stops a pending reconnect when the bot is stopped meanwhile", async () => {
    const { bot, client, player } = makeBot();
    await startPlaying(bot, player, 10);

    client.drop();
    expect(bot.isReconnecting()).toBe(true);
    bot.disconnect();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(bot.isConnected()).toBe(false);
    expect(client.connectCalls).toBe(1);
  });

  it("stays offline after being kicked or banned by an admin", async () => {
    const { bot, client, player } = makeBot();
    await startPlaying(bot, player, 10);

    client.emit("removedByServer", { reasonID: 5, reasonMsg: "bye" });
    client.drop();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(bot.isConnected()).toBe(false);
    expect(client.connectCalls).toBe(1);

    // A manual start works again and re-arms auto-reconnect.
    await bot.connect();
    client.drop();
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]!);
    expect(bot.isConnected()).toBe(true);
  });

  it("can be turned off in config", async () => {
    const { bot, client, player } = makeBot({ autoReconnect: false });
    await startPlaying(bot, player, 10);

    client.drop();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(bot.isConnected()).toBe(false);
    expect(client.connectCalls).toBe(1);
  });

  it("keeps trying when the initial auto-start failed", async () => {
    const { bot, client } = makeBot();
    FakeClientClass.connectResults.push("fail");
    await expect(bot.connect()).rejects.toThrow("handshake failed");

    bot.armAutoReconnect("initial auto-connect failed");
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]!);

    expect(bot.isConnected()).toBe(true);
    expect(client.connectCalls).toBe(2);
  });

  it("reports reconnecting in its status", async () => {
    const { bot, client } = makeBot();
    await bot.connect();
    client.drop();
    expect(bot.getStatus()).toMatchObject({ connected: false, reconnecting: true });
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]!);
    expect(bot.getStatus()).toMatchObject({ connected: true, reconnecting: false });
  });
});

describe("BotInstance resume", () => {
  it("starts the queue's current song when nothing is loaded (e.g. a restored queue)", async () => {
    const { bot, player } = makeBot();
    await bot.connect();
    bot.getQueueManager().restore({ songs: [song, nextSong], currentIndex: 1, mode: "seq" });
    expect(player.state).toBe("idle");

    await bot.executeCommand({ name: "resume", args: "" } as any);
    expect(player.plays).toEqual([{ url: "https://cdn.example/song-2.mp3", seek: 0 }]);
    expect(player.state).toBe("playing");
  });

  it("only unpauses when a song is already loaded", async () => {
    const { bot, player } = makeBot();
    await startPlaying(bot, player, 30);
    player.state = "paused";

    await bot.executeCommand({ name: "resume", args: "" } as any);
    expect(player.plays).toHaveLength(1);
    expect(player.state).toBe("playing");
  });
});
