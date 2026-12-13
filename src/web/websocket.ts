import { WebSocketServer, WebSocket } from "ws";
import type { BotManager } from "../bot/manager.js";
import type { BotInstance } from "../bot/instance.js";
import type { Logger } from "../logger.js";
import { DEFAULT_MAX_VOLUME } from "../data/config.js";
import { runPlayerControl } from "./player-control.js";

/** How often a playing bot's position goes out, to keep progress bars true. */
export const ELAPSED_PUSH_INTERVAL_MS = 3_000;

export interface WebSocketOptions {
  /** Upper bound for volume controls, as for the HTTP player API. */
  maxVolume?: () => number;
}

export function setupWebSocket(
  wss: WebSocketServer,
  botManager: BotManager,
  logger: Logger,
  options: WebSocketOptions = {},
): () => void {
  const maxVolume = options.maxVolume ?? (() => DEFAULT_MAX_VOLUME);
  const clients = new Set<WebSocket>();

  /** Track which bot instances have listeners attached (keyed by id, storing ref) */
  const attachedBots = new Map<string, {
    bot: BotInstance;
    stateChange: () => void;
    connected: () => void;
    disconnected: () => void;
    duckingActivity: (activity: ReturnType<BotInstance["getDuckingActivity"]>) => void;
  }>();
  /**
   * The queue each bot's clients last received. A queue is 80+ KB for a few
   * hundred songs; sending it with every pause or volume change made each
   * update take several round trips to the far-away proxy.
   */
  const lastSentQueue = new Map<string, string>();

  wss.on("connection", (ws) => {
    clients.add(ws);
    logger.debug("WebSocket client connected");

    const bots = botManager.getAllBots().map((b) => b.getStatus());
    ws.send(JSON.stringify({ type: "init", bots }));

    ws.on("message", (raw) => {
      handleClientMessage(ws, raw).catch((err) => {
        logger.warn({ err }, "WebSocket client message failed");
      });
    });

    ws.on("close", () => {
      clients.delete(ws);
      logger.debug("WebSocket client disconnected");
    });

    ws.on("error", (err) => {
      logger.error({ err }, "WebSocket error");
      clients.delete(ws);
    });
  });

  /** A player control from the page: run it and answer with its id. */
  async function handleClientMessage(ws: WebSocket, raw: unknown): Promise<void> {
    let msg: { type?: unknown; id?: unknown; botId?: unknown; action?: unknown; value?: unknown };
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || msg.type !== "control") return;
    const reply = (body: object): void => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: "controlResult", id: msg.id, ...body }));
    };
    const bot = typeof msg.botId === "string" ? botManager.getBot(msg.botId) : undefined;
    if (!bot) {
      reply({ ok: false, error: "Bot not found" });
      return;
    }
    try {
      const message = await runPlayerControl(bot, msg.action, msg.value, maxVolume());
      reply({ ok: true, message });
    } catch (err) {
      reply({ ok: false, error: (err as Error).message });
    }
  }

  const broadcast = (data: object) => {
    const message = JSON.stringify(data);
    for (const client of clients) {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(message);
        } catch {
          clients.delete(client);
        }
      }
    }
  };

  function detachBotListener(id: string): void {
    const existing = attachedBots.get(id);
    if (!existing) return;
    existing.bot.removeListener("stateChange", existing.stateChange);
    existing.bot.removeListener("connected", existing.connected);
    existing.bot.removeListener("disconnected", existing.disconnected);
    existing.bot.removeListener("duckingActivity", existing.duckingActivity);
    attachedBots.delete(id);
    lastSentQueue.delete(id);
  }

  function attachBotListener(bot: BotInstance): void {
    const existing = attachedBots.get(bot.id);
    if (existing) {
      if (existing.bot === bot) return; // already attached to this instance
      // Bot instance was replaced (e.g. startBot re-created it) — re-attach
      detachBotListener(bot.id);
    }

    const onStateChange = () => {
      const queue = bot.getQueue();
      const queueJson = JSON.stringify(queue);
      const queueChanged = lastSentQueue.get(bot.id) !== queueJson;
      if (queueChanged) lastSentQueue.set(bot.id, queueJson);
      broadcast({
        type: "stateChange",
        botId: bot.id,
        status: bot.getStatus(),
        // Clients fetch the queue when they load it, so an unchanged one is left out.
        ...(queueChanged ? { queue } : { queueUnchanged: true }),
      });
    };

    const onConnected = () => {
      broadcast({
        type: "botConnected",
        botId: bot.id,
        status: bot.getStatus(),
      });
    };

    const onDisconnected = () => {
      broadcast({
        type: "botDisconnected",
        botId: bot.id,
        status: bot.getStatus(),
      });
    };

    const onDuckingActivity = (activity: ReturnType<BotInstance["getDuckingActivity"]>) => {
      broadcast({
        type: "duckingActivity",
        botId: bot.id,
        activity,
      });
    };

    bot.on("stateChange", onStateChange);
    bot.on("connected", onConnected);
    bot.on("disconnected", onDisconnected);
    bot.on("duckingActivity", onDuckingActivity);

    attachedBots.set(bot.id, {
      bot,
      stateChange: onStateChange,
      connected: onConnected,
      disconnected: onDisconnected,
      duckingActivity: onDuckingActivity,
    });
  }

  /** Attach listeners for any new bots that don't have them yet */
  function ensureAllBotsAttached(): void {
    for (const bot of botManager.getAllBots()) {
      attachBotListener(bot);
    }
  }

  // React immediately when a bot instance is created or replaced
  const onBotInstance = (bot: BotInstance) => attachBotListener(bot);
  botManager.on("botInstance", onBotInstance);

  // React when a bot is removed: detach its listener and tell clients to drop it
  const onBotInstanceRemoved = (id: string) => {
    detachBotListener(id);
    broadcast({ type: "botRemoved", botId: id });
  };
  botManager.on("botInstanceRemoved", onBotInstanceRemoved);

  /** Drop attached listeners whose bot is no longer in the manager. */
  function reconcileAttachedBots(): void {
    const liveIds = new Set(botManager.getAllBots().map((b) => b.id));
    for (const id of Array.from(attachedBots.keys())) {
      if (!liveIds.has(id)) detachBotListener(id);
    }
  }

  // Pages interpolate the position between these; one small message per
  // playing bot replaces each page polling it over HTTP.
  const elapsedTimer = setInterval(() => {
    if (clients.size === 0) return;
    for (const { bot } of attachedBots.values()) {
      const status = bot.getStatus();
      if (!status.playing) continue;
      broadcast({ type: "elapsed", botId: bot.id, elapsed: status.elapsed });
    }
  }, ELAPSED_PUSH_INTERVAL_MS);
  elapsedTimer.unref?.();

  // Safety net: periodically re-check in case any bot was missed
  const intervalId = setInterval(() => {
    reconcileAttachedBots();
    ensureAllBotsAttached();
  }, 5000);
  ensureAllBotsAttached();

  return () => {
    clearInterval(intervalId);
    clearInterval(elapsedTimer);
    botManager.removeListener("botInstance", onBotInstance);
    botManager.removeListener("botInstanceRemoved", onBotInstanceRemoved);
    // Clean up all attached listeners (detach from stored bot refs, not live map)
    for (const id of Array.from(attachedBots.keys())) {
      detachBotListener(id);
    }
  };
}
