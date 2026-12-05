/**
 * Pure helpers for parsing and computing WhatsApp / Baileys chat state flags
 * (pin, mute expiration timestamps, and archive status).
 */

interface LongLike {
  low: number;
  high: number;
  unsigned?: boolean;
  toNumber?: () => number;
}

const MILLISECONDS_THRESHOLD = 1_000_000_000_000;

function isLongLike(value: unknown): value is LongLike {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.toNumber === "function" ||
    (typeof record.low === "number" && typeof record.high === "number")
  );
}

/**
 * Converts a number, bigint, numeric string, or protobufjs `Long` / `{ low, high }`
 * object into a finite JS number, or `null` if unavailable/invalid.
 */
export function toNumericTimestamp(value: unknown): number | null {
  if (value === null || value === undefined) return null;

  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === "bigint") {
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }

  if (isLongLike(value)) {
    if (typeof value.toNumber === "function") {
      const converted = value.toNumber();
      return Number.isFinite(converted) ? converted : null;
    }
    const { low, high, unsigned } = value;
    if (low === 0 && high === 0) return 0;
    if (low === -1 && high === -1) {
      return unsigned ? Number.MAX_SAFE_INTEGER : -1;
    }
    if (unsigned) {
      return (high >>> 0) * 4_294_967_296 + (low >>> 0);
    }
    return high * 4_294_967_296 + (low >>> 0);
  }

  return null;
}

/**
 * Parses WhatsApp/Baileys `pinned` values (`undefined` when absent so callers
 * do not accidentally overwrite persisted pin state with `false`).
 */
export function parsePinnedFlag(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === false) return false;
  if (value === true) return true;

  const num = toNumericTimestamp(value);
  if (num === null) return undefined;
  return num > 0;
}

/**
 * Parses WhatsApp/Baileys `mute` / `muteEndTime` values, handling protobuf `Long`s,
 * `-1` permanent mutes, seconds vs. milliseconds epochs, and expired timestamps.
 */
export function parseMutedFlag(
  raw: { mute?: unknown; muteEndTime?: unknown },
  nowMs: number = Date.now()
): boolean | undefined {
  const candidate =
    raw.muteEndTime !== undefined ? raw.muteEndTime : raw.mute;
  if (candidate === undefined) return undefined;
  if (candidate === null || candidate === false) return false;
  if (candidate === true) return true;

  const num = toNumericTimestamp(candidate);
  if (num === null) return undefined;
  if (num === 0) return false;
  if (num === -1) return true;
  if (num < 0) return false;

  const endMs = num < MILLISECONDS_THRESHOLD ? num * 1000 : num;
  return endMs > nowMs;
}

/**
 * Parses WhatsApp/Baileys `archived` values, returning `undefined` when absent.
 */
export function parseArchivedFlag(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === null) return false;
  return Boolean(value);
}

/**
 * Computes the `mute` value required by Baileys `sock.chatModify({ mute }, jid)`.
 * Baileys maps this directly to `muteAction.muteEndTimestamp`: an absolute
 * Unix epoch timestamp in milliseconds, `-1` for indefinite mute, or `null` to unmute.
 */
export function computeMuteEndTimestamp(
  isMuted: boolean,
  durationMs?: number | null,
  nowMs: number = Date.now()
): number | null {
  if (!isMuted) return null;
  if (durationMs === undefined || durationMs === null) return -1;

  if (typeof durationMs === "number" && Number.isFinite(durationMs)) {
    if (durationMs < 0) return -1;
    if (durationMs === 0) return null;
    if (durationMs > MILLISECONDS_THRESHOLD) return Math.trunc(durationMs);
    return Math.trunc(nowMs + durationMs);
  }

  return -1;
}
