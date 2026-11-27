import type { ApiResponse, Chat, Message, Contact, SendMessageRequest, SearchMessageResult } from "@/types";

const BASE_URL = "";

/**
 * Typed API client wrapping fetch.
 * All WhatsApp operations go through the backend REST API — frontend never touches Baileys.
 */

async function request<T>(
  url: string,
  options?: RequestInit
): Promise<ApiResponse<T>> {
  const response = await fetch(`${BASE_URL}${url}`, {
    headers: {
      "Content-Type": "application/json",
    },
    ...options,
  });

  const data = (await response.json()) as ApiResponse<T>;

  if (!response.ok && !data.error) {
    data.error = `HTTP ${response.status}`;
    data.success = false;
  }

  return data;
}

// ─── WhatsApp Connection ──────────────────────────────────────

export async function getStatus() {
  return request<{ state: string; qrCode?: string; pairingCode?: string }>(
    "/api/whatsapp/status"
  );
}

export async function connectWhatsApp() {
  return request("/api/whatsapp/connect", { method: "POST" });
}

export async function requestPairingCode(phoneNumber: string) {
  return request<{ code: string }>("/api/whatsapp/pair", {
    method: "POST",
    body: JSON.stringify({ phoneNumber }),
  });
}

export async function disconnectWhatsApp() {
  return request("/api/whatsapp/disconnect", { method: "POST" });
}

export async function logoutWhatsApp() {
  return request("/api/whatsapp/logout", { method: "POST" });
}

export async function setPresence(status: "available" | "unavailable") {
  return request("/api/whatsapp/presence", {
    method: "POST",
    body: JSON.stringify({ status }),
  });
}

// ─── Chats ────────────────────────────────────────────────────

export async function getChats() {
  return request<Chat[]>("/api/chats");
}

export async function archiveChat(chatId: string, isArchived: boolean) {
  return request(`/api/chats/${encodeURIComponent(chatId)}/archive`, {
    method: "POST",
    body: JSON.stringify({ isArchived }),
  });
}

export async function muteChat(chatId: string, isMuted: boolean, durationMs?: number) {
  return request(`/api/chats/${encodeURIComponent(chatId)}/mute`, {
    method: "POST",
    body: JSON.stringify({ isMuted, durationMs }),
  });
}

export async function pinChat(chatId: string, isPinned: boolean) {
  return request(`/api/chats/${encodeURIComponent(chatId)}/pin`, {
    method: "POST",
    body: JSON.stringify({ isPinned }),
  });
}

export async function markChatRead(chatId: string, markRead = true) {
  return request(`/api/chats/${encodeURIComponent(chatId)}/read`, {
    method: "POST",
    body: JSON.stringify({ markRead }),
  });
}

export async function deleteChat(chatId: string) {
  return request(`/api/chats/${encodeURIComponent(chatId)}`, {
    method: "DELETE",
  });
}

export async function getChatAvatar(chatId: string) {
  return request<{ url: string | null }>(`/api/chats/${encodeURIComponent(chatId)}/avatar`);
}

export async function fetchChatHistory(chatId: string, count = 50) {
  return request(`/api/chats/${encodeURIComponent(chatId)}/history`, {
    method: "POST",
    body: JSON.stringify({ count }),
  });
}

// ─── Messages ─────────────────────────────────────────────────

export async function getMessages(
  chatId: string,
  limit = 50,
  before?: number,
  around?: number
) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (before) params.set("before", String(before));
  if (around) params.set("around", String(around));
  return request<Message[]>(
    `/api/chats/${encodeURIComponent(chatId)}/messages?${params}`
  );
}

export async function searchMessages(
  query: string,
  chatId?: string,
  limit = 50
) {
  const params = new URLSearchParams({ q: query, limit: String(limit) });
  if (chatId) params.set("chatId", chatId);
  return request<SearchMessageResult[]>(`/api/messages/search?${params}`);
}

export async function getMessageById(id: string) {
  return request<Message>(`/api/messages/${encodeURIComponent(id)}`);
}

export async function sendMessage(chatId: string, text: string, replyToMessageId?: string) {
  const body: SendMessageRequest = { chatId, text, replyToMessageId };
  return request<Message>("/api/messages", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export interface SendMediaProgressCallbacks {
  onServerProgress?: (percent: number, loaded: number, total: number) => void;
  onServerUploadComplete?: () => void;
}

function classifyHttpUploadError(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { error?: string };
    if (parsed?.error) return parsed.error;
  } catch {
    // Non-JSON error response (e.g. reverse proxy HTML page)
  }

  switch (status) {
    case 400:
      return "Permintaan unggah tidak valid (HTTP 400).";
    case 401:
    case 403:
      return `Sesi login aplikasi tidak valid atau berakhir (HTTP ${status}). Silakan login ulang.`;
    case 413:
      return "Ukuran file terlalu besar untuk diunggah ke server (HTTP 413 Payload Too Large).";
    case 502:
      return "Server backend tidak merespons (HTTP 502 Bad Gateway).";
    case 503:
      return "WhatsApp sedang tidak terhubung atau layanan sibuk (HTTP 503).";
    case 504:
      return "Waktu tunggu server habis saat meneruskan ke WhatsApp API (HTTP 504 Gateway Timeout).";
    default:
      return `Gagal mengunggah file (HTTP ${status}).`;
  }
}

export function sendMediaMessageWithProgress(
  chatId: string,
  file: File,
  options?: {
    caption?: string;
    replyToMessageId?: string;
    uploadId?: string;
  },
  callbacks?: SendMediaProgressCallbacks
): Promise<ApiResponse<Message>> {
  return new Promise((resolve) => {
    const formData = new FormData();
    formData.append("chatId", chatId);
    formData.append("file", file);
    if (options?.caption) formData.append("caption", options.caption);
    if (options?.replyToMessageId) formData.append("replyToMessageId", options.replyToMessageId);
    if (options?.uploadId) formData.append("uploadId", options.uploadId);

    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${BASE_URL}/api/messages/media`, true);
    xhr.timeout = 180000; // 3 minutes

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        const percent = Math.min(100, Math.round((event.loaded / event.total) * 100));
        callbacks?.onServerProgress?.(percent, event.loaded, event.total);
      }
    };

    xhr.upload.onload = () => {
      callbacks?.onServerProgress?.(100, file.size, file.size);
      callbacks?.onServerUploadComplete?.();
    };

    xhr.onload = () => {
      const responseText = xhr.responseText || "";
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const parsed = JSON.parse(responseText) as ApiResponse<Message>;
          if (!parsed.success && !parsed.error) {
            parsed.error = "Server gagal memproses file.";
          }
          resolve(parsed);
        } catch {
          resolve({
            success: false,
            error: "Respons server tidak valid setelah mengunggah file.",
          });
        }
      } else {
        resolve({
          success: false,
          error: classifyHttpUploadError(xhr.status, responseText),
        });
      }
    };

    xhr.onerror = () => {
      resolve({
        success: false,
        error: "Koneksi ke server terputus saat mengunggah file. Periksa koneksi jaringan Anda.",
      });
    };

    xhr.ontimeout = () => {
      resolve({
        success: false,
        error: "Waktu unggah habis (timeout) saat menghubungi server.",
      });
    };

    xhr.onabort = () => {
      resolve({
        success: false,
        error: "Proses unggah dibatalkan.",
      });
    };

    xhr.send(formData);
  });
}

export async function sendMediaMessage(
  chatId: string,
  file: File,
  caption?: string,
  replyToMessageId?: string
) {
  return sendMediaMessageWithProgress(chatId, file, { caption, replyToMessageId });
}

export async function starMessage(chatId: string, messageId: string, isStarred: boolean) {
  return request(`/api/messages/${encodeURIComponent(messageId)}/star`, {
    method: "POST",
    body: JSON.stringify({ chatId, isStarred }),
  });
}

export async function deleteMessage(chatId: string, messageId: string) {
  const params = new URLSearchParams({ chatId });
  return request(`/api/messages/${encodeURIComponent(messageId)}?${params}`, {
    method: "DELETE",
  });
}

// ─── User Queries & Profile ───────────────────────────────────

export async function checkOnWhatsApp(phone: string) {
  const params = new URLSearchParams({ phone });
  return request<{ exists: boolean; jid: string }>(`/api/whatsapp/check-number?${params}`);
}

export async function getContacts() {
  return request<Contact[]>("/api/contacts");
}

export async function syncContacts() {
  return request<{ syncedChats: number; totalLidMappings: number; newlyMapped: number }>(
    "/api/whatsapp/sync-contacts",
    { method: "POST" }
  );
}

export async function getContactStatus(jid: string) {
  return request<{ status: string | null }>(`/api/contacts/${encodeURIComponent(jid)}/status`);
}

export async function getBusinessProfile(jid: string) {
  return request<any>(`/api/contacts/${encodeURIComponent(jid)}/business-profile`);
}

// ─── Statuses ─────────────────────────────────────────────────

import type { StatusSenderSummary } from "@/hooks/useStatuses";

export async function deleteStatus(id: string) {
  return request(`/api/statuses/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function clearAllStatuses() {
  return request("/api/statuses", { method: "DELETE" });
}

export async function getStatuses(limit = 50, before?: number) {
  return getMessages("status@broadcast", limit, before);
}

export async function deleteStatusesBySender(senderId: string) {
  const params = new URLSearchParams({ senderId });
  return request<{ deleted: number }>(`/api/statuses?${params}`, {
    method: "DELETE",
  });
}

/**
 * Fetches a lightweight list of status senders (grouped).
 * Returns senderId, senderName, statusCount, and latestTimestamp per sender.
 */
export async function getStatusSenderList() {
  return request<StatusSenderSummary[]>("/api/statuses/senders");
}

/**
 * Fetches all statuses for a specific sender (lazy loading).
 */
export async function getStatusesBySender(
  senderId: string,
  limit = 50,
  before?: number
) {
  const params = new URLSearchParams({
    senderId,
    limit: String(limit),
  });
  if (before) params.set("before", String(before));
  return request<Message[]>(`/api/statuses/by-sender?${params}`);
}

