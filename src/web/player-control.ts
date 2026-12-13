import { parseCommand } from "../bot/commands.js";
import type { BotInstance } from "../bot/instance.js";

const VALID_MODES = new Set(["seq", "loop", "random", "rloop"]);

/** The request itself was wrong (unknown action, value out of range). */
export class PlayerControlError extends Error {}

type ControllableBot = Pick<BotInstance, "executeCommand" | "seek">;

function run(bot: ControllableBot, command: string): Promise<string | null> {
  return bot.executeCommand(parseCommand(command, "!")!);
}

/**
 * Run one of the player bar's controls, with the same checks as the HTTP
 * player API. Sent over the page's open WebSocket, a control costs one round
 * trip to the server instead of a new connection plus a request.
 */
export async function runPlayerControl(
  bot: ControllableBot,
  action: unknown,
  value: unknown,
  maxVolume: number,
): Promise<string | null> {
  switch (action) {
    case "pause":
    case "resume":
    case "next":
    case "prev":
      return run(bot, `!${action}`);
    case "volume":
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > maxVolume) {
        throw new PlayerControlError(`volume must be a number between 0 and ${maxVolume}`);
      }
      return run(bot, `!vol ${Math.round(value)}`);
    case "mode":
      if (typeof value !== "string" || !VALID_MODES.has(value)) {
        throw new PlayerControlError("mode must be one of: seq, loop, random, rloop");
      }
      return run(bot, `!mode ${value}`);
    case "seek":
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new PlayerControlError("position must be a finite non-negative number");
      }
      await bot.seek(value);
      return `Seeked to ${Math.floor(value)}s`;
    default:
      throw new PlayerControlError(`unknown control: ${String(action)}`);
  }
}
