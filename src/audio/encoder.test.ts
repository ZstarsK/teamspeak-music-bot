import { describe, it, expect, vi } from "vitest";
import {
  applyConstantBitrate,
  applyLossResilience,
  clampPacketLossPercent,
  createOpusEncoder,
  DEFAULT_PACKET_LOSS_PERCENT,
  DEFAULT_VOICE_BITRATE_KBPS,
  MAX_VOICE_BITRATE_KBPS,
  normalizeVoiceBitrateKbps,
  OPUS_SET_VBR_REQUEST,
  TS_MAX_OPUS_FRAME_BYTES,
  OPUS_SET_PACKET_LOSS_PERC_REQUEST,
  OPUS_SET_SIGNAL_REQUEST,
  OPUS_SIGNAL_MUSIC,
} from "./encoder.js";

describe("OpusEncoder", () => {
  it("encodes PCM buffer to Opus frame", () => {
    const encoder = createOpusEncoder();
    // 20ms of silence at 48kHz stereo = 960 frames * 2 channels * 2 bytes = 3840 bytes
    const silence = Buffer.alloc(3840, 0);
    const opus = encoder.encode(silence);
    expect(opus).toBeInstanceOf(Buffer);
    expect(opus.length).toBeGreaterThan(0);
    expect(opus.length).toBeLessThan(3840);
  });

  it("decodes Opus frame back to PCM", () => {
    const encoder = createOpusEncoder();
    const silence = Buffer.alloc(3840, 0);
    const opus = encoder.encode(silence);
    const pcm = encoder.decode(opus);
    expect(pcm).toBeInstanceOf(Buffer);
    expect(pcm.length).toBe(3840);
  });

  it("keeps encoding music-like audio with loss resilience enabled", () => {
    // Regression guard: FEC + packet-loss together used to segfault here.
    const encoder = createOpusEncoder({ packetLossPercent: 15 });
    for (let f = 0; f < 200; f++) {
      const pcm = Buffer.alloc(3840);
      for (let i = 0; i < 960; i++) {
        const t = (f * 960 + i) / 48000;
        const s = Math.round((Math.sin(2 * Math.PI * 220 * t) * 0.5 + Math.sin(2 * Math.PI * 1760 * t) * 0.2) * 12000);
        pcm.writeInt16LE(s, i * 4);
        pcm.writeInt16LE(s, i * 4 + 2);
      }
      const opus = encoder.encode(pcm);
      expect(opus.length).toBeGreaterThan(0);
      if (f === 199) expect(encoder.decode(opus).length).toBe(3840);
    }
  });

  it("works with loss resilience disabled", () => {
    const encoder = createOpusEncoder({ packetLossPercent: 0 });
    expect(encoder.encode(Buffer.alloc(3840, 0)).length).toBeGreaterThan(0);
  });
});

describe("applyLossResilience", () => {
  it("sets the music signal type and the expected loss, never in-band FEC", () => {
    const calls: Array<[number, number]> = [];
    const failed = applyLossResilience(
      { applyEncoderCTL: (ctl, value) => calls.push([ctl, value]) },
      12,
    );
    expect(failed).toEqual([]);
    expect(calls).toEqual([
      [OPUS_SET_SIGNAL_REQUEST, OPUS_SIGNAL_MUSIC],
      [OPUS_SET_PACKET_LOSS_PERC_REQUEST, 12],
    ]);
    const OPUS_SET_INBAND_FEC_REQUEST = 4012;
    expect(calls.map(([ctl]) => ctl)).not.toContain(OPUS_SET_INBAND_FEC_REQUEST);
  });

  it("only sets the signal type when loss is 0", () => {
    const calls: number[] = [];
    applyLossResilience({ applyEncoderCTL: (ctl) => calls.push(ctl) }, 0);
    expect(calls).toEqual([OPUS_SET_SIGNAL_REQUEST]);
  });

  it("reports CTLs that throw instead of failing", () => {
    const failed = applyLossResilience(
      {
        applyEncoderCTL: (ctl) => {
          if (ctl === OPUS_SET_PACKET_LOSS_PERC_REQUEST) throw new Error("Invalid ctl / value");
        },
      },
      10,
    );
    expect(failed).toEqual(["packetLossPerc"]);
  });
});

describe("clampPacketLossPercent", () => {
  it("clamps into 0-100 and rounds", () => {
    expect(clampPacketLossPercent(-5)).toBe(0);
    expect(clampPacketLossPercent(150)).toBe(100);
    expect(clampPacketLossPercent(9.6)).toBe(10);
  });

  it("falls back to the default for non-numbers", () => {
    expect(clampPacketLossPercent("abc")).toBe(DEFAULT_PACKET_LOSS_PERCENT);
    expect(clampPacketLossPercent(undefined)).toBe(DEFAULT_PACKET_LOSS_PERCENT);
  });
});

/** Deterministic white noise plus a tone: the hardest input for frame size. */
function noisyMusicFrame(frame: number): Buffer {
  const pcm = Buffer.alloc(3840);
  let seed = (frame + 1) * 2654435761;
  for (let i = 0; i < 960; i++) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    const noise = (seed / 0xffffffff - 0.5) * 20000;
    const t = (frame * 960 + i) / 48000;
    const s = Math.round(noise + Math.sin(2 * Math.PI * 440 * t) * 8000);
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, s)), i * 4);
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, -s)), i * 4 + 2);
  }
  return pcm;
}

describe("voice bitrate", () => {
  it("normalizes the configured rate to 0 (auto) or 32-192 kbps", () => {
    expect(normalizeVoiceBitrateKbps(undefined)).toBe(DEFAULT_VOICE_BITRATE_KBPS);
    expect(normalizeVoiceBitrateKbps("abc")).toBe(DEFAULT_VOICE_BITRATE_KBPS);
    expect(normalizeVoiceBitrateKbps(0)).toBe(0);
    expect(normalizeVoiceBitrateKbps(-5)).toBe(0);
    expect(normalizeVoiceBitrateKbps(8)).toBe(32);
    expect(normalizeVoiceBitrateKbps(159.6)).toBe(160);
    expect(normalizeVoiceBitrateKbps("192")).toBe(192);
    expect(normalizeVoiceBitrateKbps(510)).toBe(MAX_VOICE_BITRATE_KBPS);
  });

  it("defaults to 160 kbps CBR", () => {
    const encoder = createOpusEncoder();
    expect(encoder.bitrate).toBe(160_000);
    expect(encoder.constantBitrate).toBe(true);
  });

  it("keeps every frame within a TS voice packet at the highest rate", () => {
    const encoder = createOpusEncoder({ voiceBitrateKbps: 510 });
    expect(encoder.bitrate).toBe(MAX_VOICE_BITRATE_KBPS * 1000);
    for (let f = 0; f < 150; f++) {
      const size = encoder.encode(noisyMusicFrame(f)).length;
      expect(size).toBeLessThanOrEqual(TS_MAX_OPUS_FRAME_BYTES);
      expect(size).toBe(480);
    }
  });

  it("leaves libopus automatic VBR in place for 0", () => {
    const encoder = createOpusEncoder({ voiceBitrateKbps: 0 });
    expect(encoder.constantBitrate).toBe(false);
    for (let f = 0; f < 50; f++) {
      expect(encoder.encode(noisyMusicFrame(f)).length).toBeLessThanOrEqual(TS_MAX_OPUS_FRAME_BYTES);
    }
  });

  it("does not raise the bitrate when VBR cannot be turned off", () => {
    const setBitrate = vi.fn();
    const ok = applyConstantBitrate(
      {
        applyEncoderCTL: (ctl) => {
          if (ctl === OPUS_SET_VBR_REQUEST) throw new Error("unsupported");
        },
        setBitrate,
      },
      192,
    );
    expect(ok).toBe(false);
    expect(setBitrate).not.toHaveBeenCalled();
  });

  it("turns VBR off before setting the rate", () => {
    const calls: string[] = [];
    const ok = applyConstantBitrate(
      {
        applyEncoderCTL: (ctl, value) => calls.push(`ctl ${ctl}=${value}`),
        setBitrate: (b) => calls.push(`bitrate ${b}`),
      },
      160,
    );
    expect(ok).toBe(true);
    expect(calls).toEqual([`ctl ${OPUS_SET_VBR_REQUEST}=0`, "bitrate 160000"]);
  });
});
