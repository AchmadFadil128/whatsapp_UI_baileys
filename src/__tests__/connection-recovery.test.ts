import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { DisconnectReason, type BinaryNode } from "@whiskeysockets/baileys";
import {
  attachOfflineBatchDrainer,
  calculateReconnectDecision,
  parseOfflinePreviewPendingCount,
  type OfflineBatchDrainerLogger,
  type OfflineSocketLike,
} from "../server/lib/connection-recovery";

function createMockLogger(): OfflineBatchDrainerLogger {
  return {
    info: () => {},
    warn: () => {},
    debug: () => {},
  };
}

class MockWs extends EventEmitter implements OfflineSocketLike {
  isOpen = true;
}

describe("Reconnect Decision Policy (calculateReconnectDecision)", () => {
  test("never gives up reconnecting an authenticated session during long internet outages", () => {
    const attempt0 = calculateReconnectDecision({
      statusCode: DisconnectReason.timedOut,
      hasSession: true,
      attempt: 0,
      isExplicitDisconnect: false,
    });
    assert.strictEqual(attempt0.shouldReconnect, true);
    assert.strictEqual(attempt0.delayMs, 2000);

    const attempt50 = calculateReconnectDecision({
      statusCode: DisconnectReason.timedOut,
      hasSession: true,
      attempt: 50,
      isExplicitDisconnect: false,
    });
    assert.strictEqual(attempt50.shouldReconnect, true);
    assert.strictEqual(attempt50.action, "reconnect");
    assert.strictEqual(attempt50.delayMs, 30_000);
  });

  test("uses fast 1500ms reconnect delay for restartRequired (515)", () => {
    const decision = calculateReconnectDecision({
      statusCode: DisconnectReason.restartRequired,
      hasSession: true,
      attempt: 3,
      isExplicitDisconnect: false,
    });
    assert.strictEqual(decision.shouldReconnect, true);
    assert.strictEqual(decision.delayMs, 1500);
  });

  test("stops reconnecting on loggedOut, connectionReplaced, multideviceMismatch, or explicit disconnect", () => {
    assert.strictEqual(
      calculateReconnectDecision({
        statusCode: DisconnectReason.loggedOut,
        hasSession: true,
        attempt: 0,
        isExplicitDisconnect: false,
      }).action,
      "logged_out"
    );

    assert.strictEqual(
      calculateReconnectDecision({
        statusCode: DisconnectReason.connectionReplaced,
        hasSession: true,
        attempt: 0,
        isExplicitDisconnect: false,
      }).shouldReconnect,
      false
    );

    assert.strictEqual(
      calculateReconnectDecision({
        statusCode: DisconnectReason.multideviceMismatch,
        hasSession: true,
        attempt: 0,
        isExplicitDisconnect: false,
      }).shouldReconnect,
      false
    );

    assert.strictEqual(
      calculateReconnectDecision({
        statusCode: DisconnectReason.timedOut,
        hasSession: true,
        attempt: 0,
        isExplicitDisconnect: true,
      }).shouldReconnect,
      false
    );
  });

  test("caps non-network retries for unlinked sessions while keeping network retries alive", () => {
    const capped = calculateReconnectDecision({
      statusCode: 405,
      hasSession: false,
      attempt: 20,
      isExplicitDisconnect: false,
      maxUnregisteredRetries: 20,
    });
    assert.strictEqual(capped.shouldReconnect, false);
    assert.strictEqual(capped.action, "max_retries");

    const offlineBoot = calculateReconnectDecision({
      statusCode: DisconnectReason.timedOut,
      hasSession: false,
      attempt: 25,
      isExplicitDisconnect: false,
      maxUnregisteredRetries: 20,
    });
    assert.strictEqual(offlineBoot.shouldReconnect, true);
  });
});

describe("Offline Preview Parsing & Batch Draining", () => {
  test("parses total pending offline counts from offline_preview binary node", () => {
    const node: BinaryNode = {
      tag: "ib",
      attrs: { from: "s.whatsapp.net" },
      content: [
        {
          tag: "offline_preview",
          attrs: {
            message: "42",
            receipt: "120",
            notification: "30",
            call: "0",
            appdata: "5",
          },
        },
      ],
    };

    const parsed = parseOfflinePreviewPendingCount(node);
    assert.strictEqual(parsed.total, 197);
    assert.deepStrictEqual(parsed.counts, {
      message: 42,
      receipt: 120,
      notification: 30,
      call: 0,
      appdata: 5,
    });
  });

  test("drains multiple offline batches (>100 items) until CB:ib,,offline arrives", async () => {
    const ws = new MockWs();
    const sentFrames: BinaryNode[] = [];
    let completedSummary: { batchesSent: number; totalOfflineStanzas: number } | null = null;

    const drainer = attachOfflineBatchDrainer({
      ws,
      sendNode: async (frame) => {
        sentFrames.push(frame);
      },
      isSocketCurrent: () => true,
      logger: createMockLogger(),
      onOfflineSyncComplete: (summary) => {
        completedSummary = summary;
      },
      batchSize: 5,
      fullBatchDelayMs: 15,
      idleDelayMs: 60,
    });

    // Server sends offline_preview (Baileys sends batch #1)
    ws.emit("CB:ib,,offline_preview", {
      tag: "ib",
      attrs: {},
      content: [{ tag: "offline_preview", attrs: { message: "12" } }],
    });

    // Simulate 5 offline messages arriving (fills batch #1)
    for (let i = 0; i < 5; i++) {
      ws.emit("CB:message", { tag: "message", attrs: { offline: String(i) } });
    }

    await new Promise((r) => setTimeout(r, 35));
    assert.strictEqual(sentFrames.length, 1, "Should have requested batch #2");
    assert.deepStrictEqual(sentFrames[0], {
      tag: "ib",
      attrs: {},
      content: [{ tag: "offline_batch", attrs: { count: "5" } }],
    });

    // Simulate 5 more offline receipts arriving (fills batch #2)
    for (let i = 5; i < 10; i++) {
      ws.emit("CB:receipt", { tag: "receipt", attrs: { offline: String(i) } });
    }

    await new Promise((r) => setTimeout(r, 35));
    assert.strictEqual(sentFrames.length, 2, "Should have requested batch #3");

    // Simulate final 2 stanzas + CB:ib,,offline completion marker
    ws.emit("CB:message", { tag: "message", attrs: { offline: "10" } });
    ws.emit("CB:message", { tag: "message", attrs: { offline: "11" } });
    ws.emit("CB:ib,,offline", {
      tag: "ib",
      attrs: {},
      content: [{ tag: "offline", attrs: { count: "12" } }],
    });

    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(sentFrames.length, 2, "Should not send more batches after CB:ib,,offline");
    assert.deepStrictEqual(completedSummary, {
      batchesSent: 3,
      totalOfflineStanzas: 12,
    });

    drainer.dispose();
  });

  test("sends zero extra batches when small backlog completes before idle delay", async () => {
    const ws = new MockWs();
    const sentFrames: BinaryNode[] = [];

    const drainer = attachOfflineBatchDrainer({
      ws,
      sendNode: async (frame) => {
        sentFrames.push(frame);
      },
      isSocketCurrent: () => true,
      logger: createMockLogger(),
      batchSize: 100,
      idleDelayMs: 60,
    });

    ws.emit("CB:ib,,offline_preview", {
      tag: "ib",
      attrs: {},
      content: [{ tag: "offline_preview", attrs: { message: "3" } }],
    });
    ws.emit("CB:message", { tag: "message", attrs: { offline: "0" } });
    ws.emit("CB:ib,,offline", {
      tag: "ib",
      attrs: {},
      content: [{ tag: "offline", attrs: { count: "1" } }],
    });

    await new Promise((r) => setTimeout(r, 90));
    assert.strictEqual(sentFrames.length, 0);
    assert.strictEqual(drainer.getState().completed, true);

    drainer.dispose();
  });

  test("stops draining after consecutive empty batches and cleans up on dispose", async () => {
    const ws = new MockWs();
    const sentFrames: BinaryNode[] = [];

    const drainer = attachOfflineBatchDrainer({
      ws,
      sendNode: async (frame) => {
        sentFrames.push(frame);
      },
      isSocketCurrent: () => true,
      logger: createMockLogger(),
      batchSize: 100,
      idleDelayMs: 20,
      maxEmptyBatches: 2,
    });

    ws.emit("CB:ib,,offline_preview", {
      tag: "ib",
      attrs: {},
      content: [{ tag: "offline_preview", attrs: { message: "200" } }],
    });

    await new Promise((r) => setTimeout(r, 120));
    // First idle trigger -> emptyBatches = 1 -> sends 1 request; second idle trigger -> emptyBatches = 2 -> stops
    assert.strictEqual(sentFrames.length, 1);

    drainer.dispose();
    assert.strictEqual(ws.listenerCount("CB:ib,,offline_preview"), 0);
    assert.strictEqual(ws.listenerCount("CB:ib,,offline"), 0);
    assert.strictEqual(ws.listenerCount("CB:message"), 0);
  });
});
