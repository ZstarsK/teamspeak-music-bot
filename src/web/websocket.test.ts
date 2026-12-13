import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { ELAPSED_PUSH_INTERVAL_MS, setupWebSocket } from "./websocket.js";

const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } } as any;

function setup() {
  const queue = [{ id: "a", name: "A" }, { id: "b", name: "B" }];
  const bot = Object.assign(new EventEmitter(), {
    id: "bot1",
    volume: 10,
    playing: false,
    elapsed: 0,
    getStatus() {
      return { id: "bot1", volume: bot.volume, playing: bot.playing, elapsed: bot.elapsed };
    },
    getQueue() {
      return queue.map((song) => ({ ...song }));
    },
    getDuckingActivity() {
      return null;
    },
    executeCommand: vi.fn(async (cmd: { name: string; args: string }) => {
      if (cmd.name === "vol") {
        bot.volume = Number(cmd.args);
        bot.emit("stateChange");
      }
      return `${cmd.name} ok`;
    }),
    seek: vi.fn(async () => {}),
  });
  const manager = Object.assign(new EventEmitter(), {
    getAllBots: () => [bot],
    getBot: (id: string) => (id === bot.id ? bot : undefined),
  });
  const wss = new EventEmitter();
  const received: any[] = [];
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1, // OPEN
    send: (message: string) => received.push(JSON.parse(message)),
  });
  const cleanup = setupWebSocket(wss as any, manager as any, logger, { maxVolume: () => 20 });
  wss.emit("connection", ws);
  const control = async (msg: object) => {
    ws.emit("message", Buffer.from(JSON.stringify({ type: "control", ...msg })));
    await new Promise((resolve) => setImmediate(resolve));
    return received.filter((m) => m.type === "controlResult").at(-1);
  };
  return { bot, queue, received, cleanup, control, ws };
}

describe("setupWebSocket stateChange", () => {
  it("sends the queue only when it changed since the last update", () => {
    const { bot, queue, received, cleanup } = setup();
    expect(received[0]).toMatchObject({ type: "init" });

    bot.emit("stateChange");
    expect(received[1].queue).toHaveLength(2);

    bot.volume = 12;
    bot.emit("stateChange");
    expect(received[2]).toMatchObject({ type: "stateChange", status: { volume: 12 }, queueUnchanged: true });
    expect(received[2].queue).toBeUndefined();

    queue.push({ id: "c", name: "C" });
    bot.emit("stateChange");
    expect(received[3].queue).toHaveLength(3);
    expect(received[3].queueUnchanged).toBeUndefined();
    cleanup();
  });

  it("keeps an unchanged update small", () => {
    const { bot, queue, received, cleanup } = setup();
    for (let i = 0; i < 300; i++) queue.push({ id: `song-${i}`, name: `Song ${i} `.repeat(20) });
    bot.emit("stateChange");
    bot.emit("stateChange");
    expect(JSON.stringify(received[1]).length).toBeGreaterThan(50_000);
    expect(JSON.stringify(received[2]).length).toBeLessThan(500);
    cleanup();
  });
});

describe("setupWebSocket player controls", () => {
  it("runs a control and answers with its id after the state update", async () => {
    const { bot, received, control, cleanup } = setup();
    const result = await control({ id: 7, botId: "bot1", action: "volume", value: 15 });
    expect(result).toEqual({ type: "controlResult", id: 7, ok: true, message: "vol ok" });
    expect(bot.executeCommand).toHaveBeenCalledWith(expect.objectContaining({ name: "vol", args: "15" }));
    const update = received.findIndex((m) => m.type === "stateChange");
    expect(update).toBeGreaterThan(0);
    expect(update).toBeLessThan(received.indexOf(result));
    cleanup();
  });

  it("checks values like the HTTP API does", async () => {
    const { bot, control, cleanup } = setup();
    expect(await control({ id: 1, botId: "bot1", action: "volume", value: 99 })).toMatchObject({ ok: false });
    expect(await control({ id: 2, botId: "bot1", action: "seek", value: -1 })).toMatchObject({ ok: false });
    expect(await control({ id: 3, botId: "bot1", action: "mode", value: "party" })).toMatchObject({ ok: false });
    expect(await control({ id: 4, botId: "bot1", action: "reboot" })).toMatchObject({ ok: false });
    expect(await control({ id: 5, botId: "nope", action: "pause" })).toMatchObject({ ok: false, error: "Bot not found" });
    expect(bot.executeCommand).not.toHaveBeenCalled();

    expect(await control({ id: 6, botId: "bot1", action: "seek", value: 42 })).toMatchObject({ ok: true });
    expect(bot.seek).toHaveBeenCalledWith(42);
    expect(await control({ id: 8, botId: "bot1", action: "pause" })).toMatchObject({ id: 8, ok: true });
    cleanup();
  });

  it("ignores messages that are not controls", async () => {
    const { ws, received, cleanup } = setup();
    ws.emit("message", Buffer.from("not json"));
    ws.emit("message", Buffer.from(JSON.stringify({ type: "hello" })));
    await new Promise((resolve) => setImmediate(resolve));
    expect(received).toHaveLength(1); // only the init message
    cleanup();
  });
});

describe("setupWebSocket position updates", () => {
  it("sends a playing bot's position every few seconds, and nothing while it is stopped", async () => {
    vi.useFakeTimers();
    try {
      const { bot, received, cleanup } = setup();
      await vi.advanceTimersByTimeAsync(ELAPSED_PUSH_INTERVAL_MS);
      expect(received.filter((m) => m.type === "elapsed")).toHaveLength(0);

      bot.playing = true;
      bot.elapsed = 42.5;
      await vi.advanceTimersByTimeAsync(ELAPSED_PUSH_INTERVAL_MS);
      expect(received.at(-1)).toEqual({ type: "elapsed", botId: "bot1", elapsed: 42.5 });
      expect(JSON.stringify(received.at(-1)).length).toBeLessThan(80);

      cleanup();
      const count = received.length;
      await vi.advanceTimersByTimeAsync(ELAPSED_PUSH_INTERVAL_MS * 2);
      expect(received).toHaveLength(count);
    } finally {
      vi.useRealTimers();
    }
  });
});
