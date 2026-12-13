import { afterEach, describe, expect, it, vi } from "vitest";
import { PlayMode } from "../audio/queue.js";
import {
  chooseInitialQueueIndex,
  getReconnectDelayMs,
  planResume,
  RECONNECT_DELAYS_MS,
  shouldForceTrackAdvance,
} from "./instance.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getReconnectDelayMs", () => {
  it("backs off and then stays at the longest delay", () => {
    expect(getReconnectDelayMs(0)).toBe(RECONNECT_DELAYS_MS[0]);
    expect(getReconnectDelayMs(1)).toBe(RECONNECT_DELAYS_MS[1]);
    expect(getReconnectDelayMs(99)).toBe(RECONNECT_DELAYS_MS.at(-1));
  });

  it("handles bad input", () => {
    expect(getReconnectDelayMs(-3)).toBe(RECONNECT_DELAYS_MS[0]);
    expect(getReconnectDelayMs(Number.NaN)).toBe(RECONNECT_DELAYS_MS.at(-1));
  });
});

describe("planResume", () => {
  const song = { id: "a", platform: "spotify", duration: 200 };

  it("resumes a playing song a couple of seconds before the drop", () => {
    expect(planResume({ playerState: "playing", song, elapsed: 90 })).toEqual({
      songId: "a",
      platform: "spotify",
      positionSeconds: 88,
      advance: false,
    });
  });

  it("never resumes before the start", () => {
    expect(planResume({ playerState: "playing", song, elapsed: 1 })?.positionSeconds).toBe(0);
    expect(planResume({ playerState: "playing", song, elapsed: Number.NaN })?.positionSeconds).toBe(0);
  });

  it("moves on to the next song when the drop happened at the very end", () => {
    expect(planResume({ playerState: "playing", song, elapsed: 198.5 })).toMatchObject({ advance: true });
  });

  it("resumes when the duration is unknown", () => {
    expect(planResume({ playerState: "playing", song: { ...song, duration: 0 }, elapsed: 500 })).toMatchObject({
      advance: false,
      positionSeconds: 498,
    });
  });

  it("does nothing when idle, paused or without a song", () => {
    expect(planResume({ playerState: "idle", song, elapsed: 10 })).toBeNull();
    expect(planResume({ playerState: "paused", song, elapsed: 10 })).toBeNull();
    expect(planResume({ playerState: "playing", song: null, elapsed: 10 })).toBeNull();
  });
});

describe("shouldForceTrackAdvance", () => {
  it("forces advance when playback stalls near the reported end", () => {
    expect(
      shouldForceTrackAdvance({
        playerState: "playing",
        duration: 271,
        elapsed: 270.2,
        msSinceLastFrame: 2600,
      }),
    ).toBe(true);
  });

  it("does not force advance while frames are still flowing", () => {
    expect(
      shouldForceTrackAdvance({
        playerState: "playing",
        duration: 271,
        elapsed: 270.2,
        msSinceLastFrame: 200,
      }),
    ).toBe(false);
  });

  it("does not force advance when far from the track end", () => {
    expect(
      shouldForceTrackAdvance({
        playerState: "playing",
        duration: 271,
        elapsed: 120,
        msSinceLastFrame: 5000,
      }),
    ).toBe(false);
  });

  it("does not force advance quickly for Spotify because librespot has its own end signal", () => {
    expect(
      shouldForceTrackAdvance({
        playerState: "playing",
        platform: "spotify",
        duration: 271,
        elapsed: 270.2,
        msSinceLastFrame: 2600,
      }),
    ).toBe(false);
  });

  it("still has a conservative Spotify stall fallback near the true end", () => {
    expect(
      shouldForceTrackAdvance({
        playerState: "playing",
        platform: "spotify",
        duration: 271,
        elapsed: 270.8,
        msSinceLastFrame: 16_000,
      }),
    ).toBe(true);
  });
});

describe("chooseInitialQueueIndex", () => {
  it("uses the requested start index when provided", () => {
    expect(
      chooseInitialQueueIndex({
        mode: PlayMode.Random,
        queueSize: 8,
        startIndex: 5,
      }),
    ).toBe(5);
  });

  it("uses the first song for sequential modes", () => {
    expect(
      chooseInitialQueueIndex({
        mode: PlayMode.Loop,
        queueSize: 8,
      }),
    ).toBe(0);
  });

  it("picks a random initial index for random modes", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.6);
    expect(
      chooseInitialQueueIndex({
        mode: PlayMode.RandomLoop,
        queueSize: 5,
      }),
    ).toBe(3);
  });

  it("rejects invalid start indices", () => {
    expect(
      chooseInitialQueueIndex({
        mode: PlayMode.Sequential,
        queueSize: 3,
        startIndex: 4,
      }),
    ).toBeNull();
  });
});
