import opusModule from "@discordjs/opus";
const { OpusEncoder } = opusModule;

const SAMPLE_RATE = 48000;
const CHANNELS = 2;
const FRAME_DURATION_MS = 20;
export const FRAME_SIZE = (SAMPLE_RATE * FRAME_DURATION_MS) / 1000; // 960 samples
export const PCM_FRAME_BYTES = FRAME_SIZE * CHANNELS * 2; // 3840 bytes (16-bit stereo)

// libopus encoder CTLs (opus_defines.h).
// In-band FEC (OPUS_SET_INBAND_FEC, 4012) is deliberately NOT used: with the
// bundled @discordjs/opus libopus, enabling FEC together with a packet-loss
// percentage segfaults on the next encode() (reproduced on darwin-arm64).
// FEC only works in SILK/hybrid modes anyway; music at ~100 kbps is encoded
// in CELT mode, where the packet-loss hint is what helps.
export const OPUS_SET_PACKET_LOSS_PERC_REQUEST = 4014;
export const OPUS_SET_SIGNAL_REQUEST = 4024;
export const OPUS_SIGNAL_MUSIC = 3002;

export const DEFAULT_PACKET_LOSS_PERCENT = 10;

export const OPUS_SET_VBR_REQUEST = 4006;

/**
 * A TeamSpeak voice packet is at most 500 bytes. The 8-byte MAC, 5-byte
 * packet header and 3-byte voice header leave 484 bytes for one Opus frame.
 * Voice packets are never split, so a larger frame does not reach listeners.
 */
export const TS_MAX_OPUS_FRAME_BYTES = 484;
/** 192 kbps CBR gives 480-byte frames at 20 ms: the highest rate that always fits. */
export const MAX_VOICE_BITRATE_KBPS = 192;
export const MIN_VOICE_BITRATE_KBPS = 32;
export const DEFAULT_VOICE_BITRATE_KBPS = 160;

export interface Encoder {
  encode(pcm: Buffer): Buffer;
  decode(opus: Buffer): Buffer;
}

export interface OpusEncoderOptions {
  /**
   * Expected packet loss on the path to the TeamSpeak server, 0-100.
   * Tells libopus (CELT) to lean on intra-frame coding so listeners'
   * decoders recover faster after a lost packet. 0 keeps libopus defaults.
   */
  packetLossPercent?: number;
  /**
   * Constant bitrate in kbps, 32-192; 0 keeps libopus automatic VBR
   * (about 99 kbps for 48 kHz stereo). VBR peaks run far above the average,
   * so any rate that VBR averages would overflow TeamSpeak's 484-byte frame
   * limit at times. CBR keeps every frame at exactly bitrate * 20 ms.
   */
  voiceBitrateKbps?: number;
}

export interface ConfiguredEncoder extends Encoder {
  /** Bitrate libopus reports after configuration, in bits per second. */
  readonly bitrate: number;
  readonly constantBitrate: boolean;
}

interface CtlCapableEncoder {
  applyEncoderCTL(ctl: number, value: number): void;
}

interface BitrateCapableEncoder extends CtlCapableEncoder {
  setBitrate(bitrate: number): void;
}

/** 0 = automatic VBR; otherwise a CBR rate clamped to what fits a TS packet. */
export function normalizeVoiceBitrateKbps(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return DEFAULT_VOICE_BITRATE_KBPS;
  if (n <= 0) return 0;
  return Math.min(MAX_VOICE_BITRATE_KBPS, Math.max(MIN_VOICE_BITRATE_KBPS, Math.round(n)));
}

/**
 * Switch to CBR at the given rate. VBR is turned off first: a high bitrate
 * left in VBR mode would produce oversized frames, so if that CTL fails the
 * bitrate stays automatic. Returns whether CBR is in effect.
 */
export function applyConstantBitrate(encoder: BitrateCapableEncoder, kbps: number): boolean {
  if (kbps <= 0) return false;
  try {
    encoder.applyEncoderCTL(OPUS_SET_VBR_REQUEST, 0);
  } catch {
    return false;
  }
  try {
    encoder.setBitrate(kbps * 1000);
  } catch {
    // CBR at the automatic rate (~99 kbps) still fits a TS packet.
  }
  return true;
}

export function clampPacketLossPercent(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return DEFAULT_PACKET_LOSS_PERCENT;
  return Math.min(100, Math.max(0, Math.round(n)));
}

/** Apply loss-resilience CTLs. Returns the list of CTLs that failed (for logging). */
export function applyLossResilience(
  encoder: CtlCapableEncoder,
  packetLossPercent: number,
): string[] {
  const failed: string[] = [];
  const apply = (name: string, ctl: number, value: number): void => {
    try {
      encoder.applyEncoderCTL(ctl, value);
    } catch {
      failed.push(name);
    }
  };
  apply("signal", OPUS_SET_SIGNAL_REQUEST, OPUS_SIGNAL_MUSIC);
  if (packetLossPercent > 0) {
    apply("packetLossPerc", OPUS_SET_PACKET_LOSS_PERC_REQUEST, packetLossPercent);
  }
  return failed;
}

export function createOpusEncoder(options: OpusEncoderOptions = {}): ConfiguredEncoder {
  const opus = new OpusEncoder(SAMPLE_RATE, CHANNELS);
  const packetLossPercent = clampPacketLossPercent(
    options.packetLossPercent ?? DEFAULT_PACKET_LOSS_PERCENT,
  );
  // CTL failures are non-fatal: playback works with libopus defaults.
  applyLossResilience(opus, packetLossPercent);
  const constantBitrate = applyConstantBitrate(
    opus,
    normalizeVoiceBitrateKbps(options.voiceBitrateKbps ?? DEFAULT_VOICE_BITRATE_KBPS),
  );

  return {
    bitrate: opus.getBitrate(),
    constantBitrate,
    encode(pcm: Buffer): Buffer {
      return opus.encode(pcm);
    },
    decode(opusData: Buffer): Buffer {
      return opus.decode(opusData);
    },
  };
}
