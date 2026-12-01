import assert from "node:assert/strict";
import test from "node:test";
import type { NotionPage } from "./live/projection";
import { projectReviewEntry } from "./live/review";
import { buildEditSchema, editPayload, mergeEdits, orderOptions } from "./live/review-schema";
import { approveAttempt, approvePrompt, approveWith, assignQuestions, gateComplete, isMissing, questionList } from "./review-approve";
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
  assert.deepEqual(emptyQueue, { decisions: {}, answers: {}, confirmed: {}, know: {}, history: [], edits: {} });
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
  const { questionFields } = await import("./review-approve");
  const entry = entryOf(page(full));
  const bare = entryOf(page());
  const field = questionFields("Familiarity?", schema)[0];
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

test("the prompt opens for unanswered questions even when every required field is set", () => {
  const withQuestions = projectReviewEntry(page(full, "1. Capabilities? I think this is web design but I am unsure 2. Rating?"), { verdict: null, manifest: [] }, {}).entry;
  const attempt = approveAttempt(schema, withQuestions);
  assert.ok(attempt.kind === "prompt");
  if (attempt.kind === "prompt") {
    assert.equal(attempt.missing.length, 0, "all required fields are set");
    assert.deepEqual(attempt.questions.map((q) => q.index), [0, 1]);
    assert.deepEqual(attempt.questions[0].fields.map((f) => f.name), ["Capabilities"], "a question naming a schema field gets that field's editor");
    assert.deepEqual(attempt.questions[1].fields.map((f) => f.name), ["Rating"]);
    assert.ok(gateComplete(attempt.missing, {}), "questions never block approval");
  }
  // Answered questions no longer open it.
  assert.equal(approveAttempt(schema, withQuestions, undefined, { answers: { "0": {}, "1": {} } }).kind, "approve");
});

test("an unsure field appears with its reason and the agent's confidence", () => {
  const sidecar = { verdict: null, manifest: [], unsure: [{ field: "Capabilities", reason: "I think this is web design but I'm unsure", confidence: 0.6 }, { field: "Nope", reason: "not in the schema", confidence: null }] };
  const entry = projectReviewEntry(page(full), sidecar, {}).entry;
  const attempt = approveAttempt(schema, entry);
  assert.ok(attempt.kind === "prompt");
  if (attempt.kind === "prompt") {
    assert.deepEqual(attempt.unsure.map((u) => [u.field.name, u.reason, u.confidence]), [["Capabilities", "I think this is web design but I'm unsure", 0.6]]);
    assert.equal(attempt.missing.length, 0, "unsure fields never block");
  }
});

test("Looks right records the confirmation and stops asking", async () => {
  const sidecar = { verdict: null, manifest: [], unsure: [{ field: "Capabilities", reason: "unsure", confidence: 0.5 }] };
  const entry = projectReviewEntry(page(full), sidecar, {}).entry;
  const state = approvePrompt(emptyQueue, entry.id, {
    payload: {},
    answers: [],
    confirmations: [{ field: "Capabilities", reason: "unsure", value: "Type design", looksRight: true }],
    know: "through Alice Sherwin",
  });
  assert.equal(state.decisions[entry.id].action, "approve");
  assert.equal(state.confirmed[entry.id].Capabilities.answer, "Looks right");
  assert.equal(state.confirmed[entry.id].Capabilities.question, "Check Capabilities: unsure");
  assert.equal(state.know[entry.id].answer, "through Alice Sherwin");
  assert.equal(approveAttempt(schema, entry, undefined, { confirmed: state.confirmed[entry.id] }).kind, "approve");
});

test("provenance unsure: a string reason or confidence below 0.9 counts, nothing else is carried", async () => {
  const { slimUnsure } = await import("./live/review-sidecar");
  const raw = {
    page_id: "x",
    fields: {
      Capabilities: { value: ["Web design"], unsure: "I think this is web design but I'm unsure", set_by: "agent", source_url: "https://secret.example" },
      Size: { value: "1", confidence: 0.75, set_by: "agent" },
      Website: { value: "https://a.example", confidence: 0.95, set_by: "agent" },
      Type: { value: "Person", unsure: "  ", set_by: "agent" },
      Notes: { value: "private", set_by: "jonathan" },
    },
  };
  const out = slimUnsure(raw);
  assert.deepEqual(out, [
    { field: "Capabilities", reason: "I think this is web design but I'm unsure", confidence: null },
    { field: "Size", reason: null, confidence: 0.75 },
  ]);
  const json = JSON.stringify(out);
  assert.ok(!json.includes("secret.example") && !json.includes("private") && !json.includes("Web design"), "no values, sources or other provenance");
  assert.deepEqual(slimUnsure(null), []);
});

test("the built sidecar carries only unsure fields from provenance", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { buildSidecar } = await import("./live/review-sidecar-build");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bb-sidecar-"));
  const a = "11111111-1111-1111-1111-111111111111";
  const b = "22222222-2222-2222-2222-222222222222";
  fs.mkdirSync(path.join(root, "state", "provenance"), { recursive: true });
  fs.writeFileSync(path.join(root, "state", "provenance", `${a}.json`), JSON.stringify({ fields: { Size: { value: "1", unsure: "maybe 2-10", source_url: "https://x.example" } } }));
  fs.writeFileSync(path.join(root, "state", "provenance", `${b}.json`), JSON.stringify({ fields: { Size: { value: "1", set_by: "agent" } } }));
  const out = buildSidecar(root);
  assert.deepEqual(Object.keys(out), [a], "an entry with no unsure fields is not bundled");
  assert.deepEqual(out[a].unsure, [{ field: "Size", reason: "maybe 2-10", confidence: null }]);
  assert.ok(!JSON.stringify(out).includes("x.example"));
  fs.rmSync(root, { recursive: true });
});

test("a question naming two fields gets an editor for each, in the order named", async () => {
  const { questionFields } = await import("./review-approve");
  assert.deepEqual(questionFields("Worked Together / Familiarity? (Int Magic)", schema).map((f) => f.name), ["Worked Together", "Familiarity"]);
  assert.deepEqual(questionFields("Familiarity and rating?", schema).map((f) => f.name), ["Familiarity", "Rating"]);
  assert.deepEqual(questionFields("Is Worked with at Acme?", schema), [], "no partial matches");
});

test("Enter never approves while questions or unsure fields remain; only Cmd/Ctrl+Enter on a ready form does", async () => {
  const { gateKeyAction } = await import("./review-approve");
  const sidecar = { verdict: null, manifest: [], unsure: [{ field: "Capabilities", reason: "unsure", confidence: 0.5 }] };
  const entry = projectReviewEntry(page(full, "1. Capabilities? 2. Where did you meet?"), sidecar, {}).entry;
  const attempt = approveAttempt(schema, entry);
  assert.ok(attempt.kind === "prompt" && attempt.questions.length === 2 && attempt.unsure.length === 1, "questions and an unsure field remain");
  const none = { ctrl: false, meta: false };
  assert.equal(gateKeyAction("Enter", none, true), "none", "bare Enter never approves, even when the required fields are set");
  assert.equal(gateKeyAction("Enter", none, false), "none");
  assert.equal(gateKeyAction("Enter", { ctrl: true, meta: false }, false), "none", "required fields still gate the shortcut");
  assert.equal(gateKeyAction("Enter", { ctrl: true, meta: false }, true), "approve");
  assert.equal(gateKeyAction("Enter", { ctrl: false, meta: true }, true), "approve");
  assert.equal(gateKeyAction("a", { ctrl: true, meta: false }, true), "none");
});

test("unsure flags are limited to editable schema fields, never Notes, Email or Day Rate", async () => {
  const { slimUnsure } = await import("./live/review-sidecar");
  const out = slimUnsure({
    fields: {
      Notes: { unsure: "private note" },
      Email: { confidence: 0.1 },
      "Day Rate": { unsure: "guess" },
      Images: { confidence: 0.2 },
      "Entry Status": { unsure: "x" },
      Rating: { unsure: "his field, allowed" },
    },
  });
  assert.deepEqual(out.map((item) => item.field), ["Rating"]);
});

test("a two-field question is answered only when every field it names has a value set from its editors", async () => {
  const { questionAnswered, questionFields } = await import("./review-approve");
  const question = { fields: questionFields("Worked Together / Familiarity? (Int Magic)", schema) };
  assert.equal(question.fields.length, 2);
  const set = (names: string[]) => (field: string) => names.includes(field);
  assert.equal(questionAnswered(question, { touched: ["Worked Together"], hasValue: set(["Worked Together"]) }), false, "one of two editors is not enough");
  assert.equal(questionAnswered(question, { touched: ["Worked Together", "Familiarity"], hasValue: set(["Worked Together", "Familiarity"]) }), true);
  assert.equal(questionAnswered(question, { touched: ["Worked Together", "Familiarity"], hasValue: set(["Worked Together"]) }), false, "touched but cleared is not a value");
  assert.equal(questionAnswered(question, { text: "  met at Int Magic " }), true, "typed text answers it");
  assert.equal(questionAnswered(question, { text: "   " }), false);
  assert.equal(questionAnswered({ fields: [] }, { touched: [] }), false, "a question with no field needs text or Confirm");
});


const strictSchema = () =>
  buildEditSchema({
    Capabilities: { type: "multi_select", multi_select: { options: ["Creative technology", "Digital product design", "Product design", "Web design", "Identity systems", "Graphic design", "Film & video production", "Type design", "3D & motion", "Art practice"].map((name) => ({ name })) } },
    Type: sel("Person", "Studio", "Agency"),
    Location: { type: "multi_select", multi_select: { options: ["UK", "US", "UAE", "Germany", "Sweden", "China", "BE"].map((name) => ({ name })) } },
    "Work Status": sel("Freelance", "Employed", "Studio", "Unknown"),
    Size: sel("1", "2–10"),
    Rating: sel("1", "2", "3", "4", "5"),
  });

test("strict proposal detection: the field leads and the clause is exactly one of the three shapes", async () => {
  const { detectProposal } = await import("./review-proposal");
  const fields = strictSchema();
  const f = (name: string) => fields.find((x) => x.name === name)!;
  assert.deepEqual(detectProposal("Capabilities: add Creative technology?", f("Capabilities")), { kind: "add", field: f("Capabilities"), values: ["Creative technology"] });
  assert.equal(detectProposal("Capabilities: add creative TECHNOLOGY?", f("Capabilities"))?.values[0], "Creative technology", "case-insensitive");
  assert.deepEqual(detectProposal("Capabilities: add Creative technology? Site and press describe him as a creative technologist.", f("Capabilities"))?.values, ["Creative technology"], "an explanation may follow the question mark");
  assert.equal(detectProposal("Type: Studio?", f("Type"))?.kind, "set", "single select: Field: Option? sets");
  const choice = detectProposal("Capabilities: Web design or Identity systems?", f("Capabilities"));
  assert.deepEqual([choice?.kind, choice?.values], ["choice", ["Web design", "Identity systems"]]);
  assert.deepEqual(detectProposal("Type: Person or Studio or Agency?", f("Type"))?.values, ["Person", "Studio", "Agency"]);
  assert.equal(detectProposal("Country: UK or Germany?", f("Location"))?.kind, "choice", "Country is the same field as Location");
  // Everything else falls back.
  assert.equal(detectProposal("add Creative technology?", f("Capabilities")), null, "the field must lead the line");
  assert.equal(detectProposal("Type?", f("Type")), null, "no value");
  assert.equal(detectProposal("Capabilities?", f("Capabilities")), null);
  assert.equal(detectProposal("Capabilities: Web design?", f("Capabilities")), null, "a multi-select needs add");
  assert.equal(detectProposal("Capabilities: add Creative technology", f("Capabilities")), null, "no question mark");
  assert.equal(detectProposal("Capabilities: Web design or Basket weaving?", f("Capabilities")), null, "every alternative must be a real option");
  assert.equal(detectProposal("Capabilities: add Creative technology or Web design?", f("Capabilities"))?.kind, undefined);
  assert.equal(detectProposal("Type: Personal?", f("Type")), null, "an option inside a longer word never matches");
  assert.equal(detectProposal("Capabilities: add Web design and Identity systems?", f("Capabilities")), null, "no lists");
  assert.equal(detectProposal("Rating: 4?", f("Rating")), null, "judgment fields are never proposed");
  assert.equal(detectProposal("Type: add Studio?", f("Type")), null, "add is for multi-selects");
  assert.equal(detectProposal("Capabilities: Don't add Graphic design?", f("Capabilities")), null);
  assert.equal(detectProposal("Work Status: Freelance?", f("Type")), null, "only the leading field is checked");
});

test("short all-caps codes match case-sensitively", async () => {
  const { detectProposal } = await import("./review-proposal");
  const location = strictSchema().find((x) => x.name === "Location")!;
  assert.deepEqual(detectProposal("Country: UK or US?", location)?.values, ["UK", "US"]);
  assert.equal(detectProposal("Country: uk or us?", location), null, "lower-case uk and us are words, not codes");
  assert.equal(detectProposal("Country: add be?", location), null);
  assert.equal(detectProposal("Country: add BE?", location)?.values[0], "BE");
  assert.equal(detectProposal("Country: add Germany?", location)?.values[0], "Germany", "long labels stay case-insensitive");
});

test("real lines that misled the loose rules produce no proposal; real strict lines do", async () => {
  const { detectProposal } = await import("./review-proposal");
  const data = (await import("./test-data/real-open-questions.json", { with: { type: "json" } })).default as { noProposal: string[]; proposal: string[] };
  const fields = strictSchema();
  for (const line of data.noProposal) for (const field of fields) assert.equal(detectProposal(line, field), null, `${field.name}: ${line.slice(0, 80)}`);
  const caps = fields.find((x) => x.name === "Capabilities")!;
  for (const line of data.proposal) assert.equal(detectProposal(line, caps)?.kind, "add", line.slice(0, 80));
});

test("an unsure reason becomes pills only for a strict A or B? of real options", async () => {
  const { detectChoice } = await import("./review-proposal");
  const caps = strictSchema().find((x) => x.name === "Capabilities")!;
  assert.deepEqual(detectChoice("Web design or Identity systems?", caps)?.values, ["Web design", "Identity systems"]);
  assert.deepEqual(detectChoice("Capabilities: Web design or Identity systems? Site is thin.", caps)?.values, ["Web design", "Identity systems"]);
  assert.equal(detectChoice("Site says Web design but IG reads as Identity systems", caps), null);
  assert.equal(detectChoice("Web design or something else?", caps), null);
  assert.equal(detectChoice("Web design?", caps), null, "a single proposal is not pills");
  assert.equal(detectChoice("Type: Person or Studio?", caps), null, "another field's lead is not this field's");
});

test("Yes adds without removing existing values; No changes nothing", async () => {
  const { applyProposal, detectProposal } = await import("./review-proposal");
  const field = buildEditSchema({ Capabilities: { type: "multi_select", multi_select: { options: ["Creative technology", "Web design"].map((name) => ({ name })) } }, Type: sel("Person", "Studio") });
  const caps = field.find((f) => f.name === "Capabilities")!;
  const proposal = detectProposal("Capabilities: add Creative technology?", caps)!;
  assert.deepEqual(applyProposal(["Web design"], proposal), ["Web design", "Creative technology"]);
  assert.deepEqual(applyProposal(["Creative technology"], proposal), ["Creative technology"], "no duplicates");
  assert.deepEqual(applyProposal(null, proposal), ["Creative technology"]);
  const type = field.find((f) => f.name === "Type")!;
  assert.equal(applyProposal("Person", detectProposal("Type: Studio?", type)!), "Studio", "a select takes the value");
  // No: the prompt drops its pending value, so the entry's own payload is untouched.
  const entry = entryOf(page({ Capabilities: { type: "multi_select", multi_select: [{ name: "Web design" }] } }));
  assert.deepEqual(editPayload(field, entry, {}), {}, "No leaves the field as it is");
  assert.deepEqual(editPayload(field, entry, { Capabilities: applyProposal(entry.capabilities, proposal) }), { Capabilities: ["Web design", "Creative technology"] });
});

test("the full option list shows only after Edit", async () => {
  const { detectProposal, fieldView } = await import("./review-proposal");
  const fields = buildEditSchema({
    Capabilities: { type: "multi_select", multi_select: { options: Array.from({ length: 27 }, (_, i) => ({ name: i === 0 ? "Creative technology" : `Capability ${i}` })) } },
    Size: sel("100+", "1", "2–10", "11–40", "41–100", "Unknown", "x"),
    "Work Status": sel("Freelance", "Employed", "Studio", "Unknown"),
    Autonomy: sel("1", "2", "3", "4", "5"),
    Website: { type: "url" },
  });
  const f = (name: string) => fields.find((x) => x.name === name)!;
  const proposal = detectProposal("Capabilities: add Creative technology?", f("Capabilities"));
  assert.equal(fieldView(f("Capabilities"), proposal, false).mode, "yesno");
  assert.equal(fieldView(f("Capabilities"), null, false).mode, "current", "a multi-select with no proposal shows only its current values");
  assert.equal(fieldView(f("Capabilities"), proposal, true).mode, "editor", "Edit opens the full list");
  assert.equal(fieldView(f("Size"), null, false).mode, "current", "a long select shows its current value");
  assert.equal(fieldView(f("Work Status"), null, false).mode, "compact", "short selects stay a compact row");
  assert.equal(fieldView(f("Autonomy"), null, false).mode, "compact");
  assert.equal(fieldView(f("Website"), null, false).mode, "compact");
  for (const view of [fieldView(f("Capabilities"), proposal, false), fieldView(f("Capabilities"), null, false)]) assert.notEqual(view.mode, "editor");
});

test("a question that leads with the field name and a colon names that field", async () => {
  const { questionFields } = await import("./review-approve");
  assert.deepEqual(questionFields("Type: Person or Studio?", schema).map((f) => f.name), ["Type"]);
  assert.deepEqual(questionFields("Is this a type design studio?", schema).map((f) => f.name), [], "the word type alone does not name the field");
});

test("Undo after Yes plus Approve restores the edits, answers and confirmations", async () => {
  const { answerQuestion, confirmField, setKnow, undo } = await import("./review-queue");
  const id = "00000000-0000-0000-0000-000000000001";
  // Before the prompt: one earlier answer, one earlier edit and a know-them line.
  let before = answerQuestion(emptyQueue, id, 0, "Rating?", "later");
  before = { ...before, edits: { [id]: { Rating: "3" } } };
  before = setKnow(before, id, "through Alice");
  const approved = approvePrompt(before, id, {
    payload: { Rating: "3", Capabilities: ["Type design", "Creative technology"] },
    answers: [{ index: 1, question: "Capabilities: add Creative technology?", answer: "Yes (Type design, Creative technology)" }],
    confirmations: [{ field: "Size", reason: "unsure", value: "1", looksRight: true }],
    know: "through Alice Sherwin",
  });
  assert.equal(approved.decisions[id].action, "approve");
  assert.deepEqual(approved.edits[id].Capabilities, ["Type design", "Creative technology"]);
  assert.ok(approved.answers[id]["1"] && approved.confirmed[id].Size);
  const undone = undo(approved).state;
  assert.equal(undone.decisions[id], undefined);
  assert.deepEqual(undone.edits, before.edits, "the Yes applied inside the prompt is gone");
  assert.deepEqual(undone.answers, before.answers, "answers given inside the prompt are gone, earlier ones stay");
  assert.deepEqual(undone.confirmed, {}, "confirmations given inside the prompt are gone");
  assert.deepEqual(undone.know, before.know);
  // It also survives the local store round trip.
  const stored = JSON.parse(JSON.stringify(approved));
  assert.deepEqual(undo(stored).state.edits, before.edits);
  // A plain approval with no prompt keeps everything on undo, as before.
  const plain = decide(confirmField(before, id, "Size", null, "1", true), id, "approve", "");
  assert.ok(undo(plain).state.confirmed[id]);
});

test("Unvetted is never a selectable gate option and never shows as selected", async () => {
  const { gateOptions, gateSelected } = await import("./review-approve");
  const workWith = schema.find((f) => f.name === "Work With?")!;
  assert.ok(workWith.options.includes("Unvetted"), "it is a real Notion option");
  assert.deepEqual(gateOptions(workWith), ["Definitely", "Yes"], "the gate offers only real answers, strongest first");
  assert.ok(!gateOptions(workWith).includes("Unvetted"));
  assert.equal(gateSelected("Work With?", "Unvetted"), null, "nothing looks selected while the value is Unvetted");
  assert.equal(gateSelected("Work With?", "Yes"), "Yes");
  assert.equal(gateSelected("Rating", null), null);
  assert.deepEqual(gateOptions(schema.find((f) => f.name === "Familiarity")!), schema.find((f) => f.name === "Familiarity")!.options);
});

test("Approve says exactly why it is disabled, and an open Edit never blocks", async () => {
  const { blockerText } = await import("./review-approve");
  const missing = approveAttemptMissing();
  assert.equal(blockerText(missing.filter((f) => f.name === "Work With?"), {}), "Pick Work With? to approve");
  assert.equal(blockerText(missing.filter((f) => f.name === "Work With?"), { "Work With?": "Unvetted" }), "Pick Work With? to approve", "Unvetted is still a blocker, and now says so");
  assert.equal(blockerText(missing.filter((f) => ["Rating", "Familiarity"].includes(f.name)), {}), "Pick Rating and Familiarity to approve");
  assert.match(blockerText(missing, {}), /^Pick .+, .+ and .+ to approve$/);
  // All four set, while a multi-select editor is open and edited: nothing blocks.
  const values = { Rating: "5", Familiarity: "Know them well", "Worked Together": "Once", "Work With?": "Definitely", Capabilities: ["Type design", "Web design"] };
  assert.equal(blockerText(missing, values), "");
  assert.ok(gateComplete(missing, values), "Approve enables once every required field is set, whatever else is being edited");
});

function approveAttemptMissing() {
  const attempt = approveAttempt(schema, entryOf(page({ "Work With?": { type: "select", select: { name: "Unvetted" } } })));
  assert.ok(attempt.kind === "prompt");
  return attempt.kind === "prompt" ? attempt.missing : [];
}

test("None on a URL question records the answer None and leaves the field empty", () => {
  const entry = entryOf(page(full));
  const state = approvePrompt(emptyQueue, entry.id, { payload: {}, answers: [{ index: 1, question: "LinkedIn?", answer: "None" }], confirmations: [], know: "" });
  assert.deepEqual(state.answers[entry.id]["1"], { entryId: entry.id, questionIndex: 1, question: "LinkedIn?", answer: "None", at: state.answers[entry.id]["1"].at });
  assert.equal(state.answers[entry.id]["1"].fieldSet, undefined, "no value is set");
  assert.equal(state.edits[entry.id], undefined, "the field stays empty");
  assert.equal(state.decisions[entry.id].action, "approve");
});

test("None: pressing it answers None and empties the field; typing afterwards un-marks it; it is offered only for empty fields", async () => {
  const { canOfferNone, pressNone, typeAfterNone, noneFields } = await import("./review-approve");
  const field = "LinkedIn";
  const start = { values: { [field]: "https://linkedin.com/in/someone" } as Record<string, string | string[] | null>, none: [] as string[] };
  const pressed = pressNone(start, 1, field);
  assert.deepEqual(pressed.none, ["1:LinkedIn"]);
  assert.equal(pressed.values[field], "", "the field stays empty, as an explicit clear");
  assert.deepEqual(pressNone(pressed, 1, field).none, ["1:LinkedIn"], "pressing twice keeps it marked");
  const typed = typeAfterNone(pressed, 1, field, "https://linkedin.com/in/real");
  assert.deepEqual(typed.none, [], "typing un-marks None");
  assert.equal(typed.values[field], "https://linkedin.com/in/real");
  assert.deepEqual(typeAfterNone({ values: {}, none: ["1:LinkedIn", "2:LinkedIn"] }, 2, field, "x").none, ["1:LinkedIn"], "other questions keep their None");
  // review 3: None belongs to one link of a multi-link question, never to its sibling
  const both = pressNone({ values: {}, none: [] }, 0, "Instagram");
  assert.deepEqual(both.none, ["0:Instagram"]);
  assert.equal(noneFields(both.none, 0, ["Instagram", "LinkedIn"]).join(), "Instagram");
  assert.deepEqual(typeAfterNone(pressNone(both, 0, "LinkedIn"), 0, "Instagram", "x").none, ["0:LinkedIn"]);
  assert.equal(canOfferNone(null), true);
  assert.equal(canOfferNone(""), true);
  assert.equal(canOfferNone("https://example.com"), false, "None is hidden once the field has a value");
});

test("a question that asks a missing required field joins the Required group and is not counted as optional", async () => {
  const { splitQuestions } = await import("./review-approve");
  const attempt = approveAttempt(schema, entryOf(page({}, "1. Rating? 2. Capabilities: add Web design? 3. Where did you meet?")));
  assert.ok(attempt.kind === "prompt");
  if (attempt.kind === "prompt") {
    const { required, optional } = splitQuestions(attempt.questions, attempt.missing);
    assert.deepEqual(required.map((q) => q.text), ["Rating?"], "Rating is missing, so its question is required");
    assert.deepEqual(optional.map((q) => q.text), ["Capabilities: add Web design?", "Where did you meet?"]);
  }
  // Once Rating is set it is no longer missing, so the same question is just optional.
  const set = approveAttempt(schema, entryOf(page(full, "1. Rating?")));
  assert.ok(set.kind === "prompt" && splitQuestions(set.questions, set.missing).required.length === 0);
});

test("review 1: a link draft counts as an answer only when it would be saved", async () => {
  const { fieldHasValue } = await import("./review-approve");
  const url = { kind: "url" as const };
  assert.equal(fieldHasValue(url, "linkedin.com/in/alex"), true);
  assert.equal(fieldHasValue(url, "https://linkedin.com/in/alex"), true);
  assert.equal(fieldHasValue(url, "not a link"), false, "it would be dropped, so the question must stay open");
  assert.equal(fieldHasValue(url, ""), false);
  assert.equal(fieldHasValue({ kind: "multi" as const }, []), false);
  assert.equal(fieldHasValue({ kind: "multi" as const }, ["A"]), true);
  assert.equal(fieldHasValue({ kind: "select" as const }, "1"), true);
});
