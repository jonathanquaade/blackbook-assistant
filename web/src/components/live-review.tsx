"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ArrowLeft, ArrowRight, Check, ExternalLink, ImageOff, RotateCcw, Undo2, X } from "lucide-react";
import type { ReviewEntry, ReviewWorkItem } from "@/lib/live/review";
import { editPayload, entryValue, linkHref, mergeEdits, type EditField, type EditValues } from "@/lib/live/review-schema";
import { approveAttempt, approvePrompt, canApprove, blockerText, canOfferNone, confirmSeen, fieldHasValue, noneFields, noneKey, splitQuestions, gateComplete, isMissing, gateKeyAction, gateOptions, gateSelected, pressNone, typeAfterNone, questionAnswered, questionList, type PromptQuestion, type PromptResult, type PromptUnsure, type SchemaStatus } from "@/lib/review-approve";
import { KNOW_QUESTION, type Answer } from "@/lib/review-queue";
import { candidateNames, matchPeople, type Person } from "@/lib/review-answers";
import { advance, countsAsDecided, decide, decisionLocked, decisionPayload, lockedNotice, isKnowQuestion, markSent, markSync, parseQueue, problemIds, retireFinishedCycles, saveEdits, undo, undoCaptured, undoDecision, WOULD_SET, type Action, type Decision, type SyncState } from "@/lib/review-queue";
import { createQueueStore } from "@/lib/queue-store";
import { setLiveReviewCount } from "@/lib/review-count";
import type { LiveResult } from "@/lib/live/search";
import { LiveProfileDialog } from "./live-profile-dialog";
import { applyProposal, detectChoice, detectProposal, fieldView } from "@/lib/review-proposal";
import { Modal } from "./modal";
import { heldLocally, heldLocallyIds, loadMode, modeAfterRefresh, OFF_MODE, SHADOW_OFF_NOTE, retrySends, sendsDecision, type WritebackMode } from "@/lib/review-mode";

const KEY = "blackbook.shadow-review.v2";
const LABEL: Record<Action, string> = { approve: "Approved", "request-changes": "Changes requested", reject: "Rejected" };

interface DryPlan {
  fields: { name: string; from: unknown; to: unknown }[];
  also: string[];
}
const shown = (value: unknown) => (Array.isArray(value) ? value.join(", ") : value === null || value === undefined || value === "" ? "empty" : String(value));
const trimStop = (text: string) => text.replace(/[.\s]+$/, "");
/** The one sentence that names where a decision stands with Notion. Null in shadow mode (nothing was sent). */
type SyncKind = "saving" | "saved" | "failed" | "conflict" | "shadow";
function syncView(decision: Decision, inflight: boolean): { kind: SyncKind; text: string } | null {
  const reason = trimStop(decision.syncNote ?? "");
  if (decision.sync === "saved") return { kind: "saved", text: "Saved to Notion ✓" };
  if (decision.sync === "pending") return inflight ? { kind: "saving", text: "Saving…" } : { kind: "failed", text: "Not saved: the save was interrupted" };
  if (decision.sync === "failed") return { kind: "failed", text: `Not saved: ${reason || "Notion did not confirm it"}` };
  if (decision.sync === "conflict") return { kind: "conflict", text: `Conflict: ${reason || "the entry changed in Notion"}` };
  if (decision.sync === "shadow") return { kind: "shadow", text: `Not saved: ${reason || "shadow mode"}` };
  return null;
}
const HELD_TEXT = "Not saved (made before saving was on)";
function decidedLabel(decision: Decision, inflight: boolean, held = false) {
  const base = LABEL[decision.action];
  if (held) return `${base} (${HELD_TEXT})`;
  return syncView(decision, inflight)?.text ? `${base} (${syncView(decision, inflight)?.text.replace(/ ✓$/, "")})` : `${base} (would set ${WOULD_SET[decision.action]})`;
}
/** "Would write: Rating empty to 4, Verified, Notes +1 line" from a dry-run plan. */
const planSummary = (plan: DryPlan) => `Would write: ${[...plan.fields.map((item) => `${item.name} ${shown(item.from)} to ${shown(item.to)}`), ...plan.also].join(", ")}`;

function SyncLine({ name, decision, inflight, held, onRetry, onReview, onSaveNow }: { name?: string; decision: Decision; inflight: boolean; held?: boolean; onRetry: () => void; onReview: () => void; onSaveNow: () => void }) {
  if (held && !inflight) {
    return (
      <div className="sync-line sync-failed" role="alert">
        <span>
          {name && <strong>{name}: </strong>}
          {HELD_TEXT}
        </span>
        <span aria-hidden="true"> · </span>
        <button type="button" className="pill-retry" onClick={onSaveNow}>
          Save now
        </button>
      </div>
    );
  }
  const view = syncView(decision, inflight);
  if (!view) return null;
  const bad = view.kind === "failed" || view.kind === "conflict";
  return (
    <div className={`sync-line sync-${view.kind}`} role={bad ? "alert" : "status"}>
      <span>
        {name && <strong>{name}: </strong>}
        {view.text}
      </span>
      {view.kind === "failed" && (
        <>
          <span aria-hidden="true"> · </span>
          <button type="button" className="pill-retry" onClick={onRetry}>
            Retry
          </button>
        </>
      )}
      {view.kind === "conflict" && (
        <>
          <span aria-hidden="true"> · </span>
          <button type="button" className="pill-retry" onClick={onReview}>
            Review again
          </button>
        </>
      )}
    </div>
  );
}

/** Local decisions only: browser storage, never sent anywhere. Shared by tabs through createQueueStore. */
const queueStore = createQueueStore(() => (typeof localStorage === "undefined" ? null : localStorage), KEY);
const peek = queueStore.peek;
function useQueue() {
  const raw = useSyncExternalStore(
    (notify) => {
      const stop = queueStore.subscribe(notify);
      // Another tab wrote the queue: re-read it.
      const onStorage = (event: StorageEvent) => {
        if (event.key === null || event.key === KEY) queueStore.notify();
      };
      window.addEventListener("storage", onStorage);
      return () => {
        stop();
        window.removeEventListener("storage", onStorage);
      };
    },
    queueStore.raw,
    () => "",
  );
  const state = useMemo(() => parseQueue(raw), [raw]);
  return { state, update: queueStore.update };
}

const mediaUrl = (id: string, file: string) => `/api/review-media?page=${encodeURIComponent(id)}&file=${encodeURIComponent(file)}`;
const hostOf = (value: string) => {
  try {
    return new URL(value).hostname.replace(/^www\./, "");
  } catch {
    return value;
  }
};

export function LiveReview() {
  const [entries, setEntries] = useState<ReviewEntry[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [nextOffset, setNextOffset] = useState<number | null>(0);
  const [index, setIndex] = useState(0);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [schema, setSchema] = useState<EditField[]>([]);
  const [schemaStatus, setSchemaStatus] = useState<SchemaStatus>("loading");
  const busy = useRef(false);
  const undoing = useRef(false);
  const deciding = useRef(false);
  const { state, update } = useQueue();
  const [mode, setMode] = useState<WritebackMode>(OFF_MODE);
  const modeRef = useRef<WritebackMode>(OFF_MODE);
  const modeSeq = useRef(0);
  const [plans, setPlans] = useState<Record<string, DryPlan>>({});
  const [syncError, setSyncError] = useState("");
  /** Entries with a decision request in flight right now. A "pending" decision not in here was interrupted. */
  const [inflight, setInflight] = useState<string[]>([]);

  /** Asks the server for the mode now. Returns the mode to act on: a failed refresh counts as off. The shown mode only moves on a confirmed answer, and a slower, older answer never overwrites a newer one. */
  const refreshMode = useCallback(async (): Promise<WritebackMode> => {
    const seq = ++modeSeq.current;
    const fresh = await loadMode((input, init) => fetch(input, init));
    const superseded = seq !== modeSeq.current;
    if (fresh && !superseded) {
      modeRef.current = fresh;
      setMode(fresh);
    }
    return modeAfterRefresh(fresh, superseded);
  }, []);
  useEffect(() => {
    // The server decides whether decisions are shadow, planned (dry) or saved to Notion, and that can change while the
    // tab is open: ask on load, and again whenever the tab is focused or shown.
    void refreshMode();
    const onVisible = () => {
      if (document.visibilityState === "visible") void refreshMode();
    };
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refreshMode]);
  // In "on" every decision is sent; the server writes pilot entries and answers shadow (403) for the rest.
  const saves = (current: WritebackMode = mode) => current.mode === "on";

  const send = useCallback(
    async (entryId: string, liveMode: WritebackMode = modeRef.current) => {
      const payload = decisionPayload(peek(), entryId);
      if (!payload) return;
      const mark = (sync: SyncState | undefined, note?: string, marker?: { pageEdited?: string; savedAtMs?: number }) => update((current) => markSync(current, entryId, payload.decisionId, sync, note, marker));
      setInflight((current) => [...current.filter((id) => id !== entryId), entryId]);
      if (liveMode.mode === "on") mark("pending");
      try {
        const response = await fetch("/api/review/decision", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(35_000) });
        const data = (await response.json().catch(() => ({}))) as { state?: string; reason?: string; error?: string; plan?: DryPlan; pageEdited?: string; savedAtMs?: number };
        // Anything that is not a confirmed save ends as Failed (retry) or Conflict, never as endless pending.
        if (data.state === "saved") mark("saved", undefined, { pageEdited: data.pageEdited, savedAtMs: data.savedAtMs });
        else if (data.state === "dry" && data.plan) {
          setPlans((current) => ({ ...current, [entryId]: data.plan as DryPlan }));
          mark(undefined);
        } else if (data.state === "shadow") mark("shadow", data.reason === "pilot" ? "outside the pilot" : SHADOW_OFF_NOTE);
        else if (data.state === "conflict") mark("conflict", data.reason);
        else if (data.state === "invalid") mark("failed", data.error);
        else mark("failed", data.reason ?? "the server did not confirm it");
      } catch (error) {
        mark("failed", (error as Error)?.name === "TimeoutError" ? "Notion took too long" : "could not reach the server");
      } finally {
        setInflight((current) => current.filter((id) => id !== entryId));
      }
    },
    [update],
  );
  const problems = problemIds(state, inflight);
  const unsynced = problems.filter((id) => state.decisions[id]?.sync !== "conflict");
  useEffect(() => {
    // Closing the tab with unsaved decisions would lose them from this browser's view of what Notion has.
    if (unsynced.length === 0) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsynced.length]);

  const loadMore = useCallback(async (offset: number) => {
    if (busy.current) return;
    busy.current = true;
    setLoading(true);
    try {
      const response = await fetch(`/api/review?offset=${offset}&limit=12`, { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      const data = (await response.json()) as { entries: ReviewEntry[]; total: number; nextOffset: number | null };
      // A fresh read: an entry that is back in Needs Review after being reworked starts a new review cycle.
      update((current) => retireFinishedCycles(current, data.entries));
      setEntries((current) => [...current, ...data.entries]);
      setTotal(data.total);
      setNextOffset(data.nextOffset);
      setError("");
    } catch {
      setError("The Needs Review queue could not be read from Notion. Reload to try again.");
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }, [update]);

  useEffect(() => {
    // Loads the first slice, then the next one whenever the reader is within 3 entries of the end.
    // The server API is an external system, so an effect is the right place.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (nextOffset !== null && index >= entries.length - 3) void loadMore(nextOffset);
  }, [index, entries.length, nextOffset, loadMore]);

  const loadSchema = useCallback(() => {
    // The edit field set and options come from the Notion schema. Approve stays disabled until it is ok.
    setSchemaStatus("loading");
    fetch("/api/review/schema", { cache: "no-store" })
      .then((response) => (response.ok ? (response.json() as Promise<{ fields: EditField[] }>) : Promise.reject(new Error(String(response.status)))))
      .then((data) => {
        setSchema(data.fields);
        setSchemaStatus("ok");
      })
      .catch(() => setSchemaStatus("error"));
  }, []);
  useEffect(() => {
    // The schema API is an external system, so an effect is the right place.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadSchema();
  }, [loadSchema]);

  const entry = entries[index];
  const ids = useMemo(() => entries.map((item) => item.id), [entries]);
  const navRef = useRef({ ids, index });
  useEffect(() => {
    navRef.current = { ids, index };
  }, [ids, index]);
  // With writeback live, a decision that failed, conflicted or was refused was never saved and does not drop the badge.
  const undecided = total === null ? null : total - entries.filter((item) => countsAsDecided(state.decisions[item.id], mode.mode === "on")).length;
  useEffect(() => {
    setLiveReviewCount(undecided);
  }, [undecided]);
  const [indexResults, setIndexResults] = useState<LiveResult[]>([]);
  const [profile, setProfile] = useState<LiveResult | null>(null);
  const answerText = entry ? [state.know[entry.id]?.answer, ...Object.values(state.answers[entry.id] ?? {}).map((a) => a.answer)].filter(Boolean).join(" . ") : "";
  useEffect(() => {
    // Names in Jonathan's answers are looked up in the live index (owner-gated search, read-only).
    const names = candidateNames(answerText);
    if (names.length === 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setIndexResults([]);
      return;
    }
    const controller = new AbortController();
    Promise.all(
      names.map((name) =>
        fetch("/api/search", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: name }), signal: controller.signal })
          .then((response) => (response.ok ? (response.json() as Promise<{ results: LiveResult[] }>) : { results: [] }))
          .then((data) => data.results),
      ),
    )
      .then((lists) => setIndexResults(lists.flat()))
      .catch(() => undefined);
    return () => controller.abort();
  }, [answerText]);
  const people: Person[] = useMemo(
    () => [
      ...entries.map((item) => ({ id: item.id, name: item.name, source: "queue" as const })),
      ...indexResults.map((item) => ({ id: item.id, name: item.name, source: "index" as const })),
    ],
    [entries, indexResults],
  );
  const last = state.history.at(-1);
  const lastEntry = last ? entries.find((item) => item.id === last) : undefined;

  async function onDecide(action: Action, note: string, prompt?: PromptResult) {
    if (!entry) return;
    const id = entry.id;
    // A decision Notion holds is replaced only after an explicit Undo, or Undo would lose its id.
    const notice = lockedNotice(peek(), id);
    if (notice) {
      setSyncError(notice);
      return;
    }
    // The mode may have changed since the page loaded (writeback switched on): ask the server before deciding.
    if (deciding.current) return;
    deciding.current = true;
    let live: WritebackMode;
    try {
      live = await refreshMode();
    } finally {
      deciding.current = false;
    }
    update((current) => {
      if (decisionLocked(current, id)) return current;
      const next = prompt ? approvePrompt(current, id, prompt) : decide(current, id, action, note);
      // The value each edited field had on the card he edited from; the server refuses the edit if Notion moved on.
      const base = Object.fromEntries(Object.keys(next.decisions[id]?.edits ?? {}).map((name) => [name, entryValue(entry, name)]));
      return markSent(next, id, entry.openQuestions, saves(live), base);
    });
    if (sendsDecision(live)) void send(id, live);
    // Navigation may have moved during the awaited refresh: advance from where the page is now.
    const { ids: nowIds, index: nowIndex } = navRef.current;
    setIndex(advance(nowIds, nowIndex, { ...peek().decisions, [id]: { action, note, at: "" } }));
  }
  async function onUndo() {
    const result = undo(state);
    if (!result.id || undoing.current) return;
    const capturedId = result.id;
    const sent = state.decisions[capturedId];
    const capturedDecisionId = sent?.id;
    if (sent?.id && (sent.sync === "saved" || sent.sync === "pending" || sent.sync === "failed") && !inflight.includes(result.id)) {
      // A decision Notion may hold is undone in Notion first; the local copy goes only when that worked.
      undoing.current = true;
      try {
        const response = await fetch("/api/review/undo", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decisionId: sent.id, entryId: result.id }) });
        const data = (await response.json().catch(() => ({}))) as { state?: string; reason?: string };
        // A decision whose log entry never reached Notion has nothing to undo there.
        const nothingThere = sent.sync !== "saved" && data.state === "conflict" && /No saved decision/.test(data.reason ?? "");
        if (data.state !== "saved" && !nothingThere) {
          setSyncError(`Undo was not saved to Notion${data.reason ? `: ${trimStop(data.reason)}` : ""}. Nothing changed here.`);
          return;
        }
      } catch {
        setSyncError("Undo could not reach the server. Nothing changed here.");
        return;
      } finally {
        undoing.current = false;
      }
    }
    setSyncError("");
    update((current) => undoCaptured(current, capturedId, capturedDecisionId));
    const back = ids.indexOf(result.id);
    if (back >= 0) setIndex(back);
  }
  const decided = entry ? state.decisions[entry.id] : undefined;
  /** Conflict: nothing was written; "Review again" drops the local decision and goes back to the entry. */
  function reviewAgain(id: string) {
    update((current) => undoDecision(current, id));
    const back = ids.indexOf(id);
    if (back >= 0) setIndex(back);
  }
  /** A decision kept in this browser while the mode was off goes through the normal path: same decision id, re-checked mode. */
  async function saveNow(id: string) {
    const live = await refreshMode();
    if (!heldLocally(peek(), id, live)) return;
    update((current) => markSent(current, id, current.decisions[id]?.seen ?? "", true, current.decisions[id]?.base ?? {}));
    void send(id, live);
  }
  /** Retry re-asks the server for the mode first; if it is off (or unreadable) the decision stays local and failed. */
  async function retryNow(id: string) {
    const live = await refreshMode();
    if (!retrySends(live)) return;
    void send(id, live);
  }
  const nameOf = (id: string) => entries.find((item) => item.id === id)?.name ?? "An entry";
  const held = heldLocallyIds(state, mode);
  const lines = [...new Set([...(last ? [last] : []), ...problems, ...held])].filter((id) => state.decisions[id]);

  return (
    <div className="review-page page-enter">
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <LiveProfileDialog result={profile} onClose={() => setProfile(null)} />
      {entry ? (
        <LiveEntry
          key={entry.id}
          entry={entry}
          schema={schema}
          schemaStatus={schemaStatus}
          onRetrySchema={loadSchema}
          edits={state.edits[entry.id]}
          answers={state.answers[entry.id] ?? {}}
          confirmed={state.confirmed[entry.id] ?? {}}
          know={state.know[entry.id]}
          people={people}
          onOpenPerson={(person) => {
            if (person.source === "queue") {
              const at = ids.indexOf(person.id);
              if (at >= 0) setIndex(at);
            } else setProfile(indexResults.find((result) => result.id === person.id) ?? null);
          }}
          decided={decided ? decidedLabel(decided, inflight.includes(entry.id), heldLocally(state, entry.id, mode) && !inflight.includes(entry.id)) : null}
          locked={decisionLocked(state, entry.id)}
          onLocked={() => setSyncError(lockedNotice(peek(), entry.id) ?? "")}
          modeNote={
            mode.mode === "dry" && mode.preview
              ? "Preview: dry run, decisions are planned against Notion and never saved from a preview"
              : mode.mode === "dry"
              ? "Dry run: decisions are planned against Notion, nothing is saved"
              : mode.writeBotId
                ? `Saving is ready: send Claude this id to enable: ${mode.writeBotId}`
                : saves()
                ? mode.all
                  ? "Live: decisions save to Notion"
                  : `Live pilot: ${mode.pilotCount} ${mode.pilotCount === 1 ? "entry saves" : "entries save"} to Notion (undo is available); all others stay shadow`
                : "Shadow mode: not saved to Notion"
          }
          plan={plans[entry.id]}
          onSaveEdits={(edits) => update((current) => saveEdits(current, entry.id, edits))}
          onDecide={onDecide}
          nav={
            <div className="queue-toolbar">
              <div className="queue-pagination">
                <button className="icon-button" aria-label="Previous entry" disabled={index === 0} onClick={() => setIndex(index - 1)}>
                  <ArrowLeft size={15} />
                </button>
                <span aria-live="polite">{`${index + 1} of ${total ?? entries.length}`}</span>
                <button className="icon-button" aria-label="Next entry" disabled={index >= entries.length - 1} onClick={() => setIndex(index + 1)}>
                  <ArrowRight size={15} />
                </button>
              </div>
              <div className="undo-bar">
                <div className="undo-main">
                  {lastEntry && state.history.length > 0 && (
                    <span className="undo-what">
                      {LABEL[state.decisions[lastEntry.id]?.action ?? "approve"]}: {lastEntry.name}
                    </span>
                  )}
                  <button className="button small secondary" disabled={state.history.length === 0 || (last !== undefined && inflight.includes(last))} onClick={onUndo}>
                    <Undo2 size={13} /> Undo
                  </button>
                </div>
                {mode.mode === "on" && state.history.length > 0 && <p className="undo-hint">Undo keeps the line added to Notes</p>}
                {lines.map((id) => (
                  <SyncLine
                    key={id}
                    name={id === last ? undefined : nameOf(id)}
                    decision={state.decisions[id]}
                    inflight={inflight.includes(id)}
                    held={held.includes(id)}
                    onSaveNow={() => void saveNow(id)}
                    onRetry={() => void retryNow(id)}
                    onReview={() => reviewAgain(id)}
                  />
                ))}
                {unsynced.length > 1 && <p className="undo-hint">{unsynced.length} decisions are not saved</p>}
                {last && plans[last] && <p className="undo-hint plan-line">{planSummary(plans[last])}</p>}
                {syncError && (
                  <p role="alert" className="sync-line sync-failed">
                    {syncError}
                  </p>
                )}
              </div>
            </div>
          }
          onMove={(delta) => setIndex((current) => Math.max(0, Math.min(entries.length - 1, current + delta)))}
        />
      ) : (
        !loading &&
        !error && (
          <div className="empty-state review-empty">
            <h3>Nothing to review.</h3>
          </div>
        )
      )}
    </div>
  );
}

function Photo({ id, item, large }: { id: string; item: ReviewWorkItem; large?: boolean }) {
  const [failed, setFailed] = useState(false);
  if (failed)
    return (
      <div className="artwork art-missing" role="img" aria-label="Image did not load">
        <ImageOff size={large ? 25 : 16} />
        {large && <span>Image did not load</span>}
      </div>
    );
  return (
    <div className="artwork art-photo">
      {/* eslint-disable-next-line @next/next/no-img-element -- signed Notion URLs expire, so they bypass the image optimizer */}
      <img src={mediaUrl(id, item.file)} alt={item.caption ?? "Work sample"} loading={large ? "eager" : "lazy"} onError={() => setFailed(true)} />
    </div>
  );
}

const dash = <span className="quiet">–</span>;

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="panel-row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function LiveEntry({
  entry: original,
  schema,
  schemaStatus,
  onRetrySchema,
  edits,
  decided,
  locked,
  onLocked,
  answers,
  confirmed,
  know,
  people,
  onOpenPerson,
  onSaveEdits,
  onDecide,
  onMove,
  nav,
  modeNote,
  plan,
}: {
  modeNote: string;
  plan?: DryPlan;
  entry: ReviewEntry;
  schema: EditField[];
  schemaStatus: SchemaStatus;
  onRetrySchema: () => void;
  edits?: EditValues;
  decided: string | null;
  /** A decision Notion holds: deciding again waits for an explicit Undo. */
  locked: boolean;
  /** Shows the "Undo it first" message in the undo bar, where it stays visible (the card-local error only renders in the note dialog). */
  onLocked: () => void;
  answers: Record<string, Answer>;
  confirmed: Record<string, Answer>;
  know?: Answer;
  people: Person[];
  onOpenPerson: (person: Person) => void;
  onSaveEdits: (edits: EditValues) => void;
  onDecide: (action: Action, note: string, prompt?: PromptResult) => void;
  onMove: (delta: number) => void;
  nav: React.ReactNode;
}) {
  const entry = mergeEdits(original, edits);
  const [at, setAt] = useState(0);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<EditValues>({});
  const [asking, setAsking] = useState<Action | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [gate, setGate] = useState<{ missing: EditField[]; optional: EditField[]; questions: PromptQuestion[]; unsure: PromptUnsure[]; knowQuestion?: PromptQuestion } | null>(null);
  const [gateValues, setGateValues] = useState<EditValues>({});
  const [qText, setQText] = useState<Record<number, string>>({});
  const [qTouched, setQTouched] = useState<Record<number, string[]>>({});
  const [qYes, setQYes] = useState<string[]>([]);
  const [qNo, setQNo] = useState<string[]>([]);
  const [qNone, setQNone] = useState<string[]>([]);
  const [fEdit, setFEdit] = useState<string[]>([]);
  const [qNote, setQNote] = useState<number[]>([]);
  const [uDone, setUDone] = useState<string[]>([]);
  const [knowText, setKnowText] = useState("");
  const item = entry.items[at];
  const worksAt = entry.employer ?? entry.employerHost;
  const field = (name: string) => schema.find((candidate) => candidate.name === name || (name === "Country" && candidate.name === "Location"));
  const questions = questionList(entry.openQuestions);
  const chips = matchPeople([know?.answer, ...Object.values(answers).map((a) => a.answer)].filter(Boolean).join(" . "), people, entry.id);

  function startEdit() {
    setDraft({});
    setEditing(true);
  }
  function save() {
    const merged = { ...(edits ?? {}), ...draft };
    onSaveEdits(editPayload(schema, original, merged));
    setEditing(false);
  }
  function choose(action: Action) {
    if (editing) return;
    if (locked) {
      onLocked();
      return;
    }
    setError("");
    if (action === "approve") {
      if (!canApprove(schemaStatus)) return;
      const attempt = approveAttempt(schema, original, edits, { answers, confirmed });
      if (attempt.kind === "prompt") {
        setGateValues({});
        setQText({});
        setQTouched({});
        setQYes([]);
        setQNo([]);
        setQNone([]);
        setFEdit([]);
        setQNote([]);
        setUDone([]);
        setKnowText(know?.answer ?? "");
        // An open question that is "How do you know them?" is not a second box: it is the one KNOW box below.
        setGate({ missing: attempt.missing, optional: attempt.optional, questions: attempt.questions.filter((q) => !isKnowQuestion(q.text)), unsure: attempt.unsure, knowQuestion: attempt.questions.find((q) => isKnowQuestion(q.text)) });
      } else onDecide("approve", "");
    }
    else {
      setNote("");
      setAsking(action);
    }
  }
  function submitNote() {
    if (asking === "request-changes" && !note.trim()) {
      setError("Say what is wrong.");
      return;
    }
    if (asking) onDecide(asking, note);
    setAsking(null);
  }

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (target && (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable)) return;
      if (asking || gate || document.querySelector('[role="dialog"]')) return;
      const key = event.key.toLowerCase();
      if (key === "a") choose("approve");
      else if (key === "r") choose("request-changes");
      else if (key === "x") choose("reject");
      else if (key === "e" && schema.length > 0 && !editing) startEdit();
      else if (key === "arrowleft" && !editing) onMove(-1);
      else if (key === "arrowright" && !editing) onMove(1);
      else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  function control(f: EditField, values: EditValues = draft, setValues: (next: EditValues) => void = setDraft, first = false) {
    const value = (values[f.name] ?? entryValue(entry, f.name)) as string | string[] | null;
    const set = (next: string | string[] | null) => setValues({ ...values, [f.name]: next });
    const lead = (index: number) => (first && index === 0 ? { "data-first": "true" } : {});
    if (f.kind === "segmented")
      return (
        <div className="segmented" role="group" aria-label={f.name}>
          {f.options.map((option, index) => (
            <button key={option} type="button" {...lead(index)} aria-pressed={value === option} className={value === option ? "on" : ""} onClick={() => set(value === option ? null : option)}>
              {option}
            </button>
          ))}
        </div>
      );
    if (f.kind === "multi") {
      const chosen = Array.isArray(value) ? value : [];
      return (
        <div className="chip-picker" role="group" aria-label={f.name}>
          {f.options.map((option) => (
            <button key={option} type="button" aria-pressed={chosen.includes(option)} className={chosen.includes(option) ? "on" : ""} onClick={() => set(chosen.includes(option) ? chosen.filter((c) => c !== option) : [...chosen, option])}>
              {option}
            </button>
          ))}
        </div>
      );
    }
    if (f.kind === "url")
      return <input type="url" aria-label={f.name} value={typeof value === "string" ? value : ""} placeholder="https://" onChange={(event) => set(event.target.value)} />;
    return (
      <select aria-label={f.name} value={typeof value === "string" ? value : ""} onChange={(event) => set(event.target.value || null)}>
        <option value="">–</option>
        {f.options.map((option) => (
          <option key={option}>{option}</option>
        ))}
      </select>
    );
  }
  /** One-tap editor for a field in the prompt, current value preselected. */
  const gateEditor = (f: EditField, onTouch?: () => void) => {
    const current = gateSelected(f.name, (gateValues[f.name] ?? entryValue(entry, f.name)) as string | string[] | null);
    const set = (next: string | string[] | null) => {
      setGateValues({ ...gateValues, [f.name]: next });
      onTouch?.();
    };
    if (f.kind === "segmented")
      return (
        <div className="segmented" role="group" aria-label={f.name}>
          {gateOptions(f).map((option) => (
            <button key={option} type="button" aria-pressed={current === option} className={current === option ? "on" : ""} onClick={() => set(option)}>
              {option}
            </button>
          ))}
        </div>
      );
    if (f.kind === "select")
      return (
        <div className="chip-picker pills" role="group" aria-label={f.name}>
          {gateOptions(f).map((option) => (
            <button key={option} type="button" aria-pressed={current === option} className={current === option ? "on" : ""} onClick={() => set(option)}>
              {option}
            </button>
          ))}
        </div>
      );
    return control(f, gateValues, (next) => {
      setGateValues(next);
      onTouch?.();
    });
  };
  /** Chips of the current value, read-only, with an Edit button. */
  const currentChips = (f: EditField, onEdit: () => void) => {
    const value = gateValues[f.name] ?? entryValue(entry, f.name);
    const list = Array.isArray(value) ? value : value ? [value] : [];
    return (
      <div className="gate-current-row">
        {list.length > 0 ? list.map((item) => <span className="tag" key={item}>{item}</span>) : <span className="quiet">–</span>}
        <button type="button" className="text-button" onClick={onEdit}>
          Edit
        </button>
      </div>
    );
  };
  /** The compact control for a field a question (or an unsure reason) names. The full list shows only after Edit. */
  const fieldBlock = (q: PromptQuestion | null, f: EditField, text: string, touch: () => void, key: string, unsure = false) => {
    const proposal = unsure ? detectChoice(text, f) : detectProposal(text, f);
    const base = fieldView(f, proposal, fEdit.includes(key));
    // Unsure fields show their current value with Looks right and Edit; only alternatives become pills.
    const view = unsure && base.mode === "compact" ? ({ mode: "current" } as const) : base;
    const edit = () => setFEdit((list) => addKey(list, key));
    const current = gateValues[f.name] ?? entryValue(entry, f.name);
    if (view.mode === "yesno") {
      const pick = (answer: "yes" | "no") => {
        if (answer === "yes") {
          setGateValues({ ...gateValues, [f.name]: applyProposal(current as string | string[] | null, view.proposal) });
          setQYes((list) => addKey(list, key));
          setQNo((list) => list.filter((item) => item !== key));
        } else {
          const { [f.name]: _dropped, ...rest } = gateValues;
          void _dropped;
          setGateValues(rest);
          setQNo((list) => addKey(list, key));
          setQYes((list) => list.filter((item) => item !== key));
        }
        touch();
      };
      return (
        <div className="gate-yn" role="group" aria-label={`${f.name} proposal`}>
          <button type="button" aria-pressed={qYes.includes(key)} className={qYes.includes(key) ? "on" : ""} onClick={() => pick("yes")}>
            Yes
          </button>
          <button type="button" aria-pressed={qNo.includes(key)} className={qNo.includes(key) ? "on" : ""} onClick={() => pick("no")}>
            No
          </button>
          <button type="button" onClick={edit}>
            Edit
          </button>
        </div>
      );
    }
    if (view.mode === "choice")
      return (
        <div className="gate-yn" role="group" aria-label={f.name}>
          {view.proposal.values.map((value) => {
            const on = Array.isArray(current) ? current.includes(value) : current === value;
            return (
              <button
                key={value}
                type="button"
                aria-pressed={on}
                className={on ? "on" : ""}
                onClick={() => {
                  setGateValues({ ...gateValues, [f.name]: applyProposal(current as string | string[] | null, view.proposal, value) });
                  touch();
                }}
              >
                {value}
              </button>
            );
          })}
          <button type="button" onClick={edit}>
            Edit
          </button>
        </div>
      );
    if (view.mode === "current") return currentChips(f, edit);
    const editor = gateEditor(f, touch);
    // Once Edit is open on a proposal, Back returns to Yes/No (or the alternatives) so No stays reachable.
    if (view.mode === "editor" && proposal)
      return (
        <div className="gate-inline">
          {editor}
          <button type="button" className="text-button note-link" onClick={() => setFEdit((list) => list.filter((item) => item !== key))}>
            Back
          </button>
        </div>
      );
    return editor;
  };
  const blocker = gate ? blockerText(gate.missing, gateValues) : "";
  const gateReady = gate ? gateComplete(gate.missing, gateValues) : false;
  const valueText = (f: EditField) => {
    const value = gateValues[f.name] ?? entryValue(entry, f.name);
    return Array.isArray(value) ? value.join(", ") : (value ?? "");
  };
  /** A flagged field with no real value (empty, or Unvetted) must never look like it has one. */
  const unsureMissing = (f: EditField) => isMissing(f.name, (gateValues[f.name] ?? entryValue(entry, f.name)) as string | string[] | null);
  const touchQuestion = (index: number, field: string) => setQTouched((touched) => ({ ...touched, [index]: [...new Set([...(touched[index] ?? []), field])] }));
  const markUnsure = (field: string) => setUDone((done) => (done.includes(field) ? done : [...done, field]));
  // A link he typed counts only if it would be saved (https:// is added when missing); a draft that would be dropped never answers.
  const hasFieldValue = (name: string) => {
    const f = schema.find((candidate) => candidate.name === name);
    return f ? fieldHasValue(f, gateValues[name]) : false;
  };
  const questionDone = (q: PromptQuestion) =>
    questionAnswered(q, { text: qText[q.index], touched: qTouched[q.index], hasValue: (name) => hasFieldValue(name) || qNo.includes(`${q.index}:${name}`) || qNone.includes(noneKey(q.index, name)) });
  const badLink = (f: EditField) => {
    const draft = gateValues[f.name];
    return f.kind === "url" && typeof draft === "string" && draft.trim() !== "" && !fieldHasValue(f, draft);
  };
  const addKey = (list: string[], key: string) => (list.includes(key) ? list : [...list, key]);
  const unsureDone = (u: PromptUnsure) => uDone.includes(u.field.name);
  const missingNames = new Set((gate?.missing ?? []).map((f) => f.name));
  /** A question that asks a missing required field belongs to the Required group, not under "(optional)". */
  const { required: reqQuestions, optional: optQuestions } = splitQuestions(gate?.questions ?? [], gate?.missing ?? []);
  const inlineNames = new Set([...optQuestions.flatMap((q) => q.fields.map((f) => f.name)), ...(gate?.unsure ?? []).map((u) => u.field.name)].filter((name): name is string => Boolean(name)));
  const unansweredCount = optQuestions.filter((q) => !questionDone(q)).length;
  const toCheckCount = gate ? gate.unsure.filter((u) => !unsureDone(u)).length : 0;
  function confirmGate() {
    if (!gate || !gateReady) return;
    const answersOut: PromptResult["answers"] = gate.questions.filter(questionDone).map((q) => {
      const text = qText[q.index]?.trim();
      const part = (f: EditField) => {
        const key = `${q.index}:${f.name}`;
        const label = q.fields.length > 1 ? `${f.name}: ` : "";
        if (qNo.includes(key)) return `${label}No`;
        if (qNone.includes(key)) return `${label}None`;
        if (qYes.includes(key)) return `${label}Yes (${valueText(f)})`;
        return valueText(f) ? `${label}${valueText(f)}` : "";
      };
      const value = q.fields.map(part).filter(Boolean).join("; ");
      const only = q.fields.length === 1 ? q.fields[0] : null;
      const declined = only ? qNo.includes(`${q.index}:${only.name}`) : false;
      const noneOf = noneFields(qNone, q.index, q.fields.map((f) => f.name));
      const single = only && !declined && !noneOf.length && only.kind !== "multi" && only.kind !== "url" && valueText(only) ? { field: only.name, value: valueText(only) } : undefined;
      return { index: q.index, question: q.text, answer: noneOf.length === q.fields.length && !text ? "None" : text || value || "Confirmed", ...(single ? { fieldSet: single } : {}), ...(noneOf.length ? { none: noneOf } : {}) };
    });
    // A None on some links of a question he did not finish is still recorded; the question stays open.
    for (const q of gate.questions) {
      if (questionDone(q)) continue;
      const noneOf = noneFields(qNone, q.index, q.fields.map((f) => f.name));
      if (noneOf.length) answersOut.push({ index: q.index, question: q.text, answer: "None (partial)", none: noneOf, partial: true });
    }
    const confirmValues = { ...(edits ?? {}), ...gateValues };
    const confirmations: PromptResult["confirmations"] = gate.unsure
      .filter(unsureDone)
      .flatMap((u) => {
        const seen = confirmSeen(schema, original, confirmValues, u.field.name);
        return seen === undefined ? [] : [{ field: u.field.name, reason: u.reason, value: valueText(u.field), looksRight: !(u.field.name in gateValues), seen }];
      });
    // One answer, two effects: it is appended to Notes (know) AND clears the open question. The question's
    // answer only points at Notes, so the decision log never holds his words.
    if (gate.knowQuestion && knowText.trim()) answersOut.push({ index: gate.knowQuestion.index, question: gate.knowQuestion.text, answer: "Added to Notes" });
    onDecide("approve", "", { payload: editPayload(schema, original, { ...(edits ?? {}), ...gateValues }), answers: answersOut, confirmations, know: knowText });
    setGate(null);
  }
  useEffect(() => {
    if (!gate) return;
    const timer = setTimeout(() => document.querySelector<HTMLElement>('[data-first="true"]')?.focus(), 60);
    return () => clearTimeout(timer);
  }, [gate]);
  const show = (name: string, label: string, view: React.ReactNode) => {
    const f = field(name);
    return <Row label={label}>{editing && f ? control(f) : view}</Row>;
  };
  const text = (value: string | null | undefined) => (value ? value : dash);
  // Display only: the stored string stays as it is; the link text and href are tidied here.
  const link = (value: string | null) =>
    linkHref(value) ? (
      <a href={linkHref(value) as string} target="_blank" rel="noopener noreferrer">
        {hostOf(linkHref(value) as string)} <ExternalLink size={11} />
      </a>
    ) : value ? (
      <span>{value}</span>
    ) : (
      dash
    );

  return (
    <article className="review-card review-v2">
      <div className="review-work">
        <div className="work-stage">
          {item ? <Photo key={item.file} id={entry.id} item={item} large /> : <div className="artwork art-missing" role="img" aria-label="No work captured"><ImageOff size={25} /><span>No work captured yet</span></div>}
          <div className="stage-top">
            <span>{item?.contextShot ? "CONTEXT SHOT" : "SELECTED WORK"}</span>
            <span>{entry.items.length ? `${at + 1} / ${entry.items.length}` : "0 images"}</span>
          </div>
          {entry.items.length > 1 && (
            <>
              <button className="stage-arrow previous" aria-label="Previous image" disabled={at === 0} onClick={() => setAt(at - 1)}>
                <ArrowLeft size={18} />
              </button>
              <button className="stage-arrow next" aria-label="Next image" disabled={at === entry.items.length - 1} onClick={() => setAt(at + 1)}>
                <ArrowRight size={18} />
              </button>
            </>
          )}
        </div>
        {(item?.caption || item?.link) && (
          <div className="review-work-caption">
            <div>
              {item.caption && <h3>{item.caption}</h3>}
              {item.link && (
                <p>
                  <a href={item.link} target="_blank" rel="noopener noreferrer">
                    {hostOf(item.link)} <ExternalLink size={11} />
                  </a>
                </p>
              )}
            </div>
          </div>
        )}
        <div className="project-thumbnails" aria-label="Work images">
          {entry.items.map((thumb, i) => (
            <button key={thumb.file} className={i === at ? "selected" : ""} aria-label={`Show image ${i + 1}`} aria-pressed={i === at} onClick={() => setAt(i)}>
              <Photo id={entry.id} item={thumb} />
            </button>
          ))}
        </div>
        {entry.embeds.length > 0 && (
          <p className="review-links" aria-label="Video and audio work">
            {entry.embeds.map((embed) => (
              <a key={embed.url} href={embed.url} target="_blank" rel="noopener noreferrer">
                {embed.caption ?? hostOf(embed.url)} ({hostOf(embed.url)}) <ExternalLink size={11} />
              </a>
            ))}
          </p>
        )}
        <div className="review-action-rail">
          <div className="decision-buttons">
            <button className="decision-button decline" disabled={editing} title="Reject (X)" onClick={() => choose("reject")}>
              <X size={18} />
              <span>Reject</span>
            </button>
            <button className="decision-button changes" disabled={editing} title="Request changes (R)" onClick={() => choose("request-changes")}>
              <RotateCcw size={17} />
              <span>Request changes</span>
            </button>
            <button className="decision-button approve" disabled={editing || !canApprove(schemaStatus)} title={canApprove(schemaStatus) ? "Approve (A)" : "Waiting for fields"} onClick={() => choose("approve")}>
              <Check size={19} />
              <span>Approve</span>
            </button>
          </div>
          {editing && <p>Save or cancel your edits first.</p>}
          {schemaStatus === "error" && (
            <p className="schema-error" role="alert">
              Couldn’t load fields.{" "}
              <button className="text-button" onClick={onRetrySchema}>
                Retry
              </button>
            </p>
          )}
          {nav}
        </div>
      </div>
      <aside className="review-side" aria-label="Entry facts">
        <div className="side-top">
          <div>
            <h2>{entry.name}</h2>
            <span className={`readiness ${entry.reviewerVerdict === "pass" ? "ready" : "needs-check"}`}>
              {entry.reviewerVerdict === "pass" ? "Reviewer: pass" : entry.reviewerVerdict ? `Reviewer: ${entry.reviewerVerdict}` : "No reviewer report"}
            </span>
            {decided && <span className="quiet"> {decided}</span>}
          </div>
          {schema.length > 0 &&
            (editing ? (
              <div className="side-actions">
                <button className="button small secondary" onClick={() => setEditing(false)}>
                  Cancel
                </button>
                <button className="button small primary" onClick={save}>
                  Save
                </button>
              </div>
            ) : (
              <button className="button small secondary" title="Edit (E)" onClick={startEdit}>
                Edit
              </button>
            ))}
        </div>
        <dl className="panel-rows">
          {show("Type", "Type", text(entry.type))}
          {show("Capabilities", "Capabilities", entry.capabilities.length ? <span className="tag-list">{entry.capabilities.map((c) => <span className="tag" key={c}>{c}</span>)}</span> : dash)}
          {show("Country", "Country", text(entry.countries.join(", ")))}
          {show("Size", "Size", text(entry.size))}
          {show("Work Status", "Work status", text(entry.workStatus))}
          <Row label="Works at">{text(worksAt)}</Row>
          {show("Autonomy", "Autonomy", text(entry.autonomy))}
        </dl>
        <dl className="panel-rows">
          {show("Rating", "Rating", text(entry.rating))}
          {show("Familiarity", "Familiarity", text(entry.familiarity))}
          {show("Worked Together", "Worked together", text(entry.workedTogether))}
          {show("Work With?", "Work with?", text(entry.workWith))}
        </dl>
        <dl className="panel-rows">
          {show("Website", "Website", link(entry.website))}
          {show("Instagram", "Instagram", link(entry.instagram))}
          {show("LinkedIn", "LinkedIn", link(entry.linkedin))}
        </dl>
        {(know || chips.length > 0) && (
          <div className="panel-know">
            <h3>{KNOW_QUESTION}</h3>
            {know && <p className="answer-saved">{know.answer}</p>}
            {chips.length > 0 && (
              <div className="person-chips">
                {chips.map((person) => (
                  <button key={person.id} className="person-chip" onClick={() => onOpenPerson(person)}>
                    {person.name}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="panel-questions">
          <h3>Open questions</h3>
          {questions.length > 0 ? (
            <ol>
              {questions.map((question, i) => (
                <li key={i}>
                  {question}
                  {answers[String(i)] && <p className="answer-saved">{answers[String(i)].answer}</p>}
                </li>
              ))}
            </ol>
          ) : (
            dash
          )}
          {Object.values(confirmed).map((item) => (
            <p className="answer-saved" key={item.question}>
              {item.question.split(":")[0]}: {item.answer}
            </p>
          ))}
        </div>
        {entry.aiNotes && (
          <details className="panel-notes">
            <summary>AI notes</summary>
            <p>{entry.aiNotes}</p>
          </details>
        )}
        <p className="shadow-note" role="note">
          {modeNote}
        </p>
        {plan && (
          <details className="panel-notes" open>
            <summary>Dry run: what would be written</summary>
            <ul>
              {plan.fields.map((item) => (
                <li key={item.name}>
                  {item.name}: {shown(item.from)} to {shown(item.to)}
                </li>
              ))}
              {plan.also.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </details>
        )}
      </aside>
      <Modal
        open={gate !== null}
        onOpenChange={(open) => {
          if (!open) setGate(null);
        }}
        title="Before you approve"
      >
        {gate && (
          <form
            className="add-form gate-form"
            onSubmit={(event) => event.preventDefault()}
            onKeyDown={(event) => {
              const target = event.target as HTMLElement;
              if (/^[1-5]$/.test(event.key) && !["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) {
                const rating = gate.missing.find((f) => f.name === "Rating");
                if (rating?.options.includes(event.key)) {
                  event.preventDefault();
                  setGateValues({ ...gateValues, Rating: event.key });
                }
              } else if (event.key === "Enter") {
                // Enter in a text input saves that answer only; on a button it activates that button.
                if (gateKeyAction(event.key, { ctrl: event.ctrlKey, meta: event.metaKey }, gateReady) === "approve") confirmGate();
                if (target.tagName === "INPUT") event.preventDefault();
              }
            }}
          >
            <div className="gate-body">
            {optQuestions.length > 0 && (
              <section className="gate-section" aria-label="Open questions">
                <h3>
                  Open questions <span className="optional">(optional)</span>
                </h3>
                <ol>
                  {optQuestions.map((q) => (
                    <li className="gate-field" key={q.index}>
                      <span className="gate-q">{q.text}</span>
                      {q.fields.map((f) => (
                        <div className="gate-inline" key={f.name}>
                          {q.fields.length > 1 && <span className="gate-label">{f.name}</span>}
                          {f.kind === "url" ? (
                            <div className="gate-url-row">
                              {fieldBlock(q, f, q.text, () => { touchQuestion(q.index, f.name); setQNone((list) => typeAfterNone({ values: gateValues, none: list }, q.index, f.name, "x").none); }, `${q.index}:${f.name}`)}
                              {(qNone.includes(noneKey(q.index, f.name)) || canOfferNone((gateValues[f.name] ?? entryValue(entry, f.name)) as string | null)) && (
                                <button
                                  type="button"
                                  className={qNone.includes(noneKey(q.index, f.name)) ? "none-pill on" : "none-pill"}
                                  aria-pressed={qNone.includes(noneKey(q.index, f.name))}
                                  onClick={() => {
                                    touchQuestion(q.index, f.name);
                                    const next = pressNone({ values: gateValues, none: qNone }, q.index, f.name);
                                    setGateValues(next.values);
                                    setQNone(next.none);
                                  }}
                                >
                                  None
                                </button>
                              )}
                              {badLink(f) && <span className="quiet" role="alert">Not a link yet, so it will not be saved. Try https://example.com</span>}
                            </div>
                          ) : (
                            fieldBlock(q, f, q.text, () => touchQuestion(q.index, f.name), `${q.index}:${f.name}`)
                          )}
                        </div>
                      ))}
                      {q.fields.length === 0 ? (
                        <input className="answer-input wide" aria-label={`Answer to question ${q.index + 1}`} placeholder="Answer" value={qText[q.index] ?? ""} maxLength={1000} onChange={(event) => setQText({ ...qText, [q.index]: event.target.value })} />
                      ) : qNote.includes(q.index) || qText[q.index] ? (
                        <input className="answer-input wide" aria-label={`Note on question ${q.index + 1}`} placeholder="Note" value={qText[q.index] ?? ""} maxLength={1000} onChange={(event) => setQText({ ...qText, [q.index]: event.target.value })} />
                      ) : (
                        <button type="button" className="text-button note-link" onClick={() => setQNote((list) => (list.includes(q.index) ? list : [...list, q.index]))}>
                          Add note
                        </button>
                      )}
                    </li>
                  ))}
                </ol>
              </section>
            )}
            {gate.unsure.length > 0 && (
              <section className="gate-section" aria-label="Check these">
                <h3>
                  Check these <span className="optional">(optional)</span>
                </h3>
                {gate.unsure.map((u) => (
                  <div className="gate-field" key={u.field.name}>
                    <div className="gate-label-row">
                    <span className="gate-label">
                        {u.field.name}: <span className="gate-current">{unsureMissing(u.field) ? "empty" : valueText(u.field)}</span>
                      </span>
                      {!unsureMissing(u.field) && (
                        <button type="button" className="text-button" aria-pressed={unsureDone(u)} onClick={() => markUnsure(u.field.name)}>
                          {unsureDone(u) ? "Looks right ✓" : "Looks right"}
                        </button>
                      )}
                    </div>
                    {u.reason && <p className="gate-question">{u.reason}</p>}
                    {!unsureMissing(u.field)
                      ? fieldBlock(null, u.field, u.reason ?? "", () => markUnsure(u.field.name), `u:${u.field.name}`, true)
                      : gateEditor(u.field, () => markUnsure(u.field.name))}
                  </div>
                ))}
              </section>
            )}
            {gate.missing.some((f) => !inlineNames.has(f.name)) && (
              <section className="gate-section" aria-label="Required">
                <h3>Required</h3>
                {gate.missing.filter((f) => !inlineNames.has(f.name)).map((f) => (
                  <div className="gate-field" key={f.name}>
                    <span className="gate-label">{f.name}</span>
                    {gateEditor(f, () => reqQuestions.filter((q) => q.fields.some((x) => x.name === f.name)).forEach((q) => touchQuestion(q.index, f.name)))}
                    {reqQuestions
                      .filter((q) => q.fields.find((x) => missingNames.has(x.name))?.name === f.name)
                      .map((q) => (
                        <p className="gate-question" key={q.index}>
                          {q.text}
                        </p>
                      ))}
                  </div>
                ))}
              </section>
            )}
            <div className="gate-field">
              <span className="gate-label">
                {KNOW_QUESTION} <span className="optional">(optional)</span>
              </span>
              <input className="answer-input wide" aria-label={KNOW_QUESTION} placeholder="Answer" value={knowText} maxLength={1000} onChange={(event) => setKnowText(event.target.value)} />
            </div>
            {gate.optional.filter((f) => !inlineNames.has(f.name)).length > 0 && (
              <details className="gate-optional">
                <summary>Also empty (optional)</summary>
                {gate.optional.filter((f) => !inlineNames.has(f.name)).map((f) => (
                  <div className="gate-field" key={f.name}>
                    <span className="gate-label">{f.name}</span>
                    {control(f, gateValues, setGateValues)}
                  </div>
                ))}
              </details>
            )}
            </div>
            <div className="form-actions">
              {(blocker || unansweredCount > 0 || toCheckCount > 0) && (
                <span className={blocker ? "gate-pending blocker" : "gate-pending"} role="status">
                  {[blocker, unansweredCount > 0 ? `${unansweredCount} optional question${unansweredCount === 1 ? "" : "s"} unanswered` : "", toCheckCount > 0 ? `${toCheckCount} optional to check` : ""].filter(Boolean).join(" · ")}
                </span>
              )}
              <button type="button" className="button secondary" onClick={() => setGate(null)}>
                Cancel
              </button>
              <button type="button" className="button primary" disabled={!gateReady} onClick={confirmGate}>
                Approve
              </button>
            </div>
          </form>
        )}
      </Modal>
      <Modal
        open={asking !== null}
        onOpenChange={(open) => {
          if (!open) setAsking(null);
        }}
        title={asking === "request-changes" ? "Request changes" : "Reject"}
      >
        <form
          className="add-form"
          onSubmit={(event) => {
            event.preventDefault();
            submitNote();
          }}
        >
          <label htmlFor="decision-note">{asking === "request-changes" ? "What’s wrong?" : "Why reject?"}{asking === "reject" && <span> Optional</span>}</label>
          <textarea id="decision-note" rows={4} autoFocus maxLength={3000} value={note} onChange={(event) => { setNote(event.target.value); setError(""); }} />
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="form-actions">
            <button type="button" className="button secondary" onClick={() => setAsking(null)}>
              Cancel
            </button>
            <button type="submit" className="button primary">
              {asking === "request-changes" ? "Request changes" : "Reject"}
            </button>
          </div>
        </form>
      </Modal>
    </article>
  );
}
