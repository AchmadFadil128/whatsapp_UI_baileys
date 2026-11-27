import { NextResponse } from "next/server";
import { store } from "@/server/services/store";
import type { ApiResponse, Contact } from "@/types";

export async function GET(): Promise<NextResponse<ApiResponse<Contact[]>>> {
  const currentStore = (globalThis as unknown as { __whatsappStore?: typeof store }).__whatsappStore || store;
  const rawContacts = currentStore.getContacts();

  const contacts: Contact[] = rawContacts.map((c: Contact) => {
    const lid = c.lid || (c.id.endsWith("@s.whatsapp.net") ? currentStore.getLidForPn(c.id) : c.id.endsWith("@lid") ? c.id : undefined);
    const phone = c.phone || (c.id.endsWith("@lid") ? currentStore.getPnForLid(c.id) : c.id.endsWith("@s.whatsapp.net") ? c.id : undefined);
    const resolvedName = currentStore.resolveChatName(c.id, c.name || c.pushName || c.verifiedName);

    return {
      ...c,
      name: resolvedName || c.name || c.pushName || c.verifiedName,
      lid,
      phone,
    };
  });

  return NextResponse.json({
    success: true,
    data: contacts,
  });
}
