import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { profiles } from "./fixtures";
import { parseIds, toggleId } from "./live-shortlist";
import { undecidedCount } from "./review-queue";
import { shortlistSource } from "./shortlist-source";

test("live mode never renders the fixture Shortlist", () => {
  assert.equal(shortlistSource(true), "live");
  assert.equal(shortlistSource(false), "demo");
});

test("live Shortlist code never touches fixtures, and only API results can render", () => {
  for (const file of ["src/components/live-shortlist.tsx", "src/components/live-card.tsx", "src/components/live-profile-dialog.tsx", "src/lib/live-shortlist.ts"]) {
    const source = fs.readFileSync(file, "utf8");
    assert.ok(!/fixtures|workspace-provider|from "\.\/explore"/.test(source), `${file} must not import fixtures or the demo workspace`);
    for (const profile of profiles) assert.ok(!source.includes(profile.name) && !source.includes(`"${profile.id}"`), `${file} must not name fixture ${profile.name}`);
  }
  const live = fs.readFileSync("src/components/live-shortlist.tsx", "utf8");
  assert.match(live, /\/api\/search/, "people are resolved through the owner-gated search path");
});

test("live shortlist ids: parse, toggle, dedupe, corrupt storage", () => {
  assert.deepEqual(parseIds("{nope"), []);
  assert.deepEqual(parseIds(JSON.stringify(["a", "a", 3, "", "b"])), ["a", "b"]);
  assert.deepEqual(toggleId(["a"], "b"), ["a", "b"]);
  assert.deepEqual(toggleId(["a", "b"], "a"), ["b"]);
  assert.equal(parseIds(JSON.stringify(Array.from({ length: 80 }, (_, i) => `id${i}`))).length, 50);
});

test("rail badge: undecided count from queue ids and local decisions", () => {
  const decision = { action: "approve" as const, note: "", at: "" };
  assert.equal(undecidedCount(["a", "b", "c", "d", "e"], { a: decision, z: decision }), 4);
  assert.equal(undecidedCount([], {}), 0);
});
