import { NextRequest, NextResponse } from "next/server";
import { createLogger } from "@/server/lib/logger";
import {
  assembleUploadChunks,
  cleanupUploadDir,
  sanitizeUploadId,
} from "@/server/lib/chunked-upload";
import { whatsappService } from "@/server/services/whatsapp.service";
import type { ApiResponse, Message } from "@/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const logger = createLogger("media-complete-api");

interface CompleteUploadBody {
  uploadId?: string;
  chatId?: string;
  fileName?: string;
  mimetype?: string;
  totalChunks?: number;
  caption?: string;
  replyToMessageId?: string;
}

function formatUploadCompleteError(error: unknown): { message: string; status: number } {
  const raw = error instanceof Error ? error.message : String(error || "Unknown error");
  const lower = raw.toLowerCase();

  if (lower.includes("missing upload chunk") || lower.includes("invalid") || lower.includes("empty")) {
    return { message: raw, status: 400 };
  }
  if (lower.includes("exceeds maximum") || lower.includes("413") || lower.includes("too large")) {
    return {
      message: "Ukuran file terlalu besar atau ditolak oleh WhatsApp API.",
      status: 413,
    };
  }
  if (lower.includes("not connected") || lower.includes("belum terhubung") || lower.includes("connection closed")) {
    return {
      message: "Koneksi WhatsApp terputus saat mengirim media. Pastikan sesi WhatsApp aktif lalu coba lagi.",
      status: 503,
    };
  }
  if (lower.includes("timed out") || lower.includes("timeout")) {
    return {
      message: "Waktu pengiriman ke WhatsApp API habis (timeout). Cek koneksi server ke WhatsApp lalu coba lagi.",
      status: 504,
    };
  }
  return {
    message: `Gagal mengirim media ke WhatsApp API: ${raw}`,
    status: 500,
  };
}

/**
 * POST /api/messages/media/complete
 * Assembles previously uploaded chunks on disk and streams the file to Baileys.
 */
export async function POST(
  request: NextRequest
): Promise<NextResponse<ApiResponse<Message>>> {
  let uploadId = "";
  let chatId = "";

  try {
    const body = (await request.json()) as CompleteUploadBody;
    uploadId = body.uploadId ? sanitizeUploadId(body.uploadId) : "";
    chatId = (body.chatId || "").trim();
    const totalChunks = Number(body.totalChunks);
    const fileName = body.fileName?.trim() || undefined;
    const mimetype = body.mimetype?.trim() || "application/octet-stream";
    const caption = body.caption?.trim() || undefined;
    const replyToMessageId = body.replyToMessageId?.trim() || undefined;

    if (!uploadId || !chatId || !Number.isInteger(totalChunks) || totalChunks < 1) {
      return NextResponse.json(
        { success: false, error: "Parameter uploadId, chatId, dan totalChunks wajib diisi." },
        { status: 400 }
      );
    }

    if (!whatsappService.isConnected()) {
      const reason = "WhatsApp sedang tidak terhubung. Hubungkan ulang sesi WhatsApp terlebih dahulu.";
      whatsappService.emitMediaUploadProgress({
        uploadId,
        chatId,
        stage: "failed",
        progress: 0,
        error: reason,
      });
      return NextResponse.json(
        { success: false, error: reason },
        { status: 503 }
      );
    }

    whatsappService.emitMediaUploadProgress({
      uploadId,
      chatId,
      stage: "uploading_to_whatsapp",
      progress: 35,
      detail: "Menggabungkan potongan file di server...",
    });

    const { filePath, totalSize } = await assembleUploadChunks({
      uploadId,
      totalChunks,
      fileName,
    });

    const message = await whatsappService.sendMediaFromFile(
      chatId,
      filePath,
      totalSize,
      mimetype,
      fileName,
      caption,
      replyToMessageId,
      uploadId
    );

    if (!message) {
      const reason = "WhatsApp API tidak mengembalikan konfirmasi pesan terkirim.";
      whatsappService.emitMediaUploadProgress({
        uploadId,
        chatId,
        stage: "failed",
        progress: 0,
        error: reason,
      });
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
    logger.error({ err: error, uploadId, chatId }, "Chunked media completion error");
    const { message, status } = formatUploadCompleteError(error);
    if (uploadId) {
      whatsappService.emitMediaUploadProgress({
        uploadId,
        chatId,
        stage: "failed",
        progress: 0,
        error: message,
      });
    }
    return NextResponse.json(
      { success: false, error: message },
      { status }
    );
  } finally {
    if (uploadId) {
      cleanupUploadDir(uploadId).catch(() => {});
    }
  }
}
