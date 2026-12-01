import { createHash } from "node:crypto";
import type { Action } from "./writeback-contract";

/**
 * What a log comment holds (README lists the same): ids, timestamps, the action, the property values the
 * decision changed (before and after, for Undo and ingest), his free-text answers (ingest needs them for
 * provenance), the URL fields he answered None for, confirmed fields with their value, and for a Notes append
 * only the date, a hash of the signed line, and a hash and byte length of the Notes text it was appended to.
 * The signed Notes line itself is NOT stored: its text lives in Notes only.
 *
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
export interface NotesAppend {
  date: string;
  /** sha256 (first 16 hex) of the exact signed line. */
  hash: string;
  /** The Notes text the line was appended to: hash and UTF-8 byte length. The prior text must stay an exact prefix. */
  before: { hash: string; bytes: number };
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
  /** The Notes append (append-only, never reverted), by hashes only. Null when none. */
  notesAppend: NotesAppend | null;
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

/** Splits text into pieces of at most `size` UTF-16 units without ever cutting a surrogate pair in two. */
export function chunkText(text: string, size = CHUNK): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; ) {
    let end = Math.min(i + size, text.length);
    if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--;
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}

export function encodeRecord(record: LogRecord) {
  return chunkText(LOG_PREFIX + JSON.stringify(record)).map((content) => ({ type: "text" as const, text: { content } }));
}

export const sha16 = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const utf8 = (text: string) => Buffer.from(text, "utf8");
export const notesBase = (plain: string): NotesAppend["before"] => ({ hash: sha16(plain), bytes: utf8(plain).length });
/** The Notes text the append was planned against is still an exact prefix of the live Notes. */
export const notesPrefixOk = (before: NotesAppend["before"], live: string) => {
  const bytes = utf8(live);
  return bytes.length >= before.bytes && sha16(bytes.subarray(0, before.bytes).toString("utf8")) === before.hash;
};
/** Notes is unchanged since the plan: same text, nothing appended yet. */
export const notesUnchanged = (before: NotesAppend["before"], live: string) => notesBase(live).hash === before.hash && utf8(live).length === before.bytes;
/** The exact line is a whole line of the text, never just a piece of a longer one ("Met Sam" is not in "Met Samantha"). */
export const hasLine = (text: string, line: string) => text === line || text.startsWith(`${line}\n`) || text.endsWith(`\n${line}`) || text.includes(`\n${line}\n`);
/** The signed line has been appended: the old text is a prefix and the exact line follows it. */
export const notesLanded = (n: NotesAppend, live: string, line?: string) => {
  if (!notesPrefixOk(n.before, live) || utf8(live).length <= n.before.bytes) return false;
  if (line === undefined) return true;
  const tail = utf8(live).subarray(n.before.bytes).toString("utf8");
  return (tail.startsWith("\n") ? tail.slice(1) : tail).startsWith(line);
};

export interface LogComment {
  id: string;
  created_by?: { id?: string };
  rich_text: { plain_text?: string }[];
}

export interface ParsedLog {
  decisions: Map<string, DecisionRecord>;
  undone: Set<string>;
  /** Hashes of "how do you know them" texts that a decision on this page appended to Notes. */
  knowHashes: Map<string, NotesAppend>;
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
