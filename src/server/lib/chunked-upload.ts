import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const CHUNK_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB per chunk
export const MAX_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MB safety cap per chunk
export const MAX_TOTAL_UPLOAD_BYTES = 500 * 1024 * 1024; // 500 MB max assembled file
export const MAX_DB_MEDIA_CACHE_BYTES = 15 * 1024 * 1024; // 15 MB DB binary cache cap
export const MAX_CHUNKS = 512;

const DEFAULT_UPLOAD_ROOT = path.join(os.tmpdir(), "whatsapp-hl-uploads");
const SAFE_UPLOAD_ID_RE = /^[a-zA-Z0-9_-]{8,96}$/;

/**
 * Validates and returns a filesystem-safe upload ID, preventing path traversal.
 */
export function sanitizeUploadId(uploadId: string): string {
  const trimmed = uploadId.trim();
  if (!SAFE_UPLOAD_ID_RE.test(trimmed)) {
    throw new Error("Invalid uploadId format");
  }
  return trimmed;
}

/**
 * Validates chunk indices and byte size bounds before disk writes.
 */
export function validateChunkMeta(
  chunkIndex: number,
  totalChunks: number,
  byteLength: number
): void {
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS) {
    throw new Error(`Invalid totalChunks: ${totalChunks}`);
  }
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
    throw new Error(`Invalid chunkIndex: ${chunkIndex} (totalChunks=${totalChunks})`);
  }
  if (!Number.isInteger(byteLength) || byteLength <= 0 || byteLength > MAX_CHUNK_BYTES) {
    throw new Error(`Invalid chunk byteLength: ${byteLength}`);
  }
}

function getUploadDir(uploadId: string, baseDir = DEFAULT_UPLOAD_ROOT): string {
  const safeId = sanitizeUploadId(uploadId);
  return path.join(baseDir, safeId);
}

function getChunkPath(uploadDir: string, chunkIndex: number): string {
  return path.join(uploadDir, `chunk-${String(chunkIndex).padStart(6, "0")}.part`);
}

function extractSafeExtension(fileName?: string): string {
  if (!fileName) return ".bin";
  const ext = path.extname(path.basename(fileName));
  if (/^\.[a-zA-Z0-9]{1,12}$/.test(ext)) {
    return ext.toLowerCase();
  }
  return ".bin";
}

/**
 * Persists a single upload chunk directly to disk (atomically via .tmp -> .part).
 */
export async function writeUploadChunk(params: {
  uploadId: string;
  chunkIndex: number;
  totalChunks: number;
  data: Uint8Array;
  baseDir?: string;
}): Promise<{ chunkPath: string; receivedBytes: number }> {
  const { uploadId, chunkIndex, totalChunks, data, baseDir = DEFAULT_UPLOAD_ROOT } = params;
  validateChunkMeta(chunkIndex, totalChunks, data.byteLength);

  const uploadDir = getUploadDir(uploadId, baseDir);
  await fs.mkdir(uploadDir, { recursive: true });

  const chunkPath = getChunkPath(uploadDir, chunkIndex);
  const tmpPath = `${chunkPath}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmpPath, data);
  await fs.rename(tmpPath, chunkPath);

  // Trigger non-blocking stale upload reaping
  reapStaleUploads(3_600_000, baseDir).catch(() => {});

  return { chunkPath, receivedBytes: data.byteLength };
}

function appendFileStream(srcPath: string, dest: NodeJS.WritableStream): Promise<void> {
  return new Promise((resolve, reject) => {
    const reader = createReadStream(srcPath);
    reader.on("error", reject);
    reader.on("end", resolve);
    reader.pipe(dest, { end: false });
  });
}

/**
 * Verifies all expected chunks exist and streams them sequentially into one assembled file on disk.
 */
export async function assembleUploadChunks(params: {
  uploadId: string;
  totalChunks: number;
  fileName?: string;
  baseDir?: string;
}): Promise<{ filePath: string; totalSize: number }> {
  const { uploadId, totalChunks, fileName, baseDir = DEFAULT_UPLOAD_ROOT } = params;
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS) {
    throw new Error(`Invalid totalChunks: ${totalChunks}`);
  }

  const uploadDir = getUploadDir(uploadId, baseDir);
  let totalSize = 0;
  const chunkPaths: string[] = [];

  for (let i = 0; i < totalChunks; i += 1) {
    const chunkPath = getChunkPath(uploadDir, i);
    const stat = await fs.stat(chunkPath).catch(() => null);
    if (!stat || !stat.isFile()) {
      throw new Error(`Missing upload chunk ${i + 1} of ${totalChunks}`);
    }
    totalSize += stat.size;
    if (totalSize > MAX_TOTAL_UPLOAD_BYTES) {
      throw new Error("Assembled upload exceeds maximum 500 MB limit");
    }
    chunkPaths.push(chunkPath);
  }

  if (totalSize <= 0) {
    throw new Error("Assembled upload file is empty (0 bytes)");
  }

  const ext = extractSafeExtension(fileName);
  const filePath = path.join(uploadDir, `assembled${ext}`);
  const writer = createWriteStream(filePath);

  const finishPromise = new Promise<void>((resolve, reject) => {
    writer.on("error", reject);
    writer.on("finish", resolve);
  });

  try {
    for (const chunkPath of chunkPaths) {
      await appendFileStream(chunkPath, writer);
    }
    writer.end();
    await finishPromise;
  } catch (error) {
    writer.destroy();
    throw error;
  }

  return { filePath, totalSize };
}

/**
 * Removes temporary upload folder and all chunks / assembled artifacts.
 */
export async function cleanupUploadDir(
  uploadId: string,
  baseDir = DEFAULT_UPLOAD_ROOT
): Promise<void> {
  const uploadDir = getUploadDir(uploadId, baseDir);
  await fs.rm(uploadDir, { recursive: true, force: true });
}

/**
 * Deletes stale temporary upload directories older than maxAgeMs.
 */
export async function reapStaleUploads(
  maxAgeMs = 3_600_000,
  baseDir = DEFAULT_UPLOAD_ROOT
): Promise<number> {
  const entries = await fs.readdir(baseDir, { withFileTypes: true }).catch(() => []);
  const now = Date.now();
  let removed = 0;

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dirPath = path.join(baseDir, entry.name);
    const stat = await fs.stat(dirPath).catch(() => null);
    if (!stat) continue;
    if (now - stat.mtimeMs > maxAgeMs) {
      await fs.rm(dirPath, { recursive: true, force: true }).catch(() => {});
      removed += 1;
    }
  }

  return removed;
}
