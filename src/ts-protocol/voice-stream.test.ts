import { afterEach, describe, expect, it, vi } from "vitest";
import { VOICE_END_REPEATS, VOICE_END_REPEAT_INTERVAL_MS, VoiceStream } from "./voice-stream.js";

function recorder() {
  const sent: number[] = [];
  const stream = new VoiceStream((payload) => sent.push(payload.length));
  return { sent, stream };
}

describe("VoiceStream", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ends a transmission with empty voice packets, repeated a frame apart", async () => {
    vi.useFakeTimers();
    const { sent, stream } = recorder();
    stream.frame(new Uint8Array(400));
    stream.end();
    expect(sent).toEqual([400, 0]);

    await vi.advanceTimersByTimeAsync(VOICE_END_REPEATS * VOICE_END_REPEAT_INTERVAL_MS);
    expect(sent).toEqual([400, ...Array(VOICE_END_REPEATS).fill(0)]);
    expect(stream.isTalking()).toBe(false);
  });

  it("sends nothing when no transmission is open", async () => {
    vi.useFakeTimers();
    const { sent, stream } = recorder();
    stream.end();
    stream.frame(new Uint8Array(10));
    stream.end();
    stream.end();
    await vi.advanceTimersByTimeAsync(200);
    expect(sent.filter((n) => n === 0)).toHaveLength(VOICE_END_REPEATS);
  });

  it("never sends an old end marker into a new transmission", async () => {
    vi.useFakeTimers();
    const { sent, stream } = recorder();
    stream.frame(new Uint8Array(10));
    stream.end();
    stream.frame(new Uint8Array(20)); // resumed before the repeats went out
    await vi.advanceTimersByTimeAsync(200);
    expect(sent).toEqual([10, 0, 20]);
    expect(stream.isTalking()).toBe(true);
  });

  it("reset drops the transmission and its pending repeats silently", async () => {
    vi.useFakeTimers();
    const { sent, stream } = recorder();
    stream.frame(new Uint8Array(10));
    stream.end();
    stream.reset();
    await vi.advanceTimersByTimeAsync(200);
    expect(sent).toEqual([10, 0]);

    stream.frame(new Uint8Array(10));
    stream.reset();
    stream.end();
    expect(sent).toEqual([10, 0, 10]);
  });

  it("reports a failed repeat instead of throwing from a timer", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const onRepeatError = vi.fn();
    const stream = new VoiceStream(() => {
      calls++;
      if (calls > 2) throw new Error("socket closed");
    }, onRepeatError);
    stream.frame(new Uint8Array(10));
    stream.end();
    await vi.advanceTimersByTimeAsync(200);
    expect(onRepeatError).toHaveBeenCalledTimes(VOICE_END_REPEATS - 1);
  });
});
