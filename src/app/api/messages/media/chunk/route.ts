import { NextRequest, NextResponse } from "next/server";
import { createLogger } from "@/server/lib/logger";
import { cleanupUploadDir, writeUploadChunk } from "@/server/lib/chunked-upload";
import type { ApiResponse } from "@/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const logger = createLogger("media-chunk-api");

/**
 * POST /api/messages/media/chunk
 * Receives one binary file chunk with X-Upload-Id, X-Chunk-Index, X-Total-Chunks headers.
 */
export async function POST(
  request: NextRequest
): Promise<NextResponse<ApiResponse<{ uploadId: string; chunkIndex: number; receivedBytes: number }>>> {
  const uploadId = request.headers.get("x-upload-id") || "";
  const chunkIndexRaw = request.headers.get("x-chunk-index") || "";
  const totalChunksRaw = request.headers.get("x-total-chunks") || "";

  const chunkIndex = Number.parseInt(chunkIndexRaw, 10);
  const totalChunks = Number.parseInt(totalChunksRaw, 10);

  if (!uploadId) {
    return NextResponse.json(
      { success: false, error: "Header x-upload-id wajib diisi." },
      { status: 400 }
    );
  }

  try {
    const arrayBuffer = await request.arrayBuffer();
    const data = new Uint8Array(arrayBuffer);

    const result = await writeUploadChunk({
      uploadId,
      chunkIndex,
      totalChunks,
      data,
    });

    return NextResponse.json({
      success: true,
      data: {
        uploadId,
        chunkIndex,
        receivedBytes: result.receivedBytes,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to persist chunk";
    const isValidation =
      message.includes("Invalid") ||
      message.includes("totalChunks") ||
      message.includes("chunkIndex") ||
      message.includes("byteLength");
    if (!isValidation) {
      logger.error({ err: error, uploadId, chunkIndex, totalChunks }, "Chunk upload error");
    }
    return NextResponse.json(
      { success: false, error: message },
      { status: isValidation ? 400 : 500 }
    );
  }
}

/**
 * DELETE /api/messages/media/chunk?uploadId=...
 * Cleans up abandoned chunk artifacts from disk.
 */
export async function DELETE(
  request: NextRequest
): Promise<NextResponse<ApiResponse>> {
  const uploadId = request.nextUrl.searchParams.get("uploadId") || "";
  if (!uploadId) {
    return NextResponse.json(
      { success: false, error: "Query uploadId wajib diisi." },
      { status: 400 }
    );
  }

  try {
    await cleanupUploadDir(uploadId);
    return NextResponse.json({ success: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid uploadId";
    return NextResponse.json(
      { success: false, error: message },
      { status: 400 }
    );
  }
}
