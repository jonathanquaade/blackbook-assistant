import type { LoggedAnswer, Val } from "./decision-log";
import type { EditValues } from "./review-schema";
import type { DecisionInput } from "./writeback";

export const MAX_DECISION_BYTES = 65_536;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PAGE_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

type Parsed<T> = { ok: true; value: T } | { ok: false; status: number; error: string };
const fail = (error: string, status = 400): Parsed<never> => ({ ok: false, status, error });
const str = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;
const obj = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads and size-checks a JSON body, then validates it with `check`. Unknown keys are dropped, never passed through. */
export async function readBody<T>(request: Request, check: (body: unknown) => Parsed<T>): Promise<Parsed<T>> {
  if (Number(request.headers.get("content-length")) > MAX_DECISION_BYTES) return fail("Request too large.", 413);
  const raw = await request.text().catch(() => null);
  if (raw === null) return fail("Invalid request.");
  if (Buffer.byteLength(raw) > MAX_DECISION_BYTES) return fail("Request too large.", 413);
  try {
    return check(JSON.parse(raw));
  } catch {
    return fail("Invalid request.");
  }
}

export function checkDecision(body: unknown): Parsed<DecisionInput> {
  if (!obj(body)) return fail("Invalid request.");
  const { decisionId, entryId, action, note, edits, base, seenOpenQuestions, answers, confirmations, know } = body;
  if (!str(decisionId, 64) || !UUID.test(decisionId)) return fail("Invalid request: decisionId.");
  if (!str(entryId, 64) || !PAGE_ID.test(entryId)) return fail("Invalid request: entryId.");
  if (action !== "approve" && action !== "request-changes" && action !== "reject") return fail("Invalid request: action.");
  if (!str(note ?? "", 4000)) return fail("Invalid request: note.");
  if (!str(seenOpenQuestions ?? "", 20_000)) return fail("Invalid request: seenOpenQuestions.");
  if (!str(know ?? "", 4000)) return fail("Invalid request: know.");
  const values = (source: unknown): EditValues | null => {
    const out: EditValues = {};
    if (source === undefined) return out;
    if (!obj(source) || Object.keys(source).length > 40) return null;
    for (const [name, value] of Object.entries(source)) {
      if (!str(name, 80)) return null;
      if (value === null || typeof value === "string") out[name] = value === null ? null : value.slice(0, 2000);
      else if (Array.isArray(value) && value.length <= 100 && value.every((item) => str(item, 200))) out[name] = value as string[];
      else return null;
    }
    return out;
  };
  const cleanEdits = values(edits);
  if (!cleanEdits) return fail("Invalid request: edits.");
  const cleanBase = values(base);
  if (!cleanBase) return fail("Invalid request: base.");
  const cleanAnswers: (LoggedAnswer & { none?: string[]; partial?: boolean })[] = [];
  if (answers !== undefined) {
    if (!Array.isArray(answers) || answers.length > 50) return fail("Invalid request: answers.");
    for (const item of answers) {
      if (!obj(item) || !str(item.question, 2000) || !str(item.answer, 4000)) return fail("Invalid request: answers.");
      const index = item.questionIndex;
      if (index !== null && !(Number.isInteger(index) && (index as number) >= 0 && (index as number) < 200)) return fail("Invalid request: answers.");
      const field = obj(item.fieldSet) && str(item.fieldSet.field, 80) ? item.fieldSet.field : undefined;
      const none = item.none;
      if (none !== undefined && (!Array.isArray(none) || none.length > 10 || !none.every((name) => str(name, 80)))) return fail("Invalid request: answers.");
      cleanAnswers.push({ questionIndex: index as number | null, question: item.question, answer: item.answer, ...(field ? { field } : {}), ...(none?.length ? { none: none as string[] } : {}), ...(item.partial === true ? { partial: true } : {}) });
    }
  }
  const cleanConfirmations: { field: string; value: Val }[] = [];
  if (confirmations !== undefined) {
    if (!Array.isArray(confirmations) || confirmations.length > 40) return fail("Invalid request: confirmations.");
    for (const item of confirmations) {
      if (!obj(item) || !str(item.field, 80)) return fail("Invalid request: confirmations.");
      const seen = item.value;
      if (!(seen === null || str(seen, 2000) || (Array.isArray(seen) && seen.length <= 100 && seen.every((entry) => str(entry, 200))))) return fail("Invalid request: confirmations.");
      cleanConfirmations.push({ field: item.field, value: seen as Val });
    }
  }
  return {
    ok: true,
    value: {
      decisionId: decisionId.toLowerCase(), entryId, action, note: (note as string | undefined) ?? "", edits: cleanEdits, base: cleanBase,
      seenOpenQuestions: (seenOpenQuestions as string | undefined) ?? "", answers: cleanAnswers, confirmations: cleanConfirmations, know: (know as string | undefined) ?? "",
    },
  };
}

export function checkUndo(body: unknown): Parsed<{ decisionId: string; entryId: string }> {
  if (!obj(body)) return fail("Invalid request.");
  const { decisionId, entryId } = body;
  if (!str(decisionId, 64) || !UUID.test(decisionId) || !str(entryId, 64) || !PAGE_ID.test(entryId)) return fail("Invalid request.");
  return { ok: true, value: { decisionId: decisionId.toLowerCase(), entryId } };
}
