import assert from "node:assert/strict";
import test from "node:test";
import { decide, decisionPayload, emptyQueue, markSent, markSync, newDecisionId, type QueueState } from "./review-queue";
import { heldLocally, heldLocallyIds, loadMode, modeAfterRefresh, modeForDeciding, OFF_MODE, retrySends, SHADOW_OFF_NOTE, sendsDecision, type WritebackMode } from "./review-mode";

const ON: WritebackMode = { mode: "on", pilotCount: 0, all: true };
const reply = (body: unknown, ok = true) => async () => ({ ok, status: ok ? 200 : 500, json: async () => body });

test("loadMode asks without a cache and returns null on any failure", async () => {
  let init: RequestInit | undefined;
  const fresh = await loadMode(async (_url, options) => {
    init = options;
    return { ok: true, status: 200, json: async () => ON };
  });
  assert.equal(fresh?.mode, "on");
  assert.equal(init?.cache, "no-store");
  assert.equal(await loadMode(reply({}, false)), null);
  assert.equal(await loadMode(reply({ mode: "bogus" })), null);
  assert.equal(await loadMode(async () => Promise.reject(new Error("offline"))), null);
});

test("a failed refresh counts as off for deciding, even if the last known mode was on or dry", async () => {
  const failed = await loadMode(async () => Promise.reject(new Error("offline")));
  assert.equal(modeForDeciding(failed).mode, "off");
  assert.equal(sendsDecision(modeForDeciding(failed)), false);
  assert.equal(modeForDeciding(ON).mode, "on");
  let state: QueueState = decide(emptyQueue, "p1", "approve", "");
  state = markSent(state, "p1", "", modeForDeciding(failed).mode === "on");
  assert.equal(state.decisions.p1.sync, undefined);
  assert.equal(heldLocally(state, "p1", ON), true);
});

test("mode flips off to on between page load and the decision: the decision is sent", async () => {
  // Page loaded while the server said off.
  let known = modeForDeciding(await loadMode(reply({ mode: "off", pilotCount: 0 })));
  assert.equal(sendsDecision(known), false);
  // Writeback is switched on; the decision refreshes the mode first.
  known = modeForDeciding(await loadMode(reply(ON)));
  assert.equal(sendsDecision(known), true);
  let state: QueueState = decide(emptyQueue, "p1", "approve", "");
  state = markSent(state, "p1", "", known.mode === "on");
  assert.equal(state.decisions.p1.sync, "pending");
  const sent: unknown[] = [];
  const payload = decisionPayload(state, "p1");
  assert.ok(payload);
  sent.push(payload);
  assert.equal(sent.length, 1);
  assert.equal(payload.decisionId, state.decisions.p1.id);
});

test("a decision made while the mode was off is offered as Save now once it is on, and keeps its decision id", () => {
  const id = newDecisionId();
  let state = decide(emptyQueue, "p1", "approve", "", "2026-12-03T00:00:00Z", id);
  state = markSent(state, "p1", "", false);
  assert.equal(heldLocally(state, "p1", OFF_MODE), false);
  assert.equal(heldLocally(state, "p1", ON), true);
  assert.deepEqual(heldLocallyIds(state, ON), ["p1"]);
  // Save now sends it through the normal path with the same id.
  const before = decisionPayload(state, "p1");
  state = markSent(state, "p1", state.decisions.p1.seen ?? "", true, state.decisions.p1.base ?? {});
  assert.equal(state.decisions.p1.sync, "pending");
  assert.equal(decisionPayload(state, "p1")?.decisionId, id);
  assert.deepEqual({ ...decisionPayload(state, "p1") }, { ...before });
  assert.equal(heldLocally(state, "p1", ON), false);
});

test("a shadow answer because writeback was off is held; outside the pilot, saved, failed and conflict are not", () => {
  const base = markSent(decide(emptyQueue, "p1", "approve", ""), "p1", "", true);
  const id = base.decisions.p1.id as string;
  assert.equal(heldLocally(markSync(base, "p1", id, "shadow", SHADOW_OFF_NOTE), "p1", ON), true);
  for (const [sync, note] of [["shadow", "outside the pilot"], ["saved", undefined], ["failed", "x"], ["conflict", "x"], ["pending", undefined]] as const) {
    assert.equal(heldLocally(markSync(base, "p1", id, sync, note), "p1", ON), false, `${sync}`);
  }
  assert.equal(heldLocally(emptyQueue, "nope", ON), false);
});

test("a superseded refresh answers off even when it read on; a current one answers what it read", () => {
  assert.deepEqual(modeAfterRefresh(ON, true), OFF_MODE);
  assert.deepEqual(modeAfterRefresh(ON, false), ON);
  assert.deepEqual(modeAfterRefresh(null, false), OFF_MODE);
});

test("Retry sends only when the fresh mode sends decisions; off or unreadable leaves it local and failed", () => {
  assert.equal(retrySends(ON), true);
  assert.equal(retrySends({ mode: "dry", pilotCount: 1 }), true);
  assert.equal(retrySends(OFF_MODE), false);
  assert.equal(retrySends(modeAfterRefresh(null, false)), false);
  assert.equal(retrySends(modeAfterRefresh(ON, true)), false);
});
