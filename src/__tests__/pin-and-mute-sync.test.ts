import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  computeMuteEndTimestamp,
  parseArchivedFlag,
  parseMutedFlag,
  parsePinnedFlag,
  toNumericTimestamp,
} from "../server/lib/chat-state";

describe("toNumericTimestamp", () => {
  test("handles primitives, protobuf Long methods, and serialized Long objects", () => {
    assert.equal(toNumericTimestamp(null), null);
    assert.equal(toNumericTimestamp(undefined), null);
    assert.equal(toNumericTimestamp(0), 0);
    assert.equal(toNumericTimestamp(1733400000), 1733400000);
    assert.equal(toNumericTimestamp(" 42 "), 42);
    assert.equal(toNumericTimestamp(""), null);
    assert.equal(toNumericTimestamp(BigInt(9000)), 9000);

    assert.equal(toNumericTimestamp({ low: 0, high: 0, unsigned: true }), 0);
    assert.equal(
      toNumericTimestamp({ low: -1, high: -1, unsigned: false }),
      -1
    );
    assert.equal(
      toNumericTimestamp({ low: -1, high: -1, unsigned: true }),
      Number.MAX_SAFE_INTEGER
    );
    assert.equal(
      toNumericTimestamp({
        low: 1234,
        high: 0,
        toNumber: () => 1234,
      }),
      1234
    );
  });
});

describe("parsePinnedFlag", () => {
  test("preserves undefined when omitted and avoids Long.ZERO truthiness bug", () => {
    assert.equal(parsePinnedFlag(undefined), undefined);
    assert.equal(parsePinnedFlag(null), false);
    assert.equal(parsePinnedFlag(false), false);
    assert.equal(parsePinnedFlag(true), true);
    assert.equal(parsePinnedFlag(0), false);
    assert.equal(parsePinnedFlag({ low: 0, high: 0, unsigned: true }), false);
    assert.equal(parsePinnedFlag(1733400000), true);
    assert.equal(
      parsePinnedFlag({
        low: 1733400000,
        high: 0,
        toNumber: () => 1733400000,
      }),
      true
    );
  });
});

describe("parseMutedFlag", () => {
  const nowMs = 1_760_000_000_000;

  test("handles absent, cleared, Long.ZERO, forever (-1 / uint64_max), expired, and future timestamps", () => {
    assert.equal(parseMutedFlag({}, nowMs), undefined);
    assert.equal(parseMutedFlag({ muteEndTime: null }, nowMs), false);
    assert.equal(parseMutedFlag({ mute: false }, nowMs), false);
    assert.equal(parseMutedFlag({ mute: true }, nowMs), true);

    assert.equal(
      parseMutedFlag({ muteEndTime: { low: 0, high: 0, unsigned: true } }, nowMs),
      false
    );
    assert.equal(parseMutedFlag({ muteEndTime: 0 }, nowMs), false);

    assert.equal(parseMutedFlag({ muteEndTime: -1 }, nowMs), true);
    assert.equal(
      parseMutedFlag({ muteEndTime: { low: -1, high: -1, unsigned: false } }, nowMs),
      true
    );
    assert.equal(
      parseMutedFlag({ muteEndTime: { low: -1, high: -1, unsigned: true } }, nowMs),
      true
    );

    // Expired ms timestamp
    assert.equal(parseMutedFlag({ muteEndTime: nowMs - 60_000 }, nowMs), false);
    // Expired seconds timestamp (e.g., 1_700_000_000s -> 1_700_000_000_000ms < nowMs)
    assert.equal(parseMutedFlag({ muteEndTime: 1_700_000_000 }, nowMs), false);

    // Future ms timestamp
    assert.equal(parseMutedFlag({ muteEndTime: nowMs + 3_600_000 }, nowMs), true);
    // Future seconds timestamp
    const futureSeconds = Math.floor((nowMs + 3_600_000) / 1000);
    assert.equal(parseMutedFlag({ muteEndTime: futureSeconds }, nowMs), true);
  });
});

describe("parseArchivedFlag", () => {
  test("returns undefined when omitted", () => {
    assert.equal(parseArchivedFlag(undefined), undefined);
    assert.equal(parseArchivedFlag(null), false);
    assert.equal(parseArchivedFlag(true), true);
    assert.equal(parseArchivedFlag(false), false);
  });
});

describe("computeMuteEndTimestamp", () => {
  const nowMs = 1_760_000_000_000;

  test("converts relative durations to future epoch ms and uses -1 for Always mute", () => {
    assert.equal(computeMuteEndTimestamp(false, 8 * 60 * 60 * 1000, nowMs), null);
    assert.equal(computeMuteEndTimestamp(false, undefined, nowMs), null);
    assert.equal(computeMuteEndTimestamp(true, undefined, nowMs), -1);
    assert.equal(computeMuteEndTimestamp(true, null, nowMs), -1);
    assert.equal(computeMuteEndTimestamp(true, -1, nowMs), -1);
    assert.equal(computeMuteEndTimestamp(true, 0, nowMs), null);

    const eightHoursMs = 8 * 60 * 60 * 1000;
    assert.equal(
      computeMuteEndTimestamp(true, eightHoursMs, nowMs),
      nowMs + eightHoursMs
    );

    const oneWeekMs = 7 * 24 * 60 * 60 * 1000;
    assert.equal(
      computeMuteEndTimestamp(true, oneWeekMs, nowMs),
      nowMs + oneWeekMs
    );

    const explicitEpoch = nowMs + 3_600_000;
    assert.equal(
      computeMuteEndTimestamp(true, explicitEpoch, nowMs),
      explicitEpoch
    );
  });
});

describe("partial upsert merge semantics", () => {
  test("history sync chat with undefined flags does not wipe existing pin or mute", () => {
    const existing = { isPinned: true, isMuted: true, isArchived: false };
    const incomingPinned = parsePinnedFlag(undefined);
    const incomingMuted = parseMutedFlag({});
    const incomingArchived = parseArchivedFlag(undefined);

    const merged = {
      isPinned: incomingPinned !== undefined ? incomingPinned : existing.isPinned,
      isMuted: incomingMuted !== undefined ? incomingMuted : existing.isMuted,
      isArchived:
        incomingArchived !== undefined ? incomingArchived : existing.isArchived,
    };

    assert.equal(merged.isPinned, true);
    assert.equal(merged.isMuted, true);
    assert.equal(merged.isArchived, false);
  });
});
