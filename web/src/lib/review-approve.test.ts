import assert from "node:assert/strict";
import test from "node:test";
import type { NotionPage } from "./live/projection";
import { projectReviewEntry } from "./live/review";
import { buildEditSchema, editPayload, mergeEdits, orderOptions } from "./live/review-schema";
import { approveAttempt, approveWith, assignQuestions, gateComplete, isMissing, questionList } from "./review-approve";
import { decide, emptyQueue } from "./review-queue";

const sel = (...names: string[]) => ({ type: "select", select: { options: names.map((name) => ({ name })) } });
const schema = buildEditSchema({
  Type: sel("Person", "Studio"),
  Capabilities: { type: "multi_select", multi_select: { options: [{ name: "Type design" }] } },
  Rating: sel("1", "2", "3", "4", "5"),
  Familiarity: sel("Know them well", "Don't know them"),
  "Worked Together": sel("Repeatedly", "Once", "Never"),
  "Work With?": sel("Yes", "Definitely", "Unvetted"),
  Website: { type: "url" },
});
const rich = (value: string) => (value ? [{ plain_text: value }] : []);
const page = (extra: Record<string, unknown> = {}, questions = ""): NotionPage => ({
  id: "00000000-0000-0000-0000-000000000001",
  last_edited_time: "2026-11-01T00:00:00.000Z",
  properties: {
    Name: { type: "title", title: rich("Entry") },
    "Entry Status": { type: "select", select: { name: "Needs Review" } },
    "Open Questions": { type: "rich_text", rich_text: rich(questions) },
    ...extra,
  },
});
const full = {
  Rating: { type: "select", select: { name: "4" } },
  Familiarity: { type: "select", select: { name: "Know them well" } },
  "Worked Together": { type: "select", select: { name: "Once" } },
  "Work With?": { type: "select", select: { name: "Yes" } },
};
const entryOf = (p: NotionPage) => projectReviewEntry(p, { verdict: null, manifest: [] }, {}).entry;

test("approve with missing required fields does not record and asks for them", () => {
  const entry = entryOf(page());
  const attempt = approveAttempt(schema, entry);
  assert.equal(attempt.kind, "prompt");
  if (attempt.kind === "prompt") assert.deepEqual(attempt.missing.map((field) => field.name), ["Familiarity", "Worked Together", "Work With?", "Rating"].sort((a, b) => schema.findIndex((f) => f.name === a) - schema.findIndex((f) => f.name === b)));
  assert.deepEqual(emptyQueue.decisions, {}, "nothing was recorded");
});

test("Unvetted counts as missing, a real answer does not", () => {
  assert.ok(isMissing("Work With?", "Unvetted"));
  assert.ok(isMissing("Rating", null) && isMissing("Rating", ""));
  assert.ok(!isMissing("Work With?", "Yes"));
  const entry = entryOf(page({ ...full, "Work With?": { type: "select", select: { name: "Unvetted" } } }));
  const attempt = approveAttempt(schema, entry);
  assert.ok(attempt.kind === "prompt" && attempt.missing.map((f) => f.name).join() === "Work With?");
});

test("empty factual fields never block: all required set approves immediately", () => {
  const entry = entryOf(page(full));
  assert.deepEqual(entry.capabilities, []);
  assert.deepEqual(approveAttempt(schema, entry), { kind: "approve" });
});

test("the prompt lists empty factual fields as optional and never requires them", () => {
  const attempt = approveAttempt(schema, entryOf(page()));
  assert.ok(attempt.kind === "prompt");
  if (attempt.kind === "prompt") {
    assert.deepEqual(attempt.optional.map((f) => f.name).sort(), ["Capabilities", "Type", "Website"]);
    assert.ok(gateComplete(attempt.missing, { Rating: "5", Familiarity: "Know them well", "Worked Together": "Once", "Work With?": "Yes" }), "optional fields are not needed");
    assert.ok(!gateComplete(attempt.missing, { Rating: "5", "Work With?": "Unvetted" }));
  }
});

test("confirming records Approve with the filled values; cancel records nothing", () => {
  const entry = entryOf(page());
  const values = { Rating: "5", Familiarity: "Know them well", "Worked Together": "Once", "Work With?": "Definitely" };
  const payload = editPayload(schema, entry, values);
  const state = approveWith(emptyQueue, entry.id, payload);
  assert.equal(state.decisions[entry.id].action, "approve");
  assert.deepEqual(state.decisions[entry.id].edits, payload);
  assert.equal(mergeEdits(entry, state.edits[entry.id]).rating, "5");
  assert.deepEqual(state.history, [entry.id]);
  // Cancel never calls approveWith or decide: the queue is exactly what it was.
  assert.deepEqual(decide(emptyQueue, "other", "reject", "x").history, ["other"]);
  assert.deepEqual(emptyQueue, { decisions: {}, answers: {}, know: {}, history: [], edits: {} });
});

test("each open question appears once, under the first missing field it names, with whole-name matching", () => {
  const questions = questionList("1. Worked Together / Familiarity? (Int Magic) 2. Rating? 3. Work With?");
  const names = ["Rating", "Familiarity", "Worked Together", "Work With?"];
  const assigned = assignQuestions(questions, names);
  assert.deepEqual(assigned.Familiarity, ["Worked Together / Familiarity? (Int Magic)"], "named by two fields, shown under the first one in prompt order");
  assert.equal(assigned["Worked Together"], undefined, "not repeated under the second field");
  assert.deepEqual(assigned.Rating, ["Rating?"]);
  assert.deepEqual(assigned["Work With?"], ["Work With?"]);
  // "Work With" must never match "Worked".
  assert.deepEqual(assignQuestions(["Worked Together / Familiarity?"], ["Work With?", "Worked Together"]), { "Worked Together": ["Worked Together / Familiarity?"] });
  const all = Object.values(assigned).flat();
  assert.equal(new Set(all).size, all.length);
});

test("judgment options render strongest first, labels untouched, unknown options keep schema order after", () => {
  const fields = buildEditSchema({
    Rating: sel("5", "4", "3", "2", "1"),
    "Work With?": sel("Yes", "Definitely", "In a pinch", "No", "Unvetted"),
    Familiarity: sel("Know them well", "Met or spoken", "Recommended by a friend", "Don't know them"),
    "Worked Together": sel("Repeatedly", "Once", "Never"),
    Type: sel("Studio", "Person"),
  });
  const options = (name: string) => fields.find((field) => field.name === name)?.options;
  assert.deepEqual(options("Work With?"), ["Definitely", "Yes", "In a pinch", "No", "Unvetted"]);
  assert.deepEqual(options("Familiarity"), ["Know them well", "Met or spoken", "Recommended by a friend", "Don't know them"]);
  assert.deepEqual(options("Worked Together"), ["Repeatedly", "Once", "Never"]);
  assert.deepEqual(options("Rating"), ["1", "2", "3", "4", "5"], "Rating stays 1 to 5 left to right");
  assert.deepEqual(options("Type"), ["Studio", "Person"], "fields without a rank map keep schema order");
  assert.deepEqual(orderOptions("Work With?", ["Maybe", "No", "Yes", "Definitely"]), ["Definitely", "Yes", "No", "Maybe"]);
});

test("the gate fails closed: approval is blocked unless the schema loaded", async () => {
  const { canApprove } = await import("./review-approve");
  assert.equal(canApprove("loading"), false);
  assert.equal(canApprove("error"), false);
  assert.equal(canApprove("ok"), true);
});

test("Review keeps empty Type and Work Status as null and offers them as optional", () => {
  const entry = entryOf(page(full));
  assert.equal(entry.type, null);
  assert.equal(entry.workStatus, null);
  const withStatus = buildEditSchema({
    Type: sel("Person", "Studio"),
    "Work Status": sel("Freelance", "Unknown"),
    Rating: sel("1", "2", "3", "4", "5"),
  });
  const attempt = approveAttempt(withStatus, entryOf(page()));
  assert.ok(attempt.kind === "prompt" && attempt.optional.map((f) => f.name).join() === "Type,Work Status");
});

test("answering a field question with a pill sets the field and clears it from the approve gate", async () => {
  const { answerQuestion } = await import("./review-queue");
  const { questionField } = await import("./review-answers");
  const entry = entryOf(page(full));
  const bare = entryOf(page());
  const field = questionField("Familiarity?", schema);
  assert.equal(field?.name, "Familiarity");
  let state = answerQuestion(emptyQueue, bare.id, 0, "Familiarity?", "Know them well", { field: "Familiarity", value: "Know them well" }, "2026-11-30T00:00:00Z");
  assert.deepEqual(state.answers[bare.id]["0"], { entryId: bare.id, questionIndex: 0, question: "Familiarity?", answer: "Know them well", fieldSet: { field: "Familiarity", value: "Know them well" }, at: "2026-11-30T00:00:00Z" });
  assert.equal(state.edits[bare.id].Familiarity, "Know them well");
  const before = approveAttempt(schema, bare);
  const after = approveAttempt(schema, bare, state.edits[bare.id]);
  assert.ok(before.kind === "prompt" && before.missing.some((f) => f.name === "Familiarity"));
  assert.ok(after.kind === "prompt" && !after.missing.some((f) => f.name === "Familiarity"));
  assert.equal(approveAttempt(schema, entry).kind, "approve");
  state = answerQuestion(state, bare.id, 0, "Familiarity?", "  ");
  assert.equal(state.answers[bare.id]["0"], undefined, "an empty answer clears the record");
});

test("a free-text answer persists and undo does not lose it", async () => {
  const { answerQuestion, answerRecords, setKnow, undo, KNOW_QUESTION } = await import("./review-queue");
  let state = answerQuestion(emptyQueue, "e1", 1, "Rating?", "ask me later");
  state = setKnow(state, "e1", " through Alice Sherwin ", "2026-11-30T00:00:00Z");
  state = decide(state, "e1", "approve", "");
  state = undo(state).state;
  assert.equal(state.decisions.e1, undefined);
  assert.equal(state.answers.e1["1"].answer, "ask me later");
  assert.deepEqual(state.know.e1, { entryId: "e1", questionIndex: null, question: KNOW_QUESTION, answer: "through Alice Sherwin", at: "2026-11-30T00:00:00Z" });
  assert.deepEqual(answerRecords(state, "e1").map((r) => r.questionIndex), [1, null]);
  assert.equal(JSON.parse(JSON.stringify(state)).know.e1.answer, "through Alice Sherwin", "survives the local store round trip");
});

test("the name-match chip only matches real entries", async () => {
  const { matchPeople, candidateNames } = await import("./review-answers");
  const people = [
    { id: "a", name: "Alice Sherwin", source: "queue" as const },
    { id: "b", name: "Bob Ng", source: "index" as const },
    { id: "me", name: "Jennifer Whitworth", source: "queue" as const },
  ];
  assert.deepEqual(matchPeople("I know them through Alice Sherwin", people, "me").map((p) => p.id), ["a"]);
  assert.deepEqual(matchPeople("through alice sherwin!", people).map((p) => p.id), ["a"], "case and punctuation do not matter");
  assert.deepEqual(matchPeople("through Alice Sherwood", people), [], "no partial or invented matches");
  assert.deepEqual(matchPeople("Jennifer Whitworth said hi", people, "me"), [], "never links an entry to itself");
  assert.deepEqual(matchPeople("through someone nobody has heard of", people), []);
  assert.deepEqual(candidateNames("I know them through Alice Sherwin and Bob Ng"), ["Alice Sherwin", "Bob Ng"]);
});
