import { test } from "node:test";
import assert from "node:assert/strict";
import { WindowLimiter } from "../src/rate-limit.js";

test("rate limits remain per wallet and reset at the window boundary", () => {
  const limit = new WindowLimiter(2, 100, 5);
  limit.consume("alice", 0);
  limit.consume("alice", 1);
  assert.throws(() => limit.consume("alice", 2), { code: "rate_limited" });
  limit.consume("bob", 2);
  limit.consume("alice", 100);
});
test("a full limiter releases expired keys instead of permanently blocking new users", () => {
  const limit = new WindowLimiter(2, 100, 2);
  limit.consume("first", 0);
  limit.consume("second", 1);
  assert.throws(() => limit.consume("third", 2), { code: "rate_limited" });
  limit.consume("third", 101);
  limit.consume("fourth", 102);
});
