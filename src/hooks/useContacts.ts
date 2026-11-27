"use client";

import { useEffect, useState, useCallback, useMemo } from "react";
import * as api from "@/lib/api";
import type { Contact } from "@/types";

export function useContacts() {
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [isLoading, setIsLoading] = useState(false);

  const fetchContacts = useCallback(async () => {
    setIsLoading(true);
    try {
      const res = await api.getContacts();
      if (res.success && res.data) {
        setContacts(res.data);
      }
    } catch {
      // ignore
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchContacts();
  }, [fetchContacts]);

  const contactsMap = useMemo(() => {
    const map: Record<string, string> = {};
    const indexJid = (jid: string | undefined, displayName: string, overwrite: boolean) => {
      if (!jid) return;
      const cleanId = jid.replace(/:(\d+)/, "");
      const digits = cleanId.split("@")[0];
      const keys = [jid, cleanId, digits];
      if (cleanId.endsWith("@s.whatsapp.net")) {
        keys.push(`${digits}@s.whatsapp.net`);
      } else if (cleanId.endsWith("@lid")) {
        keys.push(`${digits}@lid`);
      }
      for (const k of keys) {
        if (!k) continue;
        if (overwrite || !map[k]) {
          map[k] = displayName;
        }
      }
    };

    // Pass 1: saved address book names take highest priority
    for (const c of contacts) {
      const savedName = c.name?.trim();
      const rawDigits = c.id.split("@")[0].split(":")[0];
      if (savedName && savedName !== c.id && savedName !== rawDigits) {
        indexJid(c.id, savedName, true);
        indexJid(c.lid, savedName, true);
        indexJid(c.phone, savedName, true);
      }
    }

    // Pass 2: fallback to pushName / verifiedName for contacts without address-book name
    for (const c of contacts) {
      const fallbackName = c.pushName?.trim() || c.verifiedName?.trim();
      if (fallbackName) {
        indexJid(c.id, fallbackName, false);
        indexJid(c.lid, fallbackName, false);
        indexJid(c.phone, fallbackName, false);
      }
    }

    return map;
  }, [contacts]);

  return { contacts, contactsMap, fetchContacts, isLoading };
}
