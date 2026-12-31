import assert from "node:assert/strict";
import test from "node:test";

import { validRelayUrl } from "../container/relay-access.mjs";

test("only the internal relay is accepted", () => {
  for (const [value, valid] of [
    ["ws://relay.internal/tcp?runId=x", true],
    ["wss://relay.internal/tcp", false],
    ["wss://relay.example/tcp", false],
    ["ws://relay.example/tcp", false],
    ["ws://relay.internal.example/tcp", false],
    [undefined, false],
  ])
    assert.equal(validRelayUrl(value), valid, JSON.stringify(value));
});
