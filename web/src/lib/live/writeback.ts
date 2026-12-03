import { questionFields, questionList, isMissing, REQUIRED } from "../review-approve";
import { chunkText, encodeRecord, hasLine, knowHash, notesBase, notesLanded, notesUnchanged, parseLog, sha16, type DecisionRecord, type LogComment, type LoggedAnswer, type UndoRecord, type Val } from "./decision-log";
import { projectReviewEntry } from "./review";
import { buildEditSchema, editPayload, entryValue, mergeEdits, type EditField, type EditValues } from "./review-schema";
import type { NotionPage } from "./projection";
import { NOTES_SIGNATURE, STATUS_AFTER, STATUS_FROM, WRITEBACK_TIMEZONE, WRITABLE, type Action } from "./writeback-contract";

/**
 * SPEC stage 3: the owner-only Review writeback. Pure planning (planDecision) plus the orchestration
 * (applyDecision, applyUndo) over injected Notion access, so every path is testable on a fake Notion.
 * It runs only as the result of the owner pressing a decision button; nothing in the app calls it
 * otherwise (a test scans for that). The server re-reads the page and trusts nothing the browser says
 * about current values.
 */
export interface DecisionInput {
  decisionId: string;
  entryId: string;
  action: Action;
  note: string;
  /** Only the values he changed (the browser's own diff); the server recomputes against the fresh page. */
  edits: EditValues;
  /** The value each edited field had on the card the edit was made on. A mismatch with the live page is a conflict. */
  base: EditValues;
  /** The Open Questions text the browser showed him, to detect that it changed since. */
  seenOpenQuestions: string;
  answers: (LoggedAnswer & { none?: string[]; partial?: boolean })[];
  /** Each confirmed field with the value he was looking at; it must still be the value that would be confirmed. */
  confirmations: { field: string; value: Val }[];
  know: string;
}

export interface SchemaProperty {
  type: string;
  select?: { options?: { name: string }[] };
  multi_select?: { options?: { name: string }[] };
}
export interface WbSchema {
  properties: Record<string, SchemaProperty>;
}

export interface WbNotion {
  getPage(id: string): Promise<NotionPage>;
  patchPage(id: string, properties: Record<string, unknown>): Promise<unknown>;
  listComments(pageId: string): Promise<LogComment[]>;
  createComment(pageId: string, richText: unknown[]): Promise<unknown>;
}
export interface WbDeps {
  notion: WbNotion;
  schema: () => Promise<WbSchema>;
  botId: () => Promise<string>;
  now: () => Date;
  /** Drops the entry from the Review caches on this instance. */
  invalidate?: (entryId: string) => void;
}

/**
 * `pageEdited` is the page's last_edited_time as read back after the write and `savedAtMs` the server clock right after
 * that read. They are the server-side marker of the decided state: the browser keeps them to tell a later return to
 * Needs Review (a new cycle) from a stale queue snapshot, without comparing its own clock to Notion's.
 */
export interface SavedBody {
  state: "saved";
  decisionId: string;
  wrote: string[];
  pageEdited: string;
  savedAtMs: number;
}
const savedBody = (deps: WbDeps, decisionId: string, wrote: string[], page: NotionPage): SavedBody => ({ state: "saved", decisionId, wrote, pageEdited: page.last_edited_time, savedAtMs: deps.now().getTime() });

export type Outcome =
  | { http: 200; body: SavedBody }
  | { http: 200; body: { state: "pending" | "failed"; decisionId: string; reason: string } }
  | { http: 200; body: { state: "dry"; decisionId: string; plan: DryPlan } }
  | { http: 409; body: { state: "conflict"; decisionId: string; reason: string } }
  | { http: 400; body: { state: "invalid"; error: string } };

export interface DryPlan {
  action: Action;
  /** Editable fields only: name, value now, value after. */
  fields: { name: string; from: Val; to: Val }[];
  /** Other properties the decision would write, by name and summary only (never Notes or question text). */
  also: string[];
  none: string[];
  confirmed: string[];
}

type Plan = { ok: true; record: DecisionRecord; /** The signed Notes line. Never stored in the log; rebuilt from the retry's own input. */ notesLine: string | null } | { ok: false; http: 400 | 409; error: string };
const bad = (error: string): Plan => ({ ok: false, http: 400, error });
const conflict = (error: string): Plan => ({ ok: false, http: 409, error });

/** The calendar date in Jonathan's timezone, from the server clock (never the browser's). */
export function londonDate(now: Date, timeZone = WRITEBACK_TIMEZONE) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

type RichItem = { type?: string; plain_text?: string; href?: unknown; text?: { content: string; link?: unknown }; annotations?: unknown };
const richPlain = (page: NotionPage, name: string) =>
  ((page.properties[name]?.rich_text as RichItem[] | undefined) ?? []).map((item) => item.plain_text ?? "").join("");

export function readValue(page: NotionPage, name: string, type: string): Val {
  const property = page.properties[name];
  if (!property) return null;
  switch (type) {
    case "select":
      return (property.select as { name?: string } | null | undefined)?.name ?? null;
    case "multi_select":
      return ((property.multi_select as { name: string }[] | undefined) ?? []).map((item) => item.name);
    case "url":
      return (property.url as string | null | undefined) ?? null;
    case "rich_text":
      return richPlain(page, name);
    case "date":
      return (property.date as { start?: string } | null | undefined)?.start ?? null;
    default:
      return null;
  }
}

const norm = (value: Val | undefined) => {
  if (Array.isArray(value)) return value.length ? JSON.stringify([...value].sort()) : "";
  return (value ?? "").trim();
};
export const sameValue = (a: Val | undefined, b: Val | undefined) => norm(a) === norm(b);

const richItems = (content: string) => chunkText(content).map((piece) => ({ type: "text" as const, text: { content: piece } }));

/** Notion's property payload for one value, shaped by the live schema type (the same shapes keeper.encode uses). */
export function encodeValue(type: string, value: Val): Record<string, unknown> {
  switch (type) {
    case "select":
      return { select: value ? { name: value as string } : null };
    case "multi_select":
      return { multi_select: ((value as string[] | null) ?? []).map((name) => ({ name })) };
    case "url":
      return { url: (value as string | null) || null };
    case "rich_text":
      return { rich_text: richItems((value as string | null) ?? "") };
    case "date":
      return { date: value ? { start: value as string } : null };
    default:
      throw new Error(`Unsupported property type ${type}`);
  }
}

/** Existing Notes items, resent untouched (read-only keys dropped), plus the one new signed line. Null when already there. */
export function appendNotes(page: NotionPage, append: string): unknown[] | null {
  const existing = (page.properties["Notes"]?.rich_text as RichItem[] | undefined) ?? [];
  const plain = existing.map((item) => item.plain_text ?? "").join("");
  if (hasLine(plain, append)) return null;
  const keep = existing.map((item) => {
    if (item.type === "text" && item.text)
      return { type: "text", text: { content: item.text.content, link: item.text.link ?? null }, annotations: item.annotations };
    const { plain_text: _plain, href: _href, ...rest } = item;
    void _plain;
    void _href;
    return rest;
  });
  return [...keep, ...richItems((plain.trim() ? "\n" : "") + append)];
}

const validUrl = (value: string) => {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
};

/** Why the browser's edits are not acceptable, or null. Unknown fields, unknown options and bad URLs are refused, not dropped. */
function editProblem(fields: EditField[], original: ReturnType<typeof projectReviewEntry>["entry"], edits: EditValues) {
  for (const [name, value] of Object.entries(edits)) {
    const field = fields.find((candidate) => candidate.name === name);
    if (!field) return `Field not editable: ${name}`;
    if (field.kind === "multi") {
      const had = entryValue(original, name);
      const allowed = new Set([...field.options, ...(Array.isArray(had) ? had : [])]);
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !allowed.has(item))) return `Invalid value for ${name}`;
    } else if (field.kind === "url") {
      if (value !== null && (typeof value !== "string" || (value.trim() !== "" && !validUrl(value.trim())))) return `Invalid link for ${name}`;
    } else if (value !== null && (typeof value !== "string" || !field.options.includes(value))) return `Invalid value for ${name}`;
  }
  return null;
}

const numbered = (list: string[]) => list.map((question, index) => `${index + 1}. ${question}`).join("\n");

export interface PlanContext {
  now: Date;
  /** The signed Notes line written earlier for this know text, when live Notes still holds it. */
  knowAlreadyWritten: (hash: string) => boolean;
}

/**
 * Turns the owner's decision into a record of what to write: one value per property, the before values for
 * Undo, and the log entries. Pure. Every contract rule lives here: Needs Review only, the Approve gate,
 * schema-valid values, Open Questions matched against the live text, Notes append only.
 */
export function planDecision(schema: WbSchema, page: NotionPage, input: DecisionInput, ctx: PlanContext): Plan {
  const status = readValue(page, "Entry Status", "select");
  const archived = Boolean(page.in_trash || page.archived || page.is_archived);
  if (archived || status !== STATUS_FROM) return conflict("This entry is no longer in Needs Review.");
  const fields = buildEditSchema(schema.properties);
  const original = projectReviewEntry(page, { verdict: null, manifest: [] }).entry;
  const date = londonDate(ctx.now);
  const reject = input.action === "reject";

  const problem = reject ? null : editProblem(fields, original, input.edits);
  if (problem) return bad(problem);
  if (!reject)
    for (const name of Object.keys(input.edits)) {
      if (!(name in input.base)) return bad(`Missing the value ${name} was edited from.`);
      if (!sameValue(entryValue(original, name) as Val, input.base[name] as Val)) return conflict(`${name} changed in Notion since this card loaded. Review the entry again.`);
    }
  const changed = reject ? {} : editPayload(fields, original, input.edits);
  const merged = mergeEdits(original, changed);

  if (input.action === "approve") {
    const gated = REQUIRED.filter((name) => !fields.some((field) => field.name === name) || isMissing(name, entryValue(merged, name)));
    if (gated.length) return bad(`Set ${gated.join(", ")} before approving.`);
  }

  const before: Record<string, Val> = {};
  const after: Record<string, Val> = {};
  for (const [name, value] of Object.entries(changed)) {
    // The raw Notion value by schema type, never a projection: Undo writes this back verbatim.
    const type = schema.properties[name]?.type;
    before[name] = type ? readValue(page, name, type) : entryValue(original, name);
    after[name] = value;
  }

  // Open Questions: answered ones come out, the rest renumber. Matched against the LIVE text by index and wording.
  const liveQuestions = richPlain(page, "Open Questions").trim();
  const list = questionList(liveQuestions);
  const answered = new Set<number>();
  const logged: LoggedAnswer[] = [];
  if (!reject) {
    for (const answer of input.answers) {
      if (answer.questionIndex !== null) {
        if ((list[answer.questionIndex] ?? "").trim() !== answer.question.trim()) return conflict("The open questions changed in Notion. Review the entry again.");
        if (answer.partial) continue; // None for some links only: validated below, the question stays open
        answered.add(answer.questionIndex);
      }
      if (answer.partial) continue;
      logged.push({ questionIndex: answer.questionIndex, question: answer.question, answer: answer.answer, ...(answer.field ? { field: answer.field } : {}) });
    }
  }
  const remaining = list.filter((_, index) => !answered.has(index));
  let questions: string | null = null;
  if (input.action === "request-changes") {
    questions = [`Revisit (Jonathan, ${date})${input.note.trim() ? `: ${input.note.trim()}` : ""}`, ...(remaining.length ? [numbered(remaining)] : [])].join("\n");
  } else if (reject && input.note.trim()) {
    questions = `Rejected (Jonathan, ${date}): ${input.note.trim()}`;
  } else if (!reject && answered.size > 0) {
    questions = numbered(remaining);
  }
  if (questions !== null) {
    if (input.seenOpenQuestions.trim() !== liveQuestions) return conflict("The open questions changed in Notion. Review the entry again.");
    before["Open Questions"] = liveQuestions;
    after["Open Questions"] = questions;
  }

  before["Entry Status"] = status;
  after["Entry Status"] = STATUS_AFTER[input.action];
  if (input.action === "approve") {
    before["Status Last Verified"] = readValue(page, "Status Last Verified", "date");
    after["Status Last Verified"] = date;
  }

  // URL fields he marked None (per question AND field) stay empty; agents are told not to search or ask again.
  const none: string[] = [];
  for (const answer of input.answers) {
    if (reject || answer.questionIndex === null) continue;
    for (const name of answer.none ?? []) {
      const field = fields.find((candidate) => candidate.name === name);
      if (!field || field.kind !== "url" || !questionFields(answer.question, fields).some((named) => named.name === name)) return bad(`None is not valid for ${name}.`);
      if (entryValue(merged, name)) return conflict(`${name} has a link now. Review the entry again.`);
      if (!none.includes(name)) none.push(name);
    }
  }

  // A confirmation is of the value he saw. If the page (or his own submitted edit) says otherwise, he never confirmed it.
  const confirmed: { field: string; value: Val }[] = [];
  if (!reject)
    for (const item of input.confirmations) {
      const field = fields.find((candidate) => candidate.name === item.field);
      if (!field) continue;
      const shape = (value: Val | undefined): Val => (field.kind === "multi" && Array.isArray(value) ? value.filter((option) => field.options.includes(option)) : (value ?? null));
      const now = shape(entryValue(merged, item.field) as Val);
      if (!sameValue(shape(item.value), now)) return conflict(`${item.field} changed since he confirmed it. Review the entry again.`);
      confirmed.push({ field: item.field, value: entryValue(merged, item.field) as Val });
    }

  let notesAppend: DecisionRecord["notesAppend"] = null;
  let notesLine: string | null = null;
  let hash: string | null = null;
  const know = input.know.trim();
  if (know && !reject) {
    hash = knowHash(know);
    if (!ctx.knowAlreadyWritten(hash)) {
      notesLine = `${NOTES_SIGNATURE(date)}${know}`;
      notesAppend = { date, hash: sha16(notesLine), before: notesBase(richPlain(page, "Notes")) };
    }
  }

  for (const name of Object.keys(after)) if (!WRITABLE.includes(name)) return bad(`Not writable: ${name}`);
  for (const name of Object.keys(after)) if (!schema.properties[name]) return bad(`The Notion schema has no ${name}.`);
  if (notesAppend && schema.properties["Notes"]?.type !== "rich_text") return bad("The Notion schema has no Notes.");
  return {
    ok: true,
    record: {
      v: 1, kind: "decision", decisionId: input.decisionId, entryId: input.entryId, action: input.action,
      at: ctx.now.toISOString(), date, before, after, notesAppend, knowHash: hash, answers: logged, none, confirmed,
    },
    notesLine,
  };
}

/** The property payload for a record, shaped by the live schema. Notes is the append, and only when not already there. */
export function propertiesFor(record: DecisionRecord, page: NotionPage, schema: WbSchema, values: "after" | "before" = "after", notesLine: string | null = null) {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(record[values])) {
    const type = schema.properties[name]?.type;
    if (!type || !WRITABLE.includes(name) || name === "Notes") throw new Error(`Refusing to write ${name}`);
    out[name] = encodeValue(type, value);
  }
  if (values === "after" && record.notesAppend && notesLine) {
    const notes = appendNotes(page, notesLine);
    if (notes) out["Notes"] = { rich_text: notes };
  }
  return out;
}

/**
 * True when the live page already holds every value the record's decision writes. For a Notes append the
 * prior Notes text must still be an exact prefix and, when the line is known (a decision, not an undo), the
 * exact signed line must follow it.
 */
export function matches(record: DecisionRecord, page: NotionPage, schema: WbSchema, values: "after" | "before" = "after", notesLine?: string | null) {
  for (const [name, value] of Object.entries(record[values])) if (!sameValue(readValue(page, name, schema.properties[name]?.type ?? ""), value)) return false;
  if (values === "before" || !record.notesAppend || notesLine === undefined) return true;
  return notesLine !== null && notesLanded(record.notesAppend, richPlain(page, "Notes"), notesLine);
}

const wroteNames = (record: DecisionRecord) => [...Object.keys(record.after), ...(record.notesAppend ? ["Notes"] : [])];

const locks = new Map<string, Promise<unknown>>();
/** One decision at a time per entry on this instance, so a double tap cannot interleave. */
async function exclusive<T>(entryId: string, job: () => Promise<T>): Promise<T> {
  const previous = locks.get(entryId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(job);
  locks.set(entryId, run);
  try {
    return await run;
  } finally {
    if (locks.get(entryId) === run) locks.delete(entryId);
  }
}

const pending = (decisionId: string, reason = "Notion could not be reached"): Outcome => ({ http: 200, body: { state: "pending", decisionId, reason } });

const statusOf = (error: unknown) => (typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : 0);
const definitive = (error: unknown) => {
  const status = statusOf(error);
  return status >= 400 && status < 500 && status !== 409 && status !== 429;
};

async function writeAndVerify(deps: WbDeps, record: DecisionRecord, page: NotionPage, schema: WbSchema, values: "after" | "before", notesLine: string | null = null): Promise<Outcome> {
  let refused = false;
  let target = page;
  if (values === "after" && record.notesAppend) {
    // Notes is append-only and his: re-read immediately before the PATCH. If it changed since the plan (or the
    // line cannot be rebuilt), write nothing, because the append would be resent over text we have not seen.
    try {
      target = await deps.notion.getPage(record.entryId);
    } catch {
      return pending(record.decisionId);
    }
    const live = richPlain(target, "Notes");
    if (!notesLine || sha16(notesLine) !== record.notesAppend.hash || !(notesUnchanged(record.notesAppend.before, live) || notesLanded(record.notesAppend, live, notesLine)))
      return { http: 409, body: { state: "conflict", decisionId: record.decisionId, reason: "Notes changed in Notion since this decision was planned. Review the entry again." } };
  }
  try {
    await deps.notion.patchPage(record.entryId, propertiesFor(record, target, schema, values, notesLine));
  } catch (error) {
    // Timeout, 5xx or 4xx: never retried blind. Read back to see whether it landed.
    refused = definitive(error);
  }
  let live: NotionPage;
  try {
    live = await deps.notion.getPage(record.entryId);
  } catch {
    return { http: 200, body: { state: "pending", decisionId: record.decisionId, reason: "the save could not be confirmed" } };
  }
  deps.invalidate?.(record.entryId);
  // The read-back also proves the old Notes text is still an exact prefix of what is now there.
  if (matches(record, live, schema, values, values === "after" ? notesLine : undefined)) return { http: 200, body: savedBody(deps, record.decisionId, wroteNames(record), live) };
  return { http: 200, body: { state: refused ? "failed" : "pending", decisionId: record.decisionId, reason: "Notion did not take the change" } };
}

/** Applies (mode on) or only plans (mode dry) the owner's decision. Never throws. */
export async function applyDecision(deps: WbDeps, input: DecisionInput, mode: "on" | "dry"): Promise<Outcome> {
  return exclusive(input.entryId, async () => {
    try {
      const [schema, page] = await Promise.all([deps.schema(), deps.notion.getPage(input.entryId)]);
      if (mode === "dry") {
        const plan = planDecision(schema, page, input, { now: deps.now(), knowAlreadyWritten: () => false });
        if (!plan.ok) return plan.http === 400 ? { http: 400, body: { state: "invalid", error: plan.error } } : { http: 409, body: { state: "conflict", decisionId: input.decisionId, reason: plan.error } };
        return { http: 200, body: { state: "dry", decisionId: input.decisionId, plan: dryPlan(plan.record, schema) } };
      }
      const bot = await deps.botId();
      const log = parseLog(await deps.notion.listComments(input.entryId), bot);
      const prior = log.decisions.get(input.decisionId);
      if (prior) {
        if (prior.entryId !== input.entryId || prior.action !== input.action) return { http: 409, body: { state: "conflict", decisionId: input.decisionId, reason: "That decision id belongs to a different decision." } };
        if (log.undone.has(prior.decisionId)) return { http: 409, body: { state: "conflict", decisionId: input.decisionId, reason: "This decision was undone." } };
        // A retry rebuilds the signed line from its own input; the log holds only the line's hash.
        const priorLine = prior.notesAppend && input.know.trim() ? `${NOTES_SIGNATURE(prior.date)}${input.know.trim()}` : null;
        if (prior.notesAppend && (!priorLine || sha16(priorLine) !== prior.notesAppend.hash)) return { http: 409, body: { state: "conflict", decisionId: input.decisionId, reason: "The text of this decision changed. Review the entry again." } };
        if (matches(prior, page, schema, "after", priorLine)) {
          deps.invalidate?.(input.entryId);
          return { http: 200, body: savedBody(deps, input.decisionId, wroteNames(prior), page) };
        }
        if (readValue(page, "Entry Status", "select") !== STATUS_FROM) return { http: 409, body: { state: "conflict", decisionId: input.decisionId, reason: "This entry is no longer in Needs Review." } };
        // Never reapply a logged write over values that changed in Notion since it was planned.
        if (!matches(prior, page, schema, "before")) return { http: 409, body: { state: "conflict", decisionId: input.decisionId, reason: "The entry changed in Notion since this decision was planned. Review the entry again." } };
        return await writeAndVerify(deps, prior, page, schema, "after", priorLine);
      }
      const notesText = richPlain(page, "Notes");
      const plan = planDecision(schema, page, input, {
        now: deps.now(),
        knowAlreadyWritten: (hash) => {
          const earlier = log.knowHashes.get(hash);
          return Boolean(earlier && notesLanded(earlier, notesText));
        },
      });
      if (!plan.ok) return plan.http === 400 ? { http: 400, body: { state: "invalid", error: plan.error } } : { http: 409, body: { state: "conflict", decisionId: input.decisionId, reason: plan.error } };
      try {
        await deps.notion.createComment(input.entryId, encodeRecord(plan.record));
      } catch {
        return pending(input.decisionId); // nothing written yet
      }
      return await writeAndVerify(deps, plan.record, page, schema, "after", plan.notesLine);
    } catch {
      return pending(input.decisionId);
    }
  });
}

function dryPlan(record: DecisionRecord, schema: WbSchema): DryPlan {
  const editable = buildEditSchema(schema.properties).map((field) => field.name);
  return {
    action: record.action,
    fields: Object.keys(record.after).filter((name) => editable.includes(name)).map((name) => ({ name, from: record.before[name] ?? null, to: record.after[name] })),
    also: [
      `${record.after["Entry Status"]}`,
      ...(record.after["Status Last Verified"] ? [`Status Last Verified ${record.after["Status Last Verified"]}`] : []),
      ...("Open Questions" in record.after ? ["Open Questions rewritten"] : []),
      ...(record.notesAppend ? ["Notes +1 line"] : []),
    ],
    none: record.none,
    confirmed: record.confirmed.map((item) => item.field),
  };
}

/**
 * Undo, from the logged before snapshot. Only when the page still holds exactly what the decision wrote
 * (otherwise someone changed it since: 409, nothing written). Notes is append-only, so a Notes line is never
 * removed. Idempotent: an undone decision answers saved again.
 */
export async function applyUndo(deps: WbDeps, input: { decisionId: string; entryId: string }): Promise<Outcome> {
  return exclusive(input.entryId, async () => {
    try {
      const bot = await deps.botId();
      const [schema, page, comments] = await Promise.all([deps.schema(), deps.notion.getPage(input.entryId), deps.notion.listComments(input.entryId)]);
      const log = parseLog(comments, bot);
      const record = log.decisions.get(input.decisionId);
      if (!record || record.entryId !== input.entryId) return { http: 409, body: { state: "conflict", decisionId: input.decisionId, reason: "No saved decision to undo." } };
      const logUndo = async (): Promise<Outcome> => {
        if (!log.undone.has(record.decisionId)) {
          const undo: UndoRecord = { v: 1, kind: "undo", decisionId: record.decisionId, entryId: record.entryId, at: deps.now().toISOString() };
          try {
            await deps.notion.createComment(record.entryId, encodeRecord(undo));
          } catch {
            return pending(record.decisionId, "The undo was applied but not logged");
          }
        }
        deps.invalidate?.(record.entryId);
        return { http: 200, body: savedBody(deps, record.decisionId, Object.keys(record.before), page) };
      };
      if (matches(record, page, schema, "before") && !matches(record, page, schema, "after")) return await logUndo();
      if (!matches(record, page, schema, "after")) return { http: 409, body: { state: "conflict", decisionId: record.decisionId, reason: "The entry changed in Notion since this decision." } };
      const written = await writeAndVerify(deps, record, page, schema, "before");
      if (written.body.state !== "saved") return written;
      return await logUndo();
    } catch {
      return pending(input.decisionId);
    }
  });
}
