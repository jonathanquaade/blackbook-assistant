"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ArrowLeft, ArrowRight, Check, ExternalLink, ImageOff, RotateCcw, Undo2, X } from "lucide-react";
import type { ReviewEntry, ReviewWorkItem } from "@/lib/live/review";
import { editPayload, entryValue, mergeEdits, type EditField, type EditValues } from "@/lib/live/review-schema";
import { approveAttempt, approveWith, canApprove, type SchemaStatus, assignQuestions, gateComplete, questionList } from "@/lib/review-approve";
import { answerQuestion, KNOW_QUESTION, setKnow, type Answer } from "@/lib/review-queue";
import { candidateNames, matchPeople, questionField, type Person } from "@/lib/review-answers";
import { advance, decide, parseQueue, saveEdits, undo, WOULD_SET, type Action, type QueueState } from "@/lib/review-queue";
import { setLiveReviewCount } from "@/lib/review-count";
import type { LiveResult } from "@/lib/live/search";
import { LiveProfileDialog } from "./live-profile-dialog";
import { Modal } from "./modal";

const KEY = "blackbook.shadow-review.v2";
const LABEL: Record<Action, string> = { approve: "Approved", "request-changes": "Changes requested", reject: "Rejected" };

/** Local decisions only: browser storage, never sent anywhere. */
const listeners = new Set<() => void>();
const readRaw = (): string => {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
};
let memory: string | null = null;
function useQueue() {
  const raw = useSyncExternalStore(
    (notify) => {
      listeners.add(notify);
      return () => void listeners.delete(notify);
    },
    () => memory ?? readRaw(),
    () => "",
  );
  const state = useMemo(() => parseQueue(raw), [raw]);
  const update = useCallback((change: (current: QueueState) => QueueState) => {
    const next = JSON.stringify(change(parseQueue(memory ?? readRaw())));
    memory = next;
    try {
      localStorage.setItem(KEY, next);
    } catch {
      // Storage unavailable: decisions live for this tab only.
    }
    listeners.forEach((notify) => notify());
  }, []);
  return { state, update };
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
  const { state, update } = useQueue();

  const loadMore = useCallback(async (offset: number) => {
    if (busy.current) return;
    busy.current = true;
    setLoading(true);
    try {
      const response = await fetch(`/api/review?offset=${offset}&limit=12`, { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      const data = (await response.json()) as { entries: ReviewEntry[]; total: number; nextOffset: number | null };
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
  }, []);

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
  const undecided = total === null ? null : total - entries.filter((item) => state.decisions[item.id]).length;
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

  function onDecide(action: Action, note: string, approvalValues?: EditValues) {
    if (!entry) return;
    update((current) => (approvalValues ? approveWith(current, entry.id, approvalValues) : decide(current, entry.id, action, note)));
    setIndex(advance(ids, index, { ...state.decisions, [entry.id]: { action, note, at: "" } }));
  }
  function onUndo() {
    const result = undo(state);
    if (!result.id) return;
    update((current) => undo(current).state);
    const back = ids.indexOf(result.id);
    if (back >= 0) setIndex(back);
  }
  const decided = entry ? state.decisions[entry.id] : undefined;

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
          know={state.know[entry.id]}
          people={people}
          onAnswer={(index, question, answer, fieldSet) => update((current) => answerQuestion(current, entry.id, index, question, answer, fieldSet))}
          onKnow={(text) => update((current) => setKnow(current, entry.id, text))}
          onOpenPerson={(person) => {
            if (person.source === "queue") {
              const at = ids.indexOf(person.id);
              if (at >= 0) setIndex(at);
            } else setProfile(indexResults.find((result) => result.id === person.id) ?? null);
          }}
          decided={decided ? `${LABEL[decided.action]} (would set ${WOULD_SET[decided.action]})` : null}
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
                {lastEntry && state.history.length > 0 && (
                  <span>
                    {LABEL[state.decisions[lastEntry.id]?.action ?? "approve"]}: {lastEntry.name}
                  </span>
                )}
                <button className="button small secondary" disabled={state.history.length === 0} onClick={onUndo}>
                  <Undo2 size={13} /> Undo
                </button>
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

/** One-line answer: collapsed until focused, Enter saves, a saved answer shows muted with an edit link. */
function TextAnswer({ value, placeholder, label, onSave }: { value: string; placeholder: string; label: string; onSave: (text: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(value);
  if (value && !editing)
    return (
      <p className="answer-saved">
        {value}{" "}
        <button
          className="text-button"
          onClick={() => {
            setText(value);
            setEditing(true);
          }}
        >
          edit
        </button>
      </p>
    );
  return (
    <input
      className="answer-input"
      aria-label={label}
      placeholder={placeholder}
      value={text}
      maxLength={1000}
      onChange={(event) => setText(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          onSave(text);
          setEditing(false);
        } else if (event.key === "Escape") {
          setText(value);
          setEditing(false);
          (event.target as HTMLElement).blur();
        }
      }}
    />
  );
}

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
  answers,
  know,
  people,
  onAnswer,
  onKnow,
  onOpenPerson,
  onSaveEdits,
  onDecide,
  onMove,
  nav,
}: {
  entry: ReviewEntry;
  schema: EditField[];
  schemaStatus: SchemaStatus;
  onRetrySchema: () => void;
  edits?: EditValues;
  decided: string | null;
  answers: Record<string, Answer>;
  know?: Answer;
  people: Person[];
  onAnswer: (index: number, question: string, answer: string, fieldSet?: { field: string; value: string }) => void;
  onKnow: (text: string) => void;
  onOpenPerson: (person: Person) => void;
  onSaveEdits: (edits: EditValues) => void;
  onDecide: (action: Action, note: string, approvalValues?: EditValues) => void;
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
  const [gate, setGate] = useState<{ missing: EditField[]; optional: EditField[] } | null>(null);
  const [gateValues, setGateValues] = useState<EditValues>({});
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
    setError("");
    if (action === "approve") {
      if (!canApprove(schemaStatus)) return;
      const attempt = approveAttempt(schema, original, edits);
      if (attempt.kind === "prompt") {
        setGateValues({});
        setGate({ missing: attempt.missing, optional: attempt.optional });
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
  const optionPills = (f: EditField, index: number) => (
    <div className="chip-picker pills" role="group" aria-label={f.name}>
      {f.options.map((option, i) => (
        <button key={option} type="button" {...(index === 0 && i === 0 ? { "data-first": "true" } : {})} aria-pressed={gateValues[f.name] === option} className={gateValues[f.name] === option ? "on" : ""} onClick={() => setGateValues({ ...gateValues, [f.name]: option })}>
          {option}
        </button>
      ))}
    </div>
  );
  const gateReady = gate ? gateComplete(gate.missing, gateValues) : false;
  function confirmGate() {
    if (!gate || !gateReady) return;
    onDecide("approve", "", editPayload(schema, original, { ...(edits ?? {}), ...gateValues }));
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
  const link = (value: string | null) =>
    value ? (
      <a href={value} target="_blank" rel="noopener noreferrer">
        {hostOf(value)} <ExternalLink size={11} />
      </a>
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
        <div className="panel-know">
          <h3>{KNOW_QUESTION}</h3>
          <TextAnswer value={know?.answer ?? ""} placeholder="Answer" label={KNOW_QUESTION} onSave={onKnow} />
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
        <div className="panel-questions">
          <h3>Open questions</h3>
          {questions.length > 0 ? (
            <ol>
              {questions.map((question, i) => {
                const answered = answers[String(i)];
                const field = questionField(question, schema);
                return (
                  <li key={i}>
                    {question}
                    {field && !answered && (
                      <div className="chip-picker pills" role="group" aria-label={`${field.name} for question ${i + 1}`}>
                        {field.options.map((option) => (
                          <button key={option} type="button" onClick={() => onAnswer(i, question, option, { field: field.name, value: option })}>
                            {option}
                          </button>
                        ))}
                      </div>
                    )}
                    <TextAnswer value={answered?.answer ?? ""} placeholder="Answer" label={`Answer to question ${i + 1}`} onSave={(text) => onAnswer(i, question, text)} />
                  </li>
                );
              })}
            </ol>
          ) : (
            dash
          )}
        </div>
        {entry.aiNotes && (
          <details className="panel-notes">
            <summary>AI notes</summary>
            <p>{entry.aiNotes}</p>
          </details>
        )}
        <p className="shadow-note" role="note">
          Shadow mode: not saved to Notion
        </p>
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
            onSubmit={(event) => {
              event.preventDefault();
              confirmGate();
            }}
            onKeyDown={(event) => {
              const target = event.target as HTMLElement;
              if (/^[1-5]$/.test(event.key) && !["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) {
                const rating = gate.missing.find((f) => f.name === "Rating");
                if (rating?.options.includes(event.key)) {
                  event.preventDefault();
                  setGateValues({ ...gateValues, Rating: event.key });
                }
              } else if (event.key === "Enter" && target.tagName !== "TEXTAREA") {
                event.preventDefault();
                confirmGate();
              }
            }}
          >
            {gate.missing.map((f, index) => {
              const fieldQuestions = assignQuestions(questions.filter((_, i) => !answers[String(i)]), gate.missing.map((m) => m.name))[f.name] ?? [];
              return (
                <div className="gate-field" key={f.name}>
                  <span className="gate-label">{f.name}</span>
                  {f.kind === "segmented" ? (
                    <div className="segmented" role="group" aria-label={f.name}>
                      {f.options.map((option, i) => (
                        <button key={option} type="button" {...(index === 0 && i === 0 ? { "data-first": "true" } : {})} aria-pressed={gateValues[f.name] === option} className={gateValues[f.name] === option ? "on" : ""} onClick={() => setGateValues({ ...gateValues, [f.name]: option })}>
                          {option}
                        </button>
                      ))}
                    </div>
                  ) : (
                    optionPills(f, index)
                  )}
                  {fieldQuestions.map((question) => (
                    <p className="gate-question" key={question}>
                      {question}
                    </p>
                  ))}
                </div>
              );
            })}
            {gate.optional.length > 0 && (
              <details className="gate-optional">
                <summary>Also empty (optional)</summary>
                {gate.optional.map((f) => (
                  <div className="gate-field" key={f.name}>
                    <span className="gate-label">{f.name}</span>
                    {control(f, gateValues, setGateValues)}
                  </div>
                ))}
              </details>
            )}
            <div className="form-actions">
              <button type="button" className="button secondary" onClick={() => setGate(null)}>
                Cancel
              </button>
              <button type="submit" className="button primary" disabled={!gateReady}>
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
