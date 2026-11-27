import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  parseInlineNodes,
  parseMessageBlocks,
  toSafeHref,
  replaceMentionsWithNames,
} from "../lib/message-formatter";
import { store } from "../server/services/store";

describe("WhatsApp Markdown Formatting Parser", () => {
  test("parses bold, italic, strikethrough, and inline code", () => {
    const nodes = parseInlineNodes("Halo *tebal* _miring_ ~coret~ `kode`!");
    assert.deepEqual(nodes, [
      { type: "text", content: "Halo " },
      { type: "bold", children: [{ type: "text", content: "tebal" }] },
      { type: "text", content: " " },
      { type: "italic", children: [{ type: "text", content: "miring" }] },
      { type: "text", content: " " },
      { type: "strike", children: [{ type: "text", content: "coret" }] },
      { type: "text", content: " " },
      { type: "code", content: "kode" },
      { type: "text", content: "!" },
    ]);
  });

  test("supports nested formatting like *_bold italic_* without breaking snake_case or math", () => {
    const nested = parseInlineNodes("*_penting banget_*");
    assert.deepEqual(nested, [
      {
        type: "bold",
        children: [
          { type: "italic", children: [{ type: "text", content: "penting banget" }] },
        ],
      },
    ]);

    const snake = parseInlineNodes("nama_variabel_panjang dan 2 * 3 * 4");
    assert.deepEqual(snake, [
      { type: "text", content: "nama_variabel_panjang dan 2 * 3 * 4" },
    ]);
  });

  test("parses fenced code blocks, blockquotes, bulleted lists, and numbered lists", () => {
    const input = [
      "> kutipan *penting*",
      "> baris kedua",
      "- item satu",
      "* item dua",
      "1. langkah pertama",
      "2. langkah kedua",
      "```",
      "const x = *not_bold*;",
      "```",
    ].join("\n");

    const blocks = parseMessageBlocks(input);
    assert.equal(blocks.length, 4);
    assert.equal(blocks[0].type, "blockquote");
    assert.equal(blocks[1].type, "bullet_list");
    assert.equal(blocks[2].type, "numbered_list");
    assert.equal(blocks[3].type, "code_block");

    if (blocks[0].type === "blockquote") {
      assert.equal(blocks[0].lines.length, 2);
    }
    if (blocks[1].type === "bullet_list") {
      assert.equal(blocks[1].items.length, 2);
    }
    if (blocks[2].type === "numbered_list") {
      assert.equal(blocks[2].start, 1);
      assert.equal(blocks[2].items.length, 2);
    }
    if (blocks[3].type === "code_block") {
      assert.equal(blocks[3].content, "const x = *not_bold*;");
    }
  });
});

describe("Clickable Link Parsing & URL Safety", () => {
  test("parses https, http, and www links while stripping trailing punctuation", () => {
    const nodes = parseInlineNodes(
      "Cek https://example.com/foo_bar_baz. Lalu www.google.com/search?q=test!"
    );
    const links = nodes.filter((n) => n.type === "link");
    assert.equal(links.length, 2);
    assert.deepEqual(links[0], {
      type: "link",
      href: "https://example.com/foo_bar_baz",
      label: "https://example.com/foo_bar_baz",
    });
    assert.deepEqual(links[1], {
      type: "link",
      href: "https://www.google.com/search?q=test",
      label: "www.google.com/search?q=test",
    });
  });

  test("preserves balanced parentheses in URLs and rejects unsafe schemes", () => {
    const nodes = parseInlineNodes(
      "(lihat https://en.wikipedia.org/wiki/TypeScript_(language))"
    );
    const link = nodes.find((n) => n.type === "link");
    assert.deepEqual(link, {
      type: "link",
      href: "https://en.wikipedia.org/wiki/TypeScript_(language)",
      label: "https://en.wikipedia.org/wiki/TypeScript_(language)",
    });

    assert.equal(toSafeHref("javascript:alert(1)"), null);
    assert.equal(toSafeHref("data:text/html,<h1>x</h1>"), null);
    assert.equal(toSafeHref("https://whatsapp.com"), "https://whatsapp.com/");
  });
});

describe("Mention Parsing & Contact Name Resolution", () => {
  test("parses LID, PN, and @all mentions while ignoring email addresses", () => {
    const nodes = parseInlineNodes(
      "Cc @116836112826433 @628123456789@s.whatsapp.net @all email user@123456789"
    );
    const mentions = nodes.filter((n) => n.type === "mention");
    assert.deepEqual(mentions, [
      { type: "mention", id: "116836112826433", raw: "@116836112826433" },
      {
        type: "mention",
        id: "628123456789",
        raw: "@628123456789@s.whatsapp.net",
      },
      { type: "mention", id: "all", raw: "@all" },
    ]);
  });

  test("resolves LID and PN mentions in store using mapped address-book name and pushName fallback", async () => {
    const lid = "34132642029999@lid";
    const pn = "6287718611999@s.whatsapp.net";
    const lidPushOnly = "144147893779999@lid";

    await store.upsertContact({ id: pn, name: "Arjun Kontak" });
    await store.upsertContact({ id: lidPushOnly, pushName: "Ustadz Aziz" });
    store.registerLidPn(lid, pn);

    assert.equal(store.resolveMentionName("34132642029999"), "Arjun Kontak");
    assert.equal(store.resolveMentionName(lid), "Arjun Kontak");
    assert.equal(store.resolveMentionName("144147893779999"), "Ustadz Aziz");

    const map = store.resolveMentionsInText(
      "Afwan @144147893779999 dan @34132642029999"
    );
    assert.deepEqual(map, {
      "144147893779999": "Ustadz Aziz",
      "34132642029999": "Arjun Kontak",
    });

    const preview = store.replaceMentionsInText(
      "Afwan @144147893779999 dan @34132642029999"
    );
    assert.equal(preview, "Afwan @Ustadz Aziz dan @Arjun Kontak");

    const clientReplaced = replaceMentionsWithNames(
      "Halo @34132642029999",
      (id) => (id === "34132642029999" ? "Arjun Alias" : undefined)
    );
    assert.equal(clientReplaced, "Halo @Arjun Alias");
  });
});
