import { Server as SocketIOServer } from "socket.io";
import type { Server as HTTPServer } from "http";
import { createLogger } from "@/server/lib/logger";
import { whatsappService } from "@/server/services/whatsapp.service";
import { auth } from "@/lib/auth";
import type {
  ServerToClientEvents,
  ClientToServerEvents,
  ConnectionUpdate,
  MessageEvent,
  MessageStatusEvent,
  ChatUpdateEvent,
  TypingEvent,
  MediaUploadProgressEvent,
} from "@/types";

const logger = createLogger("socket");

let io: SocketIOServer<ClientToServerEvents, ServerToClientEvents> | null = null;

/**
 * Initializes the Socket.IO server and wires it to WhatsAppService events.
 * Creates a single centralized realtime layer per AGENTS.md §12.
 */
export function initSocketServer(
  httpServer: HTTPServer
): SocketIOServer<ClientToServerEvents, ServerToClientEvents> {
  io = new SocketIOServer<ClientToServerEvents, ServerToClientEvents>(
    httpServer,
    {
      cors: {
        origin: "*",
        methods: ["GET", "POST"],
      },
      pingTimeout: 60000,
      pingInterval: 25000,
    }
  );

  // ─── Socket.IO Authentication Middleware ────────────────────
  io.use(async (socket, next) => {
    try {
      const cookieHeader = socket.request.headers.cookie;
      if (!cookieHeader) {
        logger.warn({ socketId: socket.id }, "Unauthorized socket connection (no cookies)");
        return next(new Error("Unauthorized: No session"));
      }

      const headers = new Headers();
      headers.set("cookie", cookieHeader);

      const session = await auth.api.getSession({ headers });
      if (!session) {
        logger.warn({ socketId: socket.id }, "Unauthorized socket connection (invalid or expired session)");
        return next(new Error("Unauthorized: Invalid session"));
      }

      logger.debug({ socketId: socket.id, userId: session.user.id }, "Socket authenticated successfully");
      return next();
    } catch (err) {
      logger.error(err, "Socket auth validation error");
      return next(new Error("Authentication failed"));
    }
  });

  // ─── Client Connection ──────────────────────────────────────
  io.on("connection", (socket) => {
    logger.info({ socketId: socket.id }, "Client connected");

    // Send current connection state immediately
    const currentState = whatsappService.getConnectionState();
    const currentQr = whatsappService.getCurrentQrCode();
    const currentPairing = whatsappService.getCurrentPairingCode();
    socket.emit("whatsapp:connection", {
      state: currentState,
      qrCode: currentQr || undefined,
      pairingCode: currentPairing || undefined,
    });

    // ─── Client Events ──────────────────────────────────────
    socket.on("typing:start", (chatId: string) => {
      if (whatsappService.isConnected()) {
        whatsappService.sendChatPresence(chatId, "composing");
      }
    });

    socket.on("typing:stop", (chatId: string) => {
      if (whatsappService.isConnected()) {
        whatsappService.sendChatPresence(chatId, "paused");
      }
    });

    socket.on("message:read", (chatId: string) => {
      whatsappService.markChatRead(chatId);
    });

    socket.on("presence:subscribe", (data: { chatId?: string }) => {
      if (data?.chatId && whatsappService.isConnected()) {
        whatsappService.subscribePresence(data.chatId).catch(() => {});
      }
    });

    socket.on("disconnect", (reason) => {
      logger.info({ socketId: socket.id, reason }, "Client disconnected");
    });
  });

  // ─── WhatsApp Service → Socket.IO Bridge ────────────────────

  whatsappService.on("whatsapp:connection", (data: ConnectionUpdate) => {
    io?.emit("whatsapp:connection", data);
  });

  whatsappService.on("message:received", (data: MessageEvent) => {
    io?.emit("message:received", data);
  });

  whatsappService.on("message:sent", (data: MessageEvent) => {
    io?.emit("message:received", data);
  });

  whatsappService.on("message:updated", (data: MessageStatusEvent) => {
    io?.emit("message:updated", data);
  });

  whatsappService.on("message:deleted", (data: { messageId: string; chatId: string }) => {
    io?.emit("message:deleted", data);
  });

  whatsappService.on("chat:updated", (data: ChatUpdateEvent) => {
    io?.emit("chat:updated", data);
  });

  whatsappService.on("chat:deleted", (data: { chatId: string }) => {
    io?.emit("chat:deleted", data);
  });

  whatsappService.on("typing:updated", (data: TypingEvent) => {
    io?.emit("typing:updated", data);
  });

  whatsappService.on("history:synced", (data: { count: number; syncType?: string }) => {
    io?.emit("history:synced", data);
    io?.emit("whatsapp:connection", {
      state: whatsappService.getConnectionState(),
    });
  });

  whatsappService.on("media:upload-progress", (data: MediaUploadProgressEvent) => {
    io?.emit("media:upload-progress", data);
  });

  logger.info("Socket.IO server initialized");
  return io;
}

export function getIO(): SocketIOServer<
  ClientToServerEvents,
  ServerToClientEvents
> | null {
  return io;
}
