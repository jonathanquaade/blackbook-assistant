import type { EditValue, EditValues } from "./live/review-schema";

/**
 * Review decisions, held in the browser. In shadow mode (the default) nothing here is sent anywhere. When the
 * owner-only writeback is on (SPEC stage 3) each decision carries the id it was minted with and a sync state, and
 * stays here until the server confirms it saved: approve is Jonathan's Verified, request-changes is Revisit with
 * the note as its instruction, reject is Rejected.
 */
/**
 * pending: a request is in flight (or was, when the page closed). saved: Notion read-back matched. failed: the
 * server could not confirm it (5xx, timeout, mismatch, refused): retry. conflict: the entry changed in Notion,
 * nothing was written. shadow: the server refused to write it (outside the pilot, or writeback off).
 */
export type SyncState = "pending" | "saved" | "failed" | "conflict" | "shadow";
export type Action = "approve" | "request-changes" | "reject";
export interface Decision {
  /** Minted once when he presses the button; every retry sends the same id, so Notion is written once. */
  id?: string;
  /** Undefined in shadow mode (never sent). */
  sync?: SyncState;
  syncNote?: string;
  /** When the server confirmed the save (browser clock); a later edit of the page can mean a new review cycle. Older decisions fall back to `at`. */
  savedAt?: string;
  /** Server marker from the save: the page's last_edited_time read back after the write, and the server clock (ms) right after that read. */
  savedEdited?: string;
  savedServerAt?: number;
  /** The Open Questions text he was looking at, so the server can tell if it changed since. */
  seen?: string;
  /** The value each edited field had on the card the edits were made from; the server refuses the edit if Notion moved on. */
  base?: EditValues;
  action: Action;
  note: string;
  at: string;
  edits?: EditValues;
  /**
   * What the entry's local edits, answers, confirmations and "know them" text were just before an approval
   * through "Before you approve". Undo puts them back, so a Yes tapped in the prompt does not outlive an undone
   * approval. Keys absent here mean "there was none".
   */
  snapshot?: { edits?: EditValues; answers?: Record<string, Answer>; confirmed?: Record<string, Answer>; know?: Answer };
}
/**
 * An answer to one of the agent's open questions, in Jonathan's words. Shaped so stage 3 can send it to
 * Notion later. questionIndex null is the free "How do you know them?" line. Shadow mode: browser only.
 */
export interface Answer {
  entryId: string;
  questionIndex: number | null;
  question: string;
  answer: string;
  fieldSet?: { field: string; value: string };
  /** Link fields of the question he marked None (never the question's other links). */
  none?: string[];
  /** A None for some links of a question he did not finish: recorded, but the question stays open. */
  partial?: boolean;
  /** For a confirmation: the typed value he was looking at when he confirmed it. */
  seen?: EditValue;
  at: string;
}
export const KNOW_QUESTION = "How do you know them?";
/** An open question that is the "How do you know them?" question in the agent's words. It becomes the one KNOW box. */
export const isKnowQuestion = (question: string) => /\bhow do you know (them|her|him|this person)\b/i.test(question);

export interface QueueState {
  decisions: Record<string, Decision>;
  /** Answers per entry, keyed by question number. Undo never touches them. */
  answers: Record<string, Record<string, Answer>>;
  /** "Looks right" / changed confirmations of unsure fields, per entry, keyed by field name. */
  confirmed: Record<string, Record<string, Answer>>;
  /** The "How do you know them?" text per entry, kept apart from the numbered questions. */
  know: Record<string, Answer>;
  /** Decided ids, oldest first. Undo pops the last. */
  history: string[];
  /** Local edits not yet attached to a decision, per entry. */
  edits: Record<string, EditValues>;
}
export const emptyQueue: QueueState = { decisions: {}, answers: {}, confirmed: {}, know: {}, history: [], edits: {} };
export const WOULD_SET: Record<Action, string> = { approve: "Verified", "request-changes": "Revisit", reject: "Rejected" };

export const newDecisionId = () => crypto.randomUUID();

/**
 * A decision Notion holds or may hold (sending, saved, or failed after its log may have landed) is replaced only
 * by an explicit Undo: deciding again would drop the id Undo needs. A conflict or shadow answer wrote nothing, and
 * with writeback off there is no sync state at all, so those can be decided again.
 */
export const decisionLocked = (state: QueueState, id: string) => {
  const sync = state.decisions[id]?.sync;
  return sync === "pending" || sync === "saved" || sync === "failed";
};

/** The message for the undo bar when he tries to decide an entry whose decision Notion holds; null when deciding is allowed. */
export const lockedNotice = (state: QueueState, id: string) => (decisionLocked(state, id) ? "This entry already has a decision. Undo it first to decide again." : null);

export function decide(state: QueueState, id: string, action: Action, note: string, at = new Date().toISOString(), decisionId = newDecisionId()): QueueState {
  if (decisionLocked(state, id)) return state;
  const edits = state.edits[id];
  return {
    ...state,
    decisions: { ...state.decisions, [id]: { id: decisionId, action, note: note.trim(), at, ...(edits && Object.keys(edits).length ? { edits } : {}) } },
    history: [...state.history.filter((item) => item !== id), id],
  };
}

/** Removes the last decision. Returns the id it restored so the caller can move the queue back to it. */
export function undo(state: QueueState): { state: QueueState; id: string | null } {
  const id = state.history.at(-1);
  if (!id) return { state, id: null };
  return { state: undoDecision(state, id), id };
}

/**
 * Removes the decision an Undo was started for, after the server answered. By then the shared queue may have changed
 * (another tab decided a different entry, so `history.at(-1)` is no longer the entry that was undone), so it removes
 * the CAPTURED entry only, and only if that entry still holds the captured decision id. Otherwise nothing changes.
 */
export function undoCaptured(state: QueueState, id: string, decisionId: string | undefined): QueueState {
  const current = state.decisions[id];
  if (!current || current.id !== decisionId) return state;
  return undoDecision(state, id);
}

/** Removes one decision locally (and restores what the approval prompt changed), whichever it is in the history. */
export function undoDecision(state: QueueState, id: string): QueueState {
  const decisions = { ...state.decisions };
  const snapshot = decisions[id]?.snapshot;
  delete decisions[id];
  let next: QueueState = { ...state, decisions, history: state.history.filter((item) => item !== id) };
  if (snapshot) {
    const restore = <T,>(table: Record<string, T>, value: T | undefined) => {
      const copy = { ...table };
      if (value === undefined) delete copy[id];
      else copy[id] = value;
      return copy;
    };
    next = {
      ...next,
      edits: restore(next.edits, snapshot.edits),
      answers: restore(next.answers, snapshot.answers),
      confirmed: restore(next.confirmed, snapshot.confirmed),
      know: restore(next.know, snapshot.know),
    };
  }
  return next;
}

/**
 * Whether a decision counts toward "decided" (the rail badge and the queue). With writeback live, only a
 * decision that is saved or being saved counts: one that failed, conflicted or was refused was never saved.
 */
export const countsAsDecided = (decision: Decision | undefined, live: boolean) =>
  Boolean(decision) && (!live || decision?.sync === "pending" || decision?.sync === "saved");

/** Decisions that need him: failed, conflicted, or interrupted while saving (pending with nothing in flight). */
export const problemIds = (state: QueueState, inflight: string[] = []) =>
  state.history.filter((id) => {
    const sync = state.decisions[id]?.sync;
    return sync === "failed" || sync === "conflict" || (sync === "pending" && !inflight.includes(id));
  });

export function saveEdits(state: QueueState, id: string, edits: EditValues): QueueState {
  const next = { ...state.edits };
  if (Object.keys(edits).length) next[id] = edits;
  else delete next[id];
  return { ...state, edits: next };
}

/** The next entry to show after deciding the one at `index`: the next undecided, else the next entry, else stay. */
export function advance(ids: string[], index: number, decisions: Record<string, Decision>): number {
  for (let i = index + 1; i < ids.length; i++) if (!decisions[ids[i]]) return i;
  return Math.min(index + 1, ids.length - 1);
}

export function parseQueue(raw: string | null): QueueState {
  try {
    const parsed = JSON.parse(raw ?? "") as Partial<QueueState>;
    return {
      decisions: parsed.decisions && typeof parsed.decisions === "object" ? parsed.decisions : {},
      answers: parsed.answers && typeof parsed.answers === "object" ? parsed.answers : {},
      confirmed: parsed.confirmed && typeof parsed.confirmed === "object" ? parsed.confirmed : {},
      know: parsed.know && typeof parsed.know === "object" ? parsed.know : {},
      history: Array.isArray(parsed.history) ? parsed.history.filter((id) => typeof id === "string") : [],
      edits: parsed.edits && typeof parsed.edits === "object" ? parsed.edits : {},
    };
  } catch {
    return emptyQueue;
  }
}

/** Entries in the queue with no local decision yet. */
export const undecidedCount = (ids: string[], decisions: Record<string, Decision>) => ids.filter((id) => !decisions[id]).length;

/**
 * Records an answer. A pill answer also sets the field in the entry's local edits, the same store as
 * Edit/Save, so the approve gate sees it. An empty answer clears the record.
 */
export function answerQuestion(
  state: QueueState,
  entryId: string,
  questionIndex: number,
  question: string,
  answer: string,
  fieldSet?: { field: string; value: string },
  at = new Date().toISOString(),
  none?: string[],
  partial?: boolean,
): QueueState {
  const mine = { ...(state.answers[entryId] ?? {}) };
  const clean = answer.trim();
  if (!clean) delete mine[String(questionIndex)];
  else mine[String(questionIndex)] = { entryId, questionIndex, question, answer: clean, ...(fieldSet ? { fieldSet } : {}), ...(none?.length ? { none } : {}), ...(partial ? { partial } : {}), at };
  const next = { ...state, answers: { ...state.answers, [entryId]: mine } };
  return fieldSet && clean ? { ...next, edits: { ...next.edits, [entryId]: { ...(next.edits[entryId] ?? {}), [fieldSet.field]: fieldSet.value } } } : next;
}

export function setKnow(state: QueueState, entryId: string, text: string, at = new Date().toISOString()): QueueState {
  const clean = text.trim();
  const know = { ...state.know };
  if (!clean) delete know[entryId];
  else know[entryId] = { entryId, questionIndex: null, question: KNOW_QUESTION, answer: clean, at };
  return { ...state, know };
}

/** Everything Jonathan answered for an entry, in the record shape stage 3 would send. */
export const answerRecords = (state: QueueState, entryId: string): Answer[] => [
  ...Object.values(state.answers[entryId] ?? {}).sort((a, b) => (a.questionIndex ?? 0) - (b.questionIndex ?? 0)),
  ...(state.know[entryId] ? [state.know[entryId]] : []),
];

/** Records that an unsure field was confirmed ("Looks right") or changed, with the agent's reason. */
export function confirmField(state: QueueState, entryId: string, field: string, reason: string | null, value: string, looksRight: boolean, at = new Date().toISOString(), seen?: EditValue): QueueState {
  const mine = { ...(state.confirmed[entryId] ?? {}) };
  mine[field] = { entryId, questionIndex: null, question: `Check ${field}${reason ? `: ${reason}` : ""}`, answer: looksRight ? "Looks right" : value, fieldSet: { field, value }, seen: seen === undefined ? value : seen, at };
  return { ...state, confirmed: { ...state.confirmed, [entryId]: mine } };
}

/** Attaches what the server needs to a fresh decision: the questions he saw and whether it is to be sent. */
export function markSent(state: QueueState, entryId: string, seen: string, send: boolean, base: EditValues = {}): QueueState {
  const current = state.decisions[entryId];
  if (!current) return state;
  return { ...state, decisions: { ...state.decisions, [entryId]: { ...current, seen, base, ...(send ? { sync: "pending" as const } : {}) } } };
}

/** Records the server's answer for a decision, only if it is still the decision that was sent. */
export function markSync(state: QueueState, entryId: string, decisionId: string, sync: SyncState | undefined, syncNote?: string, marker?: { pageEdited?: string; savedAtMs?: number }): QueueState {
  const current = state.decisions[entryId];
  if (!current || current.id !== decisionId) return state;
  const { sync: _sync, syncNote: _note, savedEdited: _edited, savedServerAt: _server, ...rest } = current;
  void _edited;
  void _server;
  void _sync;
  void _note;
  const savedAt = sync === "saved" ? new Date().toISOString() : undefined;
  return { ...state, decisions: { ...state.decisions, [entryId]: { ...rest, ...(sync ? { sync } : {}), ...(syncNote ? { syncNote } : {}), ...(savedAt ? { savedAt } : {}), ...(sync === "saved" && marker?.pageEdited ? { savedEdited: marker.pageEdited } : {}), ...(sync === "saved" && typeof marker?.savedAtMs === "number" ? { savedServerAt: marker.savedAtMs } : {}) } } };
}

/** Allowance for the server clocks of two instances differing when comparing a read start to a save. */
export const CYCLE_SKEW_MS = 5000;

/**
 * A saved decision belongs to one review cycle. "Request changes" sends the entry to Revisit; an agent reworks it and
 * returns it to Needs Review, but the old decision would still lock it here (and Undo refuses, the page no longer
 * matches its snapshots). So when a FRESH server read lists the entry (the queue holds only Needs Review entries) AND
 * the server shows the page left the decided state, that is a new cycle: drop the decision, its lock and everything
 * scoped to that cycle (answers, confirmations, edits, None marks, the know-them draft: they belong to questions that
 * no longer exist, and resending them is refused). Nothing is undone and nothing is sent.
 *
 * "Left the decided state" is proved by the server, never by the browser clock (Notion's edit times have minute
 * precision): the page's last_edited_time is newer than the one read back right after the save, OR the page was read
 * live from Notion (`confirmedAt`) after the save was confirmed, which also catches a rework in the same minute.
 * A stale queue snapshot has neither, so it never retires a decision. Decisions saved before the server marker existed
 * fall back to comparing the page's edit time with the save time. Unconfirmed decisions are left alone.
 */
export function retireFinishedCycles(state: QueueState, fresh: { id: string; lastEdited: string; confirmedAt?: number }[]): QueueState {
  const retired = fresh.filter((entry) => {
    const decision = state.decisions[entry.id];
    if (decision?.sync !== "saved") return false;
    const edited = Date.parse(entry.lastEdited);
    const marker = decision.savedEdited ? Date.parse(decision.savedEdited) : NaN;
    if (Number.isFinite(marker)) {
      if (Number.isFinite(edited) && edited > marker) return true;
      // confirmedAt and savedServerAt come from two serverless instances, so the page's own edit time must also not be older than the save's.
      return Number.isFinite(edited) && edited >= marker && typeof decision.savedServerAt === "number" && typeof entry.confirmedAt === "number" && entry.confirmedAt > decision.savedServerAt + CYCLE_SKEW_MS;
    }
    const saved = Date.parse(decision.savedAt ?? decision.at);
    return Number.isFinite(edited) && Number.isFinite(saved) && edited > saved;
  });
  if (retired.length === 0) return state;
  const gone = new Set(retired.map((entry) => entry.id));
  const without = <T,>(table: Record<string, T>) => Object.fromEntries(Object.entries(table).filter(([id]) => !gone.has(id)));
  return {
    ...state,
    decisions: without(state.decisions),
    answers: without(state.answers),
    confirmed: without(state.confirmed),
    know: without(state.know),
    edits: without(state.edits),
    history: state.history.filter((id) => !gone.has(id)),
  };
}

/** Decisions still waiting for Notion to confirm (pending or failed), oldest first. */
export const unsyncedIds = (state: QueueState) =>
  state.history.filter((id) => state.decisions[id]?.sync === "pending" || state.decisions[id]?.sync === "failed");

export interface DecisionPayload {
  decisionId: string;
  entryId: string;
  action: Action;
  note: string;
  edits: EditValues;
  base: EditValues;
  seenOpenQuestions: string;
  answers: { questionIndex: number | null; question: string; answer: string; fieldSet?: { field: string; value: string }; none?: string[]; partial?: boolean }[];
  confirmations: { field: string; value: EditValue }[];
  know: string;
}
/** What the browser sends for one decision. Rebuilt from the stored state, so a retry sends the same thing. Null when there is no decision. */
export function decisionPayload(state: QueueState, entryId: string): DecisionPayload | null {
  const decision = state.decisions[entryId];
  if (!decision?.id) return null;
  const answers = Object.values(state.answers[entryId] ?? {}).sort((a, b) => (a.questionIndex ?? 0) - (b.questionIndex ?? 0));
  const useAnswers = decision.action !== "reject";
  return {
    decisionId: decision.id,
    entryId,
    action: decision.action,
    note: decision.note,
    edits: decision.edits ?? {},
    base: decision.base ?? {},
    seenOpenQuestions: decision.seen ?? "",
    answers: useAnswers ? answers.map(({ questionIndex, question, answer, fieldSet, none, partial }) => ({ questionIndex, question, answer, ...(fieldSet ? { fieldSet } : {}), ...(none?.length ? { none } : {}), ...(partial ? { partial } : {}) })) : [],
    confirmations: useAnswers ? Object.entries(state.confirmed[entryId] ?? {}).map(([field, item]) => ({ field, value: item.seen ?? null })) : [],
    know: decision.action === "approve" ? (state.know[entryId]?.answer ?? "") : "",
  };
}
