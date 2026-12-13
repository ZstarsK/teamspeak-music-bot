import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PCM_FRAME_BYTES } from "./encoder.js";

const childProcessMock = vi.hoisted(() => ({
  spawn: vi.fn(),
  execSync: vi.fn(() => Buffer.from("ffmpeg version")),
}));

vi.mock("node:child_process", () => childProcessMock);

const { AudioPlayer } = await import("./player.js");

const logger = {
  child() {
    return this;
  },
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

function tone(frames: number): Buffer {
  const pcm = Buffer.alloc(PCM_FRAME_BYTES * frames);
  for (let i = 0; i < pcm.length; i += 2) {
    pcm.writeInt16LE(Math.round(Math.sin(i / 20) * 8000), i);
  }
  return pcm;
}

function mockFfmpegProcess() {
  const process = new EventEmitter() as any;
  process.stdin = new PassThrough();
  process.stdout = new PassThrough();
  process.stderr = new PassThrough();
  process.exitCode = null;
  process.signalCode = null;
  process.killed = false;
  process.kill = vi.fn(() => true);
  return process;
}

describe("AudioPlayer direct 48 kHz PCM", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("plays 48 kHz PCM without starting ffmpeg", async () => {
    const player = new AudioPlayer(logger);
    const input = new PassThrough();
    const frames: Buffer[] = [];
    player.on("frame", (frame: Buffer) => frames.push(frame));

    player.playPcmStream(input, { inputSampleRate: 48_000, suppressTrackEnd: true });
    input.write(tone(10));
    await new Promise((resolve) => setTimeout(resolve, 120));

    expect(childProcessMock.spawn).not.toHaveBeenCalled();
    expect(frames.length).toBeGreaterThan(0);
    expect(player.getState()).toBe("playing");
    player.stop({ skipCleanup: true });
  });

  it("still resamples other rates through ffmpeg", () => {
    childProcessMock.spawn.mockReturnValueOnce(mockFfmpegProcess());
    const player = new AudioPlayer(logger);
    player.playPcmStream(new PassThrough(), { inputSampleRate: 44_100, suppressTrackEnd: true });
    expect(childProcessMock.spawn).toHaveBeenCalledTimes(1);
    expect(childProcessMock.spawn.mock.calls[0]![1]).toEqual(expect.arrayContaining(["-ar", "44100"]));
    player.stop({ skipCleanup: true });
  });

  it("reports the end of the caller's stream as a source close", async () => {
    const player = new AudioPlayer(logger);
    const input = new PassThrough();
    const closed = new Promise<any>((resolve) => {
      player.playPcmStream(input, { inputSampleRate: 48_000, suppressTrackEnd: true, onSourceClosed: resolve });
    });
    input.end(tone(2));
    const event = await closed;
    expect(event).toMatchObject({ source: "pcm-stream", reason: "closed", gotData: true, code: null, signal: null });
    player.stop({ skipCleanup: true });
  });

  it("detects a stalled stream and stops reading it", async () => {
    vi.useFakeTimers();
    const player = new AudioPlayer(logger);
    const input = new PassThrough();
    const events: any[] = [];
    player.playPcmStream(input, {
      inputSampleRate: 48_000,
      suppressTrackEnd: true,
      onSourceClosed: (event) => {
        events.push(event);
      },
    });
    input.write(Buffer.alloc(PCM_FRAME_BYTES));
    await vi.advanceTimersByTimeAsync(10);
    (player as any).pcmBuffer = Buffer.alloc(0);

    await vi.advanceTimersByTimeAsync(6_500);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ reason: "stalled", gotData: true });
    expect(input.isPaused()).toBe(true);
    // The stream is the caller's: the player never destroys it.
    expect(input.destroyed).toBe(false);
    player.stop({ skipCleanup: true });
  });

  it("never pauses a live stream, and drops what it sends while paused", async () => {
    const player = new AudioPlayer(logger);
    const input = new PassThrough({ highWaterMark: 1 << 20 });
    player.playPcmStream(input, { inputSampleRate: 48_000, suppressTrackEnd: true });
    player.pause();

    input.write(Buffer.alloc(PCM_FRAME_BYTES * 300)); // ~1.1 MB, past the 960 KB high-water mark
    await new Promise((resolve) => setImmediate(resolve));
    expect(input.isPaused()).toBe(false);
    expect(player.getBufferedAudioBytes()).toBe(0);
    player.stop({ skipCleanup: true });
  });

  it("drops the oldest audio when playback falls far behind a live stream", async () => {
    const player = new AudioPlayer(logger);
    const input = new PassThrough({ highWaterMark: 1 << 20 });
    player.playPcmStream(input, { inputSampleRate: 48_000, suppressTrackEnd: true });

    input.write(Buffer.alloc(PCM_FRAME_BYTES * 300));
    await new Promise((resolve) => setImmediate(resolve));
    expect(input.isPaused()).toBe(false);
    expect(player.getBufferedAudioBytes()).toBeLessThanOrEqual(480 * 1024);
    expect(player.getBufferedAudioBytes()).toBeGreaterThan(400 * 1024);
    player.stop({ skipCleanup: true });
  });

  it("still applies backpressure to an ffmpeg source and releases it on flush", async () => {
    const ffmpeg = mockFfmpegProcess();
    childProcessMock.spawn.mockReturnValueOnce(ffmpeg);
    const player = new AudioPlayer(logger);
    player.playPcmStream(new PassThrough(), { inputSampleRate: 44_100, suppressTrackEnd: true });
    player.pause();

    ffmpeg.stdout.write(Buffer.alloc(PCM_FRAME_BYTES * 300));
    await new Promise((resolve) => setImmediate(resolve));
    expect(ffmpeg.stdout.isPaused()).toBe(true);

    player.flushBufferedAudio();
    expect(ffmpeg.stdout.isPaused()).toBe(false);
    player.stop({ skipCleanup: true });
  });

  it("holds live PCM until 80 ms is buffered, and again after every flush", async () => {
    vi.useFakeTimers();
    const player = new AudioPlayer(logger);
    const input = new PassThrough();
    const frames: Buffer[] = [];
    player.on("frame", (frame: Buffer) => frames.push(frame));
    player.playPcmStream(input, { inputSampleRate: 48_000, suppressTrackEnd: true });

    input.write(tone(3)); // 60 ms of audio: not yet enough
    await vi.advanceTimersByTimeAsync(100);
    expect(frames).toHaveLength(0);
    input.write(tone(1));
    await vi.advanceTimersByTimeAsync(30);
    expect(frames.length).toBeGreaterThan(0);

    player.flushBufferedAudio(); // seek, resume: the old audio is dropped
    const beforeRefill = frames.length;
    input.write(tone(3));
    await vi.advanceTimersByTimeAsync(100);
    expect(frames).toHaveLength(beforeRefill);
    input.write(tone(1));
    await vi.advanceTimersByTimeAsync(30);
    expect(frames.length).toBeGreaterThan(beforeRefill);
    player.stop({ skipCleanup: true });
  });

  it("keeps a steady 50 frames a second when 20 ms blocks arrive up to 40 ms late", async () => {
    vi.useFakeTimers();
    const player = new AudioPlayer(logger);
    const input = new PassThrough();
    let frames = 0;
    let speechEnds = 0;
    player.on("frame", () => frames++);
    player.on("speechEnd", () => speechEnds++);
    player.playPcmStream(input, { inputSampleRate: 48_000, suppressTrackEnd: true });

    // One 20 ms block every 20 ms, except that in every ten, blocks 5 and 6
    // are held back and arrive together with block 7 (40 and 20 ms late).
    const BLOCKS = 300;
    const arrivals = Array.from({ length: BLOCKS }, (_, k) =>
      k % 10 === 5 || k % 10 === 6 ? 20 * (k - (k % 10) + 7) : 20 * k,
    );
    let now = 0;
    for (const at of arrivals) {
      if (at > now) {
        await vi.advanceTimersByTimeAsync(at - now);
        now = at;
      }
      input.write(tone(1));
    }
    await vi.advanceTimersByTimeAsync(20);

    expect(speechEnds).toBe(0); // never ran dry
    expect(frames).toBeGreaterThanOrEqual(BLOCKS - 6);
    player.stop({ skipCleanup: true });
    expect(speechEnds).toBe(1);
  });

  it("signals the end of speech once each time frames stop", async () => {
    vi.useFakeTimers();
    const player = new AudioPlayer(logger);
    const input = new PassThrough();
    const events: string[] = [];
    const ends = () => events.filter((e) => e === "end").length;
    player.on("frame", () => events.push("frame"));
    player.on("speechEnd", () => events.push("end"));
    player.playPcmStream(input, { inputSampleRate: 48_000, suppressTrackEnd: true });

    await vi.advanceTimersByTimeAsync(100);
    expect(events).toEqual([]); // nothing sent yet, nothing to end

    input.write(tone(40));
    await vi.advanceTimersByTimeAsync(100);
    player.pause();
    await vi.advanceTimersByTimeAsync(100);
    expect(events.at(-1)).toBe("end");
    expect(ends()).toBe(1);

    player.resume();
    await vi.advanceTimersByTimeAsync(60);
    expect(events.at(-1)).toBe("frame");

    player.setDiscardingAudio(true); // seek / track change
    await vi.advanceTimersByTimeAsync(60);
    expect(ends()).toBe(2);
    player.stop({ skipCleanup: true }); // already ended
    expect(ends()).toBe(2);
  });

  it("plays out a short stream that ends before the buffer fills", async () => {
    vi.useFakeTimers();
    const player = new AudioPlayer(logger);
    const input = new PassThrough();
    let frames = 0;
    let speechEnds = 0;
    player.on("frame", () => frames++);
    player.on("speechEnd", () => speechEnds++);
    player.playPcmStream(input, { inputSampleRate: 48_000, suppressTrackEnd: true });

    input.end(tone(3));
    await vi.advanceTimersByTimeAsync(200);

    expect(frames).toBe(3);
    expect(speechEnds).toBe(1);
    expect(player.getState()).toBe("idle");
  });

  it("stop runs the cleanup, detaches from the stream and leaves it to its owner", async () => {
    const player = new AudioPlayer(logger);
    const input = new PassThrough();
    const cleanup = vi.fn();
    player.playPcmStream(input, { inputSampleRate: 48_000, suppressTrackEnd: true, cleanup });
    input.write(tone(1));
    await new Promise((resolve) => setImmediate(resolve));

    player.stop();
    await Promise.resolve();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(input.listenerCount("data")).toBe(0);
    expect(input.destroyed).toBe(false);
    expect(player.getBufferedAudioBytes()).toBe(0);
  });
});
