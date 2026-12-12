"use client";

import { useEffect, useLayoutEffect, useRef, useMemo, useState, useCallback } from "react";
import type { Message, Chat, MediaUploadItem, TypingEvent, MessageEvent } from "@/types";
import { getSocket } from "@/lib/socket";
import MessageBubble from "@/components/MessageBubble";
import MessageInput from "@/components/MessageInput";
import {
  BackIcon,
  PencilIcon,
  LockIcon,
  UserIcon,
  GroupIcon,
  ChatsIcon,
  ChevronDownIcon,
  CloseIcon,
  DocumentIcon,
} from "@/components/Icons";

interface ChatWindowProps {
  chat: Chat | null;
  messages: Message[];
  aliases?: Record<string, string>;
  contactsMap?: Record<string, string>;
  isLoading: boolean;
  hasMore: boolean;
  highlightedMessageId?: string | null;
  focusTrigger?: number;
  uploads?: MediaUploadItem[];
  onRetryUpload?: (uploadId: string) => void;
  onDismissUpload?: (uploadId: string) => void;
  onSendMessage: (text: string, files?: File[], replyToMessageId?: string) => void;
  onLoadMore: () => void;
  onJumpToMessage?: (messageId: string) => void;
  onBack?: () => void;
  onRename?: (newName: string) => void;
  onToggleStar?: (messageId: string) => void;
  onDeleteMessage?: (messageId: string) => void;
}

function formatUploadBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Right panel: message area with header, scrollable message list,
 * date separators, and message input bar.
 */
export default function ChatWindow({
  chat,
  messages,
  aliases,
  contactsMap,
  isLoading,
  hasMore,
  highlightedMessageId,
  focusTrigger,
  uploads = [],
  onRetryUpload,
  onDismissUpload,
  onSendMessage,
  onLoadMore,
  onJumpToMessage,
  onBack,
  onRename,
  onToggleStar,
  onDeleteMessage,
}: ChatWindowProps) {
  const [isEditingName, setIsEditingName] = useState(false);
  const [editNameValue, setEditNameValue] = useState("");
  const [replyingTo, setReplyingTo] = useState<Message | null>(null);
  const [localHighlightedId, setLocalHighlightedId] = useState<string | null>(null);
  const [showScrollBottomBtn, setShowScrollBottomBtn] = useState(false);
  const [typingUsers, setTypingUsers] = useState<Record<string, string>>({});
  const typingTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  // Resolve human-readable participant/contact name
  const resolveSenderName = useCallback(
    (senderJid: string): string | undefined => {
      if (!senderJid) return undefined;
      if (senderJid === "me") return "You";

      // 1. In a 1-on-1 chat, the other participant is the chat contact
      if (!chat?.isGroup && chat?.name) {
        return chat.name;
      }

      const cleanJid = senderJid.replace(/:(\d+)/, "");
      const phoneDigits = senderJid.split("@")[0].split(":")[0];

      // 2. Custom alias if set
      if (aliases) {
        if (aliases[senderJid]) return aliases[senderJid];
        if (aliases[cleanJid]) return aliases[cleanJid];
        if (aliases[phoneDigits]) return aliases[phoneDigits];
      }

      // 3. Saved contact name from contacts map (address book)
      if (contactsMap) {
        if (contactsMap[senderJid]) return contactsMap[senderJid];
        if (contactsMap[cleanJid]) return contactsMap[cleanJid];
        if (contactsMap[phoneDigits]) return contactsMap[phoneDigits];
        if (contactsMap[`${phoneDigits}@s.whatsapp.net`]) return contactsMap[`${phoneDigits}@s.whatsapp.net`];
      }

      // 4. Search loaded messages for a resolved senderName from this participant
      const found = messages.find(
        (m) =>
          (m.senderId === senderJid || m.senderId === cleanJid) &&
          m.senderName &&
          m.senderName !== senderJid &&
          m.senderName !== cleanJid &&
          m.senderName !== phoneDigits
      );
      if (found?.senderName) {
        return found.senderName.trim();
      }

      // 5. Search loaded messages for a pushName
      const pushFound = messages.find(
        (m) =>
          (m.senderId === senderJid || m.senderId === cleanJid) &&
          m.pushName &&
          m.pushName.trim().length > 0
      );
      if (pushFound?.pushName) {
        return pushFound.pushName.trim();
      }

      return undefined;
    },
    [chat?.isGroup, chat?.name, aliases, contactsMap, messages]
  );

  // Resolve contact name for @mentions (always looks up the mentioned contact, not chat name)
  const resolveMentionName = useCallback(
    (mentionId: string): string | undefined => {
      if (!mentionId) return undefined;
      const cleanId = mentionId.replace(/:(\d+)/, "");
      const digits = cleanId.split("@")[0];

      if (aliases) {
        if (aliases[mentionId]) return aliases[mentionId];
        if (aliases[cleanId]) return aliases[cleanId];
        if (aliases[digits]) return aliases[digits];
        if (aliases[`${digits}@s.whatsapp.net`]) return aliases[`${digits}@s.whatsapp.net`];
        if (aliases[`${digits}@lid`]) return aliases[`${digits}@lid`];
      }

      if (contactsMap) {
        if (contactsMap[mentionId]) return contactsMap[mentionId];
        if (contactsMap[cleanId]) return contactsMap[cleanId];
        if (contactsMap[digits]) return contactsMap[digits];
        if (contactsMap[`${digits}@s.whatsapp.net`]) return contactsMap[`${digits}@s.whatsapp.net`];
        if (contactsMap[`${digits}@lid`]) return contactsMap[`${digits}@lid`];
      }

      // Check loaded messages for senderName or pushName matching this mention ID
      const found = messages.find(
        (m) =>
          (m.senderId === mentionId ||
            m.senderId === `${digits}@s.whatsapp.net` ||
            m.senderId === `${digits}@lid` ||
            m.senderId.split("@")[0] === digits) &&
          m.senderName &&
          m.senderName !== m.senderId &&
          m.senderName !== digits
      );
      if (found?.senderName) return found.senderName.trim();

      const pushFound = messages.find(
        (m) =>
          (m.senderId === mentionId ||
            m.senderId === `${digits}@s.whatsapp.net` ||
            m.senderId === `${digits}@lid` ||
            m.senderId.split("@")[0] === digits) &&
          m.pushName &&
          m.pushName.trim().length > 0
      );
      if (pushFound?.pushName) return pushFound.pushName.trim();

      return undefined;
    },
    [aliases, contactsMap, messages]
  );

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const isFirstLoadRef = useRef(true);
  const isAtBottomRef = useRef(true);
  const prevMessagesRef = useRef<Message[]>([]);
  const prependScrollInfoRef = useRef<{ prevScrollHeight: number; prevScrollTop: number } | null>(null);

  // Subscribe to typing presence updates for active chat (with 12s auto-clear & incoming message clear)
  useEffect(() => {
    const timers = typingTimersRef.current;
    for (const timer of timers.values()) {
      clearTimeout(timer);
    }
    timers.clear();
    setTypingUsers({});

    if (!chat?.id) return;
    const activeId = chat.id;
    const socket = getSocket();

    const subscribe = () => {
      socket.emit("presence:subscribe", { chatId: activeId });
    };
    subscribe();

    const handleTypingUpdated = (data: TypingEvent) => {
      if (data.chatId !== activeId) return;
      const existingTimer = timers.get(data.senderId);
      if (existingTimer) {
        clearTimeout(existingTimer);
        timers.delete(data.senderId);
      }

      if (data.isTyping) {
        const displayName =
          (data.senderName && data.senderName.trim()) ||
          resolveSenderName(data.senderId) ||
          data.senderId.split("@")[0];
        const timer = setTimeout(() => {
          timers.delete(data.senderId);
          setTypingUsers((prev) => {
            if (!(data.senderId in prev)) return prev;
            const next = { ...prev };
            delete next[data.senderId];
            return next;
          });
        }, 12000);
        timers.set(data.senderId, timer);

        setTypingUsers((prev) => ({
          ...prev,
          [data.senderId]: displayName,
        }));
      } else {
        setTypingUsers((prev) => {
          if (!(data.senderId in prev)) return prev;
          const next = { ...prev };
          delete next[data.senderId];
          return next;
        });
      }
    };

    const handleIncomingMessage = (data: MessageEvent) => {
      if (data.message.chatId !== activeId || data.message.fromMe) return;
      if (chat.isGroup) {
        const sid = data.message.senderId;
        const timer = timers.get(sid);
        if (timer) {
          clearTimeout(timer);
          timers.delete(sid);
        }
        setTypingUsers((prev) => {
          if (!(sid in prev)) return prev;
          const next = { ...prev };
          delete next[sid];
          return next;
        });
      } else {
        for (const timer of timers.values()) {
          clearTimeout(timer);
        }
        timers.clear();
        setTypingUsers({});
      }
    };

    socket.on("connect", subscribe);
    socket.on("typing:updated", handleTypingUpdated);
    socket.on("message:received", handleIncomingMessage);

    return () => {
      socket.off("connect", subscribe);
      socket.off("typing:updated", handleTypingUpdated);
      socket.off("message:received", handleIncomingMessage);
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, [chat?.id, chat?.isGroup, resolveSenderName]);

  // Reset scroll and state when chat changes
  useEffect(() => {
    isFirstLoadRef.current = true;
    isAtBottomRef.current = true;
    setShowScrollBottomBtn(false);
    prevMessagesRef.current = [];
    setReplyingTo(null);
    prependScrollInfoRef.current = null;
    setLocalHighlightedId(null);
  }, [chat?.id]);

  // Handle messages scroll position adjustments
  useLayoutEffect(() => {
    const container = messagesContainerRef.current;
    if (!container || messages.length === 0) return;

    const prev = prevMessagesRef.current;
    const currentFirstId = messages[0]?.id;
    const currentLastId = messages[messages.length - 1]?.id;

    // Case 1: First load of a chat
    if (isFirstLoadRef.current) {
      if (highlightedMessageId) {
        const el = document.getElementById(`msg-${highlightedMessageId}`);
        if (el) {
          el.scrollIntoView({ block: "center" });
        }
      } else {
        container.scrollTop = container.scrollHeight;
      }
      isFirstLoadRef.current = false;
      isAtBottomRef.current = true;
      setShowScrollBottomBtn(false);
      prevMessagesRef.current = messages;
      return;
    }

    // Case 2: Older messages prepended (infinite scroll / load more)
    const isPrepend =
      prev.length > 0 &&
      messages.length > prev.length &&
      currentFirstId !== prev[0]?.id;

    if (isPrepend) {
      if (prependScrollInfoRef.current) {
        const { prevScrollHeight, prevScrollTop } = prependScrollInfoRef.current;
        const heightDiff = container.scrollHeight - prevScrollHeight;
        container.scrollTop = prevScrollTop + heightDiff;
        prependScrollInfoRef.current = null;
      } else {
        const oldFirstEl = document.getElementById(`msg-${prev[0]?.id}`);
        if (oldFirstEl) {
          oldFirstEl.scrollIntoView({ block: "start" });
        }
      }
      prevMessagesRef.current = messages;
      return;
    }

    // Case 3: Message appended (new message received or sent)
    const isAppend =
      prev.length > 0 &&
      messages.length > prev.length &&
      currentLastId !== prev[prev.length - 1]?.id;

    if (isAppend) {
      const lastMsg = messages[messages.length - 1];
      const isSentByMe = lastMsg?.fromMe;

      // If sent by me, or if user was already at the bottom: scroll to bottom
      // If user is scrolled up: DO NOT scroll down automatically!
      if (isSentByMe || isAtBottomRef.current) {
        messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
        isAtBottomRef.current = true;
        setShowScrollBottomBtn(false);
      } else {
        setShowScrollBottomBtn(true);
      }
      prevMessagesRef.current = messages;
      return;
    }

    // Case 4: Other message updates (status change, etc.)
    prevMessagesRef.current = messages;
  }, [messages, highlightedMessageId]);

  // Scroll to highlighted message when jumping from search or reply
  useEffect(() => {
    if (highlightedMessageId && messages.length > 0) {
      const timer = setTimeout(() => {
        const el = document.getElementById(`msg-${highlightedMessageId}`);
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      }, 150);
      return () => clearTimeout(timer);
    }
  }, [highlightedMessageId, messages]);

  // Listen to scroll events on messages container
  useEffect(() => {
    const container = messagesContainerRef.current;
    if (!container) return;

    function handleScroll() {
      if (!container) return;
      const threshold = 120;
      const atBottom =
        container.scrollHeight - container.scrollTop - container.clientHeight <= threshold;
      isAtBottomRef.current = atBottom;
      setShowScrollBottomBtn(!atBottom);

      // Check if user scrolled near the top (< 100px) and more messages can be loaded
      if (container.scrollTop < 100 && hasMore && !isLoading) {
        prependScrollInfoRef.current = {
          prevScrollHeight: container.scrollHeight,
          prevScrollTop: container.scrollTop,
        };
        onLoadMore();
      }
    }

    container.addEventListener("scroll", handleScroll, { passive: true });
    return () => container.removeEventListener("scroll", handleScroll);
  }, [hasMore, isLoading, onLoadMore]);

  // Jump to quoted message handler
  const handleQuotedClick = useCallback(
    (targetId: string) => {
      const el = document.getElementById(`msg-${targetId}`);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        setLocalHighlightedId(targetId);
        setTimeout(() => {
          setLocalHighlightedId((curr) => (curr === targetId ? null : curr));
        }, 2200);
        return;
      }

      // Not loaded in view: delegate to parent to load and center
      if (onJumpToMessage) {
        onJumpToMessage(targetId);
      }
    },
    [onJumpToMessage]
  );

  // Group messages by date for date separators
  const messagesWithDates = useMemo(() => {
    const result: Array<{ type: "date"; label: string } | { type: "message"; message: Message }> = [];
    let lastDate = "";

    const validMessages = messages.filter(
      (msg) =>
        msg &&
        msg.type !== "unknown" &&
        msg.type !== "reaction" &&
        Boolean(msg.type) &&
        msg.text !== "Unsupported message" &&
        !msg.text?.startsWith("[Event:")
    );

    for (const msg of validMessages) {
      const date = new Date(msg.timestamp * 1000);
      const dateStr = date.toLocaleDateString([], {
        year: "numeric",
        month: "long",
        day: "numeric",
      });

      if (dateStr !== lastDate) {
        result.push({ type: "date", label: dateStr });
        lastDate = dateStr;
      }

      result.push({ type: "message", message: msg });
    }

    return result;
  }, [messages]);

  // Empty state when no chat is selected
  if (!chat) {
    return (
      <div className="chat-window chat-window-empty">
        <div className="empty-state">
          <div className="empty-state-icon">
            <ChatsIcon size={56} />
          </div>
          <h3>WhatsApp for Desktop</h3>
          <p>
            Send and receive messages without keeping your phone online.
            <br />
            Select a chat from the list to start messaging.
          </p>
        </div>
        <div className="empty-state-footer">
          <LockIcon size={14} />
          Your personal messages are end-to-end encrypted
        </div>
      </div>
    );
  }

  const isGroup = chat.id.endsWith("@g.us");
  const activeHighlightId = localHighlightedId || highlightedMessageId;

  return (
    <div className="chat-window">
      {/* Chat Header */}
      <div className="chat-header">
        {onBack && (
          <button
            className="icon-btn chat-header-back"
            onClick={onBack}
            aria-label="Back to chats"
          >
            <BackIcon size={22} />
          </button>
        )}
        <div className="chat-header-avatar">
          {chat.profilePicUrl || `/api/chats/${encodeURIComponent(chat.id)}/avatar?redirect=true` ? (
            <img
              src={chat.profilePicUrl || `/api/chats/${encodeURIComponent(chat.id)}/avatar?redirect=true`}
              alt={chat.name}
              onError={(e) => {
                (e.currentTarget as HTMLElement).style.display = "none";
              }}
            />
          ) : isGroup ? (
            <GroupIcon size={24} />
          ) : (
            <UserIcon size={26} />
          )}
        </div>
        <div className="chat-header-info" style={{ display: "flex", flexDirection: "column", flex: 1, minWidth: 0 }}>
          {isEditingName ? (
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <input
                type="text"
                value={editNameValue}
                onChange={(e) => setEditNameValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    onRename?.(editNameValue);
                    setIsEditingName(false);
                  } else if (e.key === "Escape") {
                    setIsEditingName(false);
                  }
                }}
                autoFocus
                className="chat-header-rename-input"
              />
              <button
                className="btn btn-primary"
                style={{ padding: "4px 8px", fontSize: "0.9rem" }}
                onClick={() => {
                  onRename?.(editNameValue);
                  setIsEditingName(false);
                }}
              >
                Save
              </button>
              <button
                className="btn btn-ghost"
                style={{ padding: "4px 8px", fontSize: "0.9rem" }}
                onClick={() => setIsEditingName(false)}
              >
                Cancel
              </button>
            </div>
          ) : (
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <div className="chat-header-name" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {chat.name}
              </div>
              <button
                className="icon-btn chat-header-rename-btn"
                title="Rename chat (local only)"
                aria-label="Rename chat"
                onClick={() => {
                  setEditNameValue(chat.name || "");
                  setIsEditingName(true);
                }}
              >
                <PencilIcon size={16} />
              </button>
            </div>
          )}
          {(() => {
            const typers = Object.values(typingUsers).filter(Boolean);
            if (typers.length === 0) return null;
            const label = !isGroup
              ? "typing…"
              : typers.length === 1
              ? `${typers[0]} is typing…`
              : `${typers.length} people are typing…`;
            return (
              <div className="chat-header-status chat-header-typing">
                {label}
              </div>
            );
          })()}
        </div>
      </div>

      {/* Messages */}
      <div className="messages-container" ref={messagesContainerRef}>
        {!hasMore && !isLoading && (
          <div className="encryption-notice">
            <LockIcon size={12} />
            <span>
              Messages are end-to-end encrypted. No one outside of this chat,
              not even WhatsApp, can read or listen to them.
            </span>
          </div>
        )}

        {isLoading && messages.length === 0 && (
          <div
            style={{
              display: "flex",
              justifyContent: "center",
              padding: "20px",
            }}
          >
            <div className="spinner spinner-sm" />
          </div>
        )}

        {hasMore && messages.length > 0 && (
          <div
            style={{
              display: "flex",
              justifyContent: "center",
              padding: "12px",
            }}
          >
            {isLoading ? (
              <div className="spinner spinner-sm" />
            ) : (
              <button
                className="btn btn-ghost"
                onClick={() => {
                  if (messagesContainerRef.current) {
                    prependScrollInfoRef.current = {
                      prevScrollHeight: messagesContainerRef.current.scrollHeight,
                      prevScrollTop: messagesContainerRef.current.scrollTop,
                    };
                  }
                  onLoadMore();
                }}
                style={{ fontSize: "0.8rem" }}
              >
                Load older messages
              </button>
            )}
          </div>
        )}

        {messagesWithDates.map((item, i) => {
          if (item.type === "date") {
            return (
              <div key={`date-${i}`} className="date-separator">
                <span className="date-separator-label">{item.label}</span>
              </div>
            );
          }

          return (
            <MessageBubble
              key={item.message.id}
              message={item.message}
              showSender={isGroup}
              chatName={chat.name}
              resolveSenderName={resolveSenderName}
              resolveMentionName={resolveMentionName}
              onReply={() => setReplyingTo(item.message)}
              onQuotedClick={handleQuotedClick}
              onToggleStar={onToggleStar ? () => onToggleStar(item.message.id) : undefined}
              onDelete={onDeleteMessage ? () => onDeleteMessage(item.message.id) : undefined}
              isHighlighted={item.message.id === activeHighlightId}
            />
          );
        })}

        <div ref={messagesEndRef} />
      </div>

      {/* Floating Scroll to Bottom button */}
      {showScrollBottomBtn && (
        <button
          className="scroll-bottom-btn"
          onClick={() => {
            messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
            isAtBottomRef.current = true;
            setShowScrollBottomBtn(false);
          }}
          title="Scroll to bottom"
          aria-label="Scroll to bottom"
        >
          <ChevronDownIcon size={20} />
        </button>
      )}

      {/* 2-Stage Media Upload Progress Tray */}
      {uploads.length > 0 && (
        <div className="upload-progress-tray" role="status" aria-live="polite">
          {uploads.length > 1 && (
            <div className="upload-tray-summary">
              <span>
                Mengunggah {uploads.length} file ·{" "}
                {uploads.filter((u) => u.stage === "completed").length} selesai
                {uploads.some((u) => u.stage === "failed")
                  ? ` · ${uploads.filter((u) => u.stage === "failed").length} gagal`
                  : ""}
              </span>
            </div>
          )}
          {uploads.map((item) => {
            const totalPercent =
              item.stage === "completed"
                ? 100
                : item.stage === "uploading_to_server"
                ? Math.round(item.serverProgress * 0.5)
                : item.stage === "uploading_to_whatsapp"
                ? Math.min(99, 50 + Math.round(item.whatsappProgress * 0.5))
                : Math.round(item.serverProgress * 0.5);

            const stageHeadline =
              item.stage === "uploading_to_server"
                ? `Tahap 1/2 · Upload ke Server (${item.serverProgress}%)`
                : item.stage === "uploading_to_whatsapp"
                ? `Tahap 2/2 · Kirim ke WhatsApp API (${item.whatsappProgress}%)`
                : item.stage === "completed"
                ? "Terkirim ke WhatsApp ✓"
                : "Gagal mengirim file";

            const serverPillState =
              item.stage === "uploading_to_server"
                ? "active"
                : item.stage === "failed" && item.serverProgress < 100
                ? "error"
                : "done";

            const waPillState =
              item.stage === "uploading_to_whatsapp"
                ? "active"
                : item.stage === "completed"
                ? "done"
                : item.stage === "failed" && item.serverProgress >= 100
                ? "error"
                : "pending";

            return (
              <div key={item.id} className={`upload-item stage-${item.stage}`}>
                <div className="upload-item-thumb-wrap">
                  {item.previewUrl ? (
                    <img src={item.previewUrl} alt={item.fileName} className="upload-item-thumb" />
                  ) : (
                    <div className="upload-item-icon">
                      <DocumentIcon size={20} />
                    </div>
                  )}
                </div>

                <div className="upload-item-body">
                  <div className="upload-item-top">
                    <span className="upload-item-name" title={item.fileName}>
                      {item.fileName}
                    </span>
                    <span className="upload-item-size">{formatUploadBytes(item.fileSize)}</span>
                  </div>

                  <div className="upload-item-stages">
                    <span className={`upload-stage-pill ${serverPillState}`}>
                      1. Server {serverPillState === "done" ? "✓" : serverPillState === "active" ? `${item.serverProgress}%` : serverPillState === "error" ? "✕" : ""}
                    </span>
                    <span className="upload-stage-arrow">→</span>
                    <span className={`upload-stage-pill ${waPillState}`}>
                      2. WhatsApp API {waPillState === "done" ? "✓" : waPillState === "active" ? `${item.whatsappProgress}%` : waPillState === "error" ? "✕" : "Menunggu"}
                    </span>
                  </div>

                  {item.stage !== "failed" ? (
                    <>
                      <div className="upload-progress-track">
                        <div
                          className={`upload-progress-fill ${item.stage}`}
                          style={{ width: `${Math.max(4, totalPercent)}%` }}
                        />
                      </div>
                      <div className="upload-item-detail">
                        {item.detail || stageHeadline}
                      </div>
                    </>
                  ) : (
                    <div className="upload-item-error">
                      <span className="upload-error-reason">
                        Alasan: {item.error || "Terjadi kesalahan saat mengunggah file."}
                      </span>
                      <div className="upload-error-actions">
                        {onRetryUpload && (
                          <button
                            type="button"
                            className="upload-retry-btn"
                            onClick={() => onRetryUpload(item.id)}
                          >
                            Coba Lagi
                          </button>
                        )}
                        {onDismissUpload && (
                          <button
                            type="button"
                            className="upload-dismiss-btn"
                            onClick={() => onDismissUpload(item.id)}
                            aria-label="Tutup notifikasi gagal"
                          >
                            Tutup
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {onDismissUpload && item.stage !== "failed" && (
                  <button
                    type="button"
                    className="upload-close-icon"
                    onClick={() => onDismissUpload(item.id)}
                    aria-label="Sembunyikan"
                  >
                    <CloseIcon size={14} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Message Input */}
      <MessageInput
        chatId={chat.id}
        focusTrigger={focusTrigger}
        onSend={(text, files) => {
          onSendMessage(text, files, replyingTo?.id);
          setReplyingTo(null);
        }}
        replyingTo={replyingTo}
        replySenderName={
          replyingTo
            ? replyingTo.fromMe
              ? "You"
              : !chat.isGroup && chat.name
              ? chat.name
              : (replyingTo.senderName && !replyingTo.senderName.endsWith("@g.us")
                  ? replyingTo.senderName
                  : resolveSenderName(replyingTo.senderId) ||
                    replyingTo.pushName ||
                    (replyingTo.senderId.endsWith("@g.us") ? "Member" : replyingTo.senderId.split("@")[0]))
            : undefined
        }
        onCancelReply={() => setReplyingTo(null)}
      />
    </div>
  );
}
