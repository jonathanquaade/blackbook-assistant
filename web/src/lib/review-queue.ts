import type { EditValues } from "./live/review-schema";

/**
 * Shadow review decisions, held in the browser only. Nothing here is sent anywhere and nothing writes to
 * Notion (writeback is SPEC stage 3). The mapping is what stage 3 would apply: approve is Jonathan's
 * Verified, request-changes is Revisit with the note as its instruction, reject is Rejected.
 */
export type Action = "approve" | "request-changes" | "reject";
export interface Decision {
  action: Action;
  note: string;
  at: string;
  edits?: EditValues;
}
export interface QueueState {
  decisions: Record<string, Decision>;
  /** Decided ids, oldest first. Undo pops the last. */
  history: string[];
  /** Local edits not yet attached to a decision, per entry. */
  edits: Record<string, EditValues>;
}
export const emptyQueue: QueueState = { decisions: {}, history: [], edits: {} };
export const WOULD_SET: Record<Action, string> = { approve: "Verified", "request-changes": "Revisit", reject: "Rejected" };

export function decide(state: QueueState, id: string, action: Action, note: string, at = new Date().toISOString()): QueueState {
  const edits = state.edits[id];
  return {
    ...state,
    decisions: { ...state.decisions, [id]: { action, note: note.trim(), at, ...(edits && Object.keys(edits).length ? { edits } : {}) } },
    history: [...state.history.filter((item) => item !== id), id],
  };
}

/** Removes the last decision. Returns the id it restored so the caller can move the queue back to it. */
export function undo(state: QueueState): { state: QueueState; id: string | null } {
  const id = state.history.at(-1);
  if (!id) return { state, id: null };
  const decisions = { ...state.decisions };
  delete decisions[id];
  return { state: { ...state, decisions, history: state.history.slice(0, -1) }, id };
}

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
      history: Array.isArray(parsed.history) ? parsed.history.filter((id) => typeof id === "string") : [],
      edits: parsed.edits && typeof parsed.edits === "object" ? parsed.edits : {},
    };
  } catch {
    return emptyQueue;
  }
}

/** Entries in the queue with no local decision yet. */
export const undecidedCount = (ids: string[], decisions: Record<string, Decision>) => ids.filter((id) => !decisions[id]).length;
