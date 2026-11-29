import type { EditField } from "./live/review-schema";
import { REQUIRED } from "./review-approve";

/**
 * A concrete proposal inside an open question or an unsure reason: it names a schema field's own option
 * values, such as "add Creative technology?" for Capabilities or "Person or Studio?" for Type.
 * "add" and "set" take one value (or several, for a multi-select); "choice" offers 2 to 3 alternatives.
 * Judgment fields (Rating, Familiarity, Worked Together, Work With?) are Jonathan's own call, so the agent
 * never proposes a value for them.
 */
export interface Proposal {
  kind: "add" | "set" | "choice";
  field: EditField;
  values: string[];
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hasLetters = (value: string) => /\p{L}/u.test(value);

interface Hit {
  value: string;
  start: number;
  end: number;
}

/** Whole-phrase, case-insensitive matches of the field's option labels; an option inside a longer word never matches. */
function optionHits(text: string, field: EditField): Hit[] {
  const hits: Hit[] = [];
  for (const value of field.options) {
    if (!hasLetters(value)) continue; // digits alone ("1", "2–10") are not proposals
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escape(value)}(?![\\p{L}\\p{N}])`, "giu");
    for (const match of text.matchAll(pattern)) {
      const start = match.index ?? 0;
      // "remove X", "drop X", "not X" is not a proposal to add X.
      if (/(remove|drop|delete|not)\s+$/i.test(text.slice(Math.max(0, start - 10), start))) continue;
      hits.push({ value, start, end: start + match[0].length });
    }
  }
  // "Digital product design" contains "Product design": keep only the longest of overlapping matches.
  return hits.filter((hit) => !hits.some((other) => other !== hit && other.start <= hit.start && other.end >= hit.end && other.end - other.start > hit.end - hit.start));
}

export function detectProposal(text: string, field: EditField): Proposal | null {
  if ((REQUIRED as readonly string[]).includes(field.name) || field.kind === "url" || field.kind === "segmented") return null;
  const hits = optionHits(text, field).sort((a, b) => a.start - b.start);
  const values = [...new Set(hits.map((hit) => hit.value))];
  if (values.length === 0) return null;
  if (values.length === 1) return { kind: field.kind === "multi" ? "add" : "set", field, values };
  const joinedByOr = hits.slice(1).some((hit, i) => /\bor\b/i.test(text.slice(hits[i].end, hit.start)));
  if (joinedByOr) return values.length <= 3 ? { kind: "choice", field, values } : null;
  // "add A and B": several values for a multi-select. A single-select cannot take several.
  return field.kind === "multi" && values.length <= 5 ? { kind: "add", field, values } : null;
}

/** Yes: a multi-select gains the values without losing any it has; a select takes the value. */
export function applyProposal(current: string | string[] | null | undefined, proposal: Proposal, picked?: string): string | string[] {
  const values = picked ? [picked] : proposal.values;
  if (proposal.field.kind === "multi") return [...new Set([...(Array.isArray(current) ? current : current ? [current] : []), ...values])];
  return values[0];
}

export type FieldView =
  | { mode: "yesno"; proposal: Proposal }
  | { mode: "choice"; proposal: Proposal }
  | { mode: "compact" }
  | { mode: "current" }
  | { mode: "editor" };

const SHORT = 6;
/**
 * What to show for a field a question names. The full option list ("editor") appears only once Edit is
 * pressed; before that a proposal gets Yes/No/Edit, alternatives get 2 to 3 pills, a short control stays
 * compact, and anything long shows just its current value.
 */
export function fieldView(field: EditField, proposal: Proposal | null, editing: boolean): FieldView {
  if (editing) return { mode: "editor" };
  if (proposal && proposal.kind !== "choice") return { mode: "yesno", proposal };
  if (proposal) return { mode: "choice", proposal };
  if (field.kind === "segmented" || field.kind === "url" || (field.kind === "select" && field.options.length <= SHORT)) return { mode: "compact" };
  return { mode: "current" };
}
