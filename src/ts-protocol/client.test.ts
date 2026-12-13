import { afterEach, describe, expect, it, vi } from "vitest";

const tsLibrary = vi.hoisted(() => ({ listChannels: vi.fn(), clientMove: vi.fn() }));
vi.mock("@honeybbq/teamspeak-client", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listChannels: tsLibrary.listChannels,
  clientMove: tsLibrary.clientMove,
}));

const { TS3Client, findChannelByName, isPermissionDenied, isRemovedByServer } = await import("./client.js");

describe("isRemovedByServer", () => {
  it("is true when our own client was kicked from the server or banned", () => {
    expect(isRemovedByServer({ id: 7, reasonID: 5 }, 7)).toBe(true);
    expect(isRemovedByServer({ id: 7, reasonID: 6 }, 7)).toBe(true);
  });

  it("ignores timeouts, server shutdowns and channel kicks", () => {
    expect(isRemovedByServer({ id: 7, reasonID: 3 }, 7)).toBe(false); // timeout
    expect(isRemovedByServer({ id: 7, reasonID: 11 }, 7)).toBe(false); // server shutdown
    expect(isRemovedByServer({ id: 7, reasonID: 4 }, 7)).toBe(false); // kicked from channel
  });

  it("ignores other clients and an unknown own id", () => {
    expect(isRemovedByServer({ id: 8, reasonID: 5 }, 7)).toBe(false);
    expect(isRemovedByServer({ id: 0, reasonID: 5 }, 0)).toBe(false);
  });
});

describe("findChannelByName", () => {
  const channels = [
    { id: 1n, parentID: 0n, name: "Lobby" },
    { id: 2n, parentID: 0n, name: "音乐区" },
    { id: 3n, parentID: 2n, name: "音乐厅" },
  ];

  it("matches a channel name after trimming surrounding whitespace", () => {
    expect(findChannelByName(channels, "  音乐厅  ")).toEqual(channels[2]);
  });

  it("matches a channel path for nested channels", () => {
    expect(findChannelByName(channels, "音乐区/音乐厅")).toEqual(channels[2]);
  });

  it("matches channel names case-insensitively", () => {
    expect(findChannelByName(channels, "lobby")).toEqual(channels[0]);
  });
});

describe("isPermissionDenied", () => {
  it("recognises TS error 2568 by id or by message", () => {
    expect(isPermissionDenied({ id: "2568", message: "x" })).toBe(true);
    expect(isPermissionDenied(new Error("TeamSpeak server error: insufficient client permissions (id=2568)"))).toBe(true);
    expect(isPermissionDenied(new Error("TeamSpeak server error: invalid channel id (id=768)"))).toBe(false);
    expect(isPermissionDenied(null)).toBe(false);
  });
});

describe("TS3Client.joinChannel", () => {
  const denied = () =>
    Object.assign(new Error("TeamSpeak server error: insufficient client permissions (id=2568)"), { id: "2568" });

  function makeClient() {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child() { return logger; } };
    const client = new TS3Client({ host: "localhost", port: 9987, queryPort: 10011, nickname: "bot" }, logger as any);
    (client as any).client = { channelID: () => 7n };
    return { client, logger };
  }

  afterEach(() => {
    vi.useRealTimers();
    tsLibrary.listChannels.mockReset();
    tsLibrary.clientMove.mockReset();
  });

  it("stays where the login put the bot when it may not list channels", async () => {
    tsLibrary.listChannels.mockRejectedValue(denied());
    const { client, logger } = makeClient();
    await client.joinChannel("音乐厅");
    expect(tsLibrary.listChannels).toHaveBeenCalledTimes(1); // no retries
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ channelName: "音乐厅", cid: "7" }),
      expect.stringContaining("No permission"),
    );
  });

  it("still retries failures that may pass on a second try", async () => {
    vi.useFakeTimers();
    tsLibrary.listChannels.mockRejectedValue(new Error("command timed out"));
    const { client, logger } = makeClient();
    const joining = client.joinChannel("音乐厅");
    await vi.advanceTimersByTimeAsync(2_000);
    await joining;
    expect(tsLibrary.listChannels).toHaveBeenCalledTimes(3);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});
