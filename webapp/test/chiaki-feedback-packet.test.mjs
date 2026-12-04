import assert from "node:assert/strict";
import test from "node:test";
import { decryptFeedbackHistory, feedbackHistoryEvents } from "./chiaki-feedback-packet.mjs";

// Captured from the real native Takion sender during
// chiaki-feedback-recovery-check.c. The harness uses fixture-only zero keys.
const packets = [
  "0100000000000000a52bfc94217a0d",
  "0100010000000016d1e011a7323e846fcf71",
  "010001000000003200bd3031f3135b4e7519",
].map(hex => Buffer.from(hex, "hex"));

test("synthetic peer authenticates and decodes press and release retry packets", () => {
  assert.deepEqual(
    packets.map(packet => decryptFeedbackHistory(packet).toString("hex")),
    ["8088ff", "8088008088ff", "8088008088ff"],
  );
  assert.deepEqual(
    packets.map(packet => feedbackHistoryEvents(packet).map(event => event.state)),
    [[255], [0, 255], [0, 255]],
  );
});

test("synthetic peer rejects a corrupted feedback history packet", () => {
  const corrupt = Buffer.from(packets[2]);
  corrupt[12] ^= 1;
  assert.throws(() => decryptFeedbackHistory(corrupt), /GMAC must authenticate/);
});
