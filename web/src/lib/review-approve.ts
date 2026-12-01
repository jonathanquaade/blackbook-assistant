import { editPayload, entryValue, mergeEdits, normalizeUrl, type EditField, type EditValue, type EditValues } from "./live/review-schema";
import type { ReviewEntry } from "./live/review";
import { answerQuestion, confirmField, decide, decisionLocked, saveEdits, setKnow, type QueueState } from "./review-queue";

/**
 * The approval gate (shadow mode, browser only). Approving must capture what a scraper cannot find:
 * Jonathan's judgment fields. Required fields block approval until set; empty factual fields are offered
 * but never block, since an empty fact can be the correct answer for someone hidden online.
 */
export const REQUIRED = ["Rating", "Familiarity", "Worked Together", "Work With?"] as const;
export const FACTUAL = ["Type", "Capabilities", "Country", "Location", "Size", "Work Status", "Website", "Instagram", "LinkedIn"] as const;

const isEmpty = (value: unknown) => value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0);

/** Missing means empty, or "Unvetted" for Work With? (approving someone as Unvetted is a contradiction). */
export function isMissing(name: string, value: unknown) {
  return isEmpty(value) || (name === "Work With?" && value === "Unvetted");
}

export type SchemaStatus = "loading" | "ok" | "error";
/** The gate fails closed: without the live schema we cannot know what is missing, so nothing is approved. */
export const canApprove = (status: SchemaStatus) => status === "ok";

export interface PromptQuestion {
  /** Position in the entry's open-question list (0 based), the key answers are stored under. */
  index: number;
  text: string;
  /** Every schema field the question names, in the order it names them, so each editor sits inline with its current value. */
  fields: EditField[];
}
export interface PromptUnsure {
  field: EditField;
  reason: string | null;
  confidence: number | null;
}
export type ApproveAttempt =
  | { kind: "approve" }
  | { kind: "prompt"; missing: EditField[]; optional: EditField[]; questions: PromptQuestion[]; unsure: PromptUnsure[] };

/** What Jonathan has already answered or confirmed for this entry (stored locally). */
export interface PromptMemory {
  answers?: Record<string, unknown>;
  confirmed?: Record<string, unknown>;
}

/**
 * Approve opens the prompt when anything needs him: a missing required field, an unanswered open question,
 * or a field the agent flagged unsure. Only the required fields block approval; questions and unsure fields
 * never do. Only schema fields can be asked for.
 */
export function approveAttempt(schema: EditField[], original: ReviewEntry, edits?: EditValues, memory: PromptMemory = {}): ApproveAttempt {
  const entry = mergeEdits(original, edits);
  const missing = schema.filter((field) => (REQUIRED as readonly string[]).includes(field.name) && isMissing(field.name, entryValue(entry, field.name)));
  const questions: PromptQuestion[] = questionList(original.openQuestions)
    .map((text, index) => ({ index, text, fields: questionFields(text, schema) }))
    .filter((question) => !memory.answers?.[String(question.index)]);
  const unsure: PromptUnsure[] = (original.unsure ?? []).flatMap((item) => {
    const field = schema.find((candidate) => candidate.name === item.field || (item.field === "Country" && candidate.name === "Location") || (item.field === "Location" && candidate.name === "Country"));
    return field && !memory.confirmed?.[field.name] ? [{ field, reason: item.reason, confidence: item.confidence }] : [];
  });
  if (missing.length === 0 && questions.length === 0 && unsure.length === 0) return { kind: "approve" };
  const optional = schema.filter((field) => (FACTUAL as readonly string[]).includes(field.name) && isEmpty(entryValue(entry, field.name)));
  return { kind: "prompt", missing, optional, questions, unsure };
}

/**
 * What a key press inside "Before you approve" does. Approving takes a deliberate act: a click on the Approve
 * button, or Cmd/Ctrl+Enter, and only once the required fields are set. A bare Enter never approves: in a text
 * input it only saves that answer, and on a button it just activates that button.
 */
export function gateKeyAction(key: string, mods: { ctrl: boolean; meta: boolean }, ready: boolean): "approve" | "none" {
  return key === "Enter" && (mods.ctrl || mods.meta) && ready ? "approve" : "none";
}

/**
 * A question counts as answered by typed text or, when it names fields, every one of those fields having a
 * value set from its own control. Touching only one of two named fields is not enough. Leaving a question
 * untouched is fine: questions never block approval.
 */
export function questionAnswered(
  question: Pick<PromptQuestion, "fields">,
  state: { text?: string; touched?: string[]; hasValue?: (field: string) => boolean },
): boolean {
  if (state.text?.trim()) return true;
  const touched = state.touched ?? [];
  return question.fields.length > 0 && question.fields.every((field) => touched.includes(field.name) && (state.hasValue?.(field.name) ?? true));
}

/** A question that asks a missing required field is part of the Required group; the rest are optional. */
export function splitQuestions<Q extends { fields: { name: string }[] }>(questions: Q[], missing: { name: string }[]) {
  const names = new Set(missing.map((field) => field.name));
  const required = questions.filter((question) => question.fields.some((field) => names.has(field.name)));
  return { required, optional: questions.filter((question) => !required.includes(question)) };
}

/** None is offered only while a URL field is empty. */
export const canOfferNone = (value: string | string[] | null | undefined) => isEmpty(value);

export interface NoneState {
  values: EditValues;
  /** "question:field" keys answered None: a question that names two links has a None for each, never one for both. */
  none: string[];
}
export const noneKey = (index: number, field: string) => `${index}:${field}`;
/** The fields of one question marked None, in the order the question names them. */
export const noneFields = (none: string[], index: number, fields: string[]) => fields.filter((name) => none.includes(noneKey(index, name)));
/** Pressing None marks that one link absent and keeps the field empty (any pending value is dropped). */
export function pressNone(state: NoneState, index: number, field: string): NoneState {
  // An explicit empty draft, not a deleted one: deleting would fall back to the link already on the card, losing the clear.
  const values = { ...state.values, [field]: "" };
  const key = noneKey(index, field);
  return { values, none: state.none.includes(key) ? state.none : [...state.none, key] };
}
/** Typing into the URL input after None un-marks it: that link now has a real answer. */
export const typeAfterNone = (state: NoneState, index: number, field: string, value: string): NoneState => ({
  values: { ...state.values, [field]: value },
  none: state.none.filter((item) => item !== noneKey(index, field)),
});

/** A draft counts as a value only when it would be saved: a link must parse (the payload drops one that does not). */
export function fieldHasValue(field: { kind: EditField["kind"] }, value: EditValue | undefined): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value !== "string") return false;
  return field.kind === "url" ? normalizeUrl(value) !== null : value.trim() !== "";
}

/** "Unvetted" is the empty state, never a choice offered in the prompt: only real answers are selectable. */
export const gateOptions = (field: { name: string; options: string[] }) => (field.name === "Work With?" ? field.options.filter((option) => option !== "Unvetted") : field.options);

/** The value to show as selected in the prompt: nothing while a field is empty or still Unvetted. */
export const gateSelected = (name: string, value: string | string[] | null | undefined) => (isMissing(name, value) ? null : value ?? null);

/** Why Approve is disabled, in words: "Pick Work With? to approve". Empty when nothing blocks. */
export function blockerText(missing: EditField[], values: EditValues): string {
  const names = missing.filter((field) => isMissing(field.name, values[field.name])).map((field) => field.name);
  if (names.length === 0) return "";
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `Pick ${list} to approve`;
}

/** Every required field the prompt asked for is set (and not Unvetted). */
export const gateComplete = (missing: EditField[], values: EditValues) => missing.every((field) => !isMissing(field.name, values[field.name]));

/** Confirming: the filled values join the entry's local edits, then Approve is recorded. */
export const approveWith = (state: QueueState, id: string, payload: EditValues): QueueState =>
  decide(saveEdits(state, id, payload), id, "approve", "");

/** Whole field names only: "Work With" never matches "Worked". */
const HINTS: Record<string, RegExp> = {
  Rating: /\brating\b/i,
  Familiarity: /\bfamiliarity\b/i,
  "Worked Together": /\bworked together\b/i,
  "Work With?": /\bwork with\b/i,
};

/** "1. Rating? 2. Familiarity?" or one per line, as a short list. */
export function questionList(value: string): string[] {
  const numbered = value.match(/\d+[.)]\s[\s\S]*?(?=\s\d+[.)]\s|$)/g);
  const parts = numbered && numbered.length > 0 ? numbered : value.split(/\n+/);
  return parts.map((part) => part.replace(/^\s*\d+[.)]\s*/, "").trim()).filter(Boolean);
}

/**
 * Each open question appears once, under the first missing field it names (in prompt order), so the
 * agent's context sits beside the field without repeating.
 */
export function assignQuestions(questions: string[], missing: string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const question of questions) {
    const field = missing.find((name) => HINTS[name]?.test(question));
    if (field) (out[field] ??= []).push(question);
  }
  return out;
}

const FIELD_HINTS: [string, RegExp][] = [
  ["Rating", /\brating\b/i],
  ["Familiarity", /\bfamiliarity\b/i],
  ["Worked Together", /\bworked together\b/i],
  ["Work With?", /\bwork with\b/i],
  ["Capabilities", /\bcapabilit(y|ies)\b/i],
  ["Type", /\btype\b\s*[:?]/i],
  ["Country", /\b(country|location)\b/i],
  ["Location", /\b(country|location)\b/i],
  ["Size", /\bsize\b/i],
  ["Work Status", /\bwork status\b/i],
  ["Autonomy", /\bautonomy\b/i],
  ["Website", /\bwebsite\b/i],
  ["Instagram", /\binstagram\b/i],
  ["LinkedIn", /\blinkedin\b/i],
];

/** Every schema field an open question names (whole names only), in the order the question names them. */
export function questionFields(question: string, schema: EditField[]): EditField[] {
  const found: { field: EditField; at: number }[] = [];
  for (const [name, pattern] of FIELD_HINTS) {
    const field = schema.find((candidate) => candidate.name === name);
    const at = field ? question.search(pattern) : -1;
    if (field && at >= 0 && !found.some((item) => item.field.name === field.name)) found.push({ field, at });
  }
  return found.sort((a, b) => a.at - b.at).map((item) => item.field);
}

/** Everything Jonathan did inside "Before you approve", applied to the local store in one step. */
export interface PromptResult {
  payload: EditValues;
  answers: { index: number; question: string; answer: string; fieldSet?: { field: string; value: string }; none?: string[]; partial?: boolean }[];
  confirmations: { field: string; reason: string | null; value: string; looksRight: boolean; seen?: EditValue }[];
  know: string;
}
export function approvePrompt(state: QueueState, entryId: string, result: PromptResult): QueueState {
  if (decisionLocked(state, entryId)) return state;
  const snapshot = { edits: state.edits[entryId], answers: state.answers[entryId], confirmed: state.confirmed[entryId], know: state.know[entryId] };
  let next = saveEdits(state, entryId, result.payload);
  for (const item of result.answers) next = answerQuestion(next, entryId, item.index, item.question, item.answer, item.fieldSet, undefined, item.none, item.partial);
  for (const item of result.confirmations) next = confirmField(next, entryId, item.field, item.reason, item.value, item.looksRight, undefined, item.seen);
  if (result.know.trim()) next = setKnow(next, entryId, result.know);
  const decided = decide(next, entryId, "approve", "");
  return { ...decided, decisions: { ...decided.decisions, [entryId]: { ...decided.decisions[entryId], snapshot } } };
}

/**
 * The value to send as "he saw this" when he confirms a flagged field: what the saved edit will hold (a link
 * he typed without https:// is normalised exactly as editPayload saves it), else the value on the card.
 * Undefined when he typed a draft the payload drops: that is not a confirmation of anything.
 */
export function confirmSeen(schema: EditField[], original: ReviewEntry, values: EditValues, name: string): EditValue | undefined {
  const field = schema.find((candidate) => candidate.name === name);
  if (!field) return undefined;
  if (name in values) {
    const saved = editPayload(schema, original, values);
    if (name in saved) return saved[name];
    const draft = values[name];
    if (field.kind === "url" && typeof draft === "string" && draft.trim() !== "" && normalizeUrl(draft) === null) return undefined;
  }
  return entryValue(original, name);
}
