import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AudioPlayer } from "../audio/player.js";
import { getDefaultConfig } from "../data/config.js";
import type { Logger } from "../logger.js";
import type { Song } from "./provider.js";
import {
  applySoloistEvent,
  createSoloistSnapshot,
  decideSoloistTrackProgress,
  estimateSoloistPositionMs,
  SoloistPlaybackEngine,
  type SoloistCapture,
  type SoloistSnapshot,
  type SoloistSocketLike,
} from "./soloist-playback.js";

function makeLogger(): Logger {
  const logger: any = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  logger.child = () => logger;
  return logger as Logger;
}

const TRACK = "spotify:track:aaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "spotify:track:bbbbbbbbbbbbbbbbbbbbbb";
const RELINKED = "spotify:track:cccccccccccccccccccccc";

function item(uri: string, durationMs = 200_000) {
  return { uri, entity_type: "track", decorations: { playback: { duration_ms: durationMs } } };
}

type Command = { type: string; command: string } & Record<string, unknown>;

/** Scriptable stand-in for Soloist's WebSocket API. */
class FakeSoloist {
  loggedIn = true;
  isActive = false;
  volume = 40;
  /** Refuse new connections, as while the service is restarting. */
  down = false;
  /** How a `play` with a URI behaves. */
  onPlayUri: (socket: FakeSocket, uri: string) => void = (socket, uri) => {
    socket.push({ type: "track_changed", item: item(uri) });
    socket.push({ type: "playback_changed", status: "playing" });
    socket.push({ type: "position_sync", position: { position_ms: 0, timestamp_ms: this.now(), speed: 1 } });
  };
  onResume: (socket: FakeSocket) => void = (socket) => {
    socket.push({ type: "playback_changed", status: "playing" });
  };
  sockets: FakeSocket[] = [];
  commands: Command[] = [];
  now = (): number => Date.now();

  connect(): FakeSocket {
    const socket = new FakeSocket(this);
    this.sockets.push(socket);
    return socket;
  }

  get socket(): FakeSocket {
    return this.sockets[this.sockets.length - 1]!;
  }

  commandNames(): string[] {
    return this.commands.map((c) => (c.uri ? `${c.command}:${String(c.uri)}` : c.command));
  }

  handle(socket: FakeSocket, cmd: Command): void {
    this.commands.push(cmd);
    socket.push({ type: "command_result", command: cmd.command });
    switch (cmd.command) {
      case "activate":
        this.isActive = true;
        socket.push({ type: "device_changed", is_active: true, device_name: "test" });
        break;
      case "set_volume":
        this.volume = Number(cmd.volume);
        socket.push({ type: "volume_changed", volume: this.volume });
        break;
      case "play":
        if (typeof cmd.uri === "string") this.onPlayUri(socket, cmd.uri);
        else this.onResume(socket);
        break;
      case "pause":
        socket.push({ type: "playback_changed", status: "paused" });
        break;
      case "seek":
        socket.push({
          type: "position_sync",
          position: { position_ms: Number(cmd.position_ms), timestamp_ms: this.now(), speed: 1 },
        });
        break;
      default:
        break;
    }
  }
}

class FakeSocket extends EventEmitter implements SoloistSocketLike {
  readyState = 0;

  constructor(private readonly server: FakeSoloist) {
    super();
    queueMicrotask(() => {
      if (server.down) {
        this.readyState = 3;
        this.emit("error", new Error("connect ECONNREFUSED"));
        this.emit("close");
        return;
      }
      this.readyState = 1;
      this.emit("open");
      this.push({ type: "auth_state", logged_in: server.loggedIn, is_active: server.isActive, device_name: "test" });
      if (server.loggedIn) {
        this.push({ type: "playback_state", status: "idle", item: { uri: "", decorations: {} }, volume: server.volume, is_active: server.isActive });
      }
    });
  }

  send(data: string): void {
    const cmd = JSON.parse(data) as Command;
    queueMicrotask(() => this.server.handle(this, cmd));
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }

  push(event: Record<string, unknown>): void {
    if (this.readyState !== 1) return;
    this.emit("message", Buffer.from(JSON.stringify(event)));
  }
}

interface PlayOptions {
  cleanup?: () => void;
  onSourceClosed?: (event: any) => void;
}

function makePlayer() {
  let current: PlayOptions | null = null;
  const player = {
    state: "idle" as "idle" | "playing" | "paused",
    discarding: false,
    playPcmStream: vi.fn((_stream: NodeJS.ReadableStream, options: PlayOptions) => {
      const previous = current;
      current = options;
      previous?.cleanup?.();
      player.state = "playing";
      player.discarding = false;
    }),
    setDiscardingAudio: vi.fn((value: boolean) => {
      player.discarding = value;
    }),
    flushBufferedAudio: vi.fn(),
    markSeek: vi.fn(),
    pause: vi.fn(() => {
      player.state = "paused";
    }),
    stop: vi.fn((opts: { skipCleanup?: boolean } = {}) => {
      const previous = current;
      current = null;
      player.state = "idle";
      if (!opts.skipCleanup) previous?.cleanup?.();
    }),
    getState: () => player.state,
    closeSource: (reason = "closed") => current?.onSourceClosed?.({ reason }),
  };
  return player;
}

function makeCaptures() {
  const captures: Array<SoloistCapture & { stopped: boolean }> = [];
  const spawnCapture = (): SoloistCapture => {
    const capture = {
      stream: new PassThrough(),
      stopped: false,
      stop() {
        capture.stopped = true;
      },
    };
    captures.push(capture);
    return capture;
  };
  return { captures, spawnCapture };
}

function song(id = "aaaaaaaaaaaaaaaaaaaaaa"): Song {
  return { id, name: "Song", artist: "Artist", album: "Album", duration: 200, coverUrl: "", platform: "spotify" } as Song;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

function setup() {
  const server = new FakeSoloist();
  const { captures, spawnCapture } = makeCaptures();
  const engine = new SoloistPlaybackEngine(
    (id) => `spotify:track:${id}`,
    { ...getDefaultConfig(), spotifyPlaybackBackend: "soloist" },
    makeLogger(),
    { createSocket: () => server.connect(), spawnCapture },
  );
  const player = makePlayer();
  return { server, captures, engine, player, asPlayer: player as unknown as AudioPlayer };
}

describe("soloist snapshot helpers", () => {
  it("folds playback_state including the item duration", () => {
    const s = applySoloistEvent(createSoloistSnapshot(), {
      type: "playback_state",
      status: "playing",
      item: item(TRACK, 237_000),
      position: { position_ms: 5_000, timestamp_ms: 1_000, speed: 1 },
      volume: 100,
      is_active: true,
    });
    expect(s).toMatchObject({
      loggedIn: true,
      isActive: true,
      status: "playing",
      itemUri: TRACK,
      durationMs: 237_000,
      volume: 100,
    });
  });

  it("tracks auth, device, track and position events", () => {
    let s = createSoloistSnapshot();
    s = applySoloistEvent(s, { type: "auth_state", logged_in: true, is_active: false });
    s = applySoloistEvent(s, { type: "device_changed", is_active: true });
    s = applySoloistEvent(s, { type: "track_changed", item: item(OTHER, 90_000) });
    s = applySoloistEvent(s, { type: "playback_changed", status: "buffering" });
    s = applySoloistEvent(s, { type: "position_sync", position: { position_ms: 42, timestamp_ms: 7, speed: 0 } });
    expect(s).toMatchObject({ loggedIn: true, isActive: true, itemUri: OTHER, durationMs: 90_000, status: "buffering" });
    expect(s.position).toEqual({ position_ms: 42, timestamp_ms: 7, speed: 0 });
  });

  it("extrapolates the position only while playing", () => {
    expect(estimateSoloistPositionMs({ position_ms: 1_000, timestamp_ms: 10_000, speed: 1 }, 12_500)).toBe(3_500);
    expect(estimateSoloistPositionMs({ position_ms: 1_000, timestamp_ms: 10_000, speed: 0 }, 12_500)).toBe(1_000);
    expect(estimateSoloistPositionMs(null, 12_500)).toBe(0);
  });
});

describe("decideSoloistTrackProgress", () => {
  const base: SoloistSnapshot = {
    ...createSoloistSnapshot(),
    loggedIn: true,
    isActive: true,
    status: "playing",
    itemUri: TRACK,
    durationMs: 200_000,
    position: { position_ms: 100_000, timestamp_ms: 0, speed: 1 },
  };
  const decide = (next: Partial<SoloistSnapshot>, pausedByBot = false, nowMs = 0) =>
    decideSoloistTrackProgress({ trackUri: TRACK, durationMs: 200_000, previous: base, next: { ...base, ...next }, pausedByBot, nowMs });

  it("ends when Soloist moves on to another track (autoplay)", () => {
    expect(decide({ itemUri: OTHER })).toBe("end");
  });

  it("ends when Soloist goes idle", () => {
    expect(decide({ status: "idle" })).toBe("end");
  });

  it("ends on an unrequested pause at the end of the track", () => {
    expect(decide({ status: "paused", position: { position_ms: 199_000, timestamp_ms: 0, speed: 0 } })).toBe("end");
  });

  it("keeps going on a pause the bot asked for, or mid-track", () => {
    expect(decide({ status: "paused", position: { position_ms: 199_000, timestamp_ms: 0, speed: 0 } }, true)).toBe("continue");
    expect(decide({ status: "paused", position: { position_ms: 50_000, timestamp_ms: 0, speed: 0 } })).toBe("continue");
    expect(decide({ status: "buffering" })).toBe("continue");
  });

  it("judges a pause only on the event that caused it", () => {
    const pausedNearEnd: SoloistSnapshot = {
      ...base,
      status: "paused",
      position: { position_ms: 199_000, timestamp_ms: 0, speed: 0 },
    };
    expect(
      decideSoloistTrackProgress({
        trackUri: TRACK,
        durationMs: 200_000,
        previous: pausedNearEnd,
        next: { ...pausedNearEnd, volume: 50 },
        pausedByBot: false,
        nowMs: 0,
      }),
    ).toBe("continue");
  });

  it("reports a takeover by another Spotify client", () => {
    expect(decide({ isActive: false, status: "paused" })).toBe("taken-over");
  });
});

describe("SoloistPlaybackEngine", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("activates Soloist, plays the track and releases audio once it is playing", async () => {
    const { server, engine, player, asPlayer, captures } = setup();
    await engine.play(song(), asPlayer, vi.fn());

    expect(server.commandNames()).toEqual(["activate", "set_volume", `play:${TRACK}`]);
    expect(captures).toHaveLength(1);
    expect(player.playPcmStream).toHaveBeenCalledWith(captures[0]!.stream, expect.objectContaining({ inputSampleRate: 48_000, suppressTrackEnd: true }));
    expect(player.setDiscardingAudio).toHaveBeenNthCalledWith(1, true);
    expect(player.discarding).toBe(false);
    expect(player.markSeek).toHaveBeenCalled();
  });

  it("resumes a track that Soloist loaded paused", async () => {
    const { server, engine, asPlayer } = setup();
    server.onPlayUri = (socket, uri) => {
      socket.push({ type: "track_changed", item: item(uri) });
      socket.push({ type: "playback_changed", status: "paused" });
    };
    const playing = engine.play(song(), asPlayer, vi.fn());
    await flush();
    await vi.advanceTimersByTimeAsync(1_600);
    await playing;
    expect(server.commandNames()).toEqual(["activate", "set_volume", `play:${TRACK}`, "play"]);
  });

  it("follows a track Spotify relinked to another release", async () => {
    const { server, engine, player, asPlayer } = setup();
    server.onPlayUri = (socket) => {
      socket.push({ type: "track_changed", item: item(RELINKED) });
      socket.push({ type: "playback_changed", status: "playing" });
    };
    const onEnd = vi.fn();
    await engine.play(song(), asPlayer, onEnd);
    expect(player.discarding).toBe(false);

    // Still the same (relinked) track: not an end.
    server.socket.push({ type: "playback_changed", status: "buffering" });
    await flush();
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("fails when Soloist never starts the track", async () => {
    const { server, engine, player, asPlayer, captures } = setup();
    server.onPlayUri = () => undefined;
    server.onResume = () => undefined;
    const playing = engine.play(song(), asPlayer, vi.fn());
    const assertion = expect(playing).rejects.toThrow(/did not start/);
    await flush();
    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;
    expect(player.stop).toHaveBeenCalledWith({ skipCleanup: true });
    expect(captures[0]!.stopped).toBe(true);
  });

  it("refuses to play when Soloist is not paired", async () => {
    const { server, engine, asPlayer } = setup();
    server.loggedIn = false;
    await expect(engine.play(song(), asPlayer, vi.fn())).rejects.toThrow(/not logged in/);
  });

  it("at track end mutes the next autoplay track, pauses Soloist and advances", async () => {
    const { server, engine, player, asPlayer } = setup();
    const onEnd = vi.fn();
    await engine.play(song(), asPlayer, onEnd);
    server.commands.length = 0;

    server.socket.push({ type: "track_changed", item: item(OTHER) });
    await flush();

    expect(player.discarding).toBe(true);
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(server.commandNames()).toContain("pause");
    // The queue did not start anything new, so the bot stops its player.
    expect(player.stop).toHaveBeenCalled();
  });

  it("switching to the next Spotify track does not pause Soloist in between", async () => {
    const { server, engine, asPlayer, captures } = setup();
    await engine.play(song(), asPlayer, vi.fn());
    server.commands.length = 0;

    await engine.play(song("bbbbbbbbbbbbbbbbbbbbbb"), asPlayer, vi.fn());
    expect(server.commandNames()).toEqual([`play:${OTHER}`]);
    expect(captures[0]!.stopped).toBe(true);
    expect(captures[1]!.stopped).toBe(false);
  });

  it("pauses Soloist when the bot's player is stopped", async () => {
    const { server, engine, player, asPlayer, captures } = setup();
    const onEnd = vi.fn();
    await engine.play(song(), asPlayer, onEnd);
    server.commands.length = 0;

    player.stop();
    await flush();
    expect(captures[0]!.stopped).toBe(true);
    expect(server.commandNames()).toEqual(["pause"]);
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("a pause the bot asked for is not treated as the end of the track", async () => {
    const { server, engine, asPlayer } = setup();
    const onEnd = vi.fn();
    await engine.play(song(), asPlayer, onEnd);
    server.socket.push({ type: "position_sync", position: { position_ms: 199_500, timestamp_ms: Date.now(), speed: 1 } });
    await engine.pause();
    await flush();
    expect(onEnd).not.toHaveBeenCalled();

    await engine.resume();
    await flush();
    // Resuming near the end must not be mistaken for the track finishing.
    expect(onEnd).not.toHaveBeenCalled();
    expect(server.commandNames().slice(-2)).toEqual(["pause", "play"]);
  });

  it("hands playback over to another Spotify client without skipping", async () => {
    const { server, engine, player, asPlayer } = setup();
    const onEnd = vi.fn();
    await engine.play(song(), asPlayer, onEnd);

    server.socket.push({ type: "device_changed", is_active: false });
    server.socket.push({ type: "playback_changed", status: "paused" });
    await flush();
    expect(player.pause).toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();

    server.commands.length = 0;
    await engine.resume();
    expect(server.commandNames()).toEqual(["activate", "play"]);
  });

  it("seeks Soloist and realigns the player's clock", async () => {
    const { server, engine, player, asPlayer } = setup();
    await engine.play(song(), asPlayer, vi.fn());
    player.markSeek.mockClear();

    await engine.seek(98);
    expect(server.commands.at(-1)).toMatchObject({ command: "seek", position_ms: 98_000 });
    expect(player.markSeek).toHaveBeenCalledTimes(1);
    expect(player.markSeek.mock.calls[0]![0]).toBeCloseTo(98, 0);
    expect(player.discarding).toBe(false);
  });

  it("restarts a failed audio capture without touching Soloist", async () => {
    const { server, engine, player, asPlayer, captures } = setup();
    await engine.play(song(), asPlayer, vi.fn());
    server.commands.length = 0;

    player.closeSource("stalled");
    await flush();
    expect(captures).toHaveLength(2);
    expect(captures[0]!.stopped).toBe(true);
    expect(server.commands).toHaveLength(0);
  });

  it("stays paused when the audio capture restarts during a pause", async () => {
    const { server, engine, player, asPlayer, captures } = setup();
    await engine.play(song(), asPlayer, vi.fn());
    player.pause();
    await engine.pause();
    server.commands.length = 0;

    player.closeSource("closed");
    await flush();
    expect(captures).toHaveLength(2);
    expect(player.getState()).toBe("paused");
    expect(server.commands).toHaveLength(0);
  });

  it("picks the track up where it was after Soloist restarts mid-song", async () => {
    const { server, engine, player, asPlayer } = setup();
    const onEnd = vi.fn();
    await engine.play(song(), asPlayer, onEnd);
    server.socket.push({ type: "position_sync", position: { position_ms: 50_000, timestamp_ms: Date.now(), speed: 1 } });
    await flush();

    // The service restarts: the socket drops and the first reconnect is refused.
    server.isActive = false;
    server.down = true;
    server.socket.close();
    expect(player.discarding).toBe(true);
    server.commands.length = 0;
    await vi.advanceTimersByTimeAsync(2_100);
    server.down = false;
    await vi.advanceTimersByTimeAsync(2_100);
    await flush();

    expect(server.commandNames()).toEqual(["activate", `play:${TRACK}`, "seek"]);
    const seekTo = Number(server.commands.at(-1)!.position_ms);
    expect(seekTo).toBeGreaterThanOrEqual(50_000);
    expect(seekTo).toBeLessThan(52_000);
    expect(player.discarding).toBe(false);
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("skips the track if Soloist stays away", async () => {
    const { server, engine, asPlayer } = setup();
    const onEnd = vi.fn();
    await engine.play(song(), asPlayer, onEnd);
    server.down = true;
    server.socket.close();
    await vi.advanceTimersByTimeAsync(44_000);
    expect(onEnd).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("does not replay the old track when a new one was started during the outage", async () => {
    const { server, engine, asPlayer } = setup();
    await engine.play(song(), asPlayer, vi.fn());
    server.isActive = false;
    server.socket.close();
    server.commands.length = 0;

    await engine.play(song("bbbbbbbbbbbbbbbbbbbbbb"), asPlayer, vi.fn());
    await vi.advanceTimersByTimeAsync(3_000);
    await flush();
    expect(server.commandNames().filter((c) => c.startsWith("play:"))).toEqual([`play:${OTHER}`]);
  });

  it("stays paused if the bot was paused while Soloist was away", async () => {
    const { server, engine, asPlayer } = setup();
    const onEnd = vi.fn();
    await engine.play(song(), asPlayer, onEnd);
    server.isActive = false;
    server.socket.close();
    await engine.pause().catch(() => undefined);
    server.commands.length = 0;
    await vi.advanceTimersByTimeAsync(2_100);
    await flush();
    expect(server.commandNames().at(-1)).toBe("pause");
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("shutdown pauses Soloist immediately and closes the socket", async () => {
    const { server, engine, asPlayer, captures } = setup();
    await engine.play(song(), asPlayer, vi.fn());
    const socket = server.socket;
    const sent: string[] = [];
    const originalSend = socket.send.bind(socket);
    socket.send = (data: string) => {
      sent.push(JSON.parse(data).command);
      originalSend(data);
    };

    engine.shutdown();
    expect(sent).toEqual(["pause"]);
    expect(socket.readyState).toBe(3);
    expect(captures[0]!.stopped).toBe(true);
  });
});
