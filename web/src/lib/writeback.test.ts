import assert from "node:assert/strict";
import test from "node:test";
import { toBundledEntry } from "./live/build-bundle";
import { chunkText, encodeRecord, parseLog } from "./live/decision-log";
import { createEligibilityChecker } from "./live/eligibility";
import { projectPage, readEligibility } from "./live/projection";
import { projectReviewEntry } from "./live/review";
import { buildEditSchema, editPayload, entryValue } from "./live/review-schema";
import { confirmSeen, pressNone } from "./review-approve";
import { applyDecision, applyUndo, londonDate, planDecision, type DecisionInput } from "./live/writeback";
import { applyEligibility } from "./live/service";
import { BOT, createFakeNotion, DECISION, FOREIGN, ID, makePage, SCHEMA, type PageOptions } from "./writeback-fake";

const JUDGMENT = { Rating: "5", Familiarity: "Met or spoken", "Worked Together": "Once", "Work With?": "Yes" };
/** What the card showed for each edited field: the default fake page, unless a test says otherwise. */
const shown = (names: string[], options: PageOptions = {}) => {
  const entry = projectReviewEntry(makePage(ID(1), options), { verdict: null, manifest: [] }).entry;
  return Object.fromEntries(names.map((name) => [name, entryValue(entry, name)]));
};
function input(over: Partial<DecisionInput> = {}, n = 1, d = 1): DecisionInput {
  const edits = over.edits ?? { ...JUDGMENT };
  return { decisionId: DECISION(d), entryId: ID(n), action: "approve", note: "", edits, base: shown(Object.keys(edits)), seenOpenQuestions: "", answers: [], confirmations: [], know: "", ...over };
}
const setup = (options: PageOptions = {}, n = 1) => {
  const fake = createFakeNotion([makePage(ID(n), options)]);
  return { fake, deps: fake.deps };
};
const status = (fake: ReturnType<typeof createFakeNotion>, n = 1) => (fake.page(ID(n)).properties["Entry Status"].select as { name: string }).name;
const plainOf = (fake: ReturnType<typeof createFakeNotion>, name: string, n = 1) =>
  ((fake.page(ID(n)).properties[name].rich_text as { plain_text: string }[]) ?? []).map((item) => item.plain_text).join("");
const selectOf = (fake: ReturnType<typeof createFakeNotion>, name: string, n = 1) => (fake.page(ID(n)).properties[name].select as { name: string } | null)?.name ?? null;
const logOf = (fake: ReturnType<typeof createFakeNotion>, n = 1) => parseLog(fake.comments(ID(n)), BOT);

test("approve writes the judgment fields, Verified and the London date, and logs one decision", async () => {
  const { fake, deps } = setup({ capabilities: ["Brand identity"] });
  const out = await applyDecision(deps, input(), "on");
  assert.equal(out.body.state, "saved");
  assert.equal(status(fake), "Verified");
  for (const [name, value] of Object.entries(JUDGMENT)) assert.equal(selectOf(fake, name), value);
  assert.equal((fake.page(ID(1)).properties["Status Last Verified"].date as { start: string }).start, "2026-12-01");
  assert.equal(fake.calls.filter((call) => call.verb === "patchPage").length, 1);
  assert.equal(fake.comments(ID(1)).length, 1);
  const record = logOf(fake).decisions.get(DECISION(1))!;
  assert.deepEqual(Object.keys(record.after).sort(), ["Entry Status", "Familiarity", "Rating", "Status Last Verified", "Work With?", "Worked Together"].sort());
  assert.equal(record.before["Entry Status"], "Needs Review");
  assert.deepEqual(deps.invalidated, [ID(1)]);
});

test("Status Last Verified uses the Europe/London date from the server clock, not UTC", () => {
  assert.equal(londonDate(new Date("2026-06-30T23:30:00Z")), "2026-07-01");
  assert.equal(londonDate(new Date("2026-12-01T23:30:00Z")), "2026-12-01");
});

test("unchanged fields are not written and unrelated properties never are", async () => {
  const { fake, deps } = setup({ rating: "4", familiarity: "Met or spoken", workedTogether: "Once", workWith: "Yes" });
  await applyDecision(deps, input({ edits: {} }), "on");
  const record = logOf(fake).decisions.get(DECISION(1))!;
  assert.deepEqual(Object.keys(record.after).sort(), ["Entry Status", "Status Last Verified"]);
  assert.equal(selectOf(fake, "Rating"), "4");
});

test("the Approve gate runs on the server: missing or Unvetted judgment fields write nothing", async () => {
  for (const edits of [{ Rating: "5" }, { ...JUDGMENT, "Work With?": "Unvetted" }, { Familiarity: "Met or spoken", "Worked Together": "Once", "Work With?": "Yes" }] as DecisionInput["edits"][]) {
    const { fake, deps } = setup();
    const out = await applyDecision(deps, input({ edits }), "on");
    assert.equal(out.http, 400);
    assert.equal(fake.writes().length, 0);
    assert.equal(status(fake), "Needs Review");
  }
});

test("invalid options, URLs, ratings and unknown or forbidden fields are refused, never passed through", async () => {
  const cases: Record<string, unknown>[] = [
    { ...JUDGMENT, Rating: "9" },
    { ...JUDGMENT, Rating: "5", "Work Status": "Wizard" },
    { ...JUDGMENT, LinkedIn: "javascript:alert(1)" },
    { ...JUDGMENT, Notes: "I wrote this" },
    { ...JUDGMENT, "Entry Status": "Verified" },
    { ...JUDGMENT, "Status Last Verified": "1999-01-01" },
    { ...JUDGMENT, "Day Rate": "1" },
    { ...JUDGMENT, Capabilities: ["Not a real tag"] },
  ];
  for (const edits of cases) {
    const { fake, deps } = setup();
    const out = await applyDecision(deps, input({ edits: edits as never }), "on");
    assert.equal(out.http, 400, JSON.stringify(edits));
    assert.equal(fake.writes().length, 0);
  }
});

test("only Needs Review entries can be decided", async () => {
  for (const state of ["Verified", "Revisit", "Rejected", "Enriching"]) {
    const { fake, deps } = setup({ status: state });
    const out = await applyDecision(deps, input(), "on");
    assert.equal(out.http, 409);
    assert.equal(fake.writes().length, 0);
  }
});

test("answered questions come out, the rest renumber, and a changed question list is a conflict", async () => {
  const questions = "1. Familiarity?\n2. Rating?\n3. Is she at Pentagram?";
  const { fake, deps } = setup({ openQuestions: questions });
  const answers = [
    { questionIndex: 2, question: "Is she at Pentagram?", answer: "Yes, since March" },
    { questionIndex: 0, question: "Familiarity?", answer: "Met or spoken", field: "Familiarity" },
  ];
  const out = await applyDecision(deps, input({ answers, seenOpenQuestions: questions }), "on");
  assert.equal(out.body.state, "saved");
  assert.equal(plainOf(fake, "Open Questions"), "1. Rating?");

  const stale = setup({ openQuestions: "1. Rating?\n2. Other?" });
  const conflict = await applyDecision(stale.deps, input({ answers: [{ questionIndex: 0, question: "Rating?", answer: "5" }], seenOpenQuestions: "1. Rating?" }), "on");
  assert.equal(conflict.http, 409);
  assert.equal(stale.fake.writes().length, 0);
  const wrongText = setup({ openQuestions: "1. Rating?" });
  assert.equal((await applyDecision(wrongText.deps, input({ answers: [{ questionIndex: 0, question: "Something else?", answer: "x" }], seenOpenQuestions: "1. Rating?" }), "on")).http, 409);
  assert.equal(wrongText.fake.writes().length, 0);
});

test("answering every question clears the property; long text is chunked under 2000 characters", async () => {
  const { fake, deps } = setup({ openQuestions: "1. Rating?" });
  await applyDecision(deps, input({ answers: [{ questionIndex: 0, question: "Rating?", answer: "5" }], seenOpenQuestions: "1. Rating?" }), "on");
  assert.equal(plainOf(fake, "Open Questions"), "");
  const long = "w".repeat(4500);
  const big = setup({ openQuestions: "1. Q?" });
  await applyDecision(big.deps, input({ action: "request-changes", note: long, seenOpenQuestions: "1. Q?", edits: {} }), "on");
  const items = big.fake.page(ID(1)).properties["Open Questions"].rich_text as { plain_text: string }[];
  assert.ok(items.length >= 3 && items.every((item) => item.plain_text.length <= 2000));
  assert.ok(plainOf(big.fake, "Open Questions").startsWith("Revisit (Jonathan, 2026-12-01): www"));
});

test("request changes writes his edits and the Revisit instruction, but never Verified or the date", async () => {
  const q = "1. Rating?\n2. Capabilities?";
  const { fake, deps } = setup({ openQuestions: q });
  const out = await applyDecision(deps, input({ action: "request-changes", note: "more interiors", edits: { "Work Status": "Employed" }, seenOpenQuestions: q }), "on");
  assert.equal(out.body.state, "saved");
  assert.equal(status(fake), "Revisit");
  assert.equal(selectOf(fake, "Work Status"), "Employed");
  assert.equal(plainOf(fake, "Open Questions"), "Revisit (Jonathan, 2026-12-01): more interiors\n1. Rating?\n2. Capabilities?");
  assert.equal((fake.page(ID(1)).properties["Status Last Verified"].date), null);
  const record = logOf(fake).decisions.get(DECISION(1))!;
  assert.ok(!("Status Last Verified" in record.after));
});

test("reject writes only the status, plus the reason when one is given, and ignores edits", async () => {
  const { fake, deps } = setup({ openQuestions: "1. Rating?" });
  await applyDecision(deps, input({ action: "reject", note: "not for us", edits: { Rating: "1" }, seenOpenQuestions: "1. Rating?" }), "on");
  assert.equal(status(fake), "Rejected");
  assert.equal(plainOf(fake, "Open Questions"), "Rejected (Jonathan, 2026-12-01): not for us");
  assert.equal(selectOf(fake, "Rating"), null);
  const bare = setup({ openQuestions: "1. Rating?" });
  await applyDecision(bare.deps, input({ action: "reject", edits: {} }), "on");
  assert.equal(plainOf(bare.fake, "Open Questions"), "1. Rating?");
  assert.deepEqual(Object.keys(logOf(bare.fake).decisions.get(DECISION(1))!.after), ["Entry Status"]);
});

test("a None answer keeps the link empty and is logged for agents", async () => {
  const q = "1. LinkedIn?";
  const { fake, deps } = setup({ openQuestions: q });
  await applyDecision(deps, input({ answers: [{ questionIndex: 0, question: "LinkedIn?", answer: "None", none: ["LinkedIn"] }], seenOpenQuestions: q }), "on");
  assert.equal(fake.page(ID(1)).properties.LinkedIn.url, null);
  const record = logOf(fake).decisions.get(DECISION(1))!;
  assert.deepEqual(record.none, ["LinkedIn"]);
  assert.equal(plainOf(fake, "Open Questions"), "");
});

test("confirmed fields are logged with the value he confirmed, without a write when unchanged", async () => {
  const { fake, deps } = setup({ capabilities: ["Brand identity"] });
  await applyDecision(deps, input({ confirmations: [{ field: "Capabilities", value: ["Brand identity"] }, { field: "Nope", value: null }] }), "on");
  const record = logOf(fake).decisions.get(DECISION(1))!;
  assert.deepEqual(record.confirmed, [{ field: "Capabilities", value: ["Brand identity"] }]);
  assert.ok(!("Capabilities" in record.after));
});

test("How do you know them: appended to Notes, signed and dated, existing text kept, written once per text", async () => {
  const { fake, deps } = setup({ notes: "My earlier note." });
  const know = "Met at Typo Berlin, she gave the closing talk.";
  await applyDecision(deps, input({ know }), "on");
  assert.equal(plainOf(fake, "Notes"), `My earlier note.\nJonathan 2026-12-01 (Blackbook): ${know}`);
  const out = await applyUndo(deps, { decisionId: DECISION(1), entryId: ID(1) });
  assert.equal(out.body.state, "saved");
  assert.equal(status(fake), "Needs Review");
  assert.ok(plainOf(fake, "Notes").includes(know), "undo never removes a Notes line");
  // approve again with the same text: no second line
  await applyDecision(deps, input({ know: `  ${know.toUpperCase()}  ` }, 1, 2), "on");
  assert.equal(plainOf(fake, "Notes").split("Jonathan 2026-12-01").length, 2);
  assert.equal(status(fake), "Verified");
});

test("the Notes append resends existing rich text untouched and never composes its own text", async () => {
  const fake = createFakeNotion([makePage(ID(1), { notes: "x" })]);
  const page = fake.page(ID(1));
  page.properties.Notes = { type: "rich_text", rich_text: [{ type: "text", text: { content: "bold bit", link: null }, annotations: { bold: true }, plain_text: "bold bit", href: null }] } as never;
  const seeded = createFakeNotion([page]);
  await applyDecision(seeded.deps, input({ know: "Friend of a friend." }), "on");
  const items = seeded.page(ID(1)).properties.Notes.rich_text as { plain_text: string; annotations?: { bold?: boolean } }[];
  assert.equal(items[0].plain_text, "bold bit");
  assert.equal(items[0].annotations?.bold, true);
  assert.equal(items.length, 2);
  // an approval without know text never touches Notes
  const quiet = setup({ notes: "Mine." });
  await applyDecision(quiet.deps, input(), "on");
  assert.equal(plainOf(quiet.fake, "Notes"), "Mine.");
});

test("a double tap with the same decision id writes once", async () => {
  const { fake, deps } = setup();
  const [a, b] = await Promise.all([applyDecision(deps, input(), "on"), applyDecision(deps, input(), "on")]);
  assert.equal(a.body.state, "saved");
  assert.equal(b.body.state, "saved");
  assert.equal(fake.calls.filter((call) => call.verb === "patchPage").length, 1);
  assert.equal(fake.comments(ID(1)).length, 1);
  const again = await applyDecision(deps, input(), "on");
  assert.equal(again.body.state, "saved");
  assert.equal(fake.calls.filter((call) => call.verb === "patchPage").length, 1);
});

test("a timeout after the write lands is confirmed by reading back, not retried", async () => {
  const { fake, deps } = setup();
  fake.fail({ verb: "patchPage", applyAnyway: true });
  const out = await applyDecision(deps, input(), "on");
  assert.equal(out.body.state, "saved");
  assert.equal(fake.calls.filter((call) => call.verb === "patchPage").length, 1);
});

test("a failed write is pending, and the retry with the same id completes it once", async () => {
  const { fake, deps } = setup({ notes: "" });
  fake.fail({ verb: "patchPage", status: 503 });
  const first = await applyDecision(deps, input({ know: "Old colleague." }), "on");
  assert.equal(first.body.state, "pending");
  assert.equal(status(fake), "Needs Review");
  assert.equal(fake.comments(ID(1)).length, 1);
  const second = await applyDecision(deps, input({ know: "Old colleague." }), "on");
  assert.equal(second.body.state, "saved");
  assert.equal(status(fake), "Verified");
  assert.equal(fake.comments(ID(1)).length, 1, "the log entry is not duplicated");
  assert.equal(plainOf(fake, "Notes").split("Old colleague.").length, 2);
});

test("a definitive Notion refusal is failed, and a log failure writes nothing", async () => {
  const { fake, deps } = setup();
  fake.fail({ verb: "patchPage", status: 400 });
  assert.equal((await applyDecision(deps, input(), "on")).body.state, "failed");
  const noLog = setup();
  noLog.fake.fail({ verb: "createComment", status: 500 });
  const out = await applyDecision(noLog.deps, input(), "on");
  assert.equal(out.body.state, "pending");
  assert.equal(noLog.fake.calls.filter((call) => call.verb === "patchPage").length, 0);
});

test("a read-back that fails or does not match is pending, never saved", async () => {
  const gate = createFakeNotion([makePage(ID(1))]);
  let reads = 0;
  const original = gate.deps.notion.getPage;
  gate.deps.notion.getPage = async (id) => {
    reads++;
    if (reads > 1) throw Object.assign(new Error("down"), { status: 500 });
    return original(id);
  };
  assert.equal((await applyDecision(gate.deps, input(), "on")).body.state, "pending");
  const lossy = createFakeNotion([makePage(ID(1))]);
  lossy.deps.notion.patchPage = async () => ({}); // accepted but dropped
  assert.equal((await applyDecision(lossy.deps, input(), "on")).body.state, "pending");
});

test("a field changed in Notion after the decision's plan is not clobbered; unrelated fields are never written", async () => {
  const { fake, deps } = setup();
  fake.edit(ID(1), "Work Status", { type: "select", select: { name: "Employed" } });
  await applyDecision(deps, input(), "on");
  assert.equal(selectOf(fake, "Work Status"), "Employed");
});

test("forged or foreign comments are ignored", async () => {
  const { fake, deps } = setup();
  const forged = JSON.stringify({ v: 1, kind: "decision", decisionId: DECISION(1), entryId: ID(1), action: "approve", at: "x", date: "2026-12-01", before: {}, after: { "Entry Status": "Verified" }, notesAppend: null, knowHash: null, answers: [], none: [], confirmed: [] });
  fake.forge(ID(1), `BBWB1 ${forged}`);
  const out = await applyDecision(deps, input(), "on");
  assert.equal(out.body.state, "saved");
  assert.equal(selectOf(fake, "Rating"), "5", "the real decision ran; the forged record was not trusted");
  fake.forge(ID(1), `BBWB1 ${JSON.stringify({ v: 1, kind: "undo", decisionId: DECISION(1), entryId: ID(1), at: "x" })}`, FOREIGN);
  assert.equal(parseLog(fake.comments(ID(1)), BOT).undone.size, 0);
});

test("undo restores every value, the status and the date; it is idempotent; it refuses when Notion changed", async () => {
  const rated3 = shown(Object.keys(JUDGMENT), { rating: "3" });
  const { fake, deps } = setup({ openQuestions: "1. Rating?\n2. Other?", rating: "3" });
  await applyDecision(deps, input({ answers: [{ questionIndex: 0, question: "Rating?", answer: "5" }], seenOpenQuestions: "1. Rating?\n2. Other?", base: rated3 }), "on");
  assert.equal(plainOf(fake, "Open Questions"), "1. Other?");
  const undo = await applyUndo(deps, { decisionId: DECISION(1), entryId: ID(1) });
  assert.equal(undo.body.state, "saved");
  assert.equal(status(fake), "Needs Review");
  assert.equal(selectOf(fake, "Rating"), "3");
  assert.equal(selectOf(fake, "Familiarity"), "Don't know them");
  assert.equal(plainOf(fake, "Open Questions"), "1. Rating?\n2. Other?");
  assert.equal(fake.page(ID(1)).properties["Status Last Verified"].date, null);
  const patches = fake.calls.filter((call) => call.verb === "patchPage").length;
  assert.equal((await applyUndo(deps, { decisionId: DECISION(1), entryId: ID(1) })).body.state, "saved");
  assert.equal(fake.calls.filter((call) => call.verb === "patchPage").length, patches);
  // a retry of the undone decision does not resurrect it
  assert.equal((await applyDecision(deps, input({ answers: [{ questionIndex: 0, question: "Rating?", answer: "5" }], seenOpenQuestions: "1. Rating?\n2. Other?", base: rated3 }), "on")).http, 409);

  const changed = setup();
  await applyDecision(changed.deps, input(), "on");
  changed.fake.edit(ID(1), "Rating", { type: "select", select: { name: "4" } });
  const refused = await applyUndo(changed.deps, { decisionId: DECISION(1), entryId: ID(1) });
  assert.equal(refused.http, 409);
  assert.equal(selectOf(changed.fake, "Rating"), "4");
  assert.equal((await applyUndo(changed.deps, { decisionId: DECISION(9), entryId: ID(1) })).http, 409);
});

test("an undo whose write landed but whose log failed completes on retry", async () => {
  const { fake, deps } = setup();
  await applyDecision(deps, input(), "on");
  fake.fail({ verb: "createComment", status: 500 });
  assert.equal((await applyUndo(deps, { decisionId: DECISION(1), entryId: ID(1) })).body.state, "pending");
  assert.equal(status(fake), "Needs Review");
  assert.equal((await applyUndo(deps, { decisionId: DECISION(1), entryId: ID(1) })).body.state, "saved");
  assert.equal(logOf(fake).undone.has(DECISION(1)), true);
});

test("dry mode plans the diff and calls no write verb", async () => {
  const { fake, deps } = setup({ openQuestions: "1. LinkedIn?", notes: "PRIVATE NOTE" });
  const out = await applyDecision(deps, input({ know: "Met her once.", answers: [{ questionIndex: 0, question: "LinkedIn?", answer: "None" }], seenOpenQuestions: "1. LinkedIn?" }), "dry");
  assert.equal(out.body.state, "dry");
  assert.equal(fake.writes().length, 0);
  assert.deepEqual(fake.calls.map((call) => call.verb).sort(), ["getPage"]);
  const text = JSON.stringify(out.body);
  assert.ok(!text.includes("PRIVATE NOTE") && !text.includes("Met her once") && !text.includes("private@example.com"));
  assert.ok(text.includes("Notes +1 line"));
});

test("responses never carry Notes, before-values, Day Rate or Email", async () => {
  const { deps } = setup({ notes: "PRIVATE NOTE day rate 900", openQuestions: "1. Rating?" });
  for (const out of [
    await applyDecision(deps, input({ answers: [{ questionIndex: 0, question: "Rating?", answer: "5" }], seenOpenQuestions: "1. Rating?", know: "Secret relationship" }), "on"),
    await applyUndo(deps, { decisionId: DECISION(1), entryId: ID(1) }),
  ]) {
    const text = JSON.stringify(out.body);
    for (const leak of ["PRIVATE NOTE", "Secret relationship", "private@example.com", "day rate", "Rating?", "Needs Review"]) assert.ok(!text.includes(leak), `${leak} leaked`);
    assert.deepEqual(Object.keys(out.body).sort(), ["decisionId", "pageEdited", "savedAtMs", "state", "wrote"]);
  }
});

test("planDecision is pure: no Notion access, and the same input plans the same record", () => {
  const page = makePage(ID(1));
  const ctx = { now: new Date("2026-12-01T10:00:00Z"), knowAlreadyWritten: () => false };
  const a = planDecision(SCHEMA, page, input(), ctx);
  const b = planDecision(SCHEMA, page, input(), ctx);
  assert.deepEqual(a, b);
});

// ---- eligibility: the hard rule survives decisions, downgrades and undo ----

const eligibleIds = async (fake: ReturnType<typeof createFakeNotion>) => [...(await createEligibilityChecker(async () => fake.pages(), () => 0, 0, 0)()).ids];

test("eligibility: only Verified with Rating 4 or 5 is eligible, after every kind of decision and after undo", async () => {
  const fake = createFakeNotion([1, 2, 3, 4, 5, 6].map((n) => makePage(ID(n))));
  const d = fake.deps;
  await applyDecision(d, input({ edits: { ...JUDGMENT, Rating: "5" } }, 1, 1), "on"); // eligible
  await applyDecision(d, input({ edits: { ...JUDGMENT, Rating: "4" } }, 2, 2), "on"); // eligible
  await applyDecision(d, input({ edits: { ...JUDGMENT, Rating: "3" } }, 3, 3), "on"); // verified but not rated high enough
  await applyDecision(d, input({ action: "request-changes", note: "x", edits: { Rating: "5" } }, 4, 4), "on"); // revisit, rated 5
  await applyDecision(d, input({ action: "reject", edits: {} }, 5, 5), "on");
  // 6 stays in Needs Review with a high rating on the page
  assert.deepEqual((await eligibleIds(fake)).sort(), [ID(1), ID(2)]);
  for (const n of [3, 4, 5, 6]) assert.equal(readEligibility(fake.pages().find((page) => page.id === ID(n))!).eligible, false);

  await applyUndo(d, { decisionId: DECISION(1), entryId: ID(1) });
  assert.deepEqual(await eligibleIds(fake), [ID(2)]);
  // downgraded in Notion afterwards
  fake.edit(ID(2), "Rating", { type: "select", select: { name: "2" } });
  assert.deepEqual(await eligibleIds(fake), []);
});

test("eligibility: an undone or downgraded entry drops out of search results even if the index still holds it", async () => {
  const fake = createFakeNotion([makePage(ID(1)), makePage(ID(2))]);
  await applyDecision(fake.deps, input({}, 1, 1), "on");
  await applyDecision(fake.deps, input({}, 2, 2), "on");
  const indexed = fake.pages().map((page) => toBundledEntry(projectPage(page, []), []));
  const ids = async () => (await createEligibilityChecker(async () => fake.pages(), () => 0, 0, 0)());
  assert.equal(applyEligibility(indexed, await ids()).length, 2);
  await applyUndo(fake.deps, { decisionId: DECISION(1), entryId: ID(1) });
  fake.edit(ID(2), "Rating", { type: "select", select: { name: "3" } });
  assert.equal(applyEligibility(indexed, await ids()).length, 0);
});

// ---- QA round: Notes race, log privacy, surrogate pairs ----

const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

test("Notes changed between the plan and the PATCH: 409 and nothing is written", async () => {
  const { fake, deps } = setup({ notes: "Original." });
  let reads = 0;
  const real = deps.notion.getPage;
  deps.notion.getPage = async (id) => {
    reads++;
    if (reads === 2) fake.edit(ID(1), "Notes", { type: "rich_text", rich_text: [{ type: "text", text: { content: "Edited meanwhile" }, plain_text: "Edited meanwhile" }] });
    return real(id);
  };
  const out = await applyDecision(deps, input({ know: "Met her." }), "on");
  assert.equal(out.http, 409);
  assert.equal(fake.calls.filter((call) => call.verb === "patchPage").length, 0);
  assert.equal(plainOf(fake, "Notes"), "Edited meanwhile");
  assert.equal(status(fake), "Needs Review");
});

test("the read-back requires the prior Notes text to be an exact prefix of what is there now", async () => {
  for (const rewrite of [(line: string) => `REWRITTEN ${line}`, () => "nothing at all", (line: string) => `Orig${line}`]) {
    const { fake, deps } = setup({ notes: "Original." });
    const patch = deps.notion.patchPage;
    deps.notion.patchPage = async (id, properties) => {
      await patch(id, properties);
      const line = plainOf(fake, "Notes").split("\n").pop()!;
      fake.edit(ID(1), "Notes", { type: "rich_text", rich_text: [{ type: "text", text: { content: rewrite(line) }, plain_text: rewrite(line) }] });
      return {};
    };
    assert.equal((await applyDecision(deps, input({ know: "Met her." }), "on")).body.state, "pending");
  }
  const good = setup({ notes: "Original." });
  assert.equal((await applyDecision(good.deps, input({ know: "Met her." }), "on")).body.state, "saved");
});

test("a retry whose text changed cannot append a different line than the one logged", async () => {
  const { fake, deps } = setup({ notes: "" });
  fake.fail({ verb: "patchPage", status: 503 });
  assert.equal((await applyDecision(deps, input({ know: "Old colleague." }), "on")).body.state, "pending");
  const out = await applyDecision(deps, input({ know: "Somebody else entirely." }), "on");
  assert.equal(out.http, 409);
  assert.equal(plainOf(fake, "Notes"), "");
});

test("the decision log never holds the signed Notes line or his know text, only hashes and the date", async () => {
  const { fake, deps } = setup({ notes: "Private prior note." });
  const know = "Secret relationship detail.";
  await applyDecision(deps, input({ know }), "on");
  const raw = fake.comments(ID(1)).map((c) => c.rich_text.map((item) => item.plain_text).join("")).join("");
  for (const leak of [know, "Secret relationship", "Private prior note", "Jonathan 2026-12-01 (Blackbook)", "private@example.com", "Day Rate"]) assert.ok(!raw.includes(leak), `${leak} is in the log`);
  const record = logOf(fake).decisions.get(DECISION(1))!;
  assert.equal(record.notesAppend?.date, "2026-12-01");
  assert.match(record.notesAppend!.hash, /^[0-9a-f]{16}$/);
  assert.match(record.notesAppend!.before.hash, /^[0-9a-f]{16}$/);
  assert.ok(!("Notes" in record.after) && !("Notes" in record.before));
});

test("chunking never splits a surrogate pair: an emoji at index 1899 stays whole", () => {
  const text = "a".repeat(1899) + "😀" + "b".repeat(50);
  const pieces = chunkText(text);
  assert.ok(pieces.length >= 2 && pieces.every((piece) => piece.length <= 1900 && !loneSurrogate.test(piece)));
  assert.equal(pieces.join(""), text);
  assert.deepEqual(chunkText(""), []);
});

test("an emoji at the chunk edge survives the decision log and Open Questions round trips", async () => {
  const note = "a".repeat(1899 - "Revisit (Jonathan, 2026-12-01): ".length) + "😀" + "b".repeat(10);
  const { fake, deps } = setup({ openQuestions: "1. Q?" });
  await applyDecision(deps, input({ action: "request-changes", note, seenOpenQuestions: "1. Q?", edits: {} }), "on");
  const items = fake.page(ID(1)).properties["Open Questions"].rich_text as { plain_text: string }[];
  assert.ok(items.every((item) => !loneSurrogate.test(item.plain_text)));
  assert.ok(plainOf(fake, "Open Questions").includes(`${"a".repeat(10)}`) && plainOf(fake, "Open Questions").includes("😀"));
  for (const comment of fake.comments(ID(1))) for (const item of comment.rich_text) assert.ok(!loneSurrogate.test(item.plain_text ?? ""));
  const record = logOf(fake).decisions.get(DECISION(1))!;
  assert.ok(String(record.after["Open Questions"]).includes("😀"));
  const edge = encodeRecord({ v: 1, kind: "undo", decisionId: "x".repeat(1880) + "😀😀", entryId: "e", at: "t" });
  assert.ok(edge.every((item) => !loneSurrogate.test(item.text.content) && item.text.content.length <= 1900));
});

// ---- Devin review findings on PR 14 ----

const patchOf = (fake: ReturnType<typeof createFakeNotion>) => fake.writes().length;

test("review 2: Looks right confirms the value he saw, not whatever the page holds now", async () => {
  const { fake, deps } = setup({ capabilities: ["Web design"] });
  // an agent changed the flagged field after the card loaded
  fake.edit(ID(1), "Capabilities", { type: "multi_select", multi_select: [{ name: "Brand identity" }] });
  const out = await applyDecision(deps, input({ confirmations: [{ field: "Capabilities", value: ["Web design"] }] }), "on");
  assert.equal(out.http, 409);
  assert.equal(patchOf(fake), 0);
  assert.equal(status(fake), "Needs Review");
  assert.equal(fake.comments(ID(1)).length, 0, "nothing logged, so nothing is locked");
  // the value he saw is still the live value: confirmed as before
  const ok = setup({ capabilities: ["Web design"] });
  await applyDecision(ok.deps, input({ confirmations: [{ field: "Capabilities", value: ["Web design"] }] }), "on");
  assert.deepEqual(logOf(ok.fake).decisions.get(DECISION(1))!.confirmed, [{ field: "Capabilities", value: ["Web design"] }]);
});

test("review 2: confirming an edit made in the prompt checks the submitted replacement", async () => {
  const { fake, deps } = setup({ capabilities: ["Brand identity"] });
  const edits = { ...JUDGMENT, Capabilities: ["Web design"] };
  const out = await applyDecision(deps, input({ edits, confirmations: [{ field: "Capabilities", value: ["Typography"] }] }), "on");
  assert.equal(out.http, 409);
  assert.equal(patchOf(fake), 0);
  const ok = await applyDecision(setup({ capabilities: ["Brand identity"] }).deps, input({ edits, confirmations: [{ field: "Capabilities", value: ["Web design"] }] }), "on");
  assert.equal(ok.body.state, "saved");
});

test("review 3: None is per question AND field, so one None never locks the other empty link", async () => {
  const q = "1. Instagram and LinkedIn links?";
  const answer = { questionIndex: 0, question: "Instagram and LinkedIn links?", answer: "Instagram: None" };
  const { fake, deps } = setup({ openQuestions: q });
  const out = await applyDecision(deps, input({ answers: [{ ...answer, none: ["Instagram"] }], seenOpenQuestions: q }), "on");
  assert.equal(out.body.state, "saved");
  assert.deepEqual(logOf(fake).decisions.get(DECISION(1))!.none, ["Instagram"]);
  // a bare "None" text with no field list marks nothing absent
  const bare = setup({ openQuestions: q });
  await applyDecision(bare.deps, input({ answers: [{ ...answer, answer: "None" }], seenOpenQuestions: q }), "on");
  assert.deepEqual(logOf(bare.fake).decisions.get(DECISION(1))!.none, []);
  // a field the question does not name, a non-link field, or a link that has a value is refused
  for (const none of [["Website"], ["Rating"], ["Nope"]]) {
    const refused = setup({ openQuestions: q });
    const result = await applyDecision(refused.deps, input({ answers: [{ ...answer, none }], seenOpenQuestions: q }), "on");
    assert.equal(result.http, 400, none.join());
    assert.equal(refused.fake.writes().length, 0);
  }
  const filled = setup({ openQuestions: q, linkedin: "https://linkedin.com/in/x" });
  filled.fake.edit(ID(1), "Instagram", { type: "url", url: "https://instagram.com/x" });
  assert.equal((await applyDecision(filled.deps, input({ answers: [{ ...answer, none: ["Instagram"] }], seenOpenQuestions: q }), "on")).http, 409);
});

test("review 4: a shorter correction the same day is appended, not skipped as a substring of the undone line", async () => {
  const { fake, deps } = setup({ notes: "Mine." });
  await applyDecision(deps, input({ know: "Met Samantha" }), "on");
  assert.equal((await applyUndo(deps, { decisionId: DECISION(1), entryId: ID(1) })).body.state, "saved");
  const out = await applyDecision(deps, input({ know: "Met Sam" }, 1, 2), "on");
  assert.equal(out.body.state, "saved");
  assert.equal(status(fake), "Verified");
  assert.equal(plainOf(fake, "Notes"), "Mine.\nJonathan 2026-12-01 (Blackbook): Met Samantha\nJonathan 2026-12-01 (Blackbook): Met Sam");
  // and a retry of that second decision confirms instead of conflicting
  assert.equal((await applyDecision(deps, input({ know: "Met Sam" }, 1, 2), "on")).body.state, "saved");
});

test("review 5: an edit based on a stale card is a conflict, never an overwrite of what changed in Notion", async () => {
  const { fake, deps } = setup({ capabilities: ["Brand identity"] });
  // the card loaded with [Brand identity]; someone then added Typography in Notion
  fake.edit(ID(1), "Capabilities", { type: "multi_select", multi_select: [{ name: "Brand identity" }, { name: "Typography" }] });
  const edits = { ...JUDGMENT, Capabilities: ["Brand identity", "Web design"] };
  const out = await applyDecision(deps, input({ edits, base: { ...shown(Object.keys(edits)), Capabilities: ["Brand identity"] } }), "on");
  assert.equal(out.http, 409);
  assert.equal(patchOf(fake), 0);
  assert.equal(fake.comments(ID(1)).length, 0);
  assert.deepEqual((fake.page(ID(1)).properties.Capabilities.multi_select as { name: string }[]).map((item) => item.name), ["Brand identity", "Typography"]);
  // a request that names no baseline for an edited field is refused
  const missing = await applyDecision(setup().deps, input({ base: {} }), "on");
  assert.equal(missing.http, 400);
});

test("review 5: a retry of a logged write whose fields changed in Notion meanwhile does not reapply it", async () => {
  const { fake, deps } = setup();
  fake.fail({ verb: "patchPage", status: 500 });
  assert.equal((await applyDecision(deps, input(), "on")).body.state, "pending");
  fake.edit(ID(1), "Rating", { type: "select", select: { name: "3" } });
  const retry = await applyDecision(deps, input(), "on");
  assert.equal(retry.http, 409);
  assert.equal(selectOf(fake, "Rating"), "3");
  assert.equal(status(fake), "Needs Review");
});

// ---- Devin review, second round ----

test("review A: retrying a logged-but-unapplied URL edit works when Notion holds a bare origin", async () => {
  const { fake, deps } = setup();
  fake.edit(ID(1), "Website", { type: "url", url: "https://old.example" });
  const shownBase = shown(Object.keys(JUDGMENT));
  const retryInput = () => input({ edits: { ...JUDGMENT, Website: "https://new.example" }, base: { ...shownBase, Website: "https://old.example" } });
  fake.fail({ verb: "patchPage", status: 500 });
  assert.equal((await applyDecision(deps, retryInput(), "on")).body.state, "pending");
  const retry = await applyDecision(deps, retryInput(), "on");
  assert.equal(retry.body.state, "saved");
  assert.equal(fake.page(ID(1)).properties.Website.url, "https://new.example");
  // Undo restores what Notion really held, not the projected spelling
  await applyUndo(deps, { decisionId: DECISION(1), entryId: ID(1) });
  assert.equal(fake.page(ID(1)).properties.Website.url, "https://old.example");
});

test("review B: confirming a link he corrected sends the same normalised value the edit saves", async () => {
  const fields = buildEditSchema(SCHEMA.properties);
  const original = projectReviewEntry(makePage(ID(1)), { verdict: null, manifest: [] }).entry;
  const gate = { ...JUDGMENT, Website: "alex.design" };
  const seen = confirmSeen(fields, original, gate, "Website");
  assert.equal(seen, "https://alex.design");
  const out = await applyDecision(setup().deps, input({ edits: editPayload(fields, original, gate), confirmations: [{ field: "Website", value: seen as string }] }), "on");
  assert.equal(out.body.state, "saved");
  // a draft the payload drops is not confirmed at all, and an untouched field keeps the value he saw
  assert.equal(confirmSeen(fields, original, { Website: "not a link" }, "Website"), undefined);
  assert.equal(confirmSeen(fields, original, {}, "Website"), "https://example.com/");
});

test("review C: a None on one link of an unfinished two-link question is recorded, and the question stays open", async () => {
  const q = "1. Instagram and LinkedIn links?";
  const partial = { questionIndex: 0, question: "Instagram and LinkedIn links?", answer: "None (partial)", none: ["Instagram"], partial: true };
  const { fake, deps } = setup({ openQuestions: q });
  const out = await applyDecision(deps, input({ answers: [partial], seenOpenQuestions: q }), "on");
  assert.equal(out.body.state, "saved");
  const record = logOf(fake).decisions.get(DECISION(1))!;
  assert.deepEqual(record.none, ["Instagram"]);
  assert.equal(plainOf(fake, "Open Questions"), q, "the question is not cleared");
  assert.deepEqual(record.answers, [], "a partial answer is not logged as an answer");
  // still validated against the live question list
  const stale = setup({ openQuestions: "1. Something else?" });
  assert.equal((await applyDecision(stale.deps, input({ answers: [partial], seenOpenQuestions: "1. Something else?" }), "on")).http, 409);
});

// ---- Devin review, third round: one raw URL spelling end to end ----

test("raw URLs: the card carries exactly the stored string, with no trailing slash added", () => {
  for (const stored of ["https://alex.design", "https://Alex.Design/Work", "alex.design", "http://x.example/?a=1"]) {
    const page = makePage(ID(1));
    page.properties.Website = { type: "url", url: stored } as never;
    const entry = projectReviewEntry(page, { verdict: null, manifest: [] }).entry;
    assert.equal(entry.website, stored);
    assert.equal(entryValue(entry, "Website"), stored);
  }
});

test("review 4748140852: a retyped link equivalent to the stored one needs no patch, and the confirmation logs the stored string", async () => {
  const { fake, deps } = setup();
  fake.edit(ID(1), "Website", { type: "url", url: "https://alex.design" });
  const fields = buildEditSchema(SCHEMA.properties);
  const original = projectReviewEntry(fake.page(ID(1)), { verdict: null, manifest: [] }).entry;
  const gate = { ...JUDGMENT, Website: "alex.design/" };
  const edits = editPayload(fields, original, gate);
  assert.ok(!("Website" in edits), "same link, no edit");
  const seen = confirmSeen(fields, original, gate, "Website");
  assert.equal(seen, "https://alex.design");
  const out = await applyDecision(deps, input({ edits, base: shown(Object.keys(edits)), confirmations: [{ field: "Website", value: seen as string }] }), "on");
  assert.equal(out.body.state, "saved");
  assert.equal(fake.page(ID(1)).properties.Website.url, "https://alex.design");
  assert.deepEqual(logOf(fake).decisions.get(DECISION(1))!.confirmed, [{ field: "Website", value: "https://alex.design" }]);
});

test("review 4748140671: clearing a prefilled link and pressing None sends the clear, records the None and leaves the question open", async () => {
  const q = "1. Website and Instagram links?";
  const { fake, deps } = setup({ openQuestions: q });
  fake.edit(ID(1), "Website", { type: "url", url: "https://dead.example" });
  const fields = buildEditSchema(SCHEMA.properties);
  const original = projectReviewEntry(fake.page(ID(1)), { verdict: null, manifest: [] }).entry;
  const pressed = pressNone({ values: {}, none: [] }, 0, "Website");
  assert.deepEqual(pressed.none, ["0:Website"]);
  assert.equal(pressed.values.Website, "", "an explicit empty draft survives, so the clear is not lost");
  const edits = editPayload(fields, original, { ...JUDGMENT, ...pressed.values });
  assert.equal(edits.Website, null);
  const partial = { questionIndex: 0, question: "Website and Instagram links?", answer: "None (partial)", none: ["Website"], partial: true };
  const out = await applyDecision(deps, input({ edits, base: { ...shown(Object.keys(JUDGMENT)), Website: "https://dead.example" }, answers: [partial], seenOpenQuestions: q }), "on");
  assert.equal(out.body.state, "saved");
  assert.equal(fake.page(ID(1)).properties.Website.url, null);
  assert.equal(fake.page(ID(1)).properties.Instagram.url, null, "the untouched link is untouched");
  assert.deepEqual(logOf(fake).decisions.get(DECISION(1))!.none, ["Website"]);
  assert.equal(plainOf(fake, "Open Questions"), q);
});

test("urlEquivalent: scheme and host ignore case, a bare origin may have a trailing slash, nothing else is loosened", async () => {
  const { urlEquivalent } = await import("./live/review-schema");
  assert.equal(urlEquivalent("https://alex.design", "https://alex.design/"), true);
  assert.equal(urlEquivalent("HTTPS://Alex.Design", "https://alex.design"), true);
  assert.equal(urlEquivalent("https://alex.design/work", "https://alex.design/work/"), false);
  assert.equal(urlEquivalent("https://alex.design/Work", "https://alex.design/work"), false);
  assert.equal(urlEquivalent("https://alex.design", "http://alex.design"), false);
  assert.equal(urlEquivalent("https://alex.design?a=1", "https://alex.design/?a=1"), false);
  assert.equal(urlEquivalent(null, ""), true);
  assert.equal(urlEquivalent("https://a.com", null), false);
});

// ---- Devin review, fourth round: the data value is always the stored string ----

test("review 4748187167: Undo after replacing a stored odd URL restores it exactly", async () => {
  for (const stored of ["portfolio.example:8443", "weird scheme:thing", "javascript:alert(1)"]) {
    const { fake, deps } = setup();
    fake.edit(ID(1), "Website", { type: "url", url: stored });
    const original = projectReviewEntry(fake.page(ID(1)), { verdict: null, manifest: [] }).entry;
    assert.equal(original.website, stored, "the card carries it, never null");
    const edits = { ...JUDGMENT, Website: "https://new.example" };
    const out = await applyDecision(deps, input({ edits, base: { ...shown(Object.keys(JUDGMENT)), Website: original.website } }), "on");
    assert.equal(out.body.state, "saved", stored);
    assert.equal(logOf(fake).decisions.get(DECISION(1))!.before.Website, stored);
    assert.equal((await applyUndo(deps, { decisionId: DECISION(1), entryId: ID(1) })).body.state, "saved");
    assert.equal(fake.page(ID(1)).properties.Website.url, stored, `Undo restored ${stored}`);
  }
});

test("review 4748187330: pasting the https form of a stored bare domain sends no edit", () => {
  const fields = buildEditSchema(SCHEMA.properties);
  const page = makePage(ID(1));
  page.properties.Website = { type: "url", url: "brycecarson.com" } as never;
  const original = projectReviewEntry(page, { verdict: null, manifest: [] }).entry;
  assert.equal(original.website, "brycecarson.com", "baselines and logs keep the stored string");
  for (const typed of ["https://brycecarson.com", "brycecarson.com", "https://BryceCarson.com/"]) assert.deepEqual(editPayload(fields, original, { Website: typed }), {}, typed);
  assert.deepEqual(editPayload(fields, original, { Website: "https://brycecarson.com/work" }), { Website: "https://brycecarson.com/work" });
});

test("a javascript: URL stored in Notion is never rendered as an href", async () => {
  const { linkHref } = await import("./live/review-schema");
  for (const stored of ["javascript:alert(1)", "data:text/html,x", "vbscript:x", "weird scheme:thing", "file:///etc/passwd"]) assert.equal(linkHref(stored), null, stored);
  assert.equal(linkHref("portfolio.example:8443"), "https://portfolio.example:8443/");
  assert.equal(linkHref("brycecarson.com"), "https://brycecarson.com/");
  assert.equal(linkHref("https://a.example/x"), "https://a.example/x");
});

test("review 4748216945: blanking an invalid stored link is an edit, so the clear is saved", () => {
  const fields = buildEditSchema(SCHEMA.properties);
  for (const stored of ["javascript:alert(1)", "weird scheme:thing", "nonsense"]) {
    const page = makePage(ID(1));
    page.properties.Website = { type: "url", url: stored } as never;
    const original = projectReviewEntry(page, { verdict: null, manifest: [] }).entry;
    assert.deepEqual(editPayload(fields, original, { Website: "" }), { Website: null }, stored);
  }
  const empty = projectReviewEntry(makePage(ID(1)), { verdict: null, manifest: [] }).entry;
  assert.deepEqual(editPayload(fields, { ...empty, instagram: null }, { Instagram: "" }), {}, "clearing an empty field is still a no-op");
});

test("review 4748217063: linkHref returns the absolute canonical href, so a one-slash link cannot resolve against the page", async () => {
  const { linkHref } = await import("./live/review-schema");
  assert.equal(linkHref("https:/portfolio.example/work"), "https://portfolio.example/work");
  assert.equal(linkHref("brycecarson.com"), "https://brycecarson.com/");
  assert.equal(linkHref("javascript:alert(1)"), null);
});

// Devin 4753198272: the saved answer carries the server marker the browser needs to tell a new review cycle from a stale snapshot.
test("a saved decision returns the page's read-back last_edited_time and the server clock after it", async () => {
  const { fake, deps } = setup();
  const out = await applyDecision(deps, input(), "on");
  assert.equal(out.body.state, "saved");
  if (out.body.state !== "saved") return;
  assert.equal(out.body.pageEdited, fake.page(ID(1)).last_edited_time);
  assert.equal(out.body.savedAtMs, deps.now().getTime());
  // a retry of the same decision answers saved with the same kind of marker
  const again = await applyDecision(deps, input(), "on");
  assert.equal(again.body.state, "saved");
  if (again.body.state === "saved") assert.equal(again.body.pageEdited, fake.page(ID(1)).last_edited_time);
});
