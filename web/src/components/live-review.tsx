"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowLeft, ArrowRight, Check, ExternalLink, ImageOff, MapPin, RotateCcw, ShieldCheck, X } from "lucide-react";
import type { ReviewEntry, ReviewWorkItem } from "@/lib/live/review";

type Action = "approve" | "request-changes" | "reject";
interface Draft {
  action?: Action;
  note: string;
  at: string;
}
const KEY = "blackbook.shadow-review.v1";
const LABEL: Record<Action, string> = { approve: "Approve", "request-changes": "Request changes", reject: "Decline" };

/** Local drafts only: browser storage, never sent anywhere. */
const listeners = new Set<() => void>();
const readDrafts = (): string => {
  try {
    return localStorage.getItem(KEY) ?? "{}";
  } catch {
    return "{}";
  }
};
function useDrafts() {
  const raw = useSyncExternalStore(
    (notify) => {
      listeners.add(notify);
      return () => void listeners.delete(notify);
    },
    readDrafts,
    () => "{}",
  );
  const drafts = JSON.parse(raw) as Record<string, Draft>;
  const save = useCallback((id: string, draft: Draft) => {
    try {
      localStorage.setItem(KEY, JSON.stringify({ ...(JSON.parse(readDrafts()) as Record<string, Draft>), [id]: draft }));
    } catch {
      // Storage unavailable: the draft is simply not kept.
    }
    listeners.forEach((notify) => notify());
  }, []);
  return { drafts, save };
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
  const busy = useRef(false);
  const { drafts, save } = useDrafts();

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

  const entry = entries[index];
  return (
    <div className="review-page page-enter">
      <div className="review-heading">
        <div>
          <span className="eyebrow">A CONSIDERED COLLECTION</span>
          <h1>
            Your eye. <span>The final say.</span>
          </h1>
          <p>Your real Needs Review entries, strongest candidates first.</p>
        </div>
        <span className="review-mode">
          <ShieldCheck size={14} /> Owner review <span>Shadow</span>
        </span>
      </div>
      <p className="fine-print" role="note">
        Shadow mode: decisions are not saved to Notion yet. Drafts below stay in this browser only.
      </p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="queue-toolbar">
        <div className="queue-pagination">
          <span aria-live="polite">{entry ? `${index + 1} of ${total ?? entries.length}` : loading ? "Loading" : "Nothing in Needs Review"}</span>
          <button className="icon-button" aria-label="Previous entry" disabled={index === 0} onClick={() => setIndex(index - 1)}>
            <ArrowLeft size={15} />
          </button>
          <button className="icon-button" aria-label="Next entry" disabled={index >= entries.length - 1} onClick={() => setIndex(index + 1)}>
            <ArrowRight size={15} />
          </button>
        </div>
      </div>
      {entry ? (
        <LiveEntry key={entry.id} entry={entry} draft={drafts[entry.id]} onSave={(draft) => save(entry.id, draft)} />
      ) : (
        !loading &&
        !error && (
          <div className="empty-state review-empty">
            <h3>Nothing is waiting in Needs Review.</h3>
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

function Fact({ label, value }: { label: string; value: string | null }) {
  return value ? (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  ) : null;
}

function LiveEntry({ entry, draft, onSave }: { entry: ReviewEntry; draft?: Draft; onSave: (draft: Draft) => void }) {
  const [at, setAt] = useState(0);
  const [note, setNote] = useState(draft?.note ?? "");
  const [error, setError] = useState("");
  const item = entry.items[at];
  const links = [
    ["Website", entry.website],
    ["Instagram", entry.instagram],
    ["LinkedIn", entry.linkedin],
  ].filter((link): link is [string, string] => Boolean(link[1]));
  const worksAt = entry.employer ?? entry.employerHost;

  function decide(action: Action) {
    if (action !== "approve" && !note.trim()) {
      setError(action === "reject" ? "Add a reason for declining this entry." : "Tell us what needs to change.");
      return;
    }
    setError("");
    onSave({ action, note, at: new Date().toISOString() });
  }

  return (
    <article className="review-card">
      <div className="review-info">
        <div className="review-info-top">
          <span className={`readiness ${entry.reviewerVerdict === "pass" ? "ready" : "needs-check"}`}>
            {entry.reviewerVerdict === "pass" ? "Reviewer: pass" : entry.reviewerVerdict ? `Reviewer: ${entry.reviewerVerdict}` : "No reviewer report"}
          </span>
        </div>
        <h2>{entry.name}</h2>
        <p className="review-role">{[entry.type, worksAt ? `at ${worksAt}` : null].filter(Boolean).join(" · ")}</p>
        <span className="location">
          <MapPin size={12} />
          {entry.countries.join(", ") || "Country unknown"}
          <span>·</span>
          {entry.workStatus}
          {entry.size && (
            <>
              <span>·</span>
              Size {entry.size}
            </>
          )}
        </span>
        <div className="tag-list">
          {entry.capabilities.map((capability) => (
            <span className="tag" key={capability}>
              {capability}
            </span>
          ))}
        </div>
        {entry.aiNotes && <p className="review-bio">{entry.aiNotes}</p>}
        <dl className="review-facts">
          <Fact label="Autonomy" value={entry.autonomy} />
          <Fact label="Rating" value={entry.rating} />
          <Fact label="Familiarity" value={entry.familiarity} />
          <Fact label="Worked together" value={entry.workedTogether} />
          <Fact label="Work with?" value={entry.workWith} />
          <Fact label="Source" value={entry.source || null} />
        </dl>
        {links.length > 0 && (
          <p className="review-links">
            {links.map(([label, href]) => (
              <a key={label} href={href} target="_blank" rel="noopener noreferrer">
                {label} <ExternalLink size={11} />
              </a>
            ))}
          </p>
        )}
        {entry.openQuestions && (
          <div className="review-question">
            <span className="eyebrow">OPEN QUESTIONS</span>
            <p>{entry.openQuestions}</p>
          </div>
        )}
        <label htmlFor="review-feedback" className="feedback-label">
          A note for the next pass <span>Required to decline or request changes</span>
        </label>
        <textarea id="review-feedback" rows={3} value={note} maxLength={3000} onChange={(event) => { setNote(event.target.value); setError(""); }} placeholder="What works, what is missing, or why it is not right" />
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <p className="fine-print">
          {draft?.action
            ? `Local draft: ${LABEL[draft.action]}, ${new Date(draft.at).toLocaleString()}. Not saved to Notion.`
            : "Local draft only. Not saved to Notion."}
        </p>
      </div>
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
        <div className="review-work-caption">
          <div>
            <h3>{item?.caption ?? "Uncaptioned image"}</h3>
            {item?.link && (
              <p>
                <a href={item.link} target="_blank" rel="noopener noreferrer">
                  {hostOf(item.link)} <ExternalLink size={11} />
                </a>
              </p>
            )}
          </div>
        </div>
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
            <button className="decision-button decline" onClick={() => decide("reject")}>
              <X size={18} />
              <span>Decline</span>
            </button>
            <button className="decision-button changes" onClick={() => decide("request-changes")}>
              <RotateCcw size={17} />
              <span>Request changes</span>
            </button>
            <button className="decision-button approve" onClick={() => decide("approve")}>
              <Check size={19} />
              <span>Approve</span>
            </button>
          </div>
          <p>Shadow mode: decisions are not saved to Notion yet.</p>
        </div>
      </div>
    </article>
  );
}
