/**
 * The server decides whether a Review decision is shadow, a dry-run plan, or saved to Notion, and that can change
 * while a tab is open (Jonathan opened Review, writeback was switched on, his Approve for Tristan Bagot stayed
 * local because the page still believed "off"). So the page asks again before every decision and when the tab
 * wakes up, and a decision kept locally while the mode was off is offered as "Save now" once the mode is on.
 */
import type { QueueState } from "./review-queue";

/** What the server says it will do (or did) for Review decisions: shadow, a dry-run plan, or saving to Notion. */
export interface WritebackMode {
  mode: "off" | "dry" | "on";
  /** How many entries are in the pilot. The ids stay on the server, which answers shadow for the rest. */
  pilotCount: number;
  /** On with no pilot list: every Needs Review entry saves. */
  all?: boolean;
  /** BLACKBOOK_WRITEBACK=1 on a Vercel preview: behaves as dry, never saves. */
  preview?: boolean;
  /** Setup only: the write key's bot id when it is not yet in the committed list. Not a secret. */
  writeBotId?: string;
}

export const OFF_MODE: WritebackMode = { mode: "off", pilotCount: 0 };
/** The note the client stores when the server answered shadow because writeback was off (see send in live-review). */
export const SHADOW_OFF_NOTE = "writeback is off";

type Fetcher = (input: string, init?: RequestInit) => Promise<Pick<Response, "ok" | "status" | "json">>;

/** Asks the server for the current mode, never from a cache. Null when it could not be read. */
export async function loadMode(fetcher: Fetcher): Promise<WritebackMode | null> {
  try {
    const response = await fetcher("/api/review/mode", { cache: "no-store" });
    if (!response.ok) return null;
    const data = (await response.json()) as Partial<WritebackMode> | null;
    if (!data || (data.mode !== "off" && data.mode !== "dry" && data.mode !== "on")) return null;
    return data as WritebackMode;
  } catch {
    return null;
  }
}

/** The mode a decision acts on: only a mode the server just confirmed. A failed refresh counts as off (the decision stays local and offers Save now later). The last known mode is for display only. */
export const modeForDeciding = (fresh: WritebackMode | null): WritebackMode => fresh ?? OFF_MODE;

/** The mode a refresh acts on. A refresh a newer one has superseded answers off: its answer may be stale, so nothing is sent on it. */
export const modeAfterRefresh = (fresh: WritebackMode | null, superseded: boolean): WritebackMode => (superseded ? OFF_MODE : modeForDeciding(fresh));

/** Retry re-checks the mode like Save now: a failed decision is POSTed again only when the fresh mode sends decisions; otherwise it stays local and failed. */
export const retrySends = (live: WritebackMode) => sendsDecision(live);

/** A decision is sent to the server in dry (to show the plan) and on (to save). Off keeps it in the browser. */
export const sendsDecision = (mode: WritebackMode) => mode.mode === "on" || mode.mode === "dry";

/**
 * A decision held only in this browser although saving is now on: made while the mode read off (no sync state), or
 * answered shadow because writeback was off. A shadow answer for another reason (outside the pilot) stays shadow.
 */
export function heldLocally(state: QueueState, entryId: string, mode: WritebackMode): boolean {
  if (mode.mode !== "on") return false;
  const decision = state.decisions[entryId];
  if (!decision?.id) return false;
  return decision.sync === undefined || (decision.sync === "shadow" && decision.syncNote === SHADOW_OFF_NOTE);
}

export const heldLocallyIds = (state: QueueState, mode: WritebackMode) => state.history.filter((id) => heldLocally(state, id, mode));
