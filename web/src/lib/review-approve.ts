import { entryValue, mergeEdits, type EditField, type EditValues } from "./live/review-schema";
import type { ReviewEntry } from "./live/review";
import { decide, saveEdits, type QueueState } from "./review-queue";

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

export type ApproveAttempt = { kind: "approve" } | { kind: "prompt"; missing: EditField[]; optional: EditField[] };

/** Only schema fields can be asked for; a required property the schema lacks cannot be filled and never blocks. */
export function approveAttempt(schema: EditField[], original: ReviewEntry, edits?: EditValues): ApproveAttempt {
  const entry = mergeEdits(original, edits);
  const missing = schema.filter((field) => (REQUIRED as readonly string[]).includes(field.name) && isMissing(field.name, entryValue(entry, field.name)));
  if (missing.length === 0) return { kind: "approve" };
  const optional = schema.filter((field) => (FACTUAL as readonly string[]).includes(field.name) && isEmpty(entryValue(entry, field.name)));
  return { kind: "prompt", missing, optional };
}

/** Every required field the prompt asked for is set (and not Unvetted). */
export const gateComplete = (missing: EditField[], values: EditValues) => missing.every((field) => !isMissing(field.name, values[field.name]));

/** Confirming: the filled values join the entry's local edits, then Approve is recorded. */
export const approveWith = (state: QueueState, id: string, payload: EditValues): QueueState =>
  decide(saveEdits(state, id, payload), id, "approve", "");

const HINTS: Record<string, RegExp> = {
  Rating: /rating|rate\b/i,
  Familiarity: /familiar|know (them|him|her)/i,
  "Worked Together": /worked? together|worked with|work(ed)? with .* before|together/i,
  "Work With?": /work with\??(?!ed)|would you work/i,
};

/** "1. Rating? 2. Familiarity?" or one per line, as a short list. */
export function questionList(value: string): string[] {
  const numbered = value.match(/\d+[.)]\s[\s\S]*?(?=\s\d+[.)]\s|$)/g);
  const parts = numbered && numbered.length > 0 ? numbered : value.split(/\n+/);
  return parts.map((part) => part.replace(/^\s*\d+[.)]\s*/, "").trim()).filter(Boolean);
}

/** The agent's open question about a field, if there is one, so the context sits beside the field. */
export const questionFor = (questions: string[], field: string) => questions.find((question) => HINTS[field]?.test(question)) ?? null;
