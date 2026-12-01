import { createHash } from "node:crypto";
import type { Action } from "./writeback-contract";

/**
 * The decision log: one Notion page comment per decision (and one per undo), written by the web app's own
 * integration. It is the durable store (Vercel keeps nothing), the idempotency check, the source of the
 * "before" snapshot Undo restores, and what `keeper.py ingest-decisions` turns into set_by jonathan
 * provenance. Private (it can hold his words), so it lives only on the Notion page and is never returned to
 * the browser. Only comments created by the write integration's bot are trusted; anyone else's are ignored.
 */
export type Val = string | string[] | null;
export interface LoggedAnswer {
  questionIndex: number | null;
  question: string;
  answer: string;
  /** The schema field this answer set, when it set one. */
  field?: string;
}
export interface DecisionRecord {
  v: 1;
  kind: "decision";
  decisionId: string;
  entryId: string;
  action: Action;
  /** ISO timestamp (server clock). */
  at: string;
  /** Europe/London calendar date used for Status Last Verified and the signed lines. */
  date: string;
  /** Property name to value, for every property the decision writes (not Notes). */
  before: Record<string, Val>;
  after: Record<string, Val>;
  /** The exact signed line appended to Notes, or null. Notes is append-only and never reverted. */
  notesAppend: string | null;
  knowHash: string | null;
  answers: LoggedAnswer[];
  /** URL fields he answered "None" for: stay empty, agents must not search or ask again. */
  none: string[];
  /** Fields he confirmed ("Looks right") or changed in the prompt, with the value at decision time. */
  confirmed: { field: string; value: Val }[];
}
export interface UndoRecord {
  v: 1;
  kind: "undo";
  decisionId: string;
  entryId: string;
  at: string;
}
export type LogRecord = DecisionRecord | UndoRecord;

export const LOG_PREFIX = "BBWB1 ";
const CHUNK = 1900; // Notion allows 2000 characters per rich text item

export function encodeRecord(record: LogRecord) {
  const raw = LOG_PREFIX + JSON.stringify(record);
  const items: { type: "text"; text: { content: string } }[] = [];
  for (let i = 0; i < raw.length; i += CHUNK) items.push({ type: "text", text: { content: raw.slice(i, i + CHUNK) } });
  return items;
}

export interface LogComment {
  id: string;
  created_by?: { id?: string };
  rich_text: { plain_text?: string }[];
}

export interface ParsedLog {
  decisions: Map<string, DecisionRecord>;
  undone: Set<string>;
  /** Hashes of "how do you know them" texts that a decision on this page appended to Notes. */
  knowHashes: Map<string, string>;
}

export function parseLog(comments: LogComment[], trustedBotId: string): ParsedLog {
  const log: ParsedLog = { decisions: new Map(), undone: new Set(), knowHashes: new Map() };
  for (const comment of comments) {
    if (!trustedBotId || comment.created_by?.id !== trustedBotId) continue;
    const raw = comment.rich_text.map((item) => item.plain_text ?? "").join("");
    if (!raw.startsWith(LOG_PREFIX)) continue;
    let record: LogRecord;
    try {
      record = JSON.parse(raw.slice(LOG_PREFIX.length)) as LogRecord;
    } catch {
      continue;
    }
    if (record?.v !== 1 || typeof record.decisionId !== "string") continue;
    if (record.kind === "undo") log.undone.add(record.decisionId);
    else if (record.kind === "decision" && !log.decisions.has(record.decisionId)) {
      log.decisions.set(record.decisionId, record);
      if (record.knowHash && record.notesAppend) log.knowHashes.set(record.knowHash, record.notesAppend);
    }
  }
  return log;
}

export const knowHash = (text: string) =>
  createHash("sha256").update(text.toLowerCase().replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16);
