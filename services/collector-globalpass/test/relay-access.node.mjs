import assert from "node:assert/strict";
import test from "node:test";

import { validRelayAccess } from "../container/relay-access.mjs";

const relayToken = "t".repeat(32);
test("the public relay needs its token, and the internal one must have none", () => {
  for (const [value, valid] of [
    [{ relayUrl: "wss://relay.example/tcp", relayToken }, true],
    [{ relayUrl: "wss://relay.example/tcp" }, false],
    [{ relayUrl: "wss://relay.example/tcp", relayToken: "short" }, false],
    [{ relayUrl: "ws://relay.example/tcp", relayToken }, false],
    [{ relayUrl: "ws://relay.internal/tcp?runId=x" }, true],
    [{ relayUrl: "ws://relay.internal/tcp", relayToken }, false],
    [{ relayUrl: "ws://relay.internal.example/tcp" }, false],
    [{ relayToken }, false],
    [undefined, false],
  ])
    assert.equal(validRelayAccess(value), valid, JSON.stringify(value));
});
