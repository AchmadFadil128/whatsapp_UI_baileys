import { NextRequest, NextResponse } from "next/server";
import { whatsappService } from "@/server/services/whatsapp.service";
import { store } from "@/server/services/store";
import { computeMuteEndTimestamp } from "@/server/lib/chat-state";
import type { ApiResponse } from "@/types";

/**
 * POST /api/chats/:chatId/mute
 * Toggles the mute state of a chat via native Baileys chatModify.
 * Accepts optional durationMs (e.g. 28800000 for 8 hours, -1 for always) or isMuted boolean.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ chatId: string }> }
): Promise<NextResponse<ApiResponse>> {
  const { chatId: rawChatId } = await params;
  const chatId = rawChatId?.includes("%")
    ? decodeURIComponent(rawChatId)
    : rawChatId;

  if (!chatId) {
    return NextResponse.json(
      { success: false, error: "Missing chatId" },
      { status: 400 }
    );
  }

  try {
    const body = await request.json();
    const isMuted = Boolean(body.isMuted);
    const muteEndTimestamp = computeMuteEndTimestamp(isMuted, body.durationMs);

    if (whatsappService.isConnected()) {
      await whatsappService.muteChat(
        chatId,
        muteEndTimestamp,
        muteEndTimestamp !== null
      );
    } else {
      await store.muteChat(chatId, muteEndTimestamp !== null);
    }

    return NextResponse.json({
      success: true,
      data: {
        chatId,
        isMuted: muteEndTimestamp !== null,
        muteEndTimestamp,
      },
    });
  } catch (error) {
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
