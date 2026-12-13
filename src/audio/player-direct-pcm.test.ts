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

  it("applies backpressure to the caller's stream and releases it on flush", async () => {
    const player = new AudioPlayer(logger);
    const input = new PassThrough({ highWaterMark: 1 << 20 });
    player.playPcmStream(input, { inputSampleRate: 48_000, suppressTrackEnd: true });
    player.pause(); // nothing drains the buffer while paused

    input.write(Buffer.alloc(PCM_FRAME_BYTES * 300)); // ~1.1 MB, past the 960 KB high-water mark
    await new Promise((resolve) => setImmediate(resolve));
    expect(input.isPaused()).toBe(true);

    player.flushBufferedAudio();
    expect(input.isPaused()).toBe(false);
    player.stop({ skipCleanup: true });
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
