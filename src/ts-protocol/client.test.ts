import { describe, expect, it } from "vitest";
import { findChannelByName, isRemovedByServer } from "./client.js";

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
