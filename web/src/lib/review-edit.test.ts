import assert from "node:assert/strict";
import test from "node:test";
import type { NotionPage } from "./live/projection";
import { projectReviewEntry } from "./live/review";
import { buildEditSchema, editPayload, mergeEdits, normalizeUrl } from "./live/review-schema";
import { advance, decide, emptyQueue, saveEdits, undo } from "./review-queue";

const sel = (...names: string[]) => ({ type: "select", select: { options: names.map((name) => ({ name })) } });
const multi = (...names: string[]) => ({ type: "multi_select", multi_select: { options: names.map((name) => ({ name })) } });
const schemaProps = {
  Type: sel("Person", "Studio"),
  Capabilities: multi("Type design", "Web design"),
  Location: multi("Germany", "UK"),
  Rating: sel("5", "4", "3", "2", "1"),
  Autonomy: sel("5", "4", "3", "2", "1"),
  "Work Status": sel("Freelance", "Employed"),
  Website: { type: "url" },
  Email: { type: "email" },
  "Day Rate": { type: "number" },
  Images: { type: "files" },
  "Entry Status": sel("Verified", "Needs Review"),
  "AI Notes": { type: "rich_text" },
  Notes: { type: "rich_text" },
};
const rich = (value: string) => (value ? [{ plain_text: value }] : []);
const page: NotionPage = {
  id: "00000000-0000-0000-0000-000000000001",
  last_edited_time: "2026-11-01T00:00:00.000Z",
  properties: {
    Name: { type: "title", title: rich("Entry") },
    "Entry Status": { type: "select", select: { name: "Needs Review" } },
    Type: { type: "select", select: { name: "Person" } },
    Capabilities: { type: "multi_select", multi_select: [{ name: "Type design" }] },
    Location: { type: "multi_select", multi_select: [{ name: "Germany" }] },
    Rating: { type: "select", select: { name: "4" } },
    "Work Status": { type: "select", select: { name: "Freelance" } },
    Email: { type: "email", email: "private@example.com" },
    "Day Rate": { type: "number", number: 987654 },
  },
};
const entry = projectReviewEntry(page, { verdict: null, manifest: [] }, {}).entry;

test("schema drives fields: a property missing from the schema never renders", () => {
  const fields = buildEditSchema(schemaProps);
  const names = fields.map((field) => field.name);
  assert.deepEqual(names, ["Type", "Capabilities", "Location", "Work Status", "Autonomy", "Rating", "Website"]);
  assert.ok(!names.includes("Familiarity"), "Familiarity is not in this schema, so it is not offered");
  for (const machinery of ["Email", "Day Rate", "Images", "Entry Status", "AI Notes", "Notes"]) assert.ok(!names.includes(machinery));
  const { Rating: _rating, ...without } = schemaProps;
  void _rating;
  assert.ok(!buildEditSchema(without).some((field) => field.name === "Rating"));
});

test("options come from the schema; 1 to 5 selects become segmented controls", () => {
  const fields = buildEditSchema(schemaProps);
  assert.deepEqual(fields.find((field) => field.name === "Rating"), { name: "Rating", kind: "segmented", options: ["1", "2", "3", "4", "5"] });
  assert.deepEqual(fields.find((field) => field.name === "Type")?.options, ["Person", "Studio"]);
  assert.equal(fields.find((field) => field.name === "Capabilities")?.kind, "multi");
  assert.equal(fields.find((field) => field.name === "Website")?.kind, "url");
});

test("edit payload only contains changed schema properties with schema options", () => {
  const fields = buildEditSchema(schemaProps);
  const payload = editPayload(fields, entry, {
    Rating: "5",
    Type: "Person",
    "Work Status": "Invented",
    Email: "x@example.com",
    "Day Rate": "1",
    "Entry Status": "Verified",
    Capabilities: ["Web design", "Not an option"],
    Website: "javascript:alert(1)",
  });
  assert.deepEqual(payload, { Rating: "5", Capabilities: ["Web design"] });
  assert.deepEqual(Object.keys(editPayload(fields, entry, { Website: "https://example.com" })), ["Website"]);
  assert.equal(mergeEdits(entry, payload).rating, "5");
  assert.deepEqual(mergeEdits(entry, payload).capabilities, ["Web design"]);
});

test("decisions advance the queue and undo restores it", () => {
  const ids = ["a", "b", "c"];
  let state = decide(emptyQueue, "a", "approve", "");
  assert.equal(advance(ids, 0, state.decisions), 1);
  state = decide(state, "b", "request-changes", "  fix the case studies ");
  assert.equal(state.decisions.b.note, "fix the case studies");
  assert.equal(advance(ids, 1, state.decisions), 2);
  state = decide(state, "c", "reject", "");
  assert.equal(advance(ids, 2, state.decisions), 2, "stays on the last entry");
  const undone = undo(state);
  assert.equal(undone.id, "c");
  assert.equal(undone.state.decisions.c, undefined);
  assert.deepEqual(undone.state.history, ["a", "b"]);
  assert.equal(undo(emptyQueue).id, null);
});

test("approve carries the saved local edits; edits never mutate the original", () => {
  let state = saveEdits(emptyQueue, "a", { Rating: "5" });
  state = decide(state, "a", "approve", "");
  assert.deepEqual(state.decisions.a.edits, { Rating: "5" });
  assert.equal(entry.rating, "4");
});

test("the review entry never carries Email or Day Rate", () => {
  const json = JSON.stringify(entry);
  assert.ok(!json.includes("private@example.com") && !json.includes("987654"));
});

test("review 1: a link pasted without https:// is stored normalised, and a draft the payload would drop is not a link", () => {
  const fields = buildEditSchema({ ...schemaProps, LinkedIn: { type: "url" } });
  const entry = projectReviewEntry(page, { verdict: null, manifest: [] }, {}).entry;
  assert.deepEqual(editPayload(fields, entry, { LinkedIn: "linkedin.com/in/alex" }), { LinkedIn: "https://linkedin.com/in/alex" });
  assert.deepEqual(editPayload(fields, entry, { LinkedIn: " www.alex.design/work?x=1 " }), { LinkedIn: "https://www.alex.design/work?x=1" });
  assert.equal(normalizeUrl("https://example.com/a"), "https://example.com/a");
  for (const bad of ["alex", "not a link", "javascript:alert(1)", "ftp://x.com", "", "   ", "a.", ".com"]) {
    assert.equal(normalizeUrl(bad), null, bad);
    assert.deepEqual(editPayload(fields, entry, { LinkedIn: bad }), {}, `${bad} is dropped, so it can never count as an answer`);
  }
});
