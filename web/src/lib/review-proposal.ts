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

const hasLetters = (value: string) => /\p{L}/u.test(value);
const clean = (value: string) => value.trim().replace(/[\s\u00a0]+/g, " ");

/** Short all-caps codes (UK, US, UAE) match case-sensitively, so "be" or "us" never do. */
const isShortCode = (option: string) => option.length <= 3 && option === option.toUpperCase() && hasLetters(option);
function optionNamed(field: EditField, text: string): string | null {
  const wanted = clean(text);
  return field.options.find((option) => hasLetters(option) && (isShortCode(option) ? option === wanted : option.toLowerCase() === wanted.toLowerCase())) ?? null;
}

/** The leading "Field:" of a line, matched to this one field only ("Country" and "Location" are the same field). */
function leadClause(text: string, field: EditField): string | null {
  const lead = clean(text).match(/^([^:?]{1,30}):\s*(.+)$/s);
  if (!lead) return null;
  const name = lead[1].trim().toLowerCase();
  const same = [field.name.toLowerCase(), ...(field.name === "Location" ? ["country"] : field.name === "Country" ? ["location"] : [])];
  return same.includes(name) ? lead[2] : null;
}

/** The part of the line before its first "?". Anything after the "?" (an explanation) is ignored. A line without a "?" is not a proposal. */
const question = (rest: string) => {
  const at = rest.indexOf("?");
  return at < 0 ? null : clean(rest.slice(0, at));
};

/** "A or B" or "A or B or C", with every alternative a real option of the field. 2 to 3 only. */
function alternatives(field: EditField, clause: string): string[] | null {
  if (!/ or /i.test(clause)) return null;
  const parts = clause.split(/\s+or\s+/i).map((part) => optionNamed(field, part));
  return parts.length >= 2 && parts.length <= 3 && parts.every((part): part is string => part !== null) && new Set(parts).size === parts.length ? parts : null;
}

/**
 * Strict on purpose: a wrong Yes silently applies a value Jonathan did not mean. A proposal is offered only
 * when the line LEADS with the field name and then has exactly one of these shapes (an explanation may follow
 * the "?"):
 *   Field: add Option?        multi-select, Yes adds
 *   Field: Option?            single select, Yes sets
 *   Field: A or B (or C)?     every alternative a real option of that field
 * Everything else, including negations and "keep those or remove?", has no proposal and falls back to the
 * field's compact control.
 */
export function detectProposal(text: string, field: EditField): Proposal | null {
  if ((REQUIRED as readonly string[]).includes(field.name) || field.kind === "url" || field.kind === "segmented") return null;
  const rest = leadClause(text, field);
  const clause = rest === null ? null : question(rest);
  if (!clause) return null;
  const choice = alternatives(field, clause);
  if (choice) return { kind: "choice", field, values: choice };
  if (field.kind === "multi") {
    const add = clause.match(/^add\s+(.+)$/i);
    const value = add ? optionNamed(field, add[1]) : null;
    return value ? { kind: "add", field, values: [value] } : null;
  }
  const value = optionNamed(field, clause);
  return value ? { kind: "set", field, values: [value] } : null;
}

/** For an unsure reason: only a strict "A or B?" of real options becomes pills. A single proposal never does. */
export function detectChoice(text: string, field: EditField): Proposal | null {
  if ((REQUIRED as readonly string[]).includes(field.name) || field.kind === "url" || field.kind === "segmented") return null;
  const lead = leadClause(text, field);
  const clause = question(lead ?? clean(text));
  const values = clause ? alternatives(field, clause) : null;
  return values ? { kind: "choice", field, values } : null;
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
