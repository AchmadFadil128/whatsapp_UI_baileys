import { NextRequest, NextResponse } from "next/server";
import { whatsappService } from "@/server/services/whatsapp.service";
import type { ApiResponse, Message } from "@/types";

const MAX_MEDIA_SIZE_BYTES = 100 * 1024 * 1024; // 100 MB safety cap

function formatWhatsAppUploadError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error || "Unknown error");
  const lower = raw.toLowerCase();

  if (lower.includes("not connected") || lower.includes("belum terhubung") || lower.includes("connection closed")) {
    return "Koneksi WhatsApp terputus saat mengirim media. Pastikan sesi WhatsApp aktif lalu coba lagi.";
  }
  if (lower.includes("timed out") || lower.includes("timeout")) {
    return "Waktu pengiriman ke WhatsApp API habis (timeout). Cek koneksi server ke WhatsApp lalu coba lagi.";
  }
  if (lower.includes("413") || lower.includes("too large") || lower.includes("file size")) {
    return "Ukuran file ditolak oleh WhatsApp API karena melebihi batas maksimum.";
  }
  if (lower.includes("media upload") || lower.includes("upload")) {
    return `Gagal mengunggah media ke server WhatsApp: ${raw}`;
  }
  return `Gagal mengirim ke WhatsApp API: ${raw}`;
}

/**
 * POST /api/messages/media
 * Sends a media message (image, video, audio, document) via FormData upload.
 * Fields: chatId (string), file (File), caption? (string), replyToMessageId? (string), uploadId? (string)
 */
export async function POST(
  request: NextRequest
): Promise<NextResponse<ApiResponse<Message>>> {
  let uploadId: string | undefined;
  let chatId = "";

  try {
    const formData = await request.formData();
    chatId = (formData.get("chatId") as string) || "";
    const file = formData.get("file") as File | null;
    const caption = (formData.get("caption") as string) || undefined;
    const replyToMessageId = (formData.get("replyToMessageId") as string) || undefined;
    uploadId = (formData.get("uploadId") as string) || undefined;

    if (!chatId || !file) {
      const reason = "Parameter chatId dan file wajib diisi.";
      if (uploadId) {
        whatsappService.emitMediaUploadProgress({
          uploadId,
          chatId,
          stage: "failed",
          progress: 0,
          error: reason,
        });
      }
      return NextResponse.json(
        { success: false, error: reason },
        { status: 400 }
      );
    }

    if (file.size === 0) {
      const reason = `File "${file.name}" kosong (0 byte) dan tidak dapat dikirim.`;
      if (uploadId) {
        whatsappService.emitMediaUploadProgress({
          uploadId,
          chatId,
          stage: "failed",
          progress: 0,
          error: reason,
        });
      }
      return NextResponse.json(
        { success: false, error: reason },
        { status: 400 }
      );
    }

    if (file.size > MAX_MEDIA_SIZE_BYTES) {
      const sizeMb = (file.size / (1024 * 1024)).toFixed(1);
      const reason = `Ukuran file "${file.name}" (${sizeMb} MB) melebihi batas maksimum 100 MB.`;
      if (uploadId) {
        whatsappService.emitMediaUploadProgress({
          uploadId,
          chatId,
          stage: "failed",
          progress: 0,
          error: reason,
        });
      }
      return NextResponse.json(
        { success: false, error: reason },
        { status: 413 }
      );
    }

    if (!whatsappService.isConnected()) {
      const reason = "WhatsApp sedang tidak terhubung. Hubungkan ulang sesi WhatsApp terlebih dahulu.";
      if (uploadId) {
        whatsappService.emitMediaUploadProgress({
          uploadId,
          chatId,
          stage: "failed",
          progress: 0,
          error: reason,
        });
      }
      return NextResponse.json(
        { success: false, error: reason },
        { status: 503 }
      );
    }

    if (uploadId) {
      whatsappService.emitMediaUploadProgress({
        uploadId,
        chatId,
        stage: "uploading_to_whatsapp",
        progress: 10,
        detail: "File diterima server, meneruskan ke WhatsApp API...",
      });
    }

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const mimetype = file.type || "application/octet-stream";
    const fileName = file.name || undefined;

    const message = await whatsappService.sendMediaMessage(
      chatId,
      buffer,
      mimetype,
      fileName,
      caption,
      replyToMessageId,
      uploadId
    );

    if (!message) {
      const reason = "WhatsApp API tidak mengembalikan konfirmasi pesan terkirim.";
      if (uploadId) {
        whatsappService.emitMediaUploadProgress({
          uploadId,
          chatId,
          stage: "failed",
          progress: 0,
          error: reason,
        });
      }
      return NextResponse.json(
        { success: false, error: reason },
        { status: 502 }
      );
    }

    return NextResponse.json({
      success: true,
      data: message,
    });
  } catch (error) {
    const reason = formatWhatsAppUploadError(error);
    if (uploadId) {
      whatsappService.emitMediaUploadProgress({
        uploadId,
        chatId,
        stage: "failed",
        progress: 0,
        error: reason,
      });
    }
    return NextResponse.json(
      {
        success: false,
        error: reason,
      },
      { status: 500 }
    );
  }
}
