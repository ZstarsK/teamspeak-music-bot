import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { PlayQueueSnapshot } from "../audio/queue.js";
import type { Logger } from "../logger.js";

/**
 * Keeps each bot's play queue on disk across restarts. The queue is only held
 * in memory while running, so without this every restart or redeploy empties
 * it. Snapshots are written on shutdown and read back when bots are loaded.
 */
export interface QueueStore {
  save(botId: string, snapshot: PlayQueueSnapshot): void;
  load(botId: string): unknown;
}

const SAFE_BOT_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function createQueueStore(dir: string, logger: Logger): QueueStore {
  const fileFor = (botId: string): string | null =>
    SAFE_BOT_ID.test(botId) ? path.join(dir, `${botId}.json`) : null;

  return {
    save(botId, snapshot) {
      const file = fileFor(botId);
      if (!file) return;
      try {
        mkdirSync(dir, { recursive: true });
        const tmp = `${file}.tmp`;
        writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: Date.now(), ...snapshot }));
        renameSync(tmp, file);
      } catch (err) {
        logger.error({ err, botId }, "Failed to save play queue");
      }
    },
    load(botId) {
      const file = fileFor(botId);
      if (!file) return null;
      try {
        return JSON.parse(readFileSync(file, "utf8")) as unknown;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          logger.warn({ err, botId }, "Ignoring unreadable saved play queue");
        }
        return null;
      }
    },
  };
}
