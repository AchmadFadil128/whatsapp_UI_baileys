import { NextResponse } from "next/server";
import { whatsappService } from "@/server/services/whatsapp.service";
import { store } from "@/server/services/store";
import type { ApiResponse } from "@/types";

export async function POST(): Promise<
  NextResponse<
    ApiResponse<{
      syncedChats: number;
      mergedChats: number;
      totalLidMappings: number;
      newlyMapped: number;
    }>
  >
> {
  try {
    const result = await whatsappService.syncContactLids();
    return NextResponse.json({
      success: true,
      data: {
        syncedChats: result.syncedChats,
        mergedChats: result.mergedChats,
        totalLidMappings: Object.keys(store.getAllLidMappings()).length,
        newlyMapped: result.newlyMapped,
      },
    });
  } catch (error) {
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}

export async function GET(): Promise<
  NextResponse<ApiResponse<{ totalLidMappings: number; mappings: Record<string, string> }>>
> {
  const mappings = store.getAllLidMappings();
  return NextResponse.json({
    success: true,
    data: {
      totalLidMappings: Object.keys(mappings).length,
      mappings,
    },
  });
}
