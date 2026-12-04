import test, { describe } from "node:test";
import assert from "node:assert/strict";
import {
  shouldNotifyForMessage,
  WAITING_FOR_MESSAGE_TEXT,
} from "../hooks/useNotifications";
import { store } from "../server/services/store";

describe("Notification Filtering (shouldNotifyForMessage)", () => {
  test("suppresses notifications for 'Waiting for this message' ciphertext placeholders", () => {
    assert.strictEqual(
      shouldNotifyForMessage({
        fromMe: false,
        chatId: "628111111111@s.whatsapp.net",
        type: "text",
        text: WAITING_FOR_MESSAGE_TEXT,
      }),
      false
    );
  });

  test("suppresses notifications for own messages, statuses, channels, reactions, and unknown types", () => {
    assert.strictEqual(
      shouldNotifyForMessage({
        fromMe: true,
        chatId: "628111111111@s.whatsapp.net",
        type: "text",
        text: "Hello",
      }),
      false
    );
    assert.strictEqual(
      shouldNotifyForMessage({
        fromMe: false,
        chatId: "status@broadcast",
        type: "image",
        text: "Status",
      }),
      false
    );
    assert.strictEqual(
      shouldNotifyForMessage({
        fromMe: false,
        chatId: "120363170957151564@newsletter",
        type: "text",
        text: "Channel update",
      }),
      false
    );
    assert.strictEqual(
      shouldNotifyForMessage({
        fromMe: false,
        chatId: "628111111111@s.whatsapp.net",
        type: "reaction",
        text: "👍",
      }),
      false
    );
  });

  test("allows notifications for normal incoming messages", () => {
    assert.strictEqual(
      shouldNotifyForMessage({
        fromMe: false,
        chatId: "628111111111@s.whatsapp.net",
        type: "text",
        text: "Halo, apa kabar?",
      }),
      true
    );
    assert.strictEqual(
      shouldNotifyForMessage({
        fromMe: false,
        chatId: "120363172837935545@g.us",
        type: "image",
        text: "",
      }),
      true
    );
  });
});

describe("Chat Last Message Preview Accuracy", () => {
  test("replaces Waiting-for-message placeholder even when chat timestamp is ahead", async () => {
    const chatId = "628999000111@s.whatsapp.net";
    await store.upsertChat({
      id: chatId,
      name: "Test User",
      lastMessage: WAITING_FOR_MESSAGE_TEXT,
      lastMessageTimestamp: 1796000100,
      unreadCount: 0,
      isGroup: false,
    });

    await store.updateChatLastMessage(
      chatId,
      {
        id: "MSG_REAL_1",
        chatId,
        senderId: chatId,
        timestamp: 1796000090,
        type: "text",
        text: "Pesan asli terbaru",
        fromMe: false,
      },
      false
    );

    const chat = store.getChat(chatId);
    assert.ok(chat);
    assert.strictEqual(chat.lastMessage, "Pesan asli terbaru");
    assert.strictEqual(chat.lastMessageTimestamp, 1796000100);
  });

  test("populates empty preview even when conversationTimestamp is ahead of message timestamp", async () => {
    const chatId = "628999000222@s.whatsapp.net";
    await store.upsertChat({
      id: chatId,
      name: "Test User 2",
      lastMessage: "",
      lastMessageTimestamp: 1796000500,
      unreadCount: 0,
      isGroup: false,
    });

    await store.updateChatLastMessage(
      chatId,
      {
        id: "MSG_REAL_2",
        chatId,
        senderId: chatId,
        timestamp: 1796000450,
        type: "text",
        text: "Pesan sebelum reaction",
        fromMe: false,
      },
      false
    );

    const chat = store.getChat(chatId);
    assert.ok(chat);
    assert.strictEqual(chat.lastMessage, "Pesan sebelum reaction");
    assert.strictEqual(chat.lastMessageTimestamp, 1796000500);
  });

  test("does not overwrite a valid preview with Waiting-for-message placeholder", async () => {
    const chatId = "628999000333@s.whatsapp.net";
    await store.upsertChat({
      id: chatId,
      name: "Test User 3",
      lastMessage: "Pesan valid sebelumnya",
      lastMessageTimestamp: 1796000100,
      unreadCount: 0,
      isGroup: false,
    });

    await store.updateChatLastMessage(
      chatId,
      {
        id: "MSG_CIPHER_1",
        chatId,
        senderId: chatId,
        timestamp: 1796000200,
        type: "text",
        text: WAITING_FOR_MESSAGE_TEXT,
        fromMe: false,
      },
      true
    );

    const chat = store.getChat(chatId);
    assert.ok(chat);
    assert.strictEqual(chat.lastMessage, "Pesan valid sebelumnya");
  });
});
