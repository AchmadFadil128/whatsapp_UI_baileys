"use client";

import { useState, useRef, useCallback, useEffect, type KeyboardEvent } from "react";

import type { Message } from "@/types";
import { getSocket } from "@/lib/socket";
import { replaceMentionsWithNames } from "@/lib/message-formatter";
import {
  applyWhatsAppFormat,
  hasWhatsAppFormatting,
  type FormatAction,
} from "@/lib/composer-formatting";
import FormattedMessageText from "@/components/FormattedMessageText";
import { CloseIcon, DocumentIcon, EmojiIcon, PlusIcon, SendIcon, MicIcon } from "@/components/Icons";
import EmojiPicker from "@/components/EmojiPicker";

interface PendingAttachment {
  id: string;
  file: File;
  previewUrl: string | null;
}

interface MessageInputProps {
  chatId?: string;
  focusTrigger?: number;
  onSend: (text: string, files?: File[]) => void;
  disabled?: boolean;
  replyingTo?: Message | null;
  replySenderName?: string;
  onCancelReply?: () => void;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Message composition bar with auto-resize textarea, multi-photo/multi-file attachment strip,
 * clipboard image paste, and drag-and-drop support.
 * Enter to send, Shift+Enter for newline.
 */
export default function MessageInput({
  chatId,
  focusTrigger,
  onSend,
  disabled,
  replyingTo,
  replySenderName,
  onCancelReply,
}: MessageInputProps) {
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const typingTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const attachmentsRef = useRef<PendingAttachment[]>([]);

  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  // Revoke any remaining blob URLs on unmount
  useEffect(() => {
    return () => {
      for (const att of attachmentsRef.current) {
        if (att.previewUrl) URL.revokeObjectURL(att.previewUrl);
      }
    };
  }, []);

  const addFiles = useCallback((files: File[]) => {
    if (!files || files.length === 0) return;
    const nextItems: PendingAttachment[] = files.map((file, idx) => ({
      id: `${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 8)}`,
      file,
      previewUrl:
        file.type.startsWith("image/") || file.type.startsWith("video/")
          ? URL.createObjectURL(file)
          : null,
    }));
    setAttachments((prev) => [...prev, ...nextItems]);
    textareaRef.current?.focus();
  }, []);

  const notifyTyping = useCallback(() => {
    if (!chatId) return;
    const socket = getSocket();
    socket.emit("typing:start", chatId);
    if (typingTimeoutRef.current) {
      clearTimeout(typingTimeoutRef.current);
    }
    typingTimeoutRef.current = setTimeout(() => {
      socket.emit("typing:stop", chatId);
      typingTimeoutRef.current = null;
    }, 2500);
  }, [chatId]);

  // Auto-focus input when entering a chat, switching chats, or when clicking contacts
  useEffect(() => {
    if (!disabled && textareaRef.current) {
      const timer = setTimeout(() => {
        textareaRef.current?.focus();
      }, 50);
      return () => clearTimeout(timer);
    }
  }, [chatId, focusTrigger, disabled]);

  // Also auto-focus when replying to a message
  useEffect(() => {
    if (replyingTo && textareaRef.current) {
      textareaRef.current.focus();
    }
  }, [replyingTo]);

  const handleSend = useCallback(() => {
    const trimmed = text.trim();
    if ((!trimmed && attachments.length === 0) || disabled) return;

    if (chatId) {
      if (typingTimeoutRef.current) {
        clearTimeout(typingTimeoutRef.current);
        typingTimeoutRef.current = null;
      }
      getSocket().emit("typing:stop", chatId);
    }

    const filesToSend = attachments.length > 0 ? attachments.map((a) => a.file) : undefined;
    onSend(trimmed, filesToSend);

    for (const att of attachments) {
      if (att.previewUrl) URL.revokeObjectURL(att.previewUrl);
    }
    setText("");
    setAttachments([]);
    setShowEmojiPicker(false);

    // Reset textarea height
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  }, [text, attachments, disabled, onSend, chatId]);

  const handleInput = useCallback(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 120)}px`;
  }, []);

  const applyFormatAction = useCallback(
    (action: FormatAction) => {
      if (disabled) return;
      const textarea = textareaRef.current;
      const start = textarea?.selectionStart ?? text.length;
      const end = textarea?.selectionEnd ?? text.length;
      const next = applyWhatsAppFormat(text, start, end, action);
      setText(next.text);
      notifyTyping();

      requestAnimationFrame(() => {
        if (!textarea) return;
        textarea.focus();
        textarea.setSelectionRange(next.selectionStart, next.selectionEnd);
        handleInput();
      });
    },
    [disabled, text, notifyTyping, handleInput]
  );

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        handleSend();
        return;
      }

      if (e.ctrlKey || e.metaKey) {
        const key = e.key.toLowerCase();
        if (key === "b" && !e.shiftKey) {
          e.preventDefault();
          applyFormatAction("bold");
        } else if (key === "i" && !e.shiftKey) {
          e.preventDefault();
          applyFormatAction("italic");
        } else if (key === "x" && e.shiftKey) {
          e.preventDefault();
          applyFormatAction("strike");
        } else if (key === "e" && !e.shiftKey) {
          e.preventDefault();
          applyFormatAction("code");
        }
      }
    },
    [handleSend, applyFormatAction]
  );

  /**
   * Handles Ctrl+V paste events to attach one or more images directly from clipboard.
   */
  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const items = e.clipboardData?.items;
      if (!items) return;

      const pastedFiles: File[] = [];
      for (const item of Array.from(items)) {
        if (item.type.startsWith("image/")) {
          const blob = item.getAsFile();
          if (!blob) continue;

          const ext = blob.type.split("/")[1] || "png";
          const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
          const file = new File([blob], `clipboard-${timestamp}-${pastedFiles.length + 1}.${ext}`, {
            type: blob.type,
          });
          pastedFiles.push(file);
        }
      }

      if (pastedFiles.length > 0) {
        e.preventDefault();
        addFiles(pastedFiles);
      }
    },
    [addFiles]
  );

  const handleSelectEmoji = useCallback(
    (emoji: string) => {
      const textarea = textareaRef.current;
      if (!textarea) {
        setText((prev) => prev + emoji);
        return;
      }
      const start = textarea.selectionStart ?? text.length;
      const end = textarea.selectionEnd ?? text.length;
      const newText = text.slice(0, start) + emoji + text.slice(end);
      setText(newText);

      requestAnimationFrame(() => {
        textarea.focus();
        const nextPos = start + emoji.length;
        textarea.setSelectionRange(nextPos, nextPos);
        handleInput();
      });
    },
    [text, handleInput]
  );

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = e.target.files ? Array.from(e.target.files) : [];
    if (selected.length > 0) {
      addFiles(selected);
    }
    // Reset input so the same file(s) can be selected again if needed
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  const removeAttachment = (id: string) => {
    setAttachments((prev) => {
      const target = prev.find((a) => a.id === id);
      if (target?.previewUrl) {
        URL.revokeObjectURL(target.previewUrl);
      }
      return prev.filter((a) => a.id !== id);
    });
  };

  const clearAllAttachments = () => {
    for (const att of attachments) {
      if (att.previewUrl) URL.revokeObjectURL(att.previewUrl);
    }
    setAttachments([]);
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (e.dataTransfer.types.includes("Files")) {
      e.preventDefault();
      setIsDragOver(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
      setIsDragOver(false);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragOver(false);
    if (disabled) return;
    const dropped = e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
    if (dropped.length > 0) {
      addFiles(dropped);
    }
  };

  const allPhotos = attachments.length > 0 && attachments.every((a) => a.file.type.startsWith("image/"));
  const canSend = !disabled && (text.trim().length > 0 || attachments.length > 0);
  const showFormatPreview = hasWhatsAppFormatting(text);

  return (
    <div
      className={`message-input-container ${isDragOver ? "input-drop-active" : ""}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isDragOver && (
        <div className="input-drop-overlay">
          Lepaskan foto atau file di sini untuk melampirkan
        </div>
      )}

      {replyingTo && (
        <div className="input-reply-preview">
          <div className="input-reply-preview-content">
            <div className="input-reply-preview-sender">
              {replySenderName || (replyingTo.fromMe ? "You" : (replyingTo.pushName || replyingTo.senderId.split("@")[0]))}
            </div>
            <div className="input-reply-preview-text">
              {replyingTo.text
                ? replaceMentionsWithNames(
                    replyingTo.text,
                    (id) => replyingTo.mentions?.[id]
                  )
                : "Message"}
            </div>
          </div>
          <button
            className="input-reply-preview-close"
            onClick={onCancelReply}
            title="Cancel reply"
            aria-label="Cancel reply"
          >
            <CloseIcon size={20} />
          </button>
        </div>
      )}

      {/* Multi-Attachment Preview Strip */}
      {attachments.length > 0 && (
        <div className="input-attachments-bar">
          <div className="input-attachments-header">
            <span className="input-attachments-count">
              {attachments.length} {allPhotos ? "foto" : "file"} siap dikirim
              {attachments.length > 1 && text.trim() ? " (caption untuk item pertama)" : ""}
            </span>
            {attachments.length > 1 && (
              <button
                type="button"
                className="input-attachments-clear"
                onClick={clearAllAttachments}
              >
                Hapus semua
              </button>
            )}
          </div>
          <div className="input-attachments-strip">
            {attachments.map((att) => (
              <div key={att.id} className="input-attachment-item" title={`${att.file.name} (${formatFileSize(att.file.size)})`}>
                {att.previewUrl ? (
                  att.file.type.startsWith("video/") ? (
                    <video src={att.previewUrl} className="input-attachment-thumb" muted />
                  ) : (
                    <img src={att.previewUrl} alt={att.file.name} className="input-attachment-thumb" />
                  )
                ) : (
                  <div className="input-attachment-file-chip">
                    <DocumentIcon size={22} />
                    <div className="input-attachment-file-meta">
                      <span className="input-attachment-file-name">{att.file.name}</span>
                      <span className="input-attachment-file-size">{formatFileSize(att.file.size)}</span>
                    </div>
                  </div>
                )}
                <button
                  type="button"
                  className="input-attachment-remove"
                  onClick={() => removeAttachment(att.id)}
                  aria-label={`Remove ${att.file.name}`}
                >
                  <CloseIcon size={12} />
                </button>
              </div>
            ))}
            <button
              type="button"
              className="input-attachment-add"
              onClick={() => fileInputRef.current?.click()}
              title="Tambah foto atau file lain"
              aria-label="Add more photos or files"
            >
              <PlusIcon size={22} />
              <span>Tambah</span>
            </button>
          </div>
        </div>
      )}

      {showFormatPreview && (
        <div className="composer-format-preview" aria-label="Formatting preview">
          <span className="composer-format-preview-label">Preview:</span>
          <div className="composer-format-preview-body">
            <FormattedMessageText text={text} />
          </div>
        </div>
      )}

      <div className="composer-format-toolbar" role="toolbar" aria-label="Text formatting">
        <button
          type="button"
          className="composer-format-btn"
          title="Bold (Ctrl+B)"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => applyFormatAction("bold")}
          disabled={disabled}
        >
          <strong>B</strong>
        </button>
        <button
          type="button"
          className="composer-format-btn"
          title="Italic (Ctrl+I)"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => applyFormatAction("italic")}
          disabled={disabled}
        >
          <em>I</em>
        </button>
        <button
          type="button"
          className="composer-format-btn"
          title="Strikethrough (Ctrl+Shift+X)"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => applyFormatAction("strike")}
          disabled={disabled}
        >
          <s>S</s>
        </button>
        <button
          type="button"
          className="composer-format-btn"
          title="Monospace / Inline Code (Ctrl+E)"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => applyFormatAction("code")}
          disabled={disabled}
        >
          <code>&lt;/&gt;</code>
        </button>
        <button
          type="button"
          className="composer-format-btn"
          title="Code Block"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => applyFormatAction("codeblock")}
          disabled={disabled}
        >
          Code
        </button>
        <button
          type="button"
          className="composer-format-btn"
          title="Quote"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => applyFormatAction("quote")}
          disabled={disabled}
        >
          &ldquo;&rdquo;
        </button>
        <button
          type="button"
          className="composer-format-btn"
          title="Bulleted List"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => applyFormatAction("bullet")}
          disabled={disabled}
        >
          • List
        </button>
        <button
          type="button"
          className="composer-format-btn"
          title="Numbered List"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => applyFormatAction("numbered")}
          disabled={disabled}
        >
          1. List
        </button>
      </div>

      <div className="message-input-row">
        {showEmojiPicker && (
          <EmojiPicker
            onSelectEmoji={handleSelectEmoji}
            onClose={() => setShowEmojiPicker(false)}
          />
        )}
        <button
          id="emoji-picker-btn"
          className={`icon-btn compose-btn ${showEmojiPicker ? "active" : ""}`}
          type="button"
          title="Emoji"
          aria-label="Emoji"
          onClick={() => setShowEmojiPicker((prev) => !prev)}
          disabled={disabled}
        >
          <EmojiIcon size={24} />
        </button>
        {/* Attach Button */}
        <button
          id="attach-btn"
          className="icon-btn compose-btn"
          onClick={() => fileInputRef.current?.click()}
          disabled={disabled}
          title="Lampirkan foto atau file (bisa pilih beberapa sekaligus)"
          aria-label="Attach files"
        >
          <PlusIcon size={24} />
        </button>
        <input
          type="file"
          multiple
          ref={fileInputRef}
          style={{ display: "none" }}
          onChange={handleFileChange}
        />

        <div className="message-input-wrapper">
          <textarea
            id="message-input"
            ref={textareaRef}
            className="message-input"
            placeholder={
              attachments.length > 1
                ? "Tambahkan caption untuk foto pertama (opsional)"
                : attachments.length === 1
                ? "Tambahkan caption (opsional)"
                : "Type a message"
            }
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              handleInput();
              notifyTyping();
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            rows={1}
            disabled={disabled}
          />
        </div>

        <button
          id="send-btn"
          className="icon-btn compose-btn send-button"
          onClick={handleSend}
          disabled={!canSend}
          aria-label={canSend ? "Send message" : "Voice message (not supported)"}
          title={
            canSend
              ? attachments.length > 1
                ? `Kirim ${attachments.length} ${allPhotos ? "foto" : "file"}`
                : "Send"
              : "Type a message to send"
          }
        >
          {canSend ? <SendIcon size={24} /> : <MicIcon size={24} />}
        </button>
      </div>
    </div>
  );
}
