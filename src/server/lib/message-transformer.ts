import {
  type WAMessage,
  type WAMessageKey,
  type proto,
  jidNormalizedUser,
  normalizeMessageContent,
  extractMessageContent,
  WAMessageStubType,
} from "@whiskeysockets/baileys";
import type { Message, MessageType, MessageStatus, MediaReference, QuotedMessage } from "@/types";

/**
 * Extracts a clean JID (without device suffix) for use as chat/contact ID.
 */
export function normalizeJid(jid: string | null | undefined): string {
  if (!jid) return "";
  if (jid === "me" || !jid.includes("@")) return jid;
  try {
    return jidNormalizedUser(jid);
  } catch {
    return jid.replace(/:(\d+)/, "");
  }
}

/**
 * Recursively unwraps modern WhatsApp wrappers like ephemeralMessage,
 * viewOnceMessage, viewOnceMessageV2, documentWithCaptionMessage, editedMessage,
 * and deviceSentMessage.
 */
export function unwrapMessage(
  rawMessage: proto.IMessage | null | undefined
): proto.IMessage | undefined {
  if (!rawMessage) return undefined;
  let content: proto.IMessage | undefined = rawMessage;

  for (let i = 0; i < 5; i++) {
    if (!content) break;

    const normalized = normalizeMessageContent(content);
    if (normalized) content = normalized;

    const extracted = extractMessageContent(content);
    if (extracted) content = extracted;

    if (content?.deviceSentMessage?.message) {
      content = content.deviceSentMessage.message;
      continue;
    }
    if (content?.ephemeralMessage?.message) {
      content = content.ephemeralMessage.message;
      continue;
    }
    if (content?.viewOnceMessage?.message) {
      content = content.viewOnceMessage.message;
      continue;
    }
    if (content?.viewOnceMessageV2?.message) {
      content = content.viewOnceMessageV2.message;
      continue;
    }
    if (content?.viewOnceMessageV2Extension?.message) {
      content = content.viewOnceMessageV2Extension.message;
      continue;
    }
    if (content?.documentWithCaptionMessage?.message) {
      content = content.documentWithCaptionMessage.message;
      continue;
    }
    if (content?.editedMessage?.message?.protocolMessage?.editedMessage) {
      content = content.editedMessage.message.protocolMessage.editedMessage;
      continue;
    }
    break;
  }

  return content;
}

/**
 * Determines the message type from unwrapped message content.
 */
function getMessageType(content: proto.IMessage | undefined): MessageType {
  if (!content) return "unknown";

  if (content.conversation || content.extendedTextMessage) return "text";
  if (content.imageMessage) return "image";
  if (content.ptvMessage) return "ptv";
  if (content.videoMessage) return "video";
  if (content.audioMessage) return "audio";
  if (content.documentMessage) return "document";
  if (content.stickerMessage) return "sticker";
  if (content.locationMessage || content.liveLocationMessage) return "location";
  if (content.contactMessage || content.contactsArrayMessage) return "contact";
  if (content.reactionMessage) return "reaction";
  if (content.pollCreationMessage || content.pollCreationMessageV2 || content.pollCreationMessageV3) {
    return "poll";
  }
  if (content.protocolMessage && (content.protocolMessage.type === 0 || content.protocolMessage.type === 14)) {
    return "text";
  }

  return "unknown";
}

/**
 * Extracts the human-readable text content from unwrapped message content.
 */
function extractText(content: proto.IMessage | undefined): string | undefined {
  if (!content) return undefined;

  if (content.conversation) return content.conversation;
  if (content.extendedTextMessage?.text) return content.extendedTextMessage.text;
  if (content.imageMessage?.caption) return content.imageMessage.caption;
  if (content.videoMessage?.caption) return content.videoMessage.caption;
  if (content.documentMessage?.caption) return content.documentMessage.caption;
  if (content.reactionMessage?.text) return content.reactionMessage.text;
  if (content.locationMessage?.name || content.locationMessage?.address) {
    return content.locationMessage.name || content.locationMessage.address || "Location";
  }
  if (content.contactMessage?.displayName) return content.contactMessage.displayName;
  if (content.buttonsResponseMessage?.selectedDisplayText) {
    return content.buttonsResponseMessage.selectedDisplayText;
  }
  if (content.templateButtonReplyMessage?.selectedDisplayText) {
    return content.templateButtonReplyMessage.selectedDisplayText;
  }
  if (content.listResponseMessage?.title) {
    return content.listResponseMessage.title;
  }
  if (
    content.pollCreationMessage?.name ||
    content.pollCreationMessageV2?.name ||
    content.pollCreationMessageV3?.name
  ) {
    return `📊 ${
      content.pollCreationMessage?.name ||
      content.pollCreationMessageV2?.name ||
      content.pollCreationMessageV3?.name
    }`;
  }
  if (content.protocolMessage) {
    if (content.protocolMessage.type === 0 || content.protocolMessage.type === 14) {
      return "🚫 This message was deleted";
    }
  }
  if (content.stickerMessage) {
    return "🏷️ Sticker";
  }

  return undefined;
}

/**
 * Extracts media reference from unwrapped message content.
 */
function extractMedia(content: proto.IMessage | undefined): MediaReference | undefined {
  if (!content) return undefined;

  const mediaMsg =
    content.imageMessage ||
    content.ptvMessage ||
    content.videoMessage ||
    content.audioMessage ||
    content.documentMessage ||
    content.stickerMessage;

  if (!mediaMsg) return undefined;

  return {
    mimetype: mediaMsg.mimetype || undefined,
    fileName: "fileName" in mediaMsg ? (mediaMsg.fileName as string) || undefined : undefined,
    fileSize: "fileLength" in mediaMsg
      ? Number(mediaMsg.fileLength) || undefined
      : undefined,
    caption:
      "caption" in mediaMsg ? (mediaMsg.caption as string) || undefined : undefined,
  };
}

/**
 * Helper to extract contextInfo across all supported message types.
 */
function extractContextInfo(content: proto.IMessage | undefined): proto.IContextInfo | undefined {
  if (!content) return undefined;
  const msg = content as Record<string, any>;
  return (
    content.extendedTextMessage?.contextInfo ||
    content.imageMessage?.contextInfo ||
    content.videoMessage?.contextInfo ||
    content.audioMessage?.contextInfo ||
    content.documentMessage?.contextInfo ||
    content.ptvMessage?.contextInfo ||
    content.stickerMessage?.contextInfo ||
    msg.documentWithCaptionMessage?.message?.documentMessage?.contextInfo
  );
}

/**
 * Extracts mentioned JIDs from a raw WAMessage's contextInfo (if present).
 */
export function extractMentionedJids(raw: WAMessage): string[] {
  const unwrapped = unwrapMessage(raw.message);
  const contextInfo = extractContextInfo(unwrapped);
  const mentioned = contextInfo?.mentionedJid;
  if (!Array.isArray(mentioned) || mentioned.length === 0) return [];
  return mentioned.filter((jid): jid is string => typeof jid === "string" && jid.length > 0);
}

/**
 * Extracts the quoted message ID if this message is a reply.
 */
function extractQuotedMessageId(content: proto.IMessage | undefined): string | undefined {
  const contextInfo = extractContextInfo(content);
  if (!contextInfo?.stanzaId) return undefined;
  return contextInfo.stanzaId;
}

/**
 * Extracts full quoted message data if available.
 */
function extractQuotedMessage(content: proto.IMessage | undefined): QuotedMessage | undefined {
  const contextInfo = extractContextInfo(content);
  const participant = contextInfo?.participant || contextInfo?.remoteJid;
  if (!contextInfo?.stanzaId || !participant) return undefined;

  let text: string | undefined;
  if (contextInfo.quotedMessage) {
    text = extractText(unwrapMessage(contextInfo.quotedMessage));
    if (!text) {
      // Fallback: get type if no text available
      const type = getMessageType(unwrapMessage(contextInfo.quotedMessage));
      if (type !== "unknown" && type !== "text") {
        text = `[${type}]`;
      }
    }
  }

  return {
    id: contextInfo.stanzaId,
    sender: normalizeJid(participant),
    text,
  };
}

/**
 * Maps Baileys message status codes to internal MessageStatus.
 */
export function mapMessageStatus(status: number | null | undefined): MessageStatus {
  switch (status) {
    case 0:
      return "pending";
    case 1:
      return "sent";
    case 2:
      return "delivered";
    case 3:
    case 4:
      return "read";
    default:
      return "pending";
  }
}

/**
 * Extracts LID <-> PN JID pairs from a WAMessageKey (Baileys v7 remoteJidAlt / participantAlt
 * as well as legacy senderLid / senderPn fields).
 */
export function extractJidPairsFromKey(
  key: WAMessageKey | null | undefined
): Array<{ lid: string; pn: string }> {
  if (!key) return [];
  const pairs: Array<{ lid: string; pn: string }> = [];
  const keyAny = key as Record<string, unknown>;

  const pushIfPair = (a?: string | null, b?: string | null) => {
    if (!a || !b) return;
    const normA = normalizeJid(a);
    const normB = normalizeJid(b);
    if (normA.endsWith("@lid") && normB.endsWith("@s.whatsapp.net")) {
      pairs.push({ lid: normA, pn: normB });
    } else if (normA.endsWith("@s.whatsapp.net") && normB.endsWith("@lid")) {
      pairs.push({ lid: normB, pn: normA });
    }
  };

  pushIfPair(key.remoteJid, key.remoteJidAlt);
  pushIfPair(key.participant, key.participantAlt);
  pushIfPair(
    typeof keyAny.senderLid === "string" ? keyAny.senderLid : undefined,
    typeof keyAny.senderPn === "string" ? keyAny.senderPn : undefined
  );
  pushIfPair(
    typeof keyAny.participantLid === "string" ? keyAny.participantLid : undefined,
    typeof keyAny.participantPn === "string" ? keyAny.participantPn : undefined
  );

  return pairs;
}

/**
 * Extracts LID <-> PN JID pairs from a raw WAMessage (including top-level participant fields).
 */
export function extractJidPairsFromMessage(
  raw: WAMessage
): Array<{ lid: string; pn: string }> {
  const pairs = extractJidPairsFromKey(raw.key);
  const rawAny = raw as unknown as Record<string, unknown>;

  const pushIfPair = (a?: unknown, b?: unknown) => {
    if (typeof a !== "string" || typeof b !== "string") return;
    const normA = normalizeJid(a);
    const normB = normalizeJid(b);
    if (normA.endsWith("@lid") && normB.endsWith("@s.whatsapp.net")) {
      pairs.push({ lid: normA, pn: normB });
    } else if (normA.endsWith("@s.whatsapp.net") && normB.endsWith("@lid")) {
      pairs.push({ lid: normB, pn: normA });
    }
  };

  pushIfPair(raw.participant, raw.key?.participantAlt);
  pushIfPair(rawAny.participantLid, rawAny.participantPn);

  return pairs;
}

/**
 * Extracts participant JID from WAMessage, checking top-level participant, key participant,
 * and LID/PN variations (including Baileys v7 participantAlt). In group chats, never returns
 * the group JID as participant.
 */
export function extractParticipant(raw: WAMessage): string | undefined {
  const key = raw.key;
  const rawAny = raw as unknown as Record<string, unknown>;
  const keyAny = (key || {}) as unknown as Record<string, unknown>;

  // Prefer PN (@s.whatsapp.net) when participantAlt provides it alongside an @lid participant
  const candidates = [
    key?.participantAlt,
    raw.participant,
    key?.participant,
    typeof rawAny.participantPn === "string" ? rawAny.participantPn : undefined,
    typeof keyAny.participantPn === "string" ? keyAny.participantPn : undefined,
    typeof rawAny.participantLid === "string" ? rawAny.participantLid : undefined,
    typeof keyAny.participantLid === "string" ? keyAny.participantLid : undefined,
    typeof rawAny.author === "string" ? rawAny.author : undefined,
  ];

  // First pass: prefer a PN JID (@s.whatsapp.net) if present
  for (const candidate of candidates) {
    if (candidate) {
      const normalized = normalizeJid(candidate);
      if (normalized && normalized.endsWith("@s.whatsapp.net")) {
        return normalized;
      }
    }
  }

  // Second pass: fall back to any valid non-group JID (e.g. @lid)
  for (const candidate of candidates) {
    if (candidate) {
      const normalized = normalizeJid(candidate);
      if (normalized && !normalized.endsWith("@g.us")) {
        return normalized;
      }
    }
  }

  return undefined;
}

/**
 * Transforms a raw Baileys WAMessage into the internal Message model.
 * Keeps all JID/format logic server-side per AGENTS.md §10.
 */
export function transformMessage(raw: WAMessage): Message | null {
  const key: WAMessageKey | undefined | null = raw.key;
  if (!key?.id || !key.remoteJid) return null;

  const chatId = normalizeJid(key.remoteJid);
  const fromMe = key.fromMe ?? false;
  const isGroup = chatId.endsWith("@g.us");
  const participant = extractParticipant(raw);
  const senderId = fromMe
    ? "me"
    : (participant || (isGroup ? "unknown" : chatId));

  // Support ciphertext stub messages (waiting for decryption retry)
  if (raw.messageStubType === WAMessageStubType.CIPHERTEXT) {
    return {
      id: key.id,
      chatId,
      senderId,
      timestamp: Number(raw.messageTimestamp) || Math.floor(Date.now() / 1000),
      type: "text",
      text: "Waiting for this message. This may take a while.",
      fromMe,
      status: "pending",
      pushName: raw.pushName || undefined,
    };
  }

  // Filter out unsupported messageStubType events (e.g. group changes, call events, system stubs)
  if (raw.messageStubType) {
    return null;
  }

  const unwrapped = unwrapMessage(raw.message);
  if (!unwrapped) return null;

  const type = getMessageType(unwrapped);

  // Filter out unknown/unsupported message types and reactions
  if (type === "unknown" || type === "reaction") {
    return null;
  }

  const text = extractText(unwrapped);

  // Ignore empty text messages with no text content
  if (type === "text" && !text) {
    return null;
  }


  return {
    id: key.id,
    chatId,
    senderId,
    timestamp: Number(raw.messageTimestamp) || Math.floor(Date.now() / 1000),
    type,
    text,
    media: extractMedia(unwrapped),
    quotedMessageId: extractQuotedMessageId(unwrapped),
    quotedMessage: extractQuotedMessage(unwrapped),
    fromMe,
    status: mapMessageStatus(raw.status),
    pushName: raw.pushName || undefined,
  };
}
