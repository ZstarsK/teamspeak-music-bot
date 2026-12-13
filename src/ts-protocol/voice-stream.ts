/** A voice packet with no audio: the TS protocol's "this transmission is over". */
const END_OF_TRANSMISSION = new Uint8Array(0);

/** Voice packets are never resent, so the end marker goes out this many times. */
export const VOICE_END_REPEATS = 3;
/** Spacing of the repeats: one frame apart, so one burst of loss cannot take them all. */
export const VOICE_END_REPEAT_INTERVAL_MS = 20;

/**
 * Tracks one outgoing voice transmission and closes it properly.
 *
 * Without the end marker, listeners' clients take the missing packets for
 * loss: they conceal for a few frames (a short smear of sound after a pause)
 * before giving up on the stream.
 */
export class VoiceStream {
  private talking = false;
  private pendingRepeats: Array<ReturnType<typeof setTimeout>> = [];

  constructor(
    private readonly sendPayload: (payload: Uint8Array) => void,
    private readonly onRepeatError: (err: unknown) => void = () => {},
  ) {}

  /** Send one encoded frame as part of the current transmission. */
  frame(opusFrame: Uint8Array): void {
    // A late repeat of an earlier end marker would cut this transmission off.
    this.cancelRepeats();
    this.sendPayload(opusFrame);
    this.talking = true;
  }

  /** End the current transmission. Nothing is sent when none is open. */
  end(): void {
    if (!this.talking) return;
    this.talking = false;
    this.cancelRepeats();
    for (let i = 1; i < VOICE_END_REPEATS; i++) {
      const timer = setTimeout(() => {
        this.pendingRepeats = this.pendingRepeats.filter((t) => t !== timer);
        try {
          this.sendPayload(END_OF_TRANSMISSION);
        } catch (err) {
          this.onRepeatError(err);
        }
      }, i * VOICE_END_REPEAT_INTERVAL_MS);
      timer.unref?.();
      this.pendingRepeats.push(timer);
    }
    this.sendPayload(END_OF_TRANSMISSION);
  }

  /** Forget the transmission without sending anything (the connection went away). */
  reset(): void {
    this.talking = false;
    this.cancelRepeats();
  }

  isTalking(): boolean {
    return this.talking;
  }

  private cancelRepeats(): void {
    for (const timer of this.pendingRepeats) clearTimeout(timer);
    this.pendingRepeats = [];
  }
}
