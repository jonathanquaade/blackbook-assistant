"use client";

import { useCallback, useSyncExternalStore } from "react";

/**
 * Live-mode shortlist: entry ids only, in this browser (localStorage, try/catch). The people themselves are
 * resolved against the live index through the owner-gated /api/search, so an id that is no longer eligible
 * simply never comes back. Fixture profiles never enter this store.
 */
export const LIVE_SHORTLIST_KEY = "blackbook.live-shortlist.v1";
export const LIVE_COLLECTIONS_KEY = "blackbook.live-collections.v1";

export function parseIds(raw: string | null): string[] {
  try {
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(parsed) ? [...new Set(parsed.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 64))].slice(0, 50) : [];
  } catch {
    return [];
  }
}
export const toggleId = (ids: string[], id: string) => (ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id].slice(-50));

const listeners = new Set<() => void>();
let memory: string | null = null;
const read = () => {
  try {
    return localStorage.getItem(LIVE_SHORTLIST_KEY) ?? "[]";
  } catch {
    return "[]";
  }
};
export function toggleLiveShortlist(id: string) {
  const next = JSON.stringify(toggleId(parseIds(memory ?? read()), id));
  memory = next;
  try {
    localStorage.setItem(LIVE_SHORTLIST_KEY, next);
  } catch {
    // Storage unavailable: the shortlist lives for this tab only.
  }
  listeners.forEach((notify) => notify());
}
export function useLiveShortlist(): string[] {
  const raw = useSyncExternalStore(
    useCallback((notify: () => void) => {
      listeners.add(notify);
      return () => void listeners.delete(notify);
    }, []),
    () => memory ?? read(),
    () => "[]",
  );
  return parseIds(raw);
}
