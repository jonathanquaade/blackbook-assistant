/**
 * Shortlist collections. Client-side only in this stage (localStorage, browser-local); nothing here
 * touches Notion. A collection only holds ids; "All" is the shortlist itself.
 */
export interface Collection {
  id: string;
  name: string;
  ids: string[];
}
export const COLLECTIONS_KEY = "blackbook.collections.v1";

export function parseCollections(raw: string | null): Collection[] {
  try {
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Collection => !!item && typeof item.id === "string" && typeof item.name === "string" && Array.isArray(item.ids))
      .map((item) => ({ id: item.id, name: item.name.slice(0, 60), ids: item.ids.filter((id): id is string => typeof id === "string") }));
  } catch {
    return [];
  }
}

export function addCollection(list: Collection[], name: string, id = `c${Date.now().toString(36)}`): Collection[] {
  const clean = name.trim().slice(0, 60);
  if (!clean || list.some((item) => item.name.toLowerCase() === clean.toLowerCase())) return list;
  return [...list, { id, name: clean, ids: [] }];
}

export function toggleMember(list: Collection[], collectionId: string, personId: string): Collection[] {
  return list.map((item) =>
    item.id !== collectionId ? item : { ...item, ids: item.ids.includes(personId) ? item.ids.filter((id) => id !== personId) : [...item.ids, personId] },
  );
}

export function removeCollection(list: Collection[], collectionId: string): Collection[] {
  return list.filter((item) => item.id !== collectionId);
}

/** People shown for a selection: "all" is the whole shortlist; a collection never shows someone no longer shortlisted. */
export function membersOf(list: Collection[], selection: string, shortlist: string[]): string[] {
  if (selection === "all") return shortlist;
  const collection = list.find((item) => item.id === selection);
  return collection ? shortlist.filter((id) => collection.ids.includes(id)) : shortlist;
}
