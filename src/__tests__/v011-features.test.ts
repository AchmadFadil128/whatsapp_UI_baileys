import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  assembleUploadChunks,
  cleanupUploadDir,
  reapStaleUploads,
  sanitizeUploadId,
  validateChunkMeta,
  writeUploadChunk,
} from "../server/lib/chunked-upload";
import {
  applyWhatsAppFormat,
  hasWhatsAppFormatting,
} from "../lib/composer-formatting";

describe("chunked-upload helpers", () => {
  test("sanitizeUploadId allows safe IDs and rejects path traversal", () => {
    assert.equal(sanitizeUploadId("up-1733400000_abc123"), "up-1733400000_abc123");
    assert.throws(() => sanitizeUploadId("../evil-id"));
    assert.throws(() => sanitizeUploadId("foo/bar123"));
    assert.throws(() => sanitizeUploadId("short"));
    assert.throws(() => sanitizeUploadId(""));
  });

  test("validateChunkMeta enforces chunk index and size bounds", () => {
    assert.doesNotThrow(() => validateChunkMeta(0, 3, 1024));
    assert.doesNotThrow(() => validateChunkMeta(2, 3, 1024));
    assert.throws(() => validateChunkMeta(-1, 3, 1024));
    assert.throws(() => validateChunkMeta(3, 3, 1024));
    assert.throws(() => validateChunkMeta(0, 0, 1024));
    assert.throws(() => validateChunkMeta(0, 3, 0));
    assert.throws(() => validateChunkMeta(0, 3, 10 * 1024 * 1024));
  });

  test("writeUploadChunk + assembleUploadChunks reconstructs exact binary file and cleans up", async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "wa-chunk-test-"));
    const uploadId = "test_upload_123456";
    try {
      const part0 = Buffer.from("Hello-", "utf8");
      const part1 = Buffer.from("WhatsApp-", "utf8");
      const part2 = Buffer.from("Chunked!", "utf8");

      await writeUploadChunk({
        uploadId,
        chunkIndex: 1,
        totalChunks: 3,
        data: part1,
        baseDir: tmpBase,
      });
      await writeUploadChunk({
        uploadId,
        chunkIndex: 0,
        totalChunks: 3,
        data: part0,
        baseDir: tmpBase,
      });
      await writeUploadChunk({
        uploadId,
        chunkIndex: 2,
        totalChunks: 3,
        data: part2,
        baseDir: tmpBase,
      });

      const assembled = await assembleUploadChunks({
        uploadId,
        totalChunks: 3,
        fileName: "video besar.mp4",
        baseDir: tmpBase,
      });

      assert.equal(assembled.totalSize, 23);
      assert.ok(assembled.filePath.endsWith(".mp4"));
      const finalBytes = await fs.readFile(assembled.filePath, "utf8");
      assert.equal(finalBytes, "Hello-WhatsApp-Chunked!");

      await cleanupUploadDir(uploadId, tmpBase);
      const existsAfterCleanup = await fs
        .stat(path.join(tmpBase, uploadId))
        .then(() => true)
        .catch(() => false);
      assert.equal(existsAfterCleanup, false);
    } finally {
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  });

  test("assembleUploadChunks fails when a chunk is missing", async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "wa-chunk-missing-"));
    const uploadId = "test_missing_12345";
    try {
      await writeUploadChunk({
        uploadId,
        chunkIndex: 0,
        totalChunks: 2,
        data: Buffer.from("only-first"),
        baseDir: tmpBase,
      });

      await assert.rejects(
        () =>
          assembleUploadChunks({
            uploadId,
            totalChunks: 2,
            fileName: "doc.pdf",
            baseDir: tmpBase,
          }),
        /Missing upload chunk 2 of 2/
      );
    } finally {
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  });

  test("reapStaleUploads removes expired directories while keeping fresh ones", async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "wa-reap-test-"));
    try {
      const staleDir = path.join(tmpBase, "stale_upload_1234");
      const freshDir = path.join(tmpBase, "fresh_upload_1234");
      await fs.mkdir(staleDir, { recursive: true });
      await fs.mkdir(freshDir, { recursive: true });

      const oldTime = new Date(Date.now() - 2 * 3600_000);
      await fs.utimes(staleDir, oldTime, oldTime);

      const removed = await reapStaleUploads(3600_000, tmpBase);
      assert.equal(removed, 1);

      const staleExists = await fs
        .stat(staleDir)
        .then(() => true)
        .catch(() => false);
      const freshExists = await fs
        .stat(freshDir)
        .then(() => true)
        .catch(() => false);
      assert.equal(staleExists, false);
      assert.equal(freshExists, true);
    } finally {
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  });
});

describe("composer-formatting helpers", () => {
  test("wraps and unwraps inline formatting styles cleanly", () => {
    const bold = applyWhatsAppFormat("halo dunia", 5, 10, "bold");
    assert.equal(bold.text, "halo *dunia*");
    assert.equal(bold.selectionStart, 6);
    assert.equal(bold.selectionEnd, 11);

    const unbold = applyWhatsAppFormat(
      bold.text,
      bold.selectionStart,
      bold.selectionEnd,
      "bold"
    );
    assert.equal(unbold.text, "halo dunia");
    assert.equal(unbold.selectionStart, 5);
    assert.equal(unbold.selectionEnd, 10);

    const strike = applyWhatsAppFormat("abc", 0, 3, "strike");
    assert.equal(strike.text, "~abc~");

    const emptyItalic = applyWhatsAppFormat("tes ", 4, 4, "italic");
    assert.equal(emptyItalic.text, "tes __");
    assert.equal(emptyItalic.selectionStart, 5);
    assert.equal(emptyItalic.selectionEnd, 5);

    const codeblock = applyWhatsAppFormat("const x = 1;", 0, 12, "codeblock");
    assert.equal(codeblock.text, "```\nconst x = 1;\n```");
  });

  test("toggles multiline quote, bullet, and numbered list prefixes", () => {
    const quoted = applyWhatsAppFormat("baris 1\nbaris 2", 0, 15, "quote");
    assert.equal(quoted.text, "> baris 1\n> baris 2");
    const unquoted = applyWhatsAppFormat(quoted.text, 0, quoted.text.length, "quote");
    assert.equal(unquoted.text, "baris 1\nbaris 2");

    const bullets = applyWhatsAppFormat("a\nb", 0, 3, "bullet");
    assert.equal(bullets.text, "- a\n- b");

    const numbered = applyWhatsAppFormat("satu\ndua", 0, 8, "numbered");
    assert.equal(numbered.text, "1. satu\n2. dua");
    const unnumbered = applyWhatsAppFormat(
      numbered.text,
      0,
      numbered.text.length,
      "numbered"
    );
    assert.equal(unnumbered.text, "satu\ndua");
  });

  test("hasWhatsAppFormatting detects formatted text without false positives", () => {
    assert.equal(hasWhatsAppFormatting("pesan biasa tanpa format"), false);
    assert.equal(hasWhatsAppFormatting("halo *semua*"), true);
    assert.equal(hasWhatsAppFormatting("ini _miring_"), true);
    assert.equal(hasWhatsAppFormatting("`kode`"), true);
    assert.equal(hasWhatsAppFormatting("- daftar"), true);
    assert.equal(hasWhatsAppFormatting("1. nomor"), true);
  });
});
