import type { ReviewEntry } from "./review";

/**
 * Stage 2 shadow Review editing. The field set and option lists come from the real Notion database
 * schema (read server-side, read-only, cached). EDITABLE only says which schema properties Review may
 * offer; a property missing from the schema never renders, and no option list is hard-coded.
 * Deliberately absent: Images, Email, Day Rate, Entry Status, Source, Status Last Verified, AI Notes,
 * Open Questions, Notes and Works At (machinery, private, or Jonathan's prose).
 */
export type FieldKind = "select" | "multi" | "segmented" | "url";
export interface EditField {
  /** The Notion property name, exactly as in the schema. */
  name: string;
  kind: FieldKind;
  options: string[];
}
export type EditValue = string | string[] | null;
export type EditValues = Record<string, EditValue>;

/** Display order. "Country" is the v3 name; the live database still calls it Location. */
export const EDITABLE = [
  "Type", "Capabilities", "Country", "Location", "Size", "Work Status", "Autonomy",
  "Rating", "Familiarity", "Worked Together", "Work With?", "Website", "Instagram", "LinkedIn",
] as const;

interface SchemaProperty {
  type: string;
  select?: { options?: { name: string }[] };
  multi_select?: { options?: { name: string }[] };
}

/** Strongest first, in every row. Labels are Notion's own; an option the map does not know keeps schema order, after the known ones. */
export const OPTION_RANK: Record<string, string[]> = {
  "Work With?": ["Definitely", "Yes", "In a pinch", "No", "Unvetted"],
  Familiarity: ["Know them well", "Met or spoken", "Recommended by a friend", "Don't know them"],
  "Worked Together": ["Repeatedly", "Once", "Never"],
};
export function orderOptions(name: string, options: string[]): string[] {
  const rank = OPTION_RANK[name];
  if (!rank) return options;
  const at = (option: string) => (rank.includes(option) ? rank.indexOf(option) : rank.length);
  return options.map((option, index) => ({ option, index })).sort((a, b) => at(a.option) - at(b.option) || a.index - b.index).map((item) => item.option);
}

export function buildEditSchema(properties: Record<string, SchemaProperty>): EditField[] {
  const fields: EditField[] = [];
  let country = false;
  for (const name of EDITABLE) {
    const property = properties[name];
    if (!property) continue;
    if (name === "Country" || name === "Location") {
      if (country) continue;
      country = true;
    }
    if (property.type === "url") fields.push({ name, kind: "url", options: [] });
    else if (property.type === "multi_select")
      fields.push({ name, kind: "multi", options: (property.multi_select?.options ?? []).map((option) => option.name) });
    else if (property.type === "select") {
      const options = (property.select?.options ?? []).map((option) => option.name);
      const numeric = options.length > 0 && options.length <= 5 && options.every((option) => /^[1-5]$/.test(option));
      fields.push({ name, kind: numeric ? "segmented" : "select", options: numeric ? [...options].sort() : orderOptions(name, options) });
    }
  }
  return fields;
}

/** The entry's current value for a schema property, or undefined when the entry does not carry it. */
export function entryValue(entry: ReviewEntry, name: string): EditValue {
  switch (name) {
    case "Type": return entry.type || null;
    case "Capabilities": return entry.capabilities;
    case "Country":
    case "Location": return entry.countries;
    case "Size": return entry.size;
    case "Work Status": return entry.workStatus;
    case "Autonomy": return entry.autonomy;
    case "Rating": return entry.rating;
    case "Familiarity": return entry.familiarity;
    case "Worked Together": return entry.workedTogether;
    case "Work With?": return entry.workWith;
    case "Website": return entry.website;
    case "Instagram": return entry.instagram;
    case "LinkedIn": return entry.linkedin;
    default: return null;
  }
}

const same = (a: EditValue, b: EditValue) =>
  Array.isArray(a) || Array.isArray(b)
    ? JSON.stringify([...(Array.isArray(a) ? a : a ? [a] : [])].sort()) === JSON.stringify([...(Array.isArray(b) ? b : b ? [b] : [])].sort())
    : (a || null) === (b || null);

const validUrl = (value: string) => {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
};

const originOf = (value: string) => {
  const match = /^(https?):\/\/([^/?#]+)([^]*)$/i.exec(value.trim());
  if (!match) return value.trim();
  return `${match[1].toLowerCase()}://${match[2].toLowerCase()}${match[3] === "/" ? "" : match[3]}`;
};
/** Same link: scheme and host ignore case, a bare origin may carry a trailing slash. Nothing else is loosened. Keeper has the same rule. */
export const urlEquivalent = (a: string | null | undefined, b: string | null | undefined) => {
  const left = (a ?? "").trim();
  const right = (b ?? "").trim();
  return left === "" || right === "" ? left === right : originOf(left) === originOf(right);
};

/**
 * A pasted link as the page will store it: a full http(s) URL as typed, or a bare host such as
 * "linkedin.com/in/alex" with https:// added. Null when it is neither (spaces, no dot, other schemes).
 * The prompt counts a link as an answer only when this is non-null, so a draft the payload would drop
 * can never clear a question while the field stays empty.
 */
export function normalizeUrl(value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  if (validUrl(text)) return text;
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^/\s]+\.[^/\s]+:\d+(\/|$)/.test(text)) return null;
  const guess = `https://${text.replace(/^\/\//, "")}`;
  return /^https:\/\/[^\s/]+\.[^\s/.]+(?::\d+)?([/?#]\S*)?$/.test(guess) && validUrl(guess) ? guess : null;
}

/** The href for a stored link, or null when it must not be a link (javascript:, data:, odd schemes). Display layer only. */
export const linkHref = (value: string | null | undefined) => {
  const normalized = value ? normalizeUrl(value) : null;
  // Absolute and canonical, so "https:/host/x" can never resolve against the Review page.
  return normalized ? new URL(normalized).href : null;
};

/**
 * The local edit payload: only schema properties, only changed values, only options the schema lists.
 * Anything else is dropped, never passed through. Shadow mode: this is held client-side, never sent.
 */
export function editPayload(schema: EditField[], original: ReviewEntry, edited: EditValues): EditValues {
  const out: EditValues = {};
  for (const field of schema) {
    if (!(field.name in edited)) continue;
    const value = edited[field.name];
    const before = entryValue(original, field.name);
    if (field.kind === "multi") {
      const list = (Array.isArray(value) ? value : []).filter((item) => field.options.includes(item));
      const kept = Array.isArray(before) ? before.filter((item) => !field.options.includes(item)) : [];
      // Values already on the page that are not in the schema stay as they were; they cannot be offered.
      if (!same(list, (before as string[]).filter((item) => field.options.includes(item)))) out[field.name] = [...list, ...kept];
    } else if (field.kind === "url") {
      const raw = typeof value === "string" ? value.trim() : "";
      const text = raw ? normalizeUrl(raw) : "";
      if (text === null) continue;
      // Only to decide whether anything changed: compare the normalised typed value with the normalised stored one.
      const stored = typeof before === "string" ? before : null;
      // A clear is always an edit while anything is stored, even a stored value that is not a valid link.
      const unchanged = text === "" ? !stored?.trim() : urlEquivalent(text, stored) || urlEquivalent(text, stored && normalizeUrl(stored));
      if (!unchanged) out[field.name] = text || null;
    } else {
      const text = typeof value === "string" ? value : null;
      if (text !== null && !field.options.includes(text)) continue;
      if (!same(text, before)) out[field.name] = text;
    }
  }
  return out;
}

/** The entry as it reads after local edits, so Approve acts on the edited values. */
export function mergeEdits(entry: ReviewEntry, edits: EditValues | undefined): ReviewEntry {
  if (!edits) return entry;
  const text = (name: string, fallback: string | null) => (name in edits ? ((edits[name] as string | null) ?? null) : fallback);
  const list = (names: string[], fallback: string[]) => {
    const key = names.find((name) => name in edits);
    return key ? ((edits[key] as string[]) ?? []) : fallback;
  };
  return {
    ...entry,
    type: text("Type", entry.type),
    capabilities: list(["Capabilities"], entry.capabilities),
    countries: list(["Country", "Location"], entry.countries),
    size: text("Size", entry.size),
    workStatus: text("Work Status", entry.workStatus),
    autonomy: text("Autonomy", entry.autonomy),
    rating: text("Rating", entry.rating),
    familiarity: text("Familiarity", entry.familiarity),
    workedTogether: text("Worked Together", entry.workedTogether),
    workWith: text("Work With?", entry.workWith),
    website: text("Website", entry.website),
    instagram: text("Instagram", entry.instagram),
    linkedin: text("LinkedIn", entry.linkedin),
  };
}
