import { test, describe } from "node:test";
import assert from "node:assert/strict";
import type { WAMessage } from "@whiskeysockets/baileys";
import {
  extractJidPairsFromKey,
  extractJidPairsFromMessage,
  extractParticipant,
} from "../server/lib/message-transformer";
import { store } from "../server/services/store";

describe("Baileys v7 LID <-> PN Extraction", () => {
  test("extracts LID/PN pair from remoteJid and remoteJidAlt", () => {
    const pairs = extractJidPairsFromKey({
      id: "MSG_ALT_1",
      remoteJid: "189262079221967@lid",
      remoteJidAlt: "6283103747925@s.whatsapp.net",
      fromMe: false,
    });
    assert.deepEqual(pairs, [
      {
        lid: "189262079221967@lid",
        pn: "6283103747925@s.whatsapp.net",
      },
    ]);
  });

  test("extracts LID/PN pair when remoteJid is PN and remoteJidAlt is LID with device suffix", () => {
    const pairs = extractJidPairsFromKey({
      id: "MSG_ALT_2",
      remoteJid: "6283103747925:12@s.whatsapp.net",
      remoteJidAlt: "189262079221967:0@lid",
      fromMe: false,
    });
    assert.deepEqual(pairs, [
      {
        lid: "189262079221967@lid",
        pn: "6283103747925@s.whatsapp.net",
      },
    ]);
  });

  test("extracts group participant LID/PN pair from participant and participantAlt", () => {
    const raw: WAMessage = {
      key: {
        id: "GRP_ALT_1",
        remoteJid: "120363023456789012@g.us",
        participant: "999888777666@lid",
        participantAlt: "628123456789@s.whatsapp.net",
        fromMe: false,
      },
      message: { conversation: "Hi group" },
      messageTimestamp: 1795000000,
    };

    const pairs = extractJidPairsFromMessage(raw);
    assert.deepEqual(pairs, [
      {
        lid: "999888777666@lid",
        pn: "628123456789@s.whatsapp.net",
      },
    ]);
    // Prefers PN JID for participant when participantAlt provides it
    assert.equal(extractParticipant(raw), "628123456789@s.whatsapp.net");
  });
});

describe("Canonical Chat ID & Duplicate LID/PN Chat Merging", () => {
  test("canonicalizes mapped @lid to @s.whatsapp.net while preserving groups and unmapped LIDs", () => {
    const lid = "189262079221999@lid";
    const pn = "6283103747999@s.whatsapp.net";

    store.registerLidPn(lid, pn);

    assert.equal(store.resolveCanonicalChatId(lid), pn);
    assert.equal(store.resolveCanonicalChatId(pn), pn);
    assert.equal(
      store.resolveCanonicalChatId("120363023456789012@g.us"),
      "120363023456789012@g.us"
    );
    assert.equal(
      store.resolveCanonicalChatId("status@broadcast"),
      "status@broadcast"
    );
    assert.equal(
      store.resolveCanonicalChatId("999999999999999@lid"),
      "999999999999999@lid"
    );
  });

  test("merges duplicate @lid chat into existing @s.whatsapp.net chat without losing newer preview or unread count", async () => {
    const lid = "555111222333444@lid";
    const pn = "6285551112223@s.whatsapp.net";

    // Simulate contact saved under PN
    await store.upsertContact({
      id: pn,
      name: "Adelaide Test",
    });

    // Simulate old history chat created under PN
    await store.upsertChat({
      id: pn,
      name: "Adelaide Test",
      lastMessage: "Old history message",
      lastMessageTimestamp: 1793751707,
      unreadCount: 0,
      isGroup: false,
      isPinned: true,
    });

    // Simulate newer realtime chat created under unmapped LID
    await store.upsertChat({
      id: lid,
      name: "Adelaide Test",
      lastMessage: "Latest message while disconnected",
      lastMessageTimestamp: 1795777357,
      unreadCount: 2,
      isGroup: false,
    });

    const mergedEvents: Array<{ removedChatId: string; targetId: string }> = [];
    const unsubscribe = store.onChatMerged(({ removedChatId, targetChat }) => {
      mergedEvents.push({ removedChatId, targetId: targetChat.id });
    });

    try {
      // Now LID <-> PN mapping is discovered (e.g. via Baileys v7 lid-mapping.update / remoteJidAlt)
      await store.registerLidPnAndMerge(lid, pn);

      // Only one canonical chat should remain
      const matchingChats = store
        .getChats()
        .filter((c) => c.id === pn || c.id === lid);
      assert.equal(matchingChats.length, 1);
      assert.equal(matchingChats[0].id, pn);
      assert.equal(matchingChats[0].name, "Adelaide Test");
      assert.equal(
        matchingChats[0].lastMessage,
        "Latest message while disconnected"
      );
      assert.equal(matchingChats[0].lastMessageTimestamp, 1795777357);
      assert.equal(matchingChats[0].unreadCount, 2);
      assert.equal(matchingChats[0].isPinned, true);

      // Looking up by old LID transparently resolves to canonical PN chat
      const viaLid = store.getChat(lid);
      assert.equal(viaLid?.id, pn);

      // Merge event emitted for realtime UI cleanup
      assert.equal(mergedEvents.length, 1);
      assert.deepEqual(mergedEvents[0], { removedChatId: lid, targetId: pn });
    } finally {
      unsubscribe();
    }
  });

  test("upsertChat from history sync does not wipe existing lastMessage or regress lastMessageTimestamp", async () => {
    const pn = "6287770001112@s.whatsapp.net";

    await store.upsertChat({
      id: pn,
      name: "Budi",
      lastMessage: "Pesan terbaru yang valid",
      lastMessageTimestamp: 1795777357,
      unreadCount: 3,
      isGroup: false,
    });

    // Simulate re-login history sync sending empty lastMessage and older conversationTimestamp
    await store.upsertChat({
      id: pn,
      name: "6287770001112",
      lastMessage: "",
      lastMessageTimestamp: 1794000000,
      unreadCount: 0,
      isGroup: false,
    });

    const chat = store.getChat(pn);
    assert.ok(chat);
    assert.equal(chat.name, "Budi");
    assert.equal(chat.lastMessage, "Pesan terbaru yang valid");
    assert.equal(chat.lastMessageTimestamp, 1795777357);
    assert.equal(chat.unreadCount, 3);
  });
});
