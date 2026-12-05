import fs from "fs";
import path from "path";
import { prisma } from "@/server/db/client";
import type { Chat, Message, Contact, MessageStatus, MessageType, QuotedMessage, SearchMessageResult } from "@/types";
import { createLogger } from "@/server/lib/logger";
import { resolveContactDisplayName, formatPhoneNumber } from "@/server/lib/contact-resolver";
import { normalizeJid } from "@/server/lib/message-transformer";

const logger = createLogger("store");
const CIPHERTEXT_PLACEHOLDER = "Waiting for this message. This may take a while.";

export interface ChatMergedEvent {
  removedChatId: string;
  targetChat: Chat;
}

/**
 * PostgreSQL-backed Store for chats, messages, contacts, and media.
 * Maintains an in-memory cache of chats and contacts for sub-millisecond lookups
 * while persisting all operations transactionally to PostgreSQL.
 */
class Store {
  private chats: Map<string, Chat> = new Map();
  private contacts: Map<string, Contact> = new Map();
  private lidToPn: Map<string, string> = new Map();
  private pnToLid: Map<string, string> = new Map();
  private mergingLids: Map<string, Promise<boolean>> = new Map();
  private chatMergedListeners: Set<(event: ChatMergedEvent) => void> = new Set();
  private pendingMappingSave: NodeJS.Timeout | null = null;
  private userJid?: string;
  private userLid?: string;
  private isInitialized = false;

  constructor() {
    this.init().catch((err) => {
      logger.error(err, "Failed to initialize store from database");
    });
  }

  /**
   * Loads initial state (chats, contacts, and LID mappings) from PostgreSQL into memory cache.
   */
  async init(): Promise<void> {
    try {
      const dbChats = await prisma.chat.findMany();
      for (const c of dbChats) {
        this.chats.set(c.id, {
          id: c.id,
          name: c.name,
          lastMessage: c.lastMessage || "",
          lastMessageTimestamp: Number(c.lastMessageTimestamp),
          unreadCount: c.unreadCount,
          isGroup: c.isGroup,
          isArchived: c.isArchived,
          isMuted: c.isMuted,
          isPinned: c.isPinned,
          profilePicUrl: c.profilePicUrl || undefined,
        });
      }

      const dbContacts = await prisma.contact.findMany();
      for (const c of dbContacts) {
        this.contacts.set(c.id, {
          id: c.id,
          name: c.name || undefined,
          pushName: c.pushName || undefined,
          verifiedName: c.verifiedName || undefined,
          profilePicUrl: c.profilePicUrl || undefined,
        });
      }

      // Load persistent LID <-> PN mappings from settings table
      try {
        const mappingSetting = await prisma.setting.findUnique({
          where: { key: "lid_pn_mappings" },
        });
        if (mappingSetting?.value && typeof mappingSetting.value === "object") {
          for (const [lid, pn] of Object.entries(mappingSetting.value as Record<string, string>)) {
            if (typeof lid === "string" && typeof pn === "string") {
              const normLid = normalizeJid(lid.trim());
              const normPn = normalizeJid(pn.trim());
              if (normLid.endsWith("@lid") && normPn.endsWith("@s.whatsapp.net")) {
                this.lidToPn.set(normLid, normPn);
                this.pnToLid.set(normPn, normLid);
              }
            }
          }
        }
      } catch (mappingErr) {
        logger.warn({ mappingErr }, "Could not load lid_pn_mappings from settings");
      }

      // Try to load user credentials from disk to resolve "me" / self JID immediately
      try {
        const credsPath = path.join(process.cwd(), "data", "whatsapp", "auth", "creds.json");
        if (fs.existsSync(credsPath)) {
          const creds = JSON.parse(fs.readFileSync(credsPath, "utf-8"));
          if (creds?.me) {
            this.setUserJid(creds.me.id, creds.me.lid);
          }
        }
      } catch {
        // ignore
      }

      this.isInitialized = true;
      logger.info(
        { chats: this.chats.size, contacts: this.contacts.size, lidMappings: this.lidToPn.size },
        "Loaded store from PostgreSQL"
      );

      // Heal any duplicate @lid / @s.whatsapp.net chats already in the database
      const merged = await this.deduplicateMappedChats();
      if (merged > 0) {
        logger.info({ merged }, "Deduplicated mapped LID/PN chats during store init");
      }

      // Repair any stale chat lastMessage previews so the sidebar always reflects the latest message
      const repairedPreviews = await this.syncAllChatLastMessagesFromDb();
      if (repairedPreviews > 0) {
        logger.info({ repairedPreviews }, "Synchronized stale chat lastMessage previews during store init");
      }
    } catch (err) {
      logger.error(err, "Error loading store from PostgreSQL");
    }
  }

  // ─── Chat Merge Subscription & Canonical JID Resolution ───

  onChatMerged(listener: (event: ChatMergedEvent) => void): () => void {
    this.chatMergedListeners.add(listener);
    return () => {
      this.chatMergedListeners.delete(listener);
    };
  }

  private emitChatMerged(event: ChatMergedEvent): void {
    for (const listener of this.chatMergedListeners) {
      try {
        listener(event);
      } catch (err) {
        logger.error({ err }, "Error in chatMerged listener");
      }
    }
  }

  /**
   * Resolves a chat JID to its canonical ID.
   * For 1-on-1 chats, Phone Number JID (@s.whatsapp.net) is canonical whenever a LID->PN mapping exists.
   * Groups, newsletters, broadcasts, and unmapped LIDs remain unchanged.
   */
  resolveCanonicalChatId(jid: string): string {
    if (!jid) return "";
    const normalized = normalizeJid(jid);
    if (
      normalized === "status@broadcast" ||
      normalized.endsWith("@g.us") ||
      normalized.endsWith("@newsletter") ||
      normalized.endsWith("@broadcast")
    ) {
      return normalized;
    }
    if (normalized.endsWith("@lid")) {
      return this.lidToPn.get(normalized) || normalized;
    }
    return normalized;
  }

  /**
   * Resolves a message sender JID to its canonical PN JID if known.
   */
  resolveCanonicalSenderId(senderId: string): string {
    if (!senderId || senderId === "me" || senderId === "unknown" || senderId.endsWith("@g.us")) {
      return senderId;
    }
    return this.resolveCanonicalChatId(senderId);
  }

  // ─── LID <-> PN Mapping ───────────────────────────────────

  private normalizeLidPnPair(rawLid: string, rawPn: string): { lid: string; pn: string } | null {
    if (!rawLid || !rawPn) return null;
    let lid = normalizeJid(rawLid.trim());
    let pn = normalizeJid(rawPn.trim());
    if (lid.endsWith("@s.whatsapp.net") && pn.endsWith("@lid")) {
      const tmp = lid;
      lid = pn;
      pn = tmp;
    }
    if (!lid.endsWith("@lid") || !pn.endsWith("@s.whatsapp.net")) {
      return null;
    }
    return { lid, pn };
  }

  private scheduleLidMappingSave(): void {
    if (this.pendingMappingSave) {
      clearTimeout(this.pendingMappingSave);
    }
    this.pendingMappingSave = setTimeout(async () => {
      this.pendingMappingSave = null;
      try {
        const obj: Record<string, string> = {};
        for (const [l, p] of this.lidToPn) {
          obj[l] = p;
        }
        await prisma.setting.upsert({
          where: { key: "lid_pn_mappings" },
          create: { key: "lid_pn_mappings", value: obj },
          update: { value: obj },
        });
        logger.info({ mappedCount: this.lidToPn.size }, "Persisted LID-to-PN mappings to DB");
      } catch (err) {
        logger.error({ err }, "Failed to persist LID-to-PN mappings");
      }
    }, 1000);
    // Allow process/tests to exit without waiting for debounced persistence timer
    this.pendingMappingSave.unref?.();
  }

  registerLidPn(rawLid: string, rawPn: string): boolean {
    const pair = this.normalizeLidPnPair(rawLid, rawPn);
    if (!pair) return false;
    const { lid, pn } = pair;

    const alreadyMapped = this.lidToPn.get(lid) === pn && this.pnToLid.get(pn) === lid;
    if (!alreadyMapped) {
      this.lidToPn.set(lid, pn);
      this.pnToLid.set(pn, lid);
      this.scheduleLidMappingSave();
    }

    // If a duplicate @lid chat exists in memory, trigger async merge into canonical PN chat
    if (this.chats.has(lid)) {
      this.mergeLidChatIntoPn(lid, pn).catch((err) => {
        logger.error({ err, lid, pn }, "Failed to auto-merge LID chat into PN chat");
      });
    }

    return !alreadyMapped;
  }

  /**
   * Registers a LID <-> PN mapping and awaits merging any existing @lid chat
   * into the canonical @s.whatsapp.net chat before returning.
   */
  async registerLidPnAndMerge(rawLid: string, rawPn: string): Promise<boolean> {
    const pair = this.normalizeLidPnPair(rawLid, rawPn);
    if (!pair) return false;
    const { lid, pn } = pair;

    const alreadyMapped = this.lidToPn.get(lid) === pn && this.pnToLid.get(pn) === lid;
    if (!alreadyMapped) {
      this.lidToPn.set(lid, pn);
      this.pnToLid.set(pn, lid);
      this.scheduleLidMappingSave();
    }

    if (this.chats.has(lid) || this.isInitialized) {
      await this.mergeLidChatIntoPn(lid, pn);
    }

    return !alreadyMapped;
  }

  /**
   * Atomically merges a @lid chat (and all of its messages) into its canonical @s.whatsapp.net chat.
   * Prevents duplicate chats when WhatsApp alternates between LID and PN JIDs across sessions/syncs.
   */
  async mergeLidChatIntoPn(rawLid: string, rawPn: string): Promise<boolean> {
    const pair = this.normalizeLidPnPair(rawLid, rawPn);
    if (!pair) return false;
    const { lid, pn } = pair;

    const existingMerge = this.mergingLids.get(lid);
    if (existingMerge) {
      return existingMerge;
    }

    const mergePromise = this.performMergeLidChatIntoPn(lid, pn).finally(() => {
      this.mergingLids.delete(lid);
    });
    this.mergingLids.set(lid, mergePromise);
    return mergePromise;
  }

  private isValidPreview(text: string | null | undefined): text is string {
    return Boolean(
      text &&
      text.trim().length > 0 &&
      !text.startsWith("[Event:") &&
      text !== "Unsupported message" &&
      text !== "[unknown]"
    );
  }

  private mergeChatMetadata(lidChat: Chat, pnChat: Chat | undefined, pn: string): Chat {
    const lidTs = lidChat.lastMessageTimestamp || 0;
    const pnTs = pnChat?.lastMessageTimestamp || 0;
    const lidIsNewer = lidTs >= pnTs;

    const preferredLastMessage = lidIsNewer
      ? (this.isValidPreview(lidChat.lastMessage)
          ? lidChat.lastMessage
          : this.isValidPreview(pnChat?.lastMessage)
          ? pnChat!.lastMessage
          : "")
      : (this.isValidPreview(pnChat?.lastMessage)
          ? pnChat!.lastMessage
          : this.isValidPreview(lidChat.lastMessage)
          ? lidChat.lastMessage
          : "");

    const mergedTimestamp = Math.max(lidTs, pnTs);
    const preferredName = this.resolveChatName(pn, pnChat?.name || lidChat.name);

    return {
      id: pn,
      name: preferredName,
      lastMessage: preferredLastMessage,
      lastMessageTimestamp: mergedTimestamp,
      unreadCount: Math.max(pnChat?.unreadCount || 0, lidChat.unreadCount || 0),
      isGroup: false,
      isArchived: lidIsNewer ? Boolean(lidChat.isArchived) : Boolean(pnChat?.isArchived),
      isMuted: Boolean(pnChat?.isMuted || lidChat.isMuted),
      isPinned: Boolean(pnChat?.isPinned || lidChat.isPinned),
      profilePicUrl: pnChat?.profilePicUrl || lidChat.profilePicUrl,
    };
  }

  private async performMergeLidChatIntoPn(lid: string, pn: string): Promise<boolean> {
    const memLidChat = this.chats.get(lid);
    const memPnChat = this.chats.get(pn);

    // Fast path when store is not connected to PostgreSQL (e.g. unit tests)
    if (!this.isInitialized) {
      if (!memLidChat) return false;
      const merged = this.mergeChatMetadata(memLidChat, memPnChat, pn);
      this.chats.delete(lid);
      this.chats.set(pn, merged);
      this.emitChatMerged({ removedChatId: lid, targetChat: merged });
      return true;
    }

    try {
      const dbLidChat = await prisma.chat.findUnique({ where: { id: lid } });
      if (!dbLidChat) {
        if (memLidChat) {
          this.chats.delete(lid);
        }
        return false;
      }

      const dbPnChat = await prisma.chat.findUnique({ where: { id: pn } });

      const lidChatObj: Chat = {
        id: dbLidChat.id,
        name: dbLidChat.name,
        lastMessage: dbLidChat.lastMessage || "",
        lastMessageTimestamp: Number(dbLidChat.lastMessageTimestamp),
        unreadCount: dbLidChat.unreadCount,
        isGroup: dbLidChat.isGroup,
        isArchived: dbLidChat.isArchived,
        isMuted: dbLidChat.isMuted,
        isPinned: dbLidChat.isPinned,
        profilePicUrl: dbLidChat.profilePicUrl || undefined,
      };
      const pnChatObj: Chat | undefined = dbPnChat
        ? {
            id: dbPnChat.id,
            name: dbPnChat.name,
            lastMessage: dbPnChat.lastMessage || "",
            lastMessageTimestamp: Number(dbPnChat.lastMessageTimestamp),
            unreadCount: dbPnChat.unreadCount,
            isGroup: dbPnChat.isGroup,
            isArchived: dbPnChat.isArchived,
            isMuted: dbPnChat.isMuted,
            isPinned: dbPnChat.isPinned,
            profilePicUrl: dbPnChat.profilePicUrl || undefined,
          }
        : undefined;

      const merged = this.mergeChatMetadata(lidChatObj, pnChatObj, pn);

      let movedMessages = 0;
      await prisma.$transaction(async (tx) => {
        // Always recompute accurate lastMessage from the latest valid message across both chats
        // (preferring non-ciphertext messages over "Waiting for this message..." placeholders)
        const latestNonCiphertext = await tx.message.findFirst({
          where: {
            chatId: { in: [lid, pn] },
            type: { notIn: ["unknown", "reaction"] },
            NOT: { text: CIPHERTEXT_PLACEHOLDER },
          },
          orderBy: [{ timestamp: "desc" }, { createdAt: "desc" }],
        });
        const latestMsg =
          latestNonCiphertext ||
          (await tx.message.findFirst({
            where: {
              chatId: { in: [lid, pn] },
              type: { notIn: ["unknown", "reaction"] },
            },
            orderBy: [{ timestamp: "desc" }, { createdAt: "desc" }],
          }));
        if (latestMsg) {
          merged.lastMessage = latestMsg.text || `[${latestMsg.type}]`;
          merged.lastMessageTimestamp = Math.max(
            merged.lastMessageTimestamp,
            Number(latestMsg.timestamp)
          );
        }

        // 1. Ensure canonical PN chat exists with merged metadata
        await tx.chat.upsert({
          where: { id: pn },
          create: {
            id: pn,
            name: merged.name,
            lastMessage: merged.lastMessage || null,
            lastMessageTimestamp: BigInt(merged.lastMessageTimestamp || 0),
            unreadCount: merged.unreadCount,
            isGroup: false,
            isArchived: Boolean(merged.isArchived),
            isMuted: Boolean(merged.isMuted),
            isPinned: Boolean(merged.isPinned),
            profilePicUrl: merged.profilePicUrl || null,
          },
          update: {
            name: merged.name,
            lastMessage: merged.lastMessage || null,
            lastMessageTimestamp: BigInt(merged.lastMessageTimestamp || 0),
            unreadCount: merged.unreadCount,
            isArchived: Boolean(merged.isArchived),
            isMuted: Boolean(merged.isMuted),
            isPinned: Boolean(merged.isPinned),
            profilePicUrl: merged.profilePicUrl || null,
          },
        });

        // 2. Re-parent all messages from LID chat to canonical PN chat
        const moved = await tx.message.updateMany({
          where: { chatId: lid },
          data: { chatId: pn },
        });
        movedMessages = moved.count;

        // 3. Normalize 1-on-1 senderId from LID to PN inside the merged chat
        await tx.message.updateMany({
          where: { chatId: pn, senderId: lid },
          data: { senderId: pn },
        });

        // 4. Delete the duplicate LID chat row (safe now that all messages were moved)
        await tx.chat.delete({ where: { id: lid } });
      });

      this.chats.delete(lid);
      this.chats.set(pn, merged);
      this.emitChatMerged({ removedChatId: lid, targetChat: merged });

      logger.info(
        { removedChatId: lid, targetChatId: pn, movedMessages },
        "Merged duplicate LID chat into canonical PN chat"
      );
      return true;
    } catch (err) {
      logger.error({ err, lid, pn }, "Failed to merge LID chat into PN chat in database");
      return false;
    }
  }

  /**
   * Scans all known LID -> PN mappings and merges any existing @lid chats into canonical @s.whatsapp.net chats.
   */
  async deduplicateMappedChats(): Promise<number> {
    let mergedCount = 0;
    const entries = Array.from(this.lidToPn.entries());
    for (const [lid, pn] of entries) {
      if (this.chats.has(lid)) {
        const merged = await this.mergeLidChatIntoPn(lid, pn);
        if (merged) mergedCount++;
      }
    }
    return mergedCount;
  }

  getPnForLid(lid: string): string | undefined {
    return this.lidToPn.get(normalizeJid(lid));
  }

  getLidForPn(pn: string): string | undefined {
    return this.pnToLid.get(normalizeJid(pn));
  }

  getAllLidMappings(): Record<string, string> {
    return Object.fromEntries(this.lidToPn);
  }

  /**
   * Resolves a chat display name following:
   * 1. Address book contact name
   * 2. Mapped phone contact name (for LID chats)
   * 3. Push name (direct or mapped)
   * 4. Verified business name
   * 5. Current non-JID chat name (e.g. Copilot, ChatGPT, etc.)
   * 6. Formatted phone number (for mapped LID or PN)
   * 7. Fallback identifier
   */
  resolveChatName(chatId: string, currentChatName?: string): string {
    if (chatId.endsWith("@g.us")) {
      return currentChatName || chatId.split("@")[0];
    }

    // 1. Direct contact name
    const direct = this.contacts.get(chatId);
    if (direct?.name && direct.name.trim().length > 0) {
      return direct.name.trim();
    }

    // 2. Mapped PN contact name (for @lid chats)
    const mappedPn = this.lidToPn.get(chatId);
    if (mappedPn) {
      const pnContact = this.contacts.get(mappedPn);
      if (pnContact?.name && pnContact.name.trim().length > 0) {
        return pnContact.name.trim();
      }
      if (pnContact?.pushName && pnContact.pushName.trim().length > 0) {
        return pnContact.pushName.trim();
      }
      if (pnContact?.verifiedName && pnContact.verifiedName.trim().length > 0) {
        return pnContact.verifiedName.trim();
      }
    }

    // 3. Direct contact push name or verified business name
    if (direct?.pushName && direct.pushName.trim().length > 0) {
      return direct.pushName.trim();
    }
    if (direct?.verifiedName && direct.verifiedName.trim().length > 0) {
      return direct.verifiedName.trim();
    }

    // 4. Current chat name if it's not raw identifier digits
    if (
      currentChatName &&
      currentChatName.trim().length > 0 &&
      currentChatName !== chatId &&
      currentChatName !== chatId.split("@")[0]
    ) {
      return currentChatName.trim();
    }

    // 5. Formatted phone number
    if (mappedPn) {
      return formatPhoneNumber(mappedPn);
    }
    if (chatId.endsWith("@s.whatsapp.net")) {
      return formatPhoneNumber(chatId);
    }

    // 6. Final fallback identifier
    return chatId.split("@")[0];
  }

  // ─── Identity & Quoted Sender Resolution ────────────────────

  setUserJid(jid?: string, lid?: string): void {
    if (jid) this.userJid = normalizeJid(jid);
    if (lid) this.userLid = normalizeJid(lid);
  }

  getUserJid(): string | undefined {
    return this.userJid;
  }

  getUserLid(): string | undefined {
    return this.userLid;
  }

  isSelf(jid: string): boolean {
    if (!jid) return false;
    if (jid === "me") return true;
    const normalized = normalizeJid(jid);
    if (normalized === "me") return true;
    if (this.userJid && (normalized === this.userJid || jid === this.userJid)) return true;
    if (this.userLid && (normalized === this.userLid || jid === this.userLid)) return true;
    return false;
  }

  /**
   * Resolves the human-readable display name for the quoted message sender.
   * Priority:
   * 1. Self ("me" or matching userJid/userLid) -> "You"
   * 2. Already resolved valid name (if passed and not raw JID)
   * 3. In 1-on-1 chats, if not self -> resolved name of other person (chatId)
   * 4. Address-book contact name (via direct JID or mapped PN)
   * 5. Push name / verified business name
   * 6. Formatted phone number
   * 7. JID fallback
   */
  resolveQuotedSenderName(sender: string, chatId?: string, explicitSenderName?: string): string {
    if (!sender) return "Unknown";

    // 1. If self
    if (this.isSelf(sender)) {
      return "You";
    }

    // 2. If valid explicit senderName is already provided and isn't raw JID digits
    if (
      explicitSenderName &&
      explicitSenderName.trim().length > 0 &&
      explicitSenderName !== sender &&
      explicitSenderName !== sender.split("@")[0]
    ) {
      return explicitSenderName.trim();
    }

    // 3. In a 1-on-1 chat, if sender isn't self, it's the other participant
    if (chatId && !chatId.endsWith("@g.us")) {
      const resolved = this.resolveChatName(chatId);
      if (resolved && resolved !== chatId && resolved !== chatId.split("@")[0]) {
        return resolved;
      }
    }

    // 4. Resolve sender directly via resolveChatName (contacts, mapped PN, pushName, formatted phone)
    const directResolved = this.resolveChatName(sender);
    if (directResolved) {
      return directResolved;
    }

    return sender.split("@")[0];
  }

  resolveMessageSenderName(senderId: string, pushName?: string): string {
    if (!senderId) return "Unknown";
    if (this.isSelf(senderId)) return "You";
    if (senderId.endsWith("@g.us") || senderId === "unknown") {
      return pushName || "Member";
    }
    return this.resolveChatName(senderId, pushName);
  }

  /**
   * Resolves a mention identifier (raw LID/PN digits or full JID) to a human-readable contact name.
   * Priority:
   * 1. Saved address book contact name (via mapped PN, direct PN, or direct LID)
   * 2. Profile pushName / verifiedName (direct LID, mapped PN, or direct PN)
   * 3. Non-digit chat name in store
   * 4. Self ("You") if matching userJid / userLid
   * 5. Formatted phone number if a PN JID is known
   */
  resolveMentionName(rawIdentifier: string): string | undefined {
    if (!rawIdentifier) return undefined;
    const cleaned = rawIdentifier.trim().replace(/^@/, "");
    if (!cleaned) return undefined;

    const normalized = cleaned.includes("@") ? normalizeJid(cleaned) : cleaned;
    const digits = normalized.split("@")[0].split(":")[0];
    if (!digits) return undefined;

    const lidCandidate = normalized.endsWith("@lid") ? normalized : `${digits}@lid`;
    const pnCandidate = normalized.endsWith("@s.whatsapp.net")
      ? normalized
      : `${digits}@s.whatsapp.net`;
    const mappedPn = this.lidToPn.get(lidCandidate);

    const isValidLabel = (label: string | undefined, jidToCompare: string): label is string => {
      if (!label) return false;
      const trimmed = label.trim();
      return (
        trimmed.length > 0 &&
        trimmed !== digits &&
        trimmed !== jidToCompare &&
        trimmed !== jidToCompare.split("@")[0]
      );
    };

    // 1. Address book name (mapped PN -> direct PN -> direct LID)
    const mappedPnContact = mappedPn ? this.contacts.get(mappedPn) : undefined;
    const directPnContact = this.contacts.get(pnCandidate);
    const directLidContact = this.contacts.get(lidCandidate);

    if (isValidLabel(mappedPnContact?.name, mappedPn || "")) return mappedPnContact!.name!.trim();
    if (isValidLabel(directPnContact?.name, pnCandidate)) return directPnContact!.name!.trim();
    if (isValidLabel(directLidContact?.name, lidCandidate)) return directLidContact!.name!.trim();

    // 2. Push name / verified business name (direct LID -> mapped PN -> direct PN)
    for (const [contact, jid] of [
      [directLidContact, lidCandidate],
      [mappedPnContact, mappedPn || ""],
      [directPnContact, pnCandidate],
    ] as const) {
      if (isValidLabel(contact?.pushName, jid)) return contact!.pushName!.trim();
      if (isValidLabel(contact?.verifiedName, jid)) return contact!.verifiedName!.trim();
    }

    // 3. Chat display name if stored
    for (const jid of [mappedPn, pnCandidate, lidCandidate]) {
      if (!jid) continue;
      const chat = this.chats.get(jid);
      if (chat && !chat.isGroup && isValidLabel(chat.name, jid)) {
        return chat.name.trim();
      }
    }

    // 4. Self check
    if (this.isSelf(lidCandidate) || this.isSelf(pnCandidate)) {
      return "You";
    }

    // 5. Formatted phone number if PN is known (either via LID->PN mapping or explicit @s.whatsapp.net)
    if (mappedPn) {
      return formatPhoneNumber(mappedPn);
    }
    if (normalized.endsWith("@s.whatsapp.net")) {
      return formatPhoneNumber(pnCandidate);
    }

    return undefined;
  }

  /**
   * Scans message text and optional mentionedJid list to produce a map of
   * raw mention tokens (e.g. "116836112826433" or "628123456789") -> resolved contact names.
   */
  resolveMentionsInText(
    text?: string | null,
    extraMentionedJids?: string[]
  ): Record<string, string> | undefined {
    const tokens = new Set<string>();

    if (text) {
      const mentionRegex = /(^|[^\w.%+-])@(\d{7,20})(?:@(?:s\.whatsapp\.net|lid))?\b/g;
      let match: RegExpExecArray | null;
      while ((match = mentionRegex.exec(text)) !== null) {
        if (match[2]) tokens.add(match[2]);
      }
    }

    if (extraMentionedJids && extraMentionedJids.length > 0) {
      for (const jid of extraMentionedJids) {
        const normalized = normalizeJid(jid);
        const digits = normalized.split("@")[0].split(":")[0];
        if (digits && /^\d{7,20}$/.test(digits)) {
          tokens.add(digits);
        }
      }
    }

    if (tokens.size === 0) return undefined;

    const resolved: Record<string, string> = {};
    for (const token of tokens) {
      // Also check full JID from extraMentionedJids if available
      const matchingFullJid = extraMentionedJids?.find(
        (j) => normalizeJid(j).split("@")[0] === token
      );
      const name =
        (matchingFullJid ? this.resolveMentionName(matchingFullJid) : undefined) ||
        this.resolveMentionName(token);
      if (name) {
        resolved[token] = name;
      }
    }

    return Object.keys(resolved).length > 0 ? resolved : undefined;
  }

  /**
   * Replaces @<digits> / @<jid> mention tokens in plain preview strings (such as
   * sidebar lastMessage or quoted message snippets) with @<Contact Name>.
   */
  replaceMentionsInText(text: string): string {
    if (!text || !text.includes("@")) return text;
    return text.replace(
      /(^|[^\w.%+-])@(\d{7,20})(?:@(?:s\.whatsapp\.net|lid))?\b/g,
      (fullMatch, prefix: string, digits: string) => {
        const resolved = this.resolveMentionName(digits);
        return resolved ? `${prefix}@${resolved}` : fullMatch;
      }
    );
  }

  private formatQuotedMessage(quoted: unknown, chatId: string): QuotedMessage | undefined {
    if (!quoted) return undefined;
    const q = quoted as QuotedMessage;
    return {
      ...q,
      senderName: this.resolveQuotedSenderName(q.sender, chatId, q.senderName),
      text: q.text ? this.replaceMentionsInText(q.text) : q.text,
    };
  }

  // ─── Chats ────────────────────────────────────────────────

  async upsertChat(chat: Chat): Promise<void> {
    const canonicalId = this.resolveCanonicalChatId(chat.id);
    const existing = this.chats.get(canonicalId);

    const incomingTs = chat.lastMessageTimestamp || 0;
    const existingTs = existing?.lastMessageTimestamp || 0;
    const mergedTs = Math.max(existingTs, incomingTs);

    // Preserve existing valid lastMessage preview instead of wiping it with "" during history sync / chats.upsert
    const incomingPreview = this.isValidPreview(chat.lastMessage) ? chat.lastMessage : undefined;
    const existingPreview = this.isValidPreview(existing?.lastMessage) ? existing!.lastMessage : undefined;
    const mergedLastMessage =
      incomingTs >= existingTs
        ? (incomingPreview ?? existingPreview ?? "")
        : (existingPreview ?? incomingPreview ?? "");

    const resolvedName = this.resolveChatName(
      canonicalId,
      chat.name && chat.name !== chat.id && chat.name !== chat.id.split("@")[0]
        ? chat.name
        : existing?.name
    );

    const mergedUnread =
      existing && incomingTs < existingTs && (chat.unreadCount || 0) === 0
        ? existing.unreadCount
        : (chat.unreadCount ?? existing?.unreadCount ?? 0);

    const updated: Chat = {
      id: canonicalId,
      name: resolvedName,
      lastMessage: mergedLastMessage,
      lastMessageTimestamp: mergedTs,
      unreadCount: mergedUnread,
      isGroup: Boolean(chat.isGroup || canonicalId.endsWith("@g.us")),
      isArchived: chat.isArchived !== undefined ? Boolean(chat.isArchived) : existing?.isArchived,
      isMuted: chat.isMuted !== undefined ? Boolean(chat.isMuted) : existing?.isMuted,
      isPinned: chat.isPinned !== undefined ? Boolean(chat.isPinned) : existing?.isPinned,
      profilePicUrl: chat.profilePicUrl || existing?.profilePicUrl,
    };
    this.chats.set(canonicalId, updated);

    try {
      await prisma.chat.upsert({
        where: { id: canonicalId },
        create: {
          id: canonicalId,
          name: updated.name,
          lastMessage: updated.lastMessage || null,
          lastMessageTimestamp: BigInt(updated.lastMessageTimestamp || 0),
          unreadCount: updated.unreadCount || 0,
          isGroup: Boolean(updated.isGroup),
          isArchived: Boolean(updated.isArchived),
          isMuted: Boolean(updated.isMuted),
          isPinned: Boolean(updated.isPinned),
          profilePicUrl: updated.profilePicUrl || null,
        },
        update: {
          name: updated.name,
          lastMessage: updated.lastMessage || null,
          lastMessageTimestamp: BigInt(updated.lastMessageTimestamp || 0),
          unreadCount: updated.unreadCount || 0,
          isGroup: Boolean(updated.isGroup),
          isArchived: updated.isArchived !== undefined ? Boolean(updated.isArchived) : undefined,
          isMuted: updated.isMuted !== undefined ? Boolean(updated.isMuted) : undefined,
          isPinned: updated.isPinned !== undefined ? Boolean(updated.isPinned) : undefined,
          profilePicUrl: updated.profilePicUrl || undefined,
        },
      });
    } catch (err) {
      logger.error({ err, chatId: canonicalId }, "Failed to upsert chat to database");
    }
  }

  getChat(chatId: string): Chat | undefined {
    const canonicalId = this.resolveCanonicalChatId(chatId);
    const chat = this.chats.get(canonicalId) || this.chats.get(chatId);
    if (!chat) return undefined;
    return {
      ...chat,
      name: this.resolveChatName(chat.id, chat.name),
      lastMessage: this.isValidPreview(chat.lastMessage)
        ? this.replaceMentionsInText(chat.lastMessage)
        : "",
    };
  }

  getChats(): Chat[] {
    const deduped = new Map<string, Chat>();
    for (const c of this.chats.values()) {
      const canonicalId = this.resolveCanonicalChatId(c.id);
      const existing = deduped.get(canonicalId);
      const normalizedChat: Chat = {
        ...c,
        id: canonicalId,
        name: this.resolveChatName(canonicalId, c.name),
        lastMessage: this.isValidPreview(c.lastMessage)
          ? this.replaceMentionsInText(c.lastMessage)
          : "",
      };
      if (!existing) {
        deduped.set(canonicalId, normalizedChat);
      } else {
        deduped.set(canonicalId, this.mergeChatMetadata(normalizedChat, existing, canonicalId));
      }
    }

    return Array.from(deduped.values()).sort((a, b) => {
      if (a.isPinned && !b.isPinned) return -1;
      if (!a.isPinned && b.isPinned) return 1;
      return b.lastMessageTimestamp - a.lastMessageTimestamp;
    });
  }

  async getChatsFromDb(): Promise<Chat[]> {
    try {
      const dbChats = await prisma.chat.findMany({
        orderBy: [{ isPinned: "desc" }, { lastMessageTimestamp: "desc" }],
      });
      const deduped = new Map<string, Chat>();
      for (const c of dbChats) {
        const canonicalId = this.resolveCanonicalChatId(c.id);
        const mapped: Chat = {
          id: canonicalId,
          name: this.resolveChatName(canonicalId, c.name),
          lastMessage: this.isValidPreview(c.lastMessage)
            ? this.replaceMentionsInText(c.lastMessage)
            : "",
          lastMessageTimestamp: Number(c.lastMessageTimestamp),
          unreadCount: c.unreadCount,
          isGroup: c.isGroup,
          isArchived: c.isArchived,
          isMuted: c.isMuted,
          isPinned: c.isPinned,
          profilePicUrl: c.profilePicUrl || undefined,
        };
        const existing = deduped.get(canonicalId);
        if (!existing) {
          deduped.set(canonicalId, mapped);
        } else {
          deduped.set(canonicalId, this.mergeChatMetadata(mapped, existing, canonicalId));
        }
      }
      return Array.from(deduped.values()).sort((a, b) => {
        if (a.isPinned && !b.isPinned) return -1;
        if (!a.isPinned && b.isPinned) return 1;
        return b.lastMessageTimestamp - a.lastMessageTimestamp;
      });
    } catch (err) {
      logger.error(err, "Failed to query chats from database, fallback to cache");
      return this.getChats();
    }
  }

  async updateChatLastMessage(
    rawChatId: string,
    message: Message,
    isNewIncoming = false
  ): Promise<void> {
    if (
      message.type === "unknown" ||
      message.type === "reaction" ||
      message.text?.startsWith("[Event:") ||
      message.text === "Unsupported message"
    ) {
      return;
    }

    const chatId = this.resolveCanonicalChatId(rawChatId);
    const lastMessageText = message.text || `[${message.type}]`;
    const lastTimestamp = message.timestamp;
    const isCiphertextStub = message.text === CIPHERTEXT_PLACEHOLDER;

    const chat = this.chats.get(chatId);
    let unreadCount = 0;

    if (chat) {
      const isNewer =
        !chat.lastMessageTimestamp || lastTimestamp >= chat.lastMessageTimestamp;
      const hasStaleOrPlaceholderPreview =
        !this.isValidPreview(chat.lastMessage) ||
        chat.lastMessage === CIPHERTEXT_PLACEHOLDER;
      const shouldUpdatePreview = isCiphertextStub
        ? isNewer && !this.isValidPreview(chat.lastMessage)
        : isNewer || hasStaleOrPlaceholderPreview;

      const nextTimestamp = Math.max(chat.lastMessageTimestamp || 0, lastTimestamp);

      if (shouldUpdatePreview) {
        chat.lastMessage = lastMessageText;
        chat.lastMessageTimestamp = nextTimestamp;
      } else if (isNewer) {
        chat.lastMessageTimestamp = nextTimestamp;
      }
      if (isNewIncoming && !message.fromMe) {
        chat.unreadCount = (chat.unreadCount || 0) + 1;
      }
      unreadCount = chat.unreadCount;

      try {
        await prisma.chat.upsert({
          where: { id: chatId },
          create: {
            id: chatId,
            name: chat.name,
            lastMessage: chat.lastMessage || lastMessageText,
            lastMessageTimestamp: BigInt(chat.lastMessageTimestamp || lastTimestamp),
            unreadCount,
            isGroup: chatId.endsWith("@g.us"),
          },
          update: {
            ...(shouldUpdatePreview
              ? {
                  lastMessage: lastMessageText,
                  lastMessageTimestamp: BigInt(nextTimestamp),
                }
              : isNewer
              ? { lastMessageTimestamp: BigInt(nextTimestamp) }
              : {}),
            unreadCount,
          },
        });
      } catch (err) {
        logger.error({ err, chatId }, "Failed to update chat last message in database");
      }

      // If a real message arrived with timestamp < chat.lastMessageTimestamp (e.g. because
      // WhatsApp's conversationTimestamp was bumped ahead by a reaction/stub/chats.update),
      // reconcile the preview against the latest real message stored in PostgreSQL.
      if (!shouldUpdatePreview && !isCiphertextStub) {
        await this.syncChatLastMessageFromDb(chatId);
      }
    } else {
      unreadCount = isNewIncoming && !message.fromMe ? 1 : 0;
      const contact = this.contacts.get(chatId);
      const initialName =
        resolveContactDisplayName(contact, chatId) ||
        message.pushName ||
        chatId.split("@")[0];

      this.chats.set(chatId, {
        id: chatId,
        name: initialName,
        lastMessage: lastMessageText,
        lastMessageTimestamp: lastTimestamp,
        unreadCount,
        isGroup: chatId.endsWith("@g.us"),
      });

      try {
        await prisma.chat.upsert({
          where: { id: chatId },
          create: {
            id: chatId,
            name: initialName,
            lastMessage: lastMessageText,
            lastMessageTimestamp: BigInt(lastTimestamp),
            unreadCount,
            isGroup: chatId.endsWith("@g.us"),
          },
          update: {
            lastMessage: lastMessageText,
            lastMessageTimestamp: BigInt(lastTimestamp),
            unreadCount,
          },
        });
      } catch (err) {
        logger.error({ err, chatId }, "Failed to update chat last message in database");
      }
    }
  }

  /**
   * Recomputes a single chat's lastMessage preview and timestamp from the latest
   * valid message in PostgreSQL (preferring non-ciphertext messages).
   */
  async syncChatLastMessageFromDb(rawChatId: string): Promise<boolean> {
    const chatId = this.resolveCanonicalChatId(rawChatId);
    const updated = await this.syncAllChatLastMessagesFromDb([chatId]);
    return updated > 0;
  }

  /**
   * Batch-reconciles chat lastMessage previews against the actual latest valid message
   * in PostgreSQL (preferring non-ciphertext messages over "Waiting for this message...").
   * Repairs any chats whose conversationTimestamp was ahead of their latest message.
   */
  async syncAllChatLastMessagesFromDb(chatIds?: string[]): Promise<number> {
    if (chatIds && chatIds.length === 0) return 0;

    try {
      const uniqueIds = chatIds
        ? Array.from(new Set(chatIds.map((id) => this.resolveCanonicalChatId(id))))
        : undefined;

      const rows = uniqueIds
        ? await prisma.$queryRaw<
            Array<{ chatId: string; text: string | null; type: string; timestamp: bigint }>
          >`
            SELECT DISTINCT ON ("chatId") "chatId", text, type, timestamp
            FROM messages
            WHERE type NOT IN ('unknown', 'reaction')
              AND "chatId" = ANY(${uniqueIds})
            ORDER BY
              "chatId",
              CASE WHEN text = ${CIPHERTEXT_PLACEHOLDER} THEN 1 ELSE 0 END ASC,
              timestamp DESC,
              "createdAt" DESC
          `
        : await prisma.$queryRaw<
            Array<{ chatId: string; text: string | null; type: string; timestamp: bigint }>
          >`
            SELECT DISTINCT ON ("chatId") "chatId", text, type, timestamp
            FROM messages
            WHERE type NOT IN ('unknown', 'reaction')
            ORDER BY
              "chatId",
              CASE WHEN text = ${CIPHERTEXT_PLACEHOLDER} THEN 1 ELSE 0 END ASC,
              timestamp DESC,
              "createdAt" DESC
          `;

      let updatedCount = 0;
      for (const row of rows) {
        const canonicalId = this.resolveCanonicalChatId(row.chatId);
        const chat = this.chats.get(canonicalId);
        if (!chat) continue;

        const latestPreview =
          row.text && row.text.trim().length > 0 ? row.text : `[${row.type}]`;
        if (!this.isValidPreview(latestPreview)) continue;

        // Never overwrite a valid non-ciphertext preview with a ciphertext placeholder
        if (
          latestPreview === CIPHERTEXT_PLACEHOLDER &&
          this.isValidPreview(chat.lastMessage) &&
          chat.lastMessage !== CIPHERTEXT_PLACEHOLDER
        ) {
          continue;
        }

        const latestTs = Number(row.timestamp) || 0;
        const mergedTs = Math.max(chat.lastMessageTimestamp || 0, latestTs);

        if (chat.lastMessage !== latestPreview || mergedTs !== (chat.lastMessageTimestamp || 0)) {
          chat.lastMessage = latestPreview;
          chat.lastMessageTimestamp = mergedTs;
          updatedCount++;

          try {
            await prisma.chat.update({
              where: { id: canonicalId },
              data: {
                lastMessage: latestPreview,
                lastMessageTimestamp: BigInt(mergedTs),
              },
            });
          } catch (updateErr) {
            logger.warn({ err: updateErr, chatId: canonicalId }, "Failed to persist synced lastMessage");
          }
        }
      }

      return updatedCount;
    } catch (err) {
      logger.warn({ err }, "Failed to synchronize chat lastMessage previews from database");
      return 0;
    }
  }

  async markChatRead(rawChatId: string): Promise<void> {
    const chatId = this.resolveCanonicalChatId(rawChatId);
    const chat = this.chats.get(chatId);
    if (chat) {
      chat.unreadCount = 0;
    }

    try {
      await prisma.chat.updateMany({
        where: { id: chatId },
        data: { unreadCount: 0 },
      });
    } catch (err) {
      logger.error({ err, chatId }, "Failed to mark chat as read in database");
    }
  }

  /**
   * Toggles the archived state for a chat.
   */
  async archiveChat(rawChatId: string, isArchived: boolean): Promise<void> {
    const chatId = this.resolveCanonicalChatId(rawChatId);
    const chat = this.chats.get(chatId);
    if (chat) {
      chat.isArchived = isArchived;
    }

    try {
      await prisma.chat.updateMany({
        where: { id: chatId },
        data: { isArchived },
      });
    } catch (err) {
      logger.error({ err, chatId }, "Failed to archive chat in database");
    }
  }

  /**
   * Reads a JSON setting value from PostgreSQL.
   */
  async getSetting<T = unknown>(key: string): Promise<T | null> {
    try {
      const row = await prisma.setting.findUnique({ where: { key } });
      return (row?.value as T | undefined) ?? null;
    } catch (err) {
      logger.warn({ err, key }, "Failed to read setting from database");
      return null;
    }
  }

  /**
   * Persists a JSON setting value to PostgreSQL.
   */
  async setSetting(key: string, value: unknown): Promise<void> {
    try {
      await prisma.setting.upsert({
        where: { key },
        create: { key, value: value as object },
        update: { value: value as object },
      });
    } catch (err) {
      logger.warn({ err, key }, "Failed to persist setting to database");
    }
  }

  /**
   * Reconciles stale local pin/mute flags against a full WhatsApp App State snapshot.
   * Any chat currently marked pinned/muted locally that is absent from the authoritative
   * snapshot set is cleared in both memory and PostgreSQL.
   */
  async reconcileChatFlagsFromSnapshot(options: {
    reconcilePins: boolean;
    pinnedChatIds: Set<string>;
    reconcileMutes: boolean;
    mutedChatIds: Set<string>;
  }): Promise<number> {
    const { reconcilePins, pinnedChatIds, reconcileMutes, mutedChatIds } = options;
    if (!reconcilePins && !reconcileMutes) return 0;

    const canonicalPinned = new Set(
      Array.from(pinnedChatIds, (id) => this.resolveCanonicalChatId(id))
    );
    const canonicalMuted = new Set(
      Array.from(mutedChatIds, (id) => this.resolveCanonicalChatId(id))
    );

    let cleared = 0;
    for (const [id, chat] of this.chats) {
      const canonicalId = this.resolveCanonicalChatId(id);
      if (reconcilePins && chat.isPinned && !canonicalPinned.has(canonicalId)) {
        chat.isPinned = false;
        cleared++;
      }
      if (reconcileMutes && chat.isMuted && !canonicalMuted.has(canonicalId)) {
        chat.isMuted = false;
        cleared++;
      }
    }

    if (this.isInitialized) {
      if (reconcilePins) {
        try {
          await prisma.chat.updateMany({
            where: {
              isPinned: true,
              ...(canonicalPinned.size > 0
                ? { id: { notIn: Array.from(canonicalPinned) } }
                : {}),
            },
            data: { isPinned: false },
          });
        } catch (err) {
          logger.error({ err }, "Failed to reconcile stale pinned chats in database");
        }
      }

      if (reconcileMutes) {
        try {
          await prisma.chat.updateMany({
            where: {
              isMuted: true,
              ...(canonicalMuted.size > 0
                ? { id: { notIn: Array.from(canonicalMuted) } }
                : {}),
            },
            data: { isMuted: false },
          });
        } catch (err) {
          logger.error({ err }, "Failed to reconcile stale muted chats in database");
        }
      }
    }

    return cleared;
  }

  /**
   * Toggles the muted state for a chat.
   */
  async muteChat(rawChatId: string, isMuted: boolean): Promise<void> {
    const chatId = this.resolveCanonicalChatId(rawChatId);
    const chat = this.chats.get(chatId) || this.chats.get(rawChatId);
    if (chat) {
      chat.isMuted = isMuted;
    }

    try {
      await prisma.chat.updateMany({
        where: { id: { in: Array.from(new Set([chatId, rawChatId])) } },
        data: { isMuted },
      });
    } catch (err) {
      logger.error({ err, chatId }, "Failed to mute chat in database");
    }
  }

  /**
   * Toggles the pinned state for a chat.
   */
  async pinChat(rawChatId: string, isPinned: boolean): Promise<void> {
    const chatId = this.resolveCanonicalChatId(rawChatId);
    const chat = this.chats.get(chatId) || this.chats.get(rawChatId);
    if (chat) {
      chat.isPinned = isPinned;
    }

    try {
      await prisma.chat.updateMany({
        where: { id: { in: Array.from(new Set([chatId, rawChatId])) } },
        data: { isPinned },
      });
    } catch (err) {
      logger.error({ err, chatId }, "Failed to pin chat in database");
    }
  }

  /**
   * Deletes a chat from cache and database (cascades messages).
   */
  async deleteChat(rawChatId: string): Promise<void> {
    const chatId = this.resolveCanonicalChatId(rawChatId);
    this.chats.delete(chatId);
    if (rawChatId !== chatId) {
      this.chats.delete(rawChatId);
    }
    try {
      await prisma.chat.deleteMany({
        where: { id: { in: Array.from(new Set([chatId, rawChatId])) } },
      });
    } catch (err) {
      logger.error({ err, chatId }, "Failed to delete chat in database");
    }
  }

  /**
   * Updates low-res profile picture URL for a chat.
   */
  async updateChatProfilePicUrl(rawChatId: string, profilePicUrl: string): Promise<void> {
    const chatId = this.resolveCanonicalChatId(rawChatId);
    const chat = this.chats.get(chatId);
    if (chat) {
      chat.profilePicUrl = profilePicUrl;
    }
    try {
      await prisma.chat.updateMany({
        where: { id: chatId },
        data: { profilePicUrl },
      });
    } catch (err) {
      logger.error({ err, chatId }, "Failed to update chat profilePicUrl in database");
    }
  }

  // ─── Messages ─────────────────────────────────────────────

  async addMessage(message: Message): Promise<void> {
    if (
      message.type === "unknown" ||
      message.type === "reaction" ||
      message.text?.startsWith("[Event:") ||
      message.text === "Unsupported message"
    ) {
      return;
    }

    // Canonicalize chatId and 1-on-1 senderId so LID/PN never split messages across duplicate chats
    const canonicalChatId = this.resolveCanonicalChatId(message.chatId);
    message.chatId = canonicalChatId;
    if (!message.fromMe && !canonicalChatId.endsWith("@g.us") && canonicalChatId !== "status@broadcast") {
      message.senderId = this.resolveCanonicalSenderId(message.senderId);
    }

    // Ensure quoted message senderName is populated using contact resolution
    if (message.quotedMessage) {
      message.quotedMessage.senderName = this.resolveQuotedSenderName(
        message.quotedMessage.sender,
        message.chatId,
        message.quotedMessage.senderName
      );
    }

    // Ensure message.senderName is populated using contact resolution
    if (!message.senderName) {
      message.senderName = this.resolveMessageSenderName(
        message.senderId,
        message.pushName
      );
    }

    try {
      // Ensure parent chat exists in database (race-safe upsert) before inserting foreign-key message
      if (!this.chats.has(canonicalChatId)) {
        const initialName = this.resolveChatName(
          canonicalChatId,
          message.pushName || canonicalChatId.split("@")[0]
        );
        this.chats.set(canonicalChatId, {
          id: canonicalChatId,
          name: initialName,
          lastMessage: message.text || `[${message.type}]`,
          lastMessageTimestamp: message.timestamp,
          unreadCount: 0,
          isGroup: canonicalChatId.endsWith("@g.us"),
        });
      }

      const cachedChat = this.chats.get(canonicalChatId);
      await prisma.chat.upsert({
        where: { id: canonicalChatId },
        create: {
          id: canonicalChatId,
          name: cachedChat?.name || message.pushName || canonicalChatId.split("@")[0],
          isGroup: canonicalChatId.endsWith("@g.us"),
          lastMessage: message.text || `[${message.type}]`,
          lastMessageTimestamp: BigInt(message.timestamp),
        },
        update: {},
      });

      const isCiphertextStub = message.text === CIPHERTEXT_PLACEHOLDER;

      await prisma.message.upsert({
        where: { id: message.id },
        create: {
          id: message.id,
          chatId: canonicalChatId,
          senderId: message.senderId,
          timestamp: BigInt(message.timestamp),
          type: message.type,
          text: message.text || null,
          media: message.media ? (message.media as object) : undefined,
          quotedMessageId: message.quotedMessageId || null,
          quotedMessage: message.quotedMessage ? (message.quotedMessage as object) : undefined,
          fromMe: message.fromMe,
          pushName: message.pushName || null,
          status: message.status || "pending",
          isStarred: Boolean(message.isStarred),
        },
        update:
          canonicalChatId === "status@broadcast"
            ? { status: message.status || "pending" }
            : {
                chatId: canonicalChatId,
                status: message.status || "pending",
                ...(isCiphertextStub
                  ? {}
                  : {
                      type: message.type,
                      text: message.text || null,
                      ...(message.media ? { media: message.media as object } : {}),
                    }),
                isStarred: message.isStarred !== undefined ? Boolean(message.isStarred) : undefined,
              },
      });
    } catch (err) {
      logger.error({ err, messageId: message.id }, "Failed to save message to database");
    }
  }

  async addMessages(messages: Message[]): Promise<void> {
    for (const msg of messages) {
      await this.addMessage(msg);
    }
  }

  async getMessages(
    rawChatId: string,
    limit = 50,
    before?: number,
    around?: number
  ): Promise<Message[]> {
    const chatId = this.resolveCanonicalChatId(rawChatId);
    try {
      let dbMessages;

      if (around) {
        const halfLimit = Math.floor(limit / 2);
        const [older, newer] = await Promise.all([
          prisma.message.findMany({
            where: { chatId, timestamp: { lte: BigInt(around) } },
            orderBy: { timestamp: "desc" },
            take: halfLimit,
          }),
          prisma.message.findMany({
            where: { chatId, timestamp: { gt: BigInt(around) } },
            orderBy: { timestamp: "asc" },
            take: Math.ceil(limit / 2),
          }),
        ]);
        const merged = [...older, ...newer];
        merged.sort((a, b) => (a.timestamp > b.timestamp ? -1 : 1));
        dbMessages = merged;
      } else {
        const whereClause: {
          chatId: string;
          timestamp?: { lt: bigint };
        } = { chatId };

        if (before) {
          whereClause.timestamp = { lt: BigInt(before) };
        }

        dbMessages = await prisma.message.findMany({
          where: whereClause,
          orderBy: { timestamp: "desc" },
          take: limit,
        });
      }

      // Filter out unsupported messages or events, reverse to chronological ascending order
      return dbMessages
        .filter(
          (m) =>
            m.type !== "unknown" &&
            m.type !== "reaction" &&
            m.text !== "Unsupported message" &&
            !m.text?.startsWith("[Event:")
        )
        .reverse()
        .map((m) => {
          const mediaObj = m.media as Message["media"];
          const mentions = this.resolveMentionsInText(m.text || mediaObj?.caption);
          return {
            id: m.id,
            chatId: m.chatId,
            senderId: m.senderId,
            senderName: this.resolveMessageSenderName(m.senderId, m.pushName || undefined),
            timestamp: Number(m.timestamp),
            type: m.type as MessageType,
            text: m.text || undefined,
            media: mediaObj,
            quotedMessageId: m.quotedMessageId || undefined,
            quotedMessage: this.formatQuotedMessage(m.quotedMessage, m.chatId),
            fromMe: m.fromMe,
            status: (m.status || "pending") as MessageStatus,
            pushName: m.pushName || undefined,
            isStarred: m.isStarred,
            ...(mentions ? { mentions } : {}),
          };
        });
    } catch (err) {
      logger.error({ err, chatId }, "Failed to query messages from database");
      return [];
    }
  }

  /**
   * Searches message content across all chats or within a specific chat.
   */
  async searchMessages(
    query: string,
    options?: { chatId?: string; limit?: number }
  ): Promise<SearchMessageResult[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];

    const limit = Math.min(Math.max(options?.limit || 50, 1), 100);

    try {
      const whereClause: {
        text: { contains: string; mode: "insensitive" };
        type: { notIn: string[] };
        chatId: { not?: string; equals?: string };
        NOT?: Array<{ chatId: { endsWith: string } }>;
      } = {
        text: { contains: trimmed, mode: "insensitive" },
        type: { notIn: ["unknown", "reaction"] },
        chatId: options?.chatId
          ? { equals: this.resolveCanonicalChatId(options.chatId) }
          : { not: "status@broadcast" },
        ...(!options?.chatId
          ? {
              NOT: [
                { chatId: { endsWith: "@newsletter" } },
                { chatId: { endsWith: "@broadcast" } },
              ],
            }
          : {}),
      };

      const dbMessages = await prisma.message.findMany({
        where: whereClause,
        orderBy: { timestamp: "desc" },
        take: limit,
        include: {
          chat: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      });

      return dbMessages
        .filter(
          (m) =>
            m.text !== "Unsupported message" &&
            !m.text?.startsWith("[Event:")
        )
        .map((m) => {
          const cachedChat = this.chats.get(m.chatId);
          const chatName = this.resolveChatName(
            m.chatId,
            cachedChat?.name || m.chat?.name
          );
          const mediaObj = m.media as Message["media"];
          const mentions = this.resolveMentionsInText(m.text || mediaObj?.caption);

          return {
            id: m.id,
            chatId: m.chatId,
            senderId: m.senderId,
            senderName: this.resolveMessageSenderName(m.senderId, m.pushName || undefined),
            timestamp: Number(m.timestamp),
            type: m.type as MessageType,
            text: m.text ? this.replaceMentionsInText(m.text) : undefined,
            media: mediaObj,
            quotedMessageId: m.quotedMessageId || undefined,
            quotedMessage: this.formatQuotedMessage(m.quotedMessage, m.chatId),
            fromMe: m.fromMe,
            status: (m.status || "pending") as MessageStatus,
            pushName: m.pushName || undefined,
            chatName,
            isStarred: m.isStarred,
            ...(mentions ? { mentions } : {}),
          };
        });
    } catch (err) {
      logger.error({ err, query: trimmed }, "Failed to search messages in database");
      return [];
    }
  }

  async getMessage(chatId: string, messageId: string): Promise<Message | undefined> {
    try {
      const m = await prisma.message.findUnique({
        where: { id: messageId },
      });
      if (!m) return undefined;

      const mediaObj = m.media as Message["media"];
      const mentions = this.resolveMentionsInText(m.text || mediaObj?.caption);

      return {
        id: m.id,
        chatId: m.chatId,
        senderId: m.senderId,
        senderName: this.resolveMessageSenderName(m.senderId, m.pushName || undefined),
        timestamp: Number(m.timestamp),
        type: m.type as MessageType,
        text: m.text || undefined,
        media: mediaObj,
        quotedMessageId: m.quotedMessageId || undefined,
        quotedMessage: this.formatQuotedMessage(m.quotedMessage, m.chatId),
        fromMe: m.fromMe,
        status: (m.status || "pending") as MessageStatus,
        pushName: m.pushName || undefined,
        isStarred: m.isStarred,
        ...(mentions ? { mentions } : {}),
      };
    } catch (err) {
      logger.error({ err, messageId }, "Failed to get message from database");
      return undefined;
    }
  }

  /**
   * Gets the oldest message in a chat (used for backward pagination / fetchMessageHistory).
   */
  async getOldestMessage(rawChatId: string): Promise<Message | undefined> {
    const chatId = this.resolveCanonicalChatId(rawChatId);
    try {
      const m = await prisma.message.findFirst({
        where: {
          chatId,
          type: { notIn: ["unknown", "reaction"] },
        },
        orderBy: { timestamp: "asc" },
      });
      if (!m) return undefined;
      return {
        id: m.id,
        chatId: m.chatId,
        senderId: m.senderId,
        senderName: this.resolveMessageSenderName(m.senderId, m.pushName || undefined),
        timestamp: Number(m.timestamp),
        type: m.type as MessageType,
        text: m.text || undefined,
        media: m.media as Message["media"],
        quotedMessageId: m.quotedMessageId || undefined,
        quotedMessage: this.formatQuotedMessage(m.quotedMessage, m.chatId),
        fromMe: m.fromMe,
        status: (m.status || "pending") as MessageStatus,
        pushName: m.pushName || undefined,
        isStarred: m.isStarred,
      };
    } catch (err) {
      logger.error({ err, chatId }, "Failed to get oldest message");
      return undefined;
    }
  }

  /**
   * Toggles the starred state for a message.
   */
  async starMessage(_chatId: string, messageId: string, isStarred: boolean): Promise<void> {
    try {
      await prisma.message.updateMany({
        where: { id: messageId },
        data: { isStarred },
      });
    } catch (err) {
      logger.error({ err, messageId }, "Failed to star message in database");
    }
  }

  /**
   * Deletes a message and its media from database.
   */
  async deleteMessage(rawChatId: string, messageId: string): Promise<void> {
    const chatId = this.resolveCanonicalChatId(rawChatId);
    try {
      await prisma.media.deleteMany({ where: { id: messageId } });
      await prisma.message.deleteMany({ where: { id: messageId } });

      // Refresh chat last message if deleted message was the last one
      const remaining = await this.getMessages(chatId, 1);
      const chat = this.chats.get(chatId);
      if (chat) {
        if (remaining.length > 0) {
          const latest = remaining[0];
          chat.lastMessage = latest.text || `[${latest.type}]`;
          chat.lastMessageTimestamp = latest.timestamp;
        } else {
          chat.lastMessage = "";
        }
        await prisma.chat.updateMany({
          where: { id: chatId },
          data: {
            lastMessage: chat.lastMessage || null,
            lastMessageTimestamp: BigInt(chat.lastMessageTimestamp || 0),
          },
        });
      }
    } catch (err) {
      logger.error({ err, messageId }, "Failed to delete message from database");
    }
  }

  async updateMessageStatus(
    _chatId: string,
    messageId: string,
    status: Message["status"]
  ): Promise<void> {
    try {
      await prisma.message.updateMany({
        where: { id: messageId },
        data: { status: status || "pending" },
      });
    } catch (err) {
      logger.error({ err, messageId }, "Failed to update message status in database");
    }
  }

  // ─── Status Management ────────────────────────────────────

  /**
   * Deletes a single status message and its associated media.
   */
  async deleteStatusMessage(messageId: string): Promise<void> {
    try {
      // Delete associated media first
      await prisma.media.deleteMany({ where: { id: messageId } });
      // Delete the message
      await prisma.message.deleteMany({ where: { id: messageId } });
      logger.info({ messageId }, "Deleted status message and media");
    } catch (err) {
      logger.error({ err, messageId }, "Failed to delete status message");
    }
  }

  /**
   * Retrieves all status messages for a single sender across time,
   * sorted ascending by timestamp (chronological).
   */
  async getStatusesBySender(
    senderId: string,
    limit = 50,
    before?: number
  ): Promise<Message[]> {
    try {
      const whereClause: {
        chatId: string;
        senderId: string;
        timestamp?: { lt: bigint };
      } = {
        chatId: "status@broadcast",
        senderId,
      };

      if (before) {
        whereClause.timestamp = { lt: BigInt(before) };
      }

      const dbMessages = await prisma.message.findMany({
        where: whereClause,
        orderBy: { timestamp: "desc" },
        take: limit,
      });

      return dbMessages
        .filter(
          (m) =>
            m.type !== "unknown" &&
            m.type !== "reaction" &&
            m.text !== "Unsupported message" &&
            !m.text?.startsWith("[Event:")
        )
        .reverse()
        .map((m) => ({
          id: m.id,
          chatId: m.chatId,
          senderId: m.senderId,
          senderName: this.resolveMessageSenderName(m.senderId, m.pushName || undefined),
          timestamp: Number(m.timestamp),
          type: m.type as MessageType,
          text: m.text || undefined,
          media: m.media as Message["media"],
          quotedMessageId: m.quotedMessageId || undefined,
          quotedMessage: this.formatQuotedMessage(m.quotedMessage, m.chatId),
          fromMe: m.fromMe,
          status: (m.status || "pending") as MessageStatus,
          pushName: m.pushName || undefined,
          isStarred: m.isStarred,
        }));
    } catch (err) {
      logger.error({ err, senderId }, "Failed to get statuses by sender");
      return [];
    }
  }

  /**
   * Deletes all status messages (and their media) posted by a single sender.
   * Returns the number of deleted statuses.
   */
  async deleteStatusesBySender(senderId: string): Promise<number> {
    try {
      const statusMessages = await prisma.message.findMany({
        where: { chatId: "status@broadcast", senderId },
        select: { id: true },
      });
      const ids = statusMessages.map((m) => m.id);

      if (ids.length > 0) {
        await prisma.media.deleteMany({ where: { id: { in: ids } } });
        await prisma.message.deleteMany({ where: { id: { in: ids } } });
      }
      logger.info({ count: ids.length }, "Deleted statuses for sender");
      return ids.length;
    } catch (err) {
      logger.error({ err }, "Failed to delete statuses for sender");
      throw err;
    }
  }

  /**
   * Clears all status broadcast messages and their associated media.
   */
  async clearAllStatuses(): Promise<void> {
    try {
      // Get all status message IDs to delete their media too
      const statusMessages = await prisma.message.findMany({
        where: { chatId: "status@broadcast" },
        select: { id: true },
      });
      const ids = statusMessages.map((m) => m.id);

      if (ids.length > 0) {
        await prisma.media.deleteMany({ where: { id: { in: ids } } });
        await prisma.message.deleteMany({ where: { chatId: "status@broadcast" } });
      }
      logger.info({ count: ids.length }, "Cleared all status messages and media");
    } catch (err) {
      logger.error(err, "Failed to clear all statuses");
    }
  }

  // ─── Contacts ─────────────────────────────────────────────

  async upsertContact(contact: Partial<Contact> & { id: string }): Promise<void> {
    const existing = this.contacts.get(contact.id);
    const name = contact.name?.trim() ? contact.name.trim() : existing?.name;
    const pushName = contact.pushName?.trim() ? contact.pushName.trim() : existing?.pushName;
    const verifiedName = contact.verifiedName?.trim() ? contact.verifiedName.trim() : existing?.verifiedName;
    const profilePicUrl = contact.profilePicUrl !== undefined ? contact.profilePicUrl : existing?.profilePicUrl;

    const merged: Contact = {
      id: contact.id,
      name,
      pushName,
      verifiedName,
      profilePicUrl,
    };
    this.contacts.set(contact.id, merged);

    try {
      await prisma.contact.upsert({
        where: { id: contact.id },
        create: {
          id: merged.id,
          name: merged.name || null,
          pushName: merged.pushName || null,
          verifiedName: merged.verifiedName || null,
          profilePicUrl: merged.profilePicUrl || null,
        },
        update: {
          ...(name ? { name } : {}),
          ...(pushName ? { pushName } : {}),
          ...(verifiedName ? { verifiedName } : {}),
          ...(profilePicUrl !== undefined ? { profilePicUrl } : {}),
        },
      });

      // If contact includes LID mapping, register it
      if (contact.lid && contact.id.endsWith("@s.whatsapp.net")) {
        this.registerLidPn(contact.lid, contact.id);
      } else if (contact.phone && contact.id.endsWith("@lid")) {
        this.registerLidPn(contact.id, contact.phone);
      }

      // If this contact corresponds to a 1-on-1 chat, update chat name in cache & DB if needed
      const targetChatIds = [contact.id];
      const mappedLid = this.pnToLid.get(contact.id);
      if (mappedLid) targetChatIds.push(mappedLid);
      const mappedPn = this.lidToPn.get(contact.id);
      if (mappedPn) targetChatIds.push(mappedPn);

      for (const targetId of targetChatIds) {
        const chat = this.chats.get(targetId);
        if (chat && !chat.isGroup) {
          const resolvedName = this.resolveChatName(chat.id, chat.name);
          if (resolvedName && chat.name !== resolvedName && resolvedName !== chat.id.split("@")[0]) {
            chat.name = resolvedName;
            await prisma.chat.updateMany({
              where: { id: chat.id },
              data: { name: resolvedName },
            });
          }
        }
      }
    } catch (err) {
      logger.error({ err, contactId: contact.id }, "Failed to upsert contact to database");
    }
  }

  getContact(contactId: string): Contact | undefined {
    const direct = this.contacts.get(contactId);
    if (contactId.endsWith("@lid")) {
      const mappedPn = this.lidToPn.get(contactId);
      if (mappedPn) {
        const pnContact = this.contacts.get(mappedPn);
        if (pnContact) {
          return {
            ...pnContact,
            id: contactId,
            lid: contactId,
            phone: mappedPn,
            name: pnContact.name || direct?.name,
            pushName: direct?.pushName || pnContact.pushName,
            verifiedName: direct?.verifiedName || pnContact.verifiedName,
          };
        }
      }
    }
    return direct;
  }

  getContacts(): Contact[] {
    return Array.from(this.contacts.values());
  }

  async reloadContactsFromDb(): Promise<void> {
    const dbContacts = await prisma.contact.findMany();
    for (const c of dbContacts) {
      this.contacts.set(c.id, {
        id: c.id,
        name: c.name || undefined,
        pushName: c.pushName || undefined,
        verifiedName: c.verifiedName || undefined,
        profilePicUrl: c.profilePicUrl || undefined,
      });
    }
  }

  getContactName(jid: string): string | undefined {
    const resolved = this.resolveChatName(jid);
    return resolved !== jid.split("@")[0] ? resolved : undefined;
  }

  /**
   * Synchronizes chat names from the contacts table and LID mappings.
   * Updates non-group chat names with proper contact names.
   */
  async syncChatNamesFromContacts(): Promise<number> {
    let synced = 0;
    for (const [chatId, chat] of this.chats) {
      if (chat.isGroup) continue;

      const resolved = this.resolveChatName(chatId, chat.name);
      if (resolved && chat.name !== resolved && resolved !== chatId.split("@")[0]) {
        chat.name = resolved;
        this.chats.set(chatId, chat);

        try {
          await prisma.chat.updateMany({
            where: { id: chatId },
            data: { name: resolved },
          });
          synced++;
        } catch (err) {
          logger.error({ err, chatId }, "Failed to sync chat name from contact");
        }
      }
    }
    if (synced > 0) {
      logger.info({ synced }, "Synced chat names from contacts and LID mappings");
    }
    return synced;
  }

  // ─── Media Storage ────────────────────────────────────────

  /**
   * Saves downloaded media binary buffer to PostgreSQL.
   */
  async saveMedia(
    messageId: string,
    mimetype: string,
    buffer: Buffer,
    fileName?: string,
    fileSize?: number
  ): Promise<void> {
    try {
      const bytesData = new Uint8Array(buffer);
      await prisma.media.upsert({
        where: { id: messageId },
        create: {
          id: messageId,
          mimetype,
          data: bytesData,
          fileName: fileName || null,
          fileSize: fileSize || buffer.length,
        },
        update: {
          mimetype,
          data: bytesData,
          fileName: fileName || null,
          fileSize: fileSize || buffer.length,
        },
      });
      logger.info({ messageId, size: buffer.length }, "Saved media to database");
    } catch (err) {
      logger.error({ err, messageId }, "Failed to save media to database");
    }
  }

  /**
   * Retrieves downloaded media binary buffer from PostgreSQL.
   */
  async getMedia(
    messageId: string
  ): Promise<{ buffer: Buffer; mimetype: string } | null> {
    try {
      const item = await prisma.media.findUnique({
        where: { id: messageId },
      });
      if (!item) return null;
      return {
        buffer: Buffer.from(item.data),
        mimetype: item.mimetype,
      };
    } catch (err) {
      logger.error({ err, messageId }, "Failed to get media from database");
      return null;
    }
  }

  // ─── Reset ────────────────────────────────────────────────

  async clear(): Promise<void> {
    logger.info("Clearing store and database records");
    this.chats.clear();
    this.contacts.clear();

    try {
      await prisma.message.deleteMany();
      await prisma.chat.deleteMany();
      await prisma.contact.deleteMany();
      await prisma.media.deleteMany();
    } catch (err) {
      logger.error(err, "Failed to clear database records");
    }
  }
}

// Singleton instance attached to globalThis
const globalForStore = globalThis as unknown as {
  __whatsappStore?: Store;
};

export const store = globalForStore.__whatsappStore ?? new Store();

if (!globalForStore.__whatsappStore) {
  globalForStore.__whatsappStore = store;
}
