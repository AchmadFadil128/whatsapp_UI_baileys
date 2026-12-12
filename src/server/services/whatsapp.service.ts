import net from "node:net";
if (typeof (net as any).setDefaultAutoSelectFamily === "function") {
  (net as any).setDefaultAutoSelectFamily(false);
}
import dns from "node:dns";
dns.setDefaultResultOrder("ipv4first");

import makeWASocket, {
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  downloadMediaMessage,
  Browsers,
  type WASocket,
  type WAMessage,
  type BaileysEventMap,
  type ConnectionState,
  type proto,
  type MinimalMessage,
  type CacheStore,
  type LIDMapping,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import { EventEmitter } from "events";
import path from "path";
import fs from "fs";
import fsp from "node:fs/promises";
import NodeCache from "@cacheable/node-cache";
import { MAX_DB_MEDIA_CACHE_BYTES } from "@/server/lib/chunked-upload";
import { createLogger } from "@/server/lib/logger";
import { store } from "@/server/services/store";
import {
  computeMuteEndTimestamp,
  parseArchivedFlag,
  parseMutedFlag,
  parsePinnedFlag,
  toNumericTimestamp,
} from "@/server/lib/chat-state";
import {
  transformMessage,
  normalizeJid,
  mapMessageStatus,
  unwrapMessage,
  extractParticipant,
  extractMentionedJids,
  extractJidPairsFromKey,
  extractJidPairsFromMessage,
} from "@/server/lib/message-transformer";
import {
  attachOfflineBatchDrainer,
  calculateReconnectDecision,
  type OfflineBatchDrainerHandle,
} from "@/server/lib/connection-recovery";
import type {
  WhatsAppConnectionState,
  Chat,
  ConnectionUpdate,
  Message,
  MediaUploadProgressEvent,
} from "@/types";

const logger = createLogger("whatsapp-service");

const AUTH_DIR = path.join(process.cwd(), "data", "whatsapp", "auth");
const WA_VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const STATUS_BROADCAST_JID = "status@broadcast";
const TYPING_TIMEOUT_MS = 12_000;
const PRESENCE_SUBSCRIBE_COOLDOWN_MS = 30_000;
const BROWSER_IDENTITY: [string, string, string] = [
  "Homelab WhatsApp",
  "Chrome",
  "127.0.0",
];

/**
 * Adapter ensuring NodeCache fully satisfies Baileys' CacheStore generic contract.
 */
class NodeCacheAdapter implements CacheStore {
  private cache: NodeCache<any>;

  constructor(options?: { stdTTL?: number; useClones?: boolean }) {
    this.cache = new NodeCache(options);
  }

  get<T>(key: string): T | undefined {
    return this.cache.get(key) as T | undefined;
  }

  set<T>(key: string, value: T): void {
    this.cache.set(key, value);
  }

  del(key: string): void {
    this.cache.del(key);
  }

  flushAll(): void {
    this.cache.flushAll?.();
  }
}

/**
 * Centralized WhatsApp service — singleton that wraps Baileys.
 * All Baileys events flow through this service. Frontend never touches Baileys.
 *
 * Emits typed events that the Socket.IO layer subscribes to.
 */
class WhatsAppService extends EventEmitter {
  private socket: WASocket | null = null;
  private connectionState: WhatsAppConnectionState = "disconnected";
  private reconnectAttempts = 0;
  private currentQrCode: string | null = null;
  private isConnecting = false;
  private isExplicitDisconnect = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private offlineBatchDrainer: OfflineBatchDrainerHandle | null = null;
  private offlineSyncRefreshTimer: NodeJS.Timeout | null = null;
  private offlineSyncRefreshCount = 0;
  private hasActiveSession = false;
  private cachedWaVersion: [number, number, number] | null = null;
  private cachedWaVersionAt = 0;

  private rawMessages = new Map<string, WAMessage>();

  private currentPairingCode: string | null = null;
  private snapshotTrack: { pinnedIds: Set<string>; mutedIds: Set<string> } | null = null;
  private resyncInFlight: Promise<{ pinnedSynced: boolean; mutedSynced: boolean }> | null = null;
  private typingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private presenceSubscribedAt = new Map<string, number>();

  // Persistent caches across reconnects to prevent Bad MAC, retry loops, and Signal session desync
  private msgRetryCounterCache = new NodeCacheAdapter({
    stdTTL: 3600,
    useClones: false,
  });
  private keyCache = new NodeCacheAdapter({
    stdTTL: 300,
    useClones: false,
  });

  constructor() {
    super();
    // Propagate automatic LID -> PN chat deduplication merges to connected clients
    store.onChatMerged(({ removedChatId, targetChat }) => {
      this.emit("chat:deleted", { chatId: removedChatId });
      this.emit("chat:updated", { chat: targetChat });
    });
  }

  getConnectionState(): WhatsAppConnectionState {
    return this.connectionState;
  }

  getCurrentQrCode(): string | null {
    return this.currentQrCode;
  }

  getCurrentPairingCode(): string | null {
    return this.currentPairingCode;
  }

  isConnected(): boolean {
    return this.connectionState === "connected";
  }

  /**
   * Emits a real-time media upload progress update to connected Socket.IO clients.
   */
  emitMediaUploadProgress(event: MediaUploadProgressEvent): void {
    this.emit("media:upload-progress", event);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearOfflineSyncRefreshTimer(): void {
    if (this.offlineSyncRefreshTimer) {
      clearTimeout(this.offlineSyncRefreshTimer);
      this.offlineSyncRefreshTimer = null;
    }
  }

  private scheduleOfflineSyncRefresh(delta = 1): void {
    this.offlineSyncRefreshCount += delta;
    this.clearOfflineSyncRefreshTimer();
    this.offlineSyncRefreshTimer = setTimeout(() => {
      this.offlineSyncRefreshTimer = null;
      const count = this.offlineSyncRefreshCount;
      this.offlineSyncRefreshCount = 0;
      if (count > 0) {
        this.emit("history:synced", { count, syncType: "offline_catchup" });
      }
    }, 500);
    this.offlineSyncRefreshTimer.unref?.();
  }

  private disposeOfflineBatchDrainer(): void {
    if (this.offlineBatchDrainer) {
      this.offlineBatchDrainer.dispose();
      this.offlineBatchDrainer = null;
    }
  }

  private async resolveWaWebVersion(): Promise<[number, number, number]> {
    const now = Date.now();
    if (this.cachedWaVersion && now - this.cachedWaVersionAt < WA_VERSION_CACHE_TTL_MS) {
      return this.cachedWaVersion;
    }

    const waWebResult = await fetchLatestWaWebVersion({
      signal: AbortSignal.timeout(5000),
    });
    if (waWebResult.isLatest) {
      this.cachedWaVersion = waWebResult.version;
      this.cachedWaVersionAt = now;
      return waWebResult.version;
    }

    if (this.cachedWaVersion) {
      logger.warn(
        { err: waWebResult.error, cachedVersion: this.cachedWaVersion },
        "Failed to refresh WA Web version, reusing last known-good cached version"
      );
      return this.cachedWaVersion;
    }

    logger.warn(
      { err: waWebResult.error, fallbackVersion: waWebResult.version },
      "Failed to fetch latest WA Web version, falling back to Baileys version"
    );
    const baileysResult = await fetchLatestBaileysVersion({
      signal: AbortSignal.timeout(5000),
    });
    if (baileysResult.isLatest) {
      this.cachedWaVersion = baileysResult.version;
      this.cachedWaVersionAt = now;
    }
    return baileysResult.version;
  }

  private scheduleReconnect(statusCode: number | undefined, hasSession: boolean): void {
    const decision = calculateReconnectDecision({
      statusCode,
      hasSession,
      attempt: this.reconnectAttempts,
      isExplicitDisconnect: this.isExplicitDisconnect,
    });

    if (decision.action === "logged_out") {
      logger.info("Logged out from WhatsApp");
      this.clearAuthState();
      this.msgRetryCounterCache.flushAll?.();
      this.keyCache.flushAll?.();
      this.updateState("logged_out");
      return;
    }

    if (decision.shouldReconnect) {
      this.reconnectAttempts++;
      logger.info(
        {
          attempt: this.reconnectAttempts,
          delay: decision.delayMs,
          statusCode,
          hasSession,
          reason: decision.reason,
        },
        "Reconnecting to WhatsApp"
      );
      this.updateState("reconnecting");

      this.clearReconnectTimer();
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect(true).catch((err) => {
          logger.error(err, "Reconnect attempt failed");
        });
      }, decision.delayMs);
      this.reconnectTimer.unref?.();
      return;
    }

    logger.error(
      { statusCode, hasSession, reason: decision.reason },
      "Stopped reconnecting to WhatsApp"
    );
    this.updateState(
      decision.action === "stop" ? "disconnected" : "error",
      undefined,
      decision.action === "max_retries"
        ? "Max reconnect attempts reached"
        : `Disconnected (${decision.reason})`
    );
  }

  private async cleanupSocket(): Promise<void> {
    this.clearReconnectTimer();
    this.disposeOfflineBatchDrainer();
    for (const timer of this.typingTimers.values()) {
      clearTimeout(timer);
    }
    this.typingTimers.clear();
    this.presenceSubscribedAt.clear();
    if (this.socket) {
      const sock = this.socket;
      this.socket = null;
      try {
        sock.ev.removeAllListeners("connection.update");
        sock.ev.removeAllListeners("creds.update");
        sock.ev.removeAllListeners("messages.upsert");
        sock.ev.removeAllListeners("messages.update");
        sock.ev.removeAllListeners("chats.upsert");
        sock.ev.removeAllListeners("chats.update");
        sock.ev.removeAllListeners("lid-mapping.update");
        sock.ev.removeAllListeners("contacts.upsert");
        sock.ev.removeAllListeners("contacts.update");
        sock.ev.removeAllListeners("messaging-history.set");
        sock.ev.removeAllListeners("presence.update");
        try {
          sock.ws?.close();
        } catch {
          // ignore
        }
        sock.end(undefined);
      } catch (err) {
        logger.error(err, "Error closing socket");
      }
    }
  }

  /**
   * Initializes the Baileys socket and connects to WhatsApp.
   * Persists auth state to filesystem (data/whatsapp/auth/).
   */
  async connect(isRetry = false): Promise<void> {
    if (this.isConnected() && this.socket) {
      logger.info("Already connected to WhatsApp, skipping duplicate connect");
      return;
    }

    if (this.isConnecting) {
      logger.info("Connection attempt already in progress, skipping");
      return;
    }

    this.clearReconnectTimer();
    this.isExplicitDisconnect = false;
    this.isConnecting = true;
    if (!isRetry) {
      this.reconnectAttempts = 0;
    }

    if (this.socket) {
      logger.warn("Stale socket exists, disconnecting first");
      await this.cleanupSocket();
    }

    this.updateState("connecting");

    try {
      const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
      this.hasActiveSession = Boolean(state.creds?.me?.id);
      if (state.creds?.me) {
        store.setUserJid(state.creds.me.id, state.creds.me.lid);
      }

      // Fast DNS check so prolonged internet outages don't spin up dead sockets
      // or overwrite the cached WA Web version with a stale fallback
      try {
        await dns.promises.lookup("web.whatsapp.com");
      } catch (dnsErr) {
        this.isConnecting = false;
        logger.warn(
          { err: dnsErr, hasSession: this.hasActiveSession },
          "WhatsApp host unreachable (offline), scheduling reconnect"
        );
        this.scheduleReconnect(DisconnectReason.timedOut, this.hasActiveSession);
        return;
      }

      const version = await this.resolveWaWebVersion();

      logger.info({ version, hasSession: this.hasActiveSession }, "Connecting to WhatsApp");

      const sock = makeWASocket({
        version,
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, logger, this.keyCache),
        },
        msgRetryCounterCache: this.msgRetryCounterCache,
        browser: Browsers.ubuntu("Chrome"),
        generateHighQualityLinkPreview: true,
        syncFullHistory: true,
        shouldSyncHistoryMessage: () => true,
        markOnlineOnConnect: false,
        fireInitQueries: false,
        defaultQueryTimeoutMs: 120000,
        connectTimeoutMs: 120000,
        keepAliveIntervalMs: 30000,
        retryRequestDelayMs: 250,
        getMessage: async (key) => {
          if (!key.id) return undefined;
          const raw = this.rawMessages.get(key.id);
          if (raw?.message) {
            return raw.message;
          }

          // Fallback to database store to fulfill retry requests from peer devices
          try {
            const chatId = normalizeJid(key.remoteJid);
            const dbMsg = await store.getMessage(chatId, key.id);
            if (dbMsg) {
              if (dbMsg.type === "text" && dbMsg.text) {
                return {
                  conversation: dbMsg.text,
                };
              }
              if (dbMsg.media) {
                if (dbMsg.type === "image") {
                  return {
                    imageMessage: {
                      caption: dbMsg.text || dbMsg.media.caption || "",
                      mimetype: dbMsg.media.mimetype,
                    },
                  };
                }
                if (dbMsg.type === "video") {
                  return {
                    videoMessage: {
                      caption: dbMsg.text || dbMsg.media.caption || "",
                      mimetype: dbMsg.media.mimetype,
                    },
                  };
                }
                if (dbMsg.type === "audio") {
                  return {
                    audioMessage: {
                      mimetype: dbMsg.media.mimetype,
                    },
                  };
                }
                if (dbMsg.type === "document") {
                  return {
                    documentMessage: {
                      title: dbMsg.media.fileName,
                      fileName: dbMsg.media.fileName,
                      mimetype: dbMsg.media.mimetype,
                    },
                  };
                }
              }
            }
          } catch (err) {
            logger.warn({ err, key }, "Failed to fetch message for getMessage callback");
          }

          return undefined;
        },
      });

      this.socket = sock;

      // Drain all offline_batch pages until CB:ib,,offline arrives (Baileys #2954 / PR #2926)
      this.disposeOfflineBatchDrainer();
      this.offlineBatchDrainer = attachOfflineBatchDrainer({
        ws: sock.ws,
        sendNode: sock.sendNode,
        isSocketCurrent: () => this.socket === sock,
        logger,
        onOfflineSyncComplete: ({ totalOfflineStanzas }) => {
          if (totalOfflineStanzas > 0) {
            this.scheduleOfflineSyncRefresh(totalOfflineStanzas);
          }
        },
      });

      // ─── Connection Updates ──────────────────────────────
      sock.ev.on("connection.update", (update: Partial<ConnectionState>) => {
        this.handleConnectionUpdate(update);
      });

      // ─── Credential Updates ──────────────────────────────
      sock.ev.on("creds.update", async () => {
        try {
          await saveCreds();
        } catch (err) {
          logger.error(err, "Failed to save credentials");
        }
        if (sock.user) {
          this.hasActiveSession = true;
          store.setUserJid(sock.user.id, sock.user.lid);
        }
      });

      // ─── Message Events ──────────────────────────────────
      sock.ev.on("messages.upsert", (event: BaileysEventMap["messages.upsert"]) => {
        this.handleMessagesUpsert(event).catch((err) => {
          logger.error(err, "Error handling messages.upsert");
        });
      });

      sock.ev.on("messages.update", (updates: BaileysEventMap["messages.update"]) => {
        this.handleMessagesUpdate(updates).catch((err) => {
          logger.error(err, "Error handling messages.update");
        });
      });

      // ─── Chat Events ─────────────────────────────────────
      sock.ev.on("chats.upsert", (chats: BaileysEventMap["chats.upsert"]) => {
        this.handleChatsUpsert(chats).catch((err) => {
          logger.error(err, "Error handling chats.upsert");
        });
      });

      sock.ev.on("chats.update", (updates: BaileysEventMap["chats.update"]) => {
        this.handleChatsUpdate(updates).catch((err) => {
          logger.error(err, "Error handling chats.update");
        });
      });

      sock.ev.on("lid-mapping.update", (mapping: LIDMapping) => {
        if (mapping?.lid && mapping?.pn) {
          store
            .registerLidPnAndMerge(mapping.lid, mapping.pn)
            .then(() => store.syncChatNamesFromContacts())
            .then(() => {
              const chat = store.getChat(normalizeJid(mapping.pn));
              if (chat) this.emit("chat:updated", { chat });
            })
            .catch((err) => {
              logger.error({ err, mapping }, "Error handling lid-mapping.update");
            });
        }
      });

      // ─── Contact Events ──────────────────────────────────
      sock.ev.on("contacts.upsert", (contacts: BaileysEventMap["contacts.upsert"]) => {
        this.handleContactsUpsert(contacts).catch((err) => {
          logger.error(err, "Error handling contacts.upsert");
        });
      });

      sock.ev.on("contacts.update", (updates: BaileysEventMap["contacts.update"]) => {
        this.handleContactsUpdate(updates).catch((err) => {
          logger.error(err, "Error handling contacts.update");
        });
      });

      // ─── History Sync ────────────────────────────────────
      sock.ev.on(
        "messaging-history.set",
        (data: BaileysEventMap["messaging-history.set"]) => {
          this.handleHistorySync(data).catch((err) => {
            logger.error(err, "Error handling messaging-history.set");
          });
        }
      );

      // ─── Presence Updates ────────────────────────────────
      sock.ev.on("presence.update", (presence: BaileysEventMap["presence.update"]) => {
        this.handlePresenceUpdate(presence);
      });
    } catch (error) {
      this.isConnecting = false;
      logger.error(error, "Failed to connect to WhatsApp");
      if (!this.isExplicitDisconnect && (isRetry || this.hasActiveSession)) {
        this.scheduleReconnect(DisconnectReason.timedOut, this.hasActiveSession);
        return;
      }
      this.updateState("error", undefined, (error as Error).message);
      throw error;
    }
  }

  /**
   * Requests a pairing code for linking via phone number instead of QR scan.
   * If socket is not yet connected or connecting, starts the connection first
   * and waits for readiness before calling sock.requestPairingCode().
   *
   * @param phoneNumber - digits only with country code, no +/spaces/dashes
   */
  async requestPairingCode(phoneNumber: string): Promise<string> {
    const sanitized = phoneNumber.replace(/\D/g, "");
    if (!sanitized || sanitized.length < 7) {
      throw new Error("Invalid phone number. Include country code, digits only.");
    }

    if (this.isConnected()) {
      throw new Error("Device is already connected to WhatsApp.");
    }

    // If socket is not yet started or disconnected, start connect()
    if (
      !this.socket ||
      this.connectionState === "disconnected" ||
      this.connectionState === "logged_out" ||
      this.connectionState === "error"
    ) {
      logger.info("Initializing connection for pairing code request...");
      await this.connect();
    }

    // If socket is connecting and waiting for readiness (QR event is the readiness signal in Baileys)
    if (
      this.socket &&
      !this.currentQrCode &&
      !this.currentPairingCode &&
      !this.isConnected()
    ) {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          cleanup();
          reject(new Error("Timeout waiting for WhatsApp connection readiness"));
        }, 30000);

        const onConnection = (update: ConnectionUpdate) => {
          if (update.qrCode || update.state === "qr") {
            cleanup();
            resolve();
          } else if (update.state === "connected") {
            cleanup();
            resolve();
          } else if (update.state === "error") {
            cleanup();
            reject(new Error(update.error || "Connection error while waiting to pair"));
          }
        };

        const cleanup = () => {
          clearTimeout(timeout);
          this.off("whatsapp:connection", onConnection);
        };

        this.on("whatsapp:connection", onConnection);
      });
    }

    if (!this.socket) {
      throw new Error("WhatsApp socket not initialized.");
    }

    if (this.socket.authState.creds.registered) {
      throw new Error("Device is already registered. No pairing needed.");
    }

    try {
      const code = await this.socket.requestPairingCode(sanitized);
      this.currentPairingCode = code;
      this.updateState("pairing", undefined, undefined, code);
      logger.info({ code }, "Pairing code generated");
      return code;
    } catch (error) {
      logger.error(error, "Failed to request pairing code");
      throw error;
    }
  }

  /**
   * Gracefully disconnects without clearing auth state.
   */
  async disconnect(): Promise<void> {
    this.isExplicitDisconnect = true;
    this.isConnecting = false;
    await this.cleanupSocket();
    this.reconnectAttempts = 0;
    this.currentQrCode = null;
    this.currentPairingCode = null;
    this.updateState("disconnected");
  }

  /**
   * Logs out, clears auth state, and disconnects.
   */
  async logout(): Promise<void> {
    this.isExplicitDisconnect = true;
    this.isConnecting = false;
    this.clearReconnectTimer();
    if (this.socket) {
      try {
        await this.socket.logout();
      } catch (error) {
        logger.error(error, "Error during logout");
      }
      await this.cleanupSocket();
    }
    this.reconnectAttempts = 0;
    this.currentQrCode = null;
    this.currentPairingCode = null;
    this.clearAuthState();
    this.msgRetryCounterCache.flushAll?.();
    this.keyCache.flushAll?.();
    // Chat history is kept persistent — only auth state is cleared
    this.updateState("logged_out");
  }

  /**
   * Sends a text message through the connected WhatsApp session.
   */
  async sendMessage(chatId: string, text: string, replyToMessageId?: string): Promise<Message | null> {
    if (!this.socket || !this.isConnected()) {
      throw new Error("WhatsApp is not connected");
    }

    try {
      const targetJid = chatId.includes("@")
        ? chatId
        : `${chatId}@s.whatsapp.net`;

      let options: any = {};
      if (replyToMessageId) {
        let rawMsg = this.rawMessages.get(replyToMessageId);
        
        // Fallback to database if not in memory cache
        if (!rawMsg) {
          const dbMsg = await store.getMessage(chatId, replyToMessageId);
          if (dbMsg) {
            rawMsg = {
              key: {
                id: dbMsg.id,
                remoteJid: dbMsg.chatId,
                participant: dbMsg.senderId !== "me" ? dbMsg.senderId : undefined,
                fromMe: dbMsg.fromMe,
              },
              message: {
                conversation: dbMsg.text || "",
              },
            } as any;
          }
        }
        
        if (rawMsg) {
          options.quoted = rawMsg;
        }
      }

      const sent = await this.socket.sendMessage(targetJid, { text }, options);
      if (sent) {
        if (sent.key?.id && sent.message) {
          this.rawMessages.set(sent.key.id, sent);
        }
        const transformed = transformMessage(sent);
        if (transformed) {
          transformed.chatId = store.resolveCanonicalChatId(transformed.chatId);
          const mentions = store.resolveMentionsInText(
            transformed.text,
            extractMentionedJids(sent)
          );
          if (mentions) transformed.mentions = mentions;
          await store.addMessage(transformed);
          await store.updateChatLastMessage(transformed.chatId, transformed);
          this.emit("message:sent", { message: transformed });
          return transformed;
        }
      }
      return null;
    } catch (error) {
      logger.error(error, "Failed to send message");
      throw error;
    }
  }

  /**
   * Sends a media message (image, video, audio, document) through the connected WhatsApp session.
   */
  async sendMediaMessage(
    chatId: string,
    buffer: Buffer,
    mimetype: string,
    fileName?: string,
    caption?: string,
    replyToMessageId?: string,
    uploadId?: string
  ): Promise<Message | null> {
    if (!this.socket || !this.isConnected()) {
      throw new Error("WhatsApp belum terhubung. Silakan hubungkan ulang sesi WhatsApp.");
    }

    const emitStage = (progress: number, detail: string) => {
      if (!uploadId) return;
      this.emitMediaUploadProgress({
        uploadId,
        chatId,
        stage: "uploading_to_whatsapp",
        progress,
        detail,
      });
    };

    try {
      const targetJid = chatId.includes("@")
        ? chatId
        : `${chatId}@s.whatsapp.net`;

      emitStage(25, "Menyiapkan media untuk WhatsApp API...");

      let messagePayload: any = {};
      if (mimetype.startsWith("image/")) {
        messagePayload = { image: buffer, mimetype, caption: caption || undefined };
      } else if (mimetype.startsWith("video/")) {
        messagePayload = { video: buffer, mimetype, caption: caption || undefined };
      } else if (mimetype.startsWith("audio/")) {
        messagePayload = { audio: buffer, mimetype, ptt: false };
      } else {
        messagePayload = { document: buffer, mimetype, caption: caption || undefined, fileName: fileName || "document" };
      }

      let options: any = {};
      if (replyToMessageId) {
        let rawMsg = this.rawMessages.get(replyToMessageId);
        
        // Fallback to database if not in memory cache
        if (!rawMsg) {
          const dbMsg = await store.getMessage(chatId, replyToMessageId);
          if (dbMsg) {
            rawMsg = {
              key: {
                id: dbMsg.id,
                remoteJid: dbMsg.chatId,
                participant: dbMsg.senderId !== "me" ? dbMsg.senderId : undefined,
                fromMe: dbMsg.fromMe,
              },
              message: {
                conversation: dbMsg.text || "",
              },
            } as any;
          }
        }
        
        if (rawMsg) {
          options.quoted = rawMsg;
        }
      }

      emitStage(55, "Mengunggah & mengirim ke WhatsApp API...");
      const sent = await this.socket.sendMessage(targetJid, messagePayload, options);

      if (sent) {
        emitStage(85, "Menyimpan media & memperbarui riwayat chat...");
        if (sent.key?.id && sent.message) {
          this.rawMessages.set(sent.key.id, sent);
        }
        const transformed = transformMessage(sent);
        if (transformed) {
          transformed.chatId = store.resolveCanonicalChatId(transformed.chatId);
          const mentions = store.resolveMentionsInText(
            transformed.text || transformed.media?.caption,
            extractMentionedJids(sent)
          );
          if (mentions) transformed.mentions = mentions;
          await store.addMessage(transformed);
          await store.updateChatLastMessage(transformed.chatId, transformed);
          this.emit("message:sent", { message: transformed });

          // Cache the media buffer to database only when under safe BLOB threshold
          if (sent.key?.id && buffer.length <= MAX_DB_MEDIA_CACHE_BYTES) {
            await store.saveMedia(sent.key.id, mimetype, buffer, fileName, buffer.length);
          }

          if (uploadId) {
            this.emitMediaUploadProgress({
              uploadId,
              chatId: transformed.chatId,
              stage: "completed",
              progress: 100,
              detail: "Terkirim ke WhatsApp",
            });
          }

          return transformed;
        }
      }
      return null;
    } catch (error) {
      logger.error(error, "Failed to send media message");
      throw error;
    }
  }

  /**
   * Streams a large media file from disk via Baileys `{ url: filePath }` to avoid holding
   * large buffers in RAM and skips oversized PostgreSQL binary caching.
   */
  async sendMediaFromFile(
    chatId: string,
    filePath: string,
    fileSize: number,
    mimetype: string,
    fileName?: string,
    caption?: string,
    replyToMessageId?: string,
    uploadId?: string
  ): Promise<Message | null> {
    if (!this.socket || !this.isConnected()) {
      throw new Error("WhatsApp belum terhubung. Silakan hubungkan ulang sesi WhatsApp.");
    }

    const emitStage = (progress: number, detail: string) => {
      if (!uploadId) return;
      this.emitMediaUploadProgress({
        uploadId,
        chatId,
        stage: "uploading_to_whatsapp",
        progress,
        detail,
      });
    };

    try {
      const targetJid = chatId.includes("@")
        ? chatId
        : `${chatId}@s.whatsapp.net`;

      emitStage(45, "Menyiapkan stream media untuk WhatsApp API...");

      const source = { url: filePath };
      let messagePayload: any = {};
      if (mimetype.startsWith("image/")) {
        messagePayload = { image: source, mimetype, caption: caption || undefined };
      } else if (mimetype.startsWith("video/")) {
        messagePayload = { video: source, mimetype, caption: caption || undefined };
      } else if (mimetype.startsWith("audio/")) {
        messagePayload = { audio: source, mimetype, ptt: false };
      } else {
        messagePayload = {
          document: source,
          mimetype,
          caption: caption || undefined,
          fileName: fileName || "document",
        };
      }

      let options: any = {};
      if (replyToMessageId) {
        let rawMsg = this.rawMessages.get(replyToMessageId);
        if (!rawMsg) {
          const dbMsg = await store.getMessage(chatId, replyToMessageId);
          if (dbMsg) {
            rawMsg = {
              key: {
                id: dbMsg.id,
                remoteJid: dbMsg.chatId,
                participant: dbMsg.senderId !== "me" ? dbMsg.senderId : undefined,
                fromMe: dbMsg.fromMe,
              },
              message: {
                conversation: dbMsg.text || "",
              },
            } as any;
          }
        }
        if (rawMsg) {
          options.quoted = rawMsg;
        }
      }

      emitStage(65, "Mengunggah & mengirim file ke WhatsApp API...");
      const sent = await this.socket.sendMessage(targetJid, messagePayload, options);

      if (sent) {
        emitStage(90, "Memperbarui riwayat chat...");
        if (sent.key?.id && sent.message) {
          this.rawMessages.set(sent.key.id, sent);
        }
        const transformed = transformMessage(sent);
        if (transformed) {
          transformed.chatId = store.resolveCanonicalChatId(transformed.chatId);
          const mentions = store.resolveMentionsInText(
            transformed.text || transformed.media?.caption,
            extractMentionedJids(sent)
          );
          if (mentions) transformed.mentions = mentions;
          await store.addMessage(transformed);
          await store.updateChatLastMessage(transformed.chatId, transformed);
          this.emit("message:sent", { message: transformed });

          if (sent.key?.id && fileSize <= MAX_DB_MEDIA_CACHE_BYTES) {
            try {
              const smallBuffer = await fsp.readFile(filePath);
              await store.saveMedia(
                sent.key.id,
                mimetype,
                smallBuffer,
                fileName,
                smallBuffer.length
              );
            } catch (cacheErr) {
              logger.warn({ err: cacheErr, messageId: sent.key.id }, "Failed to cache sent media in DB");
            }
          } else {
            logger.info(
              { messageId: sent.key?.id, fileSize },
              "Skipping DB binary cache for large file"
            );
          }

          if (uploadId) {
            this.emitMediaUploadProgress({
              uploadId,
              chatId: transformed.chatId,
              stage: "completed",
              progress: 100,
              detail: "Terkirim ke WhatsApp",
            });
          }

          return transformed;
        }
      }
      return null;
    } catch (error) {
      logger.error(error, "Failed to send streamed media message");
      throw error;
    }
  }

  /**
   * Returns the raw WAMessage for a given message ID.
   */
  getRawMessage(messageId: string): WAMessage | undefined {
    return this.rawMessages.get(messageId);
  }

  /**
   * Downloads media from a message, returning the buffer and mimetype.
   * Checks database cache first before attempting download via Baileys.
   */
  async downloadMedia(
    messageId: string
  ): Promise<{ buffer: Buffer; mimetype: string } | null> {
    // 1. Check database cache first
    const cached = await store.getMedia(messageId);
    if (cached) {
      return cached;
    }

    // 2. Look up raw message in memory for Baileys download
    const raw = this.rawMessages.get(messageId);
    if (!raw) {
      logger.warn({ messageId }, "Raw message not found for media download");
      return null;
    }

    try {
      const buffer = await downloadMediaMessage(raw, "buffer", {});

      // Extract mimetype from unwrapped message content
      const unwrapped = unwrapMessage(raw.message);
      const content =
        unwrapped?.imageMessage ||
        unwrapped?.ptvMessage ||
        unwrapped?.videoMessage ||
        unwrapped?.audioMessage ||
        unwrapped?.documentMessage ||
        unwrapped?.stickerMessage;

      const mimetype = content?.mimetype || "application/octet-stream";
      const mediaBuffer = buffer as Buffer;

      // 3. Cache to database so it survives server restarts
      await store.saveMedia(messageId, mimetype, mediaBuffer);

      return { buffer: mediaBuffer, mimetype };
    } catch (error) {
      logger.error({ error, messageId }, "Failed to download media via Baileys");
      return null;
    }
  }

  /**
   * Helper to retrieve the latest message in a chat formatted as MinimalMessage
   * for Baileys chatModify reconciliation.
   */
  private async getLastMessageForChat(jid: string): Promise<MinimalMessage | null> {
    const messages = await store.getMessages(jid, 1);
    if (!messages || messages.length === 0) return null;
    const last = messages[messages.length - 1];
    const raw = this.rawMessages.get(last.id);
    if (raw?.key && raw.messageTimestamp) {
      return {
        key: raw.key,
        messageTimestamp: raw.messageTimestamp,
      };
    }
    return {
      key: {
        remoteJid: jid,
        id: last.id,
        fromMe: last.fromMe,
        participant:
          jid.endsWith("@g.us") && !last.fromMe
            ? last.senderId.includes("@")
              ? last.senderId
              : `${last.senderId}@s.whatsapp.net`
            : undefined,
      },
      messageTimestamp: last.timestamp,
    };
  }

  /**
   * Marks a chat as read or unread via Baileys native readMessages and chatModify.
   */
  async markChatRead(chatId: string, markRead: boolean = true): Promise<void> {
    if (!this.socket || !this.isConnected()) return;

    try {
      const targetJid = chatId.includes("@") ? chatId : `${chatId}@s.whatsapp.net`;
      const lastMsg = await this.getLastMessageForChat(targetJid);

      if (markRead) {
        if (lastMsg?.key) {
          await this.socket.readMessages([lastMsg.key]);
        }
        await this.socket.chatModify(
          { markRead: true, lastMessages: lastMsg ? [lastMsg] : [] },
          targetJid
        );
        await store.markChatRead(chatId);
      } else {
        await this.socket.chatModify(
          { markRead: false, lastMessages: lastMsg ? [lastMsg] : [] },
          targetJid
        );
      }

      const chat = store.getChat(chatId);
      if (chat) {
        if (!markRead) {
          chat.unreadCount = Math.max(chat.unreadCount, 1);
          await store.upsertChat(chat);
        }
        this.emit("chat:updated", { chat });
      }
    } catch (error) {
      logger.error({ error, chatId, markRead }, "Failed to update chat read status");
    }
  }

  /**
   * Archives or unarchives a chat using Baileys chatModify.
   */
  async archiveChat(chatId: string, archive: boolean): Promise<void> {
    if (!this.socket || !this.isConnected()) {
      throw new Error("WhatsApp is not connected");
    }

    try {
      const targetJid = chatId.includes("@") ? chatId : `${chatId}@s.whatsapp.net`;
      const lastMsg = await this.getLastMessageForChat(targetJid);

      await this.socket.chatModify(
        {
          archive,
          lastMessages: lastMsg ? [lastMsg] : [],
        },
        targetJid
      );

      await store.archiveChat(chatId, archive);
      const chat = store.getChat(chatId);
      if (chat) {
        this.emit("chat:updated", { chat });
      }
    } catch (error) {
      logger.error({ error, chatId, archive }, "Failed to archive chat via Baileys");
      throw error;
    }
  }

  /**
   * Mutes or unmutes a chat using Baileys chatModify.
   * Accepts a relative duration in milliseconds (e.g. 28800000 for 8 hours),
   * an absolute epoch timestamp in milliseconds, -1 for permanent mute, or null to unmute.
   */
  async muteChat(
    chatId: string,
    durationMs: number | null,
    isMutedOverride?: boolean
  ): Promise<void> {
    if (!this.socket || !this.isConnected()) {
      throw new Error("WhatsApp is not connected");
    }

    const canonicalId = store.resolveCanonicalChatId(normalizeJid(chatId));
    const targetJid = canonicalId.includes("@")
      ? canonicalId
      : `${canonicalId}@s.whatsapp.net`;
    const isMuted = isMutedOverride ?? durationMs !== null;
    const muteEndTimestamp = computeMuteEndTimestamp(isMuted, durationMs);

    try {
      await this.socket.chatModify({ mute: muteEndTimestamp }, targetJid);
      await store.muteChat(canonicalId, muteEndTimestamp !== null);
      const chat = store.getChat(canonicalId) || store.getChat(chatId);
      if (chat) {
        this.emit("chat:updated", { chat });
      }
    } catch (error) {
      logger.error(
        { error, chatId: canonicalId, muteEndTimestamp },
        "Failed to mute chat via Baileys"
      );
      throw error;
    }
  }

  /**
   * Pins or unpins a chat using Baileys chatModify.
   */
  async pinChat(chatId: string, pin: boolean): Promise<void> {
    if (!this.socket || !this.isConnected()) {
      throw new Error("WhatsApp is not connected");
    }

    const canonicalId = store.resolveCanonicalChatId(normalizeJid(chatId));
    const targetJid = canonicalId.includes("@")
      ? canonicalId
      : `${canonicalId}@s.whatsapp.net`;

    try {
      await this.socket.chatModify({ pin }, targetJid);
      await store.pinChat(canonicalId, pin);
      const chat = store.getChat(canonicalId) || store.getChat(chatId);
      if (chat) {
        this.emit("chat:updated", { chat });
      }
    } catch (error) {
      logger.error({ error, chatId: canonicalId, pin }, "Failed to pin chat via Baileys");
      throw error;
    }
  }

  /**
   * Deletes a chat using Baileys chatModify.
   */
  async deleteChat(chatId: string): Promise<void> {
    if (!this.socket || !this.isConnected()) {
      throw new Error("WhatsApp is not connected");
    }

    try {
      const targetJid = chatId.includes("@") ? chatId : `${chatId}@s.whatsapp.net`;
      const lastMsg = await this.getLastMessageForChat(targetJid);
      if (lastMsg) {
        await this.socket.chatModify(
          {
            delete: true,
            lastMessages: [lastMsg],
          },
          targetJid
        );
      }

      await store.deleteChat(chatId);
      this.emit("chat:deleted", { chatId });
    } catch (error) {
      logger.error({ error, chatId }, "Failed to delete chat via Baileys");
      throw error;
    }
  }

  /**
   * Stars or unstars a message using Baileys chatModify.
   */
  async starMessage(
    chatId: string,
    messageId: string,
    star: boolean
  ): Promise<void> {
    if (!this.socket || !this.isConnected()) {
      throw new Error("WhatsApp is not connected");
    }

    try {
      const targetJid = chatId.includes("@") ? chatId : `${chatId}@s.whatsapp.net`;
      const msg = await store.getMessage(chatId, messageId);
      const fromMe = msg ? msg.fromMe : false;

      await this.socket.chatModify(
        {
          star: {
            messages: [{ id: messageId, fromMe }],
            star,
          },
        },
        targetJid
      );

      await store.starMessage(chatId, messageId, star);
      this.emit("message:updated", {
        messageId,
        chatId,
        status: msg?.status || "sent",
        isStarred: star,
      });
    } catch (error) {
      logger.error({ error, chatId, messageId, star }, "Failed to star message via Baileys");
      throw error;
    }
  }

  /**
   * Deletes a message for me only using Baileys chatModify deleteForMe.
   */
  async deleteMessageForMe(chatId: string, messageId: string): Promise<void> {
    if (!this.socket || !this.isConnected()) {
      throw new Error("WhatsApp is not connected");
    }

    try {
      const targetJid = chatId.includes("@") ? chatId : `${chatId}@s.whatsapp.net`;
      const msg = await store.getMessage(chatId, messageId);
      if (!msg) {
        throw new Error("Message not found");
      }

      const raw = this.rawMessages.get(messageId);
      const key = raw?.key || {
        id: messageId,
        remoteJid: targetJid,
        fromMe: msg.fromMe,
        participant:
          targetJid.endsWith("@g.us") && !msg.fromMe ? msg.senderId : undefined,
      };

      await this.socket.chatModify(
        {
          deleteForMe: {
            deleteMedia: true,
            key,
            timestamp: msg.timestamp,
          },
        },
        targetJid
      );

      await store.deleteMessage(chatId, messageId);
      this.emit("message:deleted", { messageId, chatId });
    } catch (error) {
      logger.error({ error, chatId, messageId }, "Failed to delete message for me via Baileys");
      throw error;
    }
  }

  /**
   * Fetches low-resolution profile picture URL for a user or group.
   * (Per requirement: low-res only, without 'image' argument)
   */
  async getProfilePictureUrl(jid: string): Promise<string | null> {
    if (!this.socket || !this.isConnected()) return null;

    try {
      const normalized = jid.includes("@") ? jid : `${jid}@s.whatsapp.net`;
      const targetJid = normalized.endsWith("@lid")
        ? (store.getPnForLid(normalized) || normalized)
        : normalized;

      // Calling sock.profilePictureUrl(targetJid) without 'image' retrieves the low-res preview
      const url = await this.socket.profilePictureUrl(targetJid);
      if (url) {
        await store.updateChatProfilePicUrl(jid, url);
        if (targetJid !== jid) {
          await store.updateChatProfilePicUrl(targetJid, url);
        }
      }
      return url || null;
    } catch {
      // 404 or 401 privacy restrictions are expected when no profile picture exists
      return null;
    }
  }

  /**
   * Fetches WhatsApp bio / status text for a user.
   */
  async fetchUserStatus(jid: string): Promise<string | null> {
    if (!this.socket || !this.isConnected()) return null;

    try {
      const normalized = jid.includes("@") ? jid : `${jid}@s.whatsapp.net`;
      const targetJid = normalized.endsWith("@lid")
        ? (store.getPnForLid(normalized) || normalized)
        : normalized;

      const result = await this.socket.fetchStatus(targetJid);
      if (Array.isArray(result) && result.length > 0) {
        const item = result[0] as any;
        if (typeof item === "string") return item;
        const statusField = item?.status;
        if (typeof statusField === "string") return statusField;
        if (typeof statusField?.status === "string") return statusField.status;
        return null;
      }
      if (typeof result === "string") return result;
      if (result && typeof (result as any).status === "string") {
        return (result as any).status;
      }
      if (result && typeof (result as any).status?.status === "string") {
        return (result as any).status.status;
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Fetches business profile details for a WhatsApp business account.
   */
  async getBusinessProfile(jid: string): Promise<any | null> {
    if (!this.socket || !this.isConnected()) return null;

    try {
      const targetJid = jid.includes("@") ? jid : `${jid}@s.whatsapp.net`;
      return await this.socket.getBusinessProfile(targetJid);
    } catch {
      return null;
    }
  }

  /**
   * Verifies if a given phone number or JID exists on WhatsApp.
   */
  async checkOnWhatsApp(
    jidOrNumber: string
  ): Promise<{ exists: boolean; jid: string; lid?: string } | null> {
    if (!this.socket || !this.isConnected()) {
      throw new Error("WhatsApp is not connected");
    }

    try {
      const sanitized = jidOrNumber.replace(/\D/g, "");
      const jid = sanitized.includes("@")
        ? sanitized
        : `${sanitized}@s.whatsapp.net`;
      const results = await this.socket.onWhatsApp(jid);
      const first = results?.[0];
      if (!first) return null;

      let lid: string | undefined;
      if (first.exists && first.jid) {
        try {
          const resolvedLid = await this.socket.signalRepository?.lidMapping?.getLIDForPN(first.jid);
          if (resolvedLid) {
            lid = normalizeJid(resolvedLid);
            await store.registerLidPnAndMerge(lid, normalizeJid(first.jid));
          }
        } catch (lidErr) {
          logger.debug({ lidErr, jid: first.jid }, "Could not resolve LID for checked number");
        }
      }

      return { exists: Boolean(first.exists), jid: normalizeJid(first.jid), lid };
    } catch (error) {
      logger.error({ error, jidOrNumber }, "Failed to check if JID exists on WhatsApp");
      return null;
    }
  }

  /**
   * Queries backwards chat history via Baileys fetchMessageHistory.
   * Messages will arrive asynchronously via the messaging-history.set event.
   */
  async fetchChatHistory(chatId: string, count: number = 50): Promise<void> {
    if (!this.socket || !this.isConnected()) return;

    try {
      const targetJid = chatId.includes("@") ? chatId : `${chatId}@s.whatsapp.net`;
      const oldest = await store.getOldestMessage(targetJid);
      if (oldest) {
        const raw = this.rawMessages.get(oldest.id);
        const key = raw?.key || {
          id: oldest.id,
          remoteJid: targetJid,
          fromMe: oldest.fromMe,
          participant:
            targetJid.endsWith("@g.us") && !oldest.fromMe
              ? oldest.senderId
              : undefined,
        };
        await this.socket.fetchMessageHistory(count, key, oldest.timestamp);
      }
    } catch (error) {
      logger.error({ error, chatId }, "Failed to fetch chat history via Baileys");
    }
  }

  /**
   * Sends presence update for a specific chat (e.g. typing / composing).
   */
  async sendChatPresence(
    chatId: string,
    presence: "composing" | "paused" | "recording"
  ): Promise<void> {
    if (!this.socket || !this.isConnected()) return;

    try {
      const targetJid = chatId.includes("@") ? chatId : `${chatId}@s.whatsapp.net`;
      await this.socket.sendPresenceUpdate(presence, targetJid);
    } catch (err) {
      logger.warn({ err, chatId, presence }, "Failed to send chat presence update");
    }
  }

  /**
   * Subscribes to presence updates for a given chat (with 30s cooldown deduplication).
   */
  async subscribePresence(chatId: string): Promise<void> {
    if (!this.socket || !this.isConnected()) return;
    const normalized = store.resolveCanonicalChatId(normalizeJid(chatId));
    if (
      !normalized ||
      normalized === STATUS_BROADCAST_JID ||
      normalized.endsWith("@broadcast") ||
      normalized.endsWith("@newsletter")
    ) {
      return;
    }

    const now = Date.now();
    const lastSubscribed = this.presenceSubscribedAt.get(normalized) ?? 0;
    if (now - lastSubscribed < PRESENCE_SUBSCRIBE_COOLDOWN_MS) {
      return;
    }
    this.presenceSubscribedAt.set(normalized, now);

    try {
      const targetJid = normalized.includes("@")
        ? normalized
        : `${normalized}@s.whatsapp.net`;
      await this.socket.presenceSubscribe(targetJid);
    } catch (err) {
      this.presenceSubscribedAt.delete(normalized);
      logger.warn({ err, chatId: normalized }, "Failed to subscribe to chat presence");
    }
  }

  private clearTypingState(chatId: string, senderId?: string): void {
    const prefix = `${chatId}::`;
    for (const [key, timer] of Array.from(this.typingTimers.entries())) {
      if (!key.startsWith(prefix)) continue;
      const keySender = key.slice(prefix.length);
      if (senderId && keySender !== senderId && chatId.endsWith("@g.us")) {
        continue;
      }
      clearTimeout(timer);
      this.typingTimers.delete(key);
      const senderName = store.getContactName(keySender) || keySender.split("@")[0];
      this.emit("typing:updated", {
        chatId,
        senderId: keySender,
        senderName,
        isTyping: false,
      });
    }
  }

  /**
   * Sets the global connection presence (online/offline).
   */
  async setPresence(status: "available" | "unavailable"): Promise<void> {
    if (!this.socket || !this.isConnected()) {
      logger.warn("Cannot set presence: socket is not connected");
      return;
    }
    try {
      await this.socket.sendPresenceUpdate(status);
      logger.info({ status }, "Successfully set presence");
    } catch (error) {
      logger.error(error, "Failed to set presence");
      throw error;
    }
  }

  // ─── Private Event Handlers ─────────────────────────────────

  private handleConnectionUpdate(update: Partial<ConnectionState>): void {
    const { connection, lastDisconnect, qr, receivedPendingNotifications } = update;

    if (qr) {
      this.currentQrCode = qr;
      this.updateState("qr", qr);
      logger.info("QR code generated");
    }

    if (receivedPendingNotifications) {
      logger.info("Received all pending offline notifications from WhatsApp");
      this.scheduleOfflineSyncRefresh(1);
    }

    if (connection === "open") {
      logger.info("Connected to WhatsApp");
      this.isConnecting = false;
      this.reconnectAttempts = 0;
      this.currentQrCode = null;
      this.currentPairingCode = null;
      this.clearReconnectTimer();
      this.updateState("connected");

      if (this.socket?.user) {
        this.hasActiveSession = true;
        store.setUserJid(this.socket.user.id, this.socket.user.lid);
      }

      // Default presence to unavailable (offline)
      this.setPresence("unavailable").catch((err) => {
        logger.warn(err, "Failed to set default presence to unavailable");
      });

      // Seed Baileys v7 LID mapping store with persisted mappings from PostgreSQL
      this.seedBaileysLidMappings()
        .then(() => store.deduplicateMappedChats())
        .then(() => store.syncChatNamesFromContacts())
        .then(() => this.resyncChatStates(false))
        .then(() => this.syncContactLids())
        .catch((err) => {
          logger.error(err, "Failed post-connect LID and contact synchronization");
        });
      return;
    }

    if (connection === "close") {
      this.isConnecting = false;
      this.currentQrCode = null;
      this.currentPairingCode = null;
      this.clearReconnectTimer();
      this.disposeOfflineBatchDrainer();

      // Clean up the closed socket to detach listeners and prevent zombie socket
      const oldSocket = this.socket;
      this.socket = null;
      if (oldSocket) {
        try {
          oldSocket.ev.removeAllListeners("connection.update");
          oldSocket.ev.removeAllListeners("creds.update");
          oldSocket.ev.removeAllListeners("messages.upsert");
          oldSocket.ev.removeAllListeners("messages.update");
          oldSocket.ev.removeAllListeners("chats.upsert");
          oldSocket.ev.removeAllListeners("chats.update");
          oldSocket.ev.removeAllListeners("lid-mapping.update");
          oldSocket.ev.removeAllListeners("contacts.upsert");
          oldSocket.ev.removeAllListeners("contacts.update");
          oldSocket.ev.removeAllListeners("messaging-history.set");
          oldSocket.ev.removeAllListeners("presence.update");
          try {
            oldSocket.ws?.close();
          } catch {
            // ignore
          }
          oldSocket.end(undefined);
        } catch (err) {
          logger.error(err, "Error closing previous socket on close event");
        }
      }

      if (this.isExplicitDisconnect) {
        logger.info("WhatsApp socket closed intentionally, skipping reconnect");
        return;
      }

      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
      const hasSession = Boolean(oldSocket?.authState?.creds?.me?.id) || this.hasActiveSession;
      logger.info({ statusCode, hasSession, err: lastDisconnect?.error }, "WhatsApp connection closed");

      this.scheduleReconnect(statusCode, hasSession);
    }
  }

  /**
   * Seeds Baileys v7's internal LIDMappingStore with persisted mappings from PostgreSQL
   * so Baileys can resolve PN <-> LID immediately across restarts or fresh sessions.
   */
  private async seedBaileysLidMappings(): Promise<void> {
    if (!this.socket?.signalRepository?.lidMapping) return;
    const allMappings = store.getAllLidMappings();
    const pairs: LIDMapping[] = Object.entries(allMappings).map(([lid, pn]) => ({ lid, pn }));
    if (pairs.length === 0) return;

    try {
      await this.socket.signalRepository.lidMapping.storeLIDPNMappings(pairs);
      logger.info({ count: pairs.length }, "Seeded Baileys LID mapping store from PostgreSQL");
    } catch (err) {
      logger.warn({ err }, "Failed to seed Baileys LID mapping store");
    }
  }

  /**
   * Attempts to resolve an @lid JID to its @s.whatsapp.net PN via Baileys v7's
   * signalRepository.lidMapping if not already mapped in our store.
   */
  private async ensureLidMappingFromBaileys(jid: string | null | undefined): Promise<void> {
    if (!jid) return;
    const normalized = normalizeJid(jid);
    if (!normalized.endsWith("@lid")) return;
    if (store.getPnForLid(normalized)) return;
    if (!this.socket?.signalRepository?.lidMapping) return;

    try {
      const pn = await this.socket.signalRepository.lidMapping.getPNForLID(normalized);
      if (pn) {
        await store.registerLidPnAndMerge(normalized, normalizeJid(pn));
      }
    } catch (err) {
      logger.debug({ err, lid: normalized }, "Could not look up PN for LID in Baileys store");
    }
  }

  /**
   * Synchronizes WhatsApp App State collections (`regular_low` for pins,
   * `regular_high` for mutes/archives) so phone-side pin and mute state
   * stays consistent across reconnects and explicit syncs.
   */
  async resyncChatStates(forceSnapshot = false): Promise<{
    pinnedSynced: boolean;
    mutedSynced: boolean;
  }> {
    if (this.resyncInFlight) {
      return this.resyncInFlight;
    }

    const run = async (): Promise<{ pinnedSynced: boolean; mutedSynced: boolean }> => {
      if (!this.socket || !this.isConnected()) {
        return { pinnedSynced: false, mutedSynced: false };
      }

      const sock = this.socket;
      const syncedFlag = await store.getSetting<{ syncedAt?: number }>(
        "app_state_chat_flags_synced_v1"
      );
      const shouldForceSnapshot = forceSnapshot || !syncedFlag?.syncedAt;

      if (!shouldForceSnapshot) {
        try {
          await sock.resyncAppState(["regular_high", "regular_low"], false);
          return { pinnedSynced: true, mutedSynced: true };
        } catch (err) {
          logger.warn({ err }, "Incremental app state chat sync failed");
          return { pinnedSynced: false, mutedSynced: false };
        }
      }

      const collections = ["regular_low", "regular_high"] as const;
      let prevVersions: Record<string, unknown> = {};
      try {
        prevVersions = await sock.authState.keys.get("app-state-sync-version", [
          ...collections,
        ]);
      } catch {
        prevVersions = {};
      }

      const tracker = {
        pinnedIds: new Set<string>(),
        mutedIds: new Set<string>(),
      };
      this.snapshotTrack = tracker;

      let pinnedSynced = false;
      let mutedSynced = false;

      try {
        for (const col of collections) {
          if (!this.socket || !this.isConnected()) break;
          try {
            await sock.authState.keys.set({
              "app-state-sync-version": { [col]: null },
            });
            await sock.resyncAppState([col], false);
            await new Promise((resolve) => setTimeout(resolve, 250));

            const after = await sock.authState.keys.get(
              "app-state-sync-version",
              [col]
            );
            const versionNum = after[col]?.version ?? 0;
            if (versionNum > 0) {
              if (col === "regular_low") pinnedSynced = true;
              if (col === "regular_high") mutedSynced = true;
            } else if (prevVersions[col]) {
              await sock.authState.keys.set({
                "app-state-sync-version": {
                  [col]: prevVersions[col] as never,
                },
              });
            }
          } catch (colErr) {
            logger.warn(
              { colErr, collection: col },
              "App state snapshot sync failed for collection"
            );
            if (prevVersions[col]) {
              try {
                await sock.authState.keys.set({
                  "app-state-sync-version": {
                    [col]: prevVersions[col] as never,
                  },
                });
              } catch {
                // ignore restore error
              }
            }
          }
        }
      } finally {
        this.snapshotTrack = null;
      }

      if (pinnedSynced || mutedSynced) {
        const cleared = await store.reconcileChatFlagsFromSnapshot({
          reconcilePins: pinnedSynced,
          pinnedChatIds: tracker.pinnedIds,
          reconcileMutes: mutedSynced,
          mutedChatIds: tracker.mutedIds,
        });
        logger.info(
          {
            pinnedSynced,
            mutedSynced,
            pinnedCount: tracker.pinnedIds.size,
            mutedCount: tracker.mutedIds.size,
            cleared,
          },
          "Completed full app state snapshot sync for pins and mutes"
        );
      }

      if (pinnedSynced && mutedSynced) {
        await store.setSetting("app_state_chat_flags_synced_v1", {
          syncedAt: Date.now(),
        });
      }

      if (pinnedSynced || mutedSynced) {
        this.emit("history:synced", {
          count: tracker.pinnedIds.size + tracker.mutedIds.size,
          syncType: "app_state",
        });
      }

      return { pinnedSynced, mutedSynced };
    };

    const promise = run().finally(() => {
      if (this.resyncInFlight === promise) {
        this.resyncInFlight = null;
      }
    });
    this.resyncInFlight = promise;
    return promise;
  }

  /**
   * Automatically resolves and synchronizes LIDs/PNs for saved address book contacts
   * and unmapped @lid chats using Baileys v7's native signalRepository.lidMapping.
   */
  async syncContactLids(): Promise<{
    syncedChats: number;
    mergedChats: number;
    newlyMapped: number;
  }> {
    await store.reloadContactsFromDb().catch((err) => {
      logger.warn({ err }, "Failed to reload contacts from DB before LID sync");
    });

    if (!this.socket || !this.isConnected()) {
      logger.warn("Cannot sync contact LIDs via socket: not connected (running local dedupe/sync only)");
      const mergedChats = await store.deduplicateMappedChats();
      const syncedChats = await store.syncChatNamesFromContacts();
      return { syncedChats, mergedChats, newlyMapped: 0 };
    }

    const lidMapping = this.socket.signalRepository?.lidMapping;
    let newlyMapped = 0;

    // 1. Resolve any unmapped @lid chats from Baileys' internal LID mapping cache
    if (lidMapping) {
      const unmappedLidChats = store
        .getChats()
        .map((c) => c.id)
        .filter((id) => id.endsWith("@lid") && !store.getPnForLid(id));

      if (unmappedLidChats.length > 0) {
        try {
          const resolvedPns = await lidMapping.getPNsForLIDs(unmappedLidChats);
          if (resolvedPns && resolvedPns.length > 0) {
            for (const pair of resolvedPns) {
              if (pair.lid && pair.pn) {
                const isNew = await store.registerLidPnAndMerge(pair.lid, pair.pn);
                if (isNew) newlyMapped++;
              }
            }
          }
        } catch (err) {
          logger.warn({ err }, "Failed to batch-resolve PNs for LID chats");
        }
      }
    }

    // 2. Resolve LIDs for saved PN contacts via Baileys v7 lidMapping.getLIDsForPNs (USync)
    const contacts = store.getContacts();
    const pnContacts = contacts.filter(
      (c) => c.id.endsWith("@s.whatsapp.net") && c.name && c.name.trim().length > 0
    );
    const toResolve = pnContacts.filter((c) => !store.getLidForPn(c.id));

    logger.info(
      { totalPnContacts: pnContacts.length, toResolveCount: toResolve.length },
      "Starting contact LID synchronization (Baileys v7)"
    );

    if (lidMapping && toResolve.length > 0) {
      const BATCH_SIZE = 25;
      for (let i = 0; i < toResolve.length; i += BATCH_SIZE) {
        if (!this.socket || !this.isConnected()) {
          logger.warn("Stopping contact LID sync: socket disconnected");
          break;
        }

        const batch = toResolve.slice(i, i + BATCH_SIZE);
        const pns = batch.map((c) => c.id);

        try {
          const results = await lidMapping.getLIDsForPNs(pns);
          if (results && results.length > 0) {
            for (const pair of results) {
              if (pair.lid && pair.pn) {
                const isNew = await store.registerLidPnAndMerge(pair.lid, pair.pn);
                if (isNew) newlyMapped++;
              }
            }
          }
        } catch (batchErr) {
          logger.warn({ batchErr, batchIndex: i }, "Error during getLIDsForPNs batch query");
        }

        await new Promise((resolve) => setTimeout(resolve, 350));
      }
    }

    const mergedChats = await store.deduplicateMappedChats();
    const syncedChats = await store.syncChatNamesFromContacts();
    await this.resyncChatStates(true).catch((err) => {
      logger.warn({ err }, "Failed to resync app state chat pins/mutes during contact sync");
    });

    logger.info(
      { newlyMapped, mergedChats, syncedChats },
      "Completed contact LID synchronization"
    );

    if (syncedChats > 0 || mergedChats > 0 || newlyMapped > 0) {
      this.emit("history:synced", { count: syncedChats + mergedChats });
    }

    return { syncedChats, mergedChats, newlyMapped };
  }

  private async handleMessagesUpsert(
    event: BaileysEventMap["messages.upsert"]
  ): Promise<void> {
    const { messages, type } = event;

    for (const raw of messages) {
      if (raw.key?.id && raw.message) {
        this.rawMessages.set(raw.key.id, raw);
      }

      const isStatusBroadcast = raw.key?.remoteJid === "status@broadcast";
      const isNewsletter = raw.key?.remoteJid?.endsWith("@newsletter") ?? false;
      const isReaction = !!raw.message?.reactionMessage;

      // Extract LID <-> PN mappings from Baileys v7 remoteJidAlt/participantAlt and legacy fields
      const jidPairs = extractJidPairsFromMessage(raw);
      for (const pair of jidPairs) {
        await store.registerLidPnAndMerge(pair.lid, pair.pn);
      }

      // If remoteJid is an unmapped @lid, check Baileys v7's internal LID mapping store before saving
      if (!isStatusBroadcast && !isNewsletter && raw.key?.remoteJid) {
        await this.ensureLidMappingFromBaileys(raw.key.remoteJid);
      }

      // Upsert contact pushName for message sender (supports 1-on-1 chats and group participants)
      const isGroupChat = raw.key?.remoteJid?.endsWith("@g.us");
      const participantJid = extractParticipant(raw);
      const rawSenderJid = isGroupChat
        ? participantJid
        : (raw.key?.participant || raw.key?.remoteJid);
      if (
        raw.pushName &&
        rawSenderJid &&
        !rawSenderJid.endsWith("@g.us") &&
        rawSenderJid !== "status@broadcast"
      ) {
        const canonicalSenderJid = store.resolveCanonicalChatId(rawSenderJid);
        await store.upsertContact({
          id: canonicalSenderJid,
          pushName: raw.pushName.trim(),
        });
      }

      // ─── Reactions: don't store as messages, don't update chat ───
      if (isReaction) {
        logger.info(
          { chatId: raw.key?.remoteJid, from: raw.pushName },
          "Reaction received (ignored from chat)"
        );
        continue;
      }

      // ─── Status revokes: statuses are permanent, ignore contact deletions ───
      if (isStatusBroadcast && this.isRevokeMessage(raw)) {
        logger.info(
          { from: raw.pushName },
          "Status revoke ignored (statuses are kept until manually deleted)"
        );
        continue;
      }

      const message = transformMessage(raw);
      if (!message) continue;

      // Canonicalize chatId & senderId so LID/PN never split messages across duplicate chats
      if (!isStatusBroadcast && !isNewsletter) {
        message.chatId = store.resolveCanonicalChatId(message.chatId);
      }
      if (!message.fromMe && !isGroupChat && !isStatusBroadcast && !isNewsletter) {
        message.senderId = store.resolveCanonicalSenderId(message.senderId);
      }

      // Resolve mention display names server-side (supports LID & PN mentions)
      const mentions = store.resolveMentionsInText(
        message.text || message.media?.caption,
        extractMentionedJids(raw)
      );
      if (mentions) {
        message.mentions = mentions;
      }

      // ─── Status broadcasts: store message but don't update chat list ───
      if (isStatusBroadcast) {
        logger.info(
          { from: raw.pushName, type: message.type },
          "Status broadcast received (excluded from chat list)"
        );
        this.persistStatus(raw, message);
        if (!message.fromMe) {
        this.clearTypingState(message.chatId, message.senderId);
      }

      if (type === "notify") {
          this.emit("message:received", { message });
        }
        continue;
      }

      // ─── Newsletters/Channels: store message and update channel entry only (excluded from regular chats) ───
      if (isNewsletter) {
        logger.info(
          { channelId: raw.key?.remoteJid, type: message.type },
          "Newsletter message received (excluded from chat list)"
        );
        await store.addMessage(message);
        await store.updateChatLastMessage(message.chatId, message, type === "notify");
        if (!message.fromMe) {
        this.clearTypingState(message.chatId, message.senderId);
      }

      if (type === "notify") {
          this.emit("message:received", { message });
          const channelChat = store.getChat(message.chatId);
          if (channelChat) {
            this.emit("chat:updated", { chat: channelChat });
          }
        }
        continue;
      }

      // ─── Regular chat messages ───
      // Offline catch-up messages arrive from Baileys with type === "append".
      // Check DB existence so caught-up incoming messages update unread counts and UI
      // without double-counting replays or spamming desktop notifications.
      const isOfflineAppend = type === "append" && !message.fromMe;
      const existingBeforeAdd = isOfflineAppend
        ? await store.getMessage(message.chatId, message.id)
        : undefined;
      const isNewOfflineIncoming = isOfflineAppend && !existingBeforeAdd;

      await store.addMessage(message);
      await store.updateChatLastMessage(
        message.chatId,
        message,
        type === "notify" || isNewOfflineIncoming
      );

      // Preemptively cache sticker media so it survives restarts
      if (message.type === "sticker") {
        this.downloadMedia(message.id).catch((err) => {
          logger.warn({ err, messageId: message.id }, "Failed to pre-cache sticker media");
        });
      }

      if (!message.fromMe) {
        this.clearTypingState(message.chatId, message.senderId);
      }

      if (type === "notify") {
        this.emit("message:received", { message });
        const chat = store.getChat(message.chatId);
        if (chat) {
          this.emit("chat:updated", { chat });
        }
      } else if (isNewOfflineIncoming) {
        const chat = store.getChat(message.chatId);
        if (chat) {
          this.emit("chat:updated", { chat });
        }
        this.scheduleOfflineSyncRefresh(1);
      }
    }
  }

  private async handleMessagesUpdate(
    updates: BaileysEventMap["messages.update"]
  ): Promise<void> {
    for (const update of updates) {
      if (!update.key?.id || !update.key?.remoteJid) continue;

      const jidPairs = extractJidPairsFromKey(update.key);
      for (const pair of jidPairs) {
        await store.registerLidPnAndMerge(pair.lid, pair.pn);
      }
      await this.ensureLidMappingFromBaileys(update.key.remoteJid);

      const chatId = store.resolveCanonicalChatId(normalizeJid(update.key.remoteJid));
      const messageId = update.key.id;

      if (update.update?.status) {
        const status = mapMessageStatus(update.update.status);
        await store.updateMessageStatus(chatId, messageId, status);
        this.emit("message:updated", { messageId, chatId, status });
      }

      // Handle re-decrypted or updated message payload
      if (update.update?.message) {
        let existingRaw = this.rawMessages.get(messageId);
        if (existingRaw) {
          existingRaw = {
            ...existingRaw,
            message: update.update.message,
          };
          this.rawMessages.set(messageId, existingRaw);
        } else {
          existingRaw = {
            key: update.key,
            message: update.update.message,
            messageTimestamp: Math.floor(Date.now() / 1000),
          } as WAMessage;
          this.rawMessages.set(messageId, existingRaw);
        }

        const transformed = transformMessage(existingRaw);
        if (transformed) {
          transformed.chatId = chatId;
          if (!transformed.fromMe && !chatId.endsWith("@g.us") && chatId !== "status@broadcast") {
            transformed.senderId = store.resolveCanonicalSenderId(transformed.senderId);
          }

          const existingDbMsg = await store.getMessage(chatId, messageId);
          await store.addMessage(transformed);
          await store.updateChatLastMessage(chatId, transformed, false);

          if (!existingDbMsg) {
            this.emit("message:received", { message: transformed });
          } else {
            this.emit("message:updated", {
              messageId,
              chatId,
              status: transformed.status,
              text: transformed.text,
              media: transformed.media,
            });
          }
          const chat = store.getChat(chatId);
          if (chat) {
            this.emit("chat:updated", { chat });
          }
        }
      }
    }
  }

  private async handleChatsUpsert(
    rawChats: BaileysEventMap["chats.upsert"]
  ): Promise<void> {
    for (const raw of rawChats) {
      if (!raw.id) continue;
      const rawChatId = normalizeJid(raw.id);
      // Skip status broadcast and broadcast lists — not regular chats
      if (rawChatId === "status@broadcast" || rawChatId.endsWith("@broadcast")) continue;

      const rawAny = raw as Record<string, unknown>;
      if (typeof rawAny.pnJid === "string") {
        await store.registerLidPnAndMerge(rawChatId, rawAny.pnJid);
      }
      if (typeof rawAny.lidJid === "string") {
        await store.registerLidPnAndMerge(rawAny.lidJid, rawChatId);
      }
      await this.ensureLidMappingFromBaileys(rawChatId);

      const chatId = store.resolveCanonicalChatId(rawChatId);
      const chatName =
        raw.name ||
        (typeof rawAny.displayName === "string" ? rawAny.displayName : undefined) ||
        store.getContactName(chatId) ||
        chatId.split("@")[0];

      const chat: Chat = {
        id: chatId,
        name: chatName,
        lastMessage: "",
        lastMessageTimestamp: toNumericTimestamp(raw.conversationTimestamp) || 0,
        unreadCount: raw.unreadCount || 0,
        isGroup: chatId.endsWith("@g.us"),
        isArchived: parseArchivedFlag(raw.archived),
        isPinned: parsePinnedFlag(raw.pinned),
        isMuted: parseMutedFlag(rawAny),
      };
      await store.upsertChat(chat);
      const savedChat = store.getChat(chatId) || chat;
      this.emit("chat:updated", { chat: savedChat });

      // Opportunistically fetch low-res profile picture in background
      if (!savedChat.profilePicUrl) {
        this.getProfilePictureUrl(chatId).then((url) => {
          if (url) {
            const refreshed = store.getChat(chatId);
            if (refreshed) this.emit("chat:updated", { chat: refreshed });
          }
        }).catch(() => {});
      }
    }
  }

  private async handleChatsUpdate(
    updates: BaileysEventMap["chats.update"]
  ): Promise<void> {
    for (const update of updates) {
      if (!update.id) continue;
      const rawChatId = normalizeJid(update.id);
      // Skip status broadcast and broadcast lists — not regular chats
      if (rawChatId === "status@broadcast" || rawChatId.endsWith("@broadcast")) continue;

      const rawAny = update as Record<string, unknown>;
      if (typeof rawAny.pnJid === "string") {
        await store.registerLidPnAndMerge(rawChatId, rawAny.pnJid);
      }
      if (typeof rawAny.lidJid === "string") {
        await store.registerLidPnAndMerge(rawAny.lidJid, rawChatId);
      }
      await this.ensureLidMappingFromBaileys(rawChatId);

      const chatId = store.resolveCanonicalChatId(rawChatId);
      const parsedArchived = parseArchivedFlag(update.archived);
      const parsedPinned = parsePinnedFlag(update.pinned);
      const parsedMuted = parseMutedFlag(rawAny);

      if (this.snapshotTrack) {
        if (parsedPinned === true) {
          this.snapshotTrack.pinnedIds.add(chatId);
        }
        if (parsedMuted === true) {
          this.snapshotTrack.mutedIds.add(chatId);
        }
      }

      const existing = store.getChat(chatId);
      if (existing) {
        if (update.name) existing.name = update.name;
        else if (typeof rawAny.displayName === "string") existing.name = rawAny.displayName;
        if (update.unreadCount !== undefined && update.unreadCount !== null) {
          existing.unreadCount = update.unreadCount;
        }
        const convTs = toNumericTimestamp(update.conversationTimestamp);
        if (convTs && convTs > 0) {
          existing.lastMessageTimestamp = Math.max(
            existing.lastMessageTimestamp || 0,
            convTs
          );
        }
        if (parsedArchived !== undefined) {
          existing.isArchived = parsedArchived;
        }
        if (parsedPinned !== undefined) {
          existing.isPinned = parsedPinned;
        }
        if (parsedMuted !== undefined) {
          existing.isMuted = parsedMuted;
        }
        await store.upsertChat(existing);
        this.emit("chat:updated", { chat: store.getChat(chatId) || existing });
      } else if (
        parsedPinned !== undefined ||
        parsedMuted !== undefined ||
        parsedArchived !== undefined
      ) {
        const chatName =
          update.name ||
          (typeof rawAny.displayName === "string" ? rawAny.displayName : undefined) ||
          store.resolveChatName(chatId);
        const createdChat: Chat = {
          id: chatId,
          name: chatName,
          lastMessage: "",
          lastMessageTimestamp: toNumericTimestamp(update.conversationTimestamp) || 0,
          unreadCount: update.unreadCount ?? 0,
          isGroup: chatId.endsWith("@g.us"),
          isArchived: parsedArchived,
          isPinned: parsedPinned,
          isMuted: parsedMuted,
        };
        await store.upsertChat(createdChat);
        this.emit("chat:updated", { chat: store.getChat(chatId) || createdChat });
      }
    }
  }

  private async extractAndRegisterContactMapping(raw: {
    id?: string;
    lid?: string;
    phoneNumber?: string;
    jid?: string;
  }): Promise<void> {
    const pnCandidate = raw.phoneNumber || raw.jid;
    const lidCandidate = raw.lid;

    if (lidCandidate && pnCandidate) {
      await store.registerLidPnAndMerge(lidCandidate, pnCandidate);
    } else if (raw.id?.endsWith("@lid") && pnCandidate) {
      await store.registerLidPnAndMerge(raw.id, pnCandidate);
    } else if (raw.id?.endsWith("@s.whatsapp.net") && lidCandidate) {
      await store.registerLidPnAndMerge(lidCandidate, raw.id);
    }
  }

  private async handleContactsUpsert(
    contacts: BaileysEventMap["contacts.upsert"]
  ): Promise<void> {
    for (const raw of contacts) {
      if (!raw.id) continue;
      const contactId = normalizeJid(raw.id);
      const rawAny = raw as unknown as Record<string, unknown>;
      const pnCandidate =
        raw.phoneNumber || (typeof rawAny.jid === "string" ? rawAny.jid : undefined);
      const lidCandidate = raw.lid;

      await this.extractAndRegisterContactMapping({
        id: contactId,
        lid: lidCandidate,
        phoneNumber: pnCandidate,
      });

      const canonicalId = store.resolveCanonicalChatId(contactId);
      await store.upsertContact({
        id: canonicalId,
        name: raw.name?.trim() || undefined,
        pushName: raw.notify?.trim() || undefined,
        verifiedName: raw.verifiedName?.trim() || undefined,
        lid: lidCandidate ? normalizeJid(lidCandidate) : undefined,
        phone: pnCandidate ? normalizeJid(pnCandidate) : undefined,
      });

      // Update chat name if we now know the contact name
      const chat = store.getChat(canonicalId);
      if (chat) {
        this.emit("chat:updated", { chat });
      }
    }
  }

  private async handleContactsUpdate(
    updates: BaileysEventMap["contacts.update"]
  ): Promise<void> {
    for (const update of updates) {
      if (!update.id) continue;
      const contactId = normalizeJid(update.id);
      const rawAny = update as unknown as Record<string, unknown>;
      const pnCandidate =
        update.phoneNumber || (typeof rawAny.jid === "string" ? rawAny.jid : undefined);
      const lidCandidate = update.lid;

      await this.extractAndRegisterContactMapping({
        id: contactId,
        lid: lidCandidate,
        phoneNumber: pnCandidate,
      });

      const canonicalId = store.resolveCanonicalChatId(contactId);
      await store.upsertContact({
        id: canonicalId,
        name: update.name?.trim() || undefined,
        pushName: update.notify?.trim() || undefined,
        verifiedName: update.verifiedName?.trim() || undefined,
        lid: lidCandidate ? normalizeJid(lidCandidate) : undefined,
        phone: pnCandidate ? normalizeJid(pnCandidate) : undefined,
      });

      const chat = store.getChat(canonicalId);
      if (chat) {
        this.emit("chat:updated", { chat });
      }
    }
  }

  private async handleHistorySync(
    data: BaileysEventMap["messaging-history.set"]
  ): Promise<void> {
    const {
      chats,
      contacts,
      messages: syncMessages,
      lidPnMappings,
      syncType,
      progress,
      isLatest,
    } = data;

    logger.info(
      {
        syncType,
        progress,
        isLatest,
        lidPnMappings: lidPnMappings?.length || 0,
        chats: chats?.length || 0,
        contacts: contacts?.length || 0,
        messages: syncMessages?.length || 0,
      },
      "Processing history sync batch"
    );

    // 0. Process Baileys v7 lidPnMappings FIRST so all subsequent chats & messages canonicalize cleanly
    if (lidPnMappings && lidPnMappings.length > 0) {
      for (const pair of lidPnMappings) {
        if (pair.lid && pair.pn) {
          await store.registerLidPnAndMerge(pair.lid, pair.pn);
        }
      }
    }

    // 1. Process contacts (including Baileys v7 phoneNumber & lid fields)
    if (contacts && contacts.length > 0) {
      for (const raw of contacts) {
        if (!raw.id) continue;
        const contactId = normalizeJid(raw.id);
        const rawAny = raw as unknown as Record<string, unknown>;
        const pnCandidate =
          raw.phoneNumber || (typeof rawAny.jid === "string" ? rawAny.jid : undefined);
        const lidCandidate = raw.lid;

        await this.extractAndRegisterContactMapping({
          id: contactId,
          lid: lidCandidate,
          phoneNumber: pnCandidate,
        });

        const canonicalId = store.resolveCanonicalChatId(contactId);
        await store.upsertContact({
          id: canonicalId,
          name: raw.name?.trim() || undefined,
          pushName: raw.notify?.trim() || undefined,
          verifiedName: raw.verifiedName?.trim() || undefined,
          lid: lidCandidate ? normalizeJid(lidCandidate) : undefined,
          phone: pnCandidate ? normalizeJid(pnCandidate) : undefined,
        });
      }
    }

    // 2. Process chats (register mappings & canonicalize IDs before upserting)
    const affectedChatIds = new Set<string>();
    if (chats && chats.length > 0) {
      for (const raw of chats) {
        if (!raw.id) continue;
        const rawChatId = normalizeJid(raw.id);
        if (rawChatId === STATUS_BROADCAST_JID || rawChatId.endsWith("@broadcast")) continue;

        const rawAny = raw as unknown as Record<string, unknown>;
        if (typeof rawAny.pnJid === "string") {
          await store.registerLidPnAndMerge(rawChatId, rawAny.pnJid);
        }
        if (typeof rawAny.lidJid === "string") {
          await store.registerLidPnAndMerge(rawAny.lidJid, rawChatId);
        }
        await this.ensureLidMappingFromBaileys(rawChatId);

        const chatId = store.resolveCanonicalChatId(rawChatId);
        affectedChatIds.add(chatId);
        const contactName = store.getContactName(chatId);
        const chatName =
          raw.name ||
          (typeof rawAny.displayName === "string" ? rawAny.displayName : undefined) ||
          contactName ||
          chatId.split("@")[0];

        await store.upsertChat({
          id: chatId,
          name: chatName,
          lastMessage: "",
          lastMessageTimestamp: toNumericTimestamp(raw.conversationTimestamp) || 0,
          unreadCount: raw.unreadCount || 0,
          isGroup: chatId.endsWith("@g.us"),
          isArchived: parseArchivedFlag(raw.archived),
          isPinned: parsePinnedFlag(raw.pinned),
          isMuted: parseMutedFlag(rawAny),
        });
        // Opportunistically queue low-res avatar fetch in background
        this.getProfilePictureUrl(chatId).catch(() => {});
      }
    }

    // 3. Process messages (extract LID/PN pairs from keys & canonicalize before persisting)
    let processedMessages = 0;
    if (syncMessages && syncMessages.length > 0) {
      for (const raw of syncMessages) {
        if (raw.key?.id && raw.message) {
          this.rawMessages.set(raw.key.id, raw);
        }
        const isStatusBroadcast = raw.key?.remoteJid === STATUS_BROADCAST_JID;
        const isNewsletter = raw.key?.remoteJid?.endsWith("@newsletter") ?? false;
        if (isStatusBroadcast && this.isRevokeMessage(raw)) continue;

        const jidPairs = extractJidPairsFromMessage(raw);
        for (const pair of jidPairs) {
          await store.registerLidPnAndMerge(pair.lid, pair.pn);
        }
        if (!isStatusBroadcast && !isNewsletter && raw.key?.remoteJid) {
          await this.ensureLidMappingFromBaileys(raw.key.remoteJid);
        }

        const message = transformMessage(raw);
        if (!message) continue;

        if (!isStatusBroadcast && !isNewsletter) {
          message.chatId = store.resolveCanonicalChatId(message.chatId);
          if (!message.fromMe && !message.chatId.endsWith("@g.us")) {
            message.senderId = store.resolveCanonicalSenderId(message.senderId);
          }
        }

        if (isStatusBroadcast) {
          this.persistStatus(raw, message);
          continue;
        }

        await store.addMessage(message);
        if (!isNewsletter) {
          affectedChatIds.add(message.chatId);
          // For history sync, isNewIncoming is false (does not increment unreadCount)
          await store.updateChatLastMessage(message.chatId, message, false);
        }
        processedMessages++;
      }
    }

    // 4. Deduplicate any newly mapped LID/PN chats, synchronize chat names from contacts,
    // and reconcile lastMessage previews against the actual latest stored messages
    await store.deduplicateMappedChats();
    await store.syncChatNamesFromContacts();
    await store.syncAllChatLastMessagesFromDb(Array.from(affectedChatIds));

    logger.info(
      {
        lidPnMappingsProcessed: lidPnMappings?.length || 0,
        chatsProcessed: chats?.length || 0,
        contactsProcessed: contacts?.length || 0,
        messagesProcessed: processedMessages,
        syncType,
      },
      "History sync batch persisted successfully"
    );

    // Emit history:synced event after successful database persistence
    this.emit("history:synced", {
      count: processedMessages,
      syncType: syncType ? String(syncType) : undefined,
    });
  }

  private handlePresenceUpdate(
    presence: BaileysEventMap["presence.update"]
  ): void {
    const chatId = store.resolveCanonicalChatId(normalizeJid(presence.id));
    if (
      !chatId ||
      chatId === STATUS_BROADCAST_JID ||
      chatId.endsWith("@broadcast") ||
      chatId.endsWith("@newsletter")
    ) {
      return;
    }

    const presences = presence.presences;

    for (const [participantJid, presenceData] of Object.entries(presences)) {
      const senderId = store.resolveCanonicalSenderId(normalizeJid(participantJid));
      const senderName = store.getContactName(senderId) || senderId.split("@")[0];
      const isTyping =
        presenceData.lastKnownPresence === "composing" ||
        presenceData.lastKnownPresence === "recording";

      const timerKey = `${chatId}::${senderId}`;
      const existingTimer = this.typingTimers.get(timerKey);
      if (existingTimer) {
        clearTimeout(existingTimer);
        this.typingTimers.delete(timerKey);
      }

      if (isTyping) {
        const timeout = setTimeout(() => {
          this.typingTimers.delete(timerKey);
          this.emit("typing:updated", {
            chatId,
            senderId,
            senderName,
            isTyping: false,
          });
        }, TYPING_TIMEOUT_MS);
        this.typingTimers.set(timerKey, timeout);
      }

      this.emit("typing:updated", {
        chatId,
        senderId,
        senderName,
        isTyping,
      });
    }
  }

  /**
   * Detects "delete for everyone" revokes (protocol message or REVOKE stub).
   * Used to keep statuses permanent regardless of contact deletion.
   */
  private isRevokeMessage(raw: WAMessage): boolean {
    const REVOKE_PROTOCOL_TYPE = 0;
    const REVOKE_STUB_TYPE = 1;
    const content = unwrapMessage(raw.message);
    if (content?.protocolMessage?.type === REVOKE_PROTOCOL_TYPE) return true;
    return !raw.message && raw.messageStubType === REVOKE_STUB_TYPE;
  }

  /**
   * Persists a status permanently: saves the message and eagerly downloads
   * its media into the database, because WhatsApp media URLs expire after
   * ~24h and raw messages only live in memory.
   * Includes retry mechanism for media that may be pending decryption.
   */
  private persistStatus(raw: WAMessage, message: Message): void {
    store.addMessage(message).catch((err) => {
      logger.error({ err, messageId: message.id }, "Failed to persist status");
    });

    if (!message.media) return;

    // Retry downloading media up to 3 times (immediate, 3s, 10s)
    const tryDownload = async (attempt: number) => {
      try {
        const result = await this.downloadMedia(message.id);
        if (result) {
          logger.info({ messageId: message.id, attempt }, "Successfully persisted status media");
          return;
        }

        if (attempt < 3) {
          const delay = attempt === 1 ? 3000 : 10000;
          setTimeout(() => {
            tryDownload(attempt + 1);
          }, delay);
        } else {
          logger.warn(
            { messageId: message.id, hasRaw: !!raw.message },
            "Status media could not be persisted after multiple attempts"
          );
        }
      } catch (err) {
        logger.error({ err, messageId: message.id, attempt }, "Failed to persist status media");
      }
    };

    tryDownload(1);
  }

  private clearAuthState(): void {
    this.hasActiveSession = false;
    try {
      if (fs.existsSync(AUTH_DIR)) {
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        fs.mkdirSync(AUTH_DIR, { recursive: true });
        logger.info("Cleared auth directory");
      }
    } catch (err) {
      logger.error(err, "Failed to clear auth directory");
    }
  }

  private updateState(
    state: WhatsAppConnectionState,
    qrCode?: string,
    error?: string,
    pairingCode?: string
  ): void {
    this.connectionState = state;
    if (state !== "qr") {
      this.currentQrCode = null;
    }
    if (state !== "pairing") {
      this.currentPairingCode = null;
    }
    const update: ConnectionUpdate = { state, qrCode, error, pairingCode };
    this.emit("whatsapp:connection", update);
    logger.info({ state }, "WhatsApp connection state changed");
  }
}

// Singleton instance
// Attach to globalThis for Next.js bundler compatibility
const globalForWhatsApp = globalThis as unknown as {
  __whatsappService?: WhatsAppService;
};

export const whatsappService =
  globalForWhatsApp.__whatsappService ?? new WhatsAppService();

if (!globalForWhatsApp.__whatsappService) {
  globalForWhatsApp.__whatsappService = whatsappService;
}
