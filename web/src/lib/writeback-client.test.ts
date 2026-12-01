import assert from "node:assert/strict";
import test from "node:test";
import { NotionWriteError, writeNotion } from "./live/notion-write";
import { approvePrompt } from "./review-approve";
import { answerQuestion, decide, decisionLocked, parseQueue, retireFinishedCycles, lockedNotice, decisionPayload, emptyQueue, markSent, markSync, saveEdits, setKnow, unsyncedIds, undo, confirmField } from "./review-queue";

const UUID = /^[0-9a-f-]{36}$/;

test("a decision mints its id once and the payload is rebuilt identically for a retry", () => {
  let state = saveEdits(emptyQueue, "e1", { Rating: "5" });
  state = answerQuestion(state, "e1", 0, "LinkedIn?", "None");
  state = confirmField(state, "e1", "Capabilities", "mostly web", "Web design", true, undefined, ["Web design"]);
  state = setKnow(state, "e1", "Met at a talk.");
  state = markSent(decide(state, "e1", "approve", ""), "e1", "1. LinkedIn?", true, { Rating: null });
  const id = state.decisions.e1.id!;
  assert.match(id, UUID);
  const a = decisionPayload(state, "e1")!;
  const b = decisionPayload(markSync(state, "e1", id, "pending", "down"), "e1")!;
  assert.deepEqual(a, b);
  assert.equal(a.decisionId, id);
  assert.equal(a.seenOpenQuestions, "1. LinkedIn?");
  assert.deepEqual(a.edits, { Rating: "5" });
  assert.deepEqual(a.confirmations, [{ field: "Capabilities", value: ["Web design"] }], "the value he saw travels with the confirmation");
  assert.deepEqual(a.base, { Rating: null }, "and so does the value each edit was made from");
  assert.equal(a.know, "Met at a talk.");
  assert.equal(a.answers[0].answer, "None");
});

test("know text goes only with Approve, and Reject carries no answers", () => {
  let state = answerQuestion(setKnow(emptyQueue, "e1", "Friend."), "e1", 0, "Rating?", "5");
  assert.equal(decisionPayload(markSent(decide(state, "e1", "request-changes", "more"), "e1", "", true), "e1")!.know, "");
  state = markSent(decide(state, "e1", "reject", "no"), "e1", "", true);
  const payload = decisionPayload(state, "e1")!;
  assert.deepEqual(payload.answers, []);
  assert.deepEqual(payload.confirmations, []);
  assert.equal(payload.know, "");
});

test("shadow decisions are never marked as needing sync, and a stale answer cannot overwrite a newer decision", () => {
  const shadow = markSent(decide(emptyQueue, "e1", "approve", ""), "e1", "", false);
  assert.equal(shadow.decisions.e1.sync, undefined);
  assert.deepEqual(unsyncedIds(shadow), []);
  const sent = markSent(decide(emptyQueue, "e1", "approve", ""), "e1", "", true);
  const oldId = sent.decisions.e1.id!;
  // only a decision that wrote nothing (conflict) can be decided again; a pending one is locked (review 7)
  const first = markSync(sent, "e1", oldId, "conflict", "changed");
  const second = markSent(decide(first, "e1", "reject", ""), "e1", "", true);
  assert.equal(markSync(second, "e1", oldId, "saved").decisions.e1.sync, "pending");
  assert.deepEqual(unsyncedIds(second), ["e1"]);
  assert.deepEqual(unsyncedIds(markSync(second, "e1", second.decisions.e1.id!, "saved")), []);
  assert.deepEqual(unsyncedIds(markSync(second, "e1", second.decisions.e1.id!, "failed", "x")), ["e1"]);
  assert.deepEqual(unsyncedIds(markSync(second, "e1", second.decisions.e1.id!, "conflict", "x")), []);
});

test("undo keeps the id of the decision it removes available to the caller", () => {
  const state = markSent(decide(emptyQueue, "e1", "approve", ""), "e1", "", true);
  const id = state.decisions.e1.id;
  const result = undo(state);
  assert.equal(result.id, "e1");
  assert.equal(state.decisions.e1.id, id);
  assert.equal(result.state.decisions.e1, undefined);
});

// ---- the write client: never retried blind, no secrets in errors ----

async function withFetch(responses: Array<{ status: number; body?: unknown; headers?: Record<string, string> }>, run: (calls: { url: string; method: string; auth: string }[]) => Promise<void>) {
  const calls: { url: string; method: string; auth: string }[] = [];
  const real = globalThis.fetch;
  const key = process.env.NOTION_WRITE_API_KEY;
  process.env.NOTION_WRITE_API_KEY = "secret-write-key";
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), method: String(init.method), auth: String((init.headers as Record<string, string>).Authorization) });
    const next = responses.shift() ?? { status: 500 };
    return new Response(JSON.stringify(next.body ?? {}), { status: next.status, headers: next.headers });
  }) as typeof fetch;
  try {
    await run(calls);
  } finally {
    globalThis.fetch = real;
    if (key === undefined) delete process.env.NOTION_WRITE_API_KEY;
    else process.env.NOTION_WRITE_API_KEY = key;
  }
}

test("a 429 is retried after its retry-after, a 5xx PATCH is not retried", async () => {
  await withFetch([{ status: 429, headers: { "retry-after": "0" } }, { status: 200, body: { ok: true } }], async (calls) => {
    await writeNotion.patchPage("11111111-1111-4111-8111-111111111111", { Rating: { select: null } });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, "PATCH");
    assert.equal(calls[0].auth, "Bearer secret-write-key");
  });
  await withFetch([{ status: 503 }, { status: 200 }], async (calls) => {
    await assert.rejects(() => writeNotion.patchPage("11111111-1111-4111-8111-111111111111", {}), (error: unknown) => {
      assert.ok(error instanceof NotionWriteError);
      assert.equal(error.status, 503);
      assert.ok(!error.message.includes("secret-write-key") && !/[0-9a-f]{8}-/.test(error.message), "no key or page id in errors");
      return true;
    });
    assert.equal(calls.length, 1);
  });
});

test("comments are listed across pages and the write key is required", async () => {
  await withFetch(
    [
      { status: 200, body: { results: [{ id: "a", rich_text: [] }], has_more: true, next_cursor: "c2" } },
      { status: 200, body: { results: [{ id: "b", rich_text: [] }], has_more: false, next_cursor: null } },
    ],
    async (calls) => {
      assert.deepEqual((await writeNotion.listComments("11111111-1111-4111-8111-111111111111")).map((item) => item.id), ["a", "b"]);
      assert.ok(calls[1].url.includes("start_cursor=c2"));
    },
  );
  const key = process.env.NOTION_WRITE_API_KEY;
  delete process.env.NOTION_WRITE_API_KEY;
  const root = process.env.BLACKBOOK_REPO_ROOT;
  process.env.BLACKBOOK_REPO_ROOT = "/nonexistent-root-for-test";
  try {
    await assert.rejects(() => writeNotion.botId());
  } finally {
    if (key !== undefined) process.env.NOTION_WRITE_API_KEY = key;
    if (root === undefined) delete process.env.BLACKBOOK_REPO_ROOT;
    else process.env.BLACKBOOK_REPO_ROOT = root;
  }
});

const sentAs = (action: "approve" | "reject", sync: "pending" | "saved" | "failed" | "conflict") => {
  let state = decide(emptyQueue, "e1", action, "");
  state = markSent(state, "e1", "", true, {});
  return markSync(state, "e1", state.decisions.e1.id!, sync);
};

test("review 7: a decision Notion holds (pending, saved or failed) cannot be replaced until it is undone", () => {
  for (const sync of ["pending", "saved", "failed"] as const) {
    const state = sentAs("approve", sync);
    const id = state.decisions.e1.id;
    for (const action of ["reject", "request-changes", "approve"] as const) {
      const next = decide(state, "e1", action, "again");
      assert.equal(next.decisions.e1.id, id, `${sync}: ${action} kept the original decision id`);
      assert.equal(next.decisions.e1.action, "approve");
    }
    const prompted = approvePrompt(state, "e1", { payload: { Rating: "5" }, answers: [], confirmations: [], know: "" });
    assert.equal(prompted.decisions.e1.id, id);
    assert.deepEqual(prompted.edits, state.edits, "the refused approval changed nothing else");
    // explicit Undo first, then a new decision is fine
    const redone = decide(undo(state).state, "e1", "reject", "");
    assert.equal(redone.decisions.e1.action, "reject");
  }
  // a conflict wrote nothing, so deciding again is allowed; shadow mode (no sync state) is local only
  assert.equal(decide(sentAs("approve", "conflict"), "e1", "reject", "").decisions.e1.action, "reject");
  assert.equal(decide(decide(emptyQueue, "e1", "approve", ""), "e1", "reject", "").decisions.e1.action, "reject");
});

test("review 7: a locked attempt yields the undo-bar message, and nothing once the decision is undone", () => {
  const saved = sentAs("approve", "saved");
  assert.equal(lockedNotice(saved, "e1"), "This entry already has a decision. Undo it first to decide again.");
  assert.equal(lockedNotice(undo(saved).state, "e1"), null);
  assert.equal(lockedNotice(sentAs("approve", "conflict"), "e1"), null);
  assert.equal(lockedNotice(emptyQueue, "e1"), null);
});

// Devin 4753104378: a saved "Request changes" must not lock the entry forever. The entry goes to Revisit, an agent
// reworks it and returns it to Needs Review; that fresh read starts a new review cycle. Nothing is undone.
test("a saved change request is retired when the entry comes back to Needs Review after being edited", () => {
  const decided = decide(emptyQueue, "e1", "request-changes", "Add interior images", "2026-12-01T10:00:00.000Z", "11111111-1111-4111-8111-111111111111");
  const saved = markSync(decided, "e1", decided.decisions.e1.id!, "saved");
  assert.equal(decisionLocked(saved, "e1"), true);
  assert.equal(decide(saved, "e1", "approve", ""), saved, "locked while the page is still waiting on the agent");
  const entry = (id: string, lastEdited: string) => ({ id, lastEdited });
  // a fresh read that does not show the entry, or shows it unedited since the save (stale), changes nothing
  assert.equal(retireFinishedCycles(saved, [entry("e2", "2026-12-02T00:00:00.000Z")]), saved);
  assert.equal(retireFinishedCycles(saved, [entry("e1", "2026-12-01T09:59:00.000Z")]), saved);
  // the page is back in Needs Review and was edited after the decision was saved: new cycle
  const back = retireFinishedCycles(saved, [entry("e1", "2099-01-01T00:00:00.000Z")]);
  assert.equal(back.decisions.e1, undefined);
  assert.deepEqual(back.history, []);
  // survives a reload (the queue is persisted as JSON), and deciding again works
  const reloaded = parseQueue(JSON.stringify(back));
  assert.equal(decisionLocked(reloaded, "e1"), false);
  const again = decide(reloaded, "e1", "approve", "", "2026-12-03T10:00:00.000Z");
  assert.equal(again.decisions.e1.action, "approve");
  // only saved decisions retire: a pending or failed one may still be in Notion's log
  for (const sync of ["pending", "failed"] as const) {
    const held = markSync(decided, "e1", decided.decisions.e1.id!, sync);
    assert.equal(retireFinishedCycles(held, [entry("e1", "2099-01-01T00:00:00.000Z")]), held, sync);
  }
});
