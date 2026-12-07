import { DisconnectReason, type BinaryNode } from "@whiskeysockets/baileys";

export interface ReconnectDecisionInput {
  statusCode?: number;
  hasSession: boolean;
  attempt: number;
  isExplicitDisconnect: boolean;
  maxUnregisteredRetries?: number;
}

export interface ReconnectDecision {
  shouldReconnect: boolean;
  delayMs: number;
  action: "reconnect" | "logged_out" | "stop" | "max_retries";
  reason: string;
}

const DEFAULT_MAX_UNREGISTERED_RETRIES = 20;
const MAX_BACKOFF_MS = 30_000;
const BASE_BACKOFF_MS = 2_000;
const RESTART_REQUIRED_DELAY_MS = 1_500;

/**
 * Computes whether WhatsAppService should reconnect after a socket close and
 * how long to wait.
 *
 * For an authenticated session (`hasSession === true`), transient disconnects
 * (including prolonged internet outages with 408/EAI_AGAIN/428/500/503) MUST
 * keep retrying indefinitely with capped exponential backoff so the server
 * recovers automatically as soon as connectivity returns.
 */
export function calculateReconnectDecision(
  input: ReconnectDecisionInput
): ReconnectDecision {
  const {
    statusCode,
    hasSession,
    attempt,
    isExplicitDisconnect,
    maxUnregisteredRetries = DEFAULT_MAX_UNREGISTERED_RETRIES,
  } = input;

  if (isExplicitDisconnect) {
    return {
      shouldReconnect: false,
      delayMs: 0,
      action: "stop",
      reason: "explicit_disconnect",
    };
  }

  if (statusCode === DisconnectReason.loggedOut) {
    return {
      shouldReconnect: false,
      delayMs: 0,
      action: "logged_out",
      reason: "logged_out",
    };
  }

  if (statusCode === DisconnectReason.connectionReplaced) {
    return {
      shouldReconnect: false,
      delayMs: 0,
      action: "stop",
      reason: "connection_replaced",
    };
  }

  if (statusCode === DisconnectReason.multideviceMismatch) {
    return {
      shouldReconnect: false,
      delayMs: 0,
      action: "stop",
      reason: "multidevice_mismatch",
    };
  }

  const isRestartRequired = statusCode === DisconnectReason.restartRequired;
  const isTransientNetworkError =
    statusCode === undefined ||
    statusCode === DisconnectReason.timedOut ||
    statusCode === DisconnectReason.connectionClosed ||
    statusCode === DisconnectReason.connectionLost;

  if (!hasSession && !isTransientNetworkError && attempt >= maxUnregisteredRetries) {
    return {
      shouldReconnect: false,
      delayMs: 0,
      action: "max_retries",
      reason: "max_unregistered_retries_reached",
    };
  }

  const delayMs = isRestartRequired
    ? RESTART_REQUIRED_DELAY_MS
    : Math.min(BASE_BACKOFF_MS * Math.pow(2, Math.min(Math.max(attempt, 0), 4)), MAX_BACKOFF_MS);

  return {
    shouldReconnect: true,
    delayMs,
    action: "reconnect",
    reason: isRestartRequired
      ? "restart_required"
      : hasSession
      ? "session_reconnect"
      : "unregistered_retry",
  };
}

/**
 * Extracts pending offline counts from a WhatsApp `<ib><offline_preview .../></ib>` node.
 */
export function parseOfflinePreviewPendingCount(node: BinaryNode): {
  total: number;
  counts: Record<string, number>;
} {
  let targetAttrs: Record<string, string> | undefined;

  if (node.tag === "offline_preview") {
    targetAttrs = node.attrs;
  } else if (Array.isArray(node.content)) {
    const child = node.content.find(
      (item): item is BinaryNode =>
        typeof item === "object" && item !== null && "tag" in item && item.tag === "offline_preview"
    );
    targetAttrs = child?.attrs;
  }

  const counts: Record<string, number> = {};
  let total = 0;

  if (targetAttrs) {
    for (const [key, rawVal] of Object.entries(targetAttrs)) {
      const parsed = Number.parseInt(rawVal, 10);
      if (!Number.isNaN(parsed) && parsed >= 0) {
        counts[key] = parsed;
        total += parsed;
      }
    }
  }

  return { total, counts };
}

export interface OfflineSocketLike {
  isOpen: boolean;
  on: (event: string, listener: (node: BinaryNode) => void) => unknown;
  off: (event: string, listener: (node: BinaryNode) => void) => unknown;
}

export interface OfflineBatchDrainerLogger {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  debug: (obj: Record<string, unknown>, msg: string) => void;
}

export interface OfflineBatchDrainerOptions {
  ws: OfflineSocketLike;
  sendNode: (frame: BinaryNode) => Promise<void>;
  isSocketCurrent: () => boolean;
  logger: OfflineBatchDrainerLogger;
  onOfflineSyncComplete?: (summary: { batchesSent: number; totalOfflineStanzas: number }) => void;
  batchSize?: number;
  idleDelayMs?: number;
  fullBatchDelayMs?: number;
  maxBatches?: number;
  maxEmptyBatches?: number;
}

export interface OfflineBatchDrainerHandle {
  dispose: () => void;
  getState: () => {
    previewReceived: boolean;
    completed: boolean;
    batchesSent: number;
    stanzasInCurrentBatch: number;
    totalOfflineStanzas: number;
  };
}

const OFFLINE_STANZA_EVENTS = [
  "CB:message",
  "CB:receipt",
  "CB:notification",
  "CB:call",
] as const;

/**
 * Mitigates WhiskeySockets/Baileys #2954 / PR #2926:
 * Baileys' built-in `CB:ib,,offline_preview` handler only sends a single
 * `<ib><offline_batch count="100"/></ib>` frame. When a server reconnects after
 * being offline with >100 pending items, WhatsApp stops delivering after the
 * first 100 stanzas, never sends `CB:ib,,offline`, and holds all remaining
 * offline + live incoming messages while outbound sends still appear to work.
 *
 * This drainer monitors incoming offline stanzas and keeps requesting
 * subsequent `offline_batch` frames until WhatsApp emits `CB:ib,,offline`.
 */
export function attachOfflineBatchDrainer(
  options: OfflineBatchDrainerOptions
): OfflineBatchDrainerHandle {
  const {
    ws,
    sendNode,
    isSocketCurrent,
    logger,
    onOfflineSyncComplete,
    batchSize = 100,
    idleDelayMs = 2_500,
    fullBatchDelayMs = 200,
    maxBatches = 100,
    maxEmptyBatches = 3,
  } = options;

  let disposed = false;
  let previewReceived = false;
  let completed = false;
  let batchesSent = 0;
  let stanzasInCurrentBatch = 0;
  let totalOfflineStanzas = 0;
  let emptyBatches = 0;
  let batchRequestInFlight = false;
  let timer: NodeJS.Timeout | null = null;

  const clearTimer = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const scheduleNextBatch = (delayMs: number): void => {
    clearTimer();
    if (disposed || completed || !previewReceived) return;
    timer = setTimeout(() => {
      timer = null;
      void requestNextBatch();
    }, delayMs);
    timer.unref?.();
  };

  const requestNextBatch = async (): Promise<void> => {
    if (disposed || completed || !previewReceived || batchRequestInFlight) return;
    if (!isSocketCurrent() || !ws.isOpen) {
      clearTimer();
      return;
    }

    if (batchesSent >= maxBatches) {
      logger.warn(
        { batchesSent, totalOfflineStanzas, maxBatches },
        "Reached max offline batch requests without CB:ib,,offline marker"
      );
      clearTimer();
      return;
    }

    if (stanzasInCurrentBatch === 0) {
      emptyBatches++;
      if (emptyBatches >= maxEmptyBatches) {
        logger.warn(
          { batchesSent, totalOfflineStanzas, emptyBatches },
          "Stopping offline batch drain after consecutive empty batches"
        );
        clearTimer();
        return;
      }
    } else {
      emptyBatches = 0;
    }

    batchRequestInFlight = true;
    batchesSent++;
    const prevBatchCount = stanzasInCurrentBatch;
    stanzasInCurrentBatch = 0;

    try {
      logger.info(
        { batch: batchesSent, prevBatchCount, totalOfflineStanzas, batchSize },
        "Requesting next WhatsApp offline batch"
      );
      await sendNode({
        tag: "ib",
        attrs: {},
        content: [{ tag: "offline_batch", attrs: { count: String(batchSize) } }],
      });
    } catch (err) {
      logger.warn({ err, batch: batchesSent }, "Failed to send offline_batch request");
      batchRequestInFlight = false;
      return;
    }

    batchRequestInFlight = false;
    if (!disposed && !completed && isSocketCurrent() && ws.isOpen) {
      scheduleNextBatch(idleDelayMs);
    }
  };

  const onOfflinePreview = (node: BinaryNode): void => {
    if (disposed) return;
    const { total, counts } = parseOfflinePreviewPendingCount(node);
    previewReceived = true;
    completed = false;
    // Baileys' own CB:ib,,offline_preview listener already sends batch #1
    batchesSent = 1;
    stanzasInCurrentBatch = 0;
    totalOfflineStanzas = 0;
    emptyBatches = 0;

    logger.info(
      { estimatedPending: total, counts, batchSize },
      "Offline preview received; monitoring offline catch-up batches"
    );

    scheduleNextBatch(idleDelayMs);
  };

  const onOfflineStanza = (node: BinaryNode): void => {
    if (disposed || !previewReceived || completed) return;
    if (node?.attrs?.offline === undefined) return;

    stanzasInCurrentBatch++;
    totalOfflineStanzas++;
    emptyBatches = 0;

    if (stanzasInCurrentBatch >= batchSize) {
      scheduleNextBatch(fullBatchDelayMs);
    } else {
      scheduleNextBatch(idleDelayMs);
    }
  };

  const onOfflineComplete = (): void => {
    if (disposed || completed) return;
    completed = true;
    clearTimer();

    logger.info(
      { batchesSent, totalOfflineStanzas },
      "WhatsApp offline catch-up completed (CB:ib,,offline received)"
    );

    onOfflineSyncComplete?.({ batchesSent, totalOfflineStanzas });
  };

  ws.on("CB:ib,,offline_preview", onOfflinePreview);
  ws.on("CB:ib,,offline", onOfflineComplete);
  for (const eventName of OFFLINE_STANZA_EVENTS) {
    ws.on(eventName, onOfflineStanza);
  }

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearTimer();
    ws.off("CB:ib,,offline_preview", onOfflinePreview);
    ws.off("CB:ib,,offline", onOfflineComplete);
    for (const eventName of OFFLINE_STANZA_EVENTS) {
      ws.off(eventName, onOfflineStanza);
    }
  };

  return {
    dispose,
    getState: () => ({
      previewReceived,
      completed,
      batchesSent,
      stanzasInCurrentBatch,
      totalOfflineStanzas,
    }),
  };
}
